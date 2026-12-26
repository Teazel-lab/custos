import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { ANALYTICS_PLACEHOLDER, cfAnalyticsSnippet } from './src/analytics'
import { injectLandingNoscript, renderAppShellHtml, renderNotFoundHtml, renderRouteHtml } from './src/prerender'
import { APP_SHELL_FILE, NOT_FOUND_FILE, prerenderFile, PUBLIC_ROUTES } from './src/routes'

/** Replaces the placeholder in index.html with the Cloudflare Web Analytics beacon, or with nothing. */
function cfAnalytics(token: string | undefined): Plugin {
  return {
    name: 'custos-cf-analytics',
    transformIndexHtml(html) {
      if (!html.includes(ANALYTICS_PLACEHOLDER)) throw new Error('index.html is missing the analytics placeholder')
      return html.replace(ANALYTICS_PLACEHOLDER, cfAnalyticsSnippet(token))
    },
  }
}

/**
 * Static HTML for readers without JavaScript. index.html gets the landing page's <noscript> content and the FAQPage
 * JSON-LD, and after the build every other public route gets dist/_prerender/<route>.html: the built index.html with
 * that route's head and noscript content. Two more shells sit next to them: _prerender/app.html (/wallet/0x… and
 * /agent/0x…, neutral noscript; the Worker sets the head per address) and _prerender/404.html (unknown pages). The
 * scripts and styles are the same as index.html, so the client app boots the same way. worker.ts serves these files.
 */
function prerender(): Plugin {
  let outDir = 'dist'
  return {
    name: 'custos-prerender',
    configResolved(config) {
      outDir = resolve(config.root, config.build.outDir)
    },
    transformIndexHtml: injectLandingNoscript,
    writeBundle() {
      const index = readFileSync(join(outDir, 'index.html'), 'utf8')
      const write = (file: string, html: string) => {
        const target = join(outDir, file)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, html)
      }
      for (const path of Object.keys(PUBLIC_ROUTES)) {
        const file = prerenderFile(path)
        if (file !== null) write(file, renderRouteHtml(index, path))
      }
      write(APP_SHELL_FILE, renderAppShellHtml(index))
      write(NOT_FOUND_FILE, renderNotFoundHtml(index))
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    // The policy and revoke pages bundle a few pure modules of the API (addresses, messages, transaction builders).
    server: { port: 5173, fs: { allow: ['..'] } },
    build: { outDir: 'dist', emptyOutDir: true },
    plugins: [cfAnalytics(env.VITE_CF_ANALYTICS_TOKEN), prerender()],
  }
})
