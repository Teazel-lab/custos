import { HttpError } from '../http'
import { STELLAR_CHAIN } from './parse'

/** The 400 every EVM-only route gives for Stellar. */
export const STELLAR_UNSUPPORTED =
  'This is not supported on Stellar yet. On Stellar, Custos covers transaction checks, spending policies and revoke: POST /check (or custos_check) with chain "stellar", transaction and signer, the /policy routes and the /approvals routes.'

const EVM_ROUTE = /^\/(?:token|reputation|report|status|log-check)(?:\/|$)/
const NAMED = /\/stellar(?:\/|$)/i

/** True for a chain-keyed EVM route asked about Stellar: /token/stellar/..., /approvals/stellar/..., ?chainId=stellar. */
export function stellarPath(url: URL): boolean {
  if (!EVM_ROUTE.test(url.pathname)) return false
  if (NAMED.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === STELLAR_CHAIN
}

/** Names Stellar in `chain` or `chainId`. */
export function namesStellar(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === STELLAR_CHAIN)
}

/** Throws the Stellar 400 for a body sent to an EVM-only route. */
export function rejectStellarBody(body: unknown): void {
  if (namesStellar(body)) throw new HttpError(400, STELLAR_UNSUPPORTED)
}
