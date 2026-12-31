import { HttpError } from '../http'
import type { AppEnv } from '../types'
import { BillingError, callerOf, hashKey, isApiKey, requirePrimary, sessionOf, type Caller } from './accounts'
import { deleteEmail, listEmails, replaceEmail, type AccountEmail } from './authstore'
import { WALLET_KEY_REFUSED } from './config'
import { codeField, normalizeEmail, requireMail, sendCodes, useCodes } from './email'
import { readFields, signIn } from './routes'
import type { BillingDb } from './store'

/**
 * The owner changes or removes the email addresses of the account. Being signed in is not enough. Each change also needs
 * a code from a mailbox that is on the account already, so that a stolen primary key or website sign in cannot take the
 * address away that the owner would recover the account with.
 */

const view = (emails: AccountEmail[]) => emails.map((item) => ({ email: item.email, addedAt: item.created_at, verifiedAt: item.verified_at }))

/** GET /v1/account/emails. */
export async function readEmails(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const { id } = requirePrimary(caller)
  return { accountId: id, emails: view(await listEmails(caller.db, id)) }
}

type OwnerCaller = Caller & { db: BillingDb }

interface Change {
  accountId: string
  /** The address to change or remove. */
  email: string
  /** Null for a removal. */
  next: string | null
  /** Where the code of the owner goes. */
  codeTo: string
  isLast: boolean
  /** Binds a code to this account and to exactly this change. An address cannot have a colon. */
  purpose: string
}

/** Everything about a change that needs no code. The step that sends the codes and the one that uses them both ask, so neither trusts the other. */
async function changeOf(caller: OwnerCaller, body: Record<string, unknown>, isRemoval: boolean): Promise<Change> {
  const { id: accountId } = requirePrimary(caller)
  const email = normalizeEmail(body.email)
  const next = isRemoval ? null : normalizeEmail(body.newEmail)
  const codeTo = body.codeTo === undefined ? email : normalizeEmail(body.codeTo)
  const emails = await listEmails(caller.db, accountId)
  const [target, proof] = [email, codeTo].map((address) => emails.find((item) => item.email === address))
  // The same answer for an address of another account and for one that nobody uses.
  if (!target || !proof) throw new BillingError(404, 'email_not_found', 'That email address is not on this account. GET /v1/account/emails lists the ones that are.')
  // Somebody with a stolen primary key can link a mailbox of their own. It must not be able to remove the older ones, and those must be able to remove it.
  if (proof.created_at > target.created_at) {
    throw new BillingError(403, 'older_email_required', 'The code must go to the address itself, or to one that has been on the account at least as long.')
  }
  if (next === email) throw new HttpError(400, 'newEmail is the address you have now.')
  if (emails.some((item) => item.email === next)) throw new BillingError(409, 'email_already_linked', 'The new address is on this account already. Remove the old one instead.')
  return { accountId, email, next, codeTo, isLast: emails.length === 1, purpose: [next === null ? 'remove' : 'change', accountId, email, ...(next === null ? [] : [next])].join(':') }
}

/**
 * POST /v1/account/emails/code. Sends the codes for a change or a removal. It does not say whether a new address belongs
 * to another account: only who can read the mailbox learns that, after the code.
 */
export async function startEmailChange(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  requirePrimary(caller)
  const body = await readFields(request, ['action', 'email', 'newEmail', 'codeTo'])
  if (body.action !== 'change' && body.action !== 'remove') throw new HttpError(400, 'action must be change or remove.')
  const isRemoval = body.action === 'remove'
  if (isRemoval && body.newEmail !== undefined) throw new HttpError(400, 'newEmail is for a change only.')
  const { next, codeTo, purpose } = await changeOf(caller, body, isRemoval)
  const to = next === null
    ? [{ email: codeTo, kind: 'remove' as const }]
    : [{ email: codeTo, kind: 'change_from' as const }, { email: next, kind: 'change_to' as const }]
  return sendCodes(caller.db, requireMail(env), to, purpose)
}

/** The sign in of this request, which goes on. The others that were made with the address end. */
async function currentSession(request: Request): Promise<string | null> {
  const token = sessionOf(request)
  return token === null ? null : hashKey(token)
}

/** POST /v1/account/emails/change. `code` is from the mailbox of the account, `newCode` from the new one. */
export async function changeEmail(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  requirePrimary(caller)
  const body = await readFields(request, ['email', 'newEmail', 'codeTo', 'code', 'newCode'])
  const [code, newCode] = [codeField(body.code, 'code'), codeField(body.newCode, 'newCode')]
  const { accountId, email, next, codeTo, purpose } = await changeOf(caller, body, false)
  if (next === null) throw new HttpError(400, 'newEmail is required.')
  await useCodes(caller.db, [{ email: codeTo, code }, { email: next, code: newCode }], purpose)
  const ended = await replaceEmail(caller.db, email, next, accountId, await currentSession(request), Date.now())
  if (ended === null) throw new BillingError(409, 'email_already_linked', 'The new email address belongs to another Custos account, so nothing was changed.')
  return { changed: true, email: next, sessionsEnded: ended, emails: view(await listEmails(caller.db, accountId)) }
}

const lastEmail = () => new BillingError(
  409,
  'primary_key_needed',
  'This is the only email address of the account. Without it, only the primary API key can sign in, so send that key as existingApiKey to show that you have it. ' +
    'If you do not have it, get a new one first with POST /v1/account/keys/primary/rotate.',
)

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
  requirePrimary(caller)
  const body = await readFields(request, ['email', 'codeTo', 'code', 'existingApiKey'])
  const code = codeField(body.code, 'code')
  const { accountId, email, codeTo, isLast, purpose } = await changeOf(caller, body, true)
  // Before the code is used up, so a missing or wrong key does not cost a new code.
  const keyHash = await shownKey(caller, body.existingApiKey)
  if (isLast && keyHash === null) throw lastEmail()
  await useCodes(caller.db, [{ email: codeTo, code }], purpose)
  const ended = await deleteEmail(caller.db, email, accountId, keyHash, await currentSession(request), Date.now())
  // Another request removed the other address, or rotated the key, meanwhile.
  if (ended === null) throw lastEmail()
  return { removed: true, email, sessionsEnded: ended, emails: view(await listEmails(caller.db, accountId)) }
}
