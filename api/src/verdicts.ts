import { isAddress } from './abi'
import { readOnly } from './cache'
import { codeKind, getCode } from './rpc'
import { cachedHandles } from './stats'
import { protectedOnHub, statusFor } from './status'
import type { Background } from './telemetry'
import { withTimeout } from './time'
import type { AppEnv, ChainId, KvStore, Tx, Verdict } from './types'

/** Mainnets whose warn and block verdicts are recorded. The testnet (97) is not. */
const PUBLIC_CHAINS: ReadonlySet<ChainId> = new Set([56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338])

/**
 * Unique WARN and BLOCK targets per activated wallet, for GET /v1/wallets/:address/verdicts and
 * GET /v1/leaderboard.
 *
 * Stored per hit: wallet, target, chain, verdict, time. Not stored: IPs, calldata, values, User-Agents.
 * `from` is not authenticated. A record says that a check named this wallet, not that its owner sent it.
 *
 * Everything is in one KV key. Per-wallet keys would need a second write per hit for the
 * leaderboard index and a third for a shared daily counter. One key makes all three one write, lets
 * hits that arrive together share it, and lets the leaderboard read one value.
 *
 * KV write budget. The Workers Free plan has 1,000 writes a day. On a quiet day the cron (about 96
 * body writes) and the client list (at most 72) use about 570 of them.
 * - Steady state: at most one write per new (wallet, chain, target), so tens a day. Hits that arrive
 *   in one isolate within COALESCE_MS share a write.
 * - Quiet-day worst case: DAILY_WRITE_CAP = 200, so 570 + 200 = 770. The counter is inside the record
 *   it counts.
 * - Busy-day worst case: about 570 + 192 + 200 = 960. Checks change `usage`, so the cron can write the
 *   stats body on all 288 runs instead of about 96. A /stats backfill can add about 192 more.
 * - Safe checks, testnet, duplicates, wallets that are not activated, and targets without code: 0.
 *   Lookups go through readOnly(), because getCode and rpcMatchesChain otherwise cache to KV.
 * - A repeat makes no KV access here, but only in the same isolate and for RECENT_MS. After that it
 *   costs one read of VERDICTS_KEY and still 0 writes, by design, so that lost hits repair themselves.
 * This does not include what /check itself writes: about 8 for an uncached check of a new target, plus
 * the ScamSniffer list refresh in reputation.ts. When `scam:ready` expires (SCAM_TTL, 6 hours), a check
 * writes one key per distinct first address byte (up to 256) and `scam:ready`: up to 257 per refresh,
 * and up to about 1,028 a day at about 4 refreshes. With regular check traffic the existing usage can
 * already exceed 1,000 a day, so Workers Paid is a requirement for running the contest.
 * DAILY_WRITE_CAP is only this feature's own ceiling. See Verdict tracking in README.md.
 *
 * Races. KV has no compare-and-set, and a read can be about 60 seconds old, so two isolates can
 * overwrite each other's hit. Three things repair that. The record is read again just before each
 * write. An isolate carries what it wrote in the last RECENT_MS into its next write, with the
 * original time. After RECENT_MS it no longer trusts its memory, so a later check of a lost target
 * finds it missing and adds it again, with the time of that check.
 * The cap is summed over isolates (`writers`), and an isolate restores its own count on each write.
 * A stale sum lets the cap be passed by about the staleness window / COALESCE_MS for each active
 * isolate: 60 s / 1.5 s = about 40 writes times the isolates that write at the same time. That
 * is an estimate and not a bound: an isolate whose count was overwritten and that never writes again
 * is not counted. One isolate never makes more than DAILY_WRITE_CAP attempts a day.
 *
 * Seed VERDICTS_KEY with a valid empty record before the bounty. A null read is treated as empty, and
 * KV caches a missing key, so a location can briefly overwrite the first hits.
 */
export const VERDICTS_KEY = 'verdicts:v1'
/** Writes of VERDICTS_KEY per UTC day, over all isolates. Later hits are dropped until the next day. */
export const DAILY_WRITE_CAP = 200
export const MAX_TARGETS_PER_WALLET = 500
export const MAX_WALLETS = 300
/** Over all wallets: about 1.6 MB. A read-modify-write took about 4 ms locally (Node, M3). Not measured on Workers. */
export const MAX_TARGETS_TOTAL = 20_000
/** Wait before a write. Also the gap between writes in an isolate: KV allows one a second per key. */
export const COALESCE_MS = 1_500
/** How long an isolate remembers a target without asking KV. Longer than a KV read can be stale. */
export const RECENT_MS = 120_000
export const ACTIVE_TTL = 600_000
export const INACTIVE_TTL = 60_000
export const CODE_TTL = 3_600_000
export const LEADERBOARD_MAX = 50
/** A write that takes longer than this was probably cancelled with its request. */
const LEASE_MS = 10_000
/** Two lookups and the turns take at most about 25 seconds. waitUntil allows 30. */
const LOOKUP_MS = 4_000
const MAX_TURNS = 10
/** A check whose request died is forgotten after this. */
const WORKING_MS = 60_000
const MAX_SEEN = 5_000
const MAX_LOOKUPS = 2_000

/** Names used outside this Worker. `safe` is never recorded. */
export type PublicVerdict = 'WARN' | 'BLOCK'

interface Hit {
  wallet: string
  chainId: ChainId
  target: string
  verdict: PublicVerdict
  timestamp: string
}

export interface StoredVerdicts {
  /** ISO time of the last write. Null before the first. */
  updatedAt: string | null
  /** UTC day that `writers` counts. */
  day: string
  /** Writes on `day`, by isolate. */
  writers: Record<string, number>
  /** Lowercase wallet to `chainId target verdict timestamp` lines, oldest first. Flat strings parse fast. */
  wallets: Record<string, string[]>
}

export interface WalletVerdicts {
  wallet: string
  /** Read live from chain 56. Null when the read failed. The same goes for hasAgentId. */
  isProtected: boolean | null
  hasAgentId: boolean | null
  /** Best effort. Third-party display text. */
  handle: string | null
  /** `checkCount` on CustosHub, from the wallet's own `logCheck` calls. Read live. Null when the read failed. */
  checkCount: number | null
  uniqueCount: number
  /** The same number: every stored entry is WARN or BLOCK. */
  warnBlockCount: number
  capped: boolean
  verdicts: Omit<Hit, 'wallet'>[]
}

export interface Leaderboard {
  updatedAt: string | null
  entries: { wallet: string; handle: string | null; warnBlockCount: number; lastVerdictAt: string }[]
}

interface Lookup { answer: Promise<boolean>; until: number }

/** `written` is set only for a hit that this isolate wrote. */
let seen = new Map<string, { until: number; written?: Hit }>()
let activations = new Map<string, Lookup>()
let contracts = new Map<string, Lookup>()
let pending = new Map<string, Hit>()
let nextWrite = 0
/** Set on first use: Workers do not allow random values in global scope. */
let isolate = ''
let spent = { day: '', writes: 0 }

/** Forgets what this isolate holds. For tests. */
export function resetVerdictCaches(): void {
  seen = new Map()
  activations = new Map()
  contracts = new Map()
  pending = new Map()
  nextWrite = 0
  isolate = ''
  spent = { day: '', writes: 0 }
}

/**
 * Queues the record behind the response. It cannot throw into the check or delay it. Everything up
 * to the in-memory duplicate check is synchronous, so a safe check or a loop costs no I/O.
 */
export function trackVerdict(
  ctx: Background | undefined,
  env: AppEnv,
  tx: { chainId: ChainId; from: string; to: Tx['to'] | null },
  verdict: Verdict,
): void {
  try {
    if (verdict !== 'warn' && verdict !== 'danger') return
    // Without a context nothing keeps the work alive after the response.
    if (!ctx || !env.CACHE) return
    if (!PUBLIC_CHAINS.has(tx.chainId)) return
    if (typeof tx.from !== 'string' || typeof tx.to !== 'string' || !isAddress(tx.from) || !isAddress(tx.to)) return
    const wallet = tx.from.toLowerCase()
    const target = tx.to.toLowerCase()
    if (wallet === target) return
    const hit: Hit = {
      wallet,
      chainId: tx.chainId,
      target,
      verdict: verdict === 'danger' ? 'BLOCK' : 'WARN',
      timestamp: new Date().toISOString(),
    }
    const known = seen.get(hitId(hit))
    if (known && Date.now() < known.until) return
    remember(seen, hitId(hit), { until: Date.now() + WORKING_MS }, MAX_SEEN)
    ctx.waitUntil(recordHit(env, hit))
  } catch {
    // The check already has its answer.
  }
}

/** Never rejects. */
async function recordHit(env: AppEnv, hit: Hit): Promise<void> {
  try {
    const quiet: AppEnv = { ...env, CACHE: readOnly(env.CACHE) }
    if ((await isActivated(quiet, hit.wallet)) && (await isContract(quiet, hit.chainId, hit.target))) {
      await commit(env.CACHE, hit)
      return
    }
  } catch {
    // Fails closed. The next check of this target tries again.
  }
  seen.delete(hitId(hit))
}

function isActivated(env: AppEnv, wallet: string): Promise<boolean> {
  return lookup(activations, wallet, ACTIVE_TTL, async () => (await protectedOnHub(env, wallet, LOOKUP_MS)) === true)
}

function isContract(env: AppEnv, chainId: ChainId, target: string): Promise<boolean> {
  return lookup(contracts, `${chainId}:${target}`, CODE_TTL, async (signal) => {
    // The check usually left the code in KV, so this is often no RPC at all.
    const code = await getCode(env, chainId, target, signal)
    // codeKind calls any other text a contract, an empty or malformed answer included.
    return code !== null && /^0x(?:[0-9a-fA-F]{2})+$/.test(code) && codeKind(code) === 'contract'
  })
}

/**
 * Concurrent callers share one lookup. `true` is kept for `ttl`, and anything else for INACTIVE_TTL.
 * The lookup can belong to a request that died, so each caller also has its own timeout.
 */
async function lookup(
  known: Map<string, Lookup>,
  key: string,
  ttl: number,
  read: (signal: AbortSignal) => Promise<boolean>,
): Promise<boolean> {
  let entry = known.get(key)
  if (!entry || Date.now() >= entry.until) {
    const fresh: Lookup = {
      until: Date.now() + INACTIVE_TTL,
      answer: withTimeout(read, LOOKUP_MS, 'verdict').then((yes) => {
        if (yes) fresh.until = Date.now() + ttl
        return yes
      }, () => false),
    }
    remember(known, key, fresh, MAX_LOOKUPS)
    entry = fresh
  }
  const { answer } = entry
  return withTimeout(() => answer, LOOKUP_MS + 500, 'verdict').catch(() => false)
}

/**
 * Waits for the coalescing window, then writes every pending hit at once. Each request waits on its
 * own timer and can do the write itself, so no hit depends on another request staying alive,
 * except during the write. One write runs at a time in an isolate.
 */
async function commit(kv: KvStore, hit: Hit): Promise<void> {
  const id = hitId(hit)
  if (pending.size === 0) nextWrite = Math.max(nextWrite, Date.now() + COALESCE_MS)
  pending.set(id, hit)
  for (let turn = 0; turn < MAX_TURNS && pending.get(id) === hit; turn++) {
    const wait = nextWrite - Date.now()
    if (wait <= 0) return flush(kv)
    await new Promise((resolve) => setTimeout(resolve, Math.min(wait, COALESCE_MS)))
  }
  if (pending.get(id) === hit) {
    pending.delete(id)
    seen.delete(id)
  }
}

/** Never rejects. One read, and one write when something is new. A failed read skips the write. */
async function flush(kv: KvStore): Promise<void> {
  const batch = [...pending.values()]
  pending = new Map()
  nextWrite = Date.now() + LEASE_MS
  try {
    const written = await write(kv, batch)
    for (const hit of batch) {
      if (written === null) seen.delete(hitId(hit))
      else remember(seen, hitId(hit), { until: Date.now() + RECENT_MS, written: written.has(hit) ? hit : undefined }, MAX_SEEN)
    }
  } catch {
    // A failed write may have landed. The next check reads the record and finds out.
    for (const hit of batch) seen.delete(hitId(hit))
  } finally {
    nextWrite = Date.now() + COALESCE_MS
  }
}

/** The hits that were new. Null when the day's writes are used up. Throws when KV does. */
async function write(kv: KvStore, batch: Hit[]): Promise<Set<Hit> | null> {
  const now = new Date().toISOString()
  const day = now.slice(0, 10)
  if (spent.day !== day) spent = { day, writes: 0 }
  if (spent.writes >= DAILY_WRITE_CAP) return null
  const record = parseVerdicts(await kv.get(VERDICTS_KEY))
  // A stale read may lack what this isolate just wrote.
  for (const { until, written } of seen.values()) {
    if (written && Date.now() < until) addHit(record, written)
  }
  const added = new Set(batch.filter((hit) => addHit(record, hit)))
  if (added.size === 0) return added
  isolate ||= crypto.randomUUID().slice(0, 8)
  const writers = record.day === day ? { ...record.writers } : {}
  writers[isolate] = Math.max(writers[isolate] ?? 0, spent.writes)
  if (Object.values(writers).reduce((sum, count) => sum + count, 0) >= DAILY_WRITE_CAP) {
    // The sum only grows, so this isolate need not read again today.
    spent.writes = DAILY_WRITE_CAP
    return null
  }
  // Counted before the attempt: a write that fails may still be billed.
  spent.writes = writers[isolate] = (writers[isolate] ?? 0) + 1
  const next: StoredVerdicts = { updatedAt: now, day, writers, wallets: record.wallets }
  await kv.put(VERDICTS_KEY, JSON.stringify(next))
  return added
}

/** False for a target that is already there, which is never changed, and when a cap is reached. */
function addHit(record: StoredVerdicts, hit: Hit): boolean {
  const lines = record.wallets[hit.wallet]
  const prefix = `${hit.chainId} ${hit.target} `
  if (lines?.some((line) => line.startsWith(prefix))) return false
  const all = Object.values(record.wallets)
  if (lines ? lines.length >= MAX_TARGETS_PER_WALLET : all.length >= MAX_WALLETS) return false
  if (all.reduce((sum, item) => sum + item.length, 0) >= MAX_TARGETS_TOTAL) return false
  const next = [...(lines ?? []), `${prefix}${hit.verdict} ${hit.timestamp}`]
  // Lookups can finish out of order. The sort is stable.
  record.wallets[hit.wallet] = next.sort((a, b) => compare(timeOf(a), timeOf(b)))
  return true
}

/**
 * One KV read and no writes. Throws when the record cannot be read, because an outage must not look
 * like zero verdicts. A failed status read gives nulls instead: the record is still right.
 * A wallet's entries were all recorded while it was activated. `isProtected` is the live answer.
 */
export async function walletVerdicts(env: AppEnv, wallet: string): Promise<WalletVerdicts> {
  const [record, status] = await Promise.all([
    readVerdicts(env.CACHE),
    statusFor({ ...env, CACHE: readOnly(env.CACHE) }, wallet),
  ])
  const verdicts = (record.wallets[wallet] ?? []).map(parseLine)
  return {
    wallet,
    isProtected: status.isProtected,
    hasAgentId: status.hasAgentId,
    handle: status.handle,
    checkCount: status.checkCount,
    uniqueCount: verdicts.length,
    warnBlockCount: verdicts.length,
    capped: verdicts.length >= MAX_TARGETS_PER_WALLET,
    verdicts,
  }
}

/**
 * Most targets first, then the earliest last verdict, then the address. Two KV reads, no writes, no
 * RPC. Handles come from the stored /stats body, which the cron keeps current, so a wallet it has
 * not resolved yet has a null handle. Throws when the record cannot be read.
 */
export async function leaderboard(env: AppEnv, limit: number): Promise<Leaderboard> {
  const record = await readVerdicts(env.CACHE)
  const rows = Object.entries(record.wallets)
    .map(([wallet, lines]) => ({ wallet, warnBlockCount: lines.length, lastVerdictAt: timeOf(lines[lines.length - 1] ?? '') }))
    .sort((a, b) => b.warnBlockCount - a.warnBlockCount || compare(a.lastVerdictAt, b.lastVerdictAt) || compare(a.wallet, b.wallet))
    .slice(0, limit)
  const handles = rows.length > 0 ? await cachedHandles(env.CACHE) : new Map<string, string | null>()
  return {
    updatedAt: record.updatedAt,
    entries: rows.map(({ wallet, warnBlockCount, lastVerdictAt }) => ({
      wallet, handle: handles.get(wallet) ?? null, warnBlockCount, lastVerdictAt,
    })),
  }
}

async function readVerdicts(kv: KvStore): Promise<StoredVerdicts> {
  return parseVerdicts(await kv.get(VERDICTS_KEY))
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const LINE = /^(?:56|8453|1|42161|137|5042|99901|4663|999|43114|10|480|3338) 0x[0-9a-f]{40} (?:WARN|BLOCK) \d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/
const ISO_LENGTH = 24

/** A missing key is empty. A corrupt one throws, so it is neither reported nor overwritten. */
function parseVerdicts(raw: string | null): StoredVerdicts {
  if (raw === null) return { updatedAt: null, day: '', writers: {}, wallets: {} }
  const body = JSON.parse(raw) as StoredVerdicts
  const valid = (body.updatedAt === null || ISO.test(body.updatedAt)) && typeof body.day === 'string' &&
    plain(body.writers) && Object.values(body.writers).every((count) => Number.isSafeInteger(count) && count >= 0) &&
    plain(body.wallets) && Object.entries(body.wallets).every(([wallet, lines]) =>
      /^0x[0-9a-f]{40}$/.test(wallet) && Array.isArray(lines) && lines.length > 0 && lines.every((line) => LINE.test(line)))
  if (!valid) throw new Error('verdict shape')
  return body
}

function plain(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function parseLine(line: string): Omit<Hit, 'wallet'> {
  const [chainId, target, verdict, timestamp] = line.split(' ') as [string, string, PublicVerdict, string]
  return { target, chainId: Number(chainId) as ChainId, verdict, timestamp }
}

function timeOf(line: string): string {
  return line.slice(-ISO_LENGTH)
}

function hitId(hit: Hit): string {
  return `${hit.wallet}:${hit.chainId}:${hit.target}`
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

/** Map order is insertion order, so the first key is the oldest. */
function remember<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  map.delete(key)
  map.set(key, value)
  for (const oldest of map.keys()) {
    if (map.size <= max) return
    map.delete(oldest)
  }
}
