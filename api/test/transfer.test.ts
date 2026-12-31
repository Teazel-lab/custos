import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { findPlan, PLANS, TRANSFER_CONFIRMATIONS, TRANSFER_MAX_AGE_MS, type PlanId } from '../src/billing/config'
import { proofMessage } from '../src/billing/proof'
import type { Account, BillingDb, Deposit } from '../src/billing/store'
import { analyzeSignature } from '../src/signature/check'
import { parseSignatureRequest } from '../src/signature/parse'
import { AUTHORIZATION_USED, authorized, base, BASE_RPC, baseEnv, BUYER, claim, mine, moved, paid, proofBy, STRANGER, TRANSFER, USDC, walletOf } from './base-harness'
import {
  balance, check, DAY, db, deposits, down, emptyDb, facilitator, flaky, interrupted, migrate, MIGRATIONS, newAccount, off, OTHER, pay, paths, row, send, set, START, useFree, v1, WALLET,
  type Json, type Sent,
} from './billing-harness'

const README = readFileSync('../README.md', 'utf8')
const PRICE = { starter: 29_000_000, team: 109_000_000, company: 229_000_000 } as const satisfies Record<PlanId, number>
const ONE = { amountUsd: '1' }
const x402 = (key: string, plan: PlanId | null, micros: number) =>
  send('POST', plan ? '/v1/subscribe' : '/v1/deposit', { key, headers: v1({ value: String(micros) }), ...(plan ? { body: { plan } } : {}) })
/** An account without what makes it that one, so that two of them can be compared. */
const rest = ({ id: _id, key_hash: _hash, plan_payment_id: _payment, ...account }: Account) => account
const codeOf = ({ status, body }: Sent) => ({ status, code: body.code })

/** Nothing was credited, and nothing is on record that could stand in the way of a later claim. */
async function nothingFor(...accounts: { id: string }[]): Promise<void> {
  expect(await deposits()).toEqual([])
  for (const { id } of accounts) expect(await row(id)).toMatchObject({ prepaid_micros: 0, credited_micros: 0, plan: null, plan_checks: 0 })
}

describe('a deposit by transfer', () => {
  it('credits exactly what the same deposit by x402 credits, and answers the same', async () => {
    for (const [amountUsd, micros, checks] of [['1', 1_000_000, 200], ['2.50', 2_500_000, 500], ['1.000001', 1_000_001, 200]] as const) {
      const [signed, sent] = [await newAccount(), await newAccount()]
      const like = (await x402(signed.key, null, micros)).body
      const txHash = paid(micros)
      const { status, body, headers } = await claim(sent, { amountUsd, txHash })
      expect(status).toBe(200)
      expect(body).toEqual({ ...like, depositId: `base:tx:${txHash}`, transaction: txHash, balance: { ...like.balance, accountId: sent.id } })
      expect(body).toMatchObject({ status: 'credited', checks })
      expect(headers.get('cache-control')).toBe('no-store')
      expect(rest(await row(sent.id))).toEqual(rest(await row(signed.id)))
      expect((await deposits()).find((item) => item.account_id === sent.id)).toEqual({
        payment_id: `base:tx:${txHash}`, account_id: sent.id, amount_micros: micros, status: 'credited', tx_hash: txHash, created_at: START, updated_at: START,
        plan: null, plan_quota: null, method: 'transfer', payer: BUYER.address,
      } satisfies Deposit)
    }
    expect((await deposits()).filter((item) => item.method === 'x402').map((item) => item.payer)).toEqual([null, null, null])
  })

  it('pays for checks like any other balance, and never talks to the facilitator', async () => {
    const account = await newAccount()
    await claim(account, { ...ONE, txHash: paid(1_000_000) })
    await useFree(account.id)
    expect((await check(account.key)).body.billing).toMatchObject({ source: 'prepaid', prepaidChecks: 199 })
    expect(paths()).toEqual([])
  })

  it('belongs to the account and not to the key: after a rotation the new key claims it, and the old one does nothing', async () => {
    const account = await newAccount()
    const proof = proofBy(BUYER, account.id)
    expect((await claim(account, { ...ONE, ...proof })).body.status).toBe('ready')
    const { status, body } = await send('POST', '/v1/account/keys/primary/rotate', { key: account.key })
    expect(status).toBe(200)
    const rotated = { ...account, key: body.apiKey as string }
    const txHash = paid(1_000_000)
    expect(codeOf(await claim(account, { ...ONE, ...proof, txHash }))).toEqual({ status: 401, code: 'invalid_api_key' })
    await nothingFor(account)
    expect((await claim(rotated, { ...ONE, ...proof, txHash })).body).toMatchObject({ status: 'credited', checks: 200 })
    expect((await claim(rotated, { ...ONE, ...proof, txHash })).body.status).toBe('already_credited')
    expect(await deposits()).toHaveLength(1)
  })

  it('takes the hash and the wallet in either case', async () => {
    const account = await newAccount()
    const txHash = paid(1_000_000)
    const upper = (text: string) => text.toUpperCase().replace('0X', '0x')
    const from = upper(BUYER.address)
    expect((await claim(account, { ...ONE, txHash: upper(txHash), ...proofBy(BUYER, account.id, { address: from }), from })).body).toMatchObject({ status: 'credited', transaction: txHash })
    expect((await claim(account, { ...ONE, txHash })).body.status).toBe('already_credited')
    expect((await deposits())[0]).toMatchObject({ tx_hash: txHash, payer: BUYER.address })
  })

  it('has the amount rules of a deposit, and asks for every field of a claim', async () => {
    const account = await newAccount()
    const good = { ...proofBy(BUYER, account.id), ...ONE, txHash: paid(1_000_000) }
    for (const [change, message] of [
      [{ amountUsd: undefined }, 'exact amount'], [{ amountUsd: '0.99' }, 'minimum deposit is $1'], [{ amountUsd: '1000001' }, 'largest deposit'], [{ amountUsd: 'abc' }, 'dollar amount'],
      [{ txHash: '0x12' }, 'txHash'], [{ txHash: null }, 'txHash'], [{ txHash: 7 }, 'txHash'], [{ from: 'me' }, 'from must'], [{ from: undefined }, 'from must'],
      [{ nonce: 'short' }, 'nonce'], [{ nonce: 'with space 1' }, 'nonce'], [{ issuedAt: 'yesterday' }, 'issuedAt'], [{ issuedAt: '2027-02-31T00:00:00.000Z' }, 'issuedAt'],
      [{ signature: '0x12' }, 'signature'], [{ signature: undefined }, 'signature'], [{ plan: 'starter' }, 'Unknown field plan'], [{ privateKey: '0x1' }, 'does not accept private keys'],
    ] as const) {
      const { status, body } = await send('POST', '/v1/deposit/transfer', { key: account.key, env: baseEnv(), body: { ...good, ...change } })
      expect(status, message).toBe(400)
      expect(body.error).toContain(message)
    }
    expect(base.methods).toEqual([])
    await nothingFor(account)
  })
})

describe('a plan by transfer', () => {
  it.each([['starter', 6_000, 1], ['team', 23_000, 10], ['company', 47_000, 50]] as const)('starts %s like x402 does: %i checks and %i keys', async (plan, checks, keys) => {
    const [signed, sent] = [await newAccount(), await newAccount()]
    const like = (await x402(signed.key, plan, PRICE[plan])).body
    const txHash = paid(PRICE[plan])
    const { status, body } = await claim(sent, { plan, txHash })
    expect(status).toBe(200)
    expect(body).toEqual({ ...like, depositId: `base:tx:${txHash}`, transaction: txHash, balance: { ...like.balance, accountId: sent.id } })
    expect(body).toMatchObject({ status: 'activated', plan, checks, balance: { plan: { id: plan, checksRemaining: checks, expiresAt: new Date(START + 30 * DAY).toISOString() }, maxActiveKeys: keys, prepaidChecks: 0 } })
    expect(rest(await row(sent.id))).toEqual(rest(await row(signed.id)))
    expect((await deposits()).find((item) => item.account_id === sent.id)).toMatchObject({ plan, plan_quota: checks, status: 'credited', method: 'transfer' })
    expect((await claim(sent, { plan, txHash })).body).toMatchObject({ status: 'already_activated', checks })
  })

  // One test for each plan, with time to spare: 36 requests to a real D1 are slow while every other test file runs too.
  it.each([['starter', 2], ['team', 3], ['company', 4]] as const)('renews, changes and refuses plans by the same rules, for an account that has %s', async (current, refusals) => {
    let refused = 0
    for (const left of [-1, 5, 80]) {
      for (const plan of ['starter', 'team', 'company'] as const) {
        const [signed, sent] = [await newAccount(), await newAccount()]
        for (const { id } of [signed, sent]) await set(id, `plan = '${current}', plan_checks = 7, plan_expires_at = ${START + left * DAY}`)
        const [like, answer] = [await x402(signed.key, plan, PRICE[plan]), await claim(sent, { plan, txHash: paid(PRICE[plan]) })]
        expect(codeOf(answer), `${left} ${plan}`).toEqual(codeOf(like))
        expect(rest(await row(sent.id)), `${left} ${plan}`).toEqual(rest(await row(signed.id)))
        refused += answer.status === 409 ? 1 : 0
      }
    }
    expect(refused).toBe(refusals)
    expect((await deposits()).filter((item) => item.method === 'transfer')).toHaveLength(9 - refusals)
  }, 30_000)

  it('leaves a transfer free when its plan cannot start, and names prepaid checks only for those who want no plan', async () => {
    const account = await newAccount()
    await claim(account, { plan: 'team', txHash: paid(PRICE.team) })
    const txHash = paid(PRICE.starter)
    const refused = await claim(account, { plan: 'starter', txHash })
    expect(codeOf(refused)).toEqual({ status: 409, code: 'plan_change_not_allowed' })
    expect(refused.body).toMatchObject({ currentPlan: 'team', availableFrom: new Date(START + 30 * DAY).toISOString() })
    // The plan starts after the 7 days of a claim, so waiting is no way out, and the text must not say that it is.
    expect(refused.body.error).toBe('The team plan is active until 2027-02-09, and the starter plan can start from 2027-02-09, so nothing was credited. The transfer is not lost. ' +
      'That day is more than 7 days after it was sent, so contact hello@custosprotocol.com with the transaction hash if you still want a plan for it. ' +
      'Claim it as a deposit of exactly $29.00 only if you want prepaid checks and no plan, because a claim cannot be changed later.')
    expect((await deposits()).map((item) => item.plan)).toEqual(['team'])
    expect((await claim(account, { amountUsd: '29', txHash })).body).toMatchObject({ status: 'credited', checks: 5_800, balance: { plan: { id: 'team' } } })
    expect(codeOf(await claim(account, { plan: 'starter', txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
  })

  it('says from when a transfer can still start its plan, and it can, up to the 7 days', async () => {
    const account = await newAccount()
    await set(account.id, `plan = 'team', plan_checks = 7, plan_expires_at = ${START + 3 * DAY}`)
    const txHash = paid(PRICE.starter)
    const { body } = await claim(account, { plan: 'starter', txHash })
    expect(body.code).toBe('plan_change_not_allowed')
    expect(body.error).toContain('The transfer is not lost. Claim it for the starter plan from that day on, at most 7 days after it was sent. Claim it as a deposit of exactly $29.00 only if you want')
    vi.setSystemTime(START + 3 * DAY)
    expect((await claim(account, { plan: 'starter', txHash })).body).toMatchObject({ status: 'activated', plan: 'starter', checks: 6_000 })
    // The day before the 7 days are over is the last one that helps.
    for (const [opens, isInTime] of [[7 * DAY - 60_000, true], [7 * DAY, false]] as const) {
      vi.setSystemTime(START)
      const other = await newAccount()
      await set(other.id, `plan = 'team', plan_checks = 7, plan_expires_at = ${START + opens}`)
      const { error } = (await claim(other, { plan: 'starter', txHash: paid(PRICE.starter) })).body
      expect(error.includes('from that day on'), String(opens)).toBe(isInTime)
      expect(error.includes('more than 7 days after it was sent, so contact'), String(opens)).toBe(!isInTime)
    }
  })

  it('waits for an earlier plan payment that was applied by hand and not marked yet, and is not on record until then', async () => {
    const account = await newAccount()
    const insert = "INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota) VALUES ('half', ?1, 29000000, 'unresolved', 1, 1, 'starter', 6000)"
    await db.prepare(insert).bind(account.id).run()
    await set(account.id, `plan = 'starter', plan_checks = 6000, plan_expires_at = ${START + 30 * DAY}, plan_payment_id = 'half'`)
    const txHash = paid(PRICE.starter)
    const waiting = await claim(account, { plan: 'starter', txHash })
    expect(codeOf(waiting)).toEqual({ status: 409, code: 'transfer_waiting' })
    expect(await deposits()).toHaveLength(1)
    await db.prepare("UPDATE deposits SET status = 'credited' WHERE payment_id = 'half'").run()
    expect((await claim(account, { plan: 'starter', txHash })).body.status).toBe('activated')
    expect(await row(account.id)).toMatchObject({ plan_checks: 12_000, plan_expires_at: START + 60 * DAY })
  })
})

describe('what a transaction has to prove', () => {
  const [buyer, one] = [BUYER.address, 1_000_000]
  const REFUSED: [string, () => string, string, RegExp][] = [
    ['another recipient', () => mine([moved(buyer, OTHER, one)]), 'transfer_mismatch', /to another address than the Custos wallet/],
    ['a recipient that differs in its last digit', () => mine([moved(buyer, `${WALLET.slice(0, -1)}4`, one)]), 'transfer_mismatch', /to another address/],
    ['one unit too little', () => paid(999_999), 'transfer_mismatch', /sent \$0\.999999 in USDC to Custos, and this order needs exactly \$1\.00.*less than the \$1 minimum/],
    ['one unit too much', () => paid(1_000_001), 'transfer_mismatch', /No plan costs \$1\.000001, so it can only be claimed as a deposit of exactly \$1\.000001\. That gives prepaid checks and no plan, and a claim cannot be changed later\.$/],
    ['more than the largest deposit', () => paid(1_000_000_000_001), 'transfer_mismatch', /more than the largest deposit\. Contact hello@custosprotocol\.com with the transaction hash\.$/],
    ['far too much', () => mine([moved(buyer, WALLET, 2n ** 255n)]), 'transfer_mismatch', /sent more than \$1,000,000,000 .*more than the largest deposit\. Contact/],
    ['two halves', () => mine([moved(buyer, WALLET, 500_000), moved(buyer, WALLET, 500_000)]), 'transfer_mismatch', /needs exactly \$1\.00.*less than the \$1 minimum\. Contact/],
    ['another token with the same event', () => mine([moved(buyer, WALLET, one, OTHER)]), 'transfer_mismatch', /no USDC transfer to the Custos wallet/],
    ['another sender', () => mine([moved(STRANGER.address, WALLET, one)]), 'transfer_mismatch', /sent by another wallet than .*If an exchange sent it for you, contact hello@custosprotocol\.com/],
    ['a transfer of the buyer to somebody else, next to a payment of somebody else', () => mine([moved(buyer, OTHER, one), moved(STRANGER.address, WALLET, one)]), 'transfer_mismatch', /sent by another wallet than/],
    ['no event', () => mine([]), 'transfer_mismatch', /no USDC transfer/],
    ['an event with the amount as a fourth topic', () => mine([{ ...moved(buyer, WALLET, one), topics: [...moved(buyer, WALLET, one).topics, `0x${'0'.repeat(59)}f4240`], data: '0x' }]), 'transfer_mismatch', /no USDC transfer/],
    ['an event that a reorganization removed', () => mine([{ ...moved(buyer, WALLET, one), removed: true }]), 'transfer_mismatch', /no USDC transfer/],
    ['a failed transaction', () => paid(one, { status: '0x0' }), 'transfer_failed', /failed on Base, so no USDC moved/],
    // Also when the signature paid somebody else and the transfer next to it is a normal one, so the text covers both.
    ['an x402 payment', () => mine([authorized(buyer), moved(buyer, WALLET, one)]), 'signed_payment', /If you paid with x402, the request that sent the payment credits it.*If you sent a normal transfer, contact hello@custosprotocol\.com/],
    ['a normal transfer next to a signed payment to somebody else', () => mine([authorized(buyer), moved(buyer, OTHER, 7), moved(buyer, WALLET, one)]), 'signed_payment', /If you sent a normal transfer, contact/],
  ]
  it.each(REFUSED)('refuses %s', async (_name, transaction, code, message) => {
    const account = await newAccount()
    const answer = await claim(account, { ...ONE, txHash: transaction() })
    expect(codeOf(answer)).toEqual({ status: 422, code })
    expect(answer.body.error).toMatch(message)
    await nothingFor(account)
  })

  it('refuses a deposit hash for a plan, and a plan hash for a smaller deposit', async () => {
    const account = await newAccount()
    for (const [order, micros] of [[{ plan: 'starter' }, 1_000_000], [{ plan: 'team' }, PRICE.starter], [ONE, PRICE.starter]] as const) {
      expect(codeOf(await claim(account, { ...order, txHash: paid(micros) }))).toEqual({ status: 422, code: 'transfer_mismatch' })
    }
    await nothingFor(account)
  })

  it.each([['starter', '$29.00'], ['team', '$109.00'], ['company', '$229.00']] as const)('names the %s plan before prepaid checks when a transfer of its price is claimed for something else', async (plan, price) => {
    const account = await newAccount()
    const txHash = paid(PRICE[plan])
    const others = (['starter', 'team', 'company'] as const).filter((id) => id !== plan).map((id) => ({ plan: id }))
    // The form of the page used to start with a deposit of $1, and the answer to that was "claim it as a deposit".
    for (const order of [ONE, { amountUsd: '108.99' }, ...others]) {
      const { status, body } = await claim(account, { ...order, txHash })
      expect({ status, code: body.code }).toEqual({ status: 422, code: 'transfer_mismatch' })
      expect(body.error).toContain(`The transfer is not lost. ${price} is the price of the ${plan} plan: if you paid for that plan, claim it for the ${plan} plan. `)
      expect(body.error).toMatch(new RegExp(`Claim it as a deposit of exactly \\${price} only if you want prepaid checks and no plan, because a claim cannot be changed later\\.$`))
      expect(body.error.indexOf(`${plan} plan`)).toBeLessThan(body.error.indexOf('as a deposit'))
    }
    await nothingFor(account)
    expect((await claim(account, { plan, txHash })).body).toMatchObject({ status: 'activated', plan, balance: { prepaidChecks: 0 } })
  })

  it('names the plan also when the transfer for it is not the first one of its transaction', async () => {
    const account = await newAccount()
    const { body } = await claim(account, { ...ONE, txHash: mine([moved(buyer, WALLET, 5_000_000), moved(buyer, WALLET, PRICE.team)]) })
    expect(body.error).toContain('This transaction sent $109.00 in USDC to Custos')
    expect(body.error).toContain('claim it for the team plan')
  })

  it('finds the one transfer that counts among other events, and counts only that', async () => {
    const account = await newAccount()
    const txHash = mine([
      moved(buyer, WALLET, 50_000_000, OTHER), moved(buyer, OTHER, 12_345), moved(STRANGER.address, WALLET, 9_000_000), authorized(STRANGER.address),
      moved(buyer, WALLET, 7_000_000), moved(buyer, WALLET, one), moved(buyer, WALLET, one), moved(WALLET, buyer, one),
    ])
    expect((await claim(account, { ...ONE, txHash })).body).toMatchObject({ status: 'credited', checks: 200, balance: { prepaidUsd: '1.00' } })
    // The other transfers of the same transaction are used up with it.
    expect(codeOf(await claim(account, { amountUsd: '7', txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
    expect((await row(account.id)).prepaid_micros).toBe(one)
  })

  it('stops after 7 days', async () => {
    const account = await newAccount()
    const txHash = paid(one)
    vi.setSystemTime(START + 7 * DAY)
    const late = await claim(account, { ...ONE, txHash })
    expect(codeOf(late)).toEqual({ status: 422, code: 'transfer_too_old' })
    expect(late.body.error).toContain('more than 7 days old')
    vi.setSystemTime(START + 7 * DAY - 60_000)
    expect((await claim(account, { ...ONE, txHash })).body.status).toBe('credited')
  })
})

describe('a transfer that is not confirmed yet', () => {
  it('is pending without a credit until it has 100 confirmations, which are about 20 seconds', async () => {
    expect(TRANSFER_CONFIRMATIONS).toBe(100)
    for (const text of [`until the transfer has ${TRANSFER_CONFIRMATIONS} confirmations, about 20 seconds`, `its block has ${TRANSFER_CONFIRMATIONS} confirmations`, `at most ${TRANSFER_MAX_AGE_MS / DAY} days old`]) {
      expect(README.includes(text), text).toBe(true)
    }
    const account = await newAccount()
    const txHash = paid(1_000_000, { confirmations: 1 })
    for (const confirmations of [1, 10, 99]) {
      base.head += confirmations - (base.head - Number(base.receipts.get(txHash)!.blockNumber) + 1)
      const { status, body } = await claim(account, { ...ONE, txHash })
      expect(status).toBe(202)
      expect(body).toEqual({ status: 'pending', code: 'transfer_pending', transaction: txHash, confirmations, confirmationsNeeded: 100, message: expect.stringContaining('Do not send another transfer') })
      await nothingFor(account)
    }
    base.head += 1
    expect((await claim(account, { ...ONE, txHash })).body.status).toBe('credited')
  })

  it('is pending when Base does not know it, also when it says so for good', async () => {
    const account = await newAccount()
    const txHash = `0x${'12'.repeat(32)}`
    const { status, body } = await claim(account, { ...ONE, txHash })
    expect({ status, code: body.code, state: body.status, confirmations: body.confirmations }).toEqual({ status: 202, code: 'transfer_not_found', state: 'pending', confirmations: 0 })
    expect(body.message).toContain('a transaction that was sped up has a new hash')
    await nothingFor(account)
  })

  it('does not call a transaction failed before it is confirmed', async () => {
    const account = await newAccount()
    expect((await claim(account, { ...ONE, txHash: paid(1_000_000, { status: '0x0', confirmations: 3 }) })).status).toBe(202)
  })

  it('is pending again when another block took the place of its own', async () => {
    const account = await newAccount()
    const txHash = paid(1_000_000)
    const { block } = base
    base.block = (height) => ({ ...block(height), hash: `0x${'77'.repeat(32)}` })
    expect((await claim(account, { ...ONE, txHash })).body).toMatchObject({ status: 'pending', confirmations: 0 })
    await nothingFor(account)
    base.block = block
    expect((await claim(account, { ...ONE, txHash })).body.status).toBe('credited')
  })

  it('is pending when the node is behind the block of the receipt', async () => {
    const account = await newAccount()
    const txHash = paid(1_000_000)
    base.head -= 150
    expect((await claim(account, { ...ONE, txHash })).body).toMatchObject({ status: 'pending', confirmations: 0 })
  })
})

describe('Base that cannot be read', () => {
  const result = (value: unknown) => () => Response.json({ jsonrpc: '2.0', id: 1, result: value })
  const receipt = (change: Json) => () => Response.json({ jsonrpc: '2.0', id: 1, result: { ...[...base.receipts.values()].at(-1)!, ...change } })
  const FAILURES: [string, string, () => Response | Promise<Response>][] = [
    ['a node that is down', 'eth_getTransactionReceipt', () => Promise.reject(new TypeError('fetch failed'))],
    ['an HTTP error', 'eth_getTransactionReceipt', () => Response.json({}, { status: 500 })],
    ['a rate limit', 'eth_blockNumber', () => Response.json({}, { status: 429 })],
    ['an RPC error', 'eth_getTransactionReceipt', () => Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found' } })],
    ['an answer that is not JSON', 'eth_getTransactionReceipt', () => new Response('<html>')],
    ['no result', 'eth_getTransactionReceipt', () => Response.json({ jsonrpc: '2.0', id: 1 })],
    ['an answer that is far too large', 'eth_getTransactionReceipt', () => new Response(`"${'x'.repeat(2_100_000)}"`)],
    ['another chain', 'eth_chainId', result('0x1')],
    ['Base Sepolia', 'eth_chainId', result('0x14a34')],
    ['no chain id', 'eth_chainId', result(null)],
    ['no block number', 'eth_blockNumber', result(null)],
    ['the receipt of another transaction', 'eth_getTransactionReceipt', receipt({ transactionHash: `0x${'34'.repeat(32)}` })],
    ['a receipt without a status', 'eth_getTransactionReceipt', receipt({ status: undefined })],
    ['a receipt without logs', 'eth_getTransactionReceipt', receipt({ logs: null })],
    ['no block', 'eth_getBlockByNumber', result(null)],
  ]
  it.each(FAILURES)('credits nothing after %s, and the same request works later', async (_name, method, failure) => {
    const account = await newAccount()
    const body = { ...ONE, txHash: paid(1_000_000), ...proofBy(BUYER, account.id) }
    base.instead = (asked) => (asked === method ? failure() : undefined)
    const answer = await claim(account, body)
    expect(codeOf(answer)).toEqual({ status: 502, code: 'base_unavailable' })
    expect(answer.body.error).toContain('do not send another one, and send this same request again')
    await nothingFor(account)
    // The RPC URL can hold a key.
    expect(JSON.stringify([answer.body, vi.mocked(console.error).mock.calls, vi.mocked(console.log).mock.calls])).not.toContain(new URL(BASE_RPC).pathname)
    base.instead = () => undefined
    expect((await claim(account, body)).body.status).toBe('credited')
  })

  it('only ever reads', async () => {
    const account = await newAccount()
    await claim(account, { ...ONE, txHash: paid(1_000_000), signature: `0x${'11'.repeat(65)}` })
    await claim(account, { ...ONE, txHash: paid(1_000_000) })
    expect([...new Set(base.methods)].sort()).toEqual(['eth_blockNumber', 'eth_call', 'eth_chainId', 'eth_getBlockByNumber', 'eth_getTransactionReceipt'])
  })
})

describe('one transaction, one credit', () => {
  it('credits a hash once, however often and for whatever it is sent', async () => {
    const [a, b] = [await newAccount(), await newAccount()]
    const txHash = paid(PRICE.starter)
    expect((await claim(a, { amountUsd: '29', txHash })).body.status).toBe('credited')
    const before = [await row(a.id), await row(b.id), await deposits()]
    expect(await claim(a, { amountUsd: '29.00', txHash })).toMatchObject({ status: 200, body: { status: 'already_credited', checks: 5_800 } })
    // The wallet can prove itself to a second account, but the transaction is used up. So it is for another amount and for a plan.
    for (const [account, order] of [[b, { amountUsd: '29' }], [b, { plan: 'starter' }], [a, { plan: 'starter' }], [a, { amountUsd: '1' }]] as const) {
      const answer = await claim(account, { ...order, txHash })
      expect(codeOf(answer)).toEqual({ status: 409, code: 'payment_already_used' })
      // Its owner hears what it was credited for. Everybody else hears nothing about that account.
      expect(answer.body.error).toBe(account === a
        ? 'This transaction was already credited to this account, as a deposit of $29.00, and it counts once, so nothing was credited now. If that is not what you paid for, or if your transfer is another one in the same transaction, contact hello@custosprotocol.com with the transaction hash.'
        : 'This transaction was already used for a payment, and it counts once, so nothing was credited now. If your transfer is another one in the same transaction, contact hello@custosprotocol.com with the transaction hash.')
    }
    expect([await row(a.id), await row(b.id), await deposits()]).toEqual(before)
    const plan = paid(PRICE.team)
    await claim(b, { plan: 'team', txHash: plan })
    expect((await claim(b, { amountUsd: '109', txHash: plan })).body.error).toContain('already credited to this account, for the team plan, and it counts once')
  })

  it('credits once when many requests arrive at the same time, for two accounts and for a deposit and a plan', async () => {
    const accounts = [await newAccount(), await newAccount()]
    const txHash = paid(PRICE.starter)
    const answers = await Promise.all(Array.from({ length: 16 }, (_, i) => claim(accounts[i % 2]!, { ...(i % 4 < 2 ? { plan: 'starter' } : { amountUsd: '29' }), txHash })))
    expect(answers.filter(({ body }) => /^(?:credited|activated)$/.test(body.status))).toHaveLength(1)
    for (const answer of answers) if (answer.status !== 200) expect(codeOf(answer)).toEqual({ status: 409, code: 'payment_already_used' })
    expect(await deposits()).toHaveLength(1)
    const [first, second] = [await row(accounts[0]!.id), await row(accounts[1]!.id)]
    expect([first.prepaid_micros + first.plan_checks, second.prepaid_micros + second.plan_checks].sort((x, y) => x - y)[0]).toBe(0)
    expect([6_000, PRICE.starter]).toContain(first.prepaid_micros + first.plan_checks + second.prepaid_micros + second.plan_checks)
  })

  it('credits once when the same claim of this or of another account lands between any two reads or writes', async () => {
    const alone = await newAccount()
    const { store: whole, count } = interrupted(0, async () => {})
    await claim(alone, { ...ONE, txHash: paid(1_000_000) }, { env: baseEnv({ BILLING_DB: whole }) })
    // The account, the hash, the credit and the new balance.
    expect(count()).toBe(4)
    for (const isSame of [true, false]) {
      for (let at = 1; at <= count(); at += 1) {
        const [a, b] = [await newAccount(), await newAccount()]
        const txHash = paid(1_000_000)
        let other: Sent | undefined
        const { store } = interrupted(at, async () => { other = await claim(isSame ? a : b, { ...ONE, txHash }) })
        const answer = await claim(a, { ...ONE, txHash }, { env: baseEnv({ BILLING_DB: store }) })
        expect((await row(a.id)).credited_micros + (await row(b.id)).credited_micros, `call ${at}`).toBe(1_000_000)
        expect((await deposits()).filter((item) => item.tx_hash === txHash), `call ${at}`).toHaveLength(1)
        if (isSame) expect([answer.body.status, other!.body.status].sort(), `call ${at}`).toEqual(['already_credited', 'credited'])
        else expect([answer, other!].map(({ body }) => body.status ?? body.code).sort(), `call ${at}`).toEqual(['credited', 'payment_already_used'])
      }
    }
  })

  it('never takes the transaction of an x402 payment: not after it was credited, and not while it is unclear', async () => {
    const [a, b] = [await newAccount(), await newAccount()]
    const txHash = mine([authorized(BUYER.address), moved(BUYER.address, WALLET, 1_000_000)])
    facilitator.settle = () => Promise.reject(new Error('no answer'))
    const header = v1({ from: BUYER.address })
    facilitator.verify = () => Response.json({ isValid: true })
    expect((await pay(a.key, header)).body.code).toBe('settlement_unresolved')
    for (const account of [a, b]) expect(codeOf(await claim(account, { ...ONE, txHash }))).toEqual({ status: 422, code: 'signed_payment' })
    facilitator.settle = () => Response.json({ success: true, transaction: txHash, network: 'base' })
    expect((await pay(a.key, header)).body.status).toBe('credited')
    for (const account of [a, b]) expect(codeOf(await claim(account, { ...ONE, txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
    expect((await row(a.id)).prepaid_micros).toBe(1_000_000)
    expect((await row(b.id)).prepaid_micros).toBe(0)
  })

  it('leaves open x402 payments of the account alone', async () => {
    const account = await newAccount()
    facilitator.settle = () => Promise.reject(new Error('no answer'))
    await pay(account.key, v1())
    // The money of the transfer has moved, so it counts, whatever else is open.
    expect((await claim(account, { ...ONE, txHash: paid(1_000_000) })).body.status).toBe('credited')
    expect((await balance(account.key)).openDeposit).toMatchObject({ status: 'unresolved' })
    expect((await deposits()).map((item) => [item.method, item.status]).sort()).toEqual([['transfer', 'credited'], ['x402', 'unresolved']])
  })
})

describe('a database that fails on the way', () => {
  const lossy = (losses: number): BillingDb => ({
    prepare: (sql) => db.prepare(sql),
    batch: async <T>(statements: Parameters<BillingDb['batch']>[0]) => {
      const results = await db.batch<T>(statements)
      if (losses-- > 0) throw new Error('D1_ERROR: the answer was lost')
      return results
    },
  })

  it('says that the state is unknown, and the same request credits later', async () => {
    const account = await newAccount()
    const txHash = paid(1_000_000)
    for (const broken of [down(), flaky((sql) => sql.startsWith('INSERT INTO deposits')), flaky((sql) => sql.includes('tx_hash = ?1'))]) {
      const { status, body } = await claim(account, { ...ONE, txHash }, { env: baseEnv({ BILLING_DB: broken }) })
      expect({ status, code: body.code }).toEqual({ status: 503, code: 'billing_unavailable' })
      expect(JSON.stringify(body)).not.toContain('D1_ERROR')
    }
    const { body } = await claim(account, { ...ONE, txHash }, { env: baseEnv({ BILLING_DB: flaky((sql) => sql.startsWith('INSERT INTO deposits')) }) })
    expect(body.error).toContain('the state of this transfer is unknown')
    expect(body.error).toContain('Do not send another one')
    await nothingFor(account)
    expect((await claim(account, { ...ONE, txHash })).body.status).toBe('credited')
  })

  it('credits once when the answer to a credit that landed is lost, once or every time', async () => {
    for (const [losses, first] of [[1, 200], [2, 200], [3, 503]] as const) {
      const account = await newAccount()
      const order = { plan: 'starter', txHash: paid(PRICE.starter) }
      expect((await claim(account, order, { env: baseEnv({ BILLING_DB: lossy(losses) }) })).status, String(losses)).toBe(first)
      expect((await claim(account, order)).body.status).toBe('already_activated')
      expect(await row(account.id)).toMatchObject({ plan_checks: 6_000, plan_expires_at: START + 30 * DAY })
    }
  })
})

describe('whose transfer it is', () => {
  it('asks the wallet for a Sign-In with Ethereum message that names the site and the account', () => {
    const text = proofMessage({ domain: 'custosprotocol.com', address: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A', accountId: `acct_${'a1'.repeat(12)}`, nonce: 'abcdef123456', issuedAt: '2027-01-10T12:00:00.000Z' })
    expect(text).toBe([
      'custosprotocol.com wants you to sign in with your Ethereum account:',
      '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A',
      '',
      'Verify this wallet for your custosprotocol account. This request will not trigger a blockchain transaction or cost any gas fees.',
      '',
      'URI: https://custosprotocol.com/billing',
      'Version: 1',
      'Chain ID: 8453',
      'Nonce: abcdef123456',
      'Issued At: 2027-01-10T12:00:00.000Z',
      `Request ID: ${'a1'.repeat(12)}`,
    ].join('\n'))
    // An agent that asks Custos about this message gets no warning for it.
    const request = parseSignatureRequest({ chainId: 8453, from: '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A', method: 'personal_sign', message: text })
    const { details, reasons, gap } = analyzeSignature(request, START / 1000)
    expect([details.kind, reasons.map(({ code, severity }) => [code, severity]), gap]).toEqual(['login', [['login_message', 'info']], false])
  })

  it('gives nobody the transfer of another wallet', async () => {
    const [victim, thief] = [await newAccount(), await newAccount()]
    const txHash = paid(1_000_000)
    const [own, theirs] = [proofBy(BUYER, victim.id), proofBy(STRANGER, thief.id)]
    for (const [name, body] of Object.entries({
      'the proof the wallet signed for its own account': own,
      'a proof by another wallet, that names this one': { ...theirs, from: BUYER.address },
      'a proof by another wallet over the address of this one': proofBy(STRANGER, thief.id, { address: BUYER.address }),
      'a made up signature': { ...own, signature: `0x${'11'.repeat(65)}` },
    })) {
      expect(codeOf(await claim(thief, { ...ONE, txHash, ...body, from: BUYER.address })), name).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    }
    // With their own wallet they can prove who they are, and that is not who sent it.
    expect(codeOf(await claim(thief, { ...ONE, txHash, ...theirs }))).toEqual({ status: 422, code: 'transfer_mismatch' })
    await nothingFor(victim, thief)
    expect((await claim(victim, { ...ONE, txHash, ...own })).body.status).toBe('credited')
  })

  it.each([
    ['the nonce', { nonce: 'another12345' }], ['the time', { issuedAt: new Date(START - 1_000).toISOString() }], ['the wallet, spelled in another way', { from: BUYER.address.toUpperCase().replace('0X', '0x') }],
  ])('refuses a proof when %s is not the one that was signed', async (_name, change) => {
    const account = await newAccount()
    expect(codeOf(await claim(account, { ...ONE, txHash: paid(1_000_000), ...change }))).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    await nothingFor(account)
  })

  it('takes a proof for the page that asks, and for no other site', async () => {
    const account = await newAccount()
    const ask = (domain: string, origin?: string, env = baseEnv()) =>
      claim(account, { ...ONE, txHash: paid(1_000_000), ...proofBy(BUYER, account.id, { domain }) }, { env, ...(origin ? { headers: { Origin: origin } } : {}) })
    const dev = baseEnv({ ALLOW_DEV_ORIGINS: '1' })
    for (const [domain, origin, env, status] of [
      ['custosprotocol.com', undefined, undefined, 200], ['custosprotocol.com', 'https://custosprotocol.com', undefined, 200], ['www.custosprotocol.com', 'https://www.custosprotocol.com', undefined, 200],
      ['localhost:5173', 'http://localhost:5173', dev, 200], ['localhost:5173', 'http://localhost:5173', undefined, 403],
      ['evil.example', 'https://evil.example', undefined, 403], ['evil.example', 'https://evil.example', dev, 403], ['evil.example', undefined, undefined, 403],
    ] as const) expect((await ask(domain, origin, env)).status, `${domain} from ${origin}`).toBe(status)
  })

  it('takes a proof for two days, also from a clock that is wrong', async () => {
    const account = await newAccount()
    for (const [offset, status] of [[-2 * DAY, 200], [2 * DAY, 200], [-2 * DAY - 1, 403], [2 * DAY + 1, 403]] as const) {
      const answer = await claim(account, { ...ONE, txHash: paid(1_000_000), ...proofBy(BUYER, account.id, { issuedAt: new Date(START + offset).toISOString() }) })
      expect(answer.status, String(offset)).toBe(status)
      if (status === 403) expect(answer.body.code).toBe('wallet_proof_expired')
    }
  })

  it('knows an EIP-7702 wallet by its own key, without asking the contract it delegates to', async () => {
    const account = await newAccount()
    // Its contract refuses the signature, which is why USDC does not take the x402 payment of such a wallet.
    base.contracts.add(BUYER.address)
    expect((await claim(account, { ...ONE, txHash: paid(1_000_000) })).body.status).toBe('credited')
    expect(base.methods).not.toContain('eth_call')
  })

  it('asks a contract wallet whether it accepts the proof', async () => {
    const vault = { address: `0x${'c0de'.repeat(10)}`, sign: () => `0x${'5a'.repeat(200)}` }
    const account = await newAccount()
    const body = { ...ONE, txHash: paid(1_000_000, {}, vault), ...proofBy(vault, account.id) }
    // No code at the address, then a contract that has no such function, says no, or answers with something else.
    expect(codeOf(await claim(account, body))).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    base.contracts.add(vault.address)
    for (const answer of [undefined, '0x', '0xffffffff'.padEnd(66, '0'), `0x${'1'.padStart(64, '0')}`, '0x1626ba7e']) {
      if (answer !== undefined) base.accepts = () => answer
      expect(codeOf(await claim(account, body)), String(answer)).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    }
    await nothingFor(account)
    const asked: Json[] = []
    base.accepts = (call) => { asked.push(call); return '0x1626ba7e'.padEnd(66, '0') }
    expect((await claim(account, body)).body.status).toBe('credited')
    expect(asked).toEqual([{ to: vault.address, digest: expect.stringMatching(/^0x[0-9a-f]{64}$/), signature: vault.sign() }])
  })

  it('unwraps the signature of a wallet that signed before it was on Base (ERC-6492)', async () => {
    const inner = `0x${'5b'.repeat(70)}`
    const word = (value: number) => value.toString(16).padStart(64, '0')
    const wrapped = `0x${'0'.repeat(24)}${'fa'.repeat(20)}${word(96)}${word(160)}${word(4)}${'12345678'.padEnd(64, '0')}${word(70)}${inner.slice(2).padEnd(192, '0')}${'6492'.repeat(16)}`
    const vault = { address: `0x${'c0de'.repeat(10)}`, sign: () => wrapped }
    const account = await newAccount()
    const body = { ...ONE, ...proofBy(vault, account.id) }
    // Before its first transaction there is no contract to ask.
    const early = await claim(account, body)
    expect(codeOf(early)).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    expect(early.body.error).toContain('not on Base yet')
    base.contracts.add(vault.address)
    const asked: string[] = []
    base.accepts = ({ signature }) => { asked.push(signature); return '0x1626ba7e'.padEnd(66, '0') }
    expect((await claim(account, { ...body, txHash: paid(1_000_000, {}, vault) })).body.status).toBe('credited')
    expect(asked).toEqual([inner])
  })
})

describe('before the transfer is sent', () => {
  it('checks the proof and the order, names what to send, and writes nothing', async () => {
    const account = await newAccount()
    const terms = { payTo: WALLET, asset: USDC, network: 'eip155:8453', confirmationsNeeded: 100 }
    const deposit = await claim(account, { amountUsd: '2.5' })
    expect(deposit.status).toBe(200)
    expect(deposit.body).toEqual({ status: 'ready', amountUsd: '2.50', checks: 500, amountAtomic: '2500000', ...terms, message: expect.stringContaining(`Send exactly $2.50 in USDC on Base from ${BUYER.address} to ${WALLET}`) })
    for (const plan of ['starter', 'team', 'company'] as const) {
      expect((await claim(account, { plan })).body).toMatchObject({ status: 'ready', plan, checks: findPlan(plan)!.checks, amountAtomic: String(PRICE[plan]), ...terms })
    }
    expect(base.methods).not.toContain('eth_getTransactionReceipt')
    expect(paths()).toEqual([])
    await nothingFor(account)
  })

  it('stops a transfer that could not be credited: a wrong or old proof, a plan that cannot start, another open payment', async () => {
    const account = await newAccount()
    expect(codeOf(await claim(account, { ...ONE, signature: `0x${'11'.repeat(65)}` }))).toEqual({ status: 403, code: 'wallet_proof_invalid' })
    expect(codeOf(await claim(account, { ...ONE, ...proofBy(BUYER, account.id, { issuedAt: new Date(START - 3 * DAY).toISOString() }) }))).toEqual({ status: 403, code: 'wallet_proof_expired' })
    await claim(account, { plan: 'team', txHash: paid(PRICE.team) })
    expect(codeOf(await claim(account, { plan: 'starter' }))).toEqual({ status: 409, code: 'plan_change_not_allowed' })
    expect((await claim(account, { plan: 'team' })).body.status).toBe('ready')
    facilitator.settle = () => Promise.reject(new Error('no answer'))
    await pay(account.key, v1())
    for (const order of [ONE, { plan: 'team' }]) {
      const { status, body } = await claim(account, order)
      expect({ status, code: body.code }).toEqual({ status: 409, code: 'deposit_unconfirmed' })
      expect(body.openDeposit.amountUsd).toBe('1.00')
    }
  })

  it('stops it while Base cannot be read, is another chain, or billing does not answer', async () => {
    const account = await newAccount()
    base.chainId = '0x1'
    expect(codeOf(await claim(account, ONE))).toEqual({ status: 502, code: 'base_unavailable' })
    base.chainId = '0x2105'
    base.instead = () => Response.json({}, { status: 500 })
    expect(codeOf(await claim(account, ONE))).toEqual({ status: 502, code: 'base_unavailable' })
    base.instead = () => undefined
    expect(codeOf(await claim(account, ONE, { env: baseEnv({ BILLING_DB: flaky((sql) => sql.includes('FROM deposits')) }) }))).toEqual({ status: 503, code: 'billing_unavailable' })
    expect((await claim(account, ONE)).body.status).toBe('ready')
  })

})

describe('who may use it', () => {
  const ROUTES = [['/v1/deposit/transfer', ONE], ['/v1/subscribe/transfer', { plan: 'starter' }]] as const
  it.each(ROUTES)('%s takes the owner of the account only', async (path, order) => {
    const account = await newAccount()
    const body = { ...proofBy(BUYER, account.id), ...order }
    expect(codeOf(await send('POST', path, { env: baseEnv(), body }))).toEqual({ status: 401, code: 'api_key_required' })
    expect(codeOf(await send('POST', path, { env: baseEnv(), body, key: `custos_${'a'.repeat(24)}_${'b'.repeat(64)}` }))).toEqual({ status: 401, code: 'invalid_api_key' })
    await claim(account, { plan: 'team', txHash: paid(PRICE.team) })
    const extra = (await send('POST', '/v1/account/keys', { key: account.key, body: {} })).body.apiKey as string
    expect(codeOf(await send('POST', path, { env: baseEnv(), body: { ...body, txHash: paid(1_000_000) }, key: extra }))).toEqual({ status: 403, code: 'primary_key_required' })
    expect(await deposits()).toHaveLength(1)
  })

  it.each(ROUTES)('%s has the limit of the other payment routes, and is not there without billing', async (path, order) => {
    const account = await newAccount()
    const body = { ...proofBy(BUYER, account.id), ...order }
    const closed = { limit: async () => ({ success: false }) }
    expect((await send('POST', path, { key: account.key, body, env: baseEnv({ ACCOUNT_LIMIT: closed }) })).status).toBe(429)
    expect((await send('POST', path, { key: account.key, body, env: off({ BILLING_DB: down() }) })).status).toBe(404)
    expect((await send('GET', path, { key: account.key, env: baseEnv() })).status).toBe(404)
    expect(base.methods).toEqual([])
  })
})

describe('migration 0004', () => {
  it('fits a database in use: every row stays as it is, and x402 works before and after it', async () => {
    expect(MIGRATIONS.slice(0, 4)).toEqual(['0001_billing.sql', '0002_subscriptions.sql', '0003_oauth_and_email_auth.sql', '0004_direct_transfers.sql'])
    const old = emptyDb()
    for (const file of MIGRATIONS.slice(0, 3)) await migrate(old, file)
    const env = baseEnv({ BILLING_DB: old })
    const { body } = await send('POST', '/v1/accounts', { env })
    const account = { id: body.accountId as string, key: body.apiKey as string }
    // This Worker on the old database: x402 pays, and nobody is told to send a transfer. One that was sent all the same is not lost.
    const txHash = paid(1_000_000)
    expect((await pay(account.key, v1(), { env })).body.status).toBe('credited')
    expect((await send('POST', '/v1/subscribe', { key: account.key, env, body: { plan: 'starter' }, headers: v1({ value: String(PRICE.starter) }) })).body.status).toBe('activated')
    for (const order of [ONE, { ...ONE, txHash }]) expect(codeOf(await claim(account, order, { env }))).toEqual({ status: 503, code: 'billing_unavailable' })
    const settle = facilitator.settle
    facilitator.settle = () => Promise.reject(new Error('no answer'))
    const open = v1({ value: '2000000' })
    await pay(account.key, open, { env })
    const dump = async () => [await old.prepare('SELECT * FROM accounts').run<Json>(), await old.prepare('SELECT * FROM deposits ORDER BY payment_id').run<Json>()].map((item) => item.results)
    const [accounts, payments] = await dump()
    expect(payments).toHaveLength(3)

    await migrate(old, '0004_direct_transfers.sql')
    expect(await dump()).toEqual([accounts, payments!.map((item) => ({ ...item, method: 'x402', payer: null }))])
    facilitator.settle = settle
    expect((await pay(account.key, open, { env })).body.status).toBe('credited')
    expect((await claim(account, ONE, { env })).body.status).toBe('ready')
    expect((await claim(account, { ...ONE, txHash }, { env })).body).toMatchObject({ status: 'credited', balance: { prepaidUsd: '4.00', plan: { id: 'starter' } } })
    // The statements of the Worker from before the migration name their columns, so they still fit.
    await old.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota) VALUES ('base:p:9', ?1, 1000000, 'settling', 1, 1, NULL, NULL)").bind(account.id).run()
  })

  it('refuses rows that make no sense, whatever the code does', async () => {
    const { id } = await newAccount()
    const insert = (method: string | null, payer: string | null, payment = 'p', tx: string | null = null) =>
      db.prepare("INSERT INTO deposits (payment_id, account_id, amount_micros, status, tx_hash, created_at, updated_at, method, payer) VALUES (?1, ?2, 1000000, 'credited', ?3, 1, 1, ?4, ?5)").bind(payment, id, tx, method, payer).run()
    for (const [method, payer] of [['transfer', null], ['x402', OTHER], ['cash', null], [null, null], ['transfer', '0x12']] as const) await expect(insert(method, payer), String(method)).rejects.toThrow()
    await insert('transfer', OTHER, 'p', '0xab')
    // One hash, one row, whatever the row is for.
    await expect(insert('transfer', OTHER, 'q', '0xab')).rejects.toThrow()
    await expect(insert('x402', null, 'q', '0xab')).rejects.toThrow()
  })
})

/** Runs the SQL of the README itself, so the written procedure cannot drift from the schema or from the Worker. */
describe('the operator procedure for unmatched transfers', () => {
  const [open, section] = README.split('**Unresolved deposits (operator procedure).**')[1]!.split('For local work, the D1 binding')[0]!.split('**Unmatched transfers (operator procedure).**') as [string, string]
  const sqlOf = (text: string) => [...text.matchAll(/```sql\n([\s\S]*?)```/g)].map((match) => match[1]!)
  const [find, record, takeBack, convert] = sqlOf(section) as [string, string, string, string]
  const [, , creditDeposit, close, , , uneven, , creditPlan] = sqlOf(open) as string[]
  type Fields = { tx?: string; id?: string; from?: string; account_id?: string; amount_micros?: number; product?: string; payment_id?: string; plan?: string }
  const split = (sql: string, fields: Fields) => {
    const all: Fields = { ...fields, id: fields.id ?? fields.tx }
    const text = sql.replace(/<(\w+)>/g, (_, name: string) => { const value = all[name as keyof Fields]; if (value === undefined) throw new Error(`no <${name}>`); return String(value) })
    return text.split(';').filter((part) => part.trim()).map((part) => db.prepare(part))
  }
  const run = async (sql: string, fields: Fields) => (await db.batch<Json>(split(sql, fields))).map((item) => item.results)
  /** Step 5: the commands for unresolved deposits, with the names that this procedure gives them. */
  const creditById = (product: string, id: string) => run(product === 'deposit' ? creditDeposit! : creditPlan!, { payment_id: `base:tx:${id}`, tx: id })
  const booksAreEven = async () => expect(await run(uneven!, {})).toEqual([[]])
  const money = async (id: string) => { const { prepaid_micros, credited_micros } = await row(id); return [prepaid_micros, credited_micros] }

  it('has its four statements, the right addresses and events, and the house rules for its text', () => {
    expect([find, record, takeBack, convert].every(Boolean)).toBe(true)
    for (const text of [WALLET, USDC, TRANSFER, AUTHORIZATION_USED, 'cast block finalized', 'Never ask for a private key or a seed phrase']) expect(section.includes(text), text).toBe(true)
    expect(section).not.toMatch(/[‒-―]/)
    for (const plan of PLANS) expect(section).toContain(`UNION ALL SELECT '${plan.id}', '${plan.id}', ${plan.checks}, ${plan.priceMicros}`)
  })

  it.each(['deposit', 'starter', 'team', 'company'] as const)('credits an old transfer for %s like the Worker does, once, and nobody can claim it afterwards', async (product) => {
    const [byHand, byWorker] = [await newAccount(), await newAccount()]
    const [amount, order] = product === 'deposit' ? [5_000_000, { amountUsd: '5' }] : [PRICE[product], { plan: product }]
    // The hash as a person copies it, and the address with its checksum.
    const txHash = paid(amount)
    const fields = { tx: txHash.toUpperCase().replace('0X', '0x'), from: BUYER.address.toUpperCase().replace('0X', '0x'), account_id: byHand.id, amount_micros: amount, product }
    vi.setSystemTime(START + 8 * DAY)
    expect(codeOf(await claim(byHand, { ...order, txHash }))).toEqual({ status: 422, code: 'transfer_too_old' })

    expect(await run(find, fields)).toEqual([[]])
    const quota = product === 'deposit' ? null : findPlan(product)!.checks
    expect(await run(record, fields)).toEqual([[{ payment_id: `base:tx:${txHash}`, account_id: byHand.id, amount_micros: amount, plan: quota && product, plan_quota: quota }]])
    // Not twice, whatever is said about it the second time.
    for (const other of [fields, { ...fields, account_id: byWorker.id }, { ...fields, product: product === 'deposit' ? 'starter' : 'deposit' }]) expect(await run(record, other)).toEqual([[]])
    expect((await run(find, fields))[0]).toMatchObject([{ status: 'unresolved', method: 'transfer', payer: BUYER.address, tx_hash: null }])
    expect((await balance(byHand.key)).openDeposit).toMatchObject({ status: 'unresolved' })

    expect((await creditById(product, txHash)).map((item) => item.length)).toEqual([1, 1])
    const after = await row(byHand.id)
    for (let i = 0; i < 2; i += 1) expect(await creditById(product, txHash)).toEqual([[], []])
    expect(await run(takeBack, fields)).toEqual([[]])
    expect(await run(record, fields)).toEqual([[]])
    expect(await row(byHand.id)).toEqual(after)
    await booksAreEven()

    // The same as a claim in time. unixepoch() in D1 is the real clock, so the times are left out.
    vi.setSystemTime(START)
    const { body } = await claim(byWorker, { ...order, txHash: paid(amount) })
    expect(body.status).toMatch(/^(?:credited|activated)$/)
    const timeless = ({ plan_expires_at: _end, remind_after: _due, ...account }: ReturnType<typeof rest>) => account
    expect(timeless(rest(after))).toEqual(timeless(rest(await row(byWorker.id))))
    expect((await deposits()).filter((item) => item.payment_id === `base:tx:${txHash}`)).toMatchObject([{ status: 'credited', tx_hash: txHash, method: 'transfer', payer: BUYER.address, plan_quota: quota }])

    // The page knows it from then on, for its owner and for everybody else.
    expect((await claim(byHand, { ...order, txHash })).body.status).toMatch(/^already_/)
    expect(codeOf(await claim(byWorker, { ...order, txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
  })

  it('writes nothing for an account that does not exist, a plan that costs something else, or less than $1', async () => {
    const { id } = await newAccount()
    const fields = { tx: paid(5_000_000), from: BUYER.address, account_id: id, amount_micros: 5_000_000, product: 'deposit' }
    for (const change of [{ account_id: `acct_${'0'.repeat(24)}` }, { product: 'starter' }, { product: 'team', amount_micros: PRICE.starter }, { product: 'gold' }]) expect(await run(record, { ...fields, ...change }), JSON.stringify(change)).toEqual([[]])
    await expect(run(record, { ...fields, amount_micros: 999_999 })).rejects.toThrow(/CHECK/)
    expect(await deposits()).toEqual([])
  })

  it('credits once when its owner claims the transfer on the page at any moment of the procedure', async () => {
    for (const product of ['deposit', 'team'] as const) {
      const [amount, order] = product === 'deposit' ? [5_000_000, { amountUsd: '5' }] : [PRICE.team, { plan: 'team' }]
      for (const at of ['before', 'between', 'after']) {
        const account = await newAccount()
        const txHash = paid(amount)
        const fields = { tx: txHash, from: BUYER.address, account_id: account.id, amount_micros: amount, product }
        const claimIt = async () => (await claim(account, { ...order, txHash })).status
        if (at === 'before') expect(await claimIt()).toBe(200)
        await run(record, fields)
        // On record and not credited yet, so the answer is no credit, and nothing that says that the transfer is lost.
        if (at === 'between') expect([409, 503]).toContain(await claimIt())
        await creditById(product, txHash)
        if (at === 'after') expect(await claimIt()).toBe(200)
        await creditById(product, txHash)
        const { prepaid_micros, plan_checks } = await row(account.id)
        expect([prepaid_micros, plan_checks], `${product} ${at}`).toEqual(product === 'deposit' ? [5_000_000, 0] : [0, 23_000])
        expect((await deposits()).filter((item) => item.account_id === account.id)).toHaveLength(1)
      }
    }
    await booksAreEven()
  })

  it('takes back a row that was written for the wrong account, and only while nothing was credited for it', async () => {
    const [wrong, right] = [await newAccount(), await newAccount()]
    const txHash = paid(PRICE.team)
    const fields = { tx: txHash, from: BUYER.address, amount_micros: PRICE.team, product: 'team' }
    await run(record, { ...fields, account_id: wrong.id })
    expect(await run(takeBack, fields)).toEqual([[{ payment_id: `base:tx:${txHash}`, account_id: wrong.id }]])
    expect(await deposits()).toEqual([])
    // Closed by mistake, it would stand in the way of its owner for good.
    await run(record, { ...fields, account_id: right.id })
    await run(close!, { payment_id: `base:tx:${txHash}` })
    expect((await run(find, fields))[0]).toMatchObject([{ status: 'failed' }])
    expect((await claim(right, { plan: 'team', txHash })).status).toBe(409)
    expect((await run(takeBack, fields))[0]).toHaveLength(1)
    await run(record, { ...fields, account_id: right.id })
    // A credit that was cut off after the plan was applied is not taken back. The same command finishes it.
    await split(creditPlan!, { payment_id: `base:tx:${txHash}`, tx: txHash })[0]!.run()
    expect(await run(takeBack, fields)).toEqual([[]])
    expect((await creditById('team', txHash)).map((item) => item.length)).toEqual([0, 1])
    expect([(await row(wrong.id)).plan_checks, (await row(right.id)).plan_checks]).toEqual([0, 23_000])
    // The row of an x402 payment is never touched.
    facilitator.settle = () => Promise.reject(new Error('no answer'))
    await pay(wrong.key, v1())
    const [{ payment_id }] = (await deposits()).filter((item) => item.method === 'x402') as [Deposit]
    await db.prepare(takeBack.replace(/'base:tx:' \|\| lower\('<id>'\)/, `'${payment_id}'`).replace(';', '')).run()
    expect((await deposits()).some((item) => item.payment_id === payment_id)).toBe(true)
  })

  it('credits a second transfer of one transaction by its log index, and only when the hash itself is used', async () => {
    const [first, second] = [await newAccount(), await newAccount()]
    const txHash = mine([moved(BUYER.address, WALLET, 5_000_000), moved(STRANGER.address, WALLET, PRICE.starter)])
    const fields = { tx: txHash, id: `${txHash}:0x183`, from: STRANGER.address, account_id: second.id, amount_micros: PRICE.starter, product: 'starter' }
    const claimIt = () => claim(second, { plan: 'starter', txHash, ...proofBy(STRANGER, second.id) })
    // Its owner can still claim the hash, so a row with the log index would allow a second credit.
    expect(await run(record, fields)).toEqual([[]])
    expect((await claim(first, { amountUsd: '5', txHash })).body.status).toBe('credited')
    const { status, body } = await claimIt()
    expect({ status, code: body.code }).toEqual({ status: 409, code: 'payment_already_used' })
    expect(body.error).toContain('If your transfer is another one in the same transaction, contact hello@custosprotocol.com')
    expect((await run(find, fields))[0]).toMatchObject([{ account_id: first.id, amount_micros: 5_000_000, payer: BUYER.address }])
    expect((await run(record, fields))[0]).toHaveLength(1)
    expect((await creditById('starter', fields.id)).map((item) => item.length)).toEqual([1, 1])
    expect((await run(find, fields))[0]).toHaveLength(2)
    expect(await run(record, fields)).toEqual([[]])
    expect(codeOf(await claimIt())).toEqual({ status: 409, code: 'payment_already_used' })
    expect([await money(first.id), (await row(second.id)).plan_checks]).toEqual([[5_000_000, 5_000_000], 6_000])
    await booksAreEven()
  })

  describe('a transfer that was claimed as prepaid checks and paid for a plan', () => {
    /** An account with a balance of its own, $5 unless another one is named, next to the $109 for Team that were claimed as a deposit. */
    async function mistaken(own = 5_000_000) {
      const account = await newAccount()
      await pay(account.key, v1({ value: String(own) }))
      const txHash = paid(PRICE.team)
      expect((await claim(account, { amountUsd: '109', txHash })).body).toMatchObject({ status: 'credited', checks: 21_800 })
      return { account, txHash, fields: { payment_id: `base:tx:${txHash}`, plan: 'team' } }
    }
    const started = { plan: 'team', plan_checks: 23_000, prepaid_micros: 5_000_000, credited_micros: 5_000_000 }

    it('becomes that plan, once, and the rest of the balance stays', async () => {
      const { account, txHash, fields } = await mistaken()
      expect(await run(convert, fields)).toEqual([
        [{ id: account.id, prepaid_micros: 5_000_000, credited_micros: 5_000_000 }],
        [{ payment_id: fields.payment_id, status: 'unresolved', plan: 'team', plan_quota: 23_000 }],
      ])
      expect(await run(convert, fields)).toEqual([[], []])
      // Neither product can be claimed in between.
      for (const order of [{ amountUsd: '109' }, { plan: 'team' }]) expect([409, 503]).toContain((await claim(account, { ...order, txHash })).status)
      await booksAreEven()
      expect((await creditById('team', txHash)).map((item) => item.length)).toEqual([1, 1])
      expect(await creditById('team', txHash)).toEqual([[], []])
      expect(await run(convert, fields)).toEqual([[], []])
      expect(await row(account.id)).toMatchObject(started)
      expect((await claim(account, { plan: 'team', txHash })).body).toMatchObject({ status: 'already_activated', checks: 23_000 })
      await booksAreEven()
    })

    it('is finished by the same command when it was cut off, also after a check and another deposit', async () => {
      const { account, txHash, fields } = await mistaken()
      await split(convert, fields)[0]!.run()
      expect(await money(account.id)).toEqual([5_000_000, 5_000_000])
      await useFree(account.id)
      await check(account.key)
      await pay(account.key, v1({ value: '1000000' }))
      expect((await run(convert, fields)).map((item) => item.length)).toEqual([0, 1])
      await creditById('team', txHash)
      expect(await row(account.id)).toMatchObject({ plan: 'team', plan_checks: 23_000, prepaid_micros: 5_995_000, credited_micros: 6_000_000 })
      await booksAreEven()
    })

    it('takes the amount off the balance once, however large the balance is and however often the command is cut off', async () => {
      const { account, txHash, fields } = await mistaken(500_000_000)
      for (let i = 0; i < 3; i += 1) await split(convert, fields)[0]!.run()
      expect(await money(account.id)).toEqual([500_000_000, 500_000_000])
      expect((await run(convert, fields)).map((item) => item.length)).toEqual([0, 1])
      expect(await run(convert, fields)).toEqual([[], []])
      await creditById('team', txHash)
      expect(await row(account.id)).toMatchObject({ plan: 'team', plan_checks: 23_000, prepaid_micros: 500_000_000, credited_micros: 500_000_000 })
      await booksAreEven()
    })

    it('stays as it is when the balance is too low, the plan costs something else, or it is no transfer', async () => {
      const { account, txHash, fields } = await mistaken()
      const before = await deposits()
      for (const plan of ['starter', 'company', 'gold']) expect(await run(convert, { ...fields, plan })).toEqual([[], []])
      await pay(account.key, v1({ value: String(PRICE.starter), nonce: `0x${'7a'.repeat(32)}` }))
      const signed = (await deposits()).find((item) => item.payment_id.endsWith('7a'))!
      expect(await run(convert, { payment_id: signed.payment_id, plan: 'starter' })).toEqual([[], []])
      await set(account.id, `prepaid_micros = ${PRICE.team - 5_000}`)
      expect(await run(convert, fields)).toEqual([[], []])
      expect((await deposits()).filter((item) => item !== signed && item.payment_id !== signed.payment_id)).toEqual(before)
      expect(codeOf(await claim(account, { plan: 'team', txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
      // With what is missing deposited first, it works.
      await pay(account.key, v1())
      expect((await run(convert, fields)).map((item) => item.length)).toEqual([1, 1])
    })
  })
})

describe('transfer copy', () => {
  it('keeps the house rules in everything a caller can read', async () => {
    const account = await newAccount()
    const [buyer, other] = [BUYER.address, walletOf('33')]
    const texts: string[] = []
    const say = async (order: Json, options: Parameters<typeof claim>[2] = {}) => { const { body } = await claim(account, order, options); texts.push(body.error ?? body.message ?? '') }
    await say(ONE)
    for (const logs of [[], [moved(buyer, OTHER, 1)], [moved(other.address, WALLET, 1)], [moved(buyer, WALLET, 5)], [moved(buyer, WALLET, 5_000_000)], [moved(buyer, WALLET, PRICE.team)], [moved(buyer, WALLET, 2n ** 60n)], [authorized(buyer)]]) await say({ ...ONE, txHash: mine(logs) })
    await say({ ...ONE, txHash: paid(1_000_000, { status: '0x0' }) })
    await say({ ...ONE, txHash: paid(1_000_000, { confirmations: 2 }) })
    await say({ ...ONE, txHash: `0x${'99'.repeat(32)}` })
    await say({ ...ONE, txHash: paid(1_000_000), signature: `0x${'11'.repeat(65)}` })
    await say({ ...ONE, signature: `0x${'11'.repeat(65)}${'6492'.repeat(16)}` })
    await say({ ...ONE, ...proofBy(BUYER, account.id, { issuedAt: new Date(START - 9 * DAY).toISOString() }) })
    await say({ ...ONE, txHash: paid(1_000_000) }, { env: baseEnv({ BILLING_DB: flaky((sql) => sql.startsWith('INSERT INTO deposits')) }) })
    const used = paid(PRICE.team)
    await claim(account, { plan: 'team', txHash: used })
    await say({ ...ONE, txHash: used })
    await say({ plan: 'starter', txHash: paid(PRICE.starter) })
    await set(account.id, `plan_expires_at = ${START + DAY}`)
    await say({ plan: 'starter', txHash: paid(PRICE.starter) })
    base.chainId = '0x1'
    await say(ONE)
    base.chainId = '0x2105'
    vi.setSystemTime(START + 8 * DAY)
    await say({ ...ONE, txHash: paid(1_000_000) })
    expect(texts).toHaveLength(21)
    for (const text of texts) {
      expect(text).toMatch(/\.$/)
      expect(text).not.toMatch(/[‒-―]| - /)
      expect(text).not.toMatch(/\bblock(?:s|ed|ing)?\b/i)
      expect(text).not.toMatch(/undefined|null|NaN/)
      for (const [address] of text.matchAll(/\S+@\S+/g)) expect(address).toBe('hello@custosprotocol.com')
    }
  })
})
