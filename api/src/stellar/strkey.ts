import { concat } from './xdr'

/**
 * StrKey (SEP-23): base32 of a version byte, the key and a CRC16 checksum. The first letter comes from the version byte.
 * G account, M account with an id, C contract, W contract with an id, S secret seed, T hash of a transaction that may run
 * without a signature, X hash of a secret, P signed payload, L liquidity pool, B claimable balance.
 */

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
/** The value of each character, by its code. */
const DIGIT = Uint8Array.from({ length: 128 }, (_, code) => Math.max(ALPHABET.indexOf(String.fromCharCode(code)), 0))
const VERSION = { G: 6 << 3, M: 12 << 3, C: 2 << 3, W: 22 << 3, S: 18 << 3, T: 19 << 3, X: 23 << 3, P: 15 << 3, L: 11 << 3, B: 1 << 3 } as const
export type KeyKind = keyof typeof VERSION
const SIZE: Readonly<Record<KeyKind, readonly [min: number, max: number]>> = {
  G: [32, 32], M: [40, 40], C: [32, 32], W: [40, 40], S: [32, 32], T: [32, 32], X: [32, 32], P: [40, 100], L: [32, 32], B: [33, 33],
}
/** The longest one, a signed payload of 64 bytes. */
export const MAX_STRKEY = 165

const CRC = Uint16Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 8
  for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1
  return crc
})

function crc16(bytes: Uint8Array): number {
  let crc = 0
  for (const byte of bytes) crc = ((crc << 8) & 0xffff) ^ CRC[(crc >> 8) ^ byte]!
  return crc
}

function base32(bytes: Uint8Array): string {
  let text = ''
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = ((value << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      text += ALPHABET[(value >> bits) & 31]
    }
  }
  return bits > 0 ? text + ALPHABET[(value << (5 - bits)) & 31] : text
}

export function encodeKey(kind: KeyKind, payload: Uint8Array): string {
  const body = concat(Uint8Array.of(VERSION[kind]), payload)
  const crc = crc16(body)
  return base32(concat(body, Uint8Array.of(crc & 255, crc >> 8)))
}

/** Null unless the text is exactly what encodeKey() gives: right length, version, checksum and no loose bits at the end. */
export function decodeKey(text: string): { kind: KeyKind; payload: Uint8Array } | null {
  const kind = text[0] as KeyKind
  if (text.length > MAX_STRKEY || !Object.hasOwn(VERSION, kind) || !/^[A-Z2-7]+$/.test(text)) return null
  const bytes = new Uint8Array(Math.floor((text.length * 5) / 8))
  let at = 0
  let bits = 0
  let value = 0
  for (let i = 0; i < text.length; i++) {
    value = ((value << 5) | DIGIT[text.charCodeAt(i)]!) & 0xfff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      bytes[at++] = (value >> bits) & 255
    }
  }
  const [min, max] = SIZE[kind]
  const [size, isWhole] = [bytes.length - 3, text.length === Math.ceil((bytes.length * 8) / 5) && (value & ((1 << bits) - 1)) === 0]
  if (size < min || size > max || !isWhole || bytes[0] !== VERSION[kind] || crc16(bytes.subarray(0, -2)) !== bytes.at(-2)! + bytes.at(-1)! * 256) return null
  const payload = bytes.slice(1, -2)
  if (kind === 'B' && payload[0] !== 0) return null
  if (kind === 'P') {
    const size = new DataView(payload.buffer).getUint32(32)
    if (size === 0 || size > 64 || payload.length !== 36 + Math.ceil(size / 4) * 4 || payload.subarray(36 + size).some((byte) => byte !== 0)) return null
  }
  return { kind, payload }
}

/** The account or contract itself, without the id a muxed address adds. Null for anything that is not an address of one. */
export function addressOf(text: string): string | null {
  const found = decodeKey(text)
  if (!found) return null
  if (found.kind === 'G' || found.kind === 'C') return text
  // The key comes first in a StrKey, and the id after it.
  if (found.kind === 'M') return encodeKey('G', found.payload.slice(0, 32))
  return found.kind === 'W' ? encodeKey('C', found.payload.slice(0, 32)) : null
}

/** The 32 bytes of an account or contract. */
export const keyBytes = (id: string): Uint8Array => decodeKey(id)!.payload

export const isContract = (id: string): boolean => id.startsWith('C')

/** GA5ZSE…K4KZVN. Scammers make addresses that share a few characters at each end, so it shows more than wallets do. */
export const shortId = (id: string): string => (id.length > 20 ? `${id.slice(0, 6)}…${id.slice(-6)}` : id)
