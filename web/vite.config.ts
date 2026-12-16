import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { defineConfig, loadEnv, type Plugin } from 'vite'
import { ANALYTICS_PLACEHOLDER, cfAnalyticsSnippet } from './src/analytics'
import { injectLandingNoscript, renderRouteHtml } from './src/prerender'
import { prerenderFile, PUBLIC_ROUTES } from './src/routes'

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
 * Static HTML for readers without JavaScript. index.html gets the landing page's <noscript> content (so "/" and the
 * generic shell for /wallet/0x… and /agent/0x… carry it), and after the build every other public route gets
 * dist/_prerender/<route>.html: the built index.html with that route's head and noscript content. The scripts and
 * styles are the same as index.html, so the client app boots the same way. worker.ts serves these files.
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
      for (const path of Object.keys(PUBLIC_ROUTES)) {
        const file = prerenderFile(path)
        if (file === null) continue
        const target = join(outDir, file)
        mkdirSync(dirname(target), { recursive: true })
        writeFileSync(target, renderRouteHtml(index, path))
      }
    },
  }
}

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    server: { port: 5173 },
    build: { outDir: 'dist', emptyOutDir: true },
    plugins: [cfAnalytics(env.VITE_CF_ANALYTICS_TOKEN), prerender()],
  }
})
