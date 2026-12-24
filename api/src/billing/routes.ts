import { secretField } from '../auth'
import { HttpError, json, readLimitedBody } from '../http'
import { allowRequest } from '../ratelimit'
import type { Background } from '../telemetry'
import type { AppEnv } from '../types'
import {
  apiKeyOf, balanceView, BillingError, callerOf, createAccount, missingKey, newAccountView, openDepositView, requireDb, requirePrimary, takeReminder, unavailable,
  type Caller,
} from './accounts'
import { billingEnabled, findPlan, MAX_DEPOSIT_MICROS, MIN_DEPOSIT_MICROS, parseUsd, PLANS, WALLET_KEY_REFUSED, type Plan } from './config'
import { deposit } from './deposit'
import { createKey, keyName, keyViews, listKeys, removeKey } from './keys'
import { plansView, subscribe } from './plans'
import { findAccountAndKeys, type BillingDb } from './store'

/** The account, payment, plan and key endpoints. Null when billing is off or the path is not one of them, so the caller answers 404 as before. */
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
    const caller = await signIn(request, env)
    // An unclear payment closes the whole account for new ones, so a leaked extra key must not be able to send any.
    const account = requirePrimary(caller)
    return deposit(request, env, caller.db, account, depositAmount(await readFields(request, ['amountUsd'])), ctx)
  })
  if (route === 'GET /v1/plans') return guarded(request, env.STATS_LIMIT ?? env.CHECK_LIMIT, async () => noStore(json(plansView())))
  if (route === 'POST /v1/subscribe') return guarded(request, env.ACCOUNT_LIMIT ?? env.CHECK_LIMIT, async () => {
    const caller = await signIn(request, env)
    const account = requirePrimary(caller)
    return subscribe(request, env, caller.db, account, planField(await readFields(request, ['plan'])), ctx)
  })
  if (route === 'GET /v1/account/keys') return guarded(request, env.STATS_LIMIT ?? env.CHECK_LIMIT, async () => {
    return noStore(json(await readKeys(request, env)))
  })
  if (route === 'POST /v1/account/keys') return guarded(request, env.ACCOUNT_LIMIT ?? env.CHECK_LIMIT, async () => {
    const caller = await signIn(request, env)
    const account = requirePrimary(caller)
    return noStore(json(await createKey(caller.db, account, keyName((await readFields(request, ['name'])).name), Date.now()), 201))
  })
  const keyId = /^DELETE \/v1\/account\/keys\/([^/]+)$/.exec(route)?.[1]
  // The larger read limit: after a leak, every key may have to go at once.
  if (keyId) return guarded(request, env.STATS_LIMIT ?? env.CHECK_LIMIT, async () => {
    const caller = await signIn(request, env)
    return noStore(json(await removeKey(caller.db, requirePrimary(caller), keyId, Date.now())))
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

/** The balance of the key, with the open payment when there is one and the reminder when it is due. Only the primary key sees the list of keys. */
export async function readBalance(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const now = Date.now()
  const { db, account: known, primary } = await signIn(request, env)
  // One transaction. Read one after the other, a credit that lands in between would show in neither place.
  const { account: read, open, keys } = await findAccountAndKeys(db, known.id)
  const found = read ?? known
  // Last, because a reminder counts as shown once it is read. It may return a newer balance than the one above. A
  // deposit credited in between then shows in both places, never in neither.
  const { account, reminder } = await takeReminder(db, found, now)
  const openDeposit = openDepositView(open)
  return {
    ...balanceView(account, now),
    ...(primary ? { apiKeys: keyViews(account, keys, now) } : {}),
    ...(openDeposit ? { openDeposit } : {}),
    ...(reminder ? { balanceReminder: reminder } : {}),
  }
}

/** The keys of the account. For its primary key only. */
export async function readKeys(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  return listKeys(caller.db, requirePrimary(caller), Date.now())
}

export async function signIn(request: Request, env: AppEnv): Promise<Caller & { db: BillingDb }> {
  const key = apiKeyOf(request)
  if (key === null) throw missingKey()
  const db = requireDb(env, request)
  return { db, ...await callerOf(db, key, Date.now()) }
}

export function planField(body: Record<string, unknown>): Plan {
  const plan = findPlan(body.plan)
  if (!plan) throw new HttpError(400, `plan must be one of ${PLANS.map((item) => item.id).join(', ')}.`)
  return plan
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
