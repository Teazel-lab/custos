import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { getPlatformProxy } from 'wrangler'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sameHash } from '../src/billing/accounts'
import { billingEnabled, checksFor, FREE_MONTHLY_CHECKS, parseUsd, PAY_TO, USDC_BASE, usd } from '../src/billing/config'
import { METER_MS } from '../src/billing/meter'
import { REMINDER_BATCH, remindersScheduled, runReminders, type ReminderHook } from '../src/billing/reminders'
import { claimDeposit, closeDeposit, findDeposit, STALE_SETTLING_MS, type Account, type BillingDb, type BillingStatement, type Deposit } from '../src/billing/store'
import { encode } from '../src/billing/x402'
import worker, { handle } from '../src/index'
import type { AppEnv } from '../src/types'

/** Written out here on purpose, so a change to the constant fails a test. */
const WALLET = '0x46812349266F3D638871080CdF10e8502DC57d03'
const PAYER = '0x1111111111111111111111111111111111111111'
const OTHER = '0x2222222222222222222222222222222222222222'
const FACILITATOR = 'https://facilitator.test/x402'
const TX_HASH = '0x' + 'ab'.repeat(32)
const DAY = 86_400_000
const START = Date.UTC(2027, 0, 10, 12)

type Json = Record<string, any>
interface Call { path: string; body: Json; headers: Headers; redirect?: string }

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ BILLING_DB: D1Database }>>>
let db: BillingDb
let facilitator: { calls: Call[]; verify: () => Response | Promise<Response>; settle: () => Response | Promise<Response> }
let strayUrls: string[]
let nonces = 0
const originalFetch = globalThis.fetch

/** A real D1 (workerd, in memory), because the balance rules live in its SQL. The migration file is what production runs. */
beforeAll(async () => {
  proxy = await getPlatformProxy<{ BILLING_DB: D1Database }>({ configPath: 'test/fixtures/wrangler.billing.jsonc', persist: false })
  db = proxy.env.BILLING_DB
  const sql = readFileSync('migrations/0001_billing.sql', 'utf8').replace(/--.*$/gm, '')
  for (const statement of sql.split(';')) if (statement.trim()) await db.prepare(statement).run()
}, 60_000)

afterAll(async () => {
  await proxy.dispose()
})

beforeEach(async () => {
  await db.batch([db.prepare('DELETE FROM deposits'), db.prepare('DELETE FROM accounts')])
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  vi.spyOn(console, 'log').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  strayUrls = []
  let settled = 0
  facilitator = {
    calls: [],
    verify: () => Response.json({ isValid: true, payer: PAYER }),
    // Every transfer has its own hash, as on a chain.
    settle: () => Response.json({ success: true, transaction: '0x' + (++settled).toString(16).padStart(64, '0'), network: 'base', payer: PAYER }),
  }
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith(`${FACILITATOR}/`)) {
      const path = url.slice(FACILITATOR.length + 1)
      facilitator.calls.push({ path, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers), redirect: init?.redirect })
      return path === 'verify' ? facilitator.verify() : facilitator.settle()
    }
    if (url === 'https://rpc56.test/' || url === 'https://rpc1.test/') return rpc(url, init)
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url.startsWith('https://api.gopluslabs.io/')) return Response.json({ code: 1, result: {} })
    if (url.startsWith('https://api.honeypot.is/')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    strayUrls.push(url)
    throw new Error(`unexpected url ${url}`)
  }
})

afterEach(() => {
  globalThis.fetch = originalFetch
  vi.useRealTimers()
  vi.restoreAllMocks()
  // No test may reach a live service.
  expect(strayUrls).toEqual([])
})

function rpc(url: string, init?: RequestInit): Response {
  const { method, id } = JSON.parse(String(init?.body)) as { method: string; id: number }
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
  if (method === 'eth_chainId') return ok(url.includes('rpc56') ? '0x38' : '0x1')
  if (method === 'eth_getCode') return ok('0x')
  if (method === 'eth_estimateGas') return ok('0x5208')
  if (method === 'eth_simulateV1') return ok([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
  if (method === 'eth_call') return ok('0x' + '0'.repeat(64 * 5))
  return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'not mocked' } })
}

class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}

function env(extra: Partial<AppEnv> = {}): AppEnv {
  return {
    CACHE: new Kv(),
    CHECK_LIMIT: { limit: async () => ({ success: true }) },
    LLM_BASE_URL: 'https://llm.test',
    LLM_MODEL: 'x',
    RPC_URL_56: 'https://rpc56.test/',
    RPC_URL_1: 'https://rpc1.test/',
    BILLING_ENABLED: 'true',
    BILLING_DB: db,
    X402_FACILITATOR_URL: FACILITATOR,
    ...extra,
  }
}

const off = (extra: Partial<AppEnv> = {}) => env({ BILLING_ENABLED: undefined, ...extra })

interface Sent { status: number; body: Json; headers: Headers }

async function send(method: string, path: string, options: { key?: string; auth?: string; body?: unknown; headers?: Record<string, string>; env?: AppEnv; pending?: Promise<unknown>[] } = {}): Promise<Sent> {
  // A caller that passes its own list waits for the background work itself.
  const pending = options.pending ?? []
  const authorization = options.auth ?? (options.key ? `Bearer ${options.key}` : undefined)
  const response = await handle(
    new Request(`https://custos.test${path}`, {
      method,
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}), ...options.headers },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
    }),
    options.env ?? env(),
    { waitUntil: (work) => void pending.push(work) },
  )
  if (!options.pending) await Promise.all(pending)
  return { status: response.status, body: await response.json() as Json, headers: response.headers }
}

const TX = { chainId: 56, from: PAYER, to: OTHER, data: '0x', value: '1' }
const SIGNATURE = { chainId: 1, from: PAYER, method: 'personal_sign', message: 'Hello from a test' }
type Options = Parameters<typeof send>[2]
const check = (key?: string, options: Options = {}) => send('POST', '/check', { key, body: TX, ...options })
const checkSignature = (key?: string, options: Options = {}) => send('POST', '/check-signature', { key, body: SIGNATURE, ...options })
const balance = async (key: string) => (await send('GET', '/v1/account', { key })).body

/** Both REST routes and both hosted tools that cost a check, behind one shape. `billing` is what the caller sees. */
const METERED: [string, (key?: string, options?: Options) => Promise<{ ok: boolean; message: string; billing?: Json; result: Json }>][] = [
  ['POST /check', async (key, options) => rest(await check(key, options))],
  ['POST /check-signature', async (key, options) => rest(await checkSignature(key, options))],
  ['hosted custos_check', (key, options) => tool('custos_check', TX, key, options)],
  ['hosted custos_check_signature', (key, options) => tool('custos_check_signature', SIGNATURE, key, options)],
]
const rest = ({ status, body }: Sent) => ({ ok: status === 200, message: body.error ?? '', billing: body.billing, result: body })

async function rpcCall(method: string, params: Json, key?: string, options: Options = {}): Promise<Json> {
  return (await send('POST', '/mcp', { key, ...options, body: { jsonrpc: '2.0', id: 1, method, params }, headers: { accept: 'application/json' } })).body
}

async function tool(name: string, args: Json, key?: string, options: Options = {}) {
  const { result, error } = await rpcCall('tools/call', { name, arguments: args }, key, options)
  if (error) return { ok: false, message: error.message as string, result: {} as Json }
  const ok = result.isError !== true
  return { ok, message: ok ? '' : result.content[0].text as string, billing: result.structuredContent?.billing as Json | undefined, result: (result.structuredContent ?? {}) as Json }
}

async function newAccount(): Promise<{ id: string; key: string }> {
  const { status, body } = await send('POST', '/v1/accounts')
  expect(status).toBe(201)
  return { id: body.accountId, key: body.apiKey }
}

const row = async (id: string) => (await db.prepare('SELECT * FROM accounts WHERE id = ?1').bind(id).run<Account>()).results[0]!
const deposits = async () => (await db.prepare('SELECT * FROM deposits').run<Deposit>()).results
const set = (id: string, sql: string) => db.prepare(`UPDATE accounts SET ${sql} WHERE id = ?1`).bind(id).run()
const useFree = (id: string) => set(id, `free_month = '${new Date().toISOString().slice(0, 7)}', free_used = ${FREE_MONTHLY_CHECKS}`)

interface Pay { from?: string; to?: string; value?: string; nonce?: string; validAfter?: string; validBefore?: string }
function authorization(pay: Pay) {
  return {
    signature: '0x' + '11'.repeat(65),
    authorization: {
      from: PAYER,
      to: WALLET,
      value: '1000000',
      validAfter: '0',
      validBefore: String(Math.floor(Date.now() / 1000) + 120),
      nonce: '0x' + (++nonces).toString(16).padStart(64, '0'),
      ...pay,
    },
  }
}
const v1 = (pay: Pay = {}, top: Json = {}) => ({ 'X-PAYMENT': encode({ x402Version: 1, scheme: 'exact', network: 'base', payload: authorization(pay), ...top }) })
function v2(pay: Pay = {}, accepted: Json = {}) {
  const payload = authorization(pay)
  return { 'PAYMENT-SIGNATURE': encode({ x402Version: 2, payload, accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, payTo: WALLET, amount: payload.authorization.value, ...accepted } }) }
}
const pay = (key: string, headers: Record<string, string>, options: Options = {}) => send('POST', '/v1/deposit', { key, headers, ...options })
const paths = () => facilitator.calls.map((call) => call.path)

/** A D1 that throws for the statements `broken` picks. */
function flaky(broken: (sql: string) => boolean): BillingDb {
  return {
    prepare(sql) {
      if (broken(sql)) throw new Error('D1_ERROR: internal detail')
      return db.prepare(sql)
    },
    batch: (statements) => db.batch(statements),
  }
}
const down = () => flaky(() => true)

/** A D1 whose statements that `held` picks answer only after `gate`. Nothing is lost: they run late, as a slow D1 would. */
function slow(held: (sql: string) => boolean, gate: Promise<unknown>): BillingDb {
  const wrap = (statement: BillingStatement): BillingStatement => ({
    bind: (...values) => wrap(statement.bind(...values)),
    run: async <T>() => { await gate; return statement.run<T>() },
  })
  return { prepare: (sql) => (held(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)), batch: (statements) => db.batch(statements) }
}

/** The real D1, with `meanwhile` run to its end just before call number `at`. `count` says how many calls there were. */
function interrupted(at: number, meanwhile: () => Promise<void>): { store: BillingDb; count: () => number } {
  const real = new WeakMap<BillingStatement, BillingStatement>()
  let calls = 0
  const next = async () => { if (++calls === at) await meanwhile() }
  const wrap = (statement: BillingStatement): BillingStatement => {
    const wrapped: BillingStatement = {
      bind: (...values) => wrap(statement.bind(...values)),
      run: async <T>() => { await next(); return statement.run<T>() },
    }
    real.set(wrapped, statement)
    return wrapped
  }
  return {
    store: { prepare: (sql) => wrap(db.prepare(sql)), batch: async <T>(statements: BillingStatement[]) => { await next(); return db.batch<T>(statements.map((item) => real.get(item)!)) } },
    count: () => calls,
  }
}

/** A promise that is settled from outside, for tests that need one request to wait for another. */
function gate<T = void>() {
  let open!: (value: T) => void
  const promise = new Promise<T>((resolve) => { open = resolve })
  return { promise, open }
}

describe('billing constants and config', () => {
  it('pays only the confirmed wallet, everywhere it is written', () => {
    expect(PAY_TO).toBe(WALLET)
    expect(PAY_TO).toHaveLength(42)
    // Every address that starts like the wallet must be the wallet, so a typo in code, tests or docs fails here.
    const files = ['../README.md', '../mcp/README.md', '../skill/custos/SKILL.md', 'wrangler.jsonc',
      ...['src', 'test', 'migrations', '../mcp/src', '../mcp/test', '../skill', '../web/src', '../web/public', '../docs'].flatMap(walk)]
    const found = files.flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/0x(?:4681[0-9a-z]+|[0-9a-z]+57d03)\b/gi)].map(([address]) => ({ file, address })))
    for (const { file, address } of found) expect(address, file).toBe(WALLET)
    for (const file of ['src/billing/config.ts', '../mcp/src/billing.ts', '../README.md', '../mcp/README.md', '../skill/custos/SKILL.md']) {
      expect(found.map((item) => item.file)).toContain(file)
    }
  })

  it('is off unless the flag says true or 1', () => {
    for (const value of [undefined, '', 'false', '0', 'no', 'TRUE ', 'off']) expect(billingEnabled(off({ BILLING_ENABLED: value }))).toBe(false)
    for (const value of ['true', '1']) expect(billingEnabled(off({ BILLING_ENABLED: value }))).toBe(true)
  })

  it('counts money in integers: $1 is 200 checks at $0.005', () => {
    expect(checksFor(1_000_000)).toBe(200)
    expect(checksFor(5_000)).toBe(1)
    expect(checksFor(4_999)).toBe(0)
    expect(parseUsd('1')).toBe(1_000_000)
    expect(parseUsd('0.1')! + parseUsd('0.2')!).toBe(parseUsd('0.3'))
    expect(parseUsd(2.5)).toBe(2_500_000)
    for (const bad of ['', '-1', '1e3', ' 1', '1.', '.5', '1.0000001', '12345678', null, NaN, Infinity, {}]) expect(parseUsd(bad)).toBeNull()
    expect([0, 5_000, 1_000_000, 1_500_000, 1_234_567].map(usd)).toEqual(['0.00', '0.005', '1.00', '1.50', '1.234567'])
  })

  it('leaves wrangler.jsonc deployable: no D1 binding without a database, and the flag unset', () => {
    const raw = readFileSync('wrangler.jsonc', 'utf8')
    const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '')) as Json
    expect(config.d1_databases).toBeUndefined()
    expect(raw).not.toContain('REPLACE_WITH')
    expect(Object.keys(config.vars)).toEqual(['LLM_BASE_URL', 'LLM_MODEL'])
    const ids = config.ratelimits.map((item: Json) => item.namespace_id)
    expect(new Set(ids).size).toBe(ids.length)
    // The commented block must still be valid once the comment marks are removed.
    const block = /^ {2}\/\/ ("d1_databases": \[[\s\S]*?^ {2}\/\/ \]),$/m.exec(raw)?.[1]
    const parsed = JSON.parse(`{${block?.replace(/^ {2}\/\/ ?/gm, '')}}`) as Json
    expect(parsed.d1_databases[0]).toMatchObject({ binding: 'BILLING_DB', migrations_dir: 'migrations' })
  })
})

function walk(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : walk(join(folder, entry.name))
    return /\.(?:ts|tsx|mjs|js|md|txt|sql|jsonc|json|html)$/.test(entry.name) ? [join(folder, entry.name)] : []
  })
}

describe('billing off', () => {
  it.each(METERED)('%s stays free, keyless and unmetered, whatever the header, and never touches D1', async (_name, run) => {
    const plain = await run(undefined, { env: off({ BILLING_DB: undefined }) })
    expect(plain.ok).toBe(true)
    expect(plain.result).not.toHaveProperty('billing')
    for (const auth of ['Bearer nonsense', 'Basic abc', `Bearer custos_${'a'.repeat(24)}_${'b'.repeat(64)}`]) {
      expect((await run(undefined, { auth, env: off({ BILLING_DB: down() }) })).result).toEqual(plain.result)
    }
    const { key, id } = await newAccount()
    for (let i = 0; i < 27; i += 1) expect((await run(key, { env: off() })).ok).toBe(true)
    expect(await row(id)).toMatchObject({ free_used: 0, last_check_at: null })
  })

  it('has no account, balance or deposit route', async () => {
    for (const [method, path] of [['POST', '/v1/accounts'], ['GET', '/v1/account'], ['GET', '/v1/balance'], ['POST', '/v1/deposit']] as const) {
      const { status, body } = await send(method, path, { env: off() })
      expect({ status, body }).toEqual({ status: 404, body: { error: 'Not found.' } })
    }
    expect(facilitator.calls).toEqual([])
  })

  it('lists the hosted tools without the billing ones, and refuses those by name', async () => {
    const { result } = await rpcCall('tools/list', {}, undefined, { env: off() })
    expect(JSON.stringify(result)).not.toContain('billing')
    expect(result.tools.map((item: Json) => item.name)).not.toContain('custos_balance')
    for (const name of ['custos_balance', 'custos_deposit']) expect((await tool(name, {}, undefined, { env: off() })).message).toBe('Unknown tool.')
  })

  it('adds no work to the cron run', () => {
    const work: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => void work.push(promise.catch(() => {})) } as unknown as ExecutionContext
    worker.scheduled({ scheduledTime: START } as ScheduledController, off({ CACHE: undefined as never, BILLING_DB: down() }) as unknown as Env, ctx)
    expect(work).toHaveLength(1)
  })
})

describe('accounts', () => {
  it('shows the API key once and stores only its SHA-256', async () => {
    const { status, body, headers } = await send('POST', '/v1/accounts')
    expect(status).toBe(201)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toMatchObject({ freeMonthlyLimit: 25, pricePerCheckUsd: '0.005', minimumDepositUsd: '1.00' })
    expect(body.apiKey).toMatch(/^custos_[0-9a-f]{24}_[0-9a-f]{64}$/)
    const stored = await row(body.accountId)
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body.apiKey))
    expect(stored.key_hash).toBe([...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join(''))
    expect(JSON.stringify(stored)).not.toContain(body.apiKey.slice(-64))
    const read = await send('GET', '/v1/account', { key: body.apiKey })
    expect(JSON.stringify(read.body)).not.toContain('custos_')
    expect(JSON.stringify(read.body)).not.toContain(stored.key_hash)
    expect(JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.error).mock.calls])).not.toContain(body.apiKey)
  })

  it('compares hashes over their whole length', () => {
    expect(sameHash('abcd', 'abcd')).toBe(true)
    for (const other of ['abce', 'bbcd', 'abc', 'abcde', '']) expect(sameHash('abcd', other)).toBe(false)
  })

  it('refuses a wrong, unknown or malformed key with 401', async () => {
    const { key } = await newAccount()
    const wrong = key.slice(0, -1) + (key.endsWith('0') ? '1' : '0')
    const unknown = `custos_${'0'.repeat(24)}_${'0'.repeat(64)}`
    for (const auth of [`Bearer ${wrong}`, `Bearer ${unknown}`, `Bearer ${key}x`, 'Bearer', `Basic ${key}`, key]) {
      const { status, body } = await send('GET', '/v1/account', { auth })
      expect({ status, code: body.code }).toEqual({ status: 401, code: 'invalid_api_key' })
    }
    const none = await send('GET', '/v1/account')
    expect({ status: none.status, code: none.body.code }).toEqual({ status: 401, code: 'api_key_required' })
  })

  it('refuses wallet keys, unknown fields and bodies that are not objects', async () => {
    const secret = await send('POST', '/v1/accounts', { body: { privateKey: '0x' + '9'.repeat(64) } })
    expect(secret.status).toBe(400)
    expect(secret.body.error).toContain('private keys')
    expect(secret.body.error).not.toContain('999')
    for (const body of [{ email: 'a@b.c' }, [], 'x']) expect((await send('POST', '/v1/accounts', { body })).status).toBe(400)
    expect((await db.prepare('SELECT id FROM accounts').run()).results).toEqual([])
  })

  it('limits account creation and deposits with ACCOUNT_LIMIT, or with CHECK_LIMIT when it is missing', async () => {
    const no = { limit: async () => ({ success: false }) }
    for (const limited of [env({ ACCOUNT_LIMIT: no }), env({ CHECK_LIMIT: no })]) {
      expect((await send('POST', '/v1/accounts', { env: limited })).status).toBe(429)
      expect((await send('POST', '/v1/deposit', { env: limited })).status).toBe(429)
    }
  })

  it('answers 503 without detail when D1 is missing or failing', async () => {
    for (const broken of [env({ BILLING_DB: undefined }), env({ BILLING_DB: down() })]) {
      const { status, body } = await send('POST', '/v1/accounts', { env: broken })
      expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
      expect(JSON.stringify(body)).not.toContain('D1_ERROR')
    }
  })

  it('shows a new balance on both paths', async () => {
    const { id, key } = await newAccount()
    const expected = {
      accountId: id, freeMonthlyRemaining: 25, freeMonthlyLimit: 25, freeResetsAt: '2027-02-01T00:00:00.000Z', prepaidChecks: 0, prepaidUsd: '0.00',
      totalChecksRemaining: 25, pricePerCheckUsd: '0.005', lastCheckAt: null, lastReminderAt: null,
    }
    expect((await send('GET', '/v1/account', { key })).body).toEqual(expected)
    expect((await send('GET', '/v1/balance', { key })).body).toEqual(expected)
  })
})

describe.each(METERED)('metering %s', (_name, run) => {
  it('changes nothing but the billing field', async () => {
    const free = await run(undefined, { env: off() })
    const { key } = await newAccount()
    const { billing, ...rest } = (await run(key)).result
    expect(rest).toEqual(free.result)
    expect(billing).toEqual({ source: 'free', freeMonthlyRemaining: 24, prepaidChecks: 0, totalChecksRemaining: 24 })
  })

  it('takes 25 free checks, then prepaid ones, then refuses with the way to deposit', async () => {
    const { id, key } = await newAccount()
    await set(id, 'prepaid_micros = 10000')
    const seen: Json[] = []
    for (let i = 0; i < 27; i += 1) seen.push((await run(key)).billing!)
    expect(seen.map((item) => item.source)).toEqual([...Array(25).fill('free'), 'prepaid', 'prepaid'])
    expect(seen[24]).toMatchObject({ freeMonthlyRemaining: 0, prepaidChecks: 2, totalChecksRemaining: 2 })
    expect(seen[26]).toMatchObject({ prepaidChecks: 0, totalChecksRemaining: 0 })
    const refused = await run(key)
    expect(refused.ok).toBe(false)
    expect(refused.message).toBe('No checks left, so this request is unchecked. Do not sign it. Deposit at least $1 (200 checks) with POST https://api.custosprotocol.com/v1/deposit, or wait for 25 free checks on 2027-02-01.')
    expect(await row(id)).toMatchObject({ free_used: 25, prepaid_micros: 0 })
  })

  it('never spends more than there is when requests race', async () => {
    const { id, key } = await newAccount()
    await set(id, 'free_month = \'2027-01\', free_used = 20, prepaid_micros = 15000')
    const results = await Promise.all(Array.from({ length: 16 }, () => run(key)))
    expect(results.filter((item) => item.ok)).toHaveLength(8)
    expect(results.filter((item) => item.billing?.source === 'prepaid')).toHaveLength(3)
    expect(await row(id)).toMatchObject({ free_used: 25, prepaid_micros: 0 })
  })

  it('refuses a request without a key, or with a bad one, and says it is unchecked', async () => {
    for (const refused of [await run(), await run(undefined, { auth: 'Bearer nope' })]) {
      expect(refused.ok).toBe(false)
      expect(refused.message).toContain('This request is unchecked. Do not sign it.')
    }
  })

  it('answers without a key when BILLING_ALLOW_KEYLESS is on, unmetered, but still refuses a bad key', async () => {
    const allowed = env({ BILLING_ALLOW_KEYLESS: 'true' })
    const open = await run(undefined, { env: allowed })
    expect(open.ok).toBe(true)
    expect(open.result).not.toHaveProperty('billing')
    expect((await run(undefined, { env: allowed, auth: 'Bearer nope' })).ok).toBe(false)
    const { key } = await newAccount()
    expect((await run(key, { env: allowed })).billing?.source).toBe('free')
  })

  it('still answers, uncharged, when D1 is down: billing must not take the check with it', async () => {
    const { key } = await newAccount()
    for (const broken of [env({ BILLING_DB: undefined }), env({ BILLING_DB: down() })]) {
      expect(await run(key, { env: broken })).toMatchObject({ ok: true, billing: { source: 'unmetered' } })
    }
    expect((await run(undefined, { env: env({ BILLING_DB: down() }) })).ok).toBe(false)
  })
})

describe('a billing database that does not answer in time', () => {
  it('still answers every metered route and tool, uncharged, when D1 hangs', async () => {
    const { id, key } = await newAccount()
    const never = env({ BILLING_DB: slow(() => true, new Promise(() => {})) })
    const started = performance.now()
    const results = await Promise.all(METERED.map(([, run]) => run(key, { env: never, pending: [] })))
    expect(performance.now() - started).toBeLessThan(METER_MS + 2_000)
    for (const result of results) expect(result).toMatchObject({ ok: true, billing: { source: 'unmetered' } })
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('meter_unavailable')
    expect((await row(id)).free_used).toBe(0)
    // A key that is not well formed never gets as far as D1.
    expect((await check(undefined, { env: never, auth: 'Bearer nope', pending: [] })).status).toBe(401)
  }, 15_000)

  it('charges nothing when the account is read too late', async () => {
    const { id, key } = await newAccount()
    const before = await row(id)
    const read = gate()
    const pending: Promise<unknown>[] = []
    const late = env({ BILLING_DB: slow((sql) => sql.startsWith('SELECT * FROM accounts'), read.promise) })
    expect((await check(key, { env: late, pending })).body.billing).toEqual({ source: 'unmetered' })
    read.open()
    await Promise.all(pending)
    expect(await row(id)).toEqual(before)
  }, 15_000)

  it('gives back a charge, and a reminder, that land after the timeout', async () => {
    const { id, key } = await newAccount()
    await useFree(id)
    await set(id, `prepaid_micros = 1000000, remind_after = ${START - 1}`)
    const before = await row(id)
    const write = gate()
    const pending: Promise<unknown>[] = []
    const late = env({ BILLING_DB: slow((sql) => sql.includes('prepaid_micros = prepaid_micros - '), write.promise) })
    expect((await check(key, { env: late, pending })).body.billing).toEqual({ source: 'unmetered' })
    write.open()
    await Promise.all(pending)
    expect(await row(id)).toEqual(before)
  }, 15_000)

  it('does not hold the answer of a failed check for a refund that hangs', async () => {
    const { id, key } = await newAccount()
    const write = gate()
    const pending: Promise<unknown>[] = []
    const late = env({ BILLING_DB: slow((sql) => sql.includes('prepaid_micros + CASE'), write.promise) })
    expect((await check(key, { body: {}, env: late, pending })).status).toBe(400)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('refund_failed')
    write.open()
    await Promise.all(pending)
    expect((await row(id)).free_used).toBe(0)
  }, 15_000)
})

describe('metering rules', () => {
  it('identifies the account by key only: IP addresses neither share nor split the free tier', async () => {
    const [a, b] = [await newAccount(), await newAccount()]
    const from = (ip: string) => ({ headers: { 'CF-Connecting-IP': ip } })
    for (let i = 0; i < 25; i += 1) expect((await check(a.key, from(`203.0.113.${i}`))).status).toBe(200)
    expect((await check(a.key, from('198.51.100.1'))).status).toBe(402)
    expect((await check(b.key, from('203.0.113.1'))).body.billing.freeMonthlyRemaining).toBe(24)
    expect(JSON.stringify([await row(a.id), await row(b.id)])).not.toContain('203.0.113')
  })

  it('shares one balance between transaction and signature checks, over REST and MCP', async () => {
    const { key } = await newAccount()
    const left: number[] = []
    for (const [, run] of METERED) left.push((await run(key)).billing!.totalChecksRemaining)
    expect(left).toEqual([24, 23, 22, 21])
  })

  it('answers the same 402 body on /check and /check-signature, without x402 terms', async () => {
    const { id, key } = await newAccount()
    await useFree(id)
    const [a, b] = [await check(key), await checkSignature(key)]
    expect(a.status).toBe(402)
    expect(b.status).toBe(402)
    expect(b.body).toEqual(a.body)
    expect(a.body).toMatchObject({
      code: 'checks_exhausted', freeMonthlyRemaining: 0, prepaidChecks: 0, totalChecksRemaining: 0, freeResetsAt: '2027-02-01T00:00:00.000Z',
      deposit: { method: 'POST', url: 'https://api.custosprotocol.com/v1/deposit', minimumUsd: '1.00', pricePerCheckUsd: '0.005' },
    })
    expect(a.body).not.toHaveProperty('accepts')
    expect(a.body).not.toHaveProperty('verdict')
    expect(a.headers.get('PAYMENT-REQUIRED')).toBeNull()
  })

  it('takes no payment on a check: a payment header there is ignored', async () => {
    const { id, key } = await newAccount()
    await useFree(id)
    for (const headers of [v1(), v2()]) {
      expect((await check(key, { headers })).status).toBe(402)
      expect((await checkSignature(key, { headers })).status).toBe(402)
    }
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
  })

  it('gives 25 new free checks on the first of the UTC month, keeps unused ones from adding up, and leaves prepaid alone', async () => {
    const { id, key } = await newAccount()
    await set(id, "free_month = '2027-01', free_used = 25, prepaid_micros = 1000000")
    vi.setSystemTime(Date.UTC(2027, 0, 31, 23, 59, 59, 999))
    expect((await check(key)).body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
    vi.setSystemTime(Date.UTC(2027, 1, 1))
    expect(await balance(key)).toMatchObject({ freeMonthlyRemaining: 25, prepaidChecks: 199, freeResetsAt: '2027-03-01T00:00:00.000Z' })
    expect((await check(key)).body.billing).toMatchObject({ source: 'free', freeMonthlyRemaining: 24, prepaidChecks: 199 })
    vi.setSystemTime(Date.UTC(2027, 11, 5))
    expect(await balance(key)).toMatchObject({ freeMonthlyRemaining: 25, freeResetsAt: '2028-01-01T00:00:00.000Z' })
  })

  it('does not charge for a request that gets no verdict', async () => {
    const { id, key } = await newAccount()
    const before = await row(id)
    const statuses = [
      (await check(key, { body: { chainId: 56 } })).status,
      (await check(key, { body: { ...TX, privateKey: 'x' } })).status,
      (await checkSignature(key, { body: { chainId: 1, method: 'nope' } })).status,
      (await checkSignature(key, { body: { ...SIGNATURE, seed: 'x' } })).status,
    ]
    expect(statuses).toEqual([400, 400, 400, 400])
    expect((await tool('custos_check', { chainId: 56 }, key)).ok).toBe(false)
    expect((await tool('custos_check_signature', { chainId: 1 }, key)).ok).toBe(false)
    expect({ ...(await row(id)), free_month: '' }).toEqual(before)

    await useFree(id)
    await set(id, 'prepaid_micros = 5000')
    expect((await checkSignature(key, { body: {} })).status).toBe(400)
    expect((await row(id)).prepaid_micros).toBe(5_000)
  })

  it('does not charge for a rate limited check', async () => {
    const { id, key } = await newAccount()
    const limited = env({ CHECK_LIMIT: { limit: async () => ({ success: false }) } })
    expect((await check(key, { env: limited })).status).toBe(429)
    expect((await checkSignature(key, { env: limited })).status).toBe(429)
    expect((await row(id)).free_used).toBe(0)
  })

  it('charges only the two checks: every other route and tool is free and needs no key', async () => {
    const { id, key } = await newAccount()
    expect((await send('GET', '/health')).status).toBe(200)
    expect((await send('GET', `/report/${OTHER}?chainId=56`)).status).toBe(200)
    expect((await tool('custos_report', { address: OTHER, chainId: 56 })).ok).toBe(true)
    expect((await tool('custos_report', { address: OTHER, chainId: 56 }, key)).ok).toBe(true)
    await rpcCall('initialize', { protocolVersion: '2025-06-18' }, key)
    await rpcCall('tools/list', {}, key)
    expect(await row(id)).toMatchObject({ free_used: 0, last_check_at: null })
  })
})

describe('hosted billing tools', () => {
  it('lists them with billing on, and describes the billing field on both checks only', async () => {
    const { result } = await rpcCall('tools/list', {})
    const names = result.tools.map((item: Json) => item.name)
    expect(names.slice(-2)).toEqual(['custos_balance', 'custos_deposit'])
    const withBilling = result.tools.filter((item: Json) => item.outputSchema?.properties?.billing).map((item: Json) => item.name)
    expect(withBilling).toEqual(['custos_check', 'custos_check_signature'])
  })

  it('reads the balance of the key', async () => {
    const { id, key } = await newAccount()
    await set(id, 'prepaid_micros = 1000000')
    expect((await tool('custos_balance', {}, key)).result).toMatchObject({ accountId: id, prepaidChecks: 200, prepaidUsd: '1.00', totalChecksRemaining: 225 })
    expect((await tool('custos_balance', {})).message).toContain('An API key is required.')
    expect((await tool('custos_balance', {}, key, { env: env({ BILLING_DB: down() }) })).message).toContain('Billing is not available right now.')
    expect((await tool('custos_balance', { accountId: id }, key)).ok).toBe(false)
  })

  it('gives deposit instructions to the exact wallet, and never pays', async () => {
    const { result } = await tool('custos_deposit', { amountUsd: '2.50' })
    expect(result).toMatchObject({ payTo: WALLET, asset: USDC_BASE, network: 'base', amountUsd: '2.50', amountAtomic: '2500000', checks: 500, minimumUsd: '1.00', pricePerCheckUsd: '0.005' })
    expect(result.safety).toContain(`Pay only ${WALLET}`)
    expect((await tool('custos_deposit', {})).result).toMatchObject({ amountUsd: '1.00', checks: 200 })
    expect((await tool('custos_deposit', { amountUsd: '0.99' })).message).toBe('The minimum deposit is $1.')
    expect(facilitator.calls).toEqual([])
  })
})

describe('deposit terms', () => {
  it('answers 402 with x402 version 1 in the body and version 2 in the header', async () => {
    const { key } = await newAccount()
    const { status, body, headers } = await send('POST', '/v1/deposit', { key, body: { amountUsd: '5' } })
    expect(status).toBe(402)
    expect(body).toMatchObject({ x402Version: 1, accepts: [{ scheme: 'exact', network: 'base', asset: USDC_BASE, payTo: WALLET, maxAmountRequired: '5000000', resource: 'https://api.custosprotocol.com/v1/deposit', extra: { name: 'USD Coin', version: '2' } }] })
    expect(body.accepts[0].payTo).toBe(WALLET)
    const header = JSON.parse(atob(headers.get('PAYMENT-REQUIRED')!)) as Json
    expect(header).toMatchObject({ x402Version: 2, accepts: [{ scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, payTo: WALLET, amount: '5000000' }] })
    expect((await send('POST', '/v1/deposit', { key })).body.accepts[0].maxAmountRequired).toBe('1000000')
    expect(facilitator.calls).toEqual([])
  })

  it('refuses an amount under $1, over the maximum, or not an amount', async () => {
    const { key } = await newAccount()
    for (const amountUsd of ['0.99', '0.999999', 0, '0', '1000001', 'abc', -1, null]) {
      expect((await send('POST', '/v1/deposit', { key, body: { amountUsd } })).status, String(amountUsd)).toBe(400)
    }
    expect((await send('POST', '/v1/deposit', { key, body: { payTo: OTHER } })).status).toBe(400)
  })

  it('needs an API key, and an https facilitator before it asks for any payment', async () => {
    expect((await send('POST', '/v1/deposit', { headers: v1() })).status).toBe(401)
    const { key } = await newAccount()
    for (const url of [undefined, '', 'http://facilitator.test', 'nonsense']) {
      const { status, body } = await send('POST', '/v1/deposit', { key, headers: v1(), env: env({ X402_FACILITATOR_URL: url }) })
      expect({ status, code: body.code }).toEqual({ status: 503, code: 'deposits_unavailable' })
    }
    expect(facilitator.calls).toEqual([])
  })

  it('does not say that nothing was charged when a payment arrives while deposits are closed', async () => {
    const { key } = await newAccount()
    const closed = env({ X402_FACILITATOR_URL: undefined })
    const header = v1()
    facilitator.settle = () => Promise.reject(new Error('down'))
    expect((await pay(key, header)).body.code).toBe('settlement_unresolved')
    for (const headers of [header, v2(), { 'X-PAYMENT': '%%%' }]) {
      const { status, body } = await pay(key, headers, { env: closed })
      expect({ status, code: body.code }).toEqual({ status: 503, code: 'deposits_unavailable' })
      expect(body.error).toContain('its state is unknown. Do not sign a new payment yet.')
      expect(body.error).not.toMatch(/not open yet|Nothing was/)
      expect(body).not.toHaveProperty('accepts')
    }
    const other = await newAccount()
    expect((await send('POST', '/v1/deposit', { key: other.key, env: closed })).body.error).toBe('Deposits are not open yet. Do not send any payment.')
  })
})

describe('an earlier deposit that is still open', () => {
  /** An account with one unresolved deposit of $1, and the header that paid it. */
  async function open() {
    const account = await newAccount()
    const header = v1()
    const settle = facilitator.settle
    facilitator.settle = () => Promise.reject(new Error('down'))
    const { body } = await pay(account.key, header)
    expect(body.code).toBe('settlement_unresolved')
    facilitator.settle = settle
    return { ...account, header, depositId: body.depositId as string }
  }
  const ask = (key: string, options: Options = {}) => send('POST', '/v1/deposit', { key, ...options })
  function refused({ status, body, headers }: Sent, depositId: string) {
    expect({ status, code: body.code }).toEqual({ status: 409, code: 'deposit_unconfirmed' })
    expect(body.error).toContain('An earlier deposit of $1.00 is still being confirmed. Do not sign a new payment yet.')
    expect(body.error).toContain(depositId)
    expect(body.openDeposit.depositId).toBe(depositId)
    // Nothing an x402 client could sign.
    expect(body).not.toHaveProperty('accepts')
    expect(headers.get('PAYMENT-REQUIRED')).toBeNull()
  }

  it('gives no new terms to a request without a payment, until the same payment is credited', async () => {
    const { id, key, header, depositId } = await open()
    refused(await ask(key), depositId)
    refused(await ask(key, { body: { amountUsd: '5' } }), depositId)
    refused(await ask(key, { env: env({ X402_FACILITATOR_URL: undefined }) }), depositId)
    expect((await pay(key, header)).body.status).toBe('credited')
    const next = await ask(key)
    expect(next.status).toBe(402)
    expect(next.body.accepts[0].payTo).toBe(WALLET)
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('does the same while a deposit is settling, also when that claim is stale', async () => {
    const { id, key } = await newAccount()
    expect(await claimDeposit(db, 'base:p:n', id, 1_000_000, Date.now(), false)).toBe(true)
    refused(await ask(key), 'base:p:n')
    expect((await balance(key)).openDeposit.status).toBe('settling')
    vi.setSystemTime(START + STALE_SETTLING_MS + 1)
    refused(await ask(key), 'base:p:n')
  })

  it('gives no terms with a refused payment either', async () => {
    const { key, depositId } = await open()
    const wrong = await pay(key, v1({ to: OTHER }))
    refused(wrong, depositId)
    expect(wrong.body.error).toContain('wrong recipient')
    facilitator.verify = () => Response.json({ isValid: false, invalidReason: 'insufficient_funds' })
    refused(await pay(key, v1()), depositId)
    facilitator.verify = () => Response.json({ isValid: true })
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds' })
    const unsettled = await pay(key, v1())
    refused(unsettled, depositId)
    expect(unsettled.body.error).toContain('The payment was not settled (insufficient_funds).')
    expect((await deposits()).map((item) => item.status).sort()).toEqual(['failed', 'unresolved'])
  })

  it('still credits another payment that is already signed', async () => {
    const { id, key, depositId } = await open()
    expect((await pay(key, v1({ value: '2000000' }))).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(2_000_000)
    refused(await ask(key), depositId)
  })

  it('shows on both balance routes and in custos_balance, and leaves when it is credited', async () => {
    const { key, header, depositId } = await open()
    const expected = { depositId, amountUsd: '1.00', status: 'unresolved', createdAt: '2027-01-10T12:00:00.000Z', message: expect.stringContaining('Do not sign a new payment yet.') }
    expect((await send('GET', '/v1/account', { key })).body.openDeposit).toEqual(expected)
    expect((await send('GET', '/v1/balance', { key })).body.openDeposit).toEqual(expected)
    expect((await tool('custos_balance', {}, key)).result.openDeposit).toEqual(expected)
    await pay(key, header)
    expect(await balance(key)).not.toHaveProperty('openDeposit')
  })

  it('shows the oldest one when there are several', async () => {
    const { id, key } = await newAccount()
    await claimDeposit(db, 'base:p:2', id, 3_000_000, START + 1, false)
    await claimDeposit(db, 'base:p:3', id, 1_000_000, START, false)
    expect((await balance(key)).openDeposit).toMatchObject({ depositId: 'base:p:3' })
  })

  it('makes custos_deposit an error for that key, and leaves it open to a caller without one', async () => {
    const { key, depositId } = await open()
    const { ok, message } = await tool('custos_deposit', { amountUsd: '5' }, key)
    expect(ok).toBe(false)
    expect(message).toContain('An earlier deposit of $1.00 is still being confirmed. Do not sign a new payment yet.')
    expect(message).toContain(depositId)
    expect((await tool('custos_deposit', {})).result.safety).toContain('If the balance shows openDeposit, an earlier deposit is still being confirmed: do not sign a new payment yet.')
    const other = await newAccount()
    expect((await tool('custos_deposit', {}, other.key)).result.payTo).toBe(WALLET)
    expect((await tool('custos_deposit', {}, key, { env: env({ BILLING_DB: down() }) })).message).toContain('Billing is not available right now.')
  })

  it.each<[string, (key: string, options: Options) => Promise<Json>]>([
    ['GET /v1/account', async (key, options) => (await send('GET', '/v1/account', { key, ...options })).body],
    ['GET /v1/balance', async (key, options) => (await send('GET', '/v1/balance', { key, ...options })).body],
    ['custos_balance', async (key, options) => (await tool('custos_balance', {}, key, options)).result],
  ])('never leaves a deposit out of %s while it is being credited', async (_name, read) => {
    // The credit lands before the first, second, ... read of D1, until there are no more reads to land before.
    for (let at = 1; ; at += 1) {
      const { key, header } = await open()
      const credit = async () => void expect((await pay(key, header)).body.status).toBe('credited')
      const { store, count } = interrupted(at, credit)
      const body = await read(key, { env: env({ BILLING_DB: store }) })
      if (count() < at) await credit()
      expect({ at, shown: body.prepaidChecks === 200 || body.openDeposit !== undefined }).toEqual({ at, shown: true })
      const after = await balance(key)
      expect(after.prepaidChecks).toBe(200)
      expect(after).not.toHaveProperty('openDeposit')
      if (count() < at) break
    }
  })

  it.each(METERED)('is named by %s when no checks are left, instead of the way to deposit', async (_name, run) => {
    const { id, key, header, depositId } = await open()
    await useFree(id)
    const refused = await run(key)
    expect(refused.ok).toBe(false)
    expect(refused.message).toMatch(/^No checks left, so this request is unchecked\. Do not sign it\. The next 25 free checks come on 2027-02-01\. An earlier deposit of \$1\.00 is still being confirmed\. Do not sign a new payment yet\./)
    expect(refused.message).toContain(depositId)
    expect(refused.message).not.toMatch(/Deposit at least|\/v1\/deposit/)
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await run(key)).billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
  })

  it('has its own field in the checks_exhausted body, which then has no deposit field', async () => {
    const { id, key, depositId } = await open()
    await useFree(id)
    const { status, body } = await check(key)
    expect({ status, code: body.code }).toEqual({ status: 402, code: 'checks_exhausted' })
    expect(body.openDeposit).toMatchObject({ depositId, status: 'unresolved' })
    expect(body).not.toHaveProperty('deposit')
    // Another account without checks is still told how to deposit.
    const other = await newAccount()
    await useFree(other.id)
    const plain = (await check(other.key)).body
    expect(plain.deposit.url).toBe('https://api.custosprotocol.com/v1/deposit')
    expect(plain).not.toHaveProperty('openDeposit')
  })

  it('pays for a check when it is credited while that check is being refused', async () => {
    const { id, key, header } = await open()
    await useFree(id)
    // The read that follows the refused charge is the only batch of a check.
    const store: BillingDb = {
      prepare: (sql) => db.prepare(sql),
      batch: async (statements) => { await pay(key, header); return db.batch(statements) },
    }
    const { status, body } = await check(key, { env: env({ BILLING_DB: store }) })
    expect(status).toBe(200)
    expect(body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
    expect((await row(id)).prepaid_micros).toBe(995_000)
  })

  it('concerns only the account that made it, and not a deposit that failed', async () => {
    await open()
    const { key } = await newAccount()
    expect((await ask(key)).status).toBe(402)
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds' })
    expect((await pay(key, v1())).status).toBe(402)
    expect((await ask(key)).status).toBe(402)
    expect(await balance(key)).not.toHaveProperty('openDeposit')
  })

  it('gives no terms when D1 cannot say whether there is one', async () => {
    const { key } = await open()
    const { status, body } = await ask(key, { env: env({ BILLING_DB: flaky((sql) => sql.includes('FROM deposits')) }) })
    expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
    expect(body).not.toHaveProperty('accepts')
  })
})

describe('what the facilitator gets', () => {
  const junk = { permit2Authorization: { permitted: { token: OTHER, amount: '9' } }, authorizations: [{ to: OTHER }] }
  /** The header with unknown members added at every level. */
  function stuffed(header: Record<string, string>): Record<string, string> {
    const [[name, value]] = Object.entries(header) as [[string, string]]
    const body = JSON.parse(atob(value)) as Json
    const payload = { ...body.payload, ...junk, authorization: { ...body.payload.authorization, ...junk } }
    const accepted = body.accepted && { ...body.accepted, ...junk, maxTimeoutSeconds: 9, extra: { name: 'Other', assetTransferMethod: 'permit2' } }
    return { [name]: encode({ ...body, ...junk, payload, ...(accepted ? { accepted } : {}), resource: { url: 'https://evil.test' }, extensions: junk }) }
  }

  it.each([['version 1', v1], ['version 2', v2]] as const)('is only what was checked here (%s)', async (name, make) => {
    const { key } = await newAccount()
    const header = make({ value: '2500000' })
    const sent = JSON.parse(atob(Object.values(header)[0]!)) as Json
    expect((await pay(key, stuffed(header))).body.status).toBe('credited')
    expect(paths()).toEqual(['verify', 'settle'])
    for (const { body } of facilitator.calls) {
      expect(Object.keys(body).sort()).toEqual(['paymentPayload', 'paymentRequirements', 'x402Version'])
      const payload = { signature: sent.payload.signature, authorization: sent.payload.authorization }
      expect(Object.keys(payload.authorization).sort()).toEqual(['from', 'nonce', 'to', 'validAfter', 'validBefore', 'value'])
      expect(body.paymentPayload).toEqual(name === 'version 1'
        ? { x402Version: 1, scheme: 'exact', network: 'base', payload }
        : {
            x402Version: 2,
            resource: { url: 'https://api.custosprotocol.com/v1/deposit', description: 'Prepaid Custos pre-sign checks: 500 checks for $2.50', mimeType: 'application/json' },
            accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, payTo: WALLET, amount: '2500000', maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' } },
            payload,
          })
      if (name === 'version 2') expect(body.paymentPayload.accepted).toEqual(body.paymentRequirements)
      expect(JSON.stringify(body)).not.toMatch(/permit2|authorizations|evil/)
    }
  })

  it('keeps the signed values as they were sent, also a long smart wallet signature', async () => {
    const { key } = await newAccount()
    const from = '0xAbCdEf0123456789aBcDeF0123456789abcdef01'
    facilitator.verify = () => Response.json({ isValid: true })
    facilitator.settle = () => Response.json({ success: true, transaction: TX_HASH, network: 'base' })
    const header = v1({ from, nonce: '0x' + 'aB'.repeat(32) })
    const body = JSON.parse(atob(header['X-PAYMENT'])) as Json
    body.payload.signature = '0x' + 'Cd'.repeat(500)
    expect((await pay(key, { 'X-PAYMENT': encode(body) })).body.status).toBe('credited')
    for (const call of facilitator.calls) expect(call.body.paymentPayload).toEqual(body)
  })
})

describe('deposit credit', () => {
  it.each([['version 1', v1, 'X-PAYMENT-RESPONSE'], ['version 2', v2, 'PAYMENT-RESPONSE']] as const)('verifies, settles and credits 200 checks for $1 (%s)', async (name, header, receipt) => {
    const { id, key } = await newAccount()
    const { status, body, headers } = await pay(key, header())
    expect(status).toBe(200)
    expect(body).toMatchObject({ status: 'credited', amountUsd: '1.00', checks: 200, balance: { accountId: id, prepaidChecks: 200, prepaidUsd: '1.00', totalChecksRemaining: 225 } })
    expect(JSON.parse(atob(headers.get(receipt)!))).toMatchObject({ success: true, transaction: body.transaction, payer: PAYER })
    expect(paths()).toEqual(['verify', 'settle'])
    for (const call of facilitator.calls) {
      const terms = call.body.paymentRequirements as Json
      expect(terms).toMatchObject({ payTo: WALLET, asset: USDC_BASE, scheme: 'exact' })
      expect(name === 'version 1' ? terms.maxAmountRequired : terms.amount).toBe('1000000')
      expect(call.redirect).toBe('manual')
      // The API key is for Custos only.
      expect(JSON.stringify([...call.headers]) + JSON.stringify(call.body)).not.toContain(key)
    }
    expect(await deposits()).toMatchObject([{ account_id: id, amount_micros: 1_000_000, status: 'credited', tx_hash: body.transaction }])
  })

  it('credits the exact amount, keeps the part below one check, and adds deposits up', async () => {
    const { id, key } = await newAccount()
    expect((await pay(key, v1({ value: '2503000' }))).body).toMatchObject({ amountUsd: '2.503', checks: 500 })
    expect((await pay(key, v1({ value: '1002000' }), { body: { amountUsd: '1.002' } })).body).toMatchObject({ checks: 200, balance: { prepaidChecks: 701 } })
    expect((await row(id)).prepaid_micros).toBe(3_505_000)
  })

  it('sends the optional facilitator token, and only to the facilitator', async () => {
    const { key } = await newAccount()
    await pay(key, v1(), { env: env({ X402_FACILITATOR_TOKEN: 'tok' }) })
    expect(facilitator.calls.map((call) => call.headers.get('authorization'))).toEqual(['Bearer tok', 'Bearer tok'])
  })

  it('never expires: the credit is there years later', async () => {
    const { key } = await newAccount()
    await pay(key, v1())
    vi.setSystemTime(START + 3_650 * DAY)
    expect(await balance(key)).toMatchObject({ prepaidChecks: 200, prepaidUsd: '1.00' })
  })
})

describe('deposit refusals before the facilitator', () => {
  const past = () => String(Math.floor(Date.now() / 1000))
  it.each<[string, () => Record<string, string>, RegExp]>([
    ['underpayment', () => v1({ value: '999999' }), /below the \$1 minimum/],
    ['zero', () => v1({ value: '0' }), /below the \$1 minimum/],
    ['underpayment, version 2', () => v2({ value: '999999' }), /below the \$1 minimum/],
    ['above the maximum', () => v1({ value: '1000000000001' }), /above the largest/],
    ['wrong recipient', () => v1({ to: OTHER }), /wrong recipient/],
    ['recipient off by one character', () => v1({ to: `${WALLET.slice(0, -1)}4` }), /wrong recipient/],
    ['wrong recipient, version 2', () => v2({ to: OTHER }), /wrong recipient/],
    ['wrong accepted payTo', () => v2({}, { payTo: OTHER }), /wrong recipient/],
    ['wrong asset', () => v2({}, { asset: OTHER }), /must be in USDC on Base/],
    ['accepted amount differs', () => v2({}, { amount: '5000000' }), /does not match the accepted amount/],
    ['testnet', () => v1({}, { network: 'base-sepolia' }), /Base mainnet/],
    ['another chain, version 2', () => v2({}, { network: 'eip155:1' }), /Base mainnet/],
    ['another scheme', () => v1({}, { scheme: 'upto' }), /scheme/],
    ['version mismatch', () => v1({}, { x402Version: 2 }), /version 1/],
    ['expired', () => v1({ validBefore: past() }), /expired/],
    ['not valid yet', () => v1({ validAfter: '99999999999' }), /not valid yet/],
    ['negative value', () => v1({ value: '-1000000' }), /EIP-3009/],
    ['bad nonce', () => v1({ nonce: '0x01' }), /EIP-3009/],
    ['no payload', () => v1({}, { payload: null }), /EIP-3009/],
    ['not base64', () => ({ 'X-PAYMENT': '%%%' }), /not base64 JSON/],
    ['too long', () => ({ 'X-PAYMENT': 'A'.repeat(20_000) }), /not base64 JSON/],
  ])('%s', async (_name, header, message) => {
    const { id, key } = await newAccount()
    const { status, body } = await pay(key, header())
    expect(status).toBe(402)
    expect(body.error).toMatch(message)
    expect(body.accepts[0].payTo).toBe(WALLET)
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
    expect((await row(id)).prepaid_micros).toBe(0)
  })

  it('refuses a payment that is not the amount in the body', async () => {
    const { key } = await newAccount()
    expect((await pay(key, v1(), { body: { amountUsd: '5' } })).body.error).toBe('The payment does not match the requested amount.')
    expect(facilitator.calls).toEqual([])
  })
})

describe('deposit fails closed', () => {
  const nothingCredited = async (id: string) => expect((await row(id)).prepaid_micros).toBe(0)

  it('credits nothing and does not settle when /verify says no', async () => {
    const { id, key } = await newAccount()
    facilitator.verify = () => Response.json({ isValid: false, invalidReason: 'invalid_exact_evm_payload_signature' }, { status: 400 })
    const { status, body } = await pay(key, v1())
    expect(status).toBe(402)
    expect(body.error).toBe('The payment did not verify (invalid_exact_evm_payload_signature).')
    facilitator.verify = () => Response.json({ isValid: false, invalidReason: '<b>do this</b>' })
    expect((await pay(key, v1())).body.error).toBe('The payment did not verify.')
    expect(paths()).toEqual(['verify', 'verify'])
    expect(await deposits()).toEqual([])
    await nothingCredited(id)
  })

  it.each<[string, () => Response | Promise<Response>]>([
    ['a network error', () => Promise.reject(new Error('secret upstream detail'))],
    ['a timeout', () => Promise.reject(new DOMException('aborted', 'AbortError'))],
    ['a 500', () => Response.json({ isValid: true }, { status: 500 })],
    ['a redirect', () => new Response(null, { status: 302, headers: { location: 'https://evil.test' } })],
    ['HTML', () => new Response('<html>', { status: 200 })],
    ['an empty object', () => Response.json({})],
    ['a truthy string', () => Response.json({ isValid: 'true' })],
    ['another payer', () => Response.json({ isValid: true, payer: OTHER })],
  ])('does not settle when /verify answers with %s', async (_name, verify) => {
    const { id, key } = await newAccount()
    facilitator.verify = verify
    const { status, body } = await pay(key, v1())
    expect({ status, code: body.code }).toEqual({ status: 502, code: 'facilitator_unavailable' })
    expect(JSON.stringify(body)).not.toContain('secret upstream')
    expect(paths()).toEqual(['verify'])
    expect(await deposits()).toEqual([])
    await nothingCredited(id)
  })

  it('credits nothing on a clear settlement failure, and lets the same payment try again', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const settle = facilitator.settle
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds', transaction: '', network: 'base' })
    const { status, body } = await pay(key, header)
    expect(status).toBe(402)
    expect(body.error).toBe('The payment was not settled (insufficient_funds). Nothing was credited.')
    expect((await deposits())[0]!.status).toBe('failed')
    await nothingCredited(id)
    facilitator.settle = settle
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it.each<[string, () => Response | Promise<Response>]>([
    ['a network error', () => Promise.reject(new Error('down'))],
    ['a 500', () => Response.json({ success: false }, { status: 500 })],
    ['success without a transaction', () => Response.json({ success: true, network: 'base' })],
    ['a malformed transaction', () => Response.json({ success: true, transaction: '0x12', network: 'base' })],
    ['another network', () => Response.json({ success: true, transaction: TX_HASH, network: 'base-sepolia' })],
    ['another payer', () => Response.json({ success: true, transaction: TX_HASH, network: 'base', payer: OTHER })],
    ['a failure that names a transaction', () => Response.json({ success: false, transaction: TX_HASH, network: 'base' })],
    ['a pending settlement', () => Response.json({ success: false, errorReason: 'settlement_pending' })],
    ['an unexpected error', () => Response.json({ success: false, errorReason: 'unexpected_settle_error' })],
    ['a confirmation timeout', () => Response.json({ success: false, errorReason: 'transaction_confirmation_timed_out' })],
    ['a failure without a reason', () => Response.json({ success: false, transaction: '' })],
    ['a reason that is not text', () => Response.json({ success: false, errorReason: ['insufficient_funds'] })],
    ['a known refusal that names a transaction', () => Response.json({ success: false, errorReason: 'insufficient_funds', transaction: TX_HASH })],
    ['a known refusal in a 500', () => Response.json({ success: false, errorReason: 'insufficient_funds' }, { status: 500 })],
    ...[
      'settle_exact_node_failure', 'settle_exact_failed_onchain', 'rpc_error', 'internal_error', 'network_error', 'broadcast_failed', 'unknown_error',
      'some_reason_added_next_year', 'constructor', 'insufficient_funds_maybe', 'invalid_payload', 'invalid_transaction_state',
      'invalid_exact_evm_nonce_already_used', 'invalid_exact_evm_transaction_simulation_failed', 'invalid_exact_evm_verification_failed',
      'invalid_exact_evm_failed_to_get_receipt', 'invalid_exact_evm_transaction_failed',
    ].map((errorReason): [string, () => Response] => [`the reason ${errorReason}`, () => Response.json({ success: false, errorReason, transaction: '' }, { status: 400 })]),
  ])('credits nothing when /settle answers with %s, and tells the user not to pay twice', async (_name, settle) => {
    const { id, key } = await newAccount()
    facilitator.settle = settle
    const { status, body } = await pay(key, v1())
    expect({ status, code: body.code }).toEqual({ status: 502, code: 'settlement_unresolved' })
    expect(body.error).toContain('Do not sign a new payment yet.')
    expect(body.depositId).toBe((await deposits())[0]!.payment_id)
    expect((await deposits())[0]!.status).toBe('unresolved')
    await nothingCredited(id)
  })

  it.each([
    'insufficient_funds', 'invalid_exact_evm_insufficient_balance', 'invalid_exact_evm_payload_signature',
    'invalid_exact_evm_payload_authorization_valid_before', 'invalid_network', 'kyt_risk_detected',
  ])('takes %s from /settle as a clear no', async (errorReason) => {
    const { id, key } = await newAccount()
    facilitator.settle = () => Response.json({ success: false, errorReason, transaction: '' }, { status: 400 })
    const { status, body } = await pay(key, v1())
    expect(status).toBe(402)
    expect(body.error).toBe(`The payment was not settled (${errorReason}). Nothing was credited.`)
    expect((await deposits())[0]!.status).toBe('failed')
    await nothingCredited(id)
  })

  it('resolves an unclear settlement with the same payment, even after it expired, and credits once', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const settle = facilitator.settle
    facilitator.settle = () => Promise.reject(new Error('down'))
    expect((await pay(key, header)).status).toBe(502)
    // A "no" now may only mean that the first transfer used the nonce, so it stays unresolved.
    facilitator.settle = () => Response.json({ success: false, errorReason: 'invalid_transaction_state' })
    expect((await pay(key, header)).body.code).toBe('settlement_unresolved')
    vi.setSystemTime(START + 3_600_000)
    facilitator.settle = settle
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await pay(key, header)).body.status).toBe('already_credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('does not lose or double a paid deposit when D1 fails at the credit', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const broken = env({ BILLING_DB: flaky((sql) => sql.includes('prepaid_micros = prepaid_micros + (SELECT')) })
    expect((await pay(key, header, { env: broken })).body.code).toBe('settlement_unresolved')
    await nothingCredited(id)
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('credit_failed')
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('does not settle when D1 cannot reserve the payment', async () => {
    const { key } = await newAccount()
    const { status, body } = await pay(key, v1(), { env: env({ BILLING_DB: flaky((sql) => sql.startsWith('INSERT INTO deposits')) }) })
    expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
    expect(paths()).toEqual(['verify'])
  })

  it('does not say that nothing was charged when D1 cannot tell the state of a payment', async () => {
    const { key } = await newAccount()
    const header = v1()
    facilitator.settle = () => Promise.reject(new Error('down'))
    expect((await pay(key, header)).body.code).toBe('settlement_unresolved')
    const { status, body } = await pay(key, header, { env: env({ BILLING_DB: flaky((sql) => sql.includes('FROM deposits')) }) })
    expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
    expect(body.error).toContain('Do not sign a new payment yet.')
    expect(body.error).not.toContain('Nothing was charged')
    expect(body).not.toHaveProperty('accepts')
  })

  it.each<[string, () => BillingDb | undefined]>([['down', down], ['not bound', () => undefined]])(
    'does not say it either when D1 is %s at sign-in', async (_name, broken) => {
      const { key } = await newAccount()
      const without = env({ BILLING_DB: broken() })
      for (const headers of [v1(), v2(), { 'X-PAYMENT': '%%%' }]) {
        const { status, body } = await pay(key, headers, { env: without })
        expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
        expect(body.error).toBe('Billing is not available right now, so the state of this payment is unknown. Do not sign a new payment yet. Send this same request with the same payment header again.')
        expect(body).not.toHaveProperty('accepts')
      }
      // Nor to a caller without a payment here, who may be asking because an earlier one is unclear.
      for (const [method, path] of [['POST', '/v1/deposit'], ['GET', '/v1/account'], ['GET', '/v1/balance']] as const) {
        const { status, body } = await send(method, path, { key, env: without })
        expect({ status, body }).toEqual({ status: 503, body: { error: 'Billing is not available right now. Try again soon.', code: 'billing_unavailable' } })
      }
      for (const name of ['custos_balance', 'custos_deposit']) {
        expect((await tool(name, {}, key, { env: without })).message).toBe('Billing is not available right now. Try again soon.')
      }
      expect(facilitator.calls).toEqual([])
    })
})

/** Runs the SQL of the README itself, so the written procedure cannot drift from the schema. */
describe('the operator procedure for unresolved deposits', () => {
  const PAYMENT = `base:${PAYER}:0x${'ab'.repeat(32)}`
  const section = readFileSync('../README.md', 'utf8').split('**Unresolved deposits (operator procedure).**')[1]!.split('For local work, uncomment')[0]!
  const [list, unstick, credit, close, reopen, result, uneven, history] = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]!)
  const split = (sql: string, tx = TX_HASH, payment = PAYMENT) =>
    sql.replaceAll('<payment_id>', payment).replaceAll('<tx>', tx).split(';').filter((part) => part.trim()).map((part) => db.prepare(part))
  const run = async (sql: string, tx?: string, payment?: string) => (await db.batch<Json>(split(sql, tx, payment))).map((item) => item.results)
  /** unixepoch() in D1 is the real clock, not the faked one. */
  const now = () => performance.timeOrigin + performance.now()

  async function stuck(status = 'unresolved', updated = now()) {
    const account = await newAccount()
    await db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at) VALUES (?1, ?2, 2500000, ?3, ?4, ?4)").bind(PAYMENT, account.id, status, Math.floor(updated)).run()
    return account
  }
  const state = async () => (await findDeposit(db, PAYMENT))!.status

  it('has all eight statements', () => {
    expect([list, unstick, credit, close, reopen, result, uneven, history].every(Boolean)).toBe(true)
    expect(section).toContain(WALLET)
    expect(section).toContain(USDC_BASE)
    expect(section).not.toMatch(/[\u2013\u2014]/)
  })

  it('reads the nonce at the finalized block whose timestamp it compares with validBefore', () => {
    const [ask] = [...section.matchAll(/```bash\n([\s\S]*?)```/g)].map((match) => match[1]!)
    expect(ask).toContain('BLOCK=$(cast block finalized --field number --rpc-url "$RPC")')
    expect(ask).toContain('cast block "$BLOCK" --field timestamp --rpc-url "$RPC"')
    expect(ask).toMatch(/cast call \$USDC 'authorizationState\(address,bytes32\)\(bool\)' <payer> <nonce> --block "\$BLOCK" --rpc-url "\$RPC"/)
    expect(section).not.toContain('--block finalized')
    // The RPC that refused log queries is not the one to use.
    expect(section).not.toContain('RPC=https://mainnet.base.org')
  })

  it('lists open deposits through the index deposits_open', async () => {
    const { id } = await stuck()
    await claimDeposit(db, 'other', id, 1_000_000, 1, false)
    await closeDeposit(db, 'other', 'failed', 1, 2)
    expect(await run(list!)).toMatchObject([[{ payment_id: PAYMENT, account_id: id, status: 'unresolved' }]])
    const plan = await db.prepare(`EXPLAIN QUERY PLAN ${list!.replace(';', '')}`).run()
    expect(JSON.stringify(plan.results)).toContain('USING INDEX deposits_open')
  })

  it('credits once, however often it is run, and a later copy of the payment adds nothing', async () => {
    const { id, key } = await stuck()
    const tx = TX_HASH.toUpperCase().replace('0X', '0x')
    expect(await run(credit!, tx)).toEqual([[{ account_id: id, amount_micros: 2_500_000 }], [{ id, prepaid_micros: 2_500_000, credited_micros: 2_500_000 }]])
    const after = await row(id)
    expect(after.remind_after).toBeGreaterThan(now() + 29 * DAY)
    // Again as one command, and again statement by statement.
    expect(await run(credit!, tx)).toEqual([[], []])
    for (const statement of split(credit!, tx)) await statement.run()
    expect(await row(id)).toEqual(after)
    const nonce = PAYMENT.split(':')[2]!
    expect((await pay(key, v1({ nonce, value: '2500000' }))).body).toMatchObject({ status: 'already_credited', transaction: TX_HASH })
    expect(facilitator.calls).toEqual([])
    expect((await row(id)).prepaid_micros).toBe(2_500_000)
    expect((await run(result!))[0]).toMatchObject([{ status: 'credited', prepaid_micros: 2_500_000, credited_micros: 2_500_000, credited_deposits: 2_500_000 }])
    expect(await run(uneven!)).toEqual([[]])
  })

  describe('a half finished credit', () => {
    /** An account with 1 USDC credited by the Worker and 100 of its 200 checks used, next to the stuck deposit. */
    async function used() {
      const account = await stuck()
      expect((await pay(account.key, v1())).body.status).toBe('credited')
      await useFree(account.id)
      await set(account.id, 'prepaid_micros = prepaid_micros - 500000')
      expect((await check(account.key)).body.billing.prepaidChecks).toBe(99)
      return account
    }
    const books = async () => (await run(uneven!))[0]
    const money = async (id: string) => { const { prepaid_micros, credited_micros } = await row(id); return [prepaid_micros, credited_micros] }

    it('is completed by the same command when only the deposit was marked, once, whatever was spent since', async () => {
      const { id, key } = await used()
      await split(credit!)[0]!.run()
      expect(await state()).toBe('credited')
      expect(await money(id)).toEqual([495_000, 1_000_000])
      expect(await books()).toEqual([{ id, prepaid_micros: 495_000, credited_micros: 1_000_000, credited_deposits: 3_500_000 }])
      expect((await run(result!))[0]).toMatchObject([{ status: 'credited', credited_micros: 1_000_000, credited_deposits: 3_500_000 }])
      const list = (await run(history!.replace('<account_id>', id)))[0]!
      expect(list.find((item) => item.payment_id === PAYMENT)).toEqual({ payment_id: PAYMENT, status: 'credited', amount_micros: 2_500_000, tx_hash: TX_HASH })
      await check(key)
      expect(await run(credit!)).toEqual([[], [{ id, prepaid_micros: 2_990_000, credited_micros: 3_500_000 }]])
      // Spending every check afterwards must not make the balance look short again.
      await set(id, 'prepaid_micros = 0')
      for (let i = 0; i < 3; i += 1) expect(await run(credit!)).toEqual([[], []])
      for (const statement of split(credit!)) await statement.run()
      expect(await money(id)).toEqual([0, 3_500_000])
      expect(await books()).toEqual([])
    })

    it('adds nothing when the balance already has the money and the deposit was not marked', async () => {
      const { id, key } = await used()
      await set(id, 'prepaid_micros = prepaid_micros + 2500000, credited_micros = credited_micros + 2500000')
      expect(await books()).toEqual([{ id, prepaid_micros: 2_995_000, credited_micros: 3_500_000, credited_deposits: 1_000_000 }])
      await check(key)
      expect(await run(credit!)).toEqual([[{ account_id: id, amount_micros: 2_500_000 }], []])
      for (let i = 0; i < 3; i += 1) expect(await run(credit!)).toEqual([[], []])
      expect(await money(id)).toEqual([2_990_000, 3_500_000])
      expect(await state()).toBe('credited')
      expect(await books()).toEqual([])
      // Sent again by the owner, it is known.
      expect((await pay(key, v1({ nonce: PAYMENT.split(':')[2]!, value: '2500000' }))).body.status).toBe('already_credited')
      expect(await money(id)).toEqual([2_990_000, 3_500_000])
    })

    it('credits once when the command is run many times at once, whole or in parts', async () => {
      const { id } = await used()
      await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? run(credit!) : Promise.all(split(credit!).map((item) => item.run())))))
      await run(credit!)
      expect(await money(id)).toEqual([2_995_000, 3_500_000])
    })

    it('never adds more than the credited deposits when two credits of one account were cut off', async () => {
      const { id } = await used()
      const second = `base:${PAYER}:0x${'cd'.repeat(32)}`
      const tx = '0x' + 'ef'.repeat(32)
      await db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at) VALUES (?1, ?2, 1000000, 'unresolved', 1, 1)").bind(second, id).run()
      await split(credit!)[0]!.run()
      await split(credit!, tx, second)[0]!.run()
      for (let i = 0; i < 3; i += 1) for (const [hash, payment] of [[tx, second], [TX_HASH, PAYMENT]]) await run(credit!, hash, payment)
      expect(await money(id)).toEqual([3_995_000, 4_500_000])
      expect(await books()).toEqual([])
    })

    it('is not touched with the transaction of another deposit', async () => {
      const { id } = await used()
      await split(credit!)[0]!.run()
      expect(await run(credit!, '0x' + '12'.repeat(32))).toEqual([[], []])
      expect(await money(id)).toEqual([495_000, 1_000_000])
    })

    it('does not show for credits by the Worker, spent, refunded or not', async () => {
      const { id, key } = await newAccount()
      for (const value of ['1000000', '2345678']) await pay(key, v1({ value }))
      await useFree(id)
      await check(key)
      expect((await check(key, { body: {} })).status).toBe(400)
      expect(await money(id)).toEqual([3_340_678, 3_345_678])
      expect(await books()).toEqual([])
    })
  })

  it.each(['settling', 'failed', 'credited'])('does not credit a deposit that is %s', async (status) => {
    const { id } = await stuck(status)
    expect(await run(credit!)).toEqual([[], []])
    expect((await row(id)).prepaid_micros).toBe(0)
    expect(await state()).toBe(status)
  })

  it('credits nothing when the transaction already paid for another deposit', async () => {
    const { id } = await stuck()
    await db.prepare("INSERT INTO deposits VALUES ('other', ?1, 1000000, 'credited', ?2, 1, 1)").bind(id, TX_HASH).run()
    await expect(run(credit!)).rejects.toThrow(/UNIQUE/)
    for (const statement of split(credit!)) await statement.run().catch(() => {})
    expect((await row(id)).prepaid_micros).toBe(0)
    expect(await state()).toBe('unresolved')
  })

  it('closes and reopens a deposit, and the owner gets terms again only when it is closed', async () => {
    const { id, key } = await stuck()
    const ask = async () => (await send('POST', '/v1/deposit', { key })).status
    expect(await ask()).toBe(409)
    expect(await run(close!)).toEqual([[{ payment_id: PAYMENT, status: 'failed' }]])
    expect(await ask()).toBe(402)
    expect(await run(close!)).toEqual([[]])
    expect(await run(reopen!)).toEqual([[{ payment_id: PAYMENT, status: 'unresolved' }]])
    expect(await ask()).toBe(409)
    await run(credit!)
    // A credited deposit can be neither closed nor reopened.
    expect([await run(close!), await run(reopen!), await state()]).toEqual([[[]], [[]], 'credited'])
    expect((await row(id)).prepaid_micros).toBe(2_500_000)
  })

  it('takes over a settling row only when it is old', async () => {
    await stuck('settling', now() - 60_000)
    expect(await run(unstick!)).toEqual([[]])
    await db.prepare('UPDATE deposits SET updated_at = ?1').bind(Math.floor(now() - 11 * 60_000)).run()
    expect(await run(unstick!)).toEqual([[{ payment_id: PAYMENT, status: 'unresolved' }]])
  })
})

/**
 * Two copies of one payment, both past the first look at the row and both in /verify. `first` goes on to /settle while
 * `second` waits, so `second` acts on a row that has changed since it was read.
 */
describe('a copy of a payment whose settlement is unclear', () => {
  const yes = () => Response.json({ isValid: true, payer: PAYER })
  const used = () => Response.json({ isValid: false, invalidReason: 'nonce_already_used' })
  const unclear = () => Response.json({ error: 'upstream' }, { status: 500 })
  const spent = () => Response.json({ success: false, errorReason: 'invalid_transaction_state', transaction: '' })

  async function overlap(options: { sameAccount?: boolean } = {}) {
    const account = await newAccount()
    const other = options.sameAccount === false ? await newAccount() : account
    const header = v1()
    const answers = [gate<Response>(), gate<Response>()]
    let asked = 0
    facilitator.verify = () => answers[asked++]!.promise
    const first = pay(account.key, header)
    await vi.waitFor(() => expect(asked).toBe(1))
    const second = pay(other.key, header)
    await vi.waitFor(() => expect(asked).toBe(2))
    return { ...account, header, first, second, verify: (index: 0 | 1, response: Response) => answers[index]!.open(response) }
  }
  const settles = () => paths().filter((path) => path === 'settle').length
  /** No answer may carry terms, or say that the payment failed. */
  function noNewPayment({ status, body, headers }: Sent) {
    expect(status).not.toBe(402)
    expect(body).not.toHaveProperty('accepts')
    expect(headers.get('PAYMENT-REQUIRED')).toBeNull()
  }

  it.each([['valid', yes], ['used', used], ['no answer', () => new Response('<html>')]] as const)(
    'stays unresolved when the copy then gets "%s" from /verify, and the same payment credits once later', async (_name, verified) => {
      const { id, key, header, first, second, verify } = await overlap()
      const settle = facilitator.settle
      facilitator.settle = unclear
      verify(0, yes())
      expect((await first).body.code).toBe('settlement_unresolved')
      // If the copy were settled now, this "no" would only mean that the first transfer used the nonce.
      facilitator.settle = spent
      verify(1, verified())
      const copy = await second
      noNewPayment(copy)
      expect(copy).toMatchObject({ status: 502, body: { code: 'settlement_unresolved', depositId: (await deposits())[0]!.payment_id } })
      expect(settles()).toBe(1)
      expect((await deposits())[0]!.status).toBe('unresolved')

      // The user does what both answers say. /verify is not asked again, and a "no" from /settle changes nothing.
      facilitator.verify = used
      const again = await pay(key, header)
      noNewPayment(again)
      expect(again.body.code).toBe('settlement_unresolved')
      facilitator.settle = settle
      expect((await pay(key, header)).body.status).toBe('credited')
      expect((await pay(key, header)).body.status).toBe('already_credited')
      expect((await row(id)).prepaid_micros).toBe(1_000_000)
    })

  it.each([['valid', yes], ['used', used], ['no answer', () => new Response('<html>')]] as const)(
    'answers in progress when the copy gets "%s" while the first is still settling', async (_name, verified) => {
      const { first, second, verify } = await overlap()
      const settling = gate<Response>()
      facilitator.settle = () => settling.promise
      verify(0, yes())
      await vi.waitFor(() => expect(settles()).toBe(1))
      verify(1, verified())
      const copy = await second
      noNewPayment(copy)
      expect(copy).toMatchObject({ status: 409, body: { code: 'deposit_in_progress' } })
      settling.open(unclear())
      expect((await first).body.code).toBe('settlement_unresolved')
      expect(settles()).toBe(1)
      expect((await deposits())[0]!.status).toBe('unresolved')
    })

  it.each([['valid', yes], ['used', used], ['no answer', () => new Response('<html>')]] as const)(
    'answers already credited when the copy gets "%s" after the first was credited', async (_name, verified) => {
      const { id, first, second, verify } = await overlap()
      verify(0, yes())
      const { body } = await first
      expect(body.status).toBe('credited')
      verify(1, verified())
      expect(await second).toMatchObject({ status: 200, body: { status: 'already_credited', transaction: body.transaction } })
      expect(settles()).toBe(1)
      expect((await row(id)).prepaid_micros).toBe(1_000_000)
    })

  it('works in the other order too: the later request settles first, unclear, and the earlier one stays out', async () => {
    const { first, second, verify } = await overlap()
    facilitator.settle = unclear
    verify(1, yes())
    expect((await second).body.code).toBe('settlement_unresolved')
    facilitator.settle = spent
    verify(0, yes())
    const earlier = await first
    noNewPayment(earlier)
    expect(earlier.body.code).toBe('settlement_unresolved')
    expect(settles()).toBe(1)
    expect((await deposits())[0]!.status).toBe('unresolved')
  })

  it('still lets the copy settle after a clear no, because then no money moved', async () => {
    const { id, first, second, verify } = await overlap()
    const settle = facilitator.settle
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds', transaction: '' })
    verify(0, yes())
    expect((await first).status).toBe(402)
    facilitator.settle = settle
    verify(1, yes())
    expect((await second).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it.each([['valid', yes], ['used', used]] as const)('tells another account that the payment is taken when it gets "%s"', async (_name, verified) => {
    const { first, second, verify } = await overlap({ sameAccount: false })
    facilitator.settle = unclear
    verify(0, yes())
    await first
    verify(1, verified())
    expect(await second).toMatchObject({ status: 409, body: { code: 'payment_already_used' } })
    expect(settles()).toBe(1)
  })

  it('never asks for a new payment when many copies race and the settlements are unclear', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const settle = facilitator.settle
    // The first transfer went out without an answer, so the facilitator refuses its nonce from then on.
    facilitator.verify = async () => {
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 60))
      return settles() ? used() : yes()
    }
    facilitator.settle = async () => {
      const response = settles() === 1 ? unclear() : spent()
      await new Promise((resolve) => setTimeout(resolve, 15))
      return response
    }
    const results = await Promise.all(Array.from({ length: 12 }, () => pay(key, header)))
    for (const result of results) {
      noNewPayment(result)
      expect(['settlement_unresolved', 'deposit_in_progress']).toContain(result.body.code)
    }
    expect((await deposits()).map((item) => item.status)).toEqual(['unresolved'])
    // Many retries at once, now that the facilitator reports the transfer: one credit.
    facilitator.settle = settle
    const retries = await Promise.all(Array.from({ length: 12 }, () => pay(key, header)))
    retries.forEach(noNewPayment)
    expect(retries.filter((item) => item.body.status === 'credited')).toHaveLength(1)
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('does not ask for a new payment when the retry names another amount in its body', async () => {
    const { key } = await newAccount()
    const header = v1()
    facilitator.settle = unclear
    await pay(key, header)
    const retry = await pay(key, header, { body: { amountUsd: '5' } })
    noNewPayment(retry)
    expect(retry.body.code).toBe('settlement_unresolved')
  })

  it('takes a row only in the state the caller read, and closes only its own claim', async () => {
    const { id } = await newAccount()
    const claim = (now: number, retry: boolean) => claimDeposit(db, 'p', id, 1_000_000, now, retry)
    const state = async () => (await findDeposit(db, 'p'))!.status
    expect(await claim(1, false)).toBe(true)
    // Stale: a retry may take it over, a request that read "no row" may not.
    const later = 2 + STALE_SETTLING_MS
    expect(await claim(later, false)).toBe(false)
    expect(await claim(later, true)).toBe(true)
    // The first request comes back late with a clear no. The retry is still settling, so the row stays open.
    expect(await closeDeposit(db, 'p', 'failed', 1, later + 1)).toBe(false)
    expect(await state()).toBe('settling')
    expect(await closeDeposit(db, 'p', 'unresolved', later, later + 1)).toBe(true)
    expect(await claim(later + 2, false)).toBe(false)
    expect(await state()).toBe('unresolved')
    expect(await claim(later + 2, true)).toBe(true)
    expect(await closeDeposit(db, 'p', 'failed', later + 2, later + 3)).toBe(true)
    expect(await claim(later + 4, true)).toBe(false)
    expect(await claim(later + 4, false)).toBe(true)
  })
})

describe('replay protection', () => {
  it('credits a payment once, however often and in whatever encoding it is sent', async () => {
    const { id, key } = await newAccount()
    const nonce = '0x' + 'aB'.repeat(32)
    const first = await pay(key, v1({ nonce }))
    for (const header of [v1({ nonce }), v1({ nonce: nonce.toLowerCase() }), v2({ nonce, from: PAYER.toUpperCase().replace('0X', '0x') })]) {
      const { status, body } = await pay(key, header)
      expect(status).toBe(200)
      expect(body).toMatchObject({ status: 'already_credited', transaction: first.body.transaction, depositId: first.body.depositId })
    }
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
    expect(paths()).toEqual(['verify', 'settle'])
  })

  it('refuses a payment that another account used, or that changes its amount', async () => {
    const [a, b] = [await newAccount(), await newAccount()]
    const nonce = '0x' + 'cd'.repeat(32)
    await pay(a.key, v1({ nonce }))
    for (const [key, header] of [[b.key, v1({ nonce })], [a.key, v1({ nonce, value: '9000000' })]] as const) {
      const { status, body } = await pay(key, header)
      expect({ status, code: body.code }).toEqual({ status: 409, code: 'payment_already_used' })
    }
    expect((await row(a.id)).prepaid_micros).toBe(1_000_000)
    expect((await row(b.id)).prepaid_micros).toBe(0)
  })

  it('settles and credits once when the same payment arrives many times at once', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const settle = facilitator.settle
    facilitator.settle = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return settle() }
    const results = await Promise.all(Array.from({ length: 12 }, () => pay(key, header)))
    expect(results.filter((item) => item.body.status === 'credited')).toHaveLength(1)
    for (const { status, body } of results) expect(status === 200 || body.code === 'deposit_in_progress').toBe(true)
    expect(paths().filter((path) => path === 'settle')).toHaveLength(1)
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
    expect(await deposits()).toHaveLength(1)
  })

  it('credits one account when two race with the same payment', async () => {
    const accounts = [await newAccount(), await newAccount()]
    const header = v1()
    const results = await Promise.all(accounts.map(({ key }) => pay(key, header)))
    expect(results.filter((item) => item.status === 200)).toHaveLength(1)
    const total = (await Promise.all(accounts.map(({ id }) => row(id)))).reduce((sum, item) => sum + item.prepaid_micros, 0)
    expect(total).toBe(1_000_000)
  })

  it('refuses one transaction hash for two payments', async () => {
    const { id, key } = await newAccount()
    facilitator.settle = () => Response.json({ success: true, transaction: TX_HASH, network: 'base' })
    expect((await pay(key, v1())).status).toBe(200)
    expect((await pay(key, v1())).body.code).toBe('settlement_unresolved')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('leaves a payment that is being settled alone, and takes it over once it is stale', async () => {
    const { id, key } = await newAccount()
    const header = v1()
    const { authorization: auth } = (JSON.parse(atob(header['X-PAYMENT'])) as Json).payload
    expect(await claimDeposit(db, `base:${auth.from}:${auth.nonce}`, id, 1_000_000, Date.now(), false)).toBe(true)
    vi.setSystemTime(START + STALE_SETTLING_MS)
    expect((await pay(key, header)).body.code).toBe('deposit_in_progress')
    expect(facilitator.calls).toEqual([])
    vi.setSystemTime(START + STALE_SETTLING_MS + 1)
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })
})

describe('balance reminder', () => {
  /** An account whose last check was at START and that still has prepaid checks. */
  async function idle(prepaid = 1_000_000) {
    const account = await newAccount()
    await check(account.key)
    await set(account.id, `prepaid_micros = ${prepaid}`)
    return account
  }

  it('is due after more than 30 days without a check, not at 30 days', async () => {
    const { key } = await idle()
    vi.setSystemTime(START + 30 * DAY)
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
    vi.setSystemTime(START + 30 * DAY + 1)
    const body = await balance(key)
    expect(body.balanceReminder).toEqual({
      message: 'You have 200 prepaid Custos checks left and have not run a check since 2027-01-10. Prepaid checks never expire.',
      prepaidChecks: 200,
      lastCheckAt: '2027-01-10T12:00:00.000Z',
    })
    expect(body.lastReminderAt).toBe('2027-02-09T12:00:00.001Z')
  })

  it('shows at most once per 30 days, even when requests race', async () => {
    const { key } = await idle()
    vi.setSystemTime(START + 40 * DAY)
    const bodies = await Promise.all(Array.from({ length: 6 }, () => balance(key)))
    expect(bodies.filter((body) => body.balanceReminder)).toHaveLength(1)
    vi.setSystemTime(START + 70 * DAY)
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
    vi.setSystemTime(START + 70 * DAY + 1)
    expect(await balance(key)).toHaveProperty('balanceReminder')
  })

  it.each(METERED)('comes with %s after the idle time, and that check starts the 30 days again', async (_name, run) => {
    const { key } = await idle()
    vi.setSystemTime(START + 31 * DAY)
    expect((await run(key)).billing?.balanceReminder).toMatchObject({ prepaidChecks: 200, lastCheckAt: '2027-01-10T12:00:00.000Z' })
    expect((await run(key)).billing).not.toHaveProperty('balanceReminder')
    vi.setSystemTime(START + 61 * DAY)
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
  })

  it('is not used up by a check that fails', async () => {
    const { key } = await idle()
    vi.setSystemTime(START + 31 * DAY)
    expect((await check(key, { body: {} })).status).toBe(400)
    expect(await balance(key)).toMatchObject({ lastCheckAt: '2027-01-10T12:00:00.000Z', balanceReminder: { prepaidChecks: 200 } })
  })

  it('needs at least one prepaid check: free checks alone never remind', async () => {
    const { key } = await idle(4_999)
    vi.setSystemTime(START + 90 * DAY)
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
    expect(await runReminders(env(), Date.now())).toBe(0)
  })

  it('counts from the deposit when no check was ever made', async () => {
    const { key } = await newAccount()
    vi.setSystemTime(START + 60 * DAY)
    await pay(key, v1())
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
    vi.setSystemTime(START + 90 * DAY + 1)
    expect((await balance(key)).balanceReminder.message).toContain('have not used them yet')
  })

  it('the daily run counts due accounts and marks nothing, so the owner still sees it', async () => {
    const { id, key } = await idle()
    const first = Date.UTC(2027, 2, 1)
    vi.setSystemTime(first)
    await remindersScheduled(env(), first)
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).toContain('reminders_due')
    expect(JSON.stringify(vi.mocked(console.log).mock.calls)).not.toContain(id)
    expect((await row(id)).last_reminder_at).toBeNull()
    expect(await balance(key)).toHaveProperty('balanceReminder')
  })

  it('works in the first cron run of a UTC day only', async () => {
    await idle()
    const day = Date.UTC(2027, 2, 1)
    const hook = vi.fn<ReminderHook>(async () => {})
    for (const minute of [5, 10, 720, 1_435]) await remindersScheduled(env(), day + minute * 60_000, hook)
    expect(hook).not.toHaveBeenCalled()
    await remindersScheduled(env(), day, hook)
    expect(hook).toHaveBeenCalledTimes(1)
  })

  it('gives a hook each account once per 30 days, even when the hook fails, and takes a bounded batch', async () => {
    const { id } = await idle()
    const hook = vi.fn<ReminderHook>().mockRejectedValue(new Error('no'))
    const now = START + 40 * DAY
    expect(await runReminders(env(), now, hook)).toBe(1)
    expect(hook).toHaveBeenCalledWith({ accountId: id, reminder: expect.objectContaining({ prepaidChecks: 200 }) })
    expect(await runReminders(env(), now + 30 * DAY, hook)).toBe(0)
    expect(await runReminders(env(), now + 30 * DAY + 1, hook)).toBe(1)

    await db.batch(Array.from({ length: REMINDER_BATCH + 5 }, (_, i) =>
      db.prepare("INSERT INTO accounts (id, key_hash, created_at, prepaid_micros, remind_after) VALUES (?1, 'x', 0, 5000, 1)").bind(`acct_${i}`)))
    expect(await runReminders(env(), now, vi.fn<ReminderHook>(async () => {}))).toBe(REMINDER_BATCH)
    expect(await runReminders(env(), now, vi.fn<ReminderHook>(async () => {}))).toBe(5)
  })

  it('does not throw when D1 is down, and sends nothing anywhere', async () => {
    await expect(remindersScheduled(env({ BILLING_DB: down() }), Date.UTC(2027, 2, 1))).resolves.toBeUndefined()
    expect(await runReminders(env({ BILLING_DB: undefined }), START)).toBe(0)
    expect(facilitator.calls).toEqual([])
  })
})

describe('copy', () => {
  it('keeps the house rules in everything a caller can read', async () => {
    const { id, key } = await newAccount()
    const texts: unknown[] = [(await rpcCall('tools/list', {})).result.tools.slice(-2), (await tool('custos_deposit', {})).result, (await send('POST', '/v1/accounts')).body]
    texts.push((await send('POST', '/v1/deposit', { key })).body, (await pay(key, v1({ to: OTHER }))).body, (await send('GET', '/v1/account')).body)
    facilitator.settle = () => Promise.reject(new Error('down'))
    texts.push((await pay(key, v1())).body)
    texts.push((await send('POST', '/v1/deposit', { key })).body, await balance(key), (await tool('custos_deposit', {}, key)).message)
    for (const broken of [env({ BILLING_DB: down() }), env({ X402_FACILITATOR_URL: undefined })]) texts.push((await pay(key, v1(), { env: broken })).body)
    await useFree(id)
    texts.push((await check(key)).body, (await check()).body, (await send('GET', '/v1/account', { key, env: env({ BILLING_DB: down() }) })).body)
    const empty = await newAccount()
    await useFree(empty.id)
    texts.push((await check(empty.key)).body)
    const copy = JSON.stringify(texts)
    expect(copy).not.toMatch(/[–—]| - /)
    expect(copy).not.toMatch(/\bblock(?:s|ed)\b/i)
    for (const [address] of copy.matchAll(/0x4681[0-9a-z]*/gi)) expect(address).toBe(WALLET)
  })
})
