import { secretField } from '../auth'
import { HttpError } from '../http'
import { KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { WALLET_SENTENCE } from '../messages'
import { tronAddress } from './address'
import { TronParseError } from './proto'
import { parseHex, parseObject, type TronTransaction } from './tx'

/** The `chain` value that selects a Tron mainnet check. EVM checks keep their numeric `chainId`. */
export const TRON = 'tron'
/** Longest hex or JSON string. The API reads bodies of up to 64 KiB. */
export const MAX_TRON_TX = 64_000

export interface ParsedTron {
  tx: TronTransaction
  /** Addresses the caller knows. Never logged. */
  known?: KnownAddresses
}

const TOP_FIELDS = new Set(['chain', 'transaction', 'owner', ...KNOWN_FIELDS])

/** The 400 for a body that names Tron but does not use the Tron shape. */
export const TRON_SHAPE =
  'A Tron check takes { "chain": "tron", "transaction": <the unsigned transaction from TronWeb, or its raw_data_hex>, "owner": "T..." (optional) } and no chainId.'

const isTron = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === TRON

/** True when the body asks for a Tron check. Route it before the Solana test, which claims every body with a `chain`. */
export function isTronBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const { chain, chainId } = body as Record<string, unknown>
  return isTron(chain) || (chain === undefined && isTron(chainId))
}

/**
 * Validates { chain: "tron", transaction, owner? }. `transaction` is the TronWeb object, the same as a JSON string, or the
 * hex of raw_data_hex. `owner` is the wallet the caller means to protect, and must be the owner inside the transaction.
 */
export function parseTronTx(body: unknown): ParsedTron {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const record = body as Record<string, unknown>
  if (record.chain !== TRON || record.chainId !== undefined) throw new HttpError(400, TRON_SHAPE)
  for (const key of Object.keys(record)) {
    if (!TOP_FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key}. A Tron check takes chain, transaction and owner.`)
  }
  let tx: TronTransaction
  try {
    tx = readTransaction(record.transaction)
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, err instanceof TronParseError ? err.message : 'transaction could not be parsed.')
  }
  if (record.owner !== undefined) {
    const owner = tronAddress(record.owner)
    if (owner === null) throw new HttpError(400, 'owner must be a Tron address: T... with a valid checksum, or hex starting with 41.')
    if (owner !== tx.contract.owner) throw new HttpError(400, 'owner must be the owner_address inside the transaction.')
  }
  const known = parseKnownAddresses(record, tronAddress)
  return { tx, ...(known ? { known } : {}) }
}

function readTransaction(raw: unknown): TronTransaction {
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (text.length === 0) throw new HttpError(400, 'transaction is required.')
    if (text.length > MAX_TRON_TX) throw new HttpError(400, `transaction is too large (at most ${MAX_TRON_TX} characters).`)
    if (!text.startsWith('{')) return parseHex(text.replace(/^0x/, ''))
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      throw new HttpError(400, 'transaction must be hex or a JSON object.')
    }
    return readTransaction(parsed)
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, TRON_SHAPE)
  let record = raw as Record<string, unknown>
  // triggerSmartContract() answers { result, transaction }.
  const inner = record.transaction
  if (record.raw_data === undefined && record.raw_data_hex === undefined && inner && typeof inner === 'object' && !Array.isArray(inner)) {
    if (secretField(record)) throw new HttpError(400, `This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
    record = inner as Record<string, unknown>
  }
  if (secretField(record)) throw new HttpError(400, `This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
  return parseObject(record)
}
