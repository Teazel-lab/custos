/**
 * Jettons Custos names by itself. Tether lists this contract on its supported protocols page (read 24 Dec 2026). Any other
 * jetton is unknown, whatever its name and symbol say, because anyone can choose those.
 */
export interface TonToken {
  symbol: string
  decimals: number
}

/** The native coin. It was called Toncoin (TON) until June 2026. The chain is still TON. */
export const GRAM = 'GRAM'
export const GRAM_DECIMALS = 9
export const USDT = '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe'

const TOKENS: ReadonlyMap<string, TonToken> = new Map([[USDT, { symbol: 'USDT', decimals: 6 }]])

export function tonToken(master: string): TonToken | undefined {
  return TOKENS.get(master)
}
