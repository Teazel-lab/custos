/**
 * String rewriting of the <head> in index.html. Pure and dependency-free: used at build time (vite.config.ts via
 * prerender.ts, for the public pages and the 404 shell) and at request time by the Worker (../worker.ts, for
 * /wallet/0x… and /agent/0x…), so the server-side head always matches what applyHead (head.ts) sets in the browser.
 */
import type { PageMeta } from './routes'

export function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

export function replaceOnce(html: string, pattern: RegExp, replacement: string, what: string): string {
  const matches = html.match(new RegExp(pattern.source, 'g'))
  if (matches?.length !== 1) throw new Error(`index.html must contain exactly one ${what}, found ${matches?.length ?? 0}`)
  return html.replace(pattern, () => replacement)
}

function metaPattern(attr: 'name' | 'property', key: string): RegExp {
  return new RegExp(`<meta\\s+${attr}="${key.replace(/[.:]/g, '\\$&')}"\\s+content="[^"]*"\\s*/>`)
}

function setMeta(html: string, attr: 'name' | 'property', key: string, value: string): string {
  return replaceOnce(html, metaPattern(attr, key), `<meta ${attr}="${key}" content="${escapeHtml(value)}" />`, `${attr}="${key}" meta`)
}

function removeMeta(html: string, attr: 'name' | 'property', key: string): string {
  return html.replace(new RegExp(`[ \\t]*${metaPattern(attr, key).source}\\n?`, 'g'), '')
}

const CANONICAL = /<link rel="canonical" href="[^"]*" \/>/

/**
 * index.html with the head for `meta`: title, description, og:title / og:description, twitter:title /
 * twitter:description, the canonical link and og:url (both removed when canonical is null), and the robots meta
 * (added before </head> when robots is set, removed otherwise). Throws if index.html lacks one of the tags.
 */
export function rewriteHead(html: string, meta: PageMeta): string {
  let out = replaceOnce(html, /<title>[^<]*<\/title>/, `<title>${escapeHtml(meta.title)}</title>`, '<title>')
  out = setMeta(out, 'name', 'description', meta.description)
  out = setMeta(out, 'property', 'og:title', meta.title)
  out = setMeta(out, 'property', 'og:description', meta.description)
  out = setMeta(out, 'name', 'twitter:title', meta.title)
  out = setMeta(out, 'name', 'twitter:description', meta.description)
  if (meta.canonical === null) {
    out = replaceOnce(out, new RegExp(`[ \\t]*${CANONICAL.source}\\n?`), '', 'canonical link')
    out = removeMeta(out, 'property', 'og:url')
  } else {
    out = replaceOnce(out, CANONICAL, `<link rel="canonical" href="${escapeHtml(meta.canonical)}" />`, 'canonical link')
    out = setMeta(out, 'property', 'og:url', meta.canonical)
  }
  out = removeMeta(out, 'name', 'robots')
  if (meta.robots !== null) out = replaceOnce(out, /<\/head>/, `  <meta name="robots" content="${escapeHtml(meta.robots)}" />\n  </head>`, '</head>')
  return out
}
