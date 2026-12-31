import { HttpError } from '../http'
import type { AppEnv } from '../types'
import { accessChanged, BillingError, callerOf, hashKey, iso, isApiKey, newKey, requirePrimary, sessionOf, type Caller } from './accounts'
import { deleteEmail, findEmailAccount, listEmails, recoverAccount, replaceEmail, revokeEverySignIn, type AccountEmail, type OtpScope } from './authstore'
import { WALLET_KEY_REFUSED } from './config'
import { codeField, normalizeEmail, requireMail, sendCodes, useCodes } from './email'
import { rotatePrimary } from './keys'
import { readFields, signIn } from './routes'
import type { BillingDb } from './store'

/**
 * What decides who owns an account: a new primary key, a sign out everywhere, a change or removal of an email address, and
 * the recovery that does all of it at once. Being signed in is not enough, because a stolen primary key is signed in too.
 *
 * Each of them needs a code from one mailbox: the address that has been on the account longest. Whoever steals the primary
 * key can link a mailbox of their own, but never an older one, so their mailbox confirms nothing. The code is good for one
 * action on one account only. An account without an address has only its primary key, so there that key is enough.
 */

type OwnerCaller = Caller & { db: BillingDb }

const view = (emails: AccountEmail[]) => emails.map((item) => ({ email: item.email, addedAt: item.created_at, verifiedAt: item.verified_at }))

/** GET /v1/account/emails. The first one gets the codes. */
export async function readEmails(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const { id } = requirePrimary(caller)
  return { accountId: id, emails: view(await listEmails(caller.db, id)) }
}

/** The actions without fields of their own. */
type Plain = 'rotate' | 'sign_out' | 'recover'
const isPlain = (action: unknown): action is Plain => action === 'rotate' || action === 'sign_out' || action === 'recover'

/** Binds a code to one account and one action, with its addresses. An address cannot have a colon. */
const purposeOf = (action: Plain | 'change' | 'remove', accountId: string, ...addresses: string[]): string => [action, accountId, ...addresses].join(':')

/**
 * A sign in with the mailbox itself has codes of its own, with their own caps and tries. Whoever holds a stolen key can ask
 * for codes too, and must not be able to use up or replace the ones of an owner who is signed in with the mailbox.
 */
const scopeOf = (caller: Caller, owner: string): OtpScope => (caller.mailbox === owner ? 'session' : 'owner')

/** Uses up the code for `purpose`, and returns the address it went to. Null when the account has no address, so nothing to ask for. */
async function prove(caller: OwnerCaller, emails: AccountEmail[], purpose: string, value: unknown): Promise<string | null> {
  const owner = emails[0]?.email
  if (owner === undefined) return null
  if (value === undefined) {
    throw new BillingError(403, 'email_code_required', `This needs the 6 digit code that POST /v1/account/code sends to ${owner}, the address that has been on the account longest. Send it as code.`)
  }
  await useCodes(caller.db, [{ email: owner, scope: scopeOf(caller, owner), code: codeField(value, 'code') }], purpose)
  return owner
}

/** The start of every action without fields: who asks, and the proof. */
async function confirmed(request: Request, env: AppEnv, action: Plain) {
  const caller = await signIn(request, env)
  const account = requirePrimary(caller)
  const { code } = await readFields(request, ['code'])
  const proof = await prove(caller, await listEmails(caller.db, account.id), purposeOf(action, account.id), code)
  return { db: caller.db, account, proof }
}

/** POST /v1/account/keys/primary/rotate. */
export async function rotatePrimaryKey(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const { db, account, proof } = await confirmed(request, env, 'rotate')
  return rotatePrimary(db, account, proof, Date.now())
}

/**
 * POST /v1/auth/logout/all. The owner ends every sign in on the website, the one of this request too, and every OAuth
 * access and refresh token. API keys stay valid: they are credentials the owner put into programs, not sign ins, and
 * each has its own way to end (rotate, revoke). It also means that an account without an email address cannot lose its last way in here.
 */
export async function logoutEverywhere(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const { db, account } = await confirmed(request, env, 'sign_out')
  const { sessions, apps } = await revokeEverySignIn(db, account.id, Date.now())
  return { signedOut: true, sessionsEnded: sessions, appsDisconnected: apps }
}

/** POST /v1/account/recover. After a leak of the primary key: everything at once, so nobody can get back in between two steps. */
export async function recover(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const { db, account, proof } = await confirmed(request, env, 'recover')
  const { apiKey } = newKey(account.id.replace(/^acct_/, ''))
  const now = Date.now()
  const done = await recoverAccount(db, account, await hashKey(apiKey), proof, await currentSession(request), now)
  if (!done) throw accessChanged()
  return {
    recovered: true,
    accountId: account.id,
    apiKey,
    email: proof,
    emailsRemoved: done.emailsRemoved,
    sessionsEnded: done.sessions,
    appsDisconnected: done.apps,
    recoveredAt: iso(now),
    note: 'Save the API key now. It is the new primary key, it is shown once, and Custos stores only a hash of it. Extra API keys still work, and somebody who had the old primary key may have made or rotated some. ' +
      'Read GET /v1/account/keys with the new key, revoke the ones you do not know, and rotate the others.',
  }
}

interface Change {
  accountId: string
  /** The address to change or remove. */
  email: string
  /** Null for a removal. */
  next: string | null
  emails: AccountEmail[]
  purpose: string
}

/** Everything about a change that needs no code. The step that sends the codes and the one that uses them both ask, so neither trusts the other. */
async function changeOf(caller: OwnerCaller, body: Record<string, unknown>, isRemoval: boolean): Promise<Change> {
  const { id: accountId } = requirePrimary(caller)
  const email = normalizeEmail(body.email)
  const next = isRemoval ? null : normalizeEmail(body.newEmail)
  const emails = await listEmails(caller.db, accountId)
  // The same answer for an address of another account and for one that nobody uses.
  if (!emails.some((item) => item.email === email)) throw new BillingError(404, 'email_not_found', 'That email address is not on this account. GET /v1/account/emails lists the ones that are.')
  if (next === email) throw new HttpError(400, 'newEmail is the address you have now.')
  if (emails.some((item) => item.email === next)) throw new BillingError(409, 'email_already_linked', 'The new address is on this account already. Remove the old one instead.')
  return { accountId, email, next, emails, purpose: next === null ? purposeOf('remove', accountId, email) : purposeOf('change', accountId, email, next) }
}

/**
 * POST /v1/account/code. Sends the code for one action to the address that has been on the account longest, and for a
 * change another one to the new address. It does not say whether a new address belongs to another account: only who can
 * read the mailbox learns that, after the code.
 */
export async function sendOwnerCode(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const { id } = requirePrimary(caller)
  const body = await readFields(request, ['action', 'email', 'newEmail'])
  const { action } = body
  let change: Change | null = null
  if (action === 'change' || action === 'remove') {
    if (action === 'remove' && body.newEmail !== undefined) throw new HttpError(400, 'newEmail is for a change only.')
    change = await changeOf(caller, body, action === 'remove')
  } else if (!isPlain(action)) {
    throw new HttpError(400, 'action must be rotate, sign_out, recover, change or remove.')
  } else if (body.email !== undefined || body.newEmail !== undefined) {
    throw new HttpError(400, 'email and newEmail are for the actions change and remove.')
  }
  const owner = (change?.emails ?? await listEmails(caller.db, id))[0]?.email
  if (owner === undefined) throw new BillingError(409, 'no_email', 'This account has no email address, so its primary API key is enough and no code is needed.')
  const next = change?.next ?? null
  const sent = await sendCodes(caller.db, requireMail(env), [
    { email: owner, scope: scopeOf(caller, owner), kind: action === 'change' ? 'change_from' : action },
    ...(next === null ? [] : [{ email: next, scope: 'new' as const, kind: 'change_to' as const }]),
  ], change?.purpose ?? purposeOf(action, id))
  return { ...sent, sentTo: owner }
}

/** The hash of the sign in of this request, or null for a key. A change of address leaves it, and ends the others that were made with the address. */
async function currentSession(request: Request): Promise<string | null> {
  const token = sessionOf(request)
  return token === null ? null : hashKey(token)
}

/** POST /v1/account/emails/change. `code` is from the mailbox that has been on the account longest, `newCode` from the new one. */
export async function changeEmail(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const account = requirePrimary(caller)
  const body = await readFields(request, ['email', 'newEmail', 'code', 'newCode'])
  const [code, newCode] = [codeField(body.code, 'code'), codeField(body.newCode, 'newCode')]
  const { email, next, emails, purpose } = await changeOf(caller, body, false)
  if (next === null) throw new HttpError(400, 'newEmail is required.')
  const owner = emails[0]!.email
  await useCodes(caller.db, [{ email: owner, scope: scopeOf(caller, owner), code }, { email: next, scope: 'new', code: newCode }], purpose)
  const done = await replaceEmail(caller.db, email, next, account, await currentSession(request), Date.now())
  if (!done) {
    if (await findEmailAccount(caller.db, next) === null) throw accessChanged()
    throw new BillingError(409, 'email_already_linked', 'The new email address is in use on a Custos account already, so nothing was changed.')
  }
  return { changed: true, email: next, sessionsEnded: done.ended, emails: view(done.emails) }
}

/**
 * The hash of the primary key when the caller has shown it: as the credential of the request, or as `existingApiKey`
 * next to a website sign in. An account that was made with email has a primary key that nobody has seen.
 */
async function shownKey(caller: OwnerCaller, value: unknown): Promise<string | null> {
  if (value === undefined) return caller.via === 'key' ? caller.account.key_hash : null
  if (!isApiKey(value)) throw new HttpError(400, `existingApiKey must be a Custos API key. ${WALLET_KEY_REFUSED}`)
  const owner = requirePrimary(await callerOf(caller.db, value, Date.now()))
  if (owner.id !== caller.account.id) throw new BillingError(403, 'other_account_key', 'That API key belongs to another Custos account.')
  return owner.key_hash
}

/** POST /v1/account/emails/remove. */
export async function removeEmail(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const account = requirePrimary(caller)
  const body = await readFields(request, ['email', 'code', 'existingApiKey'])
  codeField(body.code, 'code')
  const { email, emails, purpose } = await changeOf(caller, body, true)
  // Before the code is used up, so a missing or wrong key does not cost a new code.
  const keyHash = await shownKey(caller, body.existingApiKey)
  if (emails.length === 1 && keyHash === null) {
    throw new BillingError(
      409,
      'primary_key_needed',
      'This is the only email address of the account. Without it, only the primary API key can sign in, so send that key as existingApiKey to show that you have it. ' +
        'If you do not have it, get a new one first with POST /v1/account/keys/primary/rotate.',
    )
  }
  await prove(caller, emails, purpose, body.code)
  const done = await deleteEmail(caller.db, email, account, keyHash, await currentSession(request), Date.now())
  // Another request took the address away, rotated the key or signed everybody out meanwhile.
  if (!done) throw accessChanged()
  return { removed: true, email, sessionsEnded: done.ended, emails: view(done.emails) }
}
