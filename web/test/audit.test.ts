import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAddress } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  parseWalletChecks,
  parseWalletVerdicts,
  renderWalletAudit,
  searchAddress,
  walletFromPath,
  walletPath,
  walletSearch,
  type AuditLoaders,
  type WalletChecks,
  type WalletVerdicts,
} from '../src/audit'
import { renderDashboard } from '../src/dashboard'
import type { StatsResponse } from '../src/stats'

const here = dirname(fileURLToPath(import.meta.url))
const ADDRESS = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const CHECKSUM = getAddress(ADDRESS)
const TX = '0x65c541b5ead404e0506bfc3d413736ad1bf07b4ef4579261bb47447cdd2a9903'
const TARGET = '0x' + 'ef'.repeat(20)

/** Enough DOM for el(). It has no innerHTML, so a write to it would not show up as text. */
class FakeNode {
  tag: string
  className = ''
  attrs: Record<string, string> = {}
  children: Array<FakeNode | string> = []
  listeners: Record<string, (event?: unknown) => void> = {}
  href = ''
  value = ''
  constructor(tag: string) { this.tag = tag }
  set textContent(value: string) { this.children = [value] }
  get textContent(): string {
    return this.children.map((child) => (typeof child === 'string' ? child : child.textContent)).join(' ')
  }
  setAttribute(key: string, value: string) { this.attrs[key] = value }
  removeAttribute(key: string) { delete this.attrs[key] }
  append(...nodes: Array<FakeNode | string>) { this.children.push(...nodes) }
  replaceChildren(...nodes: Array<FakeNode | string>) { this.children = nodes }
  addEventListener(name: string, run: (event?: unknown) => void) { this.listeners[name] = run }
  all(tag: string): FakeNode[] {
    return this.children.flatMap((child) =>
      typeof child === 'string' ? [] : [...(child.tag === tag ? [child] : []), ...child.all(tag)])
  }
}

const page = { createElement: (tag: string) => new FakeNode(tag), visibilityState: 'visible' }

function stats(): StatsResponse {
  return {
    verified: {
      count: 1,
      users: [{
        address: ADDRESS, handle: 'teazel.ai', block: 136297369, timestamp: 1_796_000_000, txHash: TX,
        checkCount: 3, isProtected: true, apiChecks: { total: 9, safe: 5, warn: 3, danger: 1 },
      }],
      indexing: false,
    },
    usage: null,
    agents: null,
    degraded: false,
    updatedAt: '2026-12-02T00:00:00.000Z',
  }
}

function verdicts(change: Partial<WalletVerdicts> = {}): WalletVerdicts {
  return {
    wallet: ADDRESS, isProtected: true, hasAgentId: true, handle: 'teazel.ai', checkCount: 4, uniqueCount: 1, capped: false,
    verdicts: [{ target: TARGET, chainId: 56, verdict: 'BLOCK', timestamp: '2026-12-03T00:00:00.000Z' }],
    ...change,
  }
}

function checks(change: Partial<WalletChecks> = {}): WalletChecks {
  return {
    wallet: ADDRESS,
    recordingSince: '2026-12-06T09:00:00.000Z',
    updatedAt: '2026-12-06T10:05:00.000Z',
    count: 2,
    dropped: 0,
    checks: [
      {
        id: 'aaaaaaaa', timestamp: '2026-12-06T10:00:00.000Z', chainId: 8453, target: TARGET, verdict: 'BLOCK', score: 5, complete: true, via: 'mcp',
        reasons: [{ code: 'unlimited_approval', severity: 'danger', message: 'Unlimited approval to an unknown spender.' }],
      },
      { id: 'bbbbbbbb', timestamp: '2026-12-06T09:00:00.000Z', chainId: 56, target: TARGET, verdict: 'SAFE', score: 96, complete: true, via: 'api', reasons: [] },
    ],
    ...change,
  }
}

let stop = () => {}

async function mount(loaders: Partial<AuditLoaders> = {}, address = ADDRESS): Promise<{ root: FakeNode; calls: string[] }> {
  const calls: string[] = []
  const root = new FakeNode('main')
  stop = renderWalletAudit(root as unknown as HTMLElement, address, {
    stats: loaders.stats ?? (async () => stats()),
    verdicts: async (who) => { calls.push(`verdicts ${who}`); return (loaders.verdicts ?? (async () => verdicts()))(who) },
    checks: async (who) => { calls.push(`checks ${who}`); return (loaders.checks ?? (async () => checks()))(who) },
  })
  await vi.advanceTimersByTimeAsync(0)
  return { root, calls }
}

function cells(root: FakeNode, label: string): string[] {
  const section = root.all('section').find((node) => node.attrs['aria-label'] === label)!
  return section.all('td').map((node) => node.textContent)
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('document', page)
})

afterEach(() => {
  stop()
  stop = () => {}
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe('routing', () => {
  it('reads a wallet address from /wallet/:address, and nothing else', () => {
    expect(walletFromPath(`/wallet/${CHECKSUM}`)).toBe(ADDRESS)
    expect(walletFromPath(`/wallet/${ADDRESS}`)).toBe(ADDRESS)
    for (const path of ['/wallet', '/wallet/teazel.ai', '/wallet/teazel', `/wallet/${ADDRESS}/x`, `/wallets/${ADDRESS}`, `/wallet/${ADDRESS}0`, '/dashboard']) {
      expect(walletFromPath(path), path).toBeNull()
    }
    expect(walletPath(CHECKSUM)).toBe(`/wallet/${ADDRESS}`)
  })

  it('is wired into the router, with the dashboard linking by address', () => {
    const main = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8')
    expect(main).toContain('walletFromPath(path)')
    expect(main).toContain('renderWalletAudit(root, wallet)')
    const dashboard = readFileSync(join(here, '..', 'src', 'dashboard.ts'), 'utf8')
    expect(dashboard).toContain('routeLink(walletPath(user.address)')
    expect(dashboard).not.toMatch(/walletPath\(user\.handle/)
  })
})

describe('search', () => {
  it('accepts a pasted 0x address and refuses handles and other text', () => {
    expect(searchAddress(`  ${CHECKSUM}\n`)).toBe(ADDRESS)
    for (const bad of ['', 'teazel.ai', 'teazel', 'vitalik.eth', ADDRESS.slice(2), `${ADDRESS}0`, '0x' + 'zz'.repeat(20)]) {
      expect(searchAddress(bad), bad).toBeNull()
    }
  })

  it('goes to the wallet page for an address and stays put with an error for a handle', () => {
    const go = vi.fn()
    const form = walletSearch(go) as unknown as FakeNode
    const box = form.all('input')[0]!
    const prevent = vi.fn()
    box.value = 'teazel.ai'
    form.listeners.submit?.({ preventDefault: prevent })
    expect(go).not.toHaveBeenCalled()
    expect(form.textContent).toContain('Agent ID handles cannot be searched')
    box.value = CHECKSUM
    form.listeners.submit?.({ preventDefault: prevent })
    expect(go).toHaveBeenCalledWith(`/wallet/${ADDRESS}`)
    expect(prevent).toHaveBeenCalledTimes(2)
    expect(form.attrs.role).toBe('search')
  })

  it('is on the dashboard', async () => {
    const root = new FakeNode('main')
    stop = renderDashboard(root as unknown as HTMLElement, async () => stats())
    await vi.advanceTimersByTimeAsync(0)
    expect(root.all('form').map((form) => form.attrs.role)).toEqual(['search'])
    const links = root.all('a').map((link) => link.href)
    expect(links).toContain(`/wallet/${ADDRESS}`)
    expect(links.some((href) => href.includes('teazel'))).toBe(false)
  })
})

describe('wallet page', () => {
  it('shows the wallet, its Agent ID, every recorded check, the flagged contracts, and the logCheck count', async () => {
    const { root, calls } = await mount()
    const text = root.textContent
    expect(calls.sort()).toEqual([`checks ${ADDRESS}`, `verdicts ${ADDRESS}`])
    expect(text).toContain(CHECKSUM)
    expect(text).toContain('teazel.ai')
    expect(text).toContain('Activated on CustosHub')
    expect(cells(root, 'API checks')).toEqual([
      '2026-12-06 10:00 UTC', 'Base', '0xefef…efef', 'BLOCK (danger)', '5',
      expect.stringMatching(/danger unlimited_approval {2}Unlimited approval to an unknown spender\. Via MCP\./),
      '2026-12-06 09:00 UTC', 'BSC', '0xefef…efef', 'SAFE', '96', 'No reasons. Via API.',
    ])
    const links = root.all('a').map((link) => link.attrs.href ?? link.href)
    expect(links).toContain(`https://basescan.org/address/${TARGET}`)
    expect(links).toContain(`https://bscscan.com/tx/${TX}`)
    expect(cells(root, 'Flagged contracts')).toEqual(['2026-12-03 00:00 UTC', 'BSC', '0xefef…efef', 'BLOCK (danger)'])
    expect(text).toContain('CustosHub counts 4 logCheck calls from this wallet.')
    expect(text).toContain('does not index those events yet')
    expect(text).toContain('cannot be backfilled')
    expect(text).toContain('2026-12-06 09:00 UTC')
    // Summary values.
    const values = root.all('p').filter((node) => node.className === 'stat-value').map((node) => node.textContent)
    expect(values).toEqual(['teazel.ai', '2', '9', '4'])
    // Verdict classes come from a fixed map.
    expect(root.all('span').filter((node) => node.className.startsWith('pill')).map((node) => node.className))
      .toEqual(['pill danger', 'pill danger', 'pill safe', 'pill danger'])
  })

  it('says how many older checks were dropped, and marks incomplete checks', async () => {
    const base = checks()
    const { root } = await mount({ checks: async () => ({ ...base, dropped: 7, checks: [{ ...base.checks[0]!, verdict: 'WARN', complete: false }] }) })
    expect(root.textContent).toContain('7 older checks were recorded and later removed.')
    expect(cells(root, 'API checks')[3]).toBe('WARN  incomplete')
  })

  it('does not call a failed read empty, and keeps what did load', async () => {
    const { root } = await mount({
      checks: async () => { throw new Error('The check log did not load.') },
      stats: async () => { throw new Error('Rate limit exceeded. Wait a minute and try again.') },
    })
    const text = root.textContent
    expect(text).toContain('Some data could not be loaded.')
    expect(text).toContain('The check log did not load.')
    expect(text).toContain('Rate limit exceeded.')
    expect(text).toContain('The check log could not be read right now.')
    expect(text).not.toContain('No checks recorded')
    // The handle and the logCheck count still come from the verdicts endpoint.
    expect(text).toContain('teazel.ai')
    expect(text).toContain('CustosHub counts 4 logCheck calls')
  })

  it('explains an empty log for a wallet that is not activated', async () => {
    const { root } = await mount({
      stats: async () => ({ ...stats(), verified: { count: 0, users: [], indexing: false } }),
      verdicts: async () => verdicts({ isProtected: false, hasAgentId: false, handle: null, checkCount: 0, verdicts: [] }),
      checks: async () => checks({ count: 0, checks: [], recordingSince: null }),
    }, '0x' + '12'.repeat(20))
    const text = root.textContent
    expect(text).toContain('Not activated on CustosHub.')
    expect(text).toContain('Custos keeps this log only for wallets activated on CustosHub.')
    expect(text).toContain('No flagged contracts recorded.')
    expect(text).toContain('CustosHub counts 0 logCheck calls')
  })

  it('renders nothing after it was left', async () => {
    let finish: (value: WalletChecks) => void = () => {}
    const root = new FakeNode('main')
    const loaders: AuditLoaders = {
      stats: async () => stats(),
      verdicts: async () => verdicts(),
      checks: () => new Promise((resolve) => { finish = resolve }),
    }
    const leave = renderWalletAudit(root as unknown as HTMLElement, ADDRESS, loaders)
    await vi.advanceTimersByTimeAsync(0)
    expect(root.textContent).toContain('Loading this wallet')
    leave()
    finish(checks())
    await vi.advanceTimersByTimeAsync(0)
    expect(root.textContent).toContain('Loading this wallet')
  })
})

describe('response shape', () => {
  it('drops check rows that would make a bad link or class name', () => {
    const parsed = parseWalletChecks({
      wallet: ADDRESS, recordingSince: 'yesterday', updatedAt: null, count: 4, dropped: -1,
      checks: [
        { timestamp: '2026-12-06T10:00:00.000Z', chainId: 56, target: 'javascript:alert(1)', verdict: 'SAFE', score: 90, reasons: [] },
        { timestamp: '2026-12-06T10:00:00.000Z', chainId: 11, target: TARGET, verdict: 'SAFE', score: 90, reasons: [] },
        { timestamp: '2026-12-06T10:00:00.000Z', chainId: 56, target: TARGET, verdict: 'danger', score: 90, reasons: [] },
        {
          timestamp: '2026-12-06T10:00:00.000Z', chainId: 56, target: TARGET, verdict: 'WARN', score: 40, complete: false, via: 'x',
          reasons: [{ code: 'a', severity: 'warn" onclick="x', message: 'm' }, { code: 'b', severity: 'warn', message: 'ok' }],
        },
      ],
    })
    expect(parsed.recordingSince).toBeNull()
    expect(parsed.dropped).toBe(0)
    expect(parsed.checks).toEqual([{
      id: '', timestamp: '2026-12-06T10:00:00.000Z', chainId: 56, target: TARGET, verdict: 'WARN', score: 40, complete: false, via: 'api',
      reasons: [{ code: 'b', severity: 'warn', message: 'ok' }],
    }])
    expect(() => parseWalletChecks({ wallet: ADDRESS })).toThrow('expected shape')
  })

  it('reads checkCount from the verdicts endpoint and treats a missing one as unknown', () => {
    expect(parseWalletVerdicts({ ...verdicts(), checkCount: 2 }).checkCount).toBe(2)
    const { checkCount: _, ...older } = verdicts()
    expect(parseWalletVerdicts(older).checkCount).toBeNull()
    expect(() => parseWalletVerdicts(null)).toThrow('expected shape')
  })
})
