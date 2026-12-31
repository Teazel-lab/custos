import { HttpError, json, readLimitedBody } from '../http'
import type { AppEnv } from '../types'
import { ACCESS_PREFIX, accessChanged, BillingError, hashKey, randomHex, requireDb, requirePrimary, sameHash } from './accounts'
import {
  ACCESS_TTL_MS, at, consumeAuthCode, endReplayedCode, findByRefresh, findClient, insertAuthCode, insertClient, insertTokens, REUSE_GRACE_MS, revokeConnections, revokeGrant, revokeToken, rotateTokens,
  type OAuthClient,
} from './authstore'
import { API_ORIGIN, MCP_RESOURCE } from './challenge'
import { isRedirectUri } from './redirect'
import { readFields, signIn } from './routes'
import type { BillingDb } from './store'

/** The one thing an app can be allowed to do: use the MCP tools, so run checks and read the balance of the account. */
const SCOPE = 'mcp:tools'
const GRANT_TYPES = ['authorization_code', 'refresh_token']
const MAX_REDIRECT_URIS = 10
/** All of them together. Anybody can register, so this bounds what one registration stores. */
const MAX_REDIRECT_URIS_LENGTH = 4_096
const MAX_CLIENT_NAME = 100
const MAX_STATE = 4_096
const MAX_SCOPE = 1_024

const CLIENT_ID = /^custos_client_[0-9a-f]{32}$/
const CODE = /^custos_oac_[0-9a-f]{64}$/
const REFRESH = /^custos_ort_[0-9a-f]{64}$/
const ANY_TOKEN = /^custos_o[ar]t_[0-9a-f]{64}$/
const CHALLENGE = /^[A-Za-z0-9_-]{43,128}$/
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/

/** RFC 9728. For `/.well-known/oauth-protected-resource`, with and without `/mcp`. */
export const PROTECTED_RESOURCE = {
  resource: MCP_RESOURCE,
  authorization_servers: [API_ORIGIN],
  bearer_methods_supported: ['header'],
  scopes_supported: [SCOPE],
}

/** RFC 8414. The user approves on the website, and everything else is here. */
export const AUTHORIZATION_SERVER = {
  issuer: API_ORIGIN,
  authorization_endpoint: 'https://custosprotocol.com/connect',
  token_endpoint: `${API_ORIGIN}/oauth/token`,
  registration_endpoint: `${API_ORIGIN}/oauth/register`,
  revocation_endpoint: `${API_ORIGIN}/oauth/revoke`,
  response_types_supported: ['code'],
  grant_types_supported: GRANT_TYPES,
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  scopes_supported: [SCOPE],
}

/** An error as RFC 6749 and RFC 7591 write it, for OAuth clients. The routes for the website use the format of the rest of the API. */
function oauthError(error: string, description: string, status = 400): BillingError {
  return new BillingError(status, error, description, { error, error_description: description })
}

const badGrant = () => oauthError('invalid_grant', 'The code or refresh token is wrong, has expired, was used before, or belongs to another client.')

/** Null for no resource. The only one there is, with or without a slash at the end, is stored in one form. */
function resourceOf(value: unknown): string | null {
  if (value === undefined || value === '') return null
  if (value === MCP_RESOURCE || value === `${MCP_RESOURCE}/`) return MCP_RESOURCE
  throw oauthError('invalid_target', `resource must be ${MCP_RESOURCE}.`)
}

// ---------------------------------------------------------------- clients

/** POST /oauth/register. Unknown fields are ignored, as RFC 7591 asks, and the answer says what was registered. */
export async function register(request: Request, env: AppEnv): Promise<Response> {
  let body: Record<string, unknown>
  try {
    body = JSON.parse(await readLimitedBody(request)) as Record<string, unknown>
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not an object')
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw oauthError('invalid_client_metadata', 'Body must be a JSON object.')
  }
  const name = typeof body.client_name === 'string' ? body.client_name.trim() : ''
  // No control or invisible characters: the name is shown to the user who decides.
  if (name === '' || name.length > MAX_CLIENT_NAME || /\p{C}/u.test(name)) {
    throw oauthError('invalid_client_metadata', `client_name must be 1 to ${MAX_CLIENT_NAME} visible characters.`)
  }
  const uris = body.redirect_uris
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS || !uris.every(isRedirectUri)) {
    throw oauthError(
      'invalid_redirect_uri',
      `redirect_uris must be 1 to ${MAX_REDIRECT_URIS} URLs with https, or with http on localhost, 127.0.0.1 or [::1], without a wildcard, a fragment, a user name or a password.`,
    )
  }
  if (uris.join('').length > MAX_REDIRECT_URIS_LENGTH) {
    throw oauthError('invalid_redirect_uri', `redirect_uris must have at most ${MAX_REDIRECT_URIS_LENGTH} characters together.`)
  }
  const id = `custos_client_${randomHex(16)}`
  const now = Date.now()
  await insertClient(requireDb(env, request), { id, name, redirectUris: uris }, now)
  return json({
    client_id: id,
    client_id_issued_at: Math.floor(now / 1_000),
    client_name: name,
    redirect_uris: uris,
    token_endpoint_auth_method: 'none',
    grant_types: GRANT_TYPES,
    response_types: ['code'],
  }, 201)
}

async function requireClient(db: BillingDb, id: unknown): Promise<OAuthClient & { uris: string[] }> {
  const client = typeof id === 'string' && CLIENT_ID.test(id) ? await findClient(db, id) : null
  if (!client) throw new BillingError(404, 'unknown_client', 'This app is not registered with Custos. Start again from the app.')
  return { ...client, uris: JSON.parse(client.redirect_uris) as string[] }
}

/** GET /oauth/client, for the page that asks the user. */
export async function clientView(request: Request, env: AppEnv, id: string | null): Promise<Record<string, unknown>> {
  const client = await requireClient(requireDb(env, request), id)
  return { client_id: client.client_id, client_name: client.client_name, redirect_uris: client.uris }
}

// ---------------------------------------------------------------- authorization

/**
 * POST /oauth/approve, sent by the /connect page after the user pressed Approve. Only the owner of the account can
 * approve: the primary key, or a sign in with email. An extra key cannot, because the connection would outlive the key
 * when that is revoked, and an app cannot either, because it would connect further apps.
 */
export async function approve(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  const account = requirePrimary(caller)
  const body = await readFields(request, ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'])
  const client = await requireClient(caller.db, body.client_id)
  const redirectUri = body.redirect_uri
  if (!isRedirectUri(redirectUri) || !client.uris.includes(redirectUri)) throw new HttpError(400, 'redirect_uri is not registered for this app.')
  if (body.response_type !== 'code') throw new HttpError(400, 'response_type must be code.')
  if (body.code_challenge_method !== 'S256') throw new HttpError(400, 'code_challenge_method must be S256.')
  const challenge = body.code_challenge
  if (typeof challenge !== 'string' || !CHALLENGE.test(challenge)) throw new HttpError(400, 'code_challenge must be 43 to 128 base64url characters.')
  const state = optionalText(body.state, 'state', MAX_STATE)
  // Whatever was asked for, this is what is granted, and the token answer says so.
  optionalText(body.scope, 'scope', MAX_SCOPE)
  let resource: string | null
  try {
    resource = resourceOf(body.resource)
  } catch {
    throw new HttpError(400, `resource must be ${MCP_RESOURCE}.`)
  }
  const code = `custos_oac_${randomHex(32)}`
  const isStored = await insertAuthCode(
    caller.db, { hash: await hashKey(code), clientId: client.client_id, access: account, redirectUri, challenge, scope: SCOPE, resource }, Date.now(),
  )
  if (!isStored) throw accessChanged()
  const url = new URL(redirectUri)
  url.searchParams.set('code', code)
  if (state !== null) url.searchParams.set('state', state)
  return { redirectUrl: url.toString() }
}

function optionalText(value: unknown, name: string, max: number): string | null {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string' || value.length > max) throw new HttpError(400, `${name} must be text of at most ${max} characters.`)
  return value
}

// ---------------------------------------------------------------- tokens

/** The parameters of a token or revocation request: a form, as OAuth asks, or JSON. An empty one counts as missing, and one that is sent twice is refused. */
async function readParams(request: Request): Promise<Record<string, string | undefined>> {
  const text = await readLimitedBody(request)
  const isJson = (request.headers.get('Content-Type') ?? '').toLowerCase().includes('application/json')
  let entries: [string, unknown][]
  try {
    entries = isJson ? Object.entries(JSON.parse(text || '{}') as object) : [...new URLSearchParams(text)]
  } catch {
    throw oauthError('invalid_request', 'The body could not be read.')
  }
  const params = new Map<string, string>()
  for (const [name, value] of entries) {
    if (value === null || value === undefined || value === '') continue
    if (typeof value !== 'string' || params.has(name)) throw oauthError('invalid_request', 'Each parameter must be text and sent once.')
    params.set(name, value)
  }
  return Object.fromEntries(params)
}

/** POST /oauth/token. */
export async function token(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const params = await readParams(request)
  if (params.grant_type === 'authorization_code') return exchangeCode(requireDb(env, request), params)
  if (params.grant_type === 'refresh_token') return refresh(requireDb(env, request), params)
  throw params.grant_type === undefined
    ? oauthError('invalid_request', 'grant_type is required.')
    : oauthError('unsupported_grant_type', 'grant_type must be authorization_code or refresh_token.')
}

async function newTokens() {
  const [access, refreshToken] = [`${ACCESS_PREFIX}${randomHex(32)}`, `custos_ort_${randomHex(32)}`]
  return { access, refreshToken, hashes: { access: await hashKey(access), refresh: await hashKey(refreshToken) } }
}

const tokenView = (tokens: { access: string; refreshToken: string }, scope: string): Record<string, unknown> =>
  ({ access_token: tokens.access, token_type: 'Bearer', expires_in: ACCESS_TTL_MS / 1_000, refresh_token: tokens.refreshToken, scope })

async function exchangeCode(db: BillingDb, params: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const { code, client_id: clientId, redirect_uri: redirectUri, code_verifier: verifier } = params
  if (!code || !clientId || !redirectUri || !verifier) throw oauthError('invalid_request', 'code, client_id, redirect_uri and code_verifier are required.')
  if (!VERIFIER.test(verifier)) throw oauthError('invalid_request', 'code_verifier must be 43 to 128 unreserved characters.')
  const resource = resourceOf(params.resource)
  if (!CODE.test(code)) throw badGrant()
  const now = Date.now()
  const hash = await hashKey(code)
  // Used up before anything is compared, so a stolen code cannot be tried with one verifier after the other.
  const row = await consumeAuthCode(db, hash, now)
  if (!row) {
    // A code that comes back may have been stolen, and either of the two could be the thief. OAuth 2.1, section 4.1.3.
    await endReplayedCode(db, hash, now)
    throw badGrant()
  }
  const valid = row.expires_at > at(now) && row.client_id === clientId && row.redirect_uri === redirectUri && row.code_challenge_method === 'S256' &&
    sameHash(await challengeOf(verifier), row.code_challenge)
  if (!valid) throw badGrant()
  if (row.resource !== null && resource !== null && row.resource !== resource) throw oauthError('invalid_target', 'resource is not the one that was approved.')
  const tokens = await newTokens()
  if (!(await insertTokens(db, tokens.hashes, hash, now))) throw badGrant()
  return tokenView(tokens, row.scope)
}

/** BASE64URL(SHA256(verifier)) without padding, RFC 7636. */
async function challengeOf(verifier: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)))
  return btoa(String.fromCharCode(...digest)).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

async function refresh(db: BillingDb, params: Record<string, string | undefined>): Promise<Record<string, unknown>> {
  const { refresh_token: old, client_id: clientId } = params
  if (!old || !clientId) throw oauthError('invalid_request', 'refresh_token and client_id are required.')
  // There is one resource, so a request for it cannot ask for more than was approved.
  resourceOf(params.resource)
  if (!REFRESH.test(old)) throw badGrant()
  const now = Date.now()
  const hash = await hashKey(old)
  const tokens = await newTokens()
  const next = await rotateTokens(db, hash, clientId, tokens.hashes, now)
  if (next) return tokenView(tokens, next.scope)
  // A token that was replaced a while ago comes back only when somebody else has it too. OAuth 2.1, section 4.3.1.
  const row = await findByRefresh(db, hash)
  if (row?.revoked_at && row.revoked_at < at(now - REUSE_GRACE_MS)) await revokeGrant(db, row.grant_id, now)
  throw badGrant()
}

/** POST /oauth/revoke. RFC 7009: the same 200 for a token that is unknown, or over already. */
export async function revoke(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const { token: value } = await readParams(request).catch((err: unknown) => {
    if (err instanceof BillingError) return { token: undefined }
    throw err
  })
  if (value && ANY_TOKEN.test(value)) await revokeToken(requireDb(env, request), await hashKey(value), Date.now())
  return {}
}

/** DELETE /v1/account/connections. The owner ends every connected app at once, for example one that was approved by mistake. */
export async function disconnectApps(request: Request, env: AppEnv): Promise<Record<string, unknown>> {
  const caller = await signIn(request, env)
  return { disconnected: await revokeConnections(caller.db, requirePrimary(caller).id, Date.now()) }
}
