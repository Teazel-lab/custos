import { withTimeout } from '../time'
import type { AppEnv } from '../types'
import { cdpCredentials, cdpJwt } from './cdp-jwt'
import { MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, NETWORK_V1, NETWORK_V2, PAY_TO, USDC_BASE, USDC_DOMAIN } from './config'

/**
 * The x402 "exact" scheme for USDC on Base, for POST /v1/deposit and POST /v1/subscribe only. Version 1 is the X-PAYMENT header and a JSON
 * body. Version 2 is the PAYMENT-SIGNATURE and PAYMENT-REQUIRED headers. Both carry the same EIP-3009 authorization.
 * Everything that can be read from the payment is compared here first. The facilitator then checks the signature and
 * the payer's balance (/verify) and sends the transfer (/settle).
 */
const TIMEOUT_SECONDS = 120
const VERIFY_MS = 10_000
const SETTLE_MS = 45_000
const MAX_HEADER = 16_384

export type Version = 1 | 2

/** What is paid for: the endpoint that takes the payment, and one line about it. */
export interface Resource { url: string; description: string }

/** The EIP-3009 fields that are signed, as text. */
interface Authorization { from: string; to: string; value: string; validAfter: string; validBefore: string; nonce: string }

export interface Payment {
  version: Version
  signature: string
  authorization: Authorization
  payer: string
  amount: number
  /** Names the payment itself, however the header is encoded. */
  id: string
  validAfter: bigint
  validBefore: bigint
}

/** The payment is not one Custos accepts. The message is safe to show. */
export class PaymentRejected extends Error {}
/** Its amount is outside what any payment may be. */
export class AmountRejected extends PaymentRejected {}

export function requirements(version: Version, amount: number, resource: Resource): Record<string, unknown> {
  const common = { scheme: 'exact', asset: USDC_BASE, payTo: PAY_TO, maxTimeoutSeconds: TIMEOUT_SECONDS, extra: { ...USDC_DOMAIN } }
  return version === 1
    ? { ...common, network: NETWORK_V1, maxAmountRequired: String(amount), resource: resource.url, description: resource.description, mimeType: 'application/json' }
    : { ...common, network: NETWORK_V2, amount: String(amount) }
}

const resourceInfo = ({ url, description }: Resource) => ({ url, description, mimeType: 'application/json' })

/** The 402 answer to a deposit or plan request. The body is version 1 and the header is version 2, so either client works. */
export function paymentRequired(amount: number, resource: Resource, error: string): Response {
  const v2 = {
    x402Version: 2,
    error,
    resource: resourceInfo(resource),
    accepts: [requirements(2, amount, resource)],
  }
  return new Response(JSON.stringify({ x402Version: 1, error, accepts: [requirements(1, amount, resource)] }), {
    status: 402,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'PAYMENT-REQUIRED': encode(v2) },
  })
}

export function encode(value: unknown): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(value))))
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
const same = (value: unknown, expected: string): boolean => typeof value === 'string' && value.toLowerCase() === expected.toLowerCase()

export function carriesPayment(request: Request): boolean {
  return request.headers.has('PAYMENT-SIGNATURE') || request.headers.has('X-PAYMENT')
}

/**
 * Null when the request carries no payment. Throws PaymentRejected for anything but USDC on Base, to PAY_TO, for at least $1.
 * The exact price of a plan is compared later, because a payment that was sent must stay readable when a price changes.
 */
export function readPayment(request: Request): Payment | null {
  const v2 = request.headers.get('PAYMENT-SIGNATURE')
  const header = v2 ?? request.headers.get('X-PAYMENT')
  if (header === null) return null
  const version: Version = v2 === null ? 1 : 2
  let payload: Record<string, unknown>
  try {
    if (header.length > MAX_HEADER) throw new Error('too long')
    payload = record(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(header.trim()), (char) => char.charCodeAt(0)))))
  } catch {
    throw new PaymentRejected('The payment header is not base64 JSON.')
  }
  if (payload.x402Version !== version) throw new PaymentRejected(`The payment must be x402 version ${version} for this header.`)
  const terms = version === 1 ? payload : record(payload.accepted)
  if (terms.scheme !== 'exact') throw new PaymentRejected('The payment scheme must be "exact".')
  if (terms.network !== (version === 1 ? NETWORK_V1 : NETWORK_V2)) throw new PaymentRejected('The payment must be on Base mainnet.')

  const inner = record(payload.payload)
  const auth = record(inner.authorization)
  const { from, to, value, validAfter, validBefore, nonce } = auth
  const { signature } = inner
  if (
    typeof signature !== 'string' || !/^0x(?:[0-9a-fA-F]{2}){65,}$/.test(signature) ||
    typeof from !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(from) ||
    typeof nonce !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(nonce) ||
    typeof value !== 'string' || !/^\d{1,30}$/.test(value) ||
    !uint(validAfter) || !uint(validBefore)
  ) {
    throw new PaymentRejected('The payment is not a signed USDC transfer authorization (EIP-3009).')
  }
  if (!same(to, PAY_TO)) throw new PaymentRejected('The payment is to the wrong recipient.')
  if (BigInt(value) < BigInt(MIN_DEPOSIT_MICROS)) throw new AmountRejected('The payment is below the $1 minimum.')
  if (BigInt(value) > BigInt(MAX_DEPOSIT_MICROS)) throw new AmountRejected('The payment is above the largest deposit Custos accepts.')
  // Version 1 does not name the asset. There, /verify checks the signature against the asset in `requirements`.
  if (version === 2) {
    if (!same(terms.asset, USDC_BASE)) throw new PaymentRejected('The payment must be in USDC on Base.')
    if (!same(terms.payTo, PAY_TO)) throw new PaymentRejected('The payment is to the wrong recipient.')
    if (terms.amount !== value) throw new PaymentRejected('The signed amount does not match the accepted amount.')
  }
  return {
    version,
    signature,
    authorization: { from, to: PAY_TO, value, validAfter, validBefore, nonce },
    payer: from.toLowerCase(),
    amount: Number(value),
    id: `${NETWORK_V1}:${from.toLowerCase()}:${nonce.toLowerCase()}`,
    validAfter: BigInt(validAfter),
    validBefore: BigInt(validBefore),
  }
}

/** Only for a payment that was never sent to be settled. An expired one that was may still have moved money. */
export function checkTimes(payment: Payment, now: number): void {
  const seconds = BigInt(Math.floor(now / 1000))
  if (payment.validAfter > seconds) throw new PaymentRejected('The payment is not valid yet.')
  if (payment.validBefore <= seconds) throw new PaymentRejected('The payment has expired.')
}

function uint(value: unknown): value is string {
  return typeof value === 'string' && /^\d{1,78}$/.test(value)
}

/** The facilitator base URL, or null when it is not set or is not https. There is no default: deposits stay closed until one is chosen. */
export function facilitatorUrl(env: AppEnv): string | null {
  try {
    const url = new URL(env.X402_FACILITATOR_URL?.trim() ?? '')
    return url.protocol === 'https:' ? url.toString().replace(/\/+$/, '') : null
  } catch {
    return null
  }
}

/**
 * The authorization header for one POST to `url`. With CDP keys it is a new CDP token, and the static token is not used.
 * Throws when the CDP keys are incomplete or invalid. The request must then not be sent, with other credentials or none.
 */
async function authorizationFor(env: AppEnv, url: string): Promise<Record<string, string>> {
  const cdp = cdpCredentials(env)
  if (cdp) return { authorization: `Bearer ${await cdpJwt(cdp, 'POST', url)}` }
  return env.X402_FACILITATOR_TOKEN ? { authorization: `Bearer ${env.X402_FACILITATOR_TOKEN}` } : {}
}

/** Whether a payment could be sent: there is a facilitator URL, and the CDP keys, when there are any, can sign for it. */
export async function facilitatorReady(env: AppEnv): Promise<boolean> {
  const base = facilitatorUrl(env)
  if (!base) return false
  try {
    await authorizationFor(env, `${base}/verify`)
    return true
  } catch {
    // For the operator. What is wrong with the key is not logged.
    console.error(JSON.stringify({ billing: 'cdp_key_unusable' }))
    return false
  }
}

/**
 * The payment as the facilitator gets it: the signed fields that readPayment checked, and Custos' own terms for the rest.
 * Whatever else the header had, such as a second authorization, is left out, so nothing unchecked can be settled.
 */
function forwarded({ version, signature, authorization, amount }: Payment, resource: Resource): Record<string, unknown> {
  const payload = { signature, authorization }
  return version === 1
    ? { x402Version: 1, scheme: 'exact', network: NETWORK_V1, payload }
    : { x402Version: 2, resource: resourceInfo(resource), accepted: requirements(2, amount, resource), payload }
}

async function call(env: AppEnv, path: 'verify' | 'settle', payment: Payment, resource: Resource, ms: number): Promise<{ status: number; body: Record<string, unknown> }> {
  const base = facilitatorUrl(env)
  if (!base) throw new Error('no facilitator')
  const url = `${base}/${path}`
  return withTimeout(async (signal) => {
    const authorization = await authorizationFor(env, url)
    const response = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        ...authorization,
      },
      body: JSON.stringify({
        x402Version: payment.version,
        paymentPayload: forwarded(payment, resource),
        paymentRequirements: requirements(payment.version, payment.amount, resource),
      }),
      // A redirect would send the payment, and the token, to another host.
      redirect: 'manual',
      signal,
    })
    return { status: response.status, body: record(await response.json()) }
  }, ms, `facilitator ${path}`)
}

/** Facilitator text is not ours. Only a plain error code is repeated. */
function reason(value: unknown): string {
  return typeof value === 'string' && /^[a-z0-9_]{1,80}$/i.test(value) ? ` (${value})` : ''
}

/** Returns when the facilitator says the payment is valid. PaymentRejected means it said no. Any other error means it did not answer. */
export async function verifyPayment(env: AppEnv, payment: Payment, resource: Resource): Promise<void> {
  const { status, body } = await call(env, 'verify', payment, resource, VERIFY_MS)
  if (body.isValid === false) throw new PaymentRejected(`The payment did not verify${reason(body.invalidReason)}.`)
  if (status !== 200 || body.isValid !== true) throw new Error('unexpected verify answer')
  if (body.payer !== undefined && !same(body.payer, payment.payer)) throw new Error('verify named another payer')
}

export type Settlement = { state: 'settled'; txHash: string } | { state: 'failed'; reason: string } | { state: 'unresolved' }

/**
 * The only settle errors that count as a clear "no": the payment itself was refused, so no transfer was sent. From the
 * x402 specification, its reference facilitator, and the Coinbase facilitator. A reason that is not here is unclear.
 * Left out on purpose, because the money may have moved: `invalid_payload` (Coinbase also answers it for a used nonce),
 * `invalid_transaction_state`, `*_nonce_already_used`, `*_simulation_failed`, `*_verification_failed`, and every node,
 * receipt or transaction error.
 */
const REFUSED: ReadonlySet<string> = new Set([
  'insufficient_funds',
  'invalid_exact_evm_insufficient_balance',
  'invalid_exact_evm_insufficient_funds',
  'invalid_exact_evm_payload_signature',
  'invalid_exact_evm_signature',
  'invalid_exact_evm_payload_authorization_valid_after',
  'invalid_exact_evm_payload_authorization_valid_before',
  'invalid_exact_evm_payload_authorization_value',
  'invalid_exact_evm_payload_authorization_value_mismatch',
  'invalid_exact_evm_payload_recipient_mismatch',
  'invalid_exact_evm_recipient_mismatch',
  'invalid_exact_evm_network_mismatch',
  'invalid_exact_evm_scheme',
  'invalid_network',
  'invalid_scheme',
  'unsupported_scheme',
  'invalid_x402_version',
  'invalid_payment_requirements',
  'kyt_risk_detected',
])

/** Never throws. Anything but a clear yes or a clear no is `unresolved`: the transfer may or may not have been sent. */
export async function settlePayment(env: AppEnv, payment: Payment, resource: Resource): Promise<Settlement> {
  try {
    const { status, body } = await call(env, 'settle', payment, resource, SETTLE_MS)
    const { transaction, network, payer } = body
    if (body.success === false && status < 500 && !transaction && typeof body.errorReason === 'string' && REFUSED.has(body.errorReason)) {
      return { state: 'failed', reason: reason(body.errorReason) }
    }
    if (
      status === 200 && body.success === true && typeof transaction === 'string' && /^0x[0-9a-fA-F]{64}$/.test(transaction) &&
      (network === NETWORK_V1 || network === NETWORK_V2) && (payer === undefined || same(payer, payment.payer))
    ) {
      return { state: 'settled', txHash: transaction.toLowerCase() }
    }
  } catch {
    // A timeout, a network error, a body that is not JSON, or CDP keys that cannot sign.
  }
  return { state: 'unresolved' }
}

/** The receipt header an x402 client reads after a paid request. */
export function receiptHeader(payment: Payment, txHash: string): [string, string] {
  return [
    payment.version === 1 ? 'X-PAYMENT-RESPONSE' : 'PAYMENT-RESPONSE',
    encode({ success: true, transaction: txHash, network: payment.version === 1 ? NETWORK_V1 : NETWORK_V2, payer: payment.payer }),
  ]
}
