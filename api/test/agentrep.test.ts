import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentReputation,
  BASE,
  escapeXml,
  reputationBadge,
  reputationKey,
  resetReputationCaches,
  scoreReputation,
  REPUTATION_DEGRADED_TTL,
  REPUTATION_TTL,
  type Reputation,
  type ReputationFacts,
  type ReputationSources,
} from '../src/agentrep'
import { auditKey, shardOf } from '../src/audit'
import { handle } from '../src/index'
import { STATS_BODY_KEY } from '../src/stats'
import type { AppEnv } from '../src/types'

const WALLET = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const TARGET = '0x' + 'ef'.repeat(20)
const TX = '0x65c541b5ead404e0506bfc3d413736ad1bf07b4ef4579261bb47447cdd2a9903'
const NOW = Date.parse('2026-12-16T00:00:00.000Z')
const DAY = 86_400

class MemoryCache {
  store = new Map<string, string>()
  ttl = new Map<string, number | undefined>()
  puts: string[] = []
  reads = 0
  async get(key: string) { this.reads += 1; return this.store.get(key) ?? null }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.puts.push(key)
    this.store.set(key, value)
    this.ttl.set(key, options?.expirationTtl)
  }
  async delete(key: string) { this.store.delete(key) }
}

const yes = { limit: async () => ({ success: true }) }
const no = { limit: async () => ({ success: false }) }

function env(change: Partial<AppEnv> = {}): AppEnv & { CACHE: MemoryCache } {
  return {
    CACHE: new MemoryCache(),
    CHECK_LIMIT: yes,
    LLM_BASE_URL: 'https://llm.test',
    LLM_MODEL: 'm',
    RPC_URL_56: 'https://rpc56.test',
    RPC_URL_97: 'https://rpc97.test',
    RPC_URL_8453: 'https://rpc8453.test',
    ...change,
  } as AppEnv & { CACHE: MemoryCache }
}

interface Chain {
  agentId?: bigint | 'fail'
  protected?: bigint | 'fail'
  checkCount?: bigint | 'fail'
  reports?: bigint | 'fail'
  nonce?: number | 'fail'
}

const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')
let rpcCalls: string[] = []
const original = globalThis.fetch

function install(chain: Chain): void {
  rpcCalls = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (!url.startsWith('https://rpc')) throw new Error(`unexpected url ${url}`)
    const body = JSON.parse(String(init?.body)) as { method: string; params: any[] }
    rpcCalls.push(`${url} ${body.method}`)
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
    const fail = () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'boom' } })
    const pick = (value: bigint | 'fail' | undefined, fallback: bigint) => (value === 'fail' ? fail() : ok(word(value ?? fallback)))
    if (body.method === 'eth_chainId') return ok(url.startsWith('https://rpc56') ? '0x38' : url.startsWith('https://rpc97') ? '0x61' : '0x2105')
    if (body.method === 'eth_getTransactionCount') {
      return chain.nonce === 'fail' ? fail() : ok('0x' + (chain.nonce ?? 0).toString(16))
    }
    if (body.method === 'eth_call') {
      const data = String(body.params[0].data)
      if (data.startsWith('0x70a08231')) return pick(chain.agentId, 0n)
      if (data.startsWith('0xce35de95')) return pick(chain.protected, 0n)
      if (data.startsWith('0x69102190')) return pick(chain.checkCount, 0n)
      if (data.startsWith('0x35ca0003')) return pick(chain.reports, 0n)
      if (data.startsWith('0xb3df5a4a')) return chain.reports === 'fail' ? fail() : ok('0x' + word(0n).slice(2).repeat(5))
    }
    throw new Error(`unexpected rpc ${body.method}`)
  }
}

function statsBody(user: { timestamp?: number; apiChecks?: { total: number; safe: number; warn: number; danger: number } | null } = {}): string {
  return JSON.stringify({
    verified: {
      count: 1,
      users: [{
        address: WALLET, handle: 'teazel.ai', block: 136_297_369, timestamp: user.timestamp ?? Math.floor(NOW / 1000) - 60 * DAY,
        txHash: TX, isProtected: true, checkCount: 12, apiChecks: user.apiChecks === undefined ? { total: 60, safe: 58, warn: 2, danger: 0 } : user.apiChecks,
      }],
      indexing: false,
    },
    usage: null,
    degraded: false,
    updatedAt: '2026-12-15T00:00:00.000Z',
  })
}

function auditBody(checks: Array<{ chainId: 56 | 97 | 8453; verdict: 'SAFE' | 'WARN' | 'BLOCK'; code?: string }>): string {
  return JSON.stringify({
    startedAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-10T00:00:00.000Z',
    day: '2026-12-10',
    writers: {},
    wallets: {
      [WALLET]: {
        dropped: 0,
        checks: checks.map((check, index) => ({
          n: index.toString(16).padStart(8, '0'),
          t: `2026-12-10T00:00:${String(index % 60).padStart(2, '0')}.000Z`,
          c: check.chainId,
          to: TARGET,
          v: check.verdict,
          s: 50,
          k: true,
          via: 'api',
          r: check.code ? [[check.code, 'danger', 'x']] : [],
        })),
      },
    },
  })
}

beforeEach(() => resetReputationCaches())
afterEach(() => { globalThis.fetch = original })

const ALL_OK: ReputationSources = {
  agentId: 'ok', hub: 'ok', activations: 'ok', apiChecks: 'ok', auditTrail: 'ok', registry: 'ok', policy: 'ok', nonce: 'ok', reportsFiled: 'not_applicable',
}
const NOW_S = Math.floor(NOW / 1000)

function facts(change: Partial<ReputationFacts> = {}): ReputationFacts {
  return {
    hasAgentId: true,
    activated: true,
    activatedAt: NOW_S - 60 * DAY,
    checks: { total: 60, safe: 58, warn: 2, danger: 0 },
    onchainLogs: 12,
    registryReports: 0,
    policySet: true,
    policyViolations: 0,
    txCount: 150,
    ...change,
  }
}

const codes = (reasons: { code: string }[]) => reasons.map((reason) => reason.code)
const sum = (reasons: { points: number }[]) => reasons.reduce((total, reason) => total + reason.points, 0)

describe('scoreReputation', () => {
  it('gives a perfect record exactly 100, trusted, and the points add up', () => {
    const result = scoreReputation(facts(), ALL_OK, NOW_S)
    expect(result).toMatchObject({ score: 100, tier: 'trusted' })
    expect(BASE + sum(result.reasons)).toBe(100)
    expect(codes(result.reasons)).toEqual([
      'REP_AGENT_ID', 'REP_ACTIVATED', 'REP_ACTIVATED_LONG', 'REP_CHECKS_MANY', 'REP_LOW_BLOCK_SHARE',
      'REP_ONCHAIN_LOGS', 'REP_POLICY_SET', 'REP_WALLET_HISTORY',
    ])
    for (const reason of result.reasons) expect(reason.impact).toBe('positive')
  })

  it('is deterministic', () => {
    const a = scoreReputation(facts({ checks: { total: 7, safe: 3, warn: 2, danger: 2 } }), ALL_OK, NOW_S)
    const b = scoreReputation(facts({ checks: { total: 7, safe: 3, warn: 2, danger: 2 } }), ALL_OK, NOW_S)
    expect(a).toEqual(b)
  })

  it('scores an activated agent with some history as ok', () => {
    const result = scoreReputation(facts({ hasAgentId: false, policySet: false, activatedAt: NOW_S - 2 * DAY, onchainLogs: 0, txCount: 20, checks: { total: 6, safe: 6, warn: 0, danger: 0 } }), ALL_OK, NOW_S)
    expect(result.tier).toBe('ok')
    expect(result.score).toBe(BASE + 10 + 2)
  })

  it('scores a mostly-BLOCK agent as risky', () => {
    const result = scoreReputation(facts({ hasAgentId: false, policySet: false, onchainLogs: 0, activated: true, activatedAt: null, checks: { total: 20, safe: 2, warn: 8, danger: 10 }, policyViolations: 6, txCount: 15 }), ALL_OK, NOW_S)
    expect(codes(result.reasons)).toEqual(expect.arrayContaining(['REP_HIGH_BLOCK_SHARE', 'REP_POLICY_VIOLATIONS']))
    expect(result.reasons.find((r) => r.code === 'REP_HIGH_BLOCK_SHARE')?.points).toBe(-20)
    expect(result.reasons.find((r) => r.code === 'REP_POLICY_VIOLATIONS')?.points).toBe(-15)
    expect(result.tier).toBe('risky')
    expect(BASE + sum(result.reasons)).toBe(result.score)
  })

  it('marks low-data agents unknown with a null score instead of a low one', () => {
    const result = scoreReputation(facts({ hasAgentId: true, activated: false, activatedAt: null, checks: { total: 3, safe: 3, warn: 0, danger: 0 }, onchainLogs: 0, policySet: false, txCount: 2 }), ALL_OK, NOW_S)
    expect(result).toMatchObject({ score: null, tier: 'unknown' })
    expect(codes(result.reasons)).toContain('REP_INSUFFICIENT_DATA')
    // Checks alone, however many, are not enough: anyone can send them.
    const flood = scoreReputation(facts({ activated: false, onchainLogs: 0, txCount: 0, checks: { total: 500, safe: 0, warn: 0, danger: 500 } }), ALL_OK, NOW_S)
    expect(flood.tier).toBe('unknown')
  })

  it('treats unavailable inputs as no evidence, never as zero, and names the source', () => {
    const sources: ReputationSources = { ...ALL_OK, hub: 'unavailable', nonce: 'unavailable', apiChecks: 'unavailable' }
    const result = scoreReputation(facts({ activated: null, onchainLogs: null, txCount: null, checks: null }), sources, NOW_S)
    expect(result.tier).toBe('unknown')
    expect(result.reasons.filter((r) => r.code === 'REP_SOURCE_UNAVAILABLE')).toHaveLength(3)
    for (const reason of result.reasons.filter((r) => r.code === 'REP_SOURCE_UNAVAILABLE')) expect(reason.points).toBe(0)
  })

  it('never calls a partial read trusted', () => {
    const result = scoreReputation(facts(), { ...ALL_OK, registry: 'unavailable' }, NOW_S)
    expect(result).toMatchObject({ score: 79, tier: 'ok' })
    expect(result.reasons.find((r) => r.code === 'REP_TIER_CAP')?.points).toBe(-21)
    expect(BASE + sum(result.reasons)).toBe(79)
    // not_applicable (Base registry, reports filed) is not a gap.
    expect(scoreReputation(facts(), { ...ALL_OK, registry: 'not_applicable' }, NOW_S).tier).toBe('trusted')
  })

  it('caps the tier on registry reports even when everything else is good', () => {
    const one = scoreReputation(facts({ registryReports: 1 }), ALL_OK, NOW_S)
    expect(one.score).toBe(70)
    expect(one.tier).toBe('ok')
    const many = scoreReputation(facts({ registryReports: 3 }), ALL_OK, NOW_S)
    expect(many).toMatchObject({ score: 49, tier: 'risky' })
    expect(codes(many.reasons)).toEqual(expect.arrayContaining(['REP_REGISTRY_REPORTED', 'REP_TIER_CAP']))
    // A report is evidence on its own: a reported wallet with no other data is scored, not unknown.
    const bare = scoreReputation(facts({ hasAgentId: false, activated: false, activatedAt: null, checks: null, onchainLogs: 0, policySet: false, txCount: 0, registryReports: 5, policyViolations: 6 }), ALL_OK, NOW_S)
    expect(bare).toMatchObject({ score: 0, tier: 'risky' })
    expect(codes(bare.reasons)).toContain('REP_CLAMPED')
    expect(BASE + sum(bare.reasons)).toBe(0)
  })

  it('does not count POLICY_UNAVAILABLE or other chains as policy violations', async () => {
    const { policyViolations } = await import('../src/agentrep')
    const trail = {
      wallet: WALLET, recordingSince: null, updatedAt: null, count: 3, dropped: 0,
      checks: [
        { id: 'a', timestamp: '', chainId: 56 as const, target: TARGET, verdict: 'BLOCK' as const, score: 0, complete: true, via: 'api' as const, reasons: [{ code: 'POLICY_MAX_VALUE', severity: 'danger' as const, message: '' }] },
        { id: 'b', timestamp: '', chainId: 56 as const, target: TARGET, verdict: 'WARN' as const, score: 0, complete: true, via: 'api' as const, reasons: [{ code: 'POLICY_UNAVAILABLE', severity: 'warn' as const, message: '' }] },
        { id: 'c', timestamp: '', chainId: 8453 as const, target: TARGET, verdict: 'BLOCK' as const, score: 0, complete: true, via: 'api' as const, reasons: [{ code: 'POLICY_DAILY_CAP', severity: 'danger' as const, message: '' }] },
      ],
    }
    expect(policyViolations(trail, 56)).toBe(1)
    expect(policyViolations(trail, 8453)).toBe(1)
    expect(policyViolations(trail, 97)).toBe(0)
  })
})

describe('agentReputation', () => {
  it('reads every input, reports its source, and scores a well-behaved activated agent as trusted', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 12n, reports: 0n, nonce: 150 })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, statsBody())
    e.CACHE.store.set(`policy:56:${WALLET}`, JSON.stringify({ policy: { maxValuePerTx: '1', dailyCap: null, allowlist: [], blocklist: [], denyUnlimitedApprovals: true }, hash: '0x', nonce: 1, updatedAt: '2026-12-01T00:00:00.000Z' }))
    e.CACHE.store.set(auditKey(shardOf(WALLET)), auditBody([{ chainId: 56, verdict: 'SAFE' }]))
    const rep = await agentReputation(e, 56, WALLET.toUpperCase().replace('0X', '0x'), NOW)
    expect(rep).toMatchObject({ chainId: 56, address: WALLET, score: 100, tier: 'trusted', formula: 'agent-rep-v1', cached: false })
    expect(rep.sources).toEqual({ ...ALL_OK })
    expect(rep.inputs.activatedAt.value).toBe(new Date((NOW_S - 60 * DAY) * 1000).toISOString())
    expect(rep.inputs.apiChecks.value).toEqual({ total: 60, safe: 58, warn: 2, danger: 0 })
    expect(rep.inputs.reportsFiled).toMatchObject({ value: null, available: false })
    for (const value of Object.values(rep.inputs)) expect(typeof value.source).toBe('string')
    expect(rpcCalls.some((call) => call.includes('eth_getTransactionCount'))).toBe(true)
    // Only the reputation key is written: helpers that cache to KV were made read-only.
    expect(e.CACHE.puts).toEqual([reputationKey(56, WALLET)])
    expect(e.CACHE.ttl.get(reputationKey(56, WALLET))).toBe(REPUTATION_TTL)
  })

  it('returns unknown for a fresh wallet, and marks Base registry and the audit trail not applicable', async () => {
    install({ nonce: 1 })
    const e = env()
    const rep = await agentReputation(e, 8453, WALLET, NOW)
    expect(rep).toMatchObject({ score: null, tier: 'unknown' })
    expect(rep.sources.registry).toBe('not_applicable')
    expect(rep.sources.auditTrail).toBe('not_applicable')
    expect(rep.sources.activations).toBe('unavailable')
    expect(rep.inputs.policyViolations.available).toBe(false)
    expect(rpcCalls.some((call) => call.startsWith('https://rpc8453') && call.endsWith('eth_getTransactionCount'))).toBe(true)
    expect(rpcCalls.some((call) => call.startsWith('https://rpc8453') && call.endsWith('eth_call'))).toBe(false)
  })

  it('reports failed reads as unavailable, caches the degraded answer for 60s only', async () => {
    install({ agentId: 'fail', protected: 1n, checkCount: 'fail', reports: 'fail', nonce: 'fail' })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, statsBody())
    const rep = await agentReputation(e, 56, WALLET, NOW)
    expect(rep.sources).toMatchObject({ agentId: 'unavailable', hub: 'unavailable', registry: 'unavailable', nonce: 'unavailable' })
    expect(rep.inputs.hasAgentId).toMatchObject({ value: null, available: false })
    expect(rep.inputs.txCount).toMatchObject({ value: null, available: false })
    expect(rep.tier).toBe('ok')
    expect(codes(rep.reasons)).toContain('REP_SOURCE_UNAVAILABLE')
    expect(e.CACHE.ttl.get(reputationKey(56, WALLET))).toBe(REPUTATION_DEGRADED_TTL)
  })

  it('counts policy violations on this chain from the audit trail', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 0n, reports: 0n, nonce: 20 })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, statsBody({ apiChecks: { total: 10, safe: 4, warn: 0, danger: 6 } }))
    e.CACHE.store.set(auditKey(shardOf(WALLET)), auditBody([
      { chainId: 56, verdict: 'BLOCK', code: 'POLICY_MAX_VALUE' },
      { chainId: 56, verdict: 'BLOCK', code: 'POLICY_NOT_ALLOWLISTED' },
      { chainId: 97, verdict: 'BLOCK', code: 'POLICY_MAX_VALUE' },
    ]))
    const rep = await agentReputation(e, 56, WALLET, NOW)
    expect(rep.inputs.policyViolations.value).toBe(2)
    expect(rep.inputs.blockShare.value).toBe(0.6)
    expect(rep.reasons.find((r) => r.code === 'REP_POLICY_VIOLATIONS')?.points).toBe(-5)
    expect(rep.reasons.find((r) => r.code === 'REP_HIGH_BLOCK_SHARE')?.points).toBe(-20)
  })

  it('serves a KV hit without recomputing or writing, and a memory hit without KV', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const e = env()
    const first = await agentReputation(e, 56, WALLET, NOW)
    expect(first.cached).toBe(false)
    expect(e.CACHE.puts).toHaveLength(1)
    // A new isolate: memory is empty, KV has it.
    resetReputationCaches()
    install({})
    const second = await agentReputation(e, 56, WALLET, NOW + 1000)
    expect(second.cached).toBe(true)
    expect(rpcCalls).toEqual([])
    expect(e.CACHE.puts).toHaveLength(1)
    expect({ ...second, cached: false }).toEqual(first)
    const reads = e.CACHE.reads
    const third = await agentReputation(e, 56, WALLET, NOW + 2000)
    expect(third.cached).toBe(true)
    expect(e.CACHE.reads).toBe(reads)
  })

  it('shares one computation and one write between concurrent misses', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const e = env()
    const results = await Promise.all([agentReputation(e, 56, WALLET, NOW), agentReputation(e, 56, WALLET, NOW), agentReputation(e, 56, WALLET, NOW)])
    expect(e.CACHE.puts).toHaveLength(1)
    expect(new Set(results.map((r) => r.score)).size).toBe(1)
  })
})

describe('reputationBadge', () => {
  it('draws tier and score, or unknown, as a static SVG', () => {
    const svg = reputationBadge({ tier: 'trusted', score: 86 })
    expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg"')).toBe(true)
    expect(svg).toContain('>Custos<')
    expect(svg).toContain('>trusted 86<')
    expect(reputationBadge({ tier: 'unknown', score: null })).toContain('>unknown<')
    for (const bad of ['<script', 'href', 'http://www.w3.org/1999/xlink', 'url(', 'onload', '<image', '<foreignObject']) {
      expect(svg).not.toContain(bad)
    }
  })

  it('escapes every text, even a tier that should never happen', () => {
    expect(escapeXml(`<a href="x">'&'</a>`)).toBe('&lt;a href=&quot;x&quot;&gt;&apos;&amp;&apos;&lt;/a&gt;')
    const svg = reputationBadge({ tier: '<script>alert(1)</script>' as never, score: 5 })
    expect(svg).not.toContain('<script')
    expect(svg).toContain('>unknown<')
  })
})

describe('GET /reputation/:chainId/:address', () => {
  const get = (e: AppEnv, path: string, init?: RequestInit) => handle(new Request(`https://custos.test${path}`, init), e)

  it('returns the documented fields, readable by the site and by embedders', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const res = await get(env(), `/reputation/56/${WALLET}`, { headers: { Origin: 'https://custosprotocol.com' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://custosprotocol.com')
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    const body = (await res.json()) as Reputation
    expect(Object.keys(body).sort()).toEqual(['address', 'cached', 'chainId', 'formula', 'inputs', 'reasons', 'score', 'sources', 'tier', 'updatedAt'])
    const other = await get(env(), `/reputation/56/${WALLET}`, { headers: { Origin: 'https://example.org' } })
    expect(other.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('rejects a bad chain, a bad or zero address, extra path, and a non-GET method', async () => {
    install({})
    for (const path of [`/reputation/1/${WALLET}`, '/reputation/56/0x123', `/reputation/56/${WALLET}/extra`, `/reputation/56/${'0x' + '0'.repeat(40)}`, '/reputation/56']) {
      const res = await get(env(), path)
      expect(res.status, path).toBe(400)
      expect(((await res.json()) as { error: string }).error).toMatch(/chainId|address/i)
    }
    expect((await get(env(), `/reputation/56/${WALLET}`, { method: 'POST' })).status).toBe(404)
    expect((await get(env(), `/reputation/56/${WALLET}/badge.svg`, { method: 'DELETE' })).status).toBe(404)
    expect(rpcCalls).toEqual([])
  })

  it('uses REPUTATION_LIMIT first, then STATS_LIMIT, then CHECK_LIMIT, for JSON and the badge', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    for (const path of [`/reputation/56/${WALLET}`, `/reputation/56/${WALLET}/badge.svg`]) {
      expect((await get(env({ REPUTATION_LIMIT: no, STATS_LIMIT: yes }), path)).status).toBe(429)
      expect((await get(env({ REPUTATION_LIMIT: yes, STATS_LIMIT: no, CHECK_LIMIT: no }), path)).status).toBe(200)
      expect((await get(env({ STATS_LIMIT: no }), path)).status).toBe(429)
      expect((await get(env({ CHECK_LIMIT: no }), path)).status).toBe(429)
    }
  })

  it('serves the badge as image/svg+xml with a short cache and no scripts', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const res = await get(env(), `/reputation/97/${WALLET}/badge.svg`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const svg = await res.text()
    expect(svg).toMatch(/^<svg /)
    expect(svg).not.toContain('<script')
  })
})
