import type { AppEnv } from '../types'
import { cappedJson } from '../capped'
import { linked } from '../goplus'
import { base58Encode, base64Decode, isPubkey, readU32, readU64 } from './bytes'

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

/** Up to about 14,000 token accounts. */
const MAX_ACCOUNTS_ANSWER = 4_000_000

export interface TokenDelegate {
  account: string
  mint: string
  delegate: string
  /** Base units the delegate may still take. */
  delegated: bigint
  balance: bigint
}

/**
 * The token accounts of a wallet that have a delegate, for one token program. Only the first 129 bytes of each account are
 * asked for: SPL Token and Token-2022 lay them out the same way (mint, owner, amount, delegate, state, native, delegated amount).
 * https://github.com/solana-program/token/blob/main/interface/src/state.rs
 */
export async function readDelegates(env: AppEnv, owner: string, programId: string, signal?: AbortSignal): Promise<TokenDelegate[]> {
  const response = await fetch(solanaRpcUrl(env), {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'getTokenAccountsByOwner', params: [owner, { programId }, { encoding: 'base64', dataSlice: { offset: 0, length: 129 }, commitment: 'confirmed' }] }),
    signal: linked(signal, RPC_TIMEOUT_MS),
  })
  if (!response.ok) throw new SolanaRpcError(`Solana RPC HTTP ${response.status}.`)
  const body = (await cappedJson(response, MAX_ACCOUNTS_ANSWER)) as RpcEnvelope & { result?: { value?: unknown } }
  if (!Array.isArray(body?.result?.value)) throw new SolanaRpcError('Solana RPC returned no token accounts.')
  const out: TokenDelegate[] = []
  for (const item of body.result.value as { pubkey?: unknown; account?: { data?: unknown } }[]) {
    const raw = Array.isArray(item?.account?.data) ? item.account.data[0] : null
    const data = typeof raw === 'string' ? base64Decode(raw) : null
    if (typeof item.pubkey !== 'string' || data?.length !== 129) throw new SolanaRpcError('Solana RPC returned a token account that cannot be read.')
    if (base58Encode(data.subarray(32, 64)) !== owner || readU32(data, 72) !== 1) continue
    out.push({ account: item.pubkey, mint: base58Encode(data.subarray(0, 32)), balance: readU64(data, 64)!, delegate: base58Encode(data.subarray(76, 108)), delegated: readU64(data, 121)! })
  }
  return out
}

/** Decimals of each mint that could be read. */
export async function readMintDecimals(env: AppEnv, mints: string[], signal?: AbortSignal): Promise<Map<string, number>> {
  const accounts = await readAccounts(env, mints, signal)
  return new Map(mints.flatMap((mint, i): [string, number][] => {
    const decimals = (accounts[i]?.data as { parsed?: { info?: { decimals?: unknown } } } | undefined)?.parsed?.info?.decimals
    return typeof decimals === 'number' ? [[mint, decimals]] : []
  }))
}

export async function readBlockhash(env: AppEnv, signal?: AbortSignal): Promise<string> {
  const result = (await solanaCall(env, 'getLatestBlockhash', [{ commitment: 'confirmed' }], signal)) as { value?: { blockhash?: unknown } } | null
  const blockhash = result?.value?.blockhash
  if (!isPubkey(blockhash)) throw new SolanaRpcError('Solana RPC returned no block hash.')
  return blockhash
}
