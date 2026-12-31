import type { Address } from 'viem'
import { CHAINS } from './config'
import type { Eip1193Provider } from './wallet'

/**
 * What an address is on Base, for the billing page. When there is code at the address of the payer, USDC asks that code
 * about the signature of an x402 payment, and the code of many smart wallets refuses it. So the page looks at the code
 * before it asks for such a signature.
 *   - plain: no code. The key of the wallet signs, and USDC checks that itself.
 *   - delegated: a wallet with a key that also runs the code of a contract (EIP-7702).
 *   - contract: a wallet that is a contract.
 *   - unknown: the code could not be read.
 */
export type WalletKind = 'plain' | 'delegated' | 'contract' | 'unknown'

/** For each of the two places that are asked. A payment waits for the answer. */
const READ_MS = 4_000

export function kindOfCode(code: unknown): WalletKind {
  if (typeof code !== 'string' || !/^0x[0-9a-f]*$/i.test(code)) return 'unknown'
  if (code === '0x' || code === '0x0') return 'plain'
  return /^0xef0100/i.test(code) ? 'delegated' : 'contract'
}

/**
 * Whether the page lets the wallet pay with a normal transfer only. That is so for every smart wallet, because the code of a
 * few accepts the signature, as the smart accounts of MetaMask do, but this page cannot tell which. Not for an unknown one:
 * a signature that is refused costs nothing.
 */
export const needsTransfer = (kind: WalletKind | null): boolean => kind === 'delegated' || kind === 'contract'

/** Asks the wallet when it is on Base. Otherwise, or when it gives no answer, asks the public RPC of Base. Never throws. */
export async function readWalletKind(provider: Eip1193Provider, account: Address, isOnBase: boolean, ms = READ_MS): Promise<WalletKind> {
  const params = [account, 'latest']
  const places = [...(isOnBase ? [() => provider.request({ method: 'eth_getCode', params })] : []), () => publicCode(params)]
  for (const ask of places) {
    const kind = kindOfCode(await answerWithin(ms, ask))
    if (kind !== 'unknown') return kind
  }
  return 'unknown'
}

/** public/_headers has to allow this host. */
async function publicCode(params: unknown[]): Promise<unknown> {
  const response = await fetch(CHAINS[8453].rpc, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params }),
    credentials: 'omit',
  })
  return ((await response.json()) as { result?: unknown } | null)?.result
}

/** Null for an error, and for an answer that takes too long. */
async function answerWithin(ms: number, ask: () => Promise<unknown>): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), ms) })
  try {
    return await Promise.race([ask(), late])
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}
