import { describe, expect, it } from 'vitest'
import { ISSUES_URL, LEGAL_UPDATED, PRIVACY, TERMS } from '../src/legal'

const text = (sections: typeof TERMS) => sections.flatMap((s) => [s.title, ...s.blocks.flat()]).join('\n')

describe('legal pages', () => {
  it('shows the last updated date and points contact to GitHub issues', () => {
    expect(LEGAL_UPDATED).toBe('16 December 2026')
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
    expect(text(TERMS)).toMatch(/constitutes acceptance/)
    expect(text(TERMS)).toMatch(/only builds unsigned transactions/)
    expect(text(TERMS)).toMatch(/reputation scores Custos provides are automated estimates/)
    expect(text(PRIVACY)).toMatch(/only thing it stores in your browser is a record that you accepted the terms/)
    expect(text(PRIVACY)).toMatch(/no cookies and uses no sessionStorage/)
    expect(text(PRIVACY)).not.toMatch(/no localStorage/)
    expect(text(PRIVACY)).toMatch(/never collects private keys, seed phrases/)
  })

  it('names the email address that a sign in stores, and who delivers the code', () => {
    expect(text(PRIVACY)).not.toMatch(/stores no email address/)
    expect(text(PRIVACY)).toMatch(/If you sign in with email: your email address/)
    expect(text(PRIVACY)).toMatch(/Resend receives your email address/)
  })
})
