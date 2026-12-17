import type { AppEnv } from '../types'
import { linked } from '../goplus'

/** Used when RPC_URL_SOLANA is empty. https://solana.com/docs/references/clusters (Mainnet Beta). Rate limited. */
export const SOLANA_PUBLIC_RPC = 'https://api.mainnet-beta.solana.com'
const RPC_TIMEOUT_MS = 8_000

export function solanaRpcUrl(env: AppEnv): string {
  return env.RPC_URL_SOLANA?.trim() || SOLANA_PUBLIC_RPC
}

export class SolanaRpcError extends Error {
  readonly code: number | undefined
  constructor(message: string, code?: number) {
    super(message)
    this.name = 'SolanaRpcError'
    this.code = code
  }
}

interface RpcEnvelope {
  result?: unknown
  error?: { code?: number; message?: string }
}

/** One JSON-RPC call. Throws SolanaRpcError for an HTTP, transport or JSON-RPC error. Never returns a guess. */
export async function solanaCall(env: AppEnv, method: string, params: unknown[], signal?: AbortSignal): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(solanaRpcUrl(env), {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: linked(signal, RPC_TIMEOUT_MS),
    })
  } catch {
    throw new SolanaRpcError('Solana RPC did not answer.')
  }
  if (!response.ok) throw new SolanaRpcError(`Solana RPC HTTP ${response.status}.`)
  let body: RpcEnvelope
  try {
    body = (await response.json()) as RpcEnvelope
  } catch {
    throw new SolanaRpcError('Solana RPC returned a body that is not JSON.')
  }
  if (!body || typeof body !== 'object') throw new SolanaRpcError('Solana RPC returned an unusable body.')
  if (body.error) throw new SolanaRpcError(`Solana RPC error ${body.error.code ?? ''}`.trim(), body.error.code)
  return body.result
}

/** A parsed account as getMultipleAccounts and simulateTransaction return it with jsonParsed. */
export interface RpcAccount {
  lamports: number
  owner: string
  executable?: boolean
  data: unknown
}

export interface TokenBalance {
  accountIndex: number
  mint: string
  owner?: string
  programId?: string
  uiTokenAmount: { amount: string; decimals: number }
}

export interface LoadedAddresses {
  writable?: unknown
  readonly?: unknown
}

/**
 * RpcSimulateTransactionResult, https://github.com/anza-xyz/agave/blob/master/rpc-client-types/src/response.rs
 * Docs: https://solana.com/docs/rpc/http/simulatetransaction
 */
export interface SimulationValue {
  err: unknown
  logs?: string[] | null
  accounts?: (RpcAccount | null)[] | null
  unitsConsumed?: number
  fee?: number | null
  innerInstructions?: { index: number; instructions: unknown[] }[] | null
  preBalances?: number[] | null
  postBalances?: number[] | null
  preTokenBalances?: TokenBalance[] | null
  postTokenBalances?: TokenBalance[] | null
  loadedAddresses?: LoadedAddresses | null
}

export const MAX_STATE_ACCOUNTS = 32

/**
 * simulateTransaction with base64, replaceRecentBlockhash (so an old or unsigned message still runs),
 * no signature check, inner (CPI) instructions, and the post-state of `addresses` as jsonParsed.
 * `commitment: confirmed` matches the commitment of the pre-state read.
 */
export async function simulateSolana(env: AppEnv, transaction: string, addresses: string[], signal?: AbortSignal): Promise<SimulationValue> {
  const config: Record<string, unknown> = {
    encoding: 'base64',
    commitment: 'confirmed',
    sigVerify: false,
    replaceRecentBlockhash: true,
    innerInstructions: true,
  }
  if (addresses.length > 0) config.accounts = { encoding: 'jsonParsed', addresses }
  const result = (await solanaCall(env, 'simulateTransaction', [transaction, config], signal)) as { value?: SimulationValue } | null
  const value = result?.value
  if (!value || typeof value !== 'object' || !('err' in value)) throw new SolanaRpcError('Solana RPC returned no simulation result.')
  return value
}

/** Pre-state of the same addresses, jsonParsed, at the same commitment. Result is index-aligned with `addresses`. */
export async function readAccounts(env: AppEnv, addresses: string[], signal?: AbortSignal): Promise<(RpcAccount | null)[]> {
  if (addresses.length === 0) return []
  const result = (await solanaCall(env, 'getMultipleAccounts', [addresses, { encoding: 'jsonParsed', commitment: 'confirmed' }], signal)) as { value?: (RpcAccount | null)[] } | null
  const value = result?.value
  if (!Array.isArray(value) || value.length !== addresses.length) throw new SolanaRpcError('Solana RPC returned no account state.')
  return value
}
