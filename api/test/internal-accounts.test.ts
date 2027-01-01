import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { findPlan } from '../src/billing/config'
import type { BillingDb } from '../src/billing/store'
import { approval, connectApp, EMAIL, lastCode, mailEnv, mails, post, registerApp, signInWith, start, verify } from './auth-harness'
import {
  balance, check, checkSignature, DAY, db, down, emptyDb, env, interrupted, METERED, migrate, MIGRATIONS, newAccount, pay, row, rpcCall, send, set, SIGNATURE, START, tool, TX, useFree, v1,
  type Json,
} from './billing-harness'

const no = { limit: async () => ({ success: false }) }
const broken = { limit: () => Promise.reject(new Error('x')) }
/** Counts like the Workers binding: `max` calls per key pass. */
function limiter(max: number) {
  const used = new Map<string, number>()
  return { used, limit: async ({ key }: { key: string }) => { used.set(key, (used.get(key) ?? 0) + 1); return { success: used.get(key)! <= max } } }
}

/** The real D1, with the number of statements that were prepared. */
function counted(): { store: BillingDb; statements: () => number } {
  let prepared = 0
  return { store: { prepare: (sql) => { prepared += 1; return db.prepare(sql) }, batch: (statements) => db.batch(statements) }, statements: () => prepared }
}

/** Marked as the owner does it: by hand in D1. */
async function internalAccount() {
  const account = await newAccount()
  await set(account.id, 'internal = 1')
  return account
}

const FREE = { source: 'unmetered', internal: true }
const codeFor = (email: string): string => /^\d{6}$/m.exec(mails.filter((mail) => mail.body.to[0] === email).at(-1)!.body.text as string)![0]

describe('migration 0006', () => {
  it('fits a database in use, makes nobody internal, and takes only 0 and 1', async () => {
    expect(MIGRATIONS[5]).toBe('0006_internal_accounts.sql')
    const old = emptyDb()
    for (const file of MIGRATIONS.slice(0, 5)) await migrate(old, file)
    await old.prepare("INSERT INTO accounts (id, key_hash, created_at, remind_after, prepaid_micros) VALUES ('acct_a', 'h', 5, 6, 10000)").run()
    const all = async () => (await old.prepare('SELECT * FROM accounts').run<Json>()).results
    const before = await all()
    await migrate(old, '0006_internal_accounts.sql')
    expect(await all()).toEqual(before.map((item) => ({ ...item, internal: 0 })))
    for (const bad of ['2', '-1', 'NULL', "'yes'"]) await expect(old.prepare(`UPDATE accounts SET internal = ${bad}`).run(), bad).rejects.toThrow()
    const sql = readFileSync('migrations/0006_internal_accounts.sql', 'utf8').replace(/--.*$/gm, '')
    expect(sql).not.toMatch(/\b(?:UPDATE|INSERT)\b/i)
  })
})

describe('checks of an internal account', () => {
  it.each(METERED)('%s: gives the normal verdict with nothing left, and takes nothing', async (_name, run) => {
    const [{ id, key }, other] = [await internalAccount(), await newAccount()]
    await useFree(id)
    const before = await row(id)
    expect(before).toMatchObject({ free_used: 25, prepaid_micros: 0, plan: null })
    for (let i = 0; i < 3; i += 1) {
      const result = await run(key)
      expect(result.ok).toBe(true)
      expect(result.billing).toEqual(FREE)
      const { billing: _mine, ...mine } = result.result
      const { billing: _charged, ...charged } = (await run(other.key)).result
      expect(mine).toHaveProperty('verdict')
      expect(mine).toEqual(charged)
    }
    // Recorded like any other check, and nothing else changed.
    expect(await row(id)).toEqual({ ...before, last_check_at: START, remind_after: START + 30 * DAY })
    expect((await row(other.id)).free_used).toBe(3)
  })

  it('leaves a plan, free checks and a prepaid balance alone', async () => {
    const { id, key } = await internalAccount()
    await set(id, `plan = 'team', plan_checks = 7, plan_expires_at = ${START + DAY}, prepaid_micros = 5000, credited_micros = 5000`)
    const before = await row(id)
    for (let i = 0; i < 4; i += 1) expect((await check(key)).body.billing).toEqual(FREE)
    expect(await row(id)).toEqual({ ...before, last_check_at: START, remind_after: START + 30 * DAY })
  })

  it('goes on with its own balance once the flag is off, also when that happens during a check', async () => {
    const { id, key } = await internalAccount()
    expect((await check(key)).body.billing).toEqual(FREE)
    // Call 1 reads the account and call 2 records the check.
    const { store } = interrupted(2, async () => { await set(id, 'internal = 0') })
    expect((await check(key, { env: env({ BILLING_DB: store }) })).body.billing).toMatchObject({ source: 'free', freeMonthlyRemaining: 24 })
    await useFree(id)
    expect((await check(key)).status).toBe(402)
  })

  it('is not refused when the flag is set while its check is being refused', async () => {
    const { id, key } = await newAccount()
    await useFree(id)
    const refused = interrupted(0, async () => {})
    expect((await check(key, { env: env({ BILLING_DB: refused.store }) })).status).toBe(402)
    // The last call of a refused check reads the account once more.
    const { store } = interrupted(refused.count(), async () => { await set(id, 'internal = 1') })
    expect(await check(key, { env: env({ BILLING_DB: store }) })).toMatchObject({ status: 200, body: { billing: FREE } })
    expect(await row(id)).toMatchObject({ free_used: 25, prepaid_micros: 0, last_check_at: START })
  })

  it('gives back the times and no credit when a check has no verdict', async () => {
    const { id, key } = await internalAccount()
    const before = await row(id)
    expect((await check(key, { body: { ...TX, to: 'nonsense' } })).status).toBe(400)
    expect(await row(id)).toEqual(before)
  })

  it('works for an app connected with OAuth, and still needs a valid key', async () => {
    const { id, key } = await internalAccount()
    await useFree(id)
    const { access } = await connectApp(key)
    expect((await check(access)).body.billing).toEqual(FREE)
    expect((await check(`${key.slice(0, -1)}${key.endsWith('0') ? '1' : '0'}`)).status).toBe(401)
  })

  it('counts in the public statistics like any other check', async () => {
    const names = async (key: string) => {
      const use = env()
      await check(key, { env: use })
      // The number at the end is a shard, picked at random.
      return [...(use.CACHE as unknown as { store: Map<string, string> }).store.keys()].filter((name) => name.startsWith('stats:')).map((name) => name.replace(/\d+$/, 'n')).sort()
    }
    const [internal, normal] = [await names((await internalAccount()).key), await names((await newAccount()).key)]
    expect(internal).toContain('stats:checks:n')
    expect(internal).toEqual(normal)
  })
})

describe('the rate limit of an internal account', () => {
  const bindings = (internal: Json | undefined, extra: Json = {}) =>
    env({ CHECK_LIMIT: no, MCP_LIMIT: no, ACCOUNT_LIMIT: limiter(1e9), STATS_LIMIT: limiter(1e9), COMPANY_LIMIT: limiter(1e9), INTERNAL_LIMIT: internal as never, ...extra })

  it('is bound with 3000 a minute in its own namespace', () => {
    const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, '')) as Json
    expect(config.ratelimits.find((item: Json) => item.name === 'INTERNAL_LIMIT')).toEqual({ name: 'INTERNAL_LIMIT', namespace_id: '1010', simple: { limit: 3_000, period: 60 } })
  })

  it.each(METERED)('%s: passes a used up limit per IP address, and is counted per account', async (_name, run) => {
    const [a, b, normal] = [await internalAccount(), await internalAccount(), await newAccount()]
    const internal = limiter(2)
    const use = { env: bindings(internal) }
    const passed: boolean[] = []
    for (let i = 0; i < 3; i += 1) passed.push((await run(a.key, use)).ok)
    expect(passed).toEqual([true, true, false])
    expect((await run(a.key, use)).message).toContain('Rate limit exceeded.')
    // Another internal account at the same address has its own room, and a normal one gets none.
    expect((await run(b.key, use)).ok).toBe(true)
    expect((await run(normal.key, use)).message).toContain('Rate limit exceeded.')
    // The fourth check found the lookups of the account used up too, so it did not get as far as the count.
    expect([a, b, normal].map(({ id }) => internal.used.get(id))).toEqual([3, 1, undefined])
    expect([a, b, normal].map(({ id }) => internal.used.get(`lookup:${id}`))).toEqual([3, undefined, undefined])
  })

  it('counts every check once, also those that the limit per IP address lets through, from all addresses together', async () => {
    const { id, key } = await internalAccount()
    const internal = limiter(4)
    const use = bindings(internal, { CHECK_LIMIT: limiter(1) })
    const statuses: number[] = []
    for (const ip of ['1.1.1.1', '1.1.1.1', '2.2.2.2', '2.2.2.2', '3.3.3.3']) statuses.push((await check(key, { env: use, headers: { 'CF-Connecting-IP': ip } })).status)
    expect(statuses).toEqual([200, 200, 200, 200, 429])
    expect(internal.used.get(id)).toBe(5)
  })

  it('answers a used up ceiling with a 429, and records no check', async () => {
    const { id, key } = await internalAccount()
    const before = await row(id)
    expect(await check(key, { env: bindings(no, { CHECK_LIMIT: limiter(1) }) })).toMatchObject({ status: 429, body: { error: 'Rate limit exceeded.', code: 'rate_limited' } })
    expect(await row(id)).toEqual(before)
  })

  it.each(['custos_check', 'custos_check_signature'])('%s says not to sign when the ceiling is used up', async (name) => {
    const { key } = await internalAccount()
    const args = name === 'custos_check' ? TX : SIGNATURE
    // Refused by the count of the account alone: the limit per IP address has room.
    expect(await tool(name, args, key, { env: bindings(no, { MCP_LIMIT: limiter(1) }) }))
      .toMatchObject({ ok: false, message: `Rate limit exceeded. Wait a minute and call ${name} again. Do not sign until a check returns.` })
  })

  it('gives the whole ceiling to one address, and takes none of the lookups that COMPANY_LIMIT allows it', async () => {
    const { id, key } = await internalAccount()
    const [internal, company] = [limiter(20), limiter(5)]
    const use = bindings(internal, { CHECK_LIMIT: limiter(2), COMPANY_LIMIT: company })
    const statuses: number[] = []
    for (let i = 0; i < 25; i += 1) statuses.push((await check(key, { env: use, headers: { 'CF-Connecting-IP': '1.1.1.1' } })).status)
    expect(statuses).toEqual([...Array(20).fill(200), ...Array(5).fill(429)])
    expect(internal.used.get(id)).toBeGreaterThanOrEqual(20)
    expect(company.used.size).toBe(0)
  })

  it('passes an address whose lookups are used up once its key was seen, and nobody else does', async () => {
    const { key } = await internalAccount()
    const team = await newAccount()
    await set(team.id, `plan = 'team', plan_checks = 9, plan_expires_at = ${START + DAY}`)
    const use = { env: bindings(limiter(3_000), { COMPANY_LIMIT: no, TEAM_LIMIT: limiter(300) }) }
    // The gap that is left: a Worker instance that has not seen the key yet cannot tell it from a made up one.
    expect((await check(key, use)).status).toBe(429)
    expect((await check(key)).status).toBe(200)
    expect((await check(team.key)).status).toBe(200)
    expect((await check(key, use)).status).toBe(200)
    expect((await check(team.key, use)).status).toBe(429)
  })

  it('forgets a key whose flag is off or that was rotated, after one lookup', async () => {
    const [ended, rotated] = [await internalAccount(), await internalAccount()]
    for (const { key } of [ended, rotated]) expect((await check(key)).status).toBe(200)
    await set(ended.id, 'internal = 0')
    expect((await post('/v1/account/keys/primary/rotate', {}, rotated.key)).status).toBe(200)
    for (const { id, key } of [ended, rotated]) {
      const internal = limiter(3_000)
      const { store, statements } = counted()
      const use = { env: bindings(internal, { COMPANY_LIMIT: no, BILLING_DB: store }) }
      for (let i = 0; i < 5; i += 1) expect((await check(key, use)).status).toBe(429)
      expect(statements()).toBe(1)
      expect(internal.used).toEqual(new Map([[`lookup:${id}`, 1]]))
    }
  })

  it('without the binding, or when it fails, counts the account on COMPANY_LIMIT', async () => {
    for (const internal of [undefined, broken]) {
      const { id, key } = await internalAccount()
      const company = limiter(2)
      const shared = { limit: async (options: { key: string }) => (options.key === id ? company.limit(options) : { success: true }) }
      const use = { env: bindings(internal, { COMPANY_LIMIT: shared }) }
      const statuses: number[] = []
      for (let i = 0; i < 3; i += 1) statuses.push((await check(key, use)).status)
      expect(statuses).toEqual([200, 200, 429])
      expect(company.used).toEqual(new Map([[id, 3]]))
    }
  })

  it('without any binding it has the standard limit, like everybody', async () => {
    const { key } = await internalAccount()
    const use = { env: bindings(undefined, { COMPANY_LIMIT: undefined, CHECK_LIMIT: limiter(1) }) }
    expect([(await check(key, use)).status, (await check(key, use)).status]).toEqual([200, 429])
  })

  it('leaves the standard limit when D1 does not answer', async () => {
    const { key } = await internalAccount()
    expect((await check(key, { env: bindings(limiter(9), { BILLING_DB: down() }) })).status).toBe(429)
    expect((await check(key, { env: bindings(limiter(9), { BILLING_DB: down(), CHECK_LIMIT: limiter(1) }) })).body.billing).toEqual({ source: 'unmetered' })
  })

  it('never counts another account, and costs it no extra D1 call', async () => {
    const { key } = await newAccount()
    const touched = vi.fn(async () => ({ success: true }))
    const { store, count } = interrupted(0, async () => {})
    expect((await check(key, { env: env({ BILLING_DB: store, INTERNAL_LIMIT: { limit: touched } }) })).body.billing).toMatchObject({ source: 'free' })
    expect(count()).toBe(2)
    expect(touched).not.toHaveBeenCalled()
  })
})

/**
 * INTERNAL_LIMIT is for internal accounts only. Everybody else gets the answers and the D1 use of a Worker without it.
 * The numbers are written out: they are what these callers caused before there were internal accounts.
 */
describe('the D1 use of everybody else', () => {
  const [LET_THROUGH, LOOKUPS, REQUESTS] = [2, 5, 30]
  const hex = (i: number, length: number) => i.toString(16).padStart(length, '0')
  const subscribed = async (plan: string) => {
    const { id, key } = await newAccount()
    await set(id, `plan = '${plan}', plan_checks = 1000, plan_expires_at = ${START + DAY}`)
    return key
  }

  // Statements: 3 to look up an unknown key, 1 for a known one or a token, and 1 more to charge a check.
  it.each<[string, number, number, () => Promise<(i: number) => string>]>([
    ['made up keys', 0, 7 * 3, async () => (i) => `custos_${hex(i, 24)}_${hex(i, 64)}`],
    ['made up tokens', 0, 7, async () => (i) => `custos_oat_${hex(i, 64)}`],
    ['the public part of an internal key with made up secrets', 0, 7, async () => {
      const { key } = await internalAccount()
      expect((await check(key)).status).toBe(200)
      return (i) => `${key.slice(0, -64)}${hex(i, 64)}`
    }],
    ['a free account', 2, 2 * 2 + 5, async () => { const { key } = await newAccount(); return () => key }],
    ['a team account over its limit', 5, 2 * 2 + 3 * 3 + 2, async () => { const key = await subscribed('team'); return () => key }],
  ])('%s: no more than before', async (_name, passed, expected, caller) => {
    // An internal account is at work at the same address, in the same Worker instance.
    const own = await internalAccount()
    expect((await check(own.key)).status).toBe(200)
    const keyOf = await caller()
    for (const INTERNAL_LIMIT of [undefined, limiter(3_000)]) {
      const { store, statements } = counted()
      const use = env({ CHECK_LIMIT: limiter(LET_THROUGH), COMPANY_LIMIT: limiter(LOOKUPS), TEAM_LIMIT: limiter(3), INTERNAL_LIMIT, BILLING_DB: store })
      const statuses: number[] = []
      for (let i = 0; i < REQUESTS; i += 1) statuses.push((await check(keyOf(i), { env: use })).status)
      expect(statuses.filter((status) => status === 200)).toHaveLength(passed)
      expect(statuses.slice(LET_THROUGH + LOOKUPS)).toEqual(Array(REQUESTS - LET_THROUGH - LOOKUPS).fill(429))
      expect(statements()).toBe(expected)
      // And none of it takes room from the internal account.
      if (INTERNAL_LIMIT) {
        expect(INTERNAL_LIMIT.used.size).toBe(0)
        expect((await check(own.key, { env: use })).status).toBe(200)
      }
    }
  })
})

describe('what an internal account sees', () => {
  it('has internal: true in the balance over REST and MCP, and nobody else has the field', async () => {
    const [{ id, key }, normal] = [await internalAccount(), await newAccount()]
    await useFree(id)
    expect(await balance(key)).toMatchObject({ accountId: id, internal: true, plan: null, freeMonthlyRemaining: 0, totalChecksRemaining: 0 })
    expect((await send('GET', '/v1/balance', { key })).body.internal).toBe(true)
    expect((await tool('custos_balance', {}, key)).result.internal).toBe(true)
    expect(await balance(normal.key)).not.toHaveProperty('internal')
    expect((await tool('custos_balance', {}, normal.key)).result).not.toHaveProperty('internal')
    expect((await check(normal.key)).body.billing).not.toHaveProperty('internal')
  })

  it('is in the schemas of the hosted tools, as an optional field', async () => {
    const { tools } = (await rpcCall('tools/list', {})).result as { tools: Json[] }
    const schema = (name: string) => tools.find((item) => item.name === name)!.outputSchema
    for (const place of [schema('custos_balance'), schema('custos_check').properties.billing, schema('custos_check_signature').properties.billing]) {
      expect(place.properties.internal.type).toBe('boolean')
      expect(place.required).not.toContain('internal')
    }
  })
})

describe('who can set the flag', () => {
  const flag = async (id: string) => (await row(id)).internal

  it('no request can: a body, a query or a header with it changes nothing', async () => {
    const { id, key } = await newAccount()
    const client = await registerApp()
    // Each body is sent with the extra field, so a route that reads bodies strictly refuses it, and none may take it.
    const routes: [string, string, Json][] = [
      ['POST', '/v1/accounts', {}],
      ['POST', '/v1/deposit', { amountUsd: '1' }],
      ['POST', '/v1/subscribe', { plan: 'team' }],
      ['POST', '/v1/deposit/transfer', { amountUsd: '1' }],
      ['POST', '/v1/subscribe/transfer', { plan: 'team' }],
      ['POST', '/v1/account/keys', { name: 'a' }],
      ['POST', '/v1/account/keys/primary/rotate', {}],
      ['POST', '/v1/account/code', { action: 'recover' }],
      ['POST', '/v1/account/recover', {}],
      ['POST', '/v1/account/emails/change', { email: EMAIL, newEmail: 'b@example.com', code: '000000', newCode: '000000' }],
      ['POST', '/v1/account/emails/remove', { email: EMAIL, code: '000000' }],
      ['POST', '/v1/auth/email/start', { email: EMAIL }],
      ['POST', '/v1/auth/email/verify', { email: EMAIL, code: '000000' }],
      ['POST', '/v1/auth/logout/all', {}],
      ['POST', '/oauth/register', { client_name: 'x', redirect_uris: ['https://app.example/callback'] }],
      ['POST', '/oauth/approve', approval(client)],
      ['PATCH', '/v1/account', {}],
      ['PUT', '/v1/account', {}],
      ['POST', '/v1/account', {}],
      ['POST', '/check', TX],
    ]
    for (const [method, path, body] of routes) {
      for (const extra of [{ internal: 1 }, { internal: true }, { account: { internal: 1 } }]) {
        await send(method, `${path}?internal=1`, { key, body: { ...body, ...extra }, headers: { 'x-internal': '1', internal: '1' }, env: mailEnv() })
      }
    }
    // The query and the headers alone, on a request that is otherwise good.
    expect((await send('POST', '/v1/accounts?internal=1', { headers: { 'x-internal': '1' } })).status).toBe(201)
    for (const path of ['/v1/account?internal=1', '/v1/balance?internal=true', '/v1/account/keys?internal=1']) await send('GET', path, { key, env: mailEnv() })
    for (const name of ['custos_balance', 'custos_deposit', 'custos_plans', 'custos_subscribe', 'custos_keys', 'custos_check']) await tool(name, { internal: 1 }, key)
    const flags = (await db.prepare('SELECT internal FROM accounts').run<{ internal: number }>()).results.map((item) => item.internal)
    expect(flags.length).toBeGreaterThan(1)
    expect(new Set(flags)).toEqual(new Set([0]))
    expect((await send('POST', '/v1/accounts', { body: { internal: 1 } })).status).toBe(400)
    expect(await flag(id)).toBe(0)
  })

  it('no statement in the Worker writes the column', () => {
    const walk = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? walk(join(folder, entry.name)) : [join(folder, entry.name)]))
    // Every quoted text in the source that names both the table and the column.
    const statements = walk('src').filter((file) => file.endsWith('.ts'))
      .flatMap((file) => [...readFileSync(file, 'utf8').matchAll(/'[^'\n]*'|"[^"\n]*"|`[^`]*`/g)].map(([text]) => text))
      .filter((text) => /\baccounts\b/.test(text) && /\binternal\b/.test(text) && /\b(?:UPDATE|INSERT|REPLACE)\b/.test(text))
    // Only the one that records a check, where it is a condition.
    expect(statements).toEqual(["'UPDATE accounts SET last_check_at = ?2, remind_after = ?3 WHERE id = ?1 AND internal = 1 RETURNING *'"])
  })

  it.each([0, 1])('a flag of %i stays through a deposit, a plan, a rotation, an email change, a recovery and an app', async (value) => {
    const { id, key } = await newAccount()
    await set(id, `internal = ${value}`)
    const source = value ? 'unmetered' : 'plan'
    expect((await pay(key, v1())).status).toBe(200)
    expect(await flag(id)).toBe(value)
    const price = String(findPlan('team')!.priceMicros)
    expect((await send('POST', '/v1/subscribe', { key, body: { plan: 'team' }, headers: v1({ value: price }) })).status).toBe(200)
    expect(await flag(id)).toBe(value)
    expect((await post('/v1/account/keys', { name: 'a' }, key)).status).toBe(201)
    const rotated = (await post('/v1/account/keys/primary/rotate', {}, key)).body.apiKey as string
    expect(await flag(id)).toBe(value)
    expect((await check(rotated)).body.billing.source).toBe(source)

    const session = (await signInWith(EMAIL, { existingApiKey: rotated })).sessionToken as string
    await connectApp(session)
    expect(await flag(id)).toBe(value)
    const NEW = 'new@example.com'
    expect((await post('/v1/account/code', { action: 'change', email: EMAIL, newEmail: NEW }, session)).status).toBe(200)
    expect((await post('/v1/account/emails/change', { email: EMAIL, newEmail: NEW, code: codeFor(EMAIL), newCode: codeFor(NEW) }, session)).status).toBe(200)
    expect(await flag(id)).toBe(value)
    vi.setSystemTime(START + 3_600_000)
    expect((await post('/v1/account/code', { action: 'recover' }, rotated)).status).toBe(200)
    const recovered = await post('/v1/account/recover', { code: codeFor(NEW) }, rotated)
    expect(recovered.status).toBe(200)
    expect(await flag(id)).toBe(value)
    expect((await checkSignature(recovered.body.apiKey as string)).body.billing.source).toBe(source)
  })

  it('a new account from a sign in with email is a normal one', async () => {
    await internalAccount()
    await start()
    const { body } = await verify(lastCode())
    expect(await flag(body.accountId as string)).toBe(0)
  })
})
