import { FINDING_CAP, findLookalikes, partialReason, shared, type KnownAddresses, type Role } from '../lookalike'
import type { Lookalike, Reason } from '../types'
import { accountKind } from './account'
import { KNOWN_TOKENS, nearToken } from './tokens'

/**
 * Address poisoning on NEAR. The long forms (hex keys, 0x, 0s and 0u) are compared by their ends, like addresses on every
 * other chain. Names are chosen by people, and nearly all end in .near, so they are compared by how they read: letters that
 * look alike, one letter that is different, a familiar name with more behind it, or the same name under another ending.
 */

/** Letters and digits that pass for one another in the fonts of wallets. Single ones first, so that c1 and cl both become d. */
const TWINS: readonly [RegExp, string][] = [[/0/g, 'o'], [/[1i]/g, 'l'], [/5/g, 's'], [/[-_]/g, '.'], [/rn/g, 'm'], [/vv/g, 'w'], [/cl/g, 'd']]
const skeleton = (name: string): string => TWINS.reduce((text, [from, to]) => text.replace(from, to), name)

/** A shorter part that differs by one letter is usually just another name. */
const MIN_PART = 5

type Match = 'twin' | 'letter' | 'digit' | 'suffix' | 'ending' | 'ends'

/** The one part between dots that differs, in both names, or null. */
function differentPart(a: string, b: string): [string, string] | null {
  const [x, y] = [a.split('.'), b.split('.')]
  if (x.length !== y.length) return null
  const at = x.flatMap((part, i) => (part === y[i] ? [] : [i]))
  return at.length === 1 ? [x[at[0]!]!, y[at[0]!]!] : null
}

/** One letter added, left out or replaced, or two neighbours swapped. `digit` when only a digit became another digit. */
function oneEdit(a: string, b: string): 'letter' | 'digit' | null {
  if (Math.min(a.length, b.length) < MIN_PART || Math.abs(a.length - b.length) > 1) return null
  const { start, end } = shared(a, b)
  const [short, long] = [Math.min(a.length, b.length), Math.max(a.length, b.length)]
  if (a.length !== b.length) return start + end >= short ? (/\d/.test((a.length > b.length ? a : b)[start]!) ? 'digit' : 'letter') : null
  const rest = long - start - end
  if (rest === 1) return /\d/.test(a[start]!) && /\d/.test(b[start]!) ? 'digit' : 'letter'
  return rest === 2 && a[start] === b[start + 1] && a[start + 1] === b[start] ? 'letter' : null
}

export function matchNames(name: string, known: string): Match | null {
  if (name === known) return null
  if (skeleton(name) === skeleton(known)) return 'twin'
  // wrap.near.example.near belongs to example.near, and has nothing to do with wrap.near.
  if (known.includes('.') && skeleton(name).startsWith(`${skeleton(known)}.`)) return 'suffix'
  const parts = differentPart(name, known)
  if (!parts) return null
  const [first, last] = [name.split('.'), known.split('.')]
  if (first.length === 2 && first[0] === last[0]) return first[0]!.length >= MIN_PART - 1 ? 'ending' : null
  return oneEdit(...parts)
}

const HOW: Readonly<Record<Match, string>> = {
  twin: 'Some characters only look the same.',
  letter: 'One letter is different.',
  digit: 'Only a digit is different.',
  suffix: 'The familiar name is only the start of it. Whoever owns the end of the name controls the account.',
  ending: 'The start is the same, but the ending is another one, so it can belong to somebody else.',
  ends: 'Only the start and the end match.',
}
/** People number their accounts and use more than one ending, so these two are no proof of anything. */
const WEAK: ReadonlySet<Match> = new Set(['digit', 'ending'])
const ORDER: readonly Match[] = ['twin', 'suffix', 'letter', 'digit', 'ending', 'ends']

/** Compares whoever receives something with the known addresses, and token contracts with the ones Custos knows. */
export function nearLookalikes(known: KnownAddresses | undefined, targets: Map<string, Role>): { reasons: Reason[]; lookalikes: Lookalike[] } {
  const list = known?.list ?? []
  const isName = (id: string) => accountKind(id) === 'named'
  const listed = new Set(list)
  const compared = [...list, ...KNOWN_TOKENS.filter((id) => !listed.has(id))]
  const others = findLookalikes({ list: compared.filter((id) => !isName(id)), skipped: 0 }, new Map([...targets].filter(([id]) => !isName(id) && !nearToken(id))))
  const lookalikes = [...others.lookalikes]
  // There is one reason for each. Its words are about a list, so a token contract that is not on it gets other ones.
  const reasons = lookalikes.map(({ address, lookalikeOf, role }, i) => (listed.has(lookalikeOf) ? others.reasons[i]! : finding(address, role, lookalikeOf, 'ends', listed.has(address), false)))
  for (const [name, role] of targets) {
    if (lookalikes.length >= FINDING_CAP) break
    if (!isName(name) || nearToken(name)) continue
    const matches = compared.filter(isName).flatMap((other) => {
      const match = matchNames(name, other)
      return match ? [{ other, match }] : []
    })
    const best = matches.sort((a, b) => ORDER.indexOf(a.match) - ORDER.indexOf(b.match))[0]
    if (!best || (!listed.has(best.other) && WEAK.has(best.match))) continue
    const { start, end } = shared(name, best.other)
    lookalikes.push({ address: name, lookalikeOf: best.other, role, matchingStart: start, matchingEnd: end })
    reasons.push(finding(name, role, best.other, best.match, listed.has(name), listed.has(best.other)))
  }
  return { reasons: known ? [...reasons, ...partialReason(known)] : reasons, lookalikes }
}

function finding(name: string, role: Role, other: string, match: Match, isListed: boolean, isUsers: boolean): Reason {
  const whose = isUsers ? 'from your known addresses' : `the real ${nearToken(other)?.symbol ?? 'token'} contract`
  if (isListed && !isUsers) {
    return {
      code: 'address_lookalike', severity: 'warn',
      message: `The ${role} ${name} is on your list of known addresses, but it is not ${other}, ${whose}, and looks almost the same.`,
      explanation: `Your known addresses hold ${name}, which looks almost the same as ${whose}, ${other}. It may be a scammer's. Compare every character before you sign.`,
    }
  }
  if (isListed) {
    return {
      code: 'address_lookalike', severity: 'warn',
      message: `The ${role} ${name} is on your list of known addresses, but so is ${other}, which looks almost the same.`,
      explanation: `Your known addresses hold two that look almost the same, ${name} and ${other}. One may be a scammer's. Compare every character before you sign.`,
    }
  }
  return {
    code: 'address_lookalike', severity: WEAK.has(match) ? 'warn' : 'danger',
    message: `The ${role} ${name} is not ${other}, ${whose}, but looks like it. ${HOW[match]}`,
    explanation: WEAK.has(match)
      ? `The ${role} ${name} looks a lot like ${other}, which you know, but is another account. ${HOW[match]} Make sure it is the one you mean.`
      : `The ${role} ${name} imitates ${other}${isUsers ? ', which you know' : ''}. ${HOW[match]} This is how scammers get people to pay the wrong account. Copy the account ID from a source you trust.`,
  }
}
