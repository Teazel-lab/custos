import type { ChainId, KvStore, Tx, Verdict } from './types'

/**
 * Aggregate check counts, kept in the CACHE namespace under `stats:`.
 *
 * Stored: a total, a count per verdict, a count per chain, and a set of truncated SHA-256
 * hashes of `from`. Not stored: `to`, calldata, value, IP, or the address itself. An address
 * is public and guessable, so a hash hides it from a casual reader of KV and nobody else.
 *
 * KV has no atomic increment. Counters are read, changed, and written on one of
 * COUNTER_SHARDS keys picked at random. Two writes to one key at the same time, or a write
 * from a location that still sees an older value (up to about 60 seconds), keep only one.
 * KV also refuses more than one write per second to a key. Every one of those loses a count,
 * so the totals can be low and are not inflated by a race.
 *
 * Wallets go to a shard chosen by their own hash, so the same wallet is never in two shards.
 * A wallet lost to a race is added again by its next check. A full shard takes no more
 * wallets, and the count is then a floor (`uniqueAgentsCapped`).
 */
export const COUNTER_SHARDS = 16
export const AGENT_SHARD_MAX = 4_000
const AGENT_SHARDS = [...'0123456789abcdef']
const HASH_CHARS = 16

/** The website fills this sender in when the visitor has none. It is not an agent. */
export const EXAMPLE_SENDER = '0x0000000000000000000000000000000000000001'

/** The part of ExecutionContext this Worker uses. */
export interface Background {
  waitUntil(promise: Promise<unknown>): void
}

export interface Counters {
  total: number
  verdicts: Record<Verdict, number>
  chains: Record<ChainId, number>
}

export interface Usage {
  totalChecks: number
  uniqueAgents: number
  uniqueAgentsCapped: boolean
  verdicts: Record<Verdict, number>
  chains: Record<ChainId, number>
}

/** Queues the write behind the response. It cannot throw into the check or delay it. */
export function trackCheck(ctx: Background | undefined, kv: KvStore | undefined, tx: Tx, verdict: Verdict): void {
  try {
    const work = recordCheck(kv, tx, verdict)
    ctx?.waitUntil(work)
  } catch {
    // The check already has its answer.
  }
}

/** Never rejects. A failed read skips the write, so an outage cannot reset a counter. */
export async function recordCheck(kv: KvStore | undefined, tx: Pick<Tx, 'chainId' | 'from'>, verdict: Verdict): Promise<void> {
  if (!kv) return
  await Promise.allSettled([countCheck(kv, tx.chainId, verdict), rememberAgent(kv, tx.from)])
}

/** Null means the counters could not be read. It does not mean zero. */
export async function readUsage(kv: KvStore | undefined): Promise<Usage | null> {
  if (!kv) return null
  try {
    const [counters, agents] = await Promise.all([
      Promise.all(Array.from({ length: COUNTER_SHARDS }, async (_, shard) => parseCounters(await kv.get(counterKey(shard))))),
      Promise.all(AGENT_SHARDS.map(async (shard) => parseAgents(await kv.get(agentKey(shard))))),
    ])
    const sum = emptyCounters()
    for (const item of counters) {
      sum.total += item.total
      sum.verdicts.safe += item.verdicts.safe
      sum.verdicts.warn += item.verdicts.warn
      sum.verdicts.danger += item.verdicts.danger
      sum.chains[56] += item.chains[56]
      sum.chains[97] += item.chains[97]
      sum.chains[8453] += item.chains[8453]
    }
    return {
      totalChecks: sum.total,
      uniqueAgents: agents.reduce((count, shard) => count + new Set(shard).size, 0),
      uniqueAgentsCapped: agents.some((shard) => shard.length >= AGENT_SHARD_MAX),
      verdicts: sum.verdicts,
      chains: sum.chains,
    }
  } catch {
    return null
  }
}

async function countCheck(kv: KvStore, chainId: ChainId, verdict: Verdict): Promise<void> {
  const key = counterKey(Math.floor(Math.random() * COUNTER_SHARDS))
  const counters = parseCounters(await kv.get(key))
  counters.total += 1
  counters.verdicts[verdict] += 1
  counters.chains[chainId] += 1
  await kv.put(key, JSON.stringify(counters))
}

async function rememberAgent(kv: KvStore, from: string): Promise<void> {
  const address = from.toLowerCase()
  if (address === EXAMPLE_SENDER) return
  const hash = (await sha256(`custos-agent:${address}`)).slice(0, HASH_CHARS)
  const key = agentKey(hash.charAt(0))
  const agents = parseAgents(await kv.get(key))
  if (agents.includes(hash) || agents.length >= AGENT_SHARD_MAX) return
  agents.push(hash)
  await kv.put(key, JSON.stringify(agents))
}

export function counterKey(shard: number): string {
  return `stats:checks:${shard}`
}

export function agentKey(shard: string): string {
  return `stats:agents:${shard}`
}

function emptyCounters(): Counters {
  return { total: 0, verdicts: { safe: 0, warn: 0, danger: 0 }, chains: { 56: 0, 97: 0, 8453: 0 } }
}

/** A missing key is zero. A corrupt one throws, so it is neither reported nor overwritten. */
function parseCounters(raw: string | null): Counters {
  if (raw === null) return emptyCounters()
  const body = JSON.parse(raw) as Counters
  const values = [
    body.total, body.verdicts.safe, body.verdicts.warn, body.verdicts.danger,
    body.chains[56], body.chains[97], body.chains[8453],
  ]
  if (!values.every((value) => Number.isSafeInteger(value) && value >= 0)) throw new Error('counter shape')
  return body
}

function parseAgents(raw: string | null): string[] {
  if (raw === null) return []
  const body = JSON.parse(raw) as unknown
  if (!Array.isArray(body) || !body.every((item) => typeof item === 'string')) throw new Error('agent shape')
  return body
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
