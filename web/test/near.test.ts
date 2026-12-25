import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_NEAR } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('NEAR on the site', () => {
  it('keeps NEAR out of the EVM chain table', () => {
    expect(Object.keys(CHAINS)).not.toContain('near')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/\bnear\b/i)
  })

  it('lists NEAR in the home strip with the official logomark, its paths unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import nearMark from './assets/near-logomark.svg'")
    expect(pages).toContain('      nearName(),')
    const label = /function nearName\(\): HTMLElement \{[\s\S]*?\n\}/.exec(pages)?.[0]
    expect(label).toContain("el('img', { class: 'chain-logo', attrs: { src: nearMark, alt: '', width: '16', height: '16', 'aria-hidden': 'true' } })")
    expect(label).toContain("el('span', { text: 'NEAR' })")
    const logo = read('src', 'assets', 'near-logomark.svg')
    expect(logo).toContain('viewBox="0 0 16 16"')
    // An image has no text colour to take over, so currentColor would be black on the dark page.
    expect(logo).not.toContain('currentColor')
    const paths = [...logo.matchAll(/ d="([^"]+)"/g)].map((match) => match[1]!)
    expect(paths).toHaveLength(1)
    // The path on near.org, read 24 Dec 2026.
    expect(createHash('sha256').update(paths[0]!).digest('hex')).toBe('74934b816032adec0557beb4314bbe37eae857d59b98f68c1ca2721bb786d637')
  })

  it('names NEAR on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.near).toBe('NEAR')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, near: 1 })).usage?.chains).toEqual({ 56: 1, near: 1 })
    expect(parseStats(body({ 56: 1, ton: 1 })).usage?.chains).toEqual({ 56: 1, ton: 1 })
  })

  it('lists NEAR in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('NEAR mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "near"')
      expect(read('src', file), file).toContain('CHECK_NEAR')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('Tron mainnet, TON mainnet, NEAR mainnet and Stellar mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('NEAR mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "near"')
  })

  it('claims no simulation for NEAR, and still does for the other chains', () => {
    const answers = FAQ.map((item) => item.answer)
    expect(answers.find((text) => text.startsWith('Custos is a pre-sign'))).toContain('Tron, TON, NEAR or Stellar, Custos simulates it (NEAR has no simulation, and Stellar only one for contract calls, so there it reads what the transaction asks for) and flags')
    expect(answers.find((text) => text.startsWith('No. Custos never asks'))).toContain('The API simulates the transaction, or on NEAR and Stellar reads what it asks for, and returns a verdict.')
    for (const file of ['pages.ts', 'prerender.ts']) {
      const line = read('src', file).split('\n').find((text) => text.includes('Custos simulates every transaction'))
      expect(line, file).toContain('Solana, Starknet, Sui, Tron or TON, reads every one on NEAR, which has no simulation, and on Stellar, where it simulates contract calls, and flags')
    }
  })

  it('shows an example body with the fields the API accepts', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_NEAR)?.[1] ?? '') as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['chain', 'transaction', 'signerId'])
    expect(body.chain).toBe('near')
    expect(Object.keys(body.transaction as object)).toEqual(['signerId', 'receiverId', 'actions'])
    // A signerId inside the JSON is only a claim, so the example sends the connected account next to it.
    expect(body.signerId).toBe((body.transaction as { signerId: string }).signerId)
    for (const file of ['pages.ts', 'prerender.ts']) expect(read('src', file), file).toContain('Always send signerId with JSON')
    expect(read('public', 'llms-full.txt')).toContain('Always send `signerId` with JSON')
  })
})
