import { HttpError } from '../http'
import type { AppEnv } from '../types'
import {
  ACCOUNTS_URL, checksFor, DEPOSIT_URL, FREE_MONTHLY_CHECKS, MIN_DEPOSIT_USD, PRICE_USD, TERMS_URL, usd,
} from './config'
import {
  claimReminder, findAccount, findAccountAndOpenDeposit, findOpenDeposit, insertAccount, monthOf, reminderDue, type Account, type BillingDb, type Deposit,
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

/** The public part names the account. The rest is 256 random bits. */
const API_KEY = /^custos_([0-9a-f]{24})_[0-9a-f]{64}$/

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

export async function createAccount(db: BillingDb, now: number): Promise<{ accountId: string; apiKey: string }> {
  const id = randomHex(12)
  const apiKey = `custos_${id}_${randomHex(32)}`
  await insertAccount(db, `acct_${id}`, await hashKey(apiKey), now)
  return { accountId: `acct_${id}`, apiKey }
}

/** The API key on a request, or null when there is no Authorization header. A header that is not a Custos key is a 401. */
export function apiKeyOf(request: Request): string | null {
  const header = request.headers.get('Authorization')
  if (header === null || header.trim() === '') return null
  const key = /^Bearer +(\S+)$/i.exec(header.trim())?.[1] ?? ''
  if (!API_KEY.test(key)) throw invalidKey()
  return key
}

/** The account of a well-formed key. Unknown accounts and wrong keys get the same answer. */
export async function accountFor(db: BillingDb, key: string): Promise<Account> {
  return checkKey(key, await findAccount(db, accountIdOf(key)))
}

/** The same, with the open deposit as it was at the same moment. */
export async function accountAndOpenDepositFor(db: BillingDb, key: string): Promise<{ account: Account; open: OpenDeposit | null }> {
  const found = await findAccountAndOpenDeposit(db, accountIdOf(key))
  return { account: await checkKey(key, found.account), open: openDepositView(found.open) }
}

const accountIdOf = (key: string): string => `acct_${API_KEY.exec(key)?.[1] ?? ''}`

async function checkKey(key: string, account: Account | null): Promise<Account> {
  if (!sameHash(await hashKey(key), account?.key_hash ?? '0'.repeat(64)) || !account) throw invalidKey()
  return account
}

/** The same refusal on a check. An agent must not read "invalid key" as leave to sign without one. */
export function uncheckedBecause(err: BillingError): BillingError {
  return new BillingError(err.status, String(err.body.code), `${err.message} This request is unchecked. Do not sign it.`)
}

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

/** A deposit that was sent to be settled and is not credited yet, for the balance and for a refused new deposit. */
export interface OpenDeposit {
  depositId: string
  amountUsd: string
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
  return {
    depositId: row.payment_id,
    amountUsd,
    status: row.status === 'settling' ? 'settling' : 'unresolved',
    createdAt: new Date(row.created_at).toISOString(),
    // The id is in the text too, because an MCP tool error shows only the text.
    message: `An earlier deposit of $${amountUsd} is still being confirmed. Do not sign a new payment yet. Read the balance in a minute. ` +
      'If this deposit is still open then, send its request again with the same payment header. ' +
      `If that does not credit it, contact Custos with this depositId: ${row.payment_id}`,
  }
}

/**
 * Instead of payment terms while a deposit is open. Not a 402: an x402 client answers a 402 by signing, whatever its text
 * says. `refusal` is what was wrong with the payment on this request, when it had one.
 */
export function depositUnconfirmed(open: OpenDeposit, refusal?: string): BillingError {
  return new BillingError(409, 'deposit_unconfirmed', refusal ? `${refusal} ${open.message}` : open.message, { openDeposit: open })
}

export interface Remaining {
  freeMonthlyRemaining: number
  prepaidChecks: number
  totalChecksRemaining: number
}

export function remaining(account: Account, now: number): Remaining {
  const free = account.free_month < monthOf(now) ? FREE_MONTHLY_CHECKS : Math.max(0, FREE_MONTHLY_CHECKS - account.free_used)
  const prepaid = checksFor(account.prepaid_micros)
  return { freeMonthlyRemaining: free, prepaidChecks: prepaid, totalChecksRemaining: free + prepaid }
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
  return {
    accountId: account.id,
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
    terms: TERMS_URL,
    note: 'Save the API key now. It is shown once, and Custos stores only a hash of it. Send it as "Authorization: Bearer <key>". It is not a wallet key: never send Custos a private key or seed phrase.',
  }
}
