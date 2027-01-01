import type { Background } from '../telemetry'
import { withTimeout } from '../time'
import type { AppEnv } from '../types'
import {
  activePlan, apiKeyOf, BillingError, callerOf, freeResetsAt, iso, missingKey, openDepositView, remaining, takeReminder, uncheckedBecause,
  type BalanceReminder, type OpenDeposit, type Remaining,
} from './accounts'
import { billingEnabled, DEPOSIT_URL, FREE_MONTHLY_CHECKS, keylessAllowed, MIN_DEPOSIT_USD, PLAN_DAYS, PLANS_URL, PRICE_USD, SUBSCRIBE_URL } from './config'
import { isInternal, withinInternalLimit } from './internal'
import { rememberInternal } from './internalkeys'
import { consumeCheck, findAccountAndOpenDeposit, refundCheck, type Account, type BillingDb, type Source } from './store'

/** How long a check waits for the billing database, for all of its reads and writes together. */
export const METER_MS = 2_000

/** Added to a check response as `billing`. It never changes the verdict or any other field. */
export interface CheckBilling extends Partial<Remaining> {
  /** `unmetered`: the check ran and was not charged, because the billing store did not answer or the account is internal. */
  source: Exclude<Source, 'internal'> | 'unmetered'
  /** Only for an internal account. Next to `unmetered` and not a source of its own, so that every client knows the source. */
  internal?: true
  balanceReminder?: BalanceReminder
}

interface Ticket {
  billing?: CheckBilling
  refund(): Promise<void>
}

const FREE_PASS: Ticket = { refund: async () => {} }

/**
 * Charges one check before it runs, so concurrent requests cannot spend the same credit. Throws a BillingError when the
 * caller may not run it. A store that is down, or that does not answer within METER_MS, lets a well-formed key through
 * uncharged: an outage of the billing database must not take the safety check down with it.
 */
async function charge(request: Request, env: AppEnv, ctx?: Background): Promise<Ticket> {
  try {
    return await chargeKey(request, env, ctx)
  } catch (err) {
    throw err instanceof BillingError && (err.status === 401 || err.status === 403) ? uncheckedBecause(err) : err
  }
}

async function chargeKey(request: Request, env: AppEnv, ctx?: Background): Promise<Ticket> {
  const key = apiKeyOf(request)
  if (key === null) {
    if (keylessAllowed(env)) return FREE_PASS
    throw missingKey()
  }
  let work: Promise<Ticket> | undefined
  try {
    const db = env.BILLING_DB
    if (!db) throw new Error('no binding')
    return await withTimeout((signal) => (work = takeCheck(env, db, key, signal, ctx)), METER_MS, 'meter')
  } catch (err) {
    if (err instanceof BillingError) throw err
    console.error(JSON.stringify({ billing: 'meter_unavailable' }))
    // D1 calls cannot be cancelled. A charge that lands after the timeout is given back: this check is answered as uncharged.
    if (work) ctx?.waitUntil(work.then((late) => late.refund(), () => {}))
    return { ...FREE_PASS, billing: { source: 'unmetered' } }
  }
}

async function takeCheck(env: AppEnv, db: BillingDb, key: string, signal: AbortSignal, ctx?: Background): Promise<Ticket> {
  const now = Date.now()
  const { account: before } = await callerOf(db, key, now)
  if (isInternal(before)) {
    await rememberInternal(key, before.id)
    if (!(await withinInternalLimit(env, before.id))) throw new BillingError(429, 'rate_limited', 'Rate limit exceeded.')
  }
  // Too late already: nothing has changed yet, so there is nothing to give back.
  if (signal.aborted) throw new Error('meter timed out')
  const { reminder } = await takeReminder(db, before, now)
  let taken = await consumeCheck(db, before, now)
  if (!taken) {
    const { account, open } = await findAccountAndOpenDeposit(db, before.id)
    // A payment that was credited just after the charge was refused pays for this check.
    if (account && (isInternal(account) || remaining(account, now).totalChecksRemaining > 0)) taken = await consumeCheck(db, account, now)
    if (!taken) throw exhausted(account ?? before, now, openDepositView(open))
  }
  const { source } = taken
  return {
    billing: {
      ...(source === 'internal' ? { source: 'unmetered', internal: true } : { source, ...remaining(taken.account, now) }),
      ...(reminder ? { balanceReminder: reminder } : {}),
    },
    async refund() {
      const work = refundCheck(db, before, taken)
      ctx?.waitUntil(work.catch(() => {}))
      // The caller waits only so long for its answer. The refund itself goes on.
      await withTimeout(() => work, METER_MS, 'refund').catch(() => console.error(JSON.stringify({ billing: 'refund_failed', account: before.id })))
    },
  }
}

/**
 * Not an x402 answer: it has no payment terms, because a check is never paid for by itself. While an earlier deposit is
 * open it does not say to deposit either, because that would be a second payment. An account that has or had a plan is
 * told about the plans in the text too, because an MCP caller sees only the text.
 */
function exhausted(account: Account, now: number, open: OpenDeposit | null): BillingError {
  const resets = freeResetsAt(now)
  const none = 'No checks left, so this request is unchecked. Do not sign it.'
  const deposit = `at least $1 (200 checks) with POST ${DEPOSIT_URL}, or wait for ${FREE_MONTHLY_CHECKS} free checks on ${resets.slice(0, 10)}.`
  return new BillingError(
    402,
    'checks_exhausted',
    open
      ? `${none} The next ${FREE_MONTHLY_CHECKS} free checks come on ${resets.slice(0, 10)}. ${open.message}`
      : account.plan
        ? `${none} ${planRanOut(account, now)} Pay for a ${PLAN_DAYS}-day plan with POST ${SUBSCRIBE_URL} (plans and prices: ${PLANS_URL}), deposit ${deposit} ` +
          'Plans and deposits need the primary API key of the account.'
        : `${none} Deposit ${deposit}`,
    {
      ...(account.plan ? { planChecksRemaining: 0 } : {}),
      freeMonthlyRemaining: 0,
      prepaidChecks: 0,
      totalChecksRemaining: 0,
      freeResetsAt: resets,
      ...(open ? { openDeposit: open } : { deposit: { method: 'POST', url: DEPOSIT_URL, minimumUsd: MIN_DEPOSIT_USD, pricePerCheckUsd: PRICE_USD }, plansUrl: PLANS_URL }),
    },
  )
}

function planRanOut(account: Account, now: number): string {
  return activePlan(account, now) ? `The checks of the ${account.plan} plan are used up.` : `The ${account.plan} plan ended on ${iso(account.plan_expires_at)!.slice(0, 10)}.`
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
