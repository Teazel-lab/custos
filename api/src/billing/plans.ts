import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import { activePlan, BillingError, depositUnconfirmed, iso, openDepositView } from './accounts'
import {
  ACCOUNT_URL, FREE_MONTHLY_CHECKS, NETWORK_V1, PAY_TO, PLAN_DAYS, PLAN_MS, PLANS, PRICE_USD, SUBSCRIBE_URL, TERMS_URL, usd, USDC_BASE, type Plan,
} from './config'
import { pay, type Why } from './deposit'
import { findAccountAndOpenDeposit, planAllowed, type Account, type BillingDb } from './store'

/** POST /v1/subscribe for a known account: one plan for 30 days, for its exact price. */
export function subscribe(request: Request, env: AppEnv, db: BillingDb, account: Account, plan: Plan, ctx?: Background): Promise<Response> {
  const price = usd(plan.priceMicros)
  return pay(request, env, db, account, {
    plan,
    amount: plan.priceMicros,
    resource: () => ({ url: SUBSCRIBE_URL, description: `Custos ${plan.id} plan: ${plan.checks} checks within ${PLAN_DAYS} days for $${price}` }),
    ask: `Payment required for the ${plan.id} plan.`,
    mismatch: `The payment must be exactly $${price} for the ${plan.id} plan.`,
    closed: 'Plan payments are not open',
    requireOpen: (why) => requirePlanOpen(db, account.id, plan, why),
  }, ctx)
}

/** Throws a 409 when another payment of the account is open, or when its current plan does not let this one start. */
export async function requirePlanOpen(db: BillingDb, accountId: string, plan: Plan, why: Why = {}): Promise<void> {
  const { account, open } = await findAccountAndOpenDeposit(db, accountId)
  const unsent = why.unsent ? 'The payment on this request was not sent to be settled.' : undefined
  const other = open?.payment_id === why.unsent ? null : openDepositView(open)
  if (other) throw depositUnconfirmed(other, why.refusal ?? unsent)
  const now = Date.now()
  if (account && !planAllowed(account, plan, now)) throw planRefused(account, plan, now, why.refusal ?? unsent)
}

/** When `plan` can start next to the active one: a larger one from its last 30 days on, a smaller one after its end. */
export function planOpens(account: Account, plan: Plan, now: number): { larger: boolean; expiresAt: string; availableFrom: string } {
  const current = activePlan(account, now)
  const larger = current !== null && PLANS.indexOf(plan) > PLANS.indexOf(current)
  const expiresAt = iso(account.plan_expires_at)!
  return { larger, expiresAt, availableFrom: larger ? iso(account.plan_expires_at - PLAN_MS)! : expiresAt }
}

function planRefused(account: Account, plan: Plan, now: number, paid?: string): BillingError {
  const { larger, expiresAt, availableFrom } = planOpens(account, plan, now)
  const until = `${paid ? `${paid} ` : ''}The ${account.plan} plan is active until ${expiresAt.slice(0, 10)}`
  return new BillingError(
    409,
    'plan_change_not_allowed',
    larger
      ? `${until}, which is more than ${PLAN_DAYS} days away. A larger plan starts its own ${PLAN_DAYS} days at once, so the ${plan.id} plan can start from ${availableFrom.slice(0, 10)}. Do not sign a payment for it now.`
      : `${until}. The ${plan.id} plan is smaller, so it can start after that. Do not sign a payment for it now.`,
    { currentPlan: account.plan, expiresAt, availableFrom },
  )
}

/** One plan as callers see it. */
export function planView(plan: Plan): Record<string, unknown> {
  return {
    id: plan.id,
    name: plan.name,
    description: plan.description,
    priceUsd: usd(plan.priceMicros),
    amountAtomic: String(plan.priceMicros),
    periodDays: PLAN_DAYS,
    checks: plan.checks,
    maxActiveKeys: plan.maxKeys,
    rateLimit: { checksPerMinute: plan.checksPerMinute, per: plan.limiter ? 'account' : 'ip' },
  }
}

/** GET /v1/plans and the hosted tool custos_plans. The same for every caller, so it needs no key and no D1. */
export function plansView(): Record<string, unknown> {
  return {
    plans: PLANS.map(planView),
    freeMonthlyChecks: FREE_MONTHLY_CHECKS,
    pricePerCheckUsd: PRICE_USD,
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK_V1,
    subscribeUrl: SUBSCRIBE_URL,
    accountUrl: ACCOUNT_URL,
    terms: TERMS_URL,
    rules: [
      `A plan lasts ${PLAN_DAYS} days from its payment. It is paid once and does not renew by itself.`,
      'Checks come from the plan first, then from the free monthly checks, then from prepaid checks.',
      'Plan checks that are left when the plan ends are gone. Prepaid checks never expire.',
      `Paying for the same plan while it is active adds ${PLAN_DAYS} days to its end and its checks to the ones that are left.`,
      `Paying for a larger plan starts it at once for ${PLAN_DAYS} days and keeps the plan checks that are left. This is possible when the current plan has at most ${PLAN_DAYS} days left.`,
      'A smaller plan can start when the current one has ended.',
      'When a plan ends, extra API keys are paused until a plan covers them again. The primary API key always works.',
    ],
  }
}
