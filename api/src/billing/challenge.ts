export const API_ORIGIN = 'https://api.custosprotocol.com'
/** The protected resource, as clients name it in the `resource` parameter (RFC 8707). */
export const MCP_RESOURCE = `${API_ORIGIN}/mcp`
export const RESOURCE_METADATA = `${API_ORIGIN}/.well-known/oauth-protected-resource`

/**
 * The WWW-Authenticate header of a 401 (RFC 6750, RFC 9728). `resource_metadata` is where an MCP client starts OAuth.
 * `invalid_token` only when the request had a credential, because that tells a client to drop or refresh it.
 */
export function challenge(request: Request): string {
  const sent = (request.headers.get('Authorization') ?? '').trim() !== ''
  return `Bearer ${sent ? 'error="invalid_token", ' : ''}resource_metadata="${RESOURCE_METADATA}"`
}
