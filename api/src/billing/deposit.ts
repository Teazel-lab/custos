import { HttpError, json } from '../http'
import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import { balanceView, BillingError, depositUnconfirmed, openDepositOf, SEND_AGAIN, unavailable } from './accounts'
import { checksFor, DEPOSIT_URL, MIN_DEPOSIT_MICROS, usd } from './config'
import { claimDeposit, closeDeposit, creditDeposit, findAccount, findDeposit, STALE_SETTLING_MS, type Account, type BillingDb, type Deposit } from './store'
import { carriesPayment, checkTimes, facilitatorUrl, paymentRequired, PaymentRejected, readPayment, receiptHeader, settlePayment, verifyPayment, type Payment } from './x402'

const CREDIT_TRIES = 3

/**
 * POST /v1/deposit for a known account. Without a payment it answers 402 with the terms, or 409 while an earlier deposit
 * is open. With one: check it here, ask the facilitator to verify it, reserve it in D1, settle it, then credit it. Any
 * doubt on the way means no credit.
 * `requested` is the amount in the body, or null when there was none.
 */
export async function deposit(request: Request, env: AppEnv, db: BillingDb, account: Account, requested: number | null, ctx?: Background): Promise<Response> {
  if (!carriesPayment(request)) {
    const open = await openDepositOf(db, account.id)
    if (open) throw depositUnconfirmed(open)
  }
  // Nobody should be asked to sign a payment that cannot be settled.
  if (!facilitatorUrl(env)) {
    throw new BillingError(503, 'deposits_unavailable', carriesPayment(request)
      ? `Deposits are not open right now. If this payment was sent before, it may have gone through, so its state is unknown. ${SEND_AGAIN}`
      : 'Deposits are not open yet. Do not send any payment.')
  }
  let payment: Payment | null
  try {
    payment = readPayment(request)
  } catch (err) {
    if (err instanceof PaymentRejected) return refuse(db, account, requested ?? MIN_DEPOSIT_MICROS, err.message)
    throw err
  }
  if (!payment) return paymentRequired(requested ?? MIN_DEPOSIT_MICROS, DEPOSIT_URL, 'Payment required to deposit.')
  try {
    return await take(env, db, account, payment, requested, ctx)
  } catch (err) {
    if (err instanceof HttpError) throw err
    // D1 did not answer.
    console.error(JSON.stringify({ billing: 'store_unavailable' }))
    throw unavailable(request, { depositId: payment.id })
  }
}

/** Refuses the payment on this request, with terms for a new one unless an earlier deposit is still open. */
async function refuse(db: BillingDb, account: Account, amount: number, reason: string): Promise<Response> {
  const open = await openDepositOf(db, account.id)
  if (open) throw depositUnconfirmed(open, reason)
  return paymentRequired(amount, DEPOSIT_URL, reason)
}

async function take(env: AppEnv, db: BillingDb, account: Account, payment: Payment, requested: number | null, ctx?: Background): Promise<Response> {
  const resource = DEPOSIT_URL
  const known = await findDeposit(db, payment.id)
  const now = Date.now()
  // A payment with an unclear settlement has passed /verify before. If its transfer went out, /verify would now
  // refuse the used nonce, so it goes to /settle again, where a facilitator can report the transfer it already made.
  // It is not refused as expired either: an x402 client would answer that by signing, and paying, a second time.
  const retry = known?.status === 'unresolved' || (known?.status === 'settling' && known.updated_at < now - STALE_SETTLING_MS)
  if (known && (!retry || !sameDeposit(known, account, payment))) {
    const answer = await answerFor(db, known, account, payment)
    if (answer) return answer
  }
  if (!retry) {
    try {
      if (requested !== null && payment.amount !== requested) throw new PaymentRejected('The payment does not match the requested amount.')
      checkTimes(payment, now)
      await verifyPayment(env, payment, resource)
    } catch (err) {
      // A copy of this request may have been settled in the meantime. A "no" can then mean that the nonce is used, and
      // an answer with new terms would ask for a second payment.
      const row = await findDeposit(db, payment.id)
      const answer = row && await answerFor(db, row, account, payment)
      if (answer) return answer
      if (err instanceof PaymentRejected) return refuse(db, account, requested ?? payment.amount, err.message)
      throw new BillingError(502, 'facilitator_unavailable', 'The payment could not be verified. Nothing was charged or credited. Try again soon.')
    }
  }
  const claimedAt = Date.now()
  if (!(await claimDeposit(db, payment.id, account.id, payment.amount, claimedAt, retry))) {
    // Another request changed the row after it was read above.
    const row = await findDeposit(db, payment.id)
    const answer = row && await answerFor(db, row, account, payment)
    if (answer) return answer
    throw inProgress()
  }
  // From here the money can move, so waitUntil keeps the work going when the caller hangs up. Cloudflare gives it about
  // 30 seconds after that, less than the longest settlement. A row left as `settling` can be retried once it is stale.
  const work = finish(env, db, account, payment, resource, retry, claimedAt)
  ctx?.waitUntil(work.catch(() => {}))
  return work
}

const sameDeposit = (row: Deposit, account: Account, payment: Payment): boolean => row.account_id === account.id && row.amount_micros === payment.amount

/** What a payment that is already on record gets, or null when it `failed` and may be sent again. Never new payment terms. */
async function answerFor(db: BillingDb, row: Deposit, account: Account, payment: Payment): Promise<Response | null> {
  if (!sameDeposit(row, account, payment)) throw alreadyUsed()
  if (row.status === 'credited') return credited(db, account.id, payment, row.tx_hash ?? '', 'already_credited')
  if (row.status === 'settling') throw inProgress()
  if (row.status === 'unresolved') throw unresolved(payment)
  return null
}

async function finish(env: AppEnv, db: BillingDb, account: Account, payment: Payment, resource: string, retry: boolean, claimedAt: number): Promise<Response> {
  const settlement = await settlePayment(env, payment, resource)
  // On a retry, "no" can mean that the nonce was used by the first attempt, so it does not prove that nothing moved.
  // The same holds when this claim went stale and a retry took it over: then the row is not closed as failed.
  if (settlement.state === 'failed' && !retry && await closeDeposit(db, payment.id, 'failed', claimedAt, Date.now())) {
    return refuse(db, account, payment.amount, `The payment was not settled${settlement.reason}. Nothing was credited.`)
  }
  if (settlement.state === 'settled') {
    if (await credit(db, payment, settlement.txHash)) return credited(db, account.id, payment, settlement.txHash, 'credited')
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
async function credit(db: BillingDb, payment: Payment, txHash: string): Promise<boolean> {
  for (let attempt = 0; attempt < CREDIT_TRIES; attempt += 1) {
    try {
      if (await creditDeposit(db, payment.id, txHash, Date.now())) return true
      // Nothing to credit: an earlier attempt landed although its answer was lost.
      return (await findDeposit(db, payment.id))?.status === 'credited'
    } catch {
      // Try again.
    }
  }
  return false
}

async function credited(db: BillingDb, accountId: string, payment: Payment, txHash: string, status: 'credited' | 'already_credited'): Promise<Response> {
  // The credit is recorded. A failed read of the new balance must not look like a failed deposit.
  const balance = await findAccount(db, accountId).then((row) => (row ? balanceView(row, Date.now()) : null)).catch(() => null)
  const response = json({
    status,
    depositId: payment.id,
    amountUsd: usd(payment.amount),
    checks: checksFor(payment.amount),
    transaction: txHash,
    ...(balance ? { balance } : {}),
  })
  response.headers.set('cache-control', 'no-store')
  response.headers.set(...receiptHeader(payment, txHash))
  return response
}

function alreadyUsed(): BillingError {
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
