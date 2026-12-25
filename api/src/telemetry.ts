import { CHAIN_IDS } from './chains'
import type { ChainId, ChainKey, KvStore, Tx, Verdict } from './types'

/**
 * Aggregate check counts, kept in the CACHE namespace under `stats:`.
 *
 * Stored: a total, a count per verdict, a count per chain, a set of truncated SHA-256
 * hashes of `from`, and a count per verdict for each of those hashes. Not stored: `to`, calldata,
 * value, IP, or the address itself. An address is public and guessable, so a hash hides it from
 * a casual reader of KV and nobody else.
 *
 * `from` is whatever the caller sent and is not authenticated. A per-wallet count says that checks
 * named this wallet, not that its owner made them.
 *
 * KV has no atomic increment. Counters are read, changed, and written on one of
 * COUNTER_SHARDS keys picked at random. Two writes to one key at the same time, or a write
 * from a location that still sees an older value (up to about 60 seconds), keep only one.
 * KV also refuses more than one write per second to a key. Every one of those loses a count,
 * so the totals can be low and are not inflated by a race.
 *
 * Per-wallet counts live in the same value as the aggregate counters, so one write carries both
 * and GET /stats needs no further read. A wallet can therefore have a row in every counter shard,
 * and its count is the sum of them. A full shard takes no new wallets, so counts are a floor.
 * Counting started when this was deployed. The hashes stored before then carry no counts.
 *
 * Wallets go to a shard chosen by their own hash, so the same wallet is never in two shards.
 * A wallet lost to a race is added again by its next check. A full shard takes no more
 * wallets, and the count is then a floor (`uniqueAgentsCapped`).
 */
export const COUNTER_SHARDS = 16
export const AGENT_SHARD_MAX = 4_000
/** Most wallets with counts in one counter shard, about 60 KB. A check reads and rewrites one shard. */
export const WALLET_SHARD_MAX = 2_000
const AGENT_SHARDS = [...'0123456789abcdef']
const HASH_CHARS = 16

/** The website fills this sender in when the visitor has none. It is not an agent. */
export const EXAMPLE_SENDER = '0x0000000000000000000000000000000000000001'

/** The part of ExecutionContext this Worker uses. */
export interface Background {
  waitUntil(promise: Promise<unknown>): void
}

/** safe, warn, danger. */
type Tally = [number, number, number]
const TALLY_SLOT: Record<Verdict, 0 | 1 | 2> = { safe: 0, warn: 1, danger: 2 }

export interface Counters {
  total: number
  verdicts: Record<Verdict, number>
  chains: Record<ChainKey, number>
  /** By wallet hash. Missing in a value written before per-wallet counts. */
  wallets?: Record<string, Tally>
}

/** Answered checks that named one wallet as `from`, on every chain. */
export interface ApiChecks {
  total: number
  safe: number
  warn: number
  danger: number
}

export interface Usage {
  totalChecks: number
  uniqueAgents: number
  uniqueAgentsCapped: boolean
  verdicts: Record<Verdict, number>
  chains: Record<ChainKey, number>
}

export interface Checks {
  usage: Usage
  /** Zeros for a wallet with no counted check. The caller decides which wallets may be shown. */
  forWallet(address: string): Promise<ApiChecks>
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

/**
 * Counts a Solana check. The wallet count is keyed by a hash of `solana:<signer>`, so a base58 key never
 * collides with an EVM address hash and the signer itself is not stored.
 */
export function trackSolanaCheck(ctx: Background | undefined, kv: KvStore | undefined, signer: string, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'solana', from: `solana:${signer}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a Starknet check. Keyed by a hash of `starknet:<account>`, like Solana. `account` is already normalised to 0x + 64 lowercase hex. */
export function trackStarknetCheck(ctx: Background | undefined, kv: KvStore | undefined, account: string, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'starknet', from: `starknet:${account}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/**
 * Counts a signature check under its EVM chain, like a transaction check. Only the chain, the verdict and the wallet
 * hash are kept: no message, typed data, token or spender. Without a wallet address only the totals change.
 */
export function trackSignatureCheck(ctx: Background | undefined, kv: KvStore | undefined, chainId: ChainId, wallet: string | null, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId, from: wallet ?? EXAMPLE_SENDER }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a Sui check. Keyed by a hash of `sui:<sender>`, like Solana. `sender` is already normalised to 0x + 64 lowercase hex. */
export function trackSuiCheck(ctx: Background | undefined, kv: KvStore | undefined, sender: string, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'sui', from: `sui:${sender}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a Tron check. Keyed by a hash of `tron:<owner>`, like Solana. `owner` is the base58 address, whose case matters. */
export function trackTronCheck(ctx: Background | undefined, kv: KvStore | undefined, owner: string, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'tron', from: `tron:${owner}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a TON check. Keyed by a hash of `ton:<sender>`, like Solana. Without a known wallet only the totals change. */
export function trackTonCheck(ctx: Background | undefined, kv: KvStore | undefined, sender: string | null, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'ton', from: sender === null ? EXAMPLE_SENDER : `ton:${sender}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a NEAR check. Keyed by a hash of `near:<signer>`, like TON. */
export function trackNearCheck(ctx: Background | undefined, kv: KvStore | undefined, signer: string | null, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'near', from: signer === null ? EXAMPLE_SENDER : `near:${signer}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Counts a Stellar check. Keyed by a hash of `stellar:<account>`, like NEAR. */
export function trackStellarCheck(ctx: Background | undefined, kv: KvStore | undefined, account: string, verdict: Verdict): void {
  try {
    ctx?.waitUntil(recordCheck(kv, { chainId: 'stellar', from: `stellar:${account}` }, verdict))
  } catch {
    // The check already has its answer.
  }
}

/** Never rejects. A failed read skips the write, so an outage cannot reset a counter. */
export async function recordCheck(kv: KvStore | undefined, tx: { chainId: ChainKey; from: string }, verdict: Verdict): Promise<void> {
  if (!kv) return
  // Base58 keys are case-sensitive; only EVM addresses are lowercased.
  const address = tx.chainId === 'solana' || tx.chainId === 'tron' ? tx.from : tx.from.toLowerCase()
  // A hash that cannot be made loses the wallet, not the check.
  const hash = address === EXAMPLE_SENDER ? null : await walletHash(address).catch(() => null)
  await Promise.allSettled([countCheck(kv, tx.chainId, verdict, hash), hash === null ? null : rememberAgent(kv, hash)])
}

/** Null means the counters could not be read. It does not mean zero. */
export async function readUsage(kv: KvStore | undefined): Promise<Usage | null> {
  return (await readChecks(kv))?.usage ?? null
}

/** The aggregate and per-wallet counts, from one read of each key. Null as for readUsage. */
export async function readChecks(kv: KvStore | undefined): Promise<Checks | null> {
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
      for (const id of CHAIN_KEYS) sum.chains[id] += item.chains[id]
    }
    const usage: Usage = {
      totalChecks: sum.total,
      uniqueAgents: agents.reduce((count, shard) => count + new Set(shard).size, 0),
      uniqueAgentsCapped: agents.some((shard) => shard.length >= AGENT_SHARD_MAX),
      verdicts: sum.verdicts,
      chains: sum.chains,
    }
    return { usage, forWallet: async (address) => walletSum(counters, await walletHash(address.toLowerCase())) }
  } catch {
    return null
  }
}

function walletSum(shards: Counters[], hash: string): ApiChecks {
  const sum: ApiChecks = { total: 0, safe: 0, warn: 0, danger: 0 }
  for (const { wallets } of shards) {
    const [safe, warn, danger] = wallets?.[hash] ?? [0, 0, 0]
    sum.total += safe + warn + danger
    sum.safe += safe
    sum.warn += warn
    sum.danger += danger
  }
  return sum
}

async function countCheck(kv: KvStore, chainId: ChainKey, verdict: Verdict, hash: string | null): Promise<void> {
  const key = counterKey(Math.floor(Math.random() * COUNTER_SHARDS))
  const counters = parseCounters(await kv.get(key))
  counters.total += 1
  counters.verdicts[verdict] += 1
  counters.chains[chainId] += 1
  if (hash !== null) countWallet(counters, hash, verdict)
  await kv.put(key, JSON.stringify(counters))
}

function countWallet(counters: Counters, hash: string, verdict: Verdict): void {
  const wallets = (counters.wallets ??= {})
  if (!wallets[hash] && Object.keys(wallets).length >= WALLET_SHARD_MAX) return
  const tally = (wallets[hash] ??= [0, 0, 0])
  tally[TALLY_SLOT[verdict]] += 1
}

async function rememberAgent(kv: KvStore, hash: string): Promise<void> {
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
  return { total: 0, verdicts: { safe: 0, warn: 0, danger: 0 }, chains: zeroChains() }
}

/** Every supported chain at zero. */
export function zeroChains(): Record<ChainKey, number> {
  return Object.fromEntries(CHAIN_KEYS.map((id) => [id, 0])) as Record<ChainKey, number>
}

/** Every counter key: the EVM chain ids, `solana`, `starknet`, `sui`, `tron`, `ton`, `near` and `stellar`. */
export const CHAIN_KEYS: readonly ChainKey[] = [...CHAIN_IDS, 'solana', 'starknet', 'sui', 'tron', 'ton', 'near', 'stellar']

/**
 * Chains 56, 97 and 8453 must be present. A chain added later (1, 42161, 137, 5042, 99901, 4663, solana, 999, 43114, 10, 480, 3338, starknet, sui, tron, ton, near, stellar) is missing from a
 * value written before it was supported, and counts as zero. Throws on anything else.
 */
export function normalizeChains(raw: unknown): Record<ChainKey, number> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('chain shape')
  const body = raw as Record<string, unknown>
  const chains = zeroChains()
  for (const id of CHAIN_KEYS) {
    const value = body[id]
    if (value === undefined && !LEGACY_CHAINS.has(id)) continue
    if (!natural(value)) throw new Error('chain shape')
    chains[id] = value as number
  }
  return chains
}

const LEGACY_CHAINS: ReadonlySet<ChainKey> = new Set([56, 97, 8453])

/** A missing key is zero. A corrupt one throws, so it is neither reported nor overwritten. */
function parseCounters(raw: string | null): Counters {
  if (raw === null) return emptyCounters()
  const body = JSON.parse(raw) as Counters
  const values = [body.total, body.verdicts.safe, body.verdicts.warn, body.verdicts.danger]
  if (!values.every(natural) || (body.wallets !== undefined && !validWallets(body.wallets))) throw new Error('counter shape')
  body.chains = normalizeChains(body.chains)
  return body
}

function validWallets(wallets: unknown): boolean {
  return typeof wallets === 'object' && wallets !== null && !Array.isArray(wallets) &&
    Object.values(wallets).every((tally) => Array.isArray(tally) && tally.length === 3 && tally.every(natural))
}

function natural(value: unknown): boolean {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function parseAgents(raw: string | null): string[] {
  if (raw === null) return []
  const body = JSON.parse(raw) as unknown
  if (!Array.isArray(body) || !body.every((item) => typeof item === 'string')) throw new Error('agent shape')
  return body
}

/** `address` must be lowercase. */
async function walletHash(address: string): Promise<string> {
  return (await sha256(`custos-agent:${address}`)).slice(0, HASH_CHARS)
}

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}
