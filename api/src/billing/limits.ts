import { allowRequest } from '../ratelimit'
import { withTimeout } from '../time'
import type { AppEnv, RateLimiter } from '../types'
import { activePlan, apiKeyOf, callerOf } from './accounts'
import { billingEnabled } from './config'
import { METER_MS } from './meter'

/**
 * The rate limit of the two metered checks. The standard limit per IP address comes first and is all there is while
 * billing is off. A request over it still passes when its API key belongs to an account whose plan has a limit of its
 * own, counted per account, with room left. So a plan never gives less than the standard limit, and the usual request
 * costs no extra D1 read.
 */
export async function allowCheck(standard: RateLimiter | undefined, request: Request, env: AppEnv): Promise<boolean> {
  if (await allowRequest(standard, request)) return true
  if (!billingEnabled(env)) return false
  try {
    return await withTimeout(() => allowedByPlan(request, env), METER_MS, 'plan limit')
  } catch {
    // No key, a bad key, or D1 did not answer: the standard limit has already said no.
    return false
  }
}

async function allowedByPlan(request: Request, env: AppEnv): Promise<boolean> {
  const key = apiKeyOf(request)
  // Unlike the standard limit, a missing binding must not open the gate.
  if (!key || !env.BILLING_DB || !env.COMPANY_LIMIT) return false
  // Bounds the lookups that one address can cause with made up keys.
  if (!(await allowRequest(env.COMPANY_LIMIT, request))) return false
  const now = Date.now()
  const { account } = await callerOf(env.BILLING_DB, key, now)
  const limiter = activePlan(account, now)?.limiter
  const binding = limiter ? env[limiter] : undefined
  return binding ? (await binding.limit({ key: account.id })).success === true : false
}
