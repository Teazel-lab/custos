import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import worker, { decide, type Env } from '../worker'
import { FAQ } from '../src/faq'
import { PRIVACY, TERMS } from '../src/legal'
import {
  injectLandingNoscript,
  NOSCRIPT_ID,
  NOSCRIPT_PLACEHOLDER,
  noscriptHtml,
  renderRouteHtml,
  ROUTE_CONTENT,
  SITE_LINKS,
  type Block,
  type Inline,
} from '../src/prerender'
import { AI_CRAWLERS, canonicalUrl, classifyPath, metaForPath, prerenderAssetPath, prerenderFile, PUBLIC_ROUTES, robotsTxt } from '../src/routes'
import * as snippets from '../src/snippets'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ADDR = '0xB35D6f2Dcf3C193a575F77B10b2b75dAc342f516'
const PAGES = Object.keys(PUBLIC_ROUTES)
const indexSource = readFileSync(join(root, 'index.html'), 'utf8')
const built = injectLandingNoscript(indexSource)

/** Text of an HTML fragment, tags removed and entities decoded. */
function text(html: string): string {
  return html
    .replace(/<[^>]+>/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/\s+/g, ' ')
}

function noscriptOf(html: string): string {
  const match = new RegExp(`<noscript id="${NOSCRIPT_ID}">([\\s\\S]*?)</noscript>`).exec(html)
  expect(match, 'noscript block').not.toBeNull()
  return match![1]
}

function strings(blocks: Block[]): string[] {
  const out: string[] = []
  const inline = (part: Inline) => out.push(typeof part === 'string' ? part : part.text)
  for (const b of blocks) {
    if ('p' in b) b.p.forEach(inline)
    else if ('ul' in b) b.ul.flat().forEach(inline)
    else out.push(Object.values(b)[0] as string)
  }
  return out
}

describe('prerendered noscript content', () => {
  it('has content for every public route', () => {
    expect(Object.keys(ROUTE_CONTENT).sort()).toEqual([...PAGES].sort())
    for (const path of PAGES) {
      const html = noscriptHtml(path)
      expect(html.startsWith(`<noscript id="${NOSCRIPT_ID}">`), path).toBe(true)
      expect(html.match(/<h1>/g)?.length, path).toBe(1)
      expect(html, path).toContain('<main>')
      expect(text(html).length, path).toBeGreaterThan(400)
    }
    expect(() => noscriptHtml('/nope')).toThrow()
  })

  it('quotes only copy that already exists in the site sources', () => {
    const sources = readdirSync(join(root, 'src'))
      .filter((f) => f.endsWith('.ts') && f !== 'prerender.ts')
      .map((f) => readFileSync(join(root, 'src', f), 'utf8').replace(/\\'/g, "'"))
    // What can be revoked on each chain comes from the API's own description of it.
    sources.push(readFileSync(join(root, '..', 'api', 'src', 'policychain.ts'), 'utf8'))
    const corpus = [...sources, ...Object.values(snippets as Record<string, unknown>).filter((v): v is string => typeof v === 'string')].join('\n')
    const all = [...Object.values(ROUTE_CONTENT).flatMap(strings), ...SITE_LINKS.map(([, label]) => label)]
    for (const s of all) {
      const trimmed = s.trim()
      if (/^[\s·.]*$/.test(trimmed)) continue
      // The landing headline is two nodes in pages.ts: 'Check before' and a span 'Your Agent Signs'.
      const parts = trimmed === 'Check before Your Agent Signs' ? ['Check before', 'Your Agent Signs'] : [trimmed]
      for (const part of parts) expect(corpus.includes(part), part).toBe(true)
    }
  })

  it('puts the site summary, the main copy and the whole FAQ on the landing page', () => {
    const body = text(noscriptHtml('/'))
    expect(body).toContain('Check before Your Agent Signs')
    expect(body).toContain("When money is involved, trust isn't optional.")
    expect(body).toContain('How it works')
    const mcpCard = 'Add the hosted connector to a client that can send your Custos API key in the Authorization header, or run custosprotocol-mcp with CUSTOS_API_KEY'
    expect(body).toContain(mcpCard)
    expect(readFileSync(new URL('../src/pages.ts', import.meta.url), 'utf8')).toContain(mcpCard)
    for (const entry of FAQ) {
      expect(body).toContain(entry.question)
      expect(body).toContain(entry.answer)
    }
    for (const [href] of SITE_LINKS) expect(noscriptHtml('/')).toContain(`<a href="${href}">`)
  })

  it('carries the full legal text on /terms and /privacy', () => {
    for (const [path, sections] of [['/terms', TERMS], ['/privacy', PRIVACY]] as const) {
      const body = text(noscriptHtml(path))
      for (const section of sections) {
        expect(body).toContain(section.title)
        for (const block of section.blocks) for (const line of [block].flat()) expect(body, line).toContain(line)
      }
      expect(body).toContain('Last updated:')
    }
  })

  it('has the main copy of each page', () => {
    const expected: Record<string, string> = {
      '/activate': 'Custos reads your Agent ID',
      '/scanner': 'Token scans are free and need no API key. A transaction check needs the API key of a Custos account',
      '/report': 'Agent ID holders can file one community report.',
      '/dashboard': 'Agent ID wallets that activated on CustosHub',
      '/stats': 'how many Custos flagged',
      '/policies': 'Set spending limits for an agent wallet.',
      '/revoke': 'See which tokens and collections a wallet has approved',
      '/billing': 'add prepaid checks or a 30 day plan with USDC on Base',
      '/docs': 'Add the skill, connect to the hosted MCP server',
    }
    for (const [path, phrase] of Object.entries(expected)) expect(text(noscriptHtml(path)), path).toContain(phrase)
    expect(text(noscriptHtml('/docs'))).toContain(snippets.MCP_REMOTE_URL)
  })

  it('needs nothing from the CSP: no scripts, styles, handlers or inline URLs other than links', () => {
    for (const path of PAGES) {
      const html = noscriptHtml(path)
      expect(html).not.toMatch(/<script|<style|<img|<iframe|\sstyle=|\son[a-z]+=|javascript:/i)
      expect(html.match(/<noscript/g)?.length).toBe(1)
      for (const [, href] of html.matchAll(/href="([^"]*)"/g)) expect(href).toMatch(/^(\/|https:\/\/github\.com\/Teazel-lab\/custos)/)
    }
  })
})

describe('prerendered HTML files', () => {
  it('index.html has the placeholder, and the built shell has the landing noscript after #app', () => {
    expect(indexSource).toContain(NOSCRIPT_PLACEHOLDER)
    expect(built).not.toContain(NOSCRIPT_PLACEHOLDER)
    expect(built.indexOf('<div id="app"></div>')).toBeLessThan(built.indexOf('<noscript'))
    expect(built.indexOf('<noscript')).toBeGreaterThan(built.indexOf('<body>'))
    expect(noscriptOf(built)).toBe(noscriptOf(noscriptHtml('/') + ''))
  })

  it('gives each route its own head and noscript content, and keeps the scripts and #app untouched', () => {
    const outside = (html: string) => html.replace(/<head>[\s\S]*<\/head>/, '').replace(/<noscript[\s\S]*<\/noscript>/, '')
    for (const path of PAGES.filter((p) => p !== '/')) {
      const html = renderRouteHtml(built, path)
      const meta = metaForPath(path)
      const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;')
      expect(html).toContain(`<title>${meta.title}</title>`)
      expect(html).toContain(`<meta name="description" content="${esc(meta.description)}" />`)
      expect(html).toContain(`<link rel="canonical" href="${canonicalUrl(path)}" />`)
      expect(html).toContain(`<meta property="og:url" content="${canonicalUrl(path)}" />`)
      expect(html).toContain(`<meta property="og:title" content="${meta.title}" />`)
      expect(html).toContain(`<meta property="og:description" content="${esc(meta.description)}" />`)
      expect(html).toContain(`<meta name="twitter:title" content="${meta.title}" />`)
      expect(html).toContain(`<meta name="twitter:description" content="${esc(meta.description)}" />`)
      expect(html.match(/<title>/g)?.length).toBe(1)
      expect(html.match(/rel="canonical"/g)?.length).toBe(1)
      expect(noscriptOf(html)).toBe(noscriptOf(noscriptHtml(path)))
      expect(outside(html)).toBe(outside(built))
      expect(html).toContain('<script type="module" src="/src/main.ts"></script>')
    }
  })

  it('maps each public page to a file under _prerender, and "/" to index.html', () => {
    expect(prerenderFile('/')).toBeNull()
    expect(prerenderAssetPath('/')).toBe('/')
    expect(prerenderFile('/docs')).toBe('_prerender/docs.html')
    expect(prerenderAssetPath('/docs')).toBe('/_prerender/docs')
    expect(prerenderFile('/nope')).toBeNull()
    for (const path of PAGES.filter((p) => p !== '/')) {
      // Never a path the assets layer would match for the route itself (that would redirect /docs/ to /docs).
      expect(prerenderAssetPath(path).startsWith('/_prerender/')).toBe(true)
      expect(classifyPath(prerenderAssetPath(path)).kind).toBe('missing')
    }
  })
})

describe('worker serves prerendered files', () => {
  const files: Record<string, string> = Object.fromEntries(PAGES.map((p) => [prerenderAssetPath(p), `<!doctype html><title>${p}</title>`]))
  const seen: string[] = []
  const env: Env = {
    ASSETS: {
      async fetch(input) {
        const request = input as Request
        const path = new URL(request.url).pathname
        seen.push(path)
        expect(request.redirect).toBe('manual')
        // auto-trailing-slash: a .html path redirects to the extensionless one.
        if (path.endsWith('.html')) return new Response(null, { status: 307, headers: { Location: path.slice(0, -5) } })
        const body = files[path]
        if (body === undefined) return new Response('', { status: 404 })
        return new Response(request.method === 'HEAD' ? null : body, {
          status: 200,
          headers: { 'Content-Type': 'text/html', 'Content-Security-Policy': "default-src 'self'" },
        })
      },
    },
  }
  const call = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://custosprotocol.com${path}`, init), env)

  it('decides the prerendered asset for public pages and the shell for address pages', () => {
    for (const path of PAGES.filter((p) => p !== '/')) {
      expect(decide('GET', path)).toEqual({ action: 'shell', status: 200, asset: `/_prerender${path}` })
      expect(decide('GET', `${path}/`)).toEqual({ action: 'shell', status: 200, asset: `/_prerender${path}` })
    }
    expect(decide('GET', `/wallet/${ADDR}/`)).toEqual({ action: 'shell', status: 200, asset: '/_prerender/app', rewriteHead: true })
    expect(decide('GET', `/agent/${ADDR}`)).toEqual({ action: 'shell', status: 200, asset: '/_prerender/app', rewriteHead: true })
  })

  it('serves /docs and /docs/ the docs file with 200 and no redirect, keeping asset headers', async () => {
    for (const path of ['/docs', '/docs/', '/terms', '/privacy/']) {
      const res = await call(path)
      expect(res.status, path).toBe(200)
      expect(res.headers.get('location')).toBeNull()
      expect(res.headers.get('content-security-policy')).toBe("default-src 'self'")
      expect(await res.text()).toBe(files[prerenderAssetPath(classifyPath(path).path)])
    }
  })

  it('falls back to index.html for address pages and unknown pages when their shell is missing', async () => {
    const agent = await call(`/agent/${ADDR}?chain=56`)
    expect(agent.status).toBe(200)
    expect(await agent.text()).toBe(files['/'])
    const missing = await call('/nope')
    expect(missing.status).toBe(404)
    expect(await missing.text()).toBe(files['/'])
  })

  it('falls back to the shell, never a redirect, when the prerendered file is missing or redirects', async () => {
    const fallback: Env = {
      ASSETS: {
        async fetch(input) {
          const path = new URL((input as Request).url).pathname
          if (path === '/') return new Response('shell', { status: 200 })
          if (path === '/_prerender/docs') return new Response(null, { status: 307, headers: { Location: '/elsewhere' } })
          return new Response('', { status: 404 })
        },
      },
    }
    for (const path of ['/docs', '/revoke/']) {
      const res = await worker.fetch(new Request(`https://custosprotocol.com${path}`), fallback)
      expect(res.status).toBe(200)
      expect(await res.text()).toBe('shell')
    }
  })
})

describe('robots.txt AI crawler groups', () => {
  const robots = readFileSync(join(root, 'public', 'robots.txt'), 'utf8')
  const groups = robots.split(/\n\s*\n/).map((g) => g.trim())

  it('keeps the wildcard group and adds an Allow: / group for each AI crawler', () => {
    expect(robots).toBe(robotsTxt())
    expect(groups[0]).toBe('User-agent: *\nAllow: /\nDisallow: /_prerender/')
    expect([...AI_CRAWLERS]).toEqual([
      'GPTBot', 'OAI-SearchBot', 'ChatGPT-User', 'ClaudeBot', 'Claude-User', 'Claude-SearchBot',
      'PerplexityBot', 'Perplexity-User', 'Google-Extended', 'Applebot-Extended',
    ])
    for (const bot of AI_CRAWLERS) expect(groups).toContain(`User-agent: ${bot}\nAllow: /\nDisallow: /_prerender/`)
  })

  it('keeps the sitemap, points to llms.txt in a comment, and stays valid robots syntax', () => {
    expect(robots).toContain('\nSitemap: https://custosprotocol.com/sitemap.xml\n')
    expect(robots).toContain('\n# llms.txt: https://custosprotocol.com/llms.txt\n')
    expect(robots.endsWith('\n')).toBe(true)
    for (const line of robots.split('\n')) {
      if (line === '' || line.startsWith('#')) continue
      expect(line, line).toMatch(/^(User-agent: \S+|Allow: \/|Disallow: \/_prerender\/|Sitemap: https:\/\/\S+)$/)
    }
    // The only thing disallowed is the internal prerender directory.
    expect(robots.match(/^Disallow: .*$/gm)?.every((l) => l === 'Disallow: /_prerender/')).toBe(true)
  })
})
