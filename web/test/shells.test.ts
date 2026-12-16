import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import worker, { type Env } from '../worker'
import { faqJsonLd } from '../src/faq'
import { FAQ_JSONLD_ID, injectLandingNoscript, NOSCRIPT_ID, renderAppShellHtml, renderNotFoundHtml, renderRouteHtml } from '../src/prerender'
import { metaForPath, PUBLIC_ROUTES, SITE_ORIGIN } from '../src/routes'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const ADDR = '0xB35D6f2Dcf3C193a575F77B10b2b75dAc342f516'
const built = injectLandingNoscript(readFileSync(join(root, 'index.html'), 'utf8'))
const app = renderAppShellHtml(built)
const notFound = renderNotFoundHtml(built)

function noscriptOf(html: string): string {
  const match = new RegExp(`<noscript id="${NOSCRIPT_ID}">([\\s\\S]*?)</noscript>`).exec(html)
  expect(match, 'noscript block').not.toBeNull()
  return match![1]
}

const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, ' ')

describe('FAQ JSON-LD in static HTML', () => {
  it('is in the built index.html head, and only there', () => {
    const head = /<head>([\s\S]*)<\/head>/.exec(built)![1]
    const match = new RegExp(`<script type="application/ld\\+json" id="${FAQ_JSONLD_ID}">([^<]*)</script>`).exec(head)
    expect(match).not.toBeNull()
    expect(match![1]).toBe(faqJsonLd())
    expect(JSON.parse(match![1])['@type']).toBe('FAQPage')
    const others = Object.keys(PUBLIC_ROUTES).filter((p) => p !== '/').map((p) => renderRouteHtml(built, p))
    for (const html of [app, notFound, ...others]) expect(html).not.toContain('application/ld+json')
  })
})

describe('not-found shell', () => {
  it('has a "Page not found" noscript, no canonical or og:url, and robots noindex', () => {
    expect(notFound).toContain('<title>Page not found — Custos</title>')
    expect(notFound).toContain('<meta name="robots" content="noindex" />')
    expect(notFound).not.toContain('rel="canonical"')
    expect(notFound).not.toContain('og:url')
    expect(noscriptOf(notFound)).toContain('<h1>Page not found</h1>')
    expect(text(noscriptOf(notFound))).not.toContain('Check before Your Agent Signs')
  })
})

describe('address shell', () => {
  const env: Env = {
    ASSETS: {
      async fetch(input) {
        const request = input as Request
        const path = new URL(request.url).pathname
        if (request.headers.get('if-none-match')) return new Response(null, { status: 304 })
        const html = path === '/_prerender/app' ? app : path === '/_prerender/404' ? notFound : null
        if (html === null) return new Response('', { status: 404 })
        return new Response(request.method === 'HEAD' ? null : html, { status: 200, headers: { 'Content-Type': 'text/html', ETag: '"shell"' } })
      },
    },
  }

  it('has a neutral noscript, not the landing page', () => {
    const body = text(noscriptOf(app))
    expect(body).not.toContain('Check before Your Agent Signs')
    expect(body).not.toContain('Frequently asked questions')
    expect(body).toContain('Pre-sign security for AI agents')
  })

  it('is served by the Worker with the title, description and canonical of that address', async () => {
    for (const kind of ['wallet', 'agent'] as const) {
      const res = await worker.fetch(new Request(`https://custosprotocol.com/${kind}/${ADDR}/?chain=56`, { headers: { 'If-None-Match': '"shell"' } }), env)
      expect(res.status).toBe(200)
      expect(res.headers.get('etag')).toBeNull()
      const html = await res.text()
      const meta = metaForPath(`/${kind}/${ADDR}`)
      const canonical = `${SITE_ORIGIN}/${kind}/${ADDR.toLowerCase()}`
      expect(html).toContain(`<title>${meta.title}</title>`)
      expect(html).toContain(`<meta name="description" content="${meta.description}" />`)
      expect(html).toContain(`<link rel="canonical" href="${canonical}" />`)
      expect(html).toContain(`<meta property="og:url" content="${canonical}" />`)
      expect(html).toContain(`<meta property="og:title" content="${meta.title}" />`)
      expect(html).toContain(`<meta name="twitter:description" content="${meta.description}" />`)
      expect(html).not.toContain(`"${SITE_ORIGIN}/"`)
      expect(html).not.toContain('name="robots"')
      expect(noscriptOf(html)).toBe(noscriptOf(app))
      const head = await worker.fetch(new Request(`https://custosprotocol.com/${kind}/${ADDR}`, { method: 'HEAD' }), env)
      expect(head.status).toBe(200)
      expect(await head.text()).toBe('')
    }
  })

  it('answers a direct request for a prerendered file with the 404 shell', async () => {
    for (const path of ['/_prerender/docs', '/_prerender/app', '/_prerender/404/']) {
      const res = await worker.fetch(new Request(`https://custosprotocol.com${path}`), env)
      expect(res.status, path).toBe(404)
      expect(res.headers.get('x-robots-tag')).toBe('noindex')
      expect(await res.text()).toBe(notFound)
    }
  })
})

describe('terms checkbox layout and print', () => {
  const css = readFileSync(join(root, 'src', 'styles.css'), 'utf8')

  it('keeps checkboxes and radios out of the full-width text input rule', () => {
    const rule = /([^{}]*)\{[^}]*width: 100%;[^}]*min-height: 2\.8rem;/.exec(css)
    expect(rule).not.toBeNull()
    const selectors = rule![1].replace(/\/\*[\s\S]*?\*\//g, '').split(',').map((s) => s.trim())
    expect(selectors).toContain('input:not([type="checkbox"]):not([type="radio"])')
    expect(selectors).not.toContain('input')
  })

  it('sizes the terms checkbox, lets its label wrap, and stops sideways scrolling', () => {
    const box = /\.terms-check input\[type="checkbox"\] \{([^}]*)\}/.exec(css)?.[1] ?? ''
    expect(box).toMatch(/width: 1\.1rem/)
    expect(box).toMatch(/height: 1\.1rem/)
    expect(box).toMatch(/min-height: 0/)
    expect(box).toMatch(/padding: 0/)
    expect(/\.terms-check label \{([^}]*)\}/.exec(css)?.[1]).toMatch(/min-width: 0/)
    expect(/\.terms-dialog \{([^}]*)\}/.exec(css)?.[1]).toMatch(/overflow-x: hidden/)
  })

  it('shows hidden landing reveals when printing', () => {
    expect(css).toMatch(/@media print \{\s*\.reveal \{[^}]*opacity: 1 !important;[^}]*transform: none !important;/)
    expect(readFileSync(join(root, 'src', 'motion.ts'), 'utf8')).toContain("node.classList.add('reveal')")
  })
})
