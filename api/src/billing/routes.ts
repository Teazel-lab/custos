import { secretField } from '../auth'
import { HttpError, json, readLimitedBody } from '../http'
import { allowRequest } from '../ratelimit'
import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import {
  accountAndOpenDepositFor, accountFor, apiKeyOf, balanceView, BillingError, createAccount, missingKey, newAccountView, requireDb, takeReminder, unavailable,
} from './accounts'
import { billingEnabled, MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, parseUsd, WALLET_KEY_REFUSED } from './config'
import { deposit } from './deposit'
import type { Account, BillingDb } from './store'

/** The account and deposit endpoints. Null when billing is off or the path is not one of them, so the caller answers 404 as before. */
export async function billingRoute(request: Request, env: AppEnv, url: URL, ctx?: Background): Promise<Response | null> {
  if (!billingEnabled(env)) return null
  const route = `${request.method} ${url.pathname}`
  if (route === 'POST /v1/accounts') return guarded(request, env.ACCOUNT_LIMIT ?? env.CHECK_LIMIT, async () => {
    await readFields(request, [])
    return noStore(json(newAccountView(await createAccount(requireDb(env, request), Date.now())), 201))
  })
  if (route === 'GET /v1/account' || route === 'GET /v1/balance') return guarded(request, env.STATS_LIMIT ?? env.CHECK_LIMIT, async () => {
    return noStore(json(await readBalance(request, env)))
  })
  if (route === 'POST /v1/deposit') return guarded(request, env.ACCOUNT_LIMIT ?? env.CHECK_LIMIT, async () => {
    const { db, account } = await signIn(request, env)
    return deposit(request, env, db, account, depositAmount(await readFields(request, ['amountUsd'])), ctx)
  })
  return null
}

/** Turns a BillingError into its JSON body, for the routes here and for the metered checks. */
export async function billingErrors(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run()
  } catch (err) {
    if (err instanceof BillingError) return noStore(json(err.body, err.status))
    throw err
  }
}

function guarded(request: Request, limiter: AppEnv['CHECK_LIMIT'], run: () => Promise<Response>): Promise<Response> {
  return billingErrors(async () => {
    if (!(await allowRequest(limiter, request))) return json({ error: 'Rate limit exceeded.' }, 429)
    try {
      return await run()
    } catch (err) {
      if (err instanceof HttpError) throw err
      // The billing database did not answer. Its message stays in the Worker.
      console.error(JSON.stringify({ billing: 'store_unavailable' }))
      throw unavailable(request)
    }
  })
}

/** The balance of the key, with the open deposit when there is one and the reminder when it is due. */
export async function readBalance(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const now = Date.now()
  const { db, key } = credentials(request, env)
  const { account: found, open } = await accountAndOpenDepositFor(db, key)
  // Last, because a reminder counts as shown once it is read. It may return a newer balance than the one above. A
  // deposit credited in between then shows in both places, never in neither.
  const { account, reminder } = await takeReminder(db, found, now)
  return { ...balanceView(account, now), ...(open ? { openDeposit: open } : {}), ...(reminder ? { balanceReminder: reminder } : {}) }
}

export async function signIn(request: Request, env: AppEnv): Promise<{ db: BillingDb; account: Account }> {
  const { db, key } = credentials(request, env)
  return { db, account: await accountFor(db, key) }
}

function credentials(request: Request, env: AppEnv): { db: BillingDb; key: string } {
  const key = apiKeyOf(request)
  if (key === null) throw missingKey()
  return { db: requireDb(env, request), key }
}

async function readFields(request: Request, allowed: string[]): Promise<Record<string, unknown>> {
  const text = await readLimitedBody(request)
  let body: unknown
  try {
    body = text.trim() ? JSON.parse(text) : {}
  } catch {
    throw new HttpError(400, 'Body must be JSON.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  if (secretField(body)) throw new HttpError(400, WALLET_KEY_REFUSED)
  for (const key of Object.keys(body)) {
    if (!allowed.includes(key)) throw new HttpError(400, `Unknown field ${key}.`)
  }
  return body as Record<string, unknown>
}

/** Null when the body names no amount. */
export function depositAmount(body: Record<string, unknown>): number | null {
  if (body.amountUsd === undefined) return null
  const amount = parseUsd(body.amountUsd)
  if (amount === null) throw new HttpError(400, 'amountUsd must be a dollar amount such as "5" or "2.50".')
  if (amount < MIN_DEPOSIT_MICROS) throw new HttpError(400, 'The minimum deposit is $1.')
  if (amount > MAX_DEPOSIT_MICROS) throw new HttpError(400, 'amountUsd is above the largest deposit Custos accepts.')
  return amount
}

function noStore(response: Response): Response {
  response.headers.set('cache-control', 'no-store')
  return response
}
