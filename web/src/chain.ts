import { createPublicClient, defineChain, encodeFunctionData, getAddress, http, isAddress, type Address } from 'viem'
import { arbitrum, arc, avalanche, base, bsc, bscTestnet, hyperEvm, mainnet, optimism, polygon, worldchain } from 'viem/chains'
import { agentIdAbi, hubAbi, registryAbi } from './abi'
import { CHAINS, type ChainId, type ReportReason } from './config'
import { sendTransaction, walletError, type Eip1193Provider } from './wallet'

export interface AgentRead {
  balance: bigint
  handle: string | null
  holds: boolean
}

/** Kinetiq's Elysium (Hyperliquid L2). viem has no definition for it. */
const elysium = defineChain({
  id: 99901,
  name: 'Elysium',
  nativeCurrency: { name: 'HYPE', symbol: 'HYPE', decimals: 18 },
  rpcUrls: { default: { http: [CHAINS[99901].rpc] } },
  blockExplorers: { default: { name: CHAINS[99901].explorerName, url: CHAINS[99901].explorer } },
})

/** Robinhood Chain (Arbitrum Orbit L2 on Ethereum). Defined here so it does not depend on the viem version. */
const robinhoodChain = defineChain({
  id: 4663,
  name: 'Robinhood Chain',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [CHAINS[4663].rpc] } },
  blockExplorers: { default: { name: CHAINS[4663].explorerName, url: CHAINS[4663].explorer } },
})

/** peaq mainnet (3338). Defined here so it does not depend on the viem version. */
const peaq = defineChain({
  id: 3338,
  name: 'peaq',
  nativeCurrency: { name: 'PEAQ', symbol: 'PEAQ', decimals: 18 },
  rpcUrls: { default: { http: [CHAINS[3338].rpc] } },
  blockExplorers: { default: { name: CHAINS[3338].explorerName, url: CHAINS[3338].explorer } },
})

const VIEM_CHAINS = { 56: bsc, 97: bscTestnet, 8453: base, 1: mainnet, 42161: arbitrum, 137: polygon, 5042: arc, 99901: elysium, 4663: robinhoodChain, 999: hyperEvm, 43114: avalanche, 10: optimism, 480: worldchain, 3338: peaq } as const

export function publicClient(chainId: ChainId) {
  const chain = CHAINS[chainId]
  return createPublicClient({
    chain: VIEM_CHAINS[chainId],
    transport: http(chain.rpc),
  })
}

export async function readAgent(chainId: ChainId, account: Address): Promise<AgentRead> {
  const chain = CHAINS[chainId]
  if (!chain.agentId) return { balance: 0n, handle: null, holds: false }
  const client = publicClient(chainId)
  const balance = await client.readContract({
    address: chain.agentId,
    abi: agentIdAbi,
    functionName: 'balanceOf',
    args: [account],
  })
  let handle: string | null = null
  if (chain.agentIdHasHandle && balance > 0n) {
    try {
      const read = await client.readContract({
        address: chain.agentId,
        abi: agentIdAbi,
        functionName: 'handleOf',
        args: [account],
      })
      handle = read.length > 0 ? read : null
    } catch {
      handle = null
    }
  }
  return { balance, handle, holds: balance > 0n }
}

/** Null means the hub address is still empty, not that the wallet is unprotected. */
export async function readProtected(chainId: ChainId, account: Address): Promise<boolean | null> {
  const hub = CHAINS[chainId].hub
  if (!hub) return null
  return publicClient(chainId).readContract({
    address: hub,
    abi: hubAbi,
    functionName: 'isProtected',
    args: [account],
  })
}

export async function activateWallet(provider: Eip1193Provider, account: Address, chainId: ChainId): Promise<string> {
  const hub = CHAINS[chainId].hub
  if (!hub) throw new Error('This chain has no Custos hub.')
  const data = encodeFunctionData({ abi: hubAbi, functionName: 'activate' })
  return sendTransaction(provider, account, hub, data, chainId)
}

export async function reportTarget(
  provider: Eip1193Provider,
  account: Address,
  chainId: ChainId,
  target: string,
  reason: ReportReason,
): Promise<string> {
  const registry = CHAINS[chainId].registry
  if (!registry) throw new Error('This chain has no Custos registry.')
  const normalized = validateReportTarget(target)
  let already = false
  try {
    already = await publicClient(chainId).readContract({
      address: registry,
      abi: registryAbi,
      functionName: 'hasReported',
      args: [account, normalized],
    })
  } catch (err) {
    throw new Error(`Could not read whether you already reported this address. ${walletError(err)}`)
  }
  if (already) throw new Error('You already have an active report on this address. Retract it before filing another.')
  const data = encodeFunctionData({
    abi: registryAbi,
    functionName: 'report',
    args: [normalized, reason],
  })
  return sendTransaction(provider, account, registry, data, chainId)
}

const ZERO_ADDRESS = getAddress('0x0000000000000000000000000000000000000000')

/** Rejects a missing or zero target before any transaction is built. */
export function validateReportTarget(target: string): Address {
  if (!isAddress(target)) throw new Error('Enter the address to report.')
  const normalized = getAddress(target)
  if (normalized === ZERO_ADDRESS) throw new Error('The zero address cannot be reported.')
  return normalized
}

export function chainError(err: unknown): string {
  return walletError(err)
}
