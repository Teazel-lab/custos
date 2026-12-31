import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decide } from '../worker'
import { paymentHold, renderBilling, resetBillingForTests } from '../src/billingpage'
import { noscriptHtml, SITE_LINKS } from '../src/prerender'
import { classifyPath, metaForPath, PUBLIC_ROUTES } from '../src/routes'
import { acceptTerms, resetTermsForTests, termsModalNeeded } from '../src/terms'
import { accountBody, credited, EXTRA_KEY, fakeApi, fakeWallet, KEY, payer, plansBody, SESSION, sessionBody, tampered, terms402, TX, type Json, type Sent } from './billing-harness'
import { fakeDocument, Node } from './fakedom'

const NOW = Date.UTC(2026, 11, 28, 12)
const TEAM = { id: 'team', checksRemaining: 22_990, expiresAt: '2027-01-27T12:00:00.000Z' }
const PRIMARY = accountBody().apiKeys[0] as Json
const EXTRA = { id: `key_${'c'.repeat(24)}`, name: 'agent 1', primary: false, status: 'active', createdAt: '2026-12-20T00:00:00.000Z' }

class Storage {
  data = new Map<string, string>()
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) { this.data.set(key, value) }
}

let stored: { local: Storage; session: Storage }
let wallet: ReturnType<typeof fakeWallet>
let account: Json
let confirms: string[]
/** The addresses of the account at the API. */
let emails: string[]
let close = () => {}

/** Lets every promise that is ready run to its end. */
const settled = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

beforeEach(() => {
  resetTermsForTests()
  resetBillingForTests()
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  stored = { local: new Storage(), session: new Storage() }
  wallet = fakeWallet()
  account = accountBody()
  confirms = []
  emails = []
  vi.stubGlobal('document', fakeDocument)
  vi.stubGlobal('localStorage', stored.local)
  vi.stubGlobal('sessionStorage', stored.session)
  vi.stubGlobal('window', { ethereum: wallet.provider, addEventListener() {}, dispatchEvent() {}, confirm: (text: string) => { confirms.push(text); return true } })
})
afterEach(() => {
  close()
  wallet.emit('disconnect')
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

const emailsBody = (): Json => ({ accountId: account.accountId, emails: emails.map((email, i) => ({ email, addedAt: `2026-12-0${i + 1}T00:00:00.000Z`, verifiedAt: `2026-12-0${i + 1}T00:00:00.000Z` })) })

type Routes = Parameters<typeof fakeApi>[0]
function open(routes: Routes = {}) {
  const server = fakeApi({
    'GET /v1/plans': () => Response.json(plansBody),
    'GET /v1/account': () => Response.json(account),
    'GET /v1/account/emails': () => Response.json(emailsBody()),
    'POST /v1/accounts': () => Response.json({ accountId: account.accountId, apiKey: KEY }, { status: 201 }),
    'POST /v1/deposit': ({ body }) => terms402(Number(body.amountUsd) * 1e6),
    'PAID /v1/deposit': () => credited(),
    'POST /v1/auth/email/start': () => Response.json({ sent: true, expiresInSeconds: 600 }),
    'POST /v1/auth/email/verify': () => Response.json(sessionBody(account)),
    'POST /v1/auth/logout': () => Response.json({ signedOut: true }),
    ...routes,
  })
  vi.stubGlobal('fetch', server.fetch)
  const root = new Node('main')
  close = renderBilling(root as unknown as HTMLElement)
  const buttons = () => root.all().filter((node) => node.tag === 'button')
  const button = (label: string) => {
    const found = buttons().find((node) => node.textContent === label)
    if (!found) throw new Error(`no button ${label}`)
    return found
  }
  const click = async (label: string) => {
    button(label).dispatchEvent(new Event('click'))
    await settled()
  }
  const box = (placeholder: string) => root.all().find((node) => node.tag === 'input' && node.placeholder === placeholder)!
  return { root, server, buttons, button, click, box, text: () => visible(root) }
}
type Page = ReturnType<typeof open>

function visible(node: Node): string {
  if (node.hidden) return ''
  return node.children.length === 0 ? node.textContent : node.children.map((item) => (typeof item === 'string' ? item : visible(item))).join(' ')
}

async function signIn(page: Page, key = KEY): Promise<void> {
  page.box('custos_...').value = key
  await page.click('Load account')
}

/** Loaded account and connected wallet: ready to pay. */
async function ready(routes: Routes = {}): Promise<Page> {
  acceptTerms()
  const page = open(routes)
  await settled()
  await signIn(page)
  await page.click('Connect Browser wallet')
  return page
}

describe('the terms gate', () => {
  it('shows the site-wide terms dialog on /billing until the terms are accepted', () => {
    expect(termsModalNeeded('/billing', false)).toBe(true)
    expect(termsModalNeeded('/billing', true)).toBe(false)
  })

  it('keeps every action off, and does nothing for a click that gets through', async () => {
    const page = open()
    await settled()
    page.box('custos_...').value = KEY
    const amounts = ['$1', '$5', '$10', '$25']
    for (const item of page.buttons()) {
      if (amounts.includes(item.textContent)) continue
      expect(item.disabled, item.textContent).toBe(true)
      item.dispatchEvent(new Event('click'))
    }
    await settled()
    expect(page.server.sent.map(({ path }) => path)).toEqual(['/v1/plans'])
    expect(wallet.methods).toEqual([])
    expect(paymentHold()).toContain('Accept the Terms of Use')
    acceptTerms()
    expect(page.button('Create Free Account').disabled).toBe(false)
    expect(page.button('Connect Browser wallet').disabled).toBe(false)
    // Still no account and no wallet.
    expect(page.button('Deposit $1').disabled).toBe(true)
  })
})

describe('the account', () => {
  it('creates one in one click, shows the key once, and waits until it is saved before a payment', async () => {
    acceptTerms()
    const page = open()
    await page.click('Create Free Account')
    expect(page.server.sent.find(({ path }) => path === '/v1/accounts')).toMatchObject({ method: 'POST', body: {} })
    expect(page.server.sent.find(({ path }) => path === '/v1/account')!.headers.get('authorization')).toBe(`Bearer ${KEY}`)
    expect(page.text()).toContain(KEY)
    expect(page.text()).toContain('Save this key now, it is only shown once.')
    await page.click('Connect Browser wallet')
    expect(page.button('Deposit $1').disabled).toBe(true)
    expect(page.text()).toContain('Save your new API key first')
    await page.click('I saved this key')
    expect(page.root.textContent).not.toContain(KEY)
    expect(page.button('Deposit $1').disabled).toBe(false)
  })

  it('copies the key, and says so when the browser refuses', async () => {
    acceptTerms()
    const copied: string[] = []
    vi.stubGlobal('navigator', { clipboard: { writeText: async (value: string) => void copied.push(value) } })
    const page = open()
    await page.click('Create Free Account')
    await page.click('Copy key')
    expect(copied).toEqual([KEY])
    expect(page.text()).toContain('Copied.')
    vi.stubGlobal('navigator', {})
    await page.click('Copy key')
    expect(page.text()).toContain('copy it yourself')
  })

  it('keeps every key out of storage, and wipes it on sign out', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 10 })
    const page = await ready({ 'POST /v1/account/keys': () => Response.json({ name: 'agent 1', apiKey: EXTRA_KEY }, { status: 201 }), 'GET /v1/account/keys': () => Response.json({ maxActiveKeys: 10, keys: [PRIMARY, EXTRA] }) })
    await page.click('Create key')
    await page.click('Deposit $1')
    // Another page of the site and back: still signed in, from memory.
    close()
    const again = open()
    await settled()
    expect(again.text()).toContain('420')
    expect([...stored.local.data.keys()]).toEqual(['custos_terms_v1'])
    expect(stored.session.data.size).toBe(0)
    expect(JSON.stringify([...stored.local.data])).not.toMatch(/custos_[0-9a-f]{24}/)
    await again.click('Sign out and clear key')
    expect(again.root.textContent).not.toMatch(/custos_[0-9a-f]{24}/)
    expect(again.text()).toContain('Create Free Account')
    expect(paymentHold()).toContain('Create an account')
    for (const file of ['billing.ts', 'billingpage.ts', 'signin.ts', 'emailmanager.ts']) {
      expect(readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')).not.toMatch(/(?:local|session)Storage[.[]|document\.cookie|indexedDB/)
    }
  })

  it('shows what an existing key has', async () => {
    acceptTerms()
    account = accountBody({ plan: TEAM, maxActiveKeys: 10 })
    const page = open()
    await settled()
    await signIn(page)
    for (const part of ['20 of 25', '1 January 2027', '400 ($2.00)', 'Team, 22,990 checks left, ends 27 January 2027', '300 checks a minute per account', account.accountId]) expect(page.text()).toContain(part)
    expect(page.box('custos_...').value).toBe('')
  })

  it('never sends a pasted wallet key, and shows a refusal of the API', async () => {
    acceptTerms()
    const page = open({ 'GET /v1/account': () => Response.json({ error: 'Invalid API key.', code: 'invalid_api_key' }, { status: 401 }) })
    await settled()
    await signIn(page, `0x${'1'.repeat(64)}`)
    expect(page.text()).toContain('was not sent')
    expect(page.server.sent).toHaveLength(1)
    await signIn(page)
    expect(page.text()).toContain('Invalid API key.')
    expect(page.button('Create Free Account').disabled).toBe(false)
  })
})

describe('sign in with email', () => {
  async function byEmail(page: Page): Promise<void> {
    page.box('you@example.com').value = ' ada@example.com '
    await page.click('Email me a code')
    expect(page.text()).toContain('We sent a code to ada@example.com.')
    page.box('123456').value = '123456'
    await page.click('Sign in')
  }

  it('shows the account and works as its owner: usage, keys and payments', async () => {
    acceptTerms()
    account = accountBody({ plan: TEAM, maxActiveKeys: 10 })
    const page = open({
      'POST /v1/account/keys': () => Response.json({ name: 'agent 1', apiKey: EXTRA_KEY }, { status: 201 }),
      'GET /v1/account/keys': () => Response.json({ maxActiveKeys: 10, keys: [PRIMARY, EXTRA] }),
    })
    await settled()
    await byEmail(page)
    expect(page.server.sent.find(({ path }) => path.endsWith('/verify'))!.body).toEqual({ email: 'ada@example.com', code: '123456' })
    for (const part of ['Signed in as ada@example.com. The sign in ends on 4 January 2027.', '20 of 25', 'cannot show the primary key again']) expect(page.text()).toContain(part)
    expect(page.text()).not.toContain('Create Free Account')
    // The page is not left busy.
    await page.click('Refresh account')
    await page.click('Create key')
    expect(page.text()).toContain(EXTRA_KEY)
    await page.click('Connect Browser wallet')
    await page.click('Deposit $1')
    expect(page.text()).toContain('Payment confirmed.')
    const signed = page.server.sent.filter(({ path }) => /account|deposit/.test(path))
    expect(signed.map(({ path }) => path)).toEqual(expect.arrayContaining(['/v1/account', '/v1/account/keys', '/v1/deposit']))
    for (const sent of signed) expect(sent.headers.get('authorization')).toBe(`Bearer ${SESSION}`)
    expect([...stored.local.data.keys()]).toEqual(['custos_terms_v1'])
    expect(stored.session.data.size).toBe(0)
    expect(page.root.textContent).not.toContain(SESSION)
  })

  it('links the account of a key, and shows a conflict', async () => {
    acceptTerms()
    const page = open({ 'POST /v1/auth/email/verify': () => Response.json({ error: 'This email address belongs to another Custos account.', code: 'email_already_linked' }, { status: 409 }) })
    page.box('custos_... (optional)').value = KEY
    await byEmail(page)
    expect(page.server.sent.at(-1)!.body).toEqual({ email: 'ada@example.com', code: '123456', existingApiKey: KEY })
    expect(page.text()).toContain('belongs to another Custos account')
    expect(paymentHold()).toContain('sign in with email')
    await page.click('Send a new code')
    expect(page.server.sent.at(-1)!.path).toBe('/v1/auth/email/start')
    await page.click('Use another address')
    expect(page.text()).toContain('Email address')
  })

  it('ends the session at the API on sign out, and says so when that fails', async () => {
    acceptTerms()
    const page = open()
    await byEmail(page)
    await page.click('Sign out')
    expect(page.server.sent.at(-1)).toMatchObject({ method: 'POST', path: '/v1/auth/logout' })
    expect(page.server.sent.at(-1)!.headers.get('authorization')).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain('You are signed out.')
    expect(page.text()).toContain('Create Free Account')
    page.server.routes['POST /v1/auth/logout'] = () => { throw new TypeError('offline') }
    await byEmail(page)
    await page.click('Sign out')
    expect(page.text()).toContain('did not confirm it. The sign in ends by itself on 4 January 2027.')
    expect(paymentHold()).toContain('Create an account')
  })

  it('disconnects all apps for the owner, after a question', async () => {
    let isYes = false
    let left = 2
    vi.stubGlobal('window', { ...globalThis.window, confirm: () => isYes })
    acceptTerms()
    const page = open({ 'DELETE /v1/account/connections': () => { const disconnected = left; left = 0; return Response.json({ disconnected }) } })
    expect(page.button('Disconnect all apps')!.disabled).toBe(true)
    await byEmail(page)
    await page.click('Disconnect all apps')
    expect(page.server.sent.some(({ path }) => path === '/v1/account/connections')).toBe(false)
    isYes = true
    await page.click('Disconnect all apps')
    expect(page.server.sent.at(-1)!.headers.get('authorization')).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain('Disconnected 2 apps.')
    await page.click('Disconnect all apps')
    expect(page.text()).toContain('No app was connected.')
  })

  it('sends no logout for an API key', async () => {
    const page = await ready()
    await page.click('Sign out and clear key')
    expect(page.server.sent.some(({ path }) => path === '/v1/auth/logout')).toBe(false)
  })
})

describe('the wallet', () => {
  it('shows the address and the USDC balance, and follows account and network changes', async () => {
    acceptTerms()
    wallet.usdc = 12_500_000n
    const page = open()
    await settled()
    await page.click('Connect Browser wallet')
    expect(page.text()).toContain(payer.address)
    expect(page.text()).toContain('12.5 USDC')
    wallet.chainId = 1
    wallet.emit('chainChanged')
    await settled()
    expect(page.text()).toContain('Switch to Base to see it')
    wallet.usdc = 3_000_000n
    await page.click('Switch to Base')
    expect(page.text()).toContain('3 USDC')
    wallet.accounts = ['0x2222222222222222222222222222222222222222']
    wallet.usdc = 0n
    wallet.emit('accountsChanged')
    await settled()
    expect(page.text()).not.toContain('3 USDC')
    expect(page.text()).toContain('0 USDC')
  })

  it('adds Base to a wallet that does not have it, before a payment', async () => {
    wallet.chainId = 1
    wallet.knowsBase = false
    const page = await ready()
    await page.click('Deposit $1')
    expect(wallet.methods).toContain('wallet_addEthereumChain')
    expect(wallet.chainId).toBe(8453)
    expect(page.text()).toContain('Payment confirmed.')
  })

  it('asks for no signature when the wallet has too little USDC', async () => {
    wallet.usdc = 999_999n
    const page = await ready()
    await page.click('Deposit $1')
    expect(page.text()).toContain('This wallet has 0.999999 USDC on Base, and this payment needs $1. Nothing was signed.')
    expect(wallet.signed).toEqual([])
    expect(page.server.sent.some(({ path }) => path === '/v1/deposit')).toBe(false)
  })
})

describe('payments', () => {
  it('deposits the chosen amount, links the transaction, and reads the account and the balance again', async () => {
    const page = await ready({
      'PAID /v1/deposit': () => {
        account = accountBody({ prepaidChecks: 5_400, totalChecksRemaining: 5_420 })
        wallet.usdc = 1n
        return credited({ checks: 5_000 })
      },
    })
    await page.click('$25')
    expect(page.text()).toContain('$25 buys 5,000 checks at $0.005 per check.')
    await page.click('Deposit $25')
    expect(wallet.signed).toHaveLength(1)
    expect(wallet.signed[0]!.message.value).toBe('25000000')
    expect(page.text()).toContain('Payment confirmed.')
    expect(page.root.all().find((node) => node.attrs.get('href') === `https://basescan.org/tx/${TX}`)).toBeDefined()
    expect(page.text()).toContain('5,420')
    expect(page.text()).toContain('0.000001 USDC')
  })

  it('takes no amount that the API would refuse', async () => {
    const page = await ready()
    const amount = page.root.all().find((node) => node.attrs.get('inputmode') === 'decimal')!
    for (const [value, message] of [['0.5', 'The minimum deposit is $1.'], ['abc', 'Enter a dollar amount']] as const) {
      amount.value = value
      amount.dispatchEvent(new Event('input'))
      expect(page.text()).toContain(message)
      expect(page.button('Deposit').disabled).toBe(true)
      await page.click('Deposit')
    }
    expect(page.server.sent.some(({ path }) => path === '/v1/deposit')).toBe(false)
  })

  it('subscribes to a plan and opens key management', async () => {
    const page = await ready({
      'POST /v1/subscribe': () => terms402(109_000_000),
      'PAID /v1/subscribe': () => {
        account = accountBody({ plan: TEAM, maxActiveKeys: 10 })
        return Response.json({ status: 'activated', checks: 23_000, transaction: TX })
      },
    })
    for (const part of ['$29', '6,000 checks', '$109', '23,000 checks', 'Up to 10 API keys', '$229', '47,000 checks', 'Up to 50 API keys']) expect(page.text()).toContain(part)
    expect(page.text()).toContain('Your account allows 1 API key.')
    await page.click('Subscribe to Team')
    expect(page.text()).toContain('The Team plan is active. 23,000 checks were added.')
    expect(page.text()).toContain('1 of 10 API keys in use')
    expect(page.button('Create key').disabled).toBe(false)
  })

  it('refuses tampered terms in front of the user', async () => {
    const page = await ready({ 'POST /v1/deposit': () => tampered(1_000_000, { payTo: '0x2222222222222222222222222222222222222222' }) })
    await page.click('Deposit $1')
    expect(page.text()).toContain('The payment terms name another recipient than the Custos wallet. Nothing was signed.')
    expect(wallet.signed).toEqual([])
  })

  it('locks every button while a payment is running, so a second click signs nothing', async () => {
    const page = await ready()
    let release = () => {}
    wallet.onSign = () => new Promise((resolve) => { release = resolve })
    await page.click('Deposit $1')
    expect(page.text()).toContain('Confirm the signature in your wallet.')
    for (const label of ['Deposit $1', 'Subscribe to Starter', 'Subscribe to Team', 'Subscribe to Company', 'Sign out and clear key']) {
      expect(page.button(label).disabled, label).toBe(true)
      await page.click(label)
    }
    release()
    await settled()
    expect(wallet.methods.filter((method) => method === 'eth_signTypedData_v4')).toHaveLength(1)
    expect(page.server.paid()).toHaveLength(1)
    expect(page.button('Deposit $1').disabled).toBe(false)
  })

  it('offers to check a payment without a clear answer, and no new one, also after a visit to another page', async () => {
    const unclear = () => Response.json({ error: 'The settlement result is unclear.', code: 'settlement_unresolved' }, { status: 502 })
    const page = await ready({ 'PAID /v1/deposit': unclear })
    await page.click('Deposit $1')
    expect(page.text()).toContain('The settlement result is unclear.')
    expect(page.button('Deposit $1').disabled).toBe(true)
    expect(page.button('Subscribe to Team').disabled).toBe(true)
    await page.click('Deposit $1')
    close()
    const again = open()
    expect(again.text()).toContain('Check payment status')
    expect(again.button('Deposit $1').disabled).toBe(true)
    await again.click('Check payment status')
    expect(again.text()).toContain('Payment confirmed.')
    expect(wallet.signed).toHaveLength(1)
    const header = (sent: Sent) => sent.headers.get('PAYMENT-SIGNATURE')
    expect(header(again.server.paid()[0]!)).toBe(header(page.server.paid()[0]!))
    expect(again.button('Deposit $1').disabled).toBe(false)
  })

  it('asks before a sign out that forgets a pending payment', async () => {
    const page = await ready({ 'PAID /v1/deposit': () => { throw new TypeError('offline') } })
    await page.click('Deposit $1')
    await page.click('Sign out and clear key')
    expect(confirms).toHaveLength(1)
    expect(confirms[0]).toContain('forgets the signed payment')
  })

  it('shows an open payment of the account and starts no other', async () => {
    account = accountBody({ openDeposit: { depositId: 'base:0x1:0x2', message: 'An earlier deposit of $5.00 is still being confirmed.' } })
    const page = await ready()
    expect(page.text()).toContain('An earlier deposit of $5.00 is still being confirmed.')
    expect(page.button('Deposit $1').disabled).toBe(true)
    await page.click('Deposit $1')
    expect(page.server.sent.some(({ path }) => path === '/v1/deposit')).toBe(false)
  })

  it('lets an extra key read, but not pay or manage keys', async () => {
    account = accountBody({ apiKeys: undefined, plan: TEAM, maxActiveKeys: 10 })
    const page = await ready()
    expect(page.button('Deposit $1').disabled).toBe(true)
    expect(page.text()).toContain('Only the primary key can list, add or revoke keys.')
    expect(page.text()).not.toContain('Create key')
  })
})

describe('API keys', () => {
  it('creates a labeled key, shows its secret once, and revokes it', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 3 })
    let keys: Json[] = [PRIMARY]
    const page = await ready({
      'POST /v1/account/keys': ({ body }) => {
        keys = [PRIMARY, { ...EXTRA, name: body.name as string }]
        return Response.json({ id: EXTRA.id, name: body.name, apiKey: EXTRA_KEY }, { status: 201 })
      },
      'GET /v1/account/keys': () => Response.json({ maxActiveKeys: 3, keys }),
      [`DELETE /v1/account/keys/${EXTRA.id}`]: () => {
        keys = [PRIMARY]
        return Response.json({ id: EXTRA.id, status: 'revoked' })
      },
    })
    page.box('agent 1').value = 'build bot'
    await page.click('Create key')
    expect(page.server.sent.find(({ method, path }) => method === 'POST' && path === '/v1/account/keys')!.body).toEqual({ name: 'build bot' })
    expect(page.text()).toContain(EXTRA_KEY)
    expect(page.text()).toContain('2 of 3 API keys in use')
    await page.click('I saved this key')
    expect(page.root.textContent).not.toContain(EXTRA_KEY)
    await page.click('Revoke')
    expect(confirms[0]).toContain('build bot')
    expect(page.text()).toContain('1 of 3 API keys in use')
    expect(page.text()).toContain('is revoked.')
  })

  it('stops at the key limit', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 2, apiKeys: [PRIMARY, EXTRA] })
    const page = await ready()
    expect(page.button('Create key').disabled).toBe(true)
    expect(page.text()).toContain('Revoke one to add another.')
  })
})

describe('account self service', () => {
  const ADA = 'ada@example.com'
  const BOB = 'bob@example.com'
  const NEW_KEY = `custos_${'a'.repeat(24)}_${'9'.repeat(64)}`
  const auth = (sent: Sent) => sent.headers.get('authorization')
  const to = (page: Page, path: string) => page.server.sent.filter((sent) => sent.method === 'POST' && sent.path === path)

  async function byEmail(routes: Routes = {}): Promise<Page> {
    acceptTerms()
    const page = open(routes)
    await settled()
    page.box('you@example.com').value = ADA
    await page.click('Email me a code')
    page.box('123456').value = '123456'
    await page.click('Sign in')
    return page
  }
  /** The button of one address, by its label for screen readers. */
  async function press(page: Page, label: string): Promise<void> {
    page.buttons().find((node) => node.attrs.get('aria-label') === label)!.dispatchEvent(new Event('click'))
    await settled()
  }
  const say = (isYes: boolean) => vi.stubGlobal('window', { ...globalThis.window, confirm: (text: string) => { confirms.push(text); return isYes } })

  it('rotates the primary key it is open with, after a question, and goes on with the new one', async () => {
    const page = await ready({ 'POST /v1/account/keys/primary/rotate': () => Response.json({ id: 'primary', name: 'Primary key', apiKey: NEW_KEY }) })
    say(false)
    await page.click('Rotate')
    expect(confirms[0]).toContain('stops working at once')
    expect(confirms[0]).toContain('no email address, so the new key is the only way in')
    expect(to(page, '/v1/account/keys/primary/rotate')).toEqual([])
    say(true)
    await page.click('Rotate')
    expect(auth(to(page, '/v1/account/keys/primary/rotate')[0]!)).toBe(`Bearer ${KEY}`)
    expect(page.text()).toContain(NEW_KEY)
    expect(page.text()).toContain('the old secret no longer works')
    // As after creating an account: no payment before the key is saved.
    expect(paymentHold()).toContain('Save your new API key first')
    await page.click('I saved this key')
    expect(page.root.textContent).not.toContain(NEW_KEY)
    await page.click('Refresh account')
    expect(auth(page.server.sent.at(-1)!)).toBe(`Bearer ${NEW_KEY}`)
    expect(JSON.stringify([...stored.local.data, ...stored.session.data])).not.toMatch(/custos_[0-9a-f]{24}/)
  })

  it('rotates an extra key, and the primary key from a sign in with email, and shows each secret once', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 10, apiKeys: [PRIMARY, EXTRA] })
    emails = [ADA]
    const page = await byEmail({
      'POST /v1/account/keys/primary/rotate': () => Response.json({ id: 'primary', name: 'Primary key', apiKey: NEW_KEY }),
      [`POST /v1/account/keys/${EXTRA.id}/rotate`]: () => Response.json({ id: EXTRA.id, name: 'agent 1', apiKey: EXTRA_KEY }),
    })
    await press(page, 'Rotate agent 1')
    expect(confirms[0]).toContain('agent 1')
    expect(confirms[0]).not.toContain('only way in')
    expect(page.text()).toContain(EXTRA_KEY)
    await press(page, 'Rotate Primary key')
    expect(confirms[1]).not.toContain('only way in')
    expect(page.text()).toContain(NEW_KEY)
    expect(page.text()).toContain('Signed in as ada@example.com')
    await page.click('I saved this key')
    await page.click('I saved this key')
    expect(page.root.textContent).not.toMatch(/custos_[0-9a-f]{24}/)
  })

  it('says that a rotation is open when no clear answer came, and shows a refusal as it is', async () => {
    const page = await ready({ 'POST /v1/account/keys/primary/rotate': () => { throw new TypeError('offline') } })
    await page.click('Rotate')
    expect(page.text()).toContain('the key may be rotated already')
    page.server.routes['POST /v1/account/keys/primary/rotate'] = () => Response.json({ error: 'This API key was rotated by another request.', code: 'key_changed' }, { status: 409 })
    await page.click('Rotate')
    expect(page.text()).toContain('rotated by another request')
  })

  it('does not rotate the key that a pending payment needs', async () => {
    const page = await ready({ 'PAID /v1/deposit': () => { throw new TypeError('offline') } })
    await page.click('Deposit $1')
    await page.click('Rotate')
    expect(to(page, '/v1/account/keys/primary/rotate')).toEqual([])
    expect(page.text()).toContain('then rotate the key.')
  })

  it('changes the address with a code from each mailbox', async () => {
    emails = [ADA]
    const page = await byEmail({
      'POST /v1/account/emails/code': () => Response.json({ sent: true, expiresInSeconds: 600 }),
      'POST /v1/account/emails/change': ({ body }) => { emails = [body.newEmail as string]; return Response.json({ changed: true, ...emailsBody() }) },
    })
    expect(page.text()).toContain('Added 1 December 2026')
    await press(page, `Change ${ADA}`)
    await page.click('Send both codes')
    expect(page.text()).toContain('Enter the new email address first.')
    page.box('new@example.com').value = ' Bob@Example.com '
    await page.click('Send both codes')
    expect(to(page, '/v1/account/emails/code').map(({ body }) => body)).toEqual([{ action: 'change', email: ADA, codeTo: ADA, newEmail: BOB }])
    page.box('6 digits').value = '111111'
    await page.click('Change address')
    expect(page.text()).toContain('Enter the 6 digits from each email.')
    page.box('654321').value = '222 222'
    say(false)
    await page.click('Change address')
    expect(to(page, '/v1/account/emails/change')).toEqual([])
    say(true)
    await page.click('Change address')
    expect(confirms.at(-1)).toContain('stops working for sign in at once')
    const [sent] = to(page, '/v1/account/emails/change')
    expect(sent!.body).toEqual({ email: ADA, codeTo: ADA, newEmail: BOB, code: '111111', newCode: '222222' })
    expect(auth(sent!)).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain(`Signed in as ${BOB}`)
    expect(page.text()).toContain(`Sign in with ${BOB} from now on.`)
    expect(page.text()).not.toContain(ADA)
  })

  it('removes the last address only with the primary API key, and says what that means', async () => {
    emails = [ADA]
    const page = await byEmail({
      'POST /v1/account/emails/code': () => Response.json({ sent: true, expiresInSeconds: 600 }),
      'POST /v1/account/emails/remove': () => { emails = []; return Response.json({ removed: true, ...emailsBody() }) },
    })
    await press(page, `Remove ${ADA}`)
    expect(page.text()).toContain('would create a new, empty account')
    await page.click('Send code')
    page.box('6 digits').value = '111111'
    expect(page.text()).toContain('the primary API key will be the only way in')
    await page.click('Remove address')
    expect(page.text()).toContain('Paste your Custos API key first.')
    page.box('custos_... (primary key)').value = KEY
    await page.click('Remove address')
    expect(confirms.at(-1)).toContain('only the primary API key opens the account')
    expect(to(page, '/v1/account/emails/remove').map(({ body }) => body)).toEqual([{ email: ADA, codeTo: ADA, code: '111111', existingApiKey: KEY }])
    expect(page.text()).toContain('Only the primary API key opens this account now')
    expect(page.root.all().filter((node) => node.value === KEY)).toEqual([])
  })

  it('can send the code to an older address, and Cancel changes nothing', async () => {
    emails = [ADA, BOB]
    const page = await byEmail({ 'POST /v1/account/emails/code': () => Response.json({ sent: true, expiresInSeconds: 600 }) })
    const options = () => page.root.all().filter((node) => node.tag === 'option').map((node) => node.textContent)
    await press(page, `Remove ${ADA}`)
    expect(options()).toEqual([ADA])
    await page.click('Cancel')
    await press(page, `Remove ${BOB}`)
    expect(options()).toEqual([ADA, BOB])
    await page.click('Send code')
    // The mailbox that the user signed in with.
    expect(to(page, '/v1/account/emails/code')[0]!.body).toEqual({ action: 'remove', email: BOB, codeTo: ADA })
    expect(page.text()).not.toContain('Your primary API key')
    await page.click('Cancel')
    expect(page.text()).toContain(BOB)
    expect(to(page, '/v1/account/emails/remove')).toEqual([])
  })

  it('signs out everywhere, and forgets a sign in with email', async () => {
    const page = await byEmail({ 'POST /v1/auth/logout/all': () => Response.json({ signedOut: true, sessionsEnded: 2, appsDisconnected: 1 }) })
    say(false)
    await page.click('Sign out everywhere')
    expect(confirms.at(-1)).toContain('this one too')
    expect(confirms.at(-1)).toContain('API keys keep working.')
    expect(to(page, '/v1/auth/logout/all')).toEqual([])
    say(true)
    await page.click('Sign out everywhere')
    expect(auth(to(page, '/v1/auth/logout/all')[0]!)).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain('Ended 2 website sign ins and disconnected 1 app. API keys still work.')
    expect(page.text()).toContain('Create Free Account')
    expect(paymentHold()).toContain('Create an account')
  })

  it('stays open with an API key after signing out everywhere', async () => {
    const page = await ready({ 'POST /v1/auth/logout/all': () => Response.json({ signedOut: true, sessionsEnded: 0, appsDisconnected: 0 }) })
    await page.click('Sign out everywhere')
    expect(confirms.at(-1)).not.toContain('this one too')
    expect(page.text()).toContain('Signed out everywhere.')
    expect(page.text()).toContain(account.accountId)
  })

  it('offers none of it to an extra key', async () => {
    account = accountBody({ apiKeys: undefined, plan: TEAM, maxActiveKeys: 10 })
    const page = await ready()
    expect(page.button('Sign out everywhere').disabled).toBe(true)
    expect(page.text()).not.toMatch(/Rotate(?! a key)/)
    expect(page.text()).toContain('Only the primary key can see or change the email addresses.')
    expect(page.server.sent.some(({ path }) => path === '/v1/account/emails')).toBe(false)
  })
})

describe('route and copy', () => {
  it('is a public page with its own prerendered file and a link in the navigation', () => {
    expect(classifyPath('/billing/')).toEqual({ kind: 'page', path: '/billing' })
    expect(decide('GET', '/billing')).toEqual({ action: 'shell', status: 200, asset: '/_prerender/billing' })
    expect(metaForPath('/billing').canonical).toBe('https://custosprotocol.com/billing')
    expect(SITE_LINKS).toContainEqual(['/billing', 'Billing'])
    const main = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8')
    expect(main).toContain("routeLink('/billing', 'Billing')")
    expect(main).toContain("'/billing': renderBilling")
  })

  it('says that no gas and no wallet key is needed', async () => {
    const page = open()
    await settled()
    for (const text of [page.text(), noscriptHtml('/billing')]) {
      expect(text).toContain('You need no Base ETH.')
      expect(text).toContain('never asks for a private key or a seed phrase')
    }
  })

  it('has no dashes in its prose, and claims a verdict and nothing more', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 10, apiKeys: [PRIMARY, EXTRA] })
    const page = await ready()
    await page.click('Deposit $1')
    const { title, description } = PUBLIC_ROUTES['/billing']!
    const sources = ['billing.ts', 'billingpage.ts', 'signin.ts', 'emailmanager.ts'].map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'))
    for (const text of [page.text(), title, description, ...sources]) {
      expect(text).not.toMatch(/[‒-―]/)
      expect(text).not.toMatch(/\bblock(?:s|ed|ing)?\b/i)
    }
    for (const text of [page.text(), title, description]) expect(text.replaceAll('EIP-3009', '')).not.toContain('-')
  })
})
