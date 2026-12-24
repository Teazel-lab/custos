import type { AppEnv } from '../types'
import { rpcFelt, selectorFromName, shortHex, u256 } from './felt'
import type { StarknetTx } from './parse'

/** starknet_chainId of mainnet: "SN_MAIN" as a short string. */
export const SN_MAIN = '0x534e5f4d41494e'

/**
 * Public mainnet fallbacks, in order, checked 17 Dec 2026. ZAN is listed as an open endpoint on
 * starknet.io/fullnodes-rpc-services (spec 0.9.0); PublicNode answers spec 0.10.3. Both support
 * starknet_simulateTransactions. Lava and Blast public endpoints are discontinued, and the public
 * starknet.drpc.org does not expose simulateTransactions, so none of them is used.
 */
export const STARKNET_PUBLIC_RPCS: readonly string[] = [
  'https://api.zan.top/public/starknet-mainnet',
  'https://starknet-rpc.publicnode.com',
]

const ALLOWED = new Set(['starknet_chainId', 'starknet_getNonce', 'starknet_simulateTransactions', 'starknet_call'])
const CALL_MS = 4_000
const SIMULATE_MS = 6_000
/** Errors the Starknet JSON-RPC spec defines. */
const CONTRACT_NOT_FOUND = 20
const TRANSACTION_EXECUTION_ERROR = 41

/** starknet_chainId per URL, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetStarknetRpcCache(): void {
  chainCache.clear()
}

export class StarknetRpcError extends Error {
  readonly code: number | undefined
  readonly data: unknown

  constructor(message: string, code: number | undefined, data: unknown) {
    super(message)
    this.name = 'StarknetRpcError'
    this.code = code
    this.data = data
  }
}

/** RPC_URL_STARKNET first when set, then the public fallbacks. Never an EVM URL. */
export function starknetRpcs(env: AppEnv): string[] {
  const configured = env.RPC_URL_STARKNET?.trim()
  const urls = configured ? [configured, ...STARKNET_PUBLIC_RPCS] : [...STARKNET_PUBLIC_RPCS]
  return [...new Set(urls)]
}

export async function starknetRpc(url: string, method: string, params: unknown, signal?: AbortSignal, ms = CALL_MS): Promise<unknown> {
  if (!ALLOWED.has(method)) throw new Error(`starknet rpc method not allowed: ${method}`)
  const timeout = AbortSignal.timeout(ms)
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`starknet rpc http ${response.status}`)
  const body = (await response.json()) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } }
  if (body.error) throw new StarknetRpcError(body.error.message ?? 'rpc error', body.error.code, body.error.data)
  return body.result
}

export type ChainAnswer = 'mainnet' | 'other' | 'down'

/** Whether the endpoint says it is Starknet mainnet. A transport failure is `down` and is not cached. */
export async function chainOf(url: string, signal?: AbortSignal): Promise<ChainAnswer> {
  const hit = chainCache.get(url)
  if (hit !== undefined) return hit ? 'mainnet' : 'other'
  try {
    const result = await starknetRpc(url, 'starknet_chainId', [], signal)
    if (typeof result !== 'string') return 'down'
    const mainnet = result.toLowerCase() === SN_MAIN
    chainCache.set(url, mainnet)
    return mainnet ? 'mainnet' : 'other'
  } catch (err) {
    if (signal?.aborted) throw err
    return 'down'
  }
}

/** The account's __execute__ calldata for Cairo 1 accounts: [n_calls, then per call: to, selector, calldata_len, ...calldata]. */
export function executeCalldata(tx: Pick<StarknetTx, 'calls'>): string[] {
  const out: string[] = [shortHex(BigInt(tx.calls.length))]
  for (const call of tx.calls) {
    out.push(shortHex(BigInt(call.to)), shortHex(BigInt(call.selector)), shortHex(BigInt(call.calldata.length)))
    for (const felt of call.calldata) out.push(shortHex(BigInt(felt)))
  }
  return out
}

const ZERO_BOUND = { max_amount: '0x0', max_price_per_unit: '0x0' }

/**
 * A v3 INVOKE for simulation only: no signature, zero resource bounds (with l1_data_gas, which spec 0.8+ needs),
 * tip 0, no paymaster or deployment data, L1 data availability. Fields are the ones spec 0.9 and 0.10 share.
 */
export function invokeV3(tx: StarknetTx, nonce: string): Record<string, unknown> {
  return {
    type: 'INVOKE',
    version: '0x3',
    sender_address: shortHex(BigInt(tx.account)),
    calldata: executeCalldata(tx),
    signature: [],
    nonce,
    resource_bounds: { l1_gas: ZERO_BOUND, l2_gas: ZERO_BOUND, l1_data_gas: ZERO_BOUND },
    tip: '0x0',
    paymaster_data: [],
    account_deployment_data: [],
    nonce_data_availability_mode: 'L1',
    fee_data_availability_mode: 'L1',
  }
}

export type SimulationOutcome =
  /** `trace` is the node's transaction_trace, untrusted. */
  | { kind: 'ok'; trace: unknown; url: string }
  /** The node refused to execute the transaction (TRANSACTION_EXECUTION_ERROR): it would fail. */
  | { kind: 'rejected'; reason: string }
  | { kind: 'not_deployed' }
  /** Every endpoint that answered starknet_chainId was another network. */
  | { kind: 'wrong_chain' }
  | { kind: 'unavailable' }

/**
 * Nonce, then starknet_simulateTransactions with SKIP_VALIDATE and SKIP_FEE_CHARGE, on the first endpoint that is
 * verified as mainnet and answers. A transport failure or a stale nonce moves on to the next endpoint.
 */
export async function simulateInvoke(env: AppEnv, tx: StarknetTx, signal?: AbortSignal): Promise<SimulationOutcome> {
  let wrongChain = false
  let reachable = false
  for (const url of starknetRpcs(env)) {
    if (signal?.aborted) break
    const chain = await chainOf(url, signal).catch(() => 'down' as const)
    if (chain === 'other') {
      wrongChain = true
      continue
    }
    if (chain === 'down') continue
    reachable = true
    let nonce: string
    try {
      const result = await starknetRpc(url, 'starknet_getNonce', ['latest', shortHex(BigInt(tx.account))], signal)
      if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{1,64}$/.test(result)) continue
      nonce = result.toLowerCase()
    } catch (err) {
      if (err instanceof StarknetRpcError && err.code === CONTRACT_NOT_FOUND) return { kind: 'not_deployed' }
      continue
    }
    try {
      const result = await starknetRpc(
        url,
        'starknet_simulateTransactions',
        ['latest', [invokeV3(tx, nonce)], ['SKIP_VALIDATE', 'SKIP_FEE_CHARGE']],
        signal,
        SIMULATE_MS,
      )
      const list = Array.isArray(result) ? result : (result as { simulated_transactions?: unknown } | null)?.simulated_transactions
      const first = Array.isArray(list) ? (list[0] as Record<string, unknown> | undefined) : undefined
      if (!first || typeof first !== 'object' || !first.transaction_trace) continue
      return { kind: 'ok', trace: first.transaction_trace, url }
    } catch (err) {
      if (err instanceof StarknetRpcError && err.code === TRANSACTION_EXECUTION_ERROR) {
        const reason = executionError(err.data)
        // A nonce that moved between the two calls (or a node behind its peers) says nothing about the transaction.
        if (/nonce/i.test(reason)) continue
        return { kind: 'rejected', reason }
      }
      if (err instanceof StarknetRpcError && err.code === CONTRACT_NOT_FOUND) return { kind: 'not_deployed' }
      continue
    }
  }
  if (wrongChain && !reachable) return { kind: 'wrong_chain' }
  return { kind: 'unavailable' }
}

/**
 * The account's balance of a token before the transaction, from the endpoint that ran the simulation (already verified
 * as mainnet). Cairo 1 tokens may only have balance_of. Null when it cannot be read.
 */
export async function readBalance(url: string, token: string, account: string, signal?: AbortSignal): Promise<bigint | null> {
  for (const name of ['balanceOf', 'balance_of']) {
    try {
      const request = {
        contract_address: shortHex(BigInt(token)),
        entry_point_selector: shortHex(BigInt(selectorFromName(name))),
        calldata: [shortHex(BigInt(account))],
      }
      const result = await starknetRpc(url, 'starknet_call', [request, 'latest'], signal)
      if (!Array.isArray(result) || result.length !== 2) return null
      const [low, high] = result.map(rpcFelt)
      return u256(low ?? undefined, high ?? undefined)
    } catch (err) {
      if (!(err instanceof StarknetRpcError)) return null
    }
  }
  return null
}

/** decimals() of a token, from the endpoint that ran the simulation. Null when it cannot be read or makes no sense. */
export async function readDecimals(url: string, token: string, signal?: AbortSignal): Promise<number | null> {
  try {
    const request = { contract_address: shortHex(BigInt(token)), entry_point_selector: shortHex(BigInt(selectorFromName('decimals'))), calldata: [] }
    const result = await starknetRpc(url, 'starknet_call', [request, 'latest'], signal)
    const decimals = Array.isArray(result) && result.length === 1 ? rpcFelt(result[0]) : null
    return decimals !== null && decimals <= 36n ? Number(decimals) : null
  } catch {
    return null
  }
}

/** execution_error is a string (spec 0.7) or a nested CONTRACT_EXECUTION_ERROR object (0.8+). Flattened, untrusted. */
export function executionError(data: unknown): string {
  const record = data && typeof data === 'object' ? (data as Record<string, unknown>) : {}
  const inner = record.execution_error ?? data
  return flatten(inner, 0) || 'execution failed'
}

function flatten(value: unknown, depth: number): string {
  if (depth > 8 || value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value !== 'object') return String(value)
  const record = value as Record<string, unknown>
  if ('error' in record) return flatten(record.error, depth + 1)
  if ('revert_reason' in record) return flatten(record.revert_reason, depth + 1)
  return ''
}

