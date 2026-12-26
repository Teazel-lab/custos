import { addressAt, isAddress, MAX_UINT, selectorOf } from './abi'
import { cacheGet, cachePut } from './cache'
import { decodeCalldata, isDecodedCall, type DecodedCall } from './calldata'
import { delegationReasons, parseAuthorization, readDelegates } from './delegation'
import { explain, stateCompleteness } from './explain'
import { HttpError } from './http'
import { evmAddress, findLookalikes, knownKey, KNOWN_FIELDS, parseKnownAddresses, type Role } from './lookalike'
import { providerReason, tokenDataUnavailable, UNSUPPORTED_TESTNET } from './messages'
import { failedRegistry, REGISTRIES, registrySignal, type RegistryState } from './registry'
import { checkAddresses, checkTokens, failedAddresses, type AddressReputation, type TokenReputation } from './reputation'
import { addressDataMissing, CHAIN_ERROR, chainProfile, isChainId, tokenDataMissing } from './chains'
import { codeKind, getCode } from './rpc'
import { callModeReasons, simulate, type SimulationResult } from './simulate'
import { supplyApprovals } from './supply'
import { isErc721, scanTargets, scanToken } from './token'
import { evmValue } from './evmvalue'
import type { AppEnv, Authorization, ChainId, CheckResponse, ProviderState, Providers, Reason, TokenReportSummary, Tx, Verdict } from './types'

export const TOKEN_CAP = 5
export const ADDRESS_CAP = 8
const TRANSFER = 'a9059cbb'
const TRANSFER_FROM = '23b872dd'
const SAFE_TRANSFER = '42842e0e'
const SAFE_TRANSFER_DATA = 'b88d4fde'
const DEADLINE_MS = 10_000
const ZERO = '0x' + '0'.repeat(40)
const ALLOWED_FIELDS = new Set(['chainId', 'from', 'to', 'data', 'value', 'authorizationList', ...KNOWN_FIELDS])
const AUTHORIZATION_CAP = 16

/** What a spending policy looks at besides the result. */
export interface EvmPolicyView {
  /** Wei that leave the wallet in the simulation. A smart account can send more than the value of the transaction. */
  sent: string
}

export async function runCheck(env: AppEnv, tx: Tx, parent?: AbortSignal): Promise<CheckResponse> {
  return (await judgeEvm(env, tx, parent)).result
}

async function judgeEvm(env: AppEnv, tx: Tx, parent?: AbortSignal): Promise<{ result: CheckResponse; policyView: EvmPolicyView }> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const decoded = decodeCalldata(tx)
  const decodedTokens = unique(decoded.tokens)
  const tokens = decodedTokens.slice(0, TOKEN_CAP)
  const addresses = unique([tx.to, ...decoded.spenders]).slice(0, ADDRESS_CAP)
  // The scan needs only the transaction. It starts once the GoPlus token read is done (so it reuses that cached
  // record instead of a second call) and does not wait for simulation or the other reads.
  const tokenRepP = checkTokens(env, tx.chainId, tokens, deadline, tx.to).catch(() => failedTokens(tokens))
  const scanning = tokenRepP.then(() => tokenScans(env, tx, deadline)).catch(() => ({ reasons: [] as Reason[], reports: [] as TokenReportSummary[] }))
  const [sim, registry, addressRep, tokenRep, delegates] = await Promise.all([
    settleSimulation(env, tx, decoded, deadline),
    registrySignal(env, tx.chainId, addresses, deadline).catch(() => failedRegistry()),
    checkAddresses(env, tx.chainId, addresses, deadline).catch(() => failedAddresses(addresses)),
    tokenRepP,
    readDelegates(env, tx.chainId, tx.authorizations ?? [], deadline),
  ])

  const simulatedTokens = unique(sim.tokens).filter((token) => !decodedTokens.includes(token))
  const moreTokens = simulatedTokens.slice(0, Math.max(0, TOKEN_CAP - tokens.length))
  const moreAddresses = unique(sim.spenders)
    .filter((address) => !addresses.includes(address))
    .slice(0, Math.max(0, ADDRESS_CAP - addresses.length))
  const [extraTokens, extraAddresses, extraRegistry, scan, supply, value] = await Promise.all([
    moreTokens.length
      ? checkTokens(env, tx.chainId, moreTokens, deadline, tx.to).catch(() => failedTokens(moreTokens))
      : emptyTokens(),
    moreAddresses.length
      ? checkAddresses(env, tx.chainId, moreAddresses, deadline).catch(() => failedAddresses(moreAddresses))
      : emptyAddresses(),
    moreAddresses.length && REGISTRIES[tx.chainId]
      ? registrySignal(env, tx.chainId, moreAddresses, deadline).catch(() => failedRegistry())
      : { reasons: [], state: 'skipped' as RegistryState },
    scanning,
    supplyApprovals(env, tx, sim.simulation.approvals, deadline).catch(() => [] as Reason[]),
    evmValue(env, tx, sim, deadline).catch(() => ({ value: null, reasons: [] as Reason[] })),
  ])

  const lookalike = findLookalikes(tx.known, targetsOf(tx, decoded, sim))
  const reasons = dedupe([
    ...delegationReasons(tx.chainId, delegates, [...registry.reasons, ...addressRep.reasons]),
    ...lookalike.reasons,
    ...decoded.reasons,
    ...sim.reasons,
    ...supply,
    ...value.reasons,
    ...registry.reasons,
    ...addressRep.reasons,
    ...tokenRep.reasons,
    ...extraTokens.reasons,
    ...extraAddresses.reasons,
    ...extraRegistry.reasons,
    ...scan.reasons,
    ...(tx.chainId === 97 ? [unsupportedTestnet()] : []),
    ...(tokenDataMissing(tx.chainId) || addressDataMissing(tx.chainId) ? [tokenDataUnavailableReason(tx.chainId)] : []),
  ])
  const providers: Providers = {
    // A delegate may be looked up on another chain than the rest. A miss there is a miss of this check.
    goplus: worse(tokenRep.goplus, extraTokens.goplus, addressRep.goplus, extraAddresses.goplus, ...delegates.map((item) => item.goplus)),
    honeypot: worse(tokenRep.honeypot, extraTokens.honeypot),
    scamSniffer: worse(addressRep.scamSniffer, extraAddresses.scamSniffer, ...delegates.map((item) => item.scamSniffer)),
    registry: registryState(registry.state, extraRegistry.state, ...delegates.map((item) => item.registry)),
  }
  const tokenGap =
    decodedTokens.length > tokens.length ||
    simulatedTokens.length > moreTokens.length ||
    tokenRep.uncovered.length > 0 ||
    extraTokens.uncovered.length > 0
  const checkedAddresses = new Set([...addresses, ...moreAddresses])
  const addressGap = await goplusAddressGap(env, tx, decoded, sim, [addressRep, extraAddresses], checkedAddresses, deadline)
  // What an EIP-7702 delegate or new contract code would do is not simulated.
  const unseen = sim.undecoded === true || reasons.some((reason) => UNSEEN_CODES.has(reason.code))
  const judged = applyReputationCap(judge(reasons), providers, tokenGap || addressGap || unseen)
  const result: CheckResponse = {
    verdict: judged.verdict,
    score: judged.score,
    complete: judged.complete,
    providers,
    reasons,
    simulation: sim.simulation,
    explanation: stateCompleteness(judged.complete, await explain(env, judged.verdict, reasons, deadline)),
    checkedAt: new Date().toISOString(),
  }
  if (scan.reports.length > 0) result.tokenReports = scan.reports
  if (lookalike.lookalikes.length > 0) result.lookalikes = lookalike.lookalikes
  if (value.value) result.valueUsd = value.value
  return { result, policyView: { sent: (sim.sent ?? 0n).toString() } }
}

/** Whoever this transaction pays, approves or calls, from the calldata and the simulation. Only read when the caller sent known addresses. */
function targetsOf(tx: Tx, decoded: DecodedCall, sim: SimulationResult): Map<string, Role> {
  const targets = new Map<string, Role>()
  if (!tx.known) return targets
  const from = tx.from.toLowerCase()
  const add = (address: string, role: Role) => {
    const target = address.toLowerCase()
    if (isAddress(target) && target !== ZERO && target !== from && !targets.has(target)) targets.set(target, role)
  }
  const mine = sim.simulation.approvals.filter((approval) => approval.owner.toLowerCase() === from)
  for (const approval of [...decoded.approvals, ...mine]) add(approval.spender, 'spender')
  for (const { address } of tx.authorizations ?? []) add(address, 'contract')
  if (tx.value > 0n || selectorOf(tx.data).length === 0) add(tx.to, 'recipient')
  for (const address of [...decoded.spenders, ...sim.spenders]) add(address, 'recipient')
  for (const change of sim.simulation.assetChanges) if (change.from.toLowerCase() === from) add(change.to, 'recipient')
  add(tx.to, 'contract')
  return targets
}

/** Reasons that name code Custos has not read. */
const UNSEEN_CODES = new Set(['eip7702_delegation', 'contract_upgrade'])

/** Bytecode-derived privilege codes. Meaningless for an ERC-721. GoPlus, registry and danger reasons are kept. */
const BYTECODE_PRIVILEGE = new Set(['TOKEN_MINTABLE', 'TOKEN_PAUSABLE', 'TOKEN_BLACKLIST', 'TOKEN_FEE_SETTER', 'TOKEN_UPGRADEABLE'])

const AMBIGUOUS = new Set(['095ea7b3', '23b872dd'])

/**
 * Token scan for the token a transaction approves, transfers, or buys (at most 2, cached). Only a warn or
 * danger scan adds reasons, and only its warn/danger reasons, so a clean token leaves the verdict alone. A
 * failed scan adds nothing: this can raise a verdict, never lower one. Chain 97 has no token reputation data.
 */
async function tokenScans(env: AppEnv, tx: Tx, signal: AbortSignal): Promise<TokenScans> {
  // approve and transferFrom share their selectors with ERC-721. Their bytecode hits (mint, pause) are not a token risk there.
  return scanTokens(env, tx.chainId, scanTargets(tx), AMBIGUOUS.has(selectorOf(tx.data)), signal)
}

export interface TokenScans {
  reasons: Reason[]
  reports: TokenReportSummary[]
}

/** The scan behind tokenScans, for tokens that are already known. Signature checks use it too. */
export async function scanTokens(env: AppEnv, chainId: ChainId, targets: string[], ambiguous: boolean, signal: AbortSignal): Promise<TokenScans> {
  if (!chainProfileHasTokens(chainId)) return { reasons: [], reports: [] }
  const settled = await Promise.all(targets.map((token) => scanToken(env, chainId, token, signal).catch(() => null)))
  const nft = new Map<string, boolean>()
  await Promise.all(
    settled.map(async (report) => {
      if (report && ambiguous && report.sources.goplus !== 'ok' && report.verdict !== 'safe') {
        nft.set(report.address, await isErc721(env, chainId, report.address, signal))
      }
    }),
  )
  const reasons: Reason[] = []
  const reports: TokenReportSummary[] = []
  for (const report of settled) {
    if (!report) continue
    reports.push({
      address: report.address,
      score: report.score,
      verdict: report.verdict,
      reasons: report.reasons.map((reason) => reason.code),
      sources: report.sources,
    })
    if (report.verdict === 'safe') continue
    const isNft = nft.get(report.address) === true
    for (const reason of report.reasons) {
      if (reason.severity === 'info' || reason.code === 'TOKEN_DATA_PARTIAL') continue
      if (isNft && BYTECODE_PRIVILEGE.has(reason.code)) continue
      reasons.push({ code: reason.code, severity: reason.severity, message: `Token ${report.address}: ${reason.message}` })
    }
  }
  return { reasons, reports }
}

function chainProfileHasTokens(chainId: ChainId): boolean {
  return chainProfile(chainId).tokenReputation
}

/**
 * Token coverage is a complete GoPlus token record or a usable Honeypot.is simulation.
 * An incomplete GoPlus row does not cover the token. Dropping a token past the cap does not either.
 * GoPlus address_security must answer for every address that receives a right or an asset, and for a contract `to`.
 * Unknown code is treated as a contract. An address dropped by the address cap is a gap.
 * So is a call that was not recognised. ScamSniffer failure still caps a safe verdict.
 */
export function applyReputationCap(
  judged: { verdict: Verdict; score: number },
  providers: Providers,
  tokenGap: boolean,
): { verdict: Verdict; score: number; complete: boolean } {
  const complete = !tokenGap && providers.scamSniffer !== 'failed'
  if (complete || judged.verdict !== 'safe') return { ...judged, complete }
  return { verdict: 'warn', score: Math.min(judged.score, 85), complete: false }
}

export function worse(...states: ProviderState[]): ProviderState {
  if (states.includes('failed')) return 'failed'
  if (states.includes('answered')) return 'answered'
  return 'skipped'
}

function registryState(...states: RegistryState[]): Providers['registry'] {
  if (states.includes('failed')) return 'failed'
  if (states.includes('unconfigured')) return 'unconfigured'
  if (states.includes('answered')) return 'answered'
  return 'skipped'
}

function emptyTokens(): TokenReputation {
  return { reasons: [], uncovered: [], honeypot: 'skipped', goplus: 'skipped' }
}

function emptyAddresses(): AddressReputation {
  return { reasons: [], scamSniffer: 'skipped', goplus: 'skipped', goplusFailed: [] }
}

export function failedTokens(tokens: string[]): TokenReputation {
  return {
    reasons: [providerReason('Token reputation')],
    uncovered: unique(tokens),
    honeypot: 'failed',
    goplus: 'failed',
  }
}

/**
 * Whoever gets an allowance, a right, or an asset needs an address check, and so does a contract `to`.
 * A recipient GoPlus gave no answer for may be a flagged one, so it is a gap and never a pass.
 */
async function goplusAddressGap(
  env: AppEnv,
  tx: Tx,
  decoded: DecodedCall,
  sim: SimulationResult,
  reports: AddressReputation[],
  checked: Set<string>,
  signal: AbortSignal,
): Promise<boolean> {
  const failed = new Set(reports.flatMap((report) => report.goplusFailed))
  const sensitive = new Set<string>()
  for (const approval of [...decoded.approvals, ...sim.simulation.approvals]) {
    const spender = approval.spender.toLowerCase()
    if (isAddress(spender) && spender !== ZERO) sensitive.add(spender)
  }
  for (const address of [...decoded.spenders, ...sim.spenders]) {
    if (isAddress(address) && address !== ZERO && address !== tx.from.toLowerCase()) sensitive.add(address.toLowerCase())
  }
  if (tx.value > 0n || (await contractToNeedsAddress(env, tx, signal))) sensitive.add(tx.to.toLowerCase())
  for (const address of sensitive) {
    if (!checked.has(address) || failed.has(address)) return true
  }
  return false
}

async function contractToNeedsAddress(env: AppEnv, tx: Tx, signal: AbortSignal): Promise<boolean> {
  const selector = selectorOf(tx.data)
  if (selector.length === 0) return !knownEoa(await addressKind(env, tx, tx.to, signal))
  if (selector === TRANSFER || selector === TRANSFER_FROM || selector === SAFE_TRANSFER || selector === SAFE_TRANSFER_DATA) {
    const recipient = addressAt(tx.data, selector === TRANSFER ? 0 : 1)
    if (recipient && knownEoa(await addressKind(env, tx, recipient, signal))) return false
  }
  return !knownEoa(await addressKind(env, tx, tx.to, signal))
}

function knownEoa(kind: string): boolean {
  return kind === 'eoa' || kind === 'delegated'
}

async function addressKind(env: AppEnv, tx: Tx, address: string, signal: AbortSignal) {
  try {
    return codeKind(await getCode(env, tx.chainId, address, signal))
  } catch {
    return 'unknown' as const
  }
}

export function tokenDataUnavailableReason(chainId: ChainId): Reason {
  return { code: 'token_data_unavailable', severity: 'info', message: tokenDataUnavailable(chainId) }
}

export function unsupportedTestnet(): Reason {
  return { code: 'unsupported_on_testnet', severity: 'info', message: UNSUPPORTED_TESTNET }
}

export function parseTx(body: unknown): Tx {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key}.`)
  }
  if (!isChainId(record.chainId)) {
    throw new HttpError(400, CHAIN_ERROR)
  }
  const from = addressField(record.from, 'from')
  const to = addressField(record.to, 'to')
  const data = dataField(record.data)
  const value = valueField(record.value)
  const authorizations = authorizationsField(record.authorizationList)
  const known = parseKnownAddresses(record, evmAddress)
  return { chainId: record.chainId, from, to, data, value, ...(authorizations.length > 0 ? { authorizations } : {}), ...(known ? { known } : {}) }
}

/** The entries of an EIP-7702 `authorizationList`. Missing or empty means the transaction has none. */
function authorizationsField(value: unknown): Authorization[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HttpError(400, 'authorizationList must be an array.')
  if (value.length > AUTHORIZATION_CAP) throw new HttpError(400, `authorizationList holds at most ${AUTHORIZATION_CAP} entries.`)
  return value.map((entry: unknown) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new HttpError(400, 'authorizationList must hold objects.')
    return parseAuthorization(entry as Record<string, unknown>, 'Each authorizationList entry')
  })
}

const CHECK_TTL = 60

export interface CachedCheck {
  result: CheckResponse
  /** The JSON body. */
  encoded: string
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: EvmPolicyView
  hit: boolean
}

/**
 * runCheck behind the 60s request-hash cache that /check and /mcp share.
 * A provider miss must not sit in the cache, or the next identical request skips the retry.
 */
export async function cachedCheck(env: AppEnv, tx: Tx): Promise<CachedCheck> {
  const cacheKey = await cacheKeyOf(tx)
  const cached = await cacheGet(env.CACHE, cacheKey)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as CheckResponse & { policyView?: EvmPolicyView }
      return { result, encoded: JSON.stringify(result), hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView } = await judgeEvm(env, tx)
  const encoded = JSON.stringify(result)
  if (!result.reasons.some((reason) => reason.code === 'provider_failed')) {
    await cachePut(env.CACHE, cacheKey, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  }
  return { result, encoded, policyView, hit: false }
}

/** One log line per uncached check, so /check and /mcp traffic can be watched the same way. */
export function logCheck(route: 'check' | 'mcp', plan: string, tx: Tx, result: CheckResponse): void {
  console.log(
    JSON.stringify({
      route,
      plan,
      chainId: tx.chainId,
      verdict: result.verdict,
      score: result.score,
      complete: result.complete,
      mode: result.simulation.mode,
      reasons: result.reasons.map((reason) => reason.code),
    }),
  )
}

export async function requestHash(tx: Tx): Promise<string> {
  const base = `${tx.chainId}|${tx.from}|${tx.to}|${tx.data}|${tx.value.toString()}`
  // Appended only when present, so the hash of every other request (which agents sign) stays the same.
  return sha256(tx.authorizations?.length ? `${base}|7702:${tx.authorizations.map((item) => item.address).join(',')}` : base)
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/**
 * The request hash, plus what changes the answer but is not part of the hash agents sign: the chain of each EIP-7702
 * authorization, and the known addresses. Without either it is the plain hash.
 */
async function cacheKeyOf(tx: Tx): Promise<string> {
  const hash = await requestHash(tx)
  const chains = (tx.authorizations ?? []).some((item) => item.chainId !== null) ? `chains:${tx.authorizations?.map((item) => item.chainId).join(',')}` : ''
  const extra = [chains, knownKey(tx.known)].filter((part) => part !== '').join('|')
  return `check:${extra ? await sha256(`${hash}|${extra}`) : hash}`
}

async function settleSimulation(
  env: AppEnv,
  tx: Tx,
  decoded: DecodedCall,
  signal: AbortSignal,
): Promise<SimulationResult> {
  try {
    return await simulate(env, tx, decoded, signal)
  } catch {
    return {
      simulation: {
        mode: 'call',
        success: false,
        revertReason: 'simulation unavailable',
        assetChanges: [],
        approvals: decoded.approvals,
      },
      reasons: [...callModeReasons(tx), providerReason('Simulation')],
      tokens: [],
      spenders: [],
      undecoded: !isDecodedCall(tx),
    }
  }
}

export function dedupe(reasons: Reason[]): Reason[] {
  const seen = new Set<string>()
  const uniqueReasons: Reason[] = []
  for (const reason of reasons) {
    const key = `${reason.code}\n${reason.message}`
    if (seen.has(key)) continue
    seen.add(key)
    uniqueReasons.push(reason)
  }
  return uniqueReasons
}

export function judge(reasons: Reason[]): { verdict: Verdict; score: number } {
  let score = 100
  let verdict: Verdict = 'safe'
  for (const reason of reasons) {
    if (reason.severity === 'danger') {
      score -= 40
      verdict = 'danger'
    } else if (reason.severity === 'warn') {
      score -= 15
      if (verdict === 'safe') verdict = 'warn'
    }
  }
  if (score < 0) score = 0
  if (verdict === 'danger' && score > 30) score = 30
  return { verdict, score }
}

function unique(values: string[]): string[] {
  const out: string[] = []
  for (const value of values) {
    const address = value.toLowerCase()
    if (!isAddress(address) || out.includes(address)) continue
    out.push(address)
  }
  return out
}

function addressField(value: unknown, name: string): string {
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, `${name} must be a 20-byte hex address.`)
  const address = value.toLowerCase()
  if (address === ZERO) throw new HttpError(400, `${name} is the zero address.`)
  return address
}

function dataField(value: unknown): string {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]*$/.test(value) || value.length % 2 !== 0) {
    throw new HttpError(400, 'data must be even-length hex.')
  }
  return value.toLowerCase()
}

function valueField(value: unknown): bigint {
  let parsed: bigint
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'value is out of range.')
    parsed = BigInt(value)
  } else if (typeof value === 'string' && value.length > 0) {
    try {
      if (value.startsWith('0x') || value.startsWith('0X')) parsed = BigInt(value)
      else if (/^\d+$/.test(value)) parsed = BigInt(value)
      else throw new HttpError(400, 'value must be decimal or hex.')
    } catch (err) {
      if (err instanceof HttpError) throw err
      throw new HttpError(400, 'value is out of range.')
    }
  } else {
    throw new HttpError(400, 'value is required.')
  }
  if (parsed < 0n || parsed > MAX_UINT) throw new HttpError(400, 'value is out of range.')
  return parsed
}
