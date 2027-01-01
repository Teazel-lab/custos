import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decide } from '../worker'
import { cancelUrl, parseRequest } from '../src/connect'
import { renderConnect } from '../src/connectpage'
import { noscriptHtml } from '../src/prerender'
import { classifyPath, PUBLIC_ROUTES, sitemapXml } from '../src/routes'
import { acceptTerms, resetTermsForTests, termsModalNeeded } from '../src/terms'
import { accountBody, fakeApi, KEY, SESSION, sessionBody } from './billing-harness'
import { fakeDocument, Node } from './fakedom'

const CLIENT = `custos_client_${'a'.repeat(32)}`
const BACK = 'https://claude.ai/api/mcp/auth_callback'
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
const RESOURCE = 'https://api.custosprotocol.com/mcp'
const QUERY = { client_id: CLIENT, redirect_uri: BACK, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', state: 's 1', scope: 'mcp:tools', resource: RESOURCE }
const query = (change: Record<string, string | undefined> = {}) =>
  `?${new URLSearchParams(Object.entries({ ...QUERY, ...change }).filter((entry): entry is [string, string] => entry[1] !== undefined))}`

class Storage {
  data = new Map<string, string>()
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) { this.data.set(key, value) }
}

let stored: { local: Storage; session: Storage }
let went: string[]
let close = () => {}
const settled = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

beforeEach(() => {
  resetTermsForTests()
  stored = { local: new Storage(), session: new Storage() }
  went = []
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('localStorage', stored.local)
  vi.stubGlobal('sessionStorage', stored.session)
})
afterEach(() => {
  close()
  close = () => {}
  vi.unstubAllGlobals()
})

type Routes = Parameters<typeof fakeApi>[0]
const client = (redirectUris: unknown = [BACK], name = 'Claude') => () => Response.json({ client_id: CLIENT, client_name: name, redirect_uris: redirectUris })

async function open(search = query(), routes: Routes = {}) {
  const server = fakeApi({
    'GET /oauth/client': client(),
    'GET /v1/account': () => Response.json(accountBody()),
    'POST /v1/auth/email/start': () => Response.json({ sent: true, expiresInSeconds: 600 }),
    'POST /v1/auth/email/verify': () => Response.json(sessionBody()),
    'POST /v1/auth/logout': () => Response.json({ signedOut: true }),
    'POST /oauth/approve': ({ body }) => Response.json({ redirectUrl: `${body.redirect_uri}?code=custos_oac_1&state=${encodeURIComponent(body.state ?? '')}` }),
    ...routes,
  })
  vi.stubGlobal('fetch', server.fetch)
  vi.stubGlobal('location', { search, assign: (url: string) => void went.push(url) })
  const root = new Node('main')
  close = renderConnect(root as unknown as HTMLElement)
  await settled()
  const buttons = () => root.all().filter((node) => node.tag === 'button')
  const button = (label: string) => buttons().find((node) => node.textContent === label)
  const click = async (label: string) => {
    const found = button(label)
    if (!found) throw new Error(`no button ${label}`)
    found.dispatchEvent(new Event('click'))
    await settled()
  }
  const box = (placeholder: string) => root.all().find((node) => node.tag === 'input' && node.placeholder === placeholder)!
  const paths = () => server.sent.map(({ method, path }) => `${method} ${path}`)
  return { root, server, buttons, button, click, box, paths, text: () => visible(root) }
}
type Page = Awaited<ReturnType<typeof open>>

function visible(node: Node): string {
  if (node.hidden) return ''
  return node.children.length === 0 ? node.textContent : node.children.map((item) => (typeof item === 'string' ? item : visible(item))).join(' ')
}

async function emailSignIn(page: Page): Promise<void> {
  page.box('you@example.com').value = 'ada@example.com'
  await page.click('Email me a code')
  page.box('123456').value = '123 456'
  await page.click('Sign in')
}

describe('the request in the link', () => {
  it('reads a whole request', () => {
    expect(parseRequest(query())).toEqual({ clientId: CLIENT, redirectUri: BACK, codeChallenge: CHALLENGE, state: 's 1', scope: 'mcp:tools', resource: RESOURCE })
    expect(parseRequest(query({ state: undefined, scope: undefined, resource: undefined }))).toMatchObject({ state: null, scope: null, resource: null })
    expect(parseRequest('')).toBeNull()
    expect(parseRequest('?utm_source=x')).toBeNull()
  })

  it.each([
    ['no client', { client_id: undefined }], ['a strange client', { client_id: 'x' }], ['no redirect_uri', { redirect_uri: undefined }], ['a script', { redirect_uri: 'javascript:alert(1)' }],
    ['plain http', { redirect_uri: 'http://evil.example/' }], ['userinfo', { redirect_uri: 'https://claude.ai@evil.example/' }], ['no response_type', { response_type: undefined }], ['a token request', { response_type: 'token' }],
    ['no challenge', { code_challenge: undefined }], ['a short challenge', { code_challenge: 'abc' }], ['a plain challenge', { code_challenge_method: 'plain' }], ['no method', { code_challenge_method: undefined }],
  ])('refuses %s, asks the API nothing and offers no way out', async (_name, change) => {
    acceptTerms()
    const page = await open(query(change))
    expect(page.text()).toContain('This link is not complete or not valid')
    expect(page.server.sent).toEqual([])
    expect(page.buttons()).toEqual([])
    expect(went).toEqual([])
  })

  it('refuses a parameter that is there twice', () => {
    expect(() => parseRequest(`${query()}&redirect_uri=https://evil.example/`)).toThrow('there twice')
  })

  it('explains itself without a request', async () => {
    const page = await open('')
    expect(page.text()).toContain('https://api.custosprotocol.com/mcp')
    expect(page.server.sent).toEqual([])
  })
})

describe('the terms gate', () => {
  it('shows the dialog on /connect, and does nothing for a click that gets through', async () => {
    expect(termsModalNeeded('/connect', false)).toBe(true)
    const page = await open()
    expect(page.text()).toContain('Claude')
    page.box('custos_...').value = KEY
    page.box('you@example.com').value = 'ada@example.com'
    for (const item of page.buttons()) {
      expect(item.disabled, item.textContent).toBe(true)
      item.dispatchEvent(new Event('click'))
    }
    await settled()
    expect(page.paths()).toEqual(['GET /oauth/client'])
    expect(went).toEqual([])
    acceptTerms()
    expect(page.button('Cancel')!.disabled).toBe(false)
    expect(page.button('Email me a code')!.disabled).toBe(false)
    // Nobody is signed in yet.
    expect(page.button('Approve')!.disabled).toBe(true)
  })
})

describe('the app', () => {
  it('shows who asks, where it leads and what is shared', async () => {
    const page = await open()
    for (const part of ['Claude', 'https://claude.ai', 'has not verified it', 'safe, warn, or danger', 'Read your account usage', 'wallet private keys or seed phrase', 'Signing or sending transactions']) expect(page.text()).toContain(part)
    const local = await open(query({ redirect_uri: 'http://localhost:4000/cb' }), { 'GET /oauth/client': client(['http://localhost:4000/cb']) })
    expect(local.text()).toContain('http://localhost:4000, an app on this computer')
  })

  it.each([
    ['an address that is not registered', client([`${BACK}/`, 'https://claude.ai/'])],
    ['an unknown app', () => Response.json({ error: 'This app is not registered with Custos.' }, { status: 404 })],
    ['an answer about another app', () => Response.json({ client_id: 'other', client_name: 'x', redirect_uris: [BACK] })],
    ['no list of addresses', client(undefined as never)],
  ])('never redirects for %s, neither with Approve nor with Cancel', async (_name, answer) => {
    acceptTerms()
    const page = await open(query(), { 'GET /oauth/client': _name === 'no list of addresses' ? () => Response.json({ client_id: CLIENT, client_name: 'x' }) : answer })
    page.box('custos_...').value = KEY
    await page.click('Use this key')
    for (const label of ['Approve', 'Cancel']) {
      expect(page.button(label)!.disabled, label).toBe(true)
      await page.click(label)
    }
    expect(went).toEqual([])
    expect(page.paths()).not.toContain('POST /oauth/approve')
  })

  it('can ask again after an outage', async () => {
    acceptTerms()
    let isDown = true
    const page = await open(query(), { 'GET /oauth/client': (sent) => { if (isDown) throw new TypeError('offline'); return client()(...([sent] as unknown as [])) } })
    expect(page.text()).toContain('could not be reached')
    isDown = false
    await page.click('Try again')
    expect(page.button('Cancel')!.disabled).toBe(false)
  })
})

describe('approve', () => {
  it('signs in with a 6 digit code, approves, ends the sign in and goes back to the app', async () => {
    acceptTerms()
    const page = await open()
    await emailSignIn(page)
    expect(page.server.sent.find(({ path }) => path.endsWith('/start'))!.body).toEqual({ email: 'ada@example.com' })
    expect(page.server.sent.find(({ path }) => path.endsWith('/verify'))!.body).toEqual({ email: 'ada@example.com', code: '123456' })
    expect(page.text()).toContain('ada@example.com')
    await page.click('Approve')
    const sent = page.server.sent.find(({ path }) => path === '/oauth/approve')!
    expect(sent.headers.get('authorization')).toBe(`Bearer ${SESSION}`)
    expect(sent.body).toEqual(QUERY)
    expect(went).toEqual([`${BACK}?code=custos_oac_1&state=s%201`])
    expect(page.server.sent.at(-1)).toMatchObject({ path: '/v1/auth/logout' })
    // The way back is taken once.
    await page.click('Approve')
    await page.click('Cancel')
    expect(went).toHaveLength(1)
  })

  it('asks for a numeric one time code, and sends the optional key to link', async () => {
    acceptTerms()
    const page = await open()
    const code = page.box('123456')
    expect([code.attrs.get('inputmode'), code.attrs.get('autocomplete')]).toEqual(['numeric', 'one-time-code'])
    page.box('you@example.com').value = 'ada@example.com'
    await page.click('Email me a code')
    code.value = '12'
    await page.click('Sign in')
    expect(page.text()).toContain('Enter the 6 digits from the email.')
    code.value = '123456'
    page.box('custos_... (optional)').value = `0x${'1'.repeat(64)}`
    await page.click('Sign in')
    expect(page.text()).toContain('was not sent')
    expect(page.paths()).not.toContain('POST /v1/auth/email/verify')
    page.box('custos_... (optional)').value = KEY
    await page.click('Sign in')
    expect(page.server.sent.at(-1)!.body).toEqual({ email: 'ada@example.com', code: '123456', existingApiKey: KEY })
  })

  it('shows what the API says about a wrong code, and stays signed out', async () => {
    acceptTerms()
    const page = await open(query(), { 'POST /v1/auth/email/verify': () => Response.json({ error: 'That code is wrong.', code: 'invalid_code' }, { status: 400 }) })
    await emailSignIn(page)
    expect(page.text()).toContain('That code is wrong.')
    expect(page.button('Approve')!.disabled).toBe(true)
  })

  it('approves with an existing API key, and sends no logout for it', async () => {
    acceptTerms()
    const page = await open(query({ state: undefined, scope: undefined, resource: undefined }))
    page.box('custos_...').value = KEY
    await page.click('Use this key')
    expect(page.box('custos_...').value).toBe('')
    await page.click('Approve')
    const sent = page.server.sent.find(({ path }) => path === '/oauth/approve')!
    expect(sent.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(sent.body).toEqual({ client_id: CLIENT, redirect_uri: BACK, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256' })
    expect(went).toHaveLength(1)
    expect(page.paths()).not.toContain('POST /v1/auth/logout')
  })

  it('shows the checks left, and an internal account as unlimited', async () => {
    acceptTerms()
    for (const [extra, shown, hidden] of [[{}, 'Checks left 420', 'Unlimited'], [{ internal: true, totalChecksRemaining: 0 }, 'Checks left Unlimited.', 'Checks left 0']] as const) {
      const page = await open(query(), { 'GET /v1/account': () => Response.json(accountBody(extra)) })
      page.box('custos_...').value = KEY
      await page.click('Use this key')
      expect(page.text()).toContain(shown)
      expect(page.text()).not.toContain(hidden)
      close()
    }
  })

  it('takes no wallet key and no extra key', async () => {
    acceptTerms()
    const page = await open(query(), { 'GET /v1/account': () => Response.json(accountBody({ apiKeys: undefined })) })
    page.box('custos_...').value = `0x${'1'.repeat(64)}`
    await page.click('Use this key')
    expect(page.paths()).toEqual(['GET /oauth/client'])
    page.box('custos_...').value = KEY
    await page.click('Use this key')
    expect(page.text()).toContain('This is an extra API key.')
    expect(page.button('Approve')!.disabled).toBe(true)
  })

  it.each(['https://evil.example/?code=1', 'javascript:alert(1)//?code=1', `${BACK}/x?code=1`, BACK, undefined])('does not follow an answer that leads to %s', async (redirectUrl) => {
    acceptTerms()
    const page = await open(query(), { 'POST /oauth/approve': () => Response.json({ redirectUrl }) })
    page.box('custos_...').value = KEY
    await page.click('Use this key')
    await page.click('Approve')
    expect(went).toEqual([])
    expect(page.text()).toContain('named another return address')
  })

  it('shows a refusal and lets the user try again', async () => {
    acceptTerms()
    const page = await open(query(), { 'POST /oauth/approve': () => Response.json({ error: 'Your sign in has ended. Sign in again.' }, { status: 401 }) })
    await emailSignIn(page)
    await page.click('Approve')
    expect(page.text()).toContain('Your sign in has ended.')
    expect(went).toEqual([])
    await page.click('Use another account')
    expect(page.button('Email me a code')!.disabled).toBe(false)
  })
})

describe('cancel', () => {
  it('goes back to the confirmed address with access_denied and the state, without a sign in', async () => {
    acceptTerms()
    const page = await open()
    await page.click('Cancel')
    expect(went).toEqual([`${BACK}?error=access_denied&state=s+1`])
    expect(page.paths()).toEqual(['GET /oauth/client'])
  })

  it('keeps the query of the address, and adds no state that was not there', () => {
    const request = parseRequest(query({ redirect_uri: `${BACK}?a=1`, state: undefined }))!
    expect(cancelUrl({ name: 'x', request })).toBe(`${BACK}?a=1&error=access_denied`)
  })
})

describe('what stays', () => {
  it('keeps the sign in out of storage, and ends it when the user leaves', async () => {
    acceptTerms()
    const page = await open()
    await emailSignIn(page)
    expect([...stored.local.data.keys()]).toEqual(['custos_terms_v1'])
    expect(stored.session.data.size).toBe(0)
    expect(page.root.textContent).not.toContain(SESSION)
    close()
    await settled()
    expect(page.server.sent.at(-1)).toMatchObject({ path: '/v1/auth/logout' })
    for (const file of ['connect.ts', 'connectpage.ts', 'signin.ts']) {
      expect(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')).not.toMatch(/(?:local|session)Storage|document\.cookie|indexedDB/)
    }
  })
})

describe('route and copy', () => {
  it('is a public page with its own prerendered file', () => {
    expect(classifyPath('/connect/')).toEqual({ kind: 'page', path: '/connect' })
    expect(decide('GET', '/connect')).toEqual({ action: 'shell', status: 200, asset: '/_prerender/connect' })
    expect(sitemapXml()).toContain('https://custosprotocol.com/connect')
    expect(readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')).toContain("'/connect': renderConnect")
  })

  it('has no dashes in its prose, and claims a verdict and nothing more', async () => {
    acceptTerms()
    const page = await open()
    const before = page.text()
    await emailSignIn(page)
    const { title, description } = PUBLIC_ROUTES['/connect']!
    const main = /<main>([\s\S]*)<\/main>/.exec(noscriptHtml('/connect'))![1]!.replace(/<[^>]+>/g, ' ')
    const empty = (await open('')).text()
    const wrong = (await open(query({ response_type: 'x' }))).text()
    for (const text of [before, page.text(), title, description, main, empty, wrong]) {
      expect(text).not.toMatch(/[-‒-―]/)
      expect(text).not.toMatch(/\bblock(?:s|ed|ing)?\b/i)
    }
    for (const file of ['connect.ts', 'connectpage.ts', 'signin.ts']) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
      expect(source).not.toMatch(/[‒-―]/)
      // Every string that reads like prose.
      for (const [, prose] of source.matchAll(/['`]([A-Z][^'`\n]*? [^'`\n]*)['`]/g)) expect(prose).not.toMatch(/ - |\bblock/i)
    }
  })
})
