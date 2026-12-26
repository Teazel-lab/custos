import { friendly } from '../src/ton/address'
import { Builder, parseRoot, toBase64, toBoc, type Cell } from '../src/ton/cell'
import { OP } from '../src/ton/body'
import type { TonCheckResponse } from '../src/ton/check'
import { parseTonTx } from '../src/ton/parse'
import { MAINNET_FILE_HASH, MAINNET_ROOT_HASH, TONAPI, TONCENTER } from '../src/ton/rpc'
import { USDT } from '../src/ton/tokens'
import { handle } from '../src/index'
import type { AppEnv } from '../src/types'
import { WALLET_CODES } from './ton-vectors'

/** Shared by the TON tests: a writer for wallet requests, and a mock TON Center and tonapi. No network. */

export type Json = Record<string, unknown>

/** A raw address with a readable end. */
export const person = (n: number): string => `0:${n.toString(16).padStart(64, '7')}`
export const WALLET = person(0xa11ce)
export const FRIEND = person(0xf1)
export const STRANGER = person(0xbad1)
export const APP = person(0xc0de)
export const MOON = person(0x300)
export const uq = (raw: string) => friendly(raw, false)
export const eq = (raw: string) => friendly(raw, true)
export const ONE = 1_000_000_000n
export const NOW = Math.floor(Date.now() / 1000)
export const SOON = NOW + 300
export const SUBWALLET = 698983191
export const V5_WALLET_ID = 2147483409
/** The jetton wallet of WALLET for a jetton in these tests. */
export const jettonWallet = (master: string, owner = WALLET) => `0:${(BigInt(`0x${master.slice(2)}`) ^ (BigInt(`0x${owner.slice(2)}`) << 1n) & ((1n << 256n) - 1n)).toString(16).padStart(64, '0')}`

export const b64 = (cell: Cell) => toBase64(toBoc(cell))
export const b64Hash = (cell: Cell) => toBase64(cell.hash)
export const code = (version: keyof typeof WALLET_CODES) => parseRoot(WALLET_CODES[version].boc)

// ---- message bodies

const EMPTY = new Builder().end()
export function comment(text: string): Cell {
  const bytes = new TextEncoder().encode(text)
  const more = (at: number): Cell => (at + 127 >= bytes.length ? new Builder().bytes(bytes.subarray(at)).end() : new Builder().bytes(bytes.subarray(at, at + 127)).ref(more(at + 127)).end())
  const first = new Builder().uint(0, 32).bytes(bytes.subarray(0, 123))
  return (bytes.length > 123 ? first.ref(more(123)) : first).end()
}
export const opBody = (op: number, extra: (b: Builder) => Builder = (b) => b): Cell => extra(new Builder().uint(op, 32).uint(7, 64)).end()

export interface TransferOptions {
  response?: string | null
  forward?: Cell
  forwardAmount?: bigint
  custom?: Cell
}
const tail = (b: Builder, { response = WALLET, forward, forwardAmount = 1n, custom }: TransferOptions) => b.address(response).maybeRef(custom).coins(forwardAmount).maybeRef(forward)
export const jettonBody = (to: string | null, amount: bigint, options: TransferOptions = {}) => opBody(OP.jettonTransfer, (b) => tail(b.coins(amount).address(to), options))
export const nftBody = (to: string | null, options: TransferOptions = {}) => opBody(OP.nftTransfer, (b) => tail(b.address(to), options))
export const burnBody = (amount: bigint, custom: Cell | null = null) => opBody(OP.jettonBurn, (b) => b.coins(amount).address(WALLET).maybeRef(custom))

// ---- messages and wallet requests

export interface Out {
  to: string | null
  value?: bigint
  body?: Cell
  mode?: number
  bounce?: boolean
  init?: Cell
  extra?: Cell
  from?: string | null
}

export const stateInit = (codeCell: Cell | null, data: Cell | null) => new Builder().uint(0, 2).maybeRef(codeCell).maybeRef(data).bit(0).end()

export function internal({ to, value = ONE, body, bounce = false, init, extra, from = null }: Out): Cell {
  const b = new Builder().bit(0).bit(1).bit(bounce).bit(0).address(from).address(to).coins(value).maybeRef(extra).coins(0n).coins(0n).uint(0, 64).uint(0, 32)
  if (init) b.bit(1).bit(1).ref(init)
  else b.bit(0)
  return (body ? b.bit(1).ref(body) : b.bit(0)).end()
}

export function external(body: Cell, to = WALLET, init?: Cell): Cell {
  const b = new Builder().uint(2, 2).uint(0, 2).address(to).coins(0n)
  if (init) b.bit(1).bit(1).ref(init)
  else b.bit(0)
  return b.bit(1).ref(body).end()
}

export function actions(outs: Out[], raw: ((b: Builder) => Builder)[] = []): Cell {
  let list = EMPTY
  for (const out of outs) list = new Builder().ref(list).uint(0x0ec3c86d, 32).uint(out.mode ?? 3, 8).ref(internal(out)).end()
  for (const add of raw) list = add(new Builder().ref(list)).end()
  return list
}

export interface RequestOptions {
  seqno?: number
  walletId?: number
  validUntil?: number
  /** Raw 64 bytes. Zeros unless set. Null leaves the signature out. */
  signature?: Uint8Array | null
}

const ZEROS = new Uint8Array(64)
const signed = (inner: Cell, signature: Uint8Array | null | undefined, last = false): Cell => {
  if (signature === null) return inner
  const b = new Builder()
  return (last ? b.inline(inner).bytes(signature ?? ZEROS) : b.bytes(signature ?? ZEROS).inline(inner)).end()
}
const header = ({ seqno = 5, walletId = SUBWALLET, validUntil = SOON }: RequestOptions) => new Builder().uint(walletId, 32).uint(validUntil, 32).uint(seqno, 32)
const pairs = (b: Builder, outs: Out[]) => outs.reduce((all, out) => all.uint(out.mode ?? 3, 8).ref(internal(out)), b)

export const v1 = (outs: Out[], o: RequestOptions = {}) => signed(pairs(new Builder().uint(o.seqno ?? 5, 32), outs).end(), o.signature)
export const v2 = (outs: Out[], o: RequestOptions = {}) => signed(pairs(new Builder().uint(o.seqno ?? 5, 32).uint(o.validUntil ?? SOON, 32), outs).end(), o.signature)
export const v3 = (outs: Out[], o: RequestOptions = {}) => signed(pairs(header(o), outs).end(), o.signature)
export const v4 = (outs: Out[], o: RequestOptions = {}) => signed(pairs(header(o).uint(0, 8), outs).end(), o.signature)
export const v4Plugin = (op: 2 | 3, plugin: string, value = ONE / 10n, o: RequestOptions = {}) =>
  signed(header(o).uint(op, 8).uint(BigInt(plugin.split(':')[0]!), 8).uint(BigInt(`0x${plugin.split(':')[1]}`), 256).coins(value).uint(1, 64).end(), o.signature)
export const v4Deploy = (init: Cell, value = ONE / 10n, o: RequestOptions = {}) => signed(header(o).uint(1, 8).uint(0, 8).coins(value).ref(init).ref(EMPTY).end(), o.signature)

export type Extended = { add: string } | { remove: string } | { signature: boolean }
function extended(list: Extended[]): (b: Builder) => Builder {
  return (b) => {
    const [first, ...rest] = list
    if (!first) return b
    if ('add' in first) b.uint(2, 8).address(first.add)
    else if ('remove' in first) b.uint(3, 8).address(first.remove)
    else b.uint(4, 8).bit(first.signature)
    return rest.length > 0 ? b.ref(extended(rest)(new Builder()).end()) : b
  }
}
export function v5(outs: Out[], o: RequestOptions & { extended?: Extended[]; prefix?: number; list?: Cell } = {}): Cell {
  const b = new Builder().uint(o.prefix ?? 0x7369676e, 32).inline(header({ walletId: V5_WALLET_ID, ...o }).end()).maybeRef(o.list ?? (outs.length > 0 ? actions(outs) : null))
  return signed((o.extended?.length ? extended(o.extended)(b.bit(1)) : b.bit(0)).end(), o.signature, true)
}
export const v5beta = (outs: Out[], o: RequestOptions & { network?: number } = {}) =>
  signed(new Builder().uint(0x7369676e, 32).uint(o.network ?? -239, 32).uint(0, 16).inline(header({ walletId: 0, ...o }).end()).bit(0).ref(actions(outs)).end(), o.signature, true)

/** A dictionary with 16 bit keys. */
function dict16(entries: [key: number, write: (b: Builder) => Builder][], left = 16): Cell {
  const bitAt = (key: number, i: number) => (key >> (left - 1 - i)) & 1
  let shared = 0
  while (shared < left && new Set(entries.map(([key]) => bitAt(key, shared))).size === 1) shared += 1
  const b = new Builder().uint(2, 2).uint(shared, left === 0 ? 0 : left.toString(2).length).uint(entries[0]![0] >> (left - shared), shared)
  if (shared === left) return entries[0]![1](b).end()
  const rest = left - shared - 1
  for (const side of [0, 1]) b.ref(dict16(entries.filter(([key]) => bitAt(key, shared) === side).map(([key, write]) => [key & ((1 << rest) - 1), write]), rest))
  return b.end()
}
export const highload2 = (outs: Out[], o: RequestOptions = {}) =>
  signed(new Builder().uint(o.walletId ?? SUBWALLET, 32).uint(o.validUntil ?? SOON, 32).uint(9, 32).bit(1)
    .ref(dict16(outs.map((out, i) => [i, (b) => b.uint(out.mode ?? 3, 8).ref(internal(out))]))).end(), o.signature)
export function highload3(out: Out, o: RequestOptions & { timeout?: number; created?: number } = {}): Cell {
  const inner = new Builder().uint(o.walletId ?? SUBWALLET, 32).ref(internal(out)).uint(out.mode ?? 3, 8).uint(77, 23).uint(o.created ?? NOW - 10, 64).uint(o.timeout ?? 3600, 22).end()
  return o.signature === null ? inner : new Builder().bytes(o.signature ?? ZEROS).ref(inner).end()
}
export const batch = (outs: Out[], raw: ((b: Builder) => Builder)[] = []) => opBody(OP.highloadInternal, (b) => b.ref(actions(outs, raw)))

// ---- wallet data

export const KEY = new Uint8Array(32).fill(9)
/** One entry with a key of any length: the label is the whole key. */
const oneKey = (key: bigint, bits: number) => new Builder().uint(2, 2).uint(bits, bits.toString(2).length).uint(key, bits).uint(1, 1).end()
export interface DataOptions { seqno?: number; key?: Uint8Array; helper?: string; walletId?: number; off?: boolean }
export const v3Data = (o: DataOptions = {}) => new Builder().uint(o.seqno ?? 5, 32).uint(o.walletId ?? SUBWALLET, 32).bytes(o.key ?? KEY).end()
export const v4Data = (o: DataOptions = {}) => new Builder().inline(v3Data(o)).maybeRef(o.helper ? oneKey(BigInt(`0x00${o.helper.slice(2)}`), 264) : null).end()
export const v5Data = (o: DataOptions = {}) =>
  new Builder().bit(!o.off).uint(o.seqno ?? 5, 32).uint(o.walletId ?? V5_WALLET_ID, 32).bytes(o.key ?? KEY).maybeRef(o.helper ? oneKey(BigInt(`0x${o.helper.slice(2)}`), 256) : null).end()

// ---- requests to Custos

export const connect = (messages: Json[], extra: Json = {}): Json => ({ valid_until: SOON, network: '-239', from: WALLET, messages, ...extra })
export const msg = (to: string, amount: bigint = ONE, body?: Cell, extra: Json = {}): Json => ({ address: to.includes(':') ? uq(to) : to, amount: amount.toString(), ...(body ? { payload: b64(body) } : {}), ...extra })
export const jettonMsg = (master: string, to: string, amount: bigint, options: TransferOptions = {}) => msg(eq(jettonWallet(master)), ONE / 20n, jettonBody(to, amount, options))
export const request = (transaction: unknown, extra: Json = {}) => ({ chain: 'ton', transaction, ...extra })

// ---- a mock TON Center and tonapi

const TESTNET_ROOT = '823f81f306ff02694f935cf5021548e3ce2b86b529812af6a12148879e95a128'
export const CUSTOM = 'https://ton.test/base'

export interface AccountMock {
  status?: string
  balance?: bigint
  code?: Cell | null
  data?: Cell | null
  wallet?: boolean
  scam?: boolean
}
export interface JettonMock {
  master: string
  balance?: bigint
  /** What get_wallet_address answers, when it is not the wallet itself. */
  names?: string | null
  owner?: string
  label?: Json
}
export interface World {
  /** Bases that answer with an error: TONCENTER, TONAPI, CUSTOM. True is all of them. */
  down?: boolean | string[]
  wrongChain?: boolean | string[]
  accounts?: Record<string, AccountMock | null>
  /** By jetton wallet. */
  jettons?: Record<string, JettonMock>
  /** Paths that fail, by a part of the URL. */
  failing?: string[]
  /** Paths that answer 429 this many times first. */
  limited?: Record<string, number>
  /** Changes the simulated transactions. Null is a simulation that fails. */
  trace?: ((transactions: Json[]) => Json[]) | null
  incomplete?: boolean
  /** Leaves the transactions out that `trace` did not write. Otherwise every message arrives, as on mainnet. */
  gaps?: boolean
}

export const calls: { url: string; path: string; body: Json | null; init: RequestInit | undefined; headers: Record<string, string> }[] = []
export const resetCalls = () => void calls.splice(0)

const raw = (address: string) => address.toUpperCase()
const bodyOf = (cell: Cell | null | undefined) => b64(cell ?? EMPTY)

/** Each jetton is a normal one: its wallet belongs to WALLET, and the master agrees. */
export const usdt = (balance = 1_000_000_000n): Record<string, JettonMock> => ({ [jettonWallet(USDT)]: { master: USDT, balance } })

export const message = (from: string | null, to: string | null, value: bigint, body?: Cell | null, extra: Json = {}): Json => ({
  source: from && raw(from), destination: to && raw(to), value: value.toString(), bounce: true, bounced: false, message_content: { body: bodyOf(body), hash: 'x' }, ...extra,
})
let lt = 0
export const transaction = (account: string, inbound: Json, out: Json[] = [], extra: Json = {}): Json => ({
  account: raw(account), lt: String(1000 + lt++), hash: `h${lt}`, in_msg: inbound, out_msgs: out,
  description: { type: 'ord', aborted: false, destroyed: false, compute_ph: { skipped: false, success: true, exit_code: 0 }, action: { success: true, result_code: 0 } },
  account_state_before: null, account_state_after: null, ...extra,
})
export const failedPhase = { type: 'ord', aborted: true, destroyed: false, compute_ph: { skipped: false, success: false, exit_code: 709 }, action: null }

/** Adds a transaction for each message that has none. */
function arrived(all: Json[]): Json[] {
  const key = (from: unknown, to: unknown) => `${from} ${to}`
  const seen = all.map((tx) => key((tx.in_msg as Json | null)?.source, tx.account))
  const sent = all.flatMap((tx) => (Array.isArray(tx.out_msgs) ? (tx.out_msgs as Json[]) : []).map((item): [Json, unknown] => [item, tx.account]))
  return [...all, ...sent.flatMap(([item, from]) => {
    const at = seen.indexOf(key(from, item.destination))
    if (at >= 0) seen.splice(at, 1)
    return at >= 0 || !item.destination ? [] : [transaction(item.destination as string, item)]
  })]
}

function defaultTrace(sent: Json, world: World, wallet: AccountMock): Json[] {
  // The parser under test only supplies the plumbing here. What it must find is asserted in the tests.
  const tx = parseTonTx({ chain: 'ton', transaction: typeof sent.boc === 'string' ? sent.boc : { from: sent.from, messages: sent.messages } })
  const outs = tx.sends.filter((send) => send.to !== null)
  const balance = wallet.balance ?? 100n * ONE
  const total = outs.reduce((sum, send) => sum + (send.to === WALLET ? 0n : (send.mode ?? 3) & 128 ? balance : send.value), 0n)
  const after = balance > total + 5_000_000n ? balance - total - 5_000_000n : 0n
  const state = (nano: bigint) => ({ balance: nano.toString(), account_status: 'active', code_hash: b64Hash(wallet.code ?? code('v4r2')) })
  const start = transaction(tx.sender!, message(null, tx.sender!, 0n, null, { bounce: false }), outs.map((send) => message(tx.sender, send.to, send.value, send.body)), { account_state_before: state(balance), account_state_after: state(after) })
  return [start, ...outs.map((send) => {
    const jetton = world.jettons?.[send.to!]
    const op = send.body?.read().peek32()
    const next = jetton && op === OP.jettonTransfer ? [message(send.to, person(0x77), send.value / 2n, opBody(OP.jettonInternal))] : jetton && op === OP.jettonBurn ? [message(send.to, jetton.master, send.value / 2n, opBody(OP.jettonBurnNotification))] : []
    return transaction(send.to!, message(tx.sender, send.to, send.value, send.body), next)
  })]
}

/** Every account is an active wallet unless `world` says otherwise. */
export function install(world: World = {}): void {
  const limited = { ...world.limited }
  const accountOf = (address: string): AccountMock | null => {
    const given = world.accounts?.[address]
    if (given === null) return null
    const base: AccountMock = address === WALLET ? { code: code('v4r2'), data: v4Data(), balance: 100n * ONE, wallet: true }
      : address === APP || world.jettons?.[address] ? { code: comment(`code of ${address}`), data: EMPTY, balance: ONE, wallet: false } : { code: code('v4r2'), data: v4Data(), balance: ONE, wallet: true }
    return { status: 'active', ...base, ...given }
  }
  const slice = (address: string | null) => b64(new Builder().address(address).end())
  const getMethod = (address: string, method: string, owner: string | null): (bigint | string)[] | null => {
    if (method === 'get_wallet_data') {
      const jetton = world.jettons?.[address]
      return jetton ? [jetton.balance ?? 1_000_000_000n, slice(jetton.owner ?? WALLET), slice(jetton.master), b64(EMPTY)] : null
    }
    const found = Object.entries(world.jettons ?? {}).find(([, jetton]) => jetton.master === address)
    if (!found || owner !== WALLET) return null
    const names = found[1].names === undefined ? found[0] : found[1].names
    return names === null ? null : [slice(names)]
  }
  globalThis.fetch = async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = String(target)
    const base = [CUSTOM, TONCENTER, TONAPI].find((one) => url.startsWith(`${one}/`))
    if (!base) throw new Error(`unexpected fetch ${url}`)
    const path = url.slice(base.length)
    const sent = init?.body ? (JSON.parse(String(init.body)) as Json) : null
    calls.push({ url: base, path, body: sent, init, headers: init?.headers as Record<string, string> })
    const hit = (flag: boolean | string[] | undefined) => (Array.isArray(flag) ? flag.includes(base) : flag === true)
    if (hit(world.down) || world.failing?.some((part) => url.includes(part))) return new Response('down', { status: 503 })
    const limit = Object.keys(limited).find((part) => url.includes(part) && limited[part]! > 0)
    if (limit) {
      limited[limit]! -= 1
      return Response.json({ ok: false, error: 'Ratelimit exceeded', code: 429 }, { status: 429 })
    }
    const zero = (encode: (hex: string) => string) => ({ workchain: -1, root_hash: encode(hit(world.wrongChain) ? TESTNET_ROOT : MAINNET_ROOT_HASH), file_hash: encode(MAINNET_FILE_HASH) })
    const parsed = new URL(url)
    if (base === TONAPI) {
      if (path === '/v2/liteserver/get_masterchain_info') return Response.json({ last: {}, state_root_hash: 'x', init: zero((hex) => hex.toUpperCase()) })
      if (path === '/v2/accounts/_bulk') {
        return Response.json({ accounts: (sent!.account_ids as string[]).flatMap((address) => {
          const account = accountOf(address)
          return account ? [{ address, balance: Number(account.balance), status: account.status, is_scam: account.scam, is_wallet: account.wallet, get_methods: [], last_activity: 1 }] : []
        }) })
      }
      const method = /^\/v2\/blockchain\/accounts\/([^/]+)\/methods\/(\w+)/.exec(path)
      if (method) {
        const stack = getMethod(decodeURIComponent(method[1]!), method[2]!, parsed.searchParams.get('args'))
        return Response.json({ success: stack !== null, exit_code: stack ? 0 : 11, stack: (stack ?? []).map((item) => (typeof item === 'bigint' ? { type: 'num', num: `0x${item.toString(16)}` } : { type: 'cell', cell: item })) })
      }
      const one = /^\/v2\/blockchain\/accounts\/([^/]+)$/.exec(path)
      if (one) {
        const address = decodeURIComponent(one[1]!)
        const account = accountOf(address)
        if (!account) return Response.json({ error: 'entity not found' }, { status: 404 })
        const cell = (value: Cell | null | undefined) => (value ? Buffer.from(toBoc(value)).toString('hex') : undefined)
        return Response.json({ address, balance: Number(account.balance), status: account.status, code: cell(account.code), data: cell(account.data), last_transaction_lt: 1, storage: {} })
      }
      const jetton = /^\/v2\/jettons\/([^/]+)$/.exec(path)
      if (jetton) {
        const master = decodeURIComponent(jetton[1]!)
        const label = Object.values(world.jettons ?? {}).find((item) => item.master === master)?.label
        return Response.json({ mintable: true, total_supply: '1', metadata: { symbol: 'MOON' }, verification: 'none', ...label })
      }
      if (path === '/v2/traces/emulate?ignore_signature_check=true') {
        if (world.trace === null) return Response.json({ error: 'emulation failed' }, { status: 500 })
        return Response.json(tonapiTrace(traced(sent!)))
      }
      throw new Error(`unexpected tonapi path ${path}`)
    }
    if (path === '/api/v2/getMasterchainInfo') return Response.json({ ok: true, result: { last: {}, state_root_hash: 'x', init: zero((hex) => Buffer.from(hex, 'hex').toString('base64')) } })
    if (path.startsWith('/api/v3/accountStates?')) {
      return Response.json({ accounts: parsed.searchParams.getAll('address').flatMap((address) => {
        const account = accountOf(address)
        if (!account) return []
        const active = account.status === 'active'
        return [{ address: raw(address), status: account.status, balance: String(account.balance), code_hash: active && account.code ? b64Hash(account.code) : null, code_boc: null, data_boc: active && account.data ? b64(account.data) : null }]
      }), address_book: {} })
    }
    if (path === '/api/v2/runGetMethod') {
      const [entry] = sent!.stack as [string, string][]
      const owner = entry ? readOwner(entry) : null
      const stack = getMethod(sent!.address as string, sent!.method as string, owner)
      return Response.json({ ok: true, result: { '@type': 'smc.runResult', gas_used: 1, exit_code: stack ? 0 : -13, stack: (stack ?? []).map((item) => (typeof item === 'bigint' ? ['num', `0x${item.toString(16)}`] : ['cell', { bytes: item }])) } })
    }
    if (path === '/api/emulate/v1/emulateTrace' || path === '/api/emulate/v1/emulateTonConnect') {
      if (world.trace === null) return Response.json({ error: 'emulation failed' }, { status: 500 })
      const transactions = traced(sent!)
      return Response.json({ mc_block_seqno: 1, trace: {}, rand_seed: 'x', is_incomplete: world.incomplete === true, transactions: Object.fromEntries(transactions.map((tx) => [tx.hash as string, tx])) })
    }
    throw new Error(`unexpected TON Center path ${path}`)
  }
  function traced(sent: Json): Json[] {
    const transactions = defaultTrace(sent, world, accountOf(WALLET)!)
    const all = world.trace ? world.trace(transactions) : transactions
    return world.gaps ? all : arrived(all)
  }
}

function readOwner([type, value]: [string, string]): string {
  if (type !== 'slice') throw new Error(`unexpected stack type ${type}`)
  const slice = parseRoot(value).read()
  if (slice.num(3) !== 4) throw new Error('not an address')
  const workchain = slice.num(8)
  return `${workchain > 127 ? workchain - 256 : workchain}:${slice.int(256).toString(16).padStart(64, '0')}`
}

/** The same transactions as tonapi writes them: a tree, hex bodies, and no body when it is empty. */
function tonapiTrace(transactions: Json[]): Json {
  const body = (item: Json) => {
    const cell = parseRoot((item.message_content as { body: string }).body)
    return cell.empty ? {} : { raw_body: Buffer.from(toBoc(cell)).toString('hex') }
  }
  const side = (address: unknown) => (address ? { address: String(address).toLowerCase(), is_scam: false, is_wallet: true } : undefined)
  const one = (item: Json) => ({ msg_type: 'int_msg', source: side(item.source), destination: side(item.destination), value: Number(item.value), bounced: item.bounced, ...body(item) })
  const nodes = transactions.map((tx) => {
    const { compute_ph: compute, action, destroyed, aborted } = tx.description as Json
    const { reason, ...phase } = (compute ?? {}) as Json
    return {
      interfaces: tx.interfaces ?? [], transaction: {
        orig_status: tx.orig_status,
        account: side(tx.account), in_msg: one(tx.in_msg as Json), out_msgs: (tx.out_msgs as Json[]).map(one), end_balance: Number((tx.account_state_after as Json | null)?.balance ?? 0),
        ...(compute ? { compute_phase: { ...phase, ...(reason ? { skip_reason: `cskip_${reason}` } : {}) } } : {}), ...(action ? { action_phase: action } : {}), destroyed, aborted, success: !aborted,
      },
    }
  })
  return { ...nodes[0], children: nodes.slice(1) }
}

export class Kv {
  store = new Map<string, string>()
  get = async (key: string) => this.store.get(key) ?? null
  put = async (key: string, value: string) => void this.store.set(key, value)
  delete = async (key: string) => void this.store.delete(key)
}
export const env = (kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv => ({ CACHE: kv, CHECK_LIMIT: { limit: async () => ({ success: true }) }, LLM_BASE_URL: '', LLM_MODEL: '', ...extra })
export const post = (body: unknown, path = '/check') => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })

export async function check(body: unknown, on = env()): Promise<TonCheckResponse> {
  const response = await handle(post(body), on)
  const text = await response.text()
  if (response.status !== 200) throw new Error(`${response.status} ${text}`)
  return JSON.parse(text) as TonCheckResponse
}
export async function refuse(body: unknown): Promise<string> {
  const response = await handle(post(body), env())
  const { error } = (await response.json()) as { error: string }
  if (response.status !== 400) throw new Error(`expected 400, got ${response.status} for ${JSON.stringify(body).slice(0, 200)}`)
  return error
}
export const codes = (result: TonCheckResponse, severity?: string) => result.reasons.filter((item) => !severity || item.severity === severity).map((item) => item.code)
