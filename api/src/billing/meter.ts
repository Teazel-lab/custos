import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import { accountFor, apiKeyOf, BillingError, freeResetsAt, missingKey, remaining, takeReminder, uncheckedBecause, type BalanceReminder, type Remaining } from './accounts'
import { billingEnabled, DEPOSIT_URL, FREE_MONTHLY_CHECKS, keylessAllowed, MIN_DEPOSIT_USD, PRICE_USD } from './config'
import { consumeCheck, refundCheck, type Source } from './store'

/** Added to a check response as `billing`. It never changes the verdict or any other field. */
export interface CheckBilling extends Partial<Remaining> {
  /** `unmetered`: the billing store did not answer, so the check ran and was not charged. */
  source: Source | 'unmetered'
  balanceReminder?: BalanceReminder
}

interface Ticket {
  billing?: CheckBilling
  refund(): Promise<void>
}

const FREE_PASS: Ticket = { refund: async () => {} }

/**
 * Charges one check before it runs, so concurrent requests cannot spend the same credit. Throws a BillingError when the
 * caller may not run it. A store that is down lets a well-formed key through uncharged: an outage of the billing
 * database must not take the safety check down with it.
 */
async function charge(request: Request, env: AppEnv, ctx?: Background): Promise<Ticket> {
  try {
    return await chargeKey(request, env, ctx)
  } catch (err) {
    throw err instanceof BillingError && err.status === 401 ? uncheckedBecause(err) : err
  }
}

async function chargeKey(request: Request, env: AppEnv, ctx?: Background): Promise<Ticket> {
  const key = apiKeyOf(request)
  if (key === null) {
    if (keylessAllowed(env)) return FREE_PASS
    throw missingKey()
  }
  const now = Date.now()
  try {
    const db = env.BILLING_DB
    if (!db) throw new Error('no binding')
    const before = await accountFor(db, key)
    const { reminder } = await takeReminder(db, before, now)
    const taken = await consumeCheck(db, before.id, now)
    if (!taken) throw exhausted(now)
    return {
      billing: { source: taken.source, ...remaining(taken.account, now), ...(reminder ? { balanceReminder: reminder } : {}) },
      async refund() {
        const work = refundCheck(db, before, taken).catch(() => console.error(JSON.stringify({ billing: 'refund_failed', account: before.id })))
        ctx?.waitUntil(work)
        await work
      },
    }
  } catch (err) {
    if (err instanceof BillingError) throw err
    console.error(JSON.stringify({ billing: 'meter_unavailable' }))
    return { ...FREE_PASS, billing: { source: 'unmetered' } }
  }
}

/** Not an x402 answer: it has no payment terms, because a check is never paid for by itself. */
function exhausted(now: number): BillingError {
  const resets = freeResetsAt(now)
  return new BillingError(
    402,
    'checks_exhausted',
    `No checks left, so this request is unchecked. Do not sign it. Deposit at least $1 (200 checks) with POST ${DEPOSIT_URL}, or wait for ${FREE_MONTHLY_CHECKS} free checks on ${resets.slice(0, 10)}.`,
    {
      freeMonthlyRemaining: 0,
      prepaidChecks: 0,
      totalChecksRemaining: 0,
      freeResetsAt: resets,
      deposit: { method: 'POST', url: DEPOSIT_URL, minimumUsd: MIN_DEPOSIT_USD, pricePerCheckUsd: PRICE_USD },
    },
  )
}

/** Runs one check. A check that throws, or that `answered` says has no verdict, is given back. */
async function metered<T>(request: Request, env: AppEnv, ctx: Background | undefined, run: () => Promise<T>, answered: (value: T) => boolean): Promise<{ value: T; billing?: CheckBilling }> {
  if (!billingEnabled(env)) return { value: await run() }
  const ticket = await charge(request, env, ctx)
  let value: T
  try {
    value = await run()
  } catch (err) {
    await ticket.refund()
    throw err
  }
  if (!answered(value)) {
    await ticket.refund()
    return { value }
  }
  return ticket.billing ? { value, billing: ticket.billing } : { value }
}

/** POST /check and POST /check-signature. Any status other than 200 is not charged. */
export async function meteredResponse(request: Request, env: AppEnv, ctx: Background | undefined, run: () => Promise<Response>): Promise<Response> {
  const { value, billing } = await metered(request, env, ctx, run, (response) => response.status === 200)
  if (!billing) return value
  return new Response(JSON.stringify({ ...await value.json() as object, billing }), { status: value.status, headers: value.headers })
}

/** Hosted custos_check and custos_check_signature. A tool that throws is not charged. */
export async function meteredTool(request: Request, env: AppEnv, ctx: Background | undefined, run: () => Promise<unknown>): Promise<unknown> {
  const { value, billing } = await metered(request, env, ctx, run, () => true)
  return billing ? { ...value as object, billing } : value
}
