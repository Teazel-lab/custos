/**
 * Canonical, widely used spenders. An unlimited ERC-20 allowance to one of these is a WARN
 * (`unlimited_approval_known`) instead of a BLOCK. Everything else about the check still runs:
 * operator approvals stay danger, and GoPlus, ScamSniffer, and code checks on the spender still apply.
 *
 * BSC (chain 56) only. Each address was checked to have code on BSC. Keep this list short.
 */
export const PERMIT2_ADDRESS = '0x000000000022d473030f116ddee9f6b43ac78ba3'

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
])

/** The spender's name when it is on the allowlist for this chain, otherwise null. Case-insensitive. */
export function knownSpender(chainId: number, address: string | null | undefined): string | null {
  if (typeof address !== 'string') return null
  return KNOWN_SPENDERS.get(chainId)?.get(address.toLowerCase()) ?? null
}

export function isPermit2(address: string | null | undefined): boolean {
  return typeof address === 'string' && address.toLowerCase() === PERMIT2_ADDRESS
}
