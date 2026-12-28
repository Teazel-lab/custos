import type { Account, BillingDb, BillingStatement } from './store'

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

/** Stores a code and retires the older ones of the address. False when the address was sent too many. One transaction, so requests that race cannot pass the caps. */
export async function insertOtp(db: BillingDb, code: { id: string; email: string; hash: string }, now: number): Promise<boolean> {
  const [added] = await db.batch([
    db.prepare(
      `INSERT INTO email_otp_codes (id, email, code_hash, expires_at, created_at) SELECT ?1, ?2, ?3, ?4, ?5
       WHERE (SELECT COUNT(*) FROM email_otp_codes WHERE email = ?2 AND created_at > ?6) < ${OTP_PER_WINDOW}
         AND (SELECT COUNT(*) FROM email_otp_codes WHERE email = ?2 AND created_at > ?7) < ${OTP_PER_DAY}
       RETURNING id`,
    ).bind(code.id, code.email, code.hash, at(now + OTP_TTL_MS), at(now), at(now - OTP_WINDOW_MS), at(now - DAY)),
    db.prepare(
      `UPDATE email_otp_codes SET used_at = ?3 WHERE email = ?2 AND id <> ?1 AND used_at IS NULL
         AND EXISTS (SELECT 1 FROM email_otp_codes WHERE id = ?1)`,
    ).bind(code.id, code.email, at(now)),
  ])
  return added?.results.length === 1
}

/** Takes one try at the latest open code of an address, before anything is compared. Null when there is none, or no try is left. */
export function takeOtpAttempt(db: BillingDb, email: string, now: number): Promise<OtpCode | null> {
  return one<OtpCode>(db.prepare(
    `UPDATE email_otp_codes SET attempts = attempts + 1
     WHERE id = (SELECT id FROM email_otp_codes WHERE email = ?1 AND used_at IS NULL AND expires_at > ?2 ORDER BY created_at DESC, id DESC LIMIT 1)
       AND used_at IS NULL AND attempts < ${OTP_MAX_ATTEMPTS} RETURNING id, email, code_hash, attempts`,
  ).bind(email, at(now)))
}

/** Uses a code up. True for one caller only. `attempts` already counts this try, so the last allowed one is equal to the limit. */
export async function consumeOtp(db: BillingDb, id: string, now: number): Promise<boolean> {
  return await one(db.prepare(
    `UPDATE email_otp_codes SET used_at = ?2 WHERE id = ?1 AND used_at IS NULL AND attempts <= ${OTP_MAX_ATTEMPTS} RETURNING id`,
  ).bind(id, at(now))) !== null
}

export async function findEmailAccount(db: BillingDb, email: string): Promise<string | null> {
  return (await one<{ account_id: string }>(db.prepare('SELECT account_id FROM account_emails WHERE email = ?1').bind(email)))?.account_id ?? null
}

/** Links an address to an account unless it has one already. Returns the account it belongs to afterwards. */
export async function linkEmail(db: BillingDb, email: string, accountId: string, now: number): Promise<string> {
  await db.prepare('INSERT INTO account_emails (email, account_id, verified_at, created_at) VALUES (?1, ?2, ?3, ?3) ON CONFLICT (email) DO NOTHING')
    .bind(email, accountId, at(now)).run()
  const owner = await findEmailAccount(db, email)
  if (owner === null) throw new Error('email link is missing')
  return owner
}

// ---------------------------------------------------------------- sessions

export async function insertSession(db: BillingDb, session: { hash: string; accountId: string; email: string }, now: number): Promise<string> {
  const expiresAt = at(now + SESSION_TTL_MS)
  await db.prepare('INSERT INTO web_sessions (token_hash, account_id, email, expires_at, created_at) VALUES (?1, ?2, ?3, ?4, ?5)')
    .bind(session.hash, session.accountId, session.email, expiresAt, at(now)).run()
  return expiresAt
}

export function findSessionAccount(db: BillingDb, hash: string, now: number): Promise<Account | null> {
  return one<Account>(db.prepare(
    `SELECT a.* FROM accounts AS a JOIN web_sessions AS s ON s.account_id = a.id
     WHERE s.token_hash = ?1 AND s.revoked_at IS NULL AND s.expires_at > ?2`,
  ).bind(hash, at(now)))
}

export async function revokeSession(db: BillingDb, hash: string, now: number): Promise<void> {
  await db.prepare('UPDATE web_sessions SET revoked_at = ?2 WHERE token_hash = ?1 AND revoked_at IS NULL').bind(hash, at(now)).run()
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

/** Stores a code, and marks the client as approved, which keeps it registered. */
export async function insertAuthCode(
  db: BillingDb, code: { hash: string; clientId: string; accountId: string; redirectUri: string; challenge: string; scope: string; resource: string | null }, now: number,
): Promise<void> {
  await db.batch([
    db.prepare(
      `INSERT INTO oauth_auth_codes (code_hash, client_id, account_id, redirect_uri, code_challenge, code_challenge_method, scope, resource, expires_at, created_at)
       VALUES (?1, ?2, ?3, ?4, ?5, 'S256', ?6, ?7, ?8, ?9)`,
    ).bind(code.hash, code.clientId, code.accountId, code.redirectUri, code.challenge, code.scope, code.resource, at(now + AUTH_CODE_TTL_MS), at(now)),
    db.prepare('UPDATE oauth_clients SET approved_at = ?2 WHERE client_id = ?1 AND approved_at IS NULL').bind(code.clientId, at(now)),
  ])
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

/** Ends every connection of an account, and the codes that could still begin one. Returns how many connections were live. */
export async function revokeConnections(db: BillingDb, accountId: string, now: number): Promise<number> {
  const [, ended] = await db.batch<{ refresh_expires_at: string }>([
    db.prepare('DELETE FROM oauth_auth_codes WHERE account_id = ?1').bind(accountId),
    db.prepare('UPDATE oauth_tokens SET revoked_at = ?2 WHERE account_id = ?1 AND revoked_at IS NULL RETURNING refresh_expires_at').bind(accountId, at(now)),
  ])
  return (ended?.results ?? []).filter((row) => row.refresh_expires_at > at(now)).length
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
