import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { noscriptHtml } from '../src/prerender'
import { classifyPath, metaForPath, PUBLIC_ROUTES } from '../src/routes'
import { parseStats, type StatsResponse } from '../src/stats'
import { catchRates, chainName, percent, renderStatsPage, STATS_MEANING, STATS_REFRESH_MS } from '../src/statspage'
import { termsModalNeeded } from '../src/terms'

const here = dirname(fileURLToPath(import.meta.url))

/** Enough DOM for el(). It has no innerHTML, so a write to it would not show up as text. */
class FakeNode {
  tag: string
  className = ''
  attrs: Record<string, string> = {}
  children: Array<FakeNode | string> = []
  listeners: Record<string, () => void> = {}
  href = ''
  constructor(tag: string) { this.tag = tag }
  set textContent(value: string) { this.children = [value] }
  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join(' ')
  }
  setAttribute(key: string, value: string) { this.attrs[key] = value }
  append(...nodes: Array<FakeNode | string>) { this.children.push(...nodes) }
  prepend(...nodes: Array<FakeNode | string>) { this.children.unshift(...nodes) }
  replaceChildren(...nodes: Array<FakeNode | string>) { this.children = nodes }
  addEventListener(name: string, run: () => void) { this.listeners[name] = run }
  all(tag: string): FakeNode[] {
    return this.children.flatMap((child) =>
      typeof child === 'string' ? [] : [...(child.tag === tag ? [child] : []), ...child.all(tag)])
  }
}

const page = { createElement: (tag: string) => new FakeNode(tag), visibilityState: 'visible' }

/** The live numbers on the day this page was built. */
const LIVE = { totalChecks: 684, uniqueAgents: 9, uniqueAgentsCapped: false, verdicts: { safe: 84, warn: 523, danger: 77 }, chains: { '56': 681, '97': 2, '8453': 1 } }

function stats(change: Partial<StatsResponse> = {}): StatsResponse {
  return {
    verified: { count: 1, users: [], indexing: false },
    usage: structuredClone(LIVE),
    agents: null,
    degraded: false,
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...change,
  }
}

let stop = () => {}

/** Summary cards: title → big number. */
function tiles(root: FakeNode): Record<string, string> {
  return Object.fromEntries(root.all('article').flatMap((tile) => {
    const value = tile.all('p').find((node) => node.className === 'stat-value')
    return value ? [[tile.all('h2')[0]!.textContent, value.textContent]] : []
  }))
}

function chainRows(root: FakeNode): string[][] {
  return root.all('tbody').flatMap((body) => body.all('tr').map((row) => row.all('td').map((cell) => cell.textContent)))
}

async function mount(load: () => Promise<StatsResponse>): Promise<FakeNode> {
  const root = new FakeNode('main')
  stop = renderStatsPage(root as unknown as HTMLElement, load)
  await vi.advanceTimersByTimeAsync(0)
  return root
}

beforeEach(() => {
  vi.useFakeTimers()
  page.visibilityState = 'visible'
  vi.stubGlobal('document', page)
})

afterEach(() => {
  stop()
  stop = () => {}
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('catch-rate math', () => {
  it('divides danger, and warn plus danger, by every check with a verdict', () => {
    const rates = catchRates(LIVE)
    expect(rates.total).toBe(684)
    expect(rates.flaggedCount).toBe(600)
    expect(rates.danger).toBeCloseTo(77 / 684)
    expect(rates.flagged).toBeCloseTo(600 / 684)
    expect(percent(rates.danger)).toBe('11.3%')
    expect(percent(rates.flagged)).toBe('87.7%')
  })

  it('gives no rate, never NaN or Infinity, when there are no checks', () => {
    const rates = catchRates({ ...LIVE, totalChecks: 0, verdicts: { safe: 0, warn: 0, danger: 0 } })
    expect(rates).toEqual({ total: 0, flaggedCount: 0, danger: null, flagged: null })
    expect(percent(null)).toBe('—')
  })

  it('formats edges honestly', () => {
    expect(percent(0)).toBe('0.0%')
    expect(percent(1)).toBe('100.0%')
    expect(percent(1 / 10_000)).toBe('under 0.1%')
    expect(catchRates({ ...LIVE, verdicts: { safe: 0, warn: 0, danger: 3 } }).danger).toBe(1)
  })

  it('names the chains and falls back for a chain it does not know yet', () => {
    expect(chainName('56')).toBe('BNB Smart Chain')
    expect(chainName('97')).toBe('BNB testnet')
    expect(chainName('8453')).toBe('Base')
    expect(chainName('1')).toBe('Ethereum')
    expect(chainName('42161')).toBe('Arbitrum One')
    expect(chainName('137')).toBe('Polygon')
    expect(chainName('5042')).toBe('Arc')
    expect(chainName('99901')).toBe('Elysium')
    expect(chainName('4663')).toBe('Robinhood Chain')
    expect(chainName('solana')).toBe('Solana')
    expect(chainName('starknet')).toBe('Starknet')
    expect(chainName('sui')).toBe('Sui')
    expect(chainName('tron')).toBe('Tron')
    expect(chainName('ton')).toBe('TON')
    expect(chainName('near')).toBe('NEAR')
    expect(chainName('stellar')).toBe('Stellar')
    expect(chainName('999')).toBe('HyperEVM')
    expect(chainName('43114')).toBe('Avalanche')
    expect(chainName('10')).toBe('Optimism')
    expect(chainName('480')).toBe('World Chain')
    expect(chainName('3338')).toBe('peaq')
    expect(chainName('11')).toBe('Chain 11')
  })
})

describe('stats page', () => {
  it('shows a loading state before the first answer', () => {
    const root = new FakeNode('main')
    stop = renderStatsPage(root as unknown as HTMLElement, () => new Promise(() => {}))
    expect(root.textContent).toContain('Loading the numbers…')
    expect(root.all('h1')[0]!.textContent).toBe('Stats')
  })

  it('renders the live numbers, the rates and the chain breakdown', async () => {
    const root = await mount(async () => stats())
    expect(tiles(root)).toEqual({
      'Total Pre-Sign Checks': '684',
      'Danger Catch Rate': '11.3%',
      'Flagged Rate': '87.7%',
    })
    const text = root.textContent
    expect(text).toContain('77 of 684 checks came back danger')
    expect(text).toContain('600 of 684 checks came back warn or danger')
    const verdicts = root.all('ul').find((node) => node.className === 'verdict-list')!.all('li').map((li) => li.textContent.trim())
    expect(verdicts).toEqual(['Safe 84 (12.3%)', 'Warn 523 (76.5%)', 'Flagged danger 77 (11.3%)'])
    expect(chainRows(root)).toEqual([
      ['BNB Smart Chain', '681', '99.6%'],
      ['BNB testnet', '2', '0.3%'],
      ['Base', '1', '0.1%'],
    ])
    for (const line of STATS_MEANING) expect(text).toContain(line)
    expect(text).not.toMatch(/scams? (caught|stopped|blocked)/i)
    expect(text).toContain('It is not proof of a scam')
  })

  it('shows a real 0 with an honest note, and no rate, when nothing was counted', async () => {
    const zero = { ...LIVE, totalChecks: 0, verdicts: { safe: 0, warn: 0, danger: 0 }, chains: { '56': 0, '97': 0, '8453': 0 } }
    const root = await mount(async () => stats({ usage: zero }))
    expect(tiles(root)).toEqual({ 'Total Pre-Sign Checks': '0', 'Danger Catch Rate': '—', 'Flagged Rate': '—' })
    const text = root.textContent
    expect(text).toContain('No checks counted yet. Counts are approximate and can be low.')
    expect(text).toContain('No checks counted yet, so there is no rate.')
    expect(text).not.toMatch(/NaN|Infinity/)
    expect(chainRows(root)).toEqual([['BNB Smart Chain', '0', '—'], ['BNB testnet', '0', '—'], ['Base', '0', '—']])
  })

  it('says "not available right now", never 0, when the counters could not be read', async () => {
    const root = await mount(async () => stats({ usage: null, degraded: true }))
    const values = Object.values(tiles(root))
    expect(values).toHaveLength(4)
    expect(values.every((value) => value === '—')).toBe(true)
    const text = root.textContent
    expect(text).toContain('Not available right now.')
    expect(text).toContain('The chain breakdown is not available right now.')
    expect(text).toContain('Some data is missing or behind.')
    expect(root.all('p').filter((node) => node.className === 'stat-value').map((node) => node.textContent)).not.toContain('0')
  })

  it('keeps the totals when the chain list is missing or malformed', async () => {
    const { chains: _drop, ...older } = LIVE
    for (const usage of [older, { ...LIVE, chains: null }]) {
      const root = await mount(async () => stats({ usage }))
      expect(tiles(root)['Total Pre-Sign Checks']).toBe('684')
      expect(root.textContent).toContain('The chain breakdown is not available right now.')
      stop()
    }
  })

  it('shows an error and a retry when the first load fails, then recovers', async () => {
    let fail = true
    const root = await mount(async () => {
      if (fail) throw new Error('Rate limit exceeded. Wait a minute and try again.')
      return stats()
    })
    expect(root.textContent).toContain('Could not load the stats. Rate limit exceeded.')
    expect(root.textContent).toContain('The numbers could not be loaded.')
    expect(root.textContent).not.toContain('684')
    fail = false
    root.all('button').find((button) => button.textContent === 'Try again')!.listeners.click!()
    await vi.advanceTimersByTimeAsync(0)
    expect(tiles(root)['Total Pre-Sign Checks']).toBe('684')
    expect(root.textContent).not.toContain('Could not load')
  })

  it('hides internal error text and keeps the last numbers when a refresh fails', async () => {
    let calls = 0
    const root = await mount(async () => {
      calls += 1
      if (calls > 1) throw new TypeError('fetch failed: secret internals')
      return stats()
    })
    await vi.advanceTimersByTimeAsync(STATS_REFRESH_MS)
    expect(root.textContent).toContain('Could not load the stats. The stats API did not answer.')
    expect(root.textContent).toContain('The numbers below are from the last successful load.')
    expect(root.textContent).not.toContain('secret internals')
    expect(tiles(root)['Total Pre-Sign Checks']).toBe('684')
  })

  it('refreshes every minute while visible and stops when the page is left', async () => {
    let calls = 0
    await mount(async () => { calls += 1; return stats() })
    expect(calls).toBe(1)
    await vi.advanceTimersByTimeAsync(STATS_REFRESH_MS)
    expect(calls).toBe(2)
    page.visibilityState = 'hidden'
    await vi.advanceTimersByTimeAsync(STATS_REFRESH_MS)
    expect(calls).toBe(2)
    page.visibilityState = 'visible'
    stop()
    await vi.advanceTimersByTimeAsync(STATS_REFRESH_MS * 3)
    expect(calls).toBe(2)
  })

  it('renders text only', async () => {
    const root = await mount(async () => stats({ usage: { ...LIVE, chains: { '56': 1, '424242': 5 } } }))
    expect(root.all('img')).toHaveLength(0)
    expect(chainRows(root)).toEqual([['BNB Smart Chain', '1', '16.7%'], ['Chain 424242', '5', '83.3%']])
    for (const file of ['statspage.ts', 'stats.ts', 'dom.ts']) {
      expect(readFileSync(join(here, '..', 'src', file), 'utf8')).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/)
    }
  })
})

describe('stats response chains', () => {
  const body = () => ({ verified: { count: 1, users: [], indexing: false }, usage: structuredClone(LIVE), agents: null, degraded: false, updatedAt: null })

  it('reads the chain counts the API sends', () => {
    expect(parseStats(body()).usage!.chains).toEqual({ '56': 681, '97': 2, '8453': 1 })
  })

  it('leaves the field out for an older API, and nulls a malformed list without losing the totals', () => {
    const older = body() as { usage: Record<string, unknown> }
    delete older.usage.chains
    expect(parseStats(older).usage).not.toHaveProperty('chains')
    for (const chains of [null, [], { '56': -1 }, { '56': 1.5 }, { '<img src=x>': 1 }, { '56': '3' }]) {
      const parsed = parseStats({ ...body(), usage: { ...LIVE, chains } })
      expect(parsed.usage!.chains, JSON.stringify(chains)).toBeNull()
      expect(parsed.usage!.totalChecks).toBe(684)
    }
  })
})

describe('stats route', () => {
  it('is a public page with its own title and description', () => {
    expect(Object.hasOwn(PUBLIC_ROUTES, '/stats')).toBe(true)
    expect(classifyPath('/stats/').kind).toBe('page')
    expect(metaForPath('/stats')).toMatchObject({ title: 'Stats — Custos', canonical: 'https://custosprotocol.com/stats', robots: null })
  })

  it('is wired into the router and the navigation', () => {
    const main = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8')
    expect(main).toContain("'/stats': (root) => renderStatsPage(root)")
    expect(main).toContain("routeLink('/stats', 'Stats')")
    expect(noscriptHtml('/docs')).toContain('<a href="/stats">Stats</a>')
  })

  it('has prerendered content that defines the rates', () => {
    const html = noscriptHtml('/stats')
    expect(html).toContain('<h1>Stats</h1>')
    for (const line of STATS_MEANING) expect(html).toContain(line)
    // Legal links stay in the footer, the rest in the header.
    expect(html.indexOf('<a href="/stats">')).toBeLessThan(html.indexOf('<main>'))
    expect(html.indexOf('<a href="/terms">')).toBeGreaterThan(html.indexOf('<footer>'))
  })

  it('is behind the Terms gate like /dashboard', () => {
    expect(termsModalNeeded('/stats', false)).toBe(true)
    expect(termsModalNeeded('/stats/', false)).toBe(true)
    expect(termsModalNeeded('/stats', true)).toBe(false)
    expect(termsModalNeeded('/stats', false)).toBe(termsModalNeeded('/dashboard', false))
  })
})
