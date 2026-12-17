import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { parseTx, requestHash } from '../src/check'
import { resetClients } from '../src/clients'
import { CHECK_COUNT, HUB_56, HUB_56_DEPLOY_BLOCK, IS_PROTECTED } from '../src/hub'
import { handle } from '../src/index'
import { resetStats, STATS_BODY_KEY } from '../src/stats'
import { AGENT_ID_56 } from '../src/status'
import type { AppEnv, ChainId, Verdict } from '../src/types'
import {
  ACTIVE_TTL,
  COALESCE_MS,
  DAILY_WRITE_CAP,
  INACTIVE_TTL,
  MAX_TARGETS_PER_WALLET,
  MAX_TARGETS_TOTAL,
  MAX_WALLETS,
  RECENT_MS,
  resetVerdictCaches,
  trackVerdict,
  VERDICTS_KEY,
  type Leaderboard,
  type StoredVerdicts,
  type WalletVerdicts,
} from '../src/verdicts'

const START = Date.parse('2026-12-03T10:00:00.000Z')
const ISO_START = '2026-12-03T10:00:00.000Z'
const WALLET = '0x' + 'aB'.repeat(20)
const wallet = WALLET.toLowerCase()
const OTHER = '0x' + 'cd'.repeat(20)
const TARGET = '0x' + 'Ef'.repeat(20)
const target = TARGET.toLowerCase()
const address = (n: number) => '0x' + n.toString(16).padStart(40, '0')

class Kv {
  store = new Map<string, string>()
  gets: string[] = []
  puts: string[] = []
  failGet = false
  failPut = false
  /** What reads return instead of the store, like a location that has not seen a write yet. */
  stale: string | null | undefined
  async get(key: string) {
    this.gets.push(key)
    if (this.failGet) throw new Error('kv down')
    if (key === VERDICTS_KEY && this.stale !== undefined) return this.stale
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string) {
    this.puts.push(key)
    if (this.failPut) throw new Error('kv down')
    this.store.set(key, value)
  }
  async delete(key: string) { this.store.delete(key) }
  raw() { return this.store.get(VERDICTS_KEY) ?? null }
  saved() { return JSON.parse(this.raw() ?? 'null') as StoredVerdicts }
  seed(wallets: Record<string, string[]>, change: Partial<StoredVerdicts> = {}) {
    this.store.set(VERDICTS_KEY, JSON.stringify({ updatedAt: ISO_START, day: '2026-12-03', writers: {}, wallets, ...change }))
  }
}

/** Wallets not listed are not activated. */
interface Node { active: Set<string>; code: string | null; down: boolean; hub: number; codes: string[]; fetches: number }
let node: Node
let kv: Kv
let work: Promise<unknown>[] = []
const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } }
const original = globalThis.fetch
const realTimeout = globalThis.setTimeout
const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
const word = (value: number) => '0x' + value.toString(16).padStart(64, '0')

beforeEach(() => {
  resetVerdictCaches()
  resetClients()
  resetStats()
  work = []
  kv = new Kv()
  node = { active: new Set([wallet, OTHER]), code: '0x6080', down: false, hub: 0, codes: [], fetches: 0 }
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(START)
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    node.fetches += 1
    if (url.startsWith('https://agentid.prd.space.id/')) return Response.json({ handle: 'teazel' })
    if (!url.startsWith('https://rpc') || node.down) return new Response('', { status: 503 })
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: never[] }
    if (method === 'eth_chainId') return ok(url === 'https://rpc56.test' ? '0x38' : url === 'https://rpc8453.test' ? '0x2105' : '0x61')
    if (method === 'eth_getCode') {
      node.codes.push(`${url} ${String(params[0])}`)
      return ok(node.code)
    }
    if (method === 'eth_call') {
      const call = params[0] as { to: string; data: string }
      if (call.to === AGENT_ID_56) return ok(word(1))
      if (call.to === HUB_56 && call.data.startsWith(CHECK_COUNT)) return ok(word(4))
      if (call.to === HUB_56 && call.data.startsWith(IS_PROTECTED)) {
        expect(url).toBe('https://rpc56.test')
        node.hub += 1
        return ok(word(node.active.has('0x' + call.data.slice(-40)) ? 1 : 0))
      }
    }
    return new Response('', { status: 503 })
  }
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

interface Change { from?: string; to?: string | null; chainId?: number; verdict?: Verdict }

function track({ from = WALLET, to = TARGET, chainId = 56, verdict = 'danger' }: Change = {}): void {
  trackVerdict(ctx, testEnv(), { chainId: chainId as ChainId, from, to }, verdict)
}

/** Real time lets fetch and crypto finish. Fake time runs the timers. */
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

async function record(change: Change = {}): Promise<void> {
  track(change)
  await settle()
}

const line = (to: string, at = ISO_START, verdict = 'WARN', chainId = 56) => `${chainId} ${to} ${verdict} ${at}`

describe('what is recorded', () => {
  it('ignores safe, testnet, self, and invalid addresses without any I/O', async () => {
    const ignored: Change[] = [
      { verdict: 'safe' }, { chainId: 97 }, { chainId: 11 }, { to: wallet }, { to: null },
      { to: '0x12' }, { from: 'nope' }, { from: WALLET + '00' }, { to: '0x' + 'zz'.repeat(20) },
    ]
    for (const change of ignored) track(change)
    expect(work).toEqual([])
    expect([kv.gets, kv.puts, node.fetches]).toEqual([[], [], 0])
  })

  it('records WARN and BLOCK with lowercase addresses and the time of the check', async () => {
    await record({ verdict: 'danger' })
    vi.setSystemTime(START + 60_007)
    await record({ verdict: 'warn', to: address(9), chainId: 8453 })
    expect(kv.saved().wallets).toEqual({
      [wallet]: [line(target, ISO_START, 'BLOCK'), line(address(9), '2026-12-03T10:01:00.007Z', 'WARN', 8453)],
    })
    expect(node.codes).toEqual([`https://rpc56.test ${target}`, `https://rpc8453.test ${address(9)}`])
    // Lookups do not cache to KV.
    expect(kv.puts).toEqual([VERDICTS_KEY, VERDICTS_KEY])
  })

  it('ignores a wallet that is not activated, with one hub read a minute and no writes', async () => {
    node.active.clear()
    for (let i = 1; i <= 20; i++) track({ to: address(i) })
    await settle()
    for (let i = 1; i <= 20; i++) await record({ to: address(i) })
    expect([node.hub, node.codes.length, kv.puts.length]).toEqual([1, 0, 0])
    expect(kv.gets).not.toContain(VERDICTS_KEY)
    vi.setSystemTime(START + 2 * INACTIVE_TTL)
    node.active.add(wallet)
    await record()
    expect(node.hub).toBe(2)
    expect(kv.saved().wallets[wallet]).toHaveLength(1)
  })

  it('keeps a true answer for longer than a false one', async () => {
    await record()
    vi.setSystemTime(START + ACTIVE_TTL - 10_000)
    await record({ to: address(1) })
    expect(node.hub).toBe(1)
    vi.setSystemTime(START + ACTIVE_TTL + 10_000)
    await record({ to: address(2) })
    expect(node.hub).toBe(2)
  })

  it('ignores a target that is not known to be a contract', async () => {
    for (const code of ['0x', '0x0', '', 'garbage', null, '0xef0100' + '11'.repeat(20)]) {
      resetVerdictCaches()
      node.code = code
      await record()
      expect(kv.puts, String(code)).toEqual([])
    }
    expect(node.codes).toHaveLength(6)
  })

  it('fails closed when the RPC is down, and recovers', async () => {
    node.down = true
    await record()
    node.down = false
    await record()
    expect(kv.puts).toEqual([])
    vi.setSystemTime(START + 2 * INACTIVE_TTL)
    await record()
    expect(kv.puts).toEqual([VERDICTS_KEY])
  })

  it('fails closed when a lookup hangs', async () => {
    const answer = globalThis.fetch
    globalThis.fetch = async (input, init) =>
      String(init?.body).includes('eth_getCode') ? new Promise<Response>(() => {}) : answer(input, init)
    await record()
    expect(kv.gets).not.toContain(VERDICTS_KEY)
    expect(kv.puts).toEqual([])
  })
})

describe('duplicates', () => {
  it('makes one put for 500 checks of one target, and no more KV reads', async () => {
    await record()
    const gets = kv.gets.length
    for (let i = 1; i < 500; i++) track()
    expect(work).toEqual([])
    expect([kv.puts.length, kv.gets.length]).toEqual([1, gets])
  })

  it('makes one put for 500 checks at the same moment', async () => {
    for (let i = 0; i < 500; i++) track()
    expect(work).toHaveLength(1)
    await settle()
    expect(kv.puts).toHaveLength(1)
  })

  it('does not write what another isolate stored, or after the memory expired', async () => {
    await record()
    const before = kv.raw()
    resetVerdictCaches()
    await record()
    vi.setSystemTime(START + 2 * RECENT_MS)
    await record()
    expect(kv.puts).toHaveLength(1)
    expect(kv.raw()).toBe(before)
  })

  it('counts the same target on another chain', async () => {
    await record({ chainId: 56 })
    await record({ chainId: 8453 })
    expect(kv.saved().wallets[wallet]).toHaveLength(2)
  })

  it('keeps the first record when WARN becomes BLOCK', async () => {
    await record({ verdict: 'warn' })
    const before = kv.raw()
    await record({ verdict: 'danger' })
    resetVerdictCaches()
    vi.setSystemTime(START + 86_400_000)
    await record({ verdict: 'danger' })
    expect(kv.raw()).toBe(before)
    expect(kv.puts).toHaveLength(1)
  })
})

describe('caps', () => {
  const full = (count: number, base = 0) => Array.from({ length: count }, (_, i) => line(address(base + i + 1)))

  it('stops at the per-wallet cap', async () => {
    kv.seed({ [wallet]: full(MAX_TARGETS_PER_WALLET - 1) })
    expect((await read(wallet)).capped).toBe(false)
    await record({ to: address(9_001) })
    expect(await read(wallet)).toMatchObject({ capped: true, uniqueCount: MAX_TARGETS_PER_WALLET })
    await record({ to: address(9_002) })
    expect(kv.puts).toHaveLength(1)
    expect(kv.saved().wallets[wallet]).toHaveLength(MAX_TARGETS_PER_WALLET)
  })

  it('stops at the wallet cap, and still records wallets that are in', async () => {
    kv.seed(Object.fromEntries([wallet, ...Array.from({ length: MAX_WALLETS - 1 }, (_, i) => address(i + 1))].map((item) => [item, full(1)])))
    await record({ from: OTHER })
    expect(kv.puts).toEqual([])
    await record()
    expect(kv.puts).toHaveLength(1)
  })

  it('stops at the total cap', async () => {
    const wallets = MAX_TARGETS_TOTAL / MAX_TARGETS_PER_WALLET
    const some = full(MAX_TARGETS_PER_WALLET)
    kv.seed(Object.fromEntries(Array.from({ length: wallets }, (_, i) => [address(i + 1), some])))
    await record()
    expect(kv.puts).toEqual([])
  })

  it('stops at the daily write cap and starts again on the next UTC day', async () => {
    kv.seed({}, { writers: { a: DAILY_WRITE_CAP - 100, b: 99 } })
    await record({ to: address(1) })
    expect(kv.puts).toHaveLength(1)
    await record({ to: address(2) })
    await record({ to: address(2) })
    expect(kv.puts).toHaveLength(1)
    resetVerdictCaches()
    await record({ to: address(2) })
    expect(kv.puts).toHaveLength(1)
    vi.setSystemTime(Date.parse('2026-12-04T00:00:00.000Z'))
    await record({ to: address(2) })
    expect(kv.puts).toHaveLength(2)
    expect(kv.saved()).toMatchObject({ day: '2026-12-04' })
    expect(Object.values(kv.saved().writers)).toEqual([1])
    expect(kv.saved().wallets[wallet]).toHaveLength(2)
  })

  it('makes at most the cap in attempts when every write fails', async () => {
    kv.failPut = true
    for (let i = 1; i <= DAILY_WRITE_CAP + 20; i++) await record({ to: address(i) })
    expect(kv.puts).toHaveLength(DAILY_WRITE_CAP)
  })
})

describe('races and failures', () => {
  it('writes hits that arrive together once, and loses none', async () => {
    for (let i = 1; i <= 40; i++) track({ to: address(i), from: i % 2 ? WALLET : OTHER })
    await settle()
    expect(kv.puts).toHaveLength(1)
    expect([kv.saved().wallets[wallet]?.length, kv.saved().wallets[OTHER]?.length]).toEqual([20, 20])
  })

  it('loses none that arrive during a slow write, and spaces the writes', async () => {
    const times: number[] = []
    const put = kv.put.bind(kv)
    kv.put = async (key, value) => {
      times.push(Date.now())
      await new Promise((resolve) => setTimeout(resolve, 700))
      await put(key, value)
    }
    const all: Promise<unknown>[] = []
    for (let i = 1; i <= 30; i++) {
      track({ to: address(i) })
      all.push(...work)
      await new Promise((resolve) => realTimeout(resolve, 1))
      await vi.advanceTimersByTimeAsync(200)
    }
    await settle()
    expect(kv.saved().wallets[wallet]).toHaveLength(30)
    expect(times.length).toBeGreaterThan(1)
    for (let i = 1; i < times.length; i++) expect(times[i]! - times[i - 1]!).toBeGreaterThanOrEqual(COALESCE_MS)
  })

  it('carries a recent hit into the next write when the read is stale', async () => {
    kv.stale = null
    await record({ to: address(1) })
    await record({ to: address(2) })
    expect(kv.saved().wallets[wallet]?.map((item) => item.split(' ')[1])).toEqual([address(1), address(2)])
    expect(kv.saved().wallets[wallet]?.[0]).toContain(ISO_START)
    expect(Object.values(kv.saved().writers)).toEqual([2])
  })

  it('adds a hit that another isolate overwrote when the target is checked again', async () => {
    await record()
    kv.seed({ [OTHER]: [line(address(5))] })
    vi.setSystemTime(START + 2 * RECENT_MS)
    await record()
    expect(Object.keys(kv.saved().wallets).sort()).toEqual([wallet, OTHER].sort())
  })

  it('never writes over a record it cannot read', async () => {
    kv.failGet = true
    await record()
    expect(kv.puts).toEqual([])
    kv.failGet = false
    const good = { updatedAt: null, day: '', writers: {}, wallets: {} }
    for (const raw of ['{', 'null', '[]', ...[
      { ...good, wallets: [] }, { ...good, wallets: { [WALLET]: [line(target)] } }, { ...good, wallets: { [wallet]: ['x'] } },
      { ...good, writers: { a: -1 } }, { ...good, updatedAt: 'x' },
    ].map((item) => JSON.stringify(item))]) {
      resetVerdictCaches()
      kv.store.set(VERDICTS_KEY, raw)
      await record()
      expect(kv.raw(), raw).toBe(raw)
      expect((await get('/v1/leaderboard')).status, raw).toBe(502)
    }
    expect(kv.puts).toEqual([])
  })

  it('tries again after a failed write', async () => {
    kv.failPut = true
    await record()
    kv.failPut = false
    await record()
    expect(kv.saved().wallets[wallet]).toHaveLength(1)
  })
})

describe('recording from requests', () => {
  // An unlimited approval is danger without any provider.
  const tx = { chainId: 56, from: WALLET, to: TARGET, data: '0x095ea7b3' + '11'.repeat(20).padStart(64, '0') + 'f'.repeat(64), value: '0' }
  const post = (path: string, body: unknown) => new Request(`https://custos.test${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.9', 'User-Agent': 'secret-agent/9' },
    body: JSON.stringify(body),
  })
  const call = post.bind(null, '/mcp')
  const mcp = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: tx } }

  /** Runs the timers of the check itself, such as provider retries. */
  async function send(request: Request, env = testEnv(), context: typeof ctx | undefined = ctx): Promise<Response> {
    let response: Response | undefined
    const sent = handle(request, env, context).then((value) => { response = value })
    while (!response) {
      await new Promise((resolve) => realTimeout(resolve, 1))
      await vi.advanceTimersByTimeAsync(20)
    }
    await sent
    return response
  }

  it('records from POST /check after the response, and stores nothing else', async () => {
    const response = await send(post('/check', tx))
    expect(await response.json()).toMatchObject({ verdict: 'danger' })
    expect(kv.puts).not.toContain(VERDICTS_KEY)
    await settle()
    expect(kv.saved().wallets[wallet]).toEqual([expect.stringMatching(new RegExp(`^56 ${target} BLOCK `))])
    expect(Object.keys(kv.saved()).sort()).toEqual(['day', 'updatedAt', 'wallets', 'writers'])
    for (const secret of ['203.0.113.9', 'secret-agent', '095ea7b3']) expect(kv.raw()).not.toContain(secret)
  })

  it('records from custos_check on /mcp', async () => {
    const response = await send(call(mcp))
    expect(await response.json()).toMatchObject({ result: { structuredContent: { verdict: 'danger' } } })
    await settle()
    expect(kv.saved().wallets[wallet]).toHaveLength(1)
  })

  it('records a check that was answered from the cache', async () => {
    kv.store.set(`check:${await requestHash(parseTx(tx))}`, JSON.stringify({ verdict: 'warn', reasons: [], simulation: {} }))
    expect(await (await send(post('/check', tx))).json()).toMatchObject({ verdict: 'warn' })
    await settle()
    expect(kv.saved().wallets[wallet]?.[0]).toContain(' WARN ')
  })

  it('answers the same when KV fails, waitUntil throws, or there is no context', async () => {
    const broken = { waitUntil() { throw new Error('no context') } }
    for (const context of [ctx, broken, undefined]) {
      resetVerdictCaches()
      kv.failGet = kv.failPut = true
      for (const request of [post('/check', tx), call(mcp)]) {
        expect(JSON.stringify(await (await send(request, testEnv(), context)).json())).toContain('danger')
      }
      await settle()
    }
    expect(kv.raw()).toBeNull()
  })
})

const get = (path: string, env = testEnv(), init?: RequestInit) => handle(new Request(`https://custos.test${path}`, init), env)

async function read(who: string): Promise<WalletVerdicts> {
  const response = await get(`/v1/wallets/${who}/verdicts`)
  expect(response.status).toBe(200)
  return await response.json() as WalletVerdicts
}

async function board(query = ''): Promise<Leaderboard> {
  const response = await get(`/v1/leaderboard${query}`)
  expect(response.status).toBe(200)
  return await response.json() as Leaderboard
}

describe('GET /v1/wallets/:address/verdicts', () => {
  it('returns the stored record, oldest first, with the live status', async () => {
    track({ to: address(1), verdict: 'warn' })
    vi.setSystemTime(START + 5)
    track({ to: address(2), chainId: 8453 })
    await settle()
    expect(await read(WALLET)).toEqual({
      wallet,
      isProtected: true,
      hasAgentId: true,
      handle: 'teazel.ai',
      checkCount: 4,
      uniqueCount: 2,
      warnBlockCount: 2,
      capped: false,
      verdicts: [
        { target: address(1), chainId: 56, verdict: 'WARN', timestamp: ISO_START },
        { target: address(2), chainId: 8453, verdict: 'BLOCK', timestamp: '2026-12-03T10:00:00.005Z' },
      ],
    })
  })

  it('sorts a hit that was written late by its own time', async () => {
    kv.seed({ [wallet]: [line(address(1), '2026-12-03T10:00:09.000Z')] })
    await record({ to: address(2) })
    expect((await read(wallet)).verdicts.map((item) => item.target)).toEqual([address(2), address(1)])
  })

  it('returns an empty record for a wallet without verdicts, the zero address included', async () => {
    node.active.clear()
    for (const who of [OTHER, address(0)]) {
      expect(await read(who)).toMatchObject({ wallet: who, isProtected: false, uniqueCount: 0, warnBlockCount: 0, capped: false, verdicts: [] })
    }
  })

  it('returns the record with null status fields when the chain is down', async () => {
    kv.seed({ [wallet]: [line(target)] })
    node.down = true
    expect(await read(wallet)).toMatchObject({ isProtected: null, hasAgentId: null, checkCount: null, uniqueCount: 1 })
  })

  it('refuses an invalid address', async () => {
    for (const bad of ['', 'abc', WALLET.slice(2), WALLET + '0', '0x' + 'zz'.repeat(20)]) {
      const response = await get(`/v1/wallets/${bad}/verdicts`)
      expect(response.status, bad).toBe(400)
      expect(await response.json()).toEqual({ error: 'Address must be a 20-byte hex string.' })
    }
  })
})

describe('GET /v1/leaderboard', () => {
  it('is empty without a record', async () => {
    expect(await board()).toEqual({ updatedAt: null, entries: [] })
  })

  it('sorts by count, then the earliest last verdict, then the address', async () => {
    const late = '2026-12-03T10:00:01.000Z'
    kv.seed({
      [address(4)]: [line(address(1), late)],
      [address(3)]: [line(address(1))],
      [address(2)]: [line(address(1))],
      [address(5)]: [line(address(1)), line(address(2), late)],
    })
    const user = {
      address: address(5), handle: 'teazel.ai', block: HUB_56_DEPLOY_BLOCK, timestamp: 1, txHash: '0x' + '2'.repeat(64),
      isProtected: true, checkCount: 1,
    }
    kv.store.set(STATS_BODY_KEY, JSON.stringify({
      verified: { count: 1, users: [user], indexing: false }, usage: null, degraded: false, updatedAt: null,
    }))
    expect(await board()).toEqual({
      updatedAt: ISO_START,
      entries: [
        { wallet: address(5), handle: 'teazel.ai', warnBlockCount: 2, lastVerdictAt: late },
        { wallet: address(2), handle: null, warnBlockCount: 1, lastVerdictAt: ISO_START },
        { wallet: address(3), handle: null, warnBlockCount: 1, lastVerdictAt: ISO_START },
        { wallet: address(4), handle: null, warnBlockCount: 1, lastVerdictAt: late },
      ],
    })
    expect([node.fetches, kv.gets]).toEqual([0, [VERDICTS_KEY, STATS_BODY_KEY]])
  })

  it('limits the entries', async () => {
    kv.seed(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [address(i + 1), [line(target)]])))
    expect((await board()).entries).toHaveLength(50)
    expect((await board('?limit=3')).entries.map((entry) => entry.wallet)).toEqual([address(1), address(2), address(3)])
    for (const bad of ['0', '51', '-1', '1.5', 'x', '']) expect((await get(`/v1/leaderboard?limit=${bad}`)).status, bad).toBe(400)
  })
})

describe('both endpoints', () => {
  const paths = [`/v1/wallets/${wallet}/verdicts`, '/v1/leaderboard']

  it('use CORS, no-store, the read-only limit, and GET only, and write nothing', async () => {
    kv.seed({ [wallet]: [line(target)] })
    const headers = { Origin: 'https://custosprotocol.com' }
    const limited = testEnv({ STATS_LIMIT: { async limit() { return { success: false } } } })
    const fallback = testEnv({ CHECK_LIMIT: { async limit() { return { success: false } } } })
    for (const path of paths) {
      const response = await get(path, testEnv(), { headers })
      expect(response.status).toBe(200)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://custosprotocol.com')
      expect(response.headers.get('cache-control')).toBe('no-store')
      const options = await get(path, testEnv(), { method: 'OPTIONS', headers })
      expect(options.status).toBe(204)
      expect(options.headers.get('Access-Control-Allow-Origin')).toBe('https://custosprotocol.com')
      for (const method of ['POST', 'PUT', 'DELETE']) expect((await get(path, testEnv(), { method })).status, method).toBe(404)
      expect((await get(path, limited)).status).toBe(429)
      expect((await get(path, fallback)).status).toBe(429)
    }
    expect(kv.puts).toEqual([])
  })

  it('answer 502, not an empty list, when KV cannot be read', async () => {
    kv.failGet = true
    for (const path of paths) expect((await get(path)).status).toBe(502)
  })
})
