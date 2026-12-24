import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ETH_USDC } from '../src/chains'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import type { AppEnv, CheckResponse } from '../src/types'
import { answerPrices, isCoinGecko, NO_PRICES, settled, type CoinGecko } from './coingecko'

/** The USD comparison in POST /check for EVM chains and in hosted MCP. Everything runs in memory: no network. */

const USER = '0x5555555555555555555555555555555555550001'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const APP = '0xcccccccccccccccccccccccccccccccccccc0003'
const POOL = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const V2_ROUTER = '0x7a250d5630b4cf539739df2c5dacb4c659f2488d'
const UNIVERSAL_ROUTER = '0x66a9893cc07d91d95644aedd05d03f95e1dba8af'
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
const ARC_USDC = '0x3600000000000000000000000000000000000000'
const WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
const NATIVE = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const ETH = 10n ** 18n
const CHAINS: Record<string, number> = { 'https://eth.test': 1, 'https://bsctest.test': 97, 'https://arc.test': 5042 }
const TRACE = 'https://trace.test'

const word = (value: string | bigint): string => BigInt(value).toString(16).padStart(64, '0')
const log = (asset: string, from: string, to: string, amount: bigint) => ({ address: asset, topics: [TRANSFER, `0x${word(from)}`, `0x${word(to)}`], data: `0x${word(amount)}` })
const nft = (from: string, to: string) => ({ address: TOKEN, topics: [TRANSFER, `0x${word(from)}`, `0x${word(to)}`, `0x${word(7n)}`], data: '0x' })

interface World {
  logs?: unknown[]
  reverted?: boolean
  /** eth_simulateV1 is not there, so the check falls back to eth_call. */
  callOnly?: boolean
  /** debug_traceCall answer. */
  trace?: unknown
  /** decimals() of TOKEN. Null: the call fails. */
  decimals?: bigint | null
}
let market: CoinGecko | null = null
let decimalReads = 0
const original = globalThis.fetch

function install(world: World): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (market && isCoinGecko(url)) return answerPrices(market, url)
    const chainId = url === TRACE ? 1 : CHAINS[url]
    if (chainId !== undefined) {
      const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
      if (method === 'eth_chainId') return ok(`0x${chainId.toString(16)}`)
      if (method === 'eth_getCode') return ok('0x6001')
      if (method === 'debug_traceCall' && world.trace) return ok(world.trace)
      if (method === 'eth_simulateV1' && !world.callOnly) return ok([{ calls: [{ status: world.reverted ? '0x0' : '0x1', returnData: '0x', logs: world.logs ?? [] }] }])
      if (method === 'eth_estimateGas') return ok('0x5208')
      if (method === 'eth_call') {
        const { data } = params[0] as { data: string }
        if (data === '0x313ce567') {
          decimalReads++
          return world.decimals === null ? new Response('down', { status: 500 }) : ok(`0x${word(world.decimals ?? 18n)}`)
        }
        return ok(`0x${'0'.repeat(64 * 6)}`)
      }
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no' } })
    }
    if (url.includes('/address_security/')) return Response.json({ code: 1, result: { phishing_activities: '0', honeypot_related_address: '0' } })
    if (url.includes('/token_security/')) return Response.json({ code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' }, [ETH_USDC]: { is_honeypot: '0', cannot_sell_all: '0' } } })
    if (url.includes('scamsniffer')) return Response.json([])
    if (url.includes('honeypot.is')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    throw new Error(`unexpected fetch ${url}`)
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
  return { CACHE: kv, CHECK_LIMIT: limiter, MCP_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'm', RPC_URL_1: 'https://eth.test', RPC_URL_97: 'https://bsctest.test', RPC_URL_5042: 'https://arc.test', ...extra }
}

/** swapExactETHForTokens on the Uniswap V2 router. */
const v2 = (to = USER, router = V2_ROUTER) => ({
  chainId: 1, from: USER, to: router, value: ETH.toString(),
  data: `0x7ff36ab5${word(0n)}${word(128n)}${word(to)}${word(9_999_999_999n)}${word(2n)}${word(WETH)}${word(TOKEN)}`,
})
/** swapExactTokensForETH on the Uniswap V2 router. */
const sale = () => ({
  chainId: 1, from: USER, to: V2_ROUTER, value: '0',
  data: `0x18cbafe5${word(ETH)}${word(0n)}${word(160n)}${word(USER)}${word(9_999_999_999n)}${word(2n)}${word(TOKEN)}${word(WETH)}`,
})
const callTo = (to: string, extra: Record<string, unknown> = {}) => ({ chainId: 1, from: USER, to, value: ETH.toString(), data: '0xdeadbeef', ...extra })
/** 1 ETH goes to the pool and `amount` of `asset` comes back. */
const swapLogs = (amount = 1_000n * ETH, asset = TOKEN) => [log(NATIVE, USER, POOL, ETH), log(asset, POOL, USER, amount)]

async function check(body: object, e = env()): Promise<CheckResponse> {
  const response = await handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), e)
  expect(response.status).toBe(200)
  const result = (await response.json()) as CheckResponse
  const copy = [result.summary, result.explanation, ...result.reasons.flatMap((reason) => [reason.message, reason.explanation])].join('\n')
  expect(copy).not.toMatch(/[–—]| - /)
  expect(copy).not.toMatch(/custos (?:has )?block(?:s|ed)/i)
  return result
}
const priced = async (usd: Record<string, number>, body: object, e = env()) => {
  market = { usd: { ethereum: 3000, 'usd-coin': 1, ...usd }, urls: [] }
  const result = await check(body, e)
  const { urls } = market
  expect(urls.length).toBeLessThanOrEqual(2)
  market = null
  return { result, urls }
}
const find = (result: CheckResponse, code = 'value_mismatch') => result.reasons.find((reason) => reason.code === code)
const others = (result: CheckResponse) => result.reasons.filter((reason) => reason.code !== 'value_mismatch')

beforeEach(() => {
  market = null
  decimalReads = 0
  clearGoPlusRateLimitForTests()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
  clearGoPlusRateLimitForTests()
})

describe('EVM swaps in USD', () => {
  it('keeps a fair swap as it is, and adds what it is worth', async () => {
    install({ logs: swapLogs() })
    const before = await check(v2())
    expect(before).not.toHaveProperty('valueUsd')
    const { valueUsd, ...fair } = (await priced({ [TOKEN]: 2.985 }, v2())).result
    expect(valueUsd).toMatchObject({ out: 3000, in: 2985, returnedPercent: 99.5, lopsided: false, source: 'CoinGecko' })
    expect(valueUsd?.assets.map(({ asset, direction, amount }) => [asset, direction, amount])).toEqual([['ETH', 'out', ETH.toString()], [TOKEN, 'in', (1_000n * ETH).toString()]])
    expect(settled(fair)).toEqual(settled(before))
  })

  it('raises a rigged swap to danger when both sides have a price, to the sender or through a listed router', async () => {
    install({ logs: swapLogs() })
    for (const body of [v2(), v2(USER, APP), callTo(UNIVERSAL_ROUTER)]) {
      const before = await check(body)
      expect(before.verdict).not.toBe('danger')
      const { result } = await priced({ [TOKEN]: 0.01 }, body)
      expect(result.verdict).toBe('danger')
      expect(result.valueUsd).toMatchObject({ out: 3000, in: 10, returnedPercent: 0.3, lopsided: true })
      expect(find(result)).toMatchObject({ severity: 'danger', message: expect.stringContaining('about $3,000.00 leaves the wallet and about $10.00 comes back') })
      expect(find(result)?.explanation).toContain('rigged pool')
      expect(others(result)).toEqual(before.reasons)
    }
  })

  it('counts a token without a price as nothing, and only warns, because every new token looks like that', async () => {
    install({ logs: swapLogs() })
    const before = await check(v2())
    const { result } = await priced({}, v2())
    expect(result.valueUsd).toMatchObject({ in: 0, lopsided: true, assets: [{}, { asset: TOKEN, priceUsd: null, valueUsd: 0, priceUpdatedAt: null }] })
    expect(find(result)).toMatchObject({ severity: 'warn', explanation: expect.stringContaining('One asset you get is not listed on CoinGecko') })
    expect(result.verdict).toBe('warn')
    expect(others(result)).toEqual(before.reasons)
    // Its decimals do not matter then.
    expect(decimalReads).toBe(0)
  })

  it('only warns when it is not surely a swap for the sender', async () => {
    install({ logs: swapLogs() })
    for (const body of [callTo(APP), v2(POOL, APP), callTo(PERMIT2)]) expect(find((await priced({ [TOKEN]: 0.01 }, body)).result)?.severity).toBe('warn')
  })

  it('calls a swap that returns nothing to the sender it names danger', async () => {
    install({ logs: [log(NATIVE, USER, POOL, ETH), log(TOKEN, POOL, APP, ETH)] })
    const { result } = await priced({}, v2())
    expect(find(result)).toMatchObject({ severity: 'danger', message: expect.stringContaining('and nothing comes back') })
    // Without any token event the node may just not list them.
    install({ logs: [log(NATIVE, USER, POOL, ETH)] })
    const { result: silent, urls } = await priced({}, v2())
    expect(silent).not.toHaveProperty('valueUsd')
    expect(urls).toEqual([])
  })

  it('does not call an ordinary sale rigged when the node lists token events but no native transfers', async () => {
    const sold = [log(TOKEN, USER, POOL, 1_000n * ETH), log(WETH, POOL, V2_ROUTER, ETH)]
    // Also with a small reward in another token next to the payment nobody sees.
    for (const logs of [sold, [...sold, log(ETH_USDC, APP, USER, 1n)]]) {
      install({ logs })
      const before = await check(sale())
      const { result, urls } = await priced({ [TOKEN]: 3, [ETH_USDC]: 1 }, sale())
      expect(settled(result)).toEqual(settled(before))
      expect(urls).toEqual([])
    }
  })

  it('calls a sale that pays nothing danger when native transfers are listed, or in a trace', async () => {
    const sold = [log(TOKEN, USER, POOL, 1_000n * ETH), log(WETH, POOL, V2_ROUTER, ETH)]
    install({ logs: [...sold, log(NATIVE, V2_ROUTER, APP, ETH)] })
    const { result } = await priced({ [TOKEN]: 3 }, sale())
    expect(result.simulation.mode).toBe('simulate')
    expect(find(result)).toMatchObject({ severity: 'danger', message: expect.stringContaining('and nothing comes back') })
    install({ trace: { type: 'CALL', from: USER, to: V2_ROUTER, value: '0x0', logs: sold } })
    const traced = (await priced({ [TOKEN]: 3 }, sale(), env(new Kv(), { TRACE_RPC_URL_1: TRACE }))).result
    expect(traced.simulation.mode).toBe('trace')
    expect(find(traced)?.severity).toBe('danger')
    // A fair one is compared as before.
    install({ logs: [...sold, log(NATIVE, V2_ROUTER, USER, ETH)] })
    const fair = (await priced({ [TOKEN]: 3 }, sale())).result
    expect(fair.valueUsd).toMatchObject({ out: 3000, in: 3000, lopsided: false })
    expect(find(fair)).toBeUndefined()
  })

  it('says nothing about the ratio of a small swap', async () => {
    install({ logs: [log(NATIVE, USER, POOL, ETH / 1_000n), log(TOKEN, POOL, USER, ETH)] })
    const { result } = await priced({ [TOKEN]: 0.01 }, v2())
    expect(result.valueUsd).toMatchObject({ out: 3, lopsided: false })
    expect(find(result)).toBeUndefined()
  })

  it.each(NO_PRICES)('changes nothing on %s', async (_name, world) => {
    install({ logs: swapLogs() })
    const before = await check(v2())
    for (const usd of [3, 0.0001]) {
      market = { usd: { ethereum: 3000, [TOKEN]: usd }, urls: [], ...world() }
      const result = await check(v2())
      expect(market.urls.length).toBeGreaterThan(0)
      expect(result).not.toHaveProperty('valueUsd')
      expect(settled(result)).toEqual(settled(before))
      market = null
    }
  })

  it('changes nothing when what leaves has no price, or a listed token that comes back has none', async () => {
    const cases: [unknown[], Record<string, number>][] = [
      [[log(TOKEN, USER, POOL, 1_000n * ETH), log(NATIVE, POOL, USER, 1n)], {}],
      [[nft(USER, POOL), log(NATIVE, POOL, USER, 1n)], {}],
      [swapLogs(3_000_000_000n, '0xdac17f958d2ee523a2206206994597c13d831ec7'), {}],
    ]
    for (const [logs, usd] of cases) {
      install({ logs })
      const before = await check(callTo(APP))
      expect(settled((await priced(usd, callTo(APP))).result)).toEqual(settled(before))
    }
  })
})

describe('decimals of tokens Custos does not list', () => {
  it('reads them once and caches them', async () => {
    install({ logs: swapLogs(1_000n * 10n ** 6n), decimals: 6n })
    const kv = new Kv()
    expect((await priced({ [TOKEN]: 3 }, v2(), env(kv))).result.valueUsd).toMatchObject({ in: 3000 })
    expect((await priced({ [TOKEN]: 3 }, callTo(APP), env(kv))).result.valueUsd).toMatchObject({ in: 3000 })
    expect(decimalReads).toBe(1)
    expect(kv.store.get(`decimals:1:${TOKEN}`)).toBe('6')
  })

  it.each([['cannot be read', null], ['make no sense', 200n]])('changes nothing when they %s', async (_name, decimals) => {
    install({ logs: swapLogs(), decimals })
    const before = await check(v2())
    expect(settled((await priced({ [TOKEN]: 0.0001 }, v2())).result)).toEqual(settled(before))
  })
})

describe('EVM checks that are not compared', () => {
  it.each<[string, World, object]>([
    ['BSC testnet', { logs: swapLogs() }, callTo(APP, { chainId: 97 })],
    ['a reverted call', { logs: swapLogs(), reverted: true }, v2()],
    ['call mode, which shows no balance changes', { callOnly: true }, v2()],
    ['a plain payment', { logs: [log(NATIVE, USER, POOL, ETH)] }, callTo(POOL, { data: '0x' })],
    ['a claim', { logs: [log(TOKEN, POOL, USER, ETH)] }, callTo(APP, { value: '0' })],
    ['a smart account batch', { logs: swapLogs() }, callTo(USER)],
    ['a round trip', { logs: [log(NATIVE, USER, POOL, ETH), log(NATIVE, POOL, USER, ETH)] }, callTo(APP)],
    ['Arc USDC that is listed as the coin and as the token', { logs: [log(NATIVE, USER, POOL, ETH), log(ARC_USDC, USER, POOL, 10n ** 6n), log(TOKEN, POOL, USER, 1n)] }, callTo(APP, { chainId: 5042 })],
  ])('asks CoinGecko nothing for %s', async (_name, world, body) => {
    install(world)
    const { result, urls } = await priced({ [TOKEN]: 0.0001 }, body)
    expect(result).not.toHaveProperty('valueUsd')
    expect(find(result)).toBeUndefined()
    expect(urls).toEqual([])
  })
})

describe('traces', () => {
  const frame = (extra: Record<string, unknown> = {}) => ({ type: 'CALL', from: USER, to: V2_ROUTER, value: `0x${ETH.toString(16)}`, logs: [log(TOKEN, POOL, USER, 1_000n * ETH)], ...extra })
  const e = () => env(new Kv(), { TRACE_RPC_URL_1: TRACE })

  it('compares what a trace shows', async () => {
    install({ trace: frame() })
    const { result } = await priced({ [TOKEN]: 0.01 }, v2(), e())
    expect(result.simulation.mode).toBe('trace')
    expect(find(result)?.severity).toBe('danger')
  })

  it.each([
    ['a part was rolled back', { calls: [{ type: 'CALL', from: V2_ROUTER, to: POOL, error: 'execution reverted' }] }],
    ['a delegatecall repeats the value the sender sent', { calls: [{ type: 'DELEGATECALL', from: USER, to: APP, value: '0x1' }] }],
  ])('does not add up a trace in which %s', async (_name, extra) => {
    install({ trace: frame(extra) })
    const { result, urls } = await priced({ [TOKEN]: 0.01 }, v2(), e())
    expect(result).not.toHaveProperty('valueUsd')
    expect(urls).toEqual([])
  })
})

describe('where the comparison shows', () => {
  it('is part of the hosted MCP answer and its schema, and only when there is one', async () => {
    install({ logs: swapLogs() })
    const rpc = async (method: string, params: unknown) => {
      const response = await handle(new Request('https://custos.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env())
      return ((await response.json()) as { result: Record<string, any> }).result
    }
    const tool = (await rpc('tools/list', {})).tools.find((item: { name: string }) => item.name === 'custos_check')
    const args = { name: 'custos_check', arguments: v2() }
    expect((await rpc('tools/call', args)).structuredContent).not.toHaveProperty('valueUsd')
    market = { usd: { ethereum: 3000, [TOKEN]: 0.01 }, urls: [] }
    const { valueUsd } = (await rpc('tools/call', args)).structuredContent
    expect(valueUsd).toMatchObject({ out: 3000, in: 10, lopsided: true })
    const schema = tool.outputSchema.properties.valueUsd
    expect(Object.keys(valueUsd).sort()).toEqual(Object.keys(schema.properties).sort())
    expect(Object.keys(valueUsd.assets[0]).sort()).toEqual(Object.keys(schema.properties.assets.items.properties).sort())
    expect(tool.outputSchema.required).not.toContain('valueUsd')
  })

  it('never shows a CoinGecko key in an answer, the cache or the logs', async () => {
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((...args) => { lines.push(args.join(' ')) })
    vi.spyOn(console, 'warn').mockImplementation((...args) => { lines.push(args.join(' ')) })
    vi.spyOn(console, 'error').mockImplementation((...args) => { lines.push(args.join(' ')) })
    install({ logs: swapLogs() })
    for (const world of [{}, { status: 401 }, { error: new TypeError('bad header CG-secret') }]) {
      const kv = new Kv()
      market = { usd: { ethereum: 3000, [TOKEN]: 0.01 }, urls: [], ...world }
      const result = await check(v2(), env(kv, { COINGECKO_API_KEY: 'CG-secret', COINGECKO_PRO_API_KEY: 'CG-secret' }))
      expect(market.urls[0]).toContain('https://pro-api.coingecko.com/')
      expect(JSON.stringify([result, [...kv.store], market.urls, lines])).not.toContain('CG-secret')
    }
  })
})
