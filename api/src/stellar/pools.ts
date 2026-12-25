import { MIN_VALUE_USD, usdText } from '../value'
import { isKnownAsset, STELLAR_DECIMALS } from './assets'
import { reason, type Context } from './context'
import { plural } from './plain'
import type { Operation, Price } from './tx'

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
