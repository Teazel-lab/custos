import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CHAINS } from '../src/config'
import { FAQ } from '../src/faq'
import { LEGAL_UPDATED, TERMS } from '../src/legal'
import { CHECK_STARKNET } from '../src/snippets'
import { parseStats } from '../src/stats'
import { CHAIN_NAMES } from '../src/statspage'

const here = dirname(fileURLToPath(import.meta.url))
const read = (...parts: string[]) => readFileSync(join(here, '..', ...parts), 'utf8')

describe('Starknet on the site', () => {
  it('keeps Starknet out of the EVM chain table', () => {
    expect(Object.keys(CHAINS)).not.toContain('starknet')
    for (const file of ['config.ts', 'chain.ts', 'revoke.ts', 'agent.ts']) expect(read('src', file), file).not.toMatch(/starknet/i)
  })

  it('names Starknet on the stats page, with and without the key in /stats', () => {
    expect(CHAIN_NAMES.starknet).toBe('Starknet')
    const body = (chains: Record<string, number>) => ({
      verified: { count: 0, users: [], indexing: false },
      usage: { totalChecks: 2, uniqueAgents: 1, uniqueAgentsCapped: false, verdicts: { safe: 1, warn: 1, danger: 0 }, chains },
      agents: null,
      degraded: false,
      updatedAt: null,
    })
    expect(parseStats(body({ 56: 1, starknet: 1 })).usage?.chains).toEqual({ 56: 1, starknet: 1 })
    expect(parseStats(body({ 56: 1, solana: 1 })).usage?.chains).toEqual({ 56: 1, solana: 1 })
  })

  it('lists Starknet in the home strip with the official symbol, unaltered', () => {
    const pages = read('src', 'pages.ts')
    expect(pages).toContain("import starknetMark from './assets/starknet-symbol.svg'")
    expect(pages).toContain('      starknetName(),')
    const logo = read('src', 'assets', 'starknet-symbol.svg')
    for (const part of ['viewBox="0 0 158 158"', '#0C0C4F', '#EC796B', '#FAFAFA']) expect(logo).toContain(part)
  })

  it('lists Starknet in the FAQ, docs, Terms and llms files without touching the Terms date', () => {
    expect(FAQ.map((item) => item.answer).join('\n')).toContain('Starknet mainnet')
    for (const file of ['pages.ts', 'prerender.ts']) {
      expect(read('src', file), file).toContain('chain "starknet"')
      expect(read('src', file), file).toContain('CHECK_STARKNET')
    }
    expect(TERMS.flatMap((section) => section.blocks.flat()).join('\n')).toContain('Solana mainnet, Starknet mainnet, Sui mainnet, Tron mainnet, TON mainnet, NEAR mainnet and Stellar mainnet')
    expect(LEGAL_UPDATED).toBe('16 December 2026')
    expect(read('public', 'llms.txt')).toContain('Starknet mainnet')
    expect(read('public', 'llms-full.txt')).toContain('"chain": "starknet"')
  })

  it('shows an example body the API accepts: chain, account and calls only', () => {
    const body = JSON.parse(/-d '(.*)'$/.exec(CHECK_STARKNET)?.[1] ?? '') as { calls: Record<string, unknown>[] }
    expect(Object.keys(body)).toEqual(['chain', 'account', 'calls'])
    expect(Object.keys(body.calls[0] ?? {})).toEqual(['contract_address', 'entrypoint', 'calldata'])
  })
})
