import { walletChecks, type WalletChecks } from './audit'
import { authorize } from './auth'
import { readOnly } from './cache'
import { chainProfile } from './chains'
import { HttpError, json } from './http'
import { readPolicy } from './policy'
import { allowRequest } from './ratelimit'
import { readRegistry, REGISTRIES } from './registry'
import { plainRpc, rpc, rpcMatchesChain } from './rpc'
import { cachedUsers } from './stats'
import { hubFacts } from './status'
import { readChecks, type ApiChecks } from './telemetry'
import { withTimeout } from './time'
import type { AppEnv, ChainId } from './types'

/**
 * Agent reputation: a deterministic, off-chain score for one agent wallet, for GET /reputation/:chainId/:address
 * and its badge. Not token or address risk: that is reputation.ts (GoPlus, ScamSniffer) and token.ts.
 *
 * Formula agent-rep-v1. Start at BASE (50), add bounded points, subtract penalties, cap, clamp to 0-100.
 *   + REP_AGENT_ID          10  holds a Binance Agent ID (chain 56)
 *   + REP_ACTIVATED         10  activated on CustosHub (chain 56)
 *   + REP_ACTIVATED_LONG     5  activated 30 days ago or more
 *   + REP_CHECKS_MANY      2/4  10+ / 50+ answered checks named this wallet (unauthenticated: light)
 *   + REP_ONCHAIN_LOGS     3/6  1+ / 10+ logCheck calls on CustosHub (self-reported, but costs gas)
 *   + REP_LOW_BLOCK_SHARE    5  10+ checks, BLOCK share under 5% and WARN share under 25%
 *   + REP_POLICY_SET         5  an owner-signed spending policy is set on this chain
 *   + REP_WALLET_HISTORY   2/5  nonce 10+ / 100+ on this chain
 *     (positive points sum to at most 50, so a perfect record is exactly 100)
 *   - REP_HIGH_BLOCK_SHARE 10/20  5+ checks and BLOCK share 20%+ / 50%+
 *   - REP_HIGH_WARN_SHARE   5     5+ checks and WARN share 50%+
 *   - REP_POLICY_VIOLATIONS 5/15  1+ / 5+ recorded checks on this chain with a POLICY_* danger reason
 *   - REP_REGISTRY_REPORTED 30/50 1+ / 3+ CustosRegistry reports against this address on this chain
 *   + REP_UNAUTHENTICATED_FLOOR  without a registry report, the check-based penalties (verdict mix, policy
 *     violations) never take the score below OK_MIN (50): they come from the unauthenticated `from` field.
 * Caps (REP_TIER_CAP, with the points it removes): 1+ registry report caps the score at 79 (at most ok), 3+ at 49
 * (risky). A source that should have answered and did not caps the score at 79: a partial read is never trusted.
 * Check-based points (REP_CHECKS_MANY, REP_LOW_BLOCK_SHARE) never carry a score from below TRUSTED_MIN to 80+: when
 * the score reaches 80 only because of them, it is capped at 79, the other direction of REP_UNAUTHENTICATED_FLOOR.
 * REP_CLAMPED lifts a negative total to 0. When scored, BASE + the sum of all reason points is the score.
 * Tiers: trusted 80-100, ok 50-79, risky 0-49.
 *
 * Unknown. A score needs MIN_EVIDENCE (2) of: activated on CustosHub, 1+ on-chain logCheck, nonce 10+. API checks
 * are never evidence. A registry report against the wallet is evidence enough on its own. Below that, tier is unknown and
 * score is null (REP_INSUFFICIENT_DATA): a new agent is not a bad agent. The reasons still list what was found,
 * but their points are not applied. An unavailable input is never counted as zero: it adds no points, is not
 * evidence, and is named by a REP_SOURCE_UNAVAILABLE reason.
 *
 * What it cannot prove. `from` in a check is not authenticated, so anyone can add checks that name any wallet, in
 * either direction. That is why check counts are never evidence, carry few points, their points never make a wallet
 * trusted, and their penalties stop at OK_MIN unless a registry report (an on-chain, staked act) agrees.
 * Custos never learns whether a wallet signed after a BLOCK, so this uses the share of BLOCK and WARN verdicts, not
 * "signed after a block". Agent ID, activation, and logCheck are read on chain 56 for every chainId: they describe
 * the wallet. Reports the wallet filed are not read (that needs a log scan per request): `not_applicable`.
 *
 * KV. This feature writes no KV at all, so address enumeration cannot spend the account's daily write budget. Answers
 * are kept in isolate memory (MEMORY_MS) and in the colo's Workers Cache (caches.default, REPUTATION_TTL, or
 * REPUTATION_DEGRADED_TTL when a source failed), which has no write quota. Every helper that would cache to KV on its
 * own (rpcMatchesChain, readRegistry) gets readOnly(). Concurrent misses for one key share one computation.
 * It does read KV. The global reads (the telemetry counters, 32 keys, and the stored GET /stats body, 1 key) are the
 * same for every wallet, so they are kept in isolate memory for MEMORY_MS too (sharedRead). A miss then costs about
 * 5-6 per-wallet KV reads (audit shard, policy, registry cache, chain-id cache) plus, at most once per MEMORY_MS per
 * isolate, the 33 global reads.
 */
export const REPUTATION_FORMULA = 'agent-rep-v1'
export const REPUTATION_TTL = 300
/** Cache lifetime (Workers Cache and the badge's max-age) for an answer where a source could not be read. */
export const REPUTATION_DEGRADED_TTL = 60
export const MEMORY_MS = 30_000
const MEMORY_MAX = 500
const READ_MS = 4_000

export const BASE = 50
export const TRUSTED_MIN = 80
export const OK_MIN = 50
export const MIN_EVIDENCE = 2
/** The verdict mix needs this many answered checks. Checks are never evidence for scoring. */
export const MIX_MIN_CHECKS = 5
export const EVIDENCE_NONCE = 10
export const LONG_ACTIVATION_DAYS = 30
const DAY = 86_400

export type Tier = 'trusted' | 'ok' | 'risky' | 'unknown'
export type SourceState = 'ok' | 'unavailable' | 'not_applicable'

export interface RepReason {
  code: string
  impact: 'positive' | 'negative' | 'neutral'
  points: number
  message: string
}

export interface RepInput<T> {
  value: T | null
  available: boolean
  source: string
}

export interface ReputationSources {
  agentId: SourceState
  hub: SourceState
  activations: SourceState
  apiChecks: SourceState
  auditTrail: SourceState
  registry: SourceState
  policy: SourceState
  nonce: SourceState
  reportsFiled: SourceState
}

/** What the score is computed from. Null is "could not be read" (or not applicable), never zero. */
export interface ReputationFacts {
  hasAgentId: boolean | null
  activated: boolean | null
  /** Unix seconds. */
  activatedAt: number | null
  checks: ApiChecks | null
  onchainLogs: number | null
  registryReports: number | null
  policySet: boolean | null
  policyViolations: number | null
  txCount: number | null
}

export interface Reputation {
  chainId: ChainId
  address: string
  score: number | null
  tier: Tier
  reasons: RepReason[]
  inputs: {
    hasAgentId: RepInput<boolean>
    activated: RepInput<boolean>
    activatedAt: RepInput<string>
    apiChecks: RepInput<ApiChecks>
    blockShare: RepInput<number>
    warnShare: RepInput<number>
    onchainLogChecks: RepInput<number>
    registryReports: RepInput<number>
    reportsFiled: RepInput<number>
    policySet: RepInput<boolean>
    policyViolations: RepInput<number>
    txCount: RepInput<number>
  }
  sources: ReputationSources
  formula: typeof REPUTATION_FORMULA
  updatedAt: string
  cached: boolean
}

const SOURCE_NAMES: Record<keyof ReputationSources, string> = {
  agentId: 'Agent ID balance',
  hub: 'CustosHub status',
  activations: 'Activation list',
  apiChecks: 'API check counts',
  auditTrail: 'Audit trail',
  registry: 'CustosRegistry',
  policy: 'Spending policy',
  nonce: 'Transaction count',
  reportsFiled: 'Reports filed',
}

/** Pure and deterministic: the same facts, sources, and time always give the same answer. */
export function scoreReputation(
  facts: ReputationFacts,
  sources: ReputationSources,
  now: number,
): { score: number | null; tier: Tier; reasons: RepReason[] } {
  const reasons: RepReason[] = []
  const add = (code: string, points: number, message: string) =>
    reasons.push({ code, impact: points > 0 ? 'positive' : points < 0 ? 'negative' : 'neutral', points, message })

  if (facts.hasAgentId === true) add('REP_AGENT_ID', 10, 'Holds a Binance Agent ID on BNB Smart Chain.')
  if (facts.activated === true) {
    add('REP_ACTIVATED', 10, 'Activated on CustosHub (BNB Smart Chain).')
    if (facts.activatedAt !== null && now - facts.activatedAt >= LONG_ACTIVATION_DAYS * DAY) {
      add('REP_ACTIVATED_LONG', 5, `Activated ${Math.floor((now - facts.activatedAt) / DAY)} days ago (${LONG_ACTIVATION_DAYS}+).`)
    }
  }
  // Penalties from checks: `from` is not authenticated, so anyone can produce these. Summed for the floor below.
  let checkPenalty = 0
  const penalize = (code: string, points: number, message: string) => { checkPenalty += points; add(code, points, message) }
  // Points from checks: same unauthenticated source. Summed for the trusted cap below.
  let checkBonus = 0
  const credit = (code: string, points: number, message: string) => { checkBonus += points; add(code, points, message) }
  const checks = facts.checks
  if (checks) {
    const total = checks.total
    if (total >= 50) credit('REP_CHECKS_MANY', 4, `${total} answered checks named this wallet (50+). "from" is not authenticated, so this counts little.`)
    else if (total >= 10) credit('REP_CHECKS_MANY', 2, `${total} answered checks named this wallet (10+). "from" is not authenticated, so this counts little.`)
    if (total >= MIX_MIN_CHECKS) {
      const block = checks.danger / total
      const warn = checks.warn / total
      if (block >= 0.5) penalize('REP_HIGH_BLOCK_SHARE', -20, `${pct(block)} of its checks were BLOCK (50%+).`)
      else if (block >= 0.2) penalize('REP_HIGH_BLOCK_SHARE', -10, `${pct(block)} of its checks were BLOCK (20%+).`)
      if (warn >= 0.5) penalize('REP_HIGH_WARN_SHARE', -5, `${pct(warn)} of its checks were WARN (50%+).`)
      if (total >= 10 && block < 0.05 && warn < 0.25) {
        credit('REP_LOW_BLOCK_SHARE', 5, `${pct(block)} BLOCK and ${pct(warn)} WARN over ${total} checks.`)
      }
    }
  }
  const logs = facts.onchainLogs
  if (logs !== null && logs >= 10) add('REP_ONCHAIN_LOGS', 6, `${logs} checks recorded on-chain with logCheck (10+). Self-reported, but each costs gas.`)
  else if (logs !== null && logs >= 1) add('REP_ONCHAIN_LOGS', 3, `${logs} check${logs === 1 ? '' : 's'} recorded on-chain with logCheck. Self-reported, but each costs gas.`)
  if (facts.policySet === true) add('REP_POLICY_SET', 5, 'The owner signed a spending policy for this chain.')
  const violations = facts.policyViolations
  if (violations !== null && violations >= 5) penalize('REP_POLICY_VIOLATIONS', -15, `${violations} recorded checks broke its spending policy (5+).`)
  else if (violations !== null && violations >= 1) penalize('REP_POLICY_VIOLATIONS', -5, `${violations} recorded check${violations === 1 ? '' : 's'} broke its spending policy.`)
  const reports = facts.registryReports
  if (reports !== null && reports >= 3) add('REP_REGISTRY_REPORTED', -50, `${reports} CustosRegistry reports against this address (3+). The tier is at most risky.`)
  else if (reports !== null && reports >= 1) add('REP_REGISTRY_REPORTED', -30, `${reports} CustosRegistry report${reports === 1 ? '' : 's'} against this address. The tier is at most ok.`)
  const nonce = facts.txCount
  if (nonce !== null && nonce >= 100) add('REP_WALLET_HISTORY', 5, `Sent ${nonce} transactions on this chain (100+).`)
  else if (nonce !== null && nonce >= 10) add('REP_WALLET_HISTORY', 2, `Sent ${nonce} transactions on this chain (10+).`)

  const missing = (Object.keys(sources) as (keyof ReputationSources)[]).filter((name) => sources[name] === 'unavailable')
  for (const name of missing) add('REP_SOURCE_UNAVAILABLE', 0, `${SOURCE_NAMES[name]} could not be read. Its input adds nothing and is not counted as zero.`)

  // API checks are never evidence: anyone can send checks that name any wallet.
  const evidence = [
    facts.activated === true,
    logs !== null && logs >= 1,
    nonce !== null && nonce >= EVIDENCE_NONCE,
  ].filter(Boolean).length
  const reported = reports !== null && reports >= 1
  if (!reported && evidence < MIN_EVIDENCE) {
    add('REP_INSUFFICIENT_DATA', 0, `Not enough evidence to score (${evidence} of ${MIN_EVIDENCE} needed: activation, an on-chain logCheck, nonce ${EVIDENCE_NONCE}+; API checks do not count). Points above are not applied.`)
    return { score: null, tier: 'unknown', reasons }
  }

  let score = BASE + reasons.reduce((sum, reason) => sum + reason.points, 0)
  // Unauthenticated check penalties alone never make a wallet risky: only a registry report can.
  if (!reported && checkPenalty < 0 && score < OK_MIN) {
    const floor = Math.min(OK_MIN, score - checkPenalty)
    if (floor > score) {
      add('REP_UNAUTHENTICATED_FLOOR', floor - score, `Check-based penalties come from unauthenticated "from" fields, so without a registry report they cannot take the score below ${OK_MIN}.`)
      score = floor
    }
  }
  let cap = 100
  const why: string[] = []
  if (reports !== null && reports >= 3) { cap = OK_MIN - 1; why.push('3+ registry reports') }
  else if (reported) { cap = TRUSTED_MIN - 1; why.push('a registry report') }
  if (missing.length > 0) { cap = Math.min(cap, TRUSTED_MIN - 1); why.push('a source could not be read') }
  // Unauthenticated check points alone never make a wallet trusted: they cannot carry a score from below 80 to 80+.
  if (checkBonus > 0 && score >= TRUSTED_MIN && score - checkBonus < TRUSTED_MIN) {
    cap = Math.min(cap, TRUSTED_MIN - 1)
    why.push(`check-based points (unauthenticated "from" fields), without which the score is below ${TRUSTED_MIN}`)
  }
  if (score > cap) {
    add('REP_TIER_CAP', cap - score, `Capped at ${cap} because of ${why.join(' and ')}.`)
    score = cap
  }
  if (score < 0) {
    add('REP_CLAMPED', -score, 'The total was below 0, so it is clamped to 0.')
    score = 0
  }
  return { score, tier: tierOf(score), reasons }
}

export function tierOf(score: number): Exclude<Tier, 'unknown'> {
  return score >= TRUSTED_MIN ? 'trusted' : score >= OK_MIN ? 'ok' : 'risky'
}

function pct(share: number): string {
  return `${Math.round(share * 100)}%`
}

export function reputationKey(chainId: ChainId, address: string): string {
  return `reputation:v1:${chainId}:${address.toLowerCase()}`
}

let memory = new Map<string, { until: number; body: Omit<Reputation, 'cached'> }>()
let flights = new Map<string, Promise<Reputation>>()
type Shared = { until: number; value: Promise<unknown> }
let shared = new WeakMap<object, Map<string, Shared>>()

/** Forgets what this isolate holds. For tests. */
export function resetReputationCaches(): void {
  memory = new Map()
  flights = new Map()
  shared = new WeakMap()
}

/**
 * A global KV read (the same for every wallet), kept in isolate memory for MEMORY_MS per KV namespace, so a cache
 * miss does not read it again. Concurrent callers share one read. A null or failed read is not kept: the next miss
 * reads again, so an outage is not remembered.
 */
async function sharedRead<T>(kv: object | undefined, name: string, now: number, read: () => Promise<T | null>): Promise<T | null> {
  if (!kv) return read()
  let reads = shared.get(kv)
  if (!reads) shared.set(kv, (reads = new Map()))
  const held = reads.get(name)
  if (held && now < held.until) return held.value as Promise<T | null>
  const value = read()
  const entry: Shared = { until: now + MEMORY_MS, value }
  reads.set(name, entry)
  const forget = () => { if (reads.get(name) === entry) reads.delete(name) }
  value.then((result) => { if (result === null) forget() }, forget)
  return value
}

/** A private URL used only as a Cache API key. It is never fetched. */
export function reputationCacheUrl(chainId: ChainId, address: string): string {
  return `https://reputation-cache.custos.invalid/${REPUTATION_FORMULA}/${chainId}/${address.toLowerCase()}`
}

/** The colo's Workers Cache (caches.default), or null where there is none (tests, node). Costs no KV writes. */
function edgeCache(): Cache | null {
  try {
    const store = (globalThis as { caches?: { default?: Cache } }).caches
    return store?.default ?? null
  } catch {
    return null
  }
}

function degradedAnswer(body: Omit<Reputation, 'cached'>): boolean {
  return Object.values(body.sources).includes('unavailable')
}

/** Isolate memory, then the Workers Cache. Never computes, never writes. Null is a miss. */
export async function peekReputation(chainId: ChainId, rawAddress: string, now = Date.now()): Promise<Reputation | null> {
  const address = rawAddress.toLowerCase()
  const key = reputationKey(chainId, address)
  const held = memory.get(key)
  if (held && now < held.until) return { ...held.body, cached: true }
  const cache = edgeCache()
  if (!cache) return null
  try {
    const hit = await cache.match(reputationCacheUrl(chainId, address))
    if (!hit) return null
    const body = (await hit.json()) as Omit<Reputation, 'cached'>
    if (!body || body.formula !== REPUTATION_FORMULA || body.address !== address || body.chainId !== chainId) return null
    remember(key, body, now)
    return { ...body, cached: true }
  } catch {
    // A failing or corrupt cache is a miss.
    return null
  }
}

/**
 * Isolate memory, then the Workers Cache, then a fresh read. Writes no KV at all: answers go to isolate memory
 * and caches.default (REPUTATION_TTL, or REPUTATION_DEGRADED_TTL when a source failed). Never throws for a source failure.
 */
export async function agentReputation(env: AppEnv, chainId: ChainId, rawAddress: string, now = Date.now()): Promise<Reputation> {
  const address = rawAddress.toLowerCase()
  const key = reputationKey(chainId, address)
  const held = memory.get(key)
  if (held && now < held.until) return { ...held.body, cached: true }
  const running = flights.get(key)
  if (running) return running
  const work = (async (): Promise<Reputation> => {
    const hit = await peekReputation(chainId, address, now)
    if (hit) return hit
    const body = await computeReputation(env, chainId, address, now)
    const ttl = degradedAnswer(body) ? REPUTATION_DEGRADED_TTL : REPUTATION_TTL
    remember(key, body, now)
    const cache = edgeCache()
    if (cache) {
      await cache.put(reputationCacheUrl(chainId, address), new Response(JSON.stringify(body), {
        headers: { 'content-type': 'application/json', 'cache-control': `public, max-age=${ttl}` },
      })).catch(() => undefined)
    }
    return { ...body, cached: false }
  })()
  flights.set(key, work)
  try {
    return await work
  } finally {
    flights.delete(key)
  }
}

function remember(key: string, body: Omit<Reputation, 'cached'>, now: number): void {
  if (memory.size >= MEMORY_MAX) memory.delete(memory.keys().next().value as string)
  memory.set(key, { until: now + MEMORY_MS, body })
}

export type ReputationLookup = { ok: true; reputation: Reputation } | { ok: false; limited: true }

/**
 * The one entry point for HTTP and hosted MCP. A cached answer is served without spending the rate limit; only a
 * fresh computation is limited, by REPUTATION_LIMIT, then STATS_LIMIT, then CHECK_LIMIT.
 */
export async function lookupReputation(request: Request, env: AppEnv, chainId: ChainId, address: string): Promise<ReputationLookup> {
  const cached = await peekReputation(chainId, address)
  if (cached) return { ok: true, reputation: cached }
  if (!(await allowRequest(env.REPUTATION_LIMIT ?? env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return { ok: false, limited: true }
  return { ok: true, reputation: await agentReputation(env, chainId, address) }
}

/** Reads every input once. KV is written by nobody here: helpers that cache get readOnly(). */
export async function computeReputation(env: AppEnv, chainId: ChainId, address: string, now = Date.now()): Promise<Omit<Reputation, 'cached'>> {
  const quiet: AppEnv = { ...env, CACHE: readOnly(env.CACHE) }
  const registryApplies = chainProfile(chainId).registry !== 'unsupported' && REGISTRIES[chainId] !== null
  const [hub, users, trail, registry, policy, nonce] = await Promise.all([
    hubFacts(quiet, address, READ_MS),
    sharedRead(env.CACHE, 'users', now, () => cachedUsers(quiet.CACHE)).catch(() => null),
    walletChecks(quiet, address).catch(() => null),
    registryApplies
      ? readRegistry(quiet, chainId, address).then((view) => safeNumber(view.reportCount)).catch(() => null)
      : Promise.resolve(null),
    readPolicy(quiet.CACHE, chainId, address).then((stored) => stored?.policy != null).catch(() => null),
    readNonce(quiet, chainId, address),
  ])
  const user = users?.find((row) => row.address.toLowerCase() === address) ?? null
  const activated = user ? true : hub.isProtected
  const recorded = trail !== null && (user !== null || activated === true || trail.checks.length > 0)
  // When activation could not be read, nobody knows whether the trail should hold this wallet: unavailable, not "not applicable".
  const trailState: SourceState = trail === null ? 'unavailable' : recorded ? 'ok' : activated === null ? 'unavailable' : 'not_applicable'

  let checks: ApiChecks | null = user?.apiChecks ?? null
  let checksSource = 'GET /stats body (KV stats:body, apiChecks), all chains'
  if (!checks) {
    const counters = await sharedRead(env.CACHE, 'checks', now, () => readChecks(quiet.CACHE))
    checks = counters ? await counters.forWallet(address).catch(() => null) : null
    checksSource = 'telemetry counters (KV stats:checks:*), all chains'
  }
  if (!checks && trail && trail.checks.length > 0) {
    checks = auditCounts(trail)
    checksSource = 'audit trail (KV audit:v1:*), newest 100 checks, all chains'
  }
  const violations = recorded && trail ? policyViolations(trail, chainId) : null

  const sources: ReputationSources = {
    agentId: hub.hasAgentId === null ? 'unavailable' : 'ok',
    hub: hub.isProtected === null || hub.checkCount === null ? 'unavailable' : 'ok',
    activations: users === null ? 'unavailable' : 'ok',
    apiChecks: checks === null ? 'unavailable' : 'ok',
    auditTrail: trailState,
    registry: !registryApplies ? 'not_applicable' : registry === null ? 'unavailable' : 'ok',
    policy: policy === null ? 'unavailable' : 'ok',
    nonce: nonce === null ? 'unavailable' : 'ok',
    reportsFiled: 'not_applicable',
  }
  const facts: ReputationFacts = {
    hasAgentId: hub.hasAgentId,
    activated,
    activatedAt: user?.timestamp ?? null,
    checks,
    onchainLogs: hub.checkCount,
    registryReports: registry,
    policySet: policy,
    policyViolations: violations,
    txCount: nonce,
  }
  const { score, tier, reasons } = scoreReputation(facts, sources, Math.floor(now / 1000))
  const share = (part: number) => (checks && checks.total > 0 ? Math.round((part / checks.total) * 1000) / 1000 : null)
  return {
    chainId,
    address,
    score,
    tier,
    reasons,
    inputs: {
      hasAgentId: input(hub.hasAgentId, 'eth_call balanceOf on Binance Agent ID 0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F (chain 56)'),
      activated: input(activated, 'eth_call isProtected on CustosHub 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 (chain 56), or the stored GET /stats list'),
      activatedAt: {
        value: user?.timestamp ? new Date(user.timestamp * 1000).toISOString() : null,
        available: user?.timestamp != null,
        source: 'Activated event time in the stored GET /stats body (KV stats:body)',
      },
      apiChecks: input(checks, `${checksSource}. "from" is not authenticated. A floor, not an exact count: a wallet beyond a full telemetry shard (WALLET_SHARD_MAX) is not counted and reads as 0`),
      blockShare: input(checks ? share(checks.danger) : null, 'BLOCK (danger) verdicts / answered checks, same source as apiChecks'),
      warnShare: input(checks ? share(checks.warn) : null, 'WARN verdicts / answered checks, same source as apiChecks'),
      onchainLogChecks: input(hub.checkCount, 'eth_call checkCount on CustosHub (chain 56), self-reported with logCheck'),
      registryReports: input(registry, registryApplies ? `reportCount on CustosRegistry ${REGISTRIES[chainId]} (chain ${chainId})` : `not applicable: chain ${chainId} has no CustosRegistry`),
      reportsFiled: input<number>(null, 'not read: reports filed by a wallet need a log scan per request'),
      policySet: input(policy, `KV policy:${chainId}:${address}`),
      policyViolations: input(violations, recorded
        ? `audit trail (KV audit:v1:*), checks on chain ${chainId} with a POLICY_* danger reason`
        : trailState === 'unavailable'
          ? 'unavailable: the audit trail or the activation status could not be read'
          : 'not applicable: the audit trail records only wallets activated on CustosHub'),
      txCount: input(nonce, `eth_getTransactionCount (latest) on chain ${chainId}`),
    },
    sources,
    formula: REPUTATION_FORMULA,
    updatedAt: new Date(now).toISOString(),
  }
}

function input<T>(value: T | null, source: string): RepInput<T> {
  return { value, available: value !== null, source }
}

function safeNumber(value: bigint): number {
  return value > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(value)
}

function auditCounts(trail: WalletChecks): ApiChecks {
  const count = (verdict: string) => trail.checks.filter((check) => check.verdict === verdict).length
  return { total: trail.checks.length, safe: count('SAFE'), warn: count('WARN'), danger: count('BLOCK') }
}

/** POLICY_UNAVAILABLE is Custos failing to read a policy, not the agent breaking one. */
export function policyViolations(trail: WalletChecks, chainId: ChainId): number {
  return trail.checks.filter((check) => check.chainId === chainId && check.reasons.some((reason) =>
    reason.code.startsWith('POLICY_') && reason.code !== 'POLICY_UNAVAILABLE' && reason.severity === 'danger')).length
}

async function readNonce(env: AppEnv, chainId: ChainId, address: string): Promise<number | null> {
  return withTimeout(async (signal) => {
    const url = plainRpc(env, chainId)
    if (!(await rpcMatchesChain(env, chainId, url, signal))) throw new Error('rpc chain mismatch')
    const result = await rpc(url, 'eth_getTransactionCount', [address, 'latest'], signal)
    if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{1,13}$/.test(result)) throw new Error('nonce shape')
    return Number(result)
  }, READ_MS, 'nonce').catch(() => null)
}

const TIER_COLOR: Record<Tier, string> = { trusted: '#1f8f4e', ok: '#2f6fca', risky: '#c93838', unknown: '#6b7280' }

export function escapeXml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' })[char] ?? char)
}

/** A static badge: no script, no link, no external reference. Every text is escaped. */
export function reputationBadge(rep: Pick<Reputation, 'tier' | 'score'>): string {
  const tier: Tier = rep.tier in TIER_COLOR ? rep.tier : 'unknown'
  const value = tier === 'unknown' || rep.score === null ? 'unknown' : `${tier} ${Math.round(rep.score)}`
  const label = 'Custos'
  const left = 54
  const right = Math.max(44, Math.round(value.length * 6.6) + 14)
  const width = left + right
  const title = escapeXml(`Custos agent reputation: ${value}`)
  const text = escapeXml(value)
  return [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="20" viewBox="0 0 ${width} 20" role="img" aria-label="${title}">`,
    `<title>${title}</title>`,
    `<rect width="${width}" height="20" rx="3" fill="${TIER_COLOR[tier]}"/>`,
    `<rect width="${left}" height="20" rx="3" fill="#1a060c"/>`,
    `<rect x="${left - 3}" width="3" height="20" fill="#1a060c"/>`,
    `<g fill="#ffffff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">`,
    `<text x="${left / 2}" y="14">${escapeXml(label)}</text>`,
    `<text x="${left + right / 2}" y="14">${text}</text>`,
    '</g>',
    '</svg>',
  ].join('')
}

/** Shown instead of a broken image when the badge cannot be drawn (bad path, rate limit, failure). Static, no input. */
export const UNAVAILABLE_BADGE = [
  '<svg xmlns="http://www.w3.org/2000/svg" width="128" height="20" viewBox="0 0 128 20" role="img" aria-label="Custos agent reputation: unavailable">',
  '<title>Custos agent reputation: unavailable</title>',
  '<rect width="128" height="20" rx="3" fill="#6b7280"/>',
  '<rect width="54" height="20" rx="3" fill="#1a060c"/>',
  '<rect x="51" width="3" height="20" fill="#1a060c"/>',
  '<g fill="#ffffff" font-family="Verdana,DejaVu Sans,sans-serif" font-size="11" text-anchor="middle">',
  '<text x="27" y="14">Custos</text>',
  '<text x="91" y="14">unavailable</text>',
  '</g>',
  '</svg>',
].join('')

const PATH = /^\/reputation\/(\d+)\/(0x[0-9a-fA-F]{40})(\/badge\.svg)?$/

function svg(body: string, status: number, maxAge: number): Response {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'image/svg+xml; charset=utf-8',
      'cache-control': `public, max-age=${maxAge}`,
      'content-security-policy': "default-src 'none'",
      'x-content-type-options': 'nosniff',
    },
  })
}

/**
 * GET /reputation/:chainId/:address and GET /reputation/:chainId/:address/badge.svg. Every response, errors
 * included, is readable from any origin. handle() then runs withCors, which echoes a site origin and sets Vary.
 * Badge errors are an "unavailable" SVG so an embedded <img> never breaks.
 */
export async function reputationRoute(request: Request, env: AppEnv, url: URL): Promise<Response> {
  const badge = url.pathname.endsWith('/badge.svg')
  let response: Response
  try {
    response = await reputationResponse(request, env, url, badge)
  } catch (err) {
    const status = err instanceof HttpError ? err.status : 500
    if (!(err instanceof HttpError)) console.error(JSON.stringify({ error: 'reputation' }))
    response = badge
      ? svg(UNAVAILABLE_BADGE, status, REPUTATION_DEGRADED_TTL)
      : json({ error: err instanceof HttpError ? err.message : 'Reputation lookup failed.' }, status)
  }
  // Public, read-only, and credential-free: any site may embed the badge or read the JSON, errors included.
  response.headers.set('access-control-allow-origin', '*')
  response.headers.set('cross-origin-resource-policy', 'cross-origin')
  return response
}

async function reputationResponse(request: Request, env: AppEnv, url: URL, badge: boolean): Promise<Response> {
  if (request.method !== 'GET') throw new HttpError(404, 'Not found.')
  authorize(request)
  const match = PATH.exec(url.pathname)
  const chainId = match?.[1] === undefined ? null : Number(match[1])
  if (!match?.[2] || (chainId !== 56 && chainId !== 97 && chainId !== 8453)) {
    throw new HttpError(400, 'Use /reputation/{chainId}/{address} with chainId 56, 97, or 8453 and a 20-byte hex address.')
  }
  if (/^0x0{40}$/.test(match[2])) throw new HttpError(400, 'Address is the zero address.')
  const found = await lookupReputation(request, env, chainId, match[2])
  if (!found.ok) throw new HttpError(429, 'Rate limit exceeded.')
  const rep = found.reputation
  const degraded = degradedAnswer(rep)
  if (badge) return svg(reputationBadge(rep), 200, degraded ? REPUTATION_DEGRADED_TTL : REPUTATION_TTL)
  const response = json(rep)
  response.headers.set('cache-control', 'public, max-age=60')
  return response
}
