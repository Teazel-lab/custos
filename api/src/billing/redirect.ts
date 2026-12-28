/** Pure, and shared with the /connect page of the website, so the API and the page refuse the same addresses. */

const MAX_REDIRECT_URI = 2_048
const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

/**
 * Whether an OAuth client may receive an authorization at `value`: https, or plain http on this computer. No other
 * scheme, no wildcard, no fragment, no user name or password. Only printable ASCII and no backslash, so every parser
 * reads the same host in it.
 */
export function isRedirectUri(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > MAX_REDIRECT_URI || !/^https?:\/\/[!-~]+$/.test(value) || /[*#\\]/.test(value)) return false
  // Also an empty user name, which URL drops without a trace.
  if (/^https?:\/\/[^/?]*@/.test(value)) return false
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return false
  }
  if (url.username !== '' || url.password !== '' || url.hostname === '') return false
  return url.protocol === 'https:' || LOOPBACK.has(url.hostname)
}
