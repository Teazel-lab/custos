import type { AppEnv } from '../types'
import type { Account } from './store'

/**
 * An account of Custos itself: its checks are not charged and do not run out. Only `accounts.internal` says so, and only
 * the owner of Custos sets that, by hand in D1 (README, "Internal accounts"). Nothing in this Worker writes the column.
 * Not there before migration 0006, and then nobody is internal.
 */
export const isInternal = (account: Account): boolean => account.internal === 1

/**
 * Counts one check of an internal account, per account id. Its key has no balance that could run out, so this ceiling is
 * all that protects the shared providers: every check of the account is counted here, also one that the limit per IP
 * address let through. Without INTERNAL_LIMIT the ceiling of the company plan stands in.
 *
 * True when neither binding is there or answers. Such a request passed the standard limit, as for any other account:
 * allowCheck lets nobody past that without a binding. A limiter that throws lets a request through everywhere (ratelimit.ts).
 */
export async function withinInternalLimit(env: AppEnv, accountId: string): Promise<boolean> {
  for (const limiter of [env.INTERNAL_LIMIT, env.COMPANY_LIMIT]) {
    if (!limiter) continue
    try {
      return (await limiter.limit({ key: accountId })).success !== false
    } catch {
      // The next one.
    }
  }
  return true
}
