import { createHash, createPrivateKey, createPublicKey, sign as edSign } from 'node:crypto'
import { handle } from '../src/index'
import { HORIZONS, SOROBAN_RPCS } from '../src/stellar/rpc'
import type { StellarCheckResponse } from '../src/stellar/check'
import type { AppEnv } from '../src/types'

/** XDR and StrKey writers of their own, so that the tests do not share mistakes with the reader. */
export type Bytes = number[]
export const PASSPHRASE = 'Public Global Stellar Network ; September 2015'
export const TESTNET = 'Test SDF Network ; September 2015'

export const u32 = (value: number): Bytes => [...Buffer.from(Uint32Array.of(value).buffer).reverse()]
export const i64 = (value: bigint): Bytes => { const out = Buffer.alloc(8); out.writeBigUInt64BE(BigInt.asUintN(64, value)); return [...out] }
export const fill = (bytes: Bytes): Bytes => [...bytes, ...new Array<number>((4 - (bytes.length % 4)) % 4).fill(0)]
export const opaque = (bytes: Bytes): Bytes => [...u32(bytes.length), ...fill(bytes)]
export const str = (text: string): Bytes => opaque([...Buffer.from(text)])
export const list = (items: Bytes[]): Bytes => [...u32(items.length), ...items.flat()]
export const some = (bytes: Bytes): Bytes => [...u32(1), ...bytes]
export const none: Bytes = u32(0)
export const opt = (bytes: Bytes | undefined): Bytes => (bytes ? some(bytes) : none)
export const b64 = (bytes: Bytes | Uint8Array): string => Buffer.from(bytes).toString('base64')
export const sha = (bytes: Bytes): Bytes => [...createHash('sha256').update(Buffer.from(bytes)).digest()]

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
export function strkey(version: number, payload: Bytes): string {
  let crc = 0
  const body = [version << 3, ...payload]
  for (const byte of body) {
    let code = (crc >>> 8) ^ byte
    code ^= code >>> 4
    crc = ((crc << 8) ^ (code << 12) ^ (code << 5) ^ code) & 0xffff
  }
  const bits = [...body, crc & 255, crc >> 8].map((byte) => byte.toString(2).padStart(8, '0')).join('')
  return (bits.match(/.{1,5}/g) ?? []).map((part) => ALPHABET[parseInt(part.padEnd(5, '0'), 2)]).join('')
}
export function raw(id: string): Bytes {
  const bits = [...id].map((char) => ALPHABET.indexOf(char).toString(2).padStart(5, '0')).join('')
  return (bits.match(/.{8}/g) ?? []).map((part) => parseInt(part, 2)).slice(1, -2)
}

const pair = (seed: number) => {
  const secret = new Array<number>(32).fill(seed)
  const key = createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), Buffer.from(secret)]), format: 'der', type: 'pkcs8' })
  const pub = [...createPublicKey(key).export({ format: 'der', type: 'spki' }).subarray(-32)]
  return { key, pub, id: strkey(6, pub), secret: strkey(18, secret) }
}
const [wallet, friend, stranger, sponsor] = [pair(1), pair(2), pair(3), pair(4)]
export const WALLET = wallet.id
/** The key of a test account that controls nothing. */
export const SEED = wallet.secret
export const FRIEND = friend.id
export const STRANGER = stranger.id
export const SPONSOR = sponsor.id
export const ISSUER = pair(5).id
export const APP = strkey(2, new Array<number>(32).fill(9))
export const TOKEN = strkey(2, new Array<number>(32).fill(8))
export const VAULT = strkey(2, new Array<number>(32).fill(7))
export const muxed = (id: string, tag: bigint): string => strkey(12, [...raw(id), ...i64(tag)])

export const XLM = 'XLM'
export const USDC = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
export const EURC = 'EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2'
export const MOON = `MOON:${ISSUER}`
/** Read from mainnet: the contracts of XLM and USDC. */
export const XLM_CONTRACT = 'CAS3J7GYLGXMF6TDJBBYYSE3HQ6BBSMLNUQ34T6TZMYMW2EVH34XOWMA'
export const USDC_CONTRACT = 'CCW67TSZV3SSS2HXMBQ5JFGCKJNXKZM7UQUWUZPUTHXSTZLEO7SJMI75'
export const ONE = 10_000_000n
export const MAX = 2n ** 63n - 1n

export const key = (id: string): Bytes => [...u32(0), ...raw(id)]
/** An account that may be written with an id (M...). In XDR the id comes first. */
export const party = (id: string): Bytes => (id.startsWith('M') ? [...u32(0x100), ...raw(id).slice(32), ...raw(id).slice(0, 32)] : key(id))
const code = (text: string): Bytes => { const bytes = [...Buffer.from(text)]; const size = bytes.length <= 4 ? 4 : 12; return [...bytes, ...new Array<number>(size - bytes.length).fill(0)] }
export function asset(name: string): Bytes {
  if (name === XLM) return u32(0)
  const [text, issuer] = name.split(':') as [string, string]
  return [...u32(code(text).length === 4 ? 1 : 2), ...code(text), ...key(issuer)]
}
export const price = (n: number, d: number): Bytes => [...u32(n), ...u32(d)]
const number = (value?: number) => opt(value === undefined ? undefined : u32(value))

export interface Options { inflation?: string; clear?: number; set?: number; master?: number; low?: number; med?: number; high?: number; domain?: string; signer?: [key: Bytes, weight: number] }
export const signerKey = { key: (id: string): Bytes => key(id), transaction: (hash: Bytes): Bytes => [...u32(1), ...hash], hash: (hash: Bytes): Bytes => [...u32(2), ...hash], payload: (id: string, bytes: Bytes): Bytes => [...u32(3), ...raw(id), ...opaque(bytes)] }

/** Operation bodies, with the number each one has. */
export const op = {
  create: (to: string, amount: bigint): Bytes => [...u32(0), ...key(to), ...i64(amount)],
  pay: (to: string, amount: bigint, what = XLM): Bytes => [...u32(1), ...party(to), ...asset(what), ...i64(amount)],
  strictReceive: (to: string, send: string, max: bigint, dest: string, amount: bigint, path: string[] = []): Bytes => [...u32(2), ...asset(send), ...i64(max), ...party(to), ...asset(dest), ...i64(amount), ...list(path.map(asset))],
  sell: (selling: string, buying: string, amount: bigint, n: number, d: number, id = 0n): Bytes => [...u32(3), ...asset(selling), ...asset(buying), ...i64(amount), ...price(n, d), ...i64(id)],
  passive: (selling: string, buying: string, amount: bigint, n: number, d: number): Bytes => [...u32(4), ...asset(selling), ...asset(buying), ...i64(amount), ...price(n, d)],
  options: ({ inflation, clear, set, master, low, med, high, domain, signer }: Options): Bytes => [
    ...u32(5), ...opt(inflation === undefined ? undefined : key(inflation)), ...number(clear), ...number(set), ...number(master), ...number(low), ...number(med), ...number(high),
    ...opt(domain === undefined ? undefined : str(domain)), ...opt(signer ? [...signer[0], ...u32(signer[1])] : undefined),
  ],
  trust: (what: string, limit = MAX): Bytes => [...u32(6), ...asset(what), ...i64(limit)],
  trustPool: (a: string, b: string, limit = MAX): Bytes => [...u32(6), ...u32(3), ...u32(0), ...asset(a), ...asset(b), ...u32(30), ...i64(limit)],
  allowTrust: (holder: string, text: string, flags: number): Bytes => [...u32(7), ...key(holder), ...u32(code(text).length === 4 ? 1 : 2), ...code(text), ...u32(flags)],
  merge: (to: string): Bytes => [...u32(8), ...party(to)],
  inflation: (): Bytes => u32(9),
  data: (name: string, value?: Bytes): Bytes => [...u32(10), ...str(name), ...opt(value ? opaque(value) : undefined)],
  bump: (to: bigint): Bytes => [...u32(11), ...i64(to)],
  buy: (selling: string, buying: string, amount: bigint, n: number, d: number, id = 0n): Bytes => [...u32(12), ...asset(selling), ...asset(buying), ...i64(amount), ...price(n, d), ...i64(id)],
  strictSend: (to: string, send: string, amount: bigint, dest: string, min: bigint, path: string[] = []): Bytes => [...u32(13), ...asset(send), ...i64(amount), ...party(to), ...asset(dest), ...i64(min), ...list(path.map(asset))],
  claimable: (what: string, amount: bigint, claimants: [id: string, predicate: Bytes][]): Bytes => [...u32(14), ...asset(what), ...i64(amount), ...list(claimants.map(([id, when]) => [...u32(0), ...key(id), ...when]))],
  claim: (hash: Bytes): Bytes => [...u32(15), ...u32(0), ...hash],
  sponsor: (id: string): Bytes => [...u32(16), ...key(id)],
  endSponsor: (): Bytes => u32(17),
  revokeEntry: (ledgerKey: Bytes): Bytes => [...u32(18), ...u32(0), ...ledgerKey],
  revokeSigner: (id: string, signer: Bytes): Bytes => [...u32(18), ...u32(1), ...key(id), ...signer],
  clawback: (what: string, from: string, amount: bigint): Bytes => [...u32(19), ...asset(what), ...party(from), ...i64(amount)],
  clawbackBalance: (hash: Bytes): Bytes => [...u32(20), ...u32(0), ...hash],
  flags: (holder: string, what: string, clear: number, set: number): Bytes => [...u32(21), ...key(holder), ...asset(what), ...u32(clear), ...u32(set)],
  deposit: (pool: Bytes, a: bigint, b: bigint, min: Bytes, max: Bytes): Bytes => [...u32(22), ...pool, ...i64(a), ...i64(b), ...min, ...max],
  withdraw: (pool: Bytes, amount: bigint, a: bigint, b: bigint): Bytes => [...u32(23), ...pool, ...i64(amount), ...i64(a), ...i64(b)],
  host: (call: Bytes, auth: Bytes[] = []): Bytes => [...u32(24), ...call, ...list(auth)],
  extend: (ledgers: number): Bytes => [...u32(25), ...u32(0), ...u32(ledgers)],
  restore: (): Bytes => [...u32(26), ...u32(0)],
}
export const from = (source: string, body: Bytes): Bytes => [...some(party(source)), ...body]
const own = (body: Bytes): Bytes => [...none, ...body]

export const val = {
  bool: (on: boolean): Bytes => [...u32(0), ...u32(on ? 1 : 0)],
  void: (): Bytes => u32(1),
  error: (type: number, value: number): Bytes => [...u32(2), ...u32(type), ...u32(value)],
  u32: (value: number): Bytes => [...u32(3), ...u32(value)],
  i32: (value: number): Bytes => [...u32(4), ...u32(value)],
  u64: (value: bigint): Bytes => [...u32(5), ...i64(value)],
  i128: (value: bigint): Bytes => [...u32(10), ...i64(value >> 64n), ...i64(value)],
  u256: (value: bigint): Bytes => [...u32(11), ...[192n, 128n, 64n, 0n].flatMap((by) => i64(value >> by))],
  bytes: (value: Bytes): Bytes => [...u32(13), ...opaque(value)],
  string: (text: string): Bytes => [...u32(14), ...str(text)],
  symbol: (text: string): Bytes => [...u32(15), ...str(text)],
  vec: (items: Bytes[]): Bytes => [...u32(16), ...some(list(items))],
  map: (entries: [Bytes, Bytes][]): Bytes => [...u32(17), ...some(list(entries.map(([a, b]) => [...a, ...b])))],
  address: (id: string): Bytes => [...u32(18), ...address(id)],
  instance: (): Bytes => [...u32(19), ...u32(1), ...none],
  instanceKey: (): Bytes => u32(20),
  nonceKey: (): Bytes => [...u32(21), ...i64(5n)],
  tag: (): Bytes => [...u32(22), ...str('v1')],
}
export function address(id: string): Bytes {
  if (id.startsWith('G')) return [...u32(0), ...key(id)]
  if (id.startsWith('C')) return [...u32(1), ...raw(id)]
  if (id.startsWith('M')) return [...u32(2), ...raw(id).slice(32), ...raw(id).slice(0, 32)]
  if (id.startsWith('B')) return [...u32(3), ...u32(0), ...raw(id).slice(1)]
  if (id.startsWith('L')) return [...u32(4), ...raw(id)]
  return [...u32(5), ...raw(id).slice(32), ...raw(id).slice(0, 32)]
}
const args = (contract: string, fn: string, values: Bytes[]): Bytes => [...address(contract), ...str(fn), ...list(values)]
export const invoke = (contract: string, fn: string, values: Bytes[]): Bytes => [...u32(0), ...args(contract, fn, values)]
export const fromAddress = (id: string): Bytes => [...u32(0), ...address(id), ...new Array<number>(32).fill(6)]
export const wasm = (): Bytes => [...u32(0), ...new Array<number>(32).fill(5)]
export const createContract = (origin: Bytes, code: Bytes): Bytes => [...u32(1), ...origin, ...code]
export const createContractV2 = (origin: Bytes, code: Bytes, values: Bytes[]): Bytes => [...u32(3), ...origin, ...code, ...list(values)]
export const upload = (size: number): Bytes => [...u32(2), ...opaque(new Array<number>(size).fill(1))]
/** A call in an authorization, with the calls below it. */
export const tree = (contract: string, fn: string, values: Bytes[], subs: Bytes[] = []): Bytes => [...u32(0), ...args(contract, fn, values), ...list(subs)]
export const auth = {
  source: (root: Bytes): Bytes => [...u32(0), ...root],
  address: (id: string, root: Bytes, until = LEDGER + 100, signature = val.void(), type = 1): Bytes => [...u32(type), ...address(id), ...i64(7n), ...u32(until), ...signature, ...root],
  delegates: (id: string, delegate: string, root: Bytes): Bytes => [...u32(3), ...address(id), ...i64(7n), ...u32(LEDGER + 100), ...val.void(), ...list([[...address(delegate), ...val.void(), ...list([])]]), ...root],
}
export const token = {
  transfer: (sender: string, to: string, amount: bigint) => ['transfer', [val.address(sender), val.address(to), val.i128(amount)]] as [string, Bytes[]],
  approve: (sender: string, spender: string, amount: bigint, until = LEDGER + 100) => ['approve', [val.address(sender), val.address(spender), val.i128(amount), val.u32(until)]] as [string, Bytes[]],
  pull: (spender: string, sender: string, to: string, amount: bigint) => ['transfer_from', [val.address(spender), val.address(sender), val.address(to), val.i128(amount)]] as [string, Bytes[]],
}
export const LEDGER = 66_179_684
export const event = (contract: string, topics: Bytes[], data: Bytes, type = 1, success = true): string => b64([...u32(success ? 1 : 0), ...u32(0), ...some(raw(contract)), ...u32(type), ...u32(0), ...list(topics), ...data])
export const moved = (contract: string, sender: string, to: string, amount: bigint, name = 'native'): string => event(contract, [val.symbol('transfer'), val.address(sender), val.address(to), val.string(name)], val.i128(amount))

export const memo = { text: (text: string | Bytes): Bytes => [...u32(1), ...(typeof text === 'string' ? str(text) : opaque(text))], id: (id: bigint): Bytes => [...u32(2), ...i64(id)], hash: (): Bytes => [...u32(3), ...new Array<number>(32).fill(171)], back: (): Bytes => [...u32(4), ...new Array<number>(32).fill(205)] }
export const time = (min: bigint, max: bigint): Bytes => [...u32(1), ...i64(min), ...i64(max)]
export const soon = () => time(0n, BigInt(Math.floor(Date.now() / 1000) + 300))

export interface TxOptions { source?: string; fee?: number; sequence?: bigint; cond?: Bytes; memo?: Bytes; resources?: Bytes }
/** The sequence number of every account in the mocks. */
export const SEQUENCE = 5_000n
const SOURCED = new WeakSet<Bytes>()
export const by = (source: string, body: Bytes): Bytes => { const bytes = from(source, body); SOURCED.add(bytes); return bytes }
const operations = (ops: Bytes[]) => list(ops.map((body) => (SOURCED.has(body) ? body : own(body))))
export const tx = (ops: Bytes[], { source = WALLET, fee = 100, sequence = SEQUENCE + 1n, cond = soon(), memo: note = none, resources }: TxOptions = {}): Bytes =>
  [...party(source), ...u32(fee), ...i64(sequence), ...cond, ...note, ...operations(ops), ...(resources ? [...u32(1), ...resources] : u32(0))]
export const txV0 = (ops: Bytes[], { source = WALLET, fee = 100, sequence = SEQUENCE + 1n, cond = soon(), memo: note = none }: TxOptions = {}): Bytes =>
  [...raw(source), ...u32(fee), ...i64(sequence), ...cond, ...note, ...operations(ops), ...u32(0)]
export const sorobanData = (resourceFee = 1000n, ext: Bytes = u32(0)): Bytes => [...ext, ...list([]), ...list([[...u32(6), ...address(APP), ...val.symbol('k'), ...u32(1)]]), ...u32(1), ...u32(2), ...u32(3), ...i64(resourceFee)]
export const envelope = (body: Bytes, signatures: Bytes[] = []): Bytes => [...u32(2), ...body, ...list(signatures)]
export const envelopeV0 = (body: Bytes, signatures: Bytes[] = []): Bytes => [...u32(0), ...body, ...list(signatures)]
export const feeBump = (source: string, fee: bigint, inner: Bytes, signatures: Bytes[] = [], innerType = 2): Bytes => [...u32(5), ...party(source), ...i64(fee), ...u32(innerType), ...inner.slice(4), ...u32(0), ...list(signatures)]

/** The hash that is signed, for a network. */
export const hashOf = (body: Bytes, type = 2, network = PASSPHRASE): Bytes => sha([...sha([...Buffer.from(network)]), ...u32(type), ...body])
export function signature(id: string, body: Bytes, type = 2, network = PASSPHRASE): Bytes {
  const signer = [wallet, friend, stranger, sponsor].find((item) => item.id === id)!
  return [...signer.pub.slice(28), ...opaque([...edSign(null, Buffer.from(hashOf(body, type, network)), signer.key)])]
}

export type Json = Record<string, unknown>
export interface AccountWorld { xlm?: bigint; assets?: Record<string, bigint>; signers?: [string, number][]; thresholds?: [number, number, number]; flags?: Json; data?: Json; sequence?: bigint; /** When and in which ledger that number was last changed. */ changed?: [time: bigint, ledger: number]; entries?: number; selling?: bigint; /** What open offers hold back of other assets. */ locked?: Record<string, bigint>; shares?: string }
export interface World {
  /** Null does not exist. An account that is not listed is a plain one with 100 XLM and 1000 USDC. */
  accounts?: Record<string, AccountWorld | null>
  pools?: Record<string, [string, string] | null>
  /** Claimable balances, by the hash in their id. */
  claims?: Record<string, [asset: string, amount: bigint]>
  /** Open offers, by their id. */
  offers?: Record<string, [seller: string, selling: string, amount: bigint]>
  /** Accounts that everybody has a key for, on top of the ones in `accounts`. */
  controlled?: string[]
  simulation?: { events?: string[]; auth?: Bytes[]; error?: string; restore?: boolean; body?: unknown }
  /** By token contract, then owner. */
  balances?: Record<string, Record<string, bigint>>
  labels?: Record<string, [symbol: string, decimals: number]>
  /** Parts of a URL or a request body that answer HTTP 500. */
  down?: string[]
  /** Parts of a URL that never answer before the timeout. */
  slow?: string[]
  /** Parts of a URL of servers that are on the test network. */
  wrongChain?: string[]
  /** USD by coin id or contract. */
  prices?: Record<string, number>
}
export const calls: { url: string; body: Json; text: string; init: RequestInit }[] = []
const decimal = (amount: bigint) => `${amount / ONE}.${(amount % ONE).toString().padStart(7, '0')}`

function accountBody(id: string, { xlm = 100n * ONE, assets = { [USDC]: 1000n * ONE }, signers = [[id, 1]], thresholds = [0, 0, 0], flags = {}, data = {}, sequence = SEQUENCE, changed, entries, selling = 0n, locked = {}, shares }: AccountWorld): Json {
  const rows: Json[] = Object.entries(assets).map(([name, amount]) => ({ balance: decimal(amount), buying_liabilities: '0.0000000', selling_liabilities: decimal(locked[name] ?? 0n), asset_type: 'credit_alphanum4', asset_code: name.split(':')[0], asset_issuer: name.split(':')[1] }))
  if (shares) rows.push({ balance: '5.0000000', liquidity_pool_id: shares, asset_type: 'liquidity_pool_shares' })
  return {
    id, account_id: id, sequence: String(sequence), ...(changed ? { sequence_time: String(changed[0]), sequence_ledger: changed[1] } : {}), subentry_count: entries ?? rows.length, num_sponsoring: 0, num_sponsored: 0,
    thresholds: { low_threshold: thresholds[0], med_threshold: thresholds[1], high_threshold: thresholds[2] },
    flags: { auth_required: false, auth_revocable: false, auth_immutable: false, auth_clawback_enabled: false, ...flags },
    balances: [...rows, { balance: decimal(xlm), buying_liabilities: '0.0000000', selling_liabilities: decimal(selling), asset_type: 'native' }],
    signers: signers.map(([name, weight]) => ({ key: name, weight, type: 'ed25519_public_key' })), data,
  }
}

/** The name of the method in a simulated call, read from the bytes. */
const methodIn = (text: string) => Buffer.from(text, 'base64').toString('latin1')

/** Mocks fetch for Horizon, the Stellar RPC and CoinGecko. Anything else throws. */
export function install(world: World = {}): void {
  calls.length = 0
  const horizons = [...HORIZONS, 'https://horizon.example.test/key']
  const rpcs = [...SOROBAN_RPCS, 'https://soroban.example.test/rpc']
  globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    const text = typeof init.body === 'string' ? init.body : ''
    const body = (text ? JSON.parse(text) : {}) as Json
    calls.push({ url, body, text, init })
    if (world.slow?.some((part) => url.includes(part))) throw Object.assign(new Error('timed out'), { name: 'TimeoutError' })
    if (init.signal?.aborted) throw new Error('aborted')
    if (/^https:\/\/(?:pro-)?api\.coingecko\.com\//.test(url)) {
      const asked = new URL(url).searchParams
      const ids = (asked.get('ids') ?? asked.get('contract_addresses') ?? '').split(',')
      return Response.json(Object.fromEntries(Object.entries(world.prices ?? {}).filter(([id]) => ids.includes(id)).map(([id, usd]) => [id, { usd, last_updated_at: Math.floor(Date.now() / 1000) }])))
    }
    const network = world.wrongChain?.some((part) => url.includes(part)) ? TESTNET : PASSPHRASE
    const isDown = world.down?.some((part) => url.includes(part) || text.includes(part))
    const horizon = horizons.find((item) => url.startsWith(`${item}/`))
    if (horizon) {
      if (isDown) return new Response('no', { status: 503 })
      const path = url.slice(horizon.length + 1)
      const missing = () => Response.json({ type: 'https://stellar.org/horizon-errors/not_found', title: 'Resource Missing', status: 404 }, { status: 404 })
      if (path === '') return Response.json({ horizon_version: '30.0.1', network_passphrase: network, history_latest_ledger: LEDGER })
      if (path.startsWith('accounts?signer=')) {
        const signer = new URL(url).searchParams.get('signer')!
        const known = Object.entries({ [signer]: {}, ...world.accounts }).filter(([, account]) => account !== null) as [string, AccountWorld][]
        const records = [...known.map(([id, account]) => accountBody(id, account)).filter((item) => (item.signers as { key: string; weight: number }[]).some(({ key: name, weight }) => name === signer && weight > 0)), ...(world.controlled ?? []).map((id) => accountBody(id, { signers: [[signer, 1]] }))]
        return Response.json({ _embedded: { records: records.slice(0, Number(new URL(url).searchParams.get('limit'))) } })
      }
      const [kind, id = ''] = path.split('/')
      if (kind === 'claimable_balances') {
        const claim = id.startsWith('00000000') ? world.claims?.[id.slice(8)] : undefined
        return claim ? Response.json({ id, asset: claim[0] === XLM ? 'native' : claim[0], amount: decimal(claim[1]) }) : missing()
      }
      if (kind === 'offers') {
        const offer = world.offers?.[id]
        const named = (name: string) => (name === XLM ? { asset_type: 'native' } : { asset_type: 'credit_alphanum4', asset_code: name.split(':')[0], asset_issuer: name.split(':')[1] })
        return offer ? Response.json({ id, seller: offer[0], selling: named(offer[1]), buying: named(USDC), amount: decimal(offer[2]), price: '1.0000000' }) : missing()
      }
      if (kind === 'accounts') {
        const account = world.accounts && id in world.accounts ? world.accounts[id] : {}
        return account ? Response.json(accountBody(id, account)) : missing()
      }
      const pool = world.pools?.[id]
      if (kind === 'liquidity_pools') return pool ? Response.json({ id, reserves: pool.map((name) => ({ asset: name === XLM ? 'native' : name, amount: '10.0000000' })) }) : missing()
    }
    if (rpcs.includes(url)) {
      if (isDown) return new Response('no', { status: 500 })
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: body.id, result })
      if (body.method === 'getNetwork') return ok({ passphrase: network, protocolVersion: 30 })
      const { transaction } = body.params as { transaction: string }
      const inside = methodIn(transaction)
      const view = ['balance', 'symbol', 'decimals'].find((name) => inside.includes(name)) as 'balance' | 'symbol' | 'decimals' | undefined
      if (body.method === 'simulateTransaction' && view) {
        const contract = [...new Set([TOKEN, APP, USDC_CONTRACT, XLM_CONTRACT, ...Object.keys(world.balances ?? {})])].map((id): [string, number] => [id, inside.indexOf(Buffer.from(raw(id)).toString('latin1'))]).filter(([, at]) => at >= 0).sort((a, b) => a[1] - b[1])[0]![0]
        const label = world.labels?.[contract]
        const owner = Object.keys(world.balances?.[contract] ?? {}).find((id) => inside.slice(inside.indexOf('balance')).includes(Buffer.from(raw(id)).toString('latin1')))
        const value = view === 'balance' ? (owner ? val.i128(world.balances![contract]![owner]!) : null) : label ? (view === 'symbol' ? val.string(label[0]) : val.u32(label[1])) : null
        return ok(value ? { results: [{ auth: [], xdr: b64(value) }], latestLedger: LEDGER } : { error: 'HostError: Error(WasmVm, MissingValue)', latestLedger: LEDGER })
      }
      if (body.method === 'simulateTransaction') {
        const { events = [], auth: needed = [], error, restore, body: whole } = world.simulation ?? {}
        if (whole !== undefined) return ok(whole)
        if (error) return ok({ error, events: [], latestLedger: LEDGER })
        return ok({ transactionData: '', events, minResourceFee: '100', results: [{ auth: needed.map(b64), xdr: b64(val.void()) }], latestLedger: LEDGER, ...(restore ? { restorePreamble: { minResourceFee: '1', transactionData: '' } } : {}) })
      }
    }
    throw new Error(`unexpected request to ${url} ${text.slice(0, 100)}`)
  }) as typeof fetch
}

export class Kv {
  store = new Map<string, string>()
  get = async (name: string) => this.store.get(name) ?? null
  put = async (name: string, value: string) => void this.store.set(name, value)
  delete = async (name: string) => void this.store.delete(name)
}
export const env = (kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv => ({ CACHE: kv, CHECK_LIMIT: { limit: async () => ({ success: true }) }, LLM_BASE_URL: '', LLM_MODEL: '', ...extra })
export const post = (body: unknown, path = '/check') => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
export const body = (transaction: unknown, extra: Json = {}): Json => ({ chain: 'stellar', transaction, signer: WALLET, ...extra })

export async function check(input: Json, on = env()): Promise<StellarCheckResponse> {
  const response = await handle(post(input), on)
  const text = await response.text()
  if (response.status !== 200) throw new Error(`${response.status} ${text}`)
  return JSON.parse(text) as StellarCheckResponse
}
/** Checks a transaction of the wallet. */
export const send = (ops: Bytes[], extra: Json = {}, options: TxOptions = {}, on = env()) => check(body(b64(envelope(tx(ops, options))), extra), on)
/** A contract call of the wallet, with what the network needs to run it. */
export const call = (contract: string, [fn, values]: [string, Bytes[]], entries: Bytes[] = [], extra: Json = {}) => send([op.host(invoke(contract, fn, values), entries)], extra, { resources: sorobanData() })
export async function refuse(input: unknown): Promise<string> {
  const response = await handle(post(input), env())
  const { error } = (await response.json()) as { error: string }
  if (response.status !== 400) throw new Error(`expected 400, got ${response.status} for ${JSON.stringify(input).slice(0, 200)}`)
  return error
}
export const codes = (result: StellarCheckResponse, severity?: string) => result.reasons.filter((item) => !severity || item.severity === severity).map((item) => item.code)
export const reasonOf = (result: StellarCheckResponse, name: string) => result.reasons.find((item) => item.code === name)
