import { HttpError } from '../http'
import { base64Decode } from '../solana/bytes'
import { normalizeAddress } from './address'
import { SUI_MAINNET_HEX } from './rpc'
import { parseTransactionData, SuiParseError, type SuiTransactionData } from './tx'

/** The `chain` value that selects a Sui mainnet check. */
export const SUI = 'sui'
/**
 * Sui accepts transactions up to 128 KiB. Custos reads up to 48,000 bytes, which fits the API's 64 KiB body limit as
 * base64. Only large package publishes are bigger than that.
 */
export const MAX_SUI_TX_BYTES = 48_000
export const MAX_SUI_TX_BASE64 = 64_000

export interface SuiTx {
  chain: typeof SUI
  /** 0x + 64 lowercase hex. */
  sender: string
  /** The base64 BCS TransactionData, as sent. */
  transaction: string
}

export interface ParsedSui {
  request: SuiTx
  data: SuiTransactionData
}

const FIELDS = new Set(['chain', 'transaction', 'sender'])

/** The 400 for a body that names Sui but does not use the Sui shape. */
export const SUI_SHAPE =
  'A Sui check takes { "chain": "sui", "transaction": "<base64 BCS TransactionData>", "sender": "0x..." } and no chainId.'
const BCS_HINT = 'Send the unsigned TransactionData bytes from tx.build(), with no intent prefix and no signature.'

const isSui = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === SUI

/**
 * True when the body asks for a Sui check: `chain` is Sui, or there is no `chain` and `chainId` is. Route it before
 * the Solana test, which claims every body with a `chain`. parseSuiTx rejects a wrong shape.
 */
export function isSuiBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const { chain, chainId } = body as Record<string, unknown>
  return isSui(chain) || (chain === undefined && isSui(chainId))
}

export function parseSuiTx(body: unknown): ParsedSui {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const record = body as Record<string, unknown>
  if (record.chain !== SUI || record.chainId !== undefined) throw new HttpError(400, SUI_SHAPE)
  for (const key of Object.keys(record)) {
    if (!FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key}. ${SUI_SHAPE}`)
  }
  const sender = normalizeAddress(record.sender)
  if (!sender) throw new HttpError(400, `sender must be a Sui address: 0x and up to 64 hex digits. ${SUI_SHAPE}`)
  if (/^0x0+$/.test(sender)) throw new HttpError(400, 'sender is the zero address.')
  const { transaction } = record
  if (typeof transaction !== 'string' || transaction.length === 0) throw new HttpError(400, `transaction must be a base64 string. ${SUI_SHAPE}`)
  if (transaction.length > MAX_SUI_TX_BASE64) {
    throw new HttpError(400, `transaction is too large for Custos to check (at most ${MAX_SUI_TX_BYTES} bytes, ${MAX_SUI_TX_BASE64} base64 characters).`)
  }
  const bytes = base64Decode(transaction)
  if (!bytes) throw new HttpError(400, `transaction must be standard base64 (with padding). ${SUI_SHAPE}`)
  let data: SuiTransactionData
  try {
    data = parseTransactionData(bytes)
  } catch (err) {
    throw new HttpError(400, `${err instanceof SuiParseError ? err.message : 'transaction could not be parsed.'} ${BCS_HINT}`)
  }
  if (data.sender !== sender) throw new HttpError(400, 'sender must be the sender inside the transaction.')
  if (data.expirationChain !== null && data.expirationChain !== SUI_MAINNET_HEX) {
    throw new HttpError(400, 'transaction is bound to another Sui network. Custos checks Sui mainnet only.')
  }
  return { request: { chain: SUI, sender, transaction }, data }
}
