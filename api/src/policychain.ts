import { addressBytes, tronAddress } from './tron/address'
import { base58Decode, isPubkey } from './solana/bytes'
import { feltHex, parseFelt } from './starknet/felt'
import { isTestnetId, knownForm } from './near/account'
import { mainnetAddress } from './ton/address'
import { normalizeAddress } from './sui/address'
import { addressOf, decodeKey } from './stellar/strkey'

/**
 * The chains next to the EVM ones that policies and revoke cover: names, native units and the one form of an address
 * each of them is stored and compared in. Pure and without imports from the Worker, because the website bundles it too:
 * the page then normalises what the user typed by itself and never takes the server's word for it.
 */

export const NON_EVM_CHAINS = ['solana', 'starknet', 'sui', 'tron', 'ton', 'near', 'stellar'] as const
export type NonEvmChain = (typeof NON_EVM_CHAINS)[number]

export interface NonEvmInfo {
  name: string
  /** The native coin, whose amount maxValuePerTx and dailyCap limit. */
  symbol: string
  /** The smallest unit, plural. Policies store whole numbers of it. */
  unit: string
  decimals: number
  /** What an address has to look like, for error messages. */
  shape: string
}

export const NON_EVM: Readonly<Record<NonEvmChain, NonEvmInfo>> = {
  solana: { name: 'Solana', symbol: 'SOL', unit: 'lamports', decimals: 9, shape: 'a base58 Solana address' },
  starknet: { name: 'Starknet', symbol: 'STRK', unit: 'fri', decimals: 18, shape: 'a Starknet address (0x and up to 64 hex digits)' },
  sui: { name: 'Sui', symbol: 'SUI', unit: 'MIST', decimals: 9, shape: 'a Sui address (0x and up to 64 hex digits)' },
  tron: { name: 'Tron', symbol: 'TRX', unit: 'sun', decimals: 6, shape: 'a Tron address (T... with a valid checksum)' },
  ton: { name: 'TON', symbol: 'GRAM', unit: 'nanograms', decimals: 9, shape: 'a TON mainnet address (UQ..., EQ... or 0:...)' },
  near: { name: 'NEAR', symbol: 'NEAR', unit: 'yoctoNEAR', decimals: 24, shape: 'a NEAR mainnet account ID' },
  stellar: { name: 'Stellar', symbol: 'XLM', unit: 'stroops', decimals: 7, shape: 'a Stellar address (G... or C... with a valid checksum)' },
}

export function isNonEvm(value: unknown): value is NonEvmChain {
  return typeof value === 'string' && (NON_EVM_CHAINS as readonly string[]).includes(value)
}

/**
 * The stored form of an address, or null when it is not one of this chain. Two spellings of one account give the same text.
 * solana base58, starknet and sui 0x + 64 lowercase hex, tron T..., ton raw 0:hex, near lowercase, stellar G... or C...
 */
export function normalizeChainAddress(chain: NonEvmChain, raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const text = raw.trim()
  switch (chain) {
    case 'solana': return isPubkey(text) ? text : null
    case 'starknet': {
      const felt = parseFelt(text)
      return felt === null ? null : feltHex(felt)
    }
    case 'sui': return normalizeAddress(text)
    case 'tron': return tronAddress(text)
    case 'ton': return mainnetAddress(text)
    case 'near': {
      const id = knownForm(text)
      return id === null || isTestnetId(id) ? null : id
    }
    case 'stellar': return addressOf(text)
  }
}

/** An address nobody has the key of. It is fine in a list, and never an agent or an owner. */
export function isZeroAddress(chain: NonEvmChain, address: string): boolean {
  const zero = (bytes: Uint8Array | null | undefined) => !!bytes && bytes.every((byte) => byte === 0)
  switch (chain) {
    case 'solana': return zero(base58Decode(address))
    case 'starknet':
    case 'sui': return /^0x0+$/.test(address)
    case 'tron': return zero(addressBytes(address)?.subarray(1))
    case 'ton': return /:0{64}$/.test(address)
    case 'near': return /^0x0{40}$|^0{64}$/.test(address)
    case 'stellar': return zero(decodeKey(address)?.payload)
  }
}
