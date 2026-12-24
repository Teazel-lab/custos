import { FREE_MONTHLY_CHECKS, PRICE_MICROS, REMINDER_MS } from './config'

/** The part of a D1 binding this folder uses. `D1Database` is assignable to it. */
export interface BillingStatement {
  bind(...values: unknown[]): BillingStatement
  run<T = unknown>(): Promise<{ results: T[] }>
}
export interface BillingDb {
  prepare(sql: string): BillingStatement
  /** One transaction: every statement lands, or none does. */
  batch<T = unknown>(statements: BillingStatement[]): Promise<{ results: T[] }[]>
}

/**
 * Why D1 and not KV or a Durable Object: KV is eventually consistent, so two checks could spend the same credit. An
 * object per account cannot see that a payment was already used by another account, and cannot list who is due a
 * reminder. In D1 every balance change below is one statement (or one batch), and a primary key makes a payment unique.
 */
export interface Account {
  id: string
  key_hash: string
  created_at: number
  free_month: string
  free_used: number
  prepaid_micros: number
  /** All deposits ever added to `prepaid_micros`. Only for finding and repairing a half finished credit. */
  credited_micros: number
  last_check_at: number | null
  last_reminder_at: number | null
  remind_after: number
}

export type DepositStatus = 'settling' | 'failed' | 'unresolved' | 'credited'
export interface Deposit {
  payment_id: string
  account_id: string
  amount_micros: number
  status: DepositStatus
  tx_hash: string | null
  created_at: number
  updated_at: number
}

export type Source = 'free' | 'prepaid'

/** A Worker that died while settling leaves its row behind. After this long the owner may try that payment again. */
export const STALE_SETTLING_MS = 120_000

async function one<T>(statement: BillingStatement): Promise<T | null> {
  return (await statement.run<T>()).results[0] ?? null
}

/** The UTC calendar month, `YYYY-MM`. */
export function monthOf(now: number): string {
  return new Date(now).toISOString().slice(0, 7)
}

export async function insertAccount(db: BillingDb, id: string, keyHash: string, now: number): Promise<void> {
  await db.prepare('INSERT INTO accounts (id, key_hash, created_at, remind_after) VALUES (?1, ?2, ?3, ?4)').bind(id, keyHash, now, now + REMINDER_MS).run()
}

const selectAccount = (db: BillingDb, id: string) => db.prepare('SELECT * FROM accounts WHERE id = ?1').bind(id)

export function findAccount(db: BillingDb, id: string): Promise<Account | null> {
  return one<Account>(selectAccount(db, id))
}

/**
 * An account and its open deposit, read in one transaction. Read one after the other, a credit that lands in between
 * would show in neither: not yet in the balance, and no longer as an open deposit.
 */
export async function findAccountAndOpenDeposit(db: BillingDb, id: string): Promise<{ account: Account | null; open: Deposit | null }> {
  const [account, open] = await db.batch<unknown>([selectAccount(db, id), selectOpenDeposit(db, id)])
  return { account: (account?.results[0] ?? null) as Account | null, open: (open?.results[0] ?? null) as Deposit | null }
}

/** Takes one check: a free one while the month has any left, then a prepaid one. Null when there is neither. */
export async function consumeCheck(db: BillingDb, id: string, now: number): Promise<{ source: Source; account: Account } | null> {
  const month = monthOf(now)
  // free_month never moves back, so a request that crosses midnight cannot reopen the old month.
  const free = await one<Account>(db.prepare(
    `UPDATE accounts SET free_used = CASE WHEN free_month < ?2 THEN 1 ELSE free_used + 1 END, free_month = MAX(free_month, ?2),
       last_check_at = ?3, remind_after = ?4
     WHERE id = ?1 AND (free_month < ?2 OR free_used < ${FREE_MONTHLY_CHECKS}) RETURNING *`,
  ).bind(id, month, now, now + REMINDER_MS))
  if (free) return { source: 'free', account: free }
  const prepaid = await one<Account>(db.prepare(
    `UPDATE accounts SET prepaid_micros = prepaid_micros - ${PRICE_MICROS}, last_check_at = ?2, remind_after = ?3
     WHERE id = ?1 AND prepaid_micros >= ${PRICE_MICROS} RETURNING *`,
  ).bind(id, now, now + REMINDER_MS))
  return prepaid ? { source: 'prepaid', account: prepaid } : null
}

/**
 * Gives back a check that returned no verdict, to where it came from. `before` is the account as read before the
 * check: its times come back too, unless another check has moved them since.
 */
export async function refundCheck(db: BillingDb, before: Account, taken: { source: Source; account: Account }): Promise<void> {
  await db.prepare(
    `UPDATE accounts SET
       prepaid_micros = prepaid_micros + CASE WHEN ?7 = 'prepaid' THEN ${PRICE_MICROS} ELSE 0 END,
       free_used = CASE WHEN ?7 = 'free' AND free_month = ?6 AND free_used > 0 THEN free_used - 1 ELSE free_used END,
       last_check_at = CASE WHEN last_check_at = ?2 THEN ?3 ELSE last_check_at END,
       last_reminder_at = CASE WHEN last_check_at = ?2 THEN ?4 ELSE last_reminder_at END,
       remind_after = CASE WHEN last_check_at = ?2 THEN ?5 ELSE remind_after END
     WHERE id = ?1`,
  ).bind(before.id, taken.account.last_check_at, before.last_check_at, before.last_reminder_at, before.remind_after, taken.account.free_month, taken.source).run()
}

/** `remind_after < now` is "more than 30 days", not "30 days". */
const DUE = `prepaid_micros >= ${PRICE_MICROS} AND remind_after < ?1`

export function reminderDue(account: Account, now: number): boolean {
  return account.prepaid_micros >= PRICE_MICROS && account.remind_after < now
}

/** Marks one reminder as shown. Null when it is not due, or when another request showed it first. */
export function claimReminder(db: BillingDb, id: string, now: number): Promise<Account | null> {
  return one<Account>(db.prepare(`UPDATE accounts SET last_reminder_at = ?1, remind_after = ?2 WHERE id = ?3 AND ${DUE} RETURNING *`).bind(now, now + REMINDER_MS, id))
}

/** Accounts that are due, longest waiting first. Reads the partial index only. Changes nothing. */
export async function listDue(db: BillingDb, now: number, limit: number): Promise<Account[]> {
  return (await db.prepare(`SELECT * FROM accounts WHERE ${DUE} ORDER BY remind_after LIMIT ?2`).bind(now, limit).run<Account>()).results
}

/** The same accounts, marked as reminded in one statement. */
export async function claimDue(db: BillingDb, now: number, limit: number): Promise<Account[]> {
  return (await db.prepare(
    `UPDATE accounts SET last_reminder_at = ?1, remind_after = ?2
     WHERE id IN (SELECT id FROM accounts WHERE ${DUE} ORDER BY remind_after LIMIT ?3) RETURNING *`,
  ).bind(now, now + REMINDER_MS, limit).run<Account>()).results
}

export function findDeposit(db: BillingDb, paymentId: string): Promise<Deposit | null> {
  return one<Deposit>(db.prepare('SELECT * FROM deposits WHERE payment_id = ?1').bind(paymentId))
}

const selectOpenDeposit = (db: BillingDb, accountId: string) =>
  db.prepare("SELECT * FROM deposits WHERE account_id = ?1 AND status IN ('settling', 'unresolved') ORDER BY created_at, payment_id LIMIT 1").bind(accountId)

/** The oldest deposit of an account whose money may have moved without a credit yet, or null. */
export function findOpenDeposit(db: BillingDb, accountId: string): Promise<Deposit | null> {
  return one<Deposit>(selectOpenDeposit(db, accountId))
}

/**
 * Reserves a payment before it is settled. One statement on the primary key, so only one of any number of concurrent
 * requests gets true. A payment stays with the first account and amount it was reserved for. `retry` says what the
 * caller read: false takes a payment that is new or `failed`, true takes one whose money may already have moved
 * (`unresolved`, or `settling` and stale). A row that changed since that read is not taken, so nobody settles an
 * unclear payment as if it were a new one. `now` also names this claim, for closeDeposit.
 */
export async function claimDeposit(db: BillingDb, paymentId: string, accountId: string, amount: number, now: number, retry: boolean): Promise<boolean> {
  const row = await one(db.prepare(
    `INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at) VALUES (?1, ?2, ?3, 'settling', ?4, ?4)
     ON CONFLICT (payment_id) DO UPDATE SET status = 'settling', updated_at = ?4
       WHERE deposits.account_id = ?2 AND deposits.amount_micros = ?3
         AND CASE WHEN ?6 = 1 THEN deposits.status = 'unresolved' OR (deposits.status = 'settling' AND deposits.updated_at < ?5)
           ELSE deposits.status = 'failed' END
     RETURNING payment_id`,
  ).bind(paymentId, accountId, amount, now, now - STALE_SETTLING_MS, retry ? 1 : 0))
  return row !== null
}

/** Ends the claim made at `claimedAt`. False when it is no longer that claim: a stale one that a retry took over. */
export async function closeDeposit(db: BillingDb, paymentId: string, status: 'failed' | 'unresolved', claimedAt: number, now: number): Promise<boolean> {
  const row = await one(db.prepare(
    "UPDATE deposits SET status = ?2, updated_at = ?3 WHERE payment_id = ?1 AND status = 'settling' AND updated_at = ?4 RETURNING payment_id",
  ).bind(paymentId, status, now, claimedAt))
  return row !== null
}

/**
 * Adds a settled payment to the balance. Both statements depend on the row still being `settling`, and they are one
 * transaction, so running this twice credits once. Null when there was nothing to credit.
 */
export async function creditDeposit(db: BillingDb, paymentId: string, txHash: string, now: number): Promise<Account | null> {
  const [credited] = await db.batch<Account>([
    // A first deposit starts the 30 days. An account that has made a check keeps counting from that check.
    db.prepare(
      `UPDATE accounts SET prepaid_micros = prepaid_micros + (SELECT amount_micros FROM deposits WHERE payment_id = ?1),
         credited_micros = credited_micros + (SELECT amount_micros FROM deposits WHERE payment_id = ?1),
         remind_after = CASE WHEN last_check_at IS NULL THEN ?2 ELSE remind_after END
       WHERE id = (SELECT account_id FROM deposits WHERE payment_id = ?1 AND status = 'settling') RETURNING *`,
    ).bind(paymentId, now + REMINDER_MS),
    db.prepare("UPDATE deposits SET status = 'credited', tx_hash = ?2, updated_at = ?3 WHERE payment_id = ?1 AND status = 'settling'").bind(paymentId, txHash, now),
  ])
  return credited?.results[0] ?? null
}
