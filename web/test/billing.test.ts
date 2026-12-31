import { readFileSync } from 'node:fs'
import { decodeFunctionData, erc20Abi, hashTypedData, keccak256, recoverMessageAddress, recoverTypedDataAddress, stringToBytes, type Address } from 'viem'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import * as api from '../../api/src/billing/config'
import { checkTimes, encode, readPayment } from '../../api/src/billing/x402'
import {
  BASE_CHAIN_ID, BASE_NETWORK, buildAuthorization, checksText, createPayments, decodeHeader, depositMicros, dollars, encodeHeader, fetchPlans, parseAccount,
  parsePlans, pastedKey, pastedTransaction, PAY_TO, paymentHeader, prepaidQuestion, readTerms, readUsdc, TermsRefused, transferData, transferTypedData, txUrl, USDC_BASE, verifyTerms, type Progress, type Signer,
} from '../src/billing'
import { TERMS } from '../src/legal'
import { sendTransaction, signPersonalMessage } from '../src/wallet'
import {
  accountBody, credited, fakeApi, fakeWallet, KEY, notVerified, payer, paymentOf, plansBody, ready, realTransferApi, tampered, terms402, transferLog, TX, USDC, waiting, WALLET, type Json,
} from './billing-harness'

const NOW = Date.UTC(2026, 11, 28, 12)
const FIVE = { kind: 'deposit', micros: 5_000_000 } as const
const PLANS = parsePlans(plansBody)
const TEAM = { kind: 'plan', plan: PLANS.find((plan) => plan.id === 'team')! } as const
const read = (response: Response) => readTerms(response.headers.get('PAYMENT-REQUIRED'), null)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: NOW })
  vi.stubGlobal('location', { host: 'custosprotocol.com' })
})
afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('constants', () => {
  it('are the confirmed wallet, USDC on Base and Base mainnet, and match the API', () => {
    expect([PAY_TO, USDC_BASE, BASE_NETWORK, BASE_CHAIN_ID]).toEqual([WALLET, USDC, 'eip155:8453', 8453])
    expect([api.PAY_TO, api.USDC_BASE, api.NETWORK_V2]).toEqual([PAY_TO, USDC_BASE, BASE_NETWORK])
    // The claim form, the Terms and the README name both numbers.
    expect([api.TRANSFER_CONFIRMATIONS, api.TRANSFER_MAX_AGE_MS / 86_400_000]).toEqual([100, 7])
    expect(TERMS.flatMap(({ blocks }) => blocks.flat()).join(' ')).toContain('only when the wallet that sent it claims it there within 7 days')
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
  const server = fakeApi({
    'POST /v1/deposit': () => terms402(5_000_000),
    'PAID /v1/deposit': () => credited(),
    // Without a hash the question before the transfer, with one the claim after it.
    'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? credited() : ready(5_000_000)),
    ...routes,
  })
  vi.stubGlobal('fetch', server.fetch)
  const signer: Signer = {
    prepare: vi.fn(async () => payer.address as Address),
    sign: (account, typed) => wallet.provider.request({ method: 'eth_signTypedData_v4', params: [account, JSON.stringify(typed)] }) as Promise<string>,
    prove: (account, message) => signPersonalMessage(wallet.provider, account, message, true),
    send: (account, data) => sendTransaction(wallet.provider, account, USDC, data, 8453),
  }
  const waits: number[] = []
  return { wallet, server, signer, waits, payments: createPayments(signer, accepted, async (ms) => void waits.push(ms)) }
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

const ACCOUNT = `acct_${'a'.repeat(24)}`
const answer = (status: number, body: Json) => () => Response.json(body, { status })
/** The requests about transfers: before one is sent, and after. */
const asked = (server: ReturnType<typeof fakeApi>) => {
  const all = server.sent.filter(({ path }) => path.endsWith('/transfer'))
  return { before: all.filter(({ body }) => body.txHash === undefined), after: all.filter(({ body }) => body.txHash !== undefined) }
}

describe('a payment by transfer', () => {
  it('proves the wallet, asks the API, sends exactly one USDC transfer, and claims it', async () => {
    const { wallet, server, signer, payments, waits } = setup({})
    const steps: string[] = []
    expect(await payments.transfer(FIVE, KEY, ACCOUNT, (step) => steps.push(step))).toEqual({ state: 'paid', order: FIVE, checks: 200, txHash: TX })
    expect(steps).toEqual(['wallet', 'prove', 'ready', 'send', 'confirm'])
    expect(signer.prepare).toHaveBeenCalledWith(5_000_000)

    // A normal ERC-20 transfer to the USDC contract, on Base and with no ETH in it.
    expect(wallet.sent).toEqual([{ from: payer.address, to: USDC, value: '0x0', chainId: '0x2105', data: transferData(5_000_000) }])
    expect(decodeFunctionData({ abi: erc20Abi, data: wallet.sent[0]!.data })).toEqual({ functionName: 'transfer', args: [WALLET, 5_000_000n] })
    expect(wallet.sent[0]!.data).toHaveLength(2 + 8 + 128)
    // No EIP-712 signature, which USDC refuses from many smart wallets and which MetaMask warns about.
    expect(wallet.signed).toEqual([])
    expect(server.paid()).toEqual([])

    const { before, after } = asked(server)
    expect([before.length, after.length]).toEqual([1, 1])
    const { nonce, issuedAt, signature } = before[0]!.body
    expect(before[0]!.body).toEqual({ amountUsd: '5.00', from: payer.address, nonce, issuedAt: new Date(NOW).toISOString(), signature })
    expect(after[0]!.body).toEqual({ ...before[0]!.body, txHash: TX })
    for (const { headers, path } of [...before, ...after]) expect([path, headers.get('authorization')]).toEqual(['/v1/deposit/transfer', `Bearer ${KEY}`])
    expect(nonce).toMatch(/^[0-9a-f]{32}$/)
    expect(await recoverMessageAddress({ message: wallet.messages[0]!, signature })).toBe(payer.address)
    for (const line of [`custosprotocol.com wants you to sign in with your Ethereum account:\n${payer.address}`, `Nonce: ${nonce}\nIssued At: ${issuedAt}\nRequest ID: ${'a'.repeat(24)}`]) expect(wallet.messages[0]).toContain(line)
    expect(waits).toEqual([15_000])
    expect([payments.busy(), payments.pending()]).toEqual([false, null])
  })

  it('pays the exact price of a plan', async () => {
    const team = parsePlans(plansBody).find((plan) => plan.id === 'team')!
    const { wallet, server, payments } = setup({
      'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? Response.json({ status: 'activated', plan: 'team', checks: 23_000, transaction: TX }) : ready(109_000_000)),
    })
    expect(await payments.transfer({ kind: 'plan', plan: team }, KEY, ACCOUNT)).toMatchObject({ state: 'paid', checks: 23_000, txHash: TX })
    expect(wallet.sent[0]!.data).toBe(transferData(109_000_000))
    expect(asked(server).after[0]!.body).toMatchObject({ plan: 'team', txHash: TX })
  })

  it('makes a proof and a transaction that the real API takes', async () => {
    const { wallet, server, payments } = setup({})
    const real = realTransferApi(server.fetch as typeof fetch, () => (wallet.sent[0] ? [transferLog(wallet.sent[0])] : null))
    server.routes['POST /v1/deposit/transfer'] = real.handle
    vi.stubGlobal('fetch', real.fetch)
    expect(await payments.transfer(FIVE, KEY, ACCOUNT)).toEqual({ state: 'paid', order: FIVE, checks: 1_000, txHash: TX })
    expect(asked(server).before).toHaveLength(1)
  })

  it('asks again while Base confirms it, and says how far it is', async () => {
    const answers = [() => waiting(0, 'transfer_not_found'), () => waiting(40), answer(502, { error: 'Base could not be read.', code: 'base_unavailable' }), answer(429, { error: 'Rate limit exceeded.' }), () => { throw new TypeError('offline') }, () => waiting(99), () => credited()]
    const { wallet, server, payments, waits } = setup({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? answers.shift()!() : ready(5_000_000)) })
    const seen: (Progress | undefined)[] = []
    expect(await payments.transfer(FIVE, KEY, ACCOUNT, (step, progress) => { if (step === 'confirm') seen.push(progress) })).toMatchObject({ state: 'paid' })
    expect(seen).toEqual([0, 0, 40, 99].map((confirmations) => ({ txHash: TX, confirmations, needed: 100 })))
    expect(waits).toEqual([15_000, ...Array<number>(6).fill(7_000)])
    // Always the same claim, and only one transaction.
    expect(new Set(asked(server).after.map(({ body }) => JSON.stringify(body))).size).toBe(1)
    expect(wallet.sent).toHaveLength(1)
    // 10 payment requests a minute is what the API takes from one address.
    let time = 0
    const times = waits.map((ms) => (time += ms))
    expect(times.filter((at) => at < 60_000).length + 1).toBeLessThanOrEqual(9)
  })

  const other = '0x2222222222222222222222222222222222222222'
  it.each<[string, Json, RegExp]>([
    ['another recipient', { payTo: other }, /recipient/], ['another token', { asset: other }, /token/], ['another network', { network: 'eip155:1' }, /network/],
    ['another amount', { amountAtomic: '5000001' }, /exactly \$5\./], ['a number for an amount', { amountAtomic: 5_000_000 }, /exactly \$5\./], ['no terms', { payTo: undefined }, /recipient/],
  ])('asks the wallet for no payment when the API names %s', async (_name, change, message) => {
    const { wallet, payments } = setup({ 'POST /v1/deposit/transfer': () => ready(5_000_000, change) })
    const run = payments.transfer(FIVE, KEY, ACCOUNT)
    await expect(run).rejects.toThrow(TermsRefused)
    await expect(run).rejects.toThrow(message)
    await expect(run).rejects.toThrow('Nothing was paid.')
    expect(wallet.methods).not.toContain('eth_sendTransaction')
    expect([payments.busy(), payments.pending()]).toEqual([false, null])
  })

  it.each<[string, () => Response, string | RegExp]>([
    ['the proof is not accepted', answer(403, { error: 'The signed message does not prove it.', code: 'wallet_proof_invalid' }), 'does not prove it'],
    ['the plan cannot start', answer(409, { error: 'The team plan is active.', code: 'plan_change_not_allowed' }), 'The team plan is active.'],
    ['Base cannot be read', answer(502, { error: 'Base could not be read right now.', code: 'base_unavailable' }), 'Base could not be read'],
    ['the API does not know the route yet', answer(404, { error: 'Not found.' }), 'does not take USDC transfers right now. Nothing was charged.'],
    ['the connection fails', () => { throw new TypeError('offline') }, 'could not be reached'],
    ['the answer makes no sense', answer(200, { status: 'credited' }), 'does not understand'],
  ])('asks the wallet for no payment when %s', async (_name, reply, message) => {
    const { wallet, payments } = setup({ 'POST /v1/deposit/transfer': reply })
    await expect(payments.transfer(FIVE, KEY, ACCOUNT)).rejects.toThrow(message)
    expect(wallet.sent).toEqual([])
    expect(payments.pending()).toBeNull()
  })

  it('asks the wallet for no payment while another one is open', async () => {
    const openDeposit = { depositId: 'base:0x1:0x2', message: 'An earlier deposit of $5.00 is still being confirmed.' }
    const { wallet, payments } = setup({ 'POST /v1/deposit/transfer': answer(409, { error: openDeposit.message, code: 'deposit_unconfirmed', openDeposit }) })
    expect(await payments.transfer(FIVE, KEY, ACCOUNT)).toMatchObject({ state: 'open', openDeposit })
    expect(wallet.sent).toEqual([])
  })

  it('stops at a closed prompt, with nothing asked or sent after it', async () => {
    const closed = () => { throw Object.assign(new Error('rejected'), { code: 4001 }) }
    const { wallet, server, payments } = setup({})
    wallet.onProve = async () => closed()
    await expect(payments.transfer(FIVE, KEY, ACCOUNT)).rejects.toThrow('rejected')
    expect(server.sent).toEqual([])
    wallet.onProve = async () => {}
    wallet.onSend = async () => closed()
    // Sure that nothing was sent, so there is no word about a transfer that might be.
    await expect(payments.transfer(FIVE, KEY, ACCOUNT)).rejects.toThrow(/^The wallet request was closed\. Nothing was sent\.$/)
    expect(asked(server).after).toEqual([])
    expect([payments.busy(), payments.pending()]).toEqual([false, null])
  })

  it('does not say that nothing was sent when the wallet fails in another way, and remembers what the transfer was for', async () => {
    const { wallet, server, payments } = setup({ 'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? Response.json({ status: 'activated', checks: 23_000, transaction: TX }) : ready(109_000_000)) })
    for (const fail of [async () => { throw new Error('Request timed out.') }, async () => null, async () => '0x12']) {
      wallet.onSend = fail
      const outcome = await payments.transfer(TEAM, KEY, ACCOUNT)
      expect(outcome).toMatchObject({ state: 'unknown', order: TEAM, message: expect.stringContaining('If your wallet shows the transfer as sent, do not send it again. Claim it under') })
      expect((outcome as { message: string }).message).not.toContain('Nothing was sent.')
      expect([payments.pending(), payments.unclaimed()]).toEqual([null, [{ order: TEAM, txHash: null }]])
    }
    expect(asked(server).after).toEqual([])
    // The checks of the page just before the transaction are sure.
    wallet.onSend = async () => TX
    wallet.onProve = async () => { wallet.chainId = 1 }
    await expect(payments.transfer(FIVE, KEY, ACCOUNT)).rejects.toThrow(/Nothing was sent\.$/)
    // A payment that goes well says nothing about the one before. A claim for the same order is about that one.
    wallet.chainId = 8453
    wallet.onProve = async () => {}
    expect(await payments.transfer(FIVE, KEY, ACCOUNT)).toMatchObject({ state: 'paid' })
    expect(await payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))).toMatchObject({ state: 'paid' })
    expect(payments.unclaimed()).toEqual([{ order: TEAM, txHash: null }])
    expect(await payments.claim(TEAM, KEY, ACCOUNT, txUrl(TX))).toMatchObject({ state: 'paid', checks: 23_000 })
    expect(payments.unclaimed()).toEqual([])
  })

  it('keeps a transfer without a clear answer, sends no second one, and asks for the same again', async () => {
    for (const reply of [() => waiting(3), answer(503, { error: 'Billing is not available.', code: 'billing_unavailable' }), answer(404, { error: 'Not found.' }), answer(200, {}), () => { throw new TypeError('offline') }]) {
      const { wallet, server, payments } = setup({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash ? reply() : ready(5_000_000)) })
      const outcome = await payments.transfer(FIVE, KEY, ACCOUNT)
      expect(outcome).toMatchObject({ state: 'pending', txHash: TX, message: expect.stringContaining('Do not send another transfer.') })
      expect(asked(server).after).toHaveLength(20)
      expect(payments.pending()).toEqual({ order: FIVE, txHash: TX })
      expect(payments.unclaimed()).toEqual([])
      await expect(payments.transfer(FIVE, KEY, ACCOUNT)).rejects.toThrow('not confirmed yet')
      await expect(payments.pay(FIVE, KEY)).rejects.toThrow('not confirmed yet')
      server.routes['POST /v1/deposit/transfer'] = () => credited({ status: 'already_credited' })
      expect(await payments.resend()).toMatchObject({ state: 'paid', txHash: TX, isOld: true })
      const { after } = asked(server)
      expect(after.at(-1)!.body).toEqual(after[0]!.body)
      expect(wallet.sent).toHaveLength(1)
      expect(payments.pending()).toBeNull()
    }
  })

  it('ends with a clear no, and keeps a transfer that moved USDC and is not credited, with what it paid for', async () => {
    for (const [status, code, isLeft] of [[422, 'transfer_mismatch', true], [409, 'plan_change_not_allowed', true], [403, 'wallet_proof_expired', true], [401, 'invalid_session', true], [409, 'payment_already_used', false], [422, 'transfer_failed', false]] as const) {
      const { payments } = setup({ 'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? Response.json({ error: 'The reason.', code }, { status }) : ready(109_000_000)) })
      expect(await payments.transfer(TEAM, KEY, ACCOUNT), code).toEqual({ state: 'refused', order: TEAM, message: 'The reason.', txHash: TX })
      expect(payments.pending()).toBeNull()
      expect(payments.unclaimed(), code).toEqual(isLeft ? [{ order: TEAM, txHash: TX }] : [])
    }
  })

  it('runs one payment at a time, whatever way it is paid, and none before the terms of use', async () => {
    const { payments, wallet, server } = setup({})
    const first = payments.transfer(FIVE, KEY, ACCOUNT)
    for (const run of [() => payments.transfer(FIVE, KEY, ACCOUNT), () => payments.pay(FIVE, KEY), () => payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX)), () => payments.resend()]) await expect(run()).rejects.toThrow('already in progress')
    expect(await first).toMatchObject({ state: 'paid' })
    expect([wallet.sent.length, wallet.messages.length, server.sent.length]).toEqual([1, 1, 2])
    const closed = setup({}, () => false)
    for (const run of [() => closed.payments.transfer(FIVE, KEY, ACCOUNT), () => closed.payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))]) await expect(run()).rejects.toThrow('Accept the Terms of Use')
    expect([closed.server.sent, closed.wallet.methods]).toEqual([[], []])
  })
})

describe('a signed message', () => {
  it('can be longer than the signature of a key only where that is allowed, so not for a policy', async () => {
    const provider = (signature: unknown) => ({ request: async ({ method }: { method: string }) => (method === 'personal_sign' ? signature : [payer.address]) })
    const [short, long] = [`0x${'5a'.repeat(65)}`, `0x${'5a'.repeat(200)}`]
    const sign = (signature: unknown, isLongFine?: boolean) => signPersonalMessage(provider(signature), payer.address, 'text', isLongFine)
    expect([await sign(short), await sign(short, true), await sign(long, true)]).toEqual([short, short, long])
    for (const [signature, isLongFine] of [[long, undefined], [long, false], ['0x12', true], [`${long}5`, true], [null, true]] as const) await expect(sign(signature, isLongFine)).rejects.toThrow('The wallet did not return a signature.')
  })
})

describe('a claim for a transfer that was sent before', () => {
  it('proves the wallet and claims the hash, and sends nothing', async () => {
    const { wallet, server, signer, payments, waits } = setup({})
    expect(await payments.claim(FIVE, KEY, ACCOUNT, ` https://basescan.org/tx/${TX.toUpperCase().replace('0X', '0x')} `)).toMatchObject({ state: 'paid', txHash: TX })
    expect(signer.prepare).toHaveBeenCalledWith(0)
    expect([wallet.sent, waits]).toEqual([[], []])
    expect(asked(server)).toMatchObject({ before: [], after: [{ body: { amountUsd: '5.00', from: payer.address, txHash: TX } }] })
  })

  it('takes the link of an explorer only, so that a private key, which looks like a hash, never leaves the page', async () => {
    for (const good of [txUrl(TX), `${txUrl(TX)}#eventlog`, `https://base.blockscout.com/tx/${TX}?tab=logs`]) expect(pastedTransaction(good), good).toBe(TX)
    const { payments, wallet, server } = setup({})
    const privateKey = `0x${'11'.repeat(32)}`
    for (const bad of ['', privateKey, privateKey.slice(2), TX, `${txUrl(TX)}ab`, 'twelve words of a seed phrase', `https://basescan.org/address/${WALLET}`]) await expect(payments.claim(FIVE, KEY, ACCOUNT, bad), bad).rejects.toThrow('Paste the link of the transfer on BaseScan.')
    expect([wallet.methods, server.sent, payments.pending()]).toEqual([[], [], null])
  })

  it('takes the place of a pending transfer, whose hash can change, and never of a signed payment', async () => {
    const sped = `0x${'cd'.repeat(32)}`
    const { payments } = setup({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash === sped ? credited({ transaction: sped }) : body.txHash ? waiting(0, 'transfer_not_found') : ready(5_000_000)) })
    expect(await payments.transfer(FIVE, KEY, ACCOUNT)).toMatchObject({ state: 'pending', message: expect.stringContaining('because it was sped up, claim that one') })
    expect(await payments.claim(FIVE, KEY, ACCOUNT, txUrl(sped))).toMatchObject({ state: 'paid', txHash: sped })
    // It was the same payment, so nothing is left of the first hash.
    expect([payments.pending(), payments.unclaimed()]).toEqual([null, []])
    const signed = setup({ 'PAID /v1/deposit': answer(502, { error: 'Unclear.', code: 'settlement_unresolved' }) })
    await signed.payments.pay(FIVE, KEY)
    await expect(signed.payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))).rejects.toThrow('not confirmed yet')
    expect(signed.payments.pending()).toEqual({ order: FIVE })
  })

  it('does not lose the pending transfer that it takes the place of', async () => {
    const other = `0x${'cd'.repeat(32)}`
    let reply = () => credited({ transaction: other })
    const { payments } = setup({
      'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? waiting(0, 'transfer_not_found') : ready(109_000_000)),
      'POST /v1/deposit/transfer': () => reply(),
    })
    await payments.transfer(TEAM, KEY, ACCOUNT)
    // An older deposit is credited, and the transfer for the plan can still be claimed.
    expect(await payments.claim(FIVE, KEY, ACCOUNT, txUrl(other))).toMatchObject({ state: 'paid', txHash: other })
    expect([payments.pending(), payments.unclaimed()]).toEqual([null, [{ order: TEAM, txHash: TX }]])
    // After a claim that is refused, the form starts with that one.
    await payments.transfer(TEAM, KEY, ACCOUNT)
    reply = answer(422, { error: 'It does not fit.', code: 'transfer_mismatch' })
    expect(await payments.claim(FIVE, KEY, ACCOUNT, txUrl(other))).toMatchObject({ state: 'refused' })
    expect(payments.unclaimed()).toEqual([{ order: TEAM, txHash: TX }, { order: null, txHash: other }])
  })

  it('does not take another transfer of the same amount for the pending one', async () => {
    const other = `0x${'cd'.repeat(32)}`
    // Base has the pending one, or the other one was credited before: either way there are two payments.
    for (const [own, paid] of [[() => waiting(40), {}], [() => waiting(0, 'transfer_not_found'), { status: 'already_credited' }]] as const) {
      const { payments } = setup({ 'POST /v1/deposit/transfer': ({ body }) => (body.txHash === other ? credited({ transaction: other, ...paid }) : body.txHash ? own() : ready(5_000_000)) })
      await payments.transfer(FIVE, KEY, ACCOUNT)
      expect(await payments.claim(FIVE, KEY, ACCOUNT, txUrl(other))).toMatchObject({ state: 'paid', txHash: other })
      expect(payments.unclaimed()).toEqual([{ order: FIVE, txHash: TX }])
    }
  })

  it('never remembers what the user said that a transfer paid for, only what this page sent it for', async () => {
    const refusal = answer(422, { error: 'This transaction sent $109.00.', code: 'transfer_mismatch' })
    const stranger = setup({ 'POST /v1/deposit/transfer': refusal })
    expect(await stranger.payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))).toMatchObject({ state: 'refused', order: FIVE, txHash: TX })
    expect(stranger.payments.unclaimed()).toEqual([{ order: null, txHash: TX }])
    // Sent by this page for a plan, and then claimed as a deposit by mistake: it stays known as the payment for the plan.
    const own = setup({ 'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? waiting(3) : ready(109_000_000)), 'POST /v1/deposit/transfer': refusal })
    await own.payments.transfer(TEAM, KEY, ACCOUNT)
    await own.payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))
    await own.payments.claim(FIVE, KEY, ACCOUNT, txUrl(TX))
    expect(own.payments.unclaimed()).toEqual([{ order: TEAM, txHash: TX }])
  })
})

describe('a transfer that was cancelled in the wallet', () => {
  const missing = () => waiting(0, 'transfer_not_found')
  /** A transfer for a plan that has no clear answer yet. `reply` is what the API says about it from then on. */
  async function pendingTransfer(reply: () => Response) {
    let current = missing
    const flow = setup({ 'POST /v1/subscribe/transfer': ({ body }) => (body.txHash ? current() : ready(109_000_000)) })
    expect(await flow.payments.transfer(TEAM, KEY, ACCOUNT)).toMatchObject({ state: 'pending', message: expect.stringContaining('If your wallet shows it as cancelled, press "Forget this transfer".') })
    current = reply
    return flow
  }

  it('can be given up, stays there to be claimed, and lets a new payment start', async () => {
    const { payments, wallet, server } = await pendingTransfer(missing)
    const before = asked(server).after.length
    const steps: string[] = []
    expect(await payments.drop((step) => steps.push(step))).toEqual({ state: 'unknown', order: TEAM, message: expect.stringContaining('Look in your wallet before you pay again.'), txHash: TX })
    expect(steps[0]).toBe('recheck')
    // Base was asked exactly once more, and the wallet not at all.
    expect(asked(server).after).toHaveLength(before + 1)
    expect([payments.busy(), payments.pending(), payments.unclaimed()]).toEqual([false, null, [{ order: TEAM, txHash: TX }]])
    const again = `0x${'cd'.repeat(32)}`
    wallet.onSend = async () => again
    server.routes['POST /v1/subscribe/transfer'] = ({ body }) => (body.txHash ? Response.json({ status: 'activated', checks: 23_000, transaction: again }) : ready(109_000_000))
    expect(await payments.transfer(TEAM, KEY, ACCOUNT)).toMatchObject({ state: 'paid', txHash: again })
    // The first one arrived after all. It is still there, and it is a payment of its own.
    expect(payments.unclaimed()).toEqual([{ order: TEAM, txHash: TX }])
    expect(await payments.claim(TEAM, KEY, ACCOUNT, txUrl(TX))).toMatchObject({ state: 'paid', txHash: TX })
    expect(payments.unclaimed()).toEqual([])
  })

  it.each<[string, () => Response, string]>([
    ['Base has it after all', () => waiting(57), 'Base has confirmed this transfer 57 of 100 times so far. Do not send another transfer.'],
    ['Base cannot be read', answer(502, { error: 'Base could not be read right now.', code: 'base_unavailable' }), 'Base could not be read right now. Do not send another transfer.'],
    ['there are too many requests', answer(429, { error: 'Rate limit exceeded.' }), 'Rate limit exceeded. Do not send another transfer.'],
    ['the connection fails', () => { throw new TypeError('offline') }, 'The connection was lost'],
  ])('is not given up when %s', async (_name, reply, message) => {
    const { payments, wallet } = await pendingTransfer(reply)
    expect(await payments.drop()).toMatchObject({ state: 'pending', txHash: TX, message: expect.stringContaining(message) })
    expect([payments.pending(), payments.unclaimed()]).toEqual([{ order: TEAM, txHash: TX }, []])
    await expect(payments.transfer(TEAM, KEY, ACCOUNT)).rejects.toThrow('not confirmed yet')
    expect(wallet.sent).toHaveLength(1)
  })

  it('is credited, or refused, when the API knows better', async () => {
    const paid = await pendingTransfer(() => Response.json({ status: 'activated', checks: 23_000, transaction: TX }))
    expect(await paid.payments.drop()).toMatchObject({ state: 'paid', checks: 23_000 })
    expect([paid.payments.pending(), paid.payments.unclaimed()]).toEqual([null, []])
    const failed = await pendingTransfer(answer(422, { error: 'This transaction failed on Base.', code: 'transfer_failed' }))
    expect(await failed.payments.drop()).toMatchObject({ state: 'refused' })
    expect([failed.payments.pending(), failed.payments.unclaimed()]).toEqual([null, []])
  })

  it('is the only thing that can be given up: not a signed payment, and not nothing', async () => {
    const { payments } = setup({ 'PAID /v1/deposit': answer(502, { error: 'Unclear.', code: 'settlement_unresolved' }) })
    await expect(payments.drop()).rejects.toThrow('There is no transfer to forget.')
    await payments.pay(FIVE, KEY)
    await expect(payments.drop()).rejects.toThrow('There is no transfer to forget.')
    expect(payments.pending()).toEqual({ order: FIVE })
    // A sign out ends the wait for either. Only a transfer can be claimed afterwards.
    payments.forget()
    expect([payments.pending(), payments.unclaimed()]).toEqual([null, []])
    const { payments: sent } = await pendingTransfer(missing)
    sent.forget()
    expect([sent.pending(), sent.unclaimed()]).toEqual([null, [{ order: TEAM, txHash: TX }]])
  })
})

describe('the price of a plan', () => {
  it('is asked about before it is claimed as prepaid checks, also while the plans are not loaded, and no other claim is', () => {
    for (const plans of [PLANS, null]) {
      for (const [micros, name, checks] of [[29_000_000, 'Starter', '5,800'], [109_000_000, 'Team', '21,800'], [229_000_000, 'Company', '45,800']] as const) {
        const question = prepaidQuestion({ kind: 'deposit', micros }, plans)
        expect(question).toContain(`${dollars(micros)} is the price of the ${name} plan. Claimed as prepaid checks, this transfer gives you ${checks} checks and no plan, and that cannot be changed later.`)
        expect(question).toContain(`press Cancel and choose the ${name} plan`)
      }
      for (const micros of [1_000_000, 108_999_999, 109_000_001]) expect(prepaidQuestion({ kind: 'deposit', micros }, plans)).toBeNull()
      expect(prepaidQuestion(TEAM, plans)).toBeNull()
    }
  })
})

describe('a signature that is refused', () => {
  it.each(['invalid_exact_evm_payload_signature', 'invalid_exact_evm_signature', 'invalid_exact_evm_payload_undeployed_smart_wallet'])('is told apart for %s, so that the page can offer a transfer', async (reason) => {
    const { payments } = setup({ 'PAID /v1/deposit': () => notVerified(reason, 5_000_000) })
    expect(await payments.pay(FIVE, KEY)).toEqual({ state: 'refused', order: FIVE, message: `The payment did not verify (${reason}). This payment was not taken.`, isSignature: true })
    expect(payments.pending()).toBeNull()
  })

  it('is not what any other refusal is', async () => {
    for (const reason of ['insufficient_funds', 'invalid_exact_evm_payload_authorization_valid_before', 'kyt_risk_detected']) {
      const { payments } = setup({ 'PAID /v1/deposit': () => notVerified(reason, 5_000_000) })
      expect(await payments.pay(FIVE, KEY)).not.toHaveProperty('isSignature')
    }
    // Words in a sentence are not a reason of the facilitator.
    const { payments } = setup({ 'PAID /v1/deposit': answer(402, { error: 'The signature is missing (see the docs).' }) })
    expect(await payments.pay(FIVE, KEY)).not.toHaveProperty('isSignature')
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
    expect([{}, { internal: true }, { internal: 'yes' }].map((extra) => parseAccount(accountBody(extra)).internal)).toEqual([false, true, false])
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
