import { MIN_VALUE_USD, usdText } from '../value'
import { isKnownAsset, STELLAR_DECIMALS } from './assets'
import { reason, type Context } from './context'
import { plural } from './plain'
import type { Operation, Price } from './tx'
import { rangesOf } from './worth'

/** Liquidity pools: what a deposit is worth at the price it accepts, and what a withdrawal insists on. */

type Deposit = Extract<Operation, { type: 'liquidity_pool_deposit' }>
type Withdrawal = Extract<Operation, { type: 'liquidity_pool_withdraw' }>

/** A price this many times off the market is worth a warning. A normal app allows a few percent. */
const FAR = 2
/** A minimum of this many units is none, whatever the other one is. */
const NO_MINIMUM = 10n

const isWide = (min: Price, max: Price): boolean => max.n * min.d > BigInt(FAR) * max.d * min.n
const toNumber = ({ n, d }: Price): number => Number(n) / Number(d)

/**
 * The part of a deposit that is left once traders have moved a pool back to the market price. `ratio` is the price of the pool
 * over that of the market. A pool keeps the product of its two sides, so this follows from the ratio alone.
 */
const keptAt = (ratio: number): number => (ratio > 0 && Number.isFinite(ratio) ? (2 * Math.sqrt(ratio)) / (1 + ratio) : 0)

/** USD that a deposit puts in at a price, and what is left of it afterwards. */
export interface Loss {
  value: number
  left: number
}

const lossText = ({ value, left }: Loss): string => `By CoinGecko prices, about ${usdText(value)} goes into the pool, and about ${usdText(left)} of it is left once the pool is back at the market price,`

/** Prices here are units of the first asset for one of the second, as in the operation. */
export function depositRules(ctx: Context, op: Deposit): Loss | null {
  const { names, pools, rates, out } = ctx
  const pool = pools.get(op.pool)
  if (!pool && ctx.skipped.has(op.pool)) ctx.unseen.add(op.pool)
  if (!pool) out.gaps.push({ kind: 'pool', subject: op.pool })
  const text = pool ? `up to ${names.amount(pool[0], op.maxA)} and ${names.amount(pool[1], op.maxB)}` : 'two assets'
  out.actions.push(`puts ${text} into a liquidity pool`)
  out.reasons.push(reason('stellar_pool_deposit', 'info', `The transaction puts ${op.maxA} and ${op.maxB} units into the liquidity pool ${op.pool}.`, `This puts ${text} into a liquidity pool. You get shares and can take your part out again, but the mix changes with the price.`))
  const wide = isWide(op.min, op.max)
  if (wide) out.reasons.push(reason('stellar_wide_price', 'warn', 'The deposit accepts any price between two that are more than a factor of two apart.', 'This accepts almost any price in the pool, so somebody can move the price first and you lose part of what you put in. A normal app allows only a small difference.'))
  if (!pool) return null
  const [a, b] = pool.map((asset) => (isKnownAsset(asset) ? rates.get(asset) : undefined))
  if (!a || !b) {
    out.gaps.push({ kind: 'price' })
    return null
  }
  const market = b / a
  const [low, high] = [toNumber(op.min), toNumber(op.max)]
  // Somebody can move the pool to any price the deposit accepts before it arrives, so the worst one counts.
  const at = (price: number): Loss => {
    const second = price > 0 ? Math.min(Number(op.maxB), Number(op.maxA) / price) : Number(op.maxB)
    const value = (second * price * a + second * b) / 10 ** STELLAR_DECIMALS
    return { value, left: value * keptAt(price / market) }
  }
  const [worst] = [at(low), at(high)].filter(({ value, left }) => left * 2 < value).sort((x, y) => (y.value - y.left) - (x.value - x.left))
  if (worst && worst.value >= MIN_VALUE_USD) {
    const facts = `${lossText(worst)} at the worst price the deposit accepts. That is less than half.`
    out.reasons.push(reason('value_mismatch', 'danger', facts, `${facts} Somebody can move the pool to that price first, and the deposit itself allows it, so you can lose the difference. Do not sign it.`))
    return null
  }
  if (!wide && (low * FAR < market || high > market * FAR)) {
    out.reasons.push(reason('stellar_pool_price', 'warn', `The deposit accepts a price that is more than ${FAR} times away from the one of CoinGecko.`, 'This puts funds into the pool at a price far from the market. Others can trade against that, and you lose part of what you put in. Compare the price in the app with another source first.'))
  }
  return worst ?? null
}

/** Billionths of an amount. */
export const FULL = 1_000_000_000n
const partOf = (share: number): bigint => (share > 0 ? BigInt(Math.floor(Math.min(share, 1) * Number(FULL))) : 0n)

/** Prices that are tried between the lowest and the highest one, when nobody knows the market. */
const STEPS = 64

/**
 * The price of the market for the deposits into a pool: units of the first asset for one of the second. Without prices from
 * CoinGecko it is the likely one that makes the deposits together look best. Two that are far from each other cannot both be
 * fair then, whatever the market is. Null for a pool with an asset that Custos does not know.
 */
export function marketOf(ctx: Context, pool: [string, string], deposits: readonly Deposit[]): number | null {
  const ranges = rangesOf(ctx, pool)
  if (ranges === null) return null
  const [low, high] = [ranges[1]![0] / ranges[0]![1], ranges[1]![1] / ranges[0]![0]]
  if (low === high) return low
  const bounds = deposits.map(({ min, max }) => [toNumber(min), toNumber(max)] as const)
  const lossAt = (market: number) => bounds.reduce((total, prices) => total - Math.log(Math.max(1e-9, Math.min(...prices.map((price) => keptAt(price / market))))), 0)
  const tried = [...Array.from({ length: STEPS + 1 }, (_, i) => low * (high / low) ** (i / STEPS)), ...new Set(bounds.flat().filter((price) => price > low && price < high))]
  return tried.map((market) => [market, lossAt(market)] as const).reduce((best, item) => (item[1] < best[1] ? item : best))[0]
}

/**
 * The most that a deposit can take of one side. The network refuses one whose two amounts are not between its two prices, so
 * with little of one side only little of the other goes in, however high the maximum for that one is.
 */
export function mostTaken({ maxA, maxB, min, max }: Deposit, side: number): bigint {
  const [most, other] = side === 0 ? [maxA, (maxB * max.n) / max.d] : [maxB, min.n === 0n ? maxB : (maxA * min.d) / min.n]
  return other < most ? other : most
}

/**
 * What happens to one side of a deposit at the worst price it accepts, once traders have moved the pool back to the market.
 * With a price that is `far` times off, only one part in the root of that is still there in the same asset. Of the rest, some
 * is `moved` to the other side of the pool, and what is `lost` went to the traders. Both are parts of the most it can take.
 */
export function depositCost(op: Deposit, side: number, market: number | null): { moved: bigint; lost: bigint } {
  if (market === null) return { moved: 0n, lost: 0n }
  // Units of this side for one of the other, at the price that takes the most of it.
  const rate = side === 0 ? toNumber(op.max) : 1 / toNumber(op.min)
  const far = side === 0 ? rate / market : rate * market
  if (!(far > 1)) return { moved: 0n, lost: 0n }
  const stays = 1 / Math.sqrt(far)
  return { moved: partOf(stays * (1 - stays)), lost: partOf((1 - stays) ** 2) }
}

/**
 * How much of one side can have turned into the other one when the shares are taken out, by the minimums. Whoever moves the
 * pool first makes one side small and the other one large, and the two multiplied stay the same.
 */
export function withdrawalShift(ctx: Context, { amount, minA, minB }: Withdrawal, pool: [string, string], side: number): bigint {
  const ranges = rangesOf(ctx, [pool[side]!, pool[1 - side]!])
  if (ranges === null) return 0n
  const [own, other] = [ranges[0]!, ranges[1]!]
  const [least, rest] = side === 0 ? [Number(minA), Number(minB)] : [Number(minB), Number(minA)]
  if (least === 0) return FULL
  const worth = own[1] / other[0]
  return FULL - partOf(Math.min((least * Math.sqrt(worth)) / Number(amount), Math.sqrt((least * worth) / rest)))
}

/**
 * What some of the shares of a withdrawal stand for on one side while the pool is at the market price. A pool never gives more
 * shares than the root of the two amounts multiplied, so the shares alone tell how much went in. The minimum can be more, when
 * fees have added to the pool. This is no promise about the units that come out on this side: once somebody moves the pool,
 * fewer come here and more on the other side, and only the minimum is certain.
 */
export function certainOf({ amount, minA, minB }: Withdrawal, shares: bigint, side: number, market: number): bigint {
  const [insisted, root] = [((side === 0 ? minA : minB) * shares) / amount, Math.sqrt(market)]
  const held = side === 0 ? Number(shares) * root : Number(shares) / root
  return Number.isFinite(held) && held > Number(insisted) ? BigInt(Math.floor(held)) : insisted
}

/** Many small deposits are each below what is worth a danger. */
export function lossRules({ out }: Context, losses: Loss[]): void {
  const total = losses.reduce((sum, { value, left }) => ({ value: sum.value + value, left: sum.left + left }), { value: 0, left: 0 })
  if (total.value < MIN_VALUE_USD) return
  const facts = `${lossText(total)} at the worst prices that ${plural(losses.length, 'deposit')} ${losses.length === 1 ? 'accepts' : 'accept'}. That is less than half.`
  out.reasons.push(reason('value_mismatch', 'danger', facts, `${facts} The transaction itself allows that, so you can lose the difference. Do not sign it.`))
}

/**
 * Whether a withdrawal accepts less than half of what its shares stand for. A pool starts with as many shares as the root of
 * the product of its two sides, and fees only add to the sides. So the two amounts multiplied are never less than the shares
 * squared, whatever the price is, and half of each is a quarter of that.
 */
export const hasLowMinimum = ({ amount, minA, minB }: Withdrawal): boolean => amount === 0n || minA * minB * 4n < amount * amount

export function withdrawalRules({ names, pools, out }: Context, op: Withdrawal): void {
  const pool = pools.get(op.pool)
  if (!pool) out.gaps.push({ kind: 'pool', subject: op.pool })
  out.actions.push(`takes ${pool ? `${names.asset(pool[0])} and ${names.asset(pool[1])}` : 'two assets'} out of a liquidity pool`)
  if (hasLowMinimum(op) || op.minA <= NO_MINIMUM || op.minB <= NO_MINIMUM) out.reasons.push(reason('stellar_no_minimum', 'warn', 'The withdrawal accepts less than half of what the shares stand for.', 'This sets no real minimum for what you get out of the pool, so you could get far less than your part is worth. A normal app sets one close to the shown amount.'))
}
