import { FREE_MAX_KEYS, FREE_MONTHLY_CHECKS, PLAN_MS, PLANS, PRICE_MICROS, REMINDER_MS, type Plan, type PlanId } from './config'
import { isInternal } from './internal'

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
  /** The current plan, or the last one once `plan_expires_at` has passed. */
  plan: PlanId | null
  /** Plan checks left. They count only until `plan_expires_at`. */
  plan_checks: number
  plan_expires_at: number
  /** The last payment applied to the plan. */
  plan_payment_id: string | null
  /** Goes up whenever access is taken away. Not there before migration 0005. See `SAME_ACCESS`. */
  access_epoch: number
  /** 1 for an account that is not charged. Set by hand in D1 only. Not there before migration 0006. See internal.ts. */
  internal?: number
}

/** The account a request was let in to, and the access epoch it had then. */
export type Access = Pick<Account, 'id' | 'access_epoch'>

/**
 * True while nobody took access to the account away since the request was let in. Part of every write that gives access,
 * so a request that was on its way during a rotation or a sign out cannot leave a key, a sign in, an app or an address behind.
 */
export const SAME_ACCESS = (id: string, epoch: string): string => `EXISTS (SELECT 1 FROM accounts WHERE id = ${id} AND access_epoch = ${epoch})`

/** The address that has been on account `id` longest, in the order of `listEmails`. It is the one that confirms what the owner does. Null without an address. */
export const OWNER_EMAIL = (id: string): string => `(SELECT email FROM account_emails WHERE account_id = ${id} ORDER BY created_at, rowid LIMIT 1)`

export type DepositStatus = 'settling' | 'failed' | 'unresolved' | 'credited'
/** One payment: a prepaid deposit, or the payment for a plan when `plan` is set. */
export interface Deposit {
  payment_id: string
  account_id: string
  amount_micros: number
  status: DepositStatus
  tx_hash: string | null
  created_at: number
  updated_at: number
  plan: PlanId | null
  /** The checks this payment buys. Set exactly when `plan` is. */
  plan_quota: number | null
  /**
   * Not there before migration 0004. `transfer` is a normal USDC transfer, which the Worker puts on record only when it
   * credits it (creditTransfer). One without a credit was written by hand (README, "Unmatched transfers").
   */
  method?: 'x402' | 'transfer'
  /** The wallet that sent a transfer. Null for x402. */
  payer?: string | null
}

/** An API key next to the primary one, which is `accounts.key_hash`. */
export interface ExtraKey {
  id: string
  account_id: string
  key_hash: string
  name: string
  created_at: number
  revoked_at: number | null
}

/** What paid for a check. `internal`: nothing, because the account is internal. */
export type Source = 'plan' | 'free' | 'prepaid' | 'internal'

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

/**
 * Takes one check: from the plan while it is active and has any left, then a free one while the month has any, then a
 * prepaid one. Null when there is none. `account` may be a moment old: it only saves the first statement for the
 * accounts that have no plan.
 *
 * An internal account pays with nothing, whatever it has. Its check is still recorded, with the times every check writes.
 */
export async function consumeCheck(db: BillingDb, account: Account, now: number): Promise<{ source: Source; account: Account } | null> {
  const { id } = account
  const month = monthOf(now)
  if (isInternal(account)) {
    const internal = await one<Account>(db.prepare('UPDATE accounts SET last_check_at = ?2, remind_after = ?3 WHERE id = ?1 AND internal = 1 RETURNING *').bind(id, now, now + REMINDER_MS))
    if (internal) return { source: 'internal', account: internal }
  }
  if (account.plan_expires_at > now && account.plan_checks > 0) {
    const planned = await one<Account>(db.prepare(
      `UPDATE accounts SET plan_checks = plan_checks - 1, last_check_at = ?2, remind_after = ?3
       WHERE id = ?1 AND plan_expires_at > ?2 AND plan_checks > 0 RETURNING *`,
    ).bind(id, now, now + REMINDER_MS))
    if (planned) return { source: 'plan', account: planned }
  }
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
       plan_checks = plan_checks + CASE WHEN ?7 = 'plan' THEN 1 ELSE 0 END,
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

/** The payment that a transaction on Base paid for, x402 or transfer. */
export function findDepositByTx(db: BillingDb, txHash: string): Promise<Deposit | null> {
  return one<Deposit>(db.prepare('SELECT * FROM deposits WHERE tx_hash = ?1').bind(txHash))
}

const selectOpenDeposit = (db: BillingDb, accountId: string) =>
  db.prepare("SELECT * FROM deposits WHERE account_id = ?1 AND status IN ('settling', 'unresolved') ORDER BY created_at, payment_id LIMIT 1").bind(accountId)

/** The oldest deposit of an account whose money may have moved without a credit yet, or null. */
export function findOpenDeposit(db: BillingDb, accountId: string): Promise<Deposit | null> {
  return one<Deposit>(selectOpenDeposit(db, accountId))
}

/** 1 for the smallest plan. Written from PLANS, so SQL and code cannot disagree about which plan is larger. */
const rank = (column: string): string => `CASE ${column} ${PLANS.map((plan, i) => `WHEN '${plan.id}' THEN ${i + 1}`).join(' ')} ELSE 0 END`

/**
 * Whether an account can start `plan` now. The same plan can always be renewed. A larger one can start while the current
 * one has at most 30 days left, so its own 30 days never end sooner. A smaller one has to wait.
 */
export function planAllowed(account: Account, plan: Plan, now: number): boolean {
  if (account.plan_expires_at <= now || account.plan === plan.id) return true
  return PLANS.findIndex((item) => item.id === account.plan) < PLANS.indexOf(plan) && account.plan_expires_at <= now + PLAN_MS
}

/** The same rule in SQL. ?4 is now and ?7 the plan. */
const PLAN_ALLOWED = `(plan_expires_at <= ?4 OR plan IS ?7 OR (${rank('plan')} < ${rank('?7')} AND plan_expires_at <= ?4 + ${PLAN_MS}))`

/**
 * Reserves a payment before it is settled. One statement on the primary key, so only one of any number of concurrent
 * requests gets true. A payment stays with the first account, amount and purpose it was reserved for. `retry` says what
 * the caller read: false takes a payment that is new or `failed`, true takes one whose money may already have moved
 * (`unresolved`, or `settling` and stale). A row that changed since that read is not taken, so nobody settles an
 * unclear payment as if it were a new one. `now` also names this claim, for closeDeposit.
 *
 * A plan payment that was not sent before is taken only while the account has no other open payment and may start that
 * plan. Both are part of the statement, so of two plan payments sent at once only one is settled.
 */
export async function claimDeposit(
  db: BillingDb, paymentId: string, accountId: string, amount: number, now: number, retry: boolean, plan: Plan | null = null,
): Promise<boolean> {
  const row = await one(db.prepare(
    `INSERT INTO deposits (payment_id, account_id, amount_micros, status, created_at, updated_at, plan, plan_quota)
     SELECT ?1, ?2, ?3, 'settling', ?4, ?4, ?7, ?8
     WHERE ?7 IS NULL OR ?6 = 1 OR (
       NOT EXISTS (SELECT 1 FROM deposits WHERE account_id = ?2 AND payment_id <> ?1 AND status IN ('settling', 'unresolved'))
       AND EXISTS (SELECT 1 FROM accounts WHERE id = ?2 AND ${PLAN_ALLOWED}))
     ON CONFLICT (payment_id) DO UPDATE SET status = 'settling', updated_at = ?4
       WHERE deposits.account_id = ?2 AND deposits.amount_micros = ?3 AND deposits.plan IS ?7
         AND CASE WHEN ?6 = 1 THEN deposits.status = 'unresolved' OR (deposits.status = 'settling' AND deposits.updated_at < ?5)
           ELSE deposits.status = 'failed' END
     RETURNING payment_id`,
  ).bind(paymentId, accountId, amount, now, now - STALE_SETTLING_MS, retry ? 1 : 0, plan?.id ?? null, plan?.checks ?? null))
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
  const [credited] = await db.batch<Account>(depositCredit(db, paymentId, txHash, now))
  return credited?.results[0] ?? null
}

const depositCredit = (db: BillingDb, paymentId: string, txHash: string, now: number): BillingStatement[] => [
  // A first deposit starts the 30 days. An account that has made a check keeps counting from that check.
  db.prepare(
    `UPDATE accounts SET prepaid_micros = prepaid_micros + (SELECT amount_micros FROM deposits WHERE payment_id = ?1),
       credited_micros = credited_micros + (SELECT amount_micros FROM deposits WHERE payment_id = ?1),
       remind_after = CASE WHEN last_check_at IS NULL THEN ?2 ELSE remind_after END
     WHERE id = (SELECT account_id FROM deposits WHERE payment_id = ?1 AND status = 'settling' AND plan IS NULL) RETURNING *`,
  ).bind(paymentId, now + REMINDER_MS),
  db.prepare("UPDATE deposits SET status = 'credited', tx_hash = ?2, updated_at = ?3 WHERE payment_id = ?1 AND status = 'settling' AND plan IS NULL").bind(paymentId, txHash, now),
]

/**
 * Applies a settled plan payment. Always gives the whole quota, whatever happened since the payment was reserved:
 *   - no active plan: the plan starts now, for 30 days. What was left of an expired plan is gone.
 *   - the same plan is active: 30 days are added to its end, and the quota to the checks that are left.
 *   - another plan is active: the larger of the two applies. The quota is added to the checks that are left, and the
 *     plan ends 30 days from now, or later when it already did.
 * It applies nothing while the payment in `plan_payment_id` is still open. That is this payment itself when a credit by
 * hand was cut off, which then only needs its row marked, or another one that has to be finished first. README, "Unresolved plan payments", has
 * the same statements for an operator. Null when there was nothing to apply.
 */
export async function creditPlan(db: BillingDb, paymentId: string, txHash: string, now: number): Promise<Account | null> {
  const [credited] = await db.batch<Account>(planCredit(db, paymentId, txHash, now))
  return credited?.results[0] ?? null
}

/** The payment that was applied last is not marked as credited yet, so no other one may be applied to the plan. */
const PLAN_UNFINISHED = "EXISTS (SELECT 1 FROM deposits AS o WHERE o.payment_id = accounts.plan_payment_id AND o.status <> 'credited')"

const planCredit = (db: BillingDb, paymentId: string, txHash: string, now: number): BillingStatement[] => [
  db.prepare(
    `UPDATE accounts SET
       plan = CASE WHEN accounts.plan_expires_at > ?2 AND ${rank('accounts.plan')} > ${rank('d.plan')} THEN accounts.plan ELSE d.plan END,
       plan_checks = CASE WHEN accounts.plan_expires_at > ?2 THEN accounts.plan_checks ELSE 0 END + d.plan_quota,
       plan_expires_at = CASE WHEN accounts.plan_expires_at > ?2 AND accounts.plan = d.plan THEN accounts.plan_expires_at + ${PLAN_MS}
         ELSE MAX(accounts.plan_expires_at, ?2 + ${PLAN_MS}) END,
       plan_payment_id = d.payment_id
     FROM deposits AS d
     WHERE d.payment_id = ?1 AND d.status = 'settling' AND d.plan IS NOT NULL AND accounts.id = d.account_id AND NOT ${PLAN_UNFINISHED}
     RETURNING *`,
  ).bind(paymentId, now),
  db.prepare(
    `UPDATE deposits SET status = 'credited', tx_hash = ?2, updated_at = ?3
     WHERE payment_id = ?1 AND status = 'settling' AND EXISTS (SELECT 1 FROM accounts WHERE id = deposits.account_id AND plan_payment_id = deposits.payment_id)`,
  ).bind(paymentId, txHash, now),
]

/** A USDC transfer whose receipt on Base was checked, and what it pays for. */
export interface Transfer {
  paymentId: string
  accountId: string
  /** The wallet that sent it, in lower case. */
  payer: string
  txHash: string
  amount: number
  /** Null for a prepaid deposit. */
  plan: Plan | null
}

/**
 * Writes a checked transfer and credits it, in one transaction and with the statements of a settled x402 payment. Its
 * payment_id and its tx_hash are both unique, so of any number of requests with one transaction only the first one does
 * anything. A plan that cannot be applied now is not written, so a transfer is on record exactly when it is credited, and
 * until then its owner can still claim it for something else. Null when there was nothing to credit.
 */
export async function creditTransfer(db: BillingDb, { paymentId, accountId, payer, txHash, amount, plan }: Transfer, now: number): Promise<Account | null> {
  const [, credited] = await db.batch<Account>([
    db.prepare(
      `INSERT INTO deposits (payment_id, account_id, amount_micros, status, tx_hash, created_at, updated_at, plan, plan_quota, method, payer)
       SELECT ?1, ?2, ?3, 'settling', ?5, ?4, ?4, ?7, ?8, 'transfer', ?6
       WHERE ?7 IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE id = ?2 AND ${PLAN_ALLOWED} AND NOT ${PLAN_UNFINISHED})
       ON CONFLICT DO NOTHING`,
    ).bind(paymentId, accountId, amount, now, txHash, payer, plan?.id ?? null, plan?.checks ?? null),
    ...(plan ? planCredit : depositCredit)(db, paymentId, txHash, now),
  ])
  return credited?.results[0] ?? null
}

/** Throws while the database lacks migration 0004, so that nobody is asked for a transfer that could not be credited yet. */
export async function requireTransferColumns(db: BillingDb): Promise<void> {
  await db.prepare('SELECT method, payer FROM deposits LIMIT 0').run()
}

/** An extra key with its account, and how many keys of that account, not revoked, are older. */
export async function findExtraKey(db: BillingDb, keyId: string): Promise<{ key: ExtraKey; older: number; account: Account } | null> {
  const [keys, accounts] = await db.batch<unknown>([
    db.prepare(
      `SELECT *, (SELECT COUNT(*) FROM api_keys AS o WHERE o.account_id = k.account_id AND o.revoked_at IS NULL
         AND (o.created_at, o.id) < (k.created_at, k.id)) AS older FROM api_keys AS k WHERE k.id = ?1`,
    ).bind(keyId),
    db.prepare('SELECT * FROM accounts WHERE id = (SELECT account_id FROM api_keys WHERE id = ?1)').bind(keyId),
  ])
  const key = keys?.results[0] as (ExtraKey & { older: number }) | undefined
  const account = accounts?.results[0] as Account | undefined
  return key && account ? { key, older: key.older, account } : null
}

const selectKeys = (db: BillingDb, accountId: string) =>
  db.prepare('SELECT * FROM api_keys WHERE account_id = ?1 AND revoked_at IS NULL ORDER BY created_at, id').bind(accountId)

/** An account with its open payment and its extra keys that are not revoked, oldest first, read in one transaction. */
export async function findAccountAndKeys(db: BillingDb, id: string): Promise<{ account: Account | null; open: Deposit | null; keys: ExtraKey[] }> {
  const [account, open, keys] = await db.batch<unknown>([selectAccount(db, id), selectOpenDeposit(db, id), selectKeys(db, id)])
  return { account: (account?.results[0] ?? null) as Account | null, open: (open?.results[0] ?? null) as Deposit | null, keys: (keys?.results ?? []) as ExtraKey[] }
}

/** The key cap of an account's active plan at ?4, or the cap without a plan. */
const KEY_CAP = `CASE WHEN plan_expires_at > ?4 THEN CASE plan ${PLANS.map((plan) => `WHEN '${plan.id}' THEN ${plan.maxKeys}`).join(' ')} ELSE ${FREE_MAX_KEYS} END ELSE ${FREE_MAX_KEYS} END`

/** Adds a key while the account has fewer than its plan allows, and the access of the caller stands. One statement, so requests that race cannot pass the cap. The primary key counts as one. */
export function insertKey(db: BillingDb, key: { id: string; access: Access; keyHash: string; name: string }, now: number): Promise<ExtraKey | null> {
  return one<ExtraKey>(db.prepare(
    `INSERT INTO api_keys (id, account_id, key_hash, name, created_at) SELECT ?1, ?2, ?3, ?5, ?4
     WHERE 1 + (SELECT COUNT(*) FROM api_keys WHERE account_id = ?2 AND revoked_at IS NULL) < (SELECT ${KEY_CAP} FROM accounts WHERE id = ?2 AND access_epoch = ?6)
     RETURNING *`,
  ).bind(key.id, key.access.id, key.keyHash, now, key.name, key.access.access_epoch))
}

const REPLACE_PRIMARY = `UPDATE accounts SET key_hash = ?3, access_epoch = access_epoch + 1 WHERE id = ?1 AND key_hash = ?2 AND ${OWNER_EMAIL('?1')} IS ?4`

/**
 * Puts the hash of a new secret in the place of the primary key that `account` was read with, which stops working in the
 * same statement. False when the key or the access changed since, so of two rotations that race only one hands out a key,
 * and that key works. `proof` is the address whose code the caller showed, null when the account has none: an address
 * that was linked since then stops the rotation too.
 */
export async function replacePrimaryHash(db: BillingDb, account: Account, newHash: string, proof: string | null): Promise<boolean> {
  return await one(db.prepare(`${REPLACE_PRIMARY} AND access_epoch = ?5 RETURNING id`).bind(account.id, account.key_hash, newHash, proof, account.access_epoch)) !== null
}

/**
 * The same for a recovery. It asks for the credential of the caller itself, the old key or the sign in `session`, and not
 * for the epoch: somebody with a stolen key can move the epoch at will, for example by disconnecting apps in a loop, and
 * must not be able to make a recovery fail with that.
 */
export const recoverPrimary = (db: BillingDb, account: Account, newHash: string, proof: string | null, session: string | null): BillingStatement =>
  db.prepare(`${REPLACE_PRIMARY} AND (?5 IS NULL OR EXISTS (SELECT 1 FROM web_sessions WHERE token_hash = ?5 AND revoked_at IS NULL)) RETURNING id`)
    .bind(account.id, account.key_hash, newHash, proof, session)

/** The same for an extra key. Its row stays, so it keeps its id, its name and its place in the order of the key cap. */
export async function replaceExtraHash(db: BillingDb, access: Access, keyId: string, oldHash: string, newHash: string): Promise<boolean> {
  return await one(db.prepare(
    `UPDATE api_keys SET key_hash = ?3 WHERE id = ?1 AND key_hash = ?2 AND revoked_at IS NULL AND ${SAME_ACCESS('?4', '?5')} RETURNING id`,
  ).bind(keyId, oldHash, newHash, access.id, access.access_epoch)) !== null
}

/** Revokes a key of this account, for good. Repeating it keeps the first time. Null when the account has no such key. */
export function revokeKey(db: BillingDb, accountId: string, keyId: string, now: number): Promise<ExtraKey | null> {
  return one<ExtraKey>(db.prepare('UPDATE api_keys SET revoked_at = COALESCE(revoked_at, ?3) WHERE id = ?1 AND account_id = ?2 RETURNING *').bind(keyId, accountId, now))
}
