import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_TON } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('TON on the site', () => {
  it('keeps TON out of the EVM chain table and names it in the home strip', () => {
    expect(Object.keys(CHAINS)).not.toContain('ton')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/\bton\b/i)
    expect(read('src', 'pages.ts')).toContain('      tonName(),')
  })

  it('names TON on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.ton).toBe('TON')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, ton: 1 })).usage?.chains).toEqual({ 56: 1, ton: 1 })
    expect(parseStats(body({ 56: 1, sui: 1 })).usage?.chains).toEqual({ 56: 1, sui: 1 })
  })

  it('lists TON in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('TON mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "ton"')
      expect(read('src', file), file).toContain('CHECK_TON')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('Sui mainnet, Tron mainnet and TON mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('TON mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "ton"')
  })

  it('shows an example body with the fields the API accepts', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_TON)?.[1] ?? '') as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['chain', 'transaction', 'wallet'])
    expect(body.chain).toBe('ton')
  })
})
