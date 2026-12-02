import { isAddress } from 'viem'
import { API_BASE } from './config'

export interface VerifiedUser {
  address: string
  handle: string | null
  block: number
  /** Unix seconds. */
  timestamp: number | null
  txHash: string
}

export interface StatsResponse {
  verified: {
    /** Null when the API has no chain read to report. It is not zero. */
    count: number | null
    goal: number
    users: VerifiedUser[]
    indexing: boolean
  }
  usage: {
    totalChecks: number
    uniqueAgents: number
    uniqueAgentsCapped: boolean
    verdicts: { safe: number; warn: number; danger: number }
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
  const goal = count(verified.goal)
  if (goal === 0) throw shape()
  let usage: StatsResponse['usage'] = null
  if (body.usage !== null) {
    const raw = record(body.usage)
    const verdicts = record(raw.verdicts)
    usage = {
      totalChecks: count(raw.totalChecks),
      uniqueAgents: count(raw.uniqueAgents),
      uniqueAgentsCapped: raw.uniqueAgentsCapped === true,
      verdicts: { safe: count(verdicts.safe), warn: count(verdicts.warn), danger: count(verdicts.danger) },
    }
  }
  return {
    verified: {
      count: verified.count === null ? null : count(verified.count),
      goal,
      users: verified.users.flatMap(user),
      indexing: verified.indexing === true,
    },
    usage,
    degraded: body.degraded,
    updatedAt: typeof body.updatedAt === 'string' && Number.isFinite(Date.parse(body.updatedAt)) ? body.updatedAt : null,
  }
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
  }]
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw shape()
  return value as Record<string, unknown>
}

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw shape()
  return value
}

function shape(): Error {
  return new Error('The stats response was not in the expected shape.')
}
