import { PLATFORMS } from '../src/prices'

/** A CoinGecko that only exists in memory. Shared by the chain tests: nothing here ever reaches the network. */

export interface CoinGecko {
  /** USD by coin id, or by token address or coin type as CoinGecko spells it. Anything else is not listed. */
  usd?: Record<string, number>
  /** Seconds since CoinGecko last updated the prices. */
  age?: number
  /** The row of every token in `usd` instead of its price. Native coins and the probe keep theirs. */
  row?: unknown
  /** Answers every request with this status instead. */
  status?: number
  /** Answers every request with this text instead. */
  text?: string
  /** What fetch rejects with. */
  error?: Error
  /** Every request that was made. */
  urls: string[]
}

export const isCoinGecko = (url: string): boolean => /^https:\/\/(?:pro-)?api\.coingecko\.com\//.test(url)

export function answerPrices(world: CoinGecko, url: string): Response {
  world.urls.push(url)
  if (world.error) throw world.error
  if (world.status) return new Response('{"status":{"error_code":429}}', { status: world.status })
  if (world.text !== undefined) return new Response(world.text)
  const { pathname, searchParams } = new URL(url)
  const row = (usd: number) => ({ usd, last_updated_at: Math.floor(Date.now() / 1000) - (world.age ?? 30) })
  const listed = Object.entries(world.usd ?? {})
  const rows: Record<string, unknown> = {}
  const ids = searchParams.get('ids')?.split(',') ?? []
  for (const id of ids) for (const [name, usd] of listed) if (name === id) rows[id] = row(usd)
  const platform = pathname.split('/token_price/')[1]
  const probe = Object.values(PLATFORMS).find((item) => item.id === platform)?.probe
  for (const address of searchParams.get('contract_addresses')?.split(',') ?? []) {
    const found = listed.find(([name]) => name.toLowerCase() === address.toLowerCase())
    if (found) rows[address.toLowerCase()] = world.row !== undefined && address !== probe ? world.row : row(found[1])
    else if (address === probe) rows[address.toLowerCase()] = row(1)
  }
  return Response.json(rows)
}

const timeout = () => Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })

/** Every way in which a price can fail to be known. Each one must leave a check exactly as it is without prices. */
export const NO_PRICES: [name: string, world: () => Omit<CoinGecko, 'urls' | 'usd'>][] = [
  ['a rate limit', () => ({ status: 429 })],
  ['a server error', () => ({ status: 503 })],
  ['a refused key', () => ({ status: 401 })],
  ['an unknown platform', () => ({ status: 404 })],
  ['a timeout', () => ({ error: timeout() })],
  ['a network error', () => ({ error: new TypeError('fetch failed') })],
  ['text that is not JSON', () => ({ text: '<html>' })],
  ['an error with status 200', () => ({ text: '{"status":{"error_code":10005,"error_message":"no"}}' })],
  ['an empty answer', () => ({ text: '{}' })],
  ['prices that are too old', () => ({ age: 3_600 })],
  ['a listed token with an empty row', () => ({ row: {} })],
  ['a listed token whose price is null', () => ({ row: { usd: null, last_updated_at: Math.floor(Date.now() / 1000) } })],
  ['a listed token without a price field', () => ({ row: { last_updated_at: Math.floor(Date.now() / 1000) } })],
  ['a listed token with a price of 0', () => ({ row: { usd: 0, last_updated_at: Math.floor(Date.now() / 1000) } })],
]

/** A check without what differs between two runs of the same one. */
export const settled = (result: object): object => ({ ...result, checkedAt: '' })
