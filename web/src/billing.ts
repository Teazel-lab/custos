import { bytesToHex, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, type Address } from 'viem'
import { checksFor, MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, parseUsd, PLANS, TRANSFER_CONFIRMATIONS, usd } from '../../api/src/billing/config'
import { proofMessage } from '../../api/src/billing/proof'
import { API_BASE } from './config'
import { walletError, type Eip1193Provider } from './wallet'

/**
 * Accounts, sign in with email, API keys and payments for the billing page and /connect. No DOM here. An API key and a
 * sign in are only ever an argument or a value in memory: nothing in this file writes to browser storage.
 */

/**
 * What a payment may be, written out here and never read from the API. The API sends the same values as payment terms,
 * and the page refuses to sign when they differ, so a tampered answer cannot redirect a payment.
 */
export const PAY_TO = '0x46812349266F3D638871080CdF10e8502DC57d03'
export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const BASE_NETWORK = 'eip155:8453'
export const BASE_CHAIN_ID = 8453
/** The EIP-712 domain of the USDC contract on Base. */
const USDC_DOMAIN = { name: 'USD Coin', version: '2' } as const

/** A signature is valid for as long as the terms say, but never longer than this. */
const MAX_VALID_SECONDS = 300
/** Tolerates a computer clock that runs ahead, as other x402 clients do. */
const BACKDATE_SECONDS = 600
/** A signature with less time left than this is not sent, because it could expire on the way. */
const MIN_LEFT_SECONDS = 10

export const NO_GAS_NOTE = 'With a signed payment, which is the default, you sign one USDC authorization (EIP-3009) for the exact amount, and Coinbase CDP sends it to Base and pays the gas. You need no Base ETH.'
export const TRANSFER_NOTE = 'A smart wallet pays with a normal USDC transfer instead, and every other wallet can choose that too. You sign a message that proves the wallet is yours, then you confirm the transfer in your wallet and pay a small network fee in ETH on Base. This page never sends anything by itself. Custos adds your checks when Base has confirmed the transfer.'
export const NO_KEYS_NOTE = 'Custos never asks for a private key or a seed phrase. A Custos API key is not a wallet key: it cannot sign or move funds.'
export const TERMS_CHECK_NOTE = 'Before your wallet asks you to pay, this page compares the recipient, the token and the network with values that are built into it, and the exact amount with what you chose. If anything differs, it stops and nothing is paid.'
export const BILLING_INTRO = 'Create an account, add prepaid checks or a 30 day plan with USDC on Base, and manage your API keys. Custos returns a safe, warn, or danger verdict before an agent signs.'
export const DEPOSIT_INTRO = 'A prepaid check costs $0.005, so $1 buys 200 checks. The minimum deposit is $1. Prepaid checks never expire.'
export const PLANS_INTRO = 'You pay once for 30 days, and a plan does not renew by itself. Plan checks are used first, then the free monthly checks, then prepaid checks. Plan checks that are left when the plan ends are gone.'
export const APPS_INTRO = 'An app that you approved, such as Claude or ChatGPT, can run checks with your account and read its usage. If you do not trust one any more, disconnect them all here, then connect the ones you want again.'
export const ROTATE_NOTE = 'Rotate a key to get a new secret for it. The old secret stops working at once, with no grace period, because a key that leaked must not keep working. The checks, the plan and the name of the key stay the same.'
export const EMAILS_INTRO = 'The addresses that can sign in to this account. The first one, which has been here longest, is the one that confirms: it gets the 6 digit code to change or remove an address, to rotate the primary key, to sign out everywhere and to recover the account. So nobody can do that with an address they added later. A new address also needs a code of its own.'
export const NO_EMAIL_NOTE = 'This account has no email address, so its primary API key is all there is: whoever has that key can replace it and lock you out for good. To add an address, sign out, sign in with email, and enter this key under "Link an account you already have". Do it before a key leaks, because the first address on an account is the one that confirms changes.'
export const SIGN_OUT_ALL_INTRO = 'End every website sign in, on this device too, and the access of every connected app. Each device and each app has to sign in again. If the account has an email address, we send it a code first. API keys keep working: rotate or revoke those under API keys.'
export const RECOVER_INTRO = 'Use this when your primary key leaked or somebody else is in your account. In one step it replaces the primary key, removes every email address except the one that has been here longest, ends every website sign in and disconnects every app. If the account has an email address, we send it a code first. Extra API keys, your checks and your plan stay.'
export const LEAK_NOTE = 'If your primary key leaked, press Recover account. Then revoke the extra API keys that you do not know and rotate the ones you do, because whoever had the primary key may have made or rotated some. Last, check that your new primary key works, and add back the email addresses and apps that you want.'
/** For /docs, with the notes above. */
export const ACCOUNT_API_NOTES = [
  'If the account has an email address, five actions need a 6 digit code: rotating the primary key, signing out everywhere, recovering the account, and changing or removing an address. POST /v1/account/code with the action rotate, sign_out, recover, change or remove sends it to the address that has been on the account longest. A primary key alone is not enough, and neither is an address that was added later. Use the code with the same key or sign in that asked for it. An account without an address needs no code, because its primary key is all it has.',
  'To rotate a key, send POST /v1/account/keys/primary/rotate with the code, or put the id of an extra key in place of primary, which needs no code. The answer has the new key, once. If you need time to move your agents over, add a second extra key on a plan that allows it, switch to that one, then revoke the first.',
  'GET /v1/account/emails lists the addresses of the account. POST /v1/account/emails/change and POST /v1/account/emails/remove use the code, and a change also needs the code that goes to the new address. To remove the last address you also need the primary API key, so nobody locks themselves out by accident. An account without an address still opens with its primary API key.',
  'POST /v1/account/recover is for a leaked primary key. In one step it returns a new primary key, removes every other address, and ends all website sign ins and connected apps, so nobody can get back in between two steps. Extra keys stay.',
  'POST /v1/auth/logout/all signs out everywhere. It ends website sign ins and the access and refresh tokens of connected apps. API keys stay valid, because they are credentials that you put into your own agents and not sign ins.',
] as const
export const KEY_MEMORY_NOTE = 'This page keeps your sign in and your API key in memory only. They are gone when you reload or close the tab.'

type Json = Record<string, unknown>
const record = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {})
export const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null)
const count = (value: unknown): number | null => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null)
const sameAddress = (value: unknown, expected: string): boolean => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()

// ---------------------------------------------------------------- API

interface Answer { status: number; headers: Headers; body: Json }

/** An answer of the API that is not a success. */
export class BillingApiError extends Error {
  constructor(readonly status: number, message: string, readonly code: string | null, readonly openDeposit: OpenDeposit | null) {
    super(message)
    this.name = 'BillingApiError'
  }
}

async function call(method: string, path: string, options: { key?: string; body?: Json; payment?: string; keepalive?: boolean } = {}): Promise<Answer> {
  const response = await fetch(`${API_BASE}${path}`, {
    method,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.key ? { authorization: `Bearer ${options.key}` } : {}),
      ...(options.payment ? { 'PAYMENT-SIGNATURE': options.payment } : {}),
    },
    ...(options.body ? { body: JSON.stringify(options.body) } : {}),
    cache: 'no-store',
    credentials: 'omit',
    // The key and the payment go to the API and to no other host.
    redirect: 'error',
    ...(options.keepalive ? { keepalive: true } : {}),
  })
  return { status: response.status, headers: response.headers, body: record(await response.json().catch(() => null)) }
}

function failure({ status, body }: Answer): BillingApiError {
  return new BillingApiError(status, text(body.error) ?? `The Custos API answered with status ${status}.`, text(body.code), parseOpenDeposit(body.openDeposit))
}

export async function ask(...args: Parameters<typeof call>): Promise<Json> {
  const answer = await reach(...args)
  if (answer.status !== 200 && answer.status !== 201) throw failure(answer)
  return answer.body
}

async function reach(...args: Parameters<typeof call>): Promise<Answer> {
  try {
    return await call(...args)
  } catch {
    throw new Error('The Custos API could not be reached. Check your connection and try again.')
  }
}

const unexpected = () => new Error('The Custos API gave an answer this page does not understand. Reload the page and try again.')

export interface OpenDeposit { depositId: string; message: string }

function parseOpenDeposit(value: unknown): OpenDeposit | null {
  const { depositId, message } = record(value)
  if (value === undefined || value === null) return null
  // Something is open even when its details cannot be read, so this must not look like "nothing is open".
  return { depositId: text(depositId) ?? '', message: text(message) ?? 'An earlier payment is still being confirmed. Do not sign a new payment yet.' }
}

export interface KeyView { id: string; name: string; primary: boolean; status: string; createdAt: string | null }

export interface AccountView {
  accountId: string
  /** False for an extra key, which cannot pay for anything or manage keys. */
  primary: boolean
  /** An internal account of Custos. Its checks are not charged and do not run out. Shown here, and never set here. */
  internal: boolean
  plan: { id: string; checksRemaining: number; expiresAt: string } | null
  maxKeys: number
  freeRemaining: number
  freeLimit: number
  freeResetsAt: string
  prepaidChecks: number
  prepaidUsd: string
  totalChecks: number
  keys: KeyView[]
  openDeposit: OpenDeposit | null
  reminder: string | null
}

function parseKeys(value: unknown): KeyView[] {
  if (!Array.isArray(value)) return []
  return value.map(record).flatMap((item) => {
    const [id, name] = [text(item.id), text(item.name)]
    return id && name ? [{ id, name, primary: item.primary === true, status: text(item.status) ?? 'active', createdAt: text(item.createdAt) }] : []
  })
}

export function parseAccount(body: Json): AccountView {
  const plan = record(body.plan)
  const [accountId, planId, expiresAt, freeResetsAt] = [text(body.accountId), text(plan.id), text(plan.expiresAt), text(body.freeResetsAt)]
  const [freeRemaining, prepaidChecks, totalChecks] = [count(body.freeMonthlyRemaining), count(body.prepaidChecks), count(body.totalChecksRemaining)]
  if (!accountId || !freeResetsAt || freeRemaining === null || prepaidChecks === null || totalChecks === null) throw unexpected()
  return {
    accountId,
    primary: Array.isArray(body.apiKeys),
    internal: body.internal === true,
    plan: planId && expiresAt ? { id: planId, checksRemaining: count(plan.checksRemaining) ?? 0, expiresAt } : null,
    maxKeys: count(body.maxActiveKeys) ?? 1,
    freeRemaining,
    freeLimit: count(body.freeMonthlyLimit) ?? 25,
    freeResetsAt,
    prepaidChecks,
    prepaidUsd: text(body.prepaidUsd) ?? '0.00',
    totalChecks,
    keys: parseKeys(body.apiKeys),
    openDeposit: parseOpenDeposit(body.openDeposit),
    reminder: text(record(body.balanceReminder).message),
  }
}

const API_KEY = /^custos_[0-9a-f]{24}_[0-9a-f]{64}$/

/** A pasted API key. Anything else is refused here and never sent, because it could be a wallet key. */
export function pastedKey(raw: string): string {
  const key = raw.trim().replace(/^Bearer\s+/i, '')
  if (!key) throw new Error('Paste your Custos API key first.')
  if (!API_KEY.test(key)) throw new Error('That is not a Custos API key, so it was not sent. A Custos API key starts with custos_. Never paste a private key or a seed phrase here.')
  return key
}

function newKey(body: Json): string {
  const key = text(body.apiKey)
  if (!key || !API_KEY.test(key)) throw unexpected()
  return key
}

export const createAccount = async (): Promise<string> => newKey(await ask('POST', '/v1/accounts', { body: {} }))
export const fetchAccount = async (key: string): Promise<AccountView> => parseAccount(await ask('GET', '/v1/account', { key }))

/** A sign in on this site. The token works like the primary API key on the account routes, for seven days or until logout. */
export interface EmailSession { token: string; email: string; expiresAt: string; account: AccountView }

export async function startEmailSignIn(email: string): Promise<void> {
  await ask('POST', '/v1/auth/email/start', { body: { email } })
}

/** `existingKey` links the address to the account of that key. */
export async function verifyEmailCode(email: string, code: string, existingKey: string | null): Promise<EmailSession> {
  const body = await ask('POST', '/v1/auth/email/verify', { body: { email, code, ...(existingKey ? { existingApiKey: existingKey } : {}) } })
  const [token, address, expiresAt] = [text(body.sessionToken), text(body.email), text(body.expiresAt)]
  if (!token || !/^custos_web_[A-Za-z0-9_-]{43,}$/.test(token) || !address || !expiresAt) throw unexpected()
  return { token, email: address, expiresAt, account: parseAccount(record(body.account)) }
}

/** `isLeaving` lets the request finish after the page is gone. */
export async function logout(token: string, isLeaving = false): Promise<void> {
  await ask('POST', '/v1/auth/logout', { key: token, keepalive: isLeaving })
}

export async function fetchKeys(key: string): Promise<{ keys: KeyView[]; maxKeys: number }> {
  const body = await ask('GET', '/v1/account/keys', { key })
  if (!Array.isArray(body.keys)) throw unexpected()
  return { keys: parseKeys(body.keys), maxKeys: count(body.maxActiveKeys) ?? 1 }
}

export interface CreatedKey { id: string; name: string; apiKey: string }

export async function createKey(key: string, name: string): Promise<CreatedKey> {
  const body = await ask('POST', '/v1/account/keys', { key, body: name.trim() ? { name: name.trim() } : {} })
  return { id: text(body.id) ?? '', name: text(body.name) ?? 'API key', apiKey: newKey(body) }
}

/** What needs a code from the mailbox of the owner, next to the changes of an address. */
export type OwnerAction = 'rotate' | 'sign_out' | 'recover'

/** Sends the code for an action to the address that has been on the account longest. Returns that address. */
export async function sendOwnerCode(key: string, action: OwnerAction): Promise<string> {
  return sentTo(await ask('POST', '/v1/account/code', { key, body: { action } }))
}

function sentTo(body: Json): string {
  const address = text(body.sentTo)
  if (!address) throw unexpected()
  return address
}

const codeBody = (code: string | null): Json => (code === null ? {} : { code })

/** The API said no, so nothing changed. Anything else, also an answer that cannot be read, leaves it open whether the key is new. */
async function newSecret<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof BillingApiError && err.status < 500) throw err
    throw new Error('No clear answer arrived, so the key may be rotated already, and its new secret would be lost. Refresh the account. If the old key no longer works, sign in with email and rotate it again.')
  }
}

/** `id` is `primary` or the id of an extra key. The old secret is dead when this answers. `code` is for the primary key of an account with an email address. */
export const rotateKey = (key: string, id: string, code: string | null = null): Promise<CreatedKey> => newSecret(async () => {
  const body = await ask('POST', `/v1/account/keys/${encodeURIComponent(id)}/rotate`, { key, body: codeBody(code) })
  return { id, name: text(body.name) ?? 'API key', apiKey: newKey(body) }
})

export interface Recovered { apiKey: string; emailsRemoved: number; sessions: number; apps: number }

/** A new primary key, no other address, no sign in and no app, all at once. */
export const recoverAccount = (key: string, code: string | null): Promise<Recovered> => newSecret(async () => {
  const body = await ask('POST', '/v1/account/recover', { key, body: codeBody(code) })
  return { apiKey: newKey(body), emailsRemoved: count(body.emailsRemoved) ?? 0, sessions: count(body.sessionsEnded) ?? 0, apps: count(body.appsDisconnected) ?? 0 }
})

export async function revokeKey(key: string, id: string): Promise<void> {
  await ask('DELETE', `/v1/account/keys/${encodeURIComponent(id)}`, { key })
}

/** Ends the access of every app the owner approved. Returns how many there were. */
export async function disconnectApps(key: string): Promise<number> {
  const ended = count((await ask('DELETE', '/v1/account/connections', { key })).disconnected)
  if (ended === null) throw unexpected()
  return ended
}

/** Ends every website sign in and every connected app. API keys stay. */
export async function signOutEverywhere(key: string, code: string | null): Promise<{ sessions: number; apps: number }> {
  const body = await ask('POST', '/v1/auth/logout/all', { key, body: codeBody(code) })
  const [sessions, apps] = [count(body.sessionsEnded), count(body.appsDisconnected)]
  if (body.signedOut !== true || sessions === null || apps === null) throw unexpected()
  return { sessions, apps }
}

// ---------------------------------------------------------------- email addresses

export interface AccountEmail { email: string; addedAt: string | null }

function parseEmails(body: Json): AccountEmail[] {
  if (!Array.isArray(body.emails)) throw unexpected()
  return body.emails.map(record).flatMap((item) => {
    const email = text(item.email)
    return email ? [{ email, addedAt: text(item.addedAt) }] : []
  })
}

/** The address that has been on the account longest comes first. It is the one that gets the codes. */
export const fetchEmails = async (key: string): Promise<AccountEmail[]> => parseEmails(await ask('GET', '/v1/account/emails', { key }))

/** Asks for the codes. `newEmail` is null for a removal. Returns the address of the account that got one. */
export async function sendEmailCodes(key: string, { email, newEmail }: { email: string; newEmail: string | null }): Promise<string> {
  return sentTo(await ask('POST', '/v1/account/code', { key, body: { action: newEmail === null ? 'remove' : 'change', email, ...(newEmail === null ? {} : { newEmail }) } }))
}

/** `code` is from the mailbox that has been on the account longest and `newCode` from the new one. Returns the addresses afterwards. */
export async function changeAccountEmail(key: string, change: { email: string; newEmail: string; code: string; newCode: string }): Promise<AccountEmail[]> {
  return parseEmails(await ask('POST', '/v1/account/emails/change', { key, body: { ...change } }))
}

/** `existingKey` is the primary API key, which the API asks for before the last address goes. */
export async function removeAccountEmail(key: string, change: { email: string; code: string; existingKey: string | null }): Promise<AccountEmail[]> {
  const { existingKey, ...body } = change
  return parseEmails(await ask('POST', '/v1/account/emails/remove', { key, body: { ...body, ...(existingKey ? { existingApiKey: existingKey } : {}) } }))
}

export interface PlanView {
  id: string
  name: string
  description: string
  priceMicros: number
  periodDays: number
  checks: number
  maxKeys: number
  checksPerMinute: number
  perAccount: boolean
}

export function parsePlans(body: Json): PlanView[] {
  if (!Array.isArray(body.plans) || body.plans.length === 0) throw unexpected()
  return body.plans.map(record).map((plan) => {
    const rate = record(plan.rateLimit)
    const [id, name, atomic] = [text(plan.id), text(plan.name), text(plan.amountAtomic)]
    const [periodDays, checks, maxKeys, checksPerMinute] = [count(plan.periodDays), count(plan.checks), count(plan.maxActiveKeys), count(rate.checksPerMinute)]
    if (!id || !name || !atomic || !/^[1-9]\d{0,12}$/.test(atomic) || periodDays === null || checks === null || maxKeys === null || checksPerMinute === null) throw unexpected()
    const priceMicros = Number(atomic)
    // The price that is shown is the price that is signed. The API must not name two.
    if (plan.priceUsd !== usd(priceMicros)) throw unexpected()
    return { id, name, description: text(plan.description) ?? '', priceMicros, periodDays, checks, maxKeys, checksPerMinute, perAccount: rate.per === 'account' }
  })
}

export const fetchPlans = async (): Promise<PlanView[]> => parsePlans(await ask('GET', '/v1/plans'))

// ---------------------------------------------------------------- amounts

/** The deposit in micro USD, by the same rules as the API. Throws a readable message. */
export function depositMicros(raw: string): number {
  const micros = parseUsd(raw.trim())
  if (micros === null) throw new Error('Enter a dollar amount such as 5 or 2.50.')
  if (micros < MIN_DEPOSIT_MICROS) throw new Error('The minimum deposit is $1.')
  if (micros > MAX_DEPOSIT_MICROS) throw new Error('The largest deposit is $1,000,000.')
  return micros
}

/** "$29" or "$2.50". */
export function dollars(micros: number): string {
  const [whole, fraction] = usd(micros).split('.')
  return `$${Number(whole).toLocaleString('en-US')}${fraction === '00' ? '' : `.${fraction}`}`
}

/** "4 January 2027", in UTC. */
export function day(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : date.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })
}

export const number = (value: number): string => value.toLocaleString('en-US')
/** The counts of an internal account do not limit it, so /billing and /connect do not show them as what is left. */
export const checksLeft = (account: AccountView): string =>
  account.internal ? 'Unlimited. This is an internal account, and its checks are not charged.' : number(account.totalChecks)
export const usdcText = (micros: bigint): string => `${formatUnits(micros, 6)} USDC`
export const checksText = (micros: number): string => `${dollars(micros)} buys ${number(checksFor(micros))} checks at $0.005 per check.`
export const txUrl = (hash: string): string => `https://basescan.org/tx/${hash}`

/** Reads USDC through the wallet's own Base connection. The wallet must be on Base. */
export async function readUsdc(provider: Eip1193Provider, account: Address): Promise<bigint> {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'balanceOf', args: [account] })
  const result = await provider.request({ method: 'eth_call', params: [{ to: USDC_BASE, data }, 'latest'] })
  if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) throw new Error('The wallet did not return a USDC balance.')
  return BigInt(result)
}

// ---------------------------------------------------------------- x402 version 2

/** The terms are not the ones this page may pay. `nothing` says what did not happen. */
export class TermsRefused extends Error {
  constructor(what: string, nothing = 'Nothing was signed.') {
    super(`${what} ${nothing} Do not pay, and contact Custos if this happens again.`)
    this.name = 'TermsRefused'
  }
}

export function encodeHeader(value: unknown): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
}

/** Takes base64url too, with or without padding. What is inside is compared with the constants either way. */
export function decodeHeader(header: string): Json {
  const base64 = header.trim().replaceAll('-', '+').replaceAll('_', '/')
  return record(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(base64), (char) => char.charCodeAt(0)))))
}

/**
 * The version 2 terms of a 402, from the PAYMENT-REQUIRED header. A body is read only when it has version 2 terms
 * itself: the version 1 body of the API names the network in another way, so it could not be compared exactly.
 */
export function readTerms(header: string | null, body: unknown): Json {
  let terms = record(body)
  if (header !== null) {
    try {
      terms = decodeHeader(header)
    } catch {
      throw new TermsRefused('The payment terms could not be read.')
    }
  }
  if (terms.x402Version !== 2) throw new TermsRefused('The API sent no x402 version 2 payment terms.')
  return terms
}

export interface Requirement {
  scheme: 'exact'
  network: string
  asset: string
  payTo: string
  amount: string
  maxTimeoutSeconds: number
  extra: { name: string; version: string }
}

/** Compares where the money goes with the constants above, and how much it is with what the user chose. */
function compareTerms({ network, asset, payTo, amount }: Json, expectedMicros: number, nothing?: string): void {
  if (network !== BASE_NETWORK) throw new TermsRefused('The payment terms name another network than Base.', nothing)
  if (!sameAddress(asset, USDC_BASE)) throw new TermsRefused('The payment terms name another token than USDC on Base.', nothing)
  if (!sameAddress(payTo, PAY_TO)) throw new TermsRefused('The payment terms name another recipient than the Custos wallet.', nothing)
  if (!Number.isSafeInteger(expectedMicros) || expectedMicros < MIN_DEPOSIT_MICROS || amount !== String(expectedMicros)) {
    throw new TermsRefused(`The payment terms do not ask for exactly ${dollars(expectedMicros)}.`, nothing)
  }
}

/** Checks the terms of a 402. The result is built from the constants. */
export function verifyTerms(terms: Json, expectedMicros: number): Requirement {
  if (!Array.isArray(terms.accepts) || terms.accepts.length !== 1) throw new TermsRefused('The payment terms do not name exactly one way to pay.')
  const offer = record(terms.accepts[0])
  if (offer.scheme !== 'exact') throw new TermsRefused('The payment terms use another payment scheme.')
  compareTerms(offer, expectedMicros)
  const { name = USDC_DOMAIN.name, version = USDC_DOMAIN.version } = record(offer.extra)
  if (name !== USDC_DOMAIN.name || version !== USDC_DOMAIN.version) throw new TermsRefused('The payment terms name another signing domain than USDC on Base.')
  const seconds = offer.maxTimeoutSeconds
  if (typeof seconds !== 'number' || !Number.isInteger(seconds) || seconds <= MIN_LEFT_SECONDS) throw new TermsRefused('The payment terms have no usable time limit.')
  return {
    scheme: 'exact',
    network: BASE_NETWORK,
    asset: USDC_BASE,
    payTo: PAY_TO,
    amount: String(expectedMicros),
    maxTimeoutSeconds: seconds,
    extra: { ...USDC_DOMAIN },
  }
}

/** The EIP-3009 message, as text, because that is how x402 carries it. */
export interface Authorization { from: Address; to: string; value: string; validAfter: string; validBefore: string; nonce: string }

export function buildAuthorization(from: Address, requirement: Requirement, nowMs = Date.now()): Authorization {
  const now = Math.floor(nowMs / 1000)
  return {
    from: getAddress(from),
    to: PAY_TO,
    value: requirement.amount,
    validAfter: String(now - BACKDATE_SECONDS),
    validBefore: String(now + Math.min(requirement.maxTimeoutSeconds, MAX_VALID_SECONDS)),
    nonce: bytesToHex(crypto.getRandomValues(new Uint8Array(32))),
  }
}

/** For eth_signTypedData_v4. The contract, the chain and the domain are the constants above. */
export function transferTypedData(message: Authorization) {
  return {
    types: {
      EIP712Domain: [
        { name: 'name', type: 'string' },
        { name: 'version', type: 'string' },
        { name: 'chainId', type: 'uint256' },
        { name: 'verifyingContract', type: 'address' },
      ],
      TransferWithAuthorization: [
        { name: 'from', type: 'address' },
        { name: 'to', type: 'address' },
        { name: 'value', type: 'uint256' },
        { name: 'validAfter', type: 'uint256' },
        { name: 'validBefore', type: 'uint256' },
        { name: 'nonce', type: 'bytes32' },
      ],
    },
    primaryType: 'TransferWithAuthorization' as const,
    domain: { ...USDC_DOMAIN, chainId: BASE_CHAIN_ID, verifyingContract: USDC_BASE },
    message,
  }
}

/** The PAYMENT-SIGNATURE header. */
export function paymentHeader(accepted: Requirement, authorization: Authorization, signature: string, resource?: unknown): string {
  return encodeHeader({ x402Version: 2, ...(resource ? { resource } : {}), accepted, payload: { signature, authorization } })
}

// ---------------------------------------------------------------- direct transfers

/** The fields of a claim that show whose wallet it is. The API builds the text again and checks the signature. */
type Proof = { from: Address; nonce: string; issuedAt: string; signature: string }

/** The API is ready to credit the transfer, and means the same transfer as this page. Throws before the wallet is asked to pay. */
export function verifyTransferTerms(terms: Json, expectedMicros: number): void {
  if (terms.status !== 'ready') throw unexpected()
  compareTerms({ ...terms, amount: terms.amountAtomic }, expectedMicros, 'Nothing was paid.')
}

/** The calldata of transfer(address,uint256), to the constant above. */
export const transferData = (micros: number): string =>
  encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [PAY_TO, BigInt(micros)] })

/**
 * The transaction hash in the pasted link of an explorer. A hash alone is refused here and never sent, because a private
 * key looks exactly the same.
 */
export function pastedTransaction(raw: string): string {
  const hash = /^https?:\/\/\S+\/tx\/(0x[0-9a-fA-F]{64})(?:[/?#]\S*)?$/.exec(raw.trim())?.[1]
  if (!hash) throw new Error('Paste the link of the transfer on BaseScan. It starts with https://basescan.org/tx/. Nothing was sent to Custos.')
  return hash.toLowerCase()
}

// ---------------------------------------------------------------- payments

export type Order = { kind: 'deposit'; micros: number } | { kind: 'plan'; plan: PlanView }
/** How an order is paid: with a signature that Coinbase CDP settles (x402), or with a transfer that the wallet itself sends. */
export type Method = 'signed' | 'transfer'

const orderMicros = (order: Order): number => (order.kind === 'plan' ? order.plan.priceMicros : order.micros)
const orderRequest = (order: Order): [string, Json] =>
  order.kind === 'plan' ? ['/v1/subscribe', { plan: order.plan.id }] : ['/v1/deposit', { amountUsd: usd(order.micros) }]

/** Whether two orders buy the same. */
const isSameOrder = (a: Order, b: Order): boolean => (a.kind === 'plan' ? b.kind === 'plan' && a.plan.id === b.plan.id : b.kind === 'deposit' && a.micros === b.micros)

/** A transfer that moved USDC, or may have, and is not credited. */
export interface Unclaimed {
  /** What it paid for. Null when only its owner knows that: a claim is final, so this page must not guess. */
  order: Order | null
  /** Null when the wallet did not tell it. */
  txHash: string | null
}

export type Outcome =
  /** `isOld`: a transfer that was credited before this question. */
  | { state: 'paid'; order: Order; checks: number | null; txHash: string | null; isOld?: boolean }
  /**
   * A clear no. This payment is over, and a new one may be made. `isSignature`: the signature of this wallet was not
   * accepted. `txHash` is there for a transfer.
   */
  | { state: 'refused'; order: Order; message: string; isSignature?: boolean; txHash?: string }
  /**
   * Nobody knows this transfer: Base does not and the user gave it up, or the wallet did not say whether it sent it. A new
   * payment may be made, once the user has looked in the wallet.
   */
  | { state: 'unknown'; order: Order; message: string; txHash?: string }
  /** It may have gone through. No new payment until the API gives a clear answer about this one. */
  | { state: 'pending'; order: Order; message: string; txHash?: string }
  /** Another payment of the account is not confirmed yet. */
  | { state: 'open'; order: Order; message: string; openDeposit: OpenDeposit }

export type Step = 'wallet' | 'terms' | 'sign' | 'settle' | 'prove' | 'ready' | 'send' | 'confirm' | 'recheck'
/** How far Base is with a transfer. Only for the step `confirm`. */
export interface Progress { txHash: string; confirmations: number; needed: number }
type OnStep = (step: Step, progress?: Progress) => void

/** The wallet as the payment flow needs it. */
export interface Signer {
  /** Puts the wallet on Base and checks that it holds enough USDC. Returns the account that will sign. */
  prepare(micros: number): Promise<Address>
  sign(account: Address, typedData: ReturnType<typeof transferTypedData>): Promise<string>
  /** Signs a text that proves whose wallet it is. It moves nothing. */
  prove(account: Address, message: string): Promise<string>
  /** Sends a transaction with this calldata to the USDC contract, which the user confirms in the wallet. Returns its hash. */
  send(account: Address, data: string): Promise<string>
}

interface SignedPayment { order: Order; key: string; header: string; depositId: string; txHash?: undefined; isClaim?: undefined }
/** `isClaim`: this page did not send it, so `order` is only what the user says. `isMissing`: Base did not know it when it last answered. */
interface SentTransfer { order: Order; key: string; proof: Proof; txHash: string; isClaim?: boolean; isMissing?: boolean }
/** No outcome yet. `isMissing`: the API could ask Base, and Base does not know the transfer. */
interface Waiting { state: 'waiting'; message: string; isMissing?: boolean }

export interface Payments {
  busy(): boolean
  /** The payment that was sent and has no clear answer yet. `txHash` is there for a transfer, which can be claimed later too. */
  pending(): { order: Order; txHash?: string; isClaim?: boolean } | null
  /** The transfers that are not credited as far as this page knows, the newest last. The claim form starts with that one. */
  unclaimed(): readonly Unclaimed[]
  /** Pays with a signature (x402). */
  pay(order: Order, key: string, onStep?: OnStep): Promise<Outcome>
  /** Pays with a normal USDC transfer, for `accountId`, which is the account of `key`. */
  transfer(order: Order, key: string, accountId: string, onStep?: OnStep): Promise<Outcome>
  /** Claims a transfer that was sent before, by its link. Takes the place of a pending transfer, which is then one of `unclaimed`. */
  claim(order: Order, key: string, accountId: string, link: string, onStep?: OnStep): Promise<Outcome>
  /** Asks again about the pending payment: with the same signature, or for the same transfer. It cannot be charged twice. */
  resend(onStep?: OnStep): Promise<Outcome>
  /** Gives up a pending transfer that was cancelled in the wallet. Asks once more first, and keeps it when Base has it or nobody can tell. */
  drop(onStep?: OnStep): Promise<Outcome>
  /** The account has a new primary key, so the pending payment is asked about with that one. It belongs to the account and not to the key. */
  rekey(key: string): void
  /** Stops waiting for the pending payment, for a user who signs out. A transfer can still be claimed. */
  forget(): void
}

export const CLAIM_TITLE = 'Already sent a USDC transfer?'
export const FORGET_LABEL = 'Forget this transfer'
const RESEND_NOTE = 'Do not sign a new payment. This page still has the one you signed: wait a minute, then press "Check payment status" to send it again. One signature can never be charged twice.'
const RECLAIM_NOTE = 'Do not send another transfer. This page still has the one you sent: wait a minute, then press "Check payment status".'
const MISSING_NOTE = `If your wallet shows the transfer with another hash, for example because it was sped up, claim that one under "${CLAIM_TITLE}". If your wallet shows it as cancelled, press "${FORGET_LABEL}".`
const DROPPED_NOTE = `Base does not know this transfer, so this page no longer waits for it. Look in your wallet before you pay again. If it shows the transfer as sent or still waiting, do not pay again, because both would be charged. The link of the transfer stays under "${CLAIM_TITLE}", where you can claim it for 7 days after it was sent.`
const UNSURE_NOTE = `If your wallet shows the transfer as sent, do not send it again. Claim it under "${CLAIM_TITLE}".`
/** Asked before a new payment while a transfer is not credited. */
export const PAY_AGAIN = `A transfer from before is not credited, and it may have been sent. Look in your wallet first. If it shows the transfer as sent, press Cancel and claim it under "${CLAIM_TITLE}", because a new payment is charged on top of it. Pay again?`
/**
 * Asked before a transfer of exactly the price of a plan is claimed as prepaid checks, because that cannot be undone. Null
 * for every other claim. The prices are known without the list of the API too.
 */
export function prepaidQuestion(order: Order, plans: PlanView[] | null): string | null {
  if (order.kind === 'plan') return null
  const plan = (plans ?? PLANS).find((item) => item.priceMicros === order.micros)
  return plan
    ? `${dollars(order.micros)} is the price of the ${plan.name} plan. Claimed as prepaid checks, this transfer gives you ${number(checksFor(order.micros))} checks and no plan, and that cannot be changed later. If you paid for the plan, press Cancel and choose the ${plan.name} plan. Claim it as prepaid checks?`
    : null
}

const LOST = 'The connection was lost, so the state of this payment is unknown.'
/** For a 404: an API from before direct transfers. */
const NOT_THERE = 'The Custos API does not take USDC transfers right now.'

/**
 * When the page asks the API about a transfer. The confirmations take about 20 seconds, and the API takes 10 payment
 * requests a minute from one address.
 */
const FIRST_LOOK_MS = 15_000
const NEXT_LOOK_MS = 7_000
const LOOKS = 20

const sleep = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms) })

/** `wait` is for tests. */
export function createPayments(signer: Signer, accepted: () => boolean, wait = sleep): Payments {
  let busy = false
  let pending: SignedPayment | SentTransfer | null = null
  let unclaimed: Unclaimed[] = []

  /** Puts a transfer at the end of the list. For a claim, what it paid for is only known when this page knew it before. */
  const keep = ({ order, txHash, isClaim }: { order: Order; txHash: string | null; isClaim?: boolean }): void => {
    const known = isClaim ? unclaimed.find((item) => item.txHash === txHash)?.order ?? null : order
    unclaimed = [...unclaimed.filter((item) => item.txHash !== txHash), { order: known, txHash }]
  }
  /** It is credited, or there is nothing to credit. */
  const release = (txHash: string | null): void => { unclaimed = unclaimed.filter((item) => item.txHash !== txHash) }

  /** Taken before the first await, so a double click cannot start a second payment. */
  const locked = async (run: () => Promise<Outcome>): Promise<Outcome> => {
    if (busy) throw new Error('A payment is already in progress. Finish it first.')
    busy = true
    try {
      return await run()
    } finally {
      busy = false
    }
  }

  const requireFree = (isFree: boolean) => {
    if (!accepted()) throw new Error('Accept the Terms of Use and the Privacy Policy first.')
    if (!isFree) throw new Error('Your last payment is not confirmed yet. Do not sign a new one.')
  }

  const readyWallet = async (micros: number, onStep: OnStep): Promise<Address> => {
    onStep('wallet')
    const account = await signer.prepare(micros)
    if (!isAddress(account)) throw new Error('The wallet did not return an account.')
    return getAddress(account)
  }

  const isCredited = ({ status, body }: Answer): boolean => status === 200 && /^(?:already_)?(?:credited|activated)$/.test(text(body.status) ?? '')

  const settle = async (sent: SignedPayment): Promise<Outcome> => {
    const { order } = sent
    const [path, body] = orderRequest(order)
    const unclear = (message: string): Outcome => ({ state: 'pending', order, message: `${message} ${RESEND_NOTE}` })
    let answer: Answer
    try {
      answer = await call('POST', path, { key: sent.key, body, payment: sent.header })
    } catch {
      return unclear(LOST)
    }
    if (isCredited(answer)) {
      pending = null
      return { state: 'paid', order, checks: count(answer.body.checks), txHash: receiptHash(answer) }
    }
    const error = failure(answer)
    // The API answers 402 to a payment only when it moved no money, and never while another one is open.
    if (answer.status === 402) {
      pending = null
      return { state: 'refused', order, message: `${error.message} This payment was not taken.`, ...(isSignatureRefusal(error.message) ? { isSignature: true } : {}) }
    }
    // These name a payment that was not sent to be settled, or that is on record for something else.
    if (error.code === 'plan_change_not_allowed' || error.code === 'payment_already_used') {
      pending = null
      return { state: 'refused', order, message: error.message }
    }
    if (error.openDeposit && error.openDeposit.depositId !== '' && error.openDeposit.depositId !== sent.depositId) {
      pending = null
      return { state: 'open', order, message: error.message, openDeposit: error.openDeposit }
    }
    // Everything else, such as a timeout, a rate limit or an outage, does not say whether the money moved.
    return unclear(error.message)
  }

  const prove = async (account: Address, accountId: string, onStep: OnStep): Promise<Proof> => {
    onStep('prove')
    const nonce = bytesToHex(crypto.getRandomValues(new Uint8Array(16))).slice(2)
    const issuedAt = new Date().toISOString()
    return { from: account, nonce, issuedAt, signature: await signer.prove(account, proofMessage({ domain: location.host, address: account, accountId, nonce, issuedAt })) }
  }

  /** Asks about the transfer once. The USDC has moved, so only a credit or a clear no is an outcome. */
  const look = async (sent: SentTransfer, onStep: OnStep): Promise<Outcome | Waiting> => {
    const { order, txHash } = sent
    const [path, body] = orderRequest(order)
    const answer = await call('POST', `${path}/transfer`, { key: sent.key, body: { ...body, ...sent.proof, txHash } }).catch(() => null)
    if (!answer) return { state: 'waiting', message: LOST }
    if (isCredited(answer)) {
      pending = null
      release(txHash)
      return { state: 'paid', order, checks: count(answer.body.checks), txHash, ...(/^already_/.test(text(answer.body.status) ?? '') ? { isOld: true } : {}) }
    }
    if (answer.status === 202) {
      const [confirmations, needed] = [count(answer.body.confirmations) ?? 0, count(answer.body.confirmationsNeeded) ?? TRANSFER_CONFIRMATIONS]
      onStep('confirm', { txHash, confirmations, needed })
      sent.isMissing = answer.body.code === 'transfer_not_found'
      return sent.isMissing
        ? { state: 'waiting', message: 'Base does not know this transaction yet.', isMissing: true }
        : { state: 'waiting', message: `Base has confirmed this transfer ${confirmations} of ${needed} times so far.` }
    }
    const error = failure(answer)
    // A clear no. A rate limit, an outage, a missing route or an answer this page cannot read is none.
    if (answer.status >= 400 && answer.status < 500 && answer.status !== 404 && answer.status !== 429) {
      pending = null
      if (error.code === 'transfer_failed' || error.code === 'payment_already_used') release(txHash)
      else keep(sent)
      return { state: 'refused', order, message: error.message, txHash }
    }
    return { state: 'waiting', message: answer.status === 404 ? NOT_THERE : error.message }
  }

  const stillPending = ({ order, txHash }: SentTransfer, { message, isMissing }: Waiting): Outcome =>
    ({ state: 'pending', order, message: `${message} ${RECLAIM_NOTE}${isMissing ? ` ${MISSING_NOTE}` : ''}`, txHash })

  /** Asks until there is an outcome, for as long as a transfer normally takes and some more. */
  const collect = async (sent: SentTransfer, onStep: OnStep): Promise<Outcome> => {
    for (let looks = 1; ; looks += 1) {
      const result = await look(sent, onStep)
      if (result.state !== 'waiting') return result
      if (looks === LOOKS) return stillPending(sent, result)
      await wait(NEXT_LOOK_MS)
    }
  }

  return {
    busy: () => busy,
    pending: () => pending && { order: pending.order, txHash: pending.txHash, isClaim: pending.isClaim },
    unclaimed: () => unclaimed,
    rekey(key) { if (pending) pending.key = key },
    forget() {
      if (pending?.txHash !== undefined) keep(pending)
      pending = null
    },
    pay: (order, key, onStep = () => {}) => locked(async () => {
      requireFree(!pending)
      const micros = orderMicros(order)
      const [path, body] = orderRequest(order)
      const account = await readyWallet(micros, onStep)
      onStep('terms')
      const answer = await reach('POST', path, { key, body })
      if (answer.status !== 402) {
        const error = failure(answer)
        if (error.openDeposit) return { state: 'open', order, message: error.message, openDeposit: error.openDeposit }
        throw error
      }
      const terms = readTerms(answer.headers.get('PAYMENT-REQUIRED'), answer.body)
      const requirement = verifyTerms(terms, micros)
      const authorization = buildAuthorization(account, requirement)
      onStep('sign')
      const signature = await signer.sign(account, transferTypedData(authorization))
      if (Number(authorization.validBefore) - Date.now() / 1000 < MIN_LEFT_SECONDS) {
        throw new Error('The signature took too long and has expired. It was not sent, and nothing was charged. Try again.')
      }
      const sent: SignedPayment = {
        order,
        key,
        header: paymentHeader(requirement, authorization, signature, terms.resource),
        depositId: `base:${authorization.from}:${authorization.nonce}`.toLowerCase(),
      }
      pending = sent
      onStep('settle')
      return settle(sent)
    }),
    transfer: (order, key, accountId, onStep = () => {}) => locked(async () => {
      requireFree(!pending)
      const micros = orderMicros(order)
      const [path, body] = orderRequest(order)
      const account = await readyWallet(micros, onStep)
      const proof = await prove(account, accountId, onStep)
      // A transfer cannot be taken back, so the API first says that it could credit this one.
      onStep('ready')
      const answer = await reach('POST', `${path}/transfer`, { key, body: { ...body, ...proof } })
      if (answer.status !== 200) {
        const error = failure(answer)
        if (error.openDeposit) return { state: 'open', order, message: error.message, openDeposit: error.openDeposit }
        throw answer.status === 404 ? new Error(`${NOT_THERE} Nothing was charged. Try again later.`) : error
      }
      verifyTransferTerms(answer.body, micros)
      onStep('send')
      let txHash: string
      try {
        txHash = await signer.send(account, transferData(micros))
      } catch (err) {
        const message = walletError(err)
        // Only a closed prompt, or a stop before it, is sure. After any other error the wallet may have sent it.
        if (message.includes('Nothing was sent.')) throw new Error(message)
        keep({ order, txHash: null })
        return { state: 'unknown', order, message: `${message} ${UNSURE_NOTE}` }
      }
      const sent: SentTransfer = { order, key, proof, txHash: txHash.toLowerCase() }
      pending = sent
      onStep('confirm', { txHash: sent.txHash, confirmations: 0, needed: TRANSFER_CONFIRMATIONS })
      await wait(FIRST_LOOK_MS)
      return collect(sent, onStep)
    }),
    claim: (order, key, accountId, link, onStep = () => {}) => locked(async () => {
      requireFree(!pending || pending.txHash !== undefined)
      const txHash = pastedTransaction(link)
      const proof = await prove(await readyWallet(0, onStep), accountId, onStep)
      // This claim takes the place of the transfer that the page waits for. That one is kept, so it can still be claimed.
      const before = pending?.txHash === undefined ? null : pending
      if (before) keep(before)
      const sent: SentTransfer = { order, key, proof, txHash, isClaim: true }
      pending = sent
      onStep('confirm', { txHash, confirmations: 0, needed: TRANSFER_CONFIRMATIONS })
      const outcome = await collect(sent, onStep)
      if (outcome.state === 'paid' && !outcome.isOld) {
        // The same payment under another hash: one that the wallet did not tell, or one that Base never got, because the
        // wallet sent it again with a higher fee. One that Base has is a payment of its own.
        const isIt = (item: Unclaimed) => item.order !== null && isSameOrder(item.order, order) && (item.txHash === null || (before?.isMissing === true && item.txHash === before.txHash))
        unclaimed = unclaimed.filter((item) => !isIt(item))
      }
      return outcome
    }),
    resend: (onStep = () => {}) => locked(async () => {
      if (!pending) throw new Error('There is no payment to check.')
      if (pending.txHash !== undefined) {
        onStep('confirm', { txHash: pending.txHash, confirmations: 0, needed: TRANSFER_CONFIRMATIONS })
        return collect(pending, onStep)
      }
      onStep('settle')
      return settle(pending)
    }),
    drop: (onStep = () => {}) => locked(async () => {
      if (pending?.txHash === undefined) throw new Error('There is no transfer to forget.')
      const sent = pending
      onStep('recheck')
      const result = await look(sent, onStep)
      if (result.state !== 'waiting') return result
      if (!result.isMissing) return stillPending(sent, result)
      pending = null
      keep(sent)
      return { state: 'unknown', order: sent.order, message: DROPPED_NOTE, txHash: sent.txHash }
    }),
  }
}

/**
 * Whether the facilitator refused the signature itself, such as invalid_exact_evm_payload_signature. That is how a smart
 * wallet fails that looked like a plain one. The API puts the reason of the facilitator in brackets.
 */
const isSignatureRefusal = (message: string): boolean => /\([a-z0-9_]*(?:signature|smart_wallet)[a-z0-9_]*\)/i.test(message)

/** The transaction hash of a settled payment, from the body or else from the receipt header. */
function receiptHash({ body, headers }: Answer): string | null {
  const valid = (value: unknown): string | null => (typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value : null)
  const hash = valid(body.transaction)
  const receipt = headers.get('PAYMENT-RESPONSE')
  if (hash || !receipt) return hash
  try {
    return valid(decodeHeader(receipt).transaction)
  } catch {
    return null
  }
}
