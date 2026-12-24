import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { friendly } from './address'
import { GRAM, GRAM_DECIMALS, tonToken } from './tokens'

/** Plain English text for TON checks. Templates only: no LLM and no network. Nothing here can change a verdict. */

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export const gram = (nano: bigint): string => `${formatUnits(nano, GRAM_DECIMALS)} ${GRAM}`

/** EQAb12…wx9z */
const shorten = (address: string) => (address.length > 20 ? `${address.slice(0, 6)}…${address.slice(-5)}` : address)

/**
 * Names for one check. An address is shown the way the caller wrote it, because the bounceable and the non bounceable form of
 * one account start and end with other characters. An address the caller did not write is shown as bounceable (EQ...).
 */
export class Labels {
  readonly #forms: ReadonlyMap<string, boolean>
  readonly #sender: string | null
  /** Names from tonapi by jetton master. The creator of a jetton chooses its name. */
  readonly symbols = new Map<string, string>()

  constructor(forms: ReadonlyMap<string, boolean>, sender: string | null) {
    this.#forms = forms
    this.#sender = sender
  }

  full(raw: string): string {
    return friendly(raw, this.#forms.get(raw) ?? raw !== this.#sender)
  }

  short(raw: string): string {
    return shorten(this.full(raw))
  }

  party(raw: string | null): string {
    if (raw === null) return 'nobody'
    return raw === this.#sender ? 'your own wallet' : this.short(raw)
  }

  /** An asset as the response names it: GRAM, a jetton master, or an extra currency id. */
  asset(asset: string): string {
    return asset.includes(':') && !asset.startsWith('extra:') && !asset.startsWith('unknown:') ? this.full(asset) : asset.startsWith('unknown:') ? `unknown:${this.full(asset.slice(8))}` : asset
  }

  assetName(asset: string): string {
    if (asset === GRAM) return GRAM
    if (asset.startsWith('extra:')) return `extra currency ${asset.slice(6)}`
    if (asset.startsWith('unknown:')) return 'an unverified jetton'
    const known = tonToken(asset)
    if (known) return known.symbol
    const symbol = this.symbols.get(asset)
    return symbol ? `${symbol} (${this.short(asset)})` : `the jetton ${this.short(asset)}`
  }

  amount(asset: string, amount: bigint): string {
    if (asset === GRAM) return gram(amount)
    const known = tonToken(asset)
    return known ? `${formatUnits(amount, known.decimals)} ${known.symbol}` : `${amount} raw units of ${this.assetName(asset)}`
  }
}

const MISSING: readonly [kind: string, message: string, explanation: string][] = [
  ['sender', 'the wallet that would sign', 'The request does not say which wallet signs it, so Custos could not look at its balance or simulate it. Send it as wallet.'],
  ['request', 'a part of the request that Custos can read', 'Custos could not read every part of this request, so it may do more than is described here.'],
  ['mode', 'the send mode of the message', 'A single message does not say how the wallet sends it. A send mode can add the whole balance to it.'],
  ['state', 'the state of an account on TON mainnet', 'The state of the wallet or of a receiver could not be read, so balances and existing plugins may be missing.'],
  ['simulation', 'a full mainnet simulation', 'The request was not fully simulated on TON mainnet, so some of its real effects were not seen.'],
  ['call', 'what a message makes a contract do', 'Custos does not know what a contract does with one of these messages, so it can do more than is described here.'],
  ['token', 'a security record for a token in this request', 'No source Custos uses covers tokens on TON, so a token here is not checked.'],
  ['address', 'address security for an address in this request', 'No source Custos uses covers addresses on TON, so whoever receives funds, rights or a message here is not checked.'],
  ['balance', 'a token balance before the request', 'A balance could not be read, so Custos could not tell how much of it leaves.'],
]

export function coverageMessage(kinds: ReadonlySet<string>): string {
  return `TON check is missing ${MISSING.filter(([kind]) => kinds.has(kind)).map(([, message]) => message).join('; ')}, so this result is incomplete.`
}

export function coverageExplanation(kinds: ReadonlySet<string>, unchecked: string[]): string {
  const parts = MISSING.filter(([kind]) => kinds.has(kind)).map(([, , explanation]) => explanation)
  if (unchecked.length > 0) parts.push(`Not checked: ${unchecked.slice(0, 3).map(shorten).join(', ')}${unchecked.length > 3 ? ', and more' : ''}.`)
  return [...parts, 'Treat this result as incomplete.'].join(' ')
}

function actionText(actions: string[]): string {
  if (actions.length === 0) return 'This is a TON request whose effects Custos could not see.'
  const shown = actions.slice(0, 3)
  const rest = actions.length - shown.length
  if (rest > 0) shown.push(`does ${rest} more thing${rest === 1 ? '' : 's'}`)
  const last = shown.pop() as string
  return `This TON request ${shown.length > 0 ? `${shown.join(', ')} and ${last}` : last}.`
}

const SUMMARY_CAP = 700

/** One line for the whole check: what Custos thinks of it, then what the request does. Only the second part is ever cut. */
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
