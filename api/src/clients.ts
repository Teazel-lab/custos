import { originAllowed } from './cors'
import type { Background } from './telemetry'
import type { KvStore } from './types'

/**
 * Which MCP and API clients use Custos, kept in one KV key.
 *
 * Stored per client: a sanitized name, a count of uses, a count of MCP connections, and the first
 * and last hour it was seen. Not stored: addresses, IPs, User-Agents, versions, or free text.
 * A name is what the client says it is. Nothing proves it.
 *
 * Attribution uses only what is on the request. `initialize` carries clientInfo. The hosted MCP
 * server is stateless, so a later `tools/call` does not, and it goes to the generic `mcp` row
 * unless it has the optional X-Custos-Client header. A /check without the header goes to `api`.
 *
 * KV write budget. The Workers Free plan has 1,000 writes a day for everything. The
 * cron alone uses about 500, verdict tracking can add about 200, and /check adds its own writes. See
 * the KV write budgets in README.md. No request writes here. Observations wait in memory and are
 * flushed at most once per FLUSH_MIN_INTERVAL, which is checked in the isolate and again against
 * `flushedAt` in the stored value: 86,400 s / 1,200 s = 72 writes a day, below the ceiling of 96.
 * KV has no compare-and-set and a read can be about 60 seconds old, so two isolates can still
 * flush at the same moment. FLUSH_JITTER makes that rare, and the 24 spare writes are for it.
 * /stats and the cron only read the key.
 *
 * Counts are a floor: an evicted isolate, a failed write, or an overlapping flush loses some.
 */
export const CLIENTS_KEY = 'stats:clients'
export const CLIENT_HEADER = 'X-Custos-Client'
/** Milliseconds between writes of CLIENTS_KEY, over all isolates. */
export const FLUSH_MIN_INTERVAL = 1_200_000
/** Most extra milliseconds an isolate waits, so that isolates do not all flush together. */
export const FLUSH_JITTER = 300_000
/** Most distinct self-reported names. Later ones are counted as `other`. The generic rows are extra. */
export const MAX_CLIENTS = 50
export const CLIENT_NAME_MAX = 40
/** Rows that do not name a client. */
export const GENERIC_CLIENTS: readonly string[] = ['mcp', 'api', 'other']
const HOUR = 3_600_000
const RAW_MAX = 200
const NAME = /^[a-z0-9][a-z0-9._-]*$/
/** Shapes of addresses, IPs, and credentials. Matched against a lowercased name. */
const SECRETS: readonly RegExp[] = [
  /0x[0-9a-f]{6}/,
  /[0-9a-f]{16}/,
  /\d+[._-]\d+[._-]\d+[._-]\d+/,
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/,
  // Only at the start of a part, so that `task-runner` is not an `sk-` key.
  /(?:^|[._-])(?:ghp_|gho_|github_pat_|sk[-_]|pk[-_]|xox|eyj)/,
  // AWS key ids. The length keeps `asia-agent`.
  /(?:^|[._-])(?:akia|asia)[a-z0-9]{16}/,
  // A run of 16 or more that mixes letters and digits.
  /(?=[a-z0-9]*[a-z])(?=[a-z0-9]*\d)[a-z0-9]{16}/,
]

export interface ClientRow {
  name: string
  /** Answered tool calls and checks. */
  count: number
  /** MCP `initialize` requests. Not uses, and not added to `count`. */
  connections: number
  /** ISO time, rounded down to the hour. */
  firstSeen: string
  lastSeen: string
}

export interface StoredClients {
  /** Unix milliseconds of the last write. Zero before the first. */
  flushedAt: number
  /** A name did not fit and was counted as `other`. */
  capped: boolean
  clients: ClientRow[]
}

type Kind = 'use' | 'connection'

let pending = new Map<string, ClientRow>()
let pendingCapped = false
let nextFlush = 0

/** Forgets what this isolate holds. For tests. */
export function resetClients(): void {
  pending = new Map()
  pendingCapped = false
  nextFlush = 0
}

/**
 * Lowercase name without a version, or `other` for anything that is not a plain product name.
 * An address, a key, or an IP can be made of allowed characters, so common shapes of those are
 * refused. This is best effort: a secret in another shape can pass.
 */
export function sanitizeClient(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > RAW_MAX) return 'other'
  let name = raw.trim().toLowerCase()
  // Until nothing changes, so that a clean name comes out of this function as it went in.
  for (let before = ''; before !== name;) {
    before = name
    name = name
      .replace(/[/@\s]+v?\d+(?:\.\d+)*(?:[-+][a-z0-9.]+)?$/, '')
      .replace(/[-_]v?\d+(?:\.\d+)+(?:[-+][a-z0-9.]+)?$/, '')
  }
  return validName(name) && !SECRETS.some((shape) => shape.test(name)) ? name : 'other'
}

function validName(name: string): boolean {
  return name.length <= CLIENT_NAME_MAX && NAME.test(name)
}

/** The header when there is one, then the name from `initialize`, then the generic row. */
function clientOf(request: Request, named: unknown, generic: 'mcp' | 'api'): string {
  const raw = request.headers.get(CLIENT_HEADER) || named
  return raw === undefined || raw === null || raw === '' ? generic : sanitizeClient(raw)
}

/** Remembers one observation and sometimes queues a flush. It cannot throw into the request or delay it. */
export function trackClient(
  ctx: Background | undefined,
  kv: KvStore | undefined,
  request: Request,
  generic: 'mcp' | 'api',
  kind: Kind,
  named?: unknown,
): void {
  try {
    // The scanner on the Custos website is a person, not an agent.
    const origin = request.headers.get('Origin')
    if (origin && originAllowed(origin)) return
    observe(clientOf(request, named, generic), kind)
    if (!kv || Date.now() < nextFlush) return
    const work = flushClients(kv)
    ctx?.waitUntil(work)
  } catch {
    // The request already has its answer.
  }
}

function observe(name: string, kind: Kind): void {
  const seen = hour(Date.now())
  const one = { name, count: kind === 'use' ? 1 : 0, connections: kind === 'use' ? 0 : 1, firstSeen: seen, lastSeen: seen }
  if (addRow(pending, one)) pendingCapped = true
}

/**
 * Never rejects. One read, and one write when the stored value is old enough and something is
 * pending. A failed or corrupt read skips the write, so an outage cannot reset the counts.
 */
export async function flushClients(kv: KvStore): Promise<void> {
  const now = Date.now()
  if (pending.size === 0 || now < nextFlush) return
  // Set before the first await, so requests in this isolate cannot start a second flush.
  nextFlush = later(now)
  try {
    const stored = parseClients(await kv.get(CLIENTS_KEY))
    if (now - stored.flushedAt < FLUSH_MIN_INTERVAL) {
      nextFlush = later(Math.min(now, stored.flushedAt))
      return
    }
    const rows = new Map(stored.clients.map((row) => [row.name, row]))
    let capped = stored.capped || pendingCapped
    for (const row of pending.values()) {
      if (addRow(rows, row)) capped = true
    }
    // Dropped even when the write fails: it may have landed, and a repeat would count twice.
    pending = new Map()
    pendingCapped = false
    const next: StoredClients = { flushedAt: now, capped, clients: [...rows.values()] }
    await kv.put(CLIENTS_KEY, JSON.stringify(next))
  } catch {
    // The next flush tries again.
  }
}

/** A KV read only. Null means the key could not be read. A missing key is an empty list. */
export async function readClients(kv: KvStore | undefined): Promise<StoredClients | null> {
  if (!kv) return null
  try {
    return parseClients(await kv.get(CLIENTS_KEY))
  } catch {
    return null
  }
}

/** True when the name did not fit and went to `other`. */
function addRow(rows: Map<string, ClientRow>, row: ClientRow): boolean {
  const named = [...rows.keys()].filter((name) => !GENERIC_CLIENTS.includes(name)).length
  const full = !rows.has(row.name) && !GENERIC_CLIENTS.includes(row.name) && named >= MAX_CLIENTS
  const name = full ? 'other' : row.name
  const old = rows.get(name)
  rows.set(name, old
    ? {
        name,
        count: old.count + row.count,
        connections: old.connections + row.connections,
        firstSeen: old.firstSeen < row.firstSeen ? old.firstSeen : row.firstSeen,
        lastSeen: old.lastSeen > row.lastSeen ? old.lastSeen : row.lastSeen,
      }
    : { ...row, name })
  return full
}

function later(from: number): number {
  return from + FLUSH_MIN_INTERVAL + Math.floor(Math.random() * FLUSH_JITTER)
}

function hour(ms: number): string {
  return new Date(Math.floor(ms / HOUR) * HOUR).toISOString()
}

/** A missing key is empty. A corrupt one throws, so it is neither reported nor overwritten. */
function parseClients(raw: string | null): StoredClients {
  if (raw === null) return { flushedAt: 0, capped: false, clients: [] }
  const body = JSON.parse(raw) as StoredClients
  const valid = natural(body.flushedAt) && body.flushedAt <= 8.64e15 && typeof body.capped === 'boolean' && Array.isArray(body.clients) &&
    body.clients.length <= MAX_CLIENTS + GENERIC_CLIENTS.length && body.clients.every(validClient) &&
    new Set(body.clients.map((row) => row.name)).size === body.clients.length
  if (!valid) throw new Error('client shape')
  return body
}

/** Shape only. With sanitizeClient here, a stricter rule would make an already stored list unreadable. */
function validClient(row: ClientRow): boolean {
  return typeof row.name === 'string' && validName(row.name) &&
    natural(row.count) && natural(row.connections) && isoDate(row.firstSeen) && isoDate(row.lastSeen)
}

function natural(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isoDate(value: unknown): boolean {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:00:00\.000Z$/.test(value) && Number.isFinite(Date.parse(value))
}
