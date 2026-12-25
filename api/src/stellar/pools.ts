import { MIN_VALUE_USD, usdText } from '../value'
import { isKnownAsset, STELLAR_DECIMALS } from './assets'
import { reason, type Context } from './context'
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

/** Prices here are units of the first asset for one of the second, as in the operation. */
export function depositRules(ctx: Context, op: Deposit): void {
  const { names, pools, rates, out } = ctx
  const pool = pools.get(op.pool)
  if (!pool) out.gaps.push({ kind: 'pool', subject: op.pool })
  const text = pool ? `up to ${names.amount(pool[0], op.maxA)} and ${names.amount(pool[1], op.maxB)}` : 'two assets'
  out.actions.push(`puts ${text} into a liquidity pool`)
  out.reasons.push(reason('stellar_pool_deposit', 'info', `The transaction puts ${op.maxA} and ${op.maxB} units into the liquidity pool ${op.pool}.`, `This puts ${text} into a liquidity pool. You get shares and can take your part out again, but the mix changes with the price.`))
  const wide = isWide(op.min, op.max)
  if (wide) out.reasons.push(reason('stellar_wide_price', 'warn', 'The deposit accepts any price between two that are more than a factor of two apart.', 'This accepts almost any price in the pool, so somebody can move the price first and you lose part of what you put in. A normal app allows only a small difference.'))
  if (!pool) return
  const [a, b] = pool.map((asset) => (isKnownAsset(asset) ? rates.get(asset) : undefined))
  if (!a || !b) {
    out.gaps.push({ kind: 'price' })
    return
  }
  const market = b / a
  const [low, high] = [toNumber(op.min), toNumber(op.max)]
  // The best price for the user that the deposit accepts. If that is bad already, every other one is worse.
  const best = Math.min(Math.max(market, low), high)
  const second = best > 0 ? Math.min(Number(op.maxB), Number(op.maxA) / best) : Number(op.maxB)
  const value = (second * best * a + second * b) / 10 ** STELLAR_DECIMALS
  const kept = keptAt(best / market)
  if (kept < 0.5 && value >= MIN_VALUE_USD) {
    const facts = `By CoinGecko prices, about ${usdText(value)} goes into the pool, and about ${usdText(value * kept)} of it is left once the pool is back at the market price. That is less than half.`
    out.reasons.push(reason('value_mismatch', 'danger', facts, `${facts} The deposit itself accepts only prices that bad, so you can lose the difference. Do not sign it.`))
  } else if (!wide && (low * FAR < market || high > market * FAR)) {
    out.reasons.push(reason('stellar_pool_price', 'warn', `The deposit accepts a price that is more than ${FAR} times away from the one of CoinGecko.`, 'This puts funds into the pool at a price far from the market. Others can trade against that, and you lose part of what you put in. Compare the price in the app with another source first.'))
  }
}

export function withdrawalRules({ names, pools, out }: Context, op: Withdrawal): void {
  const pool = pools.get(op.pool)
  if (!pool) out.gaps.push({ kind: 'pool', subject: op.pool })
  out.actions.push(`takes ${pool ? `${names.asset(pool[0])} and ${names.asset(pool[1])}` : 'two assets'} out of a liquidity pool`)
  // A pool starts with as many shares as the root of the product of its two sides, and fees only add to the sides. So the
  // two amounts multiplied are never less than the shares squared, whatever the price is, and half of each is a quarter of that.
  const isLow = op.minA * op.minB * 4n < op.amount * op.amount
  if (isLow || op.minA <= NO_MINIMUM || op.minB <= NO_MINIMUM) out.reasons.push(reason('stellar_no_minimum', 'warn', 'The withdrawal accepts less than half of what the shares stand for.', 'This sets no real minimum for what you get out of the pool, so you could get far less than your part is worth. A normal app sets one close to the shown amount.'))
}
