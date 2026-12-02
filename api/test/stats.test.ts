import { afterEach, describe, expect, it } from 'vitest'
import { handleFrom } from '../src/handles'
import {
  ACTIVATED_COUNT,
  ACTIVATED_TOPIC,
  CHECK_COUNT,
  HUB_56,
  HUB_56_DEPLOY_BLOCK,
  IS_PROTECTED,
  rangeError,
} from '../src/hub'
import { handle } from '../src/index'
import { RpcError } from '../src/rpc'
import { CONFIRMATIONS, DEFAULT_CHUNK, MAX_LOG_CALLS, OVERLAP, STATS_BODY_KEY, STATS_STATE_KEY, type StatsResponse } from '../src/stats'
import { AGENT_SHARD_MAX, agentKey, COUNTER_SHARDS, counterKey, EXAMPLE_SENDER, readUsage, recordCheck } from '../src/telemetry'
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
  failGet = false
  failPut = false
  async get(key: string) {
    if (this.failGet) throw new Error('kv down')
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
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
    unprotected: new Set(),
    handle: () => Response.json({ handle: 'teazel' }),
    ranges: [],
    handleCalls: 0,
    ...change,
  }
}

const original = globalThis.fetch
afterEach(() => { globalThis.fetch = original })

const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
const word = (value: number) => '0x' + value.toString(16).padStart(64, '0')
const hex = (value: number) => '0x' + value.toString(16)

function install(node: Chain): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://agentid.prd.space.id/v1/addresses/0x')) {
      node.handleCalls += 1
      return node.handle()
    }
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url !== 'https://rpc56.test' && url !== 'https://rpc97.test') throw new Error(`unexpected url ${url}`)
    if (node.down) return new Response('secret upstream detail', { status: 503 })
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: never[] }
    if (method === 'eth_chainId') return ok(url === 'https://rpc56.test' ? '0x38' : '0x61')
    if (method === 'eth_blockNumber') return ok(hex(node.head))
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
      if (call.data.startsWith(IS_PROTECTED)) return ok(word(node.unprotected.has(wallet) ? 0 : 1))
      if (call.data.startsWith(CHECK_COUNT)) return ok(word(4))
    }
    if (method === 'eth_getLogs') {
      const filter = params[0] as { address: string; topics: string[]; fromBlock: string; toBlock: string }
      expect(filter.address).toBe(HUB_56)
      expect(filter.topics).toEqual([ACTIVATED_TOPIC])
      const [from, to] = [Number(filter.fromBlock), Number(filter.toBlock)]
      node.ranges.push([from, to])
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

/** Drops the one-minute body so the next call reads the chain again. */
async function again(env: AppEnv, kv: Kv): Promise<StatsResponse> {
  kv.store.delete(STATS_BODY_KEY)
  return stats(env)
}

const cursor = (kv: Kv) => (JSON.parse(kv.store.get(STATS_STATE_KEY) ?? '{}') as { cursor: number }).cursor
const first = { wallet: TEAZEL, block: TEAZEL_BLOCK, tx: TEAZEL_TX }
/** A state whose cursor is just before the fixture, so one request reaches it. */
const near = JSON.stringify({ cursor: TEAZEL_BLOCK - 500, matched: TEAZEL_BLOCK - 500, chunk: 2_000, count: 0, updatedAt: null, users: [] })

describe('GET /stats', () => {
  it('returns the activation with its handle, block, time, and hub reads', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first] }))
    const body = await stats(testEnv(kv))
    expect(body.verified).toEqual({
      count: 1,
      goal: 30,
      users: [{ address: TEAZEL, handle: 'teazel.ai', block: TEAZEL_BLOCK, timestamp: TIME, txHash: TEAZEL_TX, isProtected: true, checkCount: 4 }],
      indexing: false,
    })
    expect(body.usage).toEqual({
      totalChecks: 0, uniqueAgents: 0, uniqueAgentsCapped: false, verdicts: { safe: 0, warn: 0, danger: 0 }, chains: { 56: 0, 97: 0, 8453: 0 },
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
    expect(kv.ttl.get(STATS_BODY_KEY)).toBe(60)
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
    expect(body.degraded).toBe(false)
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

  it('still scans when activatedCount is unreadable', async () => {
    const kv = new Kv()
    kv.store.set(STATS_STATE_KEY, near)
    install(chain({ head: TEAZEL_BLOCK + 1_000, events: [first], countDown: true }))
    const body = await stats(testEnv(kv))
    expect(body.degraded).toBe(true)
    expect(body.verified).toMatchObject({ count: 1, indexing: false })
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
      const body = await stats(env)
      expect(body).toMatchObject({ degraded: true, usage: null, verified: { count: 1, users: [] } })
    }
    expect(kv.store.get(STATS_STATE_KEY)).toBe(near)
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
    await handle(post('/check', { chainId: 1 }), env, ctx)
    await Promise.all(work)
    expect(work).toHaveLength(3)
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
