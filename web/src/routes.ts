/**
 * Route table and per-route metadata. Pure and dependency-free: it is shared by the browser bundle (titles,
 * canonical links), the Worker in ../worker.ts (HTTP 200 vs 404), and the tests (robots.txt, sitemap.xml).
 */

export const SITE_ORIGIN = 'https://custosprotocol.com'

export interface RouteMeta {
  title: string
  description: string
}

/** Public, indexable pages. Also the sitemap, in this order. Per-address pages are not listed. */
export const PUBLIC_ROUTES: Readonly<Record<string, RouteMeta>> = {
  '/': {
    title: 'Custos — pre-sign check for agents',
    description: "When money is involved, trust isn't optional. Custos reviews a transaction on BNB Chain, Base, Solana and 17 more chains before an AI agent signs it.",
  },
  '/activate': {
    title: 'Activate — Custos',
    description: 'Agent ID owners activate Custos protection for their wallet. Custos reads your Agent ID and sends activate only when you press the button. It never asks for a wallet key.',
  },
  '/scanner': {
    title: 'Scanner — Custos',
    description: 'Scan a token for free, with no API key, and read the verdict and the reasons. A transaction check needs the API key of a Custos account, and this page does not send one.',
  },
  '/report': {
    title: 'Report — Custos',
    description: 'Agent ID holders file a community report against an address: drainer, honeypot, phishing approval or permit, owner can mint or rug, or other. You confirm it in your own wallet.',
  },
  '/dashboard': {
    title: 'Dashboard — Custos',
    description: 'Live Custos activity: Agent ID wallets that activated on CustosHub, other agents that use Custos, and the checks they ran before signing.',
  },
  '/stats': {
    title: 'Stats — Custos',
    description: 'Live Custos numbers: how many pre-sign checks agents ran, how many came back safe, warn, or danger, the catch rate, and the checks per chain.',
  },
  '/policies': {
    title: 'Policies — Custos',
    description: 'Set spending limits for an agent wallet on EVM chains, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar. POST /check enforces them and only ever makes a verdict stricter.',
  },
  '/revoke': {
    title: 'Revoke approvals — Custos',
    description: 'See which approvals, delegates, access keys and signers a wallet has given out on 21 networks, which look risky, and revoke them from your own browser wallet.',
  },
  '/billing': {
    title: 'Billing and API keys | Custos',
    description: 'Create a Custos account, add prepaid checks from $1 or a 30 day plan with USDC on Base, and manage your API keys. Most wallets need no Base ETH, and Custos never asks for a wallet key.',
  },
  '/connect': {
    title: 'Connect an app | Custos',
    description: 'Approve an app, such as Claude or ChatGPT, to run Custos safety checks with your account. Sign in with a 6 digit email code or an API key. Custos never asks for a wallet key.',
  },
  '/docs': {
    title: 'Docs — Custos',
    description: 'Add the Custos skill, connect the MCP server, or call POST /check yourself. Checks need the API key of a Custos account. Custos never asks for a wallet key and never signs.',
  },
  '/terms': {
    title: 'Terms of Use — Custos',
    description: 'The rules for using Custos, in plain English.',
  },
  '/privacy': {
    title: 'Privacy Policy — Custos',
    description: 'What data Custos handles, who else sees it, how long it is kept, and how the website measures visits without cookies.',
  },
}

export const NOT_FOUND_META: RouteMeta = {
  title: 'Page not found — Custos',
  description: 'This page does not exist on Custos.',
}

const WALLET_PATH = /^\/wallet\/(0x[0-9a-fA-F]{40})$/
const AGENT_PATH = /^\/agent\/(0x[0-9a-fA-F]{40})$/

/** `/revoke/` → `/revoke`, `/` stays `/`. */
export function normalizePath(pathname: string): string {
  return pathname.replace(/\/+$/, '') || '/'
}

export type RouteKind =
  | { kind: 'page'; path: string }
  | { kind: 'wallet'; path: string; address: string }
  | { kind: 'agent'; path: string; address: string }
  | { kind: 'missing'; path: string }

/**
 * Classify a URL path the way the client router renders it. An address route needs exactly 0x + 40 hex
 * characters; anything else under /wallet/ or /agent/ renders "Page not found" in the client, so it is missing.
 */
export function classifyPath(pathname: string): RouteKind {
  const path = normalizePath(pathname)
  if (Object.hasOwn(PUBLIC_ROUTES, path)) return { kind: 'page', path }
  const wallet = WALLET_PATH.exec(path)?.[1]
  if (wallet) return { kind: 'wallet', path, address: wallet.toLowerCase() }
  const agent = AGENT_PATH.exec(path)?.[1]
  if (agent) return { kind: 'agent', path, address: agent.toLowerCase() }
  return { kind: 'missing', path }
}

export interface PageMeta extends RouteMeta {
  /** Absolute canonical URL, no query or hash. Null for a missing page. */
  canonical: string | null
  /** `noindex` for a missing page, null otherwise. */
  robots: string | null
}

function short(address: string): string {
  return `${address.slice(0, 6)}…${address.slice(-4)}`
}

/** Title, description, canonical URL and robots directive for a path (pathname only, no query). */
export function metaForPath(pathname: string): PageMeta {
  const route = classifyPath(pathname)
  switch (route.kind) {
    case 'page':
      return { ...PUBLIC_ROUTES[route.path], canonical: canonicalUrl(route.path), robots: null }
    case 'wallet':
      return {
        title: `Wallet ${short(route.address)} — Custos`,
        description: `Every pre-sign check wallet ${route.address} ran through the Custos API or hosted MCP, with the verdict and its reasons.`,
        canonical: canonicalUrl(`/wallet/${route.address}`),
        robots: null,
      }
    case 'agent':
      return {
        title: `Agent ${short(route.address)} — Custos`,
        description: `Custos reputation score for agent wallet ${route.address}, computed from public on-chain reads and Custos check records.`,
        canonical: canonicalUrl(`/agent/${route.address}`),
        robots: null,
      }
    default:
      return { ...NOT_FOUND_META, canonical: null, robots: 'noindex' }
  }
}

export function canonicalUrl(path: string): string {
  return path === '/' ? `${SITE_ORIGIN}/` : `${SITE_ORIGIN}${path}`
}

export function sitemapXml(): string {
  const urls = Object.keys(PUBLIC_ROUTES).map((path) => `  <url><loc>${canonicalUrl(path)}</loc></url>`)
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join('\n')}\n</urlset>\n`
}

/** AI crawlers and agent fetchers that get an explicit allow group in robots.txt, on top of `User-agent: *`. */
export const AI_CRAWLERS = [
  'GPTBot',
  'OAI-SearchBot',
  'ChatGPT-User',
  'ClaudeBot',
  'Claude-User',
  'Claude-SearchBot',
  'PerplexityBot',
  'Perplexity-User',
  'Google-Extended',
  'Applebot-Extended',
] as const

export function robotsTxt(): string {
  // Every group repeats the Disallow: a crawler that matches its own group ignores the `*` group.
  const groups = ['*', ...AI_CRAWLERS].map((agent) => `User-agent: ${agent}\nAllow: /\nDisallow: /${PRERENDER_DIR}/\n`)
  return `${groups.join('\n')}\n# llms.txt: ${SITE_ORIGIN}/llms.txt\nSitemap: ${SITE_ORIGIN}/sitemap.xml\n`
}

/**
 * Build-time prerendered HTML for each public page other than "/" (which is dist/index.html itself). The files
 * live under /_prerender/ so the assets layer never matches /docs or /docs/ to them directly: those requests
 * reach the Worker, which serves the file for the route with 200 and no redirect. See ../worker.ts.
 */
export const PRERENDER_DIR = '_prerender'

/** Shell for /wallet/0x… and /agent/0x…: no canonical and a neutral noscript; the Worker fills in the head per address. */
export const APP_SHELL_FILE = `${PRERENDER_DIR}/app.html`
/** Shell for unknown pages: "Page not found" head and noscript, no canonical, robots noindex. */
export const NOT_FOUND_FILE = `${PRERENDER_DIR}/404.html`
/** ASSETS URL paths for those two files (extensionless, see prerenderAssetPath). */
export const APP_SHELL_ASSET = `/${PRERENDER_DIR}/app`
export const NOT_FOUND_ASSET = `/${PRERENDER_DIR}/404`

/** dist-relative file for a public page, or null for "/" (served by index.html). */
export function prerenderFile(path: string): string | null {
  if (path === '/' || !Object.hasOwn(PUBLIC_ROUTES, path)) return null
  return `${PRERENDER_DIR}${path}.html`
}

/**
 * The ASSETS URL path for a public page's prerendered file. Extensionless on purpose: with html_handling
 * "auto-trailing-slash", /_prerender/docs serves _prerender/docs.html with 200, while /_prerender/docs.html would
 * answer with a 307 to the extensionless path.
 */
export function prerenderAssetPath(path: string): string {
  return prerenderFile(path) === null ? '/' : `/${PRERENDER_DIR}${path}`
}
