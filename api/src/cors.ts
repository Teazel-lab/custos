const SITE_ORIGINS = new Set(['https://custosprotocol.com', 'https://www.custosprotocol.com'])

/** Chat clients that add the hosted connector by URL. */
export function mcpOrigin(origin: string): boolean {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'https:') return false
  const host = url.hostname.toLowerCase()
  return host === 'chatgpt.com' || host.endsWith('.chatgpt.com') || host === 'claude.ai' || host.endsWith('.claude.ai')
}

/**
 * The part of OAuth that an MCP client calls itself. A chat client in a browser may do it from its own page, so these
 * take the same origins as /mcp. /oauth/client, /oauth/approve and /v1/auth/* are for the pages of Custos only.
 */
function clientOauth(pathname: string): boolean {
  return pathname.startsWith('/.well-known/oauth-') || pathname === '/oauth/register' || pathname === '/oauth/token' || pathname === '/oauth/revoke'
}

/** Production origins always. Local origins only when `allowDev` is set (`ALLOW_DEV_ORIGINS=1`). */
export function originAllowed(origin: string, allowDev = false, mcp = false): boolean {
  if (SITE_ORIGINS.has(origin)) return true
  if (mcp && mcpOrigin(origin)) return true
  if (!allowDev) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  if (url.protocol !== 'http:') return false
  // Node keeps the brackets on an IPv6 hostname. The WHATWG form is `::1`.
  const host = url.hostname.replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '127.0.0.1' || host === '::1'
}

export function withCors(request: Request, response: Response, allowDev = false, mcp = false): Response {
  const headers = new Headers(response.headers)
  headers.set('Access-Control-Allow-Methods', mcp ? 'GET, POST, DELETE, OPTIONS' : 'GET, POST, PUT, DELETE, OPTIONS')
  headers.set(
    'Access-Control-Allow-Headers',
    mcp
      ? 'Content-Type, Authorization, Accept, MCP-Protocol-Version, Mcp-Session-Id, Last-Event-ID, X-Custos-Client'
      : 'Content-Type, Authorization, X-Custos-Client, X-Custos-Agent-Auth, PAYMENT-SIGNATURE, X-PAYMENT, MCP-Protocol-Version',
  )
  // Without this a browser hides the x402 terms of a 402 and the receipt of a payment from the billing page, and from an
  // MCP client the header of a 401 that says where to sign in.
  headers.set('Access-Control-Expose-Headers', mcp ? 'WWW-Authenticate' : 'PAYMENT-REQUIRED, PAYMENT-RESPONSE, X-PAYMENT-RESPONSE, WWW-Authenticate')
  headers.set('Access-Control-Max-Age', '86400')
  headers.set('Vary', 'Origin')
  headers.set('Link', '<https://custosprotocol.com/terms>; rel="terms-of-service"')
  const origin = request.headers.get('Origin')
  if (origin && originAllowed(origin, allowDev, mcp || clientOauth(new URL(request.url).pathname))) headers.set('Access-Control-Allow-Origin', origin)
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers })
}
