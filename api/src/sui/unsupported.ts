import { HttpError } from '../http'
import { SUI } from './parse'

/** The 400 every EVM-only route gives for Sui. */
export const SUI_UNSUPPORTED =
  'This is not supported on Sui yet. On Sui, Custos covers transaction checks, spending policies and revoke: POST /check (or custos_check) with chain "sui", transaction and sender, the /policy routes and the /approvals routes.'

const EVM_ROUTE = /^\/(?:token|reputation|report|status|log-check)(?:\/|$)/
const NAMED = /\/sui(?:\/|$)/i

/** True for a chain-keyed EVM route asked about Sui: /token/sui/..., /approvals/sui/..., ?chainId=sui. */
export function suiPath(url: URL): boolean {
  if (!EVM_ROUTE.test(url.pathname)) return false
  if (NAMED.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === SUI
}

/** Names Sui in `chain` or `chainId`. */
export function namesSui(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === SUI)
}

/** Throws the Sui 400 for a body sent to an EVM-only route. */
export function rejectSuiBody(body: unknown): void {
  if (namesSui(body)) throw new HttpError(400, SUI_UNSUPPORTED)
}
