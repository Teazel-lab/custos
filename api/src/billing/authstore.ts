import { recoverPrimary, SAME_ACCESS, type Access, type Account, type BillingDb, type BillingStatement } from './store'

/** The SQL behind email sign in (email.ts) and OAuth (oauth.ts). Every secret is a SHA-256 hash before it gets here. */

const MINUTE = 60_000
const HOUR = 60 * MINUTE
const DAY = 24 * HOUR

export const OTP_TTL_MS = 10 * MINUTE
export const OTP_MAX_ATTEMPTS = 5
/** Codes one address can be sent. With five tries each, the daily cap keeps guessing a code of six digits hopeless. */
export const OTP_PER_WINDOW = 5
export const OTP_WINDOW_MS = 15 * MINUTE
export const OTP_PER_DAY = 20
export const SESSION_TTL_MS = 7 * DAY
export const AUTH_CODE_TTL_MS = 5 * MINUTE
export const ACCESS_TTL_MS = HOUR
export const REFRESH_TTL_MS = 30 * DAY
/** How long a client that nobody approved stays registered. */
export const UNAPPROVED_CLIENT_MS = 7 * DAY
/** Two requests of one client can refresh at the same moment. Only a reuse later than this counts as a stolen token. */
export const REUSE_GRACE_MS = MINUTE

/** Every time in these tables is written by this, so the texts sort like the times. */
export const at = (time: number): string => new Date(time).toISOString()

async function one<T>(statement: BillingStatement): Promise<T | null> {
  return (await statement.run<T>()).results[0] ?? null
}

// ---------------------------------------------------------------- email

export interface OtpCode { id: string; email: string; code_hash: string; attempts: number }

/** What a code is for. The caps, the tries and "the latest code" count per address and scope. Migration 0005 says what each one is. */
export type OtpScope = 'sign_in' | 'owner' | 'session' | 'new'
export interface NewOtp { id: string; email: string; scope: OtpScope; hash: string }

/**
 * Stores codes and retires the older ones of the same address and scope. All of them, or none and false when one of the
 * addresses was sent too many. One transaction, so requests that race cannot pass the caps.
 */
export async function insertOtps(db: BillingDb, codes: NewOtp[], now: number): Promise<boolean> {
  const sent = (item: number, since: string) => `(SELECT COUNT(*) FROM email_otp_codes WHERE email = ?${7 + 2 * item} AND scope = ?${8 + 2 * item} AND created_at > ${since})`
  const hasRoom = codes.map((_, item) => `${sent(item, '?5')} < ${OTP_PER_WINDOW} AND ${sent(item, '?6')} < ${OTP_PER_DAY}`).join(' AND ')
  const added = await db.batch(codes.flatMap((code, item) => [
    // The first one is stored when there is room for all of them, and the others when the first one was.
    item === 0
      ? db.prepare(`INSERT INTO email_otp_codes (id, email, scope, code_hash, expires_at, created_at) SELECT ?1, ?7, ?8, ?2, ?3, ?4 WHERE ${hasRoom} RETURNING id`)
        .bind(code.id, code.hash, at(now + OTP_TTL_MS), at(now), at(now - OTP_WINDOW_MS), at(now - DAY), ...codes.flatMap(({ email, scope }) => [email, scope]))
      : db.prepare('INSERT INTO email_otp_codes (id, email, scope, code_hash, expires_at, created_at) SELECT ?1, ?2, ?3, ?4, ?5, ?6 WHERE EXISTS (SELECT 1 FROM email_otp_codes WHERE id = ?7)')
        .bind(code.id, code.email, code.scope, code.hash, at(now + OTP_TTL_MS), at(now), codes[0]!.id),
    db.prepare(
      `UPDATE email_otp_codes SET used_at = ?4 WHERE email = ?2 AND scope = ?3 AND id <> ?1 AND used_at IS NULL
         AND EXISTS (SELECT 1 FROM email_otp_codes WHERE id = ?1)`,
    ).bind(code.id, code.email, code.scope, at(now)),
  ]))
  return added[0]?.results.length === 1
}

/** Takes one try at the latest open code of an address and scope, before anything is compared. Null when there is none, or no try is left. */
export function takeOtpAttempt(db: BillingDb, email: string, scope: OtpScope, now: number): Promise<OtpCode | null> {
  return one<OtpCode>(db.prepare(
    `UPDATE email_otp_codes SET attempts = attempts + 1
     WHERE id = (SELECT id FROM email_otp_codes WHERE email = ?1 AND scope = ?3 AND used_at IS NULL AND expires_at > ?2 ORDER BY created_at DESC, id DESC LIMIT 1)
       AND used_at IS NULL AND attempts < ${OTP_MAX_ATTEMPTS} RETURNING id, email, code_hash, attempts`,
  ).bind(email, at(now), scope))
}

/** Uses a code up. True for one caller only. `attempts` already counts this try, so the last allowed one is equal to the limit. */
export async function consumeOtp(db: BillingDb, id: string, now: number): Promise<boolean> {
  return await one(db.prepare(
    `UPDATE email_otp_codes SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL AND attempts <= ${OTP_MAX_ATTEMPTS} RETURNING id`,
  ).bind(id, at(now))) !== null
}

/** The account of an address, with the access epoch it has now. */
export function findEmailAccount(db: BillingDb, email: string): Promise<Access | null> {
  return one<Access>(db.prepare('SELECT id, access_epoch FROM accounts WHERE id = (SELECT account_id FROM account_emails WHERE email = ?1)').bind(email))
}

/**
 * Links an address to an account unless it has one already. Returns the account it belongs to afterwards, or null when
 * it has none, because access to the account was taken away since `access` was read.
 */
export async function linkEmail(db: BillingDb, email: string, access: Access, now: number): Promise<Access | null> {
  await db.prepare(
    `INSERT INTO account_emails (email, account_id, verified_at, created_at) SELECT ?1, ?2, ?3, ?3 WHERE ${SAME_ACCESS('?2', '?4')} ON CONFLICT (email) DO NOTHING`,
  ).bind(email, access.id, at(now), access.access_epoch).run()
  return findEmailAccount(db, email)
}

export interface AccountEmail { email: string; account_id: string; verified_at: string; created_at: string }

const selectEmails = (db: BillingDb, accountId: string) =>
  db.prepare('SELECT * FROM account_emails WHERE account_id = ?1 ORDER BY created_at, rowid').bind(accountId)

/** The addresses of an account, the one that has been on it longest first. */
export async function listEmails(db: BillingDb, accountId: string): Promise<AccountEmail[]> {
  return (await selectEmails(db, accountId).run<AccountEmail>()).results
}

const live = (rows: unknown[] | undefined, now: number): number => (rows as { expires_at: string }[] | undefined ?? []).filter((row) => row.expires_at > at(now)).length

/**
 * Run after a statement that takes an address off an account. Ends the sign ins made with it, except `session`, moves the
 * access epoch on, and reads the addresses that are left. Does nothing while the address is still there.
 */
const afterEmail = (db: BillingDb, email: string, access: Access, session: string | null, now: number): BillingStatement[] => [
  db.prepare(
    `UPDATE web_sessions SET revoked_at = ?3 WHERE account_id = ?2 AND email = ?1 AND revoked_at IS NULL AND token_hash IS NOT ?4
       AND NOT EXISTS (SELECT 1 FROM account_emails WHERE email = ?1 AND account_id = ?2) RETURNING expires_at`,
  ).bind(email, access.id, at(now), session),
  db.prepare('UPDATE accounts SET access_epoch = access_epoch + 1 WHERE id = ?2 AND access_epoch = ?3 AND NOT EXISTS (SELECT 1 FROM account_emails WHERE email = ?1 AND account_id = ?2)')
    .bind(email, access.id, access.access_epoch),
  selectEmails(db, access.id),
]

/** The sign ins that ended, and the addresses afterwards. Read in the same transaction, so a change that is done is never reported as failed. */
export interface EmailsChanged { ended: number; emails: AccountEmail[] }

/**
 * Takes an address off an account, and ends the sign ins made with it except `session`. The last address goes only when
 * `keyHash` is the hash of the current primary key: that key is then the only way in, so the caller must have shown it.
 * The rule is part of the statement, so two removals that race cannot take the last two addresses. Null when nothing was removed.
 */
export async function deleteEmail(db: BillingDb, email: string, access: Access, keyHash: string | null, session: string | null, now: number): Promise<EmailsChanged | null> {
  const [removed, ended, , left] = await db.batch<unknown>([
    db.prepare(
      `DELETE FROM account_emails WHERE email = ?1 AND account_id = ?2 AND ${SAME_ACCESS('?2', '?4')}
         AND (EXISTS (SELECT 1 FROM account_emails WHERE account_id = ?2 AND email <> ?1) OR ?3 = (SELECT key_hash FROM accounts WHERE id = ?2))
       RETURNING email`,
    ).bind(email, access.id, keyHash, access.access_epoch),
    ...afterEmail(db, email, access, session, now),
  ])
  return removed?.results.length === 1 ? { ended: live(ended?.results, now), emails: (left?.results ?? []) as AccountEmail[] } : null
}

/**
 * Puts `next` in the place of an address, and ends the sign ins made with the old one except `session`. created_at
 * stays, because it says which address has been on the account longest. Null when `next` is taken, by any account, or the
 * old address or the access of the caller is gone.
 */
export async function replaceEmail(db: BillingDb, email: string, next: string, access: Access, session: string | null, now: number): Promise<EmailsChanged | null> {
  const [changed, ended, , left] = await db.batch<unknown>([
    db.prepare(
      `UPDATE account_emails SET email = ?2, verified_at = ?4 WHERE email = ?1 AND account_id = ?3 AND ${SAME_ACCESS('?3', '?5')}
         AND NOT EXISTS (SELECT 1 FROM account_emails WHERE email = ?2) RETURNING email`,
    ).bind(email, next, access.id, at(now), access.access_epoch),
    ...afterEmail(db, email, access, session, now),
    db.prepare('UPDATE web_sessions SET email = ?2 WHERE token_hash = ?3 AND email = ?1 AND EXISTS (SELECT 1 FROM account_emails WHERE email = ?2 AND account_id = web_sessions.account_id)')
      .bind(email, next, session),
  ])
  return changed?.results.length === 1 ? { ended: live(ended?.results, now), emails: (left?.results ?? []) as AccountEmail[] } : null
}

// ---------------------------------------------------------------- sessions

/** Null when the address is no longer on the account, or access was taken away since `access` was read, so a sign in that races with that does not outlive it. */
export async function insertSession(db: BillingDb, session: { hash: string; access: Access; email: string }, now: number): Promise<string | null> {
  const row = await one<{ expires_at: string }>(db.prepare(
    `INSERT INTO web_sessions (token_hash, account_id, email, expires_at, created_at) SELECT ?1, ?2, ?3, ?4, ?5
     WHERE EXISTS (SELECT 1 FROM account_emails WHERE email = ?3 AND account_id = ?2) AND ${SAME_ACCESS('?2', '?6')} RETURNING expires_at`,
  ).bind(session.hash, session.access.id, session.email, at(now + SESSION_TTL_MS), at(now), session.access.access_epoch))
  return row?.expires_at ?? null
}

/** `session_email` is the address that the sign in was made with. */
export function findSessionAccount(db: BillingDb, hash: string, now: number): Promise<(Account & { session_email: string }) | null> {
  return one<Account & { session_email: string }>(db.prepare(
    `SELECT a.*, s.email AS session_email FROM accounts AS a JOIN web_sessions AS s ON s.account_id = a.id
     WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2`,
  ).bind(hash, at(now)))
}

/** The epoch first, because it looks for the sign in while that is still live. */
export async function revokeSession(db: BillingDb, hash: string, now: number): Promise<void> {
  await db.batch([
    db.prepare('UPDATE accounts SET access_epoch = access_epoch + 1 WHERE id = (SELECT account_id FROM web_sessions WHERE token_hash = ?1 AND revoked_at IS NULL)').bind(hash),
    db.prepare('UPDATE web_sessions SET revoked_at = ?2 WHERE token_hash = ?1 AND revoked_at IS NULL').bind(hash, at(now)),
  ])
}

// ---------------------------------------------------------------- OAuth

export interface OAuthClient { client_id: string; client_name: string; redirect_uris: string; token_endpoint_auth_method: string; created_at: string }

export async function insertClient(db: BillingDb, client: { id: string; name: string; redirectUris: string[] }, now: number): Promise<void> {
  await db.prepare("INSERT INTO oauth_clients (client_id, client_name, redirect_uris, token_endpoint_auth_method, created_at) VALUES (?1, ?2, ?3, 'none', ?4)")
    .bind(client.id, client.name, JSON.stringify(client.redirectUris), at(now)).run()
}

export function findClient(db: BillingDb, id: string): Promise<OAuthClient | null> {
  return one<OAuthClient>(db.prepare('SELECT * FROM oauth_clients WHERE client_id = ?1').bind(id))
}

export interface AuthCode {
  code_hash: string
  client_id: string
  account_id: string
  redirect_uri: string
  code_challenge: string
  code_challenge_method: string
  scope: string
  resource: string | null
  expires_at: string
  used_at: string | null
}

/** Stores a code, and marks the client as approved, which keeps it registered. False, and neither, when access was taken away since `access` was read. */
export async function insertAuthCode(
  db: BillingDb, code: { hash: string; clientId: string; access: Access; redirectUri: string; challenge: string; scope: string; resource: string | null }, now: number,
): Promise<boolean> {
  const [added] = await db.batch([
    db.prepare(
      `INSERT INTO oauth_auth_codes (code_hash, client_id, account_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at, created_at)
       SELECT ?1, ?2, ?3, ?4, ?5, 'S256', ?6, ?7, ?8, ?9 WHERE ${SAME_ACCESS('?3', '?10')} RETURNING client_id`,
    ).bind(code.hash, code.clientId, code.access.id, code.redirectUri, code.challenge, code.scope, code.resource, at(now + AUTH_CODE_TTL_MS), at(now), code.access.access_epoch),
    db.prepare('UPDATE oauth_clients SET approved_at = ?2 WHERE client_id = ?1 AND approved_at IS NULL AND EXISTS (SELECT 1 FROM oauth_auth_codes WHERE code_hash = ?3)')
      .bind(code.clientId, at(now), code.hash),
  ])
  return added?.results.length === 1
}

/** Uses a code up. Of any number of requests with the same code, one gets the row and the others get null. */
export function consumeAuthCode(db: BillingDb, hash: string, now: number): Promise<AuthCode | null> {
  return one<AuthCode>(db.prepare('UPDATE oauth_auth_codes SET used_at = ?2 WHERE code_hash = ?1 AND used_at IS NULL RETURNING *').bind(hash, at(now)))
}

/**
 * Ends what began with a code that came back. The code is deleted too, so an exchange of it that is still running finds
 * nothing to make tokens from (insertTokens). Does nothing for a code that never existed.
 */
export async function endReplayedCode(db: BillingDb, hash: string, now: number): Promise<void> {
  await db.batch([
    db.prepare('UPDATE oauth_tokens SET revoked_at = ?2 WHERE grant_id = ?1 AND revoked_at IS NULL').bind(hash, at(now)),
    db.prepare('DELETE FROM oauth_auth_codes WHERE code_hash = ?1').bind(hash),
  ])
}

export interface OAuthToken { grant_id: string; client_id: string; account_id: string; scope: string; resource: string | null; revoked_at: string | null }
export interface TokenHashes { access: string; refresh: string }

/** The first tokens of a connection, copied from its code. False when the code is gone, because it came back or the owner disconnected all apps meanwhile. */
export async function insertTokens(db: BillingDb, hashes: TokenHashes, codeHash: string, now: number): Promise<boolean> {
  return await one(db.prepare(
    `INSERT INTO oauth_tokens (token_hash, refresh_token_hash, grant_id, client_id, account_id, scope, resource, expires_at, refresh_expires_at, created_at)
     SELECT ?1, ?2, code_hash, client_id, account_id, scope, resource, ?4, ?5, ?6 FROM oauth_auth_codes WHERE code_hash = ?3
     RETURNING grant_id`,
  ).bind(hashes.access, hashes.refresh, codeHash, at(now + ACCESS_TTL_MS), at(now + REFRESH_TTL_MS), at(now))) !== null
}

/**
 * Replaces the tokens of a refresh token that is live and belongs to `clientId`. The new row is
 * copied from the old one while the old one is not revoked, and the old one is revoked in the same transaction, so of
 * two requests with the same refresh token only one gets new tokens. Null when there was nothing to replace.
 */
export async function rotateTokens(db: BillingDb, refreshHash: string, clientId: string, next: TokenHashes, now: number): Promise<{ scope: string } | null> {
  const [added] = await db.batch<{ scope: string }>([
    db.prepare(
      `INSERT INTO oauth_tokens (token_hash, refresh_token_hash, grant_id, client_id, account_id, scope, resource, expires_at, refresh_expires_at, created_at)
       SELECT ?3, ?4, grant_id, client_id, account_id, scope, resource, ?5, ?6, ?7 FROM oauth_tokens
       WHERE refresh_token_hash = ?1 AND revoked_at IS NULL AND refresh_expires_at > ?7 AND client_id = ?2
       RETURNING scope`,
    ).bind(refreshHash, clientId, next.access, next.refresh, at(now + ACCESS_TTL_MS), at(now + REFRESH_TTL_MS), at(now)),
    db.prepare('UPDATE oauth_tokens SET revoked_at = ?3 WHERE refresh_token_hash = ?1 AND revoked_at IS NULL AND EXISTS (SELECT 1 FROM oauth_tokens WHERE token_hash = ?2)')
      .bind(refreshHash, next.access, at(now)),
  ])
  return added?.results[0] ?? null
}

export function findByRefresh(db: BillingDb, refreshHash: string): Promise<OAuthToken | null> {
  return one<OAuthToken>(db.prepare('SELECT * FROM oauth_tokens WHERE refresh_token_hash = ?1').bind(refreshHash))
}

/** Ends a connection, after a refresh token of it was used twice. */
export async function revokeGrant(db: BillingDb, grantId: string, now: number): Promise<void> {
  await db.prepare('UPDATE oauth_tokens SET revoked_at = ?2 WHERE grant_id = ?1 AND revoked_at IS NULL').bind(grantId, at(now)).run()
}

/** Ends the connection of an access or refresh token. Also with one that was replaced: whoever replaced it may not be the client that disconnects now. */
export async function revokeToken(db: BillingDb, hash: string, now: number): Promise<void> {
  await db.prepare(
    `UPDATE oauth_tokens SET revoked_at = ?2 WHERE revoked_at IS NULL
       AND grant_id = (SELECT grant_id FROM oauth_tokens WHERE token_hash = ?1 OR refresh_token_hash = ?1)`,
  ).bind(hash, at(now)).run()
}

/** Null: always. A hash: only when it is the one of the primary key, for a statement that follows a key change that may not have happened. */
const ifKey = (hash: string): string => `(${hash} IS NULL OR EXISTS (SELECT 1 FROM accounts WHERE id = ?1 AND key_hash = ${hash}))`
const endConnections = (db: BillingDb, accountId: string, now: number, keyHash: string | null = null): BillingStatement[] => [
  db.prepare(`UPDATE oauth_tokens SET revoked_at = ?2 WHERE account_id = ?1 AND revoked_at IS NULL AND ${ifKey('?3')} RETURNING refresh_expires_at AS expires_at`).bind(accountId, at(now), keyHash),
  db.prepare(`DELETE FROM oauth_auth_codes WHERE account_id = ?1 AND ${ifKey('?2')}`).bind(accountId, keyHash),
]
const endSessions = (db: BillingDb, accountId: string, now: number, keyHash: string | null = null): BillingStatement =>
  db.prepare(`UPDATE web_sessions SET revoked_at = ?2 WHERE account_id = ?1 AND revoked_at IS NULL AND ${ifKey('?3')} RETURNING expires_at`).bind(accountId, at(now), keyHash)
const endAccess = (db: BillingDb, accountId: string): BillingStatement =>
  db.prepare('UPDATE accounts SET access_epoch = access_epoch + 1 WHERE id = ?1').bind(accountId)

/** Ends every connection of an account, and the codes that could still begin one. Returns how many connections were live. */
export async function revokeConnections(db: BillingDb, accountId: string, now: number): Promise<number> {
  const [ended] = await db.batch<unknown>([...endConnections(db, accountId, now), endAccess(db, accountId)])
  return live(ended?.results, now)
}

/** The same together with every website sign in, in one transaction, so nothing is left half signed out. */
export async function revokeEverySignIn(db: BillingDb, accountId: string, now: number): Promise<{ sessions: number; apps: number }> {
  const [apps, , sessions] = await db.batch<unknown>([...endConnections(db, accountId, now), endSessions(db, accountId, now), endAccess(db, accountId)])
  return { sessions: live(sessions?.results, now), apps: live(apps?.results, now) }
}

/**
 * Takes an account back in one transaction: a new primary key, no address but `proof`, no sign in and no connected app.
 * Done one after the other, somebody who is in the account could undo one step before the next. Null, and nothing at all,
 * when the primary key or the sign in of the caller (`session`) is gone, or `proof` is not the address to ask any more.
 */
export async function recoverAccount(
  db: BillingDb, account: Account, newHash: string, proof: string | null, session: string | null, now: number,
): Promise<{ sessions: number; apps: number; emailsRemoved: number } | null> {
  const [replaced, removed, apps, , sessions] = await db.batch<unknown>([
    recoverPrimary(db, account, newHash, proof, session),
    db.prepare('DELETE FROM account_emails WHERE account_id = ?1 AND email IS NOT ?2 AND EXISTS (SELECT 1 FROM accounts WHERE id = ?1 AND key_hash = ?3) RETURNING email').bind(account.id, proof, newHash),
    ...endConnections(db, account.id, now, newHash),
    endSessions(db, account.id, now, newHash),
  ])
  if (replaced?.results.length !== 1) return null
  return { sessions: live(sessions?.results, now), apps: live(apps?.results, now), emailsRemoved: removed?.results.length ?? 0 }
}

export function findTokenAccount(db: BillingDb, hash: string, now: number): Promise<Account | null> {
  return one<Account>(db.prepare(
    `SELECT a.* FROM accounts AS a JOIN oauth_tokens AS t ON t.account_id = a.id
     WHERE t.token_hash = ?1 AND t.revoked_at IS NULL AND t.expires_at > ?2`,
  ).bind(hash, at(now)))
}

// ---------------------------------------------------------------- cleanup

/** Deletes what no request can use any more. Codes stay for a day, because they count toward the daily cap, and tokens until their refresh token has expired, so a reuse is still seen. */
export async function purgeExpired(db: BillingDb, now: number): Promise<void> {
  await db.batch([
    db.prepare('DELETE FROM oauth_auth_codes WHERE expires_at < ?1').bind(at(now - DAY)),
    db.prepare('DELETE FROM email_otp_codes WHERE created_at < ?1').bind(at(now - DAY)),
    db.prepare('DELETE FROM web_sessions WHERE expires_at < ?1').bind(at(now)),
    db.prepare('DELETE FROM oauth_tokens WHERE refresh_expires_at < ?1').bind(at(now)),
    // Never approved, so no code and no token refers to it.
    db.prepare('DELETE FROM oauth_clients WHERE approved_at IS NULL AND created_at < ?1').bind(at(now - UNAPPROVED_CLIENT_MS)),
  ])
}
