import { HttpError } from '../http'
import type { AppEnv } from '../types'
import {
  ACCOUNTS_URL, checksFor, DEPOSIT_URL, findPlan, FREE_MAX_KEYS, FREE_MONTHLY_CHECKS, MIN_DEPOSIT_USD, PLANS_URL, PRICE_USD, TERMS_URL, usd, type Plan, type PlanId,
} from './config'
import { findSessionAccount, findTokenAccount } from './authstore'
import { isInternal } from './internal'
import {
  claimReminder, findAccount, findExtraKey, findOpenDeposit, insertAccount, monthOf, reminderDue, type Account, type BillingDb, type Deposit,
} from './store'
import { carriesPayment } from './x402'

export const SEND_AGAIN = 'Do not sign a new payment yet. Send this same request with the same payment header again.'

/** A refusal with a body for programs. Hosted MCP shows `message` only. */
export class BillingError extends HttpError {
  readonly body: Record<string, unknown>

  constructor(status: number, code: string, message: string, extra: Record<string, unknown> = {}) {
    super(status, message)
    this.name = 'BillingError'
    this.body = { error: message, code, ...extra }
  }
}

/** The public part names the account, or the key itself for an extra key. The rest is 256 random bits. */
const API_KEY = /^custos_([0-9a-f]{24})_[0-9a-f]{64}$/
/** A sign in on custosprotocol.com, and the OAuth access token of an MCP client. Both are 256 random bits after the prefix. */
export const SESSION_PREFIX = 'custos_web_'
export const ACCESS_PREFIX = 'custos_oat_'
const SESSION = /^custos_web_[0-9a-f]{64}$/
const ACCESS = /^custos_oat_[0-9a-f]{64}$/
const SITE_BILLING = 'https://custosprotocol.com/billing'

export function randomHex(bytes: number): string {
  return hex(crypto.getRandomValues(new Uint8Array(bytes)))
}

function hex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** A plain hash is enough: the key is random, so there is nothing to guess with a dictionary. */
export async function hashKey(key: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))))
}

/** Looks at every character, so the time does not say how much of the hash matched. */
export function sameHash(a: string, b: string): boolean {
  let diff = a.length ^ b.length
  for (let i = 0; i < a.length; i += 1) diff |= a.charCodeAt(i) ^ b.charCodeAt(i % Math.max(b.length, 1))
  return diff === 0
}

/**
 * A new API key and its public part. Extra keys have the same form, so every client that accepts one accepts both. A
 * rotation passes the public part of the key it replaces, because that part is how callerOf finds the account.
 */
export function newKey(id = randomHex(12)): { id: string; apiKey: string } {
  return { id, apiKey: `custos_${id}_${randomHex(32)}` }
}

export async function createAccount(db: BillingDb, now: number): Promise<{ accountId: string; apiKey: string }> {
  const { id, apiKey } = newKey()
  await insertAccount(db, `acct_${id}`, await hashKey(apiKey), now)
  return { accountId: `acct_${id}`, apiKey }
}

/**
 * The API key or OAuth access token on a request, or null when there is no Authorization header. Anything else in the
 * header is a 401. That includes a website sign in, which only the account routes take (`session`), so it cannot run
 * checks or connect to hosted MCP.
 */
export function apiKeyOf(request: Request, session = false): string | null {
  const header = request.headers.get('Authorization')
  if (header === null || header.trim() === '') return null
  const key = /^Bearer +(\S+)$/i.exec(header.trim())?.[1] ?? ''
  if (API_KEY.test(key) || ACCESS.test(key) || (session && SESSION.test(key))) return key
  throw invalidKey()
}

/** The website sign in on a request, or null when the header holds anything else. */
export function sessionOf(request: Request): string | null {
  const key = /^Bearer +(\S+)$/i.exec((request.headers.get('Authorization') ?? '').trim())?.[1] ?? ''
  return SESSION.test(key) ? key : null
}

export const isAccessToken = (key: string): boolean => ACCESS.test(key)
export const isApiKey = (value: unknown): value is string => typeof value === 'string' && API_KEY.test(value)

/**
 * The caller of a request. `primary` is true for the owner: the primary key, or a sign in with a verified email. It is
 * false for an extra key and for an OAuth connection, which can run checks and read the balance, but cannot pay for
 * anything, manage keys or connect further apps.
 */
export interface Caller {
  account: Account
  primary: boolean
  via: 'key' | 'session' | 'oauth'
  /** The address of a sign in with email, whose mailbox the caller has read. Null for a key and an app. */
  mailbox: string | null
}

/**
 * The account of a well-formed key or token. Unknown, wrong and revoked ones get the same answer. An extra key works only
 * while the active plan allows that many keys: the oldest ones do, and the rest are paused, not deleted.
 */
export async function callerOf(db: BillingDb, key: string, now: number): Promise<Caller> {
  if (ACCESS.test(key)) {
    const account = await findTokenAccount(db, await hashKey(key), now)
    if (!account) throw new BillingError(401, 'invalid_token', 'This connection has expired or was revoked. Connect to Custos again.')
    return { account, primary: false, via: 'oauth', mailbox: null }
  }
  if (SESSION.test(key)) {
    const found = await findSessionAccount(db, await hashKey(key), now)
    if (!found) throw new BillingError(401, 'invalid_session', 'Your sign in has ended. Sign in again.')
    const { session_email: mailbox, ...account } = found
    return { account, primary: true, via: 'session', mailbox }
  }
  const id = API_KEY.exec(key)?.[1] ?? ''
  const own = await findAccount(db, `acct_${id}`)
  const extra = own ? null : await findExtraKey(db, `key_${id}`)
  if (!sameHash(await hashKey(key), own?.key_hash ?? extra?.key.key_hash ?? '0'.repeat(64))) throw invalidKey()
  if (own) return { account: own, primary: true, via: 'key', mailbox: null }
  if (!extra || extra.key.revoked_at !== null) throw invalidKey()
  if (!extraKeyWorks(extra.older, extra.account, now)) throw keyPaused()
  return { account: extra.account, primary: false, via: 'key', mailbox: null }
}

/** `older` is the number of extra keys before this one. The primary key always takes one place. */
export function extraKeyWorks(older: number, account: Account, now: number): boolean {
  return 1 + older < maxKeysOf(account, now)
}

function keyPaused(): BillingError {
  return new BillingError(
    403,
    'api_key_paused',
    'This API key is paused, because the account has no active plan that covers it. It works again when the account has one. ' +
      `The primary API key of the account still works. Plans: ${PLANS_URL}`,
  )
}

/** For what only the owner of the account may do. A leaked extra key must not be able to make or revoke keys, or to open a payment. */
export function requirePrimary(caller: Caller): Account {
  if (caller.primary) return caller.account
  if (caller.via === 'oauth') {
    throw new BillingError(403, 'primary_key_required', `A connected app can run checks and read the balance only. The owner of the account can do this at ${SITE_BILLING}.`)
  }
  throw new BillingError(403, 'primary_key_required', 'Only the primary API key of the account can do this. It is the key that was shown when the account was created.')
}

/** The same refusal on a check. An agent must not read "invalid key" as leave to sign without one. */
export function uncheckedBecause(err: BillingError): BillingError {
  return new BillingError(err.status, String(err.body.code), `${err.message} This request is unchecked. Do not sign it.`)
}

/** For a write that found the access of its caller gone (`SAME_ACCESS`). A code that was used for it is used up. */
export const accessChanged = (): BillingError => new BillingError(
  409, 'access_changed', 'A key, an email address or a sign in of this account was changed by another request at the same moment. Nothing was changed by this one. Read the account again, and try again if you still need it.',
)

function invalidKey(): BillingError {
  return new BillingError(401, 'invalid_api_key', 'Invalid API key. Send it as "Authorization: Bearer custos_...".')
}

export function missingKey(): BillingError {
  return new BillingError(
    401,
    'api_key_required',
    `An API key is required. Create a free account with POST ${ACCOUNTS_URL} and send the key as "Authorization: Bearer <key>". It includes ${FREE_MONTHLY_CHECKS} free checks a month.`,
  )
}

/** The binding, or a 503. Never says why: a missing binding is the operator's problem and is in the log. */
export function requireDb(env: AppEnv, request: Request): BillingDb {
  if (env.BILLING_DB) return env.BILLING_DB
  console.error(JSON.stringify({ billing: 'no_binding' }))
  throw unavailable(request)
}

/**
 * Never says that nothing was charged or credited: a payment on this request may have been sent before, and a caller
 * without one may be asking because an earlier payment is unclear.
 */
export function unavailable(request: Request, extra: Record<string, unknown> = {}): BillingError {
  return new BillingError(
    503,
    'billing_unavailable',
    carriesPayment(request)
      ? `Billing is not available right now, so the state of this payment is unknown. ${SEND_AGAIN}`
      : 'Billing is not available right now. Try again soon.',
    extra,
  )
}

/** A payment that was sent to be settled and is not credited yet, for the balance and for a refused new payment. */
export interface OpenDeposit {
  depositId: string
  amountUsd: string
  /** Only for a plan payment. */
  plan?: PlanId
  status: 'settling' | 'unresolved'
  createdAt: string
  message: string
}

/** The oldest one when there are several. Null when there is none. */
export async function openDepositOf(db: BillingDb, accountId: string): Promise<OpenDeposit | null> {
  return openDepositView(await findOpenDeposit(db, accountId))
}

export function openDepositView(row: Deposit | null): OpenDeposit | null {
  if (!row) return null
  const amountUsd = usd(row.amount_micros)
  const [name, what] = row.plan ? ['payment', ` for the ${row.plan} plan`] : ['deposit', '']
  return {
    depositId: row.payment_id,
    amountUsd,
    ...(row.plan ? { plan: row.plan } : {}),
    status: row.status === 'settling' ? 'settling' : 'unresolved',
    createdAt: new Date(row.created_at).toISOString(),
    // The id is in the text too, because an MCP tool error shows only the text.
    message: `An earlier ${name} of $${amountUsd}${what} is still being confirmed. Do not sign a new payment yet. Read the balance in a minute. ` +
      `If this ${name} is still open then, send its request again with the same payment header. ` +
      `If that does not credit it, contact Custos with this depositId: ${row.payment_id}`,
  }
}

/**
 * Instead of payment terms while a deposit or a plan payment is open. Not a 402: an x402 client answers a 402 by signing, whatever its text
 * says. `refusal` is what was wrong with the payment on this request, when it had one.
 */
export function depositUnconfirmed(open: OpenDeposit, refusal?: string): BillingError {
  return new BillingError(409, 'deposit_unconfirmed', refusal ? `${refusal} ${open.message}` : open.message, { openDeposit: open })
}

/** The plan that is active at `now`, or null. */
export function activePlan(account: Account, now: number): Plan | null {
  return account.plan_expires_at > now ? findPlan(account.plan) : null
}

/** How many API keys work at `now`, with the primary key counted. */
export function maxKeysOf(account: Account, now: number): number {
  return activePlan(account, now)?.maxKeys ?? FREE_MAX_KEYS
}

export interface Remaining {
  /** Only while a plan is active. */
  planChecksRemaining?: number
  freeMonthlyRemaining: number
  prepaidChecks: number
  totalChecksRemaining: number
}

export function remaining(account: Account, now: number): Remaining {
  const free = account.free_month < monthOf(now) ? FREE_MONTHLY_CHECKS : Math.max(0, FREE_MONTHLY_CHECKS - account.free_used)
  const prepaid = checksFor(account.prepaid_micros)
  const planned = activePlan(account, now) ? account.plan_checks : null
  return {
    ...(planned === null ? {} : { planChecksRemaining: planned }),
    freeMonthlyRemaining: free,
    prepaidChecks: prepaid,
    totalChecksRemaining: (planned ?? 0) + free + prepaid,
  }
}

/** When the free checks come back: the first moment of the next UTC month. */
export function freeResetsAt(now: number): string {
  const date = new Date(now)
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)).toISOString()
}

export const iso = (time: number | null): string | null => (time === null ? null : new Date(time).toISOString())

export interface BalanceReminder {
  message: string
  prepaidChecks: number
  lastCheckAt: string | null
}

export function reminderFor(account: Account): BalanceReminder {
  const prepaidChecks = checksFor(account.prepaid_micros)
  const lastCheckAt = iso(account.last_check_at)
  return {
    message: `You have ${prepaidChecks} prepaid Custos ${prepaidChecks === 1 ? 'check' : 'checks'} left and have not ` +
      `${lastCheckAt ? `run a check since ${lastCheckAt.slice(0, 10)}` : 'used them yet'}. Prepaid checks never expire.`,
    prepaidChecks,
    lastCheckAt,
  }
}

/** The reminder when it is due, at most once per 30 days: showing it is what marks it as shown. */
export async function takeReminder(db: BillingDb, account: Account, now: number): Promise<{ account: Account; reminder?: BalanceReminder }> {
  if (!reminderDue(account, now)) return { account }
  const claimed = await claimReminder(db, account.id, now)
  return claimed ? { account: claimed, reminder: reminderFor(claimed) } : { account }
}

export function balanceView(account: Account, now: number): Record<string, unknown> {
  const left = remaining(account, now)
  const plan = activePlan(account, now)
  return {
    accountId: account.id,
    // The counts below stay what they are. They do not limit an internal account.
    ...(isInternal(account) ? { internal: true } : {}),
    plan: plan && { id: plan.id, checksRemaining: account.plan_checks, expiresAt: iso(account.plan_expires_at) },
    planChecksRemaining: left.planChecksRemaining ?? 0,
    maxActiveKeys: plan?.maxKeys ?? FREE_MAX_KEYS,
    freeMonthlyRemaining: left.freeMonthlyRemaining,
    freeMonthlyLimit: FREE_MONTHLY_CHECKS,
    freeResetsAt: freeResetsAt(now),
    prepaidChecks: left.prepaidChecks,
    prepaidUsd: usd(account.prepaid_micros),
    totalChecksRemaining: left.totalChecksRemaining,
    pricePerCheckUsd: PRICE_USD,
    lastCheckAt: iso(account.last_check_at),
    lastReminderAt: iso(account.last_reminder_at),
  }
}

export function newAccountView(created: { accountId: string; apiKey: string }): Record<string, unknown> {
  return {
    ...created,
    freeMonthlyLimit: FREE_MONTHLY_CHECKS,
    pricePerCheckUsd: PRICE_USD,
    minimumDepositUsd: MIN_DEPOSIT_USD,
    depositUrl: DEPOSIT_URL,
    plansUrl: PLANS_URL,
    terms: TERMS_URL,
    note: 'Save the API key now. It is shown once, and Custos stores only a hash of it. Send it as "Authorization: Bearer <key>". It is the primary key of the account. It is not a wallet key: never send Custos a private key or seed phrase.',
  }
}
