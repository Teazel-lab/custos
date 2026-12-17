import { HttpError } from '../http'
import { STARKNET } from './parse'

/** The 400 every EVM-only route and MCP tool gives for Starknet. */
export const STARKNET_UNSUPPORTED =
  'This is not supported on Starknet yet. On Starknet, Custos covers transaction checks only: POST /check (or custos_check) with chain "starknet", account and calls.'

/** The 400 for a /check body that names Starknet as a chainId instead of using the Starknet shape. */
export const STARKNET_SHAPE =
  'Starknet has no numeric chainId. Send { "chain": "starknet", "account": "0x...", "calls": [{ "contract_address": "0x...", "entrypoint": "approve", "calldata": ["0x..."] }] }.'

const EVM_ROUTES = /^\/(?:token|approvals|reputation|policy|report|status)\/(?:[^/]*\/)?starknet(?:\/|$)/i

/** True for a chain-keyed EVM route asked about Starknet: /token/starknet/..., /approvals/starknet/..., ?chainId=starknet. */
export function starknetPath(url: URL): boolean {
  if (url.pathname === '/check' || url.pathname === '/mcp') return false
  if (EVM_ROUTES.test(url.pathname)) return true
  const chain = url.searchParams.get('chainId') ?? url.searchParams.get('chain')
  return chain !== null && chain.toLowerCase() === STARKNET
}

/** Names Starknet in `chain` or `chainId`. */
export function namesStarknet(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const record = body as Record<string, unknown>
  return [record.chain, record.chainId].some((value) => typeof value === 'string' && value.toLowerCase() === STARKNET)
}

/** Throws the Starknet 400 for a body sent to an EVM-only route. */
export function rejectStarknetBody(body: unknown): void {
  if (namesStarknet(body)) throw new HttpError(400, STARKNET_UNSUPPORTED)
}
