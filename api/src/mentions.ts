import { strip0x } from './abi'

/**
 * Finds a listed address in what Custos has in hand but does not decode, such as the data of an unknown call. 20 or 32 bytes are
 * never the same by chance, so a hit is a mention. It says that the address is there, not what it gets, and only a blocklist asks.
 */

export const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Below this an address could just as well be an amount or an index in the same data. */
const NUMBERS = 1n << 64n
export const isNumberLike = (hex: string): boolean => BigInt(`0x${strip0x(hex)}`) < NUMBERS

/** At any byte, because calls inside a call and packed routes do not keep to whole words. */
export function isWrittenIn(data: string, address: string): boolean {
  const wanted = strip0x(address).toLowerCase()
  if (isNumberLike(wanted)) return false
  const hex = strip0x(data).toLowerCase()
  for (let at = hex.indexOf(wanted); at >= 0; at = hex.indexOf(wanted, at + 1)) if (at % 2 === 0) return true
  return false
}
