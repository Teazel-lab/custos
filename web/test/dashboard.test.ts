import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { toEventSelector, toFunctionSelector } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { REFRESH_MS, renderDashboard } from '../src/dashboard'
import { parseStats, type StatsResponse } from '../src/stats'

const here = dirname(fileURLToPath(import.meta.url))
const ADDRESS = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const TX = '0x65c541b5ead404e0506bfc3d413736ad1bf07b4ef4579261bb47447cdd2a9903'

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
  replaceChildren(...nodes: Array<FakeNode | string>) { this.children = nodes }
  addEventListener(name: string, run: () => void) { this.listeners[name] = run }
  all(tag: string): FakeNode[] {
    return this.children.flatMap((child) =>
      typeof child === 'string' ? [] : [...(child.tag === tag ? [child] : []), ...child.all(tag)])
  }
}

const page = { createElement: (tag: string) => new FakeNode(tag), visibilityState: 'visible' }

function stats(change: Partial<StatsResponse> = {}): StatsResponse {
  return {
    verified: {
      count: 1,
      users: [{ address: ADDRESS, handle: 'teazel.ai', block: 136297369, timestamp: 1_796_000_000, txHash: TX }],
      indexing: false,
    },
    usage: { totalChecks: 1200, uniqueAgents: 7, uniqueAgentsCapped: false, verdicts: { safe: 600, warn: 300, danger: 300 } },
    agents: {
      clients: [
        { name: 'cursor', count: 1500, connections: 12, lastSeen: '2026-12-01T22:00:00.000Z' },
        { name: 'mcp', count: 40, connections: 0, lastSeen: '2026-12-01T21:00:00.000Z' },
      ],
      clientsCapped: false,
      uniqueWallets: 7,
      uniqueWalletsCapped: false,
      updatedAt: '2026-12-01T22:10:00.000Z',
    },
    degraded: false,
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...change,
  }
}

let stop = () => {}

/** Summary cards with a number, by title. */
function tiles(root: FakeNode): Record<string, string> {
  return Object.fromEntries(root.all('article').flatMap((tile) => {
    const value = tile.all('p').find((node) => node.className === 'stat-value')
    return value ? [[tile.all('h2')[0]!.textContent, value.textContent]] : []
  }))
}

function columnsOf(root: FakeNode): FakeNode[] {
  return root.all('div').find((node) => node.className === 'dash-columns')!.all('section')
}

async function mount(load: () => Promise<StatsResponse>): Promise<FakeNode> {
  const root = new FakeNode('main')
  stop = renderDashboard(root as unknown as HTMLElement, load)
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

describe('dashboard', () => {
  it('shows a loading state until the API answers', async () => {
    const root = await mount(() => new Promise(() => {}))
    expect(root.textContent).toContain('Loading activity')
    expect(root.all('progress')).toHaveLength(0)
  })

  it('renders the cards and both tables, without a goal', async () => {
    const root = await mount(async () => stats())
    const text = root.textContent
    expect(tiles(root)).toEqual({ 'Verified Agent IDs': '1', 'Connected Agents': '1', 'Total Pre-Sign Checks': '1,200' })
    expect(text).not.toMatch(/\/ 30|goal|to go/i)
    expect(text).toContain('1,200')
    expect(text).toContain('600 (50%)')
    expect(text).toContain('Agent wallets checked: 7.')
    expect(text).not.toContain('Active Agents')
    expect(text).toContain('teazel.ai')
    expect(text).toContain('136297369')
    expect(text).not.toContain('Loading activity')
    expect(root.all('progress')).toHaveLength(0)
    const links = root.all('a').map((link) => link.attrs.href ?? link.href)
    expect(links).toEqual([`https://bscscan.com/address/${ADDRESS}`, `https://bscscan.com/tx/${TX}`, `/wallet/${ADDRESS}`, '/activate'])
  })

  it('puts verified agents on the left and other agents on the right', async () => {
    const root = await mount(async () => stats())
    const [left, right, ...rest] = columnsOf(root)
    expect(rest).toEqual([])
    expect(left!.all('h2')[0]!.textContent).toBe('Verified Agents')
    expect(right!.all('h2')[0]!.textContent).toBe('Connected Agents')
    expect(left!.textContent).toContain('teazel.ai')
    expect(right!.textContent).not.toContain('teazel.ai')
    expect(right!.all('td').map((node) => node.textContent)).toEqual([
      'cursor', '1,500', '12', '2026-12-01 22:00 UTC', 'MCP, not named', '40', '0', '2026-12-01 21:00 UTC',
    ])
    for (const column of [left!, right!]) {
      expect(column.all('caption')).toHaveLength(1)
      expect(column.all('th').every((head) => head.attrs.scope === 'col')).toBe(true)
    }
    const css = readFileSync(join(here, '..', 'src', 'styles.css'), 'utf8')
    expect(css).toMatch(/\.dash-columns \{ display: grid; grid-template-columns: minmax\(0, 1fr\)/)
    expect(css).toMatch(/@media \(min-width: 800px\) \{\s+\.dash-columns \{ grid-template-columns: repeat\(2,/)
    expect(css).not.toContain('goal-bar')
  })

  it('separates no agents from an unreadable list, and marks capped numbers', async () => {
    const agents = stats().agents!
    const empty = await mount(async () => stats({ agents: { ...agents, clients: [], uniqueWallets: 0, updatedAt: null } }))
    expect(columnsOf(empty)[1]!.textContent).toContain('No agents recorded yet.')
    expect(columnsOf(empty)[1]!.all('tr')).toHaveLength(0)
    expect(tiles(empty)['Connected Agents']).toBe('0')
    stop()
    const capped = await mount(async () => stats({ agents: { ...agents, clientsCapped: true, uniqueWalletsCapped: true } }))
    expect(tiles(capped)['Connected Agents']).toBe('1+')
    expect(capped.textContent).toContain('Agent wallets checked: 7+.')
  })

  it('falls back to a short address when there is no handle or date', async () => {
    const base = stats()
    const user = { ...base.verified.users[0]!, handle: null, timestamp: null }
    const root = await mount(async () => stats({ verified: { ...base.verified, users: [user] } }))
    expect(root.all('strong').map((node) => node.textContent)).toContain('0xb35d…f516')
    expect(root.all('td').map((node) => node.textContent)).toContain('—')
  })

  it('separates an empty hub from a list it does not have', async () => {
    const empty = await mount(async () => stats({ verified: { count: 0, users: [], indexing: false } }))
    expect(empty.textContent).toContain('No Agent ID wallet has activated yet.')
    expect(tiles(empty)['Verified Agent IDs']).toBe('0')
    stop()
    const behind = await mount(async () => stats({ verified: { count: 1, users: [], indexing: true } }))
    expect(behind.textContent).not.toContain('No Agent ID wallet has activated yet.')
    expect(behind.textContent).toContain('Still reading activations')
  })

  it('shows dashes, not zeros, when a degraded API has no numbers', async () => {
    const root = await mount(async () => stats({
      verified: { count: null, users: [], indexing: true }, usage: null, agents: null, degraded: true, updatedAt: null,
    }))
    expect(root.textContent).toContain('Some data is missing or behind.')
    expect(tiles(root)).toEqual({ 'Verified Agent IDs': '—', 'Connected Agents': '—', 'Total Pre-Sign Checks': '—' })
    expect(root.textContent).toContain('Agent wallets checked: —')
    expect(root.textContent).toContain('The agent list could not be read right now.')
    expect(root.textContent).not.toContain('No agents recorded yet.')
    expect(root.all('strong').map((node) => node.textContent)).toEqual(['—', '—', '—'])
  })

  it('does not count the rows when the count is unknown', async () => {
    const root = await mount(async () => stats({ verified: { ...stats().verified, count: null }, degraded: true }))
    expect(tiles(root)['Verified Agent IDs']).toBe('—')
    expect(root.textContent).toContain('Chain data is missing or behind.')
    expect(root.textContent).toContain('teazel.ai')
  })

  it('shows an error with a retry that works', async () => {
    let fail = true
    const root = await mount(async () => {
      if (fail) throw new Error('The stats API did not answer.')
      return stats()
    })
    expect(root.textContent).toContain('Could not load activity.')
    expect(tiles(root)).toEqual({})
    expect(columnsOf(root).map((column) => column.textContent.includes('Could not load this list.'))).toEqual([true, true])
    fail = false
    root.all('button')[0]?.listeners.click?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(tiles(root)['Verified Agent IDs']).toBe('1')
    expect(root.textContent).not.toContain('Could not load activity.')
  })

  it('refreshes each minute, keeps old numbers on a failure, and stops when hidden or closed', async () => {
    let calls = 0
    const root = await mount(async () => {
      calls += 1
      if (calls === 2) throw new Error('down')
      return stats()
    })
    await vi.advanceTimersByTimeAsync(REFRESH_MS)
    expect(calls).toBe(2)
    expect(root.textContent).toContain('last successful load')
    expect(tiles(root)['Verified Agent IDs']).toBe('1')
    page.visibilityState = 'hidden'
    await vi.advanceTimersByTimeAsync(REFRESH_MS)
    expect(calls).toBe(2)
    page.visibilityState = 'visible'
    stop()
    await vi.advanceTimersByTimeAsync(REFRESH_MS * 3)
    expect(calls).toBe(2)
  })

  it('keeps API text as text', async () => {
    const base = stats()
    const user = { ...base.verified.users[0]!, handle: '<img src=x onerror=alert(1)>' }
    const root = await mount(async () => stats({ verified: { ...base.verified, users: [user] } }))
    expect(root.all('img')).toHaveLength(0)
    expect(root.textContent).toContain('<img src=x onerror=alert(1)>')
    for (const file of ['dashboard.ts', 'stats.ts', 'dom.ts']) {
      expect(readFileSync(join(here, '..', 'src', file), 'utf8')).not.toMatch(/innerHTML|insertAdjacentHTML|outerHTML/)
    }
  })

  it('has a route and a nav link', () => {
    const main = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8')
    expect(main).toContain("routeLink('/dashboard', 'Dashboard')")
    expect(main).toContain("'/dashboard': (root) => renderDashboard(root)")
  })
})

describe('stats response', () => {
  it('drops rows that cannot make a safe link and rejects missing counts', () => {
    const good = stats()
    const rows = [good.verified.users[0], { ...good.verified.users[0], address: 'javascript:alert(1)' }, { ...good.verified.users[0], txHash: '0x1' }, null]
    expect(parseStats({ ...good, verified: { ...good.verified, users: rows } }).verified.users).toHaveLength(1)
    expect(() => parseStats({ ...good, usage: {} })).toThrow(/expected shape/)
    expect(() => parseStats({ ...good, verified: { ...good.verified, count: undefined } })).toThrow(/expected shape/)
    expect(() => parseStats(null)).toThrow(/expected shape/)
    expect(parseStats({ ...good, usage: null }).usage).toBeNull()
  })

  it('treats a missing or malformed agents section as unknown, and keeps the rest', () => {
    const good = stats()
    const agents = good.agents!
    expect(parseStats(good)).toEqual(good)
    expect(parseStats({ ...good, agents: null }).agents).toBeNull()
    expect(parseStats({ ...good, agents: undefined }).agents).toBeNull()
    expect(parseStats({ ...good, agents: { ...agents, uniqueWallets: null } }).agents?.uniqueWallets).toBeNull()
    const row = agents.clients[0]!
    const bad = [
      'x', 7, {}, [], { ...agents, uniqueWallets: undefined }, { ...agents, clients: [null] },
      ...[{ name: '<b>' }, { name: 'a'.repeat(41) }, { count: -1 }, { connections: undefined }, { lastSeen: 'never' }]
        .map((change) => ({ ...agents, clients: [{ ...row, ...change }] })),
    ]
    for (const item of bad) expect(parseStats({ ...good, agents: item }), JSON.stringify(item)).toEqual({ ...good, agents: null })
  })

  it('loads the rest of the dashboard when the agents section is malformed', async () => {
    const root = await mount(async () => parseStats({ ...stats(), agents: { clients: 'broken' } }))
    expect(tiles(root)).toEqual({ 'Verified Agent IDs': '1', 'Connected Agents': '—', 'Total Pre-Sign Checks': '1,200' })
    expect(columnsOf(root)[0]!.textContent).toContain('teazel.ai')
    expect(columnsOf(root)[1]!.textContent).toContain('The agent list could not be read right now.')
    expect(root.textContent).not.toContain('Could not load activity.')
  })

  it('does not need a goal, and ignores one from an older API', () => {
    const good = stats()
    expect(parseStats({ ...good, verified: { ...good.verified, goal: 30 } })).toEqual(good)
  })
})

describe('hub selectors used by the API', () => {
  it('match the contract ABI', () => {
    const source = ['hub.ts', 'status.ts', 'activate.ts']
      .map((file) => readFileSync(join(here, '..', '..', 'api', 'src', file), 'utf8')).join('\n')
    const constant = (name: string) => new RegExp(`${name} = '(0x[0-9a-f]+)'`).exec(source)?.[1]
    expect({
      topic: constant('ACTIVATED_TOPIC'),
      count: constant('ACTIVATED_COUNT'),
      isProtected: constant('IS_PROTECTED'),
      checks: constant('CHECK_COUNT'),
      balance: constant('BALANCE_OF'),
      activate: /data: '(0x[0-9a-f]+)'/.exec(source)?.[1],
    }).toEqual({
      topic: toEventSelector('event Activated(address indexed wallet, uint256 timestamp)'),
      count: toFunctionSelector('function activatedCount()'),
      isProtected: toFunctionSelector('function isProtected(address)'),
      checks: toFunctionSelector('function checkCount(address)'),
      balance: toFunctionSelector('function balanceOf(address)'),
      activate: toFunctionSelector('function activate()'),
    })
  })
})
