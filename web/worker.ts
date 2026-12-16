/**
 * custos-web Worker. Static files in ./dist are served by the assets layer before this script runs
 * (run_worker_first is off and not_found_handling is "none"), so this only sees requests that matched no file:
 *
 * - a known client route (/docs, /revoke/, /wallet/0x…, /agent/0x…?chain=56): the SPA shell, 200;
 * - any other path that looks like a page: the SPA shell with status 404 (the client renders "Page not found"
 *   and a robots noindex meta), plus X-Robots-Tag: noindex;
 * - a path that looks like a file (/assets/missing.js, /x.png): a plain-text 404, never the HTML shell;
 * - a method other than GET or HEAD on any of the above: 405 with Allow: GET, HEAD.
 *
 * The shell is fetched from the ASSETS binding, so the _headers rules (CSP and friends) for "/" come with it.
 */
import { classifyPath } from './src/routes'

export interface AssetsBinding {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>
}

export interface Env {
  ASSETS: AssetsBinding
}

export type Decision =
  | { action: 'shell'; status: 200 | 404 }
  | { action: 'file-not-found' }
  | { action: 'method-not-allowed' }

const FILE_LIKE = /\.[a-z0-9]{1,8}$/i

/** What to do with a request that matched no static file. Pure, for tests. */
export function decide(method: string, pathname: string): Decision {
  if (method !== 'GET' && method !== 'HEAD') return { action: 'method-not-allowed' }
  const route = classifyPath(pathname)
  if (route.kind !== 'missing') return { action: 'shell', status: 200 }
  if (pathname.startsWith('/assets/') || FILE_LIKE.test(pathname)) return { action: 'file-not-found' }
  return { action: 'shell', status: 404 }
}

const CONDITIONAL = ['if-none-match', 'if-modified-since', 'if-match', 'if-unmodified-since', 'if-range', 'range']

async function shell(request: Request, env: Env, status: 200 | 404): Promise<Response> {
  const headers = new Headers(request.headers)
  // A 404 must carry the body, not a 304 for the shell's ETag.
  if (status === 404) for (const name of CONDITIONAL) headers.delete(name)
  const res = await env.ASSETS.fetch(new Request(new URL('/', request.url), { method: request.method, headers }))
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
        return shell(request, env, decision.status)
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
