import { cappedJson } from '../capped'
import { classifyRpcError, plainRpc, RpcError } from '../rpc'
import { withTimeout } from '../time'
import type { AppEnv } from '../types'
import { TRANSFER_CONFIRMATIONS } from './config'
import { isMagicValue, signatureCall } from './proof'

/**
 * Reads Base mainnet for direct transfers, through the same endpoint as the checks on Base (RPC_URL_8453). Only the calls
 * below, and none of them can send anything. When the answer is missing, malformed, late or from another chain, every
 * function here throws, so a doubt is never a payment.
 */
const BASE = 8453
const READ_MS = 10_000
/** The caller names the transaction, so somebody else chooses how large its receipt is. */
const MAX_ANSWER = 2_000_000

type Method = 'eth_chainId' | 'eth_blockNumber' | 'eth_getTransactionReceipt' | 'eth_getBlockByNumber' | 'eth_call'
type Read = (method: Method, params: unknown[]) => Promise<unknown>

/** An event of a transaction, in lower case. */
export interface Log { address: string; topics: string[]; data: string }

export type Transaction =
  /** The node does not know it: sent a moment ago, or never. */
  | { state: 'missing' }
  | { state: 'waiting'; confirmations: number }
  | { state: 'failed' }
  | { state: 'confirmed'; minedAt: number; logs: Log[] }

/** Runs `run` next to a read of the chain id, and takes its result only when that says Base mainnet. */
function onBase<T>(env: AppEnv, run: (read: Read) => Promise<T>): Promise<T> {
  const url = plainRpc(env, BASE)
  return withTimeout(async (signal) => {
    const read: Read = async (method, params) => {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal,
      })
      if (!response.ok) throw new Error(`rpc http ${response.status}`)
      const body = record(await cappedJson(response, MAX_ANSWER))
      if (body.error) {
        const { message, data, code } = record(body.error)
        throw new RpcError(typeof message === 'string' ? message : 'rpc error', data, typeof code === 'number' ? code : undefined)
      }
      return body.result
    }
    const [chain, value] = await Promise.all([read('eth_chainId', []), run(read)])
    if (quantity(chain) !== BASE) throw new Error('the RPC is not Base mainnet')
    return value
  }, READ_MS, 'base rpc')
}

/** Throws unless the RPC answers and is Base mainnet. */
export async function requireBase(env: AppEnv): Promise<void> {
  await onBase(env, async () => null)
}

/** The receipt of a transaction, once its block has TRANSFER_CONFIRMATIONS and is still part of the chain. */
export function readTransaction(env: AppEnv, hash: string): Promise<Transaction> {
  return onBase(env, async (read) => {
    const [found, latest] = await Promise.all([read('eth_getTransactionReceipt', [hash]), read('eth_blockNumber', [])])
    if (found === null) return { state: 'missing' }
    const { transactionHash, status, blockNumber, blockHash, logs } = record(found)
    const [mined, head] = [quantity(blockNumber), quantity(latest)]
    if (lower(transactionHash) !== hash || (status !== '0x1' && status !== '0x0') || mined === null || head === null || !Array.isArray(logs)) throw new Error('unexpected receipt')
    // A node can be a block behind another one behind the same URL, so this can be negative.
    const confirmations = Math.max(0, head - mined + 1)
    if (confirmations < TRANSFER_CONFIRMATIONS) return { state: 'waiting', confirmations }
    const block = record(await read('eth_getBlockByNumber', [blockNumber, false]))
    const time = quantity(block.timestamp)
    if (time === null || !lower(block.hash) || !lower(blockHash)) throw new Error('unexpected block')
    // Another block took the place of the one in the receipt, so the transaction has to be confirmed again.
    if (lower(block.hash) !== lower(blockHash)) return { state: 'waiting', confirmations: 0 }
    if (status === '0x0') return { state: 'failed' }
    return { state: 'confirmed', minedAt: time * 1000, logs: logs.map(record).filter((log) => log.removed !== true).map(toLog) }
  })
}

/**
 * Whether a contract wallet accepts a signature over `digest` (ERC-1271). Also asks the code that an EIP-7702 wallet
 * delegates to. False when the contract refuses or fails, and for an address without code, which answers with nothing.
 */
export function walletAccepts(env: AppEnv, wallet: string, digest: string, signature: string): Promise<boolean> {
  return onBase(env, async (read) => {
    try {
      return isMagicValue(await read('eth_call', [{ to: wallet, data: signatureCall(digest, signature) }, 'latest']))
    } catch (err) {
      if (classifyRpcError(err) === 'revert') return false
      throw err
    }
  })
}

const record = (value: unknown): Record<string, unknown> => (value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {})
const lower = (value: unknown): string => (typeof value === 'string' ? value.toLowerCase() : '')

function toLog({ address, topics, data }: Record<string, unknown>): Log {
  return { address: lower(address), topics: Array.isArray(topics) ? topics.map(lower) : [], data: lower(data) }
}

/** A block number, a time or a chain id. Null when it is not one. */
function quantity(value: unknown): number | null {
  return typeof value === 'string' && /^0x[0-9a-f]{1,13}$/i.test(value) ? Number(value) : null
}
