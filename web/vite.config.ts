import { defineConfig, loadEnv, type Plugin } from 'vite'
import { ANALYTICS_PLACEHOLDER, cfAnalyticsSnippet } from './src/analytics'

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

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), 'VITE_')
  return {
    server: { port: 5173 },
    build: { outDir: 'dist', emptyOutDir: true },
    plugins: [cfAnalytics(env.VITE_CF_ANALYTICS_TOKEN)],
  }
})
