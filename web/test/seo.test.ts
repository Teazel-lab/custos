import { readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import worker, { decide, SECURITY_HEADERS, type Env } from '../worker'
import { FAQ, faqJsonLd } from '../src/faq'
import { canonicalUrl, classifyPath, metaForPath, normalizePath, PUBLIC_ROUTES, robotsTxt, sitemapXml } from '../src/routes'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ADDR = '0xB35D6f2Dcf3C193a575F77B10b2b75dAc342f516'
const PAGES = ['/', '/activate', '/scanner', '/report', '/dashboard', '/stats', '/policies', '/revoke', '/billing', '/connect', '/docs', '/terms', '/privacy']

describe('route classification', () => {
  it('knows every client route, with and without a trailing slash', () => {
    expect(Object.keys(PUBLIC_ROUTES)).toEqual(PAGES)
    for (const path of PAGES) {
      expect(classifyPath(path).kind).toBe('page')
      expect(classifyPath(`${path}/`).kind).toBe('page')
    }
    expect(normalizePath('/revoke/')).toBe('/revoke')
    expect(normalizePath('/')).toBe('/')
  })

  it('accepts a 0x address under /wallet and /agent, and nothing else there', () => {
    expect(classifyPath(`/wallet/${ADDR}`)).toEqual({ kind: 'wallet', path: `/wallet/${ADDR}`, address: ADDR.toLowerCase() })
    expect(classifyPath(`/agent/${ADDR}/`)).toMatchObject({ kind: 'agent', address: ADDR.toLowerCase() })
    for (const bad of ['/wallet', '/wallet/', '/wallet/0x123', `/wallet/${ADDR}00`, '/agent/alice.ai', `/agent/${ADDR}/x`, '/nope', '/docs/extra', '/index.html/x', '/__proto__', '/constructor']) {
      expect(classifyPath(bad).kind, bad).toBe('missing')
    }
  })
})

describe('worker', () => {
  it('decides 200, 404 and 405 for requests that matched no static file', () => {
    expect(decide('GET', '/revoke/')).toEqual({ action: 'shell', status: 200, asset: '/_prerender/revoke' })
    expect(decide('HEAD', `/agent/${ADDR}`)).toEqual({ action: 'shell', status: 200, asset: '/_prerender/app', rewriteHead: true })
    expect(decide('GET', '/nope')).toEqual({ action: 'shell', status: 404, asset: '/_prerender/404' })
    expect(decide('GET', '/wallet/0x12')).toEqual({ action: 'shell', status: 404, asset: '/_prerender/404' })
    expect(decide('GET', '/assets/missing.js')).toEqual({ action: 'file-not-found' })
    expect(decide('GET', '/missing.png')).toEqual({ action: 'file-not-found' })
    expect(decide('POST', '/docs')).toEqual({ action: 'method-not-allowed' })
  })

  it('never serves a prerendered file at its own URL', () => {
    for (const path of ['/_prerender', '/_prerender/', '/_prerender/docs', '/_prerender/docs/', '/_prerender/404', '/_prerender/app']) {
      expect(decide('GET', path), path).toEqual({ action: 'shell', status: 404, asset: '/_prerender/404' })
    }
    expect(decide('GET', '/_prerender/docs.html')).toEqual({ action: 'file-not-found' })
  })

  it('normalises any number of trailing slashes the same way as the client router', () => {
    const router = readFileSync(join(root, 'src', 'router.ts'), 'utf8')
    expect(router).toContain("import { normalizePath } from './routes'")
    expect(router).not.toMatch(/replace\(\/\\\/\$\//)
    expect(normalizePath('/docs//')).toBe('/docs')
    expect(normalizePath('///')).toBe('/')
    expect(decide('GET', '/docs//')).toEqual({ action: 'shell', status: 200, asset: '/_prerender/docs' })
  })

  it('puts the _headers security headers on its own plain-text responses', async () => {
    const lines = readFileSync(join(root, 'public', '_headers'), 'utf8').split('\n')
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(lines).toContain(`  ${name}: ${value}`)
    const responses = [
      await worker.fetch(new Request('https://custosprotocol.com/assets/missing.js'), env),
      await worker.fetch(new Request('https://custosprotocol.com/docs', { method: 'POST', body: '{}' }), env),
    ]
    for (const res of responses) {
      for (const [name, value] of Object.entries(SECURITY_HEADERS)) expect(res.headers.get(name), name).toBe(value)
    }
  })

  const shellHtml = '<!doctype html><title>Custos</title>'
  const seen: Request[] = []
  const env: Env = {
    ASSETS: {
      async fetch(input) {
        const request = input as Request
        seen.push(request)
        if (new URL(request.url).pathname !== '/') return new Response('', { status: 404 })
        if (request.headers.get('if-none-match') === '"abc"') return new Response(null, { status: 304 })
        return new Response(request.method === 'HEAD' ? null : shellHtml, {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'", ETag: '"abc"' },
        })
      },
    },
  }
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://custosprotocol.com${path}`, init), env)

  it('serves the SPA shell with 200 for a known route, keeping the asset headers', async () => {
    const res = await call('/agent/' + ADDR + '?chain=56')
    expect(res.status).toBe(200)
    expect(await res.text()).toBe(shellHtml)
    expect(res.headers.get('content-security-policy')).toBe("default-src 'self'")
    expect(new URL(seen.at(-1)!.url).pathname).toBe('/')
  })

  it('serves the shell with a real 404 and noindex for an unknown page, even for a conditional request', async () => {
    const res = await call('/nope', { headers: { 'If-None-Match': '"abc"' } })
    expect(res.status).toBe(404)
    expect(res.headers.get('content-type')).toBe('text/html')
    expect(res.headers.get('content-security-policy')).toBe("default-src 'self'")
    expect(res.headers.get('x-robots-tag')).toBe('noindex')
    expect(await res.text()).toBe(shellHtml)
    const head = await call('/nope', { method: 'HEAD' })
    expect(head.status).toBe(404)
    expect(await head.text()).toBe('')
  })

  it('returns plain 404 for a missing file and 405 for other methods', async () => {
    const missing = await call('/assets/missing.js')
    expect(missing.status).toBe(404)
    expect(missing.headers.get('content-type')).toMatch(/^text\/plain/)
    const post = await call('/docs', { method: 'POST', body: '{}' })
    expect(post.status).toBe(405)
    expect(post.headers.get('allow')).toBe('GET, HEAD')
  })

  it('is wired in wrangler.jsonc with assets served first and no SPA fallback', () => {
    const config = readFileSync(join(root, 'wrangler.jsonc'), 'utf8')
    expect(config).toContain('"main": "./worker.ts"')
    expect(config).toContain('"binding": "ASSETS"')
    expect(config).toContain('"not_found_handling": "none"')
    expect(config).toContain('"run_worker_first": ["/_prerender/*"]')
  })
})

describe('robots.txt and sitemap.xml', () => {
  it('ship as static files matching the route table', () => {
    const robots = readFileSync(join(root, 'public', 'robots.txt'), 'utf8')
    const sitemap = readFileSync(join(root, 'public', 'sitemap.xml'), 'utf8')
    expect(robots).toBe(robotsTxt())
    expect(sitemap).toBe(sitemapXml())
  })

  it('reference the sitemap and list only the public pages, by canonical URL', () => {
    expect(robotsTxt()).toContain('User-agent: *')
    expect(robotsTxt()).toContain('Sitemap: https://custosprotocol.com/sitemap.xml')
    const locs = [...sitemapXml().matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1])
    expect(locs).toEqual(PAGES.map((p) => (p === '/' ? 'https://custosprotocol.com/' : `https://custosprotocol.com${p}`)))
    expect(sitemapXml()).not.toMatch(/wallet|agent\//)
    expect(sitemapXml()).toMatch(/^<\?xml version="1.0" encoding="UTF-8"\?>\n<urlset xmlns="http:\/\/www.sitemaps.org\/schemas\/sitemap\/0.9">/)
  })
})

describe('per-route head', () => {
  it('gives every public page a unique title and description and its own canonical URL', () => {
    const metas = PAGES.map((p) => metaForPath(p))
    expect(new Set(metas.map((m) => m.title)).size).toBe(PAGES.length)
    expect(new Set(metas.map((m) => m.description)).size).toBe(PAGES.length)
    for (const [i, path] of PAGES.entries()) {
      expect(metas[i].canonical).toBe(canonicalUrl(path))
      expect(metas[i].robots).toBeNull()
      expect(metas[i].title).toMatch(/Custos/)
      expect(metas[i].description.length).toBeGreaterThan(40)
      expect(metas[i].description.length).toBeLessThanOrEqual(200)
    }
    expect(metaForPath('/').canonical).toBe('https://custosprotocol.com/')
    expect(metaForPath('/revoke/').canonical).toBe('https://custosprotocol.com/revoke')
    expect(metaForPath('/revoke').title).toBe('Revoke approvals — Custos')
  })

  it('uses the lowercase address path, without the query, for wallet and agent pages', () => {
    const agent = metaForPath(`/agent/${ADDR}`)
    expect(agent.canonical).toBe(`https://custosprotocol.com/agent/${ADDR.toLowerCase()}`)
    expect(agent.title).toBe('Agent 0xb35d…f516 — Custos')
    const wallet = metaForPath(`/wallet/${ADDR}/`)
    expect(wallet.canonical).toBe(`https://custosprotocol.com/wallet/${ADDR.toLowerCase()}`)
    expect(wallet.title).toBe('Wallet 0xb35d…f516 — Custos')
  })

  it('marks a missing page noindex with no canonical', () => {
    expect(metaForPath('/nope')).toMatchObject({ title: 'Page not found — Custos', robots: 'noindex', canonical: null })
  })

  it('starts index.html with the home page head and the full social image tags', () => {
    const html = readFileSync(join(root, 'index.html'), 'utf8')
    const home = metaForPath('/')
    const attr = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
    expect(html).toContain(`<title>${home.title}</title>`)
    expect(html).toContain(`content="${attr(home.description)}"`)
    expect(html).toContain('<link rel="canonical" href="https://custosprotocol.com/" />')
    expect(html).toContain('<meta property="og:url" content="https://custosprotocol.com/" />')
    expect(html).toContain('<meta property="og:image:width" content="1200" />')
    expect(html).toContain('<meta property="og:image:height" content="630" />')
    expect(html).toMatch(/<meta property="og:image:alt" content="[^"]+" \/>/)
    expect(html).toContain('<meta name="twitter:card" content="summary_large_image" />')
  })
})

describe('FAQ', () => {
  it('has about five questions, and the JSON-LD text matches them exactly', () => {
    expect(FAQ.length).toBe(5)
    const data = JSON.parse(faqJsonLd()) as { '@type': string; mainEntity: Array<{ name: string; acceptedAnswer: { text: string } }> }
    expect(data['@type']).toBe('FAQPage')
    expect(data.mainEntity.map((q) => [q.name, q.acceptedAnswer.text])).toEqual(FAQ.map((f) => [f.question, f.answer]))
  })

  it('states the non-custodial limits and the supported chains', () => {
    const text = FAQ.map((f) => f.answer).join('\n')
    expect(text).toMatch(/never asks for your private key or seed phrase/)
    expect(text).toMatch(/never signs/)
    expect(text).toMatch(/never broadcasts a transaction/)
    // Not backed by existing site copy, so the FAQ must not claim it.
    expect(text).not.toMatch(/holds? your funds/)
    expect(text).toMatch(/BNB Smart Chain \(56\), BSC testnet \(97\), Base \(8453\), Ethereum \(1\), Arbitrum One \(42161\), Polygon \(137\), Arc \(5042\), Elysium \(99901\), Robinhood Chain \(4663\), HyperEVM \(999\), Avalanche \(43114\), Optimism \(10\), World Chain \(480\), and peaq \(3338\)/)
    expect(text).toContain('Solana mainnet')
    expect(text).toContain('Starknet mainnet')
    expect(text).toContain('Sui mainnet')
    expect(text).toContain('Tron mainnet')
    expect(text).toContain('TON mainnet')
    expect(text).toContain('NEAR mainnet')
    expect(text).toContain('Stellar mainnet')
    expect(text).toMatch(/custosprotocol-mcp/)
  })

  it('says that a check needs an account, and that the hosted connector needs a sign in or a key', () => {
    const answer = FAQ.find((f) => f.question === 'How does my agent use Custos?')!.answer
    expect(answer).toContain('Every check needs a Custos account.')
    expect(answer).toContain('without either, its check tools return an error and nothing is checked')
    expect(answer).toContain('run the local custosprotocol-mcp server with CUSTOS_API_KEY')
    expect(answer).not.toContain('paste the hosted connector URL')
  })

  it('cannot break out of the data block', () => {
    expect(faqJsonLd([{ question: '</script><script>alert(1)</script>', answer: 'x' }])).not.toContain('<')
  })

  it('leaves the CSP without unsafe-inline (the JSON-LD is a data block, not a script)', () => {
    const headers = readFileSync(join(root, 'public', '_headers'), 'utf8')
    const policy = /Content-Security-Policy:(.*)/.exec(headers)?.[1] ?? ''
    expect(policy).toContain("script-src 'self' https://static.cloudflareinsights.com;")
    expect(policy).not.toContain('unsafe-inline')
  })
})

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name)
    return statSync(path).isDirectory() ? walk(path) : [path]
  })
}

describe('accessibility of images and icon buttons', () => {
  const sources = walk(join(root, 'src')).filter((f) => f.endsWith('.ts')).map((f) => [f, readFileSync(f, 'utf8')] as const)

  it('gives every <img> an alt attribute', () => {
    for (const [file, text] of sources) {
      for (const match of text.matchAll(/el\('img', \{[\s\S]*?attrs: \{([\s\S]*?)\}/g)) expect(match[1], file).toMatch(/\balt:/)
      for (const match of text.matchAll(/<img\b[^>]*>/g)) expect(match[0], file).toMatch(/\balt="/)
    }
  })

  it('labels icon-only controls', () => {
    const main = sources.find(([f]) => f.endsWith('main.ts'))![1]
    expect(main).toMatch(/class: 'menu-toggle',\s*attrs: \{[^}]*'aria-label': 'Open menu'/)
    const pages = sources.find(([f]) => f.endsWith('pages.ts'))![1]
    expect(pages).toMatch(/routeLink\(href, '', 'rail-btn'\)\s*link\.setAttribute\('aria-label', label\)/)
  })
})
