import { isAddress } from './abi'
import { cacheGet, cachePut } from './cache'
import { readClients, type StoredClients } from './clients'
import { resolveHandle } from './handles'
import {
  ACTIVATED_COUNT,
  blockNumber,
  CHECK_COUNT,
  HUB_56_DEPLOY_BLOCK,
  hubRead,
  IS_PROTECTED,
  MIN_CHUNK,
  scanActivations,
  walletCall,
  type Activation,
} from './hub'
import { plainRpc, rpcMatchesChain } from './rpc'
import { normalizeChains, readChecks, type ApiChecks, type Background, type Checks, type Usage } from './telemetry'
import type { AppEnv, KvStore } from './types'

export const STATS_BODY_KEY = 'stats:body'
export const STATS_STATE_KEY = 'stats:hub:56'
export const STATS_LEASE_KEY = 'stats:lease'
/** Present while the Cron Trigger keeps the stored body current. `updatedAt` cannot say that: it stops while degraded. */
export const STATS_TICK_KEY = 'stats:tick'
/** Seconds. Three cron periods, so two missed runs do not send requests to the chain. */
export const TICK_TTL = 900
/** Seconds between on-demand refreshes once the list is complete. Each one writes the lease once. */
export const COOLDOWN = 300
/** The same while the scan is catching up or the chain is not answering. */
export const COOLDOWN_INDEXING = 120
/** How long an isolate repeats a body that another isolate's refresh may replace. */
const FOLLOW_MS = 30_000
/** How long an isolate repeats a body made without a chain read. */
const PLACEHOLDER_MS = 5_000
/** A shared refresh that takes longer than this was probably cancelled with its request. */
const FLIGHT_MS = 12_000
/** Unchanged data is still written this often, so `updatedAt` in KV is not far behind. */
const HEARTBEAT_MS = 900_000
/** While the list is complete, a cursor that only moved is written after this many blocks. */
const PERSIST_BLOCKS = 2_000
const DEADLINE_MS = 8_000
/** Leaves time for the per-wallet reads. The next refresh continues from the cursor. */
export const SCAN_MS = 5_000
/** Blocks this close to the head are not read yet. */
export const CONFIRMATIONS = 15
/** Most blocks read again on each scan, in case a node answered before it had the block. */
export const OVERLAP = 100
export const DEFAULT_CHUNK = 2_000
const MAX_CHUNK = 50_000
/** 3 chain reads, these log calls, and 3 fetches per enriched wallet: at most 25 fetches per refresh. */
export const MAX_LOG_CALLS = 10
const ENRICH_CAP = 4
const HANDLE_TTL = 86_400_000
const HANDLE_RETRY = 3_600_000
const READ_TTL = 3_600_000
/** How long a range that was refused or timed out is not tried again. */
const REFUSED_TTL = 3_600_000
/** A scan more than this many blocks short of the head is degraded, not only indexing. */
export const FAR_BEHIND = 10_000

interface StoredUser extends Activation {
  handle: string | null
  handleAt: number
  isProtected: boolean | null
  checkCount: number | null
  readAt: number
}

interface HubState {
  /** Every block up to here has been read. */
  cursor: number
  /** Last block where the list matched `activatedCount()`. */
  matched: number
  chunk: number
  /** Smallest range that was refused or timed out. The scan stays below it until REFUSED_TTL passes. */
  refused: number | null
  refusedAt: number
  /** Blocks left after the last scan. Null before the first. */
  lag: number | null
  /** Last `activatedCount()` that was read. Null when unknown, or when the list has outgrown an old value. */
  count: number | null
  updatedAt: string | null
  users: StoredUser[]
}

export interface StatsUser {
  address: string
  handle: string | null
  block: number
  /** Unix seconds, from the event. */
  timestamp: number | null
  txHash: string
  isProtected: boolean | null
  /** `checkCount` on the hub. Self-reported by the wallet with `logCheck`. */
  checkCount: number | null
  /**
   * Answered `/check` and `custos_check` calls that named this wallet as `from`, on every chain,
   * since per-wallet counting was deployed. Not `checkCount`. `from` is not authenticated, so
   * anyone can add to these. A floor. Null when the counters could not be read, or when the stored
   * body is older than this field. It does not mean zero.
   */
  apiChecks: ApiChecks | null
}

export interface StatsAgents {
  /** Self-reported client names, most uses first. Counts are a floor. Not wallets, and not Agent ID holders. */
  clients: { name: string; count: number; connections: number; lastSeen: string }[]
  /** More names were seen than are kept. The rest are in `other`. */
  clientsCapped: boolean
  /** `usage.uniqueAgents`: different senders submitted to a check. Null when the counters could not be read. */
  uniqueWallets: number | null
  /** The wallet count is a floor. */
  uniqueWalletsCapped: boolean
  /** Last write of the client list. Null before the first. */
  updatedAt: string | null
}

/**
 * What STATS_BODY_KEY holds. `agents` is not in it: it is read when the body is served, so a new
 * client count never causes another write of the body.
 */
export type StoredBody = Omit<StatsResponse, 'agents'>

export interface StatsResponse {
  verified: {
    /** A value that `activatedCount()` returned, or null when unknown. Never derived from `users`. */
    count: number | null
    users: StatsUser[]
    /** True while the scan has not reached the head, so `users` may be shorter than `count`. */
    indexing: boolean
  }
  /** Null when the counters could not be read. */
  usage: Usage | null
  /** Null when the client list could not be read. */
  agents: StatsAgents | null
  /** A source failed, or the scan is far behind the head or losing ground. */
  degraded: boolean
  /** Last successful chain read. An unchanged body is not rewritten, so a stored one can lag about 15 minutes. */
  updatedAt: string | null
}

interface HubRead {
  state: HubState
  synced: boolean
  degraded: boolean
  /** False when the stored state could not be read, so `state` is not the last known one. */
  stored: boolean
}

let memory: { body: string; until: number } | null = null
let flight: { work: Promise<string>; started: number } | null = null

/** Forgets what this isolate holds. For tests. */
export function resetStats(): void {
  memory = null
  flight = null
}

/**
 * Encoded body. While the cron tick is present this only reads KV. Without it, a request
 * refreshes. One refresh runs at a time in an isolate, and an isolate refreshes at most
 * once per cooldown even when every KV write fails. Across isolates the lease key does the
 * same. KV has no compare-and-set and a read can be about 60 seconds old, so the lease makes
 * overlapping refreshes rare, not impossible. An overlap repeats work and breaks nothing.
 */
export async function statsBody(env: AppEnv, ctx?: Background): Promise<string> {
  for (;;) {
    if (memory && Date.now() < memory.until) return memory.body
    const left = flight ? FLIGHT_MS - (Date.now() - flight.started) : 0
    if (!flight || left <= 0) break
    const body = await within(flight.work, left)
    if (body !== null) return body
    // Look again: another request that was waiting may already have started the next refresh.
  }
  const { work, done } = launch(loadBody(env))
  try {
    // Other requests may be waiting on this refresh, so it outlives a client that disconnects.
    ctx?.waitUntil(done)
  } catch {
    // The refresh still runs with this request.
  }
  return work
}

/**
 * Cron Trigger refresh. It never rejects. It waits for a refresh that is already running in this
 * isolate, then always runs its own: the memory, the lease, and the tick only hold back requests.
 * If it obeyed the lease, steady fallback traffic could keep it from ever writing the tick.
 */
export async function refreshStatsScheduled(env: AppEnv): Promise<void> {
  try {
    for (;;) {
      const left = flight ? FLIGHT_MS - (Date.now() - flight.started) : 0
      if (!flight || left <= 0) break
      await within(flight.work, left)
    }
    await launch(scheduledBody(env)).work
  } catch {
    // No detail: an RPC error can carry a URL with a key.
    console.error(JSON.stringify({ error: 'stats_refresh' }))
  }
}

/** Makes `work` the refresh that others in this isolate wait for. */
function launch(work: Promise<string>): { work: Promise<string>; done: Promise<void> } {
  const mine = { work, started: Date.now() }
  flight = mine
  const clear = () => { if (flight === mine) flight = null }
  return { work, done: work.then(clear, clear) }
}

/** Null when the shared refresh failed or never settled. */
async function within(work: Promise<string>, ms: number): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      work.catch(() => null),
      new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

async function scheduledBody(env: AppEnv): Promise<string> {
  const [raw, tick] = await Promise.all([cacheGet(env.CACHE, STATS_BODY_KEY), cacheGet(env.CACHE, STATS_TICK_KEY)])
  const saved = parseBody(raw)
  // Requests in this isolate keep getting the fresh body instead of waiting for the scan.
  if (saved && tick !== null) await remember(env, saved, FOLLOW_MS)
  return refreshBody(env, saved, true)
}

async function loadBody(env: AppEnv): Promise<string> {
  const [raw, lease, tick] = await Promise.all([
    cacheGet(env.CACHE, STATS_BODY_KEY),
    cacheGet(env.CACHE, STATS_LEASE_KEY),
    cacheGet(env.CACHE, STATS_TICK_KEY),
  ])
  const saved = parseBody(raw)
  if (saved && tick !== null) return remember(env, saved, FOLLOW_MS)
  if (lease !== null) {
    if (saved) return remember(env, saved, FOLLOW_MS)
    // Another isolate is on its first refresh. Answer from the stored state without a chain read.
    const [{ state }, checks] = await Promise.all([loadState(env), readChecks(env.CACHE)])
    return remember(env, await respond({ state, synced: false, degraded: true }, checks), PLACEHOLDER_MS)
  }
  await cachePut(env.CACHE, STATS_LEASE_KEY, '1', cooldown(saved))
  return refreshBody(env, saved, false)
}

async function refreshBody(env: AppEnv, saved: StoredBody | null, scheduled: boolean): Promise<string> {
  const [hub, checks] = await Promise.all([refreshHub(env), readChecks(env.CACHE)])
  const next = await respond(hub, checks)
  if (!hub.stored) {
    // With the state unreadable, the saved body knows more than this refresh does. Without one,
    // the read of a good body may have failed too, so nothing is written over it.
    return remember(env, saved ? { ...saved, degraded: true } : next, scheduled ? PLACEHOLDER_MS : COOLDOWN_INDEXING * 1_000)
  }
  const current = (saved && !bodyChanged(saved, next)) || (await cachePut(env.CACHE, STATS_BODY_KEY, JSON.stringify(next)))
  // Written last, and for a degraded body too: a request would meet the same failure or backlog.
  if (scheduled && current) await cachePut(env.CACHE, STATS_TICK_KEY, '1', TICK_TTL)
  return remember(env, next, cooldown(next) * 1_000)
}

async function remember(env: AppEnv, body: StoredBody, ms: number): Promise<string> {
  const encoded = JSON.stringify(withAgents(body, await readClients(env.CACHE)))
  memory = { body: encoded, until: Date.now() + ms }
  return encoded
}

function withAgents(body: StoredBody, stored: StoredClients | null): StatsResponse {
  const { verified, usage, degraded, updatedAt } = body
  const agents = stored && {
    clients: stored.clients
      .map(({ name, count, connections, lastSeen }) => ({ name, count, connections, lastSeen }))
      .sort((a, b) => b.count - a.count || b.connections - a.connections || a.name.localeCompare(b.name)),
    clientsCapped: stored.capped,
    uniqueWallets: usage ? usage.uniqueAgents : null,
    uniqueWalletsCapped: usage?.uniqueAgentsCapped ?? false,
    updatedAt: stored.flushedAt > 0 ? new Date(stored.flushedAt).toISOString() : null,
  }
  return { verified, usage, agents, degraded: degraded || agents === null, updatedAt }
}

/** Seconds. */
function cooldown(body: StoredBody | null): number {
  return body && !body.verified.indexing ? COOLDOWN : COOLDOWN_INDEXING
}

function bodyChanged(old: StoredBody, next: StoredBody): boolean {
  const data = (body: StoredBody) => JSON.stringify({ ...body, updatedAt: null })
  return data(old) !== data(next) || heartbeatDue(old.updatedAt, next.updatedAt)
}

function heartbeatDue(old: string | null, next: string | null): boolean {
  return next !== null && (old === null || Date.parse(next) - Date.parse(old) >= HEARTBEAT_MS)
}

/** Null for a missing or corrupt body. The next refresh replaces it. */
function parseBody(raw: string | null): StoredBody | null {
  if (raw === null) return null
  try {
    const body = JSON.parse(raw) as StoredBody
    const { count, users, indexing } = body.verified
    const valid = naturalOrNull(count) && Array.isArray(users) && users.every(validRow) && users.every(validApiChecks) &&
      typeof indexing === 'boolean' && typeof body.degraded === 'boolean' && validUsage(body.usage) && dateOrNull(body.updatedAt)
    // Field by field: a body from an older version also has a `goal`, which is not served again.
    return valid
      ? {
          // A body from before `apiChecks` does not know the counts.
          verified: { count, users: users.map((user) => ({ ...user, apiChecks: user.apiChecks ?? null })), indexing },
          usage: body.usage,
          degraded: body.degraded,
          updatedAt: body.updatedAt,
        }
      : null
  } catch {
    return null
  }
}

/** Per-wallet counts are looked up only for the listed users, so no other wallet's count leaves KV. */
async function respond(hub: Omit<HubRead, 'stored'>, checks: Checks | null): Promise<StoredBody> {
  const { state, synced } = hub
  const users = live(state).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)
  return {
    verified: {
      count: state.count,
      users: await Promise.all(users.map(async (user) => ({
        address: user.address,
        handle: user.handle,
        block: user.block,
        timestamp: user.timestamp,
        txHash: user.txHash,
        isProtected: user.isProtected,
        checkCount: user.checkCount,
        apiChecks: checks ? await checks.forWallet(user.address) : null,
      }))),
      indexing: !synced,
    },
    usage: checks?.usage ?? null,
    degraded: hub.degraded || checks === null,
    updatedAt: state.updatedAt,
  }
}

/** Handles by lowercase wallet, from the stored body. One KV read. Empty when there is no usable body. */
export async function cachedHandles(kv: KvStore): Promise<Map<string, string | null>> {
  const body = parseBody(await cacheGet(kv, STATS_BODY_KEY))
  return new Map(body?.verified.users.map((user) => [user.address.toLowerCase(), user.handle]))
}

/** Lowercase addresses of activated wallets, from the stored body. One KV read. Empty when there is no usable body. */
export async function cachedActivations(kv: KvStore): Promise<Set<string>> {
  const body = parseBody(await cacheGet(kv, STATS_BODY_KEY))
  return new Set(body?.verified.users.map((user) => user.address.toLowerCase()))
}

/** Activated wallets from the stored body, with their activation time and API counts. One KV read. Null when there is no usable body. */
export async function cachedUsers(kv: KvStore): Promise<StatsUser[] | null> {
  return parseBody(await cacheGet(kv, STATS_BODY_KEY))?.verified.users ?? null
}

async function loadState(env: AppEnv): Promise<{ state: HubState; stored: boolean; found: boolean }> {
  const fresh = freshState(chunkSize(env.STATS_LOG_CHUNK))
  try {
    const state = parseState(await env.CACHE.get(STATS_STATE_KEY))
    return { state: state ?? fresh, stored: true, found: state !== null }
  } catch {
    // Unreadable is not empty. Writing now could replace a good cursor with a fresh one.
    return { state: fresh, stored: false, found: false }
  }
}

async function refreshHub(env: AppEnv): Promise<HubRead> {
  const { state, stored, found } = await loadState(env)
  const before = found ? structuredClone(state) : null
  let synced = false
  let degraded = !stored
  let behind = false
  const signal = AbortSignal.timeout(DEADLINE_MS)
  try {
    const url = env.STATS_RPC_URL_56?.trim() || plainRpc(env, 56)
    if (!(await rpcMatchesChain(env, 56, url, signal))) throw new Error('rpc chain mismatch')
    const target = (await blockNumber(url, signal)) - CONFIRMATIONS
    // A node behind the cursor has nothing new to say.
    if (target < state.cursor) throw new Error('rpc behind')
    const count = await hubRead(url, ACTIVATED_COUNT, target, signal).catch(() => null)
    if (count === null) degraded = true
    else state.count = count
    if (stored) {
      const scan = await advance(url, state, target, count, chunkSize(env.STATS_LOG_CHUNK), signal)
      synced = scan.synced
      if (scan.failed) degraded = true
      const lag = synced ? 0 : target - state.cursor
      // Far from the head, or further from it than after the last scan.
      behind = lag > FAR_BEHIND || (state.lag !== null && lag > state.lag)
      state.lag = lag
    }
    if (!(await enrich(url, state, target, signal))) degraded = true
    // The count only grows, so an old one below the list is wrong. The list is not a replacement for it.
    if (count === null && state.count !== null && live(state).length > state.count) state.count = null
    if (!degraded) state.updatedAt = new Date().toISOString()
  } catch {
    degraded = true
  }
  if (stored && (!before || stateChanged(before, state, synced))) {
    if (!(await cachePut(env.CACHE, STATS_STATE_KEY, JSON.stringify(state)))) degraded = true
  }
  return { state, synced, degraded: degraded || behind, stored }
}

function stateChanged(old: HubState, next: HubState, synced: boolean): boolean {
  const data = (state: HubState) => JSON.stringify({ ...state, cursor: 0, matched: 0, updatedAt: null })
  if (data(old) !== data(next) || heartbeatDue(old.updatedAt, next.updatedAt)) return true
  return synced ? next.cursor - old.cursor >= PERSIST_BLOCKS : next.cursor !== old.cursor
}

/**
 * The hub emits `Activated` once per `activatedCount` increment. When the list already has
 * that many wallets at `target`, no unread block holds another one and the cursor can jump.
 * When the scan is done and the list is still short, a node missed a log, so the next scan
 * starts again from the last block that matched.
 */
async function advance(
  url: string,
  state: HubState,
  target: number,
  count: number | null,
  maxChunk: number,
  signal: AbortSignal,
): Promise<{ synced: boolean; failed: boolean }> {
  const wallets = (found: Activation[]) => new Set([...live(state), ...found].map((user) => user.address)).size
  const complete = (found: Activation[]) => count !== null && wallets(found) === count
  const chunk = nextChunk(state, maxChunk)
  // Less than one range, so a scan that reads a single range still moves the cursor.
  const overlap = Math.min(OVERLAP, Math.floor(chunk / 2))
  const scan = await scanActivations(
    url,
    {
      from: Math.max(HUB_56_DEPLOY_BLOCK, state.cursor - overlap + 1),
      to: target,
      chunk,
      maxCalls: MAX_LOG_CALLS,
      stop: complete,
    },
    AbortSignal.any([signal, AbortSignal.timeout(SCAN_MS)]),
  )
  merge(state, scan.found)
  state.chunk = scan.chunk
  if (scan.refused !== null) {
    state.refused = scan.refused
    state.refusedAt = Date.now()
  }
  state.cursor = Math.max(state.cursor, scan.cursor)
  if (complete([])) {
    state.cursor = target
    state.matched = target
    return { synced: true, failed: false }
  }
  if (scan.cursor < target) return { synced: false, failed: scan.failed }
  if (count !== null && live(state).length < count) {
    state.cursor = state.matched
    return { synced: false, failed: false }
  }
  return { synced: true, failed: scan.failed }
}

/** One step up from the last size, but not back to a size that just failed. That would waste a call every time. */
function nextChunk(state: HubState, maxChunk: number): number {
  if (state.refused !== null && Date.now() - state.refusedAt > REFUSED_TTL) state.refused = null
  const larger = Math.min(maxChunk, state.chunk * 2)
  return state.refused === null || larger < state.refused ? larger : Math.min(maxChunk, state.chunk)
}

/** `isProtected` is a latch. False at a confirmed block means a reorg removed the activation after it was read. */
function live(state: HubState): StoredUser[] {
  return state.users.filter((user) => user.isProtected !== false)
}

/** One row per wallet, which also covers the same tx and log index read twice. A re-mined log replaces its row. */
function merge(state: HubState, found: Activation[]): void {
  for (const item of found) {
    const index = state.users.findIndex((user) => user.address === item.address)
    const old = state.users[index]
    if (!old) state.users.push({ ...item, handle: null, handleAt: 0, isProtected: null, checkCount: null, readAt: 0 })
    else if (old.txHash !== item.txHash || old.logIndex !== item.logIndex || old.block !== item.block) {
      state.users[index] = { ...old, ...item, isProtected: null, readAt: 0 }
    }
  }
}

/**
 * Fills handle, isProtected, and checkCount for the few rows that are most out of date. A miss
 * keeps the old value. False when a hub read failed: that row stays due and is tried again by
 * the next refresh. A missing handle is not a failure.
 */
async function enrich(url: string, state: HubState, target: number, signal: AbortSignal): Promise<boolean> {
  const now = Date.now()
  let complete = true
  const handleDue = (user: StoredUser) => now - user.handleAt > (user.handle ? HANDLE_TTL : HANDLE_RETRY)
  const readDue = (user: StoredUser) => now - user.readAt > READ_TTL
  const due = state.users
    .filter((user) => handleDue(user) || readDue(user))
    .sort((a, b) => Math.min(a.handleAt, a.readAt) - Math.min(b.handleAt, b.readAt))
    .slice(0, ENRICH_CAP)
  await Promise.all(due.map(async (user) => {
    const [handle, isProtected, checks] = await Promise.all([
      handleDue(user) ? resolveHandle(user.address, signal) : undefined,
      readDue(user) ? hubRead(url, walletCall(IS_PROTECTED, user.address), target, signal).catch(() => null) : undefined,
      readDue(user) ? hubRead(url, walletCall(CHECK_COUNT, user.address), target, signal).catch(() => null) : undefined,
    ])
    if (handle !== undefined) {
      user.handle = handle ?? user.handle
      user.handleAt = now
    }
    if (isProtected !== undefined && checks !== undefined) {
      if (isProtected !== null) user.isProtected = isProtected === 1
      if (checks !== null) user.checkCount = checks
      if (isProtected !== null && checks !== null) user.readAt = now
      else complete = false
    }
  }))
  return complete
}

function chunkSize(raw: string | undefined): number {
  const value = Number(raw?.trim() || DEFAULT_CHUNK)
  if (!Number.isSafeInteger(value)) return DEFAULT_CHUNK
  return Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, value))
}

function freshState(chunk: number): HubState {
  const start = HUB_56_DEPLOY_BLOCK - 1
  return { cursor: start, matched: start, chunk, refused: null, refusedAt: 0, lag: null, count: null, updatedAt: null, users: [] }
}

/** Null for a missing or corrupt entry. Both are rebuilt from the chain. */
function parseState(raw: string | null): HubState | null {
  if (raw === null) return null
  try {
    const body = JSON.parse(raw) as HubState
    // These three are optional, so a seeded entry can leave them out.
    const state: HubState = { ...body, refused: body.refused ?? null, refusedAt: body.refusedAt ?? 0, lag: body.lag ?? null }
    const start = HUB_56_DEPLOY_BLOCK - 1
    const valid = natural(state.cursor) && natural(state.matched) && state.matched >= start && state.cursor >= state.matched &&
      natural(state.chunk) && state.chunk >= MIN_CHUNK && state.chunk <= MAX_CHUNK &&
      naturalOrNull(state.refused) && natural(state.refusedAt) && naturalOrNull(state.lag) &&
      naturalOrNull(state.count) && dateOrNull(state.updatedAt) &&
      Array.isArray(state.users) && state.users.every(validUser)
    return valid ? state : null
  } catch {
    return null
  }
}

function validUser(value: unknown): boolean {
  if (!validRow(value)) return false
  const user = value as Record<string, unknown>
  return natural(user.logIndex) && natural(user.handleAt) && natural(user.readAt)
}

/** The fields that a stored user and a response row share. */
function validRow(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false
  const user = value as Record<string, unknown>
  return typeof user.address === 'string' && /^0x[0-9a-f]{40}$/.test(user.address) && isAddress(user.address) &&
    natural(user.block) && Number(user.block) >= HUB_56_DEPLOY_BLOCK &&
    typeof user.txHash === 'string' && /^0x[0-9a-f]{64}$/.test(user.txHash) &&
    naturalOrNull(user.timestamp) && naturalOrNull(user.checkCount) &&
    (user.handle === null || (typeof user.handle === 'string' && /^[a-z0-9-]{1,63}\.ai$/.test(user.handle))) &&
    (user.isProtected === null || typeof user.isProtected === 'boolean')
}

/** Missing in a body from an older version. */
function validApiChecks(user: StatsUser): boolean {
  const checks = user.apiChecks
  return checks === undefined || checks === null ||
    [checks.total, checks.safe, checks.warn, checks.danger].every(natural)
}

/** The caller catches the throw from a missing group. */
function validUsage(usage: Usage | null): boolean {
  if (usage === null) return true
  const { totalChecks, uniqueAgents, uniqueAgentsCapped, verdicts } = usage
  if (typeof uniqueAgentsCapped !== 'boolean' ||
    ![totalChecks, uniqueAgents, verdicts.safe, verdicts.warn, verdicts.danger].every(natural)) return false
  // A body cached before chains 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338, solana, starknet, sui, tron, ton, near and stellar were added has no count for them: those read as zero.
  usage.chains = normalizeChains(usage.chains)
  return true
}

function natural(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function naturalOrNull(value: unknown): boolean {
  return value === null || natural(value)
}

function dateOrNull(value: unknown): boolean {
  return value === null || (typeof value === 'string' && Number.isFinite(Date.parse(value)))
}
