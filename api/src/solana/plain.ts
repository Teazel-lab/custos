import { formatUnits } from '../plain'
import type { CheckResponse, Reason } from '../types'

/**
 * Plain-English text for a Solana check. Templates only: no LLM, no network, and nothing here changes a
 * verdict. Most reasons are born with their own `explanation` (analyze.ts, reputation.ts); this adds the
 * one-line `summary` and fills a sentence in for any reason without one.
 */

/** AbCd…WxYz. Anything that is not a long base58 key is returned trimmed and unchanged. */
export function shortKey(key: string | null | undefined): string {
  if (typeof key !== 'string') return 'an unknown address'
  const value = key.trim()
  if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value)) return value || 'an unknown address'
  return `${value.slice(0, 4)}…${value.slice(-4)}`
}

const LAMPORTS_PER_SOL_DECIMALS = 9

export function solText(lamports: bigint): string {
  return `${formatUnits(lamports, LAMPORTS_PER_SOL_DECIMALS)} SOL`
}

export function tokenText(mint: string, raw: bigint, decimals: number): string {
  return `${formatUnits(raw, decimals)} of token ${shortKey(mint)}`
}

function oneLine(text: string, max = 600): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** "Sends 1.5 SOL and 20 of token EPjF…t1v." from the simulated asset changes that leave the signer. */
function actionText(result: Pick<CheckResponse, 'simulation'>, signer: string): string {
  const changes = result.simulation.assetChanges
  const out = changes.filter((change) => change.from === signer)
  const parts = out.slice(0, 2).map((change) => {
    const amount = change.amount
    return change.asset === 'SOL' && /^\d+$/.test(amount) ? solText(BigInt(amount)) : `some of token ${shortKey(change.asset)}`
  })
  const approvals = result.simulation.approvals
  const bits: string[] = []
  if (parts.length) bits.push(`sends ${parts.join(' and ')}`)
  if (approvals.length) bits.push(`lets ${shortKey(approvals[0]?.spender)} spend your tokens`)
  if (bits.length === 0) return 'This Solana transaction does not move funds out of your wallet'
  return `This Solana transaction ${bits.join(' and ')}`
}

/** Adds `summary` and a per-reason `explanation`. Nothing else changes. */
export function withSolanaPlainEnglish<T extends CheckResponse>(signer: string, result: T): T & { summary: string; reasons: (Reason & { explanation: string })[] } {
  const reasons = result.reasons.map((reason) => ({
    ...reason,
    explanation: oneLine(reason.explanation || reason.message || 'Custos found a signal.', 300),
  }))
  const severity = result.verdict === 'danger' ? 'danger' : result.verdict === 'warn' ? 'warn' : null
  const parts = [`${actionText(result, signer)}.`]
  if (severity) {
    const ranked = reasons.filter((reason) => reason.severity === severity).concat(reasons.filter((reason) => reason.severity !== severity && reason.severity !== 'info'))
    const top = ranked[0]
    const lead = severity === 'danger' ? 'Custos returns a danger verdict.' : 'Check it carefully before signing.'
    const more = ranked.length > 1 ? ` (${ranked.length - 1} more finding${ranked.length > 2 ? 's' : ''})` : ''
    parts.push(top ? `${lead} ${top.explanation.replace(/\.$/, '')}${more}.` : lead)
  } else {
    parts.push('No risk signals were found.')
  }
  if (!result.complete) parts.push('Some safety checks did not finish, so this result is incomplete.')
  return { ...result, reasons, summary: oneLine(parts.join(' ')) }
}
