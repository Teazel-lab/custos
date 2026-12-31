import { HttpError, json } from '../http'
import type { AppEnv } from '../types'
import { purgeExpired } from './authstore'
import { billingEnabled } from './config'
import { logout, startEmail, verifyEmail } from './email'
import { approve, AUTHORIZATION_SERVER, clientView, disconnectApps, PROTECTED_RESOURCE, register, revoke, token } from './oauth'
import { changeEmail, logoutEverywhere, readEmails, recover, removeEmail, rotatePrimaryKey, sendOwnerCode } from './owner'
import { guarded, noStore, readFields } from './routes'

/** The Cron Trigger fires every 5 minutes. Only the first run of an hour cleans up. */
const HOUR = 3_600_000
const CRON_MS = 300_000

/**
 * Sign in with email and the OAuth 2.1 server of hosted MCP. Null when billing is off, like billingRoute: without
 * accounts there is nothing to sign in to, and hosted MCP then needs no credential, so it must not advertise one.
 *
 * What a person does shares ACCOUNT_LIMIT. What an MCP client calls does not: chat clients call from a few shared
 * addresses, so those routes have the larger limits. Their secrets have 256 random bits, so a limit does not protect them.
 */
export async function authRoute(request: Request, env: AppEnv, url: URL): Promise<Response | null> {
  if (!billingEnabled(env)) return null
  const person = env.ACCOUNT_LIMIT ?? env.CHECK_LIMIT
  const read = env.STATS_LIMIT ?? env.CHECK_LIMIT
  const client = env.MCP_LIMIT ?? env.CHECK_LIMIT
  switch (`${request.method} ${url.pathname}`) {
    case 'GET /.well-known/oauth-protected-resource':
    case 'GET /.well-known/oauth-protected-resource/mcp':
      return metadata(PROTECTED_RESOURCE)
    case 'GET /.well-known/oauth-authorization-server':
      return metadata(AUTHORIZATION_SERVER)
    case 'POST /v1/auth/email/start':
      return unstored(request, person, async () => json(await startEmail(request, env, await readFields(request, ['email']))))
    case 'POST /v1/auth/email/verify':
      return unstored(request, person, async () => json(await verifyEmail(request, env, await readFields(request, ['email', 'code', 'existingApiKey']))))
    case 'POST /v1/auth/logout':
      return unstored(request, read, async () => json(await logout(request, env)))
    case 'GET /v1/account/emails':
      return unstored(request, read, async () => json(await readEmails(request, env)))
    case 'POST /v1/account/code':
      return unstored(request, person, async () => json(await sendOwnerCode(request, env)))
    case 'POST /v1/account/emails/change':
      return unstored(request, person, async () => json(await changeEmail(request, env)))
    case 'POST /v1/account/emails/remove':
      return unstored(request, person, async () => json(await removeEmail(request, env)))
    // The larger limit for the next three, as for revoking a key: it is what an owner does in a hurry. A code has its own limit of tries.
    case 'POST /v1/account/keys/primary/rotate':
      return unstored(request, read, async () => json(await rotatePrimaryKey(request, env)))
    case 'POST /v1/account/recover':
      return unstored(request, read, async () => json(await recover(request, env)))
    case 'POST /v1/auth/logout/all':
      return unstored(request, read, async () => json(await logoutEverywhere(request, env)))
    case 'DELETE /v1/account/connections':
      return unstored(request, read, async () => json(await disconnectApps(request, env)))
    case 'POST /oauth/register':
      return unstored(request, env.CHECK_LIMIT, () => register(request, env))
    case 'GET /oauth/client':
      return unstored(request, read, async () => json(await clientView(request, env, url.searchParams.get('client_id'))))
    case 'POST /oauth/approve':
      return unstored(request, person, async () => json(await approve(request, env)))
    case 'POST /oauth/token':
      return uncached(await unstored(request, client, async () => json(await token(request, env))))
    case 'POST /oauth/revoke':
      return uncached(await unstored(request, client, async () => json(await revoke(request, env))))
    default:
      return null
  }
}

function metadata(body: object): Response {
  const response = json(body)
  response.headers.set('cache-control', 'public, max-age=3600')
  return response
}

/** `guarded`, with no-store on every answer, also on a bad request, a body that is too large and a rate limit. */
async function unstored(request: Request, limiter: AppEnv['CHECK_LIMIT'], run: () => Promise<Response>): Promise<Response> {
  try {
    return noStore(await guarded(request, limiter, run))
  } catch (err) {
    if (err instanceof HttpError) return noStore(json({ error: err.message }, err.status))
    throw err
  }
}

/** RFC 6749, section 5.1, also for the errors. */
function uncached(response: Response): Response {
  response.headers.set('pragma', 'no-cache')
  return response
}

/** Called by every cron run while billing is on. Works once an hour and never throws. */
export async function authCleanupScheduled(env: AppEnv, scheduledTime: number): Promise<void> {
  if (!env.BILLING_DB || !(scheduledTime % HOUR < CRON_MS)) return
  try {
    await purgeExpired(env.BILLING_DB, scheduledTime)
  } catch {
    console.error(JSON.stringify({ auth: 'cleanup_failed' }))
  }
}
