import { strip0x } from './abi'

/**
 * Finds a listed address in what Custos has in hand but does not decode, such as the data of an unknown call. 20 or 32 bytes are
 * never the same by chance, so a hit is a mention. It says that the address is there, not what it gets, and only a blocklist asks.
 */

export const hexOf = (bytes: Uint8Array): string => Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')

/** Below this an address could just as well be an amount or an index in the same data. */
const NUMBERS = 1n << 64n
export const isNumberLike = (hex: string): boolean => BigInt(`0x${strip0x(hex)}`) < NUMBERS

/**
 * Searches parts of a transaction, given in hex, for an address, also in hex. It counts at any byte, because calls inside a call and
 * packed routes do not keep to whole words, and as text too: bridges take their receiver that way. Hex digits in a text count in any
 * case and with or without 0x. `written` is the address as this chain writes it, when that is not hex. No amount looks like that.
 */
export function searchIn(parts: readonly string[]): (address: string, written?: string) => boolean {
  const all = parts.map((part) => strip0x(part).toLowerCase())
  // Made once, because the same parts are searched for every address on a list.
  let texts: { text: string; lower: string }[] | null = null
  const isAtByte = (hex: string, wanted: string): boolean => {
    for (let at = hex.indexOf(wanted); at >= 0; at = hex.indexOf(wanted, at + 1)) if (at % 2 === 0) return true
    return false
  }
  return (address, written) => {
    const wanted = strip0x(address).toLowerCase()
    const isNumber = isNumberLike(wanted)
    if (!isNumber && all.some((hex) => isAtByte(hex, wanted))) return true
    texts ??= all.map((hex) => { const text = hex.replace(/../g, (pair) => String.fromCharCode(Number.parseInt(pair, 16))); return { text, lower: text.toLowerCase() } })
    return texts.some(({ text, lower }) => (!isNumber && lower.includes(wanted)) || (written !== undefined && text.includes(written)))
  }
}
