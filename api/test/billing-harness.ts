import { readdirSync, readFileSync } from 'node:fs'
import { getPlatformProxy } from 'wrangler'
import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from 'vitest'
import { FREE_MONTHLY_CHECKS, USDC_BASE } from '../src/billing/config'
import type { Account, BillingDb, BillingStatement, Deposit } from '../src/billing/store'
import { encode } from '../src/billing/x402'
import { handle } from '../src/index'
import type { AppEnv } from '../src/types'

/** Shared by the billing tests. Importing it registers the hooks: a local D1, a mocked facilitator, and no live service. */

/** Written out here on purpose, so a change to the constant fails a test. */
export const WALLET = '0x46812349266F3D638871080CdF10e8502DC57d03'
export const PAYER = '0x1111111111111111111111111111111111111111'
export const OTHER = '0x2222222222222222222222222222222222222222'
export const FACILITATOR = 'https://facilitator.test/x402'
export const TX_HASH = '0x' + 'ab'.repeat(32)
export const DAY = 86_400_000
export const START = Date.UTC(2027, 0, 10, 12)

export type Json = Record<string, any>
interface Call { path: string; body: Json; headers: Headers; redirect?: string }

let proxy: Awaited<ReturnType<typeof getPlatformProxy<{ BILLING_DB: D1Database; UPGRADE_DB: D1Database }>>>
export let db: BillingDb
export let facilitator: { calls: Call[]; verify: () => Response | Promise<Response>; settle: () => Response | Promise<Response> }
let strayUrls: string[]
let nonces = 0
const originalFetch = globalThis.fetch

export const MIGRATIONS = readdirSync('migrations').filter((file) => file.endsWith('.sql')).sort()

export async function migrate(target: BillingDb, file: string): Promise<void> {
  const sql = readFileSync(`migrations/${file}`, 'utf8').replace(/--.*$/gm, '')
  for (const statement of sql.split(';')) if (statement.trim()) await target.prepare(statement).run()
}

/** A second, empty D1, for the test that upgrades a database in use. */
export const emptyDb = (): BillingDb => proxy.env.UPGRADE_DB

/** A real D1 (workerd, in memory), because the balance rules live in its SQL. The migration files are what production runs. */
beforeAll(async () => {
  proxy = await getPlatformProxy<{ BILLING_DB: D1Database; UPGRADE_DB: D1Database }>({ configPath: 'test/fixtures/wrangler.billing.jsonc', persist: false })
  db = proxy.env.BILLING_DB
  for (const file of MIGRATIONS) await migrate(db, file)
}, 60_000)

afterAll(async () => {
  await proxy.dispose()
})

beforeEach(async () => {
  // Children first: D1 enforces the references.
  const tables = ['oauth_tokens', 'oauth_auth_codes', 'oauth_clients', 'web_sessions', 'email_otp_codes', 'account_emails', 'api_keys', 'deposits', 'accounts']
  await db.batch(tables.map((table) => db.prepare(`DELETE FROM ${table}`)))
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

export function env(extra: Partial<AppEnv> = {}): AppEnv {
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

export const off = (extra: Partial<AppEnv> = {}) => env({ BILLING_ENABLED: undefined, ...extra })

export interface Sent { status: number; body: Json; headers: Headers }

export async function send(method: string, path: string, options: { key?: string; auth?: string; body?: unknown; headers?: Record<string, string>; env?: AppEnv; pending?: Promise<unknown>[] } = {}): Promise<Sent> {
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

export const TX = { chainId: 56, from: PAYER, to: OTHER, data: '0x', value: '1' }
export const SIGNATURE = { chainId: 1, from: PAYER, method: 'personal_sign', message: 'Hello from a test' }
export type Options = Parameters<typeof send>[2]
export const check = (key?: string, options: Options = {}) => send('POST', '/check', { key, body: TX, ...options })
export const checkSignature = (key?: string, options: Options = {}) => send('POST', '/check-signature', { key, body: SIGNATURE, ...options })
export const balance = async (key: string) => (await send('GET', '/v1/account', { key })).body

/** Both REST routes and both hosted tools that cost a check, behind one shape. `billing` is what the caller sees. */
export const METERED: [string, (key?: string, options?: Options) => Promise<{ ok: boolean; message: string; billing?: Json; result: Json }>][] = [
  ['POST /check', async (key, options) => rest(await check(key, options))],
  ['POST /check-signature', async (key, options) => rest(await checkSignature(key, options))],
  ['hosted custos_check', (key, options) => tool('custos_check', TX, key, options)],
  ['hosted custos_check_signature', (key, options) => tool('custos_check_signature', SIGNATURE, key, options)],
]
const rest = ({ status, body }: Sent) => ({ ok: status === 200, message: body.error ?? '', billing: body.billing, result: body })

export async function rpcCall(method: string, params: Json, key?: string, options: Options = {}): Promise<Json> {
  return (await send('POST', '/mcp', { key, ...options, body: { jsonrpc: '2.0', id: 1, method, params }, headers: { accept: 'application/json' } })).body
}

export async function tool(name: string, args: Json, key?: string, options: Options = {}) {
  const { result, error } = await rpcCall('tools/call', { name, arguments: args }, key, options)
  if (error) return { ok: false, message: error.message as string, result: {} as Json }
  const ok = result.isError !== true
  return { ok, message: ok ? '' : result.content[0].text as string, billing: result.structuredContent?.billing as Json | undefined, result: (result.structuredContent ?? {}) as Json }
}

export async function newAccount(): Promise<{ id: string; key: string }> {
  const { status, body } = await send('POST', '/v1/accounts')
  expect(status).toBe(201)
  return { id: body.accountId, key: body.apiKey }
}

export const row = async (id: string) => (await db.prepare('SELECT * FROM accounts WHERE id = ?1').bind(id).run<Account>()).results[0]!
export const deposits = async () => (await db.prepare('SELECT * FROM deposits').run<Deposit>()).results
export const set = (id: string, sql: string) => db.prepare(`UPDATE accounts SET ${sql} WHERE id = ?1`).bind(id).run()
export const useFree = (id: string) => set(id, `free_month = '${new Date().toISOString().slice(0, 7)}', free_used = ${FREE_MONTHLY_CHECKS}`)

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
export const v1 = (pay: Pay = {}, top: Json = {}) => ({ 'X-PAYMENT': encode({ x402Version: 1, scheme: 'exact', network: 'base', payload: authorization(pay), ...top }) })
export function v2(pay: Pay = {}, accepted: Json = {}) {
  const payload = authorization(pay)
  return { 'PAYMENT-SIGNATURE': encode({ x402Version: 2, payload, accepted: { scheme: 'exact', network: 'eip155:8453', asset: USDC_BASE, payTo: WALLET, amount: payload.authorization.value, ...accepted } }) }
}
export const pay = (key: string, headers: Record<string, string>, options: Options = {}) => send('POST', '/v1/deposit', { key, headers, ...options })
export const paths = () => facilitator.calls.map((call) => call.path)

/** A D1 that throws for the statements `broken` picks. */
export function flaky(broken: (sql: string) => boolean): BillingDb {
  return {
    prepare(sql) {
      if (broken(sql)) throw new Error('D1_ERROR: internal detail')
      return db.prepare(sql)
    },
    batch: (statements) => db.batch(statements),
  }
}
export const down = () => flaky(() => true)

/** A D1 whose statements that `held` picks answer only after `gate`. Nothing is lost: they run late, as a slow D1 would. */
export function slow(held: (sql: string) => boolean, gate: Promise<unknown>): BillingDb {
  const wrap = (statement: BillingStatement): BillingStatement => ({
    bind: (...values) => wrap(statement.bind(...values)),
    run: async <T>() => { await gate; return statement.run<T>() },
  })
  return { prepare: (sql) => (held(sql) ? wrap(db.prepare(sql)) : db.prepare(sql)), batch: (statements) => db.batch(statements) }
}

/** The real D1, with `meanwhile` run to its end just before call number `at`. `count` says how many calls there were. */
export function interrupted(at: number, meanwhile: () => Promise<void>): { store: BillingDb; count: () => number } {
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
export function gate<T = void>() {
  let open!: (value: T) => void
  const promise = new Promise<T>((resolve) => { open = resolve })
  return { promise, open }
}
