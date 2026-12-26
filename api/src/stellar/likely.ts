import type { ValueUsd } from '../types'
import { EURC, isKnownAsset, USDC, XLM } from './assets'
import type { Context } from './context'
import type { Trade } from './facts'

/**
 * What a transaction does at the prices an asset can have, for when CoinGecko has none. Judged one by one, each trade can look
 * fair at a price of its own. Whatever the price is, it is the same for all of them.
 */

/** USD for one whole unit, lowest and highest. XLM is as in worth.ts, and a euro was worth 0.82 to 1.60 USD since there is one. */
const LIKELY: Readonly<Record<string, [low: number, high: number]>> = { [XLM]: [0.05, 1], [USDC]: [1, 1], [EURC]: [0.8, 1.6] }
/** Each price that is tried is at most this many times the one before. */
const STEP = 1.15

/** From the middle outward, because an ordinary trade looks fair at one of the first. */
function pricesOf(asset: string): number[] {
  const [low, high] = LIKELY[asset]!
  const half = Math.ceil(Math.log(high / low) / Math.log(STEP) / 2)
  const middle = Math.sqrt(low * high)
  return [middle, ...Array.from({ length: half }, (_, i) => (high / middle) ** ((i + 1) / half)).flatMap((far) => [middle / far, middle * far])]
}

/** The assets that prices matter for: what the trades give and get, and both sides of the pools that get a deposit or pay out. */
function comparedAssets({ facts, input, pools }: Context): string[] {
  const traded = facts.trades.flatMap((trade) => [...trade.out, ...trade.back].map((side) => side.asset))
  const pooled = input.envelope.tx.operations.flatMap((op) => (op.type === 'liquidity_pool_deposit' || op.type === 'liquidity_pool_withdraw' ? pools.get(op.pool) ?? [] : []))
  return [...new Set([...traded, ...pooled])].filter(isKnownAsset)
}

/** The same request at each likely price of what has none. Empty when nothing is missing. */
export function* atLikelyPrices(ctx: Context): Generator<Context> {
  const missing = comparedAssets(ctx).filter((asset) => !ctx.rates.has(asset))
  if (missing.length === 0) return
  const all = missing.reduce<[string, number][][]>((lists, asset) => lists.flatMap((list) => pricesOf(asset).map((price): [string, number][] => [...list, [asset, price]])), [[]])
  // The real price can be up to half a step away from the one that is tried, for each asset that has none.
  const near = (asset: string) => (missing.includes(asset) && LIKELY[asset]![0] < LIKELY[asset]![1] ? Math.sqrt(STEP) : 1)
  for (const tried of all) {
    const rates = new Map([...ctx.rates, ...tried])
    const [values, covers] = [new Map<Trade, ValueUsd>(), new Map<Trade, ValueUsd>()]
    for (const trade of ctx.facts.trades) {
      const [give, get] = [trade.out[0]!, trade.back[0]!]
      const [paid, got] = [rates.get(give.asset), rates.get(get.asset)]
      if (paid === undefined || give.amount === 0n) continue
      const [out, back] = [Number(give.amount) * paid, Number(get.amount) * (got ?? 0) * near(give.asset) * near(get.asset)]
      const value: ValueUsd = { out, in: back, returnedPercent: (back / out) * 100, lopsided: false, assets: [], source: 'CoinGecko' }
      covers.set(trade, value)
      if (got !== undefined) values.set(trade, value)
    }
    yield { ...ctx, rates, values, covers }
  }
}
