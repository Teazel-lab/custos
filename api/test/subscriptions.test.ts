import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { hashKey } from '../src/billing/accounts'
import { findPlan, PLANS, usd, type PlanId } from '../src/billing/config'
import { METER_MS } from '../src/billing/meter'
import { runReminders } from '../src/billing/reminders'
import { claimDeposit, creditDeposit, creditPlan, findDeposit, planAllowed, STALE_SETTLING_MS, type Account, type BillingDb, type ExtraKey } from '../src/billing/store'
import {
  balance, check, checkSignature, DAY, db, deposits, down, emptyDb, env, facilitator, flaky, gate, interrupted, METERED, migrate, MIGRATIONS, newAccount, off, OTHER,
  paths, pay, PAYER, row, rpcCall, send, set, START, tool, TX_HASH, useFree, v1, v2, WALLET, type Json, type Options, type Sent,
} from './billing-harness'

/** Written out here on purpose, so a change to a price, quota or cap fails a test. */
const SPEC = [
  ['starter', 29_000_000, '29.00', 6_000, 1],
  ['team', 109_000_000, '109.00', 23_000, 10],
  ['company', 229_000_000, '229.00', 47_000, 50],
] as const
const PRICE = Object.fromEntries(SPEC.map(([id, micros]) => [id, String(micros)])) as Record<PlanId, string>
const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
const SUBSCRIBE_URL = 'https://api.custosprotocol.com/v1/subscribe'

const subscribe = (key: string, plan: string, headers: Record<string, string> = {}, options: Options = {}) =>
  send('POST', '/v1/subscribe', { key, body: { plan }, headers, ...options })
const price = (plan: PlanId) => ({ value: PRICE[plan] })
/** Pays for a plan and expects it to start. */
async function buy(key: string, plan: PlanId, header = v1(price(plan))): Promise<Json> {
  const { status, body } = await subscribe(key, plan, header)
  expect({ status, state: body.status }).toEqual({ status: 200, state: 'activated' })
  return body
}
async function subscriber(plan: PlanId) {
  const account = await newAccount()
  await buy(account.key, plan)
  return account
}
const addKey = (key: string, name?: string, options: Options = {}) => send('POST', '/v1/account/keys', { key, ...(name === undefined ? {} : { body: { name } }), ...options })
const listKeys = async (key: string) => (await send('GET', '/v1/account/keys', { key })).body
const revoke = (key: string, id: string) => send('DELETE', `/v1/account/keys/${id}`, { key })
const extraKeys = async () => (await db.prepare('SELECT * FROM api_keys ORDER BY created_at, id').run<ExtraKey>()).results
const failSettle = () => { facilitator.settle = () => Promise.reject(new Error('down')) }

/** Nothing in the answer that an x402 client could sign. */
function noTerms({ status, body, headers }: Sent) {
  expect(status).not.toBe(402)
  expect(body).not.toHaveProperty('accepts')
  expect(headers.get('PAYMENT-REQUIRED')).toBeNull()
}

describe('migration 0002', () => {
  it('fits a database in use: accounts, keys, balances and deposits stay as they are and keep working', async () => {
    expect(MIGRATIONS.slice(0, 2)).toEqual(['0001_billing.sql', '0002_subscriptions.sql'])
    const old = emptyDb()
    await migrate(old, '0001_billing.sql')
    const key = `custos_${'a1'.repeat(12)}_${'b2'.repeat(32)}`
    const id = `acct_${'a1'.repeat(12)}`
    const open = v1({ value: '2000000' })
    const { authorization: auth } = (JSON.parse(atob(open['X-PAYMENT'])) as Json).payload
    await old.prepare(
      `INSERT INTO accounts (id, key_hash, created_at, free_month, free_used, prepaid_micros, credited_micros, last_check_at, last_reminder_at, remind_after)
       VALUES (?1, ?2, 5, '2027-01', 24, 1495000, 1500000, 7, NULL, ?3)`,
    ).bind(id, await hashKey(key), START + DAY).run()
    const insert = `INSERT INTO deposits (payment_id, account_id, amount_micros, status, tx_hash, created_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, 1, 1)`
    await old.batch([
      old.prepare(insert).bind('base:p:1', id, 1_500_000, 'credited', TX_HASH),
      old.prepare(insert).bind(`base:${auth.from}:${auth.nonce}`, id, 2_000_000, 'unresolved', null),
    ])
    const dump = async () => [await old.prepare('SELECT * FROM accounts').run(), await old.prepare('SELECT * FROM deposits ORDER BY payment_id').run()].map((item) => item.results as Json[])
    const before = await dump()

    await migrate(old, '0002_subscriptions.sql')
    const [accounts, payments] = await dump()
    expect(accounts).toEqual(before[0]!.map((item) => ({ ...item, plan: null, plan_checks: 0, plan_expires_at: 0, plan_payment_id: null })))
    expect(payments).toEqual(before[1]!.map((item) => ({ ...item, plan: null, plan_quota: null })))

    const upgraded = { key, env: env({ BILLING_DB: old }) }
    expect((await send('GET', '/v1/account', upgraded)).body).toMatchObject({
      accountId: id, plan: null, planChecksRemaining: 0, maxActiveKeys: 1, freeMonthlyRemaining: 1, prepaidUsd: '1.495', openDeposit: { status: 'unresolved', amountUsd: '2.00' },
    })
    expect((await check(key, upgraded)).body.billing).toEqual({ source: 'free', freeMonthlyRemaining: 0, prepaidChecks: 299, totalChecksRemaining: 299 })
    expect((await check(key, upgraded)).body.billing.source).toBe('prepaid')
    // The open deposit from before the migration can still be credited, and plans work.
    expect((await pay(key, open, upgraded)).body.status).toBe('credited')
    expect((await subscribe(key, 'starter', v1(price('starter')), upgraded)).body).toMatchObject({ status: 'activated', balance: { prepaidUsd: '3.49' } })
    // The statements of the Worker from before the migration name their columns, so they still fit.
    await old.prepare('INSERT INTO accounts (id, key_hash, created_at, remind_after) VALUES (?1, ?2, ?3, ?4)').bind('acct_old', 'x', 1, 2).run()
    await old.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at) VALUES ('base:p:9', 'acct_old', 1000000, 'settling', 1, 1)").run()
  })

  it('refuses states that make no sense, whatever the code does', async () => {
    const { id } = await newAccount()
    for (const sql of ["plan = 'unlimited'", 'plan_checks = -1', 'plan_checks = NULL', "plan_expires_at = 'soon'"]) await expect(set(id, sql), sql).rejects.toThrow()
    const insert = (plan: string | null, quota: number | null) =>
      db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota) VALUES ('p', ?1, 29000000, 'failed', 1, 1, ?2, ?3)").bind(id, plan, quota).run()
    for (const [plan, quota] of [['starter', null], [null, 5], ['starter', 0], ['gold', 5]] as const) await expect(insert(plan, quota)).rejects.toThrow()
    await insert('starter', 6_000)
  })
})

describe('GET /v1/plans', () => {
  it('lists the three plans with exact prices, quotas, key caps, rate limits and the wallet, without a key or D1', async () => {
    const { status, body } = await send('GET', '/v1/plans', { env: env({ BILLING_DB: down() }) })
    expect(status).toBe(200)
    expect(body.plans.map((plan: Json) => [plan.id, Number(plan.amountAtomic), plan.priceUsd, plan.checks, plan.maxActiveKeys])).toEqual(SPEC)
    expect(body.plans.map((plan: Json) => plan.rateLimit)).toEqual([{ checksPerMinute: 60, per: 'ip' }, { checksPerMinute: 300, per: 'account' }, { checksPerMinute: 1_000, per: 'account' }])
    for (const plan of body.plans) expect(plan.periodDays).toBe(30)
    expect(body).toMatchObject({ payTo: WALLET, asset: USDC, network: 'base', freeMonthlyChecks: 25, pricePerCheckUsd: '0.005', subscribeUrl: SUBSCRIBE_URL })
    expect(body.payTo).toBe(WALLET)
  })

  it('names the limits that wrangler.jsonc binds', () => {
    const config = JSON.parse(readFileSync('wrangler.jsonc', 'utf8').replace(/^\s*\/\/.*$/gm, '')) as Json
    const bound = (name: string) => config.ratelimits.find((item: Json) => item.name === name).simple
    for (const plan of PLANS) expect(bound(plan.limiter ?? 'CHECK_LIMIT')).toEqual({ limit: plan.checksPerMinute, period: 60 })
  })
})

describe('plan terms', () => {
  it.each(SPEC)('asks for exactly the price of %s, to the wallet, in both x402 versions', async (plan, micros, dollars, checks) => {
    const { key } = await newAccount()
    const { status, body, headers } = await subscribe(key, plan)
    expect(status).toBe(402)
    expect(body.accepts).toHaveLength(1)
    expect(body.accepts[0]).toMatchObject({ scheme: 'exact', network: 'base', asset: USDC, maxAmountRequired: String(micros), resource: SUBSCRIBE_URL, extra: { name: 'USD Coin', version: '2' } })
    expect(body.accepts[0].payTo).toBe(WALLET)
    expect(body.accepts[0].description).toBe(`Custos ${plan} plan: ${checks} checks within 30 days for $${dollars}`)
    const header = JSON.parse(atob(headers.get('PAYMENT-REQUIRED')!)) as Json
    expect(header).toMatchObject({ x402Version: 2, resource: { url: SUBSCRIBE_URL }, accepts: [{ network: 'eip155:8453', asset: USDC, payTo: WALLET, amount: String(micros) }] })
    expect(headers.get('cache-control')).toBe('no-store')
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
  })

  it('needs a known plan, a key and an https facilitator', async () => {
    const { key } = await newAccount()
    for (const body of [{}, { plan: 'unlimited' }, { plan: 'Team' }, { plan: ['team'] }, { plan: 'team', payTo: OTHER }, { plan: 'team', amountUsd: '1' }]) {
      expect((await send('POST', '/v1/subscribe', { key, body })).status).toBe(400)
    }
    expect((await send('POST', '/v1/subscribe', { body: { plan: 'team' }, headers: v1(price('team')) })).status).toBe(401)
    const closed = { env: env({ X402_FACILITATOR_URL: 'http://facilitator.test' }) }
    expect((await subscribe(key, 'team', {}, closed)).body).toMatchObject({ code: 'deposits_unavailable', error: 'Plan payments are not open yet. Do not send any payment.' })
    const paid = await subscribe(key, 'team', v1(price('team')), closed)
    expect(paid.status).toBe(503)
    expect(paid.body.error).toContain('its state is unknown. Do not sign a new payment yet.')
    expect((await subscribe(key, 'team', {}, { env: env({ ACCOUNT_LIMIT: { limit: async () => ({ success: false }) } }) })).status).toBe(429)
    expect(facilitator.calls).toEqual([])
  })
})

describe('plan activation', () => {
  it.each(SPEC.flatMap((spec) => [[...spec, 'version 1'], [...spec, 'version 2']] as const))('%s verifies, settles and starts (%s %s %s %s %s)', async (plan, micros, dollars, checks, maxKeys, version) => {
    const { id, key } = await newAccount()
    const { status, body, headers } = await subscribe(key, plan, version === 'version 1' ? v1(price(plan)) : v2(price(plan)))
    expect(status).toBe(200)
    const expiresAt = new Date(START + 30 * DAY).toISOString()
    expect(body).toMatchObject({
      status: 'activated', plan, amountUsd: dollars, checks,
      balance: { accountId: id, plan: { id: plan, checksRemaining: checks, expiresAt }, planChecksRemaining: checks, maxActiveKeys: maxKeys, prepaidChecks: 0, totalChecksRemaining: checks + 25 },
    })
    expect(JSON.parse(atob(headers.get(version === 'version 1' ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE')!))).toMatchObject({ success: true, transaction: body.transaction })
    expect(paths()).toEqual(['verify', 'settle'])
    for (const { body: sent } of facilitator.calls) {
      expect(sent.paymentRequirements).toMatchObject({ payTo: WALLET, asset: USDC, scheme: 'exact' })
      expect(version === 'version 1' ? sent.paymentRequirements.maxAmountRequired : sent.paymentRequirements.amount).toBe(String(micros))
    }
    expect(await deposits()).toMatchObject([{ account_id: id, amount_micros: micros, status: 'credited', plan, plan_quota: checks, tx_hash: body.transaction }])
    // A plan is not a deposit: no money is added.
    expect(await row(id)).toMatchObject({ prepaid_micros: 0, credited_micros: 0, plan_payment_id: body.depositId })
    expect(await balance(key)).toMatchObject({ plan: { id: plan, checksRemaining: checks, expiresAt } })
  })
})

describe('plan refusals before the facilitator', () => {
  it.each<[string, () => Record<string, string>, RegExp]>([
    ['one unit less', () => v1({ value: '108999999' }), /must be exactly \$109\.00 for the team plan/],
    ['one unit more', () => v1({ value: '109000001' }), /must be exactly \$109\.00 for the team plan/],
    ['the price of another plan', () => v1(price('starter')), /must be exactly \$109\.00/],
    ['less than any deposit', () => v1({ value: '999999' }), /must be exactly \$109\.00/],
    ['more than any deposit', () => v1({ value: '9'.repeat(30) }), /must be exactly \$109\.00/],
    ['one unit less, version 2', () => v2({ value: '108999999' }), /must be exactly \$109\.00/],
    ['another accepted amount', () => v2(price('team'), { amount: '1' }), /does not match the accepted amount/],
    ['wrong recipient', () => v1({ ...price('team'), to: OTHER }), /wrong recipient/],
    ['recipient off by one character', () => v1({ ...price('team'), to: `${WALLET.slice(0, -1)}4` }), /wrong recipient/],
    ['wrong accepted recipient', () => v2(price('team'), { payTo: OTHER }), /wrong recipient/],
    ['wrong asset', () => v2(price('team'), { asset: OTHER }), /must be in USDC on Base/],
    ['testnet', () => v1(price('team'), { network: 'base-sepolia' }), /Base mainnet/],
    ['another chain', () => v2(price('team'), { network: 'eip155:1' }), /Base mainnet/],
    ['another scheme', () => v1(price('team'), { scheme: 'upto' }), /scheme/],
    ['expired', () => v1({ ...price('team'), validBefore: '1' }), /expired/],
    ['not a payment', () => ({ 'X-PAYMENT': '%%%' }), /not base64 JSON/],
  ])('%s', async (_name, header, message) => {
    const { id, key } = await newAccount()
    const before = await row(id)
    const { status, body } = await subscribe(key, 'team', header())
    expect(status).toBe(402)
    expect(body.error).toMatch(message)
    // The right terms again.
    expect(body.accepts[0]).toMatchObject({ payTo: WALLET, maxAmountRequired: '109000000' })
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
    expect(await row(id)).toEqual(before)
  })
})

describe('plan payments fail closed', () => {
  it('starts nothing when /verify says no or does not answer', async () => {
    const { id, key } = await newAccount()
    facilitator.verify = () => Response.json({ isValid: false, invalidReason: 'insufficient_funds' })
    const no = await subscribe(key, 'team', v1(price('team')))
    expect({ status: no.status, error: no.body.error }).toEqual({ status: 402, error: 'The payment did not verify (insufficient_funds).' })
    facilitator.verify = () => Response.json({}, { status: 500 })
    expect((await subscribe(key, 'team', v1(price('team')))).body.code).toBe('facilitator_unavailable')
    expect(paths()).toEqual(['verify', 'verify'])
    expect(await deposits()).toEqual([])
    expect((await row(id)).plan).toBeNull()
  })

  it('starts nothing on a clear no from /settle, gives terms again, and takes the same payment later', async () => {
    const { id, key } = await newAccount()
    const header = v1(price('team'))
    const settle = facilitator.settle
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds', transaction: '' })
    const no = await subscribe(key, 'team', header)
    expect(no.status).toBe(402)
    expect(no.body.error).toBe('The payment was not settled (insufficient_funds). Nothing was credited.')
    expect(no.body.accepts[0].maxAmountRequired).toBe('109000000')
    expect(await deposits()).toMatchObject([{ status: 'failed', plan: 'team' }])
    expect((await row(id)).plan).toBeNull()
    facilitator.settle = settle
    await buy(key, 'team', header)
  })

  it.each<[string, () => Response | Promise<Response>]>([
    ['a network error', () => Promise.reject(new Error('down'))],
    ['a 500', () => Response.json({ success: false }, { status: 500 })],
    ['another network', () => Response.json({ success: true, transaction: TX_HASH, network: 'base-sepolia' })],
    ['no transaction', () => Response.json({ success: true, network: 'base' })],
    ['an unknown reason', () => Response.json({ success: false, errorReason: 'invalid_payload' })],
  ])('stays unresolved when /settle answers with %s, and the same payment starts the plan once later', async (_name, broken) => {
    const { id, key } = await newAccount()
    const header = v1(price('team'))
    const settle = facilitator.settle
    facilitator.settle = broken
    const unclear = await subscribe(key, 'team', header)
    noTerms(unclear)
    expect(unclear).toMatchObject({ status: 502, body: { code: 'settlement_unresolved', depositId: (await deposits())[0]!.payment_id } })
    expect((await row(id)).plan).toBeNull()
    // Even a clear no proves nothing on a retry, and the payment may be expired by now.
    vi.setSystemTime(START + DAY)
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds' })
    expect((await subscribe(key, 'team', header)).body.code).toBe('settlement_unresolved')
    facilitator.settle = settle
    const body = await buy(key, 'team', header)
    // The 30 days start when the plan does.
    expect(body.balance.plan.expiresAt).toBe(new Date(START + 31 * DAY).toISOString())
    expect((await subscribe(key, 'team', header)).body.status).toBe('already_activated')
    expect(await row(id)).toMatchObject({ plan_checks: 23_000 })
  })

  it('neither loses nor doubles a paid plan when D1 fails at the credit', async () => {
    const { id, key } = await newAccount()
    const header = v1(price('company'))
    const broken = { env: env({ BILLING_DB: flaky((sql) => sql.includes('plan_payment_id = d.payment_id')) }) }
    expect((await subscribe(key, 'company', header, broken)).body.code).toBe('settlement_unresolved')
    expect((await row(id)).plan).toBeNull()
    expect(JSON.stringify(vi.mocked(console.error).mock.calls)).toContain('credit_failed')
    await buy(key, 'company', header)
    expect(await row(id)).toMatchObject({ plan: 'company', plan_checks: 47_000 })
  })

  it('does not settle when D1 cannot reserve the payment, and gives no terms when it cannot say what is open', async () => {
    const { key } = await newAccount()
    const refused = await subscribe(key, 'team', v1(price('team')), { env: env({ BILLING_DB: flaky((sql) => sql.startsWith('INSERT INTO deposits')) }) })
    expect({ status: refused.status, code: refused.body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
    expect(paths()).toEqual(['verify'])
    const asked = await subscribe(key, 'team', {}, { env: env({ BILLING_DB: flaky((sql) => sql.includes('FROM deposits')) }) })
    noTerms(asked)
    expect(asked.status).toBe(503)
  })

  it('keeps settling when the caller hangs up, and takes over a stale claim', async () => {
    const { id, key } = await newAccount()
    const header = v1(price('starter'))
    const { authorization: auth } = (JSON.parse(atob(header['X-PAYMENT'])) as Json).payload
    expect(await claimDeposit(db, `base:${auth.from}:${auth.nonce}`, id, 29_000_000, START, false, findPlan('starter'))).toBe(true)
    expect((await subscribe(key, 'starter', header)).body.code).toBe('deposit_in_progress')
    vi.setSystemTime(START + STALE_SETTLING_MS + 1)
    await buy(key, 'starter', header)
    expect(paths()).toEqual(['settle'])
  })
})

describe('one payment, one use', () => {
  it('starts a plan once, however often and in whatever form the payment is sent', async () => {
    const { id, key } = await newAccount()
    const nonce = '0x' + 'aB'.repeat(32)
    const first = await buy(key, 'starter', v1({ ...price('starter'), nonce }))
    for (const header of [v1({ ...price('starter'), nonce }), v1({ ...price('starter'), nonce: nonce.toLowerCase() }), v2({ ...price('starter'), nonce })]) {
      expect((await subscribe(key, 'starter', header)).body).toMatchObject({ status: 'already_activated', checks: 6_000, transaction: first.transaction, depositId: first.depositId })
    }
    expect(await row(id)).toMatchObject({ plan_checks: 6_000, plan_expires_at: START + 30 * DAY })
    expect(paths()).toEqual(['verify', 'settle'])
  })

  it('settles and starts once when the same payment arrives many times at once', async () => {
    const { id, key } = await newAccount()
    const header = v1(price('team'))
    const settle = facilitator.settle
    facilitator.settle = async () => { await new Promise((resolve) => setTimeout(resolve, 30)); return settle() }
    const results = await Promise.all(Array.from({ length: 12 }, () => subscribe(key, 'team', header)))
    expect(results.filter((item) => item.body.status === 'activated')).toHaveLength(1)
    for (const result of results) {
      noTerms(result)
      expect(result.status === 200 || result.body.code === 'deposit_in_progress').toBe(true)
    }
    expect(paths().filter((path) => path === 'settle')).toHaveLength(1)
    expect(await row(id)).toMatchObject({ plan_checks: 23_000, plan_expires_at: START + 30 * DAY })
  })

  it('is not a plan after it was a deposit, nor the reverse, nor another plan or account', async () => {
    const [a, b] = [await newAccount(), await newAccount()]
    const [asDeposit, asPlan] = [v1(price('starter')), v1(price('starter'))]
    expect((await pay(a.key, asDeposit)).body.status).toBe('credited')
    await buy(a.key, 'starter', asPlan)
    const calls = facilitator.calls.length
    const before = [await row(a.id), await row(b.id)]
    for (const result of [
      await subscribe(a.key, 'starter', asDeposit), await pay(a.key, asPlan), await subscribe(b.key, 'starter', asPlan), await subscribe(b.key, 'starter', asDeposit), await pay(b.key, asPlan),
    ]) {
      noTerms(result)
      expect({ status: result.status, code: result.body.code }).toEqual({ status: 409, code: 'payment_already_used' })
    }
    expect([await row(a.id), await row(b.id)]).toEqual(before)
    expect(before[0]).toMatchObject({ prepaid_micros: 29_000_000, credited_micros: 29_000_000, plan_checks: 6_000 })
    expect(facilitator.calls).toHaveLength(calls)
  })

  it('counts once when it is sent as a deposit and as a plan at the same time', async () => {
    for (let i = 0; i < 4; i += 1) {
      const { id, key } = await newAccount()
      const header = v1(price('starter'))
      facilitator.calls.length = 0
      await Promise.all(Array.from({ length: 8 }, (_, n) => (n % 2 ? pay(key, header) : subscribe(key, 'starter', header))))
      const { prepaid_micros, plan_checks } = await row(id)
      expect([[29_000_000, 0], [0, 6_000]]).toContainEqual([prepaid_micros, plan_checks])
      expect(paths().filter((path) => path === 'settle')).toHaveLength(1)
    }
  })

  it('stays with its purpose while it is unresolved or failed', async () => {
    const { id, key } = await newAccount()
    const header = v1(price('starter'))
    facilitator.settle = () => Response.json({ success: false, errorReason: 'insufficient_funds' })
    await subscribe(key, 'starter', header)
    expect((await pay(key, header)).body.code).toBe('payment_already_used')
    failSettle()
    await subscribe(key, 'starter', header)
    expect((await pay(key, header)).body.code).toBe('payment_already_used')
    expect(await deposits()).toMatchObject([{ status: 'unresolved', plan: 'starter' }])
    expect((await row(id)).prepaid_micros).toBe(0)
  })

  it('is kept apart by the statements themselves, not only by the code around them', async () => {
    const { id } = await newAccount()
    const starter = findPlan('starter')!
    const before = await row(id)
    const mark = (payment: string, status: string) => db.prepare('UPDATE deposits SET status = ?2 WHERE payment_id = ?1').bind(payment, status).run()
    expect(await claimDeposit(db, 'plan', id, 29_000_000, 1, false, starter)).toBe(true)
    expect(await claimDeposit(db, 'deposit', id, 29_000_000, 1, false)).toBe(true)
    expect(await creditDeposit(db, 'plan', TX_HASH, 2)).toBeNull()
    expect(await creditPlan(db, 'deposit', TX_HASH, 2)).toBeNull()
    expect((await deposits()).map((item) => item.status)).toEqual(['settling', 'settling'])
    expect(await row(id)).toEqual(before)
    for (const [status, retry] of [['failed', false], ['unresolved', true]] as const) {
      await mark('plan', status)
      await mark('deposit', status)
      expect(await claimDeposit(db, 'plan', id, 29_000_000, 3, retry)).toBe(false)
      expect(await claimDeposit(db, 'plan', id, 29_000_000, 3, retry, findPlan('team'))).toBe(false)
      expect(await claimDeposit(db, 'deposit', id, 29_000_000, 3, retry, starter)).toBe(false)
    }
    // A plan payment that is applied but not marked keeps every other one waiting, and is then only marked.
    await mark('plan', 'settling')
    expect(await claimDeposit(db, 'second', id, 29_000_000, 3, true, starter)).toBe(true)
    await set(id, `plan = 'starter', plan_checks = 6000, plan_expires_at = ${START + 30 * DAY}, plan_payment_id = 'plan'`)
    const applied = await row(id)
    expect(await creditPlan(db, 'second', TX_HASH, START)).toBeNull()
    expect((await findDeposit(db, 'second'))!.status).toBe('settling')
    expect(await creditPlan(db, 'plan', TX_HASH, START)).toBeNull()
    expect((await findDeposit(db, 'plan'))!.status).toBe('credited')
    expect(await row(id)).toEqual(applied)
    expect(await creditPlan(db, 'second', '0x' + 'cd'.repeat(32), START)).toMatchObject({ plan_checks: 12_000 })
  })

  it('refuses one transaction hash for a deposit and a plan', async () => {
    const { id, key } = await newAccount()
    facilitator.settle = () => Response.json({ success: true, transaction: TX_HASH, network: 'base' })
    expect((await pay(key, v1())).body.status).toBe('credited')
    expect((await subscribe(key, 'team', v1(price('team')))).body.code).toBe('settlement_unresolved')
    expect(await row(id)).toMatchObject({ plan: null, plan_checks: 0, plan_payment_id: null })
  })
})

describe('no new terms while a payment is open', () => {
  const ask = (key: string) => send('POST', '/v1/deposit', { key })

  it.each([['a deposit', 'deposit'], ['a plan payment', 'plan']] as const)('%s closes both endpoints and both tools until it is credited', async (_name, kind) => {
    const { id, key } = await newAccount()
    const header = kind === 'plan' ? v1(price('team')) : v1()
    const again = () => (kind === 'plan' ? subscribe(key, 'team', header) : pay(key, header))
    const settle = facilitator.settle
    failSettle()
    const { depositId } = (await again()).body
    const text = kind === 'plan' ? 'An earlier payment of $109.00 for the team plan is still being confirmed.' : 'An earlier deposit of $1.00 is still being confirmed.'
    for (const plan of ['starter', 'team', 'company']) {
      for (const result of [await ask(key), await subscribe(key, plan), await subscribe(key, plan, v1({ to: OTHER }))]) {
        noTerms(result)
        expect({ status: result.status, code: result.body.code }).toEqual({ status: 409, code: 'deposit_unconfirmed' })
        expect(result.body.error).toContain(`${text} Do not sign a new payment yet.`)
        expect(result.body.openDeposit).toMatchObject({ depositId, ...(kind === 'plan' ? { plan: 'team' } : {}) })
      }
    }
    for (const result of [await tool('custos_deposit', {}, key), await tool('custos_subscribe', { plan: 'team' }, key)]) {
      expect(result.ok).toBe(false)
      expect(result.message).toContain(text)
    }
    expect((await balance(key)).openDeposit).toMatchObject({ depositId, status: 'unresolved' })
    await useFree(id)
    expect((await check(key)).body).toMatchObject({ code: 'checks_exhausted', openDeposit: { depositId } })
    // Another account is not concerned.
    expect((await subscribe((await newAccount()).key, 'team')).status).toBe(402)

    facilitator.settle = settle
    expect((await again()).status).toBe(200)
    expect((await ask(key)).status).toBe(402)
    expect((await subscribe(key, 'team')).status).toBe(402)
    expect(await balance(key)).not.toHaveProperty('openDeposit')
  })

  it('does not settle a second plan payment while another payment is open, but still takes a signed deposit', async () => {
    const { id, key } = await newAccount()
    const settle = facilitator.settle
    failSettle()
    await subscribe(key, 'team', v1(price('team')))
    facilitator.settle = settle
    const calls = facilitator.calls.length
    const second = await subscribe(key, 'team', v1(price('team')))
    noTerms(second)
    expect(second.body.code).toBe('deposit_unconfirmed')
    expect(second.body.error).toContain('The payment on this request was not sent to be settled.')
    expect(facilitator.calls).toHaveLength(calls)
    expect(await deposits()).toHaveLength(1)
    expect((await pay(key, v1())).body.status).toBe('credited')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('settles one of two different plan payments that are sent at once', async () => {
    const { id, key } = await newAccount()
    const settle = facilitator.settle
    facilitator.settle = async () => { await new Promise((resolve) => setTimeout(resolve, 40)); return settle() }
    // Both are past the first look at the account before either is reserved.
    const verified = gate<void>()
    let waiting = 0
    facilitator.verify = async () => { if (++waiting === 2) verified.open(); await verified.promise; return Response.json({ isValid: true }) }
    const results = await Promise.all([subscribe(key, 'starter', v1(price('starter'))), subscribe(key, 'company', v1(price('company')))])
    expect(results.map((item) => item.status).sort()).toEqual([200, 409])
    results.forEach(noTerms)
    expect(paths().filter((path) => path === 'settle')).toHaveLength(1)
    expect(await deposits()).toHaveLength(1)
    expect([6_000, 47_000]).toContain((await row(id)).plan_checks)
  })

  it.each<[string, (key: string, options: Options) => Promise<Json>]>([
    ['GET /v1/account', async (key, options) => (await send('GET', '/v1/account', { key, ...options })).body],
    ['custos_balance', async (key, options) => (await tool('custos_balance', {}, key, options)).result],
  ])('never leaves a plan payment out of %s while it is being credited', async (_name, read) => {
    const settle = facilitator.settle
    for (let at = 1; ; at += 1) {
      const { key } = await newAccount()
      const header = v1(price('starter'))
      failSettle()
      await subscribe(key, 'starter', header)
      facilitator.settle = settle
      const credit = async () => void await buy(key, 'starter', header)
      const { store, count } = interrupted(at, credit)
      const body = await read(key, { env: env({ BILLING_DB: store }) })
      expect({ at, shown: body.planChecksRemaining === 6_000 || body.openDeposit !== undefined }).toEqual({ at, shown: true })
      if (count() < at) break
    }
  })
})

describe.each(METERED)('plan checks on %s', (_name, run) => {
  it('come first, then free ones, then prepaid ones, then the refusal', async () => {
    const { id, key } = await subscriber('starter')
    await set(id, 'plan_checks = 2, prepaid_micros = 5000')
    const seen: Json[] = []
    for (let i = 0; i < 28; i += 1) seen.push((await run(key)).billing!)
    expect(seen.map((item) => item.source)).toEqual(['plan', 'plan', ...Array(25).fill('free'), 'prepaid'])
    expect(seen[0]).toEqual({ source: 'plan', planChecksRemaining: 1, freeMonthlyRemaining: 25, prepaidChecks: 1, totalChecksRemaining: 27 })
    expect(seen[27]).toEqual({ source: 'prepaid', planChecksRemaining: 0, freeMonthlyRemaining: 0, prepaidChecks: 0, totalChecksRemaining: 0 })
    const refused = await run(key)
    expect(refused.ok).toBe(false)
    const rest = 'Pay for a 30-day plan with POST https://api.custosprotocol.com/v1/subscribe (plans and prices: https://api.custosprotocol.com/v1/plans), ' +
      'deposit at least $1 (200 checks) with POST https://api.custosprotocol.com/v1/deposit, or wait for 25 free checks on 2027-02-01. ' +
      'Plans and deposits need the primary API key of the account.'
    expect(refused.message).toBe(`No checks left, so this request is unchecked. Do not sign it. The checks of the starter plan are used up. ${rest}`)
    await set(id, `plan_expires_at = ${START}`)
    expect((await run(key)).message).toBe(`No checks left, so this request is unchecked. Do not sign it. The starter plan ended on 2027-01-10. ${rest}`)
    // A payment for the plan makes it work again at once.
    await buy(key, 'starter')
    expect((await run(key)).billing).toMatchObject({ source: 'plan', planChecksRemaining: 5_999 })
  })

  it('are never spent twice when requests race across the end of the quota', async () => {
    const { id, key } = await subscriber('team')
    await set(id, "plan_checks = 5, free_month = '2027-01', free_used = 22, prepaid_micros = 10000")
    const results = await Promise.all(Array.from({ length: 16 }, () => run(key)))
    const count = (source: string) => results.filter((item) => item.billing?.source === source).length
    expect([count('plan'), count('free'), count('prepaid'), results.filter((item) => !item.ok).length]).toEqual([5, 3, 2, 6])
    expect(await row(id)).toMatchObject({ plan_checks: 0, free_used: 25, prepaid_micros: 0 })
  })
})

describe('plan metering rules', () => {
  it('has the plan checks in the checks_exhausted body only for an account that has or had a plan', async () => {
    const [planned, plain] = [await subscriber('team'), await newAccount()]
    for (const { id } of [planned, plain]) await useFree(id)
    const without = (await check(plain.key)).body
    expect(without).not.toHaveProperty('planChecksRemaining')
    expect(without.error).not.toMatch(/plan/)
    const seen: Json[] = []
    for (const change of ['plan_checks = 0', `plan_checks = 7, plan_expires_at = ${START}`]) {
      await set(planned.id, change)
      const { status, body } = await check(planned.key)
      expect(status).toBe(402)
      seen.push(body)
    }
    // Nothing else in the body differs.
    for (const body of seen) expect({ ...body, error: without.error }).toEqual({ ...without, planChecksRemaining: 0 })

    // While a payment is open, nothing says to pay.
    failSettle()
    await pay(planned.key, v1())
    const { body } = await check(planned.key)
    expect(body).toMatchObject({ code: 'checks_exhausted', planChecksRemaining: 0, openDeposit: { status: 'unresolved' } })
    expect(body).not.toHaveProperty('plansUrl')
    expect(body.error).not.toMatch(/Pay for|\/v1\//)
  })

  it('gives a check back to the plan when it returns no verdict', async () => {
    const { id, key } = await subscriber('starter')
    const before = await row(id)
    expect((await check(key, { body: {} })).status).toBe(400)
    expect((await checkSignature(key, { body: {} })).status).toBe(400)
    expect((await tool('custos_check', { chainId: 56 }, key)).ok).toBe(false)
    expect(await row(id)).toEqual(before)
  })

  it('stops counting plan checks exactly at the end, keeps none, and leaves free and prepaid checks alone', async () => {
    const { id, key } = await subscriber('team')
    await set(id, 'prepaid_micros = 1000000')
    vi.setSystemTime(START + 30 * DAY - 1)
    expect((await check(key)).body.billing).toMatchObject({ source: 'plan', planChecksRemaining: 22_999, prepaidChecks: 200 })
    vi.setSystemTime(START + 30 * DAY)
    expect(await balance(key)).toMatchObject({ plan: null, planChecksRemaining: 0, maxActiveKeys: 1, freeMonthlyRemaining: 25, prepaidChecks: 200, totalChecksRemaining: 225 })
    expect((await check(key)).body.billing).toEqual({ source: 'free', freeMonthlyRemaining: 24, prepaidChecks: 200, totalChecksRemaining: 224 })
    await useFree(id)
    expect((await check(key)).body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
    // Nothing from the old plan comes back with a new one.
    expect((await buy(key, 'team')).balance).toMatchObject({ planChecksRemaining: 23_000, prepaidChecks: 199, plan: { expiresAt: new Date(START + 60 * DAY).toISOString() } })
    vi.setSystemTime(START + 3_650 * DAY)
    expect(await balance(key)).toMatchObject({ plan: null, prepaidChecks: 199, prepaidUsd: '0.995' })
  })

  it('costs an account without a plan no extra statement', async () => {
    const seen: string[] = []
    const store: BillingDb = { prepare: (sql) => { seen.push(sql); return db.prepare(sql) }, batch: (statements) => db.batch(statements) }
    await check((await newAccount()).key, { env: env({ BILLING_DB: store }) })
    expect(seen).toHaveLength(2)
  })

  it('counts a plan check as a check for the balance reminder, which is about prepaid checks only', async () => {
    const { id, key } = await subscriber('starter')
    vi.setSystemTime(START + 20 * DAY)
    await check(key)
    vi.setSystemTime(START + 45 * DAY)
    // The plan is over, and without prepaid checks there is nothing to remind of.
    expect(await runReminders(env(), Date.now())).toBe(0)
    await set(id, 'prepaid_micros = 1000000')
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
    vi.setSystemTime(START + 50 * DAY + 1)
    expect(await runReminders(env(), Date.now())).toBe(1)
    expect((await balance(key)).balanceReminder).toMatchObject({ prepaidChecks: 200, lastCheckAt: new Date(START + 20 * DAY).toISOString() })
    expect(await balance(key)).not.toHaveProperty('balanceReminder')
  })

  it('answers uncharged when D1 is down, as without a plan', async () => {
    const { key } = await subscriber('starter')
    expect((await check(key, { env: env({ BILLING_DB: down() }) })).body.billing).toEqual({ source: 'unmetered' })
  })
})

describe('renewing and changing a plan', () => {
  it('adds 30 days and the quota when the same plan is paid again while it is active', async () => {
    const { id, key } = await subscriber('starter')
    await set(id, 'plan_checks = 1234, prepaid_micros = 1000000')
    vi.setSystemTime(START + 10 * DAY)
    await buy(key, 'starter')
    expect(await row(id)).toMatchObject({ plan: 'starter', plan_checks: 7_234, plan_expires_at: START + 60 * DAY, prepaid_micros: 1_000_000 })
    // Also when it is already paid far ahead.
    await buy(key, 'starter')
    expect(await row(id)).toMatchObject({ plan_checks: 13_234, plan_expires_at: START + 90 * DAY })
  })

  it('starts a larger plan at once, for 30 days, and keeps the checks that are left', async () => {
    const { id, key } = await subscriber('starter')
    await set(id, 'plan_checks = 400, prepaid_micros = 1000000')
    vi.setSystemTime(START + 10 * DAY)
    await buy(key, 'team')
    expect(await row(id)).toMatchObject({ plan: 'team', plan_checks: 23_400, plan_expires_at: START + 40 * DAY, prepaid_micros: 1_000_000 })
    await buy(key, 'company')
    expect(await row(id)).toMatchObject({ plan: 'company', plan_checks: 70_400, plan_expires_at: START + 40 * DAY })
  })

  it('gives no terms for a larger plan that would end sooner than the days already paid for', async () => {
    const { id, key } = await subscriber('starter')
    vi.setSystemTime(START + 5 * DAY)
    await buy(key, 'starter')
    const before = await row(id)
    const calls = facilitator.calls.length
    for (const result of [await subscribe(key, 'company'), await subscribe(key, 'company', v1(price('company'))), await subscribe(key, 'company', v1({ to: OTHER }))]) {
      noTerms(result)
      expect(result).toMatchObject({ status: 409, body: { code: 'plan_change_not_allowed', currentPlan: 'starter', availableFrom: new Date(START + 30 * DAY).toISOString() } })
      expect(result.body.error).toContain('Do not sign a payment for it now.')
    }
    expect((await tool('custos_subscribe', { plan: 'company' }, key)).message).toContain('the company plan can start from 2027-02-09')
    expect(facilitator.calls).toHaveLength(calls)
    expect(await row(id)).toEqual(before)
    vi.setSystemTime(START + 30 * DAY)
    await buy(key, 'company')
    expect(await row(id)).toMatchObject({ plan: 'company', plan_expires_at: START + 60 * DAY })
  })

  it('gives no terms for a smaller plan until the current one has ended', async () => {
    const { id, key } = await subscriber('company')
    for (const plan of ['team', 'starter'] as const) {
      const [asked, paid] = [await subscribe(key, plan), await subscribe(key, plan, v1(price(plan)))]
      for (const result of [asked, paid]) {
        noTerms(result)
        expect(result).toMatchObject({ status: 409, body: { code: 'plan_change_not_allowed', currentPlan: 'company', availableFrom: new Date(START + 30 * DAY).toISOString() } })
      }
    }
    expect(paths()).toEqual(['verify', 'settle'])
    vi.setSystemTime(START + 30 * DAY)
    await buy(key, 'starter')
    expect(await row(id)).toMatchObject({ plan: 'starter', plan_checks: 6_000, plan_expires_at: START + 60 * DAY })
  })

  it('decides the same in code and in the statement that reserves a payment', async () => {
    const { id } = await newAccount()
    let n = 0
    for (const current of [null, 'starter', 'team', 'company']) {
      for (const left of [-DAY, 0, 1, 30 * DAY, 30 * DAY + 1]) {
        await set(id, `plan = ${current ? `'${current}'` : 'NULL'}, plan_expires_at = ${current ? START + left : 0}`)
        for (const plan of PLANS) {
          const allowed = planAllowed(await row(id), plan, START)
          expect(await claimDeposit(db, `p${n += 1}`, id, plan.priceMicros, START, false, plan), `${current} ${left} ${plan.id}`).toBe(allowed)
          await db.prepare('DELETE FROM deposits').run()
        }
      }
    }
  })

  /** Only reachable when an operator reopens a payment, but the money has moved by then, so nothing may be lost. */
  it('never takes anything away when a payment is credited late, whatever the plan is by then', async () => {
    for (const [current, paid, expected] of [
      ['company', 'starter', { plan: 'company', plan_checks: 6_007, plan_expires_at: START + 30 * DAY }],
      ['starter', 'team', { plan: 'team', plan_checks: 23_007, plan_expires_at: START + 30 * DAY }],
    ] as const) {
      const { id } = await newAccount()
      const payment = `late:${current}`
      expect(await claimDeposit(db, payment, id, 29_000_000, START, false, findPlan(paid))).toBe(true)
      await set(id, `plan = '${current}', plan_checks = 7, plan_expires_at = ${START + 5 * DAY}`)
      const tx = '0x' + (current === 'company' ? 'c1' : 'c2').repeat(32)
      expect(await creditPlan(db, payment, tx, START)).toMatchObject(expected)
      expect(await creditPlan(db, payment, tx, START)).toBeNull()
      expect(await row(id)).toMatchObject(expected)
      // Days already paid beyond that stay.
      expect(await claimDeposit(db, `${payment}:2`, id, 29_000_000, START, true, findPlan('starter'))).toBe(true)
      await set(id, `plan = 'company', plan_expires_at = ${START + 80 * DAY}`)
      expect(await creditPlan(db, `${payment}:2`, `${tx.slice(0, -1)}f`, START)).toMatchObject({ plan: 'company', plan_expires_at: START + 80 * DAY })
    }
  })
})

describe('API keys', () => {
  it('shows a new key once, stores only its hash, and shares the plan, free and prepaid checks', async () => {
    const { id, key } = await subscriber('team')
    await set(id, 'plan_checks = 2, prepaid_micros = 5000')
    const { status, body, headers } = await addKey(key, 'agent 1')
    expect(status).toBe(201)
    expect(headers.get('cache-control')).toBe('no-store')
    expect(body).toMatchObject({ name: 'agent 1', accountId: id, createdAt: new Date(START).toISOString() })
    // The same form as the first key, so the published package accepts it.
    expect(body.apiKey).toMatch(/^custos_[0-9a-f]{24}_[0-9a-f]{64}$/)
    expect(body.id).toBe(`key_${body.apiKey.slice(7, 31)}`)
    const [stored] = await extraKeys()
    expect(stored).toMatchObject({ account_id: id, key_hash: await hashKey(body.apiKey), revoked_at: null })
    const secret = body.apiKey.slice(-64)
    expect(JSON.stringify(stored)).not.toContain(secret)
    expect(JSON.stringify([await listKeys(key), await balance(key), (await tool('custos_keys', {}, key)).result])).not.toMatch(new RegExp(`${secret}|${stored!.key_hash}`))
    expect(JSON.stringify([vi.mocked(console.log).mock.calls, vi.mocked(console.error).mock.calls])).not.toContain(secret)

    expect((await check(body.apiKey)).body.billing).toMatchObject({ source: 'plan', planChecksRemaining: 1 })
    expect((await check(key)).body.billing).toMatchObject({ source: 'plan', planChecksRemaining: 0 })
    expect((await tool('custos_check', { chainId: 56, from: PAYER, to: OTHER, data: '0x', value: '1' }, body.apiKey)).billing).toMatchObject({ source: 'free', freeMonthlyRemaining: 24 })
    await useFree(id)
    expect((await checkSignature(body.apiKey)).body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 0 })
    expect((await check(key)).status).toBe(402)
    // A deposit with the primary key pays for the checks of the extra key too.
    expect((await pay(key, v1())).body.balance).toMatchObject({ accountId: id, prepaidChecks: 200 })
    expect((await check(body.apiKey)).body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
  })

  it('lists the primary key first and the others by age, in GET /v1/account, GET /v1/account/keys and custos_keys', async () => {
    const { id, key } = await subscriber('team')
    vi.setSystemTime(START + 2)
    const second = (await addKey(key, 'b')).body.id
    vi.setSystemTime(START + 1)
    const first = (await addKey(key)).body.id
    const keys = [
      { id: 'primary', name: 'Primary key', primary: true, status: 'active', createdAt: new Date(START).toISOString() },
      { id: first, name: 'API key', primary: false, status: 'active', createdAt: new Date(START + 1).toISOString() },
      { id: second, name: 'b', primary: false, status: 'active', createdAt: new Date(START + 2).toISOString() },
    ]
    const expected = { accountId: id, plan: 'team', maxActiveKeys: 10, keys }
    expect(await listKeys(key)).toEqual(expected)
    expect((await tool('custos_keys', {}, key)).result).toEqual(expected)
    expect((await balance(key)).apiKeys).toEqual(keys)
  })

  it.each([[null, 1], ['starter', 1], ['team', 10], ['company', 50]] as const)('keeps the cap of the plan %s: %i with the primary key, also when requests race', async (plan, cap) => {
    const { id, key } = plan ? await subscriber(plan) : await newAccount()
    const results = await Promise.all(Array.from({ length: cap + 6 }, () => addKey(key)))
    expect(results.filter((item) => item.status === 201)).toHaveLength(cap - 1)
    const refused = results.filter((item) => item.status !== 201)
    expect(refused).toHaveLength(7)
    for (const { status, body } of refused) expect({ status, code: body.code, max: body.maxActiveKeys }).toEqual({ status: 409, code: 'key_limit_reached', max: cap })
    expect(refused.at(-1)!.body.error).toContain(plan ? `The ${plan} plan allows ${cap} API ${cap === 1 ? 'key' : 'keys'},` : 'An account without a plan allows 1 API key,')
    expect(await extraKeys()).toHaveLength(cap - 1)
    expect((await listKeys(key)).keys).toHaveLength(cap)
    for (const { body } of results.filter((item) => item.status === 201)) expect((await check(body.apiKey)).status).toBe(200)
    expect((await row(id)).key_hash).toBe(await hashKey(key))
  })

  it('refuses a revoked key with 401 everywhere, for good, and frees its place', async () => {
    const { key } = await subscriber('team')
    const made = await Promise.all(Array.from({ length: 9 }, () => addKey(key)))
    expect((await addKey(key)).status).toBe(409)
    const { id, apiKey } = made[0]!.body
    const gone = await revoke(key, id)
    expect(gone).toMatchObject({ status: 200, body: { id, status: 'revoked', revokedAt: new Date(START).toISOString() } })
    vi.setSystemTime(START + 5_000)
    expect((await revoke(key, id)).body).toEqual(gone.body)
    for (const [, run] of METERED) {
      const refused = await run(apiKey)
      expect(refused.ok).toBe(false)
      expect(refused.message).toContain('Invalid API key.')
      expect(refused.message).toContain('This request is unchecked. Do not sign it.')
    }
    for (const [method, path] of [['GET', '/v1/account'], ['GET', '/v1/balance'], ['GET', '/v1/account/keys'], ['POST', '/v1/deposit'], ['POST', '/v1/account/keys']] as const) {
      const { status, body } = await send(method, path, { key: apiKey })
      expect({ status, code: body.code }).toEqual({ status: 401, code: 'invalid_api_key' })
    }
    expect((await listKeys(key)).keys.map((item: Json) => item.id)).not.toContain(id)
    expect((await addKey(key)).status).toBe(201)
    expect((await check(made[1]!.body.apiKey)).status).toBe(200)
    // Renewing does not bring it back.
    await buy(key, 'team')
    expect((await check(apiKey)).status).toBe(401)
  })

  it('lets only the primary key pay and manage keys: an extra key can neither deposit, subscribe, nor make, revoke or see keys', async () => {
    const { id, key } = await subscriber('team')
    const [one, two] = [(await addKey(key)).body, (await addKey(key)).body]
    const before = await extraKeys()
    const calls = facilitator.calls.length
    for (const result of [
      await addKey(one.apiKey), await revoke(one.apiKey, two.id), await revoke(one.apiKey, one.id), await send('GET', '/v1/account/keys', { key: one.apiKey }),
      await subscribe(one.apiKey, 'team'), await subscribe(one.apiKey, 'team', v1(price('team'))),
      await send('POST', '/v1/deposit', { key: one.apiKey }), await send('POST', '/v1/deposit', { key: one.apiKey, body: { amountUsd: '5' } }),
      await pay(one.apiKey, v1()), await pay(one.apiKey, v2()),
    ]) {
      noTerms(result)
      expect({ status: result.status, code: result.body.code }).toEqual({ status: 403, code: 'primary_key_required' })
    }
    for (const [name, args] of [['custos_keys', {}], ['custos_subscribe', { plan: 'team' }], ['custos_deposit', {}]] as const) {
      const refused = await tool(name, args, one.apiKey)
      expect(refused.ok).toBe(false)
      expect(refused.message).toContain('Only the primary API key of the account can do this.')
    }
    expect(facilitator.calls).toHaveLength(calls)
    expect(await deposits()).toHaveLength(1)
    expect(await extraKeys()).toEqual(before)
    const read = await balance(one.apiKey)
    expect(read).toMatchObject({ accountId: id, plan: { id: 'team' }, maxActiveKeys: 10 })
    expect(read).not.toHaveProperty('apiKeys')
  })

  it('keeps a leaked extra key from closing the account for new payments', async () => {
    const { key } = await subscriber('team')
    const leaked = (await addKey(key)).body.apiKey
    failSettle()
    for (const headers of [v1(), v2(), v1({ value: '5000000' })]) expect((await pay(leaked, headers)).body.code).toBe('primary_key_required')
    expect(paths()).toEqual(['verify', 'settle'])
    expect((await deposits()).filter((item) => item.status !== 'credited')).toEqual([])
    expect(await balance(key)).not.toHaveProperty('openDeposit')
    expect((await send('POST', '/v1/deposit', { key })).status).toBe(402)
    expect((await subscribe(key, 'team')).status).toBe(402)
    expect((await tool('custos_deposit', {}, key)).ok).toBe(true)
  })

  it('leaves deposits with the primary key as they were while there are extra keys, also when one is sent again', async () => {
    const { id, key } = await subscriber('team')
    const extra = (await addKey(key)).body.apiKey
    const header = v1()
    const settle = facilitator.settle
    failSettle()
    expect((await pay(key, header)).body.code).toBe('settlement_unresolved')
    const open = (await deposits()).find((item) => item.plan === null)
    facilitator.settle = settle
    // The extra key cannot take over the retry either, and does not change the row.
    expect((await pay(extra, header)).body.code).toBe('primary_key_required')
    expect((await deposits()).find((item) => item.plan === null)).toEqual(open)
    expect((await pay(key, header)).body.status).toBe('credited')
    expect((await pay(key, header)).body.status).toBe('already_credited')
    expect((await pay(extra, header)).body.code).toBe('primary_key_required')
    expect((await row(id)).prepaid_micros).toBe(1_000_000)
  })

  it('does not touch the keys of another account, nor the primary key', async () => {
    const [a, b] = [await subscriber('team'), await subscriber('team')]
    const { id, apiKey } = (await addKey(a.key)).body
    for (const target of [id, `key_${'0'.repeat(24)}`, 'x', apiKey, '%27']) {
      const { status, body } = await revoke(b.key, target)
      expect({ status, code: body.code }).toEqual({ status: 404, code: 'key_not_found' })
      expect(body.error).not.toContain(target.slice(0, 20) === 'x' ? 'custos_' : target)
    }
    expect((await check(apiKey)).status).toBe(200)
    expect((await revoke(a.key, 'primary')).body.code).toBe('primary_key')
    expect((await revoke(a.key, a.id)).status).toBe(404)
    expect((await check(a.key)).status).toBe(200)
  })

  it('refuses a wrong secret for an extra key, unknown fields, wallet keys and odd names', async () => {
    const { key } = await subscriber('team')
    const { apiKey } = (await addKey(key)).body
    const wrong = apiKey.slice(0, -1) + (apiKey.endsWith('0') ? '1' : '0')
    expect((await send('GET', '/v1/account', { key: wrong })).status).toBe(401)
    for (const body of [{ name: '' }, { name: ' a' }, { name: 'a'.repeat(41) }, { name: '<b>' }, { name: 'a\nb' }, { name: 5 }, { name: key }, { label: 'x' }, { privateKey: 'x' }, []]) {
      expect((await send('POST', '/v1/account/keys', { key, body })).status).toBe(400)
    }
    expect((await addKey(key, 'Agent_1 v2.0')).body.name).toBe('Agent_1 v2.0')
    expect(await extraKeys()).toHaveLength(2)
    expect((await send('GET', '/v1/account/keys')).status).toBe(401)
    expect((await send('GET', '/v1/account/keys', { key, env: env({ BILLING_DB: down() }) })).body.code).toBe('billing_unavailable')
  })

  it('pauses extra keys when the plan ends, keeps everything, and wakes them when a plan covers them again', async () => {
    const { id, key } = await subscriber('company')
    await set(id, 'prepaid_micros = 1000000')
    const keys: Json[] = []
    for (let i = 0; i < 12; i += 1) {
      vi.setSystemTime(START + i)
      keys.push((await addKey(key, `agent ${i}`)).body)
    }
    const works = async () => (await Promise.all(keys.map(({ apiKey }) => send('GET', '/v1/account', { key: apiKey })))).map((item) => item.status)

    vi.setSystemTime(START + 30 * DAY)
    expect(await works()).toEqual(Array(12).fill(403))
    const before = await row(id)
    for (const [, run] of METERED) {
      const refused = await run(keys[0]!.apiKey)
      expect(refused.message).toContain('This API key is paused')
      expect(refused.message).toContain('This request is unchecked. Do not sign it.')
    }
    expect((await pay(keys[0]!.apiKey, v1())).body.code).toBe('api_key_paused')
    expect(await row(id)).toEqual(before)
    expect((await listKeys(key)).keys.map((item: Json) => item.status)).toEqual(['active', ...Array(12).fill('paused')])
    // The primary key and the money are not concerned.
    expect(await balance(key)).toMatchObject({ prepaidChecks: 200, maxActiveKeys: 1 })
    expect((await check(key)).status).toBe(200)
    expect((await addKey(key)).body).toMatchObject({ code: 'key_limit_reached', maxActiveKeys: 1, keys: 13 })

    // A smaller plan covers the nine oldest.
    await buy(key, 'team')
    expect(await works()).toEqual([...Array(9).fill(200), ...Array(3).fill(403)])
    expect((await addKey(key)).body).toMatchObject({ code: 'key_limit_reached', maxActiveKeys: 10 })
    await revoke(key, keys[0]!.id)
    expect(await works()).toEqual([401, ...Array(9).fill(200), ...Array(2).fill(403)])
    await buy(key, 'company')
    expect(await works()).toEqual([401, ...Array(11).fill(200)])
  })
})

describe('rate limits per plan', () => {
  const no = { limit: async () => ({ success: false }) }
  /** Counts like the Workers binding: `max` calls per key pass. */
  function limiter(max: number) {
    const used = new Map<string, number>()
    return { used, limit: async ({ key }: { key: string }) => { used.set(key, (used.get(key) ?? 0) + 1); return { success: used.get(key)! <= max } } }
  }
  /** The standard limit is used up. */
  const limits = (team = limiter(300), company = limiter(1_000)) => ({ CHECK_LIMIT: no, MCP_LIMIT: no, ACCOUNT_LIMIT: limiter(1e9), STATS_LIMIT: limiter(1e9), TEAM_LIMIT: team, COMPANY_LIMIT: company })

  it.each(METERED)('%s: team and company pass over the standard limit, per account, and nobody else does', async (_name, run) => {
    const [free, starter, team, company] = [await newAccount(), await subscriber('starter'), await subscriber('team'), await subscriber('company')]
    const bound = limits(limiter(3), limiter(8))
    const limited = { env: env(bound) }
    for (const key of [undefined, free.key, starter.key, 'custos_x', `custos_${'0'.repeat(24)}_${'0'.repeat(64)}`]) {
      const result = await run(key, limited)
      expect(result.ok).toBe(false)
      expect(result.message).toContain('Rate limit exceeded.')
    }
    expect((await row(starter.id)).plan_checks).toBe(6_000)
    const second = (await addKey(team.key)).body.apiKey
    // Both keys of the account share its room.
    const passed: boolean[] = []
    for (const key of [team.key, second, team.key, second]) passed.push((await run(key, limited)).ok)
    expect(passed).toEqual([true, true, true, false])
    expect(bound.TEAM_LIMIT.used).toEqual(new Map([[team.id, 4]]))
    expect((await run(company.key, limited)).ok).toBe(true)
    expect(bound.COMPANY_LIMIT.used.get(company.id)).toBe(1)
    expect((await row(team.id)).plan_checks).toBe(22_997)
  })

  it('asks the standard limit first, and only that while there is room', async () => {
    const { key } = await subscriber('team')
    const bound = { ...limits(), CHECK_LIMIT: limiter(1) }
    expect((await check(key, { env: env(bound) })).status).toBe(200)
    expect(bound.TEAM_LIMIT.used.size + bound.COMPANY_LIMIT.used.size).toBe(0)
    expect((await check(key, { env: env(bound) })).status).toBe(200)
    expect(bound.TEAM_LIMIT.used.size).toBe(1)
  })

  it('ends with the plan, and falls back to the standard limit when a binding or D1 fails', async () => {
    const { key } = await subscriber('team')
    for (const extra of [
      { TEAM_LIMIT: undefined }, { COMPANY_LIMIT: undefined }, { COMPANY_LIMIT: no }, { TEAM_LIMIT: { limit: () => Promise.reject(new Error('x')) } },
      { BILLING_DB: down() }, { BILLING_DB: undefined }, { BILLING_ENABLED: undefined },
    ]) {
      expect((await check(key, { env: env({ ...limits(), ...extra }) })).status).toBe(429)
    }
    expect((await check(key, { env: env(limits()) })).status).toBe(200)
    vi.setSystemTime(START + 30 * DAY)
    expect((await check(key, { env: env(limits()) })).status).toBe(429)
  })

  it('bounds the D1 reads that made up keys can cause', async () => {
    let reads = 0
    const store: BillingDb = { prepare: (sql) => { reads += 1; return db.prepare(sql) }, batch: (statements) => db.batch(statements) }
    const bound = env({ ...limits(limiter(300), limiter(2)), BILLING_DB: store })
    for (let i = 0; i < 6; i += 1) expect((await check(`custos_${String(i).repeat(24)}_${'0'.repeat(64)}`, { env: bound })).status).toBe(429)
    // Two lookups with three statements each.
    expect(reads).toBe(6)
  })

  it('does not hold the answer when D1 hangs', async () => {
    const { key } = await subscriber('team')
    const never: BillingDb = { prepare: () => { const statement = { bind: () => statement, run: () => new Promise<never>(() => {}) }; return statement }, batch: () => new Promise<never>(() => {}) }
    const started = performance.now()
    expect((await check(key, { env: env({ ...limits(), BILLING_DB: never }), pending: [] })).status).toBe(429)
    expect(performance.now() - started).toBeLessThan(METER_MS + 1_000)
  }, 10_000)
})

describe('hosted plan tools', () => {
  it('custos_plans says what GET /v1/plans says', async () => {
    expect((await tool('custos_plans', {})).result).toEqual((await send('GET', '/v1/plans')).body)
  })

  it('custos_plans has the prices that custos_subscribe and the payment terms ask for', async () => {
    const { key } = await newAccount()
    const { plans } = (await tool('custos_plans', {})).result
    expect(plans).toHaveLength(SPEC.length)
    for (const { id, amountAtomic, priceUsd } of plans) {
      expect((await tool('custos_subscribe', { plan: id })).result).toMatchObject({ amountAtomic, amountUsd: priceUsd })
      expect((await subscribe(key, id)).body.accepts[0].maxAmountRequired).toBe(amountAtomic)
    }
  })

  it.each(SPEC)('custos_subscribe gives instructions for %s and never pays', async (plan, micros, dollars, checks) => {
    const { key } = await newAccount()
    for (const { result } of [await tool('custos_subscribe', { plan }), await tool('custos_subscribe', { plan }, key)]) {
      expect(result).toMatchObject({ plan, payTo: WALLET, asset: USDC, network: 'base', amountUsd: dollars, amountAtomic: String(micros), checks, periodDays: 30, subscribeUrl: SUBSCRIBE_URL })
      expect(result.safety).toContain(`Pay exactly $${dollars}, only to ${WALLET}`)
    }
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
  })

  it('refuse bad arguments, and fit their own schemas', async () => {
    for (const args of [{}, { plan: 'unlimited' }, { plan: 'team', payTo: OTHER }]) expect((await tool('custos_subscribe', args)).ok).toBe(false)
    expect((await tool('custos_keys', {})).message).toContain('An API key is required.')
    const { key } = await subscriber('team')
    await addKey(key)
    const { tools } = (await rpcCall('tools/list', {})).result as { tools: Json[] }
    for (const [name, args] of [['custos_balance', {}], ['custos_plans', {}], ['custos_deposit', {}], ['custos_subscribe', { plan: 'team' }], ['custos_keys', {}]] as const) {
      const { ok, result } = await tool(name, args, key)
      expect(ok).toBe(true)
      const { properties, required } = tools.find((item) => item.name === name)!.outputSchema
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(Object.keys(result)))
      expect(Object.keys(result)).toEqual(expect.arrayContaining(required))
    }
  })
})

describe('plans with billing off', () => {
  it('has none of the routes and tools, and never touches D1 or a limiter of a plan', async () => {
    const { key } = await subscriber('team')
    const touched = vi.fn(async () => ({ success: true }))
    const closed = { key, env: off({ BILLING_DB: down(), TEAM_LIMIT: { limit: touched }, COMPANY_LIMIT: { limit: touched } }) }
    for (const [method, path] of [['GET', '/v1/plans'], ['POST', '/v1/subscribe'], ['GET', '/v1/account/keys'], ['POST', '/v1/account/keys'], ['DELETE', '/v1/account/keys/primary']] as const) {
      const { status, body } = await send(method, path, { ...closed, headers: v1(price('team')) })
      expect({ status, body }).toEqual({ status: 404, body: { error: 'Not found.' } })
    }
    const { tools } = (await rpcCall('tools/list', {}, key, closed)).result as { tools: Json[] }
    for (const name of ['custos_plans', 'custos_subscribe', 'custos_keys']) {
      expect(tools.map((item) => item.name)).not.toContain(name)
      expect((await tool(name, {}, key, closed)).message).toBe('Unknown tool.')
    }
    for (const [, run] of METERED) {
      expect((await run(key, closed)).result).not.toHaveProperty('billing')
      const full = { ...closed, env: { ...closed.env, CHECK_LIMIT: { limit: async () => ({ success: false }) } } }
      expect((await run(key, full)).message).toContain('Rate limit exceeded.')
    }
    expect(touched).not.toHaveBeenCalled()
    expect(paths()).toEqual(['verify', 'settle'])
  })
})

/** Runs the SQL of the README itself, so the written procedure cannot drift from the schema or from the Worker. */
describe('the operator procedure for unresolved plan payments', () => {
  const PAYMENT = `base:${PAYER}:0x${'ab'.repeat(32)}`
  const section = readFileSync('../README.md', 'utf8').split('**Unresolved deposits (operator procedure).**')[1]!.split('For local work, the D1 binding')[0]!
  const [list, , creditDeposit, close, reopen, , uneven, , credit, result, half] = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]!)
  const split = (sql: string, payment = PAYMENT, tx = TX_HASH) =>
    sql.replaceAll('<payment_id>', payment).replaceAll('<tx>', tx).split(';').filter((part) => part.trim()).map((part) => db.prepare(part))
  const run = async (sql: string, payment?: string, tx?: string) => (await db.batch<Json>(split(sql, payment, tx))).map((item) => item.results)
  /** unixepoch() in D1 is the real clock, not the faked one. */
  const now = () => performance.timeOrigin + performance.now()
  const state = async (payment = PAYMENT) => (await findDeposit(db, payment))!.status

  async function stuck(plan: PlanId = 'team', payment = PAYMENT, account?: { id: string; key: string }) {
    const owner = account ?? await newAccount()
    await db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota) VALUES (?1, ?2, ?3, 'unresolved', 1, 1, ?4, ?5)")
      .bind(payment, owner.id, Number(PRICE[plan]), plan, findPlan(plan)!.checks).run()
    return owner
  }
  const near = (value: number, days: number) => expect(Math.abs(value - (now() + days * DAY))).toBeLessThan(60_000)

  it('lists it with its plan, and the statements for deposits leave it alone', async () => {
    const { id } = await stuck()
    expect(await run(list!)).toMatchObject([[{ payment_id: PAYMENT, account_id: id, plan: 'team', status: 'unresolved' }]])
    expect(await run(creditDeposit!)).toEqual([[], []])
    expect(await state()).toBe('unresolved')
    expect(section).not.toMatch(/[–—]/)
  })

  it('starts the plan once, however often it is run, and the payment is known afterwards', async () => {
    const { id, key } = await stuck()
    const [applied, marked] = await run(credit!, PAYMENT, TX_HASH.toUpperCase().replace('0X', '0x'))
    expect(applied).toMatchObject([{ id, plan: 'team', plan_checks: 23_000, plan_payment_id: PAYMENT }])
    expect(marked).toEqual([{ payment_id: PAYMENT, status: 'credited', plan: 'team', plan_quota: 23_000 }])
    const after = await row(id)
    near(after.plan_expires_at, 30)
    expect(await run(credit!)).toEqual([[], []])
    for (const statement of split(credit!)) await statement.run()
    expect(await row(id)).toEqual(after)
    expect((await run(result!))[0]).toMatchObject([{ status: 'credited', tx_hash: TX_HASH, account_plan: 'team', plan_payment_id: PAYMENT }])
    // It is not money on the balance, so the books of the deposits stay even.
    expect(await run(uneven!)).toEqual([[]])
    expect(await run(half!)).toEqual([[]])
    expect((await subscribe(key, 'team', v1({ ...price('team'), nonce: PAYMENT.split(':')[2]! }))).body).toMatchObject({ status: 'already_activated', transaction: TX_HASH })
    expect(facilitator.calls).toEqual([])
    // A credited one can be neither closed nor reopened.
    expect([await run(close!), await run(reopen!), await state()]).toEqual([[[]], [[]], 'credited'])
  })

  it('applies the same rules as the Worker, for every plan before it', async () => {
    for (const current of [null, 'starter', 'team', 'company'] as const) {
      for (const left of [-1, 5, 80]) {
        for (const plan of ['starter', 'team', 'company'] as const) {
          const outcome: Account[] = []
          for (const way of ['worker', 'operator']) {
            const payment = `${way}:${current}:${left}:${plan}`
            const at = Math.floor(now())
            const { id } = await stuck(plan, payment)
            await set(id, `plan_checks = 7, plan = ${current ? `'${current}', plan_expires_at = ${at + left * DAY}` : 'NULL'}`)
            const tx = await hashKey(payment).then((hash) => `0x${hash}`)
            if (way === 'operator') await run(credit!, payment, tx)
            else {
              await db.prepare("UPDATE deposits SET status = 'settling' WHERE payment_id = ?1").bind(payment).run()
              await creditPlan(db, payment, tx, at)
            }
            expect(await state(payment)).toBe('credited')
            const after = await row(id)
            outcome.push({ ...after, id: '', key_hash: '', plan_payment_id: null, plan_expires_at: Math.round((after.plan_expires_at - at) / 60_000) })
          }
          expect(outcome[1], `${current} ${left} ${plan}`).toEqual(outcome[0])
        }
      }
    }
  })

  it('is finished by the same command, or by the owner, when it was cut off in the middle, and cannot be closed then', async () => {
    const { id, key } = await stuck()
    await split(credit!)[0]!.run()
    const applied = await row(id)
    expect(applied).toMatchObject({ plan: 'team', plan_checks: 23_000 })
    expect(await run(half!)).toEqual([[{ id, payment_id: PAYMENT, status: 'unresolved', plan: 'team' }]])
    expect(await run(close!)).toEqual([[]])
    // Another plan payment of the account waits, so the first one cannot be forgotten and applied twice.
    await stuck('starter', 'base:p:2', { id, key })
    expect(await run(credit!, 'base:p:2', '0x' + 'cd'.repeat(32))).toEqual([[], []])
    expect((await subscribe(key, 'team', v1({ ...price('team'), nonce: PAYMENT.split(':')[2]! }))).body.status).toBe('activated')
    expect(await row(id)).toEqual(applied)
    expect(await state()).toBe('credited')
    expect(await run(half!)).toEqual([[]])
    expect((await run(credit!, 'base:p:2', '0x' + 'cd'.repeat(32))).map((item) => item.length)).toEqual([1, 1])
    expect(await row(id)).toMatchObject({ plan: 'team', plan_checks: 29_000 })
  })

  it('applies once when the command is run many times at once, whole or in parts', async () => {
    const { id } = await stuck('starter')
    await Promise.all(Array.from({ length: 8 }, (_, i) => (i % 2 ? run(credit!) : Promise.all(split(credit!).map((item) => item.run())))))
    await run(credit!)
    expect(await row(id)).toMatchObject({ plan_checks: 6_000 })
    expect(await state()).toBe('credited')
  })

  it('changes nothing when the transaction already paid for something, or the payment is not an unresolved plan payment', async () => {
    const { id } = await stuck()
    const before = await row(id)
    await db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, tx_hash, created_at, updated_at) VALUES ('other', ?1, 1000000, 'credited', ?2, 1, 1)").bind(id, TX_HASH).run()
    for (const statement of split(credit!)) await statement.run()
    for (const status of ['settling', 'failed']) {
      await db.prepare('UPDATE deposits SET status = ?2 WHERE payment_id = ?1').bind(PAYMENT, status).run()
      expect(await run(credit!, PAYMENT, '0x' + '12'.repeat(32))).toEqual([[], []])
    }
    await db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at) VALUES ('deposit', ?1, 1000000, 'unresolved', 1, 1)").bind(id).run()
    expect(await run(credit!, 'deposit', '0x' + '34'.repeat(32))).toEqual([[], []])
    expect(await row(id)).toEqual(before)
  })

  it('closes and reopens it, and the owner gets terms again only while it is closed', async () => {
    const { key } = await stuck()
    const ask = async () => [(await subscribe(key, 'team')).status, (await send('POST', '/v1/deposit', { key })).status]
    expect(await ask()).toEqual([409, 409])
    expect(await run(close!)).toEqual([[{ payment_id: PAYMENT, status: 'failed' }]])
    expect(await ask()).toEqual([402, 402])
    expect(await run(reopen!)).toEqual([[{ payment_id: PAYMENT, status: 'unresolved' }]])
    expect(await ask()).toEqual([409, 409])
  })
})

describe('plan copy', () => {
  it('keeps the house rules in everything a caller can read', async () => {
    const { key } = await subscriber('team')
    const extra = (await addKey(key)).body
    const texts: unknown[] = [extra, (await rpcCall('tools/list', {})).result.tools.slice(-5), (await send('GET', '/v1/plans')).body, (await tool('custos_subscribe', { plan: 'team' })).result]
    texts.push((await subscribe(key, 'starter')).body, (await subscribe(key, 'team')).body, (await subscribe(key, 'team', v1({ value: '1' }))).body, (await subscribe(key, 'nope')).body)
    await buy(key, 'team')
    texts.push((await subscribe(key, 'company')).body, (await addKey(extra.apiKey)).body, (await revoke(key, 'primary')).body, (await revoke(key, 'x')).body, (await addKey(key, '<')).body)
    await useFree((await balance(key)).accountId)
    await set(extra.accountId, 'plan_checks = 0')
    texts.push((await check(extra.apiKey)).body, (await pay(extra.apiKey, v1())).body, (await tool('custos_deposit', {}, key)).result)
    vi.setSystemTime(START + 90 * DAY)
    await useFree(extra.accountId)
    texts.push((await check(key)).body)
    texts.push((await check(extra.apiKey)).body, (await addKey(key)).body, (await subscribe(key, 'team', {}, { env: env({ X402_FACILITATOR_URL: undefined }) })).body)
    failSettle()
    texts.push((await subscribe(key, 'team', v1(price('team')))).body, (await subscribe(key, 'team')).body, (await subscribe(key, 'team', v1(price('team')))).body)
    const copy = JSON.stringify(texts)
    expect(copy).not.toMatch(/[–—]| - /)
    expect(copy).not.toMatch(/\bblock(?:s|ed)\b/i)
    for (const [address] of copy.matchAll(/0x4681[0-9a-z]*/gi)) expect(address).toBe(WALLET)
  })

  it('has the same numbers in the docs as in the code', () => {
    const readme = readFileSync('../README.md', 'utf8')
    const grouped = (value: number) => value.toLocaleString('en-US')
    for (const plan of PLANS) {
      expect(readme).toContain(`| \`${plan.id}\` | $${usd(plan.priceMicros).replace('.00', '')} | ${grouped(plan.checks)} | ${plan.maxKeys} |`)
      expect(readme).toContain(`\`${plan.priceMicros}\``)
      expect(readme).toMatch(new RegExp(`\\| \`${plan.id}\` .*\\b${grouped(plan.checksPerMinute)} a minute per ${plan.limiter ? 'account' : 'IP address'}`))
      for (const file of ['../skill/custos/SKILL.md', '../mcp/README.md']) {
        const text = readFileSync(file, 'utf8')
        expect(text, file).toContain(`$${plan.priceMicros / 1_000_000}`)
        expect(text, file).toContain(`${grouped(plan.checks)} checks`)
      }
    }
  })
})
