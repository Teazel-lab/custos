import type { Prices } from './prices'
import type { Reason, Severity, ValueUsd } from './types'

/**
 * Compares the USD value of what leaves a wallet with what comes back. Pure: the prices are an input.
 *
 * Prices only ever make a result stricter. Without a verified, fresh price for everything that matters there is no
 * comparison at all, and then every rule, text and field is what it is without this file.
 */

/** Less than this part of the outgoing value coming back is lopsided. Slippage, fees and price gaps stay far above it. */
export const LOPSIDED_PERCENT = 50
/** Below this much leaving, fees and rounding say more than the ratio. In USD. */
export const MIN_VALUE_USD = 10

/** A net movement of one asset, always as a positive amount. */
export interface Flow {
  asset: string
  amount: bigint
  /** Null when not known. A price is of no use then. */
  decimals: number | null
  /** On a trusted list. When CoinGecko does not list such a token, the price is missing, and the token is not worthless. */
  vouched?: boolean
  /** The trusted list did not answer for it, so nobody knows whether it is vouched for. */
  unchecked?: boolean
}

export interface Flows {
  out: Flow[]
  in: Flow[]
}

/** A comparison needs both sides. A plain payment has nothing to compare, so it costs no lookup. */
export function isComparable(flows: Flows | null): flows is Flows {
  return flows !== null && flows.out.length > 0 && flows.in.length > 0
}

/**
 * Null when a price is missing, old or failed, when the decimals of a priced token are not known, or when something that
 * leaves has no price. Something that comes back and that CoinGecko does not list counts as worth nothing, unless it is on
 * a trusted list or that list could not be asked.
 */
export function compareValue(prices: Prices, flows: Flows): ValueUsd | null {
  if (flows.out.length === 0) return null
  const assets: ValueUsd['assets'] = []
  const totals = { out: 0, in: 0 }
  for (const direction of ['out', 'in'] as const) {
    for (const { asset, amount, decimals, vouched, unchecked } of flows[direction]) {
      const price = prices.get(asset)
      if (!price || price.state === 'unknown') return null
      if (price.state === 'unpriced') {
        if (direction === 'out' || vouched || unchecked) return null
        assets.push({ asset, direction, amount: amount.toString(), priceUsd: null, valueUsd: 0, priceUpdatedAt: null })
        continue
      }
      if (decimals === null) return null
      const value = (Number(amount) / 10 ** decimals) * price.usd
      if (!Number.isFinite(value)) return null
      totals[direction] += value
      assets.push({ asset, direction, amount: amount.toString(), priceUsd: price.usd, valueUsd: cents(value), priceUpdatedAt: new Date(price.updatedAt * 1000).toISOString() })
    }
  }
  if (!Number.isFinite(totals.out) || !Number.isFinite(totals.in) || totals.out <= 0) return null
  return {
    out: cents(totals.out),
    in: cents(totals.in),
    returnedPercent: Math.round((totals.in / totals.out) * 1000) / 10,
    lopsided: totals.out >= MIN_VALUE_USD && totals.in * 100 < totals.out * LOPSIDED_PERCENT,
    assets,
    source: 'CoinGecko',
  }
}

function cents(value: number): number {
  return Math.round(value * 100) / 100
}

/** What comes back is worth far less than what leaves, and this asset is a real part of what leaves. */
export function isLopsidedFor(value: ValueUsd | null | undefined, asset: string): value is ValueUsd {
  return !!value?.lopsided && value.assets.some((item) => item.direction === 'out' && item.asset === asset && item.valueUsd >= MIN_VALUE_USD)
}

/** "$1,234.50" or "less than $0.01". */
export function usdText(value: number): string {
  if (value > 0 && value < 0.01) return 'less than $0.01'
  const [whole, fraction] = value.toFixed(2).split('.') as [string, string]
  return `$${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${fraction}`
}

const unpricedBack = (value: ValueUsd) => value.assets.filter((item) => item.direction === 'in' && item.priceUsd === null).length

function backText(value: ValueUsd): string {
  if (value.in > 0) return `about ${usdText(value.in)}`
  if (value.assets.some((item) => item.direction === 'in' && item.priceUsd !== null)) return 'less than $0.01'
  return unpricedBack(value) > 0 ? 'nothing with a known price' : 'nothing'
}

/** "By CoinGecko prices, about $500.00 leaves the wallet and about $499.00 comes back." */
export function valueSentence(value: ValueUsd): string {
  return `By CoinGecko prices, about ${usdText(value.out)} leaves the wallet and ${backText(value)} comes back.`
}

/** Why something that comes back counts as nothing. Not listed is not the same as worthless, so the text says which it is. */
function unlistedNote(value: ValueUsd): string {
  const count = unpricedBack(value)
  return count === 1 ? 'One asset you get is not listed on CoinGecko, so it counts as nothing.' : `${count} assets you get are not listed on CoinGecko, so they count as nothing.`
}

/** Follows the facts of a drain that what comes back does not make up for. */
export function lopsidedText(value: ValueUsd): string {
  if (unpricedBack(value) > 0) return `${valueSentence(value)} ${unlistedNote(value)} That can be a drain or a rigged pool.`
  return `${valueSentence(value)} That is less than ${LOPSIDED_PERCENT}% of what you send, so it looks like a drain or a rigged pool.`
}

/** For a lopsided trade that no other rule calls a drain. */
export function valueMismatch(value: ValueUsd, severity: Extract<Severity, 'warn' | 'danger'>): Reason & { explanation: string } {
  const isUnlisted = unpricedBack(value) > 0
  const message = `${valueSentence(value)} ${isUnlisted ? unlistedNote(value) : `That is less than ${LOPSIDED_PERCENT}% of what is sent.`}`
  const note = severity === 'danger'
    ? 'A fair swap returns close to what you pay, so this looks like a rigged pool.'
    : isUnlisted
      ? `${unlistedNote(value)} That is common for NFTs, new tokens and vault shares. Make sure it is what you want.`
      : 'A fair swap returns close to what you pay. Make sure you know what else you get for it.'
  return { code: 'value_mismatch', severity, message, explanation: `${valueSentence(value)} ${note}` }
}
