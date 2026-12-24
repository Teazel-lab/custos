import { addressAt, isAddress, selectorOf, strip0x, wordAt } from './abi'
import { cacheGet, cachePut } from './cache'
import { chainProfile, knownToken, tokenDataMissing } from './chains'
import { goplusCoolingDown, isCode, ProviderError } from './goplus'
import { keccak256 } from './keccak'
import { readRegistry, type RegistryView } from './registry'
import { loadGoPlusTokenRecords } from './reputation'
import { classifyRpcError, codeKind, getCode, plainRpc, rpc, rpcMatchesChain } from './rpc'
import type { AppEnv, ChainId, Reason, Severity, Tx, Verdict } from './types'

/**
 * Token risk scanner. Score is 0-100, higher is riskier. It is the sum of the points below, capped at 100.
 *
 *   danger (score 100, verdict danger):  honeypot or cannot_sell_all (GoPlus), Custos registry honeypot report,
 *                                        sell tax >= 50%, address has no contract code.
 *   owner_change_balance 50 · registry reports 40 (70 at 5+) · sell tax >= 20% 40 / >= 10% 25 / >= 5% 10
 *   buy tax >= 50% 40 / >= 20% 30 / >= 10% 15 · take back ownership 30 · hidden owner 30
 *   liquidity < $1k 30 / < $10k 15 · top-10 holders >= 80% 30 / >= 50% 15 · mintable 20 · LP < 50% locked 20
 *   upgradeable proxy 20 · pausable 15 · blacklist 15 · fee/limit setter 15 · owner not renounced 5
 * Owner-privilege points (mint, pause, blacklist, fee setter, upgradeable) are halved when owner() is
 * 0x0 or 0xdead, and skipped for the canonical stablecoins in chains.ts. Unknown signals add nothing.
 * Verdict: danger if any danger reason, else warn when score >= 30, else safe. When GoPlus is down on a chain it
 * normally covers, or any other source failed, a would-be safe verdict becomes warn (TOKEN_DATA_PARTIAL): a clean
 * read of part of the data is not a clean token. A GoPlus record without both honeypot answers counts as no data.
 */
export const WARN_SCORE = 30
export const TOKEN_TTL = 600
/** KV rejects an expiration under 60 seconds. */
export const TOKEN_DEGRADED_TTL = 60
const SCAN_TIMEOUT_MS = 9_000
const SELL_TAX_DANGER = 50
const DEAD = '0x000000000000000000000000000000000000dead'
const ZERO = '0x' + '0'.repeat(40)
const IMPL_SLOT = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
const ADMIN_SLOT = '0xb53127684a568b3173ae13b9f8a6016e243e63b6e8ee1178d6a717850b5d6103'
const OWNER_CALL = '0x8da5cb5b'

export type GoPlusSource = 'ok' | 'unavailable' | 'rate_limited'

export interface TokenSignals {
  isContract: boolean | null
  honeypot: boolean | null
  cannotSellAll: boolean | null
  buyTaxPct: number | null
  sellTaxPct: number | null
  mintable: boolean | null
  pausable: boolean | null
  blacklist: boolean | null
  feeSetter: boolean | null
  hiddenOwner: boolean | null
  canTakeBackOwnership: boolean | null
  ownerChangeBalance: boolean | null
  /** Names of the owner-privilege selectors found in the bytecode (and the implementation's, for a proxy). */
  selectors: string[]
  proxy: boolean | null
  implementation: string | null
  admin: string | null
  owner: string | null
  ownerRenounced: boolean | null
  liquidityUsd: number | null
  lpLockedPct: number | null
  top10HolderPct: number | null
  holderCount: number | null
  registry: { reportCount: number; honeypot: number; mintOrRug: number } | null
}

export interface TokenReport {
  chainId: ChainId
  address: string
  score: number
  verdict: Verdict
  reasons: Reason[]
  signals: TokenSignals
  sources: { goplus: GoPlusSource; rpc: 'ok' | 'partial'; registry: 'ok' | 'unavailable' }
  updatedAt: string
}

/** Selectors come from signatures so a typo cannot hide behind a hex literal. */
const SELECTOR_GROUPS: Record<'mint' | 'pause' | 'blacklist' | 'fee', string[]> = {
  mint: ['mint(address,uint256)', 'mint(uint256)', 'mint(address)', 'issue(uint256)'],
  pause: ['pause()', 'unpause()', 'setPaused(bool)'],
  blacklist: ['blacklist(address)', 'addToBlacklist(address)', 'addBlacklist(address)', 'addBot(address)', 'setBlacklist(address,bool)', 'blacklistAddress(address,bool)'],
  fee: [
    'setFee(uint256)', 'setFees(uint256,uint256)', 'setTax(uint256)', 'setTaxFee(uint256)', 'setTaxFeePercent(uint256)',
    'setBuyTax(uint256)', 'setSellTax(uint256)', 'setBuyFee(uint256)', 'setSellFee(uint256)',
    'setMaxTxAmount(uint256)', 'setMaxTx(uint256)', 'setMaxTransaction(uint256)', 'setMaxWalletAmount(uint256)',
    'excludeFromFee(address)', 'excludeFromFees(address,bool)', 'setLiquidityFeePercent(uint256)',
  ],
}
const SELECTORS: Array<{ group: keyof typeof SELECTOR_GROUPS; name: string; selector: string }> = Object.entries(
  SELECTOR_GROUPS,
).flatMap(([group, sigs]) =>
  sigs.map((sig) => ({
    group: group as keyof typeof SELECTOR_GROUPS,
    name: sig.slice(0, sig.indexOf('(')),
    selector: keccak256(new TextEncoder().encode(sig)).slice(2, 10),
  })),
)

export function scanKey(chainId: ChainId, address: string): string {
  return `token:${chainId}:${address.toLowerCase()}`
}

/**
 * Best-effort scan of one token. Never throws for a provider failure: a missing source is reported in
 * `sources` and costs the report its completeness, not its other signals. Degraded reports are cached 60s.
 */
export async function scanToken(env: AppEnv, chainId: ChainId, rawAddress: string, parent?: AbortSignal): Promise<TokenReport> {
  const address = rawAddress.toLowerCase()
  const key = scanKey(chainId, address)
  const hit = await cacheGet(env.CACHE, key)
  if (hit !== null) {
    try {
      return JSON.parse(hit) as TokenReport
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const timeout = AbortSignal.timeout(SCAN_TIMEOUT_MS)
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout
  const covered = chainProfile(chainId).tokenReputation

  const [chain, goplus, registry] = await Promise.all([
    readChain(env, chainId, address, signal),
    covered ? readGoPlus(env, chainId, address, signal) : Promise.resolve({ source: 'unavailable' as GoPlusSource, record: null, complete: false }),
    readReport(env, chainId, address, signal),
  ])
  const report = build(chainId, address, chain, goplus, registry)
  // A scan cut short by a caller's deadline is that caller's timeout, not the token's state.
  if (signal.aborted) return report
  await cachePut(env.CACHE, key, JSON.stringify(report), degraded(report) ? TOKEN_DEGRADED_TTL : TOKEN_TTL)
  return report
}

/**
 * A source that should have answered did not. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq have no registry,
 * so its absence is not a gap. On Elysium, HyperEVM and peaq no token source covers the chain at all, which is always a gap.
 */
function degraded(report: TokenReport): boolean {
  const { chainId, sources } = report
  return (
    sources.rpc === 'partial' ||
    tokenDataMissing(chainId) ||
    (chainProfile(chainId).tokenReputation && sources.goplus !== 'ok') ||
    (chainProfile(chainId).registry !== 'unsupported' && sources.registry !== 'ok')
  )
}

interface ChainRead {
  code: 'contract' | 'none' | 'unknown'
  partial: boolean
  selectors: Set<string>
  groups: Set<string>
  implementation: string | null
  admin: string | null
  owner: string | null | undefined
}

async function readChain(env: AppEnv, chainId: ChainId, address: string, signal: AbortSignal): Promise<ChainRead> {
  const read: ChainRead = {
    code: 'unknown', partial: false, selectors: new Set(), groups: new Set(), implementation: null, admin: null, owner: undefined,
  }
  let url: string
  try {
    url = plainRpc(env, chainId)
    if (!(await rpcMatchesChain(env, chainId, url, signal))) throw new Error('rpc chain mismatch')
  } catch {
    read.partial = true
    return read
  }
  const [code, impl, admin, owner] = await Promise.all([
    getCode(env, chainId, address, signal),
    storageAddress(url, address, IMPL_SLOT, signal),
    storageAddress(url, address, ADMIN_SLOT, signal),
    readOwner(url, address, signal),
  ])
  const kind = codeKind(code)
  if (kind === 'unknown') read.partial = true
  else read.code = kind === 'contract' ? 'contract' : 'none'
  if (impl === 'failed' || admin === 'failed' || owner === 'failed') read.partial = true
  read.implementation = impl === 'failed' ? null : impl
  read.admin = admin === 'failed' ? null : admin
  read.owner = owner === 'failed' ? undefined : owner
  if (read.code !== 'contract') return read
  scanCode(code, read)
  if (read.implementation) {
    const implCode = await getCode(env, chainId, read.implementation, signal)
    if (implCode === null) read.partial = true
    else scanCode(implCode, read)
  }
  return read
}

function scanCode(code: string | null, read: ChainRead): void {
  const body = strip0x(code ?? '').toLowerCase()
  for (const { group, name, selector } of SELECTORS) {
    // The dispatcher loads each selector with PUSH4 (0x63).
    if (body.includes('63' + selector)) {
      read.selectors.add(name)
      read.groups.add(group)
    }
  }
}

/** The address held in a storage slot, null when empty, 'failed' when the read failed. */
async function storageAddress(url: string, address: string, slot: string, signal: AbortSignal): Promise<string | null | 'failed'> {
  try {
    const value = await rpc(url, 'eth_getStorageAt', [address, slot, 'latest'], signal)
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]*$/.test(value)) return 'failed'
    const word = BigInt(value.length > 2 ? value : '0x0')
    return word === 0n ? null : '0x' + word.toString(16).padStart(40, '0').slice(-40)
  } catch {
    return 'failed'
  }
}

/** undefined: the token has no owner(). null shaped values are never returned. 'failed': transport error. */
async function readOwner(url: string, address: string, signal: AbortSignal): Promise<string | undefined | 'failed'> {
  try {
    const value = await rpc(url, 'eth_call', [{ to: address, data: OWNER_CALL }, 'latest'], signal)
    if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(value)) return undefined
    return '0x' + value.slice(-40).toLowerCase()
  } catch (err) {
    return classifyRpcError(err) === 'revert' ? undefined : 'failed'
  }
}

const ERC721_ID = '80ac58cd'

/** supportsInterface(0x80ac58cd). True only on a clear yes from an RPC that matches the chain. Any failure is "not a 721". */
export async function isErc721(env: AppEnv, chainId: ChainId, address: string, signal: AbortSignal): Promise<boolean> {
  try {
    const url = plainRpc(env, chainId)
    if (!(await rpcMatchesChain(env, chainId, url, signal))) return false
    const data = '0x01ffc9a7' + ERC721_ID + '0'.repeat(56)
    const value = await rpc(url, 'eth_call', [{ to: address, data }, 'latest'], signal)
    return typeof value === 'string' && /^0x0*1$/.test(value)
  } catch {
    return false
  }
}

interface GoPlusRead {
  source: GoPlusSource
  record: Record<string, unknown> | null
  /** The record answers both is_honeypot and cannot_sell_all. */
  complete: boolean
}

async function readGoPlus(
  env: AppEnv,
  chainId: ChainId,
  address: string,
  signal: AbortSignal,
): Promise<GoPlusRead> {
  try {
    // Optional readers do not feed a rate-limited provider that /check depends on.
    if (await goplusCoolingDown(env)) return { source: 'rate_limited', record: null, complete: false }
    const loaded = await loadGoPlusTokenRecords(env, chainId, [address], signal)
    const record = loaded.records.get(address) ?? null
    const complete = record !== null && !loaded.absent.has(address)
    return { source: complete ? 'ok' : 'unavailable', record, complete }
  } catch (err) {
    const limited =
      err instanceof ProviderError && (isCode(err.code, 4029) || err.status === 429 || /rate limited/i.test(err.detail))
    return { source: limited ? 'rate_limited' : 'unavailable', record: null, complete: false }
  }
}

async function readReport(
  env: AppEnv,
  chainId: ChainId,
  address: string,
  signal: AbortSignal,
): Promise<{ view: RegistryView | null; failed: boolean }> {
  try {
    const view = await readRegistry(env, chainId, address, signal)
    return { view: view.configured ? view : null, failed: false }
  } catch {
    return { view: null, failed: true }
  }
}

function pct(value: unknown, fraction: boolean): number | null {
  if (typeof value !== 'string' || value.trim() === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n * (fraction ? 100 : 1) * 100) / 100
}

function num(value: unknown): number | null {
  const n = typeof value === 'string' || typeof value === 'number' ? Number(value) : NaN
  return Number.isFinite(n) && n >= 0 ? n : null
}

function flagOf(record: Record<string, unknown> | null, field: string, bytecode: boolean | null): boolean | null {
  const raw = record?.[field]
  if (raw === '1' || bytecode === true) return true
  if (raw === '0' || bytecode === false) return false
  return null
}

function rows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((v): v is Record<string, unknown> => !!v && typeof v === 'object') : []
}

function isBurn(address: unknown): boolean {
  const a = typeof address === 'string' ? address.toLowerCase() : ''
  return a === ZERO || a === DEAD
}

function build(
  chainId: ChainId,
  address: string,
  chain: ChainRead,
  goplus: GoPlusRead,
  registry: { view: RegistryView | null; failed: boolean },
): TokenReport {
  const record = goplus.record
  const registryFailed = registry.failed
  const view = registry.view
  const covered = chainProfile(chainId).tokenReputation
  const trusted = knownToken(chainId, address) !== undefined
  const code = chain.code
  const bytecode = (group: string): boolean | null => (code === 'contract' ? chain.groups.has(group) : null)

  const renounced = chain.owner === undefined || chain.owner === null ? null : chain.owner === ZERO || chain.owner === DEAD
  const goplusOwner = typeof record?.owner_address === 'string' ? record.owner_address.toLowerCase() : ''
  const ownerRenounced = renounced ?? (typeof record?.owner_address === 'string' ? goplusOwner === '' || isBurn(goplusOwner) : null)
  const privilegeFactor = trusted ? 0 : ownerRenounced === true ? 0.5 : 1

  const dex = rows(record?.dex)
  const liquidity = dex.length > 0 ? dex.reduce((sum, row) => sum + (num(row.liquidity) ?? 0), 0) : null
  const pairs = new Set(dex.map((row) => String(row.pair ?? '').toLowerCase()))
  const lp = rows(record?.lp_holders)
  const lpLocked = lp.length > 0 ? lp.reduce((sum, row) => sum + (row.is_locked === 1 || row.is_locked === '1' || isBurn(row.address) ? (pct(String(row.percent ?? ''), true) ?? 0) : 0), 0) : null
  const holders = rows(record?.holders)
  const top10 = holders.length > 0
    ? Math.round(holders.slice(0, 10).reduce((sum, row) => {
        const skip = row.is_locked === 1 || row.is_locked === '1' || isBurn(row.address) || pairs.has(String(row.address ?? '').toLowerCase())
        return sum + (skip ? 0 : (pct(String(row.percent ?? ''), true) ?? 0))
      }, 0) * 100) / 100
    : null

  const signals: TokenSignals = {
    isContract: code === 'unknown' ? null : code === 'contract',
    honeypot: record && record.is_honeypot === '1' ? true : goplus.complete ? false : null,
    cannotSellAll: record && typeof record.cannot_sell_all === 'string' && record.cannot_sell_all !== '' ? record.cannot_sell_all === '1' : null,
    buyTaxPct: pct(record?.buy_tax, true),
    sellTaxPct: pct(record?.sell_tax, true),
    mintable: flagOf(record, 'is_mintable', bytecode('mint')),
    pausable: flagOf(record, 'transfer_pausable', bytecode('pause')),
    blacklist: flagOf(record, 'is_blacklisted', bytecode('blacklist')),
    feeSetter: flagOf(record, 'slippage_modifiable', bytecode('fee')),
    hiddenOwner: flagOf(record, 'hidden_owner', null),
    canTakeBackOwnership: flagOf(record, 'can_take_back_ownership', null),
    ownerChangeBalance: flagOf(record, 'owner_change_balance', null),
    selectors: [...chain.selectors].sort(),
    proxy: flagOf(record, 'is_proxy', code === 'contract' ? chain.implementation !== null : null),
    implementation: chain.implementation,
    admin: chain.admin,
    owner: chain.owner ?? null,
    ownerRenounced,
    liquidityUsd: liquidity === null ? null : Math.round(liquidity * 100) / 100,
    lpLockedPct: lpLocked === null ? null : Math.round(lpLocked * 100) / 100,
    top10HolderPct: top10,
    holderCount: num(record?.holder_count),
    registry: view ? { reportCount: Number(view.reportCount), honeypot: Number(view.reasons[1] ?? 0n), mintOrRug: Number(view.reasons[3] ?? 0n) } : null,
  }

  const reasons: Reason[] = []
  let score = 0
  const add = (code: string, points: number, message: string, severity?: Severity) => {
    score += points
    reasons.push({ code, severity: severity ?? (points >= 15 ? 'warn' : 'info'), message })
  }
  const privilege = (points: number) => Math.round(points * privilegeFactor)

  if (code === 'none') {
    add('NOT_A_CONTRACT', 100, `${address} has no contract code on this chain, so it is not a token.`, 'danger')
  }
  if (signals.honeypot === true || signals.cannotSellAll === true) {
    add('TOKEN_HONEYPOT', 100, 'GoPlus flags this token as a honeypot or says it cannot be fully sold.', 'danger')
  }
  if (view && view.reasons[1] !== undefined && view.reasons[1] > 0n) {
    add('TOKEN_REGISTRY_REPORTED', 100, `Custos registry has ${view.reasons[1]} honeypot report(s) on this token.`, 'danger')
  } else if (view && view.reportCount > 0n) {
    add('TOKEN_REGISTRY_REPORTED', view.reportCount >= 5n ? 70 : 40, `Custos registry has ${view.reportCount} report(s) on this token.`, 'warn')
  }
  if (signals.sellTaxPct !== null) {
    if (signals.sellTaxPct >= SELL_TAX_DANGER) add('TOKEN_HIGH_SELL_TAX', 100, `Sell tax is ${signals.sellTaxPct}%. Selling gives most of the value away.`, 'danger')
    else if (signals.sellTaxPct >= 5) add('TOKEN_HIGH_SELL_TAX', signals.sellTaxPct >= 20 ? 40 : signals.sellTaxPct >= 10 ? 25 : 10, `Sell tax is ${signals.sellTaxPct}%.`)
  }
  if (signals.buyTaxPct !== null && signals.buyTaxPct >= 10) {
    add('TOKEN_HIGH_BUY_TAX', signals.buyTaxPct >= 50 ? 40 : signals.buyTaxPct >= 20 ? 30 : 15, `Buy tax is ${signals.buyTaxPct}%.`)
  }
  if (signals.ownerChangeBalance === true) add('TOKEN_OWNER_CHANGE_BALANCE', 50, 'The owner can change holder balances.', 'danger')
  if (signals.canTakeBackOwnership === true) add('TOKEN_TAKE_BACK_OWNERSHIP', 30, 'Renouncing ownership can be reversed: the owner can take it back.')
  if (signals.hiddenOwner === true) add('TOKEN_HIDDEN_OWNER', 30, 'The token has a hidden owner with privileged control.')
  if (signals.mintable === true) add('TOKEN_MINTABLE', privilege(20), 'New supply can be minted.', trusted ? 'info' : undefined)
  if (signals.pausable === true) add('TOKEN_PAUSABLE', privilege(15), 'Transfers can be paused.', trusted ? 'info' : undefined)
  if (signals.blacklist === true) add('TOKEN_BLACKLIST', privilege(15), 'Addresses can be blacklisted from trading.', trusted ? 'info' : undefined)
  if (signals.feeSetter === true) add('TOKEN_FEE_SETTER', privilege(15), 'Fees, limits, or fee exemptions can be changed by the owner.', trusted ? 'info' : undefined)
  if (signals.proxy === true) add('TOKEN_UPGRADEABLE', privilege(20), 'The token is an upgradeable proxy, so its code can change.', trusted ? 'info' : undefined)
  if (ownerRenounced === false && code !== 'none' && !trusted) add('TOKEN_OWNER_NOT_RENOUNCED', 5, 'Ownership is not renounced.', 'info')
  if (signals.liquidityUsd !== null && signals.liquidityUsd < 10_000) {
    add('TOKEN_LOW_LIQUIDITY', signals.liquidityUsd < 1_000 ? 30 : 15, `Liquidity is about $${Math.round(signals.liquidityUsd)}. Selling may move the price hard.`)
  }
  if (signals.lpLockedPct !== null && signals.lpLockedPct < 50) {
    add('TOKEN_LP_UNLOCKED', 20, `Only ${signals.lpLockedPct}% of liquidity is locked or burned, so it can be pulled.`)
  }
  if (signals.top10HolderPct !== null && signals.top10HolderPct >= 50) {
    add('TOKEN_HOLDER_CONCENTRATION', signals.top10HolderPct >= 80 ? 30 : 15, `The top 10 holders own ${signals.top10HolderPct}% of supply.`)
  }

  const sources: TokenReport['sources'] = {
    goplus: goplus.source,
    rpc: chain.partial ? 'partial' : 'ok',
    registry: registryFailed || (chainProfile(chainId).registry === 'unsupported') ? 'unavailable' : 'ok',
  }
  const gapGoPlus = covered && sources.goplus !== 'ok'
  const gap = degraded({ chainId, sources } as TokenReport)
  score = Math.min(100, score)
  const danger = reasons.some((reason) => reason.severity === 'danger')
  let verdict: Verdict = danger ? 'danger' : score >= WARN_SCORE ? 'warn' : 'safe'
  if (gap && code !== 'none') {
    const parts = [tokenDataMissing(chainId) ? `GoPlus and Honeypot.is do not cover ${chainProfile(chainId).name}` : '', gapGoPlus ? (sources.goplus === 'rate_limited' ? 'GoPlus is rate limited' : 'GoPlus has no data') : '', sources.rpc === 'partial' ? 'some RPC reads failed' : '', registryFailed ? 'the registry is unreachable' : ''].filter(Boolean)
    const alone = verdict === 'safe'
    reasons.push({ code: 'TOKEN_DATA_PARTIAL', severity: alone ? 'warn' : 'info', message: `Scan is incomplete: ${parts.join(', ')}.` })
    if (alone) {
      verdict = 'warn'
      score = Math.max(score, WARN_SCORE)
    }
  }
  return { chainId, address, score, verdict, reasons, signals, sources, updatedAt: new Date().toISOString() }
}

/* ---- tokens in a transaction ---- */

const V2_SWAPS: Record<string, number> = {
  '38ed1739': 2, '8803dbee': 2, '5c11d795': 2, // tokens -> tokens
  '7ff36ab5': 1, 'fb3bdb41': 1, 'b6f9de95': 1, // ETH -> tokens
  '18cbafe5': 2, '4a25d94a': 2, '791ac947': 2, // tokens -> ETH
}
/** The ones that pay out the native coin. */
const V2_FOR_NATIVE = new Set(['18cbafe5', '4a25d94a', '791ac947'])
const DIRECT = new Set(['095ea7b3', '39509351', 'd505accf', '8fcbaf0c', 'a9059cbb', '23b872dd'])

/** Tokens a transaction approves, permits, transfers, or swaps (V2-style path): output token first. Max 2. */
export function scanTargets(tx: Tx): string[] {
  const selector = selectorOf(tx.data)
  if (DIRECT.has(selector)) return isAddress(tx.to) ? [tx.to.toLowerCase()] : []
  const pathIndex = V2_SWAPS[selector]
  if (pathIndex === undefined) return []
  const path = readPath(tx.data, pathIndex)
  if (path.length === 0) return []
  const out: string[] = []
  for (const token of [path[path.length - 1], path[0]]) {
    if (token && !out.includes(token) && token !== ZERO) out.push(token)
  }
  return out.slice(0, 2)
}

/** Who a Uniswap V2 style swap pays: the word after the path. Null for any other call. */
export function swapRecipient(tx: Tx): string | null {
  const pathIndex = V2_SWAPS[selectorOf(tx.data)]
  return pathIndex === undefined ? null : addressAt(tx.data, pathIndex + 1)
}

/** A Uniswap V2 style swap that pays out the native coin. */
export function swapsForNative(tx: Tx): boolean {
  return V2_FOR_NATIVE.has(selectorOf(tx.data))
}

function readPath(data: string, index: number): string[] {
  const offset = wordAt(data, index)
  if (offset === null || offset > 4096n) return []
  const args = strip0x(data).slice(8)
  const start = Number(offset) * 2
  const length = Number(BigInt('0x' + (args.slice(start, start + 64) || '0')))
  if (!Number.isSafeInteger(length) || length < 2 || length > 8) return []
  const path: string[] = []
  for (let i = 0; i < length; i++) {
    const word = args.slice(start + 64 + i * 64, start + 128 + i * 64)
    if (!/^[0-9a-fA-F]{64}$/.test(word)) return []
    path.push('0x' + word.slice(-40).toLowerCase())
  }
  return path
}
