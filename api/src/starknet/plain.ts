import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { isUnlimited, starkgateBridge, starknetToken } from './tokens'

/**
 * Plain-English text for Starknet checks. Templates only: no LLM and no network. Nothing here can change a verdict.
 */

/** 0x0594…085d from a normalised felt address. */
export function shortFelt(address: string): string {
  if (!/^0x[0-9a-f]{64}$/.test(address)) return address
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/** "STRK" for a known token, otherwise "the token 0x1234…abcd". */
export function tokenLabel(token: string): string {
  return starknetToken(token)?.symbol ?? `the token ${shortFelt(token)}`
}

/** "StarkGate STRK bridge (0x0594…085d)", "your own account", or "0x1234…abcd". */
export function partyLabel(address: string, account: string): string {
  if (address === account) return 'your own account'
  const bridge = starkgateBridge(address)
  return bridge ? `the ${bridge} (${shortFelt(address)})` : shortFelt(address)
}

/** "1.5 STRK", "an unlimited amount of STRK", or "1000 raw units of the token 0x1234…abcd". */
export function amountLabel(token: string, amount: bigint): string {
  const known = starknetToken(token)
  if (isUnlimited(token, amount)) return `an unlimited amount of ${tokenLabel(token)}`
  if (!known) return `${amount} raw units of ${tokenLabel(token)}`
  return `${formatUnits(amount, known.decimals)} ${known.symbol}`
}

export const ACCOUNT_CONTROL_TEXT =
  'This changes who controls your wallet: it would let the new key, owner, guardian or code act for your account. Do not sign it unless you started this change yourself.'

/** What Starknet lacks, said once per check. */
export function coverageMessage(kinds: Set<string>): string {
  const missing: string[] = []
  if (kinds.has('token')) missing.push('token reputation (GoPlus and Honeypot.is do not cover Starknet)')
  if (kinds.has('address') || kinds.has('contract')) {
    missing.push('address and contract reputation (GoPlus and ScamSniffer do not cover Starknet)')
  }
  if (kinds.has('simulation')) missing.push('a full mainnet simulation')
  if (kinds.has('balance')) missing.push('the account balance before the transaction')
  const list = missing.length > 0 ? missing.join('; ') : 'some safety data'
  return `Starknet check is missing ${list}, so this result is incomplete.`
}

export function coverageExplanation(kinds: Set<string>, unchecked: string[], account: string): string {
  const parts: string[] = []
  if (kinds.has('token') || kinds.has('address') || kinds.has('contract')) {
    const who = unchecked.length > 0 ? ` (${unchecked.slice(0, 3).map((a) => partyLabel(a, account)).join(', ')}${unchecked.length > 3 ? ', and more' : ''})` : ''
    parts.push(`Custos has no token or address reputation data on Starknet yet, so the tokens and addresses in this transaction${who} could not be checked for scams.`)
  }
  if (kinds.has('simulation')) parts.push('The transaction could not be fully simulated on Starknet mainnet, so some of its real effects were not seen.')
  if (kinds.has('balance')) parts.push('Your balance could not be read, so Custos could not tell how much of it leaves.')
  parts.push('Treat this result as incomplete.')
  return parts.join(' ')
}

/** Explanations for reasons that do not carry one (shared codes like provider_failed). */
export function fallbackExplanation(reason: Reason): string {
  switch (reason.code) {
    case 'provider_failed':
      return 'No Starknet RPC answered the simulation, so Custos could not see what this transaction would do.'
    default:
      return reason.message
  }
}

/** One line for the whole check: what the transaction does, then what Custos thinks of it. */
export function summarize(action: string, verdict: Verdict, complete: boolean, reasons: (Reason & { explanation: string })[]): string {
  const parts = [action.endsWith('.') ? action : `${action}.`]
  const severity = verdict === 'danger' ? 'danger' : verdict === 'warn' ? 'warn' : null
  if (severity) {
    const ranked = reasons.filter((r) => r.severity === severity).concat(reasons.filter((r) => r.severity !== severity && r.severity !== 'info'))
    const top = ranked[0]
    const lead = severity === 'danger' ? 'Danger: do not sign this.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length - 1 === 1 ? '' : 's'})` : ''
    parts.push(top ? `${lead} ${top.explanation.replace(/\.$/, '')}${more}.` : lead)
  } else {
    parts.push('No risk signals were found.')
  }
  if (!complete) parts.push('Some safety data is not available on Starknet, so this result is incomplete.')
  return parts.join(' ').replace(/\s+/g, ' ').slice(0, 600)
}
