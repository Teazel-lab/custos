import { ed25519 } from '@noble/curves/ed25519.js'
import { HttpError } from '../http'
import { base58Decode } from '../solana/bytes'
import { BIP39_WORDS } from './bip39'

/** Finds private keys and seed phrases in text, and lets signatures through, which NEAR writes in the same form as a key. */

const KEY_TEXT = /(ed25519|secp256k1|ml-dsa-65):([1-9A-HJ-NP-Za-km-z]{40,6000})/g
const SEED_LENGTHS = new Set([12, 15, 18, 21, 24])
/** A public ML-DSA key is 1952 bytes, and its private key 4032. No other key is this long in base58. */
const LONGEST_SHORT_KEY = 100
/** The order of the ed25519 group. The second half of a signature is a number below it. */
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n
/** Each one costs a fifth of a millisecond. The most in 3,469 real transactions was 4. */
export const MAX_SIGNATURES = 64

/** What was found out about each text of 64 bytes in one request, so that none is worked on twice. */
export type KeyScan = Map<string, boolean>

/**
 * An ed25519 private key is 32 secret bytes and the public key that belongs to them. A signature has the same length, but its
 * second half is another number, so the two are told apart by deriving the public key. A second half that is too large for
 * a signature is refused without that: it can be a real key with a damaged public half, which some wallets still accept.
 */
function isSecretKey(bytes: Uint8Array): boolean {
  const second = bytes.subarray(32)
  if (second.reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n) >= ORDER) return true
  const derived = ed25519.getPublicKey(bytes.subarray(0, 32))
  return derived.every((byte, i) => byte === second[i])
}

function isEd25519Key(data: string, scan: KeyScan): boolean {
  const known = scan.get(data)
  if (known !== undefined) return known
  const bytes = base58Decode(data)
  if (bytes?.length !== 64) return false
  if (scan.size >= MAX_SIGNATURES) throw new HttpError(400, `Custos reads at most ${MAX_SIGNATURES} different signatures in one request.`)
  const found = isSecretKey(bytes)
  scan.set(data, found)
  return found
}

/** A NEAR private key looks like a public one with other bytes: 64 for ed25519, 32 for secp256k1. */
export function hasPrivateKey(text: string, scan: KeyScan = new Map()): boolean {
  return [...text.matchAll(KEY_TEXT)].some(([, type, data]) => {
    if (type === 'ml-dsa-65') return data!.length > 3_000
    if (data!.length > LONGEST_SHORT_KEY) return false
    return type === 'ed25519' ? isEd25519Key(data!, scan) : base58Decode(data!)?.length === 32
  })
}

/** Seed words come in fixed numbers and all from one list. An ordinary sentence of that length has a word that is not on it. */
export function isSeedPhrase(words: unknown[]): boolean {
  return SEED_LENGTHS.has(words.length) && words.every((word) => typeof word === 'string' && BIP39_WORDS.has(word.toLowerCase()))
}

export const isSecretText = (text: string, scan?: KeyScan): boolean => hasPrivateKey(text, scan) || isSeedPhrase(text.trim().split(/\s+/, 25))
