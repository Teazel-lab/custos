import { secp256k1 } from '@noble/curves/secp256k1.js'
import { hexToBytes, keccak256 } from './keccak'

/** The 20-byte address (0x, lowercase) whose key signed `digest`, or null when the 65-byte r, s, v signature is malformed. */
export function recoverAddress(digest: Uint8Array, signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null
  const bytes = hexToBytes(signature)
  let v = bytes[64]!
  if (v >= 27) v -= 27
  if (v !== 0 && v !== 1) return null
  try {
    // noble's recovered format is [recovery, r, s].
    const sig = new Uint8Array(65)
    sig[0] = v
    sig.set(bytes.subarray(0, 64), 1)
    const pub = secp256k1.recoverPublicKey(sig, digest, { prehash: false })
    const uncompressed = secp256k1.Point.fromBytes(pub).toBytes(false)
    return '0x' + keccak256(uncompressed.subarray(1)).slice(26)
  } catch {
    return null
  }
}
