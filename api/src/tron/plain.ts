import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { isUnlimited, tronSpender, tronToken, TRX } from './tokens'

/** Plain-English text for Tron checks. Templates only: no LLM and no network. Nothing here can change a verdict. */

/** TR7NHq…jLj6t. The start of every Tron address is T, so one more character is shown than on other chains. */
export function shortTron(address: string): string {
  return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address) ? `${address.slice(0, 6)}…${address.slice(-5)}` : address
}

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export function trx(sun: bigint): string {
  return `${formatUnits(sun, 6)} TRX`
}

/** "TRX", "USDT", "MOON (TXyz12…abcde)", "the token TXyz12…abcde" or "TRC-10 token 1000001". */
export function assetLabel(asset: string, symbol?: string | null): string {
  if (asset === TRX) return TRX
  if (asset.startsWith('trc10:')) return `TRC-10 token ${asset.slice(6)}`
  const known = tronToken(asset)
  if (known) return known.symbol
  return symbol ? `${symbol} (${shortTron(asset)})` : `the token ${shortTron(asset)}`
}

export function amountLabel(asset: string, amount: bigint, symbol?: string | null): string {
  if (asset === TRX) return trx(amount)
  if (isUnlimited(asset, amount)) return `an unlimited amount of ${assetLabel(asset, symbol)}`
  const known = tronToken(asset)
  return known ? `${formatUnits(amount, known.decimals)} ${known.symbol}` : `${amount} raw units of ${assetLabel(asset, symbol)}`
}

export function partyLabel(address: string, owner: string): string {
  if (address === owner) return 'your own address'
  const spender = tronSpender(address)
  return spender ? `${spender} (${shortTron(address)})` : shortTron(address)
}

/** The note of a check whose simulation did not show all that it should. Policies go by it, so it is written once. */
export const TRON_NOT_SIMULATED = 'The transaction was not fully simulated on Tron mainnet.'

const MISSING: readonly [kind: string, message: string, explanation: string][] = [
  ['bytes', 'the bytes that would be signed (raw_data_hex), or a part of them that Custos can read', 'Custos could not compare or read every byte that would be signed. Send the whole transaction, with raw_data_hex.'],
  ['state', 'the state of the wallet or of a spender on Tron mainnet', 'No Tron node answered for the wallet or for a spender, so balances and existing permissions were not seen.'],
  ['simulation', 'a full mainnet simulation', 'The call was not fully simulated on Tron mainnet, so some of its real effects were not seen.'],
  ['call', 'what a contract call or contract type does', 'Custos does not know this contract call, so it can do more than the simulation shows.'],
  ['token', 'a complete security record for a token in this transaction', 'GoPlus has no complete security record for a token in this transaction, or did not answer.'],
  ['address', 'address security for an address in this transaction', 'GoPlus gave no answer for an address that receives funds, rights or this call.'],
  ['balance', 'a token balance before the transaction', 'A balance could not be read, so Custos could not tell how much of it leaves.'],
]

export function coverageMessage(kinds: ReadonlySet<string>): string {
  return `Tron check is missing ${MISSING.filter(([kind]) => kinds.has(kind)).map(([, message]) => message).join('; ')}, so this result is incomplete.`
}

export function coverageExplanation(kinds: ReadonlySet<string>, unchecked: string[]): string {
  const parts = MISSING.filter(([kind]) => kinds.has(kind)).map(([, , explanation]) => explanation)
  if (unchecked.length > 0) parts.push(`Not checked: ${unchecked.slice(0, 3).map((item) => (item.startsWith('trc10:') ? assetLabel(item) : shortTron(item))).join(', ')}${unchecked.length > 3 ? ', and more' : ''}.`)
  return [...parts, 'Treat this result as incomplete.'].join(' ')
}

export function actionText(actions: string[]): string {
  if (actions.length === 0) return 'This is a Tron transaction whose effects Custos could not see.'
  const shown = actions.slice(0, 3)
  const rest = actions.length - shown.length
  if (rest > 0) shown.push(`does ${rest} more thing${rest === 1 ? '' : 's'}`)
  const last = shown.pop() as string
  return `This Tron transaction ${shown.length > 0 ? `${shown.join(', ')} and ${last}` : last}.`
}

const SUMMARY_CAP = 700

/** One line for the whole check: what Custos thinks of it, then what the transaction does. Only the second part is ever cut. */
export function summarize(actions: string[], verdict: Verdict, complete: boolean, reasons: (Reason & { explanation: string })[]): string {
  const parts: string[] = []
  if (verdict !== 'safe') {
    const ranked = reasons.filter((r) => r.severity === verdict).concat(reasons.filter((r) => r.severity !== verdict && r.severity !== 'info'))
    const lead = verdict === 'danger' ? 'Danger: do not sign this.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length === 2 ? '' : 's'})` : ''
    parts.push(ranked[0] ? `${lead} ${clip(ranked[0].explanation.replace(/\.$/, ''), 420)}${more}.` : lead)
  }
  const end = [...(verdict === 'safe' ? ['No risk signals were found.'] : []), ...(complete ? [] : ['Some safety data is missing, so this result is incomplete.'])]
  const left = SUMMARY_CAP - [...parts, ...end].join(' ').length - 2
  return [...parts, clip(actionText(actions), left), ...end].join(' ').replace(/\s+/g, ' ')
}
