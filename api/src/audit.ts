import { isAddress } from './abi'
import { EXAMPLE_SENDER, type Background } from './telemetry'
import { isChainId } from './chains'
import type { AppEnv, ChainId, CheckResponse, KvStore, Severity, Tx, Verdict } from './types'
import { cachedActivations } from './stats'

/**
 * Per-wallet audit trail: every answered check that named an activated wallet as `from`, for
 * GET /v1/wallets/:address/checks and the website's /wallet/:address page.
 *
 * Stored per check: time, chain, target, verdict, score, `complete`, route (api or mcp), and the
 * reasons (code, severity, message, trimmed). Not stored: calldata, value, IPs, User-Agents,
 * simulation details. `from` is not authenticated: an entry says that a check named this wallet,
 * not that its owner sent it. Only wallets that are activated on CustosHub (chain 56) are recorded,
 * on every chain. "Activated" means listed in the stored GET /stats body (`verified.users`), which the
 * cron keeps current every 5 minutes, so checks in the first minutes after an activation may be missed. History starts when this Worker version was deployed. Earlier checks were never
 * stored with their details, so they cannot be backfilled.
 *
 * Storage. AUDIT_SHARDS keys in the existing CACHE namespace, `audit:v1:<n>`, chosen by the first hex
 * digit of the wallet. No new binding. Each key holds the newest MAX_CHECKS_PER_WALLET checks of each
 * wallet in it, and older ones are counted in `dropped`.
 *
 * KV write budget. Nothing is written in the request. Checks wait in the isolate for COALESCE_MS
 * and then go out in one read and one write per shard, from waitUntil. Each shard counts its own
 * writes per UTC day over all isolates (`writers`), and stops at SHARD_DAILY_WRITE_CAP, so the feature
 * adds at most AUDIT_SHARDS * SHARD_DAILY_WRITE_CAP = 160 writes a day, plus the overshoot that a
 * stale read allows (as in verdicts.ts). Checks after the cap are not recorded until the next UTC
 * day. The activated list is one KV read of the stored /stats body per isolate per ACTIVATIONS_TTL,
 * and no RPC. Once it is loaded, a check by a wallet that is not on it costs no I/O and no waitUntil.
 *
 * Failures. A failed or corrupt read skips the write, so an outage never wipes the stored log. A
 * failed write loses that batch. KV has no compare-and-set and a read can be about 60 seconds old,
 * so an isolate carries what it wrote in the last RECENT_MS into its next write of that shard. Lost
 * entries beyond that are possible, so the log is a floor, not a complete record.
 */
export const AUDIT_SHARDS = 4
export const SHARD_DAILY_WRITE_CAP = 40
export const MAX_CHECKS_PER_WALLET = 100
export const MAX_WALLETS_PER_SHARD = 100
/** Over all wallets in one shard. The oldest checks go first. */
export const MAX_CHECKS_PER_SHARD = 3_000
export const MAX_REASONS = 8
export const MAX_MESSAGE = 240
export const COALESCE_MS = 2_000
export const RECENT_MS = 120_000
/** A write that takes longer than this was probably cancelled with its request. */
const LEASE_MS = 10_000
/** How long an isolate trusts the activated list it read. */
export const ACTIVATIONS_TTL = 60_000
/** With the lookup and LEASE_MS this stays under the 30 seconds that waitUntil allows. */
const MAX_TURNS = 8

export type AuditVerdict = 'SAFE' | 'WARN' | 'BLOCK'

export interface AuditReason {
  code: string
  severity: Severity
  message: string
}

export interface AuditCheck {
  /** Random, to tell apart checks of one target in the same millisecond. */
  id: string
  timestamp: string
  chainId: ChainId
  target: string
  verdict: AuditVerdict
  score: number
  complete: boolean
  via: 'api' | 'mcp'
  reasons: AuditReason[]
}

/** Short keys: a shard can hold thousands. */
interface StoredCheck {
  n: string
  t: string
  c: ChainId
  to: string
  v: AuditVerdict
  s: number
  k: boolean
  via: 'api' | 'mcp'
  r: [string, Severity, string][]
}

export interface StoredAudit {
  /** First write of this shard. Nothing before it was recorded. */
  startedAt: string | null
  updatedAt: string | null
  day: string
  writers: Record<string, number>
  wallets: Record<string, { dropped: number; checks: StoredCheck[] }>
}

export interface WalletChecks {
  wallet: string
  /** When recording started for this wallet's shard. Null before anything was recorded there. */
  recordingSince: string | null
  /** Last write of this wallet's shard. */
  updatedAt: string | null
  /** Checks in `checks`. */
  count: number
  /** Older checks that were recorded and later removed to stay under the caps. */
  dropped: number
  /** Newest first. */
  checks: AuditCheck[]
}

interface Item { wallet: string; check: StoredCheck }

interface ShardState {
  pending: Item[]
  nextWrite: number
  spent: { day: string; writes: number }
  /** What this isolate wrote lately, to carry over a stale read. */
  recent: { until: number; item: Item }[]
}

let shards = new Map<number, ShardState>()
let isolate = ''
let activations: { until: number; wallets: Promise<Set<string>>; known: Set<string> | null } | null = null

/** Forgets what this isolate holds. For tests. */
export function resetAuditCaches(): void {
  shards = new Map()
  isolate = ''
  activations = null
}

/** Shared by concurrent callers. A failed read is an empty list until it expires: nothing is written then. */
function activated(kv: KvStore): Promise<Set<string>> {
  if (!activations || Date.now() >= activations.until) {
    const next: NonNullable<typeof activations> = {
      until: Date.now() + ACTIVATIONS_TTL,
      known: null,
      wallets: cachedActivations(kv).catch(() => new Set<string>()).then((set) => {
        next.known = set
        return set
      }),
    }
    activations = next
  }
  return activations.wallets
}

export function auditKey(shard: number): string {
  return `audit:v1:${shard}`
}

export function shardOf(wallet: string): number {
  return parseInt(wallet.charAt(2), 16) % AUDIT_SHARDS
}

const VERDICT_NAMES: Record<Verdict, AuditVerdict> = { safe: 'SAFE', warn: 'WARN', danger: 'BLOCK' }

/**
 * Queues the record behind the response. It cannot throw into the check or delay it, and it makes
 * no I/O in the request.
 */
export function trackAudit(
  ctx: Background | undefined,
  env: AppEnv,
  tx: Pick<Tx, 'chainId' | 'from' | 'to'>,
  result: Pick<CheckResponse, 'verdict' | 'score' | 'complete' | 'reasons'>,
  via: 'api' | 'mcp',
): void {
  try {
    if (!ctx || !env.CACHE) return
    if (typeof tx.from !== 'string' || typeof tx.to !== 'string' || !isAddress(tx.from) || !isAddress(tx.to)) return
    const wallet = tx.from.toLowerCase()
    if (wallet === EXAMPLE_SENDER || /^0x0{40}$/.test(wallet)) return
    // A loaded list makes most checks free: no I/O and no background work.
    if (activations && Date.now() < activations.until && activations.known && !activations.known.has(wallet)) return
    const verdict = VERDICT_NAMES[result.verdict]
    if (!verdict || !isChainId(tx.chainId)) return
    const check: StoredCheck = {
      n: crypto.randomUUID().slice(0, 8),
      t: new Date().toISOString(),
      c: tx.chainId,
      to: tx.to.toLowerCase(),
      v: verdict,
      s: Number.isFinite(result.score) ? Math.max(0, Math.min(100, Math.round(result.score))) : 0,
      k: result.complete === true,
      via,
      r: (Array.isArray(result.reasons) ? result.reasons : []).slice(0, MAX_REASONS).flatMap((reason) =>
        reason && typeof reason.code === 'string' && SEVERITIES.includes(reason.severity)
          ? [[reason.code.slice(0, 64), reason.severity, String(reason.message ?? '').slice(0, MAX_MESSAGE)] as [string, Severity, string]]
          : []),
    }
    ctx.waitUntil(recordCheck(env, { wallet, check }))
  } catch {
    // The check already has its answer.
  }
}

/** Never rejects. */
async function recordCheck(env: AppEnv, item: Item): Promise<void> {
  try {
    if (!(await activated(env.CACHE)).has(item.wallet)) return
    await commit(env.CACHE, shardOf(item.wallet), item)
  } catch {
    // Lost. The log is a floor.
  }
}

function stateOf(shard: number): ShardState {
  let state = shards.get(shard)
  if (!state) {
    state = { pending: [], nextWrite: 0, spent: { day: '', writes: 0 }, recent: [] }
    shards.set(shard, state)
  }
  return state
}

/** Same coalescing as verdicts.ts: every request waits on its own timer and can do the write itself. */
async function commit(kv: KvStore, shard: number, item: Item): Promise<void> {
  const state = stateOf(shard)
  if (state.pending.length === 0) state.nextWrite = Math.max(state.nextWrite, Date.now() + COALESCE_MS)
  state.pending.push(item)
  for (let turn = 0; turn < MAX_TURNS && state.pending.includes(item); turn++) {
    const wait = state.nextWrite - Date.now()
    if (wait <= 0) return flush(kv, shard, state)
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, COALESCE_MS)))
  }
  state.pending = state.pending.filter((other) => other !== item)
}

/** Never rejects. One read, and one write when the read worked and the cap allows it. */
async function flush(kv: KvStore, shard: number, state: ShardState): Promise<void> {
  const batch = state.pending
  state.pending = []
  state.nextWrite = Date.now() + LEASE_MS
  try {
    if (await write(kv, shard, state, batch)) {
      const until = Date.now() + RECENT_MS
      state.recent = [...state.recent.filter((entry) => Date.now() < entry.until), ...batch.map((item) => ({ until, item }))]
    }
  } catch {
    // A failed write may have landed. Either way the batch is not retried.
  } finally {
    state.nextWrite = Date.now() + COALESCE_MS
  }
}

/** True when the batch was written. Throws when KV does, or when the stored value is corrupt. */
async function write(kv: KvStore, shard: number, state: ShardState, batch: Item[]): Promise<boolean> {
  const now = new Date().toISOString()
  const day = now.slice(0, 10)
  if (state.spent.day !== day) state.spent = { day, writes: 0 }
  if (state.spent.writes >= SHARD_DAILY_WRITE_CAP) return false
  const record = parseAudit(await kv.get(auditKey(shard)))
  const carried = state.recent.filter((entry) => Date.now() < entry.until).map((entry) => entry.item)
  for (const item of carried) addCheck(record, item, true)
  let added = 0
  for (const item of batch) if (addCheck(record, item, false)) added += 1
  if (added === 0) return false
  trimShard(record)
  isolate ||= crypto.randomUUID().slice(0, 8)
  const writers = record.day === day ? { ...record.writers } : {}
  writers[isolate] = Math.max(writers[isolate] ?? 0, state.spent.writes)
  if (Object.values(writers).reduce((sum, count) => sum + count, 0) >= SHARD_DAILY_WRITE_CAP) {
    state.spent.writes = SHARD_DAILY_WRITE_CAP
    return false
  }
  // Counted before the attempt: a write that fails may still be billed.
  state.spent.writes = writers[isolate] = (writers[isolate] ?? 0) + 1
  const first = batch.reduce((min, { check }) => (check.t < min ? check.t : min), now)
  const next: StoredAudit = { startedAt: record.startedAt ?? first, updatedAt: now, day, writers, wallets: record.wallets }
  await kv.put(auditKey(shard), JSON.stringify(next))
  return true
}

function sameCheck(a: StoredCheck, b: StoredCheck): boolean {
  return a.n === b.n && a.t === b.t
}

/**
 * False for a check that is already there, and for a new wallet in a full shard. A carried check
 * that is older than everything a full wallet keeps was dropped on purpose and is not added again.
 */
function addCheck(record: StoredAudit, { wallet, check }: Item, carried: boolean): boolean {
  let entry = record.wallets[wallet]
  if (entry?.checks.some((other) => sameCheck(other, check))) return false
  if (!entry) {
    if (Object.keys(record.wallets).length >= MAX_WALLETS_PER_SHARD) return false
    entry = record.wallets[wallet] = { dropped: 0, checks: [] }
  }
  if (carried && entry.checks.length >= MAX_CHECKS_PER_WALLET && check.t < (entry.checks[0]?.t ?? '')) return false
  entry.checks.push(check)
  // Lookups can finish out of order. The sort is stable.
  entry.checks.sort((a, b) => compare(a.t, b.t))
  if (entry.checks.length > MAX_CHECKS_PER_WALLET) {
    const extra = entry.checks.length - MAX_CHECKS_PER_WALLET
    entry.checks.splice(0, extra)
    entry.dropped += extra
  }
  return true
}

/** Drops the oldest checks of the shard until it is under MAX_CHECKS_PER_SHARD. */
function trimShard(record: StoredAudit): void {
  let total = Object.values(record.wallets).reduce((sum, entry) => sum + entry.checks.length, 0)
  while (total > MAX_CHECKS_PER_SHARD) {
    let oldest: { dropped: number; checks: StoredCheck[] } | null = null
    for (const entry of Object.values(record.wallets)) {
      const first = entry.checks[0]
      if (first && (!oldest || first.t < (oldest.checks[0]?.t ?? ''))) oldest = entry
    }
    if (!oldest) return
    oldest.checks.shift()
    oldest.dropped += 1
    total -= 1
  }
}

/** One KV read, no writes, no RPC. Throws when the shard cannot be read: an outage is not an empty log. */
export async function walletChecks(env: AppEnv, wallet: string): Promise<WalletChecks> {
  const record = parseAudit(await env.CACHE.get(auditKey(shardOf(wallet))))
  const entry = record.wallets[wallet]
  const checks = (entry?.checks ?? []).map(publicCheck).reverse()
  return {
    wallet,
    recordingSince: record.startedAt,
    updatedAt: record.updatedAt,
    count: checks.length,
    dropped: entry?.dropped ?? 0,
    checks,
  }
}

function publicCheck(check: StoredCheck): AuditCheck {
  return {
    id: check.n,
    timestamp: check.t,
    chainId: check.c,
    target: check.to,
    verdict: check.v,
    score: check.s,
    complete: check.k,
    via: check.via,
    reasons: check.r.map(([code, severity, message]) => ({ code, severity, message })),
  }
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const SEVERITIES: readonly string[] = ['info', 'warn', 'danger']

/** A missing key is empty. A corrupt one throws, so it is neither reported nor overwritten. */
export function parseAudit(raw: string | null): StoredAudit {
  if (raw === null) return { startedAt: null, updatedAt: null, day: '', writers: {}, wallets: {} }
  const body = JSON.parse(raw) as StoredAudit
  const valid = plain(body) && isoOrNull(body.startedAt) && isoOrNull(body.updatedAt) && typeof body.day === 'string' &&
    plain(body.writers) && Object.values(body.writers).every((count) => Number.isSafeInteger(count) && count >= 0) &&
    plain(body.wallets) && Object.entries(body.wallets).every(([wallet, entry]) =>
      /^0x[0-9a-f]{40}$/.test(wallet) && plain(entry) && Number.isSafeInteger(entry.dropped) && entry.dropped >= 0 &&
      Array.isArray(entry.checks) && entry.checks.every(validCheck))
  if (!valid) throw new Error('audit shape')
  return body
}

function validCheck(check: StoredCheck): boolean {
  return plain(check) && typeof check.n === 'string' && /^[0-9a-f]{8}$/.test(check.n) && ISO.test(check.t) && isChainId(check.c) && /^0x[0-9a-f]{40}$/.test(check.to) &&
    ['SAFE', 'WARN', 'BLOCK'].includes(check.v) && Number.isSafeInteger(check.s) && typeof check.k === 'boolean' &&
    (check.via === 'api' || check.via === 'mcp') && Array.isArray(check.r) &&
    check.r.every((reason) => Array.isArray(reason) && reason.length === 3 && typeof reason[0] === 'string' &&
      SEVERITIES.includes(reason[1]) && typeof reason[2] === 'string')
}

function isoOrNull(value: unknown): boolean {
  return value === null || (typeof value === 'string' && ISO.test(value))
}

function plain(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}
