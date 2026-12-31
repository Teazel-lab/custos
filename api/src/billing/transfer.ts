import { originAllowed } from '../cors'
import { HttpError, json } from '../http'
import { personalDigest, recoverSigner } from '../policy'
import type { AppEnv } from '../types'
import { BillingError, depositUnconfirmed, openDepositOf } from './accounts'
import {
  checksFor, MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, NETWORK_V2, PAY_TO, PLANS, PROOF_WINDOW_MS, TRANSFER_CONFIRMATIONS, TRANSFER_MAX_AGE_MS, usd, USDC_BASE,
  type Plan,
} from './config'
import { CREDIT_TRIES, creditedBody } from './deposit'
import { readTransaction, requireBase, walletAccepts, type Log } from './onchain'
import { planOpens, requirePlanOpen } from './plans'
import { isUndeployedSignature, proofMessage } from './proof'
import {
  creditTransfer, findAccount, findDepositByTx, planAllowed, requireTransferColumns, type Account, type BillingDb, type Deposit, type Transfer,
} from './store'

/**
 * Payment with a normal USDC transfer on Base: POST /v1/deposit/transfer and POST /v1/subscribe/transfer. It is for wallets
 * whose x402 signature USDC may refuse, which are smart accounts (EIP-7702) and contract wallets, and for people who do not
 * want to sign one. The buyer sends the transfer from their own wallet. Custos never sends anything.
 *
 * A request without `txHash` comes before the transfer. It checks all that can be checked by then, because a transfer
 * cannot be taken back. The same request with `txHash` comes after it: the receipt is read on Base, and the transfer is
 * credited like an x402 payment, or refused with the reason. The money has moved by then, so no answer says to pay again.
 * A credit is final, so an answer that names what a transfer can be claimed for names the plan before prepaid checks.
 *
 * Three things make a transfer belong to the account that claims it: the wallet that sent it signed a proof for exactly
 * this account (proof.ts), the amount and the recipient are exact, and its hash was not used before.
 */

/** keccak256 of Transfer(address,address,uint256) and of AuthorizationUsed(address,bytes32), the EIP-3009 event of USDC. */
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const AUTHORIZATION_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5'
const SITE = 'custosprotocol.com'
const SUPPORT = 'hello@custosprotocol.com'
const MAX_AGE_DAYS = TRANSFER_MAX_AGE_MS / 86_400_000

export interface Claim {
  /** Null before the transfer is sent. */
  txHash: string | null
  /** The wallet that sends it, in lower case. */
  from: string
  /** The same, spelled as in the signed proof. */
  address: string
  nonce: string
  issuedAt: string
  signature: string
}

/** The fields of a claim, next to `amountUsd` or `plan`. */
export const CLAIM_FIELDS = ['txHash', 'from', 'nonce', 'issuedAt', 'signature']

export function parseClaim({ txHash, from, nonce, issuedAt, signature }: Record<string, unknown>): Claim {
  if (txHash !== undefined && (typeof txHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(txHash))) throw new HttpError(400, 'txHash must be the transaction hash of the transfer: 0x and 64 hex digits.')
  if (typeof from !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(from)) throw new HttpError(400, 'from must be the wallet that sends the transfer: 0x and 40 hex digits.')
  if (typeof nonce !== 'string' || !/^[a-zA-Z0-9]{8,64}$/.test(nonce)) throw new HttpError(400, 'nonce must be 8 to 64 letters and digits.')
  if (typeof issuedAt !== 'string' || !isTime(issuedAt)) throw new HttpError(400, 'issuedAt must be a UTC time such as 2026-12-30T12:00:00.000Z.')
  // A contract wallet can return far more than the 65 bytes of a plain one.
  if (typeof signature !== 'string' || !/^0x(?:[0-9a-fA-F]{2}){65,8192}$/.test(signature)) throw new HttpError(400, 'signature must be the signature of the wallet over the proof, in hex.')
  return { txHash: txHash?.toLowerCase() ?? null, from: from.toLowerCase(), address: from, nonce, issuedAt, signature }
}

const isTime = (text: string): boolean => /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(text) && !Number.isNaN(Date.parse(text)) && new Date(text).toISOString() === text

/** What the transfer pays for: a deposit of `amount`, or `plan` for its price. */
interface Order { plan: Plan | null; amount: number }

export async function claimTransfer(request: Request, env: AppEnv, db: BillingDb, account: Account, order: Order, claim: Claim): Promise<Response> {
  const { txHash } = claim
  if (txHash === null) return ready(request, env, db, account, order, claim)
  try {
    return await take(request, env, db, account, order, claim, txHash)
  } catch (err) {
    if (err instanceof HttpError) throw err
    // D1 did not answer. A credit may have landed all the same, so this must not say that there is none.
    console.error(JSON.stringify({ billing: 'store_unavailable' }))
    throw new BillingError(503, 'billing_unavailable', 'Billing is not available right now, so the state of this transfer is unknown. It is not lost, and it never counts twice. Do not send another one: send this same request again in a few minutes.')
  }
}

/** Everything that has to be right before the money moves. It writes nothing and promises nothing: the claim checks it all again. */
async function ready(request: Request, env: AppEnv, db: BillingDb, account: Account, order: Order, claim: Claim): Promise<Response> {
  const { plan, amount } = order
  if (plan) await requirePlanOpen(db, account.id, plan)
  else {
    const open = await openDepositOf(db, account.id)
    if (open) throw depositUnconfirmed(open)
  }
  await requireTransferColumns(db)
  const isProven = provenByKey(request, env, account, claim)
  await fromBase(requireBase(env))
  if (!isProven && !(await provenByContract(request, env, account, claim))) throw proofInvalid(claim)
  return json({
    status: 'ready',
    ...(plan ? { plan: plan.id } : {}),
    amountUsd: usd(amount),
    checks: plan ? plan.checks : checksFor(amount),
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK_V2,
    amountAtomic: String(amount),
    confirmationsNeeded: TRANSFER_CONFIRMATIONS,
    message: `Send exactly $${usd(amount)} in USDC on Base from ${claim.address} to ${PAY_TO}, in one normal transfer. Then send this same request again with its transaction hash as txHash.`,
  })
}

async function take(request: Request, env: AppEnv, db: BillingDb, account: Account, order: Order, claim: Claim, txHash: string): Promise<Response> {
  const { plan, amount } = order
  const transfer: Transfer = { paymentId: `base:tx:${txHash}`, accountId: account.id, payer: claim.from, txHash, amount, plan }
  const credited = async (quota: number | null, already: boolean) =>
    json(await creditedBody(db, account.id, { id: transfer.paymentId, amount, plan, quota, txHash }, already))
  /** The hash is on record: for exactly this claim, or for something else, which can also be an x402 payment. */
  const onRecord = (row: Deposit) => {
    if (row.payment_id !== transfer.paymentId || row.account_id !== account.id || row.amount_micros !== amount || row.plan !== (plan?.id ?? null) || row.status !== 'credited') throw usedUp(row, account.id)
    return credited(row.plan_quota, true)
  }

  const known = await findDepositByTx(db, txHash)
  if (known) return onRecord(known)
  const checked = await verify(request, env, account, order, claim, txHash)
  if (checked instanceof Response) return checked
  if (await credit(db, transfer)) return credited(null, false)
  // Another request with this hash was first, or an answer of D1 was lost and the credit is there.
  const row = await findDepositByTx(db, txHash)
  if (row) return onRecord(row)
  if (plan) throw await planClosed(db, account.id, plan, checked)
  throw new Error('the transfer was not written')
}

/** The transaction is on record, and not for this claim. Only the account that it was credited to hears what for. */
function usedUp(row: Deposit, accountId: string): BillingError {
  const isOwn = row.account_id === accountId
  const was = isOwn
    ? `This transaction was already credited to this account, ${row.plan ? `for the ${row.plan} plan` : `as a deposit of $${usd(row.amount_micros)}`}`
    : 'This transaction was already used for a payment'
  return new BillingError(409, 'payment_already_used', `${was}, and it counts once, so nothing was credited now. ` +
    `If ${isOwn ? 'that is not what you paid for, or if ' : ''}your transfer is another one in the same transaction, contact ${SUPPORT} with the transaction hash.`)
}

/** Safe to repeat: only the request that writes the transfer credits it. */
async function credit(db: BillingDb, transfer: Transfer): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await creditTransfer(db, transfer, Date.now()) !== null
    } catch (err) {
      if (attempt === CREDIT_TRIES) throw err
    }
  }
}

/** Proves on Base that the transfer pays for the order and that its sender belongs to the account. The time it was mined, or the answer for one that is not confirmed yet. */
async function verify(request: Request, env: AppEnv, account: Account, order: Order, claim: Claim, txHash: string): Promise<number | Response> {
  const isProven = provenByKey(request, env, account, claim)
  const sent = await fromBase(readTransaction(env, txHash))
  if (sent.state === 'missing') return pendingBody(txHash, 0, 'transfer_not_found', 'Base does not know this transaction yet, so nothing is credited so far. That is normal for a few seconds after it was sent. If it stays like this, look in the wallet that sent it: a transaction that was sped up has a new hash, and one that was cancelled moved no USDC.')
  if (sent.state === 'waiting') return pendingBody(txHash, sent.confirmations, 'transfer_pending', 'Base has not confirmed this transfer often enough yet, so nothing is credited so far.')
  if (sent.state === 'failed') throw refused('transfer_failed', 'This transaction failed on Base, so no USDC moved and nothing was credited.')
  const refusal = refusalOf(sent.logs, claim.from, order.amount)
  if (refusal) throw refusal
  if (sent.minedAt < Date.now() - TRANSFER_MAX_AGE_MS) {
    throw refused('transfer_too_old', `This transfer is more than ${MAX_AGE_DAYS} days old, so it cannot be credited here any more. Contact ${SUPPORT} with the transaction hash.`)
  }
  // Asked last: the transfer can be the transaction that put a contract wallet on Base.
  if (!isProven && !(await provenByContract(request, env, account, claim))) throw proofInvalid(claim)
  return sent.minedAt
}

function pendingBody(transaction: string, confirmations: number, code: string, why: string): Response {
  return json({
    status: 'pending', code, transaction, confirmations, confirmationsNeeded: TRANSFER_CONFIRMATIONS,
    message: `${why} Do not send another transfer. Send this same request again in about 10 seconds.`,
  }, 202)
}

/** Why the transaction does not pay for the order, or null when it does. Only events of the USDC contract count, whatever others say. */
function refusalOf(logs: Log[], from: string, amount: number): BillingError | null {
  const [sender, wallet] = [word(from), word(PAY_TO)]
  const usdc = logs.filter((log) => log.address === USDC_BASE.toLowerCase())
  // The transfer of an x402 payment is a normal one with this event next to it. Its own request credits it, by its nonce.
  if (usdc.some(({ topics }) => topics[0] === AUTHORIZATION_USED && topics[1] === sender)) {
    return refused('signed_payment', 'USDC was moved in this transaction with a signature of this wallet, which is how x402 pays, so it cannot be claimed as a normal transfer. ' +
      'If you paid with x402, the request that sent the payment credits it: send that request again with the same payment header. ' +
      `If you sent a normal transfer, contact ${SUPPORT} with the transaction hash.`)
  }
  const moves = usdc
    .filter(({ topics, data }) => topics[0] === TRANSFER && topics.length === 3 && /^0x[0-9a-f]{64}$/.test(data))
    .map(({ topics, data }) => ({ from: topics[1], to: topics[2], value: BigInt(data) }))
  const received = moves.filter((move) => move.to === wallet)
  // Also a transfer that a contract made with transferFrom: the USDC left the wallet that signed the proof. One transfer
  // pays for one order, so two of them are not added up.
  const own = received.filter((move) => move.from === sender)
  if (own.some((move) => move.value === BigInt(amount))) return null
  const other = own.find((move) => planFor(move.value)) ?? own[0]
  if (other) return refused('transfer_mismatch', `This transaction sent ${dollars(other.value)} in USDC to Custos, and this order needs exactly ${dollars(BigInt(amount))}, so nothing was credited. ${claimableFor(other.value)}`)
  if (received.length > 0) return refused('transfer_mismatch', `The USDC in this transaction was sent by another wallet than ${from}, so nothing was credited. Only the wallet that sent it can claim it. If an exchange sent it for you, contact ${SUPPORT} with the transaction hash.`)
  if (moves.some((move) => move.from === sender)) return refused('transfer_mismatch', 'This transaction sent USDC to another address than the Custos wallet, so nothing was credited.')
  return refused('transfer_mismatch', 'This transaction has no USDC transfer to the Custos wallet on Base, so nothing was credited.')
}

const refused = (code: string, message: string): BillingError => new BillingError(422, code, message)

/** The plan that costs exactly this much. */
const planFor = (value: bigint): Plan | undefined => PLANS.find((plan) => BigInt(plan.priceMicros) === value)

/** What a transfer of another amount than the order can still be claimed for, and what it does not buy then. */
function claimableFor(value: bigint): string {
  if (value < BigInt(MIN_DEPOSIT_MICROS)) return `That is less than the $1 minimum. Contact ${SUPPORT} with the transaction hash.`
  if (value > BigInt(MAX_DEPOSIT_MICROS)) return `That is more than the largest deposit. Contact ${SUPPORT} with the transaction hash.`
  const [paid, plan] = [dollars(value), planFor(value)]
  return plan
    ? `The transfer is not lost. ${paid} is the price of the ${plan.id} plan: if you paid for that plan, claim it for the ${plan.id} plan. ${asDeposit(paid)}`
    : `The transfer is not lost. No plan costs ${paid}, so it can only be claimed as a deposit of exactly ${paid}. That gives prepaid checks and no plan, and a claim cannot be changed later.`
}

/** The other use of the price of a plan. Said after the plan and never alone: the money then buys no plan, and that is final. */
const asDeposit = (paid: string): string => `Claim it as a deposit of exactly ${paid} only if you want prepaid checks and no plan, because a claim cannot be changed later.`

/** An address as an indexed event argument. */
const word = (address: string): string => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`

function dollars(value: bigint): string {
  return value > 10n ** 15n ? 'more than $1,000,000,000' : `$${usd(Number(value))}`
}

/** Whether the key of the wallet signed the proof. That is so for a plain wallet and for an EIP-7702 one. Throws when the proof is out of its time. */
function provenByKey(request: Request, env: AppEnv, account: Account, claim: Claim): boolean {
  if (Math.abs(Date.now() - Date.parse(claim.issuedAt)) > PROOF_WINDOW_MS) {
    throw new BillingError(403, 'wallet_proof_expired', 'The signed message is too old, or the clock of the computer is wrong, so nothing was credited. Check the clock and sign a new message. A transfer that was already sent is not lost.')
  }
  return recoverSigner(proofOf(request, env, account, claim), claim.signature) === claim.from
}

/** Whether the wallet is a contract that accepts the proof (ERC-1271). */
function provenByContract(request: Request, env: AppEnv, account: Account, claim: Claim): Promise<boolean> {
  const digest = [...personalDigest(proofOf(request, env, account, claim))].map((byte) => byte.toString(16).padStart(2, '0')).join('')
  return fromBase(walletAccepts(env, claim.from, `0x${digest}`, claim.signature))
}

function proofInvalid({ from, signature }: Claim): BillingError {
  return new BillingError(403, 'wallet_proof_invalid', isUndeployedSignature(signature)
    ? `The wallet ${from} is a smart wallet that is not on Base yet, so its signature cannot be checked and nothing was credited. Its first transaction on Base puts it there. Send any other transaction with it first, then sign a new message.`
    : `The signed message does not prove that ${from} is your wallet, so nothing was credited. Sign it with the wallet that sends the transfer. A transfer that was already sent is not lost.`)
}

const proofOf = (request: Request, env: AppEnv, account: Account, { address, nonce, issuedAt }: Claim): string =>
  proofMessage({ domain: pageHost(request, env), address, accountId: account.id, nonce, issuedAt })

/** The page that asked for the proof: a page of the site, or a local one in development. */
function pageHost(request: Request, env: AppEnv): string {
  const origin = request.headers.get('Origin')
  return origin !== null && originAllowed(origin, env.ALLOW_DEV_ORIGINS === '1') ? new URL(origin).host : SITE
}

/** An answer of Base, or a 502 when there is none. What was wrong stays in the Worker: the RPC URL can hold a key. */
async function fromBase<T>(work: Promise<T>): Promise<T> {
  try {
    return await work
  } catch {
    console.error(JSON.stringify({ billing: 'base_unavailable' }))
    throw new BillingError(502, 'base_unavailable', 'Base could not be read right now, so nothing was checked and nothing was credited. A transfer that was already sent is not lost: do not send another one, and send this same request again in a minute.')
  }
}

/** Why a checked transfer was not applied to a plan. It is not on record, so it can still be claimed. */
async function planClosed(db: BillingDb, accountId: string, plan: Plan, minedAt: number): Promise<BillingError> {
  const [account, now] = [await findAccount(db, accountId), Date.now()]
  if (!account || planAllowed(account, plan, now)) {
    return new BillingError(409, 'transfer_waiting', `An earlier plan payment of this account has to be finished first, so this transfer is not credited yet. It is not lost. Contact ${SUPPORT}, then send this same request again.`)
  }
  const { expiresAt, availableFrom } = planOpens(account, plan, now)
  const canWait = Date.parse(availableFrom) < minedAt + TRANSFER_MAX_AGE_MS
  const plans = canWait
    ? `Claim it for the ${plan.id} plan from that day on, at most ${MAX_AGE_DAYS} days after it was sent.`
    : `That day is more than ${MAX_AGE_DAYS} days after it was sent, so contact ${SUPPORT} with the transaction hash if you still want a plan for it.`
  return new BillingError(
    409,
    'plan_change_not_allowed',
    `The ${account.plan} plan is active until ${expiresAt.slice(0, 10)}, and the ${plan.id} plan can start from ${availableFrom.slice(0, 10)}, so nothing was credited. ` +
      `The transfer is not lost. ${plans} ${asDeposit(`$${usd(plan.priceMicros)}`)}`,
    { currentPlan: account.plan, expiresAt, availableFrom },
  )
}
