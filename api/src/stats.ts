import { cacheGet, cachePut } from './cache'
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
import { readUsage, type Usage } from './telemetry'
import type { AppEnv } from './types'

export const VERIFIED_GOAL = 30
export const STATS_BODY_KEY = 'stats:body'
export const STATS_STATE_KEY = 'stats:hub:56'
/** 60 seconds is the shortest KV expiry. */
const BODY_TTL = 60
const DEADLINE_MS = 8_000
/** Leaves time for the per-wallet reads. The next request continues from the cursor. */
const SCAN_MS = 5_000
/** Blocks this close to the head are not read yet. */
export const CONFIRMATIONS = 15
/** Read again on every scan, in case a node answered before it had the block. */
export const OVERLAP = 100
export const DEFAULT_CHUNK = 2_000
const MAX_CHUNK = 50_000
/** With the reads below, one request stays under 50 outbound fetches. */
export const MAX_LOG_CALLS = 20
const ENRICH_CAP = 6
const HANDLE_TTL = 86_400_000
const HANDLE_RETRY = 600_000
const READ_TTL = 600_000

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
  /** Last `activatedCount()` that was read. */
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
}

export interface StatsResponse {
  verified: {
    /** Null when the chain has not been read and nothing is stored. Never a guess. */
    count: number | null
    goal: number
    users: StatsUser[]
    /** True while the scan has not reached the head, so `users` may be shorter than `count`. */
    indexing: boolean
  }
  /** Null when the counters could not be read. */
  usage: Usage | null
  degraded: boolean
  /** Last successful chain read. */
  updatedAt: string | null
}

/** Encoded body, cached for a minute. A degraded body is cached too, so an outage is not hammered. */
export async function statsBody(env: AppEnv): Promise<string> {
  const cached = await cacheGet(env.CACHE, STATS_BODY_KEY)
  if (cached !== null) return cached
  const encoded = JSON.stringify(await readStats(env))
  await cachePut(env.CACHE, STATS_BODY_KEY, encoded, BODY_TTL)
  return encoded
}

export async function readStats(env: AppEnv): Promise<StatsResponse> {
  const [hub, usage] = await Promise.all([refreshHub(env), readUsage(env.CACHE)])
  const { state, synced } = hub
  const users = live(state).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)
  const known = state.count !== null || synced || users.length > 0
  return {
    verified: {
      count: known ? Math.max(state.count ?? 0, users.length) : null,
      goal: VERIFIED_GOAL,
      users: users.map((user) => ({
        address: user.address,
        handle: user.handle,
        block: user.block,
        timestamp: user.timestamp,
        txHash: user.txHash,
        isProtected: user.isProtected,
        checkCount: user.checkCount,
      })),
      indexing: !synced,
    },
    usage,
    degraded: hub.degraded || usage === null,
    updatedAt: state.updatedAt,
  }
}

async function refreshHub(env: AppEnv): Promise<{ state: HubState; synced: boolean; degraded: boolean }> {
  const maxChunk = chunkSize(env.STATS_LOG_CHUNK)
  let state = freshState(maxChunk)
  let stored = true
  try {
    state = parseState(await env.CACHE.get(STATS_STATE_KEY)) ?? state
  } catch {
    // Unreadable is not empty. Writing now could replace a good cursor with a fresh one.
    stored = false
  }
  let synced = false
  let degraded = !stored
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
      const scan = await advance(url, state, target, count, maxChunk, signal)
      synced = scan.synced
      if (scan.failed) degraded = true
    }
    await enrich(url, state, target, signal)
    if (!degraded) state.updatedAt = new Date().toISOString()
  } catch {
    degraded = true
  }
  if (stored && !(await cachePut(env.CACHE, STATS_STATE_KEY, JSON.stringify(state)))) degraded = true
  return { state, synced, degraded }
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
  const scan = await scanActivations(
    url,
    {
      from: Math.max(HUB_56_DEPLOY_BLOCK, state.cursor - OVERLAP + 1),
      to: target,
      // Try one step up from the last size that worked, so one bad answer does not stay forever.
      chunk: Math.min(maxChunk, state.chunk * 2),
      maxCalls: MAX_LOG_CALLS,
      stop: complete,
    },
    AbortSignal.any([signal, AbortSignal.timeout(SCAN_MS)]),
  )
  merge(state, scan.found)
  state.chunk = scan.chunk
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

/** Fills handle, isProtected, and checkCount for the few rows that are most out of date. A miss keeps the old value. */
async function enrich(url: string, state: HubState, target: number, signal: AbortSignal): Promise<void> {
  const now = Date.now()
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
    if (isProtected !== undefined) {
      if (isProtected !== null) user.isProtected = isProtected === 1
      if (checks !== undefined && checks !== null) user.checkCount = checks
      user.readAt = now
    }
  }))
}

function chunkSize(raw: string | undefined): number {
  const value = Number(raw?.trim() || DEFAULT_CHUNK)
  if (!Number.isSafeInteger(value)) return DEFAULT_CHUNK
  return Math.min(MAX_CHUNK, Math.max(MIN_CHUNK, value))
}

function freshState(chunk: number): HubState {
  const start = HUB_56_DEPLOY_BLOCK - 1
  return { cursor: start, matched: start, chunk, count: null, updatedAt: null, users: [] }
}

/** Null for a missing or corrupt entry. Both are rebuilt from the chain. */
function parseState(raw: string | null): HubState | null {
  if (raw === null) return null
  try {
    const body = JSON.parse(raw) as HubState
    const numbers = [body.cursor, body.matched, body.chunk]
    if (!numbers.every((value) => Number.isSafeInteger(value) && value > 0) || !Array.isArray(body.users)) return null
    return body
  } catch {
    return null
  }
}
