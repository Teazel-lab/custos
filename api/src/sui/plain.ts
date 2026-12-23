import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { SUI_TYPE, USDC_TYPE } from './address'

/**
 * Plain-English text for Sui checks. Templates only: no LLM and no network. Nothing here can change a verdict.
 */

/** Symbol and decimals of a coin type: the official list, or what GoPlus returned. */
export interface CoinMeta {
  symbol: string | null
  decimals: number | null
}

const KNOWN: ReadonlyMap<string, { symbol: string; decimals: number }> = new Map([
  [SUI_TYPE, { symbol: 'SUI', decimals: 9 }],
  [USDC_TYPE, { symbol: 'USDC', decimals: 6 }],
])

/** SUI and native USDC. The only coins Custos names without GoPlus. */
export function knownCoin(type: string): { symbol: string; decimals: number } | undefined {
  return KNOWN.get(type)
}

/** 0xdba3…00e7 from a normalised address. 0x2 stays 0x2. */
export function shortAddress(address: string): string {
  if (!/^0x[0-9a-f]{64}$/.test(address)) return address
  const value = BigInt(address)
  return value < 0x10000n ? `0x${value.toString(16)}` : `${address.slice(0, 6)}…${address.slice(-4)}`
}

/** `text`, cut to at most `max` characters. */
export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

/** pool::swap. A Move name can be 128 characters long, and whoever wrote the package chose it. */
export function callLabel(call: { module: string; function: string }): string {
  return `${clip(call.module, 40)}::${clip(call.function, 40)}`
}

/** 0xdba3…00e7::usdc::USDC. Every address inside the type is shortened. */
export function shortType(type: string): string {
  return clip(type.replace(/0x[0-9a-f]{64}/g, shortAddress), 90)
}

export function partyLabel(address: string | null, sender: string): string {
  if (address === null) return 'an address Custos could not read'
  return address === sender ? 'your own address' : shortAddress(address)
}

/** "SUI" for a known coin, "TRUTH (0x0a48…3cdf::m::T)" with a GoPlus record, otherwise "the coin 0x…::m::T". */
export function coinLabel(type: string, meta?: CoinMeta): string {
  const known = knownCoin(type)
  if (known) return known.symbol
  return meta?.symbol ? `${meta.symbol} (${shortType(type)})` : `the coin ${shortType(type)}`
}

/** "1.5 SUI", or "1000 raw units of the coin 0x…::m::T" when the decimals are not known. */
export function coinAmount(type: string, amount: bigint, meta?: CoinMeta): string {
  const decimals = knownCoin(type)?.decimals ?? meta?.decimals ?? null
  return decimals === null ? `${amount} raw units of ${coinLabel(type, meta)}` : `${formatUnits(amount, decimals)} ${coinLabel(type, meta)}`
}

/** What Sui lacks, said once per check. */
export function coverageMessage(kinds: Set<string>): string {
  const missing: string[] = []
  if (kinds.has('address')) missing.push('recipient reputation (GoPlus address security, Honeypot.is and ScamSniffer do not cover Sui)')
  if (kinds.has('token')) missing.push('a GoPlus security record for a coin in this transaction')
  if (kinds.has('package')) missing.push('package reputation (no source covers Sui packages)')
  if (kinds.has('simulation')) missing.push('a full mainnet simulation')
  if (kinds.has('balance')) missing.push('the wallet balance before the transaction')
  const list = missing.length > 0 ? missing.join('; ') : 'some safety data'
  return `Sui check is missing ${list}, so this result is incomplete.`
}

export function coverageExplanation(kinds: Set<string>, unchecked: string[]): string {
  const parts: string[] = []
  if (kinds.has('address')) parts.push('No scam-address list covers Sui, so Custos could not check who receives funds, objects or rights here.')
  if (kinds.has('token')) parts.push('GoPlus has no usable security record for a coin in this transaction, or did not answer.')
  if (kinds.has('package')) parts.push('Custos has no reputation data for the Sui code this runs. That does not mean it is bad, only that it was not checked.')
  if (kinds.has('simulation')) parts.push('The transaction was not fully simulated on Sui mainnet, so some of its real effects were not seen.')
  if (kinds.has('balance')) parts.push('Your balance could not be read, so Custos could not tell how much of it leaves.')
  if (unchecked.length > 0) parts.push(`Not checked: ${unchecked.slice(0, 3).map(shortType).join(', ')}${unchecked.length > 3 ? ', and more' : ''}.`)
  parts.push('Treat this result as incomplete.')
  return parts.join(' ')
}

/** "sends 1 SUI to 0x6919…40da, calls pool::swap, and 2 more things" as one sentence. */
export function actionText(actions: string[], simulated: boolean): string {
  if (actions.length === 0) return simulated ? 'This Sui transaction does not move anything out of your wallet.' : 'This is a Sui transaction whose effects Custos could not see.'
  const shown = actions.slice(0, 3)
  const rest = actions.length - shown.length
  if (rest > 0) shown.push(`does ${rest} more thing${rest === 1 ? '' : 's'}`)
  const last = shown.pop() as string
  return `This Sui transaction ${shown.length > 0 ? `${shown.join(', ')} and ${last}` : last}.`
}

const SUMMARY_CAP = 700

/** One line for the whole check: what Custos thinks of it, then what the transaction does. Only the second part is ever cut. */
export function summarize(actions: string[], simulated: boolean, verdict: Verdict, complete: boolean, reasons: (Reason & { explanation: string })[]): string {
  const parts: string[] = []
  if (verdict !== 'safe') {
    const ranked = reasons.filter((r) => r.severity === verdict).concat(reasons.filter((r) => r.severity !== verdict && r.severity !== 'info'))
    const lead = verdict === 'danger' ? 'Danger: do not sign this.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length === 2 ? '' : 's'})` : ''
    parts.push(ranked[0] ? `${lead} ${clip(ranked[0].explanation.replace(/\.$/, ''), 420)}${more}.` : lead)
  }
  const end = [...(verdict === 'safe' ? ['No risk signals were found.'] : []), ...(complete ? [] : ['Some safety data is not available on Sui, so this result is incomplete.'])]
  const left = SUMMARY_CAP - [...parts, ...end].join(' ').length - 2
  return [...parts, clip(actionText(actions, simulated), left), ...end].join(' ').replace(/\s+/g, ' ')
}
