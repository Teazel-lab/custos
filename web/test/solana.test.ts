import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS, CHAIN_IDS } from '../src/config'
import { FAQ } from '../src/faq'
import { PRIVACY, TERMS, LEGAL_UPDATED } from '../src/legal'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')
const flat = (sections: typeof TERMS) => sections.flatMap((s) => [s.title, ...s.blocks.flat()]).join('\n')

describe('Solana on the site', () => {
  it('keeps Solana out of the EVM chain table', () => {
    expect(Object.keys(CHAINS)).not.toContain('solana')
    expect(read('src', 'config.ts')).not.toMatch(/solana/i)
  })

  it('names Solana on the stats page and accepts the solana key from /stats', () => {
    expect(CHAIN_NAMES.solana).toBe('Solana')
    const body = {
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 3, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 1 }, chains: { 56: 1, 8453: 1, solana: 1 } },
      agents: null,
      degraded: false,
      updatedAt: null,
    }
    expect(parseStats(body).usage?.chains).toEqual({ 56: 1, 8453: 1, solana: 1 })
  })

  it('still rejects a malformed chain key in /stats', () => {
    const usage = { totalChecks: 3, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 1 } }
    const parsed = parseStats({ verified: { count: 0, users: [], indexing: false }, usage: { ...usage, chains: { sol: 1 } }, agents: null, degraded: false, updatedAt: null })
    expect(parsed.usage?.chains).toBeNull()
  })

  it('lists Solana in the home strip with the official logomark, unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import solanaMark from './assets/solana-logomark.svg'")
    expect(pages).toContain('solanaName()')
    expect(pages).not.toContain("['Solana', [")
    const logo = read('src', 'assets', 'solana-logomark.svg')
    expect(logo).toContain('<svg')
    expect(logo).toContain('#9945FF')
  })

  it('lists Solana in the FAQ, docs, meta description and Terms without touching the date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('Solana mainnet')
    expect(read('src', 'pages.ts')).toContain('chain "solana"')
    expect(read('src', 'prerender.ts')).toContain('chain "solana"')
    // Mainnets: every EVM chain but BSC testnet (97), plus Solana, Starknet, Sui, Tron, TON, NEAR and Stellar. The description names three of them.
    const mainnets = CHAIN_IDS.filter((id) => id !== 97).length + 7
    const description = `When money is involved, trust isn't optional. Custos reviews a transaction on BNB Chain, Base, Solana and ${mainnets - 3} more chains before an AI agent signs it.`
    expect(description).toMatch(/Solana/)
    expect(description.length).toBeLessThanOrEqual(200)
    expect(read('index.html')).toContain(description)
    expect(read('src', 'routes.ts')).toContain(description)
    expect(flat(TERMS)).toContain('Solana mainnet')
    expect(flat(PRIVACY)).not.toMatch(/Solana/)
    expect(LEGAL_UPDATED).toBe('16 December 2026')
  })

  it('does not offer Solana on the EVM-only revoke, token and agent pages', () => {
    for (const file of ['revoke.ts', 'token.ts', 'agent.ts', 'chain.ts']) {
      let source = ''
      try { source = read('src', file) } catch { continue }
      expect(source).not.toMatch(/solana/i)
    }
  })

  it('documents Solana in llms.txt', () => {
    expect(read('public', 'llms.txt')).toContain('Solana')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "solana"')
  })
})
