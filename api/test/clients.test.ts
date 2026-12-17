import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  CLIENT_HEADER,
  CLIENT_NAME_MAX,
  CLIENTS_KEY,
  FLUSH_JITTER,
  FLUSH_MIN_INTERVAL,
  flushClients,
  GENERIC_CLIENTS,
  MAX_CLIENTS,
  readClients,
  resetClients,
  sanitizeClient,
  trackClient,
  type StoredClients,
} from '../src/clients'
import worker, { handle } from '../src/index'
import { resetStats, STATS_BODY_KEY, STATS_STATE_KEY, type StatsResponse } from '../src/stats'
import { counterKey } from '../src/telemetry'
import type { AppEnv } from '../src/types'

const WALLET = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const IP = '203.0.113.9'
const START = Date.parse('2026-12-02T10:20:00.000Z')

class Kv {
  store = new Map<string, string>()
  puts: string[] = []
  gets: string[] = []
  failGet = false
  failPut = false
  async get(key: string) {
    this.gets.push(key)
    if (this.failGet) throw new Error('kv down')
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string) {
    this.puts.push(key)
    if (this.failPut) throw new Error('kv down')
    this.store.set(key, value)
  }
  async delete(key: string) { this.store.delete(key) }
  clientPuts() { return this.puts.filter((key) => key === CLIENTS_KEY).length }
  saved() { return JSON.parse(this.store.get(CLIENTS_KEY) ?? 'null') as StoredClients | null }
}

let work: Promise<unknown>[] = []
const ctx = { waitUntil: (promise: Promise<unknown>) => { work.push(promise) } }

function request(client?: string, headers: Record<string, string> = {}): Request {
  return new Request('https://custos.test/check', {
    method: 'POST',
    headers: { 'CF-Connecting-IP': IP, 'User-Agent': 'secret-agent/9', ...(client === undefined ? {} : { [CLIENT_HEADER]: client }), ...headers },
  })
}

function use(kv: Kv, client?: string): void {
  trackClient(ctx, kv, request(client), 'api', 'use')
}

async function settle(): Promise<void> {
  await Promise.all(work)
  work = []
}

const original = globalThis.fetch
beforeEach(() => {
  resetClients()
  resetStats()
  work = []
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(START)
  // Every chain and provider call fails. These tests do not need an answer from one.
  globalThis.fetch = async () => new Response('', { status: 503 })
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
  vi.useRealTimers()
})

describe('client names', () => {
  it('keeps a plain product name and drops the version', () => {
    const names: Record<string, string> = {
      'claude-desktop': 'claude-desktop', Cursor: 'cursor', ' OpenClaw ': 'openclaw', 'custosprotocol-mcp/1.4.0': 'custosprotocol-mcp',
      'cursor@0.42.1': 'cursor', 'cursor 1.2': 'cursor', 'agent-v1.2.3': 'agent', 'agent-1.2.3-beta.1': 'agent', 'a-1.2-3.4': 'a',
      'gpt-4': 'gpt-4', 'my_agent.ai': 'my_agent.ai',
    }
    for (const [raw, name] of Object.entries(names)) {
      expect(sanitizeClient(raw), raw).toBe(name)
      // A clean name does not change when it is sanitized again.
      expect(sanitizeClient(name), name).toBe(name)
    }
  })

  it('keeps legitimate names that resemble a secret', () => {
    const names = [
      'claude-desktop', 'cursor', 'openclaw', 'custosprotocol-mcp', 'vscode', 'mcp-remote', 'task-runner', '10xdev',
      'asia-agent', 'asia', 'akia-bot', 'desk-pk', 'disk_tool', 'foxox', `asia${'z'.repeat(15)}`, 'agent1234567890',
    ]
    for (const name of names) expect(sanitizeClient(name), name).toBe(name)
  })

  it('turns credential shapes into other', () => {
    const uuid = '123e4567-e89b-12d3-a456-426614174000'
    const prefixes = ['ghp_', 'gho_', 'github_pat_', 'sk-', 'sk_', 'pk-', 'pk_', 'xox', 'xoxb-', 'eyJ']
    const bad = [
      uuid, uuid.toUpperCase(), `a-${uuid}`,
      ...prefixes.flatMap((prefix) => ['', 'bot.', 'bot_', 'bot-'].map((before) => `${before}${prefix}abc`)),
      // Letters only, so that no other rule catches these.
      ...['AKIA', 'ASIA'].flatMap((prefix) => ['', 'bot.', 'bot_', 'bot-'].map((before) => `${before}${prefix}${'Z'.repeat(16)}`)),
      'ghijklmnopqrstu1', '1ghijklmnopqrstu', `bot-${'z'.repeat(20)}7`, 'agent12345678901',
      '0xb35d6f', 'bot-0xB35D6F', 'bot0xb35d6f2d',
    ]
    for (const raw of bad) expect(sanitizeClient(raw), raw).toBe('other')
  })

  it('turns anything else into other', () => {
    const bad = [
      undefined, null, 7, {}, '', '  ', '<b>x</b>', 'free text here', 'me@example.com', 'агент', '__proto__', '-x',
      'z'.repeat(CLIENT_NAME_MAX + 1), 'z'.repeat(5_000), WALLET, WALLET.slice(2), `bot-${WALLET.slice(0, 20)}`, IP, '2001:db8::1',
    ]
    for (const raw of bad) expect(sanitizeClient(raw), String(raw)).toBe('other')
    expect(sanitizeClient('z'.repeat(CLIENT_NAME_MAX))).toBe('z'.repeat(CLIENT_NAME_MAX))
  })
})

describe('client KV writes', () => {
  it('has an interval that allows at most 96 writes a day', () => {
    expect(86_400_000 / FLUSH_MIN_INTERVAL).toBeLessThanOrEqual(96)
  })

  it('makes one put for 1000 observations in an interval, and flushes the rest after it', async () => {
    const kv = new Kv()
    for (let i = 0; i < 1_000; i++) {
      use(kv, 'cursor')
      await settle()
      vi.setSystemTime(START + Math.floor((i * (FLUSH_MIN_INTERVAL - 1)) / 1_000))
    }
    expect(kv.clientPuts()).toBe(1)
    expect(kv.gets).toHaveLength(1)
    expect(kv.saved()?.clients[0]?.count).toBe(1)
    vi.setSystemTime(START + FLUSH_MIN_INTERVAL + FLUSH_JITTER)
    use(kv, 'cursor')
    await settle()
    expect(kv.clientPuts()).toBe(2)
    expect(kv.saved()?.clients).toEqual([
      { name: 'cursor', count: 1_001, connections: 0, firstSeen: '2026-12-02T10:00:00.000Z', lastSeen: '2026-12-02T10:00:00.000Z' },
    ])
  })

  it('holds back other isolates through the stored flushedAt', async () => {
    const kv = new Kv()
    use(kv, 'cursor')
    await settle()
    for (let isolate = 0; isolate < 50; isolate++) {
      resetClients()
      vi.setSystemTime(START + isolate * 1_000)
      use(kv, 'cursor')
      await settle()
    }
    expect(kv.clientPuts()).toBe(1)
    resetClients()
    vi.setSystemTime(START + FLUSH_MIN_INTERVAL - 1)
    use(kv, 'cursor')
    await settle()
    expect(kv.clientPuts()).toBe(1)
    resetClients()
    vi.setSystemTime(START + FLUSH_MIN_INTERVAL)
    use(kv, 'cursor')
    await settle()
    expect(kv.clientPuts()).toBe(2)
  })

  it('stays within the daily ceiling with steady traffic on many isolates that take turns', async () => {
    const kv = new Kv()
    for (let ms = 0; ms < 86_400_000; ms += 10_000) {
      vi.setSystemTime(START + ms)
      resetClients()
      use(kv, 'cursor')
      await settle()
    }
    expect(kv.clientPuts()).toBe(86_400_000 / FLUSH_MIN_INTERVAL)
  })

  it('starts one flush for concurrent observations, and none when nothing is pending', async () => {
    const kv = new Kv()
    await flushClients(kv)
    expect(kv.gets).toEqual([])
    for (let i = 0; i < 20; i++) use(kv, 'cursor')
    await settle()
    expect(kv.clientPuts()).toBe(1)
    vi.setSystemTime(START + 10 * FLUSH_MIN_INTERVAL)
    // The first observation started the flush, and its read let the other 19 in.
    expect(kv.saved()?.clients[0]?.count).toBe(20)
    await flushClients(kv)
    expect(kv.clientPuts()).toBe(1)
  })

  it('does not write over a value it cannot read', async () => {
    const down = new Kv()
    down.failGet = true
    use(down, 'cursor')
    await settle()
    expect(down.puts).toEqual([])
    const row = { name: 'cursor', count: 1, connections: 0, firstSeen: '2026-12-02T10:00:00.000Z', lastSeen: '2026-12-02T10:00:00.000Z' }
    const entry = { flushedAt: 0, capped: false, clients: [row] }
    const corrupt = [
      '{', 'null', '[]', { ...entry, flushedAt: 'x' }, { ...entry, flushedAt: Number.MAX_SAFE_INTEGER }, { ...entry, capped: 1 },
      { ...entry, clients: [row, row] }, { ...entry, clients: [{ ...row, name: WALLET }] }, { ...entry, clients: [{ ...row, count: -1 }] },
      { ...entry, clients: [{ ...row, lastSeen: 'never' }] }, { ...entry, clients: [null] },
    ].map((item) => (typeof item === 'string' ? item : JSON.stringify(item)))
    for (const raw of corrupt) {
      resetClients()
      const kv = new Kv()
      kv.store.set(CLIENTS_KEY, raw)
      use(kv, 'cursor')
      await settle()
      expect(kv.puts, raw).toEqual([])
      expect(await readClients(kv), raw).toBeNull()
    }
  })

  it('checks only the shape of a stored name', async () => {
    const row = { count: 1, connections: 0, firstSeen: '2026-12-02T10:00:00.000Z', lastSeen: '2026-12-02T10:00:00.000Z' }
    const read = async (name: string) => {
      const kv = new Kv()
      kv.store.set(CLIENTS_KEY, JSON.stringify({ flushedAt: 0, capped: false, clients: [{ ...row, name }] }))
      return readClients(kv)
    }
    // Stored before a rule that now refuses it. The rest of the list must stay readable.
    for (const name of ['sk-old', 'agent12345678901', 'z'.repeat(CLIENT_NAME_MAX)]) {
      expect((await read(name))?.clients[0]?.name, name).toBe(name)
    }
    for (const name of ['', '-x', 'Cursor', 'a b', '<b>', 'z'.repeat(CLIENT_NAME_MAX + 1)]) expect(await read(name), name).toBeNull()
  })

  it('waits for the interval after a failed write', async () => {
    const kv = new Kv()
    kv.failPut = true
    for (let i = 0; i < 10; i++) {
      use(kv, 'cursor')
      await settle()
    }
    expect(kv.clientPuts()).toBe(1)
  })

  it('caps distinct names in memory and in KV, and counts the rest as other', async () => {
    const kv = new Kv()
    for (let round = 0; round < 2; round++) {
      vi.setSystemTime(START + round * (FLUSH_MIN_INTERVAL + FLUSH_JITTER))
      for (let i = 0; i < MAX_CLIENTS + 10; i++) use(kv, `agent-${round}-${i}`)
      use(kv)
      await settle()
    }
    const saved = kv.saved()!
    const named = saved.clients.filter((row) => !GENERIC_CLIENTS.includes(row.name))
    expect(named).toHaveLength(MAX_CLIENTS)
    expect(saved.capped).toBe(true)
    // No use is lost to the cap.
    expect(saved.clients.reduce((sum, row) => sum + row.count, 0)).toBe(2 * (MAX_CLIENTS + 11))
    expect(await readClients(kv)).toEqual(saved)
  })
})

describe('client tracking on requests', () => {
  const tx = { chainId: 97, from: WALLET, to: '0x00000000000000000000000000000000000000bb', data: '0x', value: '0' }

  function testEnv(kv: Kv | undefined): AppEnv {
    return {
      CACHE: kv as Kv,
      CHECK_LIMIT: { async limit() { return { success: true } } },
      LLM_BASE_URL: 'https://api.openai.com/v1',
      LLM_MODEL: 'gpt-4o-mini',
      RPC_URL_56: 'https://rpc56.test',
      RPC_URL_97: 'https://rpc97.test',
    }
  }

  function post(path: string, body: unknown, headers: Record<string, string> = {}): Request {
    return new Request(`https://custos.test${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'CF-Connecting-IP': IP, 'User-Agent': 'secret-agent/9', ...headers },
      body: JSON.stringify(body),
    })
  }

  const rpc = (method: string, params: unknown) => ({ jsonrpc: '2.0', id: 1, method, params })
  const hello = (clientInfo?: unknown) => rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo })
  const activate = rpc('tools/call', { name: 'custos_activate', arguments: {} })

  /** Runs the requests in order, then flushes whatever the first one did not. */
  async function record(kv: Kv, requests: Request[]): Promise<Record<string, [number, number]>> {
    const env = testEnv(kv)
    for (const item of requests) {
      expect((await handle(item, env, ctx)).status).toBeLessThan(500)
      await settle()
    }
    vi.setSystemTime(Date.now() + FLUSH_MIN_INTERVAL + FLUSH_JITTER)
    await flushClients(kv)
    return Object.fromEntries((kv.saved()?.clients ?? []).map((row) => [row.name, [row.count, row.connections]]))
  }

  it('attributes only what the request shows', async () => {
    expect(await record(new Kv(), [
      post('/mcp', hello({ name: 'claude-desktop', version: '1.0.0' })),
      post('/mcp', hello()),
      // Stateless: nothing ties this call to the initialize above.
      post('/mcp', activate),
      post('/mcp', activate, { [CLIENT_HEADER]: 'Cursor/1.2.3' }),
      post('/check', tx),
      post('/check', tx, { [CLIENT_HEADER]: 'openclaw' }),
    ])).toEqual({
      'claude-desktop': [0, 1], mcp: [1, 1], cursor: [1, 0], api: [1, 0], openclaw: [1, 0],
    })
  })

  it('allows the header in the CORS preflight of /check and /mcp', async () => {
    for (const [path, origin] of [['/check', 'https://custosprotocol.com'], ['/mcp', 'https://claude.ai']] as const) {
      const response = await handle(new Request(`https://custos.test${path}`, {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'content-type, x-custos-client' },
      }), testEnv(new Kv()))
      expect(response.status, path).toBe(204)
      expect(response.headers.get('Access-Control-Allow-Origin'), path).toBe(origin)
      expect(response.headers.get('Access-Control-Allow-Headers')?.split(', '), path).toContain(CLIENT_HEADER)
    }
  })

  it('does not count failures, listings, or the website', async () => {
    expect(await record(new Kv(), [
      post('/mcp', rpc('tools/list', {})),
      post('/mcp', rpc('ping', {})),
      post('/mcp', rpc('initialize', { clientInfo: { name: 'cursor' } })),
      post('/mcp', rpc('tools/call', { name: 'nope' })),
      post('/mcp', rpc('tools/call', { name: 'custos_status', arguments: { address: 'bad' } })),
      post('/check', { chainId: 11 }),
      post('/check', tx, { Origin: 'https://custosprotocol.com' }),
    ])).toEqual({})
  })

  it('stores no address, IP, User-Agent, version, or free text', async () => {
    const kv = new Kv()
    await record(kv, [
      post('/check', tx, { [CLIENT_HEADER]: WALLET }),
      post('/mcp', hello({ name: `wallet ${WALLET}`, version: '7.7.7', title: 'Private title' })),
      post('/mcp', hello({ name: IP })),
      post('/mcp', rpc('tools/call', { name: 'custos_check', arguments: tx })),
    ])
    const raw = kv.store.get(CLIENTS_KEY)!.toLowerCase()
    for (const secret of [WALLET.slice(2), WALLET.slice(2, 12), IP, 'secret-agent', '7.7.7', 'private']) expect(raw).not.toContain(secret)
    expect(kv.saved()?.clients.map((row) => row.name).sort()).toEqual(['mcp', 'other'])
  })

  it('answers the same when KV is unbound or failing, or waitUntil throws', async () => {
    const failing = new Kv()
    failing.failGet = failing.failPut = true
    const broken = { waitUntil() { throw new Error('no context') } }
    for (const [kv, context] of [[undefined, ctx], [failing, ctx], [new Kv(), broken], [new Kv(), undefined]] as const) {
      resetClients()
      const response = await handle(post('/mcp', hello({ name: 'cursor' })), testEnv(kv), context)
      expect(await response.json()).toMatchObject({ result: { protocolVersion: '2025-06-18' } })
      const call = await handle(post('/mcp', activate), testEnv(kv), context)
      expect(await call.json()).toHaveProperty('result.structuredContent')
    }
  })

  async function stats(kv: Kv): Promise<StatsResponse> {
    resetStats()
    const response = await handle(new Request('https://custos.test/stats'), testEnv(kv))
    expect(response.status).toBe(200)
    return await response.json() as StatsResponse
  }

  it('shows the clients and the wallets in /stats, and only reads', async () => {
    const kv = new Kv()
    await record(kv, [
      post('/mcp', hello({ name: 'cursor' })),
      post('/check', tx, { [CLIENT_HEADER]: 'openclaw' }),
    ])
    const before = kv.clientPuts()
    const body = await stats(kv)
    expect(body.agents).toEqual({
      clients: [
        { name: 'openclaw', count: 1, connections: 0, lastSeen: '2026-12-02T10:00:00.000Z' },
        { name: 'cursor', count: 0, connections: 1, lastSeen: '2026-12-02T10:00:00.000Z' },
      ],
      clientsCapped: false,
      uniqueWallets: 1,
      uniqueWalletsCapped: false,
      updatedAt: new Date(kv.saved()!.flushedAt).toISOString(),
    })
    expect(body.verified).not.toHaveProperty('goal')
    expect(kv.clientPuts()).toBe(before)
  })

  it('is empty when the key is missing, and null when it cannot be read', async () => {
    expect((await stats(new Kv())).agents).toEqual({
      clients: [], clientsCapped: false, uniqueWallets: 0, uniqueWalletsCapped: false, updatedAt: null,
    })
    const corrupt = new Kv()
    corrupt.store.set(CLIENTS_KEY, 'broken')
    expect(await stats(corrupt)).toMatchObject({ agents: null, degraded: true, usage: { totalChecks: 0 } })
    // The wallets come from the check counters, which can fail on their own.
    const noUsage = new Kv()
    noUsage.store.set(counterKey(0), 'broken')
    expect(await stats(noUsage)).toMatchObject({ usage: null, agents: { clients: [], uniqueWallets: null, uniqueWalletsCapped: false } })
  })

  it('adds no write to the cron, even when the client list changed', async () => {
    const kv = new Kv()
    const tick = async () => {
      kv.puts = []
      worker.scheduled({} as ScheduledController, testEnv(kv) as unknown as Env, ctx as unknown as ExecutionContext)
      await settle()
      return [...kv.puts]
    }
    await tick()
    const quiet = await tick()
    use(kv, 'cursor')
    await settle()
    expect(kv.clientPuts()).toBe(1)
    expect(await tick()).toEqual(quiet)
    expect(quiet).not.toContain(CLIENTS_KEY)
    expect(quiet).not.toContain(STATS_BODY_KEY)
    expect(quiet).not.toContain(STATS_STATE_KEY)
    expect((await stats(kv)).agents?.clients).toHaveLength(1)
  })
})
