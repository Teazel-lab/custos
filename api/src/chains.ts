import type { ChainId } from './types'

export interface NativeCoin {
  name: string
  symbol: string
}

export interface KnownToken {
  symbol: string
  address: string
}

/**
 * Per-chain facts the check must not share across networks.
 * Stablecoin addresses are the canonical contracts, lowercased.
 */
export interface ChainProfile {
  id: ChainId
  /** Display name, for messages. */
  name: string
  native: NativeCoin
  publicRpc: string
  /** GoPlus token_security covers this chain. Chain 97 is not covered. */
  tokenReputation: boolean
  /**
   * GoPlus address_security covers this chain. Where it does not on a mainnet (Arc, Elysium), spender and
   * contract reputation is a coverage gap.
   */
  addressReputation: boolean
  /**
   * GoPlus token_approval_security, nft721_approval_security and nft1155_approval_security cover this chain.
   * Where they do not (97, Arc, Elysium, Robinhood Chain), approvals come from recent logs only.
   */
  approvalReputation: boolean
  /** Honeypot.is IsHoneypot covers this chain. Where it does not, GoPlus alone covers tokens. */
  honeypot: boolean
  /**
   * A test network. Missing token data there is expected (`unsupported_on_testnet`). On a mainnet without
   * GoPlus address coverage (Arc) it is a gap: the check is incomplete and never `safe` on spender data alone.
   */
  testnet: boolean
  /** Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium and Robinhood Chain have no Custos registry. Chain 56 and chain 97 are live. */
  registry: 'live' | 'unconfigured' | 'unsupported'
  knownTokens: KnownToken[]
}

const BSC_USDT = '0x55d398326f99059ff775485246999027b3197955'
const BSC_USDC = '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d'
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const BASE_USDT = '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2'
export const ETH_USDT = '0xdac17f958d2ee523a2206206994597c13d831ec7'
export const ETH_USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
export const ETH_DAI = '0x6b175474e89094c44da98b954eedeac495271d0f'
export const ETH_WETH = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2'
export const ARB_USDT = '0xfd086bc7cd5c481dcc9c85ebe478a1c0b69fcbb9'
/** Native USDC issued by Circle on Arbitrum. */
export const ARB_USDC = '0xaf88d065e77c8cc2239327c5edb3a432268e5831'
/** Bridged USDC.e on Arbitrum. */
export const ARB_USDCE = '0xff970a61a04b1ca14834a43f5de4533ebddb5cc8'
export const ARB_DAI = '0xda10009cbd5d07dd0cecc66161fc93d7c9000da1'
export const ARB_WETH = '0x82af49447d8a07e3bd95bd0d56f35241523fbab1'
export const POLYGON_USDT = '0xc2132d05d31c914a87c6611c10748aeb04b58e8f'
/** Native USDC issued by Circle on Polygon PoS. */
export const POLYGON_USDC = '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359'
/** Bridged USDC.e on Polygon PoS. */
export const POLYGON_USDCE = '0x2791bca1f2de4661ed88a30c99a7a9449aa84174'
export const POLYGON_DAI = '0x8f3cf7ad23cd3cadbd9735aff958023239c6a063'
export const POLYGON_WETH = '0x7ceb23fd6bc0add59e62ac25578270cff1b9f619'
/** Wrapped POL (formerly WMATIC). */
export const POLYGON_WPOL = '0x0d500b1d8e8ef31e21c99d1db9a6444d3adf1270'
/** Circle Arc mainnet. USDC is the native gas token (18 decimals natively); this ERC-20 interface uses 6. */
export const ARC_USDC = '0x3600000000000000000000000000000000000000'
export const ARC_EURC = '0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1'
export const ARC_CIRBTC = '0x171a4217b86a807a64eb94757db6849fb4bdbaa0'
export const ARC_WETH = '0x128cc466b61f542da60c70e3aa11c10e19b84edb'
/** Kinetiq's Elysium (Hyperliquid L2). WHYPE and USDC from elysium.kinetiq.xyz/docs/contract-addresses. */
export const ELYSIUM_WHYPE = '0xba876237b0f021a6c6d852d6c26e107997cc5e81'
export const ELYSIUM_USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65'
/** Robinhood Chain. WETH and USDG from docs.robinhood.com/chain/contracts (symbols and decimals read on-chain). */
export const ROBINHOOD_WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'
export const ROBINHOOD_USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'

export const CHAINS: Record<ChainId, ChainProfile> = {
  56: {
    id: 56,
    name: 'BNB Smart Chain',
    native: { name: 'BNB', symbol: 'BNB' },
    publicRpc: 'https://bsc.publicnode.com',
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: true,
    honeypot: true,
    registry: 'live',
    testnet: false,
    knownTokens: [
      { symbol: 'USDT', address: BSC_USDT },
      { symbol: 'USDC', address: BSC_USDC },
    ],
  },
  97: {
    id: 97,
    name: 'BSC testnet',
    native: { name: 'BNB', symbol: 'tBNB' },
    publicRpc: 'https://bsc-testnet.publicnode.com',
    tokenReputation: false,
    addressReputation: false,
    approvalReputation: false,
    honeypot: false,
    registry: 'live',
    testnet: true,
    knownTokens: [],
  },
  8453: {
    id: 8453,
    name: 'Base',
    native: { name: 'Ether', symbol: 'ETH' },
    publicRpc: 'https://mainnet.base.org',
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: true,
    honeypot: true,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'USDC', address: BASE_USDC },
      { symbol: 'USDT', address: BASE_USDT },
    ],
  },
  1: {
    id: 1,
    name: 'Ethereum',
    native: { name: 'Ether', symbol: 'ETH' },
    publicRpc: 'https://ethereum-rpc.publicnode.com',
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: true,
    honeypot: true,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'USDT', address: ETH_USDT },
      { symbol: 'USDC', address: ETH_USDC },
      { symbol: 'DAI', address: ETH_DAI },
      { symbol: 'WETH', address: ETH_WETH },
    ],
  },
  42161: {
    id: 42161,
    name: 'Arbitrum One',
    native: { name: 'Ether', symbol: 'ETH' },
    publicRpc: 'https://arbitrum-one-rpc.publicnode.com',
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: true,
    // Honeypot.is supports Ethereum, BSC and Base only (docs.honeypot.is/chains). GoPlus covers tokens here.
    honeypot: false,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'USDT', address: ARB_USDT },
      { symbol: 'USDC', address: ARB_USDC },
      { symbol: 'USDC.e', address: ARB_USDCE },
      { symbol: 'DAI', address: ARB_DAI },
      { symbol: 'WETH', address: ARB_WETH },
    ],
  },
  137: {
    id: 137,
    name: 'Polygon',
    native: { name: 'POL', symbol: 'POL' },
    publicRpc: 'https://polygon-bor-rpc.publicnode.com',
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: true,
    honeypot: false,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'USDT', address: POLYGON_USDT },
      { symbol: 'USDC', address: POLYGON_USDC },
      { symbol: 'USDC.e', address: POLYGON_USDCE },
      { symbol: 'DAI', address: POLYGON_DAI },
      { symbol: 'WETH', address: POLYGON_WETH },
      { symbol: 'WPOL', address: POLYGON_WPOL },
    ],
  },
  5042: {
    id: 5042,
    name: 'Arc',
    native: { name: 'USD Coin', symbol: 'USDC' },
    publicRpc: 'https://rpc.mainnet.arc.io',
    // GoPlus supported_chains (checked 17 Dec 2026) lists Arc for token_security only, not for
    // address_security, approval_security or token_approval_security. Honeypot.is answers "Invalid chain".
    // addressDataMissing() marks spender and contract reputation as a gap instead of passing it.
    tokenReputation: true,
    addressReputation: false,
    approvalReputation: false,
    honeypot: false,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'USDC', address: ARC_USDC },
      { symbol: 'EURC', address: ARC_EURC },
      { symbol: 'cirBTC', address: ARC_CIRBTC },
      { symbol: 'WETH', address: ARC_WETH },
    ],
  },
  /**
   * Kinetiq's Elysium, the Hyperliquid L2 (Arbitrum Orbit settling to HyperEVM). Mainnet 99901, not the testnet
   * (99801) and not Vulcan Forged's Elysium (1339). HYPE is the native gas token (18 decimals).
   */
  99901: {
    id: 99901,
    name: 'Elysium',
    native: { name: 'HYPE', symbol: 'HYPE' },
    publicRpc: 'https://rpc.elysium.kinetiq.xyz',
    // GoPlus supported_chains (checked 17 Dec 2026) does not list 99901 and Honeypot.is answers "Invalid chain".
    // tokenDataMissing() and addressDataMissing() mark token, spender and contract reputation as gaps.
    tokenReputation: false,
    addressReputation: false,
    approvalReputation: false,
    honeypot: false,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'WHYPE', address: ELYSIUM_WHYPE },
      { symbol: 'USDC', address: ELYSIUM_USDC },
    ],
  },
  /**
   * Robinhood Chain, an Arbitrum Orbit L2 settling to Ethereum. Mainnet 4663, not the testnet (46630). ETH is the
   * native gas token (18 decimals). The public RPC is rate limited and not meant for production.
   */
  4663: {
    id: 4663,
    name: 'Robinhood Chain',
    native: { name: 'Ether', symbol: 'ETH' },
    publicRpc: 'https://rpc.mainnet.chain.robinhood.com',
    // GoPlus supported_chains (checked 17 Dec 2026) lists 4663 for token_security and address_security, not for
    // token_approval_security or the NFT approval feeds. Honeypot.is answers "Invalid chain".
    tokenReputation: true,
    addressReputation: true,
    approvalReputation: false,
    honeypot: false,
    registry: 'unsupported',
    testnet: false,
    knownTokens: [
      { symbol: 'WETH', address: ROBINHOOD_WETH },
      { symbol: 'USDG', address: ROBINHOOD_USDG },
    ],
  },
}

/** Every chain the API accepts, in numeric order. */
export const CHAIN_IDS: readonly ChainId[] = [1, 56, 97, 137, 4663, 5042, 8453, 42161, 99901]

/** "1, 56, 97, 137, 4663, 5042, 8453, 42161, or 99901", for error messages. */
export const CHAIN_LIST = `${CHAIN_IDS.slice(0, -1).join(', ')}, or ${CHAIN_IDS[CHAIN_IDS.length - 1]}`

export const CHAIN_ERROR = `chainId must be ${CHAIN_LIST}.`

export function isChainId(value: unknown): value is ChainId {
  return typeof value === 'number' && (CHAIN_IDS as readonly number[]).includes(value)
}

/** A chain id from a path or query string. Null when it is not a supported chain. */
export function chainFromString(raw: string | null | undefined): ChainId | null {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,5}$/.test(raw)) return null
  const n = Number(raw)
  return isChainId(n) ? n : null
}

export function chainProfile(chainId: ChainId): ChainProfile {
  return CHAINS[chainId]
}

export function nativeSymbol(chainId: ChainId): string {
  return CHAINS[chainId].native.symbol
}

/** A canonical stablecoin. It is not "unknown" when GoPlus has no row for it. */
export function knownToken(chainId: ChainId, address: string): KnownToken | undefined {
  const wanted = address.toLowerCase()
  return CHAINS[chainId].knownTokens.find((token) => token.address === wanted)
}

/**
 * A mainnet whose tokens GoPlus does not cover (Elysium; Arc has GoPlus token_security). A token in the
 * transaction there is a coverage gap: the result is incomplete and never `safe` on that basis.
 */
export function tokenDataMissing(chainId: ChainId): boolean {
  const profile = CHAINS[chainId]
  return !profile.tokenReputation && !profile.testnet
}

/**
 * A mainnet where GoPlus address security is unavailable (Arc, Elysium). An allowance spender or a contract
 * `to` there is a coverage gap: the result is incomplete and never `safe` on that basis.
 */
export function addressDataMissing(chainId: ChainId): boolean {
  const profile = CHAINS[chainId]
  return !profile.addressReputation && !profile.testnet
}
