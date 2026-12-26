import { HttpError } from '../http'
import { NEAR_CHAIN } from './parse'

/** The 400 every EVM-only route gives for NEAR. */
export const NEAR_UNSUPPORTED =
  'This is not supported on NEAR yet. On NEAR, Custos covers transaction and message checks, spending policies and revoke: POST /check (or custos_check) with chain "near" and transaction, the /policy routes and the /approvals routes.'

const EVM_ROUTE = /^\/(?:token|reputation|report|status|log-check)(?:\/|$)/
const NAMED = /\/near(?:\/|$)/i

/** True for a chain-keyed EVM route asked about NEAR: /token/near/..., /approvals/near/..., ?chainId=near. */
export function nearPath(url: URL): boolean {
  if (!EVM_ROUTE.test(url.pathname)) return false
  if (NAMED.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === NEAR_CHAIN
}

/** Names NEAR in `chain` or `chainId`. */
export function namesNear(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === NEAR_CHAIN)
}

/** Throws the NEAR 400 for a body sent to an EVM-only route. */
export function rejectNearBody(body: unknown): void {
  if (namesNear(body)) throw new HttpError(400, NEAR_UNSUPPORTED)
}
