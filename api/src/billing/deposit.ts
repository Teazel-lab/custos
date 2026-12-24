import { json } from '../http'
import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import { balanceView, BillingError } from './accounts'
import { checksFor, DEPOSIT_URL, MIN_DEPOSIT_MICROS, usd } from './config'
import { claimDeposit, closeDeposit, creditDeposit, findAccount, findDeposit, STALE_SETTLING_MS, type Account, type BillingDb } from './store'
import { checkTimes, facilitatorUrl, paymentRequired, PaymentRejected, readPayment, receiptHeader, settlePayment, verifyPayment, type Payment } from './x402'

const CREDIT_TRIES = 3

/**
 * POST /v1/deposit for a known account. Without a payment it answers 402 with the terms. With one: check it here, ask
 * the facilitator to verify it, reserve it in D1, settle it, then credit it. Any doubt on the way means no credit.
 * `requested` is the amount in the body, or null when there was none.
 */
export async function deposit(request: Request, env: AppEnv, db: BillingDb, account: Account, requested: number | null, ctx?: Background): Promise<Response> {
  // Nobody should be asked to sign a payment that cannot be settled.
  if (!facilitatorUrl(env)) throw new BillingError(503, 'deposits_unavailable', 'Deposits are not open yet. Do not send any payment.')
  const now = Date.now()
  const resource = DEPOSIT_URL
  const refuse = (message: string, amount: number) => paymentRequired(amount, resource, message)
  let payment: Payment | null
  try {
    payment = readPayment(request)
  } catch (err) {
    if (err instanceof PaymentRejected) return refuse(err.message, requested ?? MIN_DEPOSIT_MICROS)
    throw err
  }
  if (!payment) return refuse('Payment required to deposit.', requested ?? MIN_DEPOSIT_MICROS)
  if (requested !== null && payment.amount !== requested) return refuse('The payment does not match the requested amount.', requested)

  const known = await findDeposit(db, payment.id)
  if (known && (known.account_id !== account.id || known.amount_micros !== payment.amount)) throw alreadyUsed()
  if (known?.status === 'credited') return credited(db, account.id, payment, known.tx_hash ?? '', 'already_credited')
  if (known?.status === 'settling' && known.updated_at >= now - STALE_SETTLING_MS) throw inProgress()

  // A payment with an unclear settlement has passed /verify before. If its transfer went out, /verify would now
  // refuse the used nonce, so it goes to /settle again, where a facilitator can report the transfer it already made.
  // It is not refused as expired either: an x402 client would answer that by signing, and paying, a second time.
  const retry = known?.status === 'unresolved' || known?.status === 'settling'
  if (!retry) {
    try {
      checkTimes(payment, now)
      await verifyPayment(env, payment, resource)
    } catch (err) {
      if (err instanceof PaymentRejected) return refuse(err.message, payment.amount)
      throw new BillingError(502, 'facilitator_unavailable', 'The payment could not be verified. Nothing was charged or credited. Try again soon.')
    }
  }
  if (!(await claimDeposit(db, payment.id, account.id, payment.amount, Date.now()))) throw inProgress()
  // From here the money can move, so the work goes on when the caller hangs up.
  const work = finish(env, db, account, payment, resource, retry)
  ctx?.waitUntil(work.catch(() => {}))
  return work
}

async function finish(env: AppEnv, db: BillingDb, account: Account, payment: Payment, resource: string, retry: boolean): Promise<Response> {
  const settlement = await settlePayment(env, payment, resource)
  // On a retry, "no" can mean that the nonce was used by the first attempt, so it does not prove that nothing moved.
  if (settlement.state === 'failed' && !retry) {
    await closeDeposit(db, payment.id, 'failed', Date.now())
    return paymentRequired(payment.amount, resource, `The payment was not settled${settlement.reason}. Nothing was credited.`)
  }
  if (settlement.state === 'settled') {
    if (await credit(db, payment, settlement.txHash)) return credited(db, account.id, payment, settlement.txHash, 'credited')
    // Paid and not recorded. The ids below are public chain data, and an operator needs them to add the credit.
    console.error(JSON.stringify({ billing: 'credit_failed', deposit: payment.id, account: account.id, tx: settlement.txHash }))
  } else {
    console.error(JSON.stringify({ billing: 'settlement_unresolved', deposit: payment.id, account: account.id }))
  }
  // Best effort. A row left as `settling` can be tried again after STALE_SETTLING_MS.
  await closeDeposit(db, payment.id, 'unresolved', Date.now()).catch(() => {})
  throw new BillingError(
    502,
    'settlement_unresolved',
    'The settlement result is unclear, so nothing was credited. Do not sign a new payment yet. Send this same request with the same payment header again. If that does not credit it, contact Custos with the depositId.',
    { depositId: payment.id },
  )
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
