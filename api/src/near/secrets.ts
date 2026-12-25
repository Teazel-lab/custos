import { ed25519 } from '@noble/curves/ed25519.js'
import { HttpError } from '../http'
import { base58Decode } from '../solana/bytes'
import { longDecode } from './base58'
import { BIP39_WORDS } from './bip39'
import { looseText } from './borsh'

/** Finds private keys and seed phrases in text, and lets signatures through, which NEAR writes in the same form as a key. */

const KEY_TEXT = /(ed25519|secp256k1|ml-dsa-65):([1-9A-HJ-NP-Za-km-z]{40,6000})/g
const SEED_LENGTHS = new Set([12, 15, 18, 21, 24])
/** An ML-DSA private key in bytes. Its public key is 1952 and a signature 3309, so the length alone tells them apart. */
const ML_DSA_PRIVATE = 4032
/** No other key is this long in base58. */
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
    // A byte takes at least one character, so shorter text needs no decoding. Longer than a key is a key with something behind it.
    if (type === 'ml-dsa-65') return data!.length >= ML_DSA_PRIVATE && longDecode(data!)!.length >= ML_DSA_PRIVATE
    if (data!.length > LONGEST_SHORT_KEY) return false
    return type === 'ed25519' ? isEd25519Key(data!, scan) : base58Decode(data!)?.length === 32
  })
}

/** Seed words come in fixed numbers and all from one list. An ordinary sentence of that length has a word that is not on it. */
export function isSeedPhrase(words: unknown[]): boolean {
  return SEED_LENGTHS.has(words.length) && words.every((word) => typeof word === 'string' && BIP39_WORDS.has(word.toLowerCase()))
}

export const isSecretText = (text: string, scan?: KeyScan): boolean => hasPrivateKey(text, scan) || isSeedPhrase(text.trim().split(/\s+/, 25))

/** Twelve words of three letters, and 24 of eight with room for wider gaps. */
const [SHORTEST_PHRASE, LONGEST_PHRASE] = [47, 400]

/**
 * A seed phrase as Borsh writes one: its length in 4 bytes and then the text, or the number of words and then each word the
 * same way. The bytes do not say where a text starts, so every place is tried.
 */
export function hasSeedInBorsh(bytes: Uint8Array): boolean {
  /** The length at a place, or -1 when it is not one below 65,536. */
  const sizeAt = (at: number) => (at + 4 <= bytes.length && bytes[at + 2] === 0 && bytes[at + 3] === 0 ? bytes[at]! + bytes[at + 1]! * 256 : -1)
  const textAt = (at: number, size: number) => looseText(bytes.subarray(at + 4, at + 4 + size))
  const wordsAt = (start: number, count: number): string[] => {
    const words: string[] = []
    for (let at = start; words.length < count; ) {
      const size = sizeAt(at)
      if (size < 3 || size > 8) return []
      words.push(textAt(at, size))
      at += 4 + size
    }
    return words
  }
  for (let at = 0; at + 4 < bytes.length; at++) {
    const size = sizeAt(at)
    if (size >= SHORTEST_PHRASE && size <= LONGEST_PHRASE && at + 4 + size <= bytes.length && isSeedPhrase(textAt(at, size).trim().split(/\s+/, 25))) return true
    if (SEED_LENGTHS.has(size) && isSeedPhrase(wordsAt(at + 4, size))) return true
  }
  return false
}
