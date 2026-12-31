import { bytesToHex, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddress, type Address } from 'viem'
import { checksFor, MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, parseUsd, usd } from '../../api/src/billing/config'
import { API_BASE } from './config'
import type { Eip1193Provider } from './wallet'

/**
 * Accounts, sign in with email, API keys and x402 payments for the billing page and /connect. No DOM here. An API key
 * and a sign in are only ever an argument or a value in memory: nothing in this file writes to browser storage.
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

export const NO_GAS_NOTE = 'You need no Base ETH. You sign one USDC authorization (EIP-3009) for the exact amount, and Coinbase CDP sends it to Base and pays the gas.'
export const NO_KEYS_NOTE = 'Custos never asks for a private key or a seed phrase. A Custos API key is not a wallet key: it cannot sign or move funds.'
export const TERMS_CHECK_NOTE = 'Before your wallet opens, this page compares the recipient, the token and the network with values that are built into it, and the exact amount with what you chose. If anything differs, it stops and nothing is signed.'
export const BILLING_INTRO = 'Create an account, add prepaid checks or a 30 day plan with USDC on Base, and manage your API keys. Custos returns a safe, warn, or danger verdict before an agent signs.'
export const DEPOSIT_INTRO = 'A prepaid check costs $0.005, so $1 buys 200 checks. The minimum deposit is $1. Prepaid checks never expire.'
export const PLANS_INTRO = 'You pay once for 30 days, and a plan does not renew by itself. Plan checks are used first, then the free monthly checks, then prepaid checks. Plan checks that are left when the plan ends are gone.'
export const APPS_INTRO = 'An app that you approved, such as Claude or ChatGPT, can run checks with your account and read its usage. If you do not trust one any more, disconnect them all here, then connect the ones you want again.'
export const ROTATE_NOTE = 'Rotate a key to get a new secret for it. The old secret stops working at once, with no grace period, because a key that leaked must not keep working. The checks, the plan and the name of the key stay the same.'
export const EMAILS_INTRO = 'The addresses that can sign in to this account. A change or a removal needs a 6 digit code from a mailbox that is on the account already, and a new address also needs a code of its own.'
export const NO_EMAIL_NOTE = 'This account has no email address, so only its primary API key opens it. To add an address, sign out, sign in with email, and enter this key under "Link an account you already have".'
export const SIGN_OUT_ALL_INTRO = 'End every website sign in, on this device too, and the access of every connected app. Each device and each app has to sign in again. API keys keep working: rotate or revoke those under API keys.'
export const LEAK_NOTE = 'If your primary key leaked, rotate it first, then sign out everywhere, and then remove API keys and email addresses that you do not know.'
/** For /docs, with the notes above. */
export const ACCOUNT_API_NOTES = [
  'To rotate a key, send POST /v1/account/keys/primary/rotate, or put the id of an extra key in place of primary. The answer has the new key, once. If you need time to move your agents over, add a second extra key on a plan that allows it, switch to that one, then revoke the first.',
  'GET /v1/account/emails lists the addresses of the account. POST /v1/account/emails/code sends the codes, and POST /v1/account/emails/change or POST /v1/account/emails/remove uses them. To remove the last address you also need the primary API key, so nobody locks themselves out by accident. An account without an address still opens with its primary API key.',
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

/** `id` is `primary` or the id of an extra key. The old secret is dead when this answers. */
export async function rotateKey(key: string, id: string): Promise<CreatedKey> {
  try {
    const body = await ask('POST', `/v1/account/keys/${encodeURIComponent(id)}/rotate`, { key, body: {} })
    return { id, name: text(body.name) ?? 'API key', apiKey: newKey(body) }
  } catch (err) {
    // The API said no, so nothing changed. Anything else, also an answer that cannot be read, leaves it open.
    if (err instanceof BillingApiError && err.status < 500) throw err
    throw new Error('No clear answer arrived, so the key may be rotated already, and its new secret would be lost. Refresh the account. If the old key no longer works, sign in with email and rotate it again.')
  }
}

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
export async function signOutEverywhere(key: string): Promise<{ sessions: number; apps: number }> {
  const body = await ask('POST', '/v1/auth/logout/all', { key })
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

/** The address that has been on the account longest comes first. */
export const fetchEmails = async (key: string): Promise<AccountEmail[]> => parseEmails(await ask('GET', '/v1/account/emails', { key }))

/** Asks for the codes. `newEmail` is null for a removal. */
export async function sendEmailCodes(key: string, change: { email: string; newEmail: string | null; codeTo: string }): Promise<void> {
  const { email, newEmail, codeTo } = change
  await ask('POST', '/v1/account/emails/code', { key, body: { action: newEmail === null ? 'remove' : 'change', email, codeTo, ...(newEmail === null ? {} : { newEmail }) } })
}

/** `code` is from the mailbox of the account and `newCode` from the new one. Returns the addresses afterwards. */
export async function changeAccountEmail(key: string, change: { email: string; newEmail: string; codeTo: string; code: string; newCode: string }): Promise<AccountEmail[]> {
  return parseEmails(await ask('POST', '/v1/account/emails/change', { key, body: { ...change } }))
}

/** `existingKey` is the primary API key, which the API asks for before the last address goes. */
export async function removeAccountEmail(key: string, change: { email: string; codeTo: string; code: string; existingKey: string | null }): Promise<AccountEmail[]> {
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

/** The terms are not the ones this page may sign. */
export class TermsRefused extends Error {
  constructor(what: string) {
    super(`${what} Nothing was signed. Do not pay, and contact Custos if this happens again.`)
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

/** Compares the terms with the constants above and with what the user chose. The result is built from the constants. */
export function verifyTerms(terms: Json, expectedMicros: number): Requirement {
  if (!Array.isArray(terms.accepts) || terms.accepts.length !== 1) throw new TermsRefused('The payment terms do not name exactly one way to pay.')
  const offer = record(terms.accepts[0])
  if (offer.scheme !== 'exact') throw new TermsRefused('The payment terms use another payment scheme.')
  if (offer.network !== BASE_NETWORK) throw new TermsRefused('The payment terms name another network than Base.')
  if (!sameAddress(offer.asset, USDC_BASE)) throw new TermsRefused('The payment terms name another token than USDC on Base.')
  if (!sameAddress(offer.payTo, PAY_TO)) throw new TermsRefused('The payment terms name another recipient than the Custos wallet.')
  if (!Number.isSafeInteger(expectedMicros) || expectedMicros < MIN_DEPOSIT_MICROS || offer.amount !== String(expectedMicros)) {
    throw new TermsRefused(`The payment terms do not ask for exactly ${dollars(expectedMicros)}.`)
  }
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

// ---------------------------------------------------------------- payments

export type Order = { kind: 'deposit'; micros: number } | { kind: 'plan'; plan: PlanView }

const orderMicros = (order: Order): number => (order.kind === 'plan' ? order.plan.priceMicros : order.micros)
const orderRequest = (order: Order): [string, Json] =>
  order.kind === 'plan' ? ['/v1/subscribe', { plan: order.plan.id }] : ['/v1/deposit', { amountUsd: usd(order.micros) }]

export type Outcome =
  | { state: 'paid'; order: Order; checks: number | null; txHash: string | null }
  /** A clear no. This payment is over, and a new one may be signed. */
  | { state: 'refused'; order: Order; message: string }
  /** It may have gone through. No new signature until the API gives a clear answer about this one. */
  | { state: 'pending'; order: Order; message: string }
  /** Another payment of the account is not confirmed yet. */
  | { state: 'open'; order: Order; message: string; openDeposit: OpenDeposit }

export type Step = 'wallet' | 'terms' | 'sign' | 'settle'

/** The wallet as the payment flow needs it. */
export interface Signer {
  /** Puts the wallet on Base and checks that it holds enough USDC. Returns the account that will sign. */
  prepare(micros: number): Promise<Address>
  sign(account: Address, typedData: ReturnType<typeof transferTypedData>): Promise<string>
}

interface Sent { order: Order; key: string; header: string; depositId: string }

export interface Payments {
  busy(): boolean
  /** The payment that was signed and sent and has no clear answer yet. */
  pending(): { order: Order } | null
  pay(order: Order, key: string, onStep?: (step: Step) => void): Promise<Outcome>
  /** Sends the pending payment again, with the same signature. It cannot be charged twice. */
  resend(onStep?: (step: Step) => void): Promise<Outcome>
  /** Forgets the pending payment, for a user who signs out. */
  forget(): void
}

const RESEND_NOTE = 'Do not sign a new payment. This page still has the one you signed: wait a minute, then press "Check payment status" to send it again. One signature can never be charged twice.'

export function createPayments(signer: Signer, accepted: () => boolean): Payments {
  let busy = false
  let pending: Sent | null = null

  /** Taken before the first await, so a double click cannot start a second signature. */
  const locked = async (run: () => Promise<Outcome>): Promise<Outcome> => {
    if (busy) throw new Error('A payment is already in progress. Finish it first.')
    busy = true
    try {
      return await run()
    } finally {
      busy = false
    }
  }

  const send = async (sent: Sent): Promise<Outcome> => {
    const { order } = sent
    const [path, body] = orderRequest(order)
    const unclear = (message: string): Outcome => ({ state: 'pending', order, message: `${message} ${RESEND_NOTE}` })
    let answer: Answer
    try {
      answer = await call('POST', path, { key: sent.key, body, payment: sent.header })
    } catch {
      return unclear('The connection was lost, so the state of this payment is unknown.')
    }
    if (answer.status === 200 && /^(?:already_)?(?:credited|activated)$/.test(text(answer.body.status) ?? '')) {
      pending = null
      return { state: 'paid', order, checks: count(answer.body.checks), txHash: receiptHash(answer) }
    }
    const error = failure(answer)
    // The API answers 402 to a payment only when it moved no money, and never while another one is open.
    if (answer.status === 402) {
      pending = null
      return { state: 'refused', order, message: `${error.message} This payment was not taken.` }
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

  return {
    busy: () => busy,
    pending: () => pending && { order: pending.order },
    forget() { pending = null },
    pay: (order, key, onStep = () => {}) => locked(async () => {
      if (!accepted()) throw new Error('Accept the Terms of Use and the Privacy Policy first.')
      if (pending) throw new Error('Your last payment is not confirmed yet. Do not sign a new one.')
      const micros = orderMicros(order)
      const [path, body] = orderRequest(order)
      onStep('wallet')
      const account = await signer.prepare(micros)
      if (!isAddress(account)) throw new Error('The wallet did not return an account.')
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
      pending = {
        order,
        key,
        header: paymentHeader(requirement, authorization, signature, terms.resource),
        depositId: `base:${authorization.from}:${authorization.nonce}`.toLowerCase(),
      }
      onStep('settle')
      return send(pending)
    }),
    resend: (onStep = () => {}) => locked(async () => {
      if (!pending) throw new Error('There is no payment to check.')
      onStep('settle')
      return send(pending)
    }),
  }
}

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
