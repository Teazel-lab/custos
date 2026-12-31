import { HttpError } from '../http'
import { accessChanged, activePlan, BillingError, extraKeyWorks, hashKey, iso, maxKeysOf, newKey } from './accounts'
import { PLANS_URL } from './config'
import { findAccountAndKeys, insertKey, replaceExtraHash, replacePrimaryHash, revokeKey, type Account, type BillingDb, type ExtraKey } from './store'

const PRIMARY = 'primary'
const PRIMARY_NAME = 'Primary key'
const KEY_ID = /^key_[0-9a-f]{24}$/

/** Shown back to callers and models, so only plain characters, and too short for an API key or a wallet key. */
const NAME = /^[A-Za-z0-9](?:[A-Za-z0-9 ._]{0,38}[A-Za-z0-9])?$/

export interface KeyView {
  id: string
  name: string
  primary: boolean
  /** `paused`: the active plan does not cover it. It works again when a plan does. */
  status: 'active' | 'paused'
  createdAt: string | null
}

/** The primary key first, then the extra keys, oldest first. Never a key or its hash. */
export function keyViews(account: Account, keys: ExtraKey[], now: number): KeyView[] {
  return [
    { id: PRIMARY, name: PRIMARY_NAME, primary: true, status: 'active', createdAt: iso(account.created_at) },
    ...keys.map((key, older): KeyView => ({
      id: key.id, name: key.name, primary: false, status: extraKeyWorks(older, account, now) ? 'active' : 'paused', createdAt: iso(key.created_at),
    })),
  ]
}

/** GET /v1/account/keys. */
export async function listKeys(db: BillingDb, account: Account, now: number): Promise<Record<string, unknown>> {
  const found = await findAccountAndKeys(db, account.id)
  const fresh = found.account ?? account
  return { accountId: fresh.id, plan: activePlan(fresh, now)?.id ?? null, maxActiveKeys: maxKeysOf(fresh, now), keys: keyViews(fresh, found.keys, now) }
}

export function keyName(value: unknown): string {
  if (value === undefined) return 'API key'
  if (typeof value === 'string' && NAME.test(value)) return value
  throw new HttpError(400, 'name must be 1 to 40 letters, digits, spaces, dots or underscores, and start and end with a letter or digit.')
}

/** POST /v1/account/keys. The answer is the only place where the new key ever appears. */
export async function createKey(db: BillingDb, account: Account, name: string, now: number): Promise<Record<string, unknown>> {
  const { id, apiKey } = newKey()
  const key = await insertKey(db, { id: `key_${id}`, access: account, keyHash: await hashKey(apiKey), name }, now)
  if (!key) {
    const found = await findAccountAndKeys(db, account.id)
    const fresh = found.account ?? account
    if (fresh.access_epoch !== account.access_epoch) throw accessChanged()
    const [plan, max, live] = [activePlan(fresh, now), maxKeysOf(fresh, now), 1 + found.keys.length]
    throw new BillingError(
      409,
      'key_limit_reached',
      `${plan ? `The ${plan.id} plan` : 'An account without a plan'} allows ${max} API ${max === 1 ? 'key' : 'keys'}, with the primary key counted, and this account has ${live}. ` +
        `${live > 1 ? 'Revoke one first, or see the plans' : 'See the plans'}: ${PLANS_URL}`,
      { plan: plan?.id ?? null, maxActiveKeys: max, keys: live },
    )
  }
  return {
    id: key.id,
    name: key.name,
    apiKey,
    accountId: account.id,
    createdAt: iso(key.created_at),
    note: 'Save the API key now. It is shown once, and Custos stores only a hash of it. It shares the checks and the balance of the account, and cannot deposit, pay for plans or manage keys.',
  }
}

const keyChanged = () => new BillingError(409, 'key_changed', 'This API key was rotated or revoked, or access to the account was changed, by another request at the same moment. Nothing was changed by this one. Read GET /v1/account/keys and try again.')

const rotated = (account: Account, id: string, name: string, apiKey: string, now: number): Record<string, unknown> => ({
  id,
  name,
  primary: id === PRIMARY,
  apiKey,
  accountId: account.id,
  rotatedAt: iso(now),
  note: 'Save the API key now. It is shown once, and Custos stores only a hash of it. The old key stopped working at once, so replace it everywhere you use it.' +
    (id === PRIMARY ? ' Website sign ins, connected apps and extra keys go on. If the old key leaked, use POST /v1/account/recover instead, which ends the first two as well.' : ''),
})

/**
 * POST /v1/account/keys/:id/rotate, for an extra key. The old secret stops working at once. There is no grace period on
 * purpose: the usual reason to rotate is a key that leaked, and whoever holds an old primary key during a grace period
 * could rotate again and take the account. An owner who needs an overlap adds a second extra key, moves over to it, and
 * revokes the first.
 */
export async function rotateKey(db: BillingDb, account: Account, id: string, now: number): Promise<Record<string, unknown>> {
  const key = (await findAccountAndKeys(db, account.id)).keys.find((item) => item.id === id)
  if (!key) throw keyNotFound()
  const { apiKey } = newKey(key.id.replace(/^key_/, ''))
  if (!(await replaceExtraHash(db, account, key.id, key.key_hash, await hashKey(apiKey)))) throw keyChanged()
  return rotated(account, id, key.name, apiKey, now)
}

/** The same for the primary key. `proof` is what owner.ts found: the address whose code was shown, or null when the account has none. */
export async function rotatePrimary(db: BillingDb, account: Account, proof: string | null, now: number): Promise<Record<string, unknown>> {
  const { apiKey } = newKey(account.id.replace(/^acct_/, ''))
  if (!(await replacePrimaryHash(db, account, await hashKey(apiKey), proof))) throw keyChanged()
  return rotated(account, PRIMARY, PRIMARY_NAME, apiKey, now)
}

/** The same answer for a key of another account. The id is not repeated: it could be an API key put there by mistake. */
const keyNotFound = () => new BillingError(404, 'key_not_found', 'This account has no API key with that id. GET /v1/account/keys lists the ids.')

/** DELETE /v1/account/keys/:id. Revoking a revoked key again gives the same answer. */
export async function removeKey(db: BillingDb, account: Account, id: string, now: number): Promise<Record<string, unknown>> {
  if (id === PRIMARY) throw new BillingError(409, 'primary_key', 'The primary API key cannot be revoked. To replace it, use POST /v1/account/keys/primary/rotate.')
  const key = KEY_ID.test(id) ? await revokeKey(db, account.id, id, now) : null
  if (!key) throw keyNotFound()
  return { id: key.id, name: key.name, status: 'revoked', revokedAt: iso(key.revoked_at) }
}
