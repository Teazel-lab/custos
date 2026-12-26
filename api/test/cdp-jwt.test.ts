import { createPrivateKey, generateKeyPairSync } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { CdpAuthError, cdpCredentials, cdpJwt } from '../src/billing/cdp-jwt'
import { PaymentRejected, readPayment, settlePayment, verifyPayment, type Payment } from '../src/billing/x402'
import type { AppEnv } from '../src/types'
import { deposits, env, facilitator, FACILITATOR, newAccount, paths, pay, send, START, v1, v2, type Json } from './billing-harness'

/** Every key here is made for this run. */
const CDP = 'https://api.cdp.coinbase.com/platform/v2/x402'
const ID = 'organizations/11111111-2222-3333-4444-555555555555/apiKeys/66666666-7777-8888-9999-000000000000'
const NOW = START / 1000
const RESOURCE = { url: 'https://custos.test/v1/deposit', description: 'A test deposit' }

interface TestKey { secret: string; publicKey: CryptoKey }
let ed: TestKey
let ec: TestKey & { sec1: string }
/** A P-384 key and a secp256k1 key, both as PKCS#8 and as SEC1. */
let otherCurves: string[]
let otherPublicKey: Uint8Array

const b64 = (bytes: Uint8Array | ArrayBuffer) => Buffer.from(bytes as Uint8Array).toString('base64')
const pem = (label: string, der: ArrayBuffer) => `-----BEGIN ${label}-----\n${b64(der).match(/.{1,64}/g)!.join('\n')}\n-----END ${label}-----\n`
const sec1Of = (pkcs8: string) => createPrivateKey(pkcs8).export({ type: 'sec1', format: 'pem' }) as string
const escaped = (text: string) => text.replace(/\n/g, '\\n')

async function ed25519Key(): Promise<TestKey & { raw: Uint8Array }> {
  const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
  const seed = new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer).slice(-32)
  const raw = new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)
  return { secret: b64(Buffer.concat([seed, raw])), publicKey: pair.publicKey, raw }
}

async function ecKey(namedCurve: string): Promise<TestKey> {
  const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve }, true, ['sign', 'verify'])) as CryptoKeyPair
  return { secret: pem('PRIVATE KEY', (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer), publicKey: pair.publicKey }
}

beforeAll(async () => {
  ed = await ed25519Key()
  otherPublicKey = (await ed25519Key()).raw
  const p256 = await ecKey('P-256')
  ec = { ...p256, sec1: sec1Of(p256.secret) }
  const p384 = (await ecKey('P-384')).secret
  // The same key size as P-256. Web Crypto cannot make one.
  const k1 = generateKeyPairSync('ec', { namedCurve: 'secp256k1' }).privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  otherCurves = [p384, sec1Of(p384), k1, sec1Of(k1)]
})

const decode = (part: string) => JSON.parse(Buffer.from(part, 'base64url').toString()) as Json
const parts = (token: string) => {
  // Base64url without padding.
  expect(token).toMatch(/^[\w-]+\.[\w-]+\.[\w-]+$/)
  const [header, claims, signature] = token.split('.') as [string, string, string]
  return { header: decode(header), claims: decode(claims), signature: Buffer.from(signature, 'base64url'), signed: Buffer.from(`${header}.${claims}`) }
}

/** Checks the signature and every member of the token. */
async function expectToken(token: string, key: TestKey, uri: string, id = ID): Promise<Json> {
  const { header, claims, signature, signed } = parts(token)
  const ecdsa = key.publicKey.algorithm.name === 'ECDSA'
  expect(header).toEqual({ alg: ecdsa ? 'ES256' : 'EdDSA', kid: id, typ: 'JWT', nonce: expect.stringMatching(/^[0-9a-f]{32}$/) })
  expect(claims).toEqual({ sub: id, iss: 'cdp', iat: NOW, nbf: NOW, exp: NOW + 120, uris: [uri] })
  expect(signature).toHaveLength(64)
  const algorithm = ecdsa ? { name: 'ECDSA', hash: 'SHA-256' } : { name: 'Ed25519' }
  expect(await crypto.subtle.verify(algorithm, key.publicKey, signature, signed)).toBe(true)
  signed[signed.length - 1]! ^= 1
  expect(await crypto.subtle.verify(algorithm, key.publicKey, signature, signed)).toBe(false)
  return header
}

const cdpEnv = (extra: Partial<AppEnv> = {}) => env({ CDP_API_KEY_ID: ID, CDP_API_KEY_SECRET: ed.secret, ...extra })
const payment = (header: Record<string, string> = v1()): Payment => readPayment(new Request('https://custos.test', { headers: header }))!
const bearer = (headers: Headers) => headers.get('authorization')!.replace(/^Bearer /, '')
const caught = async (work: Promise<unknown>): Promise<Error> => work.then(() => { throw new Error('nothing was thrown') }, (err: Error) => err)

/** Settings that must send nothing. The secret of each is made up or made for this run. */
const broken = (): [string, Partial<AppEnv>][] => [
  ['only the id', { CDP_API_KEY_SECRET: undefined }],
  ['a blank secret', { CDP_API_KEY_SECRET: ' \n' }],
  ['only the secret', { CDP_API_KEY_ID: undefined }],
  ['a blank id', { CDP_API_KEY_ID: '  ' }],
  ['an id with a line break', { CDP_API_KEY_ID: 'abc\r\ndef' }],
  ...invalidSecrets().map(([name, secret]): [string, Partial<AppEnv>] => [name, { CDP_API_KEY_SECRET: secret }]),
]

const invalidSecrets = (): [string, string][] => {
  const bytes = Buffer.from(ed.secret, 'base64')
  const body = ec.secret.split('\n').slice(1, -2).join('\n')
  return [
    ['garbage', 'not a key at all'],
    ['the seed alone', b64(bytes.subarray(0, 32))],
    ['63 bytes', b64(bytes.subarray(0, 63))],
    ['65 bytes', b64(Buffer.concat([bytes, Buffer.of(1)]))],
    ['hex', bytes.toString('hex')],
    ['an Ed25519 key with a public half of another key', b64(Buffer.concat([bytes.subarray(0, 32), otherPublicKey]))],
    ['P-384 as PKCS#8', otherCurves[0]!],
    ['P-384 as SEC1', otherCurves[1]!],
    ['secp256k1 as PKCS#8', otherCurves[2]!],
    ['secp256k1 as SEC1', otherCurves[3]!],
    ['a PEM without an end', ec.secret.replace(/-----END[^]*$/, '')],
    ['a PEM with other text in it', ec.secret.replace(body, 'not base64!')],
    ['a PEM that is cut off', ec.secret.replace(body, body.slice(0, 64))],
    ['an empty PEM', ec.secret.replace(body, '')],
    ['a PKCS#8 key under a SEC1 label', ec.secret.replace(/ PRIVATE/g, ' EC PRIVATE')],
    ['a SEC1 key under a PKCS#8 label', ec.sec1.replace(/ EC PRIVATE/g, ' PRIVATE')],
    ['an RSA label', ec.secret.replace(/ PRIVATE/g, ' RSA PRIVATE')],
    ['an encrypted PEM label', ec.secret.replace(/ PRIVATE/g, ' ENCRYPTED PRIVATE')],
  ]
}

/** No run of 12 characters of the secret is in the text, whatever part of a key an error might quote. */
function expectNoSecret(text: string, secret: string): void {
  for (const line of secret.split(/\n|\\n/)) {
    if (/PRIVATE KEY/.test(line)) continue
    for (let i = 0; i + 12 <= line.length; i += 1) expect(text.includes(line.slice(i, i + 12))).toBe(false)
  }
}

describe('CDP tokens', () => {
  it('signs with an Ed25519 key', async () => {
    await expectToken(await cdpJwt({ id: ID, secret: ed.secret }, 'POST', `${CDP}/verify`), ed, 'POST api.cdp.coinbase.com/platform/v2/x402/verify')
  })

  it('signs with an ECDSA P-256 key, as PKCS#8 and as SEC1, also with escaped or Windows line breaks', async () => {
    expect(ec.secret).toContain('BEGIN PRIVATE KEY')
    expect(ec.sec1).toContain('BEGIN EC PRIVATE KEY')
    for (const text of [ec.secret, ec.sec1]) {
      for (const secret of [text, text.trim(), escaped(text), text.replace(/\n/g, '\r\n'), text.replace(/\n/g, '\\r\\n')]) {
        await expectToken(await cdpJwt({ id: ID, secret }, 'POST', `${CDP}/settle`), ec, 'POST api.cdp.coinbase.com/platform/v2/x402/settle')
      }
    }
  })

  it('reads a SEC1 key after its EC PARAMETERS block, as openssl writes it', async () => {
    const secret = `-----BEGIN EC PARAMETERS-----\nBggqhkjOPQMBBw==\n-----END EC PARAMETERS-----\n${ec.sec1}`
    await expectToken(await cdpJwt({ id: ID, secret }, 'POST', `${CDP}/verify`), ec, 'POST api.cdp.coinbase.com/platform/v2/x402/verify')
  })

  it('has a new nonce in every token', async () => {
    const tokens = await Promise.all(Array.from({ length: 20 }, () => cdpJwt({ id: ID, secret: ed.secret }, 'POST', `${CDP}/verify`)))
    expect(new Set(tokens.map((token) => parts(token).header.nonce)).size).toBe(20)
  })

  it('signs the host with a port only when it is not the default one', async () => {
    const uris = async (url: string) => parts(await cdpJwt({ id: 'a', secret: ed.secret }, 'POST', url)).claims.uris
    expect(await uris('https://facilitator.test:443/verify')).toEqual(['POST facilitator.test/verify'])
    expect(await uris('https://facilitator.test:8443/verify')).toEqual(['POST facilitator.test:8443/verify'])
  })

  it('does not sign for http, or for a URL with more than a host and a path', async () => {
    for (const url of ['http://facilitator.test/verify', 'https://facilitator.test/verify?a=1', 'https://facilitator.test/#/verify', 'https://user:pw@facilitator.test/verify', 'nonsense']) {
      expect(await caught(cdpJwt({ id: ID, secret: ed.secret }, 'POST', url)), url).toBeInstanceOf(CdpAuthError)
    }
  })

  it('refuses invalid keys, and repeats nothing of them', async () => {
    for (const [name, secret] of invalidSecrets()) {
      const err = await caught(cdpJwt({ id: ID, secret }, 'POST', `${CDP}/verify`))
      expect(err, name).toBeInstanceOf(CdpAuthError)
      expect(err.message, name).toBe('CDP_API_KEY_SECRET is not a valid Ed25519 or ECDSA P-256 key.')
      expect(err.cause, name).toBeUndefined()
      expectNoSecret(`${err.message}${err.stack}`, secret)
    }
  })

  it('reads both settings together, without the space around them', () => {
    expect(cdpCredentials({})).toBeNull()
    expect(cdpCredentials({ CDP_API_KEY_ID: '', CDP_API_KEY_SECRET: ' \n' })).toBeNull()
    expect(cdpCredentials({ CDP_API_KEY_ID: ` ${ID}\n`, CDP_API_KEY_SECRET: `${ed.secret}\n` })).toEqual({ id: ID, secret: ed.secret })
    for (const half of [{ CDP_API_KEY_ID: ID }, { CDP_API_KEY_SECRET: ed.secret }, { CDP_API_KEY_ID: 'a\u0000b', CDP_API_KEY_SECRET: ed.secret }]) {
      expect(() => cdpCredentials(half)).toThrow(CdpAuthError)
    }
  })
})

describe('facilitator requests with a CDP key', () => {
  it.each([['Ed25519', () => ed.secret, () => ed], ['ECDSA', () => escaped(ec.sec1), () => ec]] as const)('carry their own token to verify and to settle (%s)', async (_, secret, key) => {
    const settings = cdpEnv({ CDP_API_KEY_SECRET: secret(), X402_FACILITATOR_TOKEN: 'static-token' })
    for (const header of [v1(), v2()]) {
      facilitator.calls.length = 0
      const signed = payment(header)
      await verifyPayment(settings, signed, RESOURCE)
      expect((await settlePayment(settings, signed, RESOURCE)).state).toBe('settled')
      expect(paths()).toEqual(['verify', 'settle'])
      const nonces = new Set<string>()
      for (const { path, headers, redirect, body } of facilitator.calls) {
        expect(headers.get('authorization')).toMatch(/^Bearer /)
        nonces.add((await expectToken(bearer(headers), key(), `POST facilitator.test/x402/${path}`)).nonce)
        expect(redirect).toBe('manual')
        expect([...headers.keys()].sort()).toEqual(['accept', 'authorization', 'content-type'])
        expect(Object.keys(body).sort()).toEqual(['paymentPayload', 'paymentRequirements', 'x402Version'])
        expect(JSON.stringify([...headers])).not.toContain('static-token')
      }
      expect(nonces.size).toBe(2)
    }
  })

  it('sign exactly the path that is requested, with a base path and trailing slashes', async () => {
    const seen: { url: string; init: RequestInit }[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      seen.push({ url, init })
      return Response.json(url.endsWith('/verify') ? { isValid: true } : { success: false })
    }) as typeof fetch
    const cases = [
      [CDP, 'api.cdp.coinbase.com/platform/v2/x402'],
      [` ${CDP}// `, 'api.cdp.coinbase.com/platform/v2/x402'],
      ['https://facilitator.test', 'facilitator.test'],
      ['https://Facilitator.test:8443/a/b/', 'facilitator.test:8443/a/b'],
    ] as const
    for (const [url, base] of cases) {
      seen.length = 0
      const settings = cdpEnv({ X402_FACILITATOR_URL: url })
      await verifyPayment(settings, payment(), RESOURCE)
      await settlePayment(settings, payment(), RESOURCE)
      expect(seen.map((call) => call.url)).toEqual([`https://${base}/verify`, `https://${base}/settle`])
      for (const { url: requested, init } of seen) {
        expect(init.method).toBe('POST')
        expect(init.redirect).toBe('manual')
        await expectToken(bearer(new Headers(init.headers)), ed, `POST ${requested.slice('https://'.length)}`)
      }
    }
  })

  it('leave the static token and requests without credentials as they were', async () => {
    const seen = async (extra: Partial<AppEnv>) => {
      facilitator.calls.length = 0
      await verifyPayment(env(extra), payment(), RESOURCE)
      await settlePayment(env(extra), payment(), RESOURCE)
      return facilitator.calls.map((call) => call.headers.get('authorization'))
    }
    expect(await seen({ X402_FACILITATOR_TOKEN: 'tok' })).toEqual(['Bearer tok', 'Bearer tok'])
    expect(await seen({ X402_FACILITATOR_TOKEN: 'tok', CDP_API_KEY_ID: '', CDP_API_KEY_SECRET: ' ' })).toEqual(['Bearer tok', 'Bearer tok'])
    expect(await seen({})).toEqual([null, null])
  })

  it('are not sent at all with an incomplete or invalid key', async () => {
    const all: [string, Partial<AppEnv>][] = [...broken(), ['a URL with a query', { X402_FACILITATOR_URL: `${FACILITATOR}?a=1` }]]
    for (const [name, extra] of all) {
      const settings = cdpEnv({ X402_FACILITATOR_TOKEN: 'static-token', ...extra })
      const err = await caught(verifyPayment(settings, payment(), RESOURCE))
      expect(err, name).toBeInstanceOf(CdpAuthError)
      expect(err, name).not.toBeInstanceOf(PaymentRejected)
      expectNoSecret(`${err.message}${err.stack}`, settings.CDP_API_KEY_SECRET ?? '')
      expect(await settlePayment(settings, payment(), RESOURCE), name).toEqual({ state: 'unresolved' })
    }
    expect(facilitator.calls).toEqual([])
  })

  it('do not put the key or the token in the error of a failed request', async () => {
    const answers = [() => Promise.reject(new Error('down')), () => Response.json({ error: 'unauthorized' }, { status: 401 }), () => new Response('no json')]
    for (const answer of answers) {
      facilitator.verify = answer
      const err = await caught(verifyPayment(cdpEnv(), payment(), RESOURCE))
      expect(err).not.toBeInstanceOf(PaymentRejected)
      const token = bearer(facilitator.calls.at(-1)!.headers)
      for (const secret of [ed.secret, token]) expectNoSecret(`${err.message}${err.stack}`, secret)
    }
  })
})

describe('deposits and plans with a CDP key', () => {
  it('credits a deposit', async () => {
    const { key } = await newAccount()
    expect((await pay(key, v1(), { env: cdpEnv() })).body.status).toBe('credited')
    expect(paths()).toEqual(['verify', 'settle'])
    for (const { path, headers } of facilitator.calls) await expectToken(bearer(headers), ed, `POST facilitator.test/x402/${path}`)
  })

  it('are closed with an incomplete or invalid key, before anybody signs a payment', async () => {
    const { key } = await newAccount()
    for (const [name, extra] of broken()) {
      const settings = cdpEnv({ X402_FACILITATOR_TOKEN: 'static-token', ...extra })
      const answers = [
        await send('POST', '/v1/deposit', { key, env: settings }),
        await send('POST', '/v1/subscribe', { key, body: { plan: 'starter' }, env: settings }),
        await pay(key, v1(), { env: settings }),
      ]
      for (const { status, body, headers } of answers) {
        expect({ status, code: body.code }, name).toEqual({ status: 503, code: 'deposits_unavailable' })
        expect(body).not.toHaveProperty('accepts')
        expect(headers.has('PAYMENT-REQUIRED')).toBe(false)
        expectNoSecret(JSON.stringify(body), settings.CDP_API_KEY_SECRET ?? '')
      }
    }
    expect(facilitator.calls).toEqual([])
    expect(await deposits()).toEqual([])
    const logged = vi.mocked(console.error).mock.calls.map(([line]) => line as string)
    expect(new Set(logged)).toEqual(new Set(['{"billing":"cdp_key_unusable"}']))
  })
})
