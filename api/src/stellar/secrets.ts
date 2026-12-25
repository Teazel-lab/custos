import { isSeedPhrase } from '../near/secrets'
import { decodeKey } from './strkey'

/**
 * Finds secret seeds and seed phrases in the text of a request. A seed is S and 55 more characters with a version byte and a
 * checksum, so an account, a contract, a hash, a signature or base64 is never taken for one. Bytes inside a transaction are
 * not searched: they can be anything, and nobody writes a seed there as text.
 */

/** The lookahead finds one at every place, also right after or before other letters. */
const SEED = /(?=(S[A-Z2-7]{55}))/g

export const hasSeed = (text: string): boolean => [...text.matchAll(SEED)].some((match) => decodeKey(match[1]!) !== null)

export const isSecretText = (text: string): boolean => hasSeed(text) || isSeedPhrase(text.trim().split(/\s+/, 25))
