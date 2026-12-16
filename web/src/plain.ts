import type { Reason } from './api'

/**
 * Display rules for the API's plain-English text (summary and per-reason explanation).
 * Pure so it can be tested without a DOM. Callers render the strings with el({ text }), never as HTML.
 */

export interface ReasonLines {
  /** The plain-English sentence when the API sent one, otherwise the rule's own message. */
  primary: string
  /** The rule's technical message, shown under the plain sentence. Null when it would repeat the primary line. */
  detail: string | null
}

export function reasonLines(reason: Reason, withCode = false): ReasonLines {
  const raw = withCode ? `${reason.code}: ${reason.message}` : reason.message
  const plain = typeof reason.explanation === 'string' ? reason.explanation.trim() : ''
  if (!plain) return { primary: raw, detail: null }
  return { primary: plain, detail: plain === reason.message.trim() ? null : raw }
}

/** The summary line, or null when the response had none (older API). */
export function summaryLine(value: { summary?: string }): string | null {
  const text = typeof value.summary === 'string' ? value.summary.trim() : ''
  return text || null
}
