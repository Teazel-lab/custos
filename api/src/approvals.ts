import { isAddress, MAX_UINT, padAddress, strip0x, UNLIMITED_EXACT } from './abi'
import { FIRST_SPAN, logPlans, mainPairs, mainTokens, type LogPlan } from './approvallogs'
import { cacheGet, cachePut } from './cache'
import { cappedJson } from './capped'
import { chainProfile } from './chains'
import { bulkGoPlus, fetchGoPlus, goplusCoolingDown, isCode, ProviderError } from './goplus'
import { keccak256 } from './keccak'
import { REGISTRIES, REPORT_COUNT } from './registry'
import { buildRevokeTx, type ApprovalKind, type RevokeTx } from './revoke'
import { codeKind, plainRpc, rpcMatchesChain } from './rpc'
import { knownSpender } from './spenders'
import { scanKey } from './token'
import type { AppEnv, ChainId, Reason } from './types'

/**
 * Approval kill switch: what a wallet has approved, how risky each approval is, and the unsigned
 * revoke transaction for each. Custos never signs or sends anything.
 *
 * Sources (free only):
 *   GoPlus  v2 token_approval_security, nft721_approval_security, nft1155_approval_security (chains 56, 8453, 1, 42161 and 137; not 97, Arc 5042, Elysium 99901, Robinhood Chain 4663, HyperEVM 999, Avalanche 43114, Optimism 10, World Chain 480 or peaq 3338, which GoPlus does not list for approvals).
 *   RPC     eth_call allowance / isApprovedForAll confirm the approval is still live (the authority for
 *           the amount), eth_getCode finds EOA spenders. Sent as JSON-RPC batches. When GoPlus is not
 *           available, or does not list a kind of approval on a chain (NFTs on Base, ERC-1155 on BSC), a bounded
 *           eth_getLogs scan of recent blocks (Approval and ApprovalForAll with the owner as topic 1) supplies the
 *           candidates, with ranges the RPC of each chain accepts (approvallogs.ts). On a chain without GoPlus the main
 *           tokens are also asked for their allowance to well known spenders, which finds old approvals too.
 *   Custos registry  reportCount(spender) on chains 56 and 97. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq have none.
 *
 * Risk (deterministic):
 *   high    spender reported in the Custos registry, flagged malicious by GoPlus, or an EOA (no code).
 *   medium  unlimited ERC-20 allowance (>= 2^255), unverified spender contract, risky token
 *           (GoPlus token flag or a cached Custos token scan that is not safe), or an NFT approve-for-all
 *           to a spender that is neither a known router nor trusted by GoPlus.
 *   low     everything else.
 * "Risky" means high or medium. At most MAX_APPROVALS approvals are checked.
 */
export const MAX_APPROVALS = 50
export const APPROVALS_TTL = 180
/** KV rejects an expiration under 60 seconds. */
export const APPROVALS_DEGRADED_TTL = 60
/** Blocks scanned by the eth_getLogs fallback. Small enough for public RPC limits. */
export const LOG_WINDOW = FIRST_SPAN
const LOG_CAP = 500
const RPC_BATCH = 40
/** Bytes of one answer. A full batch of the largest contracts is about 2 MB, and LOG_CAP logs are far less. */
const MAX_ANSWER = 8_000_000
const TIMEOUT_MS = 15_000
/** An allowance at or above this is treated as unlimited (2^255). */
export const UNLIMITED_THRESHOLD = 1n << 255n
export const isUnlimitedAllowance = (n: bigint): boolean => n >= UNLIMITED_THRESHOLD || UNLIMITED_EXACT.has(n)

const ALLOWANCE = '0xdd62ed3e'
const IS_APPROVED_FOR_ALL = '0xe985e9c5'
const GET_APPROVED = '0x081812fc'
const SUPPORTS_INTERFACE_1155 = '0x01ffc9a7d9b67a26' + '0'.repeat(56)
const sig = (text: string) => '0x' + keccak256(new TextEncoder().encode(text)).slice(2)
const APPROVAL_TOPIC = sig('Approval(address,address,uint256)')
const APPROVAL_FOR_ALL_TOPIC = sig('ApprovalForAll(address,address,bool)')

export type RiskLevel = 'high' | 'medium' | 'low'
export type GoPlusState = 'ok' | 'unavailable' | 'rate_limited'

export interface ApprovalItem {
  kind: ApprovalKind
  token: string
  tokenSymbol?: string
  tokenName?: string
  spender: string
  spenderName?: string
  /** True only when spenderName comes from the Custos allowlist. GoPlus names are unverified claims. */
  spenderNameVerified?: boolean
  /** ERC-721 single-token approval: the token id (decimal). approvedForAll is false for these. */
  tokenId?: string
  /** ERC-20 allowance as a decimal string of raw units. Null for NFTs, or when it could not be read. */
  allowance: string | null
  unlimited: boolean
  approvedForAll: boolean
  risk: RiskLevel
  reasons: Reason[]
  revokeTx: RevokeTx
}

export interface ApprovalsReport {
  chainId: ChainId
  owner: string
  approvals: ApprovalItem[]
  summary: { total: number; risky: number }
  sources: { goplus: GoPlusState; rpc: 'ok' | 'partial' | 'unavailable'; registry: 'ok' | 'unavailable' }
  partial: boolean
  /** Why the list may be incomplete. Empty when partial is false. */
  notes: string[]
  updatedAt: string
}

interface Candidate {
  kind: ApprovalKind
  token: string
  spender: string
  tokenName?: string
  tokenSymbol?: string
  spenderName?: string
  /** ERC-721 single-token approval (decimal token id). */
  tokenId?: string
  /** GoPlus's amount text, kept only as a fallback when the allowance call fails. */
  goplusAmount?: string
  /** GoPlus said the approval is not active. */
  goplusInactive?: boolean
  tokenFlagged: boolean
  maliciousSpender: boolean
  unverifiedSpender: boolean
  trustedSpender: boolean
  /** From logs: the approval may have been revoked since, so only a confirming RPC read keeps it. */
  needsConfirm: boolean
  /** From logs: ERC-721 or ERC-1155 is not known yet. */
  kindGuess: boolean
  /** Only a guess that there may be an allowance. A read that fails is not worth a word. */
  isProbe?: true
}

export function approvalsKey(chainId: ChainId, owner: string): string {
  return `approvals:${chainId}:${owner.toLowerCase()}`
}

export async function listApprovals(
  callerEnv: AppEnv,
  chainId: ChainId,
  rawOwner: string,
  options: { fresh?: boolean; signal?: AbortSignal } = {},
): Promise<ApprovalsReport> {
  // Three GoPlus calls each time, and anyone can ask for a fresh list, so a rate limit here must not reach /check.
  const env = bulkGoPlus(callerEnv)
  const owner = rawOwner.toLowerCase()
  const key = approvalsKey(chainId, owner)
  if (!options.fresh) {
    const hit = await cacheGet(env.CACHE, key)
    if (hit !== null) {
      try {
        return JSON.parse(hit) as ApprovalsReport
      } catch {
        // A corrupt entry is a miss.
      }
    }
  }
  const timeout = AbortSignal.timeout(TIMEOUT_MS)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  const notes: string[] = []

  const goplus = await loadGoPlus(env, chainId, owner, signal)
  if (goplus.skipped > 0) notes.push('Some single-item NFT approvals could not be read and are not shown.')
  const candidates = new Map<string, Candidate>()
  for (const candidate of goplus.candidates) candidates.set(candidateKey(candidate), candidate)

  let rpcFailed = false
  let url: string | null = null
  try {
    url = plainRpc(env, chainId)
    if (!(await rpcMatchesChain(env, chainId, url, signal))) url = null
  } catch {
    url = null
  }
  if (url === null) rpcFailed = true

  const isCovered = chainProfile(chainId).approvalReputation
  const chainName = chainProfile(chainId).name
  if (goplus.state !== 'ok' || goplus.uncovered.length > 0) {
    const scan = url === null ? null : await scanLogs(env, chainId, url, owner, signal)
    if (scan === null) rpcFailed = true
    // A kind GoPlus did answer for is not taken from logs as well: the two describe the same approvals.
    const wanted = (candidate: Candidate) => goplus.state !== 'ok' || (candidate.kind !== 'erc20' && goplus.uncovered.length > 0)
    for (const candidate of (scan?.found ?? []).filter(wanted)) if (!candidates.has(candidateKey(candidate))) candidates.set(candidateKey(candidate), candidate)
    const reach = scan === null
      ? 'The logs of recent blocks could not be read either, so approvals may be missing.'
      : scan.byToken
        ? `Custos looked at the last ${scan.blocks.toLocaleString('en-US')} blocks for approvals of the main tokens only.`
        : `Only approvals from the last ${scan.blocks.toLocaleString('en-US')} blocks can be found.`
    if (goplus.state === 'rate_limited') notes.push(`GoPlus is rate limited. ${reach}`)
    else if (goplus.state === 'unavailable' && isCovered) notes.push(`GoPlus approval data is unavailable. ${reach}`)
    else if (goplus.state === 'unavailable') notes.push(`GoPlus does not list approvals on ${chainName}. ${reach} The main tokens were also asked about well known spenders, whatever the age of the approval.`)
    else notes.push(`GoPlus has no answer for ${goplus.uncovered.map((kind) => (kind === 'erc721' ? 'ERC-721' : 'ERC-1155')).join(' and ')} approvals here. ${scan?.byToken ? 'The public node does not search logs without a contract, so approvals of whole NFT collections may be missing.' : reach}`)
  }

  let list = [...candidates.values()]
  if (list.length > MAX_APPROVALS) {
    // Flagged approvals first, then GoPlus rows, then log rows, so the cap never drops the riskiest ones.
    const priority = (c: Candidate) => (c.maliciousSpender || c.tokenFlagged ? 0 : c.needsConfirm ? 2 : 1)
    list = list.sort((a, b) => priority(a) - priority(b)).slice(0, MAX_APPROVALS)
    notes.push(`More than ${MAX_APPROVALS} approvals were found. Only the first ${MAX_APPROVALS} (flagged ones first) were checked.`)
  }

  if (goplus.state !== 'ok' && url !== null) {
    const seen = new Set(list.map(candidateKey))
    for (const pair of mainPairs(chainId)) if (!seen.has(candidateKey({ kind: 'erc20', ...pair }))) list.push({ ...fromLog(pair.token, pair.spender, false), isProbe: true })
  }
  const chain = url === null ? emptyChain() : await readChain(chainId, url, owner, list, signal)
  if (chain.failed) rpcFailed = true
  const registryConfigured = REGISTRIES[chainId] !== null
  const registryOk = registryConfigured && url !== null && chain.registryComplete

  const tokens = [...new Set(list.map((c) => c.token))]
  const risky = new Map(await Promise.all(tokens.map(async (token) => [token, await cachedTokenRisky(env, chainId, token)] as const)))
  const approvals: ApprovalItem[] = []
  for (const candidate of list) {
    const item = assess(chainId, candidate, chain, risky.get(candidate.token) === true)
    if (item) approvals.push(item)
  }
  const order: Record<RiskLevel, number> = { high: 0, medium: 1, low: 2 }
  approvals.sort((a, b) => order[a.risk] - order[b.risk])

  const rpc: ApprovalsReport['sources']['rpc'] = url === null || chain.unreachable ? 'unavailable' : rpcFailed ? 'partial' : 'ok'
  if (rpc !== 'ok') notes.push('Some on-chain reads failed, so some approvals could not be confirmed or checked.')
  if (registryConfigured && !registryOk) notes.push('The Custos registry could not be read for every spender.')
  const partial = notes.length > 0

  const report: ApprovalsReport = {
    chainId,
    owner,
    approvals,
    summary: { total: approvals.length, risky: approvals.filter((item) => item.risk !== 'low').length },
    sources: { goplus: goplus.state, rpc, registry: registryOk ? 'ok' : 'unavailable' },
    partial,
    notes,
    updatedAt: new Date().toISOString(),
  }
  // A scan cut short by the deadline is that caller's timeout, not the wallet's state.
  if (!signal.aborted) await cachePut(env.CACHE, key, JSON.stringify(report), partial ? APPROVALS_DEGRADED_TTL : APPROVALS_TTL)
  return report
}

function candidateKey(c: { kind: ApprovalKind; token: string; spender: string; tokenId?: string }): string {
  return `${c.kind === 'erc20' ? 'erc20' : 'nft'}:${c.token}:${c.spender}${c.tokenId === undefined ? '' : `:${c.tokenId}`}`
}

// ---------------------------------------------------------------- GoPlus

const GOPLUS_FEEDS: Array<{ kind: ApprovalKind; path: string }> = [
  { kind: 'erc20', path: 'token_approval_security' },
  { kind: 'erc721', path: 'nft721_approval_security' },
  { kind: 'erc1155', path: 'nft1155_approval_security' },
]

/** "Main chain does not exist!", and the code GoPlus gives for a feed it does not serve on a chain (read 26 Dec 2026). */
const NOT_COVERED = [2018, 2029]

async function loadGoPlus(
  env: AppEnv,
  chainId: ChainId,
  owner: string,
  signal: AbortSignal,
): Promise<{ state: GoPlusState; candidates: Candidate[]; skipped: number; /** NFT kinds GoPlus does not answer for on this chain or for this wallet. */ uncovered: ApprovalKind[] }> {
  if (!chainProfile(chainId).approvalReputation) return { state: 'unavailable', candidates: [], skipped: 0, uncovered: [] }
  try {
    // An optional reader does not feed a provider that /check depends on while it is cooling down.
    if (await goplusCoolingDown(env)) return { state: 'rate_limited', candidates: [], skipped: 0, uncovered: [] }
  } catch {
    return { state: 'unavailable', candidates: [], skipped: 0, uncovered: [] }
  }
  const settled = await Promise.allSettled(
    GOPLUS_FEEDS.map((feed) =>
      fetchGoPlus(env, `https://api.gopluslabs.io/api/v2/${feed.path}/${chainId}?addresses=${owner}`, signal),
    ),
  )
  const candidates: Candidate[] = []
  const skipped = { count: 0 }
  const uncovered: ApprovalKind[] = []
  let state: GoPlusState = 'ok'
  settled.forEach((outcome, index) => {
    const feed = GOPLUS_FEEDS[index] as (typeof GOPLUS_FEEDS)[number]
    if (outcome.status === 'rejected') {
      const limited =
        outcome.reason instanceof ProviderError &&
        (isCode(outcome.reason.code, 4029) || outcome.reason.status === 429 || /rate limited/i.test(outcome.reason.detail))
      if (limited) state = 'rate_limited'
      else if (feed.kind !== 'erc20' && outcome.reason instanceof ProviderError && NOT_COVERED.some((code) => isCode((outcome.reason as ProviderError).code, code))) uncovered.push(feed.kind)
      else if (state === 'ok') state = 'unavailable'
      return
    }
    candidates.push(...parseGoPlus(feed.kind, outcome.value.result, skipped))
  })
  return { state, candidates, skipped: skipped.count, uncovered }
}

/** Defensive: GoPlus returns strings, numbers and booleans interchangeably for flags. */
function flag(value: unknown): boolean {
  return value === 1 || value === '1' || value === true
}

function nonEmpty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0
  return typeof value === 'string' && value.trim() !== '' && value !== '0'
}

/** Controls, bidi overrides/isolates and zero-width or invisible characters, which could spoof a name. */
const INVISIBLE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800\u3164\uFFA0\u115F\u1160]/gu

/** Names come from a third party and reach the UI and an LLM. Strip controls and invisible characters, and cap them. */
export function cleanText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.replace(INVISIBLE, '').trim().slice(0, 64)
  return text === '' ? undefined : text
}

function parseGoPlus(kind: ApprovalKind, result: unknown, skipped: { count: number }): Candidate[] {
  if (!Array.isArray(result)) return []
  const out: Candidate[] = []
  for (const row of result) {
    if (!row || typeof row !== 'object') continue
    const token = row as Record<string, unknown>
    const address = String(token.token_address ?? token.nft_address ?? '').toLowerCase()
    if (!isAddress(address) || !Array.isArray(token.approved_list)) continue
    for (const entry of token.approved_list) {
      if (!entry || typeof entry !== 'object') continue
      const approval = entry as Record<string, unknown>
      const spender = String(approval.approved_contract ?? approval.approved_address ?? '').toLowerCase()
      if (!isAddress(spender)) continue
      const info = (approval.address_info && typeof approval.address_info === 'object' ? approval.address_info : {}) as Record<string, unknown>
      const status = approval.approved_status
      // GoPlus lists approve(spender, tokenId) next to setApprovalForAll. approved_for_all 0 marks the single-token kind.
      let tokenId: string | undefined
      if (kind === 'erc721' && approval.approved_for_all !== undefined && !flag(approval.approved_for_all)) {
        const id = String(approval.approved_token_id ?? '')
        if (!/^\d{1,78}$/.test(id) || BigInt(id) >= 1n << 256n) {
          skipped.count += 1
          continue
        }
        tokenId = BigInt(id).toString()
      }
      out.push({
        kind,
        token: address,
        spender,
        ...(tokenId === undefined ? {} : { tokenId }),
        tokenName: cleanText(token.token_name ?? token.nft_name),
        tokenSymbol: cleanText(token.token_symbol ?? token.nft_symbol),
        spenderName: cleanText(info.contract_name) ?? cleanText(info.tag),
        goplusAmount: typeof approval.approved_amount === 'string' ? approval.approved_amount : undefined,
        goplusInactive: kind !== 'erc20' && (status === 0 || status === '0' || status === false),
        tokenFlagged: nonEmpty(token.malicious_behavior),
        maliciousSpender: flag(info.doubt_list) || flag(info.malicious_address) || nonEmpty(info.malicious_behavior),
        unverifiedSpender: info.is_contract !== undefined && !flag(info.is_contract) ? false : info.is_open_source !== undefined && !flag(info.is_open_source),
        trustedSpender: flag(info.trust_list),
        needsConfirm: false,
        kindGuess: false,
      })
    }
  }
  return out
}

// ---------------------------------------------------------------- RPC

interface BatchCall {
  method: 'eth_call' | 'eth_getCode'
  params: unknown[]
}

/** JSON-RPC batch. One subrequest per chunk. An item error is null. A transport failure throws. */
async function rpcBatch(url: string, calls: BatchCall[], signal: AbortSignal): Promise<Array<string | null>> {
  const results: Array<string | null> = []
  for (let start = 0; start < calls.length; start += RPC_BATCH) {
    const chunk = calls.slice(start, start + RPC_BATCH)
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(chunk.map((call, id) => ({ jsonrpc: '2.0', id, method: call.method, params: call.params }))),
      signal,
    })
    if (!response.ok) throw new Error(`rpc http ${response.status}`)
    const body = (await cappedJson(response, MAX_ANSWER)) as unknown
    if (!Array.isArray(body)) throw new Error('rpc batch unsupported')
    const byId = new Map<number, string | null>()
    for (const item of body) {
      if (!item || typeof item !== 'object') continue
      const { id, result, error } = item as { id?: unknown; result?: unknown; error?: unknown }
      if (typeof id === 'number') byId.set(id, !error && typeof result === 'string' ? result : null)
    }
    for (let id = 0; id < chunk.length; id++) results.push(byId.get(id) ?? null)
  }
  return results
}

const fromLog = (token: string, spender: string, nft: boolean): Candidate => ({
  kind: nft ? 'erc721' : 'erc20', token, spender, tokenFlagged: false, maliciousSpender: false, unverifiedSpender: false, trustedSpender: false, needsConfirm: true, kindGuess: nft,
})

/**
 * The bounded eth_getLogs fallback: one query of LOG_WINDOW blocks on the chain's own RPC, then the fixed plans of
 * approvallogs.ts. The first one that answers in full counts. Null when every node refused or failed.
 */
async function scanLogs(env: AppEnv, chainId: ChainId, own: string, owner: string, signal: AbortSignal): Promise<{ found: Candidate[]; blocks: number; byToken: boolean } | null> {
  const plans: LogPlan[] = [{ rpc: null, span: LOG_WINDOW, chunks: 1 }, ...logPlans(chainId)]
  for (const plan of plans) {
    if (signal.aborted) return null
    const url = plan.rpc ?? own
    try {
      if (plan.rpc !== null && !(await rpcMatchesChain(env, chainId, url, signal))) continue
      const logs = await queryLogs(url, plan, owner, plan.byToken ? mainTokens(chainId) : null, signal)
      return { found: logs.slice(-LOG_CAP).flatMap(readLog), blocks: plan.span * plan.chunks, byToken: plan.byToken === true }
    } catch {
      // The next plan asks for less, or asks another node.
    }
  }
  return null
}

/** Oldest blocks first, so that LOG_CAP keeps the newest logs. Several queries go out as one batch, and an error in any of them fails all. */
async function queryLogs(url: string, plan: LogPlan, owner: string, tokens: string[] | null, signal: AbortSignal): Promise<unknown[]> {
  if (tokens?.length === 0) throw new Error('no tokens')
  const head = await jsonRpc(url, 'eth_blockNumber', [], signal)
  if (typeof head !== 'string') throw new Error('rpc head')
  const latest = BigInt(head)
  const filter = (from: bigint, to: bigint | 'latest') => ({
    fromBlock: '0x' + (from > 0n ? from : 0n).toString(16), toBlock: to === 'latest' ? to : '0x' + to.toString(16),
    topics: [[APPROVAL_TOPIC, APPROVAL_FOR_ALL_TOPIC], '0x' + padAddress(owner)], ...(tokens ? { address: tokens } : {}),
  })
  const span = BigInt(plan.span)
  if (plan.chunks === 1) {
    const logs = await jsonRpc(url, 'eth_getLogs', [filter(latest - span, 'latest')], signal)
    if (!Array.isArray(logs)) throw new Error('rpc logs')
    return logs
  }
  // Both ends count, and nodes refuse a range that is one block too long.
  const ranges = Array.from({ length: plan.chunks }, (_, i) => [latest - span * BigInt(i + 1) + 1n, latest - span * BigInt(i)] as const).filter(([, to]) => to >= 0n).reverse()
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify(ranges.map(([from, to], id) => ({ jsonrpc: '2.0', id, method: 'eth_getLogs', params: [filter(from, to)] }))),
  })
  if (!response.ok) throw new Error(`rpc http ${response.status}`)
  const body = (await cappedJson(response, MAX_ANSWER)) as unknown
  if (!Array.isArray(body) || body.length !== ranges.length) throw new Error('rpc batch unsupported')
  return (body as { result?: unknown }[]).flatMap((item) => (Array.isArray(item?.result) ? (item.result as unknown[]) : rejectLogs()))
}

const rejectLogs = (): never => {
  throw new Error('rpc logs')
}

function readLog(log: unknown): Candidate[] {
  const { address, topics } = (log ?? {}) as { address?: unknown; topics?: unknown }
  if (typeof address !== 'string' || !isAddress(address) || !Array.isArray(topics) || topics.length !== 3) return []
  const [topic0, , spenderTopic] = topics as string[]
  if (typeof spenderTopic !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(spenderTopic)) return []
  const nft = topic0 === APPROVAL_FOR_ALL_TOPIC
  if (!nft && topic0 !== APPROVAL_TOPIC) return []
  return [fromLog(address.toLowerCase(), '0x' + spenderTopic.slice(-40).toLowerCase(), nft)]
}

async function jsonRpc(url: string, method: string, params: unknown[], signal: AbortSignal): Promise<unknown> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal,
  })
  if (!response.ok) throw new Error(`rpc http ${response.status}`)
  const body = (await cappedJson(response, MAX_ANSWER)) as { result?: unknown; error?: unknown }
  if (body.error) throw new Error('rpc error')
  return body.result
}

interface ChainFacts {
  allowance: Map<string, bigint>
  approvedForAll: Map<string, boolean>
  /** getApproved(tokenId) == spender, per single-token candidate. */
  tokenApproved: Map<string, boolean>
  is1155: Map<string, boolean>
  code: Map<string, ReturnType<typeof codeKind>>
  reports: Map<string, bigint>
  registryComplete: boolean
  failed: boolean
  /** The batch request itself failed, so no read answered. */
  unreachable: boolean
}

function emptyChain(): ChainFacts {
  return {
    allowance: new Map(), approvedForAll: new Map(), tokenApproved: new Map(), is1155: new Map(), code: new Map(), reports: new Map(),
    registryComplete: false, failed: true, unreachable: false,
  }
}

const word = (hex: string | null): bigint | null => {
  if (hex === null) return null
  const body = strip0x(hex)
  return /^[0-9a-fA-F]{64}$/.test(body) ? BigInt('0x' + body) : null
}

async function readChain(chainId: ChainId, url: string, owner: string, list: Candidate[], signal: AbortSignal): Promise<ChainFacts> {
  const facts = emptyChain()
  facts.failed = false
  const calls: BatchCall[] = []
  const apply: Array<(value: string | null) => void> = []
  const add = (call: BatchCall, handler: (value: string | null) => void) => {
    calls.push(call)
    apply.push(handler)
  }
  const ownerWord = padAddress(owner)
  const spenders = [...new Set(list.map((c) => c.spender))]
  const registry = REGISTRIES[chainId]
  let registryMissing = false
  for (const c of list) {
    const k = candidateKey(c)
    if (c.kind === 'erc20') {
      add({ method: 'eth_call', params: [{ to: c.token, data: ALLOWANCE + ownerWord + padAddress(c.spender) }, 'latest'] }, (v) => {
        const n = word(v)
        if (n !== null) facts.allowance.set(k, n)
        else if (!c.isProbe) facts.failed = true
      })
    } else if (c.tokenId !== undefined) {
      add({ method: 'eth_call', params: [{ to: c.token, data: GET_APPROVED + BigInt(c.tokenId).toString(16).padStart(64, '0') }, 'latest'] }, (v) => {
        const n = word(v)
        if (n === null) facts.failed = true
        else facts.tokenApproved.set(k, n === BigInt(c.spender))
      })
    } else {
      add({ method: 'eth_call', params: [{ to: c.token, data: IS_APPROVED_FOR_ALL + ownerWord + padAddress(c.spender) }, 'latest'] }, (v) => {
        const n = word(v)
        if (n === null) facts.failed = true
        else facts.approvedForAll.set(k, n !== 0n)
      })
      if (c.kindGuess) {
        add({ method: 'eth_call', params: [{ to: c.token, data: SUPPORTS_INTERFACE_1155 }, 'latest'] }, (v) => {
          const n = word(v)
          if (n !== null) facts.is1155.set(c.token, n === 1n)
        })
      }
    }
  }
  for (const spender of spenders) {
    add({ method: 'eth_getCode', params: [spender, 'latest'] }, (v) => {
      if (v === null) facts.failed = true
      else facts.code.set(spender, codeKind(v))
    })
    if (registry) {
      add({ method: 'eth_call', params: [{ to: registry, data: REPORT_COUNT + padAddress(spender) }, 'latest'] }, (v) => {
        const n = word(v)
        if (n === null) registryMissing = true
        else facts.reports.set(spender, n)
      })
    }
  }
  if (calls.length === 0) {
    facts.registryComplete = true
    return facts
  }
  try {
    const results = await rpcBatch(url, calls, signal)
    results.forEach((value, index) => apply[index]?.(value))
  } catch {
    return { ...emptyChain(), failed: true, unreachable: true }
  }
  facts.registryComplete = registry !== null && !registryMissing
  return facts
}

// ---------------------------------------------------------------- risk

function assess(chainId: ChainId, c: Candidate, chain: ChainFacts, cachedRisky: boolean): ApprovalItem | null {
  const k = candidateKey(c)
  const nft = c.kind !== 'erc20'
  const single = c.tokenId !== undefined
  let kind = c.kind
  if (c.kindGuess && chain.is1155.get(c.token)) kind = 'erc1155'

  let allowance: bigint | null = null
  let approvedForAll = false
  let incomplete = false
  if (!nft) {
    const live = chain.allowance.get(k)
    if (live !== undefined) allowance = live
    else if (c.needsConfirm) return null
    else {
      incomplete = true
      const text = c.goplusAmount?.trim()
      if (text && text.toLowerCase() === 'unlimited') allowance = MAX_UINT
      else if (text && /^\d{1,78}$/.test(text)) allowance = BigInt(text)
    }
    if (allowance === 0n) return null
  } else if (single) {
    const live = chain.tokenApproved.get(k)
    let active = live === true
    if (live === undefined) {
      if (c.needsConfirm || c.goplusInactive) return null
      incomplete = true
      active = true
    }
    if (!active) return null
  } else {
    const live = chain.approvedForAll.get(k)
    if (live !== undefined) approvedForAll = live
    else if (c.needsConfirm || c.goplusInactive) return null
    else {
      incomplete = true
      approvedForAll = true
    }
    if (!approvedForAll) return null
  }
  const unlimited = !nft && allowance !== null && isUnlimitedAllowance(allowance)

  const reasons: Reason[] = []
  const code = chain.code.get(c.spender)
  const reported = (chain.reports.get(c.spender) ?? 0n) > 0n
  const eoa = code === 'eoa' || code === 'delegated'
  if (code === undefined) incomplete = true
  if (REGISTRIES[chainId] !== null && !chain.reports.has(c.spender)) incomplete = true

  if (reported) {
    reasons.push({
      code: 'APPROVAL_SPENDER_REPORTED',
      severity: 'danger',
      message: `The Custos registry has ${chain.reports.get(c.spender)} report(s) on this spender.`,
    })
  }
  if (c.maliciousSpender) {
    reasons.push({ code: 'APPROVAL_SPENDER_MALICIOUS', severity: 'danger', message: 'GoPlus flags this spender as malicious or doubtful.' })
  }
  if (eoa) {
    reasons.push({
      code: 'APPROVAL_SPENDER_EOA',
      severity: 'danger',
      message: 'The spender has no contract code. A normal protocol is a contract, so an account that can pull your tokens is a red flag.',
    })
  }
  if (c.unverifiedSpender && !eoa) {
    reasons.push({ code: 'APPROVAL_SPENDER_UNVERIFIED', severity: 'warn', message: 'The spender contract is not verified (source code not published).' })
  }
  if (unlimited) {
    reasons.push({ code: 'APPROVAL_UNLIMITED', severity: 'warn', message: 'Unlimited token allowance. The spender can move the whole balance, now and later.' })
  }
  const known = knownSpender(chainId, c.spender)
  const trusted = known !== null || c.trustedSpender
  if (single) {
    reasons.push({
      code: 'APPROVAL_NFT_TOKEN',
      severity: trusted ? 'info' : 'warn',
      message: `Approval of one item (token id ${c.tokenId}): the spender can move that item.`,
    })
  } else if (nft) {
    reasons.push({
      code: 'APPROVAL_NFT_ALL',
      severity: trusted ? 'info' : 'warn',
      message: 'Operator approval for the whole collection: the spender can move every item you hold in it.',
    })
  }
  const tokenRisky = c.tokenFlagged || cachedRisky
  if (tokenRisky) {
    reasons.push({ code: 'APPROVAL_TOKEN_RISKY', severity: 'warn', message: 'The approved token is flagged as risky.' })
  }
  if (incomplete) {
    reasons.push({
      code: 'APPROVAL_DATA_PARTIAL',
      severity: 'info',
      message: 'Some checks for this approval could not be completed, so its risk may be understated.',
    })
  }

  let risk: RiskLevel = 'low'
  if (reported || c.maliciousSpender || eoa) risk = 'high'
  else if (unlimited || (c.unverifiedSpender && !eoa) || tokenRisky || (nft && !trusted)) risk = 'medium'

  const item: ApprovalItem = {
    kind,
    token: c.token,
    spender: c.spender,
    allowance: allowance === null ? null : allowance.toString(),
    unlimited,
    approvedForAll,
    risk,
    reasons,
    revokeTx: buildRevokeTx(chainId, { kind, token: c.token, spender: c.spender, ...(single ? { tokenId: c.tokenId } : {}) }),
  }
  if (single) item.tokenId = c.tokenId
  if (c.tokenSymbol) item.tokenSymbol = c.tokenSymbol
  if (c.tokenName) item.tokenName = c.tokenName
  const spenderName = known ?? c.spenderName
  if (spenderName) item.spenderName = spenderName
  // Only the local allowlist is a verified name. GoPlus names are the contract's own claim.
  if (known) item.spenderNameVerified = true
  return item
}

/** Reads the existing token scan cache only. It never starts a scan. */
async function cachedTokenRisky(env: AppEnv, chainId: ChainId, token: string): Promise<boolean> {
  const hit = await cacheGet(env.CACHE, scanKey(chainId, token))
  if (hit === null) return false
  try {
    const verdict = (JSON.parse(hit) as { verdict?: unknown }).verdict
    return verdict === 'warn' || verdict === 'danger'
  } catch {
    return false
  }
}
