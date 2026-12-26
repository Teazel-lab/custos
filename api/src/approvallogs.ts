import { CHAINS, wrappedNative } from './chains'
import { knownSpenderList, PERMIT2_ADDRESS } from './spenders'
import type { ChainId } from './types'

/**
 * Where approvals come from on chains, and for kinds of approvals, that GoPlus does not cover. Everything here is fixed:
 * the hosts, how many blocks one query spans, and how many queries there are. Nothing a caller sends changes any of it.
 *
 * The limits were read from the endpoints on 26 Dec 2026. A public node refuses a longer range, and PublicNode only answers
 * eth_getLogs for named contracts, so there the scan is limited to the main tokens.
 */
export interface LogPlan {
  /** Null is the RPC the API uses for this chain (RPC_URL_<id>, or the public one). */
  rpc: string | null
  /** Blocks per query. */
  span: number
  /** Queries, sent as one batch. */
  chunks: number
  /** Only logs of the main tokens. */
  byToken?: true
}

/** The plan every chain starts with, on its own RPC. */
export const FIRST_SPAN = 5_000

/** Tried in order after the first plan is refused, or instead of it where the public RPC is known to refuse it. */
const PLANS: Partial<Record<ChainId, readonly LogPlan[]>> = {
  97: [{ rpc: 'https://bsc-testnet.publicnode.com', span: 9_000, chunks: 1, byToken: true }],
  56: [{ rpc: 'https://bsc.publicnode.com', span: 5_000, chunks: 1, byToken: true }],
  1: [{ rpc: 'https://ethereum-rpc.publicnode.com', span: 5_000, chunks: 1, byToken: true }],
  137: [{ rpc: 'https://polygon-bor-rpc.publicnode.com', span: 5_000, chunks: 1, byToken: true }],
  8453: [{ rpc: 'https://base-rpc.publicnode.com', span: 5_000, chunks: 1, byToken: true }],
  999: [{ rpc: null, span: 1_000, chunks: 3 }, { rpc: 'https://rpc.hypurrscan.io', span: 1_000, chunks: 5 }],
  480: [{ rpc: 'https://480.rpc.thirdweb.com', span: 1_000, chunks: 5 }, { rpc: null, span: 100, chunks: 10 }],
  43114: [{ rpc: 'https://avalanche-c-chain-rpc.publicnode.com', span: 45_000, chunks: 1, byToken: true }],
  3338: [{ rpc: 'https://quicknode1.peaq.xyz', span: 10_000, chunks: 3 }],
}

export const logPlans = (chainId: ChainId): readonly LogPlan[] => PLANS[chainId] ?? []

/** BSC testnet has no token list of its own in chains.ts. Symbols read on-chain, 26 Dec 2026. */
const TESTNET_TOKENS = [
  '0x337610d27c682e347c9cd60bd4b3b107c9d34ddd', '0xae13d989dac2f0debff460ac112a837c89baa7cd',
  '0xed24fc36d5ee211ea25a80239fb8c4cfd80f12ee', '0x64544969ed7ebf5f083679233325356ebe738930',
]

/** The tokens most approvals are about: stablecoins and the wrapped native coin. */
export function mainTokens(chainId: ChainId): string[] {
  const wrapped = wrappedNative(chainId)
  return [...new Set([...CHAINS[chainId].knownTokens.map((token) => token.address), ...(wrapped ? [wrapped] : []), ...(chainId === 97 ? TESTNET_TOKENS : [])])]
}

/**
 * Pairs to ask for an allowance directly, however old it is: each main token against each spender Custos knows, Permit2
 * included. At most a few dozen, in the same batch as the other reads.
 */
export function mainPairs(chainId: ChainId): { token: string; spender: string }[] {
  const spenders = [...new Set([PERMIT2_ADDRESS, ...knownSpenderList(chainId)])]
  return mainTokens(chainId).flatMap((token) => spenders.map((spender) => ({ token, spender })))
}
