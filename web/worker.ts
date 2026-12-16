/**
 * custos-web Worker. Static files in ./dist are served by the assets layer before this script runs
 * (run_worker_first is off and not_found_handling is "none"), so this only sees requests that matched no file:
 *
 * - a public page (/docs, /revoke/): its build-time prerendered file (dist/_prerender/<page>.html, the SPA shell
 *   with that page's head and <noscript> content), 200, with no redirect for the trailing slash;
 * - a per-address route (/wallet/0x…, /agent/0x…?chain=56): the generic SPA shell (index.html), 200;
 * - any other path that looks like a page: the SPA shell with status 404 (the client renders "Page not found"
 *   and a robots noindex meta), plus X-Robots-Tag: noindex;
 * - a path that looks like a file (/assets/missing.js, /x.png): a plain-text 404, never the HTML shell;
 * - a method other than GET or HEAD on any of the above: 405 with Allow: GET, HEAD.
 *
 * Both are fetched from the ASSETS binding, so the _headers rules (CSP and friends) come with them. The prerendered
 * file is fetched by its extensionless path (/_prerender/docs), which html_handling "auto-trailing-slash" serves with
 * 200; if that answer is anything but 200 or 304 (a missing file, a redirect), the generic shell is served instead.
 */
import { classifyPath, prerenderAssetPath } from './src/routes'

export interface AssetsBinding {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface Env {
  ASSETS: AssetsBinding
}

export type Decision =
  | { action: 'shell'; status: 200 | 404; asset: string }
  | { action: 'file-not-found' }
  | { action: 'method-not-allowed' }

const FILE_LIKE = /\.[a-z0-9]{1,8}$/i

/** What to do with a request that matched no static file. Pure, for tests. */
export function decide(method: string, pathname: string): Decision {
  if (method !== 'GET' && method !== 'HEAD') return { action: 'method-not-allowed' }
  const route = classifyPath(pathname)
  if (route.kind === 'page') return { action: 'shell', status: 200, asset: prerenderAssetPath(route.path) }
  if (route.kind !== 'missing') return { action: 'shell', status: 200, asset: '/' }
  if (pathname.startsWith('/assets/') || FILE_LIKE.test(pathname)) return { action: 'file-not-found' }
  return { action: 'shell', status: 404, asset: '/' }
}

const CONDITIONAL = ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range']

async function shell(request: Request, env: Env, status: 200 | 404, asset: string): Promise<Response> {
  const headers = new Headers(request.headers)
  // A 404 must carry the body, not a 304 for the shell's ETag.
  if (status === 404) for (const name of CONDITIONAL) headers.delete(name)
  const fetchAsset = (path: string) =>
    env.ASSETS.fetch(new Request(new URL(path, request.url), { method: request.method, headers, redirect: 'manual' }))
  let res = await fetchAsset(asset)
  if (asset !== '/' && res.status !== 200 && res.status !== 304) res = await fetchAsset('/')
  if (status === 200 || !res.ok) return res
  const out = new Response(request.method === 'HEAD' ? null : res.body, { status: 404, statusText: 'Not Found', headers: res.headers })
  out.headers.delete('ETag')
  out.headers.set('X-Robots-Tag', 'noindex')
  out.headers.set('Cache-Control', 'no-cache')
  return out
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    const decision = decide(request.method, url.pathname)
    switch (decision.action) {
      case 'shell':
        return shell(request, env, decision.status, decision.asset)
      case 'method-not-allowed':
        return new Response('Method Not Allowed\n', {
          status: 405,
          headers: { Allow: 'GET, HEAD', 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff' },
        })
      default:
        return new Response(request.method === 'HEAD' ? null : 'Not Found\n', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Content-Type-Options': 'nosniff', 'X-Robots-Tag': 'noindex' },
        })
    }
  },
}
