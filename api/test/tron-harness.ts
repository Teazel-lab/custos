import { bytesToHex, evmHex, sha256, tronAddress } from '../src/tron/address'
import { TRON_PUBLIC_RPCS } from '../src/tron/rpc'
import { TRX, USDT } from '../src/tron/tokens'
import type { TronCheckResponse } from '../src/tron/check'
import { handle } from '../src/index'
import type { AppEnv } from '../src/types'

/** Shared by the Tron tests: a protobuf writer (the reverse of src/tron/tx.ts), a mock full node and a mock GoPlus. No network. */

export const person = (n: number): string => tronAddress(`0x${n.toString(16).padStart(40, '7')}`) as string
export const WALLET = person(0xa11ce)
export const STRANGER = person(0xbad1)
export const FRIEND = person(0xf12)
export const APP = person(0xc0de)
export const TOKEN = person(0x70ce)
export const NOW = Date.now()
export const ONE = 1_000_000n
export const MAX = (1n << 256n) - 1n

type Bytes = number[]
const varint = (value: bigint): Bytes => (value < 128n ? [Number(value)] : [Number(value & 127n) | 128, ...varint(value >> 7n)])
const tag = (no: number, wire: number) => varint(BigInt(no * 8 + wire))
export const num = (no: number, value: bigint | number | boolean): Bytes => (BigInt(value) === 0n ? [] : [...tag(no, 0), ...varint(BigInt.asUintN(64, BigInt(value)))])
export const len = (no: number, bytes: Bytes): Bytes => [...tag(no, 2), ...varint(BigInt(bytes.length)), ...bytes]
export const hexed = (hex: string): Bytes => (hex.match(/../g) ?? []).map((byte) => parseInt(byte, 16))
export const text = (value: string): Bytes => [...new TextEncoder().encode(value)]
const addr = (no: number, address: string) => len(no, hexed(`41${evmHex(address).slice(2)}`))
export const toHex = (bytes: Bytes) => bytesToHex(Uint8Array.from(bytes))

export type Json = Record<string, unknown>
const n = (value: unknown) => BigInt((value ?? 0) as number)
const resource = (value: unknown) => ['BANDWIDTH', 'ENERGY'].indexOf((value ?? 'BANDWIDTH') as string)
const permissionBytes = (p: Json): Bytes => [
  ...num(1, n(p.type)), ...num(2, n(p.id)), ...len(3, text((p.permission_name as string) ?? 'p')), ...num(4, n(p.threshold)),
  ...(p.operations ? len(6, hexed(p.operations as string)) : []),
  ...(p.keys as Json[]).flatMap((key) => len(7, [...addr(1, key.address as string), ...num(2, n(key.weight))])),
]
/** Contract type number and encoder for what the tests send. */
const ENCODERS: Record<string, [id: number, encode: (v: Json, owner: Bytes) => Bytes]> = {
  AccountCreateContract: [0, (v, o) => [...o, ...addr(2, v.account_address as string)]],
  TransferContract: [1, (v, o) => [...o, ...addr(2, v.to_address as string), ...num(3, n(v.amount))]],
  TransferAssetContract: [2, (v) => [...len(1, text(v.asset_name as string)), ...addr(2, v.owner_address as string), ...addr(3, v.to_address as string), ...num(4, n(v.amount))]],
  VoteWitnessContract: [4, (v, o) => [...o, ...(v.votes as Json[]).flatMap((vote) => len(2, [...addr(1, vote.vote_address as string), ...num(2, n(vote.vote_count))]))]],
  ParticipateAssetIssueContract: [9, (v, o) => [...o, ...addr(2, v.to_address as string), ...len(3, text(v.asset_name as string)), ...num(4, n(v.amount))]],
  AccountUpdateContract: [10, (v) => [...len(1, text(v.account_name as string)), ...addr(2, v.owner_address as string)]],
  WithdrawBalanceContract: [13, (_v, o) => o],
  SetAccountIdContract: [19, (v) => [...len(1, text(v.account_id as string)), ...addr(2, v.owner_address as string)]],
  CreateSmartContract: [30, (_v, o) => [...o, ...len(2, [1 * 8, 1])]],
  TriggerSmartContract: [31, (v, o) => [
    ...o, ...addr(2, v.contract_address as string), ...num(3, n(v.call_value)), ...len(4, hexed((v.data as string) ?? '')), ...num(5, n(v.call_token_value)), ...num(6, n(v.token_id)),
  ]],
  UpdateSettingContract: [33, (v, o) => [...o, ...addr(2, v.contract_address as string), ...num(3, n(v.consume_user_resource_percent))]],
  ExchangeTransactionContract: [44, (v, o) => [...o, ...num(2, n(v.exchange_id))]],
  AccountPermissionUpdateContract: [46, (v, o) => [
    ...o, ...(v.owner ? len(2, permissionBytes(v.owner as Json)) : []), ...(v.witness ? len(3, permissionBytes(v.witness as Json)) : []),
    ...((v.actives ?? []) as Json[]).flatMap((active) => len(4, permissionBytes(active))),
  ]],
  ClearABIContract: [48, (v, o) => [...o, ...addr(2, v.contract_address as string)]],
  FreezeBalanceV2Contract: [54, (v, o) => [...o, ...num(2, n(v.frozen_balance)), ...num(3, resource(v.resource))]],
  UnfreezeBalanceV2Contract: [55, (v, o) => [...o, ...num(2, n(v.unfreeze_balance)), ...num(3, resource(v.resource))]],
  WithdrawExpireUnfreezeContract: [56, (_v, o) => o],
  DelegateResourceContract: [57, (v, o) => [
    ...o, ...num(2, resource(v.resource)), ...num(3, n(v.balance)), ...addr(4, v.receiver_address as string), ...num(5, v.lock === true), ...num(6, n(v.lock_period)),
  ]],
  UnDelegateResourceContract: [58, (v, o) => [...o, ...num(2, resource(v.resource)), ...num(3, n(v.balance)), ...addr(4, v.receiver_address as string)]],
  CancelAllUnfreezeV2Contract: [59, (_v, o) => o],
}

export const anyOf = (type: string, value: Bytes): Bytes => [...len(1, text(`type.googleapis.com/protocol.${type}`)), ...len(2, value)]
export const raw = (contract: Bytes, expiration = NOW + 60_000): Bytes => [...len(1, [1, 2]), ...len(4, [1, 2, 3, 4, 5, 6, 7, 8]), ...num(8, expiration), ...len(11, contract), ...num(14, NOW), ...num(18, 100_000_000)]
export function contractBytes(type: string, value: Json, permission = 0): Bytes {
  const [id, encode] = ENCODERS[type]!
  return [...num(1, id), ...len(2, anyOf(type, encode(value, addr(1, value.owner_address as string)))), ...num(5, permission)]
}

/** What TronWeb's transactionBuilder returns. */
export function build(type: string, fields: Json, options: { permission?: number; expiration?: number } = {}) {
  const value: Json = { owner_address: WALLET, ...fields }
  const bytes = raw(contractBytes(type, value, options.permission), options.expiration)
  return {
    visible: true,
    txID: bytesToHex(sha256(Uint8Array.from(bytes))),
    raw_data: {
      contract: [{ parameter: { value, type_url: `type.googleapis.com/protocol.${type}` }, type, ...(options.permission ? { Permission_id: options.permission } : {}) }],
      ref_block_bytes: '0102', ref_block_hash: '0102030405060708', expiration: options.expiration ?? NOW + 60_000, timestamp: NOW, fee_limit: 100_000_000,
    } as Json,
    raw_data_hex: toHex(bytes),
  }
}
export const body = (transaction: unknown, extra: Json = {}) => ({ chain: 'tron', transaction, ...extra })

// ---- calldata

export const word = (value: bigint | string) => (typeof value === 'bigint' ? value.toString(16) : evmHex(value).slice(2)).padStart(64, '0')
export const calldata = (selector: string, ...args: (bigint | string)[]) => selector + args.map(word).join('')
export const trigger = (contract: string, data: string, extra: Json = {}) => build('TriggerSmartContract', { contract_address: contract, data, ...extra })
export const transfer = (token: string, to: string, amount: bigint) => trigger(token, calldata('a9059cbb', to, amount))
export const approve = (token: string, spender: string, amount: bigint) => trigger(token, calldata('095ea7b3', spender, amount))

// ---- a mock full node and GoPlus

const TRANSFER = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL = '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const bare = (address: string) => evmHex(address).slice(2)
export const event = (token: string, from: string, to: string, amount: bigint) => ({ address: bare(token), topics: [TRANSFER, word(from), word(to)], data: word(amount) })
export const approvalEvent = (token: string, owner: string, spender: string, amount: bigint) => ({ address: bare(token), topics: [APPROVAL, word(owner), word(spender)], data: word(amount) })
export const paid = (from: string, to: string, sun: number) => ({ caller_address: `41${bare(from)}`, transferTo_address: `41${bare(to)}`, callValueInfo: [{ callValue: sun }], note: '63616c6c' })

export const MAINNET_GENESIS = '00000000000000001ebf88508a03865c71d452e25f4d51194196a1d22b6653dc'
const NILE_GENESIS = '0000000000000000d698d4192c56cb6be724a558448e2684802de4d6cd8690dc'
export const ALL_RIGHTS = '7fff1fc0033efb0f' + '0'.repeat(48)
export const rights = (...ids: number[]) => {
  const bytes = new Uint8Array(32)
  for (const id of ids) bytes[id >> 3]! |= 1 << (id & 7)
  return bytesToHex(bytes)
}
export const permission = (keys: [string, number][], threshold = 1, operations?: string) => ({ threshold, keys: keys.map(([address, weight]) => ({ address, weight })), ...(operations ? { operations } : {}) })

export interface Node {
  down?: boolean | string[]
  wrongChain?: boolean | string[]
  /** TRX in sun. 1,000 TRX unless set. */
  balance?: bigint
  /** Extra fields of the wallet's account. */
  account?: Json
  /** The whole answer for the wallet. */
  rawAccount?: Json
  accountsDown?: boolean
  contracts?: string[]
  tokenBalances?: Record<string, bigint | null>
  supply?: Record<string, bigint>
  logs?: unknown[]
  internal?: unknown[]
  /** The whole answer of the simulation. */
  simulation?: Json
  simulationDown?: boolean
}
export type GoPlus = Record<string, Json | 'down' | 'none'>

export let calls: { url: string; path: string; body: Json; headers: Record<string, string>; init: RequestInit | undefined }[] = []
export let goplusCalls: string[] = []
export const resetCalls = () => {
  calls = []
  goplusCalls = []
}

export const cleanToken = (extra: Json = {}): Json => ({ is_open_source: '1', is_honeypot: '0', cannot_sell_all: '0', is_mintable: '0', token_symbol: 'MOON', holders: [{ address: 'x' }], ...extra })
export const cleanAddress = (extra: Json = {}): Json => ({ phishing_activities: '0', stealing_attack: '0', cybercrime: '0', ...extra })

/** Every address and token is clean unless `goplus` says otherwise. */
export function install(node: Node = {}, goplus: GoPlus = {}): void {
  globalThis.fetch = async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target)
    if (url.startsWith('https://api.gopluslabs.io/')) {
      goplusCalls.push(url)
      const parsed = new URL(url)
      const isToken = parsed.pathname === '/api/v1/token_security/tron'
      if (!isToken && (!parsed.pathname.startsWith('/api/v1/address_security/T') || parsed.searchParams.get('chain_id') !== 'tron')) throw new Error(`unexpected GoPlus call ${url}`)
      const subject = isToken ? parsed.searchParams.get('contract_addresses') as string : parsed.pathname.split('/').pop() as string
      const given = goplus['*'] ?? goplus[subject]
      // A token record says nothing about the same contract in address security.
      const answer = given === undefined || (!isToken && typeof given === 'object' && 'is_honeypot' in given) ? (isToken ? cleanToken() : cleanAddress()) : given
      if (answer === 'down') return new Response('down', { status: 503 })
      if (answer === 'none') return Response.json({ code: 1, message: 'OK', result: isToken ? {} : null })
      return Response.json({ code: 1, message: 'OK', result: isToken ? { [subject]: answer } : answer })
    }
    const base = [...TRON_PUBLIC_RPCS, 'https://tron.test/base'].find((one) => url.startsWith(`${one}/wallet/`))
    if (!base) throw new Error(`unexpected fetch ${url}`)
    const path = url.slice(`${base}/wallet/`.length)
    const sent = JSON.parse(String(init?.body)) as Json
    calls.push({ url: base, path, body: sent, headers: init?.headers as Record<string, string>, init })
    const hit = (flag: boolean | string[] | undefined) => (Array.isArray(flag) ? flag.includes(base) : flag === true)
    if (hit(node.down)) return new Response('down', { status: 503 })
    if (path === 'getblockbynum') return Response.json({ blockID: hit(node.wrongChain) ? NILE_GENESIS : MAINNET_GENESIS, block_header: { raw_data: {} } })
    if (path === 'getaccount') {
      if (node.accountsDown) return Response.json({ Error: 'class java.lang.NullPointerException' })
      if (sent.address !== WALLET) return Response.json({ address: sent.address, ...(node.contracts?.includes(sent.address as string) ? { type: 'Contract' } : { balance: 5 }) })
      return Response.json(node.rawAccount ?? { address: WALLET, balance: Number(node.balance ?? 1_000n * ONE), ...node.account })
    }
    if (path !== 'triggerconstantcontract') throw new Error(`unexpected path ${path}`)
    const token = sent.contract_address as string
    const selector = String(sent.data).slice(0, 8)
    const ok = (value: bigint) => Response.json({ result: { result: true }, energy_used: 900, constant_result: [word(value)], transaction: { ret: [{}] } })
    if (selector === '70a08231') {
      const balance = node.tokenBalances?.[token]
      return balance === null ? Response.json({ result: { code: 'OTHER_ERROR', message: '00' } }) : ok(balance ?? 1_000n * ONE)
    }
    if (selector === '313ce567') return ok(6n)
    if (selector === '18160ddd') return ok(node.supply?.[token] ?? 10n ** 24n)
    if (node.simulationDown) return new Response('down', { status: 503 })
    if (node.simulation) return Response.json(node.simulation)
    return Response.json({
      result: { result: true }, energy_used: 30_000, constant_result: [word(1n)], transaction: { ret: [{}] },
      logs: node.logs ?? defaultLogs(sent), ...(node.internal ? { internal_transactions: node.internal } : {}),
    })
  }
}

/** The event a normal token emits for the call. */
function defaultLogs(sent: Json): unknown[] {
  const data = String(sent.data)
  const [owner, token] = [sent.owner_address as string, sent.contract_address as string]
  const at = (i: number) => data.slice(8 + i * 64, 72 + i * 64)
  const who = (i: number) => tronAddress(`0x${at(i).slice(24)}`) as string
  if (data.startsWith('a9059cbb')) return [event(token, owner, who(0), BigInt(`0x${at(1)}`))]
  if (data.startsWith('23b872dd')) return [event(token, who(0), who(1), BigInt(`0x${at(2)}`))]
  if (data.startsWith('095ea7b3')) return [approvalEvent(token, owner, who(0), BigInt(`0x${at(1)}`))]
  return []
}

export class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}
export function env(kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'x', ...extra } as AppEnv
}
export const post = (payload: unknown, path = '/check') => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })

export async function check(payload: unknown, on: AppEnv = env()): Promise<TronCheckResponse> {
  const response = await handle(post(payload), on)
  const result = (await response.json()) as TronCheckResponse & { error?: string }
  if (response.status !== 200) throw new Error(`${response.status} ${result.error}`)
  // House rules for every answer: no dashes used as punctuation, an explanation for every reason, and never a complete miss.
  for (const reason of result.reasons) if (!reason.explanation) throw new Error(`no explanation for ${reason.code}`)
  const copy = [result.summary, ...result.reasons.flatMap((reason) => [reason.message, reason.explanation]), ...result.coverage.notes].join('\n')
  if (/[–—]| - /.test(copy) || /\bblock(?:s|ed)\b/i.test(copy.replace(/produce blocks/g, ''))) throw new Error(`copy: ${copy}`)
  if (!result.complete && result.verdict === 'safe') throw new Error('incomplete and safe')
  return result
}
export const codes = (result: TronCheckResponse, severity?: string) => result.reasons.filter((reason) => !severity || reason.severity === severity).map((reason) => reason.code)
export { TRX, USDT }
