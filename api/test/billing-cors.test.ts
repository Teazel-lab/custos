import { describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { claim, paid } from './base-harness'
import { down, env, facilitator, newAccount, off, PAYER, send, v1, v2, WALLET, type Json } from './billing-harness'

const SITE = 'https://custosprotocol.com'
const list = (headers: Headers, name: string): string[] => (headers.get(name) ?? '').split(',').map((item) => item.trim().toLowerCase())
const decode = (header: string | null): Json => JSON.parse(atob(header!)) as Json

/** What a browser needs before it lets the billing page read a response. */
function expectReadable(headers: Headers): void {
  expect(headers.get('Access-Control-Allow-Origin')).toBe(SITE)
  expect(headers.get('Vary')).toBe('Origin')
  expect(list(headers, 'Access-Control-Expose-Headers')).toEqual(expect.arrayContaining(['payment-required', 'payment-response', 'x-payment-response', 'www-authenticate']))
}

const ROUTES: [string, string][] = [
  ['POST', '/v1/accounts'], ['GET', '/v1/account'], ['GET', '/v1/plans'], ['POST', '/v1/deposit'], ['POST', '/v1/subscribe'],
  ['POST', '/v1/deposit/transfer'], ['POST', '/v1/subscribe/transfer'],
  ['GET', '/v1/account/keys'], ['POST', '/v1/account/keys'], ['DELETE', `/v1/account/keys/key_${'a'.repeat(24)}`], ['POST', '/v1/account/keys/primary/rotate'],
  ['GET', '/v1/account/emails'], ['POST', '/v1/account/code'], ['POST', '/v1/account/recover'], ['POST', '/v1/account/emails/change'], ['POST', '/v1/account/emails/remove'],
  ['POST', '/v1/auth/email/start'], ['POST', '/v1/auth/email/verify'], ['POST', '/v1/auth/logout'], ['POST', '/v1/auth/logout/all'], ['GET', '/oauth/client'], ['POST', '/oauth/approve'], ['DELETE', '/v1/account/connections'],
  ['GET', '/.well-known/oauth-protected-resource'], ['GET', '/.well-known/oauth-authorization-server'],
]

describe('billing CORS', () => {
  it.each(ROUTES)('answers the preflight of %s %s', async (method, path) => {
    const response = await handle(new Request(`https://custos.test${path}`, {
      method: 'OPTIONS',
      headers: { Origin: SITE, 'Access-Control-Request-Method': method, 'Access-Control-Request-Headers': 'authorization,content-type,payment-signature' },
    }), env())
    expect(response.status).toBe(204)
    expectReadable(response.headers)
    expect(list(response.headers, 'Access-Control-Allow-Methods')).toEqual(expect.arrayContaining(['get', 'post', 'delete', 'options']))
    // The last two were allowed before billing had a page.
    expect(list(response.headers, 'Access-Control-Allow-Headers')).toEqual(
      expect.arrayContaining(['authorization', 'content-type', 'payment-signature', 'x-payment', 'x-custos-client', 'x-custos-agent-auth']),
    )
  })

  it.each([['/v1/deposit', { amountUsd: '5' }, '5000000'], ['/v1/subscribe', { plan: 'starter' }, '29000000']] as const)(
    'exposes the x402 terms of a 402 from %s', async (path, body, amount) => {
      const { key } = await newAccount()
      const { status, headers } = await send('POST', path, { key, body, headers: { Origin: SITE } })
      expect(status).toBe(402)
      expectReadable(headers)
      expect(decode(headers.get('PAYMENT-REQUIRED'))).toMatchObject({ x402Version: 2, accepts: [{ network: 'eip155:8453', payTo: WALLET, amount }] })
    },
  )

  it('exposes the receipt of a settled payment, for both x402 versions', async () => {
    const { key } = await newAccount()
    for (const [payment, receipt] of [[v2(), 'PAYMENT-RESPONSE'], [v1(), 'X-PAYMENT-RESPONSE']] as const) {
      const { status, headers, body } = await send('POST', '/v1/deposit', { key, headers: { Origin: SITE, ...payment } })
      expect(status).toBe(200)
      expectReadable(headers)
      expect(decode(headers.get(receipt))).toMatchObject({ success: true, transaction: body.transaction, payer: PAYER })
    }
    const plan = await send('POST', '/v1/subscribe', { key, body: { plan: 'starter' }, headers: { Origin: SITE, ...v2({ value: '29000000' }) } })
    expect(plan.status).toBe(200)
    expectReadable(plan.headers)
    expect(plan.headers.get('PAYMENT-RESPONSE')).not.toBeNull()
  })

  it('lets the page read successes and refusals of every other kind', async () => {
    const headers = { Origin: SITE }
    const created = await send('POST', '/v1/accounts', { body: {}, headers })
    const key = created.body.apiKey as string
    facilitator.settle = () => Response.json({}, { status: 500 })
    const answers = [
      [created, 201],
      [await send('GET', '/v1/account', { key, headers }), 200],
      [await send('GET', '/v1/plans', { headers }), 200],
      [await send('GET', '/v1/account/keys', { key, headers }), 200],
      [await send('GET', '/v1/account', { headers }), 401],
      [await send('POST', '/v1/deposit', { key, body: { amountUsd: '0.5' }, headers }), 400],
      [await send('POST', '/v1/account/keys', { key, body: {}, headers }), 409],
      [await send('DELETE', `/v1/account/keys/key_${'a'.repeat(24)}`, { key, headers }), 404],
      [await send('POST', '/v1/accounts', { headers, env: env({ ACCOUNT_LIMIT: { limit: async () => ({ success: false }) } }) }), 429],
      [await send('GET', '/v1/account', { key, headers, env: env({ BILLING_DB: down() }) }), 503],
      [await send('GET', '/v1/plans', { headers, env: off() }), 404],
      [await send('POST', '/v1/deposit', { key, headers: { ...headers, ...v2() } }), 502],
      [await send('POST', '/v1/deposit', { key, body: {}, headers }), 409],
    ] as const
    for (const [answer, status] of answers) {
      expect(answer.status).toBe(status)
      expectReadable(answer.headers)
    }
  })

  it('lets the page read every answer to a direct transfer', async () => {
    const account = await newAccount()
    const headers = { Origin: SITE }
    const one = { amountUsd: '1' }
    const txHash = paid(1_000_000)
    for (const [order, status] of [
      [one, 200], [{ ...one, txHash: paid(1_000_000, { confirmations: 1 }) }, 202], [{ ...one, txHash }, 200], [{ amountUsd: '2', txHash }, 409], [{ ...one, txHash: paid(3_000_000) }, 422],
      [{ ...one, signature: `0x${'11'.repeat(65)}` }, 403], [{ plan: 'starter', txHash: '0x1' }, 400],
    ] as const) {
      const answer = await claim(account, order, { headers })
      expect(answer.status).toBe(status)
      expectReadable(answer.headers)
    }
  })

  it('gives another origin no access', async () => {
    for (const method of ['OPTIONS', 'GET']) {
      const response = await handle(new Request('https://custos.test/v1/plans', { method, headers: { Origin: 'https://evil.example' } }), env())
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull()
    }
  })

  it('lets chat clients in a browser do their part of OAuth, and not the part of the website', async () => {
    const allowed = async (path: string) => (await handle(new Request(`https://custos.test${path}`, { method: 'OPTIONS', headers: { Origin: 'https://claude.ai' } }), env())).headers.get('Access-Control-Allow-Origin')
    for (const path of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server', '/oauth/register', '/oauth/token', '/oauth/revoke']) {
      expect(await allowed(path), path).toBe('https://claude.ai')
    }
    for (const path of ['/oauth/approve', '/oauth/client', '/v1/auth/email/start', '/v1/auth/email/verify', '/v1/auth/logout', '/v1/account']) expect(await allowed(path), path).toBeNull()
  })

  it('gives the hosted MCP endpoint no payment headers, and shows it where to sign in', async () => {
    const response = await handle(new Request('https://custos.test/mcp', { method: 'OPTIONS', headers: { Origin: 'https://claude.ai' } }), env())
    expect(list(response.headers, 'Access-Control-Allow-Headers')).not.toContain('payment-signature')
    expect(response.headers.get('Access-Control-Expose-Headers')).toBe('WWW-Authenticate')
  })
})
