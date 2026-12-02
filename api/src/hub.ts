import { dataWord, isAddress, padAddress, topicAddress } from './abi'
import { rpc, RpcError } from './rpc'

/** CustosHub on chain 56. Same address as MockAgentID on chain 97, which is a different contract. */
export const HUB_56 = '0xbc7e6af6f97f2a9a56a1784d3e17d31361ed8945'
/** The block that created the chain 56 hub. See Deployments in README.md. */
export const HUB_56_DEPLOY_BLOCK = 135_923_292

// web/test/dashboard.test.ts derives these four from the ABI and compares them.
export const ACTIVATED_TOPIC = '0xcffdf6de62e8d9ae544ba4c36565fe4bcef3c1a96f174abbe6c56e25e2b220ed'
export const ACTIVATED_COUNT = '0x06f9e52c'
export const IS_PROTECTED = '0xce35de95'
export const CHECK_COUNT = '0x69102190'

export interface Activation {
  address: string
  block: number
  txHash: string
  logIndex: number
  /** `Activated` carries block.timestamp, so no block lookup is needed. */
  timestamp: number | null
}

export const MIN_CHUNK = 10

export async function blockNumber(url: string, signal: AbortSignal): Promise<number> {
  return quantity(await rpc(url, 'eth_blockNumber', [], signal))
}

/** A short eth_call result, including `0x`, is a failed read. It is not a zero. */
export async function hubRead(url: string, data: string, block: number, signal: AbortSignal): Promise<number> {
  const word = await readWord(url, HUB_56, data, hex(block), signal)
  if (word > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('hub result')
  return Number(word)
}

/** First word of an eth_call. A short result throws. */
export async function readWord(url: string, to: string, data: string, block: string, signal: AbortSignal): Promise<bigint> {
  const result = await rpc(url, 'eth_call', [{ to, data }, block], signal)
  const word = typeof result === 'string' ? dataWord(result) : null
  if (word === null) throw new Error('call result')
  return word
}

export function walletCall(selector: string, address: string): string {
  return selector + padAddress(address)
}

export interface ScanResult {
  found: Activation[]
  /** Last block that was read. One less than `from` when nothing was. */
  cursor: number
  /** The range size that worked, for the next scan to start from. */
  chunk: number
  /** Smallest range that was refused, or timed out before anything was read. */
  refused: number | null
  calls: number
  failed: boolean
}

/**
 * Reads `Activated` logs from `from` to `to` in at most `maxCalls` eth_getLogs calls.
 * A range error halves the range and retries. Anything else stops the scan and keeps the
 * blocks that were read, so a failure never moves the cursor past an unread block. Running out
 * of time before any range was read also halves it, for the next scan. There is no retry in
 * this one, because the time is gone.
 */
export async function scanActivations(
  url: string,
  options: { from: number; to: number; chunk: number; maxCalls: number; stop?: (found: Activation[]) => boolean },
  signal: AbortSignal,
): Promise<ScanResult> {
  const result: ScanResult = { found: [], cursor: options.from - 1, chunk: options.chunk, refused: null, calls: 0, failed: false }
  while (result.cursor < options.to && result.calls < options.maxCalls && !options.stop?.(result.found)) {
    const from = result.cursor + 1
    const to = Math.min(options.to, from + result.chunk - 1)
    result.calls += 1
    try {
      const logs = await rpc(
        url,
        'eth_getLogs',
        [{ address: HUB_56, topics: [ACTIVATED_TOPIC], fromBlock: hex(from), toBlock: hex(to) }],
        signal,
      )
      if (!Array.isArray(logs)) throw new Error('logs shape')
      result.found.push(...logs.flatMap((log) => decodeActivation(log, from, to)))
      result.cursor = to
    } catch (err) {
      const span = to - from + 1
      const stalled = signal.aborted && result.cursor < options.from
      const tooLarge = !signal.aborted && rangeError(err)
      if ((stalled || tooLarge) && span > MIN_CHUNK) {
        result.refused = span
        result.chunk = Math.max(MIN_CHUNK, Math.floor(span / 2))
        if (tooLarge) continue
      }
      // Running out of time after some blocks were read is progress, not a failure.
      result.failed = !signal.aborted || stalled
      break
    }
  }
  return result
}

/** Providers disagree on the code and text of a range limit. A rate limit is not one. */
export function rangeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false
  if (!(err instanceof RpcError)) return err.message === 'rpc http 400' || err.message === 'rpc http 413'
  const message = err.message.toLowerCase()
  if (/\brate\b|\brate_?limit|too many requests|per second|quota|capacity/.test(message)) return false
  return err.code === -32005 || /range|limit|exceed|too (many|large|wide)|more than|maximum|response size/.test(message)
}

/** A malformed log fails the chunk. Skipping it would move the cursor past a real activation. */
function decodeActivation(value: unknown, from: number, to: number): Activation[] {
  const log = value as Record<string, unknown> | null
  if (!log || typeof log !== 'object') throw new Error('log shape')
  if (log.removed === true) return []
  const topics = log.topics
  if (!Array.isArray(topics) || typeof topics[1] !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(topics[1])) throw new Error('log shape')
  if (String(log.address).toLowerCase() !== HUB_56 || String(topics[0]).toLowerCase() !== ACTIVATED_TOPIC) throw new Error('log shape')
  if (typeof log.transactionHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(log.transactionHash)) throw new Error('log shape')
  const block = quantity(log.blockNumber)
  if (block < from || block > to) throw new Error('log shape')
  const address = topicAddress(topics[1])
  if (!isAddress(address)) throw new Error('log shape')
  const time = typeof log.data === 'string' && /^0x[0-9a-fA-F]{64}$/.test(log.data) ? Number(dataWord(log.data)) : null
  return [{
    address,
    block,
    txHash: log.transactionHash.toLowerCase(),
    logIndex: quantity(log.logIndex),
    timestamp: time !== null && Number.isSafeInteger(time) && time > 0 ? time : null,
  }]
}

function quantity(value: unknown): number {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]{1,13}$/.test(value)) throw new Error('quantity shape')
  return Number(value)
}

function hex(value: number): string {
  return '0x' + value.toString(16)
}
