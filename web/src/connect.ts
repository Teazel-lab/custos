import { isRedirectUri } from '../../api/src/billing/redirect'
import { ask, text } from './billing'

/**
 * The OAuth request behind /connect: an MCP client sends the user here to approve it. No DOM here. Nothing in the link
 * is trusted until the API has confirmed the app, and nobody is sent to an address the app did not register.
 */

export const CONNECT_INTRO = 'An app wants to use your Custos account. Check who is asking, sign in, then approve or cancel.'
export const CONNECT_EMPTY = 'This page opens by itself when you connect Custos to an app that supports MCP, such as Claude or ChatGPT. Add the URL below as a custom connector in the app, and the app sends you here to sign in and approve it.'
export const CONNECT_ALLOWS = [
  'Run pre sign safety checks. Each one returns safe, warn, or danger, and uses a check of your account.',
  'Read your account usage: the checks you have left, your plan and your prepaid balance.',
] as const
export const CONNECT_NEVER = [
  'Your wallet private keys or seed phrase. Custos never has them and never asks for them.',
  'Signing or sending transactions. You confirm those in your own wallet.',
  'Paying, changing your plan, or seeing and managing your API keys.',
] as const
export const CONNECT_ENDS = 'The connection ends when you disconnect Custos in the app, when you disconnect all apps or sign out everywhere on the Billing page, or after 30 days without use.'
export const CONNECT_MEMORY = 'This page keeps your sign in or API key in memory only. The app never gets it: it gets its own access, which ends without changing your key.'

export interface ConnectRequest {
  clientId: string
  redirectUri: string
  codeChallenge: string
  state: string | null
  scope: string | null
  resource: string | null
}

const bad = (what: string) => new Error(`This link is not complete or not valid: ${what} Go back to the app and start again.`)

/** The request in the query of the page. Null when the page was opened without one. Throws a readable message. */
export function parseRequest(search: string): ConnectRequest | null {
  const params = new URLSearchParams(search)
  const names = ['client_id', 'redirect_uri', 'response_type', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'] as const
  if (!names.some((name) => params.has(name))) return null
  for (const name of names) if (params.getAll(name).length > 1) throw bad(`${name} is there twice.`)
  const clientId = params.get('client_id') ?? ''
  const redirectUri = params.get('redirect_uri') ?? ''
  const codeChallenge = params.get('code_challenge') ?? ''
  if (!/^custos_client_[0-9a-f]{32}$/.test(clientId)) throw bad('the app id is missing or wrong.')
  if (!isRedirectUri(redirectUri)) throw bad('the return address is missing or not allowed.')
  if (params.get('response_type') !== 'code') throw bad('response_type must be code.')
  if (params.get('code_challenge_method') !== 'S256') throw bad('code_challenge_method must be S256.')
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge)) throw bad('code_challenge is missing or wrong.')
  return { clientId, redirectUri, codeChallenge, state: params.get('state'), scope: params.get('scope'), resource: params.get('resource') }
}

/** An app whose return address is confirmed. Only this makes a redirect possible, so there is none without it. */
export interface ConfirmedApp { name: string; request: ConnectRequest }

export async function confirmApp(request: ConnectRequest): Promise<ConfirmedApp> {
  const body = await ask('GET', `/oauth/client?client_id=${encodeURIComponent(request.clientId)}`)
  const name = text(body.client_name)
  const uris = body.redirect_uris
  if (body.client_id !== request.clientId || !name || !Array.isArray(uris)) throw new Error('The Custos API gave an answer this page does not understand. Reload the page and try again.')
  if (!uris.includes(request.redirectUri)) {
    throw new Error('The return address in this link is not one that the app registered with Custos. The link may be a trap, so this page does not go there. Close it, and start again from the app.')
  }
  return { name, request }
}

/** Where the user goes back to, in words. */
export function destination({ request }: ConfirmedApp): string {
  const { protocol, origin } = new URL(request.redirectUri)
  return protocol === 'http:' ? `${origin}, an app on this computer` : origin
}

/** Asks the API for a code. The answer must lead to the address that was confirmed. */
export async function approveApp({ request }: ConfirmedApp, credential: string): Promise<string> {
  const body = await ask('POST', '/oauth/approve', {
    key: credential,
    body: {
      client_id: request.clientId,
      redirect_uri: request.redirectUri,
      response_type: 'code',
      code_challenge: request.codeChallenge,
      code_challenge_method: 'S256',
      ...(request.state === null ? {} : { state: request.state }),
      ...(request.scope === null ? {} : { scope: request.scope }),
      ...(request.resource === null ? {} : { resource: request.resource }),
    },
  })
  const [expected, url] = [new URL(request.redirectUri), new URL(text(body.redirectUrl) ?? 'about:blank')]
  if (url.origin !== expected.origin || url.pathname !== expected.pathname || !url.searchParams.get('code')) {
    throw new Error('The Custos API named another return address than the app, so this page does not go there. Try again.')
  }
  return url.toString()
}

/** Back to the app with a no (RFC 6749, section 4.1.2.1). */
export function cancelUrl({ request }: ConfirmedApp): string {
  const url = new URL(request.redirectUri)
  url.searchParams.set('error', 'access_denied')
  if (request.state) url.searchParams.set('state', request.state)
  return url.toString()
}
