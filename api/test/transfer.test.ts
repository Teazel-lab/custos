import { describe, expect, it, vi } from 'vitest'
import { findPlan, TRANSFER_CONFIRMATIONS, type PlanId } from '../src/billing/config'
import { proofMessage } from '../src/billing/proof'
import type { Account, BillingDb, Deposit } from '../src/billing/store'
import { analyzeSignature } from '../src/signature/check'
import { parseSignatureRequest } from '../src/signature/parse'
import { authorized, base, BASE_RPC, baseEnv, BUYER, claim, mine, moved, paid, proofBy, STRANGER, USDC, walletOf } from './base-harness'
import {
  balance, check, DAY, db, deposits, down, emptyDb, facilitator, flaky, interrupted, migrate, MIGRATIONS, newAccount, off, OTHER, pay, paths, row, send, set, START, useFree, v1, WALLET,
  type Json, type Sent,
} from './billing-harness'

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

  it('renews, changes and refuses plans by the same rules, whatever plan the account has', async () => {
    let refusals = 0
    for (const current of ['starter', 'team', 'company'] as const) {
      for (const left of [-1, 5, 80]) {
        for (const plan of ['starter', 'team', 'company'] as const) {
          const [signed, sent] = [await newAccount(), await newAccount()]
          for (const { id } of [signed, sent]) await set(id, `plan = '${current}', plan_checks = 7, plan_expires_at = ${START + left * DAY}`)
          const [like, answer] = [await x402(signed.key, plan, PRICE[plan]), await claim(sent, { plan, txHash: paid(PRICE[plan]) })]
          expect(codeOf(answer), `${current} ${left} ${plan}`).toEqual(codeOf(like))
          expect(rest(await row(sent.id)), `${current} ${left} ${plan}`).toEqual(rest(await row(signed.id)))
          refusals += answer.status === 409 ? 1 : 0
        }
      }
    }
    expect(refusals).toBe(9)
    expect((await deposits()).filter((item) => item.method === 'transfer')).toHaveLength(27 - refusals)
  })

  it('leaves a transfer free when its plan cannot start, so that it can still buy prepaid checks', async () => {
    const account = await newAccount()
    await claim(account, { plan: 'team', txHash: paid(PRICE.team) })
    const txHash = paid(PRICE.starter)
    const refused = await claim(account, { plan: 'starter', txHash })
    expect(codeOf(refused)).toEqual({ status: 409, code: 'plan_change_not_allowed' })
    expect(refused.body).toMatchObject({ currentPlan: 'team', availableFrom: new Date(START + 30 * DAY).toISOString() })
    expect(refused.body.error).toContain('The transfer is not lost: claim it as a deposit of exactly $29.00')
    expect((await deposits()).map((item) => item.plan)).toEqual(['team'])
    expect((await claim(account, { amountUsd: '29', txHash })).body).toMatchObject({ status: 'credited', checks: 5_800, balance: { plan: { id: 'team' } } })
    expect(codeOf(await claim(account, { plan: 'starter', txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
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
    ['one unit too much', () => paid(1_000_001), 'transfer_mismatch', /claim it as a deposit of exactly \$1\.000001/],
    ['far too much', () => mine([moved(buyer, WALLET, 2n ** 255n)]), 'transfer_mismatch', /sent more than \$1,000,000,000/],
    ['two halves', () => mine([moved(buyer, WALLET, 500_000), moved(buyer, WALLET, 500_000)]), 'transfer_mismatch', /needs exactly \$1\.00/],
    ['another token with the same event', () => mine([moved(buyer, WALLET, one, OTHER)]), 'transfer_mismatch', /no USDC transfer to the Custos wallet/],
    ['another sender', () => mine([moved(STRANGER.address, WALLET, one)]), 'transfer_mismatch', /sent by another wallet than/],
    ['a transfer of the buyer to somebody else, next to a payment of somebody else', () => mine([moved(buyer, OTHER, one), moved(STRANGER.address, WALLET, one)]), 'transfer_mismatch', /sent by another wallet than/],
    ['no event', () => mine([]), 'transfer_mismatch', /no USDC transfer/],
    ['an event with the amount as a fourth topic', () => mine([{ ...moved(buyer, WALLET, one), topics: [...moved(buyer, WALLET, one).topics, `0x${'0'.repeat(59)}f4240`], data: '0x' }]), 'transfer_mismatch', /no USDC transfer/],
    ['an event that a reorganization removed', () => mine([{ ...moved(buyer, WALLET, one), removed: true }]), 'transfer_mismatch', /no USDC transfer/],
    ['a failed transaction', () => paid(one, { status: '0x0' }), 'transfer_failed', /failed on Base, so no USDC moved/],
    ['an x402 payment', () => mine([authorized(buyer), moved(buyer, WALLET, one)]), 'signed_payment', /signed x402 payment, not a normal transfer/],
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
  it('is pending without a credit until it has 10 confirmations', async () => {
    expect(TRANSFER_CONFIRMATIONS).toBe(10)
    const account = await newAccount()
    const txHash = paid(1_000_000, { confirmations: 1 })
    for (const confirmations of [1, 5, 9]) {
      base.head += confirmations - (base.head - Number(base.receipts.get(txHash)!.blockNumber) + 1)
      const { status, body } = await claim(account, { ...ONE, txHash })
      expect(status).toBe(202)
      expect(body).toEqual({ status: 'pending', code: 'transfer_pending', transaction: txHash, confirmations, confirmationsNeeded: 10, message: expect.stringContaining('Do not send another transfer') })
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
    base.head -= 50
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
      expect(codeOf(await claim(account, { ...order, txHash }))).toEqual({ status: 409, code: 'payment_already_used' })
    }
    expect([await row(a.id), await row(b.id), await deposits()]).toEqual(before)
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
    const terms = { payTo: WALLET, asset: USDC, network: 'eip155:8453', confirmationsNeeded: 10 }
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
    expect(MIGRATIONS).toEqual(['0001_billing.sql', '0002_subscriptions.sql', '0003_oauth_and_email_auth.sql', '0004_direct_transfers.sql'])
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

describe('transfer copy', () => {
  it('keeps the house rules in everything a caller can read', async () => {
    const account = await newAccount()
    const [buyer, other] = [BUYER.address, walletOf('33')]
    const texts: string[] = []
    const say = async (order: Json, options: Parameters<typeof claim>[2] = {}) => { const { body } = await claim(account, order, options); texts.push(body.error ?? body.message ?? '') }
    await say(ONE)
    for (const logs of [[], [moved(buyer, OTHER, 1)], [moved(other.address, WALLET, 1)], [moved(buyer, WALLET, 5)], [moved(buyer, WALLET, 5_000_000)], [authorized(buyer)]]) await say({ ...ONE, txHash: mine(logs) })
    await say({ ...ONE, txHash: paid(1_000_000, { status: '0x0' }) })
    await say({ ...ONE, txHash: paid(1_000_000, { confirmations: 2 }) })
    await say({ ...ONE, txHash: `0x${'99'.repeat(32)}` })
    await say({ ...ONE, txHash: paid(1_000_000), signature: `0x${'11'.repeat(65)}` })
    await say({ ...ONE, signature: `0x${'11'.repeat(65)}${'6492'.repeat(16)}` })
    await say({ ...ONE, ...proofBy(BUYER, account.id, { issuedAt: new Date(START - 9 * DAY).toISOString() }) })
    await say({ ...ONE, txHash: paid(1_000_000) }, { env: baseEnv({ BILLING_DB: flaky((sql) => sql.startsWith('INSERT INTO deposits')) }) })
    await claim(account, { plan: 'team', txHash: paid(PRICE.team) })
    await say({ plan: 'starter', txHash: paid(PRICE.starter) })
    base.chainId = '0x1'
    await say(ONE)
    base.chainId = '0x2105'
    vi.setSystemTime(START + 8 * DAY)
    await say({ ...ONE, txHash: paid(1_000_000) })
    expect(texts).toHaveLength(17)
    for (const text of texts) {
      expect(text).toMatch(/\.$/)
      expect(text).not.toMatch(/[‒-―]| - /)
      expect(text).not.toMatch(/\bblock(?:s|ed|ing)?\b/i)
      expect(text).not.toMatch(/undefined|null|NaN/)
      for (const [address] of text.matchAll(/\S+@\S+/g)) expect(address).toBe('hello@custosprotocol.com')
    }
  })
})
