import { readFileSync } from 'node:fs'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { decide } from '../worker'
import { transferData, txUrl } from '../src/billing'
import { paymentHold, renderBilling, resetBillingForTests } from '../src/billingpage'
import { noscriptHtml, SITE_LINKS } from '../src/prerender'
import { classifyPath, metaForPath, PUBLIC_ROUTES } from '../src/routes'
import { acceptTerms, resetTermsForTests, termsModalNeeded } from '../src/terms'
import {
  accountBody, credited, DELEGATED, EXTRA_KEY, fakeApi, fakeWallet, KEY, notVerified, payer, plansBody, ready as readyFor, realTransferApi, SESSION, sessionBody, tampered, terms402, transferLog, TX, USDC, waiting,
  type Json, type Sent,
} from './billing-harness'
import { fakeDocument, Node } from './fakedom'

const NOW = Date.UTC(2026, 11, 28, 12)
/** The placeholders of the claim form. */
const LINK = 'https://basescan.org/tx/...'
const AMOUNT = '25.00'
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
/** Runs in the pauses between two questions about a transfer. */
let onWait: () => void | Promise<void>

/** Lets every promise that is ready run to its end. */
const settled = async () => { for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)) }

beforeEach(() => {
  resetTermsForTests()
  onWait = () => {}
  resetBillingForTests(async () => onWait())
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubGlobal('location', { host: 'custosprotocol.com' })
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
    'POST /v1/account/code': () => Response.json({ sent: true, expiresInSeconds: 600, sentTo: emails[0] }),
    'POST /v1/accounts': () => Response.json({ accountId: account.accountId, apiKey: KEY }, { status: 201 }),
    'POST /v1/deposit': ({ body }) => terms402(Number(body.amountUsd) * 1e6),
    'PAID /v1/deposit': () => credited(),
    // Without a hash the question before a transfer, with one the claim after it.
    'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? credited() : readyFor(Number(body.amountUsd) * 1e6)),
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

/** What the claim form holds: the hash in the link, the product and the amount. */
const claimForm = (page: Page) => {
  const [box, link] = [page.root.all().find((node) => node.tag === 'details' && node.textContent.includes('Already sent'))!, page.box(LINK).value]
  return { isOpen: (box as unknown as { open?: boolean }).open === true, hash: /0x[0-9a-f]{64}$/.exec(link)?.[0] ?? link, paidFor: paidFor(page).value, amount: page.box(AMOUNT).value }
}
const paidFor = (page: Page) => page.root.all().find((node) => node.tag === 'select')!
/** Chooses what a transfer paid for, as its owner does. */
function choose(page: Page, product: string, amount = ''): void {
  paidFor(page).value = product
  page.box(AMOUNT).value = amount
  paidFor(page).dispatchEvent(new Event('change'))
}
/** Answers every question of the page from now on, and still records it. */
const answerWith = (isYes: boolean) => vi.stubGlobal('window', { ...globalThis.window, confirm: (text: string) => { confirms.push(text); return isYes } })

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
    for (const file of ['billing.ts', 'billingpage.ts', 'signin.ts', 'emailmanager.ts', 'codestep.ts']) {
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

  it('shows an internal account as unlimited, also with no checks left', async () => {
    acceptTerms()
    account = accountBody({ internal: true, totalChecksRemaining: 0 })
    const page = open()
    await signIn(page)
    expect(page.text()).toContain('Checks left Unlimited.')
    expect(page.text()).not.toContain('Checks left 0')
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
    expect(page.text()).toContain('Only the primary key can list, add, rotate or revoke keys.')
    expect(page.text()).not.toContain('Create key')
  })
})

describe('the kind of wallet', () => {
  const paths = (page: Page) => page.server.sent.map(({ path }) => path).filter((path) => /deposit|subscribe/.test(path))
  const pressed = (page: Page) => ['Signed payment', 'USDC transfer'].filter((label) => page.button(label).attrs.get('aria-pressed') === 'true')

  it('keeps the signed payment for a plain wallet, which can choose a transfer', async () => {
    const page = await ready()
    expect(page.text()).toContain('Wallet type Standard wallet')
    expect(page.text()).not.toContain('smart wallet, so it cannot')
    expect(pressed(page)).toEqual(['Signed payment'])
    await page.click('Deposit $1')
    expect(paths(page)).toEqual(['/v1/deposit', '/v1/deposit'])
    expect([wallet.signed.length, wallet.messages.length, wallet.sent.length]).toEqual([1, 0, 0])
    await page.click('USDC transfer')
    expect(pressed(page)).toEqual(['USDC transfer'])
    expect(page.text()).toContain('You pay with a normal USDC transfer from this wallet.')
    await page.click('Deposit $1')
    expect(paths(page).slice(2)).toEqual(['/v1/deposit/transfer', '/v1/deposit/transfer'])
    expect([wallet.signed.length, wallet.messages.length, wallet.sent.length]).toEqual([1, 1, 1])
    await page.click('Signed payment')
    await page.click('Deposit $1')
    expect(wallet.signed).toHaveLength(2)
  })

  it.each([['an EIP-7702 wallet', DELEGATED, 'Smart wallet'], ['a contract wallet', '0x363d3d373d3d3d363d73', 'Smart contract wallet']])('sends %s to a transfer, and says why', async (_name, code, name) => {
    wallet.code = code
    const page = await ready()
    expect(page.text()).toContain(`Wallet type ${name}`)
    expect(page.text()).toContain('This is a smart wallet. The signed payment does not work with every smart wallet, so here you pay with a normal USDC transfer instead')
    // It works with some, such as the smart accounts of MetaMask, so the page must not say that this one cannot.
    expect(page.text()).not.toContain('cannot use the signed payment')
    // There is nothing to choose.
    expect(page.text()).not.toContain('Signed payment')
    await page.click('Deposit $1')
    expect(page.text()).toContain('Payment confirmed. 200 checks were added.')
    expect(paths(page)).toEqual(['/v1/deposit/transfer', '/v1/deposit/transfer'])
    expect(wallet.signed).toEqual([])
    expect(wallet.sent).toEqual([expect.objectContaining({ from: payer.address, to: USDC, value: '0x0', chainId: '0x2105' })])
    expect(wallet.messages[0]).toContain(`Request ID: ${'a'.repeat(24)}`)
    expect(page.root.all().find((node) => node.attrs.get('href') === `https://basescan.org/tx/${TX}`)).toBeDefined()
  })

  it('pays for a plan with a transfer too', async () => {
    wallet.code = DELEGATED
    const page = await ready({
      'POST /v1/subscribe/transfer': ({ body }) => {
        if (!body.txHash) return readyFor(109_000_000)
        account = accountBody({ plan: TEAM, maxActiveKeys: 10 })
        return Response.json({ status: 'activated', checks: 23_000, transaction: TX })
      },
    })
    await page.click('Subscribe to Team')
    expect(page.text()).toContain('The Team plan is active. 23,000 checks were added.')
    expect(page.text()).toContain('1 of 10 API keys in use')
    expect(page.server.sent.filter(({ path }) => path === '/v1/subscribe/transfer').map(({ body }) => [body.plan, body.txHash])).toEqual([['team', undefined], ['team', TX]])
  })

  it('asks Base itself when the wallet does not say, and starts no payment before it knows', async () => {
    wallet.code = null
    acceptTerms()
    const page = open()
    await settled()
    await signIn(page)
    let answer = (_: Response) => {}
    const { fetch } = page.server
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => (url === 'https://mainnet.base.org' ? new Promise<Response>((resolve) => { answer = resolve }) : fetch(url, init)))
    await page.click('Connect Browser wallet')
    expect(page.text()).toContain('Wallet type Checking')
    expect(paymentHold()).toBe('Checking how this wallet can pay.')
    expect(page.button('Deposit $1').disabled).toBe(true)
    answer(Response.json({ jsonrpc: '2.0', id: 1, result: DELEGATED }))
    await settled()
    expect(page.text()).toContain('Wallet type Smart wallet')
    expect(page.button('Deposit $1').disabled).toBe(false)
  })

  it('offers both ways, with the signed one first, when nobody can tell', async () => {
    wallet.code = null
    const page = await ready()
    expect(page.text()).toContain('Wallet type Could not be read')
    expect(page.text()).toContain('If its signature is refused, nothing is charged, and you can pay with a USDC transfer instead.')
    expect(pressed(page)).toEqual(['Signed payment'])
    await page.click('Deposit $1')
    expect(page.text()).toContain('Payment confirmed.')
    expect(wallet.signed).toHaveLength(1)
  })

  it('looks again for another account, and forgets what was chosen for the last one', async () => {
    const page = await ready()
    await page.click('USDC transfer')
    wallet.accounts = ['0x2222222222222222222222222222222222222222']
    wallet.emit('accountsChanged')
    await settled()
    expect(pressed(page)).toEqual(['Signed payment'])
    wallet.code = DELEGATED
    wallet.accounts = ['0x3333333333333333333333333333333333333333']
    wallet.emit('accountsChanged')
    await settled()
    expect(page.text()).toContain('Wallet type Smart wallet')
    // A read that fails does not take away what is known.
    wallet.code = null
    wallet.emit('chainChanged')
    await settled()
    expect(page.text()).toContain('Wallet type Smart wallet')
  })

  it('offers a transfer when the signature is refused all the same, and pays the same order with it', async () => {
    const page = await ready({ 'PAID /v1/deposit': () => notVerified('invalid_exact_evm_payload_signature', 5_000_000) })
    await page.click('$5')
    await page.click('Deposit $5')
    expect(page.text()).toContain('The payment did not verify (invalid_exact_evm_payload_signature). This payment was not taken. This wallet cannot use the signed payment. You can pay with a normal USDC transfer instead')
    expect(pressed(page)).toEqual(['USDC transfer'])
    // The order that failed, whatever the amount field says by now.
    await page.click('$25')
    await page.click('Pay with a USDC transfer instead')
    expect(page.text()).toContain('Payment confirmed.')
    expect(page.text()).not.toContain('Pay with a USDC transfer instead')
    expect(wallet.sent).toHaveLength(1)
    expect(page.server.sent.find(({ body }) => body.txHash)!.body.amountUsd).toBe('5.00')
    // Without the button, the next payment of this wallet is a transfer as well.
    await page.click('Deposit $25')
    expect(wallet.sent).toHaveLength(2)
    expect(wallet.signed).toHaveLength(1)
  })

  it('offers it for a plan next to the plans, and not after another refusal', async () => {
    let reason = 'invalid_exact_evm_payload_signature'
    const page = await ready({ 'POST /v1/subscribe': () => terms402(29_000_000), 'PAID /v1/subscribe': () => notVerified(reason, 29_000_000), 'PAID /v1/deposit': () => notVerified(reason) })
    const offers = () => page.buttons().filter((node) => node.textContent === 'Pay with a USDC transfer instead').map((node) => !node.hidden)
    expect(offers()).toEqual([false, false])
    await page.click('Subscribe to Starter')
    expect(offers()).toEqual([false, true])
    await page.click('Signed payment')
    reason = 'insufficient_funds'
    await page.click('Deposit $1')
    expect(page.text()).toContain('insufficient_funds')
    expect(offers()).toEqual([false, false])
    expect(pressed(page)).toEqual(['Signed payment'])
  })
})

describe('a transfer on its way', () => {
  it('leads through both prompts, shows how far Base is, and locks every button', async () => {
    wallet.code = DELEGATED
    let confirmations = 0
    const page = await ready({ 'POST /v1/deposit/transfer': ({ body }) => (!body.txHash ? readyFor(1_000_000) : (confirmations += 40) < 100 ? waiting(confirmations) : credited()) })
    const seen: string[] = []
    const look = async () => void seen.push(page.text())
    wallet.onProve = look
    wallet.onSend = async () => { await look(); return TX }
    onWait = async () => {
      await look()
      for (const label of ['Deposit $1', 'Subscribe to Team', 'Claim transfer', 'Forget this transfer', 'Sign out and clear key']) expect(page.button(label).disabled, label).toBe(true)
      expect(page.root.all().some((node) => node.attrs.get('href') === `https://basescan.org/tx/${TX}`)).toBe(true)
    }
    await page.click('Deposit $1')
    const parts = ['Sign the message in your wallet. It proves that this wallet is yours', 'Now confirm the USDC transfer in your wallet.', 'Base has confirmed it 0 of 100 times.', 'Base has confirmed it 40 of 100 times.', 'Base has confirmed it 80 of 100 times.']
    expect(seen).toHaveLength(parts.length)
    parts.forEach((part, i) => expect(seen[i]).toContain(part))
    // Its own line says how far it is. This is not an earlier payment.
    for (const text of seen) expect(text).not.toContain('An earlier payment is still being confirmed')
    expect(page.text()).toContain('Payment confirmed.')
    expect(wallet.sent).toHaveLength(1)
  })

  it('says that nothing was charged when a prompt is closed', async () => {
    wallet.code = DELEGATED
    const page = await ready()
    wallet.onSend = async () => { throw Object.assign(new Error('User rejected the request.'), { code: 4001 }) }
    await page.click('Deposit $1')
    expect(page.text()).toContain('The wallet request was closed. Nothing was charged.')
    expect(page.button('Deposit $1').disabled).toBe(false)
  })

  it('starts no other payment while it has no clear answer, and finds it again after a visit to another page', async () => {
    wallet.code = DELEGATED
    const page = await ready({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? waiting(0, 'transfer_not_found') : readyFor(1_000_000)) })
    await page.click('Deposit $1')
    expect(page.text()).toContain('Do not send another transfer.')
    for (const label of ['Deposit $1', 'Subscribe to Team']) expect(page.button(label).disabled, label).toBe(true)
    close()
    const again = open()
    await settled()
    expect(again.button('Deposit $1').disabled).toBe(true)
    await again.click('Check payment status')
    expect(again.text()).toContain('Payment confirmed.')
    expect(wallet.sent).toHaveLength(1)
  })

  it('asks before a sign out, and keeps the hash and the order for a later claim', async () => {
    wallet.code = DELEGATED
    const page = await ready({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? waiting(1) : readyFor(5_000_000)) })
    await page.click('$5')
    await page.click('Deposit $5')
    await page.click('Sign out and clear key')
    expect(confirms).toEqual([expect.stringContaining('You can claim it later with its BaseScan link.')])
    page.server.routes['POST /v1/deposit/transfer'] = () => credited({ checks: 1_000 })
    await page.click('$25')
    await signIn(page)
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: 'deposit', amount: '5.00' })
    await page.click('Claim transfer')
    expect(page.text()).toContain('Payment confirmed. 1,000 checks were added.')
    expect(page.server.sent.filter(({ path }) => path === '/v1/deposit/transfer').at(-1)!.body).toMatchObject({ amountUsd: '5.00', txHash: TX })
    expect(wallet.sent).toHaveLength(1)
  })
})

describe('a transfer that was cancelled', () => {
  const missing = () => waiting(0, 'transfer_not_found')
  const teamRoute = (reply: () => Response) => ({ 'POST /v1/subscribe/transfer': ({ body }: Sent) => (body.txHash ? reply() : readyFor(109_000_000)) })
  const pays = (page: Page) => ['Deposit $1', 'Subscribe to Team'].map((label) => !page.button(label).disabled)
  const shown = (page: Page, label: string) => page.buttons().filter((node) => node.textContent === label).map((node) => !node.hidden)

  it('can be forgotten without a reload, keeps its link and its plan, and asks once before a new payment', async () => {
    wallet.code = DELEGATED
    const page = await ready(teamRoute(missing))
    expect(shown(page, 'Forget this transfer')).toEqual([false, false, false])
    await page.click('Subscribe to Team')
    for (const part of ['Base does not know this transaction yet. Do not send another transfer.', 'If your wallet shows it as cancelled, press "Forget this transfer".']) expect(page.text()).toContain(part)
    expect(pays(page)).toEqual([false, false])
    // Next to the plans, where the line about it is.
    expect(shown(page, 'Forget this transfer')).toEqual([false, true, false])

    await page.click('Forget this transfer')
    for (const part of ['Base does not know this transfer, so this page no longer waits for it.', 'If it shows the transfer as sent or still waiting, do not pay again, because both would be charged.']) expect(page.text()).toContain(part)
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: 'team', amount: '' })
    expect(pays(page)).toEqual([true, true])
    expect(shown(page, 'Check payment status')).toEqual([false, false, false])
    expect(confirms).toEqual([])

    // The risk is named before the wallet opens, for any payment and any way to pay it.
    answerWith(false)
    const before = wallet.methods.length
    for (const label of ['Subscribe to Team', 'Deposit $1']) await page.click(label)
    expect(confirms).toEqual(Array(2).fill(expect.stringMatching(/may have been sent\. Look in your wallet first\..*a new payment is charged on top of it\. Pay again\?$/)))
    expect(wallet.methods.slice(before)).toEqual([])
    answerWith(true)
    page.server.routes['POST /v1/subscribe/transfer'] = teamRoute(() => Response.json({ status: 'activated', checks: 23_000, transaction: `0x${'cd'.repeat(32)}` }))['POST /v1/subscribe/transfer']
    wallet.onSend = async () => `0x${'cd'.repeat(32)}`
    await page.click('Subscribe to Team')
    expect(page.text()).toContain('The Team plan is active.')
    await page.click('Deposit $1')
    expect(page.text()).toContain('200 checks were added.')
    expect(confirms).toHaveLength(3)
    // It could still arrive, so it can still be claimed.
    expect(claimForm(page)).toMatchObject({ hash: TX, paidFor: 'team' })
  })

  it('is not forgotten when Base has it after all', async () => {
    wallet.code = DELEGATED
    let reply = missing
    const page = await ready(teamRoute(() => reply()))
    await page.click('Subscribe to Team')
    reply = () => waiting(57)
    await page.click('Forget this transfer')
    expect(page.text()).toContain('Base has confirmed this transfer 57 of 100 times so far. Do not send another transfer.')
    expect(pays(page)).toEqual([false, false])
    reply = () => Response.json({ status: 'activated', checks: 23_000, transaction: TX })
    await page.click('Check payment status')
    expect(page.text()).toContain('The Team plan is active. 23,000 checks were added.')
    expect(wallet.sent).toHaveLength(1)
  })

  it('has nothing to forget for a signed payment', async () => {
    const page = await ready({ 'PAID /v1/deposit': () => { throw new TypeError('offline') } })
    await page.click('Deposit $1')
    expect(shown(page, 'Check payment status')).toEqual([true, false, false])
    expect(shown(page, 'Forget this transfer')).toEqual([false, false, false])
  })

  it('is told apart from one that the wallet may have sent: then the page asks as well, and knows the plan', async () => {
    wallet.code = DELEGATED
    const page = await ready(teamRoute(missing))
    wallet.onSend = async () => { throw new Error('Request timed out.') }
    await page.click('Subscribe to Team')
    expect(page.text()).toContain('Request timed out. If your wallet shows the transfer as sent, do not send it again. Claim it under')
    expect(claimForm(page)).toEqual({ isOpen: true, hash: '', paidFor: 'team', amount: '' })
    answerWith(false)
    await page.click('Subscribe to Team')
    expect(confirms).toEqual([expect.stringContaining('Pay again?')])
  })

  it('makes the browser ask before the tab closes, until the user has decided to pay again', async () => {
    const listeners: ((event: Event) => void)[] = []
    vi.stubGlobal('window', { ...globalThis.window, addEventListener: (name: string, listener: (event: Event) => void) => { if (name === 'beforeunload') listeners.push(listener) } })
    const asks = () => {
      const event = new Event('beforeunload', { cancelable: true })
      for (const listener of listeners) listener(event)
      return event.defaultPrevented
    }
    wallet.code = DELEGATED
    const page = await ready(teamRoute(missing))
    expect([listeners.length, asks()]).toEqual([1, false])
    await page.click('Subscribe to Team')
    expect(asks()).toBe(true)
    await page.click('Forget this transfer')
    expect(asks()).toBe(true)
    await page.click('Deposit $1')
    expect(page.text()).toContain('Payment confirmed.')
    expect(asks()).toBe(false)
  })
})

describe('a claim', () => {
  const EMPTY = { isOpen: false, hash: '', paidFor: '', amount: '' }
  const claims = (page: Page) => page.server.sent.filter(({ path, body }) => path.endsWith('/transfer') && body.txHash !== undefined).map(({ path, body }) => [path, body.plan ?? body.amountUsd])

  it('leads the buyer of a plan who closed the page to the plan, also after a wrong choice, and never to prepaid checks', async () => {
    // The real API code. The wallet sent $109 for Team, and the page that sent it is gone.
    const page = await ready()
    const real = realTransferApi(page.server.fetch as typeof fetch, () => [transferLog({ from: payer.address, to: USDC, data: transferData(109_000_000) })])
    for (const path of ['/v1/deposit/transfer', '/v1/subscribe/transfer']) page.server.routes[`POST ${path}`] = real.handle
    vi.stubGlobal('fetch', real.fetch)

    // Nothing is chosen for the user, whatever the deposit field says, and nothing happens without a choice.
    expect(claimForm(page)).toEqual(EMPTY)
    expect(paidFor(page).children.map((item) => (item as Node).textContent)).toEqual(['Choose what it paid for', 'Prepaid checks', 'The Starter plan for $29', 'The Team plan for $109', 'The Company plan for $229'])
    page.box(LINK).value = txUrl(TX)
    expect(page.button('Claim transfer').disabled).toBe(true)
    expect(page.text()).toContain('Choose what the transfer paid for.')
    await page.click('Claim transfer')
    expect(claims(page)).toEqual([])

    // The wrong choice is refused with the plan first. The form then asks again and keeps only the link.
    choose(page, 'deposit', '1')
    await page.click('Claim transfer')
    const refusal = 'This transaction sent $109.00 in USDC to Custos, and this order needs exactly $1.00, so nothing was credited. The transfer is not lost. $109.00 is the price of the team plan: if you paid for that plan, claim it for the team plan.'
    expect(page.text()).toContain(refusal)
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: '', amount: '' })
    expect(page.button('Claim transfer').disabled).toBe(true)

    // Even the exact amount as prepaid checks takes a yes to what it costs.
    answerWith(false)
    choose(page, 'deposit', '109')
    await page.click('Claim transfer')
    expect(confirms).toEqual(['$109 is the price of the Team plan. Claimed as prepaid checks, this transfer gives you 21,800 checks and no plan, and that cannot be changed later. If you paid for the plan, press Cancel and choose the Team plan. Claim it as prepaid checks?'])
    expect(claims(page)).toEqual([['/v1/deposit/transfer', '1.00']])

    choose(page, 'team')
    await page.click('Claim transfer')
    expect(page.text()).toContain('Payment confirmed. The Team plan is active. 23,000 checks were added.')
    expect(claims(page)).toEqual([['/v1/deposit/transfer', '1.00'], ['/v1/subscribe/transfer', 'team']])
    expect(confirms).toHaveLength(1)
    expect([wallet.sent, claimForm(page)]).toEqual([[], { ...EMPTY, isOpen: true }])
  })

  it('credits the price of a plan as prepaid checks to those who want that', async () => {
    const page = await ready({ 'POST /v1/deposit/transfer': () => credited({ checks: 5_800 }) })
    page.box(LINK).value = txUrl(TX)
    choose(page, 'deposit', '29')
    await page.click('Claim transfer')
    expect(confirms).toEqual([expect.stringContaining('$29 is the price of the Starter plan.')])
    expect(page.text()).toContain('Payment confirmed. 5,800 checks were added.')
  })

  it('credits a transfer that this page does not know, for a deposit or for a plan', async () => {
    const page = await ready({ 'POST /v1/subscribe/transfer': () => Response.json({ status: 'activated', checks: 6_000, transaction: TX }) })
    // The amount of a new deposit has nothing to do with it.
    await page.click('$25')
    page.box(LINK).value = txUrl(TX)
    choose(page, 'deposit', '10')
    await page.click('Claim transfer')
    expect(page.text()).toContain('Payment confirmed. 200 checks were added.')
    expect(page.server.sent.find(({ path }) => path === '/v1/deposit/transfer')!.body).toMatchObject({ amountUsd: '10.00', txHash: TX, from: payer.address })
    // The next claim starts with a new choice.
    expect(claimForm(page)).toEqual(EMPTY)
    page.box(LINK).value = txUrl(TX)
    choose(page, 'starter')
    await page.click('Claim transfer')
    expect(page.text()).toContain('The Starter plan is active.')
    expect(page.server.sent.find(({ path }) => path === '/v1/subscribe/transfer')!.body).toMatchObject({ plan: 'starter', txHash: TX })
    expect([wallet.sent, confirms]).toEqual([[], []])
  })

  it('does not say that checks were added for a transfer that was credited before', async () => {
    const page = await ready({ 'POST /v1/deposit/transfer': () => credited({ status: 'already_credited' }) })
    page.box(LINK).value = txUrl(TX)
    choose(page, 'deposit', '1')
    await page.click('Claim transfer')
    expect(page.text()).toContain('This transfer was credited before, with 200 checks. It counts once.')
    expect(page.text()).not.toContain('were added')
  })

  it('takes over a transfer that was refused after it was sent, with the reason, the hash and the plan', async () => {
    wallet.code = DELEGATED
    let isOpen = false
    const page = await ready({
      'POST /v1/subscribe/transfer': ({ body }) => (!body.txHash
        ? readyFor(29_000_000)
        : isOpen ? Response.json({ status: 'activated', checks: 6_000, transaction: TX }) : Response.json({ error: 'The team plan is active until then.', code: 'plan_change_not_allowed' }, { status: 409 })),
    })
    await page.click('Subscribe to Starter')
    expect(page.text()).toContain('The team plan is active until then.')
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: 'starter', amount: '' })
    // Also after a visit to another page of the site.
    close()
    const again = open(page.server.routes)
    await settled()
    expect(claimForm(again)).toEqual({ isOpen: true, hash: TX, paidFor: 'starter', amount: '' })
    isOpen = true
    await again.click('Claim transfer')
    expect(claims(again)).toEqual([['/v1/subscribe/transfer', 'starter']])
    expect(again.text()).toContain('The Starter plan is active.')
    expect(wallet.sent).toHaveLength(1)
  })

  it('says that a plan cannot be chosen while the plans are not loaded, and keeps the choice when they are', async () => {
    let isDown = true
    const page = await ready({ 'GET /v1/plans': () => (isDown ? Response.json({ error: 'Down.' }, { status: 503 }) : Response.json(plansBody)) })
    expect(paidFor(page).children).toHaveLength(2)
    expect(page.text()).toContain('The plans are not loaded. If it paid for a plan, press "Load plans" first.')
    page.box(LINK).value = txUrl(TX)
    choose(page, 'deposit', '109')
    answerWith(false)
    await page.click('Claim transfer')
    expect(confirms).toEqual([expect.stringContaining('$109 is the price of the Team plan.')])
    isDown = false
    await page.click('Load plans')
    expect(paidFor(page).children).toHaveLength(5)
    expect(claimForm(page)).toMatchObject({ paidFor: 'deposit', amount: '109' })
    expect(claims(page)).toEqual([])
  })

  it('keeps the form as it is while it runs, also when it takes the place of a transfer that is on its way', async () => {
    wallet.code = DELEGATED
    const older = `0x${'cd'.repeat(32)}`
    let looks = 0
    const page = await ready({
      'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? waiting(0, 'transfer_not_found') : readyFor(109_000_000)),
      'POST /v1/deposit/transfer': () => ((looks += 1) < 3 ? waiting(40) : credited({ checks: 1_000, transaction: older })),
    })
    await page.click('Subscribe to Team')
    page.box(LINK).value = txUrl(older)
    choose(page, 'deposit', '5')
    const seen: object[] = []
    onWait = () => void seen.push(claimForm(page))
    await page.click('Claim transfer')
    expect(seen).toEqual(Array(2).fill({ isOpen: false, hash: older, paidFor: 'deposit', amount: '5' }))
    expect(page.text()).toContain('Payment confirmed. 1,000 checks were added.')
    // The transfer for the plan is not credited, so it is next.
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: 'team', amount: '' })
  })

  it('that has no clear answer can be checked or forgotten next to its own line', async () => {
    const page = await ready({ 'POST /v1/subscribe/transfer': () => waiting(0, 'transfer_not_found') })
    const shown = () => page.buttons().filter((node) => /^(?:Check payment status|Forget this transfer)$/.test(node.textContent)).map((node) => !node.hidden)
    page.box(LINK).value = txUrl(TX)
    choose(page, 'team')
    await page.click('Claim transfer')
    expect(shown()).toEqual([false, false, false, false, true, true])
    await page.click('Forget this transfer')
    expect(shown()).toEqual(Array(6).fill(false))
    // The page did not send it, so what it paid for has to be chosen again.
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: '', amount: '' })
  })

  it('needs an account, a wallet and a link, and works while another payment of the account is open', async () => {
    acceptTerms()
    account = accountBody({ openDeposit: { depositId: 'base:0x1:0x2', message: 'An earlier deposit of $5.00 is still being confirmed.' } })
    const page = open()
    await settled()
    expect(page.button('Claim transfer').disabled).toBe(true)
    await signIn(page)
    expect(paymentHold(true)).toBe('Connect a browser wallet first.')
    await page.click('Connect Browser wallet')
    expect(page.button('Deposit $1').disabled).toBe(true)
    expect(page.button('Claim transfer').disabled).toBe(true)
    choose(page, 'deposit', '1')
    expect(page.button('Claim transfer').disabled).toBe(false)
    // The second one is how a private key looks, and also a hash.
    for (const pasted of ['twelve words of a seed phrase', `0x${'11'.repeat(32)}`]) {
      page.box(LINK).value = pasted
      await page.click('Claim transfer')
      expect(page.text()).toContain('Paste the link of the transfer on BaseScan.')
      expect(page.server.sent.some(({ path }) => path.endsWith('/transfer'))).toBe(false)
    }
    page.box(LINK).value = txUrl(TX)
    await page.click('Claim transfer')
    expect(page.text()).toContain('Payment confirmed.')
    // A deposit needs its amount. A plan does not.
    for (const [amount, message] of [['', 'Enter a dollar amount'], ['0.5', 'The minimum deposit is $1.']] as const) {
      choose(page, 'deposit', amount)
      expect(page.button('Claim transfer').disabled).toBe(true)
      expect(page.text()).toContain(message)
      expect(page.text()).toContain('Amount that you sent, in dollars')
    }
    choose(page, 'team')
    expect(page.button('Claim transfer').disabled).toBe(false)
    expect(page.text()).not.toContain('Amount that you sent, in dollars')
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
  /** Types the code in the form that is open, and confirms it. */
  async function enter(page: Page, label: string, digits = '111111'): Promise<void> {
    const form = page.root.all().filter((node) => node.children.some((child) => typeof child !== 'string' && child.all().includes(page.button(label)))).at(-2)!
    form.all().find((node) => node.placeholder === '6 digit code')!.value = digits
    await page.click(label)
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
    // Without an address there is no code to ask for.
    expect(to(page, '/v1/account/keys/primary/rotate')[0]!.body).toEqual({})
    expect(to(page, '/v1/account/code')).toEqual([])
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
    // Nothing happens before the code from the mailbox is there.
    expect(to(page, '/v1/account/code').map(({ body }) => body)).toEqual([{ action: 'rotate' }])
    expect(page.text()).toContain(`We sent a code to ${ADA}.`)
    await enter(page, 'Rotate primary key', '11')
    expect(page.text()).toContain('Enter the 6 digits from the email.')
    expect(to(page, '/v1/account/keys/primary/rotate')).toEqual([])
    await enter(page, 'Rotate primary key')
    expect(to(page, '/v1/account/keys/primary/rotate').map(({ body }) => body)).toEqual([{ code: '111111' }])
    expect(page.text()).not.toContain('We sent a code to')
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

  it('asks for the code after all when an address was added since the page read them, and Cancel ends it', async () => {
    const page = await ready({ 'POST /v1/account/keys/primary/rotate': ({ body }) => (body.code ? Response.json({ id: 'primary', name: 'Primary key', apiKey: NEW_KEY }) : Response.json({ error: 'This needs the 6 digit code.', code: 'email_code_required' }, { status: 403 })) })
    emails = [ADA]
    await page.click('Rotate')
    expect(page.text()).toContain(`We sent a code to ${ADA}.`)
    await page.click('Refresh account')
    page.buttons().filter((node) => node.textContent === 'Cancel').forEach((node) => node.dispatchEvent(new Event('click')))
    expect(page.text()).not.toContain('We sent a code to')
    expect(page.text()).not.toContain(NEW_KEY)
  })

  it('rotates while a payment is open, and asks about that payment with the new key', async () => {
    const page = await ready({
      'PAID /v1/deposit': () => { throw new TypeError('offline') },
      'POST /v1/account/keys/primary/rotate': () => Response.json({ id: 'primary', name: 'Primary key', apiKey: NEW_KEY }),
    })
    await page.click('Deposit $1')
    await page.click('Rotate')
    expect(page.text()).toContain(NEW_KEY)
    page.server.routes['PAID /v1/deposit'] = () => credited()
    await page.click('Check payment status')
    const paid = page.server.sent.filter((sent) => sent.path === '/v1/deposit' && sent.headers.has('PAYMENT-SIGNATURE'))
    expect(paid.map(auth)).toEqual([`Bearer ${KEY}`, `Bearer ${NEW_KEY}`])
    expect(paid[1]!.headers.get('PAYMENT-SIGNATURE')).toBe(paid[0]!.headers.get('PAYMENT-SIGNATURE'))
    expect(page.text()).toContain('Payment confirmed.')
  })

  it('recovers the account with one code, goes on with the new key, and points to the extra keys', async () => {
    wallet.code = DELEGATED
    account = accountBody({ plan: TEAM, maxActiveKeys: 10, apiKeys: [PRIMARY, EXTRA] })
    emails = [ADA, BOB]
    const page = await byEmail({
      'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? waiting(1) : readyFor(5_000_000)),
      'POST /v1/account/recover': () => { emails = [ADA]; return Response.json({ recovered: true, apiKey: NEW_KEY, email: ADA, emailsRemoved: 1, sessionsEnded: 2, appsDisconnected: 1 }) },
    })
    await page.click('Connect Browser wallet')
    await page.click('$5')
    await page.click('Deposit $5')
    say(false)
    await page.click('Recover account')
    expect(confirms.at(-1)).toContain(`These email addresses are removed: ${BOB}.`)
    expect(confirms.at(-1)).not.toContain('only way in')
    expect(to(page, '/v1/account/code')).toEqual([])
    say(true)
    await page.click('Recover account')
    expect(to(page, '/v1/account/code').map(({ body }) => body)).toEqual([{ action: 'recover' }])
    expect(to(page, '/v1/account/recover')).toEqual([])
    await enter(page, 'Confirm recovery', '222 222')
    const [sent] = to(page, '/v1/account/recover')
    expect([auth(sent!), sent!.body]).toEqual([`Bearer ${SESSION}`, { code: '222222' }])
    expect(page.text()).toContain('Removed 1 email address, ended 2 website sign ins and disconnected 1 app.')
    expect(page.text()).toContain('It works. Now look at the 1 extra API key')
    expect(page.text()).toContain(NEW_KEY)
    expect(page.text()).not.toContain('Signed in as')
    expect(page.text()).not.toContain(BOB)
    // Nothing is stuck, the new key is in use, and the open payment is asked about with it.
    await page.click('I saved this key')
    page.server.routes['POST /v1/deposit/transfer'] = () => credited()
    await page.click('Check payment status')
    expect(auth(to(page, '/v1/deposit/transfer').at(-1)!)).toBe(`Bearer ${NEW_KEY}`)
    expect(page.text()).toContain('Payment confirmed.')
    expect(JSON.stringify([...stored.local.data, ...stored.session.data])).not.toMatch(/custos_[0-9a-f]{24}/)
  })

  it('recovers an account without an address at once, after it said what the new key is', async () => {
    const page = await ready({ 'POST /v1/account/recover': () => Response.json({ recovered: true, apiKey: NEW_KEY, email: null, emailsRemoved: 0, sessionsEnded: 0, appsDisconnected: 0 }) })
    page.server.routes['GET /v1/account'] = () => { throw new TypeError('offline') }
    await page.click('Recover account')
    expect(confirms.at(-1)).toContain('the new key is the only way in')
    expect(to(page, '/v1/account/code')).toEqual([])
    expect(page.text()).toContain(NEW_KEY)
    expect(page.text()).toContain('Press "Refresh account" to check that the new key works')
  })

  it('changes the address with a code from each mailbox', async () => {
    emails = [ADA]
    const page = await byEmail({
      'POST /v1/account/emails/change': ({ body }) => { emails = [body.newEmail as string]; return Response.json({ changed: true, ...emailsBody() }) },
    })
    expect(page.text()).toContain('Added 1 December 2026')
    await press(page, `Change ${ADA}`)
    await page.click('Send both codes')
    expect(page.text()).toContain('Enter the new email address first.')
    page.box('new@example.com').value = ' Bob@Example.com '
    await page.click('Send both codes')
    expect(to(page, '/v1/account/code').map(({ body }) => body)).toEqual([{ action: 'change', email: ADA, newEmail: BOB }])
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
    expect(sent!.body).toEqual({ email: ADA, newEmail: BOB, code: '111111', newCode: '222222' })
    expect(auth(sent!)).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain(`Signed in as ${BOB}`)
    expect(page.text()).toContain(`Sign in with ${BOB} from now on.`)
    expect(page.text()).not.toContain(ADA)
  })

  it('removes the last address only with the primary API key, and says what that means', async () => {
    emails = [ADA]
    const page = await byEmail({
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
    expect(to(page, '/v1/account/emails/remove').map(({ body }) => body)).toEqual([{ email: ADA, code: '111111', existingApiKey: KEY }])
    expect(page.text()).toContain('Only the primary API key opens this account now')
    expect(page.root.all().filter((node) => node.value === KEY)).toEqual([])
  })

  it('says which address gets the code, and which one does after a removal, and Cancel changes nothing', async () => {
    emails = [ADA, BOB]
    const page = await byEmail()
    await press(page, `Remove ${ADA}`)
    expect(page.text()).toContain(`When it is gone, ${BOB} is the one that confirms changes`)
    await page.click('Cancel')
    await press(page, `Remove ${BOB}`)
    expect(page.text()).toContain(`We send a code to ${ADA}, the address that has been here longest.`)
    expect(page.text()).not.toContain('When it is gone')
    await page.click('Send code')
    expect(to(page, '/v1/account/code')[0]!.body).toEqual({ action: 'remove', email: BOB })
    expect(page.text()).toContain(`We sent a code to ${ADA}.`)
    expect(page.text()).not.toContain('Your primary API key')
    // Another code takes the place of this one, so the form does not wait for it any more.
    await page.click('Sign out everywhere')
    expect(page.text()).not.toContain('Remove address')
    expect(page.text()).toContain('Confirm sign out')
    expect(to(page, '/v1/account/emails/remove')).toEqual([])
    expect(to(page, '/v1/auth/logout/all')).toEqual([])
  })

  it('signs out everywhere, and forgets a sign in with email', async () => {
    emails = [ADA]
    const page = await byEmail({ 'POST /v1/auth/logout/all': () => Response.json({ signedOut: true, sessionsEnded: 2, appsDisconnected: 1 }) })
    say(false)
    await page.click('Sign out everywhere')
    expect(confirms.at(-1)).toContain('this one too')
    expect(confirms.at(-1)).toContain('API keys keep working.')
    expect(to(page, '/v1/auth/logout/all')).toEqual([])
    say(true)
    await page.click('Sign out everywhere')
    expect(to(page, '/v1/auth/logout/all')).toEqual([])
    await enter(page, 'Confirm sign out')
    expect(to(page, '/v1/auth/logout/all')[0]!.body).toEqual({ code: '111111' })
    expect(auth(to(page, '/v1/auth/logout/all')[0]!)).toBe(`Bearer ${SESSION}`)
    expect(page.text()).toContain('Ended 2 website sign ins and disconnected 1 app. API keys still work.')
    expect(page.text()).toContain('Create Free Account')
    expect(paymentHold()).toContain('Create an account')
  })

  it('keeps a transfer that is not credited, and what is known about the wallet, when it signs out everywhere', async () => {
    wallet.code = DELEGATED
    const page = await byEmail({
      'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? waiting(1) : readyFor(5_000_000)),
      'POST /v1/auth/logout/all': () => Response.json({ signedOut: true, sessionsEnded: 1, appsDisconnected: 0 }),
    })
    await page.click('Connect Browser wallet')
    await page.click('$5')
    await page.click('Deposit $5')
    await page.click('Sign out everywhere')
    expect(confirms.at(-1)).toContain('You can claim it later with its BaseScan link.')
    expect(page.text()).toContain('Create Free Account')
    expect(page.text()).toContain('Smart wallet')
    await signIn(page)
    expect(claimForm(page)).toEqual({ isOpen: true, hash: TX, paidFor: 'deposit', amount: '5.00' })
    expect(wallet.sent).toHaveLength(1)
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
    for (const label of ['Sign out everywhere', 'Recover account']) expect(page.button(label).disabled).toBe(true)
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

  it('says what each way to pay needs, that the page sends nothing by itself, and that no wallet key is needed', async () => {
    const page = open()
    await settled()
    for (const text of [page.text(), noscriptHtml('/billing')]) {
      expect(text).toContain('You need no Base ETH.')
      expect(text).toContain('pay a small network fee in ETH on Base')
      expect(text).toContain('This page never sends anything by itself.')
      expect(text).toContain('never asks for a private key or a seed phrase')
    }
    expect(page.text()).toContain('Never paste a private key here.')
  })

  it('has no dashes in its prose, and claims a verdict and nothing more', async () => {
    account = accountBody({ plan: TEAM, maxActiveKeys: 10, apiKeys: [PRIMARY, EXTRA] })
    const page = await ready({ 'PAID /v1/deposit': () => notVerified('invalid_exact_evm_payload_signature') })
    await page.click('Deposit $1')
    const refused = page.text()
    wallet.code = DELEGATED
    wallet.emit('chainChanged')
    await settled()
    await page.click('Deposit $1')
    const { title, description } = PUBLIC_ROUTES['/billing']!
    const sources = ['billing.ts', 'billingpage.ts', 'signin.ts', 'emailmanager.ts', 'codestep.ts', 'walletkind.ts'].map((file) => readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8'))
    for (const text of [refused, page.text(), title, description, ...sources]) {
      expect(text).not.toMatch(/[‒-―]/)
      expect(text).not.toMatch(/\bblock(?:s|ed|ing)?\b/i)
    }
    for (const text of [refused, page.text(), title, description]) expect(text.replaceAll('EIP-3009', '')).not.toContain('-')
  })
})
