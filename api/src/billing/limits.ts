import { allowRequest } from '../ratelimit'
import { withTimeout } from '../time'
import type { AppEnv, RateLimiter } from '../types'
import { activePlan, apiKeyOf, BillingError, callerOf } from './accounts'
import { billingEnabled } from './config'
import { isInternal } from './internal'
import { forgetInternal, rememberInternal, seenInternal } from './internalkeys'
import { METER_MS } from './meter'
import type { BillingDb } from './store'

/**
 * The rate limit of the two metered checks. The standard limit per IP address comes first and is all there is while
 * billing is off. A request over it still passes when its API key belongs to an account whose plan has a limit of its
 * own, counted per account, with room left. So a plan never gives less than the standard limit, and the usual request
 * costs no extra D1 read.
 *
 * An internal account passes too, because many users can be behind the one address it calls from. Its own limit is
 * counted by the meter, which runs after this and knows the account of every check (internal.ts).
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
  const db = env.BILLING_DB
  // Unlike the standard limit, a missing binding must not open the gate.
  if (!key || !db) return false
  const known = await allowedAsInternal(db, key, env)
  if (known !== null) return known
  // Bounds the lookups that one address can cause with made up keys.
  if (!env.COMPANY_LIMIT || !(await allowRequest(env.COMPANY_LIMIT, request))) return false
  const now = Date.now()
  const { account } = await callerOf(db, key, now)
  if (isInternal(account)) {
    await rememberInternal(key, account.id)
    return true
  }
  const limiter = activePlan(account, now)?.limiter
  const binding = limiter ? env[limiter] : undefined
  return binding ? (await binding.limit({ key: account.id })).success === true : false
}

/**
 * A key that was seen on an internal account has lookups of its own, as many a minute as the account has checks. It asks
 * for them before the ones of its address, which it needs only once per Worker instance, so it leaves those to others.
 * Null for every other key, and when INTERNAL_LIMIT is missing or fails: then the lookups of the address decide.
 */
async function allowedAsInternal(db: BillingDb, key: string, env: AppEnv): Promise<boolean | null> {
  const id = env.INTERNAL_LIMIT && await seenInternal(key)
  if (!env.INTERNAL_LIMIT || !id) return null
  try {
    // Not the bare id: under that the meter counts the checks.
    if ((await env.INTERNAL_LIMIT.limit({ key: `lookup:${id}` })).success !== true) return false
  } catch {
    return null
  }
  try {
    if (isInternal((await callerOf(db, key, Date.now())).account)) return true
  } catch (err) {
    // Revoked, rotated or paused. When D1 did not answer, the key may still be good.
    if (err instanceof BillingError) await forgetInternal(key)
    throw err
  }
  // The owner took the flag away. From here on it is a key like any other.
  await forgetInternal(key)
  return null
}
