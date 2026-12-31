import { describe, expect, it, vi } from 'vitest'
import { insertSession } from '../src/billing/authstore'
import { codeEmail } from '../src/billing/email'
import { APP, connectApp, EMAIL, exchange, lastCode, mailEnv, mailer, mails, newCodeFor, post, refresh, registerApp, sha256, signInWith, start, verify, wrong } from './auth-harness'
import {
  balance, check, checkSignature, db, down, env, interrupted, METERED, newAccount, off, pay, row, rpcCall, send, set, START, tool, v1, type Json, type Options,
} from './billing-harness'

const OTHER = 'bob@example.com'
const NEW = 'ada.new@example.com'
const DAY = 86_400_000
const KEY = /^custos_[0-9a-f]{24}_[0-9a-f]{64}$/
const EMAILS = '/v1/account/emails'
const SIGN_OUT = '/v1/auth/logout/all'
const rows = async (table: string) => (await db.prepare(`SELECT * FROM ${table} ORDER BY created_at`).run<Json>()).results
const team = (id: string) => set(id, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + 30 * DAY}`)
const addKey = async (key: string, name = 'agent'): Promise<{ id: string; apiKey: string }> => (await post('/v1/account/keys', { name }, key)).body as never
const rotate = (key: string | undefined, id = 'primary', options: Options = {}) => send('POST', `/v1/account/keys/${id}/rotate`, { key, ...options })
const status = async (key: string) => (await send('GET', '/v1/account', { key })).status
const addresses = async (key: string) => ((await send('GET', EMAILS, { key })).body.emails as Json[]).map((item) => item.email)
/** The code in the last mail to an address. */
const codeFor = (email: string): string => /^\d{6}$/m.exec(mails.filter((mail) => mail.body.to[0] === email).at(-1)!.body.text as string)![0]
const ask = (key: string | undefined, body: Json, options: Options = {}) => post(`${EMAILS}/code`, body, key, options)
const remove = (key: string | undefined, body: Json) => post(`${EMAILS}/remove`, body, key)
const change = (key: string | undefined, body: Json) => post(`${EMAILS}/change`, body, key)
const askedToChange = async (key: string, email = EMAIL, newEmail = NEW): Promise<Json> => {
  expect((await ask(key, { action: 'change', email, newEmail })).status).toBe(200)
  return { email, newEmail, code: codeFor(email), newCode: codeFor(newEmail) }
}
const askedToRemove = async (key: string, email = EMAIL, extra: Json = {}): Promise<Json> => {
  expect((await ask(key, { action: 'remove', email, ...extra })).status).toBe(200)
  return { email, code: codeFor((extra.codeTo as string | undefined) ?? email), ...extra }
}
/** An account with an API key and both addresses, EMAIL first. */
async function withTwoAddresses() {
  const { id, key } = await newAccount()
  const first = await signInWith(EMAIL, { existingApiKey: key })
  vi.setSystemTime(START + 1_000)
  const second = await signInWith(OTHER, { existingApiKey: key })
  return { id, key, first: first.sessionToken as string, second: second.sessionToken as string }
}
const logged = () => JSON.stringify([...vi.mocked(console.log).mock.calls, ...vi.mocked(console.error).mock.calls])

describe('POST /v1/account/keys/:id/rotate', () => {
  it('replaces the primary key at once, for the same account', async () => {
    const { id, key } = await newAccount()
    await set(id, 'prepaid_micros = 1000000')
    const before = await row(id)
    const { status: code, body, headers } = await rotate(key)
    expect(code).toBe(200)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toMatchObject({ id: 'primary', name: 'Primary key', primary: true, accountId: id, rotatedAt: new Date(START).toISOString() })
    expect(body.apiKey).toMatch(KEY)
    expect(body.apiKey).not.toBe(key)
    // The public part names the account, so it stays.
    expect(body.apiKey.split('_')[1]).toBe(key.split('_')[1])
    // No grace period, on any route or tool.
    expect(await send('GET', '/v1/account', { key })).toMatchObject({ status: 401, body: { code: 'invalid_api_key' } })
    for (const [, run] of METERED) expect((await run(key)).ok).toBe(false)
    expect((await rotate(key)).status).toBe(401)
    expect((await pay(key, v1())).status).toBe(401)
    // Only the hash changed.
    expect(await row(id)).toEqual({ ...before, key_hash: sha256(body.apiKey) })
    expect((await check(body.apiKey)).status).toBe(200)
    expect((await balance(body.apiKey)).prepaidChecks).toBe(200)
    expect((await pay(body.apiKey, v1())).status).toBe(200)
  })

  it('shows the new secret once, and stores and logs only its hash', async () => {
    const { key } = await newAccount()
    const { apiKey } = (await rotate(key)).body
    const secret = (apiKey as string).split('_')[2]!
    const later = [await send('GET', '/v1/account', { key: apiKey }), await send('GET', '/v1/account/keys', { key: apiKey }), await tool('custos_keys', {}, apiKey), await rows('accounts')]
    expect(JSON.stringify(later)).not.toContain(secret)
    expect(logged()).not.toContain(secret)
  })

  it('replaces an extra key, which keeps its id, its name and its place in the order of the cap', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const one = await addKey(key, 'one')
    vi.setSystemTime(START + 1_000)
    const two = await addKey(key, 'two')
    const before = (await balance(key)).apiKeys
    const { status: code, body } = await rotate(key, one.id)
    expect([code, body.id, body.name, body.primary]).toEqual([200, one.id, 'one', false])
    expect((await check(one.apiKey)).status).toBe(401)
    expect((await check(body.apiKey)).status).toBe(200)
    expect((await check(two.apiKey)).status).toBe(200)
    expect((await balance(key)).apiKeys).toEqual(before)
    // It is still an extra key.
    expect((await rotate(body.apiKey)).body.code).toBe('primary_key_required')
    // Also at the cap, and while the key is paused.
    await set(id, `plan_expires_at = ${START}`)
    const paused = (await rotate(key, two.id)).body.apiKey as string
    expect((await check(paused)).body.code).toBe('api_key_paused')
  })

  it('gives an account that was made with email its first known primary key', async () => {
    const { sessionToken, accountId } = await signInWith()
    const { apiKey } = (await rotate(sessionToken)).body
    expect((await balance(apiKey)).accountId).toBe(accountId)
    // The sign in is not made with the key, so it goes on.
    expect(await status(sessionToken)).toBe(200)
  })

  it('is for the owner only', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    const { access } = await connectApp(key)
    const other = await newAccount()
    for (const target of ['primary', extra.id]) {
      expect((await rotate(undefined, target)).status).toBe(401)
      for (const credential of [extra.apiKey, access]) expect(await rotate(credential, target)).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    }
    // Another owner: `primary` is always their own, and the id of a foreign key looks like one that does not exist.
    const unknown = await rotate(other.key, `key_${'0'.repeat(24)}`)
    expect(unknown).toMatchObject({ status: 404, body: { code: 'key_not_found' } })
    expect((await rotate(other.key, extra.id)).body).toEqual(unknown.body)
    expect((await rotate(other.key)).body.accountId).toBe(other.id)
    for (const alive of [key, extra.apiKey]) expect((await check(alive)).status).toBe(200)
  })

  it('refuses a revoked key, a wrong id and a body with fields', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    await send('DELETE', `/v1/account/keys/${extra.id}`, { key })
    for (const target of [extra.id, id, 'nope', '%00']) expect((await rotate(key, target)).status, target).toBe(404)
    expect((await check(extra.apiKey)).status).toBe(401)
    expect((await rotate(key, 'primary', { body: { apiKey: key } })).status).toBe(400)
    expect(await status(key)).toBe(200)
    expect((await rotate(key, 'primary', { env: off() })).status).toBe(404)
    expect((await rotate(key, 'primary', { env: env({ BILLING_DB: down() }) })).body.code).toBe('billing_unavailable')
  })

  it('hands out one key that works when rotations race', async () => {
    const { sessionToken } = await signInWith()
    // Signed in before the other one, and writes after it.
    let winner = ''
    const { store } = interrupted(2, async () => { winner = (await rotate(sessionToken)).body.apiKey as string })
    expect(await rotate(sessionToken, 'primary', { env: env({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'key_changed' } })
    expect(await status(winner)).toBe(200)
    const both = await Promise.all([rotate(winner), rotate(winner)])
    const given = both.filter((item) => item.status === 200)
    expect(given).toHaveLength(1)
    expect(await status(given[0]!.body.apiKey)).toBe(200)
  })

  it('still cannot revoke the primary key, and says what to do instead', async () => {
    const { key } = await newAccount()
    expect((await send('DELETE', '/v1/account/keys/primary', { key })).body.error).toContain('/v1/account/keys/primary/rotate')
  })
})

describe('GET /v1/account/emails', () => {
  it('lists the addresses for the owner only', async () => {
    const { id, key } = await withTwoAddresses()
    const time = (ms: number) => new Date(START + ms).toISOString()
    expect(await send('GET', EMAILS, { key })).toMatchObject({
      status: 200, body: { accountId: id, emails: [{ email: EMAIL, addedAt: time(0), verifiedAt: time(0) }, { email: OTHER, addedAt: time(1_000), verifiedAt: time(1_000) }] },
    })
    await team(id)
    const { access } = await connectApp(key)
    for (const credential of [(await addKey(key)).apiKey, access]) expect((await send('GET', EMAILS, { key: credential })).status).toBe(403)
    expect((await send('GET', EMAILS)).status).toBe(401)
    const other = await newAccount()
    expect(await addresses(other.key)).toEqual([])
    // Models read the balance and the keys. The addresses are not in there.
    expect(JSON.stringify([await balance(key), await tool('custos_keys', {}, key)])).not.toContain(EMAIL)
  })
})

describe('changing the email address', () => {
  it('needs a code from each mailbox, keeps this sign in, and ends the others of the old address', async () => {
    const { sessionToken: here, accountId } = await signInWith()
    const { sessionToken: there } = await signInWith()
    const codes = await askedToChange(here)
    expect(mails.slice(-2).map((mail) => mail.body.to)).toEqual([[EMAIL], [NEW]])
    expect(await change(here, codes)).toMatchObject({ status: 200, body: { changed: true, email: NEW, sessionsEnded: 1, emails: [{ email: NEW }] } })
    expect([await status(here), await status(there)]).toEqual([200, 401])
    expect((await rows('web_sessions')).find((item) => item.revoked_at === null)).toMatchObject({ email: NEW })
    expect((await signInWith(NEW)).accountId).toBe(accountId)
    // The old address is free again, and does not open this account.
    expect((await signInWith(EMAIL)).accountId).not.toBe(accountId)
  })

  it('refuses when one of the two codes is wrong, and does not use up the other', async () => {
    const { sessionToken: key } = await signInWith()
    const codes = await askedToChange(key)
    for (const bad of [{ code: wrong(codes.code) }, { newCode: wrong(codes.newCode) }]) {
      expect(await change(key, { ...codes, ...bad })).toMatchObject({ status: 400, body: { code: 'invalid_code' } })
    }
    for (const bad of [{ code: undefined }, { newCode: '12345' }, { newCode: 123456 }]) expect((await change(key, { ...codes, ...bad })).status).toBe(400)
    expect(await addresses(key)).toEqual([EMAIL])
    expect((await change(key, codes)).status).toBe(200)
  })

  it('takes no address of another account, and tells so only to who reads that mailbox', async () => {
    const victim = await signInWith(OTHER)
    const { sessionToken: key, accountId } = await signInWith()
    const free = await ask(key, { action: 'change', email: EMAIL, newEmail: 'free@example.com' })
    const taken = await ask(key, { action: 'change', email: EMAIL, newEmail: OTHER })
    expect([taken.status, taken.body]).toEqual([free.status, free.body])
    const codes = { email: EMAIL, newEmail: OTHER, code: codeFor(EMAIL), newCode: codeFor(OTHER) }
    expect((await change(key, { ...codes, newCode: wrong(codes.newCode) })).body.code).toBe('invalid_code')
    expect(await change(key, codes)).toMatchObject({ status: 409, body: { code: 'email_already_linked' } })
    expect((await signInWith(OTHER)).accountId).toBe(victim.accountId)
    expect((await signInWith(EMAIL)).accountId).toBe(accountId)
    expect(await status(key)).toBe(200)
  })

  it('does not take an address that another account got while the change was running', async () => {
    const { sessionToken: key } = await signInWith()
    const codes = await askedToChange(key)
    const claim = async () => {
      const other = await newAccount()
      await db.prepare('INSERT INTO account_emails (email, account_id, verified_at, created_at) VALUES (?1, ?2, ?3, ?3)').bind(NEW, other.id, new Date().toISOString()).run()
    }
    // Before the last write: sign in, list, two tries, two codes used, then the change.
    const { store, count } = interrupted(7, claim)
    expect(await post(`${EMAILS}/change`, codes, key, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'email_already_linked' } })
    expect(count()).toBe(7)
    expect(await addresses(key)).toEqual([EMAIL])
    expect(await status(key)).toBe(200)
  })

  it('is refused for the same address, for one that is on the account already, and for a bad one', async () => {
    const { key } = await withTwoAddresses()
    const sent = mails.length
    expect((await ask(key, { action: 'change', email: EMAIL, newEmail: ' ADA@example.com ' })).status).toBe(400)
    expect((await ask(key, { action: 'change', email: EMAIL, newEmail: OTHER })).status).toBe(409)
    for (const body of [{ action: 'change', email: EMAIL }, { action: 'change', email: EMAIL, newEmail: 'nope' }, { action: 'swap', email: EMAIL }, { email: EMAIL }, { action: 'remove', email: EMAIL, newEmail: NEW }, { action: 'remove' }]) {
      expect((await ask(key, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(mails).toHaveLength(sent)
  })
})

describe('removing an email address', () => {
  it('needs the primary key for the last one, so an account made with email cannot lock itself out', async () => {
    const { sessionToken: here, accountId } = await signInWith()
    const { sessionToken: there } = await signInWith()
    const codes = await askedToRemove(here)
    expect(await remove(here, codes)).toMatchObject({ status: 409, body: { code: 'primary_key_needed' } })
    const foreign = await newAccount()
    expect(await remove(here, { ...codes, existingApiKey: foreign.key })).toMatchObject({ status: 403, body: { code: 'other_account_key' } })
    expect((await remove(here, { ...codes, existingApiKey: `custos_${'0'.repeat(24)}_${'0'.repeat(64)}` })).status).toBe(401)
    expect((await remove(here, { ...codes, existingApiKey: `0x${'1'.repeat(64)}` })).status).toBe(400)
    expect(await addresses(here)).toEqual([EMAIL])
    // The way out that the refusal names. The code is not used up by the refusals.
    const { apiKey } = (await rotate(here)).body
    expect(await remove(here, { ...codes, existingApiKey: apiKey })).toMatchObject({ status: 200, body: { removed: true, email: EMAIL, sessionsEnded: 1, emails: [] } })
    expect([await status(here), await status(there)]).toEqual([200, 401])
    // Without an address, the primary key signs in, works as the owner, connects apps, and can add an address again.
    expect((await balance(apiKey)).accountId).toBe(accountId)
    expect((await check((await connectApp(apiKey)).access)).status).toBe(200)
    expect((await signInWith(NEW, { existingApiKey: apiKey })).accountId).toBe(accountId)
    // The removed address is not a way in any more.
    expect((await signInWith(EMAIL)).accountId).not.toBe(accountId)
  })

  it('takes a request with the primary key as the proof that its owner has it', async () => {
    const { key, id } = await newAccount()
    await signInWith(EMAIL, { existingApiKey: key })
    expect((await remove(key, await askedToRemove(key))).status).toBe(200)
    expect(await addresses(key)).toEqual([])
    expect((await balance(key)).accountId).toBe(id)
  })

  it('needs a code also with the primary key, so a stolen key cannot take the address of the owner away', async () => {
    const { key } = await withTwoAddresses()
    expect((await remove(key, { email: EMAIL })).status).toBe(400)
    expect((await remove(key, { email: EMAIL, code: '123456' })).body.code).toBe('invalid_code')
    // The thief linked the second mailbox and can read it. Its code is not good for the older address.
    expect(await ask(key, { action: 'remove', email: EMAIL, codeTo: OTHER })).toMatchObject({ status: 403, body: { code: 'older_email_required' } })
    expect((await remove(key, { email: EMAIL, codeTo: OTHER, code: '123456' })).status).toBe(403)
    // The owner takes the mailbox of the thief away with a code to the older address.
    const { apiKey } = (await rotate(key)).body
    expect(await remove(apiKey, await askedToRemove(apiKey, OTHER, { codeTo: EMAIL }))).toMatchObject({ status: 200, body: { sessionsEnded: 1, emails: [{ email: EMAIL }] } })
    expect(await addresses(apiKey)).toEqual([EMAIL])
  })

  it('keeps the place of an address in that order when it is changed', async () => {
    const { key } = await withTwoAddresses()
    vi.setSystemTime(START + 2_000)
    expect((await change(key, await askedToChange(key))).body.emails.map((item: Json) => item.email)).toEqual([NEW, OTHER])
    expect((await ask(key, { action: 'remove', email: OTHER, codeTo: NEW })).status).toBe(200)
  })

  it('leaves one address when two removals race from a sign in that shows no key', async () => {
    const { first, second } = await withTwoAddresses()
    const [one, two] = [await askedToRemove(first, EMAIL), await askedToRemove(second, OTHER)]
    // The second one read two addresses, and the first is removed before it writes.
    const { store } = interrupted(5, async () => { expect((await remove(first, one)).status).toBe(200) })
    const late = await post(`${EMAILS}/remove`, two, second, { env: mailEnv({ BILLING_DB: store }) })
    expect(late).toMatchObject({ status: 409, body: { code: 'primary_key_needed' } })
    expect((await rows('account_emails')).map((item) => item.email)).toEqual([OTHER])
  })

  it('leaves no sign in behind when the address goes while its code is used', async () => {
    const { id } = await newAccount()
    expect(await insertSession(db, { hash: 'x', accountId: id, email: EMAIL }, START)).toBeNull()
    expect(await rows('web_sessions')).toEqual([])
  })
})

describe('codes for an email address', () => {
  it('work once', async () => {
    const { key } = await withTwoAddresses()
    const codes = await askedToRemove(key, OTHER)
    const statuses = (await Promise.all([remove(key, codes), remove(key, codes)])).map((item) => item.status).sort()
    expect(statuses[0]).toBe(200)
    expect(statuses[1]).toBeGreaterThanOrEqual(400)
    await signInWith(OTHER, { existingApiKey: key })
    expect((await remove(key, codes)).body.code).toBe('invalid_code')
    const both = await askedToChange(key)
    expect((await change(key, both)).status).toBe(200)
    expect((await change(key, { ...both, email: NEW, newEmail: EMAIL })).body.code).toBe('invalid_code')
  })

  it('expire after ten minutes, and allow five tries', async () => {
    const { key } = await withTwoAddresses()
    let codes = await askedToRemove(key, OTHER)
    const change2 = await askedToChange(key)
    vi.setSystemTime(Date.now() + 600_000)
    expect((await remove(key, codes)).body.code).toBe('invalid_code')
    expect((await change(key, change2)).body.code).toBe('invalid_code')
    codes = await askedToRemove(key, OTHER)
    for (let i = 0; i < 5; i += 1) expect((await remove(key, { ...codes, code: wrong(codes.code) })).status).toBe(400)
    expect((await remove(key, codes)).status).toBe(400)
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
  })

  it('are good for one purpose only: not for a sign in, another change, or another account', async () => {
    const { key } = await withTwoAddresses()
    // A code to sign in removes nothing.
    await start(EMAIL)
    expect((await remove(key, { email: EMAIL, code: lastCode() })).body.code).toBe('invalid_code')
    // A code to remove or to change does not sign in, and not do the other.
    const removal = await askedToRemove(key)
    expect((await verify(removal.code)).body.code).toBe('invalid_code')
    expect((await change(key, { email: EMAIL, newEmail: NEW, code: removal.code, newCode: removal.code })).body.code).toBe('invalid_code')
    const codes = await askedToChange(key)
    expect((await verify(codes.newCode, { email: NEW })).body.code).toBe('invalid_code')
    expect((await remove(key, { email: EMAIL, code: codes.code })).body.code).toBe('invalid_code')
    // The new address is part of it: whoever has the old code cannot send the account somewhere else.
    await ask((await signInWith('eve@example.com')).sessionToken, { action: 'change', email: 'eve@example.com', newEmail: 'eve2@example.com' })
    expect((await change(key, { ...codes, newEmail: 'eve2@example.com', newCode: codeFor('eve2@example.com') })).body.code).toBe('invalid_code')
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
  })

  it('go to nobody for an address of another account', async () => {
    const { sessionToken: victim } = await signInWith()
    const other = await signInWith(OTHER)
    const sent = mails.length
    const unknown = await ask(other.sessionToken, { action: 'remove', email: 'nobody@example.com' })
    expect(unknown).toMatchObject({ status: 404, body: { code: 'email_not_found' } })
    for (const body of [{ action: 'remove', email: EMAIL }, { action: 'change', email: EMAIL, newEmail: NEW }, { action: 'remove', email: OTHER, codeTo: EMAIL }]) {
      const answer = await ask(other.sessionToken, body)
      expect([answer.status, answer.body]).toEqual([404, unknown.body])
    }
    expect(mails).toHaveLength(sent)
    // Also with the right code of the victim.
    const codes = await askedToRemove(victim)
    expect((await remove(other.sessionToken, codes)).status).toBe(404)
    expect((await change(other.sessionToken, { ...codes, newEmail: NEW, newCode: '123456' })).status).toBe(404)
    expect(await addresses(victim)).toEqual([EMAIL])
  })

  it('are for the owner only', async () => {
    const { id, key } = await withTwoAddresses()
    await team(id)
    const { access } = await connectApp(key)
    const sent = mails.length
    for (const credential of [undefined, (await addKey(key)).apiKey, access]) {
      const expected = credential ? 403 : 401
      expect((await ask(credential, { action: 'remove', email: EMAIL })).status).toBe(expected)
      expect((await remove(credential, { email: EMAIL, code: '123456' })).status).toBe(expected)
      expect((await change(credential, { email: EMAIL, newEmail: NEW, code: '123456', newCode: '123456' })).status).toBe(expected)
    }
    expect(mails).toHaveLength(sent)
  })

  it('share the caps of the sign in codes, and fail closed', async () => {
    const { sessionToken: key } = await signInWith()
    for (let i = 0; i < 4; i += 1) expect((await ask(key, { action: 'remove', email: EMAIL })).status).toBe(200)
    expect((await ask(key, { action: 'remove', email: EMAIL })).body.code).toBe('too_many_codes')
    expect((await start()).status).toBe(429)
    vi.setSystemTime(START + 3_600_000)
    expect((await ask(key, { action: 'remove', email: EMAIL }, { env: env() })).body.code).toBe('email_unavailable')
    mailer.answer = () => new Response(null, { status: 500 })
    expect((await ask(key, { action: 'remove', email: EMAIL })).body.code).toBe('email_not_sent')
    const limited = { env: mailEnv({ ACCOUNT_LIMIT: { limit: async () => ({ success: false }) } }) }
    expect((await ask(key, { action: 'remove', email: EMAIL }, limited)).status).toBe(429)
    expect(logged()).not.toContain(EMAIL)
    expect(logged()).not.toContain(lastCode())
  })

  it('come in an email that says what they do, without dashes', () => {
    for (const [kind, words] of [['remove', 'to remove an email address from your Custos account'], ['change_from', 'to change an email address of your Custos account'], ['change_to', 'to use this email address for a Custos account']] as const) {
      const { subject, text, html } = codeEmail('123456', kind)
      expect(text).toContain(words)
      expect(html).toContain('123456')
      for (const part of [subject, text, html.replace(/<[^>]+>/g, ' ')]) {
        expect(part).not.toMatch(/[-‒-―]/)
        expect(part).not.toMatch(/\bblock/i)
      }
      expect(text).not.toContain('to sign in:')
    }
  })
})

describe('POST /v1/auth/logout/all', () => {
  it('ends every website sign in and every connected app of the account, and no API key', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    const [here, there] = [await signInWith(EMAIL, { existingApiKey: key }), await signInWith()]
    const [one, two] = [await connectApp(key), await connectApp(here.sessionToken)]
    const client = await registerApp()
    const open = await newCodeFor(client, key)
    expect((await check(one.access)).status).toBe(200)

    const { status: code, body, headers } = await post(SIGN_OUT, undefined, here.sessionToken)
    expect([code, body]).toEqual([200, { signedOut: true, sessionsEnded: 2, appsDisconnected: 2 }])
    expect(headers.get('cache-control')).toBe('no-store')

    for (const session of [here, there]) {
      for (const [method, path] of [['GET', '/v1/account'], ['GET', '/v1/account/keys'], ['GET', EMAILS], ['POST', '/v1/deposit'], ['POST', '/oauth/approve'], ['POST', SIGN_OUT], ['POST', '/v1/account/keys/primary/rotate']] as const) {
        expect(await send(method, path, { key: session.sessionToken, env: mailEnv() }), path).toMatchObject({ status: 401, body: { code: 'invalid_session' } })
      }
    }
    for (const app of [one, two]) {
      for (const run of [check, checkSignature]) expect(await run(app.access)).toMatchObject({ status: 401, body: { code: 'invalid_token' } })
      expect((await send('POST', '/mcp', { key: app.access, body: { jsonrpc: '2.0', id: 1, method: 'tools/list' }, headers: { accept: 'application/json' } })).status).toBe(401)
      expect((await refresh(app.refresh)).body.error).toBe('invalid_grant')
    }
    // A code that was approved just before makes no tokens either.
    expect((await exchange(open, client, { redirect_uri: APP })).body.error).toBe('invalid_grant')

    for (const valid of [key, extra.apiKey]) expect((await check(valid)).status).toBe(200)
    expect((await rpcCall('tools/list', {}, key)).result.tools.length).toBeGreaterThan(0)
    // Signing in again works, by email and by connecting the app again.
    expect((await signInWith()).accountId).toBe(id)
    expect((await check((await connectApp(key)).access)).status).toBe(200)
    // Once more ends only the new ones.
    expect((await post(SIGN_OUT, undefined, key)).body).toEqual({ signedOut: true, sessionsEnded: 1, appsDisconnected: 1 })
    expect((await post(SIGN_OUT, undefined, key)).body).toEqual({ signedOut: true, sessionsEnded: 0, appsDisconnected: 0 })
  })

  it('counts an app that refreshed its tokens once, and no sign in that is over', async () => {
    const { key } = await newAccount()
    const app = await connectApp(key)
    expect((await refresh(app.refresh)).status).toBe(200)
    await signInWith(EMAIL, { existingApiKey: key })
    vi.setSystemTime(START + 8 * DAY)
    expect((await post(SIGN_OUT, undefined, key)).body).toEqual({ signedOut: true, sessionsEnded: 0, appsDisconnected: 1 })
  })

  it('is for the owner only, and touches no other account', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    const session = await signInWith(EMAIL, { existingApiKey: key })
    const app = await connectApp(key)
    expect((await post(SIGN_OUT)).status).toBe(401)
    for (const credential of [extra.apiKey, app.access]) expect(await post(SIGN_OUT, undefined, credential)).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    const other = await signInWith(OTHER)
    expect((await post(SIGN_OUT, undefined, other.sessionToken)).body).toEqual({ signedOut: true, sessionsEnded: 1, appsDisconnected: 0 })
    expect(await status(session.sessionToken)).toBe(200)
    expect((await check(app.access)).status).toBe(200)
    expect((await refresh(app.refresh)).status).toBe(200)
  })

  it('leaves an account without an email address its way in', async () => {
    const { key } = await newAccount()
    const app = await connectApp(key)
    await post(SIGN_OUT, undefined, key)
    expect((await check(app.access)).status).toBe(401)
    expect(await status(key)).toBe(200)
  })
})
