import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CHAIN_IDS, chainProfile, nativeSymbol, wrappedNative } from '../src/chains'
import {
  lookupPrices, PLATFORMS, PRICE_ASSET_CAP, PRICE_BACKOFF_MAX_SECONDS, PRICE_BACKOFF_SECONDS, PRICE_BUDGET_MS, PRICE_DOWN_KEY, PRICE_FAILED_TTL_SECONDS,
  PRICE_MAX_AGE_SECONDS, PRICE_TIMEOUT_MS, PRICE_TTL_SECONDS, type Prices,
} from '../src/prices'
import { NEAR, USDC as NEAR_USDC, USDT as NEAR_USDT, WNEAR } from '../src/near/tokens'
import { NATIVE_MINT } from '../src/solana/programs'
import { SN_ETH, SN_STRK, SN_USDC } from '../src/starknet/tokens'
import { contractOf, EURC, USDC as STELLAR_USDC, XLM } from '../src/stellar/assets'
import { SUI_TYPE, USDC_TYPE } from '../src/sui/address'
import { TRX, USDC as TRON_USDC, USDT as TRON_USDT, WTRX } from '../src/tron/tokens'
import type { AppEnv, ChainKey, KvStore, ValueUsd } from '../src/types'
import { compareValue, isLopsidedFor, LOPSIDED_PERCENT, lopsidedText, MIN_VALUE_USD, usdText, valueMismatch, valueSentence, type Flow } from '../src/value'

/** prices.ts and value.ts. fetch is a mock in every test: nothing here reaches CoinGecko. */

const TOKEN = '0x' + 'ab'.repeat(20)
const OTHER = '0x' + 'cd'.repeat(20)
const PROBE = PLATFORMS[1]?.probe as string
const NOW = Date.UTC(2026, 11, 24)
const seconds = () => Math.floor(Date.now() / 1000)

interface Sent { url: string; headers: Record<string, string>; redirect?: string }
let sent: Sent[] = []
let logs: string[] = []
const original = globalThis.fetch

type Answer = (url: URL) => Response | Promise<Response>
function install(answer: Answer): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (!/^https:\/\/(?:pro-)?api\.coingecko\.com\/api\/v3\/simple\//.test(url)) throw new Error(`unexpected fetch ${url}`)
    sent.push({ url, headers: init?.headers as Record<string, string>, redirect: init?.redirect })
    return answer(new URL(url))
  }
}
const asked = (url: URL): string[] => (url.searchParams.get('contract_addresses') ?? url.searchParams.get('ids') ?? '').split(',')
/** Everything in `usd`, and 1 USD for the probe of Ethereum. */
const lists = (usd: Record<string, number>, age = 10): Answer => (url) =>
  Response.json(Object.fromEntries(asked(url).filter((id) => id in usd || id === PROBE).map((id) => [id, { usd: usd[id] ?? 1, last_updated_at: seconds() - age }])))

class Kv implements KvStore {
  puts: { key: string; value: string; ttl?: number }[] = []
  constructor(public store = new Map<string, { value: string; until: number }>()) {}
  async get(key: string) {
    const item = this.store.get(key)
    return item && item.until > Date.now() ? item.value : null
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    if (options?.expirationTtl !== undefined && options.expirationTtl < 60) throw new Error('KV: expirationTtl is under 60')
    this.puts.push({ key, value, ttl: options?.expirationTtl })
    this.store.set(key, { value, until: Date.now() + (options?.expirationTtl ?? 1e9) * 1000 })
  }
  async delete(key: string) { this.store.delete(key) }
  /** The same namespace, seen from another isolate: nothing is in memory there. */
  elsewhere(): Kv { return new Kv(this.store) }
}
function env(kv: KvStore = new Kv(), extra: Partial<AppEnv> = {}): AppEnv {
  return { CACHE: kv, CHECK_LIMIT: { async limit() { return { success: true } } }, LLM_BASE_URL: '', LLM_MODEL: '', ...extra }
}
const states = (prices: Prices) => Object.fromEntries([...prices].map(([asset, price]) => [asset, price.state]))

beforeEach(() => {
  sent = []
  logs = []
  vi.useFakeTimers({ now: NOW })
  for (const method of ['log', 'warn', 'error', 'info'] as const) vi.spyOn(console, method).mockImplementation((...args) => { logs.push(args.map(String).join(' ')) })
})
afterEach(() => {
  globalThis.fetch = original
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('CoinGecko platforms and native coins', () => {
  const expected: [Exclude<ChainKey, 'ton'>, string, string][] = [
    [56, 'binance-smart-chain', 'binancecoin'], [8453, 'base', 'ethereum'], [1, 'ethereum', 'ethereum'], [42161, 'arbitrum-one', 'ethereum'],
    [137, 'polygon-pos', 'polygon-ecosystem-token'], [5042, 'arc', 'usd-coin'], [99901, 'elysium-kinetiq', 'hyperliquid'], [4663, 'robinhood', 'ethereum'],
    [999, 'hyperevm', 'hyperliquid'], [43114, 'avalanche', 'avalanche-2'], [10, 'optimistic-ethereum', 'ethereum'], [480, 'world-chain', 'ethereum'],
    [3338, 'peaq', 'peaq-2'], ['solana', 'solana', 'solana'], ['starknet', 'starknet', 'starknet'], ['sui', 'sui', 'sui'], ['tron', 'tron', 'tron'], ['near', 'near-protocol', 'near'], ['stellar', 'stellar', 'stellar'],
  ]

  it('covers every mainnet Custos supports and nothing else', () => {
    const mainnets = [...CHAIN_IDS.filter((id) => !chainProfile(id).testnet), 'solana', 'starknet', 'sui', 'tron', 'near', 'stellar'].map(String).sort()
    expect(mainnets).toHaveLength(19)
    expect(expected.map(([chain]) => String(chain)).sort()).toEqual(mainnets)
    expect(Object.keys(PLATFORMS).sort()).toEqual(mainnets)
  })

  it.each(expected)('asks for chain %s on platform %s and for its coin %s', async (chain, platform, coin) => {
    const token = chain === 'solana' ? 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN' : chain === 'sui' ? `0x${'7'.repeat(64)}::moon::MOON` : chain === 'starknet' ? SN_USDC : chain === 'tron' ? TRON_USDC : chain === 'near' ? NEAR_USDC : chain === 'stellar' ? contractOf(EURC) : TOKEN
    const native = chain === 'solana' ? 'SOL' : chain === 'sui' ? SUI_TYPE : chain === 'starknet' ? SN_STRK : chain === 'tron' ? TRX : chain === 'near' ? NEAR : chain === 'stellar' ? XLM : nativeSymbol(chain)
    install((url) => Response.json(Object.fromEntries(asked(url).map((id) => [id, { usd: 2, last_updated_at: seconds() }]))))
    expect(states(await lookupPrices(env(), chain, [native, token]))).toEqual({ [native]: 'priced', [token]: 'priced' })
    expect(sent).toHaveLength(2)
    const [coins, tokens] = sent.map((item) => new URL(item.url)) as [URL, URL]
    expect(coins.pathname).toBe('/api/v3/simple/price')
    expect(coins.searchParams.get('ids')).toBe(coin)
    expect(tokens.pathname).toBe(`/api/v3/simple/token_price/${platform}`)
    expect(asked(tokens)).toContain(token)
    for (const url of [coins, tokens]) expect(url.search).toContain('vs_currencies=usd&include_last_updated_at=true')
  })

  it('never asks about BSC testnet', async () => {
    install(() => { throw new Error('asked') })
    expect((await lookupPrices(env(), 97, ['tBNB', TOKEN])).size).toBe(0)
    expect(sent).toEqual([])
  })

  it('has no prices for TON, never asks, and compares nothing', async () => {
    install(() => { throw new Error('asked') })
    expect(PLATFORMS).not.toHaveProperty('ton')
    // The last two would be a native coin and a token on an EVM chain.
    const assets = ['GRAM', '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe', 'ETH', TOKEN]
    const prices = await lookupPrices(env(), 'ton', assets)
    expect(prices.size).toBe(0)
    for (const asset of assets) expect(compareValue(prices, { out: [{ asset, amount: 10n ** 12n, decimals: 9 }], in: [{ asset: 'GRAM', amount: 1n, decimals: 9 }] })).toBeNull()
    expect(sent).toEqual([])
  })

  it('prices wrapped native coins as the native coin', async () => {
    install(lists({ ethereum: 3000, solana: 200, starknet: 0.1, tron: 0.3, near: 2.26, 'usd-coin': 1 }))
    const weth = wrappedNative(1) as string
    expect((await lookupPrices(env(), 1, ['ETH', weth])).get(weth)).toMatchObject({ usd: 3000 })
    expect((await lookupPrices(env(), 'solana', [NATIVE_MINT])).get(NATIVE_MINT)).toMatchObject({ usd: 200 })
    expect((await lookupPrices(env(), 'starknet', [SN_ETH])).get(SN_ETH)).toMatchObject({ usd: 3000 })
    expect((await lookupPrices(env(), 'tron', [WTRX])).get(WTRX)).toMatchObject({ usd: 0.3 })
    expect((await lookupPrices(env(), 'near', [NEAR, WNEAR])).get(WNEAR)).toMatchObject({ usd: 2.26 })
    const arc = '0x3600000000000000000000000000000000000000'
    expect((await lookupPrices(env(), 5042, ['USDC', arc])).get(arc)).toMatchObject({ usd: 1 })
    expect(sent.every((item) => item.url.includes('/simple/price?'))).toBe(true)
  })

  it('finds Starknet and Sui tokens with and without leading zeros', async () => {
    const short = (address: string) => address.replace(/^0x0+/, '0x')
    const coin = `0x${'0'.repeat(4)}${'7'.repeat(60)}::moon::MOON`
    install((url) => Response.json(Object.fromEntries(asked(url).filter((id) => id === short(SN_USDC) || id === short(coin)).map((id) => [id, { usd: 1, last_updated_at: seconds() }]))))
    expect(states(await lookupPrices(env(), 'starknet', [SN_USDC]))).toEqual({ [SN_USDC]: 'priced' })
    expect(states(await lookupPrices(env(), 'sui', [coin, USDC_TYPE]))).toEqual({ [coin]: 'priced', [USDC_TYPE]: 'unpriced' })
  })

  it('asks for TRC-20 tokens with their case, and never for a TRC-10 token', async () => {
    install(lists({ [TRON_USDT]: 1 }))
    expect(states(await lookupPrices(env(), 'tron', [TRON_USDT, TRON_USDC, 'trc10:1002000']))).toEqual({ [TRON_USDT]: 'priced', [TRON_USDC]: 'unpriced', 'trc10:1002000': 'unknown' })
    expect(sent.map((item) => asked(new URL(item.url)))).toEqual([[TRON_USDT, TRON_USDC]])
  })
})

describe('NEAR prices', () => {
  it('asks for tokens by account ID, and never for an NFT or a token inside a contract', async () => {
    install(lists({ [NEAR_USDT]: 1 }))
    const item = 'nft.example.near:12'
    expect(states(await lookupPrices(env(), 'near', [NEAR_USDT, NEAR_USDC, item]))).toEqual({ [NEAR_USDT]: 'priced', [NEAR_USDC]: 'unpriced', [item]: 'unknown' })
    expect(sent.map((request) => asked(new URL(request.url)))).toEqual([[NEAR_USDT, NEAR_USDC]])
    expect(sent[0]!.url).toContain('/token_price/near-protocol?')
  })

  it('does not take the names of other chains for the coin', async () => {
    install(lists({ [NEAR_USDT]: 1 }))
    for (const asset of ['ETH', 'near', 'wrap-near']) await lookupPrices(env(), 'near', [asset])
    expect(sent.some((request) => request.url.includes('/simple/price?'))).toBe(false)
  })
})

describe('Stellar prices', () => {
  it('asks for XLM by its coin, for assets by their contract, and never by code and issuer', async () => {
    const [usdc, eurc, xlm] = [contractOf(STELLAR_USDC), contractOf(EURC), contractOf(XLM)]
    install(lists({ stellar: 0.12, [usdc]: 1 }))
    expect(states(await lookupPrices(env(), 'stellar', [XLM, xlm, usdc, eurc, STELLAR_USDC]))).toEqual({ [XLM]: 'priced', [xlm]: 'priced', [usdc]: 'priced', [eurc]: 'unpriced', [STELLAR_USDC]: 'unknown' })
    expect(sent.map((request) => request.url).sort()).toEqual([expect.stringContaining('/simple/price?ids=stellar&'), expect.stringContaining('/token_price/stellar?')])
    // The case of an address matters on Stellar.
    expect(asked(new URL(sent.find((request) => request.url.includes('token_price'))!.url))).toEqual([usdc, eurc])
  })

  it('leaves TON without prices and NEAR with its own', async () => {
    install(lists({ near: 2.26, stellar: 0.12 }))
    expect((await lookupPrices(env(), 'ton', ['TON'])).size).toBe(0)
    expect((await lookupPrices(env(), 'near', [NEAR])).get(NEAR)).toMatchObject({ usd: 2.26 })
    sent.length = 0
    for (const asset of ['ETH', 'stellar', 'xlm']) await lookupPrices(env(), 'stellar', [asset])
    expect(sent.some((request) => request.url.includes('/simple/price?'))).toBe(false)
  })
})

describe('bounded lookups', () => {
  it('asks for all tokens of a platform at once, in at most two requests', async () => {
    install(lists({ ethereum: 3000 }))
    const tokens = Array.from({ length: PRICE_ASSET_CAP - 1 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`)
    const prices = await lookupPrices(env(), 1, ['ETH', ...tokens, ...tokens])
    expect(prices.size).toBe(PRICE_ASSET_CAP)
    expect(sent).toHaveLength(2)
  })

  it('prices nothing when a transaction moves too many assets', async () => {
    install(lists({}))
    expect((await lookupPrices(env(), 1, Array.from({ length: PRICE_ASSET_CAP + 1 }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`))).size).toBe(0)
    expect(sent).toEqual([])
  })

  it('takes a coin type of absurd length for one that is not listed, without asking', async () => {
    install(lists({}))
    const type = `0x${'7'.repeat(64)}::junk::${'J'.repeat(9_000)}`
    expect(states(await lookupPrices(env(), 'sui', [type]))).toEqual({ [type]: 'unpriced' })
    expect(sent).toEqual([])
  })

  it.each([['stops', true], ['does not stop', false]])('gives up on time when CoinGecko hangs and the request %s', async (_name, obeys) => {
    globalThis.fetch = (_input, init) => {
      sent.push({ url: 'x', headers: {} })
      return new Promise((_, reject) => { if (obeys) init?.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))) })
    }
    let done: Prices | null = null
    const e = env()
    void lookupPrices(e, 1, [TOKEN]).then((prices) => { done = prices })
    await vi.advanceTimersByTimeAsync(PRICE_TIMEOUT_MS - 1)
    expect(done).toBeNull()
    await vi.advanceTimersByTimeAsync(PRICE_BUDGET_MS - PRICE_TIMEOUT_MS + 1)
    expect(states(done as unknown as Prices)).toEqual({ [TOKEN]: 'unknown' })
    expect(PRICE_TIMEOUT_MS).toBeLessThanOrEqual(2_000)
    // The next check does not wait for it again.
    expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'unknown' })
    expect(sent).toHaveLength(1)
    expect(logs.join()).toContain('timeout')
  })

  it('gives up on time when KV hangs', async () => {
    const hang: KvStore = { get: () => new Promise(() => {}), put: async () => {}, delete: async () => {} }
    install(lists({}))
    const pending = lookupPrices(env(hang), 1, [TOKEN])
    await vi.advanceTimersByTimeAsync(PRICE_BUDGET_MS)
    expect(states(await pending)).toEqual({ [TOKEN]: 'unknown' })
  })

  it('does not start when the check is already over', async () => {
    install(lists({ [TOKEN]: 5 }))
    expect(states(await lookupPrices(env(), 1, [TOKEN], AbortSignal.abort()))).toEqual({ [TOKEN]: 'unknown' })
    expect(sent).toEqual([])
  })
})

describe('price caching', () => {
  it('answers from memory, then from KV in another isolate, then asks again after the TTL', async () => {
    install(lists({ [TOKEN]: 5, ethereum: 3000 }))
    const kv = new Kv()
    const first = await lookupPrices(env(kv), 1, ['ETH', TOKEN])
    expect(first.get(TOKEN)).toEqual({ state: 'priced', usd: 5, updatedAt: seconds() - 10 })
    kv.get = async () => { throw new Error('read KV') }
    expect(await lookupPrices(env(kv), 1, ['ETH', TOKEN])).toEqual(first)
    expect(await lookupPrices(env(kv.elsewhere()), 1, ['ETH', TOKEN])).toEqual(first)
    expect(sent).toHaveLength(2)
    vi.setSystemTime(NOW + PRICE_TTL_SECONDS * 1000 + 1)
    await lookupPrices(env(kv.elsewhere()), 1, ['ETH', TOKEN])
    expect(sent).toHaveLength(4)
    expect(kv.puts.map((item) => item.ttl)).toEqual([PRICE_TTL_SECONDS, PRICE_TTL_SECONDS])
  })

  it('works when KV fails', async () => {
    install(lists({ [TOKEN]: 5 }))
    const broken: KvStore = { get: async () => { throw new Error('KV') }, put: async () => { throw new Error('KV') }, delete: async () => {} }
    expect(states(await lookupPrices(env(broken), 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
  })

  it('shares one request between checks that run at the same time', async () => {
    install(async (url) => {
      await new Promise((resolve) => setTimeout(resolve, 100))
      return lists({ [TOKEN]: 5, [OTHER]: 6 })(url)
    })
    const e = env()
    const both = Promise.all([lookupPrices(e, 1, [TOKEN]), lookupPrices(e, 1, [TOKEN]), lookupPrices(e, 1, [TOKEN, OTHER])])
    await vi.advanceTimersByTimeAsync(300)
    for (const prices of await both) expect(prices.get(TOKEN)).toMatchObject({ usd: 5 })
    // The third only asks for what nobody asked for yet.
    expect(sent.map((item) => asked(new URL(item.url)).filter((id) => id !== PROBE))).toEqual([[TOKEN], [OTHER]])
  })

  it('remembers that a token is not listed', async () => {
    install(lists({}))
    const kv = new Kv()
    for (const e of [env(kv), env(kv), env(kv.elsewhere())]) expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'unpriced' })
    expect(sent).toHaveLength(1)
  })

  it('ignores entries in KV that make no sense', async () => {
    const until = NOW + 60_000
    const entries = ['nonsense', '[]', 'null', '{"state":"priced"}', JSON.stringify({ state: 'priced', usd: -5, updatedAt: seconds(), until }),
      JSON.stringify({ state: 'priced', usd: 5, updatedAt: seconds(), until: NOW - 1 }), JSON.stringify({ state: 'unpriced', until: NOW + 1e9 })]
    install(lists({ [TOKEN]: 7 }))
    for (const value of entries) {
      const kv = new Kv(new Map([[`price:ethereum:${TOKEN}`, { value, until: NOW + 1e9 }]]))
      expect((await lookupPrices(env(kv), 1, [TOKEN])).get(TOKEN), value).toMatchObject({ usd: 7 })
    }
  })
})

describe('when CoinGecko does not help', () => {
  it.each<[string, Answer]>([
    ['429', () => new Response('', { status: 429 })],
    ['500', () => new Response('', { status: 500 })],
    ['401', () => new Response('', { status: 401 })],
    ['a redirect', () => new Response('', { status: 302, headers: { location: 'https://evil.test' } })],
    ['a network error', () => { throw new TypeError('fetch failed') }],
    ['no JSON', () => new Response('<html>')],
    ['a list', () => Response.json([])],
    ['an error body', () => Response.json({ error: 'no' })],
  ])('answers unknown on %s, and does not ask again for a minute, here or in another isolate', async (_name, answer) => {
    install(answer)
    const kv = new Kv()
    for (const e of [env(kv), env(kv), env(kv.elsewhere())]) {
      expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'unknown' })
      expect(states(await lookupPrices(e, 8453, [OTHER]))).toEqual({ [OTHER]: 'unknown' })
    }
    expect(sent).toHaveLength(1)
    expect(sent[0]?.redirect).toBe('manual')
    install(lists({ [TOKEN]: 5 }))
    vi.setSystemTime(NOW + PRICE_BACKOFF_SECONDS * 1000 + 1)
    expect(states(await lookupPrices(env(kv), 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
  })

  it.each([['120', 120], ['5', PRICE_BACKOFF_SECONDS], ['86400', PRICE_BACKOFF_MAX_SECONDS], ['soon', PRICE_BACKOFF_SECONDS]])('follows Retry-After %s for %d seconds', async (value, wait) => {
    install(() => new Response('', { status: 429, headers: { 'retry-after': value } }))
    const kv = new Kv()
    await lookupPrices(env(kv), 1, [TOKEN])
    expect(kv.puts).toEqual([{ key: PRICE_DOWN_KEY, value: String(NOW + wait * 1000), ttl: wait }])
    vi.setSystemTime(NOW + wait * 1000 - 1)
    await lookupPrices(env(kv), 1, [TOKEN])
    expect(sent).toHaveLength(1)
  })

  it('does not follow a pause in KV that is further away than any pause of its own', async () => {
    install(lists({ [TOKEN]: 5 }))
    const kv = new Kv(new Map([[PRICE_DOWN_KEY, { value: String(NOW + 1e10), until: NOW + 1e10 }]]))
    expect(states(await lookupPrices(env(kv), 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
  })

  it('keeps asking for other platforms and coins when one platform does not exist', async () => {
    install((url) => (url.pathname.endsWith('/arc') ? new Response('{"error":"no"}', { status: 404 }) : lists({ [TOKEN]: 5, 'usd-coin': 1 })(url)))
    const e = env()
    expect(states(await lookupPrices(e, 5042, ['USDC', TOKEN]))).toEqual({ USDC: 'priced', [TOKEN]: 'unknown' })
    expect(states(await lookupPrices(e, 5042, [OTHER]))).toEqual({ [OTHER]: 'unknown' })
    expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
    expect(sent).toHaveLength(3)
  })

  it('sets aside only the tokens of a request that is refused', async () => {
    install((url) => (asked(url).includes(OTHER) ? new Response('', { status: 400 }) : lists({ [TOKEN]: 5 })(url)))
    const e = env()
    expect(states(await lookupPrices(e, 1, [OTHER]))).toEqual({ [OTHER]: 'unknown' })
    expect(states(await lookupPrices(e, 1, [OTHER]))).toEqual({ [OTHER]: 'unknown' })
    expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
    expect(sent).toHaveLength(2)
  })

  it('never calls a token unlisted when nothing on its platform has a price, or a native coin that is missing', async () => {
    install(() => Response.json({}))
    expect(states(await lookupPrices(env(), 1, ['ETH', TOKEN]))).toEqual({ ETH: 'unknown', [TOKEN]: 'unknown' })
    // No token is known on peaq, so nothing shows that the platform answers.
    expect(states(await lookupPrices(env(), 3338, [TOKEN]))).toEqual({ [TOKEN]: 'unknown' })
  })

  it.each<[string, unknown, string]>([
    ['is not listed', undefined, 'unpriced'],
    ['has an empty row', {}, 'unknown'],
    ['has no price', { usd: null, last_updated_at: NOW / 1000 }, 'unknown'],
    ['has no price field', { last_updated_at: NOW / 1000 }, 'unknown'],
    ['costs nothing', { usd: 0, last_updated_at: NOW / 1000 }, 'unknown'],
    ['costs next to nothing', { usd: 1e-18, last_updated_at: NOW / 1000 }, 'priced'],
    ['has a price without a time', { usd: 5 }, 'unknown'],
    ['has a time that is no number', { usd: 5, last_updated_at: 'now' }, 'unknown'],
    ['has a negative price', { usd: -5, last_updated_at: NOW / 1000 }, 'unknown'],
    ['has a price that is text', { usd: '5', last_updated_at: NOW / 1000 }, 'unknown'],
    ['has a row that is text', 'no', 'unknown'],
    ['has an old price', { usd: 5, last_updated_at: NOW / 1000 - PRICE_MAX_AGE_SECONDS - 1 }, 'unknown'],
    ['has a price from the future', { usd: 5, last_updated_at: NOW / 1000 + 3_600 }, 'unknown'],
    ['has a price that is just fresh enough', { usd: 5, last_updated_at: NOW / 1000 - PRICE_MAX_AGE_SECONDS }, 'priced'],
  ])('handles a token that %s', async (_name, row, state) => {
    install(() => Response.json({ [PROBE]: { usd: 1, last_updated_at: seconds() }, ...(row === undefined ? {} : { [TOKEN]: row }) }))
    expect(states(await lookupPrices(env(), 1, [TOKEN]))).toEqual({ [TOKEN]: state })
  })

  it('stops using a cached price once it is too old, also within the TTL', async () => {
    install(lists({ [TOKEN]: 5 }, PRICE_MAX_AGE_SECONDS - 60))
    const kv = new Kv()
    expect(states(await lookupPrices(env(kv), 1, [TOKEN]))).toEqual({ [TOKEN]: 'priced' })
    vi.setSystemTime(NOW + 61_000)
    for (const e of [env(kv), env(kv.elsewhere())]) expect(states(await lookupPrices(e, 1, [TOKEN]))).toEqual({ [TOKEN]: 'unknown' })
    expect(sent).toHaveLength(1)
  })

  it('caches a price it could not read for a minute only', async () => {
    for (const row of ['no', {}, { usd: null }, { usd: 0 }]) {
      install(() => Response.json({ [PROBE]: { usd: 1, last_updated_at: seconds() }, [TOKEN]: row }))
      const kv = new Kv()
      await lookupPrices(env(kv), 1, [TOKEN])
      expect(kv.puts.map((item) => item.ttl)).toEqual([PRICE_FAILED_TTL_SECONDS])
      // Another isolate reads the same from KV.
      expect(states(await lookupPrices(env(kv.elsewhere()), 1, [TOKEN]))).toEqual({ [TOKEN]: 'unknown' })
    }
  })
})

describe('CoinGecko keys', () => {
  const DEMO = 'CG-demo-secret'
  const PRO = 'CG-pro-secret'
  const run = async (extra: Partial<AppEnv>, answer: Answer = lists({ [TOKEN]: 5, ethereum: 3000 })) => {
    sent = []
    install(answer)
    const kv = new Kv()
    const prices = await lookupPrices(env(kv, extra), 1, ['ETH', TOKEN])
    // Wherever something is written down, there is no key.
    expect(JSON.stringify([sent.map((item) => item.url), kv.puts, [...kv.store], [...prices], logs])).not.toMatch(/secret/)
    return sent
  }

  it('sends the Demo key as a header to the public host', async () => {
    for (const { url, headers } of await run({ COINGECKO_API_KEY: DEMO })) {
      expect(url.startsWith('https://api.coingecko.com/api/v3/simple/')).toBe(true)
      expect(headers['x-cg-demo-api-key']).toBe(DEMO)
      expect(headers).not.toHaveProperty('x-cg-pro-api-key')
    }
  })

  it('prefers the Pro key, on the Pro host', async () => {
    for (const { url, headers } of await run({ COINGECKO_API_KEY: DEMO, COINGECKO_PRO_API_KEY: ` ${PRO}\n` })) {
      expect(url.startsWith('https://pro-api.coingecko.com/api/v3/simple/')).toBe(true)
      expect(headers['x-cg-pro-api-key']).toBe(PRO)
      expect(headers).not.toHaveProperty('x-cg-demo-api-key')
    }
  })

  it('uses the public API without a key, or with one that cannot be a header', async () => {
    for (const extra of [{}, { COINGECKO_API_KEY: '' }, { COINGECKO_API_KEY: ' ', COINGECKO_PRO_API_KEY: '' }, { COINGECKO_API_KEY: 'a secret\nX: 1' }]) {
      const requests = await run(extra)
      expect(requests).toHaveLength(2)
      for (const { url, headers } of requests) {
        expect(url.startsWith('https://api.coingecko.com/')).toBe(true)
        expect(Object.keys(headers).filter((name) => name.startsWith('x-cg'))).toEqual([])
      }
    }
  })

  it('never logs a key when a request fails', async () => {
    const keys = { COINGECKO_API_KEY: DEMO, COINGECKO_PRO_API_KEY: PRO }
    await run(keys, () => new Response(`bad key ${PRO}`, { status: 401 }))
    await run(keys, () => { throw new TypeError(`cannot send ${PRO}`) })
    await run(keys, () => new Response(`<html>${PRO}`))
    expect(logs.length).toBeGreaterThan(2)
  })
})

describe('comparing what leaves with what comes back', () => {
  const at = NOW / 1000
  const prices: Prices = new Map([
    ['A', { state: 'priced' as const, usd: 100, updatedAt: at }],
    ['B', { state: 'priced' as const, usd: 1, updatedAt: at }],
    ['JUNK', { state: 'unpriced' as const }],
    ['LOST', { state: 'unknown' as const }],
  ])
  const flow = (asset: string, amount: number, extra: Partial<Flow> = {}): Flow => ({ asset, amount: BigInt(Math.round(amount * 1e6)), decimals: 6, ...extra })

  it.each([
    ['a fair swap', 1, 99.5, 99.5, false],
    ['half', 1, 50, 50, false],
    ['a cent under half', 1, 49.99, 50, true],
    ['nearly nothing', 1, 0.001, 0, true],
    ['more than what leaves', 1, 5_000, 5_000, false],
    ['nearly nothing for a small amount', 0.0999, 0.001, 0, false],
  ])('judges %s', (_name, out, back, percent, lopsided) => {
    expect(compareValue(prices, { out: [flow('A', out)], in: [flow('B', back)] })).toMatchObject({ returnedPercent: percent, lopsided, source: 'CoinGecko' })
  })

  it('adds up several assets on both sides', () => {
    const value = compareValue(prices, { out: [flow('A', 1), flow('B', 20)], in: [flow('B', 30), flow('JUNK', 5)] })
    expect(value).toEqual({
      out: 120, in: 30, returnedPercent: 25, lopsided: true, source: 'CoinGecko',
      assets: [
        { asset: 'A', direction: 'out', amount: '1000000', priceUsd: 100, valueUsd: 100, priceUpdatedAt: '2026-12-24T00:00:00.000Z' },
        { asset: 'B', direction: 'out', amount: '20000000', priceUsd: 1, valueUsd: 20, priceUpdatedAt: '2026-12-24T00:00:00.000Z' },
        { asset: 'B', direction: 'in', amount: '30000000', priceUsd: 1, valueUsd: 30, priceUpdatedAt: '2026-12-24T00:00:00.000Z' },
        { asset: 'JUNK', direction: 'in', amount: '5000000', priceUsd: null, valueUsd: 0, priceUpdatedAt: null },
      ],
    })
  })

  it.each([
    ['nothing leaves', { out: [], in: [flow('A', 1)] }],
    ['an outgoing asset is not listed', { out: [flow('A', 1), flow('JUNK', 1)], in: [flow('B', 1)] }],
    ['an outgoing price is unknown', { out: [flow('LOST', 1)], in: [flow('B', 1)] }],
    ['an incoming price is unknown', { out: [flow('A', 1)], in: [flow('B', 1), flow('LOST', 1)] }],
    ['an asset was not looked up', { out: [flow('A', 1)], in: [flow('C', 1)] }],
    ['a trusted incoming token is not listed', { out: [flow('A', 1)], in: [flow('JUNK', 1, { vouched: true })] }],
    ['nobody could say whether an unlisted incoming token is trusted', { out: [flow('A', 1)], in: [flow('JUNK', 1, { unchecked: true })] }],
    ['the decimals of a priced asset are unknown', { out: [flow('A', 1)], in: [flow('B', 1, { decimals: null })] }],
    ['an amount is beyond any number', { out: [{ ...flow('A', 1), amount: 10n ** 400n }], in: [flow('B', 1)] }],
  ])('has no opinion when %s', (_name, flows) => {
    expect(compareValue(prices, flows)).toBeNull()
  })

  it('still compares a priced token when nobody could say whether it is trusted', () => {
    expect(compareValue(prices, { out: [flow('A', 1)], in: [flow('B', 1, { unchecked: true })] })).toMatchObject({ lopsided: true })
  })

  it('says that a token is not listed instead of what it is worth', () => {
    const value = (...back: Flow[]) => compareValue(prices, { out: [flow('A', 1)], in: back }) as ValueUsd
    const texts = (item: ValueUsd) => [lopsidedText(item), valueMismatch(item, 'warn').message, valueMismatch(item, 'warn').explanation]
    for (const text of [...texts(value(flow('JUNK', 1))), ...texts(value(flow('B', 3), flow('JUNK', 1)))]) {
      expect(text).toContain('One asset you get is not listed on CoinGecko, so it counts as nothing.')
      expect(text).not.toMatch(/less than 50%|looks like/)
    }
    for (const text of texts(value(flow('JUNK', 1), flow('JUNK', 2)))) expect(text).toContain('2 assets you get are not listed on CoinGecko, so they count as nothing.')
    // With a price for everything the ratio is known.
    const known = texts(value(flow('B', 3)))
    for (const text of known) expect(text).not.toContain('not listed')
    expect(known[0]).toContain('less than 50%')
    expect(known[1]).toContain('less than 50%')
  })

  it('only names an asset that is a real part of what leaves', () => {
    const value = compareValue(prices, { out: [flow('A', 1), flow('B', MIN_VALUE_USD - 1)], in: [flow('JUNK', 1)] })
    expect(isLopsidedFor(value, 'A')).toBe(true)
    expect(isLopsidedFor(value, 'B')).toBe(false)
    expect(isLopsidedFor(value, 'JUNK')).toBe(false)
    expect(isLopsidedFor(null, 'A')).toBe(false)
  })

  it('writes plain sentences without dashes', () => {
    const value = (...back: Flow[]) => compareValue(prices, { out: [flow('A', 12.345)], in: back }) as ValueUsd
    expect(LOPSIDED_PERCENT).toBe(50)
    expect([usdText(1234567.891), usdText(0.004), usdText(0)]).toEqual(['$1,234,567.89', 'less than $0.01', '$0.00'])
    expect(valueSentence(value(flow('B', 3)))).toBe('By CoinGecko prices, about $1,234.50 leaves the wallet and about $3.00 comes back.')
    expect(valueSentence(value(flow('B', 0.001)))).toContain('and less than $0.01 comes back.')
    expect(valueSentence(value(flow('JUNK', 1)))).toContain('and nothing with a known price comes back.')
    expect(valueSentence(value())).toContain('and nothing comes back.')
    const texts = [lopsidedText(value(flow('B', 3))), ...[value(), value(flow('B', 3)), value(flow('JUNK', 1)), value(flow('JUNK', 1), flow('JUNK', 2))].flatMap((item) =>
      (['warn', 'danger'] as const).flatMap((severity) => { const reason = valueMismatch(item, severity); return [reason.message, reason.explanation] }))]
    for (const text of texts) {
      expect(text).not.toMatch(/[–—]| - |\bblock(?:s|ed)\b/i)
      // plain.ts cuts an explanation at 300 characters.
      expect(text.length).toBeLessThan(300)
      expect(text.endsWith('.')).toBe(true)
    }
  })
})
