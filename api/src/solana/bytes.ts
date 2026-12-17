/**
 * Hand-written base58, base64 and compact-u16 helpers. The Worker bundle has no Solana dependency.
 * Base58 uses the Bitcoin alphabet that Solana uses for public keys, signatures and blockhashes.
 */
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
const B58_INDEX: Record<string, number> = Object.fromEntries([...B58].map((char, index) => [char, index]))

export function base58Encode(bytes: Uint8Array): string {
  let zeros = 0
  while (zeros < bytes.length && bytes[zeros] === 0) zeros++
  const digits: number[] = []
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i] as number
    for (let j = 0; j < digits.length; j++) {
      carry += (digits[j] as number) << 8
      digits[j] = carry % 58
      carry = Math.floor(carry / 58)
    }
    while (carry > 0) {
      digits.push(carry % 58)
      carry = Math.floor(carry / 58)
    }
  }
  let out = '1'.repeat(zeros)
  for (let i = digits.length - 1; i >= 0; i--) out += B58[digits[i] as number]
  return out
}

/** Null for an empty string or a character outside the alphabet. */
export function base58Decode(text: string): Uint8Array | null {
  if (text.length === 0) return null
  let zeros = 0
  while (zeros < text.length && text[zeros] === '1') zeros++
  const bytes: number[] = []
  for (let i = zeros; i < text.length; i++) {
    const value = B58_INDEX[text[i] as string]
    if (value === undefined) return null
    let carry = value
    for (let j = 0; j < bytes.length; j++) {
      carry += (bytes[j] as number) * 58
      bytes[j] = carry & 0xff
      carry >>= 8
    }
    while (carry > 0) {
      bytes.push(carry & 0xff)
      carry >>= 8
    }
  }
  const out = new Uint8Array(zeros + bytes.length)
  for (let i = 0; i < bytes.length; i++) out[out.length - 1 - i] = bytes[i] as number
  return out
}

/** A base58 string that decodes to exactly 32 bytes: a public key, program id or account address. */
export function isPubkey(text: unknown): text is string {
  if (typeof text !== 'string' || text.length < 32 || text.length > 44) return false
  return base58Decode(text)?.length === 32
}

/** Strict standard base64 with padding. Null for anything else (URL-safe, whitespace, bad length). */
export function base64Decode(text: string): Uint8Array | null {
  if (text.length === 0 || text.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(text)) return null
  try {
    const raw = atob(text)
    const out = new Uint8Array(raw.length)
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i)
    return out
  } catch {
    return null
  }
}

export function base64Encode(bytes: Uint8Array): string {
  let raw = ''
  for (const byte of bytes) raw += String.fromCharCode(byte)
  return btoa(raw)
}

/** Solana "short vec" length: 1 to 3 bytes, 7 bits each, low group first. Null when truncated or over 0xffff. */
export function readCompactU16(bytes: Uint8Array, offset: number): { value: number; next: number } | null {
  let value = 0
  for (let i = 0; i < 3; i++) {
    const byte = bytes[offset + i]
    if (byte === undefined) return null
    value |= (byte & 0x7f) << (7 * i)
    if ((byte & 0x80) === 0) {
      // Reject a non-minimal encoding, as the validator does.
      if (i > 0 && byte === 0) return null
      return value > 0xffff ? null : { value, next: offset + i + 1 }
    }
  }
  return null
}

export function writeCompactU16(value: number): number[] {
  const out: number[] = []
  let rest = value
  while (true) {
    const low = rest & 0x7f
    rest >>= 7
    if (rest === 0) {
      out.push(low)
      return out
    }
    out.push(low | 0x80)
  }
}

export function readU64(bytes: Uint8Array, offset: number): bigint | null {
  if (offset + 8 > bytes.length) return null
  let value = 0n
  for (let i = 7; i >= 0; i--) value = (value << 8n) | BigInt(bytes[offset + i] as number)
  return value
}

export function readU32(bytes: Uint8Array, offset: number): number | null {
  if (offset + 4 > bytes.length) return null
  return ((bytes[offset] as number) | ((bytes[offset + 1] as number) << 8) | ((bytes[offset + 2] as number) << 16) | ((bytes[offset + 3] as number) << 24)) >>> 0
}
