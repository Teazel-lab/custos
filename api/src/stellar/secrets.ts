import { isSeedPhrase } from '../near/secrets'
import { decodeKey } from './strkey'

/**
 * Finds secret seeds and seed phrases in the text of a request. A seed is S and 55 more characters with a version byte and a
 * checksum, so an account, a contract, a hash, a signature or base64 is never taken for one. Bytes inside a transaction are
 * not searched: they can be anything, and nobody writes a seed there as text.
 */

/**
 * The lookahead finds one at every place, also right after or before other letters. The version byte fixes the first letter
 * and three bits of the second one, so that is always A to D.
 */
const SEED = /S(?=([A-D][A-Z2-7]{54}))/g

export function hasSeed(text: string): boolean {
  let last = ''
  for (const match of text.matchAll(SEED)) {
    const rest = match[1]!
    if (rest !== last && decodeKey(`S${rest}`) !== null) return true
    last = rest
  }
  return false
}

export const isSecretText = (text: string): boolean => hasSeed(text) || isSeedPhrase(text.trim().split(/\s+/, 25))
