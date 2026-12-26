import { HttpError } from '../http'
import { TON } from './parse'

/** The 400 every EVM-only route gives for TON. */
export const TON_UNSUPPORTED =
  'This is not supported on TON yet. On TON, Custos covers transaction checks, spending policies and revoke: POST /check (or custos_check) with chain "ton" and transaction, the /policy routes and the /approvals routes.'

const EVM_ROUTE = /^\/(?:token|reputation|report|status|log-check)(?:\/|$)/
const NAMED = /\/ton(?:\/|$)/i

/** True for a chain-keyed EVM route asked about TON: /token/ton/..., /approvals/ton/..., ?chainId=ton. */
export function tonPath(url: URL): boolean {
  if (!EVM_ROUTE.test(url.pathname)) return false
  if (NAMED.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === TON
}

/** Names TON in `chain` or `chainId`. */
export function namesTon(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === TON)
}

/** Throws the TON 400 for a body sent to an EVM-only route. */
export function rejectTonBody(body: unknown): void {
  if (namesTon(body)) throw new HttpError(400, TON_UNSUPPORTED)
}
