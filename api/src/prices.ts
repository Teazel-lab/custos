import { cacheGet, cachePut } from './cache'
import {
  ARB_USDC, ARC_USDC, AVAX_USDC, ELYSIUM_USDC, ETH_USDC, HYPEREVM_USDC, nativeSymbol, OP_USDC, POLYGON_USDC, ROBINHOOD_USDG, WORLD_USDC, wrappedNative,
} from './chains'
import { isTimeout, logProviderFailure, providerHeaders } from './goplus'
import { NEAR, USDT as NEAR_USDT, WNEAR } from './near/tokens'
import { NATIVE_MINT } from './solana/programs'
import { contractOf, USDC as STELLAR_USDC, XLM } from './stellar/assets'
import { SN_ETH, SN_STRK } from './starknet/tokens'
import { normalizeType, SUI_TYPE, USDC_TYPE } from './sui/address'
import { withTimeout } from './time'
import { TRX, USDT as TRON_USDT, WTRX } from './tron/tokens'
import type { AppEnv, ChainKey, KvStore } from './types'

/**
 * USD prices from CoinGecko, for comparing what leaves a wallet with what comes back (value.ts).
 *  - Native coins: GET /simple/price?ids=<coin ids>
 *  - Tokens: GET /simple/token_price/<asset platform>?contract_addresses=<addresses>, up to 515 addresses per request
 *    https://docs.coingecko.com/reference/simple-token-price
 *  - Keys: https://docs.coingecko.com/docs/errors-and-rate-limits. Without one the public API answers about 5 calls a
 *    minute for each IP address, and every Worker on that address shares them.
 *
 * One lookup makes at most two requests, one per endpoint. An answer has three states, and the difference matters:
 * `priced` is a fresh price, `unpriced` means that CoinGecko answered and does not list the token at all, and `unknown` is
 * everything else (a timeout, a 429, an old price, a listed token without a price, an answer that makes no sense). Nothing
 * may be concluded from `unknown`.
 */
const PUBLIC_URL = 'https://api.coingecko.com/api/v3'
const PRO_URL = 'https://pro-api.coingecko.com/api/v3'
export const PRICE_TIMEOUT_MS = 1_800
/** A whole lookup, with the KV reads before the request. */
export const PRICE_BUDGET_MS = 2_000
export const PRICE_TTL_SECONDS = 300
/** For a token that is not listed. */
export const UNPRICED_TTL_SECONDS = 300
/** For a token whose price could not be read. KV stores nothing for less than a minute. */
export const PRICE_FAILED_TTL_SECONDS = 60
/** How long nobody asks CoinGecko after a failure. A longer Retry-After is followed, up to five minutes. */
export const PRICE_BACKOFF_SECONDS = 60
export const PRICE_BACKOFF_MAX_SECONDS = 300
export const PRICE_DOWN_KEY = 'price:down'
/** A price CoinGecko last updated longer ago than this is not used. */
export const PRICE_MAX_AGE_SECONDS = 1_800
const CLOCK_SKEW_SECONDS = 300
/** Assets in one lookup. A transaction that moves more is not priced at all. */
export const PRICE_ASSET_CAP = 20
/** No listed coin has a type near this long. Whoever made the coin chose it, so it counts as one that is not listed. */
const MAX_TYPE_CHARS = 256
const MEMORY_CAP = 1_000

interface Platform {
  /** CoinGecko asset platform id. */
  id: string
  /** CoinGecko coin id of the native coin. */
  native: string
  /**
   * A token that is surely listed there, asked for in every token request. If nothing in the answer has a price, then the
   * platform id or the address format is wrong, and a missing token says nothing about that token.
   */
  probe?: string
}

/** The 19 mainnets with prices. TON has none. BSC testnet (97) is not here: its coins are worth nothing, and CoinGecko is never asked about it. */
export const PLATFORMS: Readonly<Partial<Record<ChainKey, Platform>>> = {
  56: { id: 'binance-smart-chain', native: 'binancecoin', probe: '0x55d398326f99059ff775485246999027b3197955' },
  8453: { id: 'base', native: 'ethereum', probe: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913' },
  1: { id: 'ethereum', native: 'ethereum', probe: ETH_USDC },
  42161: { id: 'arbitrum-one', native: 'ethereum', probe: ARB_USDC },
  137: { id: 'polygon-pos', native: 'polygon-ecosystem-token', probe: POLYGON_USDC },
  5042: { id: 'arc', native: 'usd-coin', probe: ARC_USDC },
  99901: { id: 'elysium-kinetiq', native: 'hyperliquid', probe: ELYSIUM_USDC },
  4663: { id: 'robinhood', native: 'ethereum', probe: ROBINHOOD_USDG },
  999: { id: 'hyperevm', native: 'hyperliquid', probe: HYPEREVM_USDC },
  43114: { id: 'avalanche', native: 'avalanche-2', probe: AVAX_USDC },
  10: { id: 'optimistic-ethereum', native: 'ethereum', probe: OP_USDC },
  480: { id: 'world-chain', native: 'ethereum', probe: WORLD_USDC },
  // No token address is known on peaq, so a token there is only ever `priced` or `unknown`.
  3338: { id: 'peaq', native: 'peaq-2' },
  solana: { id: 'solana', native: 'solana', probe: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' },
  starknet: { id: 'starknet', native: 'starknet', probe: SN_STRK },
  sui: { id: 'sui', native: 'sui', probe: USDC_TYPE },
  tron: { id: 'tron', native: 'tron', probe: TRON_USDT },
  near: { id: 'near-protocol', native: 'near', probe: NEAR_USDT },
  // CoinGecko names assets on Stellar by the C address of their contract.
  stellar: { id: 'stellar', native: 'stellar', probe: contractOf(STELLAR_USDC) },
}

export type PriceAnswer =
  /** `updatedAt` is unix seconds. */
  | { state: 'priced'; usd: number; updatedAt: number }
  | { state: 'unpriced' }
  | { state: 'unknown' }
export type Prices = ReadonlyMap<string, PriceAnswer>

type Entry = ({ state: 'priced'; usd: number; updatedAt: number } | { state: 'unpriced' } | { state: 'failed' }) & {
  /** Unix milliseconds. After it the entry is gone. */
  until: number
}

/** What to ask CoinGecko for. `key` is the cache key and holds no secret. */
type Ref = { key: string } & ({ coin: string } | { platform: Platform; address: string })

interface Book {
  entries: Map<string, Entry>
  inflight: Map<string, { done: Promise<void>; until: number }>
  /** Unix milliseconds until which nobody asks, for everything and per asset platform. */
  downUntil: number
  platformDown: Map<string, number>
}

/** One per cache binding, like the GoPlus token slots, so two tests do not share prices. */
const books = new WeakMap<object, Book>()

function bookFor(kv: KvStore): Book {
  let book = books.get(kv)
  if (!book) {
    book = { entries: new Map(), inflight: new Map(), downUntil: 0, platformDown: new Map() }
    books.set(kv, book)
  }
  return book
}

/** The coin id of an asset that is the native coin or a one to one wrapper of it. */
function coinId(chain: ChainKey, platform: Platform, asset: string): string | null {
  if (chain === 'solana') return asset === 'SOL' || asset === NATIVE_MINT ? platform.native : null
  if (chain === 'sui') return asset === SUI_TYPE ? platform.native : null
  if (chain === 'starknet') return asset === SN_STRK ? platform.native : asset === SN_ETH ? 'ethereum' : null
  if (chain === 'tron') return asset === TRX || asset === WTRX ? platform.native : null
  if (chain === 'near') return asset === NEAR || asset === WNEAR ? platform.native : null
  if (chain === 'stellar') return asset === XLM || asset === contractOf(XLM) ? platform.native : null
  // The ERC-20 interface of Arc's native USDC is the same coin.
  if (chain === 5042 && asset.toLowerCase() === ARC_USDC) return platform.native
  // TON is not an EVM chain and has no entry in PLATFORMS, so nothing asks for it. It never reaches the EVM names below.
  if (chain === 'ton') return null
  return asset === nativeSymbol(chain) || asset.toLowerCase() === wrappedNative(chain) ? platform.native : null
}

/** An asset that is only an id inside something else, so it has no contract address to ask for: TRC-10, NFTs and NEP-245 tokens on NEAR, and CODE:ISSUER on Stellar. */
const hasNoAddress = (chain: ChainKey, asset: string): boolean => (chain === 'tron' && asset.startsWith('trc10:')) || ((chain === 'near' || chain === 'stellar') && asset.includes(':'))

function refOf(chain: ChainKey, platform: Platform, asset: string): Ref | null {
  const coin = coinId(chain, platform, asset)
  if (coin) return { key: `price:coin:${coin}`, coin }
  if (asset.length > MAX_TYPE_CHARS || hasNoAddress(chain, asset)) return null
  const address = chain === 'solana' || chain === 'sui' || chain === 'tron' || chain === 'stellar' ? asset : asset.toLowerCase()
  return { key: `price:${platform.id}:${address}`, platform, address }
}

/**
 * Prices for assets as they are named in `simulation.assetChanges`. Never throws, and answers within PRICE_BUDGET_MS.
 * The map is empty for a chain without prices and for more than PRICE_ASSET_CAP assets. An asset without a
 * contract address of its own is never asked for and stays `unknown`.
 */
export async function lookupPrices(env: AppEnv, chain: ChainKey, assets: string[], signal?: AbortSignal): Promise<Prices> {
  const platform = PLATFORMS[chain]
  const wanted = [...new Set(assets)]
  const answers = new Map<string, PriceAnswer>()
  if (!platform || wanted.length === 0 || wanted.length > PRICE_ASSET_CAP) return answers
  const refs = wanted.map((asset) => [asset, refOf(chain, platform, asset)] as const)
  try {
    await withTimeout(() => load(env, refs.flatMap(([, ref]) => (ref ? [ref] : []))), PRICE_BUDGET_MS, 'CoinGecko', signal)
  } catch {
    // What did arrive is in the book. The rest is unknown.
  }
  const { entries } = bookFor(env.CACHE)
  for (const [asset, ref] of refs) answers.set(asset, ref ? answerOf(entries.get(ref.key)) : { state: hasNoAddress(chain, asset) ? 'unknown' : 'unpriced' })
  return answers
}

function answerOf(entry: Entry | undefined): PriceAnswer {
  if (!entry || entry.until <= Date.now() || entry.state === 'failed') return { state: 'unknown' }
  if (entry.state === 'unpriced') return { state: 'unpriced' }
  const age = Date.now() / 1000 - entry.updatedAt
  // Checked on every use: a price that was fresh when it was stored may be too old by now.
  if (age > PRICE_MAX_AGE_SECONDS || age < -CLOCK_SKEW_SECONDS) return { state: 'unknown' }
  return { state: 'priced', usd: entry.usd, updatedAt: entry.updatedAt }
}

/** Fills the book: from memory, then KV, then a request that somebody else already made, then CoinGecko. */
async function load(env: AppEnv, refs: Ref[]): Promise<void> {
  const book = bookFor(env.CACHE)
  const missing = () => [...new Map(refs.map((ref) => [ref.key, ref])).values()].filter((ref) => (book.entries.get(ref.key)?.until ?? 0) <= Date.now())
  const cold = missing()
  if (cold.length === 0) return
  await Promise.all([readDown(env, book), ...cold.map((ref) => readStored(env, book, ref.key))])
  if (book.downUntil > Date.now()) return
  // Nothing below waits before the requests are registered, so two checks never ask for the same price.
  const waits: Promise<void>[] = []
  const ask: Ref[] = []
  for (const ref of missing()) {
    const running = book.inflight.get(ref.key)
    if (running && running.until > Date.now()) waits.push(running.done)
    else if (!('platform' in ref) || (book.platformDown.get(ref.platform.id) ?? 0) <= Date.now()) ask.push(ref)
  }
  for (const batch of [ask.filter((ref) => 'coin' in ref), ask.filter((ref) => 'platform' in ref)]) {
    if (batch.length > 0) waits.push(start(env, book, batch))
  }
  await Promise.all(waits)
}

/** The request has its own timeout and not the caller's, so one check that ends does not stop a price others wait for. */
function start(env: AppEnv, book: Book, batch: Ref[]): Promise<void> {
  // `until`: the request may belong to a Worker request that died, and then its promise never settles.
  const running = { until: Date.now() + PRICE_BUDGET_MS, done: Promise.resolve() }
  running.done = request(env, book, batch).catch(() => {}).finally(() => {
    for (const ref of batch) if (book.inflight.get(ref.key) === running) book.inflight.delete(ref.key)
  })
  for (const ref of batch) book.inflight.set(ref.key, running)
  return running.done
}

/** Pro first, then Demo, then the public API without a key. The key is only ever a header. */
function access(env: AppEnv): { url: string; headers: Record<string, string> } {
  const pro = usableKey(env.COINGECKO_PRO_API_KEY)
  if (pro) return { url: PRO_URL, headers: { 'x-cg-pro-api-key': pro } }
  const demo = usableKey(env.COINGECKO_API_KEY)
  return { url: PUBLIC_URL, headers: demo ? { 'x-cg-demo-api-key': demo } : {} }
}

/** A key with spaces or control characters cannot be a header value, so it counts as none. */
function usableKey(raw: string | undefined): string | null {
  const key = raw?.trim()
  return key && /^[\x21-\x7E]+$/.test(key) ? key : null
}

async function request(env: AppEnv, book: Book, batch: Ref[]): Promise<void> {
  const { url, headers } = access(env)
  const platform = batch.flatMap((ref) => ('platform' in ref ? [ref.platform] : []))[0]
  const op = platform ? 'token_price' : 'price'
  const target = platform
    ? `token_price/${platform.id}?contract_addresses=${tokenList(platform, batch).map(encodeURIComponent).join(',')}`
    : `price?ids=${batch.flatMap((ref) => ('coin' in ref ? [ref.coin] : [])).join(',')}`
  let status: number
  let retryAfter: string | null
  let text: string
  try {
    ({ status, retryAfter, text } = await withTimeout(async (signal) => {
      // A redirect would send the key header on to another host.
      const response = await fetch(`${url}/simple/${target}&vs_currencies=usd&include_last_updated_at=true&precision=full`, {
        headers: { ...providerHeaders(), ...headers }, signal, redirect: 'manual',
      })
      return { status: response.status, retryAfter: response.headers.get('retry-after'), text: response.ok ? await response.text() : '' }
    }, PRICE_TIMEOUT_MS, 'CoinGecko'))
  } catch (err) {
    const timeout = isTimeout(err) || (err instanceof Error && err.message.endsWith('timed out'))
    logProviderFailure('CoinGecko', { op, error: timeout ? 'timeout' : 'network' })
    return pause(env, book, null)
  }
  if (status !== 200) {
    logProviderFailure('CoinGecko', { op, status })
    if (platform && status === 404) {
      // CoinGecko does not know the platform.
      book.platformDown.set(platform.id, Date.now() + PRICE_BACKOFF_MAX_SECONDS * 1000)
      return
    }
    // The request itself was refused. Asking for something else may still work.
    if (platform && (status === 400 || status === 414)) return store(env, book, batch.map((ref) => [ref.key, { state: 'failed' }]))
    return pause(env, book, retryAfter)
  }
  const rows = rowsOf(text)
  if (!rows) {
    logProviderFailure('CoinGecko', { op, status, error: 'malformed' })
    return pause(env, book, null)
  }
  const works = platform !== undefined && [...rows.values()].some((row) => read(row).state === 'priced')
  await store(env, book, batch.map((ref) => {
    const found = read(rows.get('coin' in ref ? ref.coin : canonical(ref.platform, ref.address)))
    // Every native coin is listed. When one is missing, or nothing on the platform has a price, the answer is no good.
    return [ref.key, found.state === 'unpriced' && !works ? { state: 'failed' } : found]
  }))
}

/** The addresses to ask for, with the probe, in every spelling CoinGecko may list them under. */
function tokenList(platform: Platform, batch: Ref[]): string[] {
  const addresses = [...batch.flatMap((ref) => ('address' in ref ? [ref.address] : [])), ...(platform.probe ? [platform.probe] : [])]
  // Starknet and Sui addresses are numbers, written with and without their leading zeros.
  const padded = platform.id === 'starknet' || platform.id === 'sui'
  return [...new Set(addresses.flatMap((address) => (padded ? [address, address.replace(/^0x0+(?=[0-9a-f])/, '0x')] : [address])))]
}

/**
 * One spelling per token, for finding it in the answer. Without case: two different Solana mints that only differ in case
 * would need a key nobody can search for, and only tokens that were asked for are looked up.
 */
function canonical(platform: Platform, address: string): string {
  if (platform.id === 'sui') return normalizeType(address).toLowerCase()
  if (platform.id === 'starknet') return `0x${address.toLowerCase().replace(/^0x/, '').padStart(64, '0')}`
  return address.toLowerCase()
}

/** The answer by coin id or address, in every spelling `canonical` may ask for. Null when it is not a price list. */
function rowsOf(text: string): Map<string, unknown> | null {
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    return null
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || 'error' in body || 'status' in body) return null
  const rows = new Map<string, unknown>()
  for (const [key, row] of Object.entries(body)) {
    rows.set(key.toLowerCase(), row)
    const hex = /^0x([0-9a-f]{1,64})(::.+)?$/i.exec(key)
    // An EVM address is 40 digits long and never asked for in this spelling.
    if (hex) rows.set(normalizeType(`0x${(hex[1] as string).padStart(64, '0')}${hex[2] ?? ''}`).toLowerCase(), row)
  }
  return rows
}

type Reading = { state: 'priced'; usd: number; updatedAt: number } | { state: 'unpriced' } | { state: 'failed' }

/**
 * Only a missing row means that a token is not listed. A row without a price is a token CoinGecko knows and has no price
 * for right now, which says nothing about its worth. So does a price of 0: a listed token that is worth next to nothing has
 * a tiny price (`precision=full`), and 0 may just as well stand for a market without data.
 */
function read(row: unknown): Reading {
  if (row === undefined) return { state: 'unpriced' }
  if (!row || typeof row !== 'object') return { state: 'failed' }
  const { usd, last_updated_at: updatedAt } = row as Record<string, unknown>
  if (typeof usd !== 'number' || !Number.isFinite(usd) || usd <= 0) return { state: 'failed' }
  // Without a time nobody can say that the price is fresh.
  if (typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt <= 0) return { state: 'failed' }
  return { state: 'priced', usd, updatedAt }
}

const TTL = { priced: PRICE_TTL_SECONDS, unpriced: UNPRICED_TTL_SECONDS, failed: PRICE_FAILED_TTL_SECONDS }

/** Memory first: whoever waits reads it there, also when KV is slow. */
async function store(env: AppEnv, book: Book, found: [key: string, reading: Reading][]): Promise<void> {
  const entries = found.map(([key, reading]): [string, Entry] => [key, { ...reading, until: Date.now() + TTL[reading.state] * 1000 }])
  for (const [key, entry] of entries) remember(book, key, entry)
  await Promise.all(entries.map(([key, entry]) => cachePut(env.CACHE, key, JSON.stringify(entry), TTL[entry.state])))
}

function remember(book: Book, key: string, entry: Entry): void {
  book.entries.delete(key)
  book.entries.set(key, entry)
  for (const oldest of book.entries.keys()) {
    if (book.entries.size <= MEMORY_CAP) return
    book.entries.delete(oldest)
  }
}

async function readStored(env: AppEnv, book: Book, key: string): Promise<void> {
  const raw = await cacheGet(env.CACHE, key)
  if (raw === null) return
  try {
    const { state, usd, updatedAt, until } = JSON.parse(raw) as Record<string, unknown>
    if (state !== 'priced' && state !== 'unpriced' && state !== 'failed') return
    if (typeof until !== 'number' || until <= Date.now() || until > Date.now() + TTL[state] * 1000) return
    if (state !== 'priced') return remember(book, key, { state, until })
    const reading = read({ usd, last_updated_at: updatedAt })
    if (reading.state === 'priced') remember(book, key, { ...reading, until })
  } catch {
    // A corrupt entry is a miss.
  }
}

/** Stops every price request for a while, in this isolate and, through KV, in the others. */
async function pause(env: AppEnv, book: Book, retryAfter: string | null): Promise<void> {
  const asked = retryAfter !== null && /^\d{1,6}$/.test(retryAfter.trim()) ? Number(retryAfter) : 0
  const seconds = Math.min(Math.max(asked, PRICE_BACKOFF_SECONDS), PRICE_BACKOFF_MAX_SECONDS)
  const isOpen = book.downUntil > Date.now()
  book.downUntil = Math.max(book.downUntil, Date.now() + seconds * 1000)
  if (!isOpen) await cachePut(env.CACHE, PRICE_DOWN_KEY, String(book.downUntil), seconds)
}

async function readDown(env: AppEnv, book: Book): Promise<void> {
  if (book.downUntil > Date.now()) return
  const until = Number(await cacheGet(env.CACHE, PRICE_DOWN_KEY))
  // A deadline further away than any pause is not one of ours.
  if (Number.isFinite(until) && until > Date.now() && until <= Date.now() + PRICE_BACKOFF_MAX_SECONDS * 1000) book.downUntil = until
}
