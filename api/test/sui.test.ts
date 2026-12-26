import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearGoPlusRateLimitForTests, GOPLUS_RATE_LIMIT_KEY } from '../src/goplus'
import { handle } from '../src/index'
import { normalizePolicy, policyHash } from '../src/policy'
import { coinTypeOf, normalizeAddress, normalizeType, SUI_TYPE, USDC_TYPE } from '../src/sui/address'
import { SWEEP_AT } from '../src/sui/analyze'
import { TOKEN_CAP, type SuiCheckResponse } from '../src/sui/check'
import { authorityOf, KNOWN_PACKAGES } from '../src/sui/facts'
import { isSuiBody, MAX_SUI_TX_BASE64, parseSuiTx } from '../src/sui/parse'
import { coinAmount, knownCoin, shortAddress } from '../src/sui/plain'
import { MAX_QUERY_BYTES, resetSuiRpcCache, SUI_MAINNET, SUI_MAINNET_HEX, SUI_PUBLIC_GRAPHQL } from '../src/sui/rpc'
import { parseTransactionData, SuiParseError } from '../src/sui/tx'
import { counterKey, normalizeChains, readUsage, recordCheck } from '../src/telemetry'
import type { AppEnv } from '../src/types'
import { answerPrices, isCoinGecko, NO_PRICES, settled, type CoinGecko } from './coingecko'

const pad = (hex: string) => normalizeAddress(hex) as string
const SENDER = pad('0xa11ce')
const STRANGER = pad('0xbad1')
const SPONSOR = pad('0x590')
const APP = pad('0xc0de')
const COIN = `${pad('0x70ce1')}::moon::MOON`
const NFT = `${pad('0xf7')}::art::Art`
const [ONE, TWO, THREE] = [pad('0x1'), pad('0x2'), pad('0x3')]
const SUI = 10n ** 9n
const GAS = 2_000_000n

// ---- a BCS writer for the tests, the reverse of src/sui/tx.ts

type Bytes = number[]
const uleb = (value: number): Bytes => (value < 128 ? [value] : [(value & 127) | 128, ...uleb(value >>> 7)])
const le = (value: bigint, size: number): Bytes => Array.from({ length: size }, (_, i) => Number((value >> BigInt(8 * i)) & 255n))
const hex = (address: string): Bytes => pad(address).slice(2).match(/../g)!.map((byte) => parseInt(byte, 16))
const vec = (items: Bytes[]): Bytes => [...uleb(items.length), ...items.flat()]
const text = (value: string): Bytes => [...uleb(value.length), ...new TextEncoder().encode(value)]
const objectRef = (id: string): Bytes => [...hex(id), ...le(7n, 8), 32, ...new Array<number>(32).fill(9)]

function splitArgs(inner: string): string[] {
  const out: string[] = []
  let depth = 0
  let from = 0
  for (let i = 0; i < inner.length; i++) {
    if (inner[i] === '<') depth++
    else if (inner[i] === '>') depth--
    else if (inner[i] === ',' && depth === 0) {
      out.push(inner.slice(from, i))
      from = i + 1
    }
  }
  return [...out, inner.slice(from)]
}
function typeTag(type: string): Bytes {
  const primitive = ['bool', 'u8', 'u64', 'u128', 'address', 'signer', '', '', 'u16', 'u32', 'u256'].indexOf(type)
  if (primitive >= 0) return [primitive]
  if (type.startsWith('vector<')) return [6, ...typeTag(type.slice(7, -1))]
  const open = type.indexOf('<')
  const [address, module, name] = (open < 0 ? type : type.slice(0, open)).split('::') as [string, string, string]
  return [7, ...hex(address), ...text(module), ...text(name), ...vec(open < 0 ? [] : splitArgs(type.slice(open + 1, -1)).map(typeTag))]
}

const input = (index: number): Bytes => [1, ...le(BigInt(index), 2)]
const result = (index: number): Bytes => [2, ...le(BigInt(index), 2)]
const nested = (index: number, sub: number): Bytes => [3, ...le(BigInt(index), 2), ...le(BigInt(sub), 2)]
const GAS_COIN: Bytes = [0]
const pure = (bytes: Bytes): Bytes => [0, ...uleb(bytes.length), ...bytes]
const owned = (id: string): Bytes => [1, 0, ...objectRef(id)]
const shared = (id: string): Bytes => [1, 1, ...hex(id), ...le(1n, 8), 1]
const withdrawal = (type: string, amount: bigint, from: Bytes = [0]): Bytes => [2, 0, ...le(amount, 8), 0, ...typeTag(type), ...from]
const move = (target: string, types: string[] = [], args: Bytes[] = []): Bytes => {
  const [address, module, name] = target.split('::') as [string, string, string]
  return [0, ...hex(address), ...text(module), ...text(name), ...vec(types.map(typeTag)), ...vec(args)]
}
const transfer = (objects: Bytes[], to: Bytes): Bytes => [1, ...vec(objects), ...to]
const split = (coin: Bytes, amounts: Bytes[]): Bytes => [2, ...coin, ...vec(amounts)]
const merge = (coin: Bytes, sources: Bytes[]): Bytes => [3, ...coin, ...vec(sources)]
const publish = (): Bytes => [4, ...vec([[3, 1, 2, 3]]), ...vec([hex('0x1'), hex('0x2')])]
const upgrade = (id: string, ticket: Bytes): Bytes => [6, ...vec([[3, 1, 2, 3]]), ...vec([hex('0x1')]), ...hex(id), ...ticket]

interface TxOptions { sender?: string; gasOwner?: string; budget?: bigint; expiration?: Bytes; kind?: number }
function txBytes(inputs: Bytes[], commands: Bytes[], options: TxOptions = {}): Bytes {
  const sender = options.sender ?? SENDER
  return [
    0, options.kind ?? 0, ...vec(inputs), ...vec(commands), ...hex(sender),
    ...vec([objectRef('0x6a5')]), ...hex(options.gasOwner ?? sender), ...le(1000n, 8), ...le(options.budget ?? 5_000_000n, 8),
    ...(options.expiration ?? [0]),
  ]
}
const b64 = (bytes: Bytes | Uint8Array): string => Buffer.from(bytes).toString('base64')
const body = (inputs: Bytes[], commands: Bytes[], options?: TxOptions) => ({ chain: 'sui', transaction: b64(txBytes(inputs, commands, options)), sender: options?.sender ?? SENDER })
const validDuring = (chain: string): Bytes => [2, 1, ...le(5n, 8), 1, ...le(6n, 8), 0, 0, 32, ...hex(chain), ...le(1n, 4)]

/** Splits `amount` off the gas coin and sends it. */
const sendSui = (to: string, amount = SUI) => body([pure(hex(to)), pure(le(amount, 8))], [split(GAS_COIN, [input(1)]), transfer([nested(0, 0)], input(0))])
const sendObject = (to: string, ...ids: string[]) => body([pure(hex(to)), ...ids.map(owned)], [transfer(ids.map((_, i) => input(i + 1)), input(0))])

// ---- a mock Sui GraphQL endpoint and GoPlus

type Owner = { __typename: string; address?: { address: string } } | null
const by = (address: string): Owner => ({ __typename: 'AddressOwner', address: { address } })
const party = (address: string): Owner => ({ __typename: 'ConsensusAddressOwner', address: { address } })
const SHARED: Owner = { __typename: 'Shared' }
const FROZEN: Owner = { __typename: 'Immutable' }
const INSIDE: Owner = { __typename: 'ObjectOwner' }
const inside = (id: string): Owner => ({ __typename: 'ObjectOwner', address: { address: id } })
const state = (type: string, owner: Owner, principal?: bigint) => ({
  owner, asMovePackage: null, asMoveObject: { contents: { type: { repr: type }, extract: principal === undefined ? null : { json: principal.toString() } } },
})
let nextId = 0x9000
const change = (type: string, before: Owner, after: Owner, extra: Record<string, unknown> = {}) => ({
  address: pad(`0x${(nextId++).toString(16)}`), idCreated: before === null, idDeleted: false,
  inputState: before && state(type, before), outputState: after && state(type, after), ...extra,
})
const flow = (address: string, amount: bigint, coinType = SUI_TYPE) => ({ address, coinType, amount: amount.toString() })

interface Node {
  chainId?: string
  down?: boolean
  errors?: unknown[]
  status?: string
  error?: string
  /** Computation cost, 0.001 SUI unless set. */
  computation?: bigint
  balanceChanges?: unknown
  objects?: unknown[]
  more?: boolean
  /** Pages of changed objects after the first. */
  pages?: unknown[][]
  /** Errors about fields inside an answer that is there. */
  nestedErrors?: unknown[]
  /** True for a balance query that fails. */
  failBalances?: (types: string[]) => boolean
  /** The whole effects object. */
  effects?: unknown
  /** Wallet balances. A type that is not here is left out of the answer. */
  balances?: Record<string, bigint>
}
interface GoPlus { [type: string]: Record<string, unknown> | 'none' | 'down' | 'stub' }

const record = (flags: Record<string, unknown> = {}) => ({
  blacklist: { cap_owner: '', value: '0' }, contract_upgradeable: { cap_owner: '', value: '0' }, metadata_modifiable: { cap_owner: '', value: '0' },
  mintable: { cap_owner: '', value: '0' }, decimals: 6, symbol: 'MOON', holder_count: 1200, holders: [{ account_address: '0x1' }], trusted_token: '0', ...flags,
})
const ON = { cap_owner: '0x1', value: '1' }

/** Prices for the checks of one test. Null: CoinGecko cannot be reached, as in every other test. */
let market: CoinGecko | null = null
let queries: { url: string; query: string; variables: Record<string, unknown> }[] = []
let goplusCalls: string[] = []
const original = globalThis.fetch

function install(node: Node = {}, goplus: GoPlus = {}): void {
  globalThis.fetch = async (target: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof target === 'string' ? target : target instanceof URL ? target.toString() : target.url
    if (url.startsWith('https://api.gopluslabs.io/api/v1/sui/token_security?')) {
      const type = new URL(url).searchParams.get('contract_addresses') as string
      goplusCalls.push(type)
      const answer = goplus[type]
      // Tomcat's own limit, seen on 23 Dec 2026.
      if (url.length > 7_000) return new Response('<h1>HTTP Status 400</h1>', { status: 400 })
      if (answer === 'down') return new Response('down', { status: 503 })
      if (answer === undefined || answer === 'none') return Response.json({ code: 7014, message: 'Not coin address', result: null })
      return Response.json({ code: 1, message: 'ok', result: { [type]: answer === 'stub' ? { ...record(), holder_count: undefined } : answer } })
    }
    if (market && isCoinGecko(url)) return answerPrices(market, url)
    if (url !== SUI_PUBLIC_GRAPHQL && url !== 'https://sui.test/graphql') throw new Error(`unexpected fetch ${url}`)
    const { query, variables } = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> }
    queries.push({ url, query, variables })
    if (node.down) return new Response('down', { status: 503 })
    if (query.includes('chainIdentifier')) return Response.json({ data: { chainIdentifier: node.chainId ?? SUI_MAINNET } })
    // The endpoint counts the transaction apart from the rest of the query.
    if (!query.includes('simulateTransaction') && Buffer.byteLength(String(init?.body)) > MAX_QUERY_BYTES) {
      return Response.json({ data: null, errors: [{ message: 'Query payload too large', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] })
    }
    if (query.includes('multiGetBalances')) {
      if (node.failBalances?.(variables.k as string[])) return Response.json({ data: { address: null }, errors: [{ message: 'no', path: ['address', 'multiGetBalances'] }] })
      const list = (variables.k as string[]).filter((type) => node.balances?.[type] !== undefined)
      return Response.json({ data: { address: { multiGetBalances: list.map((type) => ({ coinType: { repr: type }, totalBalance: String(node.balances?.[type]) })) } } })
    }
    if (variables.c !== undefined) {
      const page = Number(variables.c)
      const nodes = node.pages?.[page]
      if (!nodes) return new Response('down', { status: 503 })
      return Response.json({ data: { simulateTransaction: { effects: { objectChanges: { pageInfo: { hasNextPage: page + 1 < (node.pages?.length ?? 0), endCursor: String(page + 1) }, nodes } } } } })
    }
    if (node.errors) return Response.json({ data: null, errors: node.errors })
    const effects = node.effects !== undefined ? node.effects : {
      status: node.status ?? 'SUCCESS',
      executionError: node.error === undefined ? null : { message: node.error },
      gasEffects: { gasSummary: { computationCost: Number(node.computation ?? 1_000_000n), storageCost: 1_500_000, storageRebate: 500_000 } },
      balanceChangesJson: node.balanceChanges ?? [flow(SENDER, -GAS)],
      objectChanges: { pageInfo: { hasNextPage: node.more ?? node.pages !== undefined, endCursor: '0' }, nodes: node.objects ?? [] },
    }
    return Response.json({ data: { simulateTransaction: { effects } }, ...(node.nestedErrors ? { errors: node.nestedErrors } : {}) })
  }
}

class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}
function env(kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'x', ...extra } as AppEnv
}
const post = (payload: unknown, path = '/check') => new Request(`https://custos.test${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
})
const errorOf = async (response: Response) => ((await response.json()) as { error: string }).error

async function check(payload: unknown, on: AppEnv = env()): Promise<SuiCheckResponse> {
  const response = await handle(post(payload), on)
  expect(response.status, await response.clone().text()).toBe(200)
  const out = (await response.json()) as SuiCheckResponse
  // Holds for every check: missing data is never safe, every reason is explained, no text claims Custos blocked
  // anything, and no text uses a dash.
  if (!out.complete) expect(out.verdict).not.toBe('safe')
  for (const reason of out.reasons) expect(reason.explanation, reason.code).toBeTruthy()
  expect(JSON.stringify(out)).not.toMatch(/\bblock(?:s|ed)\b/i)
  expect(JSON.stringify(out)).not.toMatch(/[–—]/)
  return out
}
const codes = (out: SuiCheckResponse, severity?: string) => out.reasons.filter((reason) => !severity || reason.severity === severity).map((reason) => reason.code)

beforeEach(() => {
  market = null
  queries = []
  goplusCalls = []
  resetSuiRpcCache()
  clearGoPlusRateLimitForTests()
})
afterEach(() => {
  globalThis.fetch = original
})

describe('Sui addresses and coin types', () => {
  it('normalises addresses to 0x and 64 lowercase hex', () => {
    expect(normalizeAddress('0x2')).toBe(`0x${'0'.repeat(63)}2`)
    expect(normalizeAddress('0xABC')).toBe(pad('0xabc'))
    for (const bad of ['', '0x', '2', '0xzz', `0x${'1'.repeat(65)}`, 5, null]) expect(normalizeAddress(bad)).toBeNull()
  })

  it('normalises every address inside a type and keeps the names', () => {
    expect(normalizeType('0x2::sui::SUI')).toBe(SUI_TYPE)
    expect(normalizeType(USDC_TYPE.replace(/^0x[0-9a-f]+/, (address) => `0x${address.slice(2).toUpperCase()}`))).toBe(USDC_TYPE)
    expect(normalizeType('0x2::coin::Coin<0xAB::m::T, 0x2::sui::SUI>')).toBe(`${TWO}::coin::Coin<${pad('0xab')}::m::T,${SUI_TYPE}>`)
    expect(coinTypeOf(normalizeType('0x2::coin::Coin<0x2::sui::SUI>'))).toBe(SUI_TYPE)
    expect(coinTypeOf(NFT)).toBeNull()
  })

  it('knows SUI and native USDC only', () => {
    expect(knownCoin(SUI_TYPE)).toEqual({ symbol: 'SUI', decimals: 9 })
    expect(knownCoin(USDC_TYPE)).toEqual({ symbol: 'USDC', decimals: 6 })
    expect(knownCoin(COIN)).toBeUndefined()
    expect(coinAmount(SUI_TYPE, 1_500_000_000n)).toBe('1.5 SUI')
    expect(coinAmount(COIN, 5n)).toContain('5 raw units')
    expect(shortAddress(TWO)).toBe('0x2')
  })

  it('knows the framework packages only, and capability objects by type', () => {
    expect([...KNOWN_PACKAGES]).toEqual([ONE, TWO, THREE])
    for (const type of ['package::UpgradeCap', `coin::TreasuryCap<${COIN}>`, `coin::DenyCapV2<${COIN}>`, 'kiosk::KioskOwnerCap']) expect(authorityOf(`${TWO}::${type}`)?.framework, type).toBe(true)
    expect(authorityOf(`${APP}::vault::AdminCap`)).toMatchObject({ framework: false })
    for (const type of [NFT, `${APP}::m::Capsule`, `${APP}::m::Box<${TWO}::package::UpgradeCap>`]) expect(authorityOf(type), type).toBeNull()
  })
})

describe('Sui transaction decoding', () => {
  // A real mainnet transaction (yJjXjSi2t3seLXGJBCHP85U6QDqCDh7hRGKaKLwr1Kv): splits 1 SUI off the gas coin and sends it.
  const REAL = 'AAACACBpGXTDa1aJZuHbJVfKIpU7RuPfyebSR2DoZLx5js9A2gAIAMqaOwAAAAACAgABAQEAAQEDAAAAAAEAAG+7OuuthnbeF4vR7HLNOKeAluNUOZUznyQ4H2PyFWwvARMlRvaRPXRiuAgCto2s8lByY3edNdT5MDr6DGOrhohz2j39RAAAAAAgJovxrdmbwj0YnF9jNzjq679MB54BlUwi/1u8uFwy8C5vuzrrrYZ23heL0exyzTingJbjVDmVM58kOB9j8hVsL2QAAAAAAAAAoCASAAAAAAAA'
  const REAL_SENDER = '0x6fbb3aebad8676de178bd1ec72cd38a78096e3543995339f24381f63f2156c2f'

  it('decodes a real mainnet transaction', () => {
    const { data } = parseSuiTx({ chain: 'sui', transaction: REAL, sender: REAL_SENDER })
    expect(data).toMatchObject({
      sender: REAL_SENDER,
      commands: [
        { kind: 'split', coin: { kind: 'gas' }, amounts: [{ kind: 'input', index: 1 }] },
        { kind: 'transfer', objects: [{ kind: 'result', index: 0, nested: 0 }], recipient: { kind: 'input', index: 0 } },
      ],
      gas: { payment: ['0x132546f6913d7462b80802b68dacf2507263779d35d4f9303afa0c63ab868873'], owner: REAL_SENDER, price: 100n, budget: 1_188_000n },
      expirationChain: null,
    })
  })

  it('decodes every command, input and expiration', () => {
    const type = `${TWO}::coin::Coin<${COIN}>`
    const data = parseTransactionData(Uint8Array.from(txBytes(
      [pure([1]), owned('0x11'), shared('0x6'), [1, 2, ...objectRef('0x12')], withdrawal(COIN, 5n), withdrawal(SUI_TYPE, 6n, [2, ...hex(STRANGER), ...hex('0x13')])],
      [move(`${APP}::m::f`, [`vector<u8>`, type, 'u256'], [input(0), result(0)]), merge(input(1), [input(3)]), [5, 1, ...typeTag(type), ...vec([input(1)])], [5, 0, ...vec([])], publish(), upgrade('0x77', result(0))],
      { expiration: validDuring(SUI_MAINNET_HEX) },
    )))
    expect(data.inputs.map((item) => item.kind)).toEqual(['pure', 'owned', 'shared', 'receiving', 'withdrawal', 'withdrawal'])
    expect(data.inputs[4]).toMatchObject({ from: 'sender', coinType: COIN, amount: 5n, funder: null })
    expect(data.inputs[5]).toMatchObject({ from: 'allowance', funder: STRANGER })
    expect(data.commands.map((item) => item.kind)).toEqual(['moveCall', 'merge', 'makeVec', 'makeVec', 'publish', 'upgrade'])
    expect(data.commands[0]).toMatchObject({ package: APP, module: 'm', function: 'f', typeArguments: ['vector<u8>', type, 'u256'] })
    expect(data.expirationChain).toBe(SUI_MAINNET_HEX)
    const validity = [3, ...validDuring(SUI_MAINNET_HEX).slice(1), 1, ...le(5n, 8), ...vec([le(1n, 4), le(2n, 4)])]
    expect(parseTransactionData(Uint8Array.from(txBytes([], [], { expiration: validity }))).expirationChain).toBe(SUI_MAINNET_HEX)
  })

  it('rejects every truncation, trailing bytes and unknown tags with a parse error', () => {
    const good = Uint8Array.from(txBytes([pure(hex(STRANGER)), owned('0x11')], [transfer([input(1)], input(0)), move('0x2::m::f', [COIN], [GAS_COIN])]))
    for (let i = 0; i < good.length; i++) expect(() => parseTransactionData(good.subarray(0, i)), `cut at ${i}`).toThrow(SuiParseError)
    const bad: Bytes[] = [
      [...good, 0],
      [1, ...good.slice(1)],
      txBytes([], [], { kind: 10 }),
      txBytes([[9]], []),
      txBytes([], [[7]]),
      txBytes([], [transfer([[4]], input(0))]),
      txBytes([], [], { expiration: [4] }),
      txBytes([], [[5, 1, ...new Array<number>(40).fill(6), 1, 0]]),
      txBytes([], [[0, ...hex('0x2'), ...text('bad name'), ...text('f'), 0, 0]]),
    ]
    for (const [i, bytes] of bad.entries()) expect(() => parseTransactionData(Uint8Array.from(bytes)), `case ${i}`).toThrow(SuiParseError)
  })
})

describe('Sui input', () => {
  it('normalises the sender and routes on chain or chainId', () => {
    const { request } = parseSuiTx({ ...sendSui(STRANGER), sender: '0xA11CE' })
    expect(request.sender).toBe(SENDER)
    for (const yes of [{ chain: 'sui' }, { chain: 'SUI' }, { chainId: 'sui' }]) expect(isSuiBody(yes)).toBe(true)
    for (const no of [{ chain: 'solana' }, { chainId: 1 }, { chain: 'solana', chainId: 'sui' }, null, [], 'sui']) expect(isSuiBody(no)).toBe(false)
  })

  it('rejects bad input with a 400 and no network call', async () => {
    install()
    const good = sendSui(STRANGER)
    const bad: unknown[] = [
      { chain: 'sui' },
      { ...good, chain: 'Sui' },
      { ...good, chainId: 1 },
      { ...good, signer: 'x' },
      { ...good, from: SENDER },
      { ...good, sender: undefined },
      { ...good, sender: 'a11ce' },
      { ...good, sender: `0x${'1'.repeat(65)}` },
      { ...good, sender: '0x0' },
      { ...good, sender: 5 },
      { ...good, transaction: '' },
      { ...good, transaction: 5 },
      { ...good, transaction: 'not base64!' },
      { ...good, transaction: good.transaction.replace(/=+$/, '').slice(0, -1) },
      { ...good, transaction: 'AAAA' },
      { ...good, transaction: 'A'.repeat(MAX_SUI_TX_BASE64 + 4) },
      { ...good, transaction: b64([0, 0, 0, ...txBytes([], [])]) },
    ]
    for (const payload of bad) expect((await handle(post(payload), env())).status, JSON.stringify(payload).slice(0, 120)).toBe(400)
    expect(queries).toEqual([])
  })

  it('shows the expected shape in the error', async () => {
    install()
    for (const payload of [{ chainId: 'sui', from: '0x1', to: '0x2', data: '0x', value: '0' }, { ...sendSui(STRANGER), gas: 1 }]) {
      expect(await errorOf(await handle(post(payload), env()))).toContain('{ "chain": "sui", "transaction": "<base64 BCS TransactionData>", "sender": "0x..." }')
    }
    expect(await errorOf(await handle(post({ ...sendSui(STRANGER), transaction: 'AAAA' }), env()))).toContain('tx.build()')
  })

  it('rejects a sender that is not the one in the transaction', async () => {
    install()
    const response = await handle(post({ ...sendSui(STRANGER), sender: STRANGER }), env())
    expect(response.status).toBe(400)
    expect(await errorOf(response)).toBe('sender must be the sender inside the transaction.')
    expect(queries).toEqual([])
  })

  it('rejects a transaction bound to another Sui network, and a private key', async () => {
    install()
    const other = await handle(post(body([], [], { expiration: validDuring('0x1234') })), env())
    expect(other.status).toBe(400)
    expect(await errorOf(other)).toContain('mainnet only')
    const key = await handle(post({ ...sendSui(STRANGER), privateKey: '0x1' }), env())
    expect(key.status).toBe(400)
    expect(await errorOf(key)).toContain('does not accept keys')
  })

  it('takes a transaction near the size cap', async () => {
    install()
    const big = body(Array.from({ length: 3 }, () => pure(new Array<number>(15_800).fill(1))), [])
    expect(big.transaction.length).toBeGreaterThan(63_000)
    expect((await check(big)).verdict).toBe('safe')
  })
})

describe('Sui simulation', () => {
  it('verifies the chain once, then simulates the exact bytes without checks or gas selection', async () => {
    install()
    const on = env()
    const payload = sendSui(SENDER)
    await check(payload, on)
    await check(sendSui(SENDER, 2n * SUI), on)
    expect(queries.filter((item) => item.query.includes('chainIdentifier'))).toHaveLength(1)
    const simulated = queries.find((item) => item.query.includes('simulateTransaction'))
    expect(simulated?.url).toBe(SUI_PUBLIC_GRAPHQL)
    expect(simulated?.query).toContain('checksEnabled: false, doGasSelection: false')
    expect(simulated?.variables).toEqual({ t: { bcs: { value: payload.transaction } } })
  })

  it('uses SUI_GRAPHQL_URL when it is set', async () => {
    install()
    await check(sendSui(SENDER), env(undefined, { SUI_GRAPHQL_URL: ' https://sui.test/graphql ' }))
    expect(new Set(queries.map((item) => item.url))).toEqual(new Set(['https://sui.test/graphql']))
  })

  it('does not trust another network: incomplete, and nothing is simulated there', async () => {
    install({ chainId: '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD' })
    const out = await check(sendSui(SENDER))
    expect(out).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'wrong_chain' } })
    expect(codes(out)).toContain('sui_rpc_wrong_chain')
    expect(queries.some((item) => item.query.includes('simulateTransaction'))).toBe(false)
  })

  it('is incomplete when the endpoint is down, errors, or answers with a malformed or partial result', async () => {
    const bad: Node[] = [
      { down: true },
      { errors: [{ message: 'timeout', extensions: { code: 'INTERNAL_SERVER_ERROR' } }] },
      { effects: null },
      { effects: { status: 'SUCCESS' } },
      { balanceChanges: null as unknown as undefined, effects: { status: 'SUCCESS', gasEffects: { gasSummary: { computationCost: 1, storageCost: 1, storageRebate: 1 } }, balanceChangesJson: null, objectChanges: { nodes: [] } } },
      { balanceChanges: [{ address: SENDER, coinType: SUI_TYPE, amount: 'lots' }] },
    ]
    for (const [i, node] of bad.entries()) {
      resetSuiRpcCache()
      install(node)
      const kv = new Kv()
      const out = await check(sendSui(SENDER), env(kv))
      expect(out, `case ${i}`).toMatchObject({ verdict: 'warn', complete: false, simulation: { success: false }, coverage: { simulation: 'unavailable' } })
      expect(codes(out)).toContain('provider_failed')
      // An outage is not remembered.
      expect([...kv.store.keys()].some((key) => key.startsWith('check:sui:'))).toBe(false)
    }
  })

  it('warns with the execution error when the transaction would fail', async () => {
    install({ status: 'FAILURE', error: "Error in 1st command, abort code: 7\u0000" })
    const out = await check(sendSui(STRANGER))
    expect(out).toMatchObject({ verdict: 'warn', complete: false, simulation: { success: false, revertReason: 'Error in 1st command, abort code: 7' }, coverage: { simulation: 'reverted' } })
    expect(codes(out, 'warn')).toEqual(['reverted', 'sui_transfer'])
  })

  it('warns when the network refuses the transaction as built', async () => {
    install({ errors: [{ message: 'Failed to simulate transaction', extensions: { code: 'INTERNAL_SERVER_ERROR', chain: ['message: "Transaction Expired"'] } }] })
    expect(await check(sendSui(STRANGER))).toMatchObject({ verdict: 'warn', complete: false, simulation: { revertReason: 'the transaction has expired' } })
    install({ errors: [{ message: 'Invalid argument: Error checking transaction input objects: Could not find the referenced object 0x1', extensions: { code: 'BAD_USER_INPUT' } }] })
    expect((await check(sendSui(STRANGER))).simulation.revertReason).toBe('Could not find the referenced object 0x1')
  })

  it('is incomplete when more objects changed than were listed', async () => {
    install({ more: true })
    expect(await check(sendSui(SENDER))).toMatchObject({ verdict: 'warn', complete: false })
  })
})

describe('Sui coins that leave', () => {
  const sends = (amount: bigint, balance: bigint | undefined, type = SUI_TYPE, extra: unknown[] = []): Node => ({
    balanceChanges: [...(type === SUI_TYPE ? [flow(SENDER, -amount - GAS)] : [flow(SENDER, -GAS), flow(SENDER, -amount, type)]), flow(STRANGER, amount, type), ...extra],
    balances: balance === undefined ? {} : { [type]: balance },
  })

  it('is safe and complete for a transaction that stays inside the wallet', async () => {
    install()
    const out = await check(body([owned('0x11'), owned('0x12')], [merge(input(0), [input(1)])]))
    expect(out).toMatchObject({ chain: 'sui', sender: SENDER, verdict: 'safe', complete: true, score: 100, coverage: { simulation: 'ok', tokenReputation: 'not_needed', unchecked: [] } })
    expect(out.providers).toEqual({ goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' })
    expect(goplusCalls).toEqual([])
  })

  it('is incomplete for a plain transfer, because no source covers the recipient', async () => {
    install(sends(SUI, 100n * SUI))
    const out = await check(sendSui(STRANGER))
    expect(out).toMatchObject({ verdict: 'warn', complete: false, coverage: { addressReputation: 'unavailable', unchecked: [STRANGER] } })
    expect(codes(out, 'warn')).toEqual([])
    expect(out.summary).toContain('sends 1 SUI to')
    expect(out.simulation.assetChanges).toEqual([{ asset: SUI_TYPE, from: SENDER, to: STRANGER, amount: SUI.toString() }])
    expect(out.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('GoPlus address security, Honeypot.is and ScamSniffer do not cover Sui')
  })

  it('takes the gas fee out of the outflow, also when a sponsor pays it', async () => {
    install({ balanceChanges: [flow(SENDER, -GAS)], balances: { [SUI_TYPE]: GAS } })
    expect((await check(sendSui(SENDER))).verdict).toBe('safe')
    install({ balanceChanges: [flow(SPONSOR, -GAS)] })
    expect(await check(body([], [], { gasOwner: SPONSOR }))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('calls 90% or more leaving with nothing back a drain, and 50% a large outflow', async () => {
    install(sends(95n * SUI, 100n * SUI))
    const drain = await check(sendSui(STRANGER, 95n * SUI))
    expect(drain.verdict).toBe('danger')
    expect(codes(drain, 'danger')).toEqual(['balance_drain'])
    install(sends(60n * SUI, 100n * SUI))
    const large = await check(sendSui(STRANGER, 60n * SUI))
    expect(large.verdict).toBe('warn')
    expect(codes(large, 'warn')).toEqual(['large_outflow'])
    // Dust is not a drain.
    install(sends(5n * 10n ** 7n, 5n * 10n ** 7n))
    expect(codes(await check(sendSui(STRANGER, 5n * 10n ** 7n)), 'danger')).toEqual([])
  })

  it('only lets value it can recognise offset a drain', async () => {
    const swap = body([], [move(`${APP}::pool::swap`)])
    const run = async (back: unknown, goplus: GoPlus) => {
      install({ ...sends(95n * SUI, 100n * SUI), balanceChanges: [flow(SENDER, -95n * SUI - GAS), back] }, goplus)
      return codes(await check(swap)).filter((code) => code === 'balance_drain' || code === 'large_outflow')
    }
    expect(await run(flow(SENDER, 90_000_000n, USDC_TYPE), { [USDC_TYPE]: record() })).toEqual(['large_outflow'])
    expect(await run(flow(SENDER, 5n, USDC_TYPE), { [USDC_TYPE]: record() })).toEqual(['balance_drain'])
    expect(await run(flow(SENDER, 10n ** 9n, COIN), { [COIN]: record() })).toEqual(['large_outflow'])
    expect(await run(flow(SENDER, 10n ** 9n, COIN), { [COIN]: record({ mintable: ON }) })).toEqual(['balance_drain'])
    expect(await run(flow(SENDER, 10n ** 9n, COIN), { [COIN]: 'none' })).toEqual(['balance_drain'])
    expect(await run(flow(SENDER, 10n ** 9n, COIN), { [COIN]: 'down' })).toEqual(['large_outflow'])
  })

  it('is incomplete when the balance is not known', async () => {
    install(sends(SUI, undefined))
    const out = await check(sendSui(STRANGER))
    expect(out).toMatchObject({ verdict: 'warn', complete: false })
    expect(out.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('wallet balance')
  })

  it('is incomplete when coins go into a contract with only framework calls', async () => {
    install({ balanceChanges: [flow(SENDER, -SUI - GAS)], balances: { [SUI_TYPE]: 100n * SUI } })
    const out = await check(body([], [move('0x2::transfer::public_share_object', [`${TWO}::coin::Coin<${SUI_TYPE}>`], [GAS_COIN])]))
    expect(out).toMatchObject({ verdict: 'warn', complete: false })
    expect(out.simulation.assetChanges[0]).toMatchObject({ to: 'unknown' })
  })

  it('reads staking as SUI the wallet still owns', async () => {
    const stake = change(`${THREE}::staking_pool::StakedSui`, null, by(SENDER), { outputState: state(`${THREE}::staking_pool::StakedSui`, by(SENDER), 10n * SUI) })
    install({ balanceChanges: [flow(SENDER, -10n * SUI - GAS)], balances: { [SUI_TYPE]: 100n * SUI }, objects: [stake] })
    const payload = body([shared('0x5'), pure(hex(STRANGER))], [split(GAS_COIN, []), move('0x3::sui_system::request_add_stake', [], [input(0), result(0), input(1)])])
    const out = await check(payload)
    expect(out).toMatchObject({ verdict: 'safe', complete: true })
    expect(out.summary).toContain('stakes 10 SUI')
  })

  it('warns about a withdrawal from another wallet', async () => {
    install()
    const out = await check(body([withdrawal(SUI_TYPE, 5n, [2, ...hex(STRANGER), ...hex('0x13')])], []))
    expect(codes(out, 'warn')).toEqual(['sui_allowance_spend'])
  })
})

describe('GoPlus on Sui', () => {
  const holds = (type: string): Node => ({ objects: [change(`${TWO}::coin::Coin<${type}>`, by(SENDER), by(SENDER))] })
  const touch = body([owned('0x11')], [merge(input(0), [])])

  it('checks each coin on its own call and is complete when GoPlus answers', async () => {
    const other = `${pad('0x70ce2')}::star::STAR`
    install({ objects: [...(holds(COIN).objects ?? []), ...(holds(other).objects ?? [])] }, { [COIN]: record(), [other]: record() })
    const out = await check(touch)
    expect(out).toMatchObject({ verdict: 'safe', complete: true, providers: { goplus: 'answered' }, coverage: { tokenReputation: 'ok' } })
    expect(goplusCalls.sort()).toEqual([COIN, other].sort())
  })

  it('warns about issuer powers', async () => {
    install(holds(COIN), { [COIN]: record({ blacklist: ON, mintable: ON, contract_upgradeable: ON, metadata_modifiable: ON }) })
    const out = await check(touch)
    expect(out).toMatchObject({ verdict: 'warn', complete: true })
    expect(codes(out, 'warn')).toEqual(['token_blacklist', 'token_mintable', 'token_upgradeable'])
    expect(codes(out, 'info')).toContain('token_metadata_mutable')
  })

  it('does not flag issuer powers of USDC or a trusted coin', async () => {
    const powers = { blacklist: ON, mintable: ON, contract_upgradeable: ON }
    install(holds(USDC_TYPE), { [USDC_TYPE]: record({ ...powers, symbol: 'USDC' }) })
    expect(await check(touch)).toMatchObject({ verdict: 'safe', complete: true })
    install(holds(COIN), { [COIN]: record({ ...powers, trusted_token: '1' }) })
    expect(await check(touch, env())).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('is incomplete and never safe with no record, a stub record or an outage', async () => {
    for (const answer of ['none', 'stub', 'down'] as const) {
      for (const type of [COIN, USDC_TYPE]) {
        install(holds(type), { [type]: answer })
        const out = await check(touch)
        expect(out, `${answer} ${type}`).toMatchObject({ verdict: 'warn', complete: false, coverage: { tokenReputation: 'missing', unchecked: [type] } })
        expect(out.providers.goplus).toBe(answer === 'down' ? 'failed' : 'answered')
        expect(codes(out).includes('provider_failed')).toBe(answer === 'down')
      }
    }
  })

  it('caps the lookups and says what was left out', async () => {
    const types = Array.from({ length: TOKEN_CAP + 1 }, (_, i) => `${pad(`0x70d${i}`)}::m::T`)
    install({ objects: types.flatMap((type) => holds(type).objects ?? []) }, Object.fromEntries(types.map((type) => [type, record()])))
    const out = await check(touch)
    expect(goplusCalls).toHaveLength(TOKEN_CAP)
    expect(out).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [types[TOKEN_CAP]] } })
  })

  it('looks at coin types in type arguments and withdrawals too', async () => {
    const other = `${pad('0x70ce2')}::star::STAR`
    install({}, { [COIN]: record(), [other]: record() })
    await check(body([withdrawal(COIN, 5n)], [move('0x2::coin::zero', [other])]))
    expect(goplusCalls.sort()).toEqual([COIN, other].sort())
  })

  it('keeps a GoPlus rate limit on POST /check away from hosted MCP checks, and the other way round', async () => {
    const limited = async (key: string) => {
      const kv = new Kv()
      await kv.put(key, String(Date.now() + 30_000))
      return env(kv)
    }
    const mcp = async (on: AppEnv) => {
      const response = await handle(post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: touch } }, '/mcp'), on)
      return ((await response.json()) as { result: { structuredContent: SuiCheckResponse } }).result.structuredContent
    }
    for (const [run, own, other] of [[mcp, `${GOPLUS_RATE_LIMIT_KEY}:mcp`, GOPLUS_RATE_LIMIT_KEY], [(on: AppEnv) => check(touch, on), GOPLUS_RATE_LIMIT_KEY, `${GOPLUS_RATE_LIMIT_KEY}:mcp`]] as const) {
      install(holds(COIN), { [COIN]: record() })
      goplusCalls = []
      clearGoPlusRateLimitForTests()
      expect(await run(await limited(other))).toMatchObject({ verdict: 'safe', complete: true })
      expect(goplusCalls).toEqual([COIN])
      clearGoPlusRateLimitForTests()
      expect(await run(await limited(own))).toMatchObject({ verdict: 'warn', complete: false })
      expect(goplusCalls).toEqual([COIN])
    }
  })

  it('serves a second check of the same coin from the cache, without the holder list', async () => {
    const kv = new Kv()
    install(holds(COIN), { [COIN]: record() })
    await check(touch, env(kv))
    await check(body([owned('0x12')], [merge(input(0), [])]), env(kv))
    expect(goplusCalls).toEqual([COIN])
    expect(kv.store.get(`goplus:sui:token:${COIN}`)).not.toContain('holders')
  })
})

describe('Sui objects and control', () => {
  it('warns and is incomplete when an object goes to another address', async () => {
    for (const owner of [by(STRANGER), party(STRANGER)]) {
      install({ objects: [change(NFT, by(SENDER), owner)] })
      const out = await check(sendObject(STRANGER, '0x11'))
      expect(out).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [STRANGER] } })
      expect(codes(out, 'warn')).toEqual(['object_outflow'])
      expect(out.simulation.assetChanges).toEqual([{ asset: NFT, from: SENDER, to: STRANGER, amount: '1' }])
    }
  })

  it('says nothing about an object that stays with the sender', async () => {
    install({ objects: [change(NFT, by(SENDER), by(SENDER)), change(NFT, SHARED, SHARED)] })
    expect(await check(sendObject(SENDER, '0x11'))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('warns when an object is shared, frozen, put in another object or wrapped', async () => {
    for (const after of [SHARED, FROZEN, INSIDE, null]) {
      install({ objects: [change(NFT, by(SENDER), after)] })
      const out = await check(body([owned('0x11')], [move(`${TWO}::kiosk::place`, [NFT], [input(0)])]))
      expect(out).toMatchObject({ verdict: 'warn', complete: false })
      expect(codes(out, 'warn')).toEqual(['object_outflow'])
    }
  })

  it('sees an item taken out of a kiosk and sent away', async () => {
    install({ objects: [change(NFT, INSIDE, by(STRANGER))] })
    const out = await check(body([shared('0x20'), owned('0x21'), pure(hex('0x22')), pure(hex(STRANGER))], [
      move('0x2::kiosk::take', [NFT], [input(0), input(1), input(2)]),
      move('0x2::transfer::public_transfer', [NFT], [result(0), input(3)]),
    ]))
    expect(codes(out, 'warn')).toEqual(['object_outflow'])
  })

  it('calls an UpgradeCap or another capability that goes to someone else danger', async () => {
    const caps = [`${TWO}::package::UpgradeCap`, `${TWO}::coin::TreasuryCap<${COIN}>`, `${TWO}::coin::DenyCapV2<${COIN}>`, `${TWO}::kiosk::KioskOwnerCap`, `${APP}::vault::AdminCap`]
    for (const cap of caps) {
      install({ objects: [change(cap, by(SENDER), by(STRANGER))] })
      const out = await check(sendObject(STRANGER, '0x11'))
      expect(out, cap).toMatchObject({ verdict: 'danger', complete: false })
      expect(codes(out, 'danger')).toEqual(['authority_transfer'])
      expect(out.summary).toContain('This can hand over control of a package or coins')
    }
  })

  it('also covers a capability that is shared, wrapped by an app, or made here and given away', async () => {
    const cap = `${TWO}::package::UpgradeCap`
    install({ objects: [change(cap, by(SENDER), SHARED)] })
    expect((await check(body([], [move('0x2::transfer::public_share_object', [cap], [input(0)])]))).verdict).toBe('danger')
    install({ objects: [change(cap, by(SENDER), null)] })
    expect((await check(body([], [move(`${APP}::vault::lock`)]))).verdict).toBe('danger')
    install({ objects: [change(cap, null, by(STRANGER))] })
    expect((await check(body([pure(hex(STRANGER))], [publish(), transfer([result(0)], input(0))]))).verdict).toBe('danger')
    // Making a package immutable destroys the cap. That is a choice, not a handover.
    install({ objects: [change(cap, by(SENDER), null, { idDeleted: true })] })
    const burned = await check(body([owned('0x11')], [move('0x2::package::make_immutable', [], [input(0)])]))
    expect(burned).toMatchObject({ verdict: 'warn', complete: true })
    expect(codes(burned)).toEqual(['authority_change'])
  })

  it('calls many assets going to one address a sweep, but not a few', async () => {
    const gifts = (count: number) => Array.from({ length: count }, () => change(NFT, by(SENDER), by(STRANGER)))
    install({ objects: gifts(SWEEP_AT - 1), balanceChanges: [flow(SENDER, -SUI - GAS), flow(STRANGER, SUI)], balances: { [SUI_TYPE]: 100n * SUI } })
    const swept = await check(sendObject(STRANGER, '0x11', '0x12', '0x13', '0x14'))
    expect(swept.verdict).toBe('danger')
    expect(codes(swept, 'danger')).toEqual(['asset_sweep'])
    install({ objects: gifts(SWEEP_AT - 1) })
    expect(codes(await check(sendObject(STRANGER, '0x11')), 'danger')).toEqual([])
  })

  it('calls an address alias danger, even when the simulation fails', async () => {
    const add = body([shared('0x30'), pure(hex(STRANGER))], [move('0x2::address_alias::add', [], [input(0), input(1)])])
    const replace = body([shared('0x30'), pure(vec([hex(SENDER), hex(STRANGER)]))], [move('0x2::address_alias::replace_all', [], [input(0), input(1)])])
    for (const payload of [add, replace]) {
      for (const node of [{}, { status: 'FAILURE', error: 'x' }, { down: true }]) {
        resetSuiRpcCache()
        install(node)
        const out = await check(payload)
        expect(out).toMatchObject({ verdict: 'danger', complete: false })
        expect(codes(out, 'danger')).toEqual(['sui_account_control'])
        expect(out.coverage.unchecked).toEqual([STRANGER])
      }
    }
    install()
    expect(codes(await check(body([shared('0x30'), pure(vec([hex(SENDER)]))], [move('0x2::address_alias::replace_all', [], [input(0), input(1)])])))).toEqual([])
    expect(codes(await check(body([shared('0x30')], [move('0x2::address_alias::enable', [], [input(0)])])), 'warn')).toEqual(['sui_alias_change'])
  })

  describe('allowances', () => {
    const some = (value: bigint): Bytes => [1, ...le(value, 32)]
    const allow = (spender: string, cap: Bytes) => body(
      [pure(text('app')), pure(hex(spender)), pure(cap), pure([0])],
      [move('0x2::allowance::new', [`${TWO}::balance::Balance<${SUI_TYPE}>`], [input(0), input(1), input(2), input(3), input(3), input(3)])],
    )

    it('is danger with no cap or for as much as the wallet holds, and warn below that', async () => {
      const node = { balances: { [SUI_TYPE]: 100n * SUI } }
      install(node)
      const open = await check(allow(STRANGER, [0]))
      expect(open.reasons[0]?.explanation).toContain('with only a rate limit and no total cap')
      expect(open.reasons[0]?.explanation).toContain('The rate limit only sets how much can be taken in each period')
      expect(open).toMatchObject({ verdict: 'danger', complete: false, simulation: { approvals: [{ token: SUI_TYPE, owner: SENDER, spender: STRANGER, amount: null, unlimited: true }] } })
      expect(codes(open, 'danger')).toEqual(['unlimited_approval'])
      expect((await check(allow(STRANGER, some(100n * SUI)))).verdict).toBe('danger')
      const limited = await check(allow(STRANGER, some(SUI)))
      expect(limited).toMatchObject({ verdict: 'warn', complete: false, simulation: { approvals: [{ amount: SUI.toString(), unlimited: false }] } })
      expect(codes(limited, 'warn')).toEqual(['approval'])
      expect(limited.summary).toContain('up to 1 SUI')
      expect(JSON.stringify(limited)).not.toContain('rate limit')
    })

    it('judges the amount alone when the balance is not known', async () => {
      install()
      expect((await check(allow(STRANGER, some(SUI)))).verdict).toBe('warn')
      expect((await check(allow(STRANGER, some(1n << 60n)))).verdict).toBe('danger')
    })

    it('ignores an allowance to the sender', async () => {
      install()
      expect(await check(allow(SENDER, [0]))).toMatchObject({ verdict: 'safe', complete: true, simulation: { approvals: [] } })
    })

    it('reads a cap built with 0x1::option, and treats one it cannot read as unlimited', async () => {
      const build = (command: Bytes) => body(
        [pure(text('app')), pure(hex(STRANGER)), pure(le(SUI, 32)), pure([0])],
        [command, move('0x2::allowance::new', [`${TWO}::balance::Balance<${SUI_TYPE}>`], [input(0), input(1), result(0), input(3), input(3), input(3)])],
      )
      install({ balances: { [SUI_TYPE]: 100n * SUI } })
      expect((await check(build(move('0x1::option::some', ['u256'], [input(2)])))).simulation.approvals[0]).toMatchObject({ amount: SUI.toString(), unlimited: false })
      expect((await check(build(move('0x1::option::none', ['u256'])))).verdict).toBe('danger')
      expect((await check(build(move(`${APP}::m::cap`)))).verdict).toBe('danger')
    })
  })

  it('warns about a kiosk listing, and calls one for 0 SUI danger', async () => {
    const list = (price: bigint) => body([shared('0x20'), owned('0x21'), pure(hex('0x22')), pure(le(price, 8))], [move('0x2::kiosk::list', [NFT], [input(0), input(1), input(2), input(3)])])
    install()
    expect(await check(list(5n * SUI))).toMatchObject({ verdict: 'warn' })
    const free = await check(list(0n))
    expect(free.verdict).toBe('danger')
    expect(codes(free, 'danger')).toEqual(['sui_kiosk_listing'])
  })

  it('warns about Publish and Upgrade and says the code was not read', async () => {
    install()
    const published = await check(body([], [publish()]))
    expect(published).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(published, 'warn')).toEqual(['sui_publish'])
    const upgraded = await check(body([], [upgrade('0x77', result(0))]))
    expect(upgraded).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [pad('0x77')] } })
    expect(codes(upgraded, 'warn')).toEqual(['sui_upgrade'])
  })
})

describe('Sui containers', () => {
  const CAP = `${TWO}::package::UpgradeCap`
  const BOX = pad('0xb0c5')
  const field = (key: string, value: string) => `${TWO}::dynamic_field::Field<${key},${value}>`
  const container = (kind: string, before: Owner, after: Owner, id = BOX) => change(`${TWO}::${kind}`, before, after, { address: id })
  /** The node's own shape: an item in a Bag is wrapped in a new field, one in an ObjectBag is owned by a new field. */
  const inBag = (type: string, box = BOX, before: Owner = by(SENDER)) => [change(type, before, null, { idCreated: false }), change(field('u64', type), null, inside(box))]
  const inObjectBag = (type: string, box = BOX, before: Owner = by(SENDER)) => {
    const link = change(field(`${TWO}::dynamic_object_field::Wrapper<u64>`, `${TWO}::object::ID`), null, inside(box))
    return [change(type, before, inside(link.address)), link]
  }
  const KINDS = [['bag', 'bag::Bag', inBag], ['object_bag', 'object_bag::ObjectBag', inObjectBag]] as const
  const pack = (module: string, type: string, count = 1) => body([pure(hex(STRANGER)), pure(le(0n, 8)), ...Array.from({ length: count }, (_, i) => owned(`0x${(0x11 + i).toString(16)}`))], [
    move(`0x2::${module}::new`),
    ...Array.from({ length: count }, (_, i) => move(`0x2::${module}::add`, ['u64', type], [result(0), input(1), input(i + 2)])),
    transfer([result(0)], input(0)),
  ])

  it('calls a capability in a Bag or ObjectBag that goes to someone else or is shared danger', async () => {
    for (const [module, type, put] of KINDS) {
      for (const cap of [CAP, `${TWO}::coin::TreasuryCap<${COIN}>`, `${APP}::vault::AdminCap`]) {
        for (const [before, after] of [[null, by(STRANGER)], [by(SENDER), by(STRANGER)], [null, party(STRANGER)], [null, SHARED], [SHARED, SHARED]] as const) {
          install({ objects: [...put(cap), container(type, before, after)] })
          const out = await check(pack(module, cap))
          expect(out, `${type} ${cap}`).toMatchObject({ verdict: 'danger', complete: false })
          expect(codes(out, 'danger')).toEqual(['authority_transfer'])
          if (after !== SHARED) expect(out.simulation.assetChanges[0]).toMatchObject({ asset: cap, to: STRANGER })
        }
      }
    }
  })

  it('follows a container inside another one, which the node does not list', async () => {
    for (const after of [by(STRANGER), SHARED]) {
      install({ objects: [...inBag(CAP, pad('0xb0c6')), change(field('u64', `${TWO}::bag::Bag`), null, inside(BOX)), container('bag::Bag', null, after)] })
      expect(codes(await check(pack('bag', CAP)), 'danger')).toEqual(['authority_transfer'])
    }
  })

  it('sees a capability made here and packed, and one taken out of a kiosk and packed', async () => {
    // Made and wrapped in the same transaction: the node lists the field only.
    for (const type of [CAP, `vector<${CAP}>`, `${TWO}::linked_table::Node<u64,${CAP}>`]) {
      install({ objects: [change(field('u64', type), null, inside(BOX)), container('bag::Bag', null, by(STRANGER))] })
      expect(codes(await check(pack('bag', CAP)), 'danger'), type).toEqual(['authority_transfer'])
    }
    for (const [module, type, put] of KINDS) {
      install({ objects: [...put(CAP, BOX, inside(pad('0x77'))), container(type, null, by(STRANGER))] })
      expect(codes(await check(pack(module, CAP)), 'danger'), type).toEqual(['authority_transfer'])
    }
    install({ objects: [change(CAP, null, SHARED)] })
    expect(codes(await check(body([], [publish(), move('0x2::transfer::public_share_object', [CAP], [result(0)])])), 'danger')).toEqual(['authority_transfer'])
  })

  it('only warns when the container stays with the sender, or is a kiosk', async () => {
    for (const [module, type, put] of KINDS) {
      install({ objects: [...put(CAP), container(type, null, by(SENDER))] })
      const out = await check(pack(module, CAP))
      expect(out.verdict).toBe('warn')
      expect(codes(out, 'warn')).toEqual(['authority_change'])
    }
    install({ objects: [...Array.from({ length: SWEEP_AT }, () => inObjectBag(NFT)).flat(), container('kiosk::Kiosk', null, SHARED), change(`${TWO}::kiosk::KioskOwnerCap`, null, by(SENDER))] })
    expect(codes(await check(body([], [move('0x2::kiosk::new')])), 'danger')).toEqual([])
  })

  it('says that unseen contents go along with a container the sender already had', async () => {
    install({ objects: [container('bag::Bag', by(SENDER), by(STRANGER))] })
    const out = await check(sendObject(STRANGER, '0x11'))
    expect(out).toMatchObject({ verdict: 'warn', complete: false })
    expect(out.reasons.find((reason) => reason.code === 'object_outflow')?.explanation).toContain('Anything already stored inside goes with it')
  })

  it('calls many assets in one container a sweep, coins included', async () => {
    for (const [module, type, put] of KINDS) {
      for (const after of [by(STRANGER), SHARED]) {
        const items = (count: number) => Array.from({ length: count }, () => put(NFT)).flat()
        install({ objects: [...items(SWEEP_AT), container(type, null, after)] })
        expect(codes(await check(pack(module, NFT, SWEEP_AT)), 'danger'), type).toEqual(['asset_sweep'])
        install({ objects: [...items(SWEEP_AT - 1), container(type, null, after)] })
        expect(codes(await check(pack(module, NFT, SWEEP_AT)), 'danger'), type).toEqual([])
        install({
          objects: [...items(SWEEP_AT - 1), ...put(`${TWO}::coin::Coin<${SUI_TYPE}>`), container(type, null, after)],
          balanceChanges: [flow(SENDER, -SUI - GAS)], balances: { [SUI_TYPE]: 100n * SUI },
        })
        const mixed = await check(pack(module, NFT, SWEEP_AT + 1))
        expect(codes(mixed, 'danger'), type).toEqual(['asset_sweep'])
        expect(JSON.stringify(mixed.reasons)).toContain('puts 1 SUI into a container')
      }
    }
  })
})

describe('Sui stake', () => {
  const STAKE = `${THREE}::staking_pool::StakedSui`
  const FUNGIBLE = `${THREE}::staking_pool::FungibleStakedSui`
  const stake = (before: Owner, after: Owner, principal: bigint, kept = principal) => change(STAKE, before, after, {
    inputState: before && state(STAKE, before, principal), outputState: after && state(STAKE, after, kept), idDeleted: after === null,
  })
  const payload = sendObject(STRANGER, '0x11')
  const USDC = 10n ** 6n

  it('does not let self stake cancel a drain of another coin or a sweep', async () => {
    const drain = [flow(SENDER, -500n * USDC, USDC_TYPE), flow(STRANGER, 500n * USDC, USDC_TYPE)]
    const balances = { [SUI_TYPE]: 100n * SUI, [USDC_TYPE]: 500n * USDC }
    // Staking 1 SUI, and redeeming 1 SUI that was already staked. Neither brings anything in.
    for (const [sui, object] of [[-SUI, stake(null, by(SENDER), SUI)], [SUI, stake(by(SENDER), null, SUI)]] as const) {
      install({ balanceChanges: [flow(SENDER, sui - GAS), ...drain], balances, objects: [object] }, { [USDC_TYPE]: record() })
      const out = await check(payload)
      expect(out.verdict).toBe('danger')
      expect(codes(out, 'danger')).toEqual(['balance_drain'])
      expect(JSON.stringify(out)).not.toContain('in exchange for something else')
      install({ balanceChanges: [flow(SENDER, sui - GAS)], balances, objects: [object, ...Array.from({ length: 7 }, () => change(NFT, by(SENDER), by(STRANGER)))] })
      expect(codes(await check(payload), 'danger')).toEqual(['asset_sweep'])
    }
  })

  it('judges the SUI that is not staked, and is safe when all of it is', async () => {
    const balances = { [SUI_TYPE]: 100n * SUI }
    install({ balanceChanges: [flow(SENDER, -99n * SUI - GAS)], balances, objects: [stake(null, by(SENDER), 99n * SUI)] })
    expect(await check(sendSui(SENDER))).toMatchObject({ verdict: 'safe', complete: true })
    install({ balanceChanges: [flow(SENDER, -96n * SUI - GAS), flow(STRANGER, 95n * SUI)], balances, objects: [stake(null, by(SENDER), SUI)] })
    const out = await check(sendSui(STRANGER, 95n * SUI))
    expect(codes(out, 'danger')).toEqual(['balance_drain'])
    expect(out.summary).toContain('stakes 1 SUI and sends 95 SUI to')
  })

  it('counts stake that goes away as SUI that leaves', async () => {
    const balances = { [SUI_TYPE]: 10n * SUI }
    install({ balances, objects: [stake(by(SENDER), by(STRANGER), 5_000n * SUI)] })
    const sent = await check(payload)
    expect(sent.verdict).toBe('danger')
    expect(codes(sent)).toEqual(expect.arrayContaining(['balance_drain', 'object_outflow']))
    expect(sent.summary).toContain('holding 5,000 SUI of stake')
    expect(JSON.stringify(sent)).not.toContain('put a value on')
    // Half of it, split off and sent.
    install({ balances, objects: [stake(by(SENDER), by(SENDER), 5_000n * SUI, 2_000n * SUI), stake(null, by(STRANGER), 3_000n * SUI)] })
    expect(codes(await check(payload), 'warn')).toEqual(['large_outflow', 'object_outflow'])
    // Redeemed and sent on: the SUI balance does not move.
    install({ balances, balanceChanges: [flow(SENDER, -GAS), flow(STRANGER, 5_000n * SUI)], objects: [stake(by(SENDER), null, 5_000n * SUI)] })
    expect(codes(await check(sendSui(STRANGER)), 'danger')).toEqual(['balance_drain'])
    // Bought for someone else.
    install({ balances, balanceChanges: [flow(SENDER, -9n * SUI - GAS)], objects: [stake(null, by(STRANGER), 9n * SUI)] })
    expect(codes(await check(payload), 'danger')).toEqual(['balance_drain'])
  })

  describe('with a policy', () => {
    const policyOf = async (policy: Record<string, unknown>, sent: object, kv = new Kv()) => {
      const normal = normalizePolicy(policy, 'sui')
      kv.store.set(`policy:sui:${SENDER}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' }))
      const out = await check(sent, env(kv))
      expect(JSON.stringify(out)).not.toContain('policyView')
      return { verdict: out.verdict, codes: codes(out).filter((code) => code.startsWith('POLICY_')), text: out.reasons.map((item) => item.message).join(' ') }
    }
    const balances = { [SUI_TYPE]: 100_000n * SUI }
    const [EVIL, EVIL_PACKAGE] = [pad('0xe111'), pad('0x70ce1')]
    const call = body([owned('0x11')], [move(`${APP}::m::f`, [], [input(0)])])
    const viaMcp = async (policy: Record<string, unknown>, sent: object) => {
      const [kv, normal] = [new Kv(), normalizePolicy(policy, 'sui')]
      kv.store.set(`policy:sui:${SENDER}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' }))
      const request = post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: sent } }, '/mcp')
      request.headers.set('accept', 'application/json, text/event-stream')
      const out = ((await (await handle(request, env(kv))).json()) as { result: { structuredContent: SuiCheckResponse } }).result.structuredContent
      return { verdict: out.verdict, codes: codes(out).filter((code) => code.startsWith('POLICY_')) }
    }
    /** The same answer from POST /check and from the hosted tool. */
    const both = async (policy: Record<string, unknown>, sent: object) => {
      const { verdict, codes: found } = await policyOf(policy, sent)
      expect(await viaMcp(policy, sent)).toEqual({ verdict, codes: found })
      if (found.length > 0) expect(verdict).toBe('danger')
      return found
    }
    const [LISTED, CALLDATA, UNLIMITED] = ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNLIMITED_APPROVAL']

    it.each([['is missing', { down: true }], ['fails', { status: 'FAILURE', error: 'MoveAbort' }]] as [string, Node][])('does not pass an object nobody named, or an app, when the simulation %s', async (_state, node) => {
      install(node)
      // An object is only an id in the bytes, so it can be a coin of the listed package.
      expect(await both({ blocklist: [EVIL_PACKAGE] }, sendObject(STRANGER, '0x11'))).toEqual([CALLDATA])
      expect(await both({ blocklist: [STRANGER] }, sendObject(STRANGER, '0x11'))).toEqual([LISTED, CALLDATA])
      const halved = body([pure(hex(STRANGER)), pure(le(5n, 8)), owned('0x11')], [split(input(2), [input(1)]), transfer([nested(0, 0)], input(0))])
      expect(await both({ blocklist: [EVIL_PACKAGE] }, halved)).toEqual([CALLDATA])
      expect(await both({ blocklist: [EVIL] }, call)).toEqual([CALLDATA])
      expect(await both({ denyUnlimitedApprovals: true }, call)).toEqual([UNLIMITED])
      // What the commands name is compared, and SUI from the gas coin is SUI.
      expect(await both({ blocklist: [EVIL], denyUnlimitedApprovals: true }, sendSui(STRANGER))).toEqual([])
      const typed = body([pure(hex(STRANGER)), owned('0x11')], [move('0x2::transfer::public_transfer', [`${TWO}::coin::Coin<${COIN}>`], [input(1), input(0)])])
      expect(await both({ blocklist: [EVIL_PACKAGE] }, typed)).toEqual([LISTED])
      expect(await both({ blocklist: [EVIL] }, typed)).toEqual([])
      const funds = body([pure(hex(STRANGER)), withdrawal(COIN, 5n)], [transfer([input(1)], input(0))])
      expect(await both({ blocklist: [EVIL_PACKAGE] }, funds)).toEqual([LISTED])
    })

    it('goes by a simulation that ran, for objects, coins and everybody an app pays', async () => {
      install({ balances, objects: [change(`${EVIL_PACKAGE}::art::Art`, by(SENDER), by(STRANGER))] })
      expect(await both({ blocklist: [EVIL_PACKAGE] }, sendObject(STRANGER, '0x11'))).toEqual([LISTED])
      expect(await both({ blocklist: [EVIL] }, sendObject(STRANGER, '0x11'))).toEqual([])
      // Wrapped in something of another package.
      install({ balances, objects: [change(`${APP}::box::Box<${EVIL_PACKAGE}::art::Art>`, by(SENDER), by(STRANGER))] })
      expect(await both({ blocklist: [EVIL_PACKAGE] }, sendObject(STRANGER, '0x11'))).toEqual([LISTED])
      // The app pays somebody else as much from its own funds, so the changes by amount never get to the listed one.
      install({ balances, balanceChanges: [flow(SENDER, -SUI - GAS), flow(STRANGER, SUI), flow(EVIL, SUI)] })
      expect(await both({ blocklist: [EVIL] }, call)).toEqual([LISTED])
      // An object the app took, for an address that no command names.
      install({ balances, objects: [change(NFT, inside(pad('0x55')), by(EVIL))] })
      expect(await both({ blocklist: [EVIL] }, call)).toEqual([LISTED])
    })

    it('finds a listed address among the plain arguments of an app', async () => {
      install({ balances })
      const [listed, friend] = [`0x${'ab'.repeat(32)}`, `0x${'cd'.repeat(32)}`]
      const to = (address: string) => body([owned('0x11'), pure(hex(address))], [move(`${APP}::m::send_to`, [], [input(0), input(1)])])
      const many = (address: string) => body([pure(hex(friend)), pure(hex(address))], [[5, 0, ...vec([input(0), input(1)])], move(`${APP}::m::send_to_all`, [], [result(0)])])
      const packed = (address: string) => body([pure([2, ...hex(friend), ...hex(address)])], [move(`${APP}::m::send_to_all`, [], [input(0)])])
      for (const build of [to, many, packed]) {
        expect(await both({ blocklist: [listed] }, build(listed))).toEqual([LISTED])
        expect(await both({ blocklist: [listed] }, build(friend))).toEqual([])
      }
      // An app has to be the one that gets it: taking an alias away names somebody too.
      expect(await both({ blocklist: [listed] }, body([shared('0x77'), pure(hex(listed))], [move('0x2::address_alias::remove', [], [input(0), input(1)])]))).toEqual([])
      // An id this small could be a number.
      expect(await both({ blocklist: [EVIL] }, to(EVIL))).toEqual([])
    })

    it('does not vouch for an allowance that an app made, or for an address that cannot be read', async () => {
      const made = (name: string) => change(`${TWO}::allowance::${name}<${TWO}::balance::Balance<${SUI_TYPE}>>`, null, name === 'Allowance' ? SHARED : by(SENDER))
      install({ balances, objects: [made('Allowance'), made('AllowanceCap')] })
      expect(await both({ blocklist: [EVIL] }, call)).toEqual([CALLDATA])
      expect(await both({ denyUnlimitedApprovals: true }, call)).toEqual([UNLIMITED])
      install({ balances })
      expect(await both({ blocklist: [EVIL], denyUnlimitedApprovals: true }, call)).toEqual([])
      const alias = (to: Bytes) => body([shared('0x77'), pure(to)], [move('0x2::address_alias::add', [], [input(0), input(1)])])
      expect(await both({ blocklist: [EVIL] }, alias(hex(EVIL)))).toEqual([LISTED])
      expect(await both({ blocklist: [EVIL] }, alias([1, 2]))).toEqual([CALLDATA])
    })

    it('counts staked SUI that is given away', async () => {
      for (const [objects, balanceChanges, spent] of [
        [[stake(by(SENDER), by(STRANGER), 5n * SUI)], [flow(SENDER, -GAS)], 5n],
        // Split off and sent, bought for somebody else, and next to a coin.
        [[stake(by(SENDER), by(SENDER), 9n * SUI, 6n * SUI), stake(null, by(STRANGER), 3n * SUI)], [flow(SENDER, -GAS)], 3n],
        [[stake(null, by(STRANGER), 9n * SUI)], [flow(SENDER, -9n * SUI - GAS)], 9n],
        [[stake(by(SENDER), by(STRANGER), 5n * SUI)], [flow(SENDER, -2n * SUI - GAS), flow(STRANGER, 2n * SUI)], 7n],
      ] as [unknown[], unknown[], bigint][]) {
        const kv = new Kv()
        install({ balances, balanceChanges, objects })
        const over = await policyOf({ maxValuePerTx: String(spent * SUI - 1n), dailyCap: String(spent * SUI - 1n) }, payload, kv)
        expect(over).toMatchObject({ verdict: 'danger', codes: ['POLICY_MAX_VALUE', 'POLICY_DAILY_CAP'] })
        expect(over.text).toContain(`Value ${spent * SUI} MIST`)
        // The second time the check comes from the cache, which has to know the amount too.
        expect((await policyOf({ maxValuePerTx: String(spent * SUI) }, payload, kv)).codes).toEqual([])
        expect((await policyOf({ maxValuePerTx: String(spent * SUI - 1n) }, payload, kv)).codes).toEqual(['POLICY_MAX_VALUE'])
      }
    })

    it('does not count stake that stays or is redeemed', async () => {
      for (const [objects, sui] of [[[stake(null, by(SENDER), 9n * SUI)], -9n], [[stake(by(SENDER), null, 9n * SUI)], 9n], [[stake(by(SENDER), by(SENDER), 9n * SUI)], 0n]] as [unknown[], bigint][]) {
        install({ balances, balanceChanges: [flow(SENDER, sui * SUI - GAS)], objects })
        expect((await policyOf({ maxValuePerTx: '1', dailyCap: '1' }, sendSui(SENDER))).codes).toEqual([])
      }
    })

    it('has no amount for stake that is not measured in SUI, or for objects that were not all read', async () => {
      install({ balances, objects: [change(FUNGIBLE, by(SENDER), by(STRANGER))] })
      expect(await policyOf({ maxValuePerTx: String(1_000n * SUI) }, payload)).toMatchObject({ verdict: 'danger', codes: ['POLICY_UNVERIFIED_VALUE'] })
      for (const [policy, expected] of [[{ dailyCap: String(SUI) }, 'POLICY_UNVERIFIED_VALUE'], [{ blocklist: [APP] }, 'POLICY_UNVERIFIED_CALLDATA'], [{ denyUnlimitedApprovals: true }, 'POLICY_UNLIMITED_APPROVAL']] as const) {
        install({ balances, more: true })
        expect(await policyOf(policy, payload)).toMatchObject({ verdict: 'danger', codes: [expected] })
      }
      install({ balances, more: true })
      expect((await check(payload)).coverage.simulation).toBe('partial')
    })
  })

  it('does not let stake that stays hide a drain of the liquid SUI', async () => {
    install({ balances: { [SUI_TYPE]: 10n * SUI }, balanceChanges: [flow(SENDER, -10n * SUI - GAS), flow(STRANGER, 10n * SUI)], objects: [stake(by(SENDER), by(SENDER), 5_000n * SUI)] })
    expect(codes(await check(sendSui(STRANGER, 10n * SUI)), 'danger')).toEqual(['balance_drain'])
  })

  it('is safe to redeem stake, or to turn it into fungible stake that stays', async () => {
    install({ balanceChanges: [flow(SENDER, 51n * SUI - GAS)], objects: [stake(by(SENDER), null, 50n * SUI)] })
    expect(await check(sendSui(SENDER))).toMatchObject({ verdict: 'safe', complete: true })
    const convert = body([shared('0x5'), owned('0x11'), pure(hex(SENDER))], [move('0x3::sui_system::convert_to_fungible_staked_sui', [], [input(0), input(1)]), transfer([result(0)], input(2))])
    install({ objects: [{ ...stake(by(SENDER), null, 50n * SUI), address: pad('0x11') }, change(FUNGIBLE, null, by(SENDER))] })
    expect(await check(convert)).toMatchObject({ verdict: 'safe', complete: true })
  })
})

describe('Sui items that leave a kiosk or a container', () => {
  const CAP = `${TWO}::package::UpgradeCap`
  const TREASURY = `${TWO}::coin::TreasuryCap<${COIN}>`
  const SUPPLY = `${TWO}::balance::Supply<${COIN}>`
  const KIOSK_CAP = `${TWO}::kiosk::KioskOwnerCap`
  const KIOSK = `${TWO}::kiosk::Kiosk`
  const SUI_COIN = `${TWO}::coin::Coin<${SUI_TYPE}>`
  const [BOX, OTHER] = [pad('0xb0c5'), pad('0xb0c6')]
  const field = (value: string, key = 'u64') => `${TWO}::dynamic_field::Field<${key},${value}>`
  const kiosk = change(KIOSK, SHARED, SHARED, { address: pad('0x20') })
  const kioskCap = change(KIOSK_CAP, by(SENDER), by(SENDER), { address: pad('0x21') })
  const inputs = [shared('0x20'), owned('0x21'), pure(hex('0x22')), pure(hex(STRANGER)), pure(le(0n, 8)), shared(BOX)]
  const calls = (...commands: Bytes[]) => body(inputs, commands)
  const withdraw = move('0x2::kiosk::withdraw', [], [input(0), input(1), input(2)])
  /** Where the item was: a field of the kiosk, a field of the sender's ObjectBag, or wrapped in their Bag, which the node shows as not there. */
  const SOURCES = [
    ['kiosk', move('0x2::kiosk::take', [NFT], [input(0), input(1), input(2)]), inside(pad('0x77'))],
    ['object_bag', move('0x2::object_bag::remove', ['u64', NFT], [input(1), input(4)]), inside(pad('0x78'))],
    ['bag', move('0x2::bag::remove', ['u64', NFT], [input(1), input(4)]), null],
  ] as const
  const party_transfer = [move('0x2::party::single_owner', [], [input(3)]), move('0x2::transfer::public_party_transfer', [NFT], [result(0), result(1)])]
  const taken = (type: string, before: Owner, after: Owner) => change(type, before, after, { idCreated: false })

  it('is never safe when the item ends at another address, whatever command moved it', async () => {
    for (const [name, take, before] of SOURCES) {
      for (const [after, ...rest] of [
        [party(STRANGER), ...party_transfer],
        [by(STRANGER), ...party_transfer],
        [by(STRANGER), transfer([result(0)], input(3))],
        // No command here names the address. The effects do.
        [party(STRANGER)],
        [by(STRANGER)],
      ] as [Owner, ...Bytes[]][]) {
        install({ objects: [kiosk, kioskCap, taken(NFT, before, after)] })
        const out = await check(calls(take, ...rest))
        expect(out, name).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [STRANGER] } })
        expect(codes(out, 'warn'), name).toEqual(['object_outflow'])
        expect(out.simulation.assetChanges).toEqual([{ asset: NFT, from: SENDER, to: STRANGER, amount: '1' }])
        install({ objects: [kiosk, kioskCap, taken(CAP, before, after)] })
        const cap = await check(calls(take, ...rest))
        expect(cap, name).toMatchObject({ verdict: 'danger', complete: false })
        expect(codes(cap, 'danger'), name).toEqual(['authority_transfer'])
        install({ objects: [kiosk, kioskCap, ...Array.from({ length: 7 }, () => taken(NFT, before, after))] })
        expect(codes(await check(calls(take, ...rest)), 'danger'), name).toEqual(['asset_sweep'])
      }
    }
  })

  it('reads the recipient of a party transfer, also when the simulation is down', async () => {
    install({ down: true })
    expect((await check(calls(SOURCES[0][1], ...party_transfer))).coverage.unchecked).toEqual([STRANGER])
    install({ objects: [taken(NFT, inside(pad('0x77')), party(SENDER))] })
    const own = (owner: Bytes) => calls(SOURCES[0][1], move('0x2::tx_context::sender'), move('0x2::party::single_owner', [], [owner]), move('0x2::transfer::public_party_transfer', [NFT], [result(0), result(2)]))
    expect(await check(own(result(1)))).toMatchObject({ verdict: 'safe', complete: true })
    expect(await check(own(result(0)))).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('warns when the item is frozen or shared, and stays safe when it comes to the wallet', async () => {
    for (const [name, take, before] of SOURCES) {
      install({ objects: [kiosk, kioskCap, taken(NFT, before, FROZEN)] })
      const frozen = await check(calls(take, move('0x2::transfer::public_freeze_object', [NFT], [result(0)])))
      expect(frozen, name).toMatchObject({ verdict: 'warn', complete: false })
      expect(frozen.summary).toContain('frozen for good')
      install({ objects: [kiosk, kioskCap, taken(NFT, before, SHARED)] })
      expect(await check(calls(take)), name).toMatchObject({ verdict: 'warn', complete: false })
      install({ objects: [kiosk, kioskCap, taken(NFT, before, by(SENDER))] })
      expect(await check(calls(take)), name).toMatchObject({ verdict: 'safe', complete: true })
      // An UpgradeCap is of no use to anyone once it is frozen. A KioskOwnerCap is.
      install({ objects: [taken(CAP, before, FROZEN)] })
      expect(codes(await check(calls(take))), name).toEqual(['authority_change'])
      install({ objects: [taken(KIOSK_CAP, before, FROZEN)] })
      expect(codes(await check(calls(take)), 'danger'), name).toEqual(['authority_transfer'])
    }
  })

  it('sees an item that goes from one container into another that is not the wallet\'s', async () => {
    for (const [type, isDanger] of [[NFT, false], [CAP, true]] as const) {
      // From a Bag to a Bag the item itself is not listed: the new field is all there is.
      for (const [after, verdict] of [[by(STRANGER), isDanger ? 'danger' : 'warn'], [SHARED, isDanger ? 'danger' : 'warn'], [FROZEN, 'warn']] as const) {
        install({ objects: [change(field(type), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, after, { address: BOX })] })
        expect(await check(calls(SOURCES[2][1])), type).toMatchObject({ verdict })
      }
      install({ objects: [change(field(type), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, by(SENDER), { address: BOX })] })
      expect(await check(calls(SOURCES[2][1])), type).toMatchObject({ verdict: 'safe', complete: true })
      // Swapped for what was stored under the same key: the field is changed, not new.
      install({ objects: [change(field(type), inside(BOX), inside(BOX)), change(`${TWO}::bag::Bag`, SHARED, SHARED, { address: BOX })] })
      expect(await check(calls(SOURCES[2][1])), type).toMatchObject({ verdict: isDanger ? 'danger' : 'warn' })
    }
  })

  it('sees a container of the sender\'s that moves into a shared or a frozen one', async () => {
    for (const kind of ['bag::Bag', 'object_bag::ObjectBag', `table::Table<u64,${NFT}>`]) {
      for (const after of [SHARED, FROZEN]) {
        // It was in a Bag and is in one again, so neither it nor what it holds is listed.
        install({ objects: [change(field(`${TWO}::${kind}`), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, after, { address: BOX })] })
        const out = await check(calls(SOURCES[2][1]))
        expect(out, kind).toMatchObject({ verdict: 'warn', complete: false })
        expect(JSON.stringify(out.reasons)).toContain('Anything already stored inside goes with it')
      }
    }
    install({ objects: [change(field(`${TWO}::table::Table<u64,${CAP}>`), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, SHARED, { address: BOX })] })
    expect((await check(calls(SOURCES[2][1]))).verdict).toBe('danger')
  })

  it('does not take plain data or the records of the system for an item', async () => {
    const values = ['u64', 'vector<u8>', `${ONE}::string::String`, `${TWO}::object::ID`, `${TWO}::config::Setting<${ONE}::string::String>`, `${THREE}::sui_system_state_inner::SuiSystemStateInnerV2`]
    install({ objects: [...values.flatMap((value) => [change(field(value), null, inside(BOX)), change(field(value), inside(BOX), inside(BOX))]), change(`${TWO}::bag::Bag`, SHARED, SHARED, { address: BOX })] })
    expect(await check(calls())).toMatchObject({ verdict: 'safe', complete: true })
    // A new kiosk is shared by design.
    install({ objects: [change(KIOSK, null, SHARED), change(KIOSK_CAP, null, by(SENDER))] })
    expect(await check(calls(move('0x2::kiosk::default')))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('calls a capability in a shared Versioned danger, and one opened by a frozen container', async () => {
    const versioned = (after: Owner) => change(`${TWO}::versioned::Versioned`, null, after, { address: BOX })
    for (const cap of [CAP, TREASURY]) {
      for (const after of [SHARED, by(STRANGER)]) {
        install({ objects: [change(cap, by(SENDER), null), change(field(cap), null, inside(BOX)), versioned(after)] })
        expect(codes(await check(calls(move('0x2::versioned::create', [cap], [input(4), input(1)]))), 'danger'), cap).toEqual(['authority_transfer'])
      }
    }
    // Anyone can read a frozen Bag, and a KioskOwnerCap works by reference.
    const frozen = (cap: string) => [change(cap, by(SENDER), null), change(field(cap), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, FROZEN, { address: BOX })]
    install({ objects: frozen(KIOSK_CAP) })
    const open = await check(calls(move('0x2::bag::new')))
    expect(open.verdict).toBe('danger')
    expect(open.reasons[0]?.message).toContain('anyone can use a frozen object')
    install({ objects: frozen(CAP) })
    expect(codes(await check(calls(move('0x2::bag::new'))))).toEqual(['authority_change'])
  })

  it('treats a Supply as the right to mint, and says what became of the TreasuryCap', async () => {
    const convert = [move('0x2::coin::treasury_into_supply', [COIN], [input(1)]), move('0x2::bag::new'), move('0x2::bag::add', ['u64', SUPPLY], [result(1), input(4), result(0)])]
    const spent = change(TREASURY, by(SENDER), null, { idDeleted: true })
    expect(authorityOf(SUPPLY)).toMatchObject({ framework: true, power: 'mint new coins without limit' })
    for (const after of [by(STRANGER), party(STRANGER), SHARED]) {
      install({ objects: [spent, change(field(SUPPLY), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, after, { address: BOX })] })
      const out = await check(calls(...convert))
      expect(out.verdict).toBe('danger')
      expect(codes(out, 'danger')).toEqual(['authority_transfer'])
      expect(JSON.stringify(out)).not.toContain('destroyed for good')
      expect(JSON.stringify(out)).toContain('carries the same right to mint')
    }
    install({ objects: [spent, change(field(SUPPLY), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, by(SENDER), { address: BOX })] })
    const kept = await check(calls(...convert))
    expect(kept.verdict).toBe('warn')
    expect(JSON.stringify(kept)).not.toContain('destroyed for good')
    // Without that call the cap really is gone.
    install({ objects: [spent] })
    expect((await check(calls(move('0x2::coin_registry::make_supply_fixed', [COIN], [input(0), input(1)])))).summary).toContain('destroyed for good')
  })

  describe('coins that no balance shows', () => {
    const pot = (type = SUI_COIN) => change(type, SHARED, SHARED, { address: OTHER })

    it('warns when a coin or stake can be merged into one that anyone can take', async () => {
      // Confirmed on mainnet: kiosk profits merged into a shared Coin leave no trace but the changed Coin.
      for (const type of [SUI_COIN, `${THREE}::staking_pool::StakedSui`, `${THREE}::staking_pool::FungibleStakedSui`]) {
        install({ objects: [kiosk, kioskCap, pot(type)] })
        const out = await check(calls(withdraw, merge(input(5), [result(0)])))
        expect(out, type).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [OTHER] } })
        // Next to a shared coin that is explained by itself. Next to shared stake the SUI is also missing.
        expect(codes(out, 'warn')).toEqual(type === SUI_COIN ? ['sui_shared_value'] : ['sui_transfer', 'sui_shared_value'])
        expect(out.summary).not.toContain('does not move anything')
      }
    })

    it('warns when a coin is added to one that is already in a shared or an unknown place', async () => {
      const vector = field(`vector<${SUI_COIN}>`, `${ONE}::string::String`)
      for (const objects of [
        [change(vector, inside(BOX), inside(BOX)), change(`${TWO}::bag::Bag`, SHARED, SHARED, { address: BOX })],
        [change(SUI_COIN, inside(BOX), inside(BOX)), change(`${TWO}::object_bag::ObjectBag`, SHARED, SHARED, { address: BOX })],
        [change(field(SUI_COIN), inside(BOX), inside(BOX)), change(KIOSK, SHARED, SHARED, { address: BOX })],
        [change(field(SUI_COIN), null, inside(BOX)), change(`${TWO}::bag::Bag`, null, FROZEN, { address: BOX })],
      ]) {
        install({ objects: [kiosk, kioskCap, ...objects] })
        const out = await check(calls(withdraw))
        expect(out).toMatchObject({ verdict: 'warn', complete: false })
        expect(codes(out, 'warn')).toEqual(['sui_transfer'])
      }
    })

    it('warns when what is taken out does not arrive, and is safe when it does', async () => {
      install({ objects: [kiosk, kioskCap] })
      const gone = await check(calls(withdraw))
      expect(gone).toMatchObject({ verdict: 'warn', complete: false })
      expect(gone.summary).toContain('Custos does not see it arrive in your wallet')
      install({ objects: [kiosk, kioskCap], balanceChanges: [flow(SENDER, 18n * SUI - GAS)] })
      expect(await check(calls(withdraw))).toMatchObject({ verdict: 'safe', complete: true })
      // Staked right away, it arrives as stake.
      const stake = change(`${THREE}::staking_pool::StakedSui`, null, by(SENDER), { outputState: state(`${THREE}::staking_pool::StakedSui`, by(SENDER), 18n * SUI) })
      install({ objects: [kiosk, kioskCap, stake] })
      expect(await check(calls(withdraw))).toMatchObject({ verdict: 'safe', complete: true })
    })

    it('does not let stake or income hide a coin that is shared', async () => {
      const stake = change(`${THREE}::staking_pool::StakedSui`, null, by(SENDER), { outputState: state(`${THREE}::staking_pool::StakedSui`, by(SENDER), SUI) })
      for (const after of [SHARED, FROZEN]) {
        // 1 SUI is staked and kiosk profits make up for the coin that is given away, so the balance shows the stake only.
        install({ objects: [kiosk, kioskCap, stake, change(SUI_COIN, null, after)], balanceChanges: [flow(SENDER, -SUI - GAS)], balances: { [SUI_TYPE]: 100n * SUI } })
        const out = await check(calls(withdraw))
        expect(out).toMatchObject({ verdict: 'warn', complete: false })
        expect(codes(out, 'warn')).toEqual(['object_outflow'])
      }
    })

    it('counts coins sent to an address balance', async () => {
      install({ objects: [kiosk, kioskCap], balanceChanges: [flow(SENDER, -GAS), flow(STRANGER, 18n * SUI)], balances: { [SUI_TYPE]: SUI } })
      const out = await check(calls(withdraw, move('0x2::coin::send_funds', [SUI_TYPE], [result(0), input(3)])))
      expect(out).toMatchObject({ verdict: 'danger', complete: false, coverage: { unchecked: [STRANGER] } })
      expect(codes(out, 'danger')).toEqual(['balance_drain'])
    })
  })

  describe('kiosks that others can open', () => {
    const item = change(NFT, by(SENDER), inside(pad('0x79')))
    const slot = change(field(`${TWO}::object::ID`, `${TWO}::dynamic_object_field::Wrapper<${TWO}::kiosk::Item>`), null, inside(pad('0x20')), { address: pad('0x79') })
    const place = (cap: Bytes) => move('0x2::kiosk::place', [NFT], [input(0), cap, input(5)])

    it('says so when the KioskOwnerCap is not the sender\'s, and not when it is', async () => {
      const foreign = calls(move('0x2::bag::borrow', ['u64', KIOSK_CAP], [input(5), input(4)]), place(result(0)))
      const cap = { ...item, inputState: state(CAP, by(SENDER)), outputState: state(CAP, inside(pad('0x79'))) }
      // Borrowed from a Bag that is shared, and one from the sender's own Bag.
      for (const [owner, code] of [[SHARED, 'authority_transfer'], [by(SENDER), 'authority_change']] as const) {
        install({ objects: [kiosk, slot, cap, change(`${TWO}::bag::Bag`, owner, owner, { address: BOX })] })
        expect(codes(await check(foreign), code === 'authority_transfer' ? 'danger' : 'warn')).toEqual([code])
      }
      install({ objects: [kiosk, kioskCap, slot, item] })
      const own = await check(calls(place(input(1))))
      expect(own.verdict).toBe('warn')
      expect(JSON.stringify(own)).not.toContain('made public')
      // uid_mut works for anyone, so what is stored that way is open too.
      install({ objects: [kiosk, change(field(CAP), null, inside(pad('0x20'))), change(CAP, by(SENDER), null)] })
      expect(codes(await check(calls(move('0x2::kiosk::uid_mut', [], [input(0)]))), 'danger')).toEqual(['authority_transfer'])
    })

    it('warns about direct access, a new owner name and a lock', async () => {
      install({ objects: [kiosk, kioskCap], balanceChanges: [flow(SENDER, 5n * SUI - GAS)] })
      for (const name of ['profits_mut', 'uid_mut_as_owner']) {
        const out = await check(calls(withdraw, move(`0x2::kiosk::${name}`, [], [input(0), input(1)])))
        expect(out, name).toMatchObject({ verdict: 'warn', complete: false })
        expect(codes(out, 'warn'), name).toEqual(['sui_kiosk_access'])
      }
      const named = (to: string) => body([shared('0x20'), owned('0x21'), pure(hex(to))], [move('0x2::kiosk::set_owner_custom', [], [input(0), input(1), input(2)])])
      install({ objects: [kiosk, kioskCap] })
      expect(await check(named(STRANGER))).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [STRANGER] } })
      expect(await check(named(SENDER))).toMatchObject({ verdict: 'safe', complete: true })
      expect(codes(await check(calls(move('0x2::kiosk::lock', [NFT], [input(0), input(1), input(5), input(5)]))), 'warn')).toEqual(['sui_kiosk_lock'])
    })
  })
})

describe('Sui stake that is redeemed', () => {
  const STAKE = `${THREE}::staking_pool::StakedSui`
  const FUNGIBLE = `${THREE}::staking_pool::FungibleStakedSui`
  const USDC = 10n ** 6n
  const stake = (id: string, before: Owner, after: Owner, principal: bigint, kept = principal) => change(STAKE, before, after, {
    address: pad(id), inputState: before && state(STAKE, before, principal), outputState: after && state(STAKE, after, kept), idDeleted: after === null,
  })
  const inputs = [shared('0x5'), owned('0x11'), owned('0x12'), pure(hex(STRANGER))]
  const redeem = move('0x3::sui_system::request_withdraw_stake', [], [input(0), input(1)])
  const redeemFungible = move('0x3::sui_system::redeem_fungible_staked_sui', [], [input(0), input(1)])
  const app = move(`${APP}::pool::swap`)

  it('never counts the SUI as a return, with rewards or as fungible stake, also next to an app call', async () => {
    const drain = [flow(SENDER, -500n * USDC, USDC_TYPE), flow(STRANGER, 500n * USDC, USDC_TYPE)]
    const balances = { [SUI_TYPE]: 100n * SUI, [USDC_TYPE]: 500n * USDC }
    const cases: [string, unknown, Bytes][] = [
      ['10 SUI of stake and 0.3 SUI of rewards', stake('0x11', by(SENDER), null, 10n * SUI), redeem],
      ['fungible stake', change(FUNGIBLE, by(SENDER), null, { idDeleted: true }), redeemFungible],
      ['part of the fungible stake', change(FUNGIBLE, by(SENDER), by(SENDER)), redeemFungible],
      ['fungible stake out of a Bag, which is not listed', change(NFT, by(SENDER), by(SENDER)), redeemFungible],
    ]
    for (const [name, object, command] of cases) {
      for (const commands of [[command], [command, app]]) {
        const label = `${name}, ${commands.length} commands`
        const income = flow(SENDER, 10_300_000_000n - GAS)
        install({ balanceChanges: [income, ...drain], balances, objects: [object] }, { [USDC_TYPE]: record() })
        const out = await check(body(inputs, commands))
        expect(out.verdict, label).toBe('danger')
        expect(codes(out, 'danger'), label).toEqual(['balance_drain'])
        expect(JSON.stringify(out)).not.toContain('in exchange for something else')
        install({ balanceChanges: [income], balances, objects: [object, ...Array.from({ length: SWEEP_AT }, () => change(NFT, by(SENDER), by(STRANGER)))] })
        expect(codes(await check(body(inputs, commands)), 'danger'), label).toEqual(['asset_sweep'])
      }
    }
  })

  it('says how much SUI an app pays, and that there is no price to compare it with', async () => {
    install({
      balanceChanges: [flow(SENDER, 100n * SUI - GAS), flow(SENDER, -500n * USDC, USDC_TYPE)], balances: { [USDC_TYPE]: 500n * USDC },
    }, { [USDC_TYPE]: record() })
    const out = await check(body(inputs, [app]))
    expect(codes(out, 'danger')).toEqual(['balance_drain'])
    expect(out.summary).toContain('you get 100 SUI back. Custos has no price to compare them with')
  })

  it('skips only the converted stake, so stake that is merged does not hide a drain', async () => {
    const balances = { [SUI_TYPE]: 100n * SUI }
    const convert = move('0x3::sui_system::convert_to_fungible_staked_sui', [], [input(0), input(1)])
    const join = move('0x3::staking_pool::join_staked_sui', [], [input(4), input(2)])
    const all = [...inputs, owned('0x13')]
    // 0x11 is converted. 0x12, of 99 SUI, is merged into 0x13. 99 SUI go to the stranger.
    const objects = [stake('0x11', by(SENDER), null, SUI), stake('0x12', by(SENDER), null, 99n * SUI), stake('0x13', by(SENDER), by(SENDER), SUI, 100n * SUI), change(FUNGIBLE, null, by(SENDER))]
    install({ balances, objects, balanceChanges: [flow(SENDER, -99n * SUI - GAS), flow(STRANGER, 99n * SUI)] })
    const out = await check(body(all, [convert, join]))
    expect(codes(out, 'danger')).toEqual(['balance_drain'])
    expect(out.summary).not.toContain('stakes 99 SUI')
    // The same without the transfer moves nothing.
    install({ balances, objects })
    expect(await check(body(all, [convert, join]))).toMatchObject({ verdict: 'safe', complete: true })
    // Fungible stake that goes to someone else is a loss of the stake it was made from.
    install({ balances, objects: [stake('0x11', by(SENDER), null, 5_000n * SUI), change(FUNGIBLE, null, by(STRANGER))] })
    const sent = await check(body(all, [convert, transfer([result(0)], input(3))]))
    expect(sent).toMatchObject({ verdict: 'danger', complete: false })
  })

  it('does not count stake that is split off inside a kiosk or an ObjectBag as new', async () => {
    const home = inside(pad('0x77'))
    install({
      balances: { [SUI_TYPE]: 5n * SUI }, balanceChanges: [flow(SENDER, -5n * SUI - GAS), flow(STRANGER, 5n * SUI)],
      objects: [stake('0x14', home, home, 10n * SUI, 5n * SUI), stake('0x15', null, by(SENDER), 5n * SUI)],
    })
    const out = await check(body(inputs, []))
    expect(codes(out, 'danger')).toEqual(['balance_drain'])
    expect(out.summary).not.toContain('stakes 5 SUI')
  })
})

describe('Sui drains that try to look like something else', () => {
  const USDC = 10n ** 6n
  const UPGRADE_CAP = `${TWO}::package::UpgradeCap`
  const TREASURY = `${TWO}::coin::TreasuryCap<${COIN}>`
  const DEEP = `${pad('0xdeeb')}::deep::DEEP`
  const BOX = pad('0xb0c5')
  const app = body([], [move(`${APP}::pool::swap`)])
  const field = (value: string, key = 'u64') => `${TWO}::dynamic_field::Field<${key},${value}>`
  const nfts = (count: number, after: Owner, before: Owner = by(SENDER)) => Array.from({ length: count }, () => change(NFT, before, after))
  const some = (value: bigint): Bytes => [1, ...le(value, 32)]
  /** Allowances, each on its own coin or on the same one. */
  const allow = (...list: [type: string, cap: bigint][]) => body(
    [pure(text('app')), pure(hex(STRANGER)), pure([0]), ...list.map(([, cap]) => pure(some(cap)))],
    list.map(([type], i) => move('0x2::allowance::new', [`${TWO}::balance::Balance<${type}>`], [input(0), input(1), input(i + 3), input(2), input(2), input(2)])),
  )
  const moved = (type: string, amount: bigint, to?: string) => [flow(SENDER, -amount, type), ...(to ? [flow(to, amount, type)] : [])]
  /** A name of about `length` characters inside a type that parses. */
  const longCoin = (length: number, seed = '0x70c') => `${pad(seed)}::junk::${'J'.repeat(length)}`

  describe('balance reads', () => {
    it('never sends a query over the limit of the endpoint, and still sees the drain', async () => {
      // Types as long as they can be in a transaction, next to a plain send of all SUI.
      const wide = (i: number) => `${pad(`0x7${i}`)}::${'m'.repeat(120)}::${'N'.repeat(120)}<${pad('0x2')}::${'m'.repeat(120)}::${'N'.repeat(120)},${pad('0x3')}::${'m'.repeat(120)}::${'N'.repeat(120)}>`
      const { transaction } = allow(...Array.from({ length: 12 }, (_, i): [string, bigint] => [wide(i), 1n]))
      install({ balanceChanges: [flow(SENDER, -100n * SUI - GAS), flow(STRANGER, 100n * SUI)], balances: { [SUI_TYPE]: 100n * SUI } })
      const out = await check({ chain: 'sui', transaction, sender: SENDER })
      expect(out.verdict).toBe('danger')
      expect(codes(out, 'danger')).toEqual(['balance_drain'])
      const reads = queries.filter((item) => item.query.includes('multiGetBalances'))
      expect(reads.length).toBeGreaterThan(2)
      for (const { query, variables } of reads) expect(Buffer.byteLength(JSON.stringify({ query, variables }))).toBeLessThanOrEqual(MAX_QUERY_BYTES)
      // Every allowance type was asked for, in one query or another.
      expect(new Set(reads.flatMap((item) => item.variables.k as string[])).size).toBe(13)
    })

    it('is not switched off by junk coins that leave too, however many or long', async () => {
      const junk = [longCoin(5_000), longCoin(9_000), longCoin(4_000), ...Array.from({ length: 200 }, (_, i) => `${pad(`0x7${i.toString(16)}`)}::junk::JUNK`)]
      for (const type of [USDC_TYPE, DEEP]) {
        install({ balanceChanges: [flow(SENDER, -GAS), ...junk.flatMap((item) => moved(item, 1n)), ...moved(type, 500n * USDC)], balances: { [type]: 500n * USDC } })
        const out = await check(app)
        expect(out).toMatchObject({ verdict: 'danger', complete: false })
        expect(codes(out, 'danger'), type).toEqual(['balance_drain'])
      }
    })

    it('does not lose a balance because another one cannot be read', async () => {
      const bad = `${pad('0x7bad')}::junk::JUNK`
      const lost = [DEEP, bad, ...Array.from({ length: 20 }, (_, i) => `${pad(`0x7${i.toString(16)}`)}::junk::JUNK`)]
      install({
        balanceChanges: [flow(SENDER, -GAS), ...lost.flatMap((type) => moved(type, 500n, STRANGER))],
        balances: Object.fromEntries(lost.map((type) => [type, type === DEEP ? 500n : 10_000n])), failBalances: (types) => types.includes(bad),
      })
      const kv = new Kv()
      const out = await check(app, env(kv))
      expect(out.reasons.find((reason) => reason.code === 'balance_drain')?.message).toContain(DEEP)
      // A check that could not read everything is not kept.
      expect([...kv.store.keys()].some((key) => key.startsWith('check:sui:'))).toBe(false)
    })

    it('reads a balance again after one failed answer, and is incomplete when it stays down', async () => {
      let calls = 0
      const drain = { balanceChanges: [flow(SENDER, -GAS), ...moved(USDC_TYPE, 500n * USDC, STRANGER)], balances: { [USDC_TYPE]: 500n * USDC } }
      install({ ...drain, failBalances: () => ++calls === 1 })
      expect(codes(await check(app), 'danger')).toEqual(['balance_drain'])
      install({ ...drain, failBalances: () => true })
      expect(await check(app)).toMatchObject({ verdict: 'warn', complete: false })
      expect(queries.length).toBeLessThan(40)
    })

    it('does not take a balance that is out of date for an empty wallet', async () => {
      // The node simulates on newer state than the balances it lists: 0, or less than what leaves.
      for (const balance of [0n, 5n * USDC]) {
        install({ balanceChanges: [flow(SENDER, -GAS), ...moved(USDC_TYPE, 500n * USDC, STRANGER)], balances: { [USDC_TYPE]: balance } })
        expect(codes(await check(app), 'danger')).toEqual(['balance_drain'])
      }
    })
  })

  describe('what comes back', () => {
    const run = async (changes: unknown[], goplus: GoPlus = {}, node: Node = {}) => {
      install({ balances: { [USDC_TYPE]: 500n * USDC, [SUI_TYPE]: 100n * SUI, [DEEP]: 900n * USDC }, ...node, balanceChanges: [flow(SENDER, -GAS), ...changes] }, goplus)
      return check(app)
    }
    const trusted = { [DEEP]: record({ trusted_token: '1', symbol: 'DEEP' }) }

    it('does not count a coin with a type too long for GoPlus, and does not ask', async () => {
      for (const length of [2_500, 9_000]) {
        for (const amount of [1n, 10n ** 12n]) {
          const type = longCoin(length)
          const out = await run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, amount, type)], { [USDC_TYPE]: record() })
          expect(out).toMatchObject({ verdict: 'danger', complete: false })
          expect(codes(out, 'danger'), `${length} ${amount}`).toEqual(['balance_drain'])
          expect(goplusCalls).not.toContain(type)
          expect(out.providers.goplus).toBe('answered')
        }
      }
    })

    it('needs a real amount before a failed lookup counts', async () => {
      const back = (amount: bigint) => run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, amount, COIN)], { [COIN]: 'down', [USDC_TYPE]: record() })
      expect(codes(await back(1n), 'danger')).toEqual(['balance_drain'])
      expect(codes(await back(999_999n), 'danger')).toEqual(['balance_drain'])
      const real = await back(10n ** 9n)
      expect(real).toMatchObject({ verdict: 'warn', complete: false })
      expect(codes(real, 'warn')).toContain('large_outflow')
    })

    it('never lets SUI cancel a token drain or a sweep', async () => {
      for (const sui of [1n, SUI / 10n, 50n * SUI]) {
        const out = await run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, sui)], { [USDC_TYPE]: record() }, { objects: nfts(7, by(STRANGER)) })
        expect(out.verdict).toBe('danger')
        expect(codes(out, 'danger')).toEqual(['balance_drain', 'asset_sweep'])
        for (const code of ['balance_drain', 'asset_sweep']) expect(out.reasons.find((reason) => reason.code === code)?.explanation).toContain('Custos has no price to compare')
        expect(JSON.stringify(out)).not.toContain('in exchange for')
      }
      const small = await run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, SUI / 100n)], { [USDC_TYPE]: record() })
      expect(small.summary).toContain('you get only 0.01 SUI back')
    })

    it('treats a plain swap as a warning, with what comes back in the text', async () => {
      // All SUI into a pool for USDC, and all of a coin for a trusted one.
      const sold = await run([...moved(SUI_TYPE, 100n * SUI), flow(SENDER, 350n * USDC, USDC_TYPE)], { [USDC_TYPE]: record() })
      expect(sold).toMatchObject({ verdict: 'warn', complete: false })
      expect(codes(sold, 'warn')).toEqual(['large_outflow', 'sui_unknown_package'])
      expect(sold.summary).toContain('you get 350 USDC back')
      expect(codes(await run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, 900n * USDC, DEEP)], { ...trusted, [USDC_TYPE]: record() }), 'danger')).toEqual([])
      // Part of a balance for SUI is a normal sale too.
      const half = await run([...moved(USDC_TYPE, 300n * USDC), flow(SENDER, 80n * SUI)], { [USDC_TYPE]: record() })
      expect(codes(half, 'warn')).toEqual(['large_outflow', 'sui_unknown_package'])
      expect(half.summary).toContain('you get 80 SUI back')
      expect(codes(await run([...moved(USDC_TYPE, 50n * USDC), flow(SENDER, 14n * SUI)], { [USDC_TYPE]: record() }), 'warn')).toEqual(['sui_unknown_package'])
    })

    it('does not take a small or misplaced payment in a trusted coin for a price', async () => {
      const lookups = { ...trusted, [USDC_TYPE]: record() }
      // 0.1 USDC for 100 SUI.
      const token = await run([...moved(SUI_TYPE, 100n * SUI), flow(SENDER, USDC / 10n, USDC_TYPE)], lookups)
      expect(codes(token, 'danger')).toEqual(['balance_drain'])
      expect(token.summary).toContain('you get 0.1 USDC back')
      // Two balances emptied for one payment.
      expect(codes(await run([...moved(SUI_TYPE, 100n * SUI), ...moved(DEEP, 900n * USDC), flow(SENDER, 350n * USDC, USDC_TYPE)], lookups), 'danger')).toEqual(['balance_drain', 'balance_drain'])
      // Straight to an address, for a trusted coin or a clean one.
      const direct = moved(SUI_TYPE, 100n * SUI, STRANGER)
      expect(codes(await run([...direct, flow(SENDER, 350n * USDC, USDC_TYPE)], lookups), 'danger')).toEqual(['balance_drain'])
      expect(codes(await run([...direct, flow(SENDER, 10n ** 9n, COIN)], { [COIN]: record() }), 'danger')).toEqual(['balance_drain'])
      // A pool that keeps its coins as objects is still a pool.
      const pool = change(`${TWO}::coin::Coin<${SUI_TYPE}>`, inside(BOX), inside(BOX))
      expect(codes(await run([...moved(SUI_TYPE, 100n * SUI, BOX), flow(SENDER, 350n * USDC, USDC_TYPE)], lookups, { objects: [pool] }), 'danger')).toEqual([])
      // A sweep to one address is one, whatever is paid for it.
      expect(codes(await run([flow(SENDER, 350n * USDC, USDC_TYPE)], lookups, { objects: nfts(SWEEP_AT, by(STRANGER)) }), 'danger')).toEqual(['asset_sweep'])
    })

    it('does not count a coin that the app took out of the sender\'s own container', async () => {
      const bag = change(`${TWO}::bag::Bag`, by(SENDER), by(SENDER), { address: BOX })
      for (const after of [null, inside(BOX)]) {
        const held = change(field(`${TWO}::balance::Balance<${USDC_TYPE}>`), inside(BOX), after)
        const out = await run([...moved(SUI_TYPE, 100n * SUI), flow(SENDER, 350n * USDC, USDC_TYPE)], { [USDC_TYPE]: record() }, { objects: [bag, held] })
        expect(codes(out, 'danger')).toEqual(['balance_drain'])
      }
    })

    describe('in USD', () => {
      const lookups = { [COIN]: record(), [USDC_TYPE]: record() }
      /** 500 USDC for 1,000 MOON. */
      const swap = (goplus: GoPlus = lookups, sold = 500n) => run([...moved(USDC_TYPE, sold * USDC), flow(SENDER, 1_000n * USDC, COIN)], goplus)
      const priced = async (usd: Record<string, number>, make = () => swap()) => {
        market = { usd: { sui: 3.5, [USDC_TYPE]: 1, ...usd }, urls: [] }
        const out = await make()
        expect(market.urls.length).toBeLessThanOrEqual(2)
        market = null
        return out
      }

      it('keeps a fair swap as it is, and adds what it is worth', async () => {
        const { valueUsd, ...fair } = await priced({ [COIN]: 0.498 })
        expect(valueUsd).toMatchObject({ out: 500, in: 498, returnedPercent: 99.6, lopsided: false })
        expect(settled(fair)).toEqual(settled(await swap()))
        const sold = () => run([...moved(SUI_TYPE, 100n * SUI), flow(SENDER, 350n * USDC, USDC_TYPE)], lookups)
        const before = await sold()
        const after = await priced({}, sold)
        expect(after.valueUsd).toMatchObject({ out: 350, in: 350, lopsided: false })
        expect([after.verdict, after.score, codes(after)]).toEqual([before.verdict, before.score, codes(before)])
        // The text no longer says that there is no price.
        expect(JSON.stringify(before)).toContain('Custos has no price')
        expect(JSON.stringify(after)).not.toContain('Custos has no price')
      })

      it.each([['worth far less', { [COIN]: 0.001 }, 'about $1.00 comes back'], ['that CoinGecko does not list', {}, 'not listed on CoinGecko, so it counts as nothing']])('calls a swap of the whole balance for a coin %s a drain', async (_name, usd, text) => {
        expect((await swap()).verdict).toBe('warn')
        const out = await priced(usd)
        expect(out).toMatchObject({ verdict: 'danger', complete: false, valueUsd: { lopsided: true } })
        expect(codes(out, 'danger')).toEqual(['balance_drain'])
        expect(out.reasons.find((reason) => reason.code === 'balance_drain')?.explanation).toContain(text)
      })

      it('warns about a lopsided swap of a small part of the balance', async () => {
        const part = () => swap(lookups, 50n)
        expect(codes(await part(), 'warn')).toEqual(['sui_unknown_package'])
        const out = await priced({ [COIN]: 0.001 }, part)
        expect(out.verdict).toBe('warn')
        expect(codes(out, 'warn')).toContain('value_mismatch')
        // Under 10 USD the ratio says nothing.
        const small = await priced({ [COIN]: 0.0001 }, () => swap(lookups, 9n))
        expect(small.valueUsd?.lopsided).toBe(false)
        expect(codes(small)).not.toContain('value_mismatch')
      })

      it.each(NO_PRICES)('changes nothing on %s', async (_name, world) => {
        const before = await swap()
        for (const usd of [0.5, 0.0001]) {
          market = { usd: { [USDC_TYPE]: 1, [COIN]: usd }, urls: [], ...world() }
          const out = await swap()
          expect(market.urls.length).toBeGreaterThan(0)
          expect(out).not.toHaveProperty('valueUsd')
          expect(settled(out)).toEqual(settled(before))
          market = null
        }
      })

      it('changes nothing when a coin that leaves has no price', async () => {
        const make = () => run([...moved(DEEP, 900n * USDC), flow(SENDER, 1_000n * USDC, COIN)], { ...trusted, ...lookups })
        const before = await make()
        expect(settled(await priced({ [COIN]: 0.0001 }, make))).toEqual(settled(before))
      })

      it('changes nothing when the decimals of a coin are not known', async () => {
        const make = () => swap({ ...lookups, [COIN]: 'down' })
        const before = await make()
        expect(before.verdict).toBe('warn')
        expect(settled(await priced({ [COIN]: 0.0001 }, make))).toEqual(settled(before))
      })

      it('does not call a coin untrusted when GoPlus could not be asked about it', async () => {
        const down = () => swap({ ...lookups, [COIN]: 'down' })
        const before = await down()
        expect(before.verdict).toBe('warn')
        expect(settled(await priced({}, down))).toEqual(settled(before))
        // GoPlus answered and has no record: that is not an outage.
        expect((await priced({}, () => swap({ ...lookups, [COIN]: 'none' }))).valueUsd).toMatchObject({ lopsided: true })
      })

      it('never lowers a drain because prices call the return fair', async () => {
        const forSui = () => run([...moved(USDC_TYPE, 500n * USDC), flow(SENDER, 143n * SUI)], lookups)
        const direct = () => run([...moved(USDC_TYPE, 500n * USDC, STRANGER), flow(SENDER, 1_000n * USDC, COIN)], lookups)
        const both = () => run([...moved(USDC_TYPE, 500n * USDC), ...moved(SUI_TYPE, 100n * SUI), flow(SENDER, 1_000n * USDC, COIN)], lookups)
        for (const make of [forSui, direct, both]) {
          expect((await make()).verdict).toBe('danger')
          const out = await priced({ [COIN]: 5 }, make)
          expect(out.valueUsd?.lopsided).toBe(false)
          expect(out.verdict).toBe('danger')
          expect(codes(out, 'danger')).toContain('balance_drain')
        }
      })

      it('does not ask for prices for a plain transfer', async () => {
        market = { usd: { sui: 3.5 }, urls: [] }
        expect(await run(moved(SUI_TYPE, 100n * SUI, STRANGER))).not.toHaveProperty('valueUsd')
        expect(market.urls).toEqual([])
      })
    })
  })

  describe('sweeps', () => {
    it('sees one that is split over a few addresses, and not gifts to many', async () => {
      const others = [STRANGER, pad('0xbad2'), pad('0xbad3'), pad('0xbad4'), pad('0xbad5'), pad('0xbad6')]
      install({ objects: [...nfts(4, by(STRANGER)), ...nfts(4, by(others[1] as string))] })
      const out = await check(app)
      expect(codes(out, 'danger')).toEqual(['asset_sweep'])
      expect(out.summary).toContain('to only 2 other places')
      install({ objects: others.flatMap((address) => nfts(1, by(address))) })
      expect(codes(await check(app), 'danger')).toEqual([])
    })

    it('sees one that an app puts in an object of its own for someone else', async () => {
      const box = (after: Owner) => change(`${APP}::vault::Box`, null, after)
      install({ objects: [...nfts(SWEEP_AT, null), box(by(STRANGER))] })
      expect(codes(await check(app), 'danger')).toEqual(['asset_sweep'])
      // Out of the sender's kiosk, with the KioskOwnerCap passed to the app.
      const kiosk = [change(`${TWO}::kiosk::Kiosk`, SHARED, SHARED, { address: BOX }), change(`${TWO}::kiosk::KioskOwnerCap`, by(SENDER), by(SENDER))]
      const links = Array.from({ length: SWEEP_AT }, () => change(field(`${TWO}::object::ID`, `${TWO}::dynamic_object_field::Wrapper<${TWO}::kiosk::Item>`), inside(BOX), null, { idDeleted: true }))
      install({ objects: [...kiosk, ...links, ...links.map((link) => change(NFT, inside(link.address), null)), box(by(STRANGER))] })
      expect(codes(await check(app), 'danger')).toEqual(['asset_sweep'])
      // A deposit, with a receipt for the sender, is not one.
      install({ objects: [...nfts(SWEEP_AT, null), box(by(SENDER))] })
      const stored = await check(app)
      expect(stored.verdict).toBe('warn')
      expect(codes(stored, 'warn')).toContain('object_outflow')
    })
  })

  describe('control objects', () => {
    it('calls a TreasuryCap or a DenyCap that an app uses up danger, not destroyed', async () => {
      for (const cap of [TREASURY, `${TWO}::coin::DenyCap<${COIN}>`]) {
        install({ objects: [change(cap, by(SENDER), null, { idDeleted: true })] })
        const out = await check(app)
        expect(out).toMatchObject({ verdict: 'danger', complete: false })
        expect(codes(out, 'danger'), cap).toEqual(['authority_transfer'])
        expect(JSON.stringify(out)).not.toContain('destroyed for good')
      }
      // With framework calls only there is nobody who could keep it.
      install({ objects: [change(TREASURY, by(SENDER), null, { idDeleted: true })] })
      const burned = await check(body([shared('0x20'), owned('0x21')], [move('0x2::coin_registry::make_supply_fixed', [COIN], [input(0), input(1)])]))
      expect(burned.verdict).toBe('warn')
      expect(burned.summary).toContain('destroyed for good')
    })

    it('sees one that goes from a container or a kiosk into an app, which the node does not list', async () => {
      const bag = change(`${TWO}::bag::Bag`, by(SENDER), by(SENDER), { address: BOX })
      const gone = change(field(UPGRADE_CAP), inside(BOX), null, { idDeleted: true })
      const takeOut = move('0x2::bag::remove', ['u64', UPGRADE_CAP], [input(0), input(1)])
      const withApp = (...commands: Bytes[]) => body([owned(BOX), pure(le(0n, 8))], [...commands, move(`${APP}::vault::lock`, [], [result(0)])])
      // Taken out by a command, by the app itself, and with the Bag not listed.
      for (const [objects, payload] of [[[bag, gone], withApp(takeOut)], [[bag, gone], app], [[], withApp(takeOut)]] as const) {
        install({ objects: [...objects] })
        const out = await check(payload)
        expect(out).toMatchObject({ verdict: 'danger', complete: false })
        expect(codes(out, 'danger')).toEqual(['authority_transfer'])
      }
      // It comes to the wallet, or goes into another Bag of the sender.
      const other = change(`${TWO}::bag::Bag`, null, by(SENDER), { address: pad('0xb0c6') })
      for (const objects of [[bag, gone, change(UPGRADE_CAP, null, by(SENDER), { idCreated: false })], [bag, gone, other, change(field(UPGRADE_CAP), null, inside(pad('0xb0c6')))]]) {
        install({ objects })
        expect(codes(await check(withApp(takeOut)), 'danger')).toEqual([])
      }
      // One of two that comes back does not stand for both.
      install({ objects: [bag, gone, { ...gone, address: pad('0x7777') }, change(UPGRADE_CAP, null, by(SENDER), { idCreated: false })] })
      expect(codes(await check(withApp(takeOut, takeOut)), 'danger')).toEqual(['authority_transfer'])
    })

    it('sees an UpgradeCap made here that an app keeps, and one in an app\'s wrapper', async () => {
      install({ objects: [] })
      expect(codes(await check(body([], [publish(), move(`${APP}::vault::lock`, [], [result(0)])])), 'danger')).toEqual(['authority_transfer'])
      install({ objects: [change(UPGRADE_CAP, null, by(SENDER))] })
      expect(codes(await check(body([], [publish(), move(`${APP}::m::f`)])), 'danger')).toEqual([])
      const wrapper = `${APP}::vault::Box<${UPGRADE_CAP}>`
      install({ objects: [change(wrapper, by(SENDER), by(STRANGER))] })
      expect(codes(await check(sendObject(STRANGER, '0x11')), 'danger')).toEqual(['authority_transfer'])
      install({ objects: [change(wrapper, by(SENDER), null, { idDeleted: true })] })
      expect(codes(await check(app), 'danger')).toEqual(['authority_transfer'])
      install({ objects: [change(wrapper, by(SENDER), null, { idDeleted: true }), change(UPGRADE_CAP, null, by(SENDER), { idCreated: false })] })
      expect(codes(await check(app), 'danger')).toEqual([])
    })

    it('reads a handover from the commands when the simulation fails or is down', async () => {
      const inputs = [owned('0x11'), pure(hex(STRANGER)), pure(hex(SENDER)), pure(le(0n, 8))]
      const payloads = (to: Bytes) => [
        body(inputs, [move('0x2::transfer::public_transfer', [UPGRADE_CAP], [input(0), to])]),
        body(inputs, [publish(), transfer([result(0)], to)]),
        body(inputs, [move('0x2::bag::remove', ['u64', TREASURY], [input(0), input(3)]), transfer([result(0)], to)]),
      ]
      for (const node of [{ down: true }, { status: 'FAILURE', error: 'x' }] as Node[]) {
        for (const [i, payload] of payloads(input(1)).entries()) {
          resetSuiRpcCache()
          install(node)
          const out = await check(payload)
          expect(out, `case ${i}`).toMatchObject({ verdict: 'danger', complete: false })
          expect(codes(out, 'danger')).toEqual(['authority_transfer'])
        }
        for (const payload of payloads(input(2))) {
          resetSuiRpcCache()
          expect(codes(await check(payload), 'danger')).toEqual([])
        }
      }
    })

    it('adds up allowances, and what is sent away next to them', async () => {
      const balances = { [SUI_TYPE]: 100n * SUI }
      install({ balances })
      const two = await check(allow([SUI_TYPE, 50n * SUI], [SUI_TYPE, 45n * SUI]))
      expect(two.simulation.approvals.map((item) => item.unlimited)).toEqual([true, true])
      expect(codes(two, 'danger')).toEqual(['unlimited_approval'])
      expect(codes(await check(allow([SUI_TYPE, 100n * SUI - 1n])), 'danger')).toEqual(['unlimited_approval'])
      expect(codes(await check(allow([SUI_TYPE, 40n * SUI], [SUI_TYPE, 40n * SUI])), 'danger')).toEqual([])
      install({ balances, balanceChanges: [flow(SENDER, -80n * SUI - GAS), flow(STRANGER, 80n * SUI)] })
      expect(codes(await check(allow([SUI_TYPE, 20n * SUI])), 'danger')).toEqual(['unlimited_approval'])
    })

    it('says that an app mints or lists with a capability it was lent', async () => {
      install({ objects: [change(TREASURY, by(SENDER), by(SENDER))], balanceChanges: [flow(SENDER, -GAS), flow(STRANGER, 5_000_000n, COIN)] }, { [COIN]: record() })
      expect(codes(await check(app), 'warn')).toContain('sui_mint')
      const listing = change(field('u64', `${TWO}::kiosk::Listing`), null, inside(BOX))
      const kiosk = change(`${TWO}::kiosk::Kiosk`, SHARED, SHARED, { address: BOX })
      install({ objects: [kiosk, change(`${TWO}::kiosk::KioskOwnerCap`, by(SENDER), by(SENDER)), listing] })
      const listed = await check(app)
      expect(codes(listed, 'warn')).toContain('sui_kiosk_listing')
      expect(listed.summary).toContain('cannot see for how much')
      // Someone else's kiosk is not the sender's business.
      install({ objects: [kiosk, listing] })
      expect(codes(await check(app))).not.toContain('sui_kiosk_listing')
    })
  })

  describe('partial simulations', () => {
    const cap = change(UPGRADE_CAP, by(SENDER), by(STRANGER))
    const filler = (count: number) => nfts(count, by(SENDER))

    it('reads the pages after the first, so padding hides nothing', async () => {
      install({ objects: filler(3), pages: [filler(3), [cap]] })
      const out = await check(app)
      expect(codes(out, 'danger')).toEqual(['authority_transfer'])
      expect(out.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).not.toContain('full mainnet simulation')
      expect(queries.filter((item) => item.variables.c !== undefined).map((item) => item.variables.c)).toEqual(['0', '1'])
    })

    it('keeps what it has when a page fails or there are too many, and says that some is missing', async () => {
      for (const node of [{ objects: [cap], more: true }, { objects: [cap], pages: Array.from({ length: 9 }, () => filler(1)) }] as Node[]) {
        install(node)
        const out = await check(app)
        expect(codes(out, 'danger')).toEqual(['authority_transfer'])
        expect(out.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('full mainnet simulation')
      }
      install({ more: true })
      expect(codes(await check(body([owned('0x11'), pure(hex(STRANGER))], [move('0x2::transfer::public_transfer', [UPGRADE_CAP], [input(0), input(1)])])), 'danger')).toEqual(['authority_transfer'])
    })

    it('does not let an object it cannot read hide a drain', async () => {
      const drain = { balanceChanges: [flow(SENDER, -GAS), ...moved(USDC_TYPE, 500n * USDC, STRANGER)], balances: { [USDC_TYPE]: 500n * USDC } }
      const at = ['simulateTransaction', 'effects', 'objectChanges', 'nodes', 0, 'outputState', 'asMoveObject', 'contents', 'extract']
      const cases: Node[] = [
        { objects: [{ address: '0x1', inputState: { owner: { __typename: 'NewOwnerKind' } }, outputState: null }] },
        { objects: [null] },
        { nestedErrors: [{ message: 'type is too big', path: at, extensions: { code: 'BAD_USER_INPUT' } }] },
      ]
      for (const [i, node] of cases.entries()) {
        install({ ...drain, ...node })
        const kv = new Kv()
        const out = await check(app, env(kv))
        expect(out, `case ${i}`).toMatchObject({ verdict: 'danger', complete: false, simulation: { success: true } })
        expect(codes(out, 'danger')).toEqual(['balance_drain'])
        expect([...kv.store.keys()].some((key) => key.startsWith('check:sui:'))).toBe(false)
        install(node)
        expect(await check(app)).toMatchObject({ verdict: 'warn', complete: false })
      }
      // An error about the balance changes themselves is no result at all, and not a refusal by the network.
      install({ ...drain, nestedErrors: [{ message: 'no', path: ['simulateTransaction', 'effects', 'balanceChangesJson'], extensions: { code: 'BAD_USER_INPUT' } }] })
      expect(await check(app)).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'unavailable' } })
      // A control object whose new owner cannot be read is not the sender's any more.
      install({ objects: [{ ...cap, outputState: { ...state(UPGRADE_CAP, by(STRANGER)), owner: { __typename: 'NewOwnerKind' } } }] })
      expect(codes(await check(app), 'danger')).toEqual(['authority_transfer'])
    })
  })

  it('warns about what an issuer or a validator does, by name', async () => {
    const cases: [target: string, types: string[], code: string, words: string][] = [
      ['0x2::coin_regulation::permanently_freeze_address', [COIN], 'sui_issuer_action', 'cannot be undone'],
      ['0x2::coin_regulation::enable_global_pause', [COIN], 'sui_issuer_action', 'for everyone who holds it'],
      ['0x2::coin::deny_list_v2_enable_global_pause', [COIN], 'sui_issuer_action', 'for everyone who holds it'],
      ['0x2::coin::deny_list_v2_add', [COIN], 'sui_issuer_action', 'freezes an address'],
      ['0x3::sui_system::request_remove_validator', [], 'sui_validator_action', 'cannot be undone'],
      ['0x3::sui_system::update_validator_next_epoch_protocol_pubkey', [], 'sui_validator_action', 'changes the keys'],
    ]
    for (const [target, types, code, words] of cases) {
      install({}, { [COIN]: record() })
      const out = await check(body([], [move(target, types)]))
      expect(out, target).toMatchObject({ verdict: 'warn', complete: true })
      expect(codes(out)).toEqual([code])
      expect(out.reasons[0]?.message).toContain(target.replace(/^0x\w+::/, ''))
      expect(out.summary).toContain(words)
    }
    // Anyone can stake, and an app's function of the same name is not the framework's.
    install()
    for (const target of ['0x3::sui_system::request_add_stake', `${APP}::sui_system::request_remove_validator`]) expect(codes(await check(body([], [move(target)])))).not.toContain('sui_validator_action')
  })

  it('keeps the warning in the summary, and first in the list, whatever the names are', async () => {
    const long = 'a'.repeat(128)
    const type = `${pad('0xc0de')}::${long}::${long}AdminCap`.slice(0, 66 + 2 + 128 + 2) + `${'b'.repeat(120)}Cap`
    install({
      objects: [change(UPGRADE_CAP, by(SENDER), by(STRANGER)), change(type, by(SENDER), by(STRANGER)), ...Array.from({ length: 4 }, (_, i) => change(`${pad('0xf7')}::${long}::${long.slice(1)}${i}`, by(SENDER), by(STRANGER)))],
      balanceChanges: [flow(SENDER, -SUI - GAS), flow(SENDER, -5n, longCoin(6_000))], balances: { [SUI_TYPE]: 100n * SUI },
    })
    const out = await check(body([], Array.from({ length: 6 }, (_, i) => move(`${APP}::${long}::${long.slice(1)}${i}`))))
    expect(out.verdict).toBe('danger')
    expect(out.summary).toMatch(/^Danger: do not sign this\. This can hand over control/)
    expect(out.summary).toContain('this result is incomplete')
    expect(out.summary.length).toBeLessThanOrEqual(700)
    const severities = out.reasons.map((reason) => reason.severity)
    expect(severities).toEqual([...severities].sort((a, b) => ['danger', 'warn', 'info'].indexOf(a) - ['danger', 'warn', 'info'].indexOf(b)))
    for (const reason of out.reasons) expect(Math.max(reason.message.length, reason.explanation.length)).toBeLessThanOrEqual(900)
  })
})

describe('Sui minting, gas and recipients', () => {
  it('explains coins minted to another address', async () => {
    const mint = body([owned('0x11'), pure(le(5_000_000n, 8)), pure(hex(STRANGER))], [move('0x2::coin::mint_and_transfer', [COIN], [input(0), input(1), input(2)])])
    install({ balanceChanges: [flow(SENDER, -GAS), flow(STRANGER, 5_000_000n, COIN)] }, { [COIN]: record() })
    const out = await check(mint)
    expect(out).toMatchObject({ verdict: 'warn', complete: false, simulation: { assetChanges: [{ asset: COIN, from: 'unknown', to: STRANGER, amount: '5000000' }] } })
    expect(codes(out, 'warn')).toEqual(['sui_mint'])
    expect(out.summary).toContain('mints 5 MOON')
    expect(out.summary).not.toContain('does not move anything')
    // To the sender it is not a gift.
    install({ balanceChanges: [flow(SENDER, -GAS), flow(SENDER, 5_000_000n, COIN)] }, { [COIN]: record() })
    expect(codes(await check(mint))).not.toContain('sui_mint')
    // Sent out of the wallet without a mint, it is a transfer only.
    install({ balanceChanges: [flow(SENDER, -GAS), flow(SENDER, -5n, COIN), flow(STRANGER, 5n, COIN)], balances: { [COIN]: 1000n } }, { [COIN]: record() })
    expect(codes(await check(mint))).not.toContain('sui_mint')
  })

  it('warns about a fee or a gas budget that is a large part of the SUI balance', async () => {
    const run = (budget: bigint, computation: bigint, balance: bigint | undefined, gasOwner = SENDER) => {
      install({ computation, balanceChanges: [flow(gasOwner, -computation - 1_000_000n)], balances: balance === undefined ? {} : { [SUI_TYPE]: balance } })
      return check(body([], [], { budget, gasOwner }))
    }
    const fee = await run(400n * SUI, 396n * SUI, 400n * SUI)
    expect(fee).toMatchObject({ verdict: 'warn', complete: true })
    expect(codes(fee)).toEqual(['sui_high_gas'])
    expect(fee.summary).toContain('pays a network fee of 396.001 SUI')
    const budget = await run(60n * SUI, 1_000_000n, 100n * SUI)
    expect(codes(budget, 'warn')).toEqual(['sui_high_gas'])
    expect(budget.summary).toContain('allows a network fee of up to 60 SUI')
    // A small share, dust, or a fee the sponsor pays says nothing.
    expect(await run(SUI, 1_000_000n, 100n * SUI)).toMatchObject({ verdict: 'safe', complete: true })
    expect(await run(50_000_000n, 1_000_000n, 60_000_000n)).toMatchObject({ verdict: 'safe', complete: true })
    expect(await run(60n * SUI, 1_000_000n, 100n * SUI, SPONSOR)).toMatchObject({ verdict: 'safe', complete: true })
    // A large one that cannot be compared with the balance is a gap.
    expect(await run(SUI, 1_000_000n, undefined)).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('knows that tx_context::sender is the sender, and that any other computed recipient is not known', async () => {
    const to = (target: string) => body([owned('0x11')], [move(target), transfer([input(0)], result(0))])
    install({ objects: [change(NFT, by(SENDER), by(SENDER))] })
    expect(await check(to('0x2::tx_context::sender'))).toMatchObject({ verdict: 'safe', complete: true })
    expect(await check(to('0x2::tx_context::sponsor'))).toMatchObject({ verdict: 'warn', complete: false })
    expect(await check(to(`${APP}::tx_context::sender`))).toMatchObject({ verdict: 'warn', complete: false })
  })
})

describe('Sui packages', () => {
  it('is incomplete for a package outside the framework, without accusing it', async () => {
    install()
    const out = await check(body([], [move(`${APP}::game::play`)]))
    expect(out).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [APP] } })
    expect(codes(out)).toEqual(['sui_unknown_package', 'token_data_unavailable'])
    expect(codes(out, 'warn')).toEqual([])
  })

  it('warns when an unknown package runs while funds leave', async () => {
    install({ balanceChanges: [flow(SENDER, -SUI - GAS)], balances: { [SUI_TYPE]: 100n * SUI } })
    expect(codes(await check(body([], [move(`${APP}::pool::swap`)])), 'warn')).toEqual(['sui_unknown_package'])
  })

  it('does not take the native bridge or DeepBook for a known package', async () => {
    install()
    for (const id of ['0xb', '0xdee9', '0x5']) expect((await check(body([], [move(`${id}::m::f`)]))).complete, id).toBe(false)
  })
})

describe('Sui caching and limits', () => {
  it('serves a repeat from the cache and honours the shared rate limit', async () => {
    install()
    const on = env()
    await check(sendSui(SENDER), on)
    const before = queries.length
    await check(sendSui(SENDER), on)
    expect(queries).toHaveLength(before)
    const limited = env(undefined, { CHECK_LIMIT: { async limit() { return { success: false } } } })
    expect((await handle(post(sendSui(SENDER)), limited)).status).toBe(429)
  })
})

describe('EVM-only endpoints', () => {
  it('refuse Sui with a plain 400', async () => {
    install()
    const get = (path: string) => new Request(`https://custos.test${path}`)
    const requests = [
      get(`/token/sui/${TWO}`),
      get(`/reputation/sui/${SENDER}`),
      get(`/report/${SENDER}?chainId=sui`),
      post({ chain: 'sui' }, '/log-check'),
    ]
    for (const request of requests) {
      const response = await handle(request, env())
      expect(response.status, request.url).toBe(400)
      expect(await errorOf(response), request.url).toContain('not supported on Sui yet')
    }
    expect(queries).toEqual([])
  })
})

describe('Sui telemetry', () => {
  it('counts beside the other chains and loads older counters as zero', async () => {
    const kv = new Kv()
    kv.store.set(counterKey(0), JSON.stringify({ total: 2, verdicts: { safe: 2, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0, solana: 1, starknet: 0 } }))
    expect((await readUsage(kv))?.chains).toMatchObject({ 56: 1, solana: 1, sui: 0 })
    await recordCheck(kv, { chainId: 'sui', from: `sui:${SENDER}` }, 'warn')
    expect(await readUsage(kv)).toMatchObject({ totalChecks: 3, uniqueAgents: 1, chains: { sui: 1, solana: 1 } })
    expect(() => normalizeChains({ 56: 0, 97: 0, 8453: 0, sui: -1 })).toThrow()
  })

  it('counts a /check call without storing the sender', async () => {
    install()
    const kv = new Kv()
    const jobs: Promise<unknown>[] = []
    await handle(post(sendSui(SENDER)), env(kv), { waitUntil: (job) => { jobs.push(job) } })
    await Promise.all(jobs)
    expect((await readUsage(kv))?.chains.sui).toBe(1)
    for (const [key, value] of kv.store) if (key.startsWith('stats:')) expect(value).not.toContain('a11ce')
  })
})

describe('hosted MCP, Sui', () => {
  async function rpc(method: string, params: unknown) {
    const response = await handle(post({ jsonrpc: '2.0', id: 1, method, params }, '/mcp'), env())
    return ((await response.json()) as { result: any }).result
  }

  it('lists the Sui shape beside the others', async () => {
    const { tools } = await rpc('tools/list', {})
    const tool = tools.find((item: { name: string }) => item.name === 'custos_check')
    expect(tool.inputSchema.properties.chain.enum).toContain('sui')
    expect(Object.keys(tool.inputSchema.properties)).toEqual(expect.arrayContaining(['chainId', 'transaction', 'signer', 'sender', 'account', 'calls']))
    expect(tool.inputSchema.properties.transaction.maxLength).toBe(MAX_SUI_TX_BASE64)
    expect(tool.description).toContain('Sui mainnet')
  })

  it('checks a Sui transaction and returns only the declared fields', async () => {
    install({ objects: [change(`${TWO}::package::UpgradeCap`, by(SENDER), by(STRANGER))] })
    const out = await rpc('tools/call', { name: 'custos_check', arguments: sendObject(STRANGER, '0x11') })
    expect(out.structuredContent).toMatchObject({ verdict: 'danger', complete: false })
    expect(Object.keys(out.structuredContent).sort()).toEqual(['complete', 'explanation', 'providers', 'reasons', 'summary', 'verdict'])
  })

  it('refuses a mixed Sui call and Sui on the EVM-only tools', async () => {
    install()
    expect((await rpc('tools/call', { name: 'custos_check', arguments: { ...sendSui(STRANGER), from: SENDER } })).isError).toBe(true)
    for (const [name, args] of [
      ['custos_report', { address: SENDER, chainId: 'sui' }],
      ['custos_get_reputation', { address: SENDER, chainId: 'sui' }],
      ['custos_log_check', { chain: 'sui' }],
    ] as const) {
      const out = await rpc('tools/call', { name, arguments: args })
      expect(out.isError, name).toBe(true)
      expect(out.content[0].text, name).toContain('not supported on Sui yet')
    }
  })
})
