import { isAddress } from './abi'
import { HttpError } from './http'
import type { Lookalike, Reason } from './types'

/**
 * Address poisoning: a scammer makes an address that starts and ends like one the user already pays, and gets it into their
 * history. The caller may send the addresses it knows, and Custos compares them with whoever this request pays or
 * approves. Pure text comparison: no network, and nothing here runs for a caller that sends no list.
 */

/** Addresses that are compared. The rest are ignored, and the result says so. */
export const KNOWN_CAP = 100
/** Wallets show about this much of an address. By chance, 7 matching hex characters are 1 in 268 million. */
const MIN_START = 3
const MIN_END = 4
/** Findings per check. One is enough to stop. */
export const FINDING_CAP = 5
/** Both names mean the same list. */
export const KNOWN_FIELDS = ['recentAddresses', 'knownAddresses'] as const

export interface KnownAddresses {
  list: string[]
  /** Entries that were not compared: not an address of this chain, or past KNOWN_CAP. */
  skipped: number
}

/** The normalized form of an address that can be compared, or null for anything else. */
export type Normalize = (entry: string) => string | null

export const evmAddress: Normalize = (entry) => (isAddress(entry) && !/^0x0{40}$/.test(entry) ? entry.toLowerCase() : null)

/** Reads both fields. Undefined when neither holds anything. Bad entries are ignored and never repeated in an answer. */
export function parseKnownAddresses(record: Record<string, unknown>, normalize: Normalize): KnownAddresses | undefined {
  const list = new Set<string>()
  let skipped = 0
  for (const field of KNOWN_FIELDS) {
    const value = Object.prototype.hasOwnProperty.call(record, field) ? record[field] : undefined
    if (value === undefined || value === null) continue
    if (!Array.isArray(value)) throw new HttpError(400, `${field} must be an array of addresses.`)
    for (const entry of value as unknown[]) {
      const address = typeof entry === 'string' ? normalize(entry.trim()) : null
      if (address !== null && list.has(address)) continue
      if (address === null || list.size >= KNOWN_CAP) skipped += 1
      else list.add(address)
    }
  }
  return list.size > 0 || skipped > 0 ? { list: [...list], skipped } : undefined
}

export type Role = Lookalike['role']

/** How many characters two addresses share at each end. */
export function shared(a: string, b: string): { start: number; end: number } {
  // The 0x that every EVM address starts with says nothing.
  const [x, y] = [a, b].map((text) => (text.startsWith('0x') ? text.slice(2) : text)) as [string, string]
  const limit = Math.min(x.length, y.length)
  let start = 0
  while (start < limit && x[start] === y[start]) start += 1
  let end = 0
  while (end < limit && x[x.length - 1 - end] === y[y.length - 1 - end]) end += 1
  return { start, end }
}

/**
 * Compares the targets of a request with the known addresses. Both sides are normalized: lowercase for EVM, as written for
 * base58, where case matters. A target that is itself on the list is a warning at most: the list then holds two addresses that
 * look alike, so one of them is probably the scammer's, taken from the wallet history.
 */
export function findLookalikes(known: KnownAddresses | undefined, targets: Map<string, Role>): { reasons: Reason[]; lookalikes: Lookalike[] } {
  const reasons: Reason[] = []
  const lookalikes: Lookalike[] = []
  if (!known) return { reasons, lookalikes }
  const listed = new Set(known.list)
  for (const [address, role] of targets) {
    if (lookalikes.length >= FINDING_CAP) break
    let best: Lookalike | null = null
    for (const other of known.list) {
      if (other === address) continue
      const { start, end } = shared(address, other)
      if (start < MIN_START || end < MIN_END) continue
      if (!best || start + end > best.matchingStart + best.matchingEnd) best = { address, lookalikeOf: other, role, matchingStart: start, matchingEnd: end }
    }
    if (!best) continue
    lookalikes.push(best)
    // Both addresses in full: shortened, they would look the same.
    reasons.push(listed.has(address)
      ? {
          code: 'address_lookalike', severity: 'warn',
          message: `The ${role} ${address} is on your list of known addresses, but so is ${best.lookalikeOf}, which looks almost the same.`,
          explanation: `Your known addresses hold two that look almost the same, ${address} and ${best.lookalikeOf}. One may be a scammer's. Compare every character before you sign.`,
        }
      : {
          code: 'address_lookalike', severity: 'danger',
          message: `The ${role} ${address} is not ${best.lookalikeOf} from your known addresses, but looks like it: the first ${best.matchingStart} and last ${best.matchingEnd} characters match.`,
          explanation: `The ${role} ${address} imitates ${best.lookalikeOf}, which you know. Only the start and the end match. This is address poisoning: copy the address from a source you trust.`,
        })
  }
  reasons.push(...partialReason(known))
  return { reasons, lookalikes }
}

/** Says how many entries of the list were not compared. */
export function partialReason(known: KnownAddresses): Reason[] {
  if (known.skipped === 0) return []
  const text = `${known.skipped === 1 ? '1 entry' : `${known.skipped} entries`} of your known addresses ${known.skipped === 1 ? 'was' : 'were'} not compared. Custos compares the first ${KNOWN_CAP} that are valid addresses for this chain.`
  return [{ code: 'known_addresses_partial', severity: 'info', message: text, explanation: text }]
}

/** What the known addresses add to a cache key: the same transaction can get another answer with another list. */
export function knownKey(known: KnownAddresses | undefined): string {
  return known ? `known:${known.skipped}:${known.list.join(',')}` : ''
}
