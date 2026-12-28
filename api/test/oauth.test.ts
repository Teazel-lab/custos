import { describe, expect, it, vi } from 'vitest'
import { isRedirectUri } from '../src/billing/redirect'
import { insertTokens } from '../src/billing/authstore'
import worker, { handle } from '../src/index'
import {
  APP, approval, CHALLENGE, connectApp, exchange, form, mailEnv, newCodeFor, post, refresh, registerApp, RESOURCE_METADATA, sha256, signInWith, VERIFIER,
} from './auth-harness'
import { balance, check, checkSignature, db, down, env, METERED, newAccount, off, rpcCall, send, set, START, tool, TX, useFree, type Json, type Options } from './billing-harness'

const MCP = 'https://api.custosprotocol.com/mcp'
const HOUR = 3_600_000
const DAY = 24 * HOUR
const rows = async (table: string) => (await db.prepare(`SELECT * FROM ${table} ORDER BY created_at`).run<Json>()).results
const mcp = (method: string, params: Json = {}, key?: string, options: Options = {}) =>
  send('POST', '/mcp', { key, ...options, body: { jsonrpc: '2.0', id: 1, method, params }, headers: { accept: 'application/json, text/event-stream' } })
const callTool = (name: string, args: Json, key?: string, options: Options = {}) => mcp('tools/call', { name, arguments: args }, key, options)
const INIT = { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test' } }

describe('discovery', () => {
  it('names the resource and its authorization server (RFC 9728)', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const { status, body } = await send('GET', path)
      expect(status).toBe(200)
      expect(body).toEqual({ resource: MCP, authorization_servers: ['https://api.custosprotocol.com'], bearer_methods_supported: ['header'], scopes_supported: ['mcp:tools'] })
    }
  })

  it('names the endpoints (RFC 8414)', async () => {
    expect((await send('GET', '/.well-known/oauth-authorization-server')).body).toEqual({
      issuer: 'https://api.custosprotocol.com',
      authorization_endpoint: 'https://custosprotocol.com/connect',
      token_endpoint: 'https://api.custosprotocol.com/oauth/token',
      registration_endpoint: 'https://api.custosprotocol.com/oauth/register',
      revocation_endpoint: 'https://api.custosprotocol.com/oauth/revoke',
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code', 'refresh_token'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      scopes_supported: ['mcp:tools'],
    })
  })

  it('advertises nothing while billing is off, because nothing needs a sign in then', async () => {
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-authorization-server']) expect((await send('GET', path, { env: off() })).status).toBe(404)
    expect((await mcp('initialize', INIT, `custos_oat_${'0'.repeat(64)}`, { env: off() })).status).toBe(200)
  })
})

describe('POST /oauth/register', () => {
  const good = ['https://claude.ai/api/mcp/auth_callback', 'https://a.example:8443/cb?x=1', 'http://localhost', 'http://localhost:33418/callback', 'http://127.0.0.1:1/cb', 'http://[::1]:9/cb']
  const bad = [
    '', 'nope', 'javascript:alert(1)', 'data:text/html,x', 'file:///etc/passwd', 'cursor://x/cb', 'ftp://a.example/', 'http://a.example/cb', 'http://localhost.evil.example/cb', 'http://127.0.0.1.evil.example/',
    'https://*.example.com/cb', 'https://a.example/*', 'https://a.example/cb#x', 'https://a.example/cb#', 'https://user@a.example/', 'https://user:pw@a.example/', 'https://@a.example/', 'https://localhost@evil.example/',
    'https://', 'https:a.example', 'https://a.example\\@evil.example/', 'https://a.example/a b', ' https://a.example/', 'https://a.example/\n', `https://a.example/${'x'.repeat(2_048)}`, 5, null,
  ]

  it('registers a public client', async () => {
    const { status, body, headers } = await post('/oauth/register', { client_name: '  Claude ', redirect_uris: good, token_endpoint_auth_method: 'client_secret_post', unknown: true })
    expect(status).toBe(201)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toMatchObject({
      client_name: 'Claude', redirect_uris: good, token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    })
    expect(body.client_id).toMatch(/^custos_client_[0-9a-f]{32}$/)
    expect(body).not.toHaveProperty('client_secret')
    expect((await send('GET', `/oauth/client?client_id=${body.client_id}`)).body).toEqual({ client_id: body.client_id, client_name: 'Claude', redirect_uris: good })
  })

  it('takes https and this computer, and no other redirect_uri', async () => {
    for (const uri of good) expect(isRedirectUri(uri), uri).toBe(true)
    for (const uri of bad) {
      expect(isRedirectUri(uri), String(uri)).toBe(false)
      expect(await post('/oauth/register', { client_name: 'x', redirect_uris: [APP, uri] }), String(uri)).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } })
    }
    for (const uris of [undefined, [], APP, Array(11).fill(APP)]) expect((await post('/oauth/register', { client_name: 'x', redirect_uris: uris })).body.error).toBe('invalid_redirect_uri')
    expect(await rows('oauth_clients')).toEqual([])
  })

  it('needs a readable name, and has a rate limit', async () => {
    for (const name of [undefined, '', '  ', 5, 'x'.repeat(101), 'a‮b', 'a\nb']) expect((await post('/oauth/register', { client_name: name, redirect_uris: [APP] })).body.error).toBe('invalid_client_metadata')
    expect((await post('/oauth/register', [1])).status).toBe(400)
    expect((await post('/oauth/register', { client_name: 'x', redirect_uris: [APP] }, undefined, { env: env({ CHECK_LIMIT: { limit: async () => ({ success: false }) } }) })).status).toBe(429)
  })

  it('bounds what one registration stores', async () => {
    const long = (count: number) => Array.from({ length: count }, (_, i) => `https://a.example/${i}${'x'.repeat(1_400)}`)
    expect((await post('/oauth/register', { client_name: 'x', redirect_uris: long(2) })).status).toBe(201)
    expect(await post('/oauth/register', { client_name: 'x', redirect_uris: long(3) })).toMatchObject({ status: 400, body: { error: 'invalid_redirect_uri' } })
  })

  it('forgets a client after a week, unless a user approved it once', async () => {
    const [unused, approved] = [await registerApp(), await registerApp()]
    await newCodeFor(approved, (await newAccount()).key)
    const clean = async (time: number) => {
      const work: Promise<unknown>[] = []
      worker.scheduled({ scheduledTime: time } as ScheduledController, env() as unknown as Env, { waitUntil: (item: Promise<unknown>) => void work.push(item) } as unknown as ExecutionContext)
      await Promise.all(work)
    }
    await clean(START + 7 * DAY)
    expect(await rows('oauth_clients')).toHaveLength(2)
    // The approved one stays after its code is gone too, because the app still knows its client_id.
    await clean(START + 60 * DAY)
    expect((await rows('oauth_clients')).map((row) => row.client_id)).toEqual([approved])
    expect(await rows('oauth_auth_codes')).toEqual([])
    expect((await send('GET', `/oauth/client?client_id=${unused}`)).status).toBe(404)
  })

  it('does not know other clients', async () => {
    for (const id of ['', 'x', `custos_client_${'0'.repeat(32)}`]) expect((await send('GET', `/oauth/client?client_id=${id}`)).status).toBe(404)
  })
})

describe('POST /oauth/approve', () => {
  it('works with a website session and with the primary key, and returns a code to the registered address', async () => {
    const client = await registerApp([`${APP}?keep=1`, APP])
    const [{ sessionToken }, { key }] = [await signInWith(), await newAccount()]
    for (const credential of [sessionToken, key]) {
      const { status, body, headers } = await post('/oauth/approve', approval(client, { redirect_uri: `${APP}?keep=1`, state: 'a b&c=d', scope: 'mcp:tools offline_access', resource: MCP }), credential)
      expect(status).toBe(200)
      expect(headers.get('cache-control')).toBe('no-store')
      const url = new URL(body.redirectUrl)
      expect(url.origin + url.pathname).toBe(APP)
      expect(Object.fromEntries(url.searchParams)).toEqual({ keep: '1', state: 'a b&c=d', code: expect.stringMatching(/^custos_oac_[0-9a-f]{64}$/) })
      const row = (await rows('oauth_auth_codes')).find((item) => item.code_hash === sha256(url.searchParams.get('code')!))
      expect(row).toMatchObject({ client_id: client, scope: 'mcp:tools', resource: MCP, used_at: null, expires_at: new Date(START + 300_000).toISOString() })
    }
    expect(new URL((await post('/oauth/approve', approval(client), key)).body.redirectUrl).searchParams.has('state')).toBe(false)
  })

  it('refuses requests that are not exactly right', async () => {
    const client = await registerApp()
    const { key } = await newAccount()
    const cases: [Json, number][] = [
      [{ client_id: `custos_client_${'0'.repeat(32)}` }, 404], [{ client_id: undefined }, 404], [{ redirect_uri: `${APP}/` }, 400], [{ redirect_uri: `${APP}?x=1` }, 400], [{ redirect_uri: 'https://evil.example/' }, 400],
      [{ redirect_uri: undefined }, 400], [{ response_type: 'token' }, 400], [{ code_challenge_method: 'plain' }, 400], [{ code_challenge_method: undefined }, 400], [{ code_challenge: undefined }, 400],
      [{ code_challenge: 'x'.repeat(42) }, 400], [{ code_challenge: 'x'.repeat(129) }, 400], [{ code_challenge: `${'x'.repeat(42)}=` }, 400], [{ resource: 'https://other.example/mcp' }, 400], [{ state: 5 }, 400], [{ extra: 1 }, 400],
    ]
    for (const [change, status] of cases) expect((await post('/oauth/approve', approval(client, change), key)).status, JSON.stringify(change)).toBe(status)
    expect(await rows('oauth_auth_codes')).toEqual([])
  })

  it('is for the owner only: no credential, an extra key and a connected app are refused', async () => {
    const { id, key } = await newAccount()
    await set(id, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + DAY}`)
    const extra = (await post('/v1/account/keys', {}, key)).body.apiKey as string
    const { access, clientId } = await connectApp(key)
    expect((await post('/oauth/approve', approval(clientId))).status).toBe(401)
    for (const credential of [extra, access]) expect(await post('/oauth/approve', approval(clientId), credential)).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
  })
})

describe('the code exchange', () => {
  it('gives tokens for the right verifier, as a form and as JSON, and stores only hashes', async () => {
    const { key } = await newAccount()
    const client = await registerApp()
    const first = await exchange(await newCodeFor(client, key, { resource: MCP }), client, { resource: MCP })
    expect(first.status).toBe(200)
    expect([first.headers.get('cache-control'), first.headers.get('pragma')]).toEqual(['no-store', 'no-cache'])
    expect(first.body).toEqual({
      access_token: expect.stringMatching(/^custos_oat_[0-9a-f]{64}$/), token_type: 'Bearer', expires_in: 3_600, refresh_token: expect.stringMatching(/^custos_ort_[0-9a-f]{64}$/), scope: 'mcp:tools',
    })
    const json = await post('/oauth/token', { grant_type: 'authorization_code', code: await newCodeFor(client, key), client_id: client, redirect_uri: APP, code_verifier: VERIFIER })
    expect(json.status).toBe(200)
    const [row] = await rows('oauth_tokens')
    expect(row).toMatchObject({
      token_hash: sha256(first.body.access_token), refresh_token_hash: sha256(first.body.refresh_token), expires_at: new Date(START + HOUR).toISOString(), refresh_expires_at: new Date(START + 30 * DAY).toISOString(),
    })
    expect(JSON.stringify([await rows('oauth_tokens'), await rows('oauth_auth_codes')])).not.toMatch(/custos_o[a-z]{2}_/)
  })

  it('refuses a wrong verifier, address, client or resource, and the code is gone after that', async () => {
    const { key } = await newAccount()
    const [client, other] = [await registerApp(), await registerApp()]
    const changes: Record<string, string>[] = [{ code_verifier: 'y'.repeat(50) }, { redirect_uri: `${APP}/` }, { client_id: other }]
    for (const change of changes) {
      const code = await newCodeFor(client, key)
      const refused = await exchange(code, client, change)
      expect(refused, JSON.stringify(change)).toMatchObject({ status: 400, body: { error: 'invalid_grant' } })
      expect(refused.headers.get('cache-control')).toBe('no-store')
      expect((await exchange(code, client)).body.error).toBe('invalid_grant')
    }
    expect((await exchange(await newCodeFor(client, key), client, { resource: 'https://other.example/' })).body.error).toBe('invalid_target')
    expect(await rows('oauth_tokens')).toEqual([])
  })

  it('refuses a code after five minutes', async () => {
    const { key } = await newAccount()
    const client = await registerApp()
    const code = await newCodeFor(client, key)
    vi.setSystemTime(START + 300_000)
    expect((await exchange(code, client)).body.error).toBe('invalid_grant')
  })

  it('takes a code once, also when requests race, and ends the connection when the code comes back', async () => {
    const { key } = await newAccount()
    const client = await registerApp()
    const raced = await newCodeFor(client, key)
    // A code that comes back ends what it began, whichever of the requests is first.
    const won = (await Promise.all([exchange(raced, client), exchange(raced, client), exchange(raced, client)])).filter(({ status }) => status === 200)
    expect(won.length).toBeLessThanOrEqual(1)
    for (const { body } of won) expect((await send('GET', '/v1/account', { key: body.access_token })).status).toBe(401)
    expect((await rows('oauth_tokens')).filter((row) => row.revoked_at === null)).toEqual([])
    const other = await exchange(await newCodeFor(client, key), client)
    const code = await newCodeFor(client, key)
    const { body } = await exchange(code, client)
    expect((await send('GET', '/v1/account', { key: body.access_token })).status).toBe(200)
    expect((await exchange(code, client)).body.error).toBe('invalid_grant')
    expect((await send('GET', '/v1/account', { key: body.access_token })).status).toBe(401)
    // Another connection of the same app and account goes on.
    expect((await send('GET', '/v1/account', { key: other.body.access_token })).status).toBe(200)
  })

  it('makes no tokens when the code came back while its exchange was still running', async () => {
    const { key } = await newAccount()
    const client = await registerApp()
    const code = await newCodeFor(client, key)
    // The first exchange has used the code up and has not stored its tokens yet.
    await db.prepare('UPDATE oauth_auth_codes SET used_at = ?1').bind(new Date(START).toISOString()).run()
    expect((await exchange(code, client)).body.error).toBe('invalid_grant')
    expect(await insertTokens(db, { access: 'a', refresh: 'b' }, sha256(code), START)).toBe(false)
    expect(await rows('oauth_tokens')).toEqual([])
  })

  it('answers bad requests as OAuth asks', async () => {
    const cases: [Record<string, string>, string][] = [
      [{}, 'invalid_request'], [{ grant_type: 'password' }, 'unsupported_grant_type'], [{ grant_type: 'authorization_code' }, 'invalid_request'], [{ grant_type: 'refresh_token' }, 'invalid_request'],
      [{ grant_type: 'refresh_token', refresh_token: 'x', client_id: 'x' }, 'invalid_grant'], [{ grant_type: 'refresh_token', refresh_token: `custos_ort_${'0'.repeat(64)}` }, 'invalid_request'],
    ]
    for (const [params, error] of cases) expect(await form('/oauth/token', params)).toMatchObject({ status: 400, body: { error, error_description: expect.any(String) } })
    const twice = await handle(new Request('https://custos.test/oauth/token', { method: 'POST', body: new URLSearchParams('grant_type=refresh_token&grant_type=password') }), env())
    expect(await twice.json()).toMatchObject({ error: 'invalid_request' })
    expect((await form('/oauth/token', { grant_type: 'refresh_token', refresh_token: `custos_ort_${'0'.repeat(64)}`, client_id: 'x' }, mailEnv({ BILLING_DB: down() }))).status).toBe(503)
  })

  it('lets nothing cache an answer, also not a refusal', async () => {
    const limited = env({ CHECK_LIMIT: { limit: async () => ({ success: false }) } })
    const answers = [
      await form('/oauth/token', { code: 'x'.repeat(70_000) }), await form('/oauth/token', {}, limited), await post('/oauth/approve', {}, undefined, { env: limited }),
      await post('/v1/auth/email/start', { email: 'x' }), await post('/v1/auth/email/verify', { email: 'x' }),
    ]
    expect(answers.map(({ status }) => status)).toEqual([413, 429, 429, 400, 400])
    for (const { headers } of answers) expect(headers.get('cache-control')).toBe('no-store')
  })
})

describe('refresh', () => {
  it('rotates both tokens, and the old ones stop working', async () => {
    const { id, key } = await newAccount()
    const first = await connectApp(key)
    vi.setSystemTime(START + 2 * HOUR)
    expect((await send('GET', '/v1/account', { key: first.access })).status).toBe(401)
    const second = await refresh(first.refresh, { client_id: first.clientId })
    expect(second).toMatchObject({ status: 200, body: { token_type: 'Bearer', expires_in: 3_600, scope: 'mcp:tools' } })
    expect(second.body.refresh_token).not.toBe(first.refresh)
    expect((await balance(second.body.access_token)).accountId).toBe(id)
    expect((await refresh(first.refresh)).body.error).toBe('invalid_grant')
    const third = await refresh(second.body.refresh_token)
    expect(third.status).toBe(200)
    expect((await send('GET', '/v1/account', { key: second.body.access_token })).status).toBe(401)
  })

  it('gives one set of tokens when requests race, and the winner keeps working', async () => {
    const { key } = await newAccount()
    const { refresh: old } = await connectApp(key)
    const won = (await Promise.all(Array.from({ length: 5 }, () => refresh(old)))).filter(({ status }) => status === 200)
    expect(won).toHaveLength(1)
    expect((await send('GET', '/v1/account', { key: won[0]!.body.access_token })).status).toBe(200)
  })

  it('ends the whole connection when an old token comes back later', async () => {
    const { key } = await newAccount()
    const [victim, other] = [await connectApp(key), await connectApp(key)]
    const next = (await refresh(victim.refresh)).body
    vi.setSystemTime(START + 2 * 60_000)
    expect((await refresh(victim.refresh)).status).toBe(400)
    expect((await send('GET', '/v1/account', { key: next.access_token })).status).toBe(401)
    expect((await refresh(next.refresh_token)).status).toBe(400)
    // Another app of the same account is not affected.
    expect((await send('GET', '/v1/account', { key: other.access })).status).toBe(200)
  })

  it('refuses another client without using the token up, and a token of 30 days', async () => {
    const { key } = await newAccount()
    const { refresh: token } = await connectApp(key)
    expect((await refresh(token, { client_id: await registerApp() })).body.error).toBe('invalid_grant')
    const next = await refresh(token)
    expect(next.status).toBe(200)
    vi.setSystemTime(START + 30 * DAY)
    expect((await refresh(next.body.refresh_token)).body.error).toBe('invalid_grant')
  })
})

describe('POST /oauth/revoke', () => {
  it('ends a connection by either token, and always answers 200', async () => {
    const { key } = await newAccount()
    for (const kind of ['access', 'refresh'] as const) {
      const app = await connectApp(key)
      for (let i = 0; i < 2; i += 1) expect((await form('/oauth/revoke', { token: app[kind], token_type_hint: 'access_token' })).status).toBe(200)
      expect((await send('GET', '/v1/account', { key: app.access })).status).toBe(401)
      expect((await refresh(app.refresh)).status).toBe(400)
    }
    const app = await connectApp(key)
    for (const params of [{ token: 'nonsense' }, { token: `custos_oat_${'0'.repeat(64)}` }, { token: key }, {}]) expect((await form('/oauth/revoke', params as Record<string, string>)).status).toBe(200)
    expect((await post('/oauth/revoke', { token: app.access })).status).toBe(200)
    expect((await send('GET', '/v1/account', { key: app.access })).status).toBe(401)
    expect((await balance(key)).accountId).toBeDefined()
  })
})

describe('ending a connection', () => {
  it('also works with a token that was replaced, because a thief may hold the new one', async () => {
    const { key } = await newAccount()
    for (const kind of ['access', 'refresh'] as const) {
      const app = await connectApp(key)
      const stolen = (await refresh(app.refresh)).body
      expect((await form('/oauth/revoke', { token: app[kind] })).status).toBe(200)
      expect((await send('GET', '/v1/account', { key: stolen.access_token })).status).toBe(401)
      expect((await refresh(stolen.refresh_token)).status).toBe(400)
    }
  })

  it('leaves the other connections of the same app alone', async () => {
    const { key } = await newAccount()
    const client = await registerApp()
    const [one, two] = [(await exchange(await newCodeFor(client, key), client)).body, (await exchange(await newCodeFor(client, key), client)).body]
    for (const token of [one.refresh_token, one.access_token]) await form('/oauth/revoke', { token })
    expect((await send('GET', '/v1/account', { key: one.access_token })).status).toBe(401)
    expect((await send('GET', '/v1/account', { key: two.access_token })).status).toBe(200)
  })

  it('lets the owner end all of them, with the codes that are still open, and nobody else', async () => {
    const [{ id, key }, stranger] = [await newAccount(), await newAccount()]
    await set(id, `plan = 'team', plan_checks = 10, plan_expires_at = ${START + DAY}`)
    const extra = (await post('/v1/account/keys', {}, key)).body.apiKey as string
    const [one, two, theirs] = [await connectApp(key), await connectApp(key), await connectApp(stranger.key)]
    await refresh(one.refresh)
    const code = await newCodeFor(two.clientId, key)
    const end = (credential?: string) => send('DELETE', '/v1/account/connections', { key: credential })
    expect((await end()).status).toBe(401)
    for (const credential of [extra, two.access]) expect(await end(credential)).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    const { status, body, headers } = await end(key)
    expect({ status, body }).toEqual({ status: 200, body: { disconnected: 2 } })
    expect(headers.get('cache-control')).toBe('no-store')
    expect((await send('GET', '/v1/account', { key: two.access })).status).toBe(401)
    expect((await refresh(two.refresh)).status).toBe(400)
    expect((await exchange(code, two.clientId)).body.error).toBe('invalid_grant')
    expect((await send('GET', '/v1/account', { key: theirs.access })).status).toBe(200)
    expect((await end(key)).body).toEqual({ disconnected: 0 })
    expect((await balance(key)).accountId).toBe(id)
    expect((await end((await signInWith()).sessionToken)).body).toEqual({ disconnected: 0 })
  })
})

describe('an OAuth token', () => {
  it.each(METERED)('pays for %s from the account, and stops when it expires', async (_name, run) => {
    const { id, key } = await newAccount()
    const { access } = await connectApp(key)
    const { ok, billing } = await run(access)
    expect({ ok, billing }).toMatchObject({ ok: true, billing: { source: 'free', freeMonthlyRemaining: 24 } })
    expect((await balance(key)).freeMonthlyRemaining).toBe(24)
    await useFree(id)
    expect((await run(access)).message).toContain('No checks left')
    vi.setSystemTime(START + HOUR)
    const expired = await run(access)
    expect(expired.ok).toBe(false)
    expect(expired.message).toContain('expired or was revoked')
    expect(expired.message).toContain('Do not sign it.')
  })

  it('reads the balance without the keys, and cannot pay or manage anything', async () => {
    const { id, key } = await newAccount()
    const { access } = await connectApp(key)
    const own = await balance(access)
    expect(own.accountId).toBe(id)
    expect(own).not.toHaveProperty('apiKeys')
    expect((await tool('custos_balance', {}, access)).result.accountId).toBe(id)
    const refusals = [
      await send('GET', '/v1/account/keys', { key: access }), await post('/v1/account/keys', {}, access), await send('DELETE', `/v1/account/keys/key_${'a'.repeat(24)}`, { key: access }),
      await post('/v1/deposit', {}, access), await post('/v1/subscribe', { plan: 'team' }, access),
    ]
    for (const refusal of refusals) expect(refusal).toMatchObject({ status: 403, body: { code: 'primary_key_required' } })
    expect((await tool('custos_keys', {}, access)).message).toContain('https://custosprotocol.com/billing')
  })
})

describe('401 and WWW-Authenticate', () => {
  const plain = `Bearer resource_metadata="${RESOURCE_METADATA}"`
  const invalid = `Bearer error="invalid_token", resource_metadata="${RESOURCE_METADATA}"`

  it('keeps everything that needs no account open without a sign in', async () => {
    for (const [method, params] of [['initialize', INIT], ['ping', {}], ['tools/list', {}]] as const) {
      const { status, body, headers } = await mcp(method, params)
      expect({ status, error: body.error }).toEqual({ status: 200, error: undefined })
      expect(headers.get('www-authenticate')).toBeNull()
    }
    for (const [name, args] of [['custos_plans', {}], ['custos_deposit', {}], ['custos_activate', {}]] as const) {
      const { status, body } = await callTool(name, args)
      expect({ status, isError: body.result.isError }).toEqual({ status: 200, isError: undefined })
    }
  })

  it('starts OAuth on the tools that need an account', async () => {
    for (const [name, args] of [['custos_check', TX], ['custos_check_signature', {}], ['custos_balance', {}], ['custos_keys', {}]] as const) {
      const { status, headers, body } = await callTool(name, args)
      expect(status, name).toBe(401)
      expect(headers.get('www-authenticate')).toBe(plain)
      // The body still explains itself to a client without OAuth.
      expect(body).toMatchObject({ jsonrpc: '2.0', id: 1, result: { isError: true } })
      expect(body.result.content[0].text).toContain('An API key is required.')
    }
  })

  it('answers 401 on every method for a token that expired or was revoked, so the client refreshes it', async () => {
    const { key } = await newAccount()
    const [revoked, expired] = [await connectApp(key), await connectApp(key)]
    expect((await mcp('initialize', INIT, expired.access)).status).toBe(200)
    await form('/oauth/revoke', { token: revoked.access })
    const refused = async (token: string) => {
      for (const [method, params] of [['initialize', INIT], ['tools/list', {}], ['tools/call', { name: 'custos_check', arguments: TX }], ['tools/call', { name: 'custos_plans', arguments: {} }]] as const) {
        const { status, headers } = await mcp(method, params, token)
        expect({ status, header: headers.get('www-authenticate') }, method).toEqual({ status: 401, header: invalid })
      }
      for (const { status, headers } of [await check(token), await checkSignature(token), await send('GET', '/v1/account', { key: token })]) {
        expect({ status, header: headers.get('www-authenticate') }).toEqual({ status: 401, header: invalid })
      }
    }
    await refused(revoked.access)
    vi.setSystemTime(START + HOUR)
    await refused(expired.access)
    await refused(`custos_oat_${'0'.repeat(64)}`)
  })

  it('is on the REST routes too, and in a form a browser can read', async () => {
    const { status, headers } = await check(undefined, { headers: { Origin: 'https://custosprotocol.com' } })
    expect([status, headers.get('www-authenticate')]).toEqual([401, plain])
    expect(headers.get('access-control-expose-headers')).toContain('WWW-Authenticate')
  })

  it('leaves the other refusals as tool errors, and answers in the format that was asked for', async () => {
    const { id, key } = await newAccount()
    await useFree(id)
    const { status, headers } = await callTool('custos_check', TX, key)
    expect([status, headers.get('www-authenticate')]).toEqual([200, null])
    const response = await handle(new Request('https://custos.test/mcp', {
      method: 'POST', headers: { accept: 'text/event-stream', 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: TX } }),
    }), env())
    expect([response.status, response.headers.get('content-type'), response.headers.get('www-authenticate')]).toEqual([401, 'text/event-stream', plain])
  })

  it('looks up only so many made up tokens of one address', async () => {
    const prepare = vi.spyOn(db, 'prepare')
    const made = `custos_oat_${'0'.repeat(64)}`
    expect((await mcp('tools/list', {}, made, { env: env({ COMPANY_LIMIT: { limit: async () => ({ success: false }) } }) })).status).toBe(200)
    expect(prepare).not.toHaveBeenCalled()
    expect((await mcp('tools/list', {}, made, { env: env({ COMPANY_LIMIT: { limit: async () => ({ success: true }) } }) })).status).toBe(401)
  })

  it('lets a well formed token through when the database is down, as it does for a key', async () => {
    const options = { env: env({ BILLING_DB: down() }) }
    const { access } = await connectApp((await newAccount()).key)
    expect((await rpcCall('tools/list', {}, access, options)).result).toBeDefined()
    expect((await check(access, options)).body.billing).toEqual({ source: 'unmetered' })
  })
})

it('derives the S256 challenge as RFC 7636 does', () => {
  expect(sha256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', 'base64url')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  expect(CHALLENGE).toHaveLength(43)
})
