import { secretField } from '../auth'
import { HttpError } from '../http'
import { KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { WALLET_SENTENCE } from '../messages'
import { isSeedPhrase } from '../near/secrets'
import { fromBase64 } from '../ton/cell'
import { MAINNET_PASSPHRASE } from './assets'
import { isSecretText } from './secrets'
import { addressOf } from './strkey'
import { decode, type Envelope } from './tx'
import { StellarParseError } from './xdr'

/** The `chain` value that selects a Stellar mainnet check. EVM checks keep their numeric `chainId`. */
export const STELLAR_CHAIN = 'stellar'
/** Longest base64, JSON or URI. The API reads bodies of up to 64 KiB. */
export const MAX_STELLAR_TX = 64_000

export type StellarRequestType = 'transaction' | 'signed_transaction' | 'fee_bump' | 'signed_fee_bump'

export interface ParsedStellar {
  type: StellarRequestType
  envelope: Envelope
  /**
   * The account to protect, as the caller names it. Null when the caller does not. A name inside the request comes from
   * whoever built it, so it is only a claim.
   */
  signer: string | null
  /** The account the request itself says should sign, when the caller names nobody. */
  claimed: string | null
  /** Fields next to the known ones, which a wallet could read and Custos does not. */
  unknownFields: string[]
  /** A payment link that lets the wallet replace parts of the transaction before it signs. */
  isTemplate: boolean
  /** The input as one string, for the cache key. */
  source: string
  known?: KnownAddresses
}

type Json = Record<string, unknown>
type Read = Pick<ParsedStellar, 'envelope' | 'claimed' | 'unknownFields' | 'isTemplate'>

/** All three mean the account to protect. */
export const SIGNER_FIELDS = ['signer', 'from', 'account'] as const
const NETWORK_FIELDS = ['network', 'networkPassphrase', 'network_passphrase'] as const
/** Next to the XDR, wallets and WalletConnect also write the network as stellar:pubnet or stellar:testnet. */
const CHAIN_FIELDS = ['chainId', 'chain'] as const
const TOP_FIELDS = new Set<string>(['chain', 'transaction', ...SIGNER_FIELDS, ...NETWORK_FIELDS, ...KNOWN_FIELDS])
/** What dApps and wallet kits put around the XDR. */
const XDR_FIELDS = ['xdr', 'transactionXdr', 'envelope_xdr', 'transaction'] as const
const CLAIM_FIELDS = ['address', 'accountToSign', 'publicKey', 'pubkey', ...SIGNER_FIELDS] as const
const OBJECT_FIELDS = new Set<string>([...XDR_FIELDS, ...CLAIM_FIELDS, ...NETWORK_FIELDS, ...CHAIN_FIELDS, 'submit', 'submitUrl', 'description', 'path'])
const URI_FIELDS = new Set(['xdr', 'pubkey', 'network_passphrase', 'replace', 'callback', 'chain', 'msg', 'origin_domain', 'signature'])

/** The 400 for a body that names Stellar but does not use the Stellar shape. */
export const STELLAR_SHAPE =
  'A Stellar check takes { "chain": "stellar", "transaction": <the transaction envelope in base64 XDR, a web+stellar:tx link, or { xdr, networkPassphrase }>, "signer": "G..." (the connected account, always send it) } and no chainId.'

const NO_KEYS = `This API does not accept keys or seeds. ${WALLET_SENTENCE}`

const bad = (message: string): never => {
  throw new HttpError(400, message)
}
const isRecord = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value)
const isStellar = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === STELLAR_CHAIN

/** True when the body asks for a Stellar check. Route it before the Solana test, which claims every body with a `chain`. */
export function isStellarBody(body: unknown): boolean {
  if (!isRecord(body)) return false
  return isStellar(body.chain) || (body.chain === undefined && isStellar(body.chainId))
}

const KEY_NAMES = new Set(['secretkey', 'secret_key', 'secretseed', 'secret_seed', 'privkey', 'priv_key', 'keypair', 'key_pair'])

/** A key or seed under any name, at any depth. */
function hasSecret(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return isSecretText(value)
  if (!value || typeof value !== 'object' || depth > 12) return false
  if (Array.isArray(value)) return isSeedPhrase(value) || value.some((item) => hasSecret(item, depth + 1))
  if (secretField(value) || Object.keys(value).some((key) => KEY_NAMES.has(key.toLowerCase().replaceAll('-', '_')))) return true
  return Object.values(value).some((item) => hasSecret(item, depth + 1))
}

const MAINNET_NAMES = new Set(['public', 'mainnet', 'pubnet', 'stellar:pubnet', 'stellar:public', 'stellar', MAINNET_PASSPHRASE.toLowerCase()])

/** The network is not part of a transaction, only of its signature. So a wrong name here is the only hint there is. */
function mainnetOnly(record: Json, fields: readonly string[] = NETWORK_FIELDS): void {
  for (const field of fields) {
    const value = record[field]
    if (value === undefined || value === null || (typeof value === 'string' && MAINNET_NAMES.has(value.trim().toLowerCase()))) continue
    bad(`${field} must be the Stellar public network. Custos does not check testnet, futurenet or other networks.`)
  }
}

/** The one account that all given fields name. */
function accountIn(record: Json, fields: readonly string[], where: string): string | null {
  const found = new Set<string>()
  for (const field of fields) {
    const value = record[field]
    if (value === undefined || value === null) continue
    const id = typeof value === 'string' ? addressOf(value.trim()) : null
    if (id === null) return bad(`${field} must be a Stellar address (G..., M... or C...) with a valid checksum.`)
    found.add(id)
  }
  return found.size > 1 ? bad(`${where} names two different accounts. Send only the account that signs.`) : [...found][0] ?? null
}

/** Validates { chain: "stellar", transaction, signer? }. */
export function parseStellarTx(body: unknown): ParsedStellar {
  if (!isRecord(body)) return bad('Body must be a JSON object.')
  if (body.chain !== STELLAR_CHAIN || body.chainId !== undefined) return bad(STELLAR_SHAPE)
  if (hasSecret(body)) return bad(NO_KEYS)
  for (const key of Object.keys(body)) {
    if (!TOP_FIELDS.has(key)) return bad(`Unknown field ${key.slice(0, 32)}. A Stellar check takes chain, transaction and signer.`)
  }
  mainnetOnly(body)
  const signer = accountIn(body, SIGNER_FIELDS, 'The request')
  let read: Read
  try {
    read = readInput(body.transaction)
  } catch (err) {
    if (err instanceof HttpError) throw err
    return bad(err instanceof StellarParseError ? err.message : 'transaction could not be parsed.')
  }
  if (signer !== null && read.claimed !== null && read.claimed !== signer) return bad('signer is not the account the request asks to sign. Both must be the same.')
  const { envelope } = read
  const isSigned = envelope.tx.signatures.length > 0 || (envelope.feeBump?.signatures.length ?? 0) > 0
  const known = parseKnownAddresses(body, addressOf)
  return {
    ...read,
    type: envelope.feeBump ? (isSigned ? 'signed_fee_bump' : 'fee_bump') : isSigned ? 'signed_transaction' : 'transaction',
    signer,
    claimed: signer === null ? read.claimed : null,
    source: typeof body.transaction === 'string' ? body.transaction : JSON.stringify(body.transaction),
    ...(known ? { known } : {}),
  }
}

function readInput(input: unknown): Read {
  if (isRecord(input)) return fromObject(input)
  if (typeof input !== 'string') return bad(STELLAR_SHAPE)
  const text = input.trim()
  if (text.length === 0) return bad('transaction is required.')
  if (text.length > MAX_STELLAR_TX) return bad(`transaction is too large (at most ${MAX_STELLAR_TX} characters).`)
  if (/^web\+stellar:/i.test(text)) return fromUri(text)
  if (!text.startsWith('{')) return { envelope: fromXdr(text), claimed: null, unknownFields: [], isTemplate: false }
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return bad('transaction must be a Stellar transaction in base64 XDR, a web+stellar:tx link, or JSON.')
  }
  if (hasSecret(parsed)) return bad(NO_KEYS)
  return isRecord(parsed) ? fromObject(parsed) : bad(STELLAR_SHAPE)
}

function fromXdr(text: string): Envelope {
  const bytes = fromBase64(text)
  if (!bytes || bytes.length === 0) return bad('transaction must be a Stellar transaction in base64 XDR, a web+stellar:tx link, or JSON.')
  return decode(bytes)
}

/** { xdr, networkPassphrase, address }, as wallet kits and WalletConnect pass it on. */
function fromObject(input: Json): Read {
  mainnetOnly(input, [...NETWORK_FIELDS, ...CHAIN_FIELDS])
  const given = XDR_FIELDS.flatMap((field) => (input[field] === undefined ? [] : [input[field]]))
  const [xdr] = given
  if (given.length !== 1 || typeof xdr !== 'string') return bad('A transaction object needs exactly one xdr field with base64 text.')
  return {
    envelope: fromXdr(xdr.trim()), claimed: accountIn(input, CLAIM_FIELDS, 'transaction'), isTemplate: false,
    unknownFields: Object.keys(input).filter((key) => !OBJECT_FIELDS.has(key)).map((key) => key.replace(/[^\w.-]/g, '').slice(0, 32)),
  }
}

/** A SEP-7 link: web+stellar:tx?xdr=... */
function fromUri(text: string): Read {
  const [head, query = ''] = [text.slice(0, text.indexOf('?')), text.slice(text.indexOf('?') + 1)]
  if (!text.includes('?') || !/^web\+stellar:(?:\/\/)?tx$/i.test(head)) return bad('Custos reads web+stellar:tx links only. A web+stellar:pay link holds no transaction yet, so check the transaction your wallet builds from it.')
  const params = new URLSearchParams(query)
  const record: Json = {}
  for (const [key, value] of params) {
    if (Object.hasOwn(record, key)) return bad('The link holds the same field twice.')
    if (isSecretText(value)) return bad(NO_KEYS)
    record[key] = value
  }
  // In a link, `chain` is another link and not a network.
  mainnetOnly(record, [...NETWORK_FIELDS, 'chainId'])
  if (typeof record.xdr !== 'string') return bad('The link has no xdr.')
  return {
    // A plus sign that was not escaped comes out as a space.
    envelope: fromXdr(record.xdr.trim().replaceAll(' ', '+')), claimed: accountIn(record, ['pubkey'], 'The link'), isTemplate: record.replace !== undefined && record.replace !== '',
    unknownFields: Object.keys(record).filter((key) => !URI_FIELDS.has(key)).map((key) => key.replace(/[^\w.-]/g, '').slice(0, 32)),
  }
}
