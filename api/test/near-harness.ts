import { base58Decode, base58Encode } from '../src/solana/bytes'
import { handle } from '../src/index'
import type { NearCheckResponse } from '../src/near/check'
import { NEAR_GENESIS, NEAR_PUBLIC_RPCS } from '../src/near/rpc'
import type { AppEnv } from '../src/types'

/** A Borsh writer of its own, so that the tests do not share mistakes with the reader. */
export type Bytes = number[]
export const le = (value: bigint | number, size: number): Bytes => Array.from({ length: size }, (_, i) => Number((BigInt(value) >> BigInt(8 * i)) & 255n))
export const str = (text: string): Bytes => { const bytes = [...new TextEncoder().encode(text)]; return [...le(bytes.length, 4), ...bytes] }
export const vec = (items: Bytes[]): Bytes => [...le(items.length, 4), ...items.flat()]
export const blob = (bytes: Bytes): Bytes => [...le(bytes.length, 4), ...bytes]
export const some = (bytes: Bytes): Bytes => [1, ...bytes]
export const none: Bytes = [0]
export const b64 = (bytes: Bytes | Uint8Array): string => Buffer.from(bytes).toString('base64')
export const hex = (text: string): Bytes => [...Buffer.from(text, 'hex')]

export const ONE = 10n ** 24n
export const TGAS = 10n ** 12n
export const WALLET = 'alice.near'
export const FRIEND = 'bob.near'
export const STRANGER = 'evil-drainer.near'
export const APP = 'app.example.near'
export const TOKEN = 'moon.token.near'
export const NFT = 'nft.collection.near'
export const USDT = 'usdt.tether-token.near'
export const NOW_HEIGHT = 230_000_000

const pub = (fill: number, size = 32) => new Array<number>(size).fill(fill)
export const keyOf = (bytes: Bytes, type = 'ed25519') => `${type}:${base58Encode(Uint8Array.from(bytes))}`
/** The full access key of the wallet, an app key on it, and one nobody knows. */
export const OWN = pub(7)
export const APP_KEY = pub(8)
export const NEW = pub(9)
export const OWN_KEY = keyOf(OWN)
export const NEW_KEY = keyOf(NEW)
export const edKey = (bytes: Bytes): Bytes => [0, ...bytes]
/** The key pair and the signature of the first test in RFC 8032. The key is public knowledge, and controls nothing. */
export const PRIVATE_KEY = keyOf(hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a'))
export const SIGNATURE = keyOf(hex('e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b'))

export const act = {
  createAccount: (): Bytes => [0],
  deploy: (code: Bytes = [1, 2, 3]): Bytes => [1, ...blob(code)],
  call: (method: string, args: unknown = {}, deposit: bigint = 0n, gas = 30n * TGAS): Bytes => [2, ...str(method), ...(args instanceof Uint8Array ? blob([...args]) : str(typeof args === 'string' ? args : JSON.stringify(args))), ...le(gas, 8), ...le(deposit, 16)],
  transfer: (amount: bigint): Bytes => [3, ...le(amount, 16)],
  stake: (amount: bigint, key = NEW): Bytes => [4, ...le(amount, 16), ...edKey(key)],
  addKey: (permission: Bytes, key = NEW): Bytes => [5, ...edKey(key), ...le(0, 8), ...permission],
  deleteKey: (key = OWN): Bytes => [6, ...edKey(key)],
  deleteAccount: (beneficiary: string): Bytes => [7, ...str(beneficiary)],
  delegate: (inner: Bytes, signature: Bytes = [0, ...pub(0, 64)]): Bytes => [8, ...inner, ...signature],
  deployGlobal: (mode: 0 | 1, code: Bytes = [1, 2]): Bytes => [9, ...blob(code), mode],
  useGlobal: (contract: Bytes): Bytes => [10, ...contract],
  deterministic: (contract: Bytes, deposit: bigint, data: Bytes[] = []): Bytes => [11, 0, ...contract, ...vec(data), ...le(deposit, 16)],
  toGasKey: (amount: bigint, key = NEW): Bytes => [12, ...edKey(key), ...le(amount, 16)],
  fromGasKey: (amount: bigint, key = NEW): Bytes => [13, ...edKey(key), ...le(amount, 16)],
  delegateV2: (inner: Bytes, signature: Bytes = [0, ...pub(0, 64)]): Bytes => [14, 0, ...inner, ...signature],
  universal: (state: Bytes, deposit: bigint): Bytes => [15, ...blob(state), ...le(deposit, 16)],
}
export const byAccount = (id: string): Bytes => [1, ...str(id)]
export const byHash: Bytes = [0, ...pub(5)]
export const FULL: Bytes = [1]
export const functionKey = (receiver: string, methods: string[], allowance: bigint | null): Bytes => [0, ...(allowance === null ? none : some(le(allowance, 16))), ...str(receiver), ...vec(methods.map(str))]
export const gasKey = (nonces: number): Bytes => [...le(0, 16), ...le(nonces, 2)]

export interface TxOptions { signer?: string; key?: Bytes; nonce?: bigint; hash?: Bytes }
const HASH = pub(3)
export const tx = (receiver: string, actions: Bytes[], { signer = WALLET, key = OWN, nonce = 100n, hash = HASH }: TxOptions = {}): Bytes =>
  [...str(signer), ...edKey(key), ...le(nonce, 8), ...str(receiver), ...hash, ...vec(actions)]
export const txV1 = (receiver: string, actions: Bytes[], { signer = WALLET, key = OWN, nonce = 100n, hash = HASH, gasIndex, mode = 0 }: TxOptions & { gasIndex?: number; mode?: number } = {}): Bytes =>
  [1, ...str(signer), ...edKey(key), ...(gasIndex === undefined ? [0, ...le(nonce, 8)] : [1, ...le(nonce, 8), ...le(gasIndex, 2)]), ...str(receiver), ...hash, ...vec(actions), mode]
export const delegate = (receiver: string, actions: Bytes[], { sender = WALLET, until = NOW_HEIGHT + 200, key = OWN }: { sender?: string; until?: number; key?: Bytes } = {}): Bytes =>
  [...str(sender), ...str(receiver), ...vec(actions), ...le(1, 8), ...le(until, 8), ...edKey(key)]
export const delegateV2 = (receiver: string, actions: Bytes[], { sender = WALLET, until = NOW_HEIGHT + 200, key = OWN } = {}): Bytes =>
  [...str(sender), ...str(receiver), ...vec(actions), 0, ...le(1, 8), ...le(until, 8), ...edKey(key)]

export async function signer(): Promise<{ key: Bytes; sign: (bytes: Bytes) => Promise<Bytes> }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const key = [...new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)]
  return { key, sign: async (bytes) => [0, ...new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, await crypto.subtle.digest('SHA-256', Uint8Array.from(bytes))))] }
}

export type Json = Record<string, unknown>
export interface World {
  /** Null does not exist. An account that is not listed is a plain one with 10 NEAR. */
  accounts?: Record<string, { amount?: bigint; contract?: boolean; global?: boolean; storage?: number; locked?: bigint } | null>
  /** By account: key, permission as the RPC writes it, nonce. */
  keys?: Record<string, [key: string, permission: unknown, nonce: number][]>
  /** By token, then owner. */
  balances?: Record<string, Record<string, unknown>>
  labels?: Record<string, unknown>
  /** Endpoints (or parts of a request) that answer HTTP 500. */
  down?: string[]
  /** Endpoints that are the testnet. */
  wrongChain?: string[]
  prices?: Record<string, number>
}
export const calls: { url: string; body: Json; init: RequestInit }[] = []
const CONTRACTS = new Set([APP, TOKEN, NFT, USDT, 'wrap.near', 'intents.near', 'v2.ref-finance.near'])

/** Mocks fetch for the public RPCs, NEAR_RPC_URL and CoinGecko. Anything else throws. */
export function install(world: World = {}): void {
  calls.length = 0
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    if (url.startsWith('https://api.coingecko.com/') || url.startsWith('https://pro-api.coingecko.com/')) {
      calls.push({ url, body: {}, init })
      return Response.json(Object.fromEntries(Object.entries(world.prices ?? {}).map(([id, usd]) => [id, { usd, last_updated_at: Math.floor(Date.now() / 1000) }])))
    }
    if (![...NEAR_PUBLIC_RPCS, 'https://near.example.test/rpc', 'https://rpc.mainnet.fastnear.com'].includes(url)) throw new Error(`unexpected request to ${url}`)
    const text = String(init.body)
    const body = JSON.parse(text) as Json
    calls.push({ url, body, init })
    if (init.signal?.aborted) throw new Error('aborted')
    if (world.down?.some((part) => url.includes(part) || text.includes(part))) return new Response('no', { status: 500 })
    const ok = (result: Json) => Response.json({ jsonrpc: '2.0', id: body.id, result })
    if (body.method === 'status') {
      const isTest = world.wrongChain?.some((part) => url.includes(part))
      return ok({ chain_id: isTest ? 'testnet' : 'mainnet', genesis_hash: isTest ? 'FWJ9kR6KFWoyMoNjpLXXGHeuiy7tEY6GmoFeCA5yuc6b' : NEAR_GENESIS, protocol_version: 89 })
    }
    const params = body.params as Json
    const id = params.account_id as string
    const account = world.accounts && id in world.accounts ? world.accounts[id] : {}
    const missing = () => Response.json({ jsonrpc: '2.0', id: body.id, error: { name: 'HANDLER_ERROR', cause: { name: 'UNKNOWN_ACCOUNT', info: { requested_account_id: id } }, code: -32000, message: 'Server error' } })
    const block = { block_height: NOW_HEIGHT, block_hash: base58Encode(Uint8Array.from(HASH)) }
    if (params.request_type === 'view_account') {
      if (!account) return missing()
      const code = (account.contract ?? CONTRACTS.has(id)) ? base58Encode(Uint8Array.from(pub(4))) : '1'.repeat(32)
      return ok({ amount: String(account.amount ?? 10n * ONE), locked: String(account.locked ?? 0n), code_hash: code, storage_usage: account.storage ?? 182, storage_paid_at: 0, ...(account.global ? { global_contract_account_id: 'code.near' } : {}), ...block })
    }
    if (params.request_type === 'view_access_key_list') {
      if (!account) return missing()
      const keys = world.keys?.[id] ?? (id === WALLET ? [[OWN_KEY, 'FullAccess', 5]] : [])
      return ok({ keys: keys.map(([key, permission, nonce]) => ({ public_key: key, access_key: { nonce, permission } })), ...block })
    }
    if (params.request_type === 'call_function') {
      if (!account) return missing()
      const args = JSON.parse(Buffer.from(params.args_base64 as string, 'base64').toString()) as Json
      const value = params.method_name === 'ft_balance_of' ? world.balances?.[id]?.[args.account_id as string] : params.method_name === 'ft_metadata' ? world.labels?.[id] : undefined
      if (value === undefined) return ok({ error: 'wasm execution failed with error: MethodResolveError(MethodNotFound)', logs: [], ...block })
      return ok({ result: [...new TextEncoder().encode(JSON.stringify(value))], logs: [], ...block })
    }
    throw new Error(`unexpected NEAR request ${text}`)
  }) as typeof fetch
}

export class Kv {
  store = new Map<string, string>()
  get = async (key: string) => this.store.get(key) ?? null
  put = async (key: string, value: string) => void this.store.set(key, value)
  delete = async (key: string) => void this.store.delete(key)
}
export const env = (kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv => ({ CACHE: kv, CHECK_LIMIT: { limit: async () => ({ success: true }) }, LLM_BASE_URL: '', LLM_MODEL: '', ...extra })
export const post = (body: unknown, path = '/check') => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
export const body = (transaction: unknown, extra: Json = {}): Json => ({ chain: 'near', transaction, ...extra })

export async function check(input: Json, on = env()): Promise<NearCheckResponse> {
  const response = await handle(post(input), on)
  const text = await response.text()
  if (response.status !== 200) throw new Error(`${response.status} ${text}`)
  return JSON.parse(text) as NearCheckResponse
}
/** Checks a transaction of the wallet in base64. */
export const send = (receiver: string, actions: Bytes[], extra: Json = {}, options: TxOptions = {}, on = env()) => check(body(b64(tx(receiver, actions, options)), extra), on)
export async function refuse(input: unknown): Promise<string> {
  const response = await handle(post(input), env())
  const { error } = (await response.json()) as { error: string }
  if (response.status !== 400) throw new Error(`expected 400, got ${response.status} for ${JSON.stringify(input).slice(0, 200)}`)
  return error
}
export const codes = (result: NearCheckResponse, severity?: string) => result.reasons.filter((item) => !severity || item.severity === severity).map((item) => item.code)
export const reasonOf = (result: NearCheckResponse, code: string) => result.reasons.find((item) => item.code === code)
export { base58Decode }
