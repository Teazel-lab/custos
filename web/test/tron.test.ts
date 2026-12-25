import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_TRON } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('Tron on the site', () => {
  it('keeps Tron out of the EVM chain table and names it in the home strip', () => {
    expect(Object.keys(CHAINS)).not.toContain('tron')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/\btron\b/i)
    expect(read('src', 'pages.ts')).toContain('      tronName(),')
  })

  it('lists Tron in the home strip with the official symbol, unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import tronMark from './assets/tron.svg'")
    expect(pages).toContain('      tronName(),')
    const tronName = /function tronName\(\): HTMLElement \{\n[\s\S]*?\n\}/.exec(pages)?.[0] ?? ''
    expect(tronName).toContain("el('img', { class: 'chain-logo', attrs: { src: tronMark, alt: '', width: '2094', height: '2094', 'aria-hidden': 'true' } })")
    expect(tronName).toContain("el('span', { text: 'Tron' })")
    expect(pages).not.toContain('Name only')
    const logo = read('src', 'assets', 'tron.svg')
    expect(logo).toContain('viewBox="290 485 2094 2094"')
    expect(logo.match(/fill="#[0-9A-F]+"/g)).toEqual(['fill="#EA0029"'])
  })

  it('names Tron on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.tron).toBe('Tron')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, tron: 1 })).usage?.chains).toEqual({ 56: 1, tron: 1 })
    expect(parseStats(body({ 56: 1, sui: 1 })).usage?.chains).toEqual({ 56: 1, sui: 1 })
  })

  it('lists Tron in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('Tron mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "tron"')
      expect(read('src', file), file).toContain('CHECK_TRON')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('Sui mainnet, Tron mainnet, TON mainnet, NEAR mainnet and Stellar mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('Tron mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "tron"')
  })

  it('shows an example body with the fields the API accepts', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_TRON)?.[1] ?? '') as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['chain', 'transaction', 'owner'])
    expect(body.chain).toBe('tron')
  })
})
