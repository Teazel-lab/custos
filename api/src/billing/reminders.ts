import type { AppEnv } from '../types'
import { reminderFor, type BalanceReminder } from './accounts'
import { billingEnabled } from './config'
import { claimDue, listDue } from './store'

/** Most accounts one run looks at. The rest are still due on the next run. */
export const REMINDER_BATCH = 50
const DAY = 86_400_000
/** The Cron Trigger fires every 5 minutes. Only the first run of a UTC day checks for reminders. */
const CRON_MS = 300_000

/** Sends one reminder somewhere. Custos stores no contact details, so none is built in. */
export type ReminderHook = (account: { accountId: string; reminder: BalanceReminder }) => Promise<void>

/**
 * Finds accounts with unused prepaid checks and no check for more than 30 days. One indexed D1 statement, no KV and no
 * scan. Without a hook it only counts them: the owner sees the reminder in the next balance or check response, and
 * marking it here would hide it. With a hook, each account is marked first, so it is reminded at most once per 30 days
 * even when the hook fails.
 */
export async function runReminders(env: AppEnv, now: number, hook?: ReminderHook): Promise<number> {
  const db = env.BILLING_DB
  if (!billingEnabled(env) || !db) return 0
  if (!hook) return (await listDue(db, now, REMINDER_BATCH)).length
  const due = await claimDue(db, now, REMINDER_BATCH)
  await Promise.allSettled(due.map(async (account) => hook({ accountId: account.id, reminder: reminderFor(account) })))
  return due.length
}

/** Called by every cron run while billing is on. Works once a day, never throws, and logs a count without account ids. */
export async function remindersScheduled(env: AppEnv, scheduledTime: number, hook?: ReminderHook): Promise<void> {
  if (scheduledTime % DAY >= CRON_MS) return
  try {
    const due = await runReminders(env, scheduledTime, hook)
    if (due > 0) console.log(JSON.stringify({ billing: 'reminders_due', count: due, capped: due === REMINDER_BATCH }))
  } catch {
    console.error(JSON.stringify({ billing: 'reminders_failed' }))
  }
}
