import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { parseCheckResponse, parseTokenResponse } from '../src/api'
import { reasonLines, summaryLine } from '../src/plain'

const CHECK = {
  verdict: 'danger',
  score: 30,
  complete: true,
  reasons: [
    { code: 'unlimited_approval', severity: 'danger', message: 'Unlimited token allowance.', explanation: 'This gives 0x1234…78ab unlimited access to all your USDT, now and in the future.' },
    { code: 'provider_failed', severity: 'info', message: 'GoPlus did not answer.' },
  ],
  simulation: { mode: 'trace', success: true, revertReason: null, assetChanges: [], approvals: [] },
  explanation: 'Verdict: danger.',
  summary: 'This gives 0x1234…78ab unlimited access to all your USDT. Custos returns a danger verdict.',
  checkedAt: '2026-12-17T00:00:00.000Z',
}

const TOKEN = {
  chainId: 56,
  address: '0x55d398326f99059ff775485246999027b3197955',
  score: 40,
  verdict: 'warn',
  reasons: [{ code: 'TOKEN_MINTABLE', severity: 'warn', message: 'New supply can be minted.', explanation: 'The owner of USDT can create new tokens, which can dilute what you hold.' }],
  signals: {},
  sources: { goplus: 'ok', rpc: 'ok', registry: 'ok' },
  updatedAt: '2026-12-17T00:00:00.000Z',
  summary: 'Be careful with USDT. The owner of USDT can create new tokens, which can dilute what you hold.',
}

describe('plain-English fields in API responses', () => {
  it('keeps summary and per-reason explanation from POST /check', () => {
    const parsed = parseCheckResponse(CHECK)
    expect(parsed.summary).toBe(CHECK.summary)
    expect(parsed.reasons[0]!.explanation).toBe(CHECK.reasons[0]!.explanation)
    expect(parsed.reasons[1]).not.toHaveProperty('explanation')
    expect(parsed.verdict).toBe('danger')
    expect(parsed.explanation).toBe('Verdict: danger.')
  })

  it('still parses an older response without the new fields', () => {
    const { summary: _summary, ...old } = CHECK
    const parsed = parseCheckResponse({ ...old, reasons: old.reasons.map(({ code, severity, message }) => ({ code, severity, message })) })
    expect(parsed).not.toHaveProperty('summary')
    for (const reason of parsed.reasons) expect(reason).not.toHaveProperty('explanation')
  })

  it('drops non-string or empty plain-English values', () => {
    const parsed = parseCheckResponse({ ...CHECK, summary: 42, reasons: [{ ...CHECK.reasons[0], explanation: { html: '<b>x</b>' } }, { ...CHECK.reasons[1], explanation: '  ' }] })
    expect(parsed).not.toHaveProperty('summary')
    expect(parsed.reasons[0]).not.toHaveProperty('explanation')
    expect(parsed.reasons[1]).not.toHaveProperty('explanation')
  })

  it('keeps summary and per-reason explanation from GET /token, and parses older scans', () => {
    const parsed = parseTokenResponse(TOKEN)
    expect(parsed.summary).toBe(TOKEN.summary)
    expect(parsed.reasons[0]!.explanation).toBe(TOKEN.reasons[0]!.explanation)
    const { summary: _summary, ...old } = TOKEN
    expect(parseTokenResponse(old)).not.toHaveProperty('summary')
  })
})

describe('display lines', () => {
  it('leads with the plain sentence and keeps the rule message under it', () => {
    const reason = parseCheckResponse(CHECK).reasons[0]!
    expect(reasonLines(reason)).toEqual({ primary: CHECK.reasons[0]!.explanation, detail: 'Unlimited token allowance.' })
    expect(reasonLines(reason, true).detail).toBe('unlimited_approval: Unlimited token allowance.')
  })

  it('falls back to the rule message when there is no explanation', () => {
    expect(reasonLines({ code: 'x', severity: 'warn', message: 'Raw.' })).toEqual({ primary: 'Raw.', detail: null })
    expect(reasonLines({ code: 'x', severity: 'warn', message: 'Raw.' }, true)).toEqual({ primary: 'x: Raw.', detail: null })
    expect(reasonLines({ code: 'x', severity: 'warn', message: 'Same.', explanation: 'Same.' })).toEqual({ primary: 'Same.', detail: null })
  })

  it('returns the summary or null', () => {
    expect(summaryLine({ summary: ' Hi. ' })).toBe('Hi.')
    expect(summaryLine({})).toBeNull()
    expect(summaryLine({ summary: '' })).toBeNull()
  })

  it('renders API text with el({ text }) only, never innerHTML, and keeps the Terms gate', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..', 'src')
    const pages = readFileSync(join(root, 'pages.ts'), 'utf8')
    expect(pages).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)
    expect(pages).toMatch(/el\('p', \{ class: 'plain-summary', text: line \}\)/)
    expect(pages).toMatch(/el\('span', \{ class: 'plain', text: lines\.primary \}\)/)
    expect(pages).toMatch(/children: result\.reasons\.map\(\(reason\) => reasonItem\(reason, false\)\)/)
    expect(pages).toMatch(/children: report\.reasons\.map\(\(reason\) => reasonItem\(reason, true\)\)/)
    expect(pages).toContain('hasAcceptedTerms')
    expect(readFileSync(join(root, 'plain.ts'), 'utf8')).not.toMatch(/innerHTML/)
  })
})
