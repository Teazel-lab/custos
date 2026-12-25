/**
 * NEAR account IDs, with the rules of near-account-id: 2 to 64 characters, lowercase letters and digits, and single
 * separators (. _ -) between them. Four forms are derived from a key, an Ethereum address or a state, and need no registration.
 */

const ACCOUNT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/

/**
 * named: registered, like alice.near. implicit: the hex of an ed25519 key. eth: an Ethereum address. deterministic (NEP-616)
 * and universal: a hash of the code, data and keys the account starts with.
 */
export type AccountKind = 'named' | 'implicit' | 'eth' | 'deterministic' | 'universal'

export function isAccountId(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 2 && value.length <= 64 && ACCOUNT.test(value)
}

export function accountKind(id: string): AccountKind {
  if (/^[0-9a-f]{64}$/.test(id)) return 'implicit'
  if (/^0x[0-9a-f]{40}$/.test(id)) return 'eth'
  if (/^0s[0-9a-f]{40}$/.test(id)) return 'deterministic'
  // 52 characters of Crockford base32 hold 260 bits. The last 4 are padding and must be zero.
  if (/^0u[0-9a-hjkmnp-tv-z]{51}[0g]$/.test(id)) return 'universal'
  return 'named'
}

/** Accounts of the test network end in .testnet. Mainnet has none that anyone uses. */
export const isTestnetId = (id: string): boolean => id === 'testnet' || id.endsWith('.testnet')

/** The form known addresses are compared in, or null. Wallets of Ethereum users may write 0x accounts in mixed case. */
export function knownForm(entry: string): string | null {
  const id = entry.toLowerCase()
  return isAccountId(id) ? id : null
}

/** A name in full, because a cut name can hide what follows it. The other forms are long numbers: ab12cd34…12345678. */
export const shortId = (id: string): string => (accountKind(id) === 'named' ? id : `${id.slice(0, 8)}…${id.slice(-8)}`)
