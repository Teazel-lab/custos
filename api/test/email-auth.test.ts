import { describe, expect, it, vi } from 'vitest'
import { hashKey } from '../src/billing/accounts'
import { codeEmail, newCode, normalizeEmail } from '../src/billing/email'
import worker from '../src/index'
import { EMAIL, lastCode, mailEnv, mailer, mails, post, sha256, signInWith, start, verify, wrong } from './auth-harness'
import { balance, check, db, down, emptyDb, env, migrate, newAccount, off, send, set, START, tool, TX, type Json } from './billing-harness'

const rows = async (table: string) => (await db.prepare(`SELECT * FROM ${table}`).run<Json>()).results
const logged = () => JSON.stringify([...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls])

describe('migration 0003', () => {
  it('fits a database in use and only adds tables', async () => {
    const old = emptyDb()
    await migrate(old, '0001_billing.sql')
    await migrate(old, '0002_subscriptions.sql')
    const key = `custos_${'a1'.repeat(12)}_${'b2'.repeat(32)}`
    await old.prepare('INSERT INTO accounts (id, key_hash, created_at, remind_after, prepaid_micros) VALUES (?1, ?2, 5, 6, 10000)').bind(`acct_${'a1'.repeat(12)}`, await hashKey(key)).run()
    const dump = async () => (await old.prepare('SELECT * FROM accounts').run()).results
    const before = await dump()
    await migrate(old, '0003_oauth_and_email_auth.sql')
    expect(await dump()).toEqual(before)
    expect((await send('GET', '/v1/account', { key, env: env({ BILLING_DB: old }) })).body.prepaidChecks).toBe(2)
  })
})

describe('POST /v1/auth/email/start', () => {
  it('emails six digits, stores only a hash, and gives the code to nobody else', async () => {
    const { status, body, headers } = await start('  Ada@Example.COM ')
    expect(status).toBe(200)
    expect(body).toEqual({ sent: true, expiresInSeconds: 600 })
    expect(headers.get('cache-control')).toBe('no-store')
    expect(mails).toHaveLength(1)
    expect(mails[0]!.headers.get('authorization')).toBe('Bearer re_test')
    expect(mails[0]!.body).toMatchObject({ from: 'Custos Protocol <hello@custosprotocol.com>', to: [EMAIL] })
    const code = lastCode()
    expect(mails[0]!.body.html).toContain(code)
    const [row] = await rows('email_otp_codes')
    expect(row).toMatchObject({ email: EMAIL, attempts: 0, used_at: null, expires_at: new Date(START + 600_000).toISOString() })
    expect(row!.code_hash).toBe(sha256(`${row!.id}:${EMAIL}:${code}`))
    expect(JSON.stringify(row)).not.toContain(`"${code}"`)
    expect(logged()).not.toContain(code)
  })

  it('writes an email without dashes that claims no more than Custos does', () => {
    const { subject, text, html } = codeEmail('123456')
    for (const part of [subject, text, html.replace(/<[^>]+>/g, ' ')]) {
      expect(part).not.toMatch(/[-‒-―]/)
      expect(part).not.toMatch(/\bblock/i)
    }
    expect(text).toContain('10 minutes')
  })

  it('draws every code with the same chance', () => {
    const draws = [0xffff_ffff, 4_294_000_000, 4_293_999_999]
    expect(newCode(() => draws.shift()!)).toBe('999999')
    expect(newCode(() => 7)).toBe('000007')
    for (let i = 0; i < 200; i += 1) expect(newCode()).toMatch(/^\d{6}$/)
  })

  it('takes plain addresses only', async () => {
    expect(normalizeEmail(' A.b+c@Sub.Example.co ')).toBe('a.b+c@sub.example.co')
    expect((await post('/v1/auth/email/start', {})).status).toBe(400)
    const bad = [null, 5, '', 'ada', 'ada@', '@example.com', 'ada@example', 'a b@example.com', 'a..b@example.com', '.a@example.com', 'ada@-x.com', 'Ada <ada@example.com>',
      'a@b.com,c@d.com', 'a@b.com\nbcc:c@d.com', 'K@example.com', `${'a'.repeat(65)}@example.com`, `a@${'b'.repeat(60)}.${'c.'.repeat(120)}com`]
    for (const email of bad) expect((await start(email)).status, String(email)).toBe(400)
    expect(mails).toEqual([])
    expect((await post('/v1/auth/email/start', { email: EMAIL, extra: 1 })).status).toBe(400)
  })

  it('fails closed without a mail key or a database', async () => {
    for (const key of [undefined, '', ' ']) expect((await start(EMAIL, { env: env({ RESEND_API_KEY: key }) })).status).toBe(503)
    expect((await start(EMAIL, { env: mailEnv({ BILLING_DB: undefined }) })).status).toBe(503)
    expect((await start(EMAIL, { env: mailEnv({ BILLING_DB: down() }) })).status).toBe(503)
    expect((await start(EMAIL, { env: off({ RESEND_API_KEY: 'x' }) })).status).toBe(404)
    expect(mails).toEqual([])
    expect(await rows('email_otp_codes')).toEqual([])
  })

  it('says so when the email cannot be sent, without the address or the code in the log', async () => {
    mailer.answer = () => Response.json({ message: `no such ${EMAIL}` }, { status: 422 })
    expect(await start()).toMatchObject({ status: 502, body: { code: 'email_not_sent' } })
    mailer.answer = () => Promise.reject(new Error(EMAIL))
    expect((await start()).status).toBe(502)
    expect(logged()).not.toContain(EMAIL)
    expect(logged()).not.toContain(lastCode())
  })

  it('limits codes per address in 15 minutes and in a day, also when requests race, and requests per IP address', async () => {
    const statuses = (await Promise.all(Array.from({ length: 8 }, () => start()))).map(({ status }) => status).sort()
    expect(statuses).toEqual([200, 200, 200, 200, 200, 429, 429, 429])
    expect((await start('other@example.com')).status).toBe(200)
    let sent = 5
    for (let hour = 1; hour <= 5; hour += 1) {
      vi.setSystemTime(START + hour * 3_600_000)
      for (let i = 0; i < 5; i += 1) if ((await start()).status === 200) sent += 1
    }
    expect(sent).toBe(20)
    vi.setSystemTime(START + 30 * 3_600_000)
    expect((await start()).status).toBe(200)
    const limited = { env: mailEnv({ ACCOUNT_LIMIT: { limit: async () => ({ success: false }) } }) }
    expect((await start(EMAIL, limited)).status).toBe(429)
    expect((await verify('123456', {}, limited)).status).toBe(429)
  })
})

describe('POST /v1/auth/email/verify', () => {
  it('creates a free account once, and signs in to the same one later', async () => {
    const first = await signInWith()
    expect(Object.keys(first).sort()).toEqual(['account', 'accountId', 'email', 'expiresAt', 'sessionToken'])
    expect(first).toMatchObject({ email: EMAIL, expiresAt: new Date(START + 7 * 86_400_000).toISOString(), account: { accountId: first.accountId, freeMonthlyRemaining: 25, plan: null } })
    expect(first.sessionToken).toMatch(/^custos_web_[0-9a-f]{64}$/)
    const [session] = await rows('web_sessions')
    expect(session!.token_hash).toBe(sha256(first.sessionToken))
    expect(JSON.stringify(await rows('web_sessions'))).not.toContain(first.sessionToken)
    expect(first.account).toEqual(await balance(first.sessionToken))
    const again = await signInWith()
    expect(again.accountId).toBe(first.accountId)
    expect(again.sessionToken).not.toBe(first.sessionToken)
    expect(await rows('accounts')).toHaveLength(1)
  })

  it('has no-store on the answer', async () => {
    await start()
    expect((await verify(lastCode())).headers.get('cache-control')).toBe('no-store')
  })

  it('uses a code once, also when requests race', async () => {
    await start()
    const code = lastCode()
    const statuses = (await Promise.all([verify(code), verify(code), verify(code)])).map(({ status }) => status).sort()
    expect(statuses).toEqual([200, 400, 400])
    expect((await verify(code)).body.code).toBe('invalid_code')
    expect(await rows('web_sessions')).toHaveLength(1)
  })

  it('accepts the right code on the fifth try and never after it', async () => {
    await start()
    let code = lastCode()
    for (let i = 0; i < 4; i += 1) expect((await verify(wrong(code))).status).toBe(400)
    expect((await verify(code)).status).toBe(200)
    await start()
    code = lastCode()
    // All at once: no more than five are compared, whatever the order.
    await Promise.all(Array.from({ length: 9 }, () => verify(wrong(code))))
    expect((await rows('email_otp_codes')).at(-1)).toMatchObject({ attempts: 5 })
    expect((await verify(code)).status).toBe(400)
  })

  it('refuses an expired code, a replaced code, and the code of another address', async () => {
    await start()
    const first = lastCode()
    vi.setSystemTime(START + 600_000)
    expect((await verify(first)).status).toBe(400)
    await start()
    const second = lastCode()
    await start()
    const third = lastCode()
    if (second !== third) expect((await verify(second)).status).toBe(400)
    await start('other@example.com')
    expect((await verify(third)).status).toBe(200)
    // Using the last code does not bring an older one back.
    if (second !== third) expect((await verify(second)).status).toBe(400)
  })

  it('gives the same answer for a wrong code and an address without one', async () => {
    await start()
    const known = await verify(wrong(lastCode()))
    const unknown = await verify('123456', { email: 'nobody@example.com' })
    expect([unknown.status, unknown.body]).toEqual([known.status, known.body])
    for (const bad of [undefined, 123456, '12345', '1234567', '12345a']) expect((await verify(bad)).status).toBe(400)
    expect((await rows('email_otp_codes'))[0]).toMatchObject({ attempts: 1 })
  })

  it('links the address to the account of an existing key', async () => {
    const { id, key } = await newAccount()
    await set(id, 'prepaid_micros = 1000000')
    const linked = await signInWith(EMAIL, { existingApiKey: key })
    expect(linked).toMatchObject({ accountId: id, account: { prepaidChecks: 200 } })
    expect((await signInWith()).accountId).toBe(id)
    // The same key again is fine.
    expect((await signInWith(EMAIL, { existingApiKey: key })).accountId).toBe(id)
    expect((await balance(key)).accountId).toBe(id)
    expect(await rows('accounts')).toHaveLength(1)
  })

  it('answers 409 when the address belongs to another account, and changes nothing', async () => {
    const mine = await signInWith()
    const { key } = await newAccount()
    await start()
    const refused = await verify(lastCode(), { existingApiKey: key })
    expect(refused).toMatchObject({ status: 409, body: { code: 'email_already_linked' } })
    expect(refused.body).not.toHaveProperty('sessionToken')
    expect((await signInWith()).accountId).toBe(mine.accountId)
  })

  it('keeps the code when the existing key is wrong, and never lets an extra key become an owner', async () => {
    const { id, key } = await newAccount()
    await set(id, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + 86_400_000}`)
    const extra = (await post('/v1/account/keys', {}, key)).body.apiKey as string
    await start()
    const code = lastCode()
    expect((await verify(code, { existingApiKey: `0x${'1'.repeat(64)}` })).status).toBe(400)
    expect((await verify(code, { existingApiKey: `custos_${'0'.repeat(24)}_${'0'.repeat(64)}` })).status).toBe(401)
    expect(await verify(code, { existingApiKey: extra })).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    expect((await rows('email_otp_codes'))[0]).toMatchObject({ attempts: 0 })
    expect((await verify(code, { existingApiKey: key })).body.accountId).toBe(id)
  })
})

describe('a website session', () => {
  it('is the owner on the account routes', async () => {
    const { sessionToken: key, accountId } = await signInWith()
    expect((await balance(key)).apiKeys).toHaveLength(1)
    expect((await send('GET', '/v1/account/keys', { key })).body.accountId).toBe(accountId)
    expect((await post('/v1/deposit', { amountUsd: '5' }, key)).status).toBe(402)
    expect((await post('/v1/subscribe', { plan: 'team' }, key)).status).toBe(402)
    await set(accountId, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + 86_400_000}`)
    const made = await post('/v1/account/keys', { name: 'agent' }, key)
    expect(made.status).toBe(201)
    expect((await check(made.body.apiKey)).status).toBe(200)
    expect((await send('DELETE', `/v1/account/keys/${made.body.id}`, { key })).status).toBe(200)
  })

  it('runs no checks and opens no hosted MCP', async () => {
    const { sessionToken: key } = await signInWith()
    expect(await check(key)).toMatchObject({ status: 401, body: { code: 'invalid_api_key' } })
    expect((await tool('custos_check', TX, key)).ok).toBe(false)
    expect((await tool('custos_balance', {}, key)).ok).toBe(false)
  })

  it('ends with a sign out, and after seven days', async () => {
    const [one, two] = [await signInWith(), await signInWith()]
    expect(await post('/v1/auth/logout', undefined, one.sessionToken)).toMatchObject({ status: 200, body: { signedOut: true } })
    expect((await post('/v1/auth/logout', undefined, one.sessionToken)).status).toBe(200)
    for (const [method, path] of [['GET', '/v1/account'], ['GET', '/v1/account/keys'], ['POST', '/v1/deposit'], ['POST', '/oauth/approve']] as const) {
      expect(await send(method, path, { key: one.sessionToken, env: mailEnv() }), path).toMatchObject({ status: 401, body: { code: 'invalid_session' } })
    }
    expect((await send('GET', '/v1/account', { key: two.sessionToken })).status).toBe(200)
    vi.setSystemTime(START + 7 * 86_400_000)
    expect((await send('GET', '/v1/account', { key: two.sessionToken })).status).toBe(401)
    const { key } = await newAccount()
    for (const other of [undefined, key]) expect((await post('/v1/auth/logout', undefined, other)).status).toBe(401)
    expect((await balance(key)).accountId).toBeDefined()
  })
})

describe('cleanup', () => {
  it('deletes what nobody can use any more, once an hour', async () => {
    await signInWith()
    const run = async (time: number) => {
      const work: Promise<unknown>[] = []
      worker.scheduled({ scheduledTime: time } as ScheduledController, env() as unknown as Env, { waitUntil: (item: Promise<unknown>) => void work.push(item) } as unknown as ExecutionContext)
      await Promise.all(work)
    }
    const later = START + 8 * 86_400_000
    await run(later + 300_000)
    expect(await rows('web_sessions')).toHaveLength(1)
    await run(later)
    expect([await rows('web_sessions'), await rows('email_otp_codes')]).toEqual([[], []])
    expect(await rows('account_emails')).toHaveLength(1)
  })
})
