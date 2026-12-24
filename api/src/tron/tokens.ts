import { isUnlimitedAmount } from '../abi'

/**
 * TRC-20 tokens Custos names by itself: USDT from Tether's supported protocols page, USDC as issued by Circle on Tron
 * (Circle stopped minting it there in 2024), and wrapped TRX. Any other token is described with what GoPlus returns.
 */
export interface TronToken {
  symbol: string
  decimals: number
  address: string
}

export const TRX = 'TRX'
export const USDT = 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6t'
export const USDC = 'TEkxiTehnzSmSe2XqrBj4w32RUN966rdz8'
export const WTRX = 'TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR'

const TOKENS: ReadonlyMap<string, TronToken> = new Map([
  [USDT, { symbol: 'USDT', decimals: 6, address: USDT }],
  [USDC, { symbol: 'USDC', decimals: 6, address: USDC }],
  [WTRX, { symbol: 'WTRX', decimals: 6, address: WTRX }],
])

/**
 * Spenders an unlimited approval is a warning for, not danger. Permit2 is the only one: SUN.io announced the address itself.
 * Its Universal Router is left out, because two SUN.io pages give two different addresses for it (checked 24 Dec 2026).
 */
const SPENDERS: ReadonlyMap<string, string> = new Map([['TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9', 'SUN.io Permit2']])

export function tronToken(address: string): TronToken | undefined {
  return TOKENS.get(address)
}

export function tronSpender(address: string): string | null {
  return SPENDERS.get(address) ?? null
}

/** The shared rule for every token, or a trillion whole units of a known one: more than any supply. */
export function isUnlimited(token: string, amount: bigint): boolean {
  const known = tronToken(token)
  return isUnlimitedAmount(amount) || (known !== undefined && amount >= 10n ** BigInt(known.decimals + 12))
}
