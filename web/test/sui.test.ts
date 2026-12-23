import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_SUI } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('Sui on the site', () => {
  it('keeps Sui out of the EVM chain table', () => {
    expect(Object.keys(CHAINS)).not.toContain('sui')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/\bsui\b/i)
  })

  it('names Sui on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.sui).toBe('Sui')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, sui: 1 })).usage?.chains).toEqual({ 56: 1, sui: 1 })
    expect(parseStats(body({ 56: 1, starknet: 1 })).usage?.chains).toEqual({ 56: 1, starknet: 1 })
  })

  it('lists Sui in the home strip with the official droplet, unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import suiMark from './assets/sui-droplet.svg'")
    expect(pages).toContain('      suiName(),')
    const logo = read('src', 'assets', 'sui-droplet.svg')
    expect(logo).toContain('viewBox="0 0 783 1000"')
    expect(logo.match(/fill="#[0-9A-F]+"/g)).toEqual(['fill="#298DFF"'])
  })

  it('lists Sui in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('Sui mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "sui"')
      expect(read('src', file), file).toContain('CHECK_SUI')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('Starknet mainnet and Sui mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('Sui mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "sui"')
  })

  it('shows an example body with the fields the API accepts', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_SUI)?.[1] ?? '') as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['chain', 'transaction', 'sender'])
    expect(body.chain).toBe('sui')
  })
})
