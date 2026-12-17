import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  ACTIVATIONS_TTL,
  AUDIT_SHARDS,
  auditKey,
  COALESCE_MS,
  MAX_CHECKS_PER_WALLET,
  MAX_MESSAGE,
  MAX_REASONS,
  resetAuditCaches,
  SHARD_DAILY_WRITE_CAP,
  shardOf,
  trackAudit,
  type StoredAudit,
  type WalletChecks,
} from '../src/audit'
import { resetClients } from '../src/clients'
import { HUB_56_DEPLOY_BLOCK } from '../src/hub'
import { handle } from '../src/index'
import { resetStats, STATS_BODY_KEY } from '../src/stats'
import { EXAMPLE_SENDER } from '../src/telemetry'
import type { AppEnv, ChainId, CheckResponse, Verdict } from '../src/types'
import { resetVerdictCaches } from '../src/verdicts'

const START = Date.parse('2026-12-03T10:00:00.000Z')
const ISO_START = '2026-12-03T10:00:00.000Z'
const WALLET = '0x' + 'aB'.repeat(20)
const wallet = WALLET.toLowerCase()
/** Same shard as WALLET. */
const NEIGHBOR = '0x' + 'a1'.repeat(20)
const STRANGER = '0x' + 'cd'.repeat(20)
const TARGET = '0x' + 'Ef'.repeat(20)
const target = TARGET.toLowerCase()
const KEY = auditKey(shardOf(wallet))

class Kv {
  store = new Map<string, string>()
  gets: string[] = []
  puts: string[] = []
  failGet = false
  failPut = false
  /** What reads of the audit key return instead of the store, like a location that is behind. */
  stale: string | null | undefined
  async get(key: string) {
    this.gets.push(key)
    if (this.failGet) throw new Error('kv down')
    if (key.startsWith('audit:') && this.stale !== undefined) return this.stale
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string) {
    this.puts.push(key)
    if (this.failPut) throw new Error('kv down')
    this.store.set(key, value)
  }
  async delete(key: string) { this.store.delete(key) }
  auditPuts() { return this.puts.filter((key) => key.startsWith('audit:')) }
  saved(key = KEY) { return JSON.parse(this.store.get(key) ?? 'null') as StoredAudit }
}

/** A stored GET /stats body that lists `wallets` as activated. */
function statsBody(wallets: string[]): string {
  return JSON.stringify({
    verified: {
      count: wallets.length,
      users: wallets.map((address, index) => ({
        address: address.toLowerCase(),
        handle: 'teazel.ai',
        block: HUB_56_DEPLOY_BLOCK + index,
        timestamp: 1_796_000_000,
        txHash: '0x' + String(index).repeat(64).slice(0, 64),
        isProtected: true,
        checkCount: 0,
        apiChecks: null,
      })),
      indexing: false,
    },
    usage: null,
    degraded: false,
    updatedAt: ISO_START,
  })
}

let kv: Kv
let work: Promise<unknown>[] = []
const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } }
const original = globalThis.fetch
const realTimeout = globalThis.setTimeout

beforeEach(() => {
  resetAuditCaches()
  resetVerdictCaches()
  resetClients()
  resetStats()
  work = []
  kv = new Kv()
  kv.store.set(STATS_BODY_KEY, statsBody([WALLET, NEIGHBOR]))
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(START)
  // No provider or RPC answers. The check still has a verdict.
  globalThis.fetch = async () => new Response('', { status: 503 })
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
  vi.useRealTimers()
})

function testEnv(extra: Partial<AppEnv> = {}): AppEnv {
  return {
    CACHE: kv,
    CHECK_LIMIT: { async limit() { return { success: true } } },
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: 'https://rpc56.test',
    RPC_URL_97: 'https://rpc97.test',
    RPC_URL_8453: 'https://rpc8453.test',
    ...extra,
  }
}

interface Change { from?: string; to?: string; chainId?: number; verdict?: Verdict; score?: number; reasons?: CheckResponse['reasons'] }

function track({ from = WALLET, to = TARGET, chainId = 56, verdict = 'danger', score = 10, reasons }: Change = {}, via: 'api' | 'mcp' = 'api'): void {
  trackAudit(ctx, testEnv(), { chainId: chainId as ChainId, from, to }, {
    verdict,
    score,
    complete: verdict !== 'warn',
    reasons: reasons ?? [{ code: 'unlimited_approval', severity: 'danger', message: 'Unlimited approval.' }],
  }, via)
}

/** Real time lets promises finish. Fake time runs the timers. */
async function settle(): Promise<void> {
  while (work.length > 0) {
    let done = false
    const batch = work
    work = []
    const all = Promise.all(batch).then(() => { done = true })
    while (!done) {
      await new Promise((resolve) => realTimeout(resolve, 1))
      await vi.advanceTimersByTimeAsync(250)
    }
    await all
  }
}

async function record(change: Change = {}, via: 'api' | 'mcp' = 'api'): Promise<void> {
  track(change, via)
  await settle()
}

const get = (path: string, env = testEnv(), init?: RequestInit) => handle(new Request(`https://custos.test${path}`, init), env)

async function read(who: string): Promise<WalletChecks> {
  const response = await get(`/v1/wallets/${who}/checks`)
  expect(response.status).toBe(200)
  return await response.json() as WalletChecks
}

describe('what is recorded', () => {
  it('records SAFE, WARN, and BLOCK of an activated wallet on every chain, with score and reasons', async () => {
    await record({ verdict: 'safe', score: 95, reasons: [], chainId: 97 })
    vi.setSystemTime(START + 1_000)
    await record({ verdict: 'warn', score: 60, chainId: 8453 }, 'mcp')
    vi.setSystemTime(START + 2_000)
    await record({ verdict: 'danger', score: 5 })
    const saved = kv.saved()
    expect(saved.startedAt).toBe(ISO_START)
    expect((await read(WALLET)).checks.map(({ id, ...rest }) => (expect(id).toMatch(/^[0-9a-f]{8}$/), rest))).toEqual([
      { timestamp: '2026-12-03T10:00:02.000Z', chainId: 56, target, verdict: 'BLOCK', score: 5, complete: true, via: 'api',
        reasons: [{ code: 'unlimited_approval', severity: 'danger', message: 'Unlimited approval.' }] },
      { timestamp: '2026-12-03T10:00:01.000Z', chainId: 8453, target, verdict: 'WARN', score: 60, complete: false, via: 'mcp',
        reasons: [{ code: 'unlimited_approval', severity: 'danger', message: 'Unlimited approval.' }] },
      { timestamp: ISO_START, chainId: 97, target, verdict: 'SAFE', score: 95, complete: true, via: 'api', reasons: [] },
    ])
  })

  it('skips wallets that are not activated, and after one read of the list makes no background work for them', async () => {
    await record({ from: STRANGER })
    expect(kv.auditPuts()).toEqual([])
    expect(kv.gets.filter((key) => key === STATS_BODY_KEY)).toHaveLength(1)
    for (let i = 0; i < 50; i++) track({ from: STRANGER })
    expect(work).toEqual([])
    vi.setSystemTime(START + ACTIVATIONS_TTL)
    track({ from: STRANGER })
    expect(work).toHaveLength(1)
    await settle()
    expect(kv.gets.filter((key) => key === STATS_BODY_KEY)).toHaveLength(2)
    expect(kv.auditPuts()).toEqual([])
  })

  it('records nothing without a stored /stats body, for the example sender, or for invalid input', async () => {
    kv.store.delete(STATS_BODY_KEY)
    await record()
    resetAuditCaches()
    kv.store.set(STATS_BODY_KEY, statsBody([EXAMPLE_SENDER]))
    await record({ from: EXAMPLE_SENDER })
    for (const bad of [{ from: 'abc' }, { to: '0x12' }, { chainId: 11 }]) await record(bad)
    expect(kv.auditPuts()).toEqual([])
  })

  it('trims reasons and stores no calldata, value, IP, or User-Agent', async () => {
    const reasons = Array.from({ length: MAX_REASONS + 3 }, (_, i) => ({ code: `code_${i}`, severity: 'info' as const, message: 'x'.repeat(1_000) }))
    await record({ reasons })
    const [check] = (await read(WALLET)).checks
    expect(check!.reasons).toHaveLength(MAX_REASONS)
    expect(check!.reasons[0]!.message).toHaveLength(MAX_MESSAGE)
  })
})

describe('KV cost', () => {
  it('makes one write for checks that arrive together, from either wallet of a shard', async () => {
    for (let i = 0; i < 20; i++) track({ from: i % 2 ? NEIGHBOR : WALLET })
    await settle()
    expect(kv.auditPuts()).toEqual([KEY])
    expect(kv.saved().wallets[wallet]!.checks).toHaveLength(10)
    expect(kv.saved().wallets[NEIGHBOR]!.checks).toHaveLength(10)
  })

  it('spaces writes by the coalescing window', async () => {
    await record()
    vi.setSystemTime(Date.now() + COALESCE_MS)
    await record()
    expect(kv.auditPuts()).toHaveLength(2)
    expect(kv.saved().wallets[wallet]!.checks).toHaveLength(2)
  })

  it('stops at the daily write cap of a shard and starts again on the next UTC day', async () => {
    for (let i = 0; i < SHARD_DAILY_WRITE_CAP + 5; i++) {
      vi.setSystemTime(START + i * 10_000)
      await record()
    }
    expect(kv.auditPuts()).toHaveLength(SHARD_DAILY_WRITE_CAP)
    expect(kv.saved().writers).toEqual({ [Object.keys(kv.saved().writers)[0]!]: SHARD_DAILY_WRITE_CAP })
    // Another isolate sees the sum in the record and stops too.
    resetAuditCaches()
    await record()
    expect(kv.auditPuts()).toHaveLength(SHARD_DAILY_WRITE_CAP)
    vi.setSystemTime(Date.parse('2026-12-04T00:00:01.000Z'))
    await record()
    expect(kv.auditPuts()).toHaveLength(SHARD_DAILY_WRITE_CAP + 1)
    expect(kv.saved().day).toBe('2026-12-04')
  })

  it('keeps the shard count at four keys', () => {
    expect(AUDIT_SHARDS * SHARD_DAILY_WRITE_CAP).toBe(160)
    expect(new Set([...'0123456789abcdef'].map((c) => auditKey(shardOf(`0x${c}${'0'.repeat(39)}`))))).toEqual(
      new Set(['audit:v1:0', 'audit:v1:1', 'audit:v1:2', 'audit:v1:3']))
  })
})

describe('caps and failures', () => {
  it('keeps the newest checks of a wallet and counts the dropped ones', async () => {
    for (let i = 0; i < MAX_CHECKS_PER_WALLET + 3; i++) {
      vi.setSystemTime(START + i * 3_000)
      track()
      if (i % 10 === 9) await settle()
    }
    await settle()
    const checks = await read(WALLET)
    expect(checks.count).toBe(MAX_CHECKS_PER_WALLET)
    expect(checks.dropped).toBe(3)
    expect(checks.checks[0]!.timestamp).toBe(new Date(START + (MAX_CHECKS_PER_WALLET + 2) * 3_000).toISOString())
    expect(checks.checks.at(-1)!.timestamp).toBe(new Date(START + 3 * 3_000).toISOString())
  })

  it('never writes over a record it cannot read', async () => {
    kv.store.set(KEY, 'broken')
    await record()
    expect(kv.store.get(KEY)).toBe('broken')
    kv.store.delete(KEY)
    kv.failGet = true
    await record()
    expect(kv.auditPuts()).toEqual([])
  })

  it('carries a recent write over a stale read', async () => {
    await record()
    kv.stale = null
    vi.setSystemTime(START + 5_000)
    await record({ to: STRANGER })
    expect(kv.saved().wallets[wallet]!.checks.map((check) => check.to)).toEqual([target, STRANGER])
  })

  it('answers checks the same when KV fails or waitUntil throws', async () => {
    kv.failPut = true
    await record()
    const broken = { waitUntil() { throw new Error('no context') } }
    expect(() => trackAudit(broken, testEnv(), { chainId: 56, from: WALLET, to: TARGET }, { verdict: 'safe', score: 90, complete: true, reasons: [] }, 'api')).not.toThrow()
    expect(() => trackAudit(undefined, testEnv(), { chainId: 56, from: WALLET, to: TARGET }, { verdict: 'safe', score: 90, complete: true, reasons: [] }, 'api')).not.toThrow()
    expect(kv.store.get(KEY)).toBeUndefined()
  })
})

describe('recording from requests', () => {
  const tx = { chainId: 56, from: WALLET, to: TARGET, data: '0x095ea7b3' + '11'.repeat(20).padStart(64, '0') + 'f'.repeat(64), value: '0' }
  const post = (path: string, body: unknown) => new Request(`https://custos.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'secret-agent/9' },
    body: JSON.stringify(body),
  })

  async function send(request: Request): Promise<Response> {
    let response: Response | undefined
    const sent = handle(request, testEnv(), ctx).then((value) => { response = value })
    while (!response) {
      await new Promise((resolve) => realTimeout(resolve, 1))
      await vi.advanceTimersByTimeAsync(20)
    }
    await sent
    return response
  }

  it('records POST /check and custos_check after the response, without calldata or caller details', async () => {
    const response = await send(post('/check', tx))
    const body = await response.json() as CheckResponse
    expect(kv.auditPuts()).toEqual([])
    await settle()
    vi.setSystemTime(Date.now() + COALESCE_MS)
    await send(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: tx } }))
    await settle()
    const checks = (await read(WALLET)).checks
    expect(checks.map((check) => check.via)).toEqual(['mcp', 'api'])
    expect(checks[1]).toMatchObject({ chainId: 56, target, verdict: 'BLOCK', score: body.score })
    expect(checks[1]!.reasons.map((reason) => reason.code)).toEqual(body.reasons.slice(0, MAX_REASONS).map((reason) => reason.code))
    for (const secret of ['203.0.113.9', 'secret-agent', '095ea7b3']) expect(kv.store.get(KEY)).not.toContain(secret)
  })
})

describe('GET /v1/wallets/:address/checks', () => {
  it('is empty for a wallet without checks, the zero address included', async () => {
    for (const who of [STRANGER, '0x' + '0'.repeat(40)]) {
      expect(await read(who)).toEqual({ wallet: who, recordingSince: null, updatedAt: null, count: 0, dropped: 0, checks: [] })
    }
  })

  it('lowercases the address and reports when recording started', async () => {
    await record()
    // Recording starts at the first check, and the write follows after the coalescing window.
    expect(await read(WALLET)).toMatchObject({ wallet, recordingSince: ISO_START, updatedAt: new Date(START + COALESCE_MS).toISOString(), count: 1 })
  })

  it('refuses an invalid address and a handle', async () => {
    for (const bad of ['abc', 'teazel.ai', WALLET.slice(2), WALLET + '0']) {
      expect((await get(`/v1/wallets/${bad}/checks`)).status).toBe(400)
    }
  })

  it('uses CORS, no-store, the read-only limit, and GET only, and writes nothing', async () => {
    const path = `/v1/wallets/${wallet}/checks`
    const headers = { Origin: 'https://custosprotocol.com' }
    const response = await get(path, testEnv(), { headers })
    expect(response.status).toBe(200)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://custosprotocol.com')
    expect(response.headers.get('cache-control')).toBe('no-store')
    for (const method of ['POST', 'PUT', 'DELETE']) expect((await get(path, testEnv(), { method })).status, method).toBe(404)
    expect((await get(path, testEnv({ STATS_LIMIT: { async limit() { return { success: false } } } }))).status).toBe(429)
    expect(kv.puts).toEqual([])
  })

  it('answers 502, not an empty log, when the shard cannot be read', async () => {
    kv.store.set(KEY, '{"broken":true}')
    expect((await get(`/v1/wallets/${wallet}/checks`)).status).toBe(502)
    kv.failGet = true
    expect((await get(`/v1/wallets/${wallet}/checks`)).status).toBe(502)
  })
})
