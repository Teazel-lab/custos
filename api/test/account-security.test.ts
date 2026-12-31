import { describe, expect, it, vi } from 'vitest'
import { insertSession, type OtpScope } from '../src/billing/authstore'
import { codeEmail } from '../src/billing/email'
import { APP, approval, connectApp, EMAIL, exchange, lastCode, mailEnv, mailer, mails, newCodeFor, post, refresh, registerApp, sha256, signInWith, start, verify, wrong } from './auth-harness'
import {
  balance, check, checkSignature, db, down, emptyDb, env, interrupted, migrate, MIGRATIONS, METERED, newAccount, off, pay, row, rpcCall, send, set, START, tool, v1, type Json, type Options,
} from './billing-harness'

const OTHER = 'bob@example.com'
const NEW = 'ada.new@example.com'
const DAY = 86_400_000
const KEY = /^custos_[0-9a-f]{24}_[0-9a-f]{64}$/
const EMAILS = '/v1/account/emails'
const SIGN_OUT = '/v1/auth/logout/all'
const RECOVER = '/v1/account/recover'
const rows = async (table: string) => (await db.prepare(`SELECT * FROM ${table} ORDER BY created_at`).run<Json>()).results
const team = (id: string) => set(id, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + 30 * DAY}`)
const addKey = async (key: string, name = 'agent'): Promise<{ id: string; apiKey: string }> => (await post('/v1/account/keys', { name }, key)).body as never
const rotate = (key: string | undefined, id = 'primary', options: Options = {}) => send('POST', `/v1/account/keys/${id}/rotate`, { key, ...options })
const status = async (key: string) => (await send('GET', '/v1/account', { key })).status
const addresses = async (key: string) => ((await send('GET', EMAILS, { key })).body.emails as Json[]).map((item) => item.email)
/** The code in the last mail to an address. */
const codeFor = (email: string): string => /^\d{6}$/m.exec(mails.filter((mail) => mail.body.to[0] === email).at(-1)!.body.text as string)![0]
const ask = (key: string | undefined, body: Json, options: Options = {}) => post('/v1/account/code', body, key, options)
const remove = (key: string | undefined, body: Json, options: Options = {}) => post(`${EMAILS}/remove`, body, key, options)
const change = (key: string | undefined, body: Json, options: Options = {}) => post(`${EMAILS}/change`, body, key, options)
const signOutAll = (key: string | undefined, body?: Json, options: Options = {}) => post(SIGN_OUT, body, key, options)
const recover = (key: string | undefined, body?: Json, options: Options = {}) => post(RECOVER, body, key, options)
/** Asks for the code of an action, and reads it in the mailbox that got it. */
const codeOf = async (key: string, action: 'rotate' | 'sign_out' | 'recover'): Promise<{ code: string }> => {
  const { status: answer, body } = await ask(key, { action })
  expect(answer).toBe(200)
  return { code: codeFor(body.sentTo) }
}
const rotateWithCode = async (key: string, options: Options = {}) => rotate(key, 'primary', { body: await codeOf(key, 'rotate'), ...options })
const signOutWithCode = async (key: string) => signOutAll(key, await codeOf(key, 'sign_out'))
const recoverWithCode = async (key: string) => recover(key, await codeOf(key, 'recover'))
const askedToChange = async (key: string, email = EMAIL, newEmail = NEW): Promise<Json> => {
  expect((await ask(key, { action: 'change', email, newEmail })).status).toBe(200)
  return { email, newEmail, code: codeFor((await addresses(key))[0]!), newCode: codeFor(newEmail) }
}
const askedToRemove = async (key: string, email = EMAIL): Promise<Json> => {
  const { status: answer, body } = await ask(key, { action: 'remove', email })
  expect(answer).toBe(200)
  return { email, code: codeFor(body.sentTo) }
}
/** An account with an API key and both addresses, EMAIL first. For the tests of a stolen key, the owner has EMAIL and the thief OTHER. */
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
    // Only the hash changed, and the number that stops requests on their way.
    expect(await row(id)).toEqual({ ...before, key_hash: sha256(body.apiKey), access_epoch: before.access_epoch + 1 })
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
    const { apiKey } = (await rotateWithCode(sessionToken)).body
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
    const { key } = await newAccount()
    // Let in before the other one, and writes after it: 1 is the key, 2 the addresses, 3 the write.
    let winner = ''
    const { store, count } = interrupted(3, async () => { winner = (await rotate(key)).body.apiKey as string })
    expect(await rotate(key, 'primary', { env: env({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'key_changed' } })
    expect(count()).toBe(3)
    expect(await status(winner)).toBe(200)
    const both = await Promise.all([rotate(winner), rotate(winner)])
    const given = both.filter((item) => item.status === 200)
    expect(given).toHaveLength(1)
    expect(await status(given[0]!.body.apiKey)).toBe(200)
  })

  it('hands out one extra key that works when rotations of it race', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    let winner = ''
    // 1 is the primary key, 2 the list of keys, 3 the write.
    const { store } = interrupted(3, async () => { winner = (await rotate(key, extra.id)).body.apiKey as string })
    expect(await rotate(key, extra.id, { env: env({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'key_changed' } })
    expect((await check(winner)).status).toBe(200)
  })

  it('has a rate limit', async () => {
    const { key } = await newAccount()
    const limited = { env: mailEnv({ STATS_LIMIT: { limit: async () => ({ success: false }) } }) }
    expect((await rotate(key, 'primary', limited)).status).toBe(429)
    for (const run of [signOutAll, recover]) expect((await run(key, undefined, limited)).status).toBe(429)
    expect(await status(key)).toBe(200)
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
    expect(count()).toBe(8)
    expect(await addresses(key)).toEqual([EMAIL])
    expect(await status(key)).toBe(200)
  })

  it('is refused for the same address, for one that is on the account already, and for a bad one', async () => {
    const { key } = await withTwoAddresses()
    const sent = mails.length
    expect((await ask(key, { action: 'change', email: EMAIL, newEmail: ' ADA@example.com ' })).status).toBe(400)
    expect((await ask(key, { action: 'change', email: EMAIL, newEmail: OTHER })).status).toBe(409)
    for (const body of [{ action: 'change', email: EMAIL }, { action: 'change', email: EMAIL, newEmail: 'nope' }, { action: 'swap', email: EMAIL }, { email: EMAIL }, { action: 'remove', email: EMAIL, newEmail: NEW }, { action: 'remove' }, { action: 'rotate', email: EMAIL }, { action: 'recover', codeTo: OTHER }]) {
      expect((await ask(key, body)).status, JSON.stringify(body)).toBe(400)
    }
    expect(mails).toHaveLength(sent)
  })

  it('is reported as done when it is done, whatever happens to the database after it', async () => {
    const { sessionToken: key } = await signInWith()
    const codes = await askedToChange(key)
    const { store } = interrupted(8, async () => { throw new Error('D1 is gone') })
    expect(await change(key, codes, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 200, body: { emails: [{ email: NEW }] } })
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
    const { apiKey } = (await rotateWithCode(here)).body
    // A code for the rotation takes the place of the first one.
    expect((await remove(here, { ...codes, existingApiKey: apiKey })).body.code).toBe('invalid_code')
    expect(await remove(here, { ...await askedToRemove(here), existingApiKey: apiKey })).toMatchObject({ status: 200, body: { removed: true, email: EMAIL, sessionsEnded: 1, emails: [] } })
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

  it('takes no extra key as the proof of the primary key', async () => {
    const { id, key } = await newAccount()
    await team(id)
    const extra = await addKey(key)
    const { sessionToken: session } = await signInWith(EMAIL, { existingApiKey: key })
    expect(await remove(session, { ...await askedToRemove(session), existingApiKey: extra.apiKey })).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    expect(await addresses(key)).toEqual([EMAIL])
  })

  it('leaves the last address when the key that was shown is rotated just before the write', async () => {
    const { key } = await newAccount()
    const { sessionToken: session } = await signInWith(EMAIL, { existingApiKey: key })
    const codes = await askedToRemove(session)
    // The other request comes from the mailbox too, so its code is asked for with the key, which has codes of its own.
    const rotation = await codeOf(key, 'rotate')
    // 1 is the sign in, 2 the list, 3 the key that is shown, 4 the try, 5 the code, 6 the write.
    const { store, count } = interrupted(6, async () => { expect((await rotate(key, 'primary', { body: rotation })).status).toBe(200) })
    expect(await remove(session, { ...codes, existingApiKey: key }, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'access_changed' } })
    expect(count()).toBe(6)
    expect(await addresses(session)).toEqual([EMAIL])
  })

  it('needs a code also with the primary key, so a stolen key cannot take the address of the owner away', async () => {
    const { key } = await withTwoAddresses()
    expect((await remove(key, { email: EMAIL })).status).toBe(400)
    expect((await remove(key, { email: EMAIL, code: '123456' })).body.code).toBe('invalid_code')
    // The owner takes the mailbox of the thief away.
    expect(await remove(key, await askedToRemove(key, OTHER))).toMatchObject({ status: 200, body: { sessionsEnded: 1, emails: [{ email: EMAIL }] } })
    expect(await addresses(key)).toEqual([EMAIL])
  })

  it('makes the next one the address that gets the codes when the oldest goes, and a changed one keeps its place', async () => {
    const { key } = await withTwoAddresses()
    vi.setSystemTime(START + 2_000)
    expect((await change(key, await askedToChange(key))).body.emails.map((item: Json) => item.email)).toEqual([NEW, OTHER])
    expect((await ask(key, { action: 'rotate' })).body.sentTo).toBe(NEW)
    expect((await remove(key, await askedToRemove(key, NEW))).status).toBe(200)
    expect((await ask(key, { action: 'rotate' })).body.sentTo).toBe(OTHER)
  })

  it('leaves one address when two removals race from a sign in that shows no key', async () => {
    const { key, first } = await withTwoAddresses()
    // One is asked for with the key and one with the mailbox, so neither code takes the place of the other.
    const [one, two] = [await askedToRemove(key, EMAIL), await askedToRemove(first, OTHER)]
    // The second one read two addresses, and the first is removed before it writes: 1 sign in, 2 list, 3 try, 4 code, 5 write.
    const { store, count } = interrupted(5, async () => { expect((await remove(key, one)).status).toBe(200) })
    expect(await remove(first, two, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'access_changed' } })
    expect(count()).toBe(5)
    expect(await addresses(key)).toEqual([OTHER])
  })

  it('leaves no sign in behind when the address goes while its code is used', async () => {
    const { id } = await newAccount()
    expect(await insertSession(db, { hash: 'x', access: { id, access_epoch: 0 }, email: EMAIL }, START)).toBeNull()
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
    // The same for the actions without an address.
    const rotation = await codeOf(key, 'sign_out')
    expect((await signOutAll(key, rotation)).status).toBe(200)
    expect((await signOutAll(key, rotation)).body.code).toBe('invalid_code')
    const both = await askedToChange(key)
    expect((await change(key, both)).status).toBe(200)
    expect((await change(key, { ...both, email: NEW, newEmail: EMAIL })).body.code).toBe('invalid_code')
  })

  it('expire after ten minutes, and allow five tries', async () => {
    const { key } = await withTwoAddresses()
    const change2 = await askedToChange(key)
    vi.setSystemTime(Date.now() + 600_000)
    expect((await change(key, change2)).body.code).toBe('invalid_code')
    let codes = await askedToRemove(key, OTHER)
    vi.setSystemTime(Date.now() + 600_000)
    expect((await remove(key, codes)).body.code).toBe('invalid_code')
    codes = await askedToRemove(key, OTHER)
    for (let i = 0; i < 5; i += 1) expect((await remove(key, { ...codes, code: wrong(codes.code) })).status).toBe(400)
    expect((await remove(key, codes)).status).toBe(400)
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
  })

  it('are good for one purpose only: not for a sign in, another action, or another account', async () => {
    const { key } = await withTwoAddresses()
    // A code to sign in does nothing else.
    await start(EMAIL)
    const signIn = lastCode()
    expect((await remove(key, { email: OTHER, code: signIn })).body.code).toBe('invalid_code')
    for (const run of [signOutAll, recover]) expect((await run(key, { code: signIn })).body.code).toBe('invalid_code')
    // And the code of each action is refused by every other one, and by the sign in.
    const uses: Record<string, (code: string) => Promise<{ body: Json }>> = {
      rotate: (code) => rotate(key, 'primary', { body: { code } }),
      sign_out: (code) => signOutAll(key, { code }),
      recover: (code) => recover(key, { code }),
      remove: (code) => remove(key, { email: OTHER, code }),
      sign_in: (code) => verify(code),
    }
    for (const action of ['rotate', 'sign_out', 'recover', 'remove']) {
      vi.setSystemTime(Date.now() + 900_001)
      expect((await ask(key, { action, ...(action === 'remove' ? { email: OTHER } : {}) })).status).toBe(200)
      const code = codeFor(EMAIL)
      for (const [name, use] of Object.entries(uses)) if (name !== action) expect((await use(code)).body.code, `${action} for ${name}`).toBe('invalid_code')
    }
    const codes = await askedToChange(key)
    expect((await verify(codes.newCode, { email: NEW })).body.code).toBe('invalid_code')
    expect((await remove(key, { email: OTHER, code: codes.code })).body.code).toBe('invalid_code')
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
  })

  /** Each of these keeps everything else right, so that it fails when only the rule in its name is gone. */
  it('are tied to the new address: the code of the owner sends the account nowhere else', async () => {
    const { key } = await withTwoAddresses()
    // The thief has a code to their own mailbox that is good for this account, from a change they asked for first.
    const eve = (await askedToChange(key, EMAIL, 'eve@example.com')).newCode
    const codes = await askedToChange(key)
    expect((await change(key, { ...codes, newEmail: 'eve@example.com', newCode: eve })).body.code).toBe('invalid_code')
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
    expect((await change(key, codes)).status).toBe(200)
  })

  it('are tied to the address that goes: the code to remove or change one does not do it to another', async () => {
    const { key } = await withTwoAddresses()
    const { code } = await askedToRemove(key, OTHER)
    expect((await remove(key, { email: EMAIL, code })).body.code).toBe('invalid_code')
    const codes = await askedToChange(key, OTHER)
    expect((await change(key, { ...codes, email: EMAIL })).body.code).toBe('invalid_code')
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
  })

  it('are tied to the account', async () => {
    const { key } = await withTwoAddresses()
    const { code } = await codeOf(key, 'recover')
    // The address moves to another account while the code is open.
    const other = await newAccount()
    await db.prepare('UPDATE account_emails SET account_id = ?1 WHERE email = ?2').bind(other.id, EMAIL).run()
    expect((await recover(other.key, { code })).body.code).toBe('invalid_code')
    expect(await status(other.key)).toBe(200)
  })

  it('go to nobody for an address of another account', async () => {
    const { sessionToken: victim } = await signInWith()
    const other = await signInWith(OTHER)
    const sent = mails.length
    const unknown = await ask(other.sessionToken, { action: 'remove', email: 'nobody@example.com' })
    expect(unknown).toMatchObject({ status: 404, body: { code: 'email_not_found' } })
    for (const body of [{ action: 'remove', email: EMAIL }, { action: 'change', email: EMAIL, newEmail: NEW }]) {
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
      for (const body of [{ action: 'remove', email: EMAIL }, { action: 'rotate' }, { action: 'recover' }]) expect((await ask(credential, body)).status).toBe(expected)
      expect((await recover(credential, { code: '123456' })).status).toBe(expected)
      expect((await remove(credential, { email: EMAIL, code: '123456' })).status).toBe(expected)
      expect((await change(credential, { email: EMAIL, newEmail: NEW, code: '123456', newCode: '123456' })).status).toBe(expected)
    }
    expect(mails).toHaveLength(sent)
  })

  it('have caps, and fail closed', async () => {
    const { sessionToken: key } = await signInWith()
    for (let i = 0; i < 5; i += 1) expect((await ask(key, { action: 'remove', email: EMAIL })).status).toBe(200)
    expect((await ask(key, { action: 'remove', email: EMAIL })).body.code).toBe('too_many_codes')
    vi.setSystemTime(START + 3_600_000)
    expect((await ask(key, { action: 'remove', email: EMAIL }, { env: env() })).body.code).toBe('email_unavailable')
    mailer.answer = () => new Response(null, { status: 500 })
    expect((await ask(key, { action: 'remove', email: EMAIL })).body.code).toBe('email_not_sent')
    const limited = { env: mailEnv({ ACCOUNT_LIMIT: { limit: async () => ({ success: false }) } }) }
    expect((await ask(key, { action: 'remove', email: EMAIL }, limited)).status).toBe(429)
    expect((await remove(key, { email: EMAIL, code: '123456' }, limited)).status).toBe(429)
    expect((await change(key, { email: EMAIL, newEmail: NEW, code: '123456', newCode: '123456' }, limited)).status).toBe(429)
    expect(logged()).not.toContain(EMAIL)
    expect(logged()).not.toContain(lastCode())
  })

  it('are not used up, replaced or capped by strangers, or by somebody with a stolen key', async () => {
    const { key, first } = await withTwoAddresses()
    const mine = await codeOf(first, 'recover')
    const withKey = await codeOf(key, 'recover')
    // A stranger asks for sign in codes to the address, and guesses.
    for (let i = 0; i < 4; i += 1) expect((await start()).status).toBe(200)
    expect((await start()).status).toBe(429)
    for (let i = 0; i < 5; i += 1) await verify(wrong(lastCode()))
    expect((await signOutAll(key, withKey)).body.code).toBe('invalid_code')
    // The thief does the same with the key.
    for (let i = 0; i < 4; i += 1) expect((await ask(key, { action: 'recover' })).status).toBe(200)
    expect((await ask(key, { action: 'recover' })).status).toBe(429)
    for (let i = 0; i < 5; i += 1) expect((await recover(key, { code: wrong(codeFor(EMAIL)) })).status).toBe(400)
    expect((await recover(first, mine)).status).toBe(200)
  })

  it('go to both addresses of a change, or to none of them', async () => {
    const { sessionToken: key } = await signInWith()
    const { sessionToken: stranger } = await signInWith(OTHER)
    for (let i = 0; i < 5; i += 1) expect((await ask(stranger, { action: 'change', email: OTHER, newEmail: NEW })).status).toBe(200)
    const { code } = await codeOf(key, 'sign_out')
    const [sent, stored] = [mails.length, (await rows('email_otp_codes')).length]
    expect((await ask(key, { action: 'change', email: EMAIL, newEmail: NEW })).body.code).toBe('too_many_codes')
    expect([mails.length, (await rows('email_otp_codes')).length]).toEqual([sent, stored])
    // So the code from before is still the latest one.
    expect((await signOutAll(key, { code })).status).toBe(200)
  })

  it('warn the owner in the mailbox of the owner, and not in the new one', async () => {
    const { key } = await withTwoAddresses()
    const warns = () => mails.map((mail) => [mail.body.to[0], (mail.body.text as string).includes('somebody may have your primary API key')])
    mails.length = 0
    await askedToChange(key, OTHER)
    expect(warns()).toEqual([[EMAIL, true], [NEW, false]])
    for (const action of ['rotate', 'sign_out', 'recover'] as const) {
      mails.length = 0
      await codeOf(key, action)
      expect(warns()).toEqual([[EMAIL, true]])
    }
  })

  it('come in an email that says what they do, without dashes', () => {
    for (const [kind, words] of [['rotate', 'to rotate the primary API key'], ['sign_out', 'to sign out of your Custos account everywhere'], ['recover', 'to recover your Custos account'], ['remove', 'to remove an email address from your Custos account'], ['change_from', 'to change an email address of your Custos account'], ['change_to', 'to use this email address for a Custos account']] as const) {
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

    const { status: code, body, headers } = await signOutWithCode(here.sessionToken)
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
    expect((await signOutWithCode(key)).body).toEqual({ signedOut: true, sessionsEnded: 1, appsDisconnected: 1 })
    expect((await signOutWithCode(key)).body).toEqual({ signedOut: true, sessionsEnded: 0, appsDisconnected: 0 })
  })

  it('counts an app that refreshed its tokens once, and no sign in that is over', async () => {
    const { key } = await newAccount()
    const app = await connectApp(key)
    expect((await refresh(app.refresh)).status).toBe(200)
    await signInWith(EMAIL, { existingApiKey: key })
    vi.setSystemTime(START + 8 * DAY)
    expect((await signOutWithCode(key)).body).toEqual({ signedOut: true, sessionsEnded: 0, appsDisconnected: 1 })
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
    expect((await signOutWithCode(other.sessionToken)).body).toEqual({ signedOut: true, sessionsEnded: 1, appsDisconnected: 0 })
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

describe('a stolen primary key, on an account with an email address', () => {
  it('rotates, signs out, changes, removes and recovers nothing without the mailbox of the owner', async () => {
    const { id, key, first, second } = await withTwoAddresses()
    const before = await row(id)
    // With the key, and with a sign in to the address that the thief added.
    for (const credential of [key, second]) {
      for (const run of [() => rotate(credential), () => signOutAll(credential), () => recover(credential)]) {
        expect(await run()).toMatchObject({ status: 403, body: { code: 'email_code_required' } })
      }
      mails.length = 0
      for (const body of [{ action: 'rotate' }, { action: 'sign_out' }, { action: 'recover' }, { action: 'remove', email: EMAIL }, { action: 'remove', email: OTHER }]) {
        expect((await ask(credential, body)).body.sentTo).toBe(EMAIL)
      }
      expect(mails.map((mail) => mail.body.to[0])).toEqual(Array(5).fill(EMAIL))
      vi.setSystemTime(Date.now() + 900_001)
    }
    // Not even to rename their own address, which would get around a removal that is on its way.
    await ask(second, { action: 'change', email: OTHER, newEmail: NEW })
    const mine = codeFor(NEW)
    expect((await change(second, { email: OTHER, newEmail: NEW, code: mine, newCode: mine })).body.code).toBe('invalid_code')
    // No field names another mailbox, and a code to sign in with the newer address is good for nothing here.
    expect((await ask(key, { action: 'rotate', codeTo: OTHER })).status).toBe(400)
    await start(OTHER)
    for (const run of [() => rotate(key, 'primary', { body: { code: lastCode() } }), () => signOutAll(key, { code: lastCode() }), () => recover(second, { code: lastCode() })]) {
      expect((await run()).body.code).toBe('invalid_code')
    }
    expect(await row(id)).toEqual(before)
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
    expect(await status(first)).toBe(200)
  })

  it('is out after one recovery, whatever the thief set up before it', async () => {
    const { id, key, first, second } = await withTwoAddresses()
    await set(id, 'prepaid_micros = 1000000')
    for (let i = 0; i < 30; i += 1) await signInWith(`t${i}@evil.example`, { existingApiKey: key })
    const client = await registerApp()
    const [app, open] = [await connectApp(second), await newCodeFor(client, key)]
    const before = await row(id)

    const { status: code, body, headers } = await recoverWithCode(first)
    expect(code).toBe(200)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toMatchObject({ recovered: true, accountId: id, email: EMAIL, emailsRemoved: 31, sessionsEnded: 32, appsDisconnected: 1, recoveredAt: expect.any(String) })
    expect(body.apiKey).toMatch(KEY)
    // The key of the owner works. Nothing that the thief had does.
    expect(await addresses(body.apiKey)).toEqual([EMAIL])
    for (const gone of [key, first, second]) expect(await status(gone)).toBe(401)
    expect((await check(app.access)).status).toBe(401)
    expect((await refresh(app.refresh)).status).toBe(400)
    expect((await exchange(open, client)).status).toBe(400)
    expect((await signInWith('t7@evil.example')).accountId).not.toBe(id)
    expect((await signInWith()).accountId).toBe(id)
    // The balance, the plan and the use of the free checks stay.
    expect(await row(id)).toEqual({ ...before, key_hash: sha256(body.apiKey), access_epoch: before.access_epoch + 1 })
    // The secret is in the answer and nowhere else.
    const secret = (body.apiKey as string).split('_')[2]!
    expect(logged()).not.toContain(secret)
    expect(JSON.stringify([await rows('accounts'), await balance(body.apiKey)])).not.toContain(secret)
    // 34 sign ins and more, each with several D1 calls: slow when the whole suite runs at once.
  }, 30_000)

  it('leaves extra keys to the owner, and the answer says so', async () => {
    const { id, key } = await withTwoAddresses()
    await team(id)
    const extra = await addKey(key)
    const { body } = await recoverWithCode(key)
    expect(body.note).toContain('Extra API keys still work')
    expect((await check(extra.apiKey)).status).toBe(200)
    expect((await rotate(body.apiKey, extra.id)).status).toBe(200)
    expect((await check(extra.apiKey)).status).toBe(401)
  })

  it('cannot make a recovery fail by ending things in between, and a recovery is all or nothing', async () => {
    for (const at of [3, 4, 5]) {
      const { id, key } = await newAccount()
      const { sessionToken: session } = await signInWith(`owner${at}@example.com`, { existingApiKey: key })
      const { code } = await codeOf(session, 'recover')
      const { store, count } = interrupted(at, async () => { expect((await send('DELETE', '/v1/account/connections', { key })).status).toBe(200) })
      expect((await recover(session, { code }, { env: mailEnv({ BILLING_DB: store }) })).status, String(at)).toBe(200)
      expect(count()).toBe(5)
      expect((await row(id)).access_epoch).toBe(2)
    }
    // The sign in that asked ends just before the write. Nothing happens, not even a part of it.
    const { id, key, first } = await withTwoAddresses()
    const app = await connectApp(key)
    const { code } = await codeOf(first, 'recover')
    const { store } = interrupted(5, async () => { await post('/v1/auth/logout', undefined, first) })
    expect(await recover(first, { code }, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'access_changed' } })
    expect((await row(id)).key_hash).toBe(sha256(key))
    expect(await addresses(key)).toEqual([EMAIL, OTHER])
    expect((await check(app.access)).status).toBe(200)
  })
})

describe('an account without an email address', () => {
  it('rotates, signs out and recovers with its primary key alone', async () => {
    const { id, key } = await newAccount()
    const app = await connectApp(key)
    for (const action of ['rotate', 'sign_out', 'recover']) expect(await ask(key, { action })).toMatchObject({ status: 409, body: { code: 'no_email' } })
    expect(mails).toEqual([])
    expect((await signOutAll(key)).body).toEqual({ signedOut: true, sessionsEnded: 0, appsDisconnected: 1 })
    expect((await check(app.access)).status).toBe(401)
    const { apiKey } = (await rotate(key)).body
    const { status: code, body } = await recover(apiKey)
    expect([code, body.accountId, body.email, body.emailsRemoved]).toEqual([200, id, null, 0])
    expect([await status(key), await status(apiKey), await status(body.apiKey)]).toEqual([401, 401, 200])
  })

  it('does not lose its key to a request without a code that was on its way when the first address was linked', async () => {
    for (const run of [(options: Options) => rotate(KEY_NOW, 'primary', options), (options: Options) => recover(KEY_NOW, undefined, options)]) {
      const { key } = await newAccount()
      KEY_NOW = key
      const { store } = interrupted(3, async () => { await signInWith(`${key.slice(7, 20)}@example.com`, { existingApiKey: key }) })
      expect((await run({ env: mailEnv({ BILLING_DB: store }) })).status).toBe(409)
      expect(await status(key)).toBe(200)
    }
  })
})
let KEY_NOW = ''

/**
 * Every request that gives access, with every way to take access away run to its end before each of its database calls.
 * What gives access must be the same after the request as it was right after the revocation.
 */
describe('a request on its way while access is taken away', () => {
  const access = async () => {
    const read = async (sql: string) => (await db.prepare(sql).run<Json>()).results
    return [
      await read('SELECT id, key_hash FROM accounts ORDER BY id'), await read('SELECT id, key_hash FROM api_keys WHERE revoked_at IS NULL ORDER BY id'),
      await read('SELECT email, account_id FROM account_emails ORDER BY email'), await read('SELECT token_hash FROM web_sessions WHERE revoked_at IS NULL ORDER BY token_hash'),
      await read('SELECT token_hash FROM oauth_tokens WHERE revoked_at IS NULL ORDER BY token_hash'), await read('SELECT code_hash FROM oauth_auth_codes ORDER BY code_hash'),
    ]
  }
  interface Scene { id: string; key: string; session: string; extra: string; client: string; app: { refresh: string; clientId: string } }
  /** Prepares a request, codes included, and returns the function that sends it. */
  type Prepare = (scene: Scene) => Promise<(options: Options) => Promise<{ status: number }>>
  const REQUESTS: Record<string, Prepare> = {
    'an app approval with a sign in': async ({ client, session }) => (options) => post('/oauth/approve', approval(client), session, options),
    'an app approval with the key': async ({ client, key }) => (options) => post('/oauth/approve', approval(client), key, options),
    'an address that is linked': async ({ key }) => {
      await start(NEW)
      const code = lastCode()
      return (options) => verify(code, { email: NEW, existingApiKey: key }, options)
    },
    'a sign in with email': async () => {
      await start()
      const code = lastCode()
      return (options) => verify(code, {}, options)
    },
    'a new extra key': async ({ key }) => (options) => post('/v1/account/keys', { name: 'late' }, key, options),
    'a rotated extra key': async ({ key, extra }) => (options) => rotate(key, extra, options),
    'a rotated primary key': async ({ session }) => {
      const body = await codeOf(session, 'rotate')
      return (options) => rotate(session, 'primary', { body, ...options })
    },
    'a changed address': async ({ session }) => {
      const codes = await askedToChange(session)
      return (options) => change(session, codes, options)
    },
  }
  const TAKEN: Record<string, (scene: Scene) => Promise<() => Promise<{ status: number }>>> = {
    'a rotation': async ({ key }) => { const body = await codeOf(key, 'rotate'); return () => rotate(key, 'primary', { body }) },
    'a sign out everywhere': async ({ key }) => { const body = await codeOf(key, 'sign_out'); return () => signOutAll(key, body) },
    'a recovery': async ({ key }) => { const body = await codeOf(key, 'recover'); return () => recover(key, body) },
    'a disconnect of all apps': async ({ key }) => async () => send('DELETE', '/v1/account/connections', { key }),
  }
  async function scene(): Promise<Scene> {
    await db.batch(['oauth_tokens', 'oauth_auth_codes', 'web_sessions', 'email_otp_codes', 'account_emails', 'api_keys', 'accounts'].map((table) => db.prepare(`DELETE FROM ${table}`)))
    const { id, key } = await newAccount()
    await team(id)
    const { sessionToken: session } = await signInWith(EMAIL, { existingApiKey: key })
    return { id, key, session, extra: (await addKey(key)).id, client: await registerApp(), app: await connectApp(key) }
  }
  /** `from` is the first call after the one that lets the request in. */
  async function expectNothingLate(prepare: Prepare, taken: (typeof TAKEN)[string], from: number): Promise<void> {
    let steps = 0
    for (let at = from; ; at += 1) {
      const now = await scene()
      const [run, take] = [await prepare(now), await taken(now)]
      let after: unknown
      const { store, count } = interrupted(at, async () => { expect((await take()).status).toBe(200); after = await access() })
      await run({ env: mailEnv({ BILLING_DB: store }) })
      if (count() < at) break
      steps += 1
      expect(await access(), `before call ${at}`).toEqual(after)
    }
    expect(steps).toBeGreaterThan(0)
  }

  for (const [request, prepare] of Object.entries(REQUESTS)) {
    it.each(Object.keys(TAKEN))(`${request} gives nothing after %s`, (name) => expectNothingLate(prepare, TAKEN[name]!, 2))
  }
  it.each(['a sign out everywhere', 'a recovery', 'a disconnect of all apps'])('the exchange of a code and a refresh give nothing after %s', async (name) => {
    const { form, VERIFIER } = await import('./auth-harness')
    await expectNothingLate(async ({ client, key }) => {
      const code = await newCodeFor(client, key)
      return (options) => form('/oauth/token', { grant_type: 'authorization_code', code, client_id: client, redirect_uri: APP, code_verifier: VERIFIER }, options!.env!)
    }, TAKEN[name]!, 1)
    await expectNothingLate(async ({ app }) => (options) => form('/oauth/token', { grant_type: 'refresh_token', refresh_token: app.refresh, client_id: app.clientId }, options!.env!), TAKEN[name]!, 1)
  })
  it('a sign in that ends takes the approval that it began with it', async () => {
    await expectNothingLate(REQUESTS['an app approval with a sign in']!, async ({ session }) => () => post('/v1/auth/logout', undefined, session), 2)
  })
  it('an approval that is refused does not keep its client registered', async () => {
    const { client, key } = await scene()
    const { store } = interrupted(3, async () => { await send('DELETE', '/v1/account/connections', { key }) })
    expect(await post('/oauth/approve', approval(client), key, { env: mailEnv({ BILLING_DB: store }) })).toMatchObject({ status: 409, body: { code: 'access_changed' } })
    expect((await rows('oauth_clients')).find((item) => item.client_id === client)!.approved_at).toBeNull()
  })
})

describe('migration 0005', () => {
  it('fits a database in use: every value stays, and codes that were sent before it still work', async () => {
    expect(MIGRATIONS.at(-1)).toBe('0005_account_security.sql')
    const old = emptyDb()
    for (const file of MIGRATIONS.slice(0, 4)) await migrate(old, file)
    const key = `custos_${'a1'.repeat(12)}_${'b2'.repeat(32)}`
    const id = `acct_${'a1'.repeat(12)}`
    const time = (ms: number) => new Date(START + ms).toISOString()
    await old.prepare('INSERT INTO accounts (id, key_hash, created_at, remind_after, prepaid_micros) VALUES (?1, ?2, 5, 6, 10000)').bind(id, sha256(key)).run()
    await old.prepare('INSERT INTO account_emails (email, account_id, verified_at, created_at) VALUES (?1, ?2, ?3, ?3)').bind(EMAIL, id, time(0)).run()
    // As the Worker from before writes them, also after the migration: it names its columns.
    const code = (name: string) => old.prepare('INSERT INTO email_otp_codes (id, email, code_hash, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(name, EMAIL, sha256(`${name}:${EMAIL}:123456`), time(600_000), time(0)).run()
    const session = `custos_web_${'c3'.repeat(32)}`
    await old.prepare('INSERT INTO web_sessions (token_hash, account_id, email, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)').bind(sha256(session), id, EMAIL, time(DAY), time(0)).run()
    await code('one')
    const dump = async () => (await Promise.all(['accounts', 'account_emails', 'email_otp_codes', 'web_sessions'].map((table) => old.prepare(`SELECT * FROM ${table}`).run<Json>()))).map((item) => item.results)
    const [accounts, linked, codes, sessions] = await dump()
    await migrate(old, '0005_account_security.sql')
    const scope: OtpScope = 'sign_in'
    expect(await dump()).toEqual([accounts!.map((item) => ({ ...item, access_epoch: 0 })), linked, codes!.map((item) => ({ ...item, scope })), sessions])

    const use = { env: mailEnv({ BILLING_DB: old }) }
    expect((await send('GET', '/v1/account', { key: session, ...use })).body.accountId).toBe(id)
    expect((await verify('123456', {}, use)).body.accountId).toBe(id)
    expect((await ask(key, { action: 'recover' }, use)).status).toBe(200)
    expect((await recover(key, { code: codeFor(EMAIL) }, use)).body.accountId).toBe(id)
    await code('two')
    await expect(old.prepare("UPDATE email_otp_codes SET scope = 'other'").run()).rejects.toThrow()
  })
})
