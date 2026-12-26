import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_STELLAR } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('Stellar on the site', () => {
  it('keeps Stellar out of the EVM chain table', () => {
    expect(Object.keys(CHAINS)).not.toContain('stellar')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/\bstellar\b/i)
  })

  it('lists Stellar in the home strip with the official symbol, its path unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import stellarMark from './assets/stellar-symbol.svg'")
    expect(pages).toContain('      stellarName(),')
    const label = /function stellarName\(\): HTMLElement \{[\s\S]*?\n\}/.exec(pages)?.[0]
    expect(label).toContain("el('img', { class: 'chain-logo', attrs: { src: stellarMark, alt: '', width: '32', height: '26', 'aria-hidden': 'true' } })")
    expect(label).toContain("el('span', { text: 'Stellar' })")
    const logo = read('src', 'assets', 'stellar-symbol.svg')
    expect(logo).toContain('viewBox="0 0 32 26"')
    // An image has no text colour to take over, so currentColor would be black on the dark page.
    expect(logo).not.toContain('currentColor')
    const paths = [...logo.matchAll(/ d="([^"]+)"/g)].map((match) => match[1]!)
    expect(paths).toHaveLength(1)
    // The symbol in the logo on stellar.org, read 25 Dec 2026.
    expect(createHash('sha256').update(paths.join('')).digest('hex')).toBe('31d817ac05d499feaa2778fa157203a0405cbe9c132a4247f2552ba8046a831e')
  })

  it('names Stellar on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.stellar).toBe('Stellar')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, stellar: 1 })).usage?.chains).toEqual({ 56: 1, stellar: 1 })
    expect(parseStats(body({ 56: 1, near: 1 })).usage?.chains).toEqual({ 56: 1, near: 1 })
  })

  it('lists Stellar in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('Stellar mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "stellar"')
      expect(read('src', file), file).toContain('CHECK_STELLAR')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('TON mainnet, NEAR mainnet and Stellar mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('Stellar mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "stellar"')
  })

  it('shows an example body with the fields the API accepts, and says to send the signer', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_STELLAR)?.[1] ?? '') as Record<string, unknown>
    expect(Object.keys(body)).toEqual(['chain', 'transaction', 'signer'])
    expect(body.chain).toBe('stellar')
    for (const file of ['pages.ts', 'prerender.ts']) expect(read('src', file), file).toContain('Always send signer, because')
    expect(read('public', 'llms-full.txt')).toContain('Always send `signer`')
  })
})
