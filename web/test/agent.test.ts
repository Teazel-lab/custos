import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { getAddress } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  agentFromPath,
  agentPath,
  badgeUrl,
  chainFromSearch,
  embedSnippets,
  parseReputation,
  renderAgentReputation,
  type AgentReputation,
} from '../src/agent'
import { renderWalletAudit } from '../src/audit'
import type { ChainId } from '../src/config'

const here = dirname(fileURLToPath(import.meta.url))
const ADDRESS = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const CHECKSUM = getAddress(ADDRESS)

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

function rep(change: Partial<AgentReputation> = {}): AgentReputation {
  return {
    chainId: 56,
    address: ADDRESS,
    score: 86,
    tier: 'trusted',
    reasons: [
      { code: 'REP_AGENT_ID', impact: 'positive', points: 10, message: 'Holds a Binance Agent ID on BNB Smart Chain.' },
      { code: 'REP_HIGH_WARN_SHARE', impact: 'negative', points: -5, message: '60% of its checks were WARN.' },
    ],
    inputs: {
      hasAgentId: { value: true, available: true, source: 'eth_call balanceOf' },
      apiChecks: { value: { total: 12, safe: 5, warn: 7, danger: 0 }, available: true, source: 'telemetry counters' },
      txCount: { value: null, available: false, source: 'eth_getTransactionCount' },
    },
    sources: { agentId: 'ok', nonce: 'unavailable', reportsFiled: 'not_applicable' },
    formula: 'agent-rep-v1',
    updatedAt: '2026-12-16T00:00:00.000Z',
    cached: false,
    ...change,
  }
}

let stop = () => {}

async function mount(load: (address: string, chainId: ChainId) => Promise<AgentReputation>, chain: ChainId = 56): Promise<FakeNode> {
  const root = new FakeNode('main')
  stop = renderAgentReputation(root as unknown as HTMLElement, ADDRESS, chain, load)
  await vi.advanceTimersByTimeAsync(0)
  return root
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
  it('reads an address from /agent/:address and a chain from ?chain=, defaulting to 56', () => {
    expect(agentFromPath(`/agent/${CHECKSUM}`)).toBe(ADDRESS)
    for (const path of ['/agent', '/agent/teazel.ai', `/agent/${ADDRESS}/x`, `/agents/${ADDRESS}`, `/wallet/${ADDRESS}`]) {
      expect(agentFromPath(path), path).toBeNull()
    }
    expect(chainFromSearch('')).toBe(56)
    expect(chainFromSearch('?chain=8453')).toBe(8453)
    expect(chainFromSearch('?chain=97')).toBe(97)
    for (const id of [1, 42161, 137, 5042]) expect(chainFromSearch(`?chain=${id}`)).toBe(id)
    expect(chainFromSearch('?chain=10')).toBe(56)
    expect(chainFromSearch('?chain=5042002')).toBe(56)
    expect(agentPath(CHECKSUM)).toBe(`/agent/${ADDRESS}`)
    expect(agentPath(ADDRESS, 8453)).toBe(`/agent/${ADDRESS}?chain=8453`)
  })

  it('is wired into the router and linked from the wallet audit page', async () => {
    const main = readFileSync(join(here, '..', 'src', 'main.ts'), 'utf8')
    expect(main).toContain('agentFromPath(path)')
    expect(main).toContain('renderAgentReputation(root, agent, chainFromSearch(location.search))')
    const root = new FakeNode('main')
    stop = renderWalletAudit(root as unknown as HTMLElement, ADDRESS, {
      stats: async () => { throw new Error('x') },
      verdicts: async () => { throw new Error('x') },
      checks: async () => { throw new Error('x') },
    })
    expect(root.all('a').some((link) => link.attrs.href === `/agent/${ADDRESS}` || link.href === `/agent/${ADDRESS}`)).toBe(true)
  })

  it('lets the site load the badge from the API under its CSP', () => {
    const headers = readFileSync(join(here, '..', 'public', '_headers'), 'utf8')
    const policy = /Content-Security-Policy:(.*)/.exec(headers)?.[1] ?? ''
    const img = policy.split(';').map((part) => part.trim().split(/\s+/)).find(([name]) => name === 'img-src') ?? []
    expect(img).toContain('https://api.custosprotocol.com')
    expect(policy).toContain("script-src 'self'")
  })
})

describe('page', () => {
  it('shows tier, score, reasons, inputs, badge, embed snippets, and the limits', async () => {
    const load = vi.fn(async () => rep())
    const root = await mount(load)
    expect(load).toHaveBeenCalledWith(ADDRESS, 56)
    const text = root.textContent
    expect(text).toContain('trusted')
    expect(text).toContain('86')
    expect(text).toContain('REP_AGENT_ID')
    expect(text).toContain('+10')
    expect(text).toContain('-5')
    expect(text).toContain('12 (SAFE 5, WARN 7, BLOCK 0)')
    expect(text).toContain('eth_getTransactionCount')
    expect(text).toContain('nonce unavailable')
    expect(text).toContain('off-chain and deterministic')
    expect(text).toContain('not authenticated')
    expect(text).toContain('does not know whether a wallet signed after a BLOCK')
    expect(text).toContain('does not connect a wallet')
    const img = root.all('img')[0]!
    expect(img.attrs.src).toBe(`https://api.custosprotocol.com/reputation/56/${ADDRESS}/badge.svg`)
    const pre = root.all('pre').map((node) => node.textContent)
    expect(pre).toEqual([embedSnippets(ADDRESS, 56).markdown, embedSnippets(ADDRESS, 56).html])
    expect(pre[0]).toBe(`[![Custos agent reputation](${badgeUrl(ADDRESS, 56)})](https://custosprotocol.com/agent/${ADDRESS}?chain=56)`)
    expect(pre[1]).toBe(`<a href="https://custosprotocol.com/agent/${ADDRESS}?chain=56"><img src="${badgeUrl(ADDRESS, 56)}" alt="Custos agent reputation" height="20"></a>`)
    // No inline styles or scripts: the CSP forbids them.
    const all = (node: FakeNode): FakeNode[] => [node, ...node.children.flatMap((child) => (typeof child === 'string' ? [] : all(child)))]
    for (const node of all(root)) {
      expect(node.attrs.style).toBeUndefined()
      expect(node.tag).not.toBe('script')
      expect(Object.keys(node.attrs).some((key) => key.startsWith('on'))).toBe(false)
    }
  })

  it('shows unknown with a dash, not a low score', async () => {
    const root = await mount(async () => rep({ score: null, tier: 'unknown', reasons: [{ code: 'REP_INSUFFICIENT_DATA', impact: 'neutral', points: 0, message: 'Not enough evidence.' }] }))
    expect(root.textContent).toContain('Not enough evidence to score')
    expect(root.textContent).toContain('Points are not applied')
  })

  it('reloads for another chain from the selector', async () => {
    const load = vi.fn(async (_: string, chainId: ChainId) => rep({ chainId }))
    const root = await mount(load)
    const select = root.all('select')[0]!
    select.value = '8453'
    select.listeners.change?.()
    await vi.advanceTimersByTimeAsync(0)
    expect(load).toHaveBeenLastCalledWith(ADDRESS, 8453)
    expect(root.all('img')[0]!.attrs.src).toContain('/reputation/8453/')
  })

  it('shows an error instead of a guess when the API fails', async () => {
    const root = await mount(async () => { throw new Error('Rate limit exceeded. Wait a minute and try again.') })
    expect(root.textContent).toContain('Rate limit exceeded')
    expect(root.all('img')).toHaveLength(0)
  })
})

describe('parseReputation', () => {
  it('keeps a valid body and drops malformed reasons, inputs, and sources', () => {
    const parsed = parseReputation({
      ...rep(),
      address: CHECKSUM,
      reasons: [...rep().reasons, { code: 'X', impact: 'evil" onload="x', points: 1, message: 'm' }, { code: 1 }],
      inputs: { ...rep().inputs, broken: 'x' },
      sources: { ...rep().sources, hub: 'maybe' },
    })
    expect(parsed.address).toBe(ADDRESS)
    expect(parsed.reasons).toHaveLength(2)
    expect(Object.keys(parsed.inputs)).toEqual(['hasAgentId', 'apiChecks', 'txCount'])
    expect(parsed.sources).toEqual(rep().sources)
  })

  it('rejects a bad core shape', () => {
    for (const bad of [null, [], { ...rep(), tier: 'great' }, { ...rep(), score: 101 }, { ...rep(), score: null }, { ...rep(), chainId: 10 }, { ...rep(), address: 'teazel.ai' }]) {
      expect(() => parseReputation(bad)).toThrow(/expected shape/)
    }
  })

  it('rejects an answer for another address or chain than the one requested', () => {
    const body = rep()
    const chainId = body.chainId as 56 | 97 | 8453
    expect(parseReputation(body, { address: CHECKSUM, chainId }).address).toBe(ADDRESS)
    expect(() => parseReputation(body, { address: '0x' + '12'.repeat(20), chainId })).toThrow(/expected shape/)
    expect(() => parseReputation(body, { address: ADDRESS, chainId: chainId === 56 ? 8453 : 56 })).toThrow(/expected shape/)
  })
})
