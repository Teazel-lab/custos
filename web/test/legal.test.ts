import { describe, expect, it } from 'vitest'
import { ISSUES_URL, LEGAL_UPDATED, PRIVACY, TERMS } from '../src/legal'

const text = (sections: typeof TERMS) => sections.flatMap((s) => [s.title, ...s.blocks.flat()]).join('\n')

describe('legal pages', () => {
  it('shows the last updated date and points contact to GitHub issues', () => {
    expect(LEGAL_UPDATED).toBe('December 2026')
    expect(ISSUES_URL).toBe('https://github.com/Teazel-lab/custos/issues')
  })

  it('has content for both pages and no email address', () => {
    for (const sections of [TERMS, PRIVACY]) {
      expect(sections.length).toBeGreaterThan(4)
      for (const s of sections) expect(s.blocks.length).toBeGreaterThan(0)
      expect(text(sections)).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/)
    }
  })

  it('states the key limits', () => {
    expect(text(TERMS)).toMatch(/not financial, legal or investment advice/)
    expect(text(TERMS)).toMatch(/never asks for your private key or seed phrase/)
    expect(text(PRIVACY)).toMatch(/never collects private keys, seed phrases/)
  })
})
