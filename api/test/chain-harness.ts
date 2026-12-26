import { ed25519 } from '@noble/curves/ed25519.js'
import { NEAR_GENESIS } from '../src/near/rpc'
import { resetNearRpcCache } from '../src/near/rpc'
import { MAINNET_PASSPHRASE } from '../src/stellar/assets'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { resetSuiRpcCache, SUI_MAINNET } from '../src/sui/rpc'
import { resetStarknetRpcCache, SN_MAIN } from '../src/starknet/rpc'
import { MAINNET_FILE_HASH, MAINNET_ROOT_HASH, resetTonRpcCache } from '../src/ton/rpc'
import { resetTronRpcCache, TRON_MAINNET_SUFFIX } from '../src/tron/rpc'
import type { AppEnv } from '../src/types'
import V from './fixtures/chain-vectors.json'

/**
 * One mock node per chain for the policy and revoke tests. `nodes` holds what the account looks like on the chain. Everything
 * else (reputation, simulations) fails, as if every source were down, so a check is incomplete and a policy has to hold on
 * what the transaction itself says.
 */

export const SEED = new Uint8Array(32).fill(7)
export const OTHER_SEED = new Uint8Array(32).fill(8)
export const b64 = (bytes: Uint8Array): string => Buffer.from(bytes).toString('base64')
export const sign = (bytes: Uint8Array, seed = SEED): string => b64(ed25519.sign(bytes, seed))

export interface Nodes {
  down?: boolean
  /** Signers of the Stellar account. Undefined: no such account. */
  stellar?: Record<string, unknown>
  tron?: Record<string, unknown>
  allowance?: Record<string, bigint>
  tronscan?: unknown[] | 'down'
  trongrid?: unknown[]
  /** What verifySignature says. */
  sui?: boolean
  suiCaps?: unknown[]
  suiAllowances?: unknown[]
  near?: { public_key: string; access_key: unknown }[]
  nearExists?: boolean
  ton?: Record<string, unknown>
  starknet?: 'VALID' | 'invalid' | 'missing'
  starknetEvents?: unknown[]
  starknetAllowance?: (calldata: string[], to: string, selector: string) => string[] | null
  /** The execute_invocation of a simulation. A text is sent as it is, in place of the whole answer. */
  starknetTrace?: Record<string, unknown> | string
  solanaAccounts?: Record<string, unknown[]>
  /** RpcSimulateTransactionResult. The accounts themselves read as missing. */
  solanaSim?: Record<string, unknown>
}

export let nodes: Nodes = {}
export const calls: string[] = []
export function setNodes(next: Nodes): void {
  nodes = next
}

const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })

async function answer(url: string, body: any): Promise<Response> {
  if (nodes.down) throw new TypeError('down')
  const { hostname, pathname } = new URL(url)
  if (hostname.startsWith('horizon.')) {
    if (pathname === '/') return Response.json({ network_passphrase: MAINNET_PASSPHRASE, history_latest_ledger: 1 })
    if (!nodes.stellar) return Response.json({ type: 'https://stellar.org/horizon-errors/not_found', status: 404 }, { status: 404 })
    return Response.json({ sequence: '41', subentry_count: 0, balances: [{ asset_type: 'native', balance: '50.0000000', selling_liabilities: '0.0000000' }], thresholds: { low_threshold: 0, med_threshold: 0, high_threshold: 0 }, flags: {}, signers: [{ key: V.stellar.address, weight: 1 }], ...nodes.stellar })
  }
  if (hostname === 'apilist.tronscanapi.com') {
    if (nodes.tronscan === 'down' || !nodes.tronscan) return new Response('no', { status: 503 })
    return Response.json({ total: nodes.tronscan.length, data: nodes.tronscan })
  }
  if (hostname === 'api.trongrid.io' || hostname === 'tron-rpc.publicnode.com') {
    if (pathname.startsWith('/v1/accounts/')) return nodes.trongrid ? Response.json({ data: nodes.trongrid }) : new Response('no', { status: 503 })
    if (pathname.endsWith('/getblockbynum')) return Response.json({ blockID: `${'0'.repeat(16)}${'1'.repeat(40)}${TRON_MAINNET_SUFFIX}` })
    if (pathname.endsWith('/getnowblock')) return Response.json({ blockID: `000000000550ee9e${'88c75ad0d13619af'}${'0'.repeat(32)}`, block_header: { raw_data: { timestamp: 1_798_245_174_000 } } })
    if (pathname.endsWith('/getaccount')) return Response.json(body.address === V.tron.address ? nodes.tron ?? {} : { address: body.address, type: 'Contract' })
    const key = `${body.contract_address}:${String(body.data).slice(-40)}`
    const amount = nodes.allowance?.[key]
    return Response.json(amount === undefined ? { result: { result: false } } : { result: { result: true }, constant_result: [amount.toString(16).padStart(64, '0')] })
  }
  if (hostname === 'graphql.mainnet.sui.io') {
    if (body.query.includes('chainIdentifier')) return Response.json({ data: { chainIdentifier: SUI_MAINNET } })
    if (body.query.includes('verifySignature')) {
      return nodes.sui === false ? Response.json({ data: { verifySignature: null }, errors: [{ message: 'Verification failed', extensions: { code: 'BAD_USER_INPUT' }, path: ['verifySignature'] }] }) : Response.json({ data: { verifySignature: { success: true } } })
    }
    if (body.query.includes('AllowanceCap')) return Response.json({ data: { address: { objects: { pageInfo: { hasNextPage: false }, nodes: nodes.suiCaps ?? [] } } } })
    if (body.query.includes('multiGetObjects')) return Response.json({ data: { multiGetObjects: nodes.suiAllowances ?? [] } })
    return new Response('no', { status: 503 })
  }
  if (hostname.endsWith('fastnear.com') || hostname.endsWith('near.org')) {
    if (body.method === 'status') return reply({ chain_id: 'mainnet', genesis_hash: NEAR_GENESIS })
    if (body.params.request_type === 'view_access_key_list' && nodes.near && body.params.account_id !== 'bob.near') return reply({ keys: nodes.near })
    if (body.params.request_type === 'view_account' && nodes.nearExists) return reply({ amount: '1', locked: '0', storage_usage: 1, block_height: 1, code_hash: '1'.repeat(32) })
    return Response.json({ jsonrpc: '2.0', id: 1, error: { cause: { name: 'UNKNOWN_ACCOUNT' } } })
  }
  if (hostname === 'toncenter.com') {
    if (pathname.endsWith('getMasterchainInfo')) return Response.json({ ok: true, result: { init: { root_hash: MAINNET_ROOT_HASH, file_hash: MAINNET_FILE_HASH } } })
    if (pathname.endsWith('accountStates')) return Response.json({ accounts: nodes.ton ? [nodes.ton] : [] })
    return new Response('no', { status: 503 })
  }
  if (hostname === 'api.zan.top' || hostname === 'starknet-rpc.publicnode.com') {
    if (body.method === 'starknet_simulateTransactions' && typeof nodes.starknetTrace === 'string') return new Response(nodes.starknetTrace)
    const one = (item: any): unknown => {
      if (item.method === 'starknet_chainId') return { result: SN_MAIN }
      if (item.method === 'starknet_blockNumber') return { result: 100 }
      if (item.method === 'starknet_getNonce' && nodes.starknetTrace) return { result: '0x5' }
      if (item.method === 'starknet_simulateTransactions' && nodes.starknetTrace) return { result: [{ transaction_trace: { type: 'INVOKE', execute_invocation: nodes.starknetTrace } }] }
      if (item.method === 'starknet_getEvents') return { result: { events: nodes.starknetEvents ?? [] } }
      if (item.method === 'starknet_call' && nodes.starknetAllowance) {
        const { calldata, contract_address, entry_point_selector } = item.params[0]
        const result = nodes.starknetAllowance(calldata, contract_address, entry_point_selector)
        return result ? { result } : { error: { code: 21, message: 'no such entry point' } }
      }
      if (item.method === 'starknet_call' && nodes.starknet) {
        return nodes.starknet === 'VALID' ? { result: ['0x56414c4944'] } : nodes.starknet === 'missing' ? { error: { code: 20, message: 'Contract not found' } } : { error: { code: 40, message: 'Contract error', data: 'invalid signature' } }
      }
      return { error: { code: -32000, message: 'no' } }
    }
    return Response.json(Array.isArray(body) ? body.map((item) => ({ jsonrpc: '2.0', id: item.id, ...(one(item) as object) })) : { jsonrpc: '2.0', id: 1, ...(one(body) as object) })
  }
  if (hostname === 'api.mainnet-beta.solana.com') {
    if (body.method === 'getTokenAccountsByOwner' && nodes.solanaAccounts) return reply({ value: nodes.solanaAccounts[body.params[1].programId] ?? [] })
    if (body.method === 'simulateTransaction' && nodes.solanaSim) return reply({ value: { err: null, accounts: body.params[1].accounts.addresses.map(() => null), innerInstructions: [], fee: 5000, ...nodes.solanaSim } })
    if (body.method === 'getMultipleAccounts' && nodes.solanaSim) return reply({ value: body.params[0].map(() => null) })
    if (body.method === 'getLatestBlockhash') return reply({ value: { blockhash: V.solanaRevoke.blockhash } })
    return new Response('no', { status: 503 })
  }
  return new Response('no', { status: 503 })
}

const original = globalThis.fetch
export function install(): void {
  nodes = {}
  calls.length = 0
  for (const reset of [resetNearRpcCache, resetStellarRpcCache, resetSuiRpcCache, resetStarknetRpcCache, resetTonRpcCache, resetTronRpcCache]) reset()
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input)
    calls.push(url)
    return answer(url, init?.body ? JSON.parse(String(init.body)) : undefined)
  }) as typeof fetch
}
export function restore(): void {
  globalThis.fetch = original
}

export class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}
export const envWith = (kv: Kv): AppEnv => ({ CACHE: kv, CHECK_LIMIT: { async limit() { return { success: true } } }, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'm' })
export { V }
