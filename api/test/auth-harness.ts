import { createHash } from 'node:crypto'
import { beforeEach, expect } from 'vitest'
import { handle } from '../src/index'
import type { AppEnv } from '../src/types'
import { db, env, send, type Json, type Options, type Sent } from './billing-harness'

/** Shared by the sign in and OAuth tests, on top of billing-harness.ts. Resend is a mock: `mails` is what it was sent. */

export const EMAIL = 'ada@example.com'
export const APP = 'https://app.example/callback'
export const VERIFIER = 'v'.repeat(20) + '-._~' + 'x'.repeat(30)
export const sha256 = (text: string, encoding: 'hex' | 'base64url' = 'hex') => createHash('sha256').update(text).digest(encoding)
export const CHALLENGE = sha256(VERIFIER, 'base64url')
export const RESOURCE_METADATA = 'https://api.custosprotocol.com/.well-known/oauth-protected-resource'

export let mails: { url: string; body: Json; headers: Headers }[]
export let mailer: { answer: () => Response | Promise<Response> }

beforeEach(() => {
  mails = []
  mailer = { answer: () => Response.json({ id: 'mail' }) }
  const others = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (String(input) !== 'https://api.resend.com/emails') return others(input, init)
    mails.push({ url: String(input), body: JSON.parse(String(init?.body)) as Json, headers: new Headers(init?.headers) })
    return mailer.answer()
  }
})

export const mailEnv = (extra: Partial<AppEnv> = {}) => env({ RESEND_API_KEY: 're_test', ...extra })
export const post = (path: string, body?: unknown, key?: string, options: Options = {}) => send('POST', path, { body, key, env: mailEnv(), ...options })
export const start = (email: unknown = EMAIL, options: Options = {}) => post('/v1/auth/email/start', { email }, undefined, options)
export const verify = (code: unknown, extra: Json = {}, options: Options = {}) => post('/v1/auth/email/verify', { email: EMAIL, code, ...extra }, undefined, options)
export const lastCode = (): string => /^\d{6}$/m.exec(mails.at(-1)!.body.text as string)![0]
/** Another code of six digits. */
export const wrong = (code: string): string => (code === '000000' ? '000001' : '000000')

export async function signInWith(email = EMAIL, extra: Json = {}): Promise<Json> {
  expect((await start(email)).status).toBe(200)
  const { status, body } = await verify(lastCode(), { email, ...extra })
  expect(status).toBe(200)
  return body
}

export async function registerApp(redirectUris: string[] = [APP]): Promise<string> {
  const { status, body } = await post('/oauth/register', { client_name: 'Test app', redirect_uris: redirectUris })
  expect(status).toBe(201)
  return body.client_id as string
}

export const approval = (clientId: string, extra: Json = {}): Json =>
  ({ client_id: clientId, redirect_uri: APP, response_type: 'code', code_challenge: CHALLENGE, code_challenge_method: 'S256', ...extra })

export async function newCodeFor(clientId: string, credential: string, extra: Json = {}): Promise<string> {
  const { status, body } = await post('/oauth/approve', approval(clientId, extra), credential)
  expect(status).toBe(200)
  return new URL(body.redirectUrl as string).searchParams.get('code')!
}

/** As an OAuth client sends it: a form. */
export async function form(path: string, params: Record<string, string>, use: AppEnv = mailEnv()): Promise<Sent> {
  const response = await handle(new Request(`https://custos.test${path}`, { method: 'POST', body: new URLSearchParams(params) }), use)
  return { status: response.status, body: await response.json() as Json, headers: response.headers }
}

export const exchange = (code: string, clientId: string, extra: Record<string, string> = {}) =>
  form('/oauth/token', { grant_type: 'authorization_code', code, client_id: clientId, redirect_uri: APP, code_verifier: VERIFIER, ...extra })
/** With the client_id that the token belongs to, unless `extra` names another. */
export async function refresh(token: string, extra: Record<string, string> = {}): Promise<Sent> {
  const [row] = (await db.prepare('SELECT client_id FROM oauth_tokens WHERE refresh_token_hash = ?1').bind(sha256(token)).run<{ client_id: string }>()).results
  return form('/oauth/token', { grant_type: 'refresh_token', refresh_token: token, ...(row ? { client_id: row.client_id } : {}), ...extra })
}

/** Register, approve and exchange. */
export async function connectApp(credential: string): Promise<{ clientId: string; access: string; refresh: string }> {
  const clientId = await registerApp()
  const { status, body } = await exchange(await newCodeFor(clientId, credential), clientId)
  expect(status).toBe(200)
  return { clientId, access: body.access_token as string, refresh: body.refresh_token as string }
}
