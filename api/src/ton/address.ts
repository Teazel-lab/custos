import { bytesToHex, fromBase64, hexToBytes, toBase64 } from './cell'

/**
 * TON addresses. One account has many spellings: "workchain:hash" (raw), and a 48 character form with a flag for bounceable
 * or not, a flag for test networks and a CRC16, in base64 or base64url. Inside this module an address is always raw with
 * lowercase hex, so two spellings of one account compare equal.
 */

const BOUNCEABLE = 0x11
const NON_BOUNCEABLE = 0x51
const TEST_ONLY = 0x80

export interface TonAddress {
  /** "0:" or "-1:" and 64 lowercase hex digits. */
  raw: string
  /** Null for a raw address, which does not say. */
  bounceable: boolean | null
  testOnly: boolean
}

/** CRC16 as XMODEM computes it. */
export function crc16(bytes: Uint8Array): number {
  let crc = 0
  for (const byte of bytes) {
    crc ^= byte << 8
    for (let bit = 0; bit < 8; bit++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff
  }
  return crc
}

/** Any spelling, or null when it is not an address or its checksum is wrong. */
export function parseAddress(input: unknown): TonAddress | null {
  if (typeof input !== 'string') return null
  const raw = /^(0|-?[1-9]\d{0,9}):([0-9a-fA-F]{64})$/.exec(input)
  if (raw) {
    const workchain = Number(raw[1])
    if (workchain < -0x80000000 || workchain > 0x7fffffff) return null
    return { raw: `${workchain}:${raw[2]!.toLowerCase()}`, bounceable: null, testOnly: false }
  }
  if (input.length !== 48) return null
  const bytes = fromBase64(input)
  if (bytes?.length !== 36) return null
  const tag = bytes[0]! & ~TEST_ONLY
  if (tag !== BOUNCEABLE && tag !== NON_BOUNCEABLE) return null
  if (((bytes[34]! << 8) | bytes[35]!) !== crc16(bytes.subarray(0, 34))) return null
  const workchain = bytes[1]! > 127 ? bytes[1]! - 256 : bytes[1]!
  return { raw: `${workchain}:${bytesToHex(bytes.subarray(2, 34))}`, bounceable: tag === BOUNCEABLE, testOnly: (bytes[0]! & TEST_ONLY) !== 0 }
}

/** The raw form of a mainnet address, or null. */
export function mainnetAddress(input: unknown): string | null {
  const address = parseAddress(input)
  return address && !address.testOnly ? address.raw : null
}

/** The 48 character form in base64url. An address on a workchain that does not fit in it stays raw. */
export function friendly(raw: string, bounceable: boolean): string {
  const [workchain, hash] = raw.split(':') as [string, string]
  const number = Number(workchain)
  if (number < -128 || number > 127) return raw
  const bytes = new Uint8Array(36)
  bytes[0] = bounceable ? BOUNCEABLE : NON_BOUNCEABLE
  bytes[1] = number & 255
  bytes.set(hexToBytes(hash), 2)
  const crc = crc16(bytes.subarray(0, 34))
  bytes[34] = crc >> 8
  bytes[35] = crc & 255
  return toBase64(bytes).replaceAll('+', '-').replaceAll('/', '_')
}

export const workchainOf = (raw: string): number => Number(raw.split(':')[0])

/** The address with a hash of zeros. Nobody has its key, so what goes there is gone. */
export const ZERO_ADDRESS = `0:${'0'.repeat(64)}`
