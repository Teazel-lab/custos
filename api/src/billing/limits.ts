import { allowRequest } from '../ratelimit'
import { withTimeout } from '../time'
import type { AppEnv, RateLimiter } from '../types'
import { activePlan, apiKeyOf, callerOf } from './accounts'
import { billingEnabled } from './config'
import { isInternal } from './internal'
import { METER_MS } from './meter'

/**
 * The rate limit of the two metered checks. The standard limit per IP address comes first and is all there is while
 * billing is off. A request over it still passes when its API key belongs to an account whose plan has a limit of its
 * own, counted per account, with room left. So a plan never gives less than the standard limit, and the usual request
 * costs no extra D1 read.
 *
 * The standard limit never refuses an internal account: many users can be behind the one address it calls from. Its own
 * limit is counted by the meter, which runs after this and knows the account of every check (internal.ts).
 */
export async function allowCheck(standard: RateLimiter | undefined, request: Request, env: AppEnv): Promise<boolean> {
  if (await allowRequest(standard, request)) return true
  if (!billingEnabled(env)) return false
  try {
    return await withTimeout(() => allowedByAccount(request, env), METER_MS, 'plan limit')
  } catch {
    // No key, a bad key, or D1 did not answer: the standard limit has already said no.
    return false
  }
}

async function allowedByAccount(request: Request, env: AppEnv): Promise<boolean> {
  const key = apiKeyOf(request)
  // Unlike the standard limit, a missing binding must not open the gate.
  if (!key || !env.BILLING_DB) return false
  // Bounds the lookups that one address can cause with made up keys. An internal account can send more from one address
  // than the first bound allows, so the second one is as high as its ceiling. Past the first, nobody else gets through.
  const forPlans = await hasRoom(env.COMPANY_LIMIT, request)
  if (!forPlans && !(await hasRoom(env.INTERNAL_LIMIT, request))) return false
  const now = Date.now()
  const { account } = await callerOf(env.BILLING_DB, key, now)
  if (isInternal(account)) return true
  if (!forPlans) return false
  const limiter = activePlan(account, now)?.limiter
  const binding = limiter ? env[limiter] : undefined
  return binding ? (await binding.limit({ key: account.id })).success === true : false
}

const hasRoom = async (limiter: RateLimiter | undefined, request: Request): Promise<boolean> => limiter !== undefined && allowRequest(limiter, request)
