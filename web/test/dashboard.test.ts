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
      goal: 30,
      users: [{ address: ADDRESS, handle: 'teazel.ai', block: 136297369, timestamp: 1_796_000_000, txHash: TX }],
      indexing: false,
    },
    usage: { totalChecks: 1200, uniqueAgents: 7, uniqueAgentsCapped: false, verdicts: { safe: 600, warn: 300, danger: 300 } },
    degraded: false,
    updatedAt: '2026-12-02T00:00:00.000Z',
    ...change,
  }
}

let stop = () => {}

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

  it('renders the cards, the goal bar, and the table', async () => {
    const root = await mount(async () => stats())
    const text = root.textContent
    expect(text).toContain('1 / 30')
    expect(text).toContain('29 to go.')
    expect(text).toContain('1,200')
    expect(text).toContain('600 (50%)')
    expect(text).toContain('Submitted sender addresses (unverified)')
    expect(text).not.toContain('Active Agents')
    expect(text).toContain('teazel.ai')
    expect(text).toContain('136297369')
    expect(text).not.toContain('Loading activity')
    expect(root.all('progress')[0]?.attrs).toMatchObject({ max: '30', value: '1' })
    const links = root.all('a').map((link) => link.attrs.href ?? link.href)
    expect(links).toEqual([`https://bscscan.com/address/${ADDRESS}`, `https://bscscan.com/tx/${TX}`, '/activate'])
  })

  it('falls back to a short address when there is no handle or date', async () => {
    const base = stats()
    const user = { ...base.verified.users[0]!, handle: null, timestamp: null }
    const root = await mount(async () => stats({ verified: { ...base.verified, users: [user] } }))
    expect(root.all('strong').map((node) => node.textContent)).toContain('0xb35d…f516')
    expect(root.all('td').map((node) => node.textContent)).toContain('—')
  })

  it('separates an empty hub from a list it does not have', async () => {
    const empty = await mount(async () => stats({ verified: { count: 0, goal: 30, users: [], indexing: false } }))
    expect(empty.textContent).toContain('No Agent ID wallet has activated yet.')
    expect(empty.textContent).toContain('0 / 30')
    stop()
    const behind = await mount(async () => stats({ verified: { count: 1, goal: 30, users: [], indexing: true } }))
    expect(behind.textContent).not.toContain('No Agent ID wallet has activated yet.')
    expect(behind.textContent).toContain('Still reading activations')
  })

  it('shows dashes, not zeros, when a degraded API has no numbers', async () => {
    const root = await mount(async () => stats({
      verified: { count: null, goal: 30, users: [], indexing: true }, usage: null, degraded: true, updatedAt: null,
    }))
    expect(root.textContent).toContain('Some data is missing or behind.')
    expect(root.textContent).toContain('— / 30')
    // No value attribute is an unknown progress. A value of 0 would claim zero users.
    expect(root.all('progress')[0]?.attrs).toMatchObject({ max: '30' })
    expect(root.all('progress')[0]?.attrs).not.toHaveProperty('value')
    expect(root.all('strong').map((node) => node.textContent)).toEqual(['—', '—', '—'])
  })

  it('does not count the rows when the count is unknown', async () => {
    const root = await mount(async () => stats({ verified: { ...stats().verified, count: null }, degraded: true }))
    expect(root.textContent).toContain('— / 30')
    expect(root.textContent).not.toContain('1 / 30')
    expect(root.textContent).toContain('teazel.ai')
  })

  it('shows an error with a retry that works', async () => {
    let fail = true
    const root = await mount(async () => {
      if (fail) throw new Error('The stats API did not answer.')
      return stats()
    })
    expect(root.textContent).toContain('Could not load activity.')
    expect(root.textContent).not.toContain('/ 30')
    fail = false
    root.all('button')[0]?.listeners.click?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(root.textContent).toContain('1 / 30')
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
    expect(root.textContent).toContain('1 / 30')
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
