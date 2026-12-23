import { NEAR_UNLIMITED } from './felt'

/**
 * Starknet mainnet tokens and the official StarkGate L2 bridges. From github.com/starknet-io/starknet-addresses
 * (bridged_tokens/mainnet.json) and Circle's docs for native USDC. Addresses are 0x + 64 lowercase hex.
 *
 * Nothing else is listed: DEX routers and other protocols (AVNU, Ekubo, JediSwap...) are not on an official
 * Starknet or StarkGate list, so an approval to them is an unknown spender.
 */

export interface StarknetToken {
  symbol: string
  decimals: number
  address: string
  /** Below this many base units an amount is dust: too small to count as something coming back in a trade. */
  dust: bigint
}

export const SN_ETH = '0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7'
export const SN_STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
/** Native USDC issued by Circle. */
export const SN_USDC = '0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb'
/** Bridged USDC (USDC.e). */
export const SN_USDCE = '0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8'
export const SN_USDT = '0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8'
export const SN_WBTC = '0x03fe2b97c1fd336e750087d68b9b867997fd64a2661ff3ca5a7c771641e8e7ac'
export const SN_DAI = '0x05574eb6b8789a91466f902c380d978e472db68170ff82a5b650b95a58ddf4ad'
export const SN_WSTETH = '0x0057912720381af14b0e5c87aa4718ed5e527eab60b3801ebf702ab09139e38b'

export const STARKNET_TOKENS: readonly StarknetToken[] = [
  { symbol: 'ETH', decimals: 18, address: SN_ETH, dust: 10n ** 14n },
  { symbol: 'STRK', decimals: 18, address: SN_STRK, dust: 10n ** 17n },
  { symbol: 'USDC', decimals: 6, address: SN_USDC, dust: 10n ** 5n },
  { symbol: 'USDC.e', decimals: 6, address: SN_USDCE, dust: 10n ** 5n },
  { symbol: 'USDT', decimals: 6, address: SN_USDT, dust: 10n ** 5n },
  { symbol: 'WBTC', decimals: 8, address: SN_WBTC, dust: 10n ** 3n },
  { symbol: 'DAI', decimals: 18, address: SN_DAI, dust: 10n ** 17n },
  { symbol: 'wstETH', decimals: 18, address: SN_WSTETH, dust: 10n ** 14n },
]

/** Official StarkGate L2 bridge contracts, by address. */
export const STARKGATE_BRIDGES: ReadonlyMap<string, string> = new Map([
  ['0x073314940630fd6dcda0d772d4c972c4e0a9946bef9dabf4ef84eda8ef542b82', 'StarkGate ETH bridge'],
  ['0x0594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d', 'StarkGate STRK bridge'],
  ['0x05cd48fccbfd8aa2773fe22c217e808319ffcc1c5a6a463f7d8fa2da48218196', 'StarkGate USDC.e bridge'],
  ['0x074761a8d48ce002963002becc6d9c3dd8a2a05b1075d55e5967f42296f16bd0', 'StarkGate USDT bridge'],
  ['0x07aeec4870975311a7396069033796b61cd66ed49d22a786cba12a8d76717302', 'StarkGate WBTC bridge'],
  ['0x07754236934aeaf4c29d287b94b5fde8687ba7d59466ea6b80f3f57d6467b7d6', 'StarkGate DAI bridge'],
  ['0x0088eedbe2fe3918b69ccb411713b7fa72079d4eddf291103ccbe41e78a9615c', 'StarkGate wstETH bridge'],
])

/** `address` must be normalised (0x + 64 lowercase hex). */
export function starknetToken(address: string): StarknetToken | undefined {
  return STARKNET_TOKENS.find((token) => token.address === address)
}

/** 2^120 base units or more of any token, or a trillion whole units of a known one: more than any supply, so "unlimited". */
export function isUnlimited(token: string, amount: bigint): boolean {
  if (amount >= NEAR_UNLIMITED) return true
  const known = starknetToken(token)
  return known !== undefined && amount >= 10n ** BigInt(known.decimals + 12)
}

/** `address` must be normalised. */
export function starkgateBridge(address: string): string | null {
  return STARKGATE_BRIDGES.get(address) ?? null
}
