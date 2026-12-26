import { AnswerTooLarge, cappedJson } from '../capped'
import type { AppEnv } from '../types'
import { feltHex, rpcFelt, selectorFromName, shortHex, u256 } from './felt'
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

const ALLOWED = new Set(['starknet_chainId', 'starknet_getNonce', 'starknet_simulateTransactions', 'starknet_call', 'starknet_getEvents', 'starknet_blockNumber'])
const CALL_MS = 4_000
const SIMULATE_MS = 6_000
/** Bytes of one answer. The trace of a large multicall is the biggest of them. */
const MAX_ANSWER = 8_000_000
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
  const body = (await cappedJson(response, MAX_ANSWER)) as { result?: unknown; error?: { code?: number; message?: string; data?: unknown } }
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
  /** It ran, but the trace is larger than Custos reads. The called contracts decide how large it gets. */
  | { kind: 'too_large' }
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
      if (err instanceof AnswerTooLarge) return { kind: 'too_large' }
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


/** "VALID" as a short string, and 1: the two answers accounts give for a signature that is right. */
const VALID = new Set([0x56414c4944n, 1n])
const MAX_SIGNATURE = 64

/**
 * Asks the account contract itself whether `signature` is its own signature of `hash` (SNIP-6 is_valid_signature), because
 * on Starknet only the account knows its keys. Null when no node verified as mainnet gave an answer.
 */
export async function isValidSignature(env: AppEnv, account: string, hash: string, signature: readonly bigint[], signal?: AbortSignal): Promise<'valid' | 'invalid' | 'not_deployed' | null> {
  if (signature.length === 0 || signature.length > MAX_SIGNATURE) return 'invalid'
  for (const url of starknetRpcs(env)) {
    if ((await chainOf(url, signal).catch(() => 'down' as const)) !== 'mainnet') continue
    let refused = false
    for (const name of ['is_valid_signature', 'isValidSignature']) {
      try {
        const request = {
          contract_address: shortHex(BigInt(account)), entry_point_selector: shortHex(BigInt(selectorFromName(name))),
          calldata: [hash, ...[BigInt(signature.length), ...signature].map(shortHex)],
        }
        const result = await starknetRpc(url, 'starknet_call', [request, 'latest'], signal)
        const answer = Array.isArray(result) && result.length === 1 ? rpcFelt(result[0]) : null
        return answer !== null && VALID.has(answer) ? 'valid' : 'invalid'
      } catch (err) {
        if (!(err instanceof StarknetRpcError) || err.code === undefined) break
        if (err.code === CONTRACT_NOT_FOUND) return 'not_deployed'
        // The account reverts for a wrong signature, or has no function of this name. Any other code is a problem of the node.
        if (err.code !== 40 && err.code !== 21) break
        refused = true
      }
    }
    if (refused) return 'invalid'
  }
  return null
}

/** One JSON-RPC batch of view calls. A call the contract refuses is null. A node that takes no batches throws. */
async function callBatch(url: string, calls: { to: string; entrypoint: string; calldata: string[] }[], signal?: AbortSignal): Promise<(bigint[] | null)[]> {
  if (calls.length === 0) return []
  const timeout = AbortSignal.timeout(SIMULATE_MS)
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    body: JSON.stringify(calls.map((call, id) => ({
      jsonrpc: '2.0', id, method: 'starknet_call',
      params: [{ contract_address: shortHex(BigInt(call.to)), entry_point_selector: shortHex(BigInt(selectorFromName(call.entrypoint))), calldata: call.calldata.map((felt) => shortHex(BigInt(felt))) }, 'latest'],
    }))),
  })
  if (!response.ok) throw new Error(`starknet rpc http ${response.status}`)
  const body = await cappedJson(response, MAX_ANSWER)
  if (!Array.isArray(body) || body.length !== calls.length) throw new Error('starknet batch')
  const out: (bigint[] | null)[] = calls.map(() => null)
  for (const item of body as { id?: unknown; result?: unknown; error?: { code?: unknown } }[]) {
    if (typeof item?.id !== 'number' || !(item.id in out)) throw new Error('starknet batch')
    if (item.error) {
      if (item.error.code !== 40 && item.error.code !== 21 && item.error.code !== CONTRACT_NOT_FOUND) throw new Error('starknet batch')
      continue
    }
    const felts = Array.isArray(item.result) ? item.result.map(rpcFelt) : []
    out[item.id] = felts.some((felt) => felt === null) ? null : (felts as bigint[])
  }
  return out
}

const APPROVAL_EVENT = selectorFromName('Approval')
const OPERATOR_EVENT = selectorFromName('ApprovalForAll')
/** About three weeks of blocks, read first because recent approvals matter most. */
export const RECENT_BLOCKS = 1_000_000
const PAGE = 1_000
/** Pages for the recent blocks, and for everything before them. */
const RECENT_PAGES = 2
const OLD_PAGES = 1

export interface AllowancePair {
  token: string
  spender: string
  isOperator: boolean
}

/**
 * Allowances a wallet has now. Tokens that index the owner in their events are found through starknet_getEvents, in at most three
 * pages. `known` are tokens that may not do so: each of them is asked about every spender that was found or is given.
 * `isWhole` is false when there were more events than Custos reads.
 */
export async function readAllowances(env: AppEnv, owner: string, known: readonly string[], spenders: readonly string[], cap: number, signal?: AbortSignal): Promise<{ list: (AllowancePair & { amount: bigint; entrypoint: string })[]; isWhole: boolean } | null> {
  const own = shortHex(BigInt(owner))
  // The last public endpoint comes first here: it takes batches, and the other one answers them with 429.
  const urls = starknetRpcs(env)
  const order = env.RPC_URL_STARKNET?.trim() ? urls : [...urls].reverse()
  for (const url of order) {
    if ((await chainOf(url, signal).catch(() => 'down' as const)) !== 'mainnet') continue
    try {
      const head = await starknetRpc(url, 'starknet_blockNumber', [], signal)
      if (typeof head !== 'number' || !Number.isSafeInteger(head)) continue
      const pairs = new Map<string, AllowancePair>()
      const split = Math.max(head - RECENT_BLOCKS, 0)
      const scan = async (from: number, to: { block_number: number } | 'latest', pages: number): Promise<boolean> => {
        let token: string | undefined
        for (let page = 0; page < pages; page++) {
          const filter = { from_block: { block_number: from }, to_block: to, keys: [[shortHex(BigInt(APPROVAL_EVENT)), shortHex(BigInt(OPERATOR_EVENT))], [own]], chunk_size: PAGE, ...(token ? { continuation_token: token } : {}) }
          const answer = (await starknetRpc(url, 'starknet_getEvents', [filter], signal, SIMULATE_MS)) as { events?: unknown; continuation_token?: unknown } | null
          if (!Array.isArray(answer?.events)) throw new Error('starknet events')
          for (const raw of answer.events as { from_address?: unknown; keys?: unknown }[]) {
            const keys = Array.isArray(raw?.keys) ? raw.keys.map(rpcFelt) : []
            const contract = rpcFelt(raw?.from_address)
            // An NFT that approves one item has the item as a fourth key.
            if (contract === null || keys.length !== 3 || keys.some((key) => key === null) || keys[2] === 0n) continue
            const pair = { token: feltHex(contract), spender: feltHex(keys[2]!), isOperator: feltHex(keys[0]!) === OPERATOR_EVENT }
            pairs.set(`${pair.token}|${pair.spender}|${pair.isOperator}`, pair)
          }
          if (typeof answer.continuation_token !== 'string') return true
          token = answer.continuation_token
        }
        return false
      }
      const recent = await scan(split, 'latest', RECENT_PAGES)
      const old = split === 0 || (await scan(0, { block_number: split - 1 }, OLD_PAGES))
      const named = new Set([...spenders, ...[...pairs.values()].filter((pair) => !pair.isOperator).map((pair) => pair.spender)])
      for (const token of known) for (const spender of named) if (!pairs.has(`${token}|${spender}|false`)) pairs.set(`${token}|${spender}|false`, { token, spender, isOperator: false })
      const list = [...pairs.values()].slice(0, cap)
      const ask = (pair: AllowancePair, isOld: boolean) => ({ to: pair.token, entrypoint: pair.isOperator ? (isOld ? 'isApprovedForAll' : 'is_approved_for_all') : 'allowance', calldata: [owner, pair.spender] })
      const answers = await callBatch(url, list.map((pair) => ask(pair, false)), signal)
      // Older collections only have the other spelling.
      const again = list.flatMap((pair, i) => (answers[i] === null && pair.isOperator ? [i] : []))
      const olds = await callBatch(url, again.map((i) => ask(list[i]!, true)), signal)
      const isOldName = new Set(again)
      again.forEach((i, at) => { answers[i] = olds[at]! })
      return {
        isWhole: recent && old && pairs.size <= cap,
        list: list.flatMap((pair, i) => {
          const felts = answers[i]
          const amount = !felts ? null : pair.isOperator ? felts[0] ?? null : felts.length === 1 ? felts[0]! : u256(felts[0], felts[1])
          return amount ? [{ ...pair, amount, entrypoint: pair.isOperator ? (isOldName.has(i) ? 'setApprovalForAll' : 'set_approval_for_all') : 'approve' }] : []
        }),
      }
    } catch (err) {
      if (signal?.aborted) return null
      void err
    }
  }
  return null
}
