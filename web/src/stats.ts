import { isAddress } from 'viem'
import { API_BASE } from './config'

export interface VerifiedUser {
  address: string
  handle: string | null
  block: number
  /** Unix seconds. */
  timestamp: number | null
  txHash: string
  /** `checkCount` on CustosHub, from the wallet's own `logCheck` calls. Null or missing when unknown. */
  checkCount?: number | null
  isProtected?: boolean | null
  /** Answered API and MCP checks that named this wallet since per-wallet counting began. Null when unknown. */
  apiChecks?: { total: number; safe: number; warn: number; danger: number } | null
}

export interface AgentClient {
  /** What the client calls itself, or one of GENERIC_CLIENTS. */
  name: string
  /** Answered tool calls and checks. */
  count: number
  /** MCP connections. Not uses. */
  connections: number
  lastSeen: string
}

/** Rows the API uses for traffic that did not name a client it can list. */
export const GENERIC_CLIENTS: readonly string[] = ['mcp', 'api', 'other']

export interface StatsResponse {
  verified: {
    /** Null when the API has no chain read to report. It is not zero. */
    count: number | null
    users: VerifiedUser[]
    indexing: boolean
  }
  usage: {
    totalChecks: number
    uniqueAgents: number
    uniqueAgentsCapped: boolean
    verdicts: { safe: number; warn: number; danger: number }
    /**
     * Checks per chain ID. Only when the API sent them; null when they were sent malformed (unknown, not zero).
     * The API keeps 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338, solana, starknet, sui, tron, ton, near and stellar today. Other IDs are kept so a new chain needs no change here.
     */
    chains?: Record<string, number> | null
  } | null
  /** Null when the API could not read the client list. It is not an empty list. */
  agents: {
    clients: AgentClient[]
    clientsCapped: boolean
    uniqueWallets: number | null
    uniqueWalletsCapped: boolean
    updatedAt: string | null
  } | null
  degraded: boolean
  updatedAt: string | null
}

export async function fetchStats(): Promise<StatsResponse> {
  const response = await fetch(`${API_BASE}/stats`, { signal: AbortSignal.timeout(20_000) })
  if (response.status === 429) throw new Error('Rate limit exceeded. Wait a minute and try again.')
  if (!response.ok) throw new Error('The stats API did not answer.')
  return parseStats(await response.json())
}

/** Counts come from the API or the page shows none. A missing number is an error, not a zero. */
export function parseStats(value: unknown): StatsResponse {
  const body = record(value)
  const verified = record(body.verified)
  if (!Array.isArray(verified.users) || typeof body.degraded !== 'boolean') throw shape()
  let usage: StatsResponse['usage'] = null
  if (body.usage !== null) {
    const raw = record(body.usage)
    const verdicts = record(raw.verdicts)
    usage = {
      totalChecks: count(raw.totalChecks),
      uniqueAgents: count(raw.uniqueAgents),
      uniqueAgentsCapped: raw.uniqueAgentsCapped === true,
      verdicts: { safe: count(verdicts.safe), warn: count(verdicts.warn), danger: count(verdicts.danger) },
      // Only when the API sent them, so usage from an older API keeps its shape.
      ...('chains' in raw ? { chains: chains(raw.chains) } : {}),
    }
  }
  return {
    verified: {
      count: verified.count === null ? null : count(verified.count),
      users: verified.users.flatMap(user),
      indexing: verified.indexing === true,
    },
    usage,
    agents: agents(body.agents),
    degraded: body.degraded,
    updatedAt: date(body.updatedAt),
  }
}

/** Null for a malformed chain list: unknown, not zero. It never takes the other counts down with it. */
function chains(value: unknown): Record<string, number> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const out: Record<string, number> = {}
  for (const [id, n] of Object.entries(value as Record<string, unknown>)) {
    if (!/^(?:[1-9][0-9]{0,9}|solana|starknet|sui|tron|ton|near|stellar)$/.test(id) || !natural(n)) return null
    out[id] = Number(n)
  }
  return out
}

/**
 * Null when the section is missing (an older API) or malformed. Both are unknown, not empty, and
 * neither may take the on-chain list and the check counts down with it.
 */
function agents(value: unknown): StatsResponse['agents'] {
  try {
    const raw = record(value)
    if (!Array.isArray(raw.clients)) return null
    return {
      clients: raw.clients.map(client),
      clientsCapped: raw.clientsCapped === true,
      uniqueWallets: raw.uniqueWallets === null ? null : count(raw.uniqueWallets),
      uniqueWalletsCapped: raw.uniqueWalletsCapped === true,
      updatedAt: date(raw.updatedAt),
    }
  } catch {
    return null
  }
}

function client(value: unknown): AgentClient {
  const row = record(value)
  const lastSeen = date(row.lastSeen)
  if (typeof row.name !== 'string' || !/^[a-z0-9][a-z0-9._-]{0,39}$/.test(row.name) || lastSeen === null) throw shape()
  return { name: row.name, count: count(row.count), connections: count(row.connections), lastSeen }
}

/** The address and hash go into explorer links, so a row with a bad one is dropped. */
function user(value: unknown): VerifiedUser[] {
  if (!value || typeof value !== 'object') return []
  const row = value as Record<string, unknown>
  if (typeof row.address !== 'string' || !isAddress(row.address, { strict: false })) return []
  if (typeof row.txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(row.txHash)) return []
  if (!Number.isSafeInteger(row.block) || Number(row.block) < 0) return []
  const time = row.timestamp
  return [{
    address: row.address,
    handle: typeof row.handle === 'string' && row.handle.length > 0 ? row.handle.slice(0, 80) : null,
    block: Number(row.block),
    timestamp: typeof time === 'number' && Number.isSafeInteger(time) && time > 0 && time < 8.64e12 ? time : null,
    txHash: row.txHash,
    // Only when the API sent them, so a row from an older API keeps its shape.
    ...('checkCount' in row ? { checkCount: natural(row.checkCount) ? Number(row.checkCount) : null } : {}),
    ...('isProtected' in row ? { isProtected: typeof row.isProtected === 'boolean' ? row.isProtected : null } : {}),
    ...('apiChecks' in row ? { apiChecks: apiChecks(row.apiChecks) } : {}),
  }]
}

/** Null for a missing or malformed count: unknown, not zero. */
function apiChecks(value: unknown): VerifiedUser['apiChecks'] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const raw = value as Record<string, unknown>
  if (![raw.total, raw.safe, raw.warn, raw.danger].every(natural)) return null
  return { total: Number(raw.total), safe: Number(raw.safe), warn: Number(raw.warn), danger: Number(raw.danger) }
}

function natural(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw shape()
  return value as Record<string, unknown>
}

function date(value: unknown): string | null {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw shape()
  return value
}

function shape(): Error {
  return new Error('The stats response was not in the expected shape.')
}
