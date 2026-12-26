import { getAddress, type Address } from 'viem'
import type { NonEvmChain } from '../../api/src/policychain'

export type ChainId = 56 | 97 | 8453 | 1 | 42161 | 137 | 5042 | 99901 | 4663 | 999 | 43114 | 10 | 480 | 3338

/** A chain of the policy and revoke pages: the number of an EVM chain, or the name of another one. */
export type AnyChain = ChainId | NonEvmChain

/** Every chain the API accepts, in display order. Only 56 and 97 have Custos contracts. */
export const CHAIN_IDS: readonly ChainId[] = [56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338]

export function isChainId(value: unknown): value is ChainId {
  return typeof value === 'number' && (CHAIN_IDS as readonly number[]).includes(value)
}

export interface ChainConfig {
  id: ChainId
  name: string
  short: string
  rpc: string
  explorer: string
  explorerName: string
  native: { name: string; symbol: string }
  /** Agent ID token. Mainnet is the soulbound registry. Testnet is MockAgentID. Null on every chain but 56 and 97. */
  agentId: Address | null
  /** False on the testnet mock, which only implements balanceOf. */
  agentIdHasHandle: boolean
  /** Null on Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium and Robinhood Chain, which have no Custos contracts. */
  hub: Address | null
  registry: Address | null
}

export const CHAINS: Record<ChainId, ChainConfig> = {
  56: {
    id: 56,
    name: 'BNB Smart Chain',
    short: 'BSC',
    rpc: 'https://bsc-dataseed.bnbchain.org',
    explorer: 'https://bscscan.com',
    explorerName: 'BscScan',
    native: { name: 'BNB', symbol: 'BNB' },
    agentId: getAddress('0x60B9262456dE011F7d15a54CdD8c48bAaa8B022F'),
    agentIdHasHandle: true,
    hub: getAddress('0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945'),
    registry: getAddress('0x062D0452187094C1B2dd546B6a793A50eBDBfd06'),
  },
  97: {
    id: 97,
    name: 'BSC Testnet',
    short: 'BSC Testnet',
    rpc: 'https://bsc-testnet.publicnode.com',
    explorer: 'https://testnet.bscscan.com',
    explorerName: 'BscScan',
    native: { name: 'BNB', symbol: 'tBNB' },
    agentId: getAddress('0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945'),
    agentIdHasHandle: false,
    hub: getAddress('0x062D0452187094C1B2dd546B6a793A50eBDBfd06'),
    registry: getAddress('0x14df99CEa96C8f0980cA0aF46CB5d30de782353A'),
  },
  8453: {
    id: 8453,
    name: 'Base',
    short: 'Base',
    rpc: 'https://mainnet.base.org',
    explorer: 'https://basescan.org',
    explorerName: 'Basescan',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  1: {
    id: 1,
    name: 'Ethereum',
    short: 'Ethereum',
    rpc: 'https://ethereum-rpc.publicnode.com',
    explorer: 'https://etherscan.io',
    explorerName: 'Etherscan',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  42161: {
    id: 42161,
    name: 'Arbitrum One',
    short: 'Arbitrum',
    rpc: 'https://arbitrum-one-rpc.publicnode.com',
    explorer: 'https://arbiscan.io',
    explorerName: 'Arbiscan',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  137: {
    id: 137,
    name: 'Polygon',
    short: 'Polygon',
    rpc: 'https://polygon-bor-rpc.publicnode.com',
    explorer: 'https://polygonscan.com',
    explorerName: 'Polygonscan',
    native: { name: 'POL', symbol: 'POL' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** Circle's Arc mainnet. USDC is the native gas token (18 decimals natively). Not the Arc testnet (5042002). */
  5042: {
    id: 5042,
    name: 'Arc',
    short: 'Arc',
    rpc: 'https://rpc.mainnet.arc.io',
    explorer: 'https://explorer.arc.io',
    explorerName: 'Arc Explorer',
    native: { name: 'USDC', symbol: 'USDC' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /**
   * Kinetiq's Elysium, the Hyperliquid L2. HYPE is the native gas token (18 decimals). Not its testnet (99801) and
   * not Vulcan Forged's Elysium (1339).
   */
  99901: {
    id: 99901,
    name: 'Elysium',
    short: 'Elysium',
    rpc: 'https://rpc.elysium.kinetiq.xyz',
    explorer: 'https://elysium.kinetiq.xyz/explorer',
    explorerName: 'Elysium Explorer',
    native: { name: 'HYPE', symbol: 'HYPE' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /**
   * Robinhood Chain, an Arbitrum Orbit L2 on Ethereum. ETH is the native gas token (18 decimals). Not its testnet
   * (46630). The public RPC is rate limited and not meant for production.
   */
  4663: {
    id: 4663,
    name: 'Robinhood Chain',
    short: 'Robinhood Chain',
    rpc: 'https://rpc.mainnet.chain.robinhood.com',
    explorer: 'https://robinhoodchain.blockscout.com',
    explorerName: 'Blockscout',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** HyperEVM, Hyperliquid's EVM. HYPE is the native gas token (18 decimals). */
  999: {
    id: 999,
    name: 'HyperEVM',
    short: 'HyperEVM',
    rpc: 'https://rpc.hyperliquid.xyz/evm',
    explorer: 'https://hyperevmscan.io',
    explorerName: 'HyperEVMScan',
    native: { name: 'HYPE', symbol: 'HYPE' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** Avalanche C-Chain. AVAX is the native gas token (18 decimals). Not Fuji (43113). */
  43114: {
    id: 43114,
    name: 'Avalanche',
    short: 'Avalanche',
    rpc: 'https://api.avax.network/ext/bc/C/rpc',
    explorer: 'https://snowtrace.io',
    explorerName: 'Snowtrace',
    native: { name: 'AVAX', symbol: 'AVAX' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** Optimism (OP Mainnet). ETH is the native gas token. */
  10: {
    id: 10,
    name: 'Optimism',
    short: 'Optimism',
    rpc: 'https://mainnet.optimism.io',
    explorer: 'https://explorer.optimism.io',
    explorerName: 'Optimism Explorer',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** World Chain, an OP Stack L2. ETH is the native gas token. */
  480: {
    id: 480,
    name: 'World Chain',
    short: 'World Chain',
    rpc: 'https://worldchain-mainnet.g.alchemy.com/public',
    explorer: 'https://worldscan.org',
    explorerName: 'Worldscan',
    native: { name: 'Ether', symbol: 'ETH' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
  /** peaq, an EVM L1 for the machine economy. PEAQ is the native gas token. Mainnet 3338, not the agung testnet (9990). */
  3338: {
    id: 3338,
    name: 'peaq',
    short: 'peaq',
    rpc: 'https://peaq-rpc.publicnode.com',
    explorer: 'https://peaq.subscan.io',
    explorerName: 'Subscan',
    native: { name: 'PEAQ', symbol: 'PEAQ' },
    agentId: null,
    agentIdHasHandle: false,
    hub: null,
    registry: null,
  },
}

export const API_BASE = 'https://api.custosprotocol.com'
export const GITHUB_URL = 'https://github.com/Teazel-lab/custos'
export const AGENT_ID_URL = 'https://docs.space.id/agent-id'

export const REPORT_REASONS = [
  { code: 1, name: 'Drainer' },
  { code: 2, name: 'Honeypot' },
  { code: 3, name: 'Phishing approval or permit' },
  { code: 4, name: 'Owner can mint or rug' },
  { code: 5, name: 'Other' },
] as const

export type ReportReason = (typeof REPORT_REASONS)[number]['code']

/** Hub and registry calls stay disabled until both addresses are set. */
export function contractsReady(chainId: ChainId): boolean {
  const chain = CHAINS[chainId]
  return chain.hub !== null && chain.registry !== null
}

export function chainHex(chainId: ChainId): string {
  return `0x${chainId.toString(16)}`
}

export function addChainParams(chainId: ChainId): {
  chainId: string
  chainName: string
  nativeCurrency: { name: string; symbol: string; decimals: number }
  rpcUrls: string[]
  blockExplorerUrls: string[]
} {
  const chain = CHAINS[chainId]
  return {
    chainId: chainHex(chainId),
    chainName: chain.name,
    nativeCurrency: { name: chain.native.name, symbol: chain.native.symbol, decimals: 18 },
    rpcUrls: [chain.rpc],
    blockExplorerUrls: [chain.explorer],
  }
}

export function bscscanAddress(chainId: ChainId, address: string): string {
  return `${CHAINS[chainId].explorer}/address/${address}`
}

export function bscscanTx(chainId: ChainId, hash: string): string {
  return `${CHAINS[chainId].explorer}/tx/${hash}`
}

export function sourcifyUrl(address: string): string {
  return `https://sourcify.dev/#/lookup/${address}`
}
