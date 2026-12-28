import { HttpError } from '../http'
import { withTimeout } from '../time'
import type { AppEnv } from '../types'
import { BillingError, callerOf, createAccount, hashKey, isApiKey, randomHex, requireDb, requirePrimary, sameHash, SESSION_PREFIX, sessionOf, unavailable } from './accounts'
import { consumeOtp, findEmailAccount, insertOtp, insertSession, linkEmail, OTP_TTL_MS, revokeSession, takeOtpAttempt } from './authstore'
import { WALLET_KEY_REFUSED } from './config'
import { balanceOf } from './routes'
import { findAccount } from './store'

const RESEND_URL = 'https://api.resend.com/emails'
const SENDER = 'Custos Protocol <hello@custosprotocol.com>'
const SEND_MS = 10_000

const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
const EMAIL = new RegExp(`^[a-z0-9!#$%&'*+/=?^_\`{|}~-]+(?:\\.[a-z0-9!#$%&'*+/=?^_\`{|}~-]+)*@(?:${LABEL}\\.)+${LABEL}$`)

/** The address as it is stored: trimmed and in lower case. ASCII is checked first, because lower case turns some other letters into ASCII ones. */
export function normalizeEmail(value: unknown): string {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  const email = trimmed.toLowerCase()
  if (!/^[!-~]{3,254}$/.test(trimmed) || email.indexOf('@') > 64 || !EMAIL.test(email)) throw new HttpError(400, 'Enter a valid email address.')
  return email
}

/** Six random digits, each code equally likely: a draw that would favour the low codes is thrown away. */
export function newCode(random: () => number = () => crypto.getRandomValues(new Uint32Array(1))[0]!): string {
  const fair = Math.floor(0x1_0000_0000 / 1_000_000) * 1_000_000
  let draw = random()
  while (draw >= fair) draw = random()
  return String(draw % 1_000_000).padStart(6, '0')
}

/** The id and the address are hashed too, so equal codes have different hashes and one table of a million hashes does not open them all. */
const hashCode = (id: string, email: string, code: string): Promise<string> => hashKey(`${id}:${email}:${code}`)

/** Everything a code needs, or a 503. An address is never told that a code is on its way when none can be sent. */
function requireMail(env: AppEnv): string {
  const key = env.RESEND_API_KEY?.trim()
  if (key) return key
  console.error(JSON.stringify({ auth: 'no_mail_key' }))
  throw new BillingError(503, 'email_unavailable', 'Sign in with email is not available right now. Try again later.')
}

/** POST /v1/auth/email/start. The answer is the same for an address with and without an account, and never has the code. */
export async function startEmail(request: Request, env: AppEnv, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const mailKey = requireMail(env)
  const db = requireDb(env, request)
  const email = normalizeEmail(body.email)
  const [id, code] = [randomHex(16), newCode()]
  if (!(await insertOtp(db, { id, email, hash: await hashCode(id, email, code) }, Date.now()))) {
    throw new BillingError(429, 'too_many_codes', 'Too many codes were sent to this address. Use the last one, or wait before you ask for another.')
  }
  await sendCode(mailKey, email, code)
  return { sent: true, expiresInSeconds: OTP_TTL_MS / 1_000 }
}

/** The text of the email. Never logged, because it holds the code. */
export function codeEmail(code: string): { subject: string; text: string; html: string } {
  const lines = [
    'Enter this code on custosprotocol.com to sign in:',
    'It works once and expires in 10 minutes.',
    'If you did not ask for it, ignore this email. Nobody can sign in without the code, so do not share it.',
    'Custos never asks for a private key or a seed phrase.',
  ] as const
  const p = (text: string) => `<p style="margin:0 0 16px">${text}</p>`
  return {
    subject: 'Your Custos sign in code',
    text: [lines[0], code, ...lines.slice(1), 'Custos Protocol'].join('\n\n'),
    html: '<!doctype html><html lang="en"><body style="margin:0;padding:24px;font-family:Arial,sans-serif;font-size:16px;line-height:1.5;color:#1a060c">'
      + `${p(lines[0])}<p style="margin:0 0 16px;font-size:32px;font-weight:bold;letter-spacing:6px">${code}</p>${lines.slice(1).map(p).join('')}`
      + '<p style="margin:0">Custos Protocol</p></body></html>',
  }
}

async function sendCode(key: string, email: string, code: string): Promise<void> {
  let status = 0
  try {
    status = await withTimeout(async (signal) => {
      const response = await fetch(RESEND_URL, {
        method: 'POST',
        headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
        body: JSON.stringify({ from: SENDER, to: [email], ...codeEmail(code) }),
        redirect: 'manual',
        signal,
      })
      await response.body?.cancel()
      return response.status
    }, SEND_MS, 'email')
  } catch {
    // Reported below. The error itself could name the address.
  }
  if (status >= 200 && status < 300) return
  console.error(JSON.stringify({ auth: 'mail_failed', status }))
  throw new BillingError(502, 'email_not_sent', 'The email could not be sent. Check the address and try again soon.')
}

/** The same answer for a wrong, old, used up and unknown code, so it says nothing about an address. */
const wrongCode = () => new BillingError(400, 'invalid_code', 'That code is wrong, has expired, or was tried too often. Check it, or ask for a new one.')

/**
 * POST /v1/auth/email/verify. Signs in to the account of the address, and creates a free one for an address that has
 * none. With `existingApiKey`, the address is linked to the account of that key instead. Only the primary key can do
 * that: a sign in is as strong as the primary key, so an extra key must not be able to turn itself into one.
 */
export async function verifyEmail(request: Request, env: AppEnv, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const db = requireDb(env, request)
  const email = normalizeEmail(body.email)
  const code = typeof body.code === 'string' ? body.code.trim() : ''
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'code must be the 6 digits from the email.')
  const { existingApiKey } = body
  if (existingApiKey !== undefined && !isApiKey(existingApiKey)) throw new HttpError(400, `existingApiKey must be a Custos API key. ${WALLET_KEY_REFUSED}`)
  // Before the code is used up, so a mistake in the key does not cost a new code.
  const linked = existingApiKey === undefined ? null : requirePrimary(await callerOf(db, existingApiKey, Date.now())).id

  const attempt = await takeOtpAttempt(db, email, Date.now())
  // Hashed also when there is no code, so both take the same work.
  const hash = await hashCode(attempt?.id ?? '', email, code)
  if (!attempt || !sameHash(hash, attempt.code_hash) || !(await consumeOtp(db, attempt.id, Date.now()))) throw wrongCode()

  const accountId = await accountFor(db, email, linked)
  const sessionToken = `${SESSION_PREFIX}${randomHex(32)}`
  const expiresAt = await insertSession(db, { hash: await hashKey(sessionToken), accountId, email }, Date.now())
  const account = await findAccount(db, accountId)
  if (!account) throw unavailable(request)
  return { sessionToken, expiresAt, email, accountId, account: await balanceOf(db, account, true) }
}

async function accountFor(db: Parameters<typeof linkEmail>[0], email: string, linked: string | null): Promise<string> {
  const known = await findEmailAccount(db, email)
  if (known !== null && linked === null) return known
  // The API key of an account made here is not returned: the sign in takes its place, and nobody has seen it.
  const wanted = linked ?? (await createAccount(db, Date.now())).accountId
  const owner = known ?? await linkEmail(db, email, wanted, Date.now())
  if (linked !== null && owner !== linked) {
    throw new BillingError(409, 'email_already_linked', 'This email address belongs to another Custos account, so it was not linked to this API key. Sign in without the key, or use another address.')
  }
  return owner
}

/** POST /v1/auth/logout. A session that is over already gets the same answer. */
export async function logout(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const token = sessionOf(request)
  if (token === null) throw new BillingError(401, 'invalid_session', 'Send the sign in to end as "Authorization: Bearer custos_web_...".')
  await revokeSession(requireDb(env, request), await hashKey(token), Date.now())
  return { signedOut: true }
}
