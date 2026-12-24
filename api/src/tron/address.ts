import { base58Decode, base58Encode } from '../solana/bytes'

/**
 * Tron addresses. Inside this module and in every answer an address is Base58Check (T...), the form wallets show. The node,
 * TronWeb and ABI data also use hex: 41 and 20 bytes, or the 20 bytes alone.
 */

const PREFIX = 0x41
const BASE58 = /^T[1-9A-HJ-NP-Za-km-z]{33}$/

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])

/**
 * SHA-256, synchronous. WebCrypto only has an async digest, and addresses are converted deep inside the decoder. Like
 * keccak.ts it is written here rather than added as a package; the tests compare it with WebCrypto.
 */
export function sha256(input: Uint8Array): Uint8Array {
  const length = Math.ceil((input.length + 9) / 64) * 64
  const padded = new Uint8Array(length)
  padded.set(input)
  padded[input.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(length - 8, Math.floor(input.length / 0x20000000))
  view.setUint32(length - 4, (input.length << 3) >>> 0)
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const w = new Uint32Array(64)
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  for (let offset = 0; offset < length; offset += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4)
    for (let i = 16; i < 64; i++) {
      const [x, y] = [w[i - 15]!, w[i - 2]!]
      const s0 = rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)
      const s1 = rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)
      w[i] = w[i - 16]! + s0 + w[i - 7]! + s1
    }
    let [a, b, c, d, e, f, g, last] = h as unknown as [number, number, number, number, number, number, number, number]
    for (let i = 0; i < 64; i++) {
      const t1 = (last + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i]! + w[i]!) >>> 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) >>> 0
      last = g
      g = f
      f = e
      e = (d + t1) >>> 0
      d = c
      c = b
      b = a
      a = (t1 + t2) >>> 0
    }
    ;[a, b, c, d, e, f, g, last].forEach((value, i) => (h[i] = h[i]! + value))
  }
  const out = new Uint8Array(32)
  const result = new DataView(out.buffer)
  h.forEach((value, i) => result.setUint32(i * 4, value))
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/** Bytes of an even-length hex string without 0x, or null. */
export function hexBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) return null
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

/** T... from the 21 bytes a transaction carries (0x41, then 20 bytes). Null for anything else. */
export function addressFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length !== 21 || bytes[0] !== PREFIX) return null
  const full = new Uint8Array(25)
  full.set(bytes)
  full.set(sha256(sha256(bytes)).subarray(0, 4), 21)
  return base58Encode(full)
}

/** The 21 bytes of a T... address, or null when it is malformed or its checksum is wrong. */
export function addressBytes(address: string): Uint8Array | null {
  if (!BASE58.test(address)) return null
  const full = base58Decode(address)
  if (full?.length !== 25 || full[0] !== PREFIX) return null
  const bytes = full.slice(0, 21)
  const check = sha256(sha256(bytes))
  return [0, 1, 2, 3].every((i) => full[21 + i] === check[i]) ? bytes : null
}

/** T... from the 20 bytes that ABI data, event logs and EVM tools use: 40 hex digits, with or without 0x. */
export function addressFromEvm(hex: string): string | null {
  const body = hex.replace(/^0x/, '')
  if (body.length !== 40) return null
  const bytes = hexBytes(`41${body}`)
  return bytes && addressFromBytes(bytes)
}

/** 0x and 20 bytes, for the shared calldata decoder. `address` must be a valid T... address. */
export function evmHex(address: string): string {
  return `0x${bytesToHex(addressBytes(address) as Uint8Array).slice(2)}`
}

/**
 * The one form Custos compares: T... with a valid checksum. Takes T..., hex 41... (with or without 0x) and 0x and 20 bytes.
 * Null for anything else, also for a T... address with one wrong character.
 */
export function tronAddress(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (raw.startsWith('T')) return addressBytes(raw) ? raw : null
  const hex = /^(?:0x)?(41[0-9a-fA-F]{40})$/.exec(raw)?.[1]
  if (hex) return addressFromBytes(hexBytes(hex) as Uint8Array)
  return /^0x[0-9a-fA-F]{40}$/.test(raw) ? addressFromEvm(raw) : null
}

/** 20 zero bytes: nobody has the key. Tokens and TRX sent there are gone. */
export const BLACK_HOLE = addressFromEvm('0'.repeat(40)) as string
