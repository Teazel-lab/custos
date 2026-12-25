import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resetClients } from '../src/clients'
import { handleFrom } from '../src/handles'
import {
  ACTIVATED_COUNT,
  ACTIVATED_TOPIC,
  CHECK_COUNT,
  HUB_56,
  HUB_56_DEPLOY_BLOCK,
  IS_PROTECTED,
  MIN_CHUNK,
  rangeError,
  scanActivations,
} from '../src/hub'
import worker, { handle } from '../src/index'
import { RpcError } from '../src/rpc'
import {
  CONFIRMATIONS,
  COOLDOWN,
  COOLDOWN_INDEXING,
  DEFAULT_CHUNK,
  MAX_LOG_CALLS,
  OVERLAP,
  resetStats,
  SCAN_MS,
  STATS_BODY_KEY,
  STATS_LEASE_KEY,
  STATS_STATE_KEY,
  STATS_TICK_KEY,
  statsBody,
  TICK_TTL,
  type StatsResponse,
} from '../src/stats'
import {
  AGENT_SHARD_MAX,
  agentKey,
  COUNTER_SHARDS,
  counterKey,
  EXAMPLE_SENDER,
  readChecks,
  readUsage,
  recordCheck,
  WALLET_SHARD_MAX,
} from '../src/telemetry'
import type { AppEnv } from '../src/types'

/** The first real activation, as a fixture. */
const TEAZEL = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const TEAZEL_TX = '0x65c541b5ead404e0506bfc3d413736ad1bf07b4ef4579261bb47447cdd2a9903'
const TEAZEL_BLOCK = 136_297_369
const SECOND = '0x00000000000000000000000000000000000000bb'
const TIME = 1_796_000_000

class Kv {
  store = new Map<string, string>()
  ttl = new Map<string, number | undefined>()
  /** Keys in the order a write was tried. */
  puts: string[] = []
  failGet = false
  /** Single keys whose reads fail. */
  failKeys: string[] = []
  failPut = false
  async get(key: string) {
    if (this.failGet || this.failKeys.includes(key)) throw new Error('kv down')
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.puts.push(key)
    if (this.failPut) throw new Error('kv down')
    this.store.set(key, value)
    this.ttl.set(key, options?.expirationTtl)
  }
  async delete(key: string) { this.store.delete(key) }
}

interface Event { wallet: string; block: number; tx: string; hidden?: boolean }

interface Chain {
  head: number
  events: Event[]
  /** Largest range the node accepts. */
  maxRange: number
  down: boolean
  countDown: boolean
  logsDown: boolean
  /** eth_getLogs does not answer until the caller gives up. */
  logsHang: boolean
  /** Selectors whose eth_call gives a short result. */
  readsDown: string[]
  /** Every outbound fetch. */
  fetches: number
  /** eth_blockNumber calls: one per refresh that reached the chain. */
  heads: number
  unprotected: Set<string>
  handle: () => Response | Promise<Response>
  ranges: Array<[number, number]>
  handleCalls: number
}

function chain(change: Partial<Chain> = {}): Chain {
  return {
    head: HUB_56_DEPLOY_BLOCK + 5_000,
    events: [],
    maxRange: Number.MAX_SAFE_INTEGER,
    down: false,
    countDown: false,
    logsDown: false,
    logsHang: false,
    readsDown: [],
    fetches: 0,
    heads: 0,
    unprotected: new Set(),
    handle: () => Response.json({ handle: 'teazel' }),
    ranges: [],
    handleCalls: 0,
    ...change,
  }
}

const original = globalThis.fetch
beforeEach(() => {
  resetStats()
  resetClients()
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
  vi.useRealTimers()
})

const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
const word = (value: number) => '0x' + value.toString(16).padStart(64, '0')
const hex = (value: number) => '0x' + value.toString(16)

function install(node: Chain): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    node.fetches += 1
    if (url.startsWith('https://agentid.prd.space.id/v1/addresses/0x')) {
      node.handleCalls += 1
      return node.handle()
    }
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url !== 'https://rpc56.test' && url !== 'https://rpc97.test') throw new Error(`unexpected url ${url}`)
    if (node.down) return new Response('secret upstream detail', { status: 503 })
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: never[] }
    if (method === 'eth_chainId') return ok(url === 'https://rpc56.test' ? '0x38' : '0x61')
    if (method === 'eth_blockNumber') {
      node.heads += 1
      return ok(hex(node.head))
    }
    if (method === 'eth_getCode') return ok('0x')
    if (method === 'eth_estimateGas') return ok('0x5208')
    if (method === 'eth_simulateV1') return ok([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
    if (method === 'eth_call') {
      const call = params[0] as { to: string; data: string }
      if (call.to !== HUB_56 || url !== 'https://rpc56.test') return ok('0x' + '0'.repeat(64 * 5))
      const wallet = '0x' + call.data.slice(-40)
      if (call.data === ACTIVATED_COUNT) {
        if (node.countDown) return ok('0x')
        return ok(word(node.events.filter((event) => event.block <= Number(params[1])).length))
      }
      if (node.readsDown.some((selector) => call.data.startsWith(selector))) return ok('0x')
      if (call.data.startsWith(IS_PROTECTED)) return ok(word(node.unprotected.has(wallet) ? 0 : 1))
      if (call.data.startsWith(CHECK_COUNT)) return ok(word(4))
    }
    if (method === 'eth_getLogs') {
      const filter = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string }
      expect(filter.address).toBe(HUB_56)
      expect(filter.topics).toEqual([ACTIVATED_TOPIC])
      const [from, to] = [Number(filter.fromBlock), Number(filter.toBlock)]
      node.ranges.push([from, to])
      if (node.logsHang) {
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
        })
      }
      if (node.logsDown) return new Response('', { status: 503 })
      if (to - from + 1 > node.maxRange) {
        return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32701, message: 'exceed maximum block range' } })
      }
      return ok(node.events.filter((event) => !event.hidden && event.block >= from && event.block <= to).map((event) => ({
        address: HUB_56,
        topics: [ACTIVATED_TOPIC, '0x' + event.wallet.slice(2).padStart(64, '0')],
        data: word(TIME),
        blockNumber: hex(event.block),
        transactionHash: event.tx,
        logIndex: '0x2',
        removed: false,
      })))
    }
    throw new Error(`unexpected rpc ${method}`)
  }
}

function testEnv(kv: Kv | undefined, extra: Partial<AppEnv> = {}): AppEnv {
  return {
    CACHE: kv as Kv,
    CHECK_LIMIT: { async limit() { return { success: true } } },
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: 'https://rpc56.test',
    RPC_URL_97: 'https://rpc97.test',
    ...extra,
  }
}

async function stats(env: AppEnv): Promise<StatsResponse> {
  const response = await handle(new Request('https://custos.test/stats'), env)
  expect(response.status).toBe(200)
  return await response.json() as StatsResponse
}

/** Ends the cooldown so the next call reads the chain again. The saved body and state stay. */
async function again(env: AppEnv, kv: Kv): Promise<StatsResponse> {
  resetStats()
  kv.store.delete(STATS_LEASE_KEY)
  return stats(env)
}

/** No client has been recorded. `agents` is added when the stored body is served. */
const noAgents = { clients: [], clientsCapped: false, uniqueWallets: 0, uniqueWalletsCapped: false, updatedAt: null }

const cursor = (kv: Kv) => (JSON.parse(kv.store.get(STATS_STATE_KEY) ?? '{}') as { cursor: number }).cursor
const first = { wallet: TEAZEL, block: TEAZEL_BLOCK, tx: TEAZEL_TX }
/** A state whose cursor is just before the fixture, so one request reaches it. */
const near = JSON.stringify({ cursor: TEAZEL_BLOCK - 500, matched: TEAZEL_BLOCK - 500, chunk: 2_000, count: 0, updatedAt: null, users: [] })

const storedUser = {
  address: SECOND, block: HUB_56_DEPLOY_BLOCK + 5, txHash: '0x' + '2'.repeat(64), logIndex: 1, timestamp: TIME,
  handle: null, handleAt: 0, isProtected: null, checkCount: null, readAt: 0,
}

describe('GET /stats', () => {
  it('returns the activation with its handle, block, time, and hub reads', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first] }))
    const body = await stats(testEnv(kv))
    expect(body.verified).toEqual({
      count: 1,
      users: [{
        address: TEAZEL, handle: 'teazel.ai', block: TEAZEL_BLOCK, timestamp: TIME, txHash: TEAZEL_TX, isProtected: true, checkCount: 4,
        apiChecks: { total: 0, safe: 0, warn: 0, danger: 0 },
      }],
      indexing: false,
    })
    expect(body.usage).toEqual({
      totalChecks: 0, uniqueAgents: 0, uniqueAgentsCapped: false, verdicts: { safe: 0, warn: 0, danger: 0 },
      chains: { 1: 0, 10: 0, 56: 0, 97: 0, 137: 0, 480: 0, 999: 0, 3338: 0, 4663: 0, 5042: 0, 8453: 0, 42161: 0, 43114: 0, 99901: 0, solana: 0, starknet: 0, sui: 0, tron: 0, ton: 0, near: 0, stellar: 0 },
    })
    expect(body.degraded).toBe(false)
    expect(body.updatedAt).toBeTruthy()
  })

  it('uses CORS, the rate limit, a cached body, and GET only', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    const response = await handle(new Request('https://custos.test/stats', { headers: { Origin: 'https://custosprotocol.com' } }), env)
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('https://custosprotocol.com')
    expect(kv.ttl.get(STATS_LEASE_KEY)).toBe(COOLDOWN_INDEXING)
    expect(kv.ttl.get(STATS_BODY_KEY)).toBeUndefined()
    node.down = true
    expect((await stats(env)).degraded).toBe(false)
    expect((await handle(new Request('https://custos.test/stats', { method: 'POST' }), env)).status).toBe(404)
    const limited = testEnv(kv, { CHECK_LIMIT: { async limit() { return { success: false } } } })
    expect((await handle(new Request('https://custos.test/stats'), limited)).status).toBe(429)
  })

  it('reports an empty hub as zero without inventing a user', async () => {
    install(chain())
    const body = await stats(testEnv(new Kv()))
    expect(body.verified).toMatchObject({ count: 0, users: [], indexing: false })
  })

  it('scans in bounded chunks from the deploy block and resumes from the cursor', async () => {
    const kv = new Kv()
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    const body = await stats(env)
    expect(node.ranges).toHaveLength(MAX_LOG_CALLS)
    expect(node.ranges[0]).toEqual([HUB_56_DEPLOY_BLOCK, HUB_56_DEPLOY_BLOCK + DEFAULT_CHUNK - 1])
    expect(body.verified).toMatchObject({ count: 1, users: [], indexing: true })
    // About 350,000 blocks short of the head.
    expect(body.degraded).toBe(true)
    const saved = cursor(kv)
    expect(saved).toBe(HUB_56_DEPLOY_BLOCK + MAX_LOG_CALLS * DEFAULT_CHUNK - 1)
    node.ranges = []
    await again(env, kv)
    expect(node.ranges[0]?.[0]).toBe(saved - OVERLAP + 1)
  })

  it('halves the range when the node refuses it and remembers the size', async () => {
    const kv = new Kv()
    const wallet = { wallet: SECOND, block: HUB_56_DEPLOY_BLOCK + 900, tx: TEAZEL_TX }
    const node = chain({ head: HUB_56_DEPLOY_BLOCK + 1_000, events: [wallet], maxRange: 500 })
    install(node)
    const body = await stats(testEnv(kv))
    expect(node.ranges.slice(0, 2).map(([from, to]) => to - from + 1)).toEqual([986, 493])
    expect(body.degraded).toBe(false)
    expect(body.verified.users).toHaveLength(1)
    expect((JSON.parse(kv.store.get(STATS_STATE_KEY) ?? '{}') as { chunk: number }).chunk).toBe(493)
  })

  it('honours STATS_LOG_CHUNK and ignores a bad one', async () => {
    for (const [raw, size] of [['250', 250], ['nope', DEFAULT_CHUNK]] as const) {
      resetStats()
      const node = chain({ events: [{ ...first, block: HUB_56_DEPLOY_BLOCK + 4_000 }] })
      install(node)
      await stats(testEnv(new Kv(), { STATS_LOG_CHUNK: raw }))
      expect(node.ranges[0]).toEqual([HUB_56_DEPLOY_BLOCK, HUB_56_DEPLOY_BLOCK + size - 1])
    }
  })

  it('tells a range limit from a rate limit', () => {
    expect(rangeError(new RpcError('query exceeds max block range 1000', undefined, -32000))).toBe(true)
    expect(rangeError(new RpcError('limit exceeded', undefined, -32005))).toBe(true)
    expect(rangeError(new Error('rpc http 413'))).toBe(true)
    expect(rangeError(new RpcError('rate limit exceeded', undefined, -32005))).toBe(false)
    expect(rangeError(new RpcError('rate_limit exceeded', undefined, -32005))).toBe(false)
    expect(rangeError(new RpcError('generated response exceeds the limit', undefined, -32000))).toBe(true)
    expect(rangeError(new Error('rpc http 503'))).toBe(false)
  })

  it('skips the log scan when the hub count has not changed, and finds a new wallet once', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    await stats(env)
    node.ranges = []
    node.head += 500_000
    await again(env, kv)
    expect(node.ranges).toEqual([])
    expect(cursor(kv)).toBe(node.head - CONFIRMATIONS)
    node.events.push({ wallet: SECOND, block: node.head + 10, tx: '0x' + '2'.repeat(64) })
    node.head += 100
    for (let i = 0; i < 2; i++) {
      const body = await again(env, kv)
      expect(body.verified.users.map((user) => user.address)).toEqual([TEAZEL, SECOND])
      expect(body.verified.count).toBe(2)
    }
  })

  it('waits for confirmations, and drops an activation that a reorg removed', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 5, events: [first] })
    install(node)
    const env = testEnv(kv)
    expect((await stats(env)).verified).toMatchObject({ count: 0, users: [] })
    node.head = TEAZEL_BLOCK + 100
    expect((await again(env, kv)).verified.count).toBe(1)
    node.events = []
    node.unprotected.add(TEAZEL)
    const saved = JSON.parse(kv.store.get(STATS_STATE_KEY) ?? '{}') as { users: { readAt: number }[] }
    saved.users[0]!.readAt = 0
    kv.store.set(STATS_STATE_KEY, JSON.stringify(saved))
    node.head += 100
    expect((await again(env, kv)).verified).toMatchObject({ count: 0, users: [] })
  })

  it('goes back when a node missed a log that the hub counted', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const event: Event = { ...first, hidden: true }
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [event] })
    install(node)
    const env = testEnv(kv)
    expect((await stats(env)).verified).toMatchObject({ count: 1, users: [], indexing: true })
    event.hidden = false
    node.head += 1_000
    expect((await again(env, kv)).verified).toMatchObject({ count: 1, indexing: false })
    expect((await again(env, kv)).verified.users).toHaveLength(1)
  })

  it('keeps the last known list when the RPC fails, and the cursor does not move', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    const good = await stats(env)
    const saved = cursor(kv)
    node.down = true
    const body = await again(env, kv)
    expect(body.degraded).toBe(true)
    expect(body.verified.users).toEqual(good.verified.users)
    expect(body.verified.count).toBe(1)
    expect(body.updatedAt).toBe(good.updatedAt)
    expect(JSON.stringify(body)).not.toContain('upstream')
    expect(cursor(kv)).toBe(saved)
  })

  it('does not pass blocks that eth_getLogs could not read', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first], logsDown: true }))
    const body = await stats(testEnv(kv))
    expect(body).toMatchObject({ degraded: true, verified: { count: 1, users: [], indexing: true } })
    expect(cursor(kv)).toBe(TEAZEL_BLOCK - 500)
  })

  it('still scans when activatedCount is unreadable, and does not count the list instead', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first], countDown: true })
    install(node)
    const env = testEnv(kv)
    const body = await stats(env)
    expect(body.degraded).toBe(true)
    expect(body.verified).toMatchObject({ count: null, indexing: false })
    expect(body.verified.users).toHaveLength(1)
    // The contract answers 2 while the list has 1, then stops answering. The 2 stays.
    node.countDown = false
    node.events.push({ wallet: SECOND, block: TEAZEL_BLOCK + 900, tx: '0x' + '2'.repeat(64), hidden: true })
    expect((await again(env, kv)).verified.count).toBe(2)
    node.countDown = true
    const last = await again(env, kv)
    expect(last).toMatchObject({ degraded: true, verified: { count: 2 } })
    expect(last.verified.users).toHaveLength(1)
  })

  it('does not turn an unreadable count and an empty list into zero', async () => {
    install(chain({ countDown: true }))
    const body = await stats(testEnv(new Kv()))
    expect(body).toMatchObject({ degraded: true, verified: { count: null, users: [] } })
  })

  it('says null, not zero, when nothing is known', async () => {
    install(chain({ down: true }))
    const body = await stats(testEnv(new Kv()))
    expect(body.verified).toMatchObject({ count: null, users: [] })
    expect(body).toMatchObject({ degraded: true, updatedAt: null })
  })

  it('answers when KV is failing or unbound, and does not overwrite the saved cursor', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    kv.failGet = true
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first] }))
    for (const env of [testEnv(kv), testEnv(undefined)]) {
      resetStats()
      const body = await stats(env)
      expect(body).toMatchObject({ degraded: true, usage: null, verified: { count: 1, users: [] } })
    }
    expect(kv.store.get(STATS_STATE_KEY)).toBe(near)
  })

  it('is degraded when a wallet read fails, and tries that row again', async () => {
    for (const selector of [IS_PROTECTED, CHECK_COUNT]) {
      const kv = new Kv()
      kv.store.set(STATS_STATE_KEY, near)
      const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first], readsDown: [selector] })
      install(node)
      const env = testEnv(kv)
      const body = await again(env, kv)
      expect(body.degraded).toBe(true)
      expect(body.verified.users[0]).toMatchObject(selector === IS_PROTECTED ? { isProtected: null } : { checkCount: null })
      node.readsDown = []
      const next = await again(env, kv)
      expect(next.degraded).toBe(false)
      expect(next.verified.users[0]).toMatchObject({ isProtected: true, checkCount: 4 })
    }
  })
})

describe('/stats refresh cost', () => {
  it('shares one refresh between concurrent requests', async () => {
    const node = chain()
    install(node)
    const env = testEnv(new Kv())
    const bodies = await Promise.all(Array.from({ length: 20 }, () => stats(env)))
    expect(node.heads).toBe(1)
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1)
  })

  it('starts one replacement, not one per waiter, when the shared refresh never settles', async () => {
    vi.useFakeTimers()
    const kv = new Kv()
    const get = kv.get.bind(kv)
    let hang = true
    kv.get = (key) => (hang ? new Promise(() => {}) : get(key))
    const node = chain()
    install(node)
    const env = testEnv(kv)
    void statsBody(env)
    const waiters = Promise.all([statsBody(env), statsBody(env), statsBody(env)])
    hang = false
    await vi.advanceTimersByTimeAsync(12_000)
    expect(new Set(await waiters).size).toBe(1)
    expect(node.heads).toBe(1)
  })

  it('does not scan while another isolate holds the lease', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    const good = await stats(env)
    const fetches = node.fetches
    resetStats()
    expect(await stats(env)).toEqual(good)
    // The other isolate is still on the very first refresh: nothing is known, and nothing is made up.
    resetStats()
    const empty = new Kv()
    empty.store.set(STATS_LEASE_KEY, '1')
    expect(await stats(testEnv(empty))).toMatchObject({ degraded: true, verified: { count: null, users: [], indexing: true } })
    expect(empty.puts).toEqual([])
    expect(node.fetches).toBe(fetches)
  })

  it('writes the body and the state only when they changed', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    await stats(env)
    expect(kv.puts).toEqual(expect.arrayContaining([STATS_LEASE_KEY, STATS_STATE_KEY, STATS_BODY_KEY]))
    kv.puts = []
    node.head += 100
    await again(env, kv)
    expect(kv.puts).toEqual([STATS_LEASE_KEY])
    expect(kv.ttl.get(STATS_LEASE_KEY)).toBe(COOLDOWN)
    kv.puts = []
    node.events.push({ wallet: SECOND, block: node.head, tx: '0x' + '2'.repeat(64) })
    node.head += 100
    await again(env, kv)
    expect(kv.puts).toEqual([STATS_LEASE_KEY, STATS_STATE_KEY, STATS_BODY_KEY])
  })

  it('refreshes once per cooldown when every KV write fails', async () => {
    const kv = new Kv()
    kv.failPut = true
    const node = chain()
    install(node)
    const env = testEnv(kv)
    const good = await stats(env)
    for (let i = 0; i < 5; i++) expect(await stats(env)).toEqual(good)
    expect(node.heads).toBe(1)
    const now = Date.now()
    vi.spyOn(Date, 'now').mockReturnValue(now + COOLDOWN * 1_000 + 1_000)
    await stats(env)
    await stats(env)
    expect(node.heads).toBe(2)
  })

  it('makes at most 25 outbound fetches in one refresh', async () => {
    const kv = new Kv()
    const start = HUB_56_DEPLOY_BLOCK - 1
    const users = Array.from({ length: 8 }, (_, i) => ({ ...storedUser, address: '0x' + String(i + 1).repeat(40) }))
    kv.store.set(STATS_STATE_KEY, JSON.stringify({ cursor: start, matched: start, chunk: 10, count: 8, updatedAt: null, users }))
    const events = Array.from({ length: 9 }, (_, i) => ({ ...first, block: TEAZEL_BLOCK + i }))
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events })
    install(node)
    await stats(testEnv(kv))
    expect(node.ranges).toHaveLength(MAX_LOG_CALLS)
    expect(node.fetches).toBe(25)
  })

  it('uses STATS_LIMIT when it is bound and CHECK_LIMIT when it is not', async () => {
    install(chain())
    const request = () => new Request('https://custos.test/stats')
    const no = { async limit() { return { success: false } } }
    const yes = { async limit() { return { success: true } } }
    expect((await handle(request(), testEnv(new Kv(), { CHECK_LIMIT: no, STATS_LIMIT: yes }))).status).toBe(200)
    expect((await handle(request(), testEnv(new Kv(), { CHECK_LIMIT: yes, STATS_LIMIT: no }))).status).toBe(429)
    expect((await handle(request(), testEnv(new Kv(), { CHECK_LIMIT: no }))).status).toBe(429)
  })
})

describe('scheduled /stats refresh', () => {
  /** Runs the Worker's scheduled handler and waits for its background work, which must not reject. */
  async function tick(env: AppEnv): Promise<void> {
    const work: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } } as unknown as ExecutionContext
    worker.scheduled({} as ScheduledController, env as Env, ctx)
    expect(work).toHaveLength(1)
    await expect(work[0]).resolves.toBeUndefined()
  }
  const body = (kv: Kv) => JSON.parse(kv.store.get(STATS_BODY_KEY) ?? 'null') as StatsResponse | null

  it('writes the state, the body, and then the tick, and uses no rate limit or lease', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first] }))
    const limit = vi.fn(async () => ({ success: false }))
    await tick(testEnv(kv, { CHECK_LIMIT: { limit }, STATS_LIMIT: { limit } }))
    expect(limit).not.toHaveBeenCalled()
    expect(kv.puts.filter((key) => key.startsWith('stats:'))).toEqual([STATS_STATE_KEY, STATS_BODY_KEY, STATS_TICK_KEY])
    expect(kv.ttl.get(STATS_TICK_KEY)).toBe(TICK_TTL)
    expect(cursor(kv)).toBe(TEAZEL_BLOCK + 1_000 - CONFIRMATIONS)
    expect(body(kv)).toMatchObject({ degraded: false, verified: { count: 1, indexing: false, users: [{ address: TEAZEL }] } })
  })

  it('advances the backfill on every run, whatever the memory, lease, and tick say, within the scan budget', async () => {
    const kv = new Kv()
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    kv.store.set(STATS_LEASE_KEY, '1')
    let last = HUB_56_DEPLOY_BLOCK - 1
    for (let i = 0; i < 3; i++) {
      node.ranges = []
      await tick(env)
      expect(node.ranges).toHaveLength(MAX_LOG_CALLS)
      expect(cursor(kv)).toBeGreaterThan(last)
      last = cursor(kv)
      // Far behind, so degraded, and still fresh for requests.
      expect(await stats(env)).toMatchObject({ degraded: true, verified: { indexing: true } })
      expect(kv.store.has(STATS_TICK_KEY)).toBe(true)
    }
    expect(node.heads).toBe(3)
  })

  it('does not write an empty state or body when the state cannot be read', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    await tick(env)
    const saved = new Map(kv.store)
    // The second case also loses the body read, so there is no saved body to prefer.
    for (const keys of [[STATS_STATE_KEY], [STATS_STATE_KEY, STATS_BODY_KEY]]) {
      for (const run of [tick, again]) {
        resetStats()
        kv.store.delete(STATS_TICK_KEY)
        kv.failKeys = keys
        kv.puts = []
        await run(env, kv)
        expect(kv.puts.filter((key) => [STATS_STATE_KEY, STATS_BODY_KEY, STATS_TICK_KEY].includes(key))).toEqual([])
        expect(kv.store.get(STATS_STATE_KEY)).toBe(saved.get(STATS_STATE_KEY))
        expect(kv.store.get(STATS_BODY_KEY)).toBe(saved.get(STATS_BODY_KEY))
      }
    }
  })

  it('keeps the last known data when the RPC fails, and does not reject when KV is down or unbound', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    await tick(env)
    const good = body(kv)
    const saved = cursor(kv)
    node.down = true
    await tick(env)
    expect(body(kv)).toMatchObject({ degraded: true, updatedAt: good?.updatedAt, verified: { count: 1, users: good?.verified.users } })
    expect(cursor(kv)).toBe(saved)
    kv.failGet = kv.failPut = true
    await tick(env)
    await tick(testEnv(undefined))
  })

  it('logs an unexpected error without its detail, and the next run works', async () => {
    const kv = new Kv()
    install(chain())
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const env = testEnv(kv)
    await tick(Object.defineProperty({ ...env }, 'STATS_LOG_CHUNK', { get() { throw new Error('secret detail') } }))
    expect(log.mock.calls).toEqual([['{"error":"stats_refresh"}']])
    await tick(env)
    expect(body(kv)).toMatchObject({ verified: { count: 0 } })
  })

  it('writes only the tick when nothing changed, until the heartbeat', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    const env = testEnv(kv)
    vi.useFakeTimers({ toFake: ['Date'] })
    await tick(env)
    const writes: string[][] = []
    for (let i = 0; i < 3; i++) {
      vi.setSystemTime(Date.now() + 300_000)
      node.head += 100
      kv.puts = []
      await tick(env)
      writes.push(kv.puts.filter((key) => key.startsWith('stats:')))
    }
    expect(writes).toEqual([[STATS_TICK_KEY], [STATS_TICK_KEY], [STATS_STATE_KEY, STATS_BODY_KEY, STATS_TICK_KEY]])
  })

  it('does not write the tick when the body write failed', async () => {
    const kv = new Kv()
    install(chain())
    kv.failPut = true
    await tick(testEnv(kv))
    expect(kv.puts).toContain(STATS_BODY_KEY)
    expect(kv.puts).not.toContain(STATS_TICK_KEY)
  })

  it('serves a fresh body from KV without a refresh or a write', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    await tick(env)
    const fetches = node.fetches
    kv.puts = []
    for (let i = 0; i < 3; i++) {
      // A new isolate each time.
      resetStats()
      expect(await stats(env)).toEqual({ ...body(kv), agents: noAgents })
    }
    expect(node.fetches).toBe(fetches)
    expect(kv.puts).toEqual([])
  })

  it('refreshes on demand when the tick has expired or the body is missing', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    await tick(env)
    for (const key of [STATS_TICK_KEY, STATS_BODY_KEY]) {
      kv.store.set(STATS_TICK_KEY, '1')
      kv.store.delete(key)
      const heads = node.heads
      kv.puts = []
      await again(env, kv)
      expect(node.heads).toBe(heads + 1)
      expect(kv.puts).toContain(STATS_LEASE_KEY)
      // Only the cron says the body is kept fresh.
      expect(kv.puts).not.toContain(STATS_TICK_KEY)
      expect(body(kv)).not.toBeNull()
    }
  })

  it('does not overlap a refresh in the same isolate, and does not hold up requests', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    const inner = globalThis.fetch
    let running = 0
    let most = 0
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const head = String(init?.body).includes('eth_blockNumber')
      if (head) most = Math.max(most, ++running)
      await new Promise((resolve) => setTimeout(resolve, 5))
      try {
        return await inner(input, init)
      } finally {
        if (head) running -= 1
      }
    }
    await Promise.all([statsBody(env), tick(env)])
    expect(node.heads).toBe(2)
    expect(most).toBe(1)
    // During the next run a request gets the stored body at once.
    resetStats()
    const run = tick(env)
    await new Promise((resolve) => setTimeout(resolve, 1))
    expect(await stats(env)).toEqual({ ...body(kv), agents: noAgents })
    expect(node.heads).toBe(2)
    await run
    expect(node.heads).toBe(3)
  })
})

describe('/stats scan progress', () => {
  const saved = (kv: Kv) => JSON.parse(kv.store.get(STATS_STATE_KEY) ?? '{}') as { chunk: number; refused: number | null; cursor: number }

  it('halves the range after a timeout without progress, and gets through on a later refresh', async () => {
    const timeout = AbortSignal.timeout.bind(AbortSignal)
    vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => timeout(ms === SCAN_MS ? 30 : ms))
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 5_000, events: [{ ...first, block: TEAZEL_BLOCK + 4_000 }], logsHang: true })
    install(node)
    const env = testEnv(kv)
    const sizes: number[] = []
    for (let i = 0; i < 3; i++) {
      node.ranges = []
      expect((await again(env, kv)).degraded).toBe(true)
      // One call per refresh: no retry after the time is gone.
      expect(node.ranges).toHaveLength(1)
      sizes.push(node.ranges[0]![1] - node.ranges[0]![0] + 1)
    }
    expect(sizes).toEqual([2_000, 1_000, 500])
    expect(saved(kv).cursor).toBe(TEAZEL_BLOCK - 500)
    vi.restoreAllMocks()
    node.logsHang = false
    await again(env, kv)
    expect(saved(kv).cursor).toBeGreaterThan(TEAZEL_BLOCK - 500)
  })

  it('never goes below the smallest range', async () => {
    install(chain({ logsHang: true }))
    const options = { from: HUB_56_DEPLOY_BLOCK, to: HUB_56_DEPLOY_BLOCK + 500, chunk: MIN_CHUNK, maxCalls: 5 }
    const scan = await scanActivations('https://rpc56.test', options, AbortSignal.timeout(20))
    expect(scan).toMatchObject({ chunk: MIN_CHUNK, calls: 1, failed: true, cursor: HUB_56_DEPLOY_BLOCK - 1 })
  })

  it('moves forward with a range smaller than the full overlap', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first] })
    install(node)
    await stats(testEnv(kv, { STATS_LOG_CHUNK: '10' }))
    expect(node.ranges[0]![0]).toBe(TEAZEL_BLOCK - 500 - 5 + 1)
    expect(saved(kv).cursor).toBe(TEAZEL_BLOCK - 500 + MAX_LOG_CALLS * 10 - 5)
  })

  it('does not try a refused size again on the next refresh', async () => {
    const kv = new Kv()
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first], maxRange: 1_000 })
    install(node)
    const env = testEnv(kv)
    await stats(env)
    expect(saved(kv)).toMatchObject({ chunk: 1_000, refused: 2_000 })
    node.ranges = []
    await again(env, kv)
    expect(node.ranges.map(([from, to]) => to - from + 1)).toEqual(Array(MAX_LOG_CALLS).fill(1_000))
  })

  it('is degraded when the head moves away faster than the scan', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [{ ...first, block: TEAZEL_BLOCK + 900 }] })
    install(node)
    const env = testEnv(kv, { STATS_LOG_CHUNK: '10' })
    expect(await stats(env)).toMatchObject({ degraded: false, verified: { indexing: true } })
    node.head += 1_000
    expect(await again(env, kv)).toMatchObject({ degraded: true, verified: { indexing: true } })
    expect(await again(env, kv)).toMatchObject({ degraded: false, verified: { indexing: true } })
  })
})

describe('stored /stats entries', () => {
  const good = { ...JSON.parse(near) as Record<string, unknown>, users: [storedUser] }

  async function firstBlock(raw: string): Promise<number | undefined> {
    resetStats()
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, raw)
    const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first, first] })
    install(node)
    await stats(testEnv(kv))
    return node.ranges[0]?.[0]
  }

  it('starts again from an empty state when any field is corrupt', async () => {
    // Control: the valid entry is used, so the cases below fail for the field they change.
    expect(await firstBlock(JSON.stringify(good))).toBe(TEAZEL_BLOCK - 500 - OVERLAP + 1)
    const fields: Record<string, unknown> = {
      cursor: 'x', matched: -1, chunk: 0, refused: 'x', refusedAt: -1, lag: 1.5, count: '1', updatedAt: 'never', users: {},
    }
    const userFields: Record<string, unknown> = {
      address: 7, block: 'x', logIndex: null, txHash: '0x1', timestamp: 'x', checkCount: -1, handle: '<b>', isProtected: 'yes', handleAt: null, readAt: 'x',
    }
    const bad = [
      '{', 'null', '[]', '7', JSON.stringify({ ...good, users: [null] }),
      ...Object.entries(fields).map(([key, value]) => JSON.stringify({ ...good, [key]: value })),
      ...Object.entries(userFields).map(([key, value]) => JSON.stringify({ ...good, users: [{ ...storedUser, [key]: value }] })),
    ]
    for (const raw of bad) expect(await firstBlock(raw), raw).toBe(HUB_56_DEPLOY_BLOCK)
  })

  it('serves a body stored with the old goal field, without the goal or a rewrite', async () => {
    const kv = new Kv()
    const node = chain()
    install(node)
    const env = testEnv(kv)
    await stats(env)
    const old = JSON.parse(kv.store.get(STATS_BODY_KEY) ?? '{}') as StatsResponse
    kv.store.set(STATS_BODY_KEY, JSON.stringify({ ...old, verified: { ...old.verified, goal: 30 } }))
    kv.store.set(STATS_TICK_KEY, '1')
    kv.puts = []
    resetStats()
    expect(await stats(env)).toEqual({ ...old, agents: noAgents })
    expect(kv.puts).toEqual([])
    // The hub state never had a goal.
    expect(kv.store.get(STATS_STATE_KEY)).not.toContain('goal')
  })

  it('serves a body cached before chains 1, 42161 and 137, with those counts at zero', async () => {
    const kv = new Kv()
    install(chain())
    const env = testEnv(kv)
    await stats(env)
    const old = JSON.parse(kv.store.get(STATS_BODY_KEY) ?? '{}') as StatsResponse
    const legacy = { ...old, usage: { ...old.usage!, chains: { 56: 2, 97: 1, 8453: 4 } } }
    kv.store.set(STATS_BODY_KEY, JSON.stringify(legacy))
    kv.store.set(STATS_TICK_KEY, '1')
    kv.puts = []
    resetStats()
    const served = await stats(env)
    expect(served.usage?.chains).toEqual({ 1: 0, 10: 0, 56: 2, 97: 1, 137: 0, 480: 0, 999: 0, 3338: 0, 4663: 0, 5042: 0, 8453: 4, 42161: 0, 43114: 0, 99901: 0, solana: 0, starknet: 0, sui: 0, tron: 0, ton: 0, near: 0, stellar: 0 })
    expect(served.degraded).toBe(old.degraded)
  })

  it('does not serve a corrupt body', async () => {
    const kv = new Kv()
    install(chain())
    const env = testEnv(kv)
    const body = await stats(env)
    const bad = ['{', 'null', '{}', { ...body, usage: {} }, { ...body, verified: { ...body.verified, users: [null] } }]
    for (const item of bad) {
      resetStats()
      kv.store.set(STATS_BODY_KEY, typeof item === 'string' ? item : JSON.stringify(item))
      // The lease is held, so this answer comes from the stored state.
      expect(await stats(env)).toMatchObject({ degraded: true, verified: { count: 0, users: [] }, usage: { totalChecks: 0 } })
    }
  })
})

describe('.ai handles', () => {
  it('is null on an error, a bad body, or a throw, and the request still works', async () => {
    const failures = [
      () => new Response('', { status: 404 }),
      () => new Response('<html>'),
      () => Response.json({ handle: '<script>' }),
      () => { throw new Error('network') },
    ]
    for (const fail of failures) {
      const kv = new Kv()
      kv.store.set(STATS_STATE_KEY, near)
      const node = chain({ head: TEAZEL_BLOCK + 1_000, events: [first], handle: fail })
      install(node)
      const env = testEnv(kv)
      const body = await stats(env)
      expect(body.degraded).toBe(false)
      expect(body.verified.users[0]?.handle).toBeNull()
      await again(env, kv)
      expect(node.handleCalls).toBe(1)
    }
  })

  it('reads only a plain .ai name', () => {
    expect(handleFrom({ data: { handle: 'Teazel' } })).toBe('teazel.ai')
    expect(handleFrom({ data: [{ name: 'teazel.ai' }] })).toBe('teazel.ai')
    expect(handleFrom({ name: 'Some Display Name' })).toBeNull()
    expect(handleFrom({ name: 'teazel' })).toBeNull()
    expect(handleFrom({ handle: TEAZEL })).toBeNull()
    expect(handleFrom(null)).toBeNull()
  })
})

describe('check telemetry', () => {
  const tx = { chainId: 97, from: TEAZEL, to: SECOND, data: '0x', value: '0' }

  function post(path: string, body: unknown): Request {
    return new Request(`https://custos.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': '203.0.113.9' },
      body: JSON.stringify(body),
    })
  }

  it('counts /check and MCP custos_check through waitUntil, cached answers included', async () => {
    const kv = new Kv()
    install(chain())
    const env = testEnv(kv)
    const work: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } }
    const verdicts: string[] = []
    for (let i = 0; i < 2; i++) {
      const response = await handle(post('/check', tx), env, ctx)
      verdicts.push((await response.json() as { verdict: string }).verdict)
      await Promise.all(work)
    }
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: { ...tx, from: SECOND } } }
    expect((await handle(post('/mcp', call), env, ctx)).status).toBe(200)
    await handle(post('/check', { chainId: 11 }), env, ctx)
    await Promise.all(work)
    // Three checks, one flush of the client list for all of them, and one read of the activated list
    // for the audit trail. After that read, checks by wallets that are not activated add no work.
    expect(work).toHaveLength(5)
    expect(kv.puts.filter((key) => key === 'stats:clients')).toHaveLength(1)
    const usage = await readUsage(kv)
    expect(usage).toMatchObject({ totalChecks: 3, uniqueAgents: 2, chains: { 56: 0, 97: 3, 8453: 0 } })
    const { safe, warn, danger } = usage!.verdicts
    expect(safe + warn + danger).toBe(3)
    expect(new Set(verdicts).size).toBe(1)
  })

  it('stores no address, calldata, or IP', async () => {
    const kv = new Kv()
    await recordCheck(kv, { chainId: 56, from: TEAZEL }, 'danger')
    const dump = JSON.stringify([...kv.store]).toLowerCase()
    expect([...kv.store.keys()].every((key) => key.startsWith('stats:'))).toBe(true)
    expect(dump).not.toContain(TEAZEL.slice(2))
    expect(dump).not.toContain('203.0.113.9')
    expect(await readUsage(kv)).toMatchObject({ totalChecks: 1, verdicts: { safe: 0, warn: 0, danger: 1 }, chains: { 56: 1 } })
  })

  it('counts a wallet once in any case, and not the website example sender', async () => {
    const kv = new Kv()
    for (const from of [TEAZEL, TEAZEL.toUpperCase().replace('0X', '0x'), EXAMPLE_SENDER]) {
      await recordCheck(kv, { chainId: 56, from }, 'safe')
    }
    expect(await readUsage(kv)).toMatchObject({ totalChecks: 3, uniqueAgents: 1 })
  })

  it('stops a full shard and says the count is a floor', async () => {
    const kv = new Kv()
    const full = Array.from({ length: AGENT_SHARD_MAX }, (_, i) => String(i))
    for (const shard of '0123456789abcdef') kv.store.set(agentKey(shard), JSON.stringify(full))
    await recordCheck(kv, { chainId: 56, from: TEAZEL }, 'safe')
    expect(await readUsage(kv)).toMatchObject({ uniqueAgents: AGENT_SHARD_MAX * 16, uniqueAgentsCapped: true, totalChecks: 1 })
  })

  it('does not reset a counter it cannot read', async () => {
    const kv = new Kv()
    for (let shard = 0; shard < COUNTER_SHARDS; shard++) kv.store.set(counterKey(shard), 'broken')
    await recordCheck(kv, { chainId: 56, from: TEAZEL }, 'safe')
    expect(kv.store.get(counterKey(0))).toBe('broken')
    expect(await readUsage(kv)).toBeNull()
  })

  it('answers the check when KV is unbound, failing, or slow, or waitUntil throws', async () => {
    install(chain())
    const failing = new Kv()
    failing.failGet = true
    failing.failPut = true
    const slow = new Kv()
    const get = slow.get.bind(slow)
    slow.get = (key) => (key.startsWith('stats:') ? new Promise(() => {}) : get(key))
    const ctx = { waitUntil() {} }
    const broken = { waitUntil() { throw new Error('no context') } }
    for (const [kv, context] of [[undefined, ctx], [failing, ctx], [slow, ctx], [new Kv(), broken], [new Kv(), undefined]] as const) {
      const response = await handle(post('/check', tx), testEnv(kv), context)
      expect(response.status).toBe(200)
      expect(await response.json()).toHaveProperty('verdict')
    }
    await expect(recordCheck(failing, { chainId: 56, from: TEAZEL }, 'safe')).resolves.toBeUndefined()
  })
})

describe('API checks per wallet', () => {
  const NONE = { total: 0, safe: 0, warn: 0, danger: 0 }
  const activated = () => chain({ events: [{ wallet: TEAZEL, block: TEAZEL_BLOCK, tx: TEAZEL_TX }], head: TEAZEL_BLOCK + 100 })
  const seeded = () => {
    const kv = new Kv()
    const cursor = TEAZEL_BLOCK - 100
    kv.store.set(STATS_STATE_KEY, JSON.stringify({ cursor, matched: cursor, chunk: 2_000, count: null, updatedAt: null, users: [] }))
    return kv
  }
  const record = async (kv: Kv, from: string, ...verdicts: ('safe' | 'warn' | 'danger')[]) => {
    for (const verdict of verdicts) await recordCheck(kv, { chainId: 56, from }, verdict)
  }
  /** What every counter shard holds, by wallet hash. */
  const rows = (kv: Kv) => Array.from({ length: COUNTER_SHARDS }, (_, shard) => kv.store.get(counterKey(shard)))
    .flatMap((raw) => (raw === undefined ? [] : Object.keys(JSON.parse(raw).wallets ?? {})))

  it('shows an activated wallet its verdicts, and nothing about any other wallet', async () => {
    install(activated())
    const kv = seeded()
    await record(kv, TEAZEL, 'safe', 'safe', 'warn', 'danger')
    await record(kv, TEAZEL.toUpperCase().replace('0X', '0x'), 'danger')
    await record(kv, SECOND, 'warn', 'warn', 'warn')
    const body = await stats(testEnv(kv))
    expect(body.verified.users).toHaveLength(1)
    expect(body.verified.users[0]).toMatchObject({
      address: TEAZEL,
      checkCount: 4,
      apiChecks: { total: 5, safe: 2, warn: 1, danger: 2 },
    })
    expect(body.usage).toMatchObject({ totalChecks: 8, uniqueAgents: 2 })
    expect(Object.keys(body.usage!).sort()).toEqual(['chains', 'totalChecks', 'uniqueAgents', 'uniqueAgentsCapped', 'verdicts'])
    const served = JSON.stringify(body)
    expect(served).not.toContain(SECOND.slice(2))
    for (const hash of rows(kv)) expect(served).not.toContain(hash)
  })

  it('shows checks from before the activation once the wallet is listed', async () => {
    const kv = seeded()
    await record(kv, TEAZEL, 'safe', 'warn')
    install(chain({ head: TEAZEL_BLOCK - 50 }))
    expect((await stats(testEnv(kv))).verified.users).toEqual([])
    resetStats()
    kv.store.delete(STATS_LEASE_KEY)
    install(activated())
    expect((await stats(testEnv(kv))).verified.users[0]?.apiChecks).toEqual({ total: 2, safe: 1, warn: 1, danger: 0 })
  })

  it('gives zeros to a listed wallet with no counted check', async () => {
    install(activated())
    const kv = seeded()
    await record(kv, SECOND, 'safe')
    expect((await stats(testEnv(kv))).verified.users[0]?.apiChecks).toEqual(NONE)
  })

  it('counts the submitted from on /check and custos_check, and the same transaction again', async () => {
    install(activated())
    const kv = seeded()
    const work: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } }
    const env = testEnv(kv)
    // Nothing proves that TEAZEL sent any of these.
    const claimed = { chainId: 97, from: TEAZEL, to: SECOND, data: '0x', value: '0' }
    const call = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: claimed } }
    for (const [path, body] of [['/check', claimed], ['/check', claimed], ['/mcp', call]] as const) {
      const request = new Request(`https://custos.test${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      expect((await handle(request, env, ctx)).status).toBe(200)
      await Promise.all(work)
    }
    expect((await stats(env)).verified.users[0]?.apiChecks?.total).toBe(3)
  })

  it('keeps no row for the website example sender', async () => {
    const kv = new Kv()
    await record(kv, EXAMPLE_SENDER, 'danger')
    expect(rows(kv)).toEqual([])
    const checks = await readChecks(kv)
    expect(checks?.usage.totalChecks).toBe(1)
    expect(await checks!.forWallet(EXAMPLE_SENDER)).toEqual(NONE)
  })

  it('counts checks on chains 1, 42161 and 137, and reads a counter written before them as zero there', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const kv = new Kv()
    kv.store.set(counterKey(0), JSON.stringify({ total: 3, verdicts: { safe: 3, warn: 0, danger: 0 }, chains: { 56: 1, 97: 1, 8453: 1 } }))
    expect((await readUsage(kv))?.chains).toEqual({ 1: 0, 10: 0, 56: 1, 97: 1, 137: 0, 480: 0, 999: 0, 3338: 0, 4663: 0, 5042: 0, 8453: 1, 42161: 0, 43114: 0, 99901: 0, solana: 0, starknet: 0, sui: 0, tron: 0, ton: 0, near: 0, stellar: 0 })
    await recordCheck(kv, { chainId: 1, from: TEAZEL }, 'safe')
    await recordCheck(kv, { chainId: 42161, from: TEAZEL }, 'warn')
    await recordCheck(kv, { chainId: 137, from: TEAZEL }, 'danger')
    await recordCheck(kv, { chainId: 137, from: TEAZEL }, 'safe')
    const usage = await readUsage(kv)
    expect(usage?.totalChecks).toBe(7)
    expect(usage?.chains).toEqual({ 1: 1, 10: 0, 56: 1, 97: 1, 137: 2, 480: 0, 999: 0, 3338: 0, 4663: 0, 5042: 0, 8453: 1, 42161: 1, 43114: 0, 99901: 0, solana: 0, starknet: 0, sui: 0, tron: 0, ton: 0, near: 0, stellar: 0 })
    kv.store.set(counterKey(1), JSON.stringify({ total: 1, verdicts: { safe: 1, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0, 1: -1 } }))
    expect(await readUsage(kv)).toBeNull()
  })

  it('adds to a value written before per-wallet counts, without inventing history', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const kv = new Kv()
    const old = { total: 7, verdicts: { safe: 7, warn: 0, danger: 0 }, chains: { 56: 7, 97: 0, 8453: 0 } }
    kv.store.set(counterKey(0), JSON.stringify(old))
    await record(kv, TEAZEL, 'warn')
    const checks = await readChecks(kv)
    expect(checks?.usage.totalChecks).toBe(8)
    expect(await checks!.forWallet(TEAZEL)).toEqual({ total: 1, safe: 0, warn: 1, danger: 0 })
  })

  it('writes no extra key for the wallet count', async () => {
    const kv = new Kv()
    await record(kv, TEAZEL, 'safe')
    kv.puts = []
    await record(kv, TEAZEL, 'safe')
    expect(kv.puts).toHaveLength(1)
    expect(kv.puts[0]).toMatch(/^stats:checks:/)
  })

  it('takes no new wallet into a full shard and keeps counting the others', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const kv = new Kv()
    await record(kv, TEAZEL, 'safe')
    const value = JSON.parse(kv.store.get(counterKey(0))!)
    for (let i = 1; i < WALLET_SHARD_MAX; i++) value.wallets[`other${i}`] = [1, 0, 0]
    kv.store.set(counterKey(0), JSON.stringify(value))
    await record(kv, SECOND, 'safe')
    await record(kv, TEAZEL, 'danger')
    const checks = await readChecks(kv)
    expect(rows(kv)).toHaveLength(WALLET_SHARD_MAX)
    expect(checks?.usage.totalChecks).toBe(3)
    expect(await checks!.forWallet(SECOND)).toEqual(NONE)
    expect(await checks!.forWallet(TEAZEL)).toEqual({ total: 2, safe: 1, warn: 0, danger: 1 })
  })

  it.each([
    ['a failed read', (kv: Kv) => { kv.failKeys = [counterKey(0)] }],
    ['a corrupt value', (kv: Kv) => { kv.store.set(counterKey(0), 'broken') }],
    ['a corrupt wallet row', (kv: Kv) => {
      const value = JSON.parse(kv.store.get(counterKey(0))!)
      value.wallets.bad = [1, -1, 0]
      kv.store.set(counterKey(0), JSON.stringify(value))
    }],
  ])('neither overwrites counts nor reports zeros after %s', async (_, damage) => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    install(activated())
    const kv = seeded()
    await record(kv, TEAZEL, 'warn')
    damage(kv)
    const before = kv.store.get(counterKey(0))
    await record(kv, TEAZEL, 'safe')
    expect(kv.store.get(counterKey(0))).toBe(before)
    const body = await stats(testEnv(kv))
    expect(body).toMatchObject({ usage: null, degraded: true })
    expect(body.verified.users[0]).toMatchObject({ address: TEAZEL, apiChecks: null })
  })

  it('serves a stored body from before the field with null counts', async () => {
    install(activated())
    const kv = seeded()
    await stats(testEnv(kv))
    const saved = JSON.parse(kv.store.get(STATS_BODY_KEY)!)
    delete saved.verified.users[0].apiChecks
    kv.store.set(STATS_BODY_KEY, JSON.stringify(saved))
    kv.store.set(STATS_TICK_KEY, '1')
    resetStats()
    expect((await stats(testEnv(kv))).verified.users[0]).toMatchObject({ address: TEAZEL, apiChecks: null })
  })
})
