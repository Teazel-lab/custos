import { HttpError, json } from '../http'
import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import { balanceView, BillingError, depositUnconfirmed, openDepositOf, SEND_AGAIN, unavailable } from './accounts'
import { checksFor, DEPOSIT_URL, MIN_DEPOSIT_MICROS, usd, type Plan } from './config'
import {
  claimDeposit, closeDeposit, creditDeposit, creditPlan, findAccount, findDeposit, STALE_SETTLING_MS, type Account, type BillingDb, type Deposit,
} from './store'
import {
  AmountRejected, carriesPayment, checkTimes, facilitatorReady, paymentRequired, PaymentRejected, readPayment, receiptHeader, settlePayment, verifyPayment,
  type Payment, type Resource,
} from './x402'

export const CREDIT_TRIES = 3

/** What a request pays for. Deposits and plans take the same way through this file, so the money rules are the same. */
export interface Order {
  /** Null for a prepaid deposit. */
  plan: Plan | null
  /** The exact amount to pay, or null for a deposit that names none. */
  amount: number | null
  resource(amount: number): Resource
  /** The text of the 402 answer to a request without a payment. */
  ask: string
  /** The refusal of a payment that is not `amount`. */
  mismatch: string
  /** The refusal while no facilitator is set, or its CDP keys cannot be used. */
  closed: string
  /** Throws the 409 that takes the place of payment terms, when nobody should sign a payment for this now. */
  requireOpen(why?: Why): Promise<void>
}

/** The payment on the request, when it had one: `refusal` is what was wrong with it, `unsent` the id of one that was not settled yet. */
export interface Why { refusal?: string; unsent?: string }

/** POST /v1/deposit for a known account. `requested` is the amount in the body, or null when there was none. */
export function deposit(request: Request, env: AppEnv, db: BillingDb, account: Account, requested: number | null, ctx?: Background): Promise<Response> {
  return pay(request, env, db, account, {
    plan: null,
    amount: requested,
    resource: (amount) => ({ url: DEPOSIT_URL, description: `Prepaid Custos pre-sign checks: ${checksFor(amount)} checks for $${usd(amount)}` }),
    ask: 'Payment required to deposit.',
    mismatch: 'The payment does not match the requested amount.',
    closed: 'Deposits are not open',
    async requireOpen(why) {
      const open = await openDepositOf(db, account.id)
      if (open) throw depositUnconfirmed(open, why?.refusal)
    },
  }, ctx)
}

/**
 * Without a payment it answers 402 with the terms, or 409 while an earlier payment is open or the plan cannot start.
 * With one: check it here, ask the facilitator to verify it, reserve it in D1, settle it, then credit it. Any doubt on
 * the way means no credit.
 */
export async function pay(request: Request, env: AppEnv, db: BillingDb, account: Account, order: Order, ctx?: Background): Promise<Response> {
  const amount = order.amount ?? MIN_DEPOSIT_MICROS
  if (!carriesPayment(request)) await order.requireOpen()
  // Nobody should be asked to sign a payment that cannot be settled.
  if (!(await facilitatorReady(env))) {
    throw new BillingError(503, 'deposits_unavailable', carriesPayment(request)
      ? `${order.closed} right now. If this payment was sent before, it may have gone through, so its state is unknown. ${SEND_AGAIN}`
      : `${order.closed} yet. Do not send any payment.`)
  }
  let payment: Payment | null
  try {
    payment = readPayment(request)
  } catch (err) {
    if (err instanceof PaymentRejected) return refuse(order, amount, order.plan && err instanceof AmountRejected ? order.mismatch : err.message)
    throw err
  }
  if (!payment) return paymentRequired(amount, order.resource(amount), order.ask)
  try {
    return await take(env, db, account, payment, order, ctx)
  } catch (err) {
    if (err instanceof HttpError) throw err
    // D1 did not answer.
    console.error(JSON.stringify({ billing: 'store_unavailable' }))
    throw unavailable(request, { depositId: payment.id })
  }
}

/** Refuses the payment on this request, with terms for a new one unless there must be none now. */
async function refuse(order: Order, amount: number, refusal: string): Promise<Response> {
  await order.requireOpen({ refusal })
  return paymentRequired(amount, order.resource(amount), refusal)
}

async function take(env: AppEnv, db: BillingDb, account: Account, payment: Payment, order: Order, ctx?: Background): Promise<Response> {
  const known = await findDeposit(db, payment.id)
  const now = Date.now()
  // A payment with an unclear settlement has passed /verify before. If its transfer went out, /verify would now
  // refuse the used nonce, so it goes to /settle again, where a facilitator can report the transfer it already made.
  // It is not refused as expired either: an x402 client would answer that by signing, and paying, a second time.
  const retry = known?.status === 'unresolved' || (known?.status === 'settling' && known.updated_at < now - STALE_SETTLING_MS)
  if (known && (!retry || !sameDeposit(known, account, payment, order))) {
    const answer = await answerFor(db, known, account, payment, order)
    if (answer) return answer
  }
  if (!retry) {
    // Asked again by claimDeposit, in the statement that reserves the payment. This is only the earlier and clearer answer.
    if (order.plan) await order.requireOpen({ unsent: payment.id })
    try {
      if (order.amount !== null && payment.amount !== order.amount) throw new PaymentRejected(order.mismatch)
      checkTimes(payment, now)
      await verifyPayment(env, payment, order.resource(payment.amount))
    } catch (err) {
      // A copy of this request may have been settled in the meantime. A "no" can then mean that the nonce is used, and
      // an answer with new terms would ask for a second payment.
      const row = await findDeposit(db, payment.id)
      const answer = row && await answerFor(db, row, account, payment, order)
      if (answer) return answer
      if (err instanceof PaymentRejected) return refuse(order, order.amount ?? payment.amount, err.message)
      throw new BillingError(502, 'facilitator_unavailable', 'The payment could not be verified. Nothing was charged or credited. Try again soon.')
    }
  }
  const claimedAt = Date.now()
  if (!(await claimDeposit(db, payment.id, account.id, payment.amount, claimedAt, retry, order.plan))) {
    // Another request changed the row after it was read above.
    const row = await findDeposit(db, payment.id)
    const answer = row && await answerFor(db, row, account, payment, order)
    if (answer) return answer
    // Or another payment of this account was reserved first. This one was not sent, and gets no new terms either.
    if (order.plan) await order.requireOpen({ unsent: payment.id })
    throw inProgress()
  }
  // From here the money can move, so waitUntil keeps the work going when the caller hangs up. Cloudflare gives it about
  // 30 seconds after that, less than the longest settlement. A row left as `settling` can be retried once it is stale.
  const work = finish(env, db, account, payment, order, known?.plan_quota ?? null, retry, claimedAt)
  ctx?.waitUntil(work.catch(() => {}))
  return work
}

/** A payment stays with one account, one amount, and one purpose: a deposit or that plan. */
const sameDeposit = (row: Deposit, account: Account, payment: Payment, order: Order): boolean =>
  row.account_id === account.id && row.amount_micros === payment.amount && row.plan === (order.plan?.id ?? null)

/** What a payment that is already on record gets, or null when it `failed` and may be sent again. Never new payment terms. */
async function answerFor(db: BillingDb, row: Deposit, account: Account, payment: Payment, order: Order): Promise<Response | null> {
  if (!sameDeposit(row, account, payment, order)) throw alreadyUsed()
  if (row.status === 'credited') return credited(db, account.id, payment, order, row.plan_quota, row.tx_hash ?? '', true)
  if (row.status === 'settling') throw inProgress()
  if (row.status === 'unresolved') throw unresolved(payment)
  return null
}

async function finish(
  env: AppEnv, db: BillingDb, account: Account, payment: Payment, order: Order, quota: number | null, retry: boolean, claimedAt: number,
): Promise<Response> {
  const settlement = await settlePayment(env, payment, order.resource(payment.amount))
  // On a retry, "no" can mean that the nonce was used by the first attempt, so it does not prove that nothing moved.
  // The same holds when this claim went stale and a retry took it over: then the row is not closed as failed.
  if (settlement.state === 'failed' && !retry && await closeDeposit(db, payment.id, 'failed', claimedAt, Date.now())) {
    return refuse(order, payment.amount, `The payment was not settled${settlement.reason}. Nothing was credited.`)
  }
  if (settlement.state === 'settled') {
    if (await credit(db, payment, order, settlement.txHash)) return credited(db, account.id, payment, order, quota, settlement.txHash, false)
    // Paid and not recorded. The ids below are public chain data, and an operator needs them to add the credit.
    console.error(JSON.stringify({ billing: 'credit_failed', deposit: payment.id, account: account.id, tx: settlement.txHash }))
  } else {
    console.error(JSON.stringify({ billing: 'settlement_unresolved', deposit: payment.id, account: account.id }))
  }
  // Best effort. A row left as `settling` can be tried again after STALE_SETTLING_MS.
  await closeDeposit(db, payment.id, 'unresolved', claimedAt, Date.now()).catch(() => {})
  throw unresolved(payment)
}

/** Safe to repeat: the batch credits only a row that is still `settling`. */
async function credit(db: BillingDb, payment: Payment, order: Order, txHash: string): Promise<boolean> {
  for (let attempt = 0; attempt < CREDIT_TRIES; attempt += 1) {
    try {
      if (await (order.plan ? creditPlan : creditDeposit)(db, payment.id, txHash, Date.now())) return true
      // Nothing to credit: an earlier attempt landed although its answer was lost.
      return (await findDeposit(db, payment.id))?.status === 'credited'
    } catch {
      // Try again.
    }
  }
  return false
}

async function credited(
  db: BillingDb, accountId: string, payment: Payment, order: Order, quota: number | null, txHash: string, already: boolean,
): Promise<Response> {
  const response = json(await creditedBody(db, accountId, { id: payment.id, amount: payment.amount, plan: order.plan, quota, txHash }, already))
  response.headers.set('cache-control', 'no-store')
  response.headers.set(...receiptHeader(payment, txHash))
  return response
}

/** The answer to a payment that is credited, x402 or transfer. `quota` is null when the payment has none on record yet. */
export async function creditedBody(
  db: BillingDb, accountId: string, paid: { id: string; amount: number; plan: Plan | null; quota: number | null; txHash: string }, already: boolean,
): Promise<Record<string, unknown>> {
  // The credit is recorded. A failed read of the new balance must not look like a failed payment.
  const balance = await findAccount(db, accountId).then((row) => (row ? balanceView(row, Date.now()) : null)).catch(() => null)
  const done = paid.plan ? 'activated' : 'credited'
  return {
    status: already ? `already_${done}` : done,
    depositId: paid.id,
    ...(paid.plan ? { plan: paid.plan.id } : {}),
    amountUsd: usd(paid.amount),
    checks: paid.plan ? paid.quota ?? paid.plan.checks : checksFor(paid.amount),
    transaction: paid.txHash,
    ...(balance ? { balance } : {}),
  }
}

export function alreadyUsed(): BillingError {
  return new BillingError(409, 'payment_already_used', 'This payment was already used. Nothing was credited.')
}

function inProgress(): BillingError {
  return new BillingError(409, 'deposit_in_progress', 'This payment is already being processed. Read the balance in a minute, and do not sign a new payment yet.')
}

function unresolved(payment: Payment): BillingError {
  return new BillingError(
    502,
    'settlement_unresolved',
    `The settlement result is unclear, so nothing was credited. ${SEND_AGAIN} If that does not credit it, contact Custos with the depositId.`,
    { depositId: payment.id },
  )
}
