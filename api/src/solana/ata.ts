import { ed25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { base58Decode, base58Encode } from './bytes'
import { ATA_PROGRAM, TOKEN_PROGRAM } from './programs'

const MARKER = new TextEncoder().encode('ProgramDerivedAddress')

/** The runtime takes an address for a program only when it is no point on the curve, so that nobody can have a key for it. */
function isOnCurve(bytes: Uint8Array): boolean {
  try {
    ed25519.Point.fromBytes(bytes, true)
    return true
  } catch {
    return false
  }
}

/**
 * The associated token account of a wallet for a mint of the SPL Token program: the program address of the seeds [wallet, token
 * program, mint] with the highest bump that is off the curve. Null when an address is not valid.
 * https://github.com/solana-program/associated-token-account/blob/main/interface/src/address.rs
 */
export function associatedAccount(wallet: string, mint: string): string | null {
  const [owner, token, coin, program] = [wallet, TOKEN_PROGRAM, mint, ATA_PROGRAM].map((address) => base58Decode(address))
  if (!owner || !token || !coin || !program) return null
  for (let bump = 255; bump >= 0; bump--) {
    const hash = sha256(Uint8Array.from([...owner, ...token, ...coin, bump, ...program, ...MARKER]))
    if (!isOnCurve(hash)) return base58Encode(hash)
  }
  return null
}
