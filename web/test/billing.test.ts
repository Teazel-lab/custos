import { readFileSync } from 'node:fs'
import { hashTypedData, keccak256, recoverTypedDataAddress, stringToBytes, type Address } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../api/src/billing/config'
import { checkTimes, encode, readPayment } from '../../api/src/billing/x402'
import {
  BASE_CHAIN_ID, BASE_NETWORK, buildAuthorization, checksText, createPayments, decodeHeader, depositMicros, dollars, encodeHeader, fetchPlans, parseAccount,
  parsePlans, pastedKey, PAY_TO, paymentHeader, readTerms, readUsdc, TermsRefused, transferTypedData, txUrl, USDC_BASE, verifyTerms, type Signer,
} from '../src/billing'
import { accountBody, credited, fakeApi, fakeWallet, KEY, payer, paymentOf, plansBody, tampered, terms402, TX, USDC, WALLET, type Json } from './billing-harness'

const NOW = Date.UTC(2026, 11, 28, 12)
const FIVE = { kind: 'deposit', micros: 5_000_000 } as const
const read = (response: Response) => readTerms(response.headers.get('PAYMENT-REQUIRED'), null)

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: NOW }) })
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('constants', () => {
  it('are the confirmed wallet, USDC on Base and Base mainnet, and match the API', () => {
    expect([PAY_TO, USDC_BASE, BASE_NETWORK, BASE_CHAIN_ID]).toEqual([WALLET, USDC, 'eip155:8453', 8453])
    expect([api.PAY_TO, api.USDC_BASE, api.NETWORK_V2]).toEqual([PAY_TO, USDC_BASE, BASE_NETWORK])
    // Literals in this file, not imports, so an API change cannot move them.
    const source = readFileSync(new URL('../src/billing.ts', import.meta.url), 'utf8')
    expect(source).toContain(`export const PAY_TO = '${WALLET}'`)
    expect(source).toContain(`export const USDC_BASE = '${USDC}'`)
  })
})

describe('amounts', () => {
  it('takes what the API takes, and nothing else', () => {
    expect(['1', '5', '2.50', ' 25 ', '1000000', '1.000001'].map(depositMicros)).toEqual([1_000_000, 5_000_000, 2_500_000, 25_000_000, 1_000_000_000_000, 1_000_001])
    for (const bad of ['', '$5', '-1', '1e3', '1.', '.5', '1,000', '1.0000001', 'five']) expect(() => depositMicros(bad), bad).toThrow('Enter a dollar amount')
    for (const low of ['0', '0.99', '0.999999']) expect(() => depositMicros(low)).toThrow('The minimum deposit is $1.')
    expect(() => depositMicros('1000001')).toThrow('The largest deposit is $1,000,000.')
  })

  it('shows the number of checks at $0.005', () => {
    expect(checksText(1_000_000)).toBe('$1 buys 200 checks at $0.005 per check.')
    expect(checksText(25_000_000)).toBe('$25 buys 5,000 checks at $0.005 per check.')
    expect(dollars(2_500_000)).toBe('$2.50')
  })
})

describe('payment terms', () => {
  it('reads the version 2 terms of the real 402', () => {
    expect(verifyTerms(read(terms402(5_000_000)), 5_000_000)).toEqual({
      scheme: 'exact', network: 'eip155:8453', asset: USDC, payTo: WALLET, amount: '5000000', maxTimeoutSeconds: 120, extra: { name: 'USD Coin', version: '2' },
    })
  })

  it('falls back to a version 2 body only, never to the version 1 body', async () => {
    const response = terms402(1_000_000)
    const v2 = decodeHeader(response.headers.get('PAYMENT-REQUIRED')!)
    expect(readTerms(null, v2)).toEqual(v2)
    const v1 = await response.json()
    expect(() => readTerms(null, v1)).toThrow(TermsRefused)
    // A header that cannot be read is not replaced by the body.
    for (const bad of ['', '%%%', 'bm90IGpzb24=', encodeHeader([]), encodeHeader({ x402Version: 1 })]) expect(() => readTerms(bad, v2), bad).toThrow(TermsRefused)
  })

  it('reads base64url and text that is not ASCII, and still compares what is inside', () => {
    const urlSafe = (value: unknown) => encodeHeader(value).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
    const terms: Json = { ...read(terms402(1_000_000)), error: 'é漢字>>>???ÿÿ' }
    expect(urlSafe(terms)).toMatch(/[-_]/)
    for (const header of [encodeHeader(terms), urlSafe(terms)]) expect(readTerms(header, null)).toEqual(terms)
    expect(verifyTerms(readTerms(urlSafe(terms), null), 1_000_000).payTo).toBe(WALLET)
    const [offer] = terms.accepts as Json[]
    const redirected = { ...terms, accepts: [{ ...offer, payTo: '0x2222222222222222222222222222222222222222' }] }
    expect(() => verifyTerms(readTerms(urlSafe(redirected), null), 1_000_000)).toThrow(TermsRefused)
  })

  it('ignores the case of an address, and signs for the constant', () => {
    const terms = read(tampered(1_000_000, { payTo: WALLET.toLowerCase(), asset: USDC.toUpperCase().replace('0X', '0x') }))
    expect(verifyTerms(terms, 1_000_000)).toMatchObject({ payTo: WALLET, asset: USDC })
  })

  it('uses the USDC domain when the terms name none', () => {
    expect(verifyTerms(read(tampered(1_000_000, { extra: undefined })), 1_000_000).extra).toEqual({ name: 'USD Coin', version: '2' })
  })

  const other = '0x2222222222222222222222222222222222222222'
  const REFUSED: [string, Json, RegExp][] = [
    ['another recipient', { payTo: other }, /recipient/],
    ['a recipient with one digit changed', { payTo: `${WALLET.slice(0, -1)}4` }, /recipient/],
    ['no recipient', { payTo: undefined }, /recipient/],
    ['another token', { asset: other }, /token/],
    ['Ethereum', { network: 'eip155:1' }, /network/],
    ['Base Sepolia', { network: 'eip155:84532' }, /network/],
    ['the version 1 name of Base', { network: 'base' }, /network/],
    ['one unit more', { amount: '1000001' }, /exactly \$1\./],
    ['one unit less', { amount: '999999' }, /exactly \$1\./],
    ['a number for an amount', { amount: 1_000_000 }, /exactly \$1\./],
    ['another spelling of the amount', { amount: '01000000' }, /exactly \$1\./],
    ['another scheme', { scheme: 'upto' }, /scheme/],
    ['another signing domain', { extra: { name: 'Other Coin', version: '2' } }, /signing domain/],
    ['another domain version', { extra: { name: 'USD Coin', version: '1' } }, /signing domain/],
    ['no time limit', { maxTimeoutSeconds: undefined }, /time limit/],
    ['a time limit of zero', { maxTimeoutSeconds: 0 }, /time limit/],
  ]
  it.each(REFUSED)('refuses %s', (_name, change, message) => {
    const run = () => verifyTerms(read(tampered(1_000_000, change)), 1_000_000)
    expect(run).toThrow(TermsRefused)
    expect(run).toThrow(message)
    expect(run).toThrow('Nothing was signed.')
  })

  it.each(REFUSED)('never opens the wallet for a signature over %s', async (_name, change) => {
    const { wallet, payments, server } = setup({ 'POST /v1/deposit': () => tampered(1_000_000, change) })
    await expect(payments.pay({ kind: 'deposit', micros: 1_000_000 }, KEY)).rejects.toThrow(TermsRefused)
    expect(wallet.methods).not.toContain('eth_signTypedData_v4')
    expect(server.paid()).toEqual([])
    expect([payments.busy(), payments.pending()]).toEqual([false, null])
  })

  it('refuses no offer and more than one', () => {
    const [offer] = read(terms402(1_000_000)).accepts as Json[]
    for (const accepts of [undefined, [], [offer, offer], [{ ...offer, payTo: other }, offer]]) {
      expect(() => verifyTerms({ x402Version: 2, accepts }, 1_000_000)).toThrow(TermsRefused)
    }
  })
})

describe('what is signed', () => {
  const requirement = verifyTerms(read(terms402(5_000_000)), 5_000_000)

  it('is an EIP-3009 TransferWithAuthorization for USDC on Base', () => {
    const message = buildAuthorization(payer.address, requirement)
    const now = NOW / 1000
    expect(message).toMatchObject({ from: payer.address, to: WALLET, value: '5000000', validAfter: String(now - 600), validBefore: String(now + 120) })
    const typed = transferTypedData(message)
    expect(typed.domain).toEqual({ name: 'USD Coin', version: '2', chainId: 8453, verifyingContract: USDC })
    expect(typed.primaryType).toBe('TransferWithAuthorization')
    // The type hash that is a constant in the USDC contract.
    const fields = typed.types.TransferWithAuthorization.map(({ name, type }) => `${type} ${name}`).join(',')
    expect(keccak256(stringToBytes(`TransferWithAuthorization(${fields})`))).toBe('0x7c7c6cdb67a18743f49ec6fa9b35f50d52ed05cbed4cc592e13b44501c1a2267')
    // Wallets get JSON text. It must survive that.
    expect(hashTypedData(JSON.parse(JSON.stringify(typed)))).toBe(hashTypedData(typed as never))
  })

  it('has a new random nonce each time, and never a long life', () => {
    const nonces = Array.from({ length: 50 }, () => buildAuthorization(payer.address, requirement).nonce)
    expect(new Set(nonces).size).toBe(50)
    for (const nonce of nonces) expect(nonce).toMatch(/^0x[0-9a-f]{64}$/)
    expect(buildAuthorization(payer.address, { ...requirement, maxTimeoutSeconds: 1e9 }).validBefore).toBe(String(NOW / 1000 + 300))
  })

  it('makes a PAYMENT-SIGNATURE that the API reads', async () => {
    const message = buildAuthorization(payer.address, requirement)
    const typed = transferTypedData(message)
    const signature = await fakeWallet().provider.request({ method: 'eth_signTypedData_v4', params: [payer.address, JSON.stringify(typed)] }) as `0x${string}`
    expect(await recoverTypedDataAddress({ ...typed, signature } as never)).toBe(payer.address)
    const header = paymentHeader(requirement, message, signature, { url: 'https://api.custosprotocol.com/v1/deposit' })
    expect(decodeHeader(header)).toEqual({
      x402Version: 2, resource: { url: 'https://api.custosprotocol.com/v1/deposit' }, accepted: requirement, payload: { signature, authorization: message },
    })
    const payment = readPayment(new Request('https://custos.test/', { headers: { 'PAYMENT-SIGNATURE': header } }))!
    expect(payment).toMatchObject({ version: 2, signature, amount: 5_000_000, payer: payer.address.toLowerCase(), authorization: { nonce: message.nonce } })
    expect(() => checkTimes(payment, NOW)).not.toThrow()
  })
})

/** A payment flow over the fake API and a wallet that really signs. */
function setup(routes: Parameters<typeof fakeApi>[0], accepted = () => true) {
  const wallet = fakeWallet()
  const server = fakeApi({ 'POST /v1/deposit': () => terms402(5_000_000), 'PAID /v1/deposit': () => credited(), ...routes })
  vi.stubGlobal('fetch', server.fetch)
  const signer: Signer = {
    prepare: vi.fn(async () => payer.address as Address),
    sign: (account, typed) => wallet.provider.request({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typed)] }) as Promise<string>,
  }
  return { wallet, server, signer, payments: createPayments(signer, accepted) }
}

describe('a payment', () => {
  it('asks for terms, signs once, and sends the same request with the payment', async () => {
    const { wallet, server, payments } = setup({})
    const steps: string[] = []
    const outcome = await payments.pay(FIVE, KEY, (step) => steps.push(step))
    expect(outcome).toEqual({ state: 'paid', order: FIVE, checks: 200, txHash: TX })
    expect(steps).toEqual(['wallet', 'terms', 'sign', 'settle'])
    expect(server.sent.map(({ method, path, body }) => [method, path, body])).toEqual([['POST', '/v1/deposit', { amountUsd: '5.00' }], ['POST', '/v1/deposit', { amountUsd: '5.00' }]])
    for (const { headers } of server.sent) {
      expect(headers.get('authorization')).toBe(`Bearer ${KEY}`)
      expect(headers.get('content-type')).toBe('application/json')
    }
    expect(wallet.signed).toHaveLength(1)
    expect(paymentOf(server.paid()[0]!).payload.authorization).toEqual(wallet.signed[0]!.message)
    expect(payments.pending()).toBeNull()
  })

  it('pays the exact price of a plan', async () => {
    const team = parsePlans(plansBody).find((plan) => plan.id === 'team')!
    const { server, wallet, payments } = setup({
      'POST /v1/subscribe': () => terms402(109_000_000),
      'PAID /v1/subscribe': () => Response.json({ status: 'activated', plan: 'team', checks: 23_000, transaction: TX }),
    })
    expect(await payments.pay({ kind: 'plan', plan: team }, KEY)).toMatchObject({ state: 'paid', checks: 23_000, txHash: TX })
    expect(server.sent.map(({ body }) => body)).toEqual([{ plan: 'team' }, { plan: 'team' }])
    expect(wallet.signed[0]!.message.value).toBe('109000000')
    // Terms with the price of another plan are refused.
    server.routes['POST /v1/subscribe'] = () => terms402(229_000_000)
    await expect(payments.pay({ kind: 'plan', plan: team }, KEY)).rejects.toThrow('exactly $109')
    expect(wallet.signed).toHaveLength(1)
  })

  it('takes the transaction from the receipt header when the body has none', async () => {
    const receipt = encode({ success: true, transaction: TX })
    for (const [header, hash] of [[receipt, TX], ['%%%', null], [encode({ transaction: 'javascript:alert(1)' }), null]] as const) {
      const { payments } = setup({ 'PAID /v1/deposit': () => Response.json({ status: 'credited', checks: 1 }, { headers: { 'PAYMENT-RESPONSE': header } }) })
      expect(await payments.pay(FIVE, KEY)).toMatchObject({ state: 'paid', txHash: hash })
    }
    expect(txUrl(TX)).toBe(`https://basescan.org/tx/${TX}`)
  })

  it('does nothing before the terms of use are accepted', async () => {
    const { payments, server, signer } = setup({}, () => false)
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('Accept the Terms of Use')
    expect(server.sent).toEqual([])
    expect(signer.prepare).not.toHaveBeenCalled()
  })

  it('starts only one of two clicks', async () => {
    const { payments, wallet, server } = setup({})
    const first = payments.pay(FIVE, KEY)
    expect(payments.busy()).toBe(true)
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('already in progress')
    await expect(payments.resend()).rejects.toThrow('already in progress')
    expect(await first).toMatchObject({ state: 'paid' })
    expect(wallet.signed).toHaveLength(1)
    expect(server.paid()).toHaveLength(1)
    expect(payments.busy()).toBe(false)
  })

  it('is free again after a closed wallet prompt, with nothing sent', async () => {
    const { payments, wallet, server } = setup({})
    wallet.onSign = async () => { throw Object.assign(new Error('rejected'), { code: 4001 }) }
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('rejected')
    expect([payments.busy(), payments.pending(), server.paid().length]).toEqual([false, null, 0])
  })

  it('does not send a signature that came back too late', async () => {
    const { payments, wallet, server } = setup({})
    wallet.onSign = async () => { vi.setSystemTime(NOW + 115_000) }
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('It was not sent, and nothing was charged.')
    expect(server.paid()).toEqual([])
    expect(payments.pending()).toBeNull()
  })

  it('does not ask for a signature while an earlier payment is open', async () => {
    const openDeposit = { depositId: 'base:0x1:0x2', message: 'An earlier deposit of $5.00 is still being confirmed.' }
    const { payments, wallet } = setup({ 'POST /v1/deposit': () => Response.json({ error: openDeposit.message, code: 'deposit_unconfirmed', openDeposit }, { status: 409 }) })
    expect(await payments.pay(FIVE, KEY)).toMatchObject({ state: 'open', openDeposit })
    expect(wallet.signed).toEqual([])
  })

  it('shows a refusal of the API that has no terms, without a signature', async () => {
    const { payments, wallet } = setup({ 'POST /v1/deposit': () => Response.json({ error: 'Rate limit exceeded.' }, { status: 429 }) })
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('Rate limit exceeded.')
    expect(wallet.signed).toEqual([])
  })
})

describe('a payment without a clear answer', () => {
  const json = (status: number, body: Json) => () => Response.json(body, { status })
  it.each([
    ['a lost connection', () => { throw new TypeError('Failed to fetch') }],
    ['an unclear settlement', json(502, { error: 'The settlement result is unclear.', code: 'settlement_unresolved', depositId: 'x' })],
    ['a copy that is being processed', json(409, { error: 'Already being processed.', code: 'deposit_in_progress' })],
    ['a facilitator that is down', json(502, { error: 'Could not be verified.', code: 'facilitator_unavailable' })],
    ['a billing outage', json(503, { error: 'Billing is not available.', code: 'billing_unavailable' })],
    ['a rate limit', json(429, { error: 'Rate limit exceeded.' })],
    ['a gateway error page', () => new Response('<html>', { status: 502 })],
    ['a success this page cannot read', json(200, {})],
  ])('keeps the signature after %s and sends that one again', async (_name, answer) => {
    const { payments, wallet, server } = setup({ 'PAID /v1/deposit': answer })
    const outcome = await payments.pay(FIVE, KEY)
    expect(outcome.state).toBe('pending')
    expect((outcome as { message: string }).message).toContain('Do not sign a new payment.')
    expect(payments.pending()).toEqual({ order: FIVE })
    await expect(payments.pay(FIVE, KEY)).rejects.toThrow('not confirmed yet')
    server.routes['PAID /v1/deposit'] = () => credited({ status: 'already_credited' })
    expect(await payments.resend()).toMatchObject({ state: 'paid', txHash: TX })
    const [first, second] = server.paid()
    expect(second!.headers.get('PAYMENT-SIGNATURE')).toBe(first!.headers.get('PAYMENT-SIGNATURE'))
    expect(second!.body).toEqual(first!.body)
    expect(wallet.signed).toHaveLength(1)
    expect(payments.pending()).toBeNull()
  })

  it('knows its own payment in openDeposit by the id the API gives it', async () => {
    const { payments, server } = setup({})
    server.routes['PAID /v1/deposit'] = (sent) => {
      const { id } = readPayment(new Request('https://custos.test/', { headers: sent.headers }))!
      return Response.json({ error: 'Still being confirmed.', code: 'deposit_unconfirmed', openDeposit: { depositId: id, message: 'm' } }, { status: 409 })
    }
    expect((await payments.pay(FIVE, KEY)).state).toBe('pending')
    server.routes['PAID /v1/deposit'] = json(409, { error: 'Another one.', code: 'deposit_unconfirmed', openDeposit: { depositId: 'base:0xother:0x1', message: 'm' } })
    expect((await payments.resend()).state).toBe('open')
    expect(payments.pending()).toBeNull()
  })

  it('ends with a clear no, after which a new payment may be signed', async () => {
    for (const [status, code] of [[402, undefined], [409, 'plan_change_not_allowed'], [409, 'payment_already_used']] as const) {
      const { payments, server } = setup({ 'PAID /v1/deposit': json(status, { error: 'Refused.', code }) })
      expect(await payments.pay(FIVE, KEY)).toMatchObject({ state: 'refused' })
      expect(payments.pending()).toBeNull()
      server.routes['PAID /v1/deposit'] = () => credited()
      expect(await payments.pay(FIVE, KEY)).toMatchObject({ state: 'paid' })
    }
  })

  it('has nothing to send again when nothing is pending', async () => {
    await expect(setup({}).payments.resend()).rejects.toThrow('There is no payment to check.')
  })
})

describe('API answers', () => {
  it('reads the live plans, and refuses a price that is named in two ways', async () => {
    vi.stubGlobal('fetch', fakeApi({ 'GET /v1/plans': () => Response.json(plansBody) }).fetch)
    const plans = await fetchPlans()
    expect(plans.map(({ id, priceMicros, checks, maxKeys }) => [id, dollars(priceMicros), checks, maxKeys])).toEqual([
      ['starter', '$29', 6_000, 1], ['team', '$109', 23_000, 10], ['company', '$229', 47_000, 50],
    ])
    expect(() => parsePlans({ plans: [{ ...plansBody.plans[0], amountAtomic: '290000000' }] })).toThrow()
    expect(() => parsePlans({ plans: [] })).toThrow()
  })

  it('tells a primary key from an extra one, and never hides an open payment', () => {
    expect(parseAccount(accountBody())).toMatchObject({ primary: true, freeRemaining: 20, prepaidChecks: 400, plan: null, openDeposit: null })
    expect(parseAccount(accountBody({ apiKeys: undefined })).primary).toBe(false)
    expect(parseAccount(accountBody({ openDeposit: {} })).openDeposit).not.toBeNull()
    expect(() => parseAccount({})).toThrow()
  })

  it('does not take a wallet key or a seed phrase for an API key', () => {
    expect(pastedKey(` ${KEY} `)).toBe(KEY)
    expect(pastedKey(`Bearer ${KEY}`)).toBe(KEY)
    for (const bad of ['', `0x${'1'.repeat(64)}`, 'test '.repeat(11) + 'junk', KEY.slice(0, -1), 'custos_x']) expect(() => pastedKey(bad), bad).toThrow()
  })

  it('reads USDC with balanceOf on the Base contract', async () => {
    const wallet = fakeWallet({ usdc: 12_500_000n })
    expect(await readUsdc(wallet.provider, payer.address)).toBe(12_500_000n)
    expect(wallet.calls).toEqual([{ to: USDC, data: `0x70a08231${payer.address.slice(2).toLowerCase().padStart(64, '0')}` }])
  })
})
