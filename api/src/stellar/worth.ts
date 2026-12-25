import { LOPSIDED_PERCENT } from '../value'
import { isKnownAsset, XLM } from './assets'
import type { Context } from './context'
import type { Side, Trade } from './facts'

/** Whether what comes back in a trade makes up for what leaves. */

const ONE = 10n ** 7n
/** Without a price, less than one XLM, USDC or EURC does not make up for nearly all of an asset Custos does not know. */
const REAL_RETURN = ONE

/**
 * Without a price, half of what leaves at the lowest and all of what comes back at the highest rate, in twentieths of a US
 * dollar. That takes a fair trade for one as long as XLM is worth between 0.05 and 1 USD, and little that is far from fair.
 */
const leaving = ({ asset, amount }: Side): bigint => (asset === XLM ? amount : amount * 10n)
const coming = ({ asset, amount }: Side): bigint => (asset === XLM ? amount * 10n : amount * 20n)
const sumOf = (sides: Side[], worth: (side: Side) => bigint): bigint => sides.reduce((total, side) => (isKnownAsset(side.asset) ? total + worth(side) : total), 0n)

/**
 * Whether what comes back can make up for nearly all of an asset. Only what Custos knows counts, against all that may leave: a
 * contract can make up assets of its own, and what a simulation gives back can stay away later.
 */
export function isCovered({ covers }: Context, trade: Trade, asset: string): boolean {
  const [value, back, left] = [covers.get(trade), sumOf(trade.kept, coming), sumOf(trade.allowed, leaving)]
  if (back === 0n) return false
  if (isKnownAsset(asset)) return value ? value.returnedPercent >= LOPSIDED_PERCENT : back >= left
  // What pays for the known assets does not pay for this one as well.
  if (left > 0n) return value !== undefined && value.in - value.out >= 1
  return sumOf(trade.kept, (side) => side.amount) >= REAL_RETURN
}

export const WHOLE = 1_000n

/** Thousandths of the value that are left after a trade, as far as anybody can tell. Never more than all of it. */
export function keptBy({ values }: Context, trade: Trade): bigint {
  const [give, get] = [trade.out[0]!, trade.back[0]!]
  if (give.asset === get.asset) return give.amount <= get.amount ? WHOLE : (get.amount * WHOLE) / give.amount
  const value = values.get(trade)
  return value && value.returnedPercent < 100 ? BigInt(Math.floor(value.returnedPercent * 10)) : WHOLE
}

/**
 * The lowest and the highest that each asset can be worth, to compare them with each other. Both are the price in USD when every
 * one has a price. Without that they are the twentieths from above, which only fit together. Null when Custos does not know one.
 */
export function rangesOf({ rates }: Pick<Context, 'rates'>, assets: readonly string[]): [low: number, high: number][] | null {
  if (!assets.every(isKnownAsset)) return null
  const priced = assets.flatMap((asset) => rates.get(asset) ?? [])
  return assets.map((asset, i) => (priced.length === assets.length ? [priced[i]!, priced[i]!] : [Number(leaving({ asset, amount: 1n })), Number(coming({ asset, amount: 1n }))]))
}

/**
 * How much of an amount that was there at the start can still be in what trades made of it, when the last one has no price.
 * Each of them alone can look fair then, so this compares the two ends. `from`: an asset, or both assets of a pool. Half of a
 * share there is worth no less than the root of their prices multiplied. As for one trade, it is all or nothing without prices.
 */
export function leftOf(ctx: Pick<Context, 'rates'>, from: readonly string[], amount: bigint, back: Side): bigint {
  if (from.length === 1 && from[0] === back.asset) return back.amount < amount ? back.amount : amount
  const ranges = rangesOf(ctx, [...from, back.asset])
  if (from.length === 0 || ranges === null) return amount
  const start = ranges.slice(0, -1).reduce((worth, [low]) => worth * low, 1) ** (1 / from.length)
  const kept = (Number(back.amount) * ranges.at(-1)![1]) / (Number(amount) * start)
  // Rounding is no loss.
  if (!(kept < 0.999)) return amount
  return [...from, back.asset].every((asset) => ctx.rates.has(asset)) ? (amount * BigInt(Math.floor(kept * Number(WHOLE)))) / WHOLE : 0n
}
