import { formatUnits } from '../plain'
import type { Reason, Verdict } from '../types'
import { shortId } from './account'
import type { TokenLabel } from './rpc'
import { NEAR, NEAR_DECIMALS, nearToken, type NearToken } from './tokens'

/** Plain English text for NEAR checks. Templates only: no LLM and no network. Nothing here can change a verdict. */

export function clip(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`
}

export const near = (yocto: bigint): string => (yocto === 1n ? '1 yoctoNEAR' : `${formatUnits(yocto, NEAR_DECIMALS)} ${NEAR}`)

/** Text chosen by whoever built the request: no control or hidden characters, and short. */
export const clean = (text: string, max: number): string => clip(text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim(), max)

/** ed25519:6E8sCci9…Zusk */
export function shortKey(key: string): string {
  const [type, data = ''] = key.split(':')
  return data.length > 20 ? `${type}:${data.slice(0, 8)}…${data.slice(-6)}` : clip(key, 60)
}

export const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`

/** An NFT or a NEP-245 token has an id inside its contract: "contract:id". A contract alone is a NEP-141 token. */
export const itemOf = (contract: string, id: string): string => `${contract}:${id}`

/** Names for one check. `signer` is the account of the user, or null when nobody but the request itself says which one that is. */
export class Names {
  readonly #signer: string | null
  readonly #labels = new Map<string, TokenLabel>()

  constructor(signer: string | null) {
    this.#signer = signer
  }

  /** The symbol and decimals a token gives itself. */
  setLabel(token: string, label: TokenLabel): void {
    this.#labels.set(token, label)
  }

  account(id: string): string {
    return id === this.#signer ? 'your own account' : shortId(id)
  }

  /** Whose account a change is about. */
  whose(id: string | null): string {
    return id === null || id === this.#signer ? 'your account' : `the account ${shortId(id)}`
  }

  /** "you" or the account, for what it signs or can spend. */
  you(id: string | null): string {
    return id === null || id === this.#signer ? 'you' : shortId(id)
  }

  /** "you hold" or "bob.near holds" */
  holds(id: string | null): string {
    const who = this.you(id)
    return who === 'you' ? 'you hold' : `${who} holds`
  }

  asset(asset: string): string {
    if (asset === NEAR) return NEAR
    const [contract, id] = split(asset)
    if (id !== null) return `the token ${clean(id, 60)} of ${shortId(contract)}`
    const known = nearToken(asset)
    if (known) return known.symbol
    const label = this.#labels.get(asset)
    return label ? `${label.symbol} (${shortId(asset)})` : `the token ${shortId(asset)}`
  }

  amount(asset: string, amount: bigint): string {
    if (asset === NEAR) return near(amount)
    const meta: NearToken | undefined = nearToken(asset) ?? this.#labels.get(asset)
    return meta ? `${formatUnits(amount, meta.decimals)} ${this.asset(asset)}` : `${amount} raw units of ${this.asset(asset)}`
  }
}

function split(asset: string): [contract: string, id: string | null] {
  const at = asset.indexOf(':')
  return at < 0 ? [asset, null] : [asset.slice(0, at), asset.slice(at + 1)]
}

const MISSING: readonly [kind: string, message: string, explanation: string][] = [
  ['signer', 'the account that would sign', 'The request does not say which account signs it, so Custos could not look at its balance or keys. Send it as signerId.'],
  ['claim', 'proof of which account signs', 'Only the JSON of the request says which account signs it, and a wallet can use another one, so the balance and the keys Custos looked at may not be yours. Send the connected account as signerId.'],
  ['request', 'a part of the request that Custos can read', 'Custos could not read every part of this request, so it may do more than is described here.'],
  ['signature', 'proof that a signature in the request belongs to its content', 'This carries a signature Custos could not verify. It verifies only ed25519 signatures, and only in Borsh, so it cannot tell whether this one belongs to the content.'],
  ['state', 'the state of an account on NEAR mainnet', 'The state of your account or of a receiver could not be read, so balances, keys and contracts may be missing.'],
  ['simulation', 'a simulation, which NEAR does not offer for transactions', 'NEAR has no way to simulate a call that changes something, so Custos describes what the call asks for and not what the contract really does.'],
  ['call', 'what a contract does with a call', 'Custos does not know what a contract does with one of these calls, so it can do more than is described here.'],
  ['token', 'a security record for a token in this request', 'No source Custos uses covers tokens on NEAR, so a token here is not checked.'],
  ['address', 'address security for an account in this request', 'No source Custos uses covers accounts on NEAR, so whoever receives funds, rights or a call here is not checked.'],
  ['balance', 'a token balance before the request', 'A balance could not be read, so Custos could not tell how much of it leaves.'],
]

export function coverageMessage(kinds: ReadonlySet<string>): string {
  return `NEAR check is missing ${MISSING.filter(([kind]) => kinds.has(kind)).map(([, message]) => message).join('; ')}, so this result is incomplete.`
}

export function coverageExplanation(kinds: ReadonlySet<string>, unchecked: string[]): string {
  const parts = MISSING.filter(([kind]) => kinds.has(kind)).map(([, , explanation]) => explanation)
  if (unchecked.length > 0) parts.push(`Not checked: ${unchecked.slice(0, 3).map((item) => clean(shortId(item), 64)).join(', ')}${unchecked.length > 3 ? ', and more' : ''}.`)
  return [...parts, 'Treat this result as incomplete.'].join(' ')
}

function actionText(actions: string[], isMessage: boolean): string {
  const subject = isMessage ? 'This NEAR message' : 'This NEAR request'
  if (actions.length === 0) return `${subject} does nothing that Custos could see.`
  const shown = actions.slice(0, 3)
  const rest = actions.length - shown.length
  if (rest > 0) shown.push(`does ${rest} more thing${rest === 1 ? '' : 's'}`)
  const last = shown.pop() as string
  return `${subject} ${shown.length > 0 ? `${shown.join(', ')} and ${last}` : last}.`
}

const SUMMARY_CAP = 700

/** One line for the whole check: what Custos thinks of it, then what the request does. Only the second part is ever cut. */
export function summarize(actions: string[], isMessage: boolean, verdict: Verdict, complete: boolean, reasons: (Reason & { explanation: string })[]): string {
  const parts: string[] = []
  if (verdict !== 'safe') {
    const ranked = reasons.filter((r) => r.severity === verdict).concat(reasons.filter((r) => r.severity !== verdict && r.severity !== 'info'))
    const lead = verdict === 'danger' ? 'Danger: do not sign this.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length === 2 ? '' : 's'})` : ''
    parts.push(ranked[0] ? `${lead} ${clip(ranked[0].explanation.replace(/\.$/, ''), 420)}${more}.` : lead)
  }
  const end = [...(verdict === 'safe' ? ['No risk signals were found.'] : []), ...(complete ? [] : ['Some safety data is missing, so this result is incomplete.'])]
  const left = SUMMARY_CAP - [...parts, ...end].join(' ').length - 2
  return [...parts, clip(actionText(actions, isMessage), left), ...end].join(' ').replace(/\s+/g, ' ')
}
