import { unlimitedApproval } from '../messages'
import { checkContext, explainReason, formatTokenAmount, formatUnits, shortAddress, tokenMeta, tokenName } from '../plain'
import { knownSpender } from '../spenders'
import type { ChainId, Reason, Verdict } from '../types'
import type { Analysis, Permission, SignatureKind } from './types'

/** Plain-English text for signature checks. Templates only: no LLM and no network. Nothing here can change a verdict. */

export const SIGNATURE_SENTENCE = 'This check does not sign anything. Confirm it in your own wallet.'

/** Text from the request, shortened to one printable line. Quotes and brackets go, so it cannot pose as Custos text. */
export function clean(value: string, max = 60): string {
  // Control, format (zero width and bidirectional), private use, unassigned and line or paragraph separators.
  const flat = value.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').replace(/["`<>]/g, "'").replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

/** "PancakeSwap V2 Router (0x10ed…024e)" or "0x1234…abcd". */
export function party(chainId: ChainId, address: string | null): string {
  if (!address) return 'another address'
  const name = knownSpender(chainId, address)
  return name ? `${name} (${shortAddress(address)})` : shortAddress(address)
}

export function listText(items: string[]): string {
  const shown = items.slice(0, 3)
  return items.length > 3 ? `${shown.join(', ')} and ${items.length - 3} more` : shown.join(' and ')
}

/** "100 USDC and 2 WETH", or only the token names. */
export function tokensText(chainId: ChainId, items: Permission[], namesOnly = false): string {
  return listText(items.map((item) => {
    const name = tokenName(chainId, item.token)
    return namesOnly ? name : item.amountText ?? `an unknown amount of ${name}`
  }))
}

/**
 * Like formatTokenAmount, but only a permission the rules call unlimited is described as unlimited. A signed payment
 * names an exact amount, so it is shown as the number it is, however large.
 */
export function amountText(chainId: ChainId, token: string, amount: bigint | null, unlimited: boolean): string | null {
  if (unlimited || amount === null) return formatTokenAmount(chainId, token, amount, unlimited)
  const meta = tokenMeta(chainId, token)
  return meta ? `${formatUnits(amount, meta.decimals)} ${meta.symbol}` : `${amount} raw units of ${tokenName(chainId, token)}`
}

export function lifetime(seconds: bigint): string {
  const days = seconds / 86_400n
  return days >= 730n ? `about ${days / 365n} years` : `${days} days`
}

/** What a decoded token permission does. No final period. */
export function permissionText(chainId: ChainId, kind: SignatureKind, items: Permission[], approved: boolean): string {
  const first = items[0]
  if (!first) return 'This signature is a token permission'
  const who = party(chainId, first.spender)
  if (kind === 'nft_permit_for_all') {
    const where = `every NFT you own in the collection ${shortAddress(first.token)}`
    return approved ? `This signature gives ${who} control of ${where}` : `This signature removes the control ${who} has over ${where}`
  }
  if (kind === 'nft_permit') return `This signature lets ${who} move NFT #${first.tokenId} of ${shortAddress(first.token)}`
  if (kind === 'erc3009_transfer') return `This signature authorizes a payment of ${first.amountText} to ${who}`
  if (!approved || items.every((item) => item.amount === '0')) return `This signature removes the permission of ${who} to spend ${tokensText(chainId, items, true)}`
  if (kind === 'permit2_transfer' || kind === 'permit2_batch_transfer') return `This signature lets ${who} take ${tokensText(chainId, items)} from your wallet once`
  const unlimited = items.filter((item) => item.unlimited)
  const limited = items.filter((item) => !item.unlimited)
  if (unlimited.length === 0) return `This signature lets ${who} spend up to ${tokensText(chainId, items)}`
  const rest = limited.length > 0 ? `, and lets it spend up to ${tokensText(chainId, limited)}` : ''
  return `This signature gives ${who} unlimited access to all your ${tokensText(chainId, unlimited, true).replace(/\bthe token /g, '')}${rest}`
}

/** The reason for an unlimited permission. A one-time transfer takes a balance once and leaves no allowance behind. */
export function unlimitedReason(chainId: ChainId, kind: SignatureKind, items: Permission[]): Reason {
  const unlimited = items.filter((item) => item.unlimited)
  const spender = unlimited[0]?.spender ?? null
  const reason = unlimitedApproval(chainId, spender)
  if (kind !== 'permit2_transfer' && kind !== 'permit2_batch_transfer') return reason
  return { ...reason, explanation: `The amount has no real limit, so ${party(chainId, spender)} can take your whole balance of ${tokensText(chainId, unlimited, true)}.` }
}

/** Findings the action sentence already states, so the summary does not repeat them. */
const COVERED = new Set([
  'unlimited_approval', 'unlimited_approval_known', 'permit', 'permit2', 'approval_for_all', 'token_authorization', 'nft_permit',
  'marketplace_order', 'signature_unrecognized', 'text_message', 'blind_hash', 'raw_transaction', 'unreadable_message',
  'eip7702_delegation',
])

export type ExplainedReason = Reason & { explanation: string }

/** Gives every reason an explanation. Codes shared with transaction checks use the same templates (plain.ts). */
export function explainAll(analysis: Analysis, reasons: Reason[]): ExplainedReason[] {
  const wallet = analysis.owner ?? '0x' + '0'.repeat(40)
  const approvals = analysis.details.permissions.map((item) => ({
    token: item.token, owner: wallet, spender: item.spender, amount: item.amount, operator: item.operator, unlimited: item.unlimited,
  }))
  const tx = { chainId: analysis.chainId, from: wallet, to: analysis.tokens[0] ?? wallet, data: '0x', value: 0n }
  const context = checkContext(tx, { reasons, simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [], approvals } })
  const counters = new Map<string, number>()
  return reasons.map((reason) => ({ ...reason, explanation: (reason.explanation ?? explainReason(reason, context, counters)).replace('in this transaction', 'in this request') }))
}

export function signatureExplanation(verdict: Verdict, complete: boolean, reasons: Reason[]): string {
  const findings = reasons.length === 0 ? 'No risk signals fired on this signature request.' : reasons.map((reason) => reason.message).join(' ')
  return `Verdict: ${verdict}. ${findings}${complete ? '' : ' This check is incomplete.'} ${SIGNATURE_SENTENCE}`
}

/** One line for the whole check: what signing does, then what Custos thinks of it. */
export function summarizeSignature(action: string, verdict: Verdict, complete: boolean, reasons: ExplainedReason[]): string {
  const parts = [`${action}.`]
  if (verdict === 'safe') {
    parts.push('No risk signals were found.')
  } else {
    const of = (severity: string) => reasons.filter((reason) => reason.severity === severity && !COVERED.has(reason.code))
    const ranked = verdict === 'danger' ? [...of('danger'), ...of('warn')] : of('warn')
    const top = ranked[0]
    const lead = verdict === 'danger' ? 'Danger: do not sign this.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length === 2 ? '' : 's'})` : ''
    parts.push(top ? `${lead} ${top.explanation.replace(/\.$/, '')}${more}.` : lead)
  }
  if (!complete) parts.push('Some of this request could not be checked, so this result is incomplete.')
  const line = parts.join(' ').replace(/\s+/g, ' ')
  return line.length > 700 ? `${line.slice(0, 699)}…` : line
}
