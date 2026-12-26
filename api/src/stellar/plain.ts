import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { codeOf, issuerOf, KNOWN_ASSETS, STELLAR_DECIMALS, XLM } from './assets'
import type { TokenLabel } from './rpc'
import { shortId } from './strkey'

/** Plain English text for Stellar checks. Templates only: no LLM and no network. Nothing here can change a verdict. */

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export const xlm = (stroops: bigint): string => `${formatUnits(stroops, STELLAR_DECIMALS)} ${XLM}`

/** Text chosen by whoever built the request: no control or hidden characters, and short. */
export const clean = (text: string, max: number): string => clip(text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim(), max)

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

/** Names for one check. `signer` is the account the caller names, or null when nobody but the request itself says which one signs. */
export class Names {
  readonly #signer: string | null
  readonly #labels = new Map<string, TokenLabel>()

  constructor(signer: string | null) {
    this.#signer = signer
  }

  /** The symbol and decimals a token contract gives itself. */
  setLabel(token: string, label: TokenLabel): void {
    this.#labels.set(token, label)
  }

  label(token: string): TokenLabel | undefined {
    return this.#labels.get(token)
  }

  account(id: string): string {
    return id === this.#signer ? 'your own account' : shortId(id)
  }

  /** Whose account a change is about. */
  whose(id: string): string {
    return id === this.#signer ? 'your account' : `the account ${shortId(id)}`
  }

  /** "you hold" or "GABC… holds" */
  holds(id: string): string {
    return id === this.#signer ? 'you hold' : `${shortId(id)} holds`
  }

  asset(asset: string): string {
    if (KNOWN_ASSETS.includes(asset)) return codeOf(asset)
    const issuer = issuerOf(asset)
    if (issuer !== null) return `${clean(codeOf(asset), 24)} (issued by ${shortId(issuer)})`
    const label = this.#labels.get(asset)
    return label ? `${label.symbol} (${shortId(asset)})` : `the token ${shortId(asset)}`
  }

  decimals(asset: string): number | null {
    return asset === XLM || issuerOf(asset) !== null ? STELLAR_DECIMALS : this.#labels.get(asset)?.decimals ?? null
  }

  amount(asset: string, amount: bigint): string {
    const decimals = this.decimals(asset)
    return decimals === null ? `${amount} raw units of ${this.asset(asset)}` : `${formatUnits(amount, decimals)} ${this.asset(asset)}`
  }
}

export type GapKind = 'signer' | 'request' | 'signature' | 'state' | 'simulation' | 'call' | 'token' | 'price' | 'address' | 'balance' | 'pool' | 'ledger'

const MISSING: readonly [kind: GapKind, message: string, explanation: string][] = [
  ['signer', 'proof of which account signs', 'It is not clear that your account is the one this request acts for, so what Custos looked at may not be yours. Send the connected account as signer.'],
  ['request', 'a part of the request that Custos can read', 'Custos could not read every part of this request, so it may do more than is described here.'],
  ['signature', 'proof that a signature in the request belongs to its content', 'This carries a signature Custos could not match with an account in it, so it cannot tell who signed it.'],
  ['state', 'the state of an account on Stellar mainnet', 'The state of your account or of a receiver could not be read, so balances, signers and trustlines may be missing.'],
  ['simulation', 'a successful simulation of the contract call', 'The contract call was not simulated in full, so Custos describes what it asks for and not what the contract really does.'],
  ['call', 'what a contract does with a call', 'Custos does not know this contract or its code, so it can do more than is described here.'],
  ['token', 'a security record for an asset in this request', 'No source Custos uses covers assets on Stellar, so an asset here is not checked.'],
  ['price', 'a price to compare the two sides of a trade', 'Custos has no price for this trade or deposit, so it cannot tell whether the terms are fair.'],
  ['address', 'address security for an account in this request', 'No source Custos uses covers accounts on Stellar, so whoever receives funds, rights or a call here is not checked.'],
  ['balance', 'a balance before the request', 'A balance could not be read, so Custos could not tell how much of it leaves.'],
  ['pool', 'the assets of a liquidity pool', 'The liquidity pool could not be read, so Custos does not know which assets are in it.'],
  ['ledger', 'the current ledger of Stellar mainnet', 'This is only valid in certain ledgers, and Custos could not read which one is the current one.'],
]

export function coverageMessage(kinds: ReadonlySet<string>): string {
  return `Stellar check is missing ${MISSING.filter(([kind]) => kinds.has(kind)).map(([, message]) => message).join('; ')}, so this result is incomplete.`
}

export function coverageExplanation(kinds: ReadonlySet<string>, unchecked: string[]): string {
  const parts = MISSING.filter(([kind]) => kinds.has(kind)).map(([, , explanation]) => explanation)
  if (unchecked.length > 0) {
    const shown = unchecked.slice(0, 3).map((item) => (issuerOf(item) === null ? shortId(item) : `${codeOf(item)} of ${shortId(issuerOf(item)!)}`))
    parts.push(`Not checked: ${shown.join(', ')}${unchecked.length > 3 ? ', and more' : ''}.`)
  }
  return [...parts, 'Treat this result as incomplete.'].join(' ')
}

function actionText(actions: string[]): string {
  if (actions.length === 0) return 'This Stellar transaction does nothing that Custos could see.'
  const shown = actions.slice(0, 3)
  const rest = actions.length - shown.length
  if (rest > 0) shown.push(`does ${rest} more thing${rest === 1 ? '' : 's'}`)
  const last = shown.pop() as string
  return `This Stellar transaction ${shown.length > 0 ? `${shown.join(', ')} and ${last}` : last}.`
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
