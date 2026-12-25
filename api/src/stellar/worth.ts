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
