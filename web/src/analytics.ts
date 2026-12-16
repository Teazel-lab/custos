/**
 * Cloudflare Web Analytics beacon (cookie-free, aggregate page-visit counts). Injected into index.html at build
 * time by the Vite plugin in vite.config.ts, from VITE_CF_ANALYTICS_TOKEN. Unset: the production token below.
 * Set to an empty string: no beacon at all. The beacon is an external script from static.cloudflareinsights.com,
 * which the CSP in public/_headers already allows, so no inline script is added.
 */

export const DEFAULT_CF_ANALYTICS_TOKEN = 'd98c0bf69e20493abab792f75fd18a93'

/** Where the beacon goes in index.html. */
export const ANALYTICS_PLACEHOLDER = '<!-- cf-web-analytics -->'

export function cfAnalyticsSnippet(token: string | undefined): string {
  const value = (token ?? DEFAULT_CF_ANALYTICS_TOKEN).trim()
  if (value === '') return ''
  if (!/^[A-Za-z0-9]{16,64}$/.test(value)) throw new Error('VITE_CF_ANALYTICS_TOKEN must be 16-64 letters and digits')
  return `<!-- Cloudflare Web Analytics --><script defer src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "${value}"}'></script><!-- End Cloudflare Web Analytics -->`
}
