/**
 * custos-web Worker. Static files in ./dist are served by the assets layer before this script runs
 * (not_found_handling is "none"), so this only sees requests that matched no file, plus every request under
 * /_prerender/ (run_worker_first), which it never serves directly:
 *
 * - a public page (/docs, /revoke/): its build-time prerendered file (dist/_prerender/<page>.html, the SPA shell
 *   with that page's head and <noscript> content), 200, with no redirect for the trailing slash;
 * - a per-address route (/wallet/0x…, /agent/0x…?chain=56): dist/_prerender/app.html (neutral <noscript>) with the
 *   title, description, canonical and Open Graph / Twitter text of that address (metaForPath), 200;
 * - any other path that looks like a page, including /_prerender/…: dist/_prerender/404.html ("Page not found"
 *   noscript, no canonical, robots noindex meta) with status 404, plus X-Robots-Tag: noindex;
 * - a path that looks like a file (/assets/missing.js, /x.png): a plain-text 404, never the HTML shell;
 * - a method other than GET or HEAD on any of the above: 405 with Allow: GET, HEAD.
 *
 * HTML is fetched from the ASSETS binding (which never routes back to this Worker), so the _headers rules (CSP and
 * friends) come with it; the plain-text 404 and 405 are built here and carry SECURITY_HEADERS, the same values. A
 * prerendered file is fetched by its extensionless path (/_prerender/docs), which html_handling
 * "auto-trailing-slash" serves with 200; if that answer is anything but 200 or 304 (a missing file, a redirect),
 * index.html is served instead.
 */
import { rewriteHead } from './src/headhtml'
import { APP_SHELL_ASSET, classifyPath, metaForPath, NOT_FOUND_ASSET, PRERENDER_DIR, prerenderAssetPath } from './src/routes'

export interface AssetsBinding {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface Env {
  ASSETS: AssetsBinding
}

export type Decision =
  | { action: 'shell'; status: 200 | 404; asset: string; rewriteHead?: true }
  | { action: 'file-not-found' }
  | { action: 'method-not-allowed' }

const FILE_LIKE = /\.[a-z0-9]{1,8}$/i

/** Mirrors public/_headers (test/seo.test.ts checks that they match), for responses built in this Worker. */
export const SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' https://static.cloudflareinsights.com; style-src 'self'; font-src 'self'; connect-src 'self' https://api.custosprotocol.com https://bsc-dataseed.bnbchain.org https://bsc-testnet.publicnode.com https://mainnet.base.org https://api.trongrid.io https://horizon.stellar.org https://cloudflareinsights.com; img-src 'self' data: https://api.custosprotocol.com; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
}

/** What to do with a request that reached the Worker. Pure, for tests. */
export function decide(method: string, pathname: string): Decision {
  if (method !== 'GET' && method !== 'HEAD') return { action: 'method-not-allowed' }
  // Prerendered files are only served under their route, never at their own URL.
  const internal = pathname === `/${PRERENDER_DIR}` || pathname.startsWith(`/${PRERENDER_DIR}/`)
  const route = internal ? ({ kind: 'missing' } as const) : classifyPath(pathname)
  if (route.kind === 'page') return { action: 'shell', status: 200, asset: prerenderAssetPath(route.path) }
  if (route.kind !== 'missing') return { action: 'shell', status: 200, asset: APP_SHELL_ASSET, rewriteHead: true }
  if (pathname.startsWith('/assets/') || FILE_LIKE.test(pathname)) return { action: 'file-not-found' }
  return { action: 'shell', status: 404, asset: NOT_FOUND_ASSET }
}

const CONDITIONAL = ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range']

function withHead(html: string, pathname: string): string {
  try {
    return rewriteHead(html, metaForPath(pathname))
  } catch {
    return html
  }
}

async function shell(request: Request, env: Env, decision: Extract<Decision, { action: 'shell' }>): Promise<Response> {
  const { status, asset } = decision
  const headers = new Headers(request.headers)
  // A 404 must carry the body, not a 304 for the shell's ETag; a rewritten page differs from the file's ETag.
  const fresh = status === 404 || decision.rewriteHead === true
  if (fresh) for (const name of CONDITIONAL) headers.delete(name)
  const fetchAsset = (path: string) =>
    env.ASSETS.fetch(new Request(new URL(path, request.url), { method: request.method, headers, redirect: 'manual' }))
  let res = await fetchAsset(asset)
  if (asset !== '/' && res.status !== 200 && res.status !== 304) res = await fetchAsset('/')
  if (!fresh || !res.ok) return res
  let body: BodyInit | null = null
  if (request.method !== 'HEAD') body = decision.rewriteHead ? withHead(await res.text(), new URL(request.url).pathname) : res.body
  const out = new Response(body, { status, statusText: status === 404 ? 'Not Found' : 'OK', headers: res.headers })
  out.headers.delete('ETag')
  out.headers.delete('Content-Length')
  if (status === 404) {
    out.headers.set('X-Robots-Tag', 'noindex')
    out.headers.set('Cache-Control', 'no-cache')
  }
  return out
}

function plain(status: 404 | 405, body: string, method: string, extra: Record<string, string>): Response {
  return new Response(method === 'HEAD' ? null : body, {
    status,
    headers: { ...SECURITY_HEADERS, 'Content-Type': 'text/plain; charset=utf-8', ...extra },
  })
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const decision = decide(request.method, url.pathname)
    switch (decision.action) {
      case 'shell':
        return shell(request, env, decision)
      case 'method-not-allowed':
        return plain(405, 'Method Not Allowed\n', request.method, { Allow: 'GET, HEAD' })
      default:
        return plain(404, 'Not Found\n', request.method, { 'X-Robots-Tag': 'noindex' })
    }
  },
}
