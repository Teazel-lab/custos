import { HttpError } from '../http'
import { TRON } from './parse'

/** The 400 every EVM-only route gives for Tron. */
export const TRON_UNSUPPORTED =
  'This is not supported on Tron yet. On Tron, Custos covers transaction checks, spending policies and revoke: POST /check (or custos_check) with chain "tron" and transaction, the /policy routes and the /approvals routes.'

const EVM_ROUTE = /^\/(?:token|reputation|report|status|log-check)(?:\/|$)/
const NAMED = /\/tron(?:\/|$)/i

/** True for a chain-keyed EVM route asked about Tron: /token/tron/..., /approvals/tron/..., ?chainId=tron. */
export function tronPath(url: URL): boolean {
  if (!EVM_ROUTE.test(url.pathname)) return false
  if (NAMED.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === TRON
}

/** Names Tron in `chain` or `chainId`. */
export function namesTron(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === TRON)
}

/** Throws the Tron 400 for a body sent to an EVM-only route. */
export function rejectTronBody(body: unknown): void {
  if (namesTron(body)) throw new HttpError(400, TRON_UNSUPPORTED)
}
