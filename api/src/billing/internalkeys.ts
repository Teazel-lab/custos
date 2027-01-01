import { hashKey } from './accounts'

/**
 * The keys and tokens that this Worker instance has seen on an internal account, by the hash of the key. It gives no
 * access: whoever uses it still reads the account in D1. It only says whose room that read takes (limits.ts), so that
 * nobody but an internal account can cause more reads than the limits per IP address allow.
 *
 * It lives in memory only. A new instance knows nobody until it has read the account once.
 */
const seen = new Map<string, string>()

/** Only keys that D1 confirmed get in, so this is far more than needed. OAuth tokens change often, and the oldest go first. */
const MAX_SEEN = 500

/** The id of the internal account that this key had when it was last read, or undefined. */
export async function seenInternal(key: string): Promise<string | undefined> {
  return seen.get(await hashKey(key))
}

/** Call it only with an account that was just read from D1 for this key. */
export async function rememberInternal(key: string, accountId: string): Promise<void> {
  const hash = await hashKey(key)
  seen.delete(hash)
  if (seen.size >= MAX_SEEN) seen.delete(seen.keys().next().value!)
  seen.set(hash, accountId)
}

export async function forgetInternal(key: string): Promise<void> {
  seen.delete(await hashKey(key))
}
