/**
 * Canonical, widely used spenders. An unlimited ERC-20 allowance to one of these is a WARN
 * (`unlimited_approval_known`) instead of a BLOCK. Everything else about the check still runs:
 * operator approvals stay danger, and GoPlus, ScamSniffer, and code checks on the spender still apply.
 *
 * BSC (chain 56): each address was checked to have code on BSC. Ethereum (1), Arbitrum One (42161) and
 * Polygon (137): each address is from the official Uniswap deployment pages
 * (developers.uniswap.org/contracts/v2|v3|v4 deployments) or, for QuickSwap, docs.quickswap.exchange.
 * Elysium (99901) lists Permit2 only (elysium.kinetiq.xyz/docs/contract-addresses). Robinhood Chain (4663) lists Permit2 only (docs.robinhood.com/chain/contracts). HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480) and peaq (3338) list Permit2 only (canonical address, code verified on-chain). Base and Arc (5042) have none yet. Keep this list short.
 */
export const PERMIT2_ADDRESS = '0x000000000022d473030f116ddee9f6b43ac78ba3'
/** Same address on Ethereum, Arbitrum One and Polygon. */
const UNISWAP_V3_SWAP_ROUTER = '0xe592427a0aece92de3edee1f18e0157c05861564'
const UNISWAP_SWAP_ROUTER_02 = '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45'

const KNOWN_SPENDERS = new Map<number, Map<string, string>>([
  [
    56,
    new Map([
      ['0x10ed43c718714eb63d5aa57b78b54704e256024e', 'PancakeSwap V2 Router'],
      ['0x1b81d678ffb9c0263b24a97847620c99d213eb14', 'PancakeSwap V3 SwapRouter'],
      ['0x13f4ea83d0bd40e75c8222255bc855a974568dd4', 'PancakeSwap Smart Router'],
      // Listed for the Permit2 path: it is the spender in Permit2 approve/permit calls. It pulls tokens
      // through Permit2, never through an ERC-20 allowance, so a direct ERC-20 approve to it is unused
      // and harmless.
      ['0x1a0a18ac4becddbd6389559687d1a73d8927e416', 'PancakeSwap Universal Router'],
      [PERMIT2_ADDRESS, 'Uniswap Permit2'],
    ]),
  ],
  [
    1,
    new Map([
      ['0x7a250d5630b4cf539739df2c5dacb4c659f2488d', 'Uniswap V2 Router'],
      [UNISWAP_V3_SWAP_ROUTER, 'Uniswap V3 SwapRouter'],
      [UNISWAP_SWAP_ROUTER_02, 'Uniswap SwapRouter02'],
      ['0x66a9893cc07d91d95644aedd05d03f95e1dba8af', 'Uniswap Universal Router'],
      [PERMIT2_ADDRESS, 'Uniswap Permit2'],
    ]),
  ],
  [
    42161,
    new Map([
      ['0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24', 'Uniswap V2 Router'],
      [UNISWAP_V3_SWAP_ROUTER, 'Uniswap V3 SwapRouter'],
      [UNISWAP_SWAP_ROUTER_02, 'Uniswap SwapRouter02'],
      ['0xa51afafe0263b40edaef0df8781ea9aa03e381a3', 'Uniswap Universal Router'],
      [PERMIT2_ADDRESS, 'Uniswap Permit2'],
    ]),
  ],
  [
    137,
    new Map([
      ['0xedf6066a2b290c185783862c7f4776a2c8077ad1', 'Uniswap V2 Router'],
      [UNISWAP_V3_SWAP_ROUTER, 'Uniswap V3 SwapRouter'],
      [UNISWAP_SWAP_ROUTER_02, 'Uniswap SwapRouter02'],
      ['0x1095692a6237d83c6a72f3f5efedb9a670c49223', 'Uniswap Universal Router'],
      [PERMIT2_ADDRESS, 'Uniswap Permit2'],
      ['0xa5e0829caced8ffdd4de3c43696c57f7d7a678ff', 'QuickSwap V2 Router'],
      ['0xf5b509bb0909a69b1c207e495f687a596c168e12', 'QuickSwap V3 SwapRouter'],
    ]),
  ],
  // Elysium (99901): Permit2 only, listed on elysium.kinetiq.xyz/docs/contract-addresses. No routers.
  [99901, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  // Robinhood Chain (4663): Permit2 only, listed on docs.robinhood.com/chain/contracts. No routers.
  [4663, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  // HyperEVM (999), Avalanche C-Chain (43114), Optimism (10) and World Chain (480): the canonical Permit2 has contract code on each (checked on-chain, 17 Dec 2026). No routers.
  [999, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  [43114, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  [10, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  [480, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
  // peaq (3338): the canonical Permit2 has contract code (9152 bytes, checked on-chain, 17 Dec 2026). No routers.
  [3338, new Map([[PERMIT2_ADDRESS, 'Uniswap Permit2']])],
])

/** Every listed spender of a chain. */
export const knownSpenderList = (chainId: number): string[] => [...(KNOWN_SPENDERS.get(chainId)?.keys() ?? [])]

/** The spender's name when it is on the allowlist for this chain, otherwise null. Case-insensitive. */
export function knownSpender(chainId: number, address: string | null | undefined): string | null {
  if (typeof address !== 'string') return null
  return KNOWN_SPENDERS.get(chainId)?.get(address.toLowerCase()) ?? null
}

export function isPermit2(address: string | null | undefined): boolean {
  return typeof address === 'string' && address.toLowerCase() === PERMIT2_ADDRESS
}
