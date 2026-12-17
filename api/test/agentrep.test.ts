import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  agentReputation,
  BASE,
  MEMORY_MS,
  OK_MIN,
  reputationCacheUrl,
  UNAVAILABLE_BADGE,
  escapeXml,
  reputationBadge,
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

/** Stands in for caches.default (the Workers Cache API). Records every put and its cache-control. */
class EdgeCache {
  store = new Map<string, { body: string; cacheControl: string | null }>()
  puts: string[] = []
  async match(input: RequestInfo | URL) {
    const hit = this.store.get(String(input))
    return hit ? new Response(hit.body, { headers: { 'cache-control': hit.cacheControl ?? '' } }) : undefined
  }
  async put(input: RequestInfo | URL, response: Response) {
    this.puts.push(String(input))
    this.store.set(String(input), { body: await response.text(), cacheControl: response.headers.get('cache-control') })
  }
}
let edge = new EdgeCache()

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
    RPC_URL_1: 'https://rpc1.test',
    RPC_URL_42161: 'https://rpc42161.test',
    RPC_URL_137: 'https://rpc137.test',
    RPC_URL_5042: 'https://rpc5042.test',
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
    if (body.method === 'eth_chainId') return ok('0x' + Number(/^https:\/\/rpc(\d+)\./.exec(url)?.[1] ?? 8453).toString(16))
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

beforeEach(() => {
  resetReputationCaches()
  edge = new EdgeCache()
  ;(globalThis as { caches?: unknown }).caches = { default: edge }
})
afterEach(() => {
  globalThis.fetch = original
  delete (globalThis as { caches?: unknown }).caches
})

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

  it('applies the verdict mix and policy violations, but alone they stop at OK_MIN (REP_UNAUTHENTICATED_FLOOR)', () => {
    const base = { hasAgentId: false, policySet: false, onchainLogs: 0, activated: true, activatedAt: null, checks: { total: 20, safe: 2, warn: 8, danger: 10 }, policyViolations: 6, txCount: 15 }
    const result = scoreReputation(facts(base), ALL_OK, NOW_S)
    expect(codes(result.reasons)).toEqual(expect.arrayContaining(['REP_HIGH_BLOCK_SHARE', 'REP_POLICY_VIOLATIONS', 'REP_UNAUTHENTICATED_FLOOR']))
    expect(result.reasons.find((r) => r.code === 'REP_HIGH_BLOCK_SHARE')?.points).toBe(-20)
    expect(result.reasons.find((r) => r.code === 'REP_POLICY_VIOLATIONS')?.points).toBe(-15)
    // 50 + 10 (activated) + 2 (20 checks) + 2 (nonce 15) - 20 - 15 = 29, lifted to 50.
    expect(result.reasons.find((r) => r.code === 'REP_UNAUTHENTICATED_FLOOR')?.points).toBe(21)
    expect(result).toMatchObject({ score: OK_MIN, tier: 'ok' })
    expect(BASE + sum(result.reasons)).toBe(result.score)
    // Penalties that leave the score at 50 or more need no floor.
    const mild = scoreReputation(facts({ ...base, checks: { total: 20, safe: 16, warn: 0, danger: 4 }, policyViolations: 0 }), ALL_OK, NOW_S)
    expect(mild.score).toBe(54)
    expect(codes(mild.reasons)).not.toContain('REP_UNAUTHENTICATED_FLOOR')
    // A registry report (on-chain, staked) lets the same check penalties make it risky.
    const reported = scoreReputation(facts({ ...base, registryReports: 1 }), ALL_OK, NOW_S)
    expect(reported.tier).toBe('risky')
    expect(codes(reported.reasons)).not.toContain('REP_UNAUTHENTICATED_FLOOR')
    expect(BASE + sum(reported.reasons)).toBe(reported.score)
  })

  it('does not let 5 unauthenticated BLOCK checks make an ordinary wallet risky', () => {
    // The attack: 5 POST /check calls with `from` set to the victim, all BLOCK. The victim has nonce 10+.
    const attack = { hasAgentId: false, activated: false, activatedAt: null, onchainLogs: 0, policySet: false, registryReports: 0, policyViolations: null, txCount: 10 }
    const victim = scoreReputation(facts({ ...attack, checks: { total: 5, safe: 0, warn: 0, danger: 5 } }), ALL_OK, NOW_S)
    // Checks are not evidence, so nonce alone is 1 of 2: unknown, not risky.
    expect(victim).toMatchObject({ score: null, tier: 'unknown' })
    // An activated victim is scored, but the attack stops at OK_MIN, even with policy-violating checks on top.
    const activated = scoreReputation(facts({ ...attack, activated: true, checks: { total: 5, safe: 0, warn: 0, danger: 5 }, policyViolations: 5 }), ALL_OK, NOW_S)
    expect(activated).toMatchObject({ score: OK_MIN, tier: 'ok' })
    expect(codes(activated.reasons)).toContain('REP_UNAUTHENTICATED_FLOOR')
  })

  it('does not let unauthenticated check points carry a score from ok to trusted (capped at 79)', () => {
    // The attack: an agent with an Agent ID, activated under 30 days ago, nonce 10+: 50 + 10 + 10 + 2 = 72 (ok).
    const agent = { hasAgentId: true, activated: true, activatedAt: NOW_S - 2 * DAY, onchainLogs: 0, policySet: false, registryReports: 0, policyViolations: 0, txCount: 10 }
    const honest = scoreReputation(facts({ ...agent, checks: { total: 0, safe: 0, warn: 0, danger: 0 } }), ALL_OK, NOW_S)
    expect(honest).toMatchObject({ score: 72, tier: 'ok' })
    // It sends 50 SAFE checks naming itself: +4 (REP_CHECKS_MANY) +5 (REP_LOW_BLOCK_SHARE) would be 81, trusted.
    const gamed = scoreReputation(facts({ ...agent, checks: { total: 50, safe: 50, warn: 0, danger: 0 } }), ALL_OK, NOW_S)
    expect(gamed).toMatchObject({ score: 79, tier: 'ok' })
    expect(codes(gamed.reasons)).toEqual(expect.arrayContaining(['REP_CHECKS_MANY', 'REP_LOW_BLOCK_SHARE', 'REP_TIER_CAP']))
    const cap = gamed.reasons.find((r) => r.code === 'REP_TIER_CAP')
    expect(cap?.points).toBe(-2)
    expect(cap?.message).toContain('unauthenticated')
    expect(BASE + sum(gamed.reasons)).toBe(79)
    // Check points still count inside ok: 72 + 4 + 5 below 80 needs no cap.
    const short = scoreReputation(facts({ ...agent, hasAgentId: false, checks: { total: 50, safe: 50, warn: 0, danger: 0 } }), ALL_OK, NOW_S)
    expect(short).toMatchObject({ score: 71, tier: 'ok' })
    expect(codes(short.reasons)).not.toContain('REP_TIER_CAP')
    // A wallet already at 80+ without them keeps them: the perfect record is still 100.
    const earned = scoreReputation(facts({ ...agent, activatedAt: NOW_S - 60 * DAY, txCount: 100, checks: { total: 50, safe: 50, warn: 0, danger: 0 } }), ALL_OK, NOW_S)
    // 50 + 10 + 10 + 5 + 5 = 80 without check points, 89 with them.
    expect(earned).toMatchObject({ score: 89, tier: 'trusted' })
    expect(codes(earned.reasons)).not.toContain('REP_TIER_CAP')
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
    // No KV write at all: helpers that cache to KV were made read-only, and the answer goes to the Workers Cache.
    expect(e.CACHE.puts).toEqual([])
    expect(edge.puts).toEqual([reputationCacheUrl(56, WALLET)])
    expect(edge.store.get(reputationCacheUrl(56, WALLET))?.cacheControl).toBe(`public, max-age=${REPUTATION_TTL}`)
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
    expect(e.CACHE.puts).toEqual([])
  })

  for (const chainId of [1, 42161, 137] as const) {
    it(`reads chain ${chainId} from its own RPC, with the registry and audit trail not applicable`, async () => {
      install({ nonce: 1 })
      const rep = await agentReputation(env(), chainId, WALLET, NOW)
      expect(rep).toMatchObject({ chainId, score: null, tier: 'unknown' })
      expect(rep.sources.registry).toBe('not_applicable')
      expect(rpcCalls.some((call) => call.startsWith(`https://rpc${chainId}.test`) && call.endsWith('eth_getTransactionCount'))).toBe(true)
      expect(rpcCalls.some((call) => call.startsWith(`https://rpc${chainId}.test`) && call.endsWith('eth_call'))).toBe(false)
      const res = await handle(new Request(`https://custos.test/reputation/${chainId}/${WALLET}`), env())
      expect(res.status).toBe(200)
    })
  }

  it('writes no KV under address enumeration, and works with no Workers Cache at all', async () => {
    install({ nonce: 1 })
    const e = env()
    for (let i = 1; i <= 50; i += 1) {
      const rep = await agentReputation(e, 56, '0x' + i.toString(16).padStart(40, '0'), NOW)
      expect(rep.tier).toBe('unknown')
    }
    expect(e.CACHE.puts).toEqual([])
    delete (globalThis as { caches?: unknown }).caches
    resetReputationCaches()
    expect((await agentReputation(e, 56, WALLET, NOW)).cached).toBe(false)
    expect((await agentReputation(e, 56, WALLET, NOW + 1000)).cached).toBe(true)
    expect(e.CACHE.puts).toEqual([])
  })

  it('reads the global KV keys (telemetry counters, /stats body) once per MEMORY_MS, not on every miss', async () => {
    install({ nonce: 1 })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, JSON.stringify({ verified: { count: 0, users: [], indexing: false }, usage: null, degraded: false, updatedAt: '2026-12-15T00:00:00.000Z' }))
    const keys: string[] = []
    const get = e.CACHE.get.bind(e.CACHE)
    e.CACHE.get = async (key: string) => { keys.push(key); return get(key) }
    await agentReputation(e, 56, '0x' + '1'.padStart(40, '0'), NOW)
    const first = keys.length
    expect(first).toBeGreaterThan(30)
    for (let i = 2; i <= 21; i += 1) await agentReputation(e, 56, '0x' + i.toString(16).padStart(40, '0'), NOW + i)
    const perMiss = (keys.length - first) / 20
    expect(perMiss).toBeLessThanOrEqual(6)
    expect(keys.filter((key) => key === STATS_BODY_KEY)).toHaveLength(1)
    // After MEMORY_MS the global keys are read again.
    keys.length = 0
    await agentReputation(e, 56, '0x' + 'ff'.padStart(40, '0'), NOW + MEMORY_MS + 1)
    expect(keys).toContain(STATS_BODY_KEY)
    expect(keys.length).toBeGreaterThan(30)
  })

  it('says the audit trail is unavailable, not "not applicable", when activation could not be read', async () => {
    install({ protected: 'fail', checkCount: 1n, nonce: 20 })
    const e = env()
    const rep = await agentReputation(e, 56, WALLET, NOW)
    expect(rep.inputs.activated.available).toBe(false)
    expect(rep.sources.auditTrail).toBe('unavailable')
    expect(rep.inputs.policyViolations.source).toMatch(/^unavailable/)
  })

  it('reports failed reads as unavailable, caches the degraded answer for 60s only, and writes no KV', async () => {
    install({ agentId: 'fail', protected: 1n, checkCount: 1n, reports: 'fail', nonce: 'fail' })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, statsBody())
    const rep = await agentReputation(e, 56, WALLET, NOW)
    expect(rep.sources).toMatchObject({ agentId: 'unavailable', hub: 'ok', registry: 'unavailable', nonce: 'unavailable' })
    expect(rep.inputs.hasAgentId).toMatchObject({ value: null, available: false })
    expect(rep.inputs.txCount).toMatchObject({ value: null, available: false })
    expect(rep.tier).toBe('ok')
    expect(codes(rep.reasons)).toContain('REP_SOURCE_UNAVAILABLE')
    expect(e.CACHE.puts).toEqual([])
    expect(edge.store.get(reputationCacheUrl(56, WALLET))?.cacheControl).toBe(`public, max-age=${REPUTATION_DEGRADED_TTL}`)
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

  it('serves a Workers Cache hit without recomputing or writing, and a memory hit without the cache', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const e = env()
    const first = await agentReputation(e, 56, WALLET, NOW)
    expect(first.cached).toBe(false)
    expect(edge.puts).toHaveLength(1)
    // A new isolate: memory is empty, the colo cache has it.
    resetReputationCaches()
    install({})
    const second = await agentReputation(e, 56, WALLET, NOW + 1000)
    expect(second.cached).toBe(true)
    expect(rpcCalls).toEqual([])
    expect(edge.puts).toHaveLength(1)
    expect({ ...second, cached: false }).toEqual(first)
    edge.store.clear()
    const third = await agentReputation(e, 56, WALLET, NOW + 2000)
    expect(third.cached).toBe(true)
    expect(e.CACHE.puts).toEqual([])
    // An entry for another formula or address is a miss.
    resetReputationCaches()
    edge.store.set(reputationCacheUrl(56, WALLET), { body: JSON.stringify({ ...first, formula: 'old' }), cacheControl: null })
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    expect((await agentReputation(e, 56, WALLET, NOW + 3000)).cached).toBe(false)
  })

  it('shares one computation and one cache put between concurrent misses', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const e = env()
    const results = await Promise.all([agentReputation(e, 56, WALLET, NOW), agentReputation(e, 56, WALLET, NOW), agentReputation(e, 56, WALLET, NOW)])
    expect(edge.puts).toHaveLength(1)
    expect(rpcCalls.filter((call) => call.endsWith('eth_getTransactionCount'))).toHaveLength(1)
    expect(new Set(results.map((r) => r.score)).size).toBe(1)
  })

  it('ignores 5 BLOCK checks naming a victim end to end: unknown, never risky', async () => {
    // What 5 forged POST /check calls leave behind: an audit trail of 5 BLOCK checks for the victim. Nonce 10+.
    install({ agentId: 0n, protected: 0n, checkCount: 0n, reports: 0n, nonce: 10 })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, JSON.stringify({ verified: { count: 0, users: [], indexing: false }, usage: null, degraded: false, updatedAt: '2026-12-15T00:00:00.000Z' }))
    // Telemetry counters unreadable, so the counts come from the trail the forged checks wrote.
    const get = e.CACHE.get.bind(e.CACHE)
    e.CACHE.get = async (key: string) => { if (key.startsWith('stats:checks:')) throw new Error('down'); return get(key) }
    e.CACHE.store.set(auditKey(shardOf(WALLET)), auditBody(Array.from({ length: 5 }, () => ({ chainId: 56 as const, verdict: 'BLOCK' as const, code: 'POLICY_MAX_VALUE' }))))
    const rep = await agentReputation(e, 56, WALLET, NOW)
    expect(rep.inputs.apiChecks.value).toMatchObject({ total: 5, danger: 5 })
    expect(rep.tier).not.toBe('risky')
    expect(rep).toMatchObject({ score: null, tier: 'unknown' })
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
    expect(res.headers.get('vary')).toBe('Origin')
    expect(res.headers.get('cache-control')).toBe('public, max-age=60')
    const body = (await res.json()) as Reputation
    expect(Object.keys(body).sort()).toEqual(['address', 'cached', 'chainId', 'formula', 'inputs', 'reasons', 'score', 'sources', 'tier', 'updatedAt'])
    const other = await get(env(), `/reputation/56/${WALLET}`, { headers: { Origin: 'https://example.org' } })
    expect(other.headers.get('access-control-allow-origin')).toBe('*')
  })

  it('rejects a bad chain, a bad or zero address, extra path, and a non-GET method', async () => {
    install({})
    for (const path of [`/reputation/11/${WALLET}`, '/reputation/56/0x123', `/reputation/56/${WALLET}/extra`, `/reputation/56/${'0x' + '0'.repeat(40)}`, '/reputation/56']) {
      const res = await get(env(), path)
      expect(res.status, path).toBe(400)
      expect(((await res.json()) as { error: string }).error).toMatch(/chainId|address/i)
    }
    expect((await get(env(), `/reputation/56/${WALLET}`, { method: 'POST' })).status).toBe(404)
    expect((await get(env(), `/reputation/56/${WALLET}/badge.svg`, { method: 'DELETE' })).status).toBe(404)
    expect(rpcCalls).toEqual([])
  })

  it('makes every error readable cross-origin, and echoes the site origin with Vary', async () => {
    install({})
    const cases: Array<[string, Partial<AppEnv>, RequestInit | undefined, number]> = [
      [`/reputation/11/${WALLET}`, {}, undefined, 400],
      [`/reputation/56/${'0x' + '0'.repeat(40)}`, {}, undefined, 400],
      [`/reputation/56/${WALLET}`, { REPUTATION_LIMIT: no }, undefined, 429],
      [`/reputation/56/${WALLET}`, {}, { method: 'POST' }, 404],
    ]
    for (const [path, change, init, status] of cases) {
      const embed = await get(env(change), path, { ...init, headers: { Origin: 'https://example.org' } })
      expect(embed.status, path).toBe(status)
      expect(embed.headers.get('access-control-allow-origin'), path).toBe('*')
      expect(embed.headers.get('cross-origin-resource-policy'), path).toBe('cross-origin')
      const site = await get(env(change), path, { ...init, headers: { Origin: 'https://www.custosprotocol.com' } })
      expect(site.headers.get('access-control-allow-origin'), path).toBe('https://www.custosprotocol.com')
      expect(site.headers.get('vary'), path).toBe('Origin')
    }
  })

  it('uses REPUTATION_LIMIT first, then STATS_LIMIT, then CHECK_LIMIT, for JSON and the badge', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    for (const path of [`/reputation/56/${WALLET}`, `/reputation/56/${WALLET}/badge.svg`]) {
      const fresh = (change: Partial<AppEnv>) => { resetReputationCaches(); edge.store.clear(); return get(env(change), path) }
      expect((await fresh({ REPUTATION_LIMIT: no, STATS_LIMIT: yes })).status).toBe(429)
      expect((await fresh({ REPUTATION_LIMIT: yes, STATS_LIMIT: no, CHECK_LIMIT: no })).status).toBe(200)
      expect((await fresh({ STATS_LIMIT: no })).status).toBe(429)
      expect((await fresh({ CHECK_LIMIT: no })).status).toBe(429)
    }
  })

  it('serves the badge as image/svg+xml with a 5-minute cache and no scripts, 60s when a source failed', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 150 })
    const e = env()
    e.CACHE.store.set(STATS_BODY_KEY, statsBody())
    e.CACHE.store.set(auditKey(shardOf(WALLET)), auditBody([{ chainId: 56, verdict: 'SAFE' }]))
    const res = await get(e, `/reputation/56/${WALLET}/badge.svg`)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/svg+xml; charset=utf-8')
    expect(res.headers.get('cache-control')).toBe('public, max-age=300')
    expect(res.headers.get('x-content-type-options')).toBe('nosniff')
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(res.headers.get('access-control-allow-origin')).toBe('*')
    const svg = await res.text()
    expect(svg).toMatch(/^<svg /)
    expect(svg).not.toContain('<script')
    // Chain 97 with no stored activation list: a source is unavailable, so CDNs and camo keep it 60s only.
    const degraded = await get(env(), `/reputation/97/${WALLET}/badge.svg`)
    expect(degraded.status).toBe(200)
    expect(degraded.headers.get('cache-control')).toBe(`public, max-age=${REPUTATION_DEGRADED_TTL}`)
  })

  it('answers badge errors with a static "unavailable" SVG, not JSON, so an <img> never breaks', async () => {
    install({})
    for (const [path, change, status] of [
      [`/reputation/11/${WALLET}/badge.svg`, {}, 400],
      ['/reputation/56/0x123/badge.svg', {}, 400],
      [`/reputation/56/${WALLET}/badge.svg`, { REPUTATION_LIMIT: no }, 429],
    ] as Array<[string, Partial<AppEnv>, number]>) {
      const res = await get(env(change), path)
      expect(res.status, path).toBe(status)
      expect(res.headers.get('content-type'), path).toBe('image/svg+xml; charset=utf-8')
      expect(res.headers.get('cache-control'), path).toBe(`public, max-age=${REPUTATION_DEGRADED_TTL}`)
      expect(res.headers.get('access-control-allow-origin'), path).toBe('*')
      expect(await res.text(), path).toBe(UNAVAILABLE_BADGE)
    }
    expect(UNAVAILABLE_BADGE).not.toContain('<script')
    expect(rpcCalls).toEqual([])
  })

  it('serves a cached badge even when rate limited, and only computes under the limit', async () => {
    install({ agentId: 1n, protected: 1n, checkCount: 1n, reports: 0n, nonce: 20 })
    const path = `/reputation/56/${WALLET}/badge.svg`
    expect((await get(env(), path)).status).toBe(200)
    const calls = rpcCalls.length
    // From isolate memory.
    const limited = await get(env({ REPUTATION_LIMIT: no }), path)
    expect(limited.status).toBe(200)
    expect(await limited.text()).toContain('>ok ')
    // From the Workers Cache in a new isolate.
    resetReputationCaches()
    const colo = await get(env({ REPUTATION_LIMIT: no }), path)
    expect(colo.status).toBe(200)
    expect(rpcCalls.length).toBe(calls)
    // An uncached address is still refused.
    const other = await get(env({ REPUTATION_LIMIT: no }), `/reputation/56/${TARGET}/badge.svg`)
    expect(other.status).toBe(429)
    expect(await other.text()).toBe(UNAVAILABLE_BADGE)
  })
})
