/**
 * Tokens Custos names by itself: wrapped NEAR, USDT from Tether's supported protocols page and USDC as issued by Circle on
 * NEAR. Their symbols and decimals were read from the contracts on 25 Dec 2026. Any other token is unknown, whatever its
 * name says, because anyone can choose those.
 */
export interface NearToken {
  symbol: string
  decimals: number
}

export const NEAR = 'NEAR'
export const NEAR_DECIMALS = 24
export const WNEAR = 'wrap.near'
export const USDT = 'usdt.tether-token.near'
export const USDC = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1'

const TOKENS: ReadonlyMap<string, NearToken> = new Map([
  [WNEAR, { symbol: 'wNEAR', decimals: 24 }],
  [USDT, { symbol: 'USDT', decimals: 6 }],
  [USDC, { symbol: 'USDC', decimals: 6 }],
])

export const KNOWN_TOKENS: readonly string[] = [...TOKENS.keys()]

export function nearToken(contract: string): NearToken | undefined {
  return TOKENS.get(contract)
}

/** NEAR Intents: an account there holds tokens, and a signed message can move them. */
export const INTENTS = 'intents.near'

/** Pools made by the official factory. Only poolv1.near can create such an account, and neither has a key (read 25 Dec 2026). */
export const isStakingPool = (id: string): boolean => /^[^.]+\.poolv1\.near$/.test(id)
