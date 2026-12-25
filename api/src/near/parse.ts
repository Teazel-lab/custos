import { secretField } from '../auth'
import { base58Decode } from '../solana/bytes'
import { fromBase64 } from '../ton/cell'
import { HttpError } from '../http'
import { KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { WALLET_SENTENCE } from '../messages'
import { isTestnetId, knownForm } from './account'
import { NearParseError, utf8 } from './borsh'
import { decode, type NearAction, type NearDelegate, type NearSignature, type NearTransaction } from './tx'
import { account, bad, bytesOf, isRecord, noteUnknown, readJsonTransaction, type Json } from './wallet'

/** The `chain` value that selects a NEAR mainnet check. EVM checks keep their numeric `chainId`. */
export const NEAR_CHAIN = 'near'
/** Longest base64 or JSON string. The API reads bodies of up to 64 KiB. */
export const MAX_NEAR_TX = 64_000
/** Transactions a wallet is asked to sign at once. */
export const MAX_TRANSACTIONS = 20
/** Actions in all of them, with the ones inside delegate actions. */
export const MAX_TOTAL_ACTIONS = 200

export type NearRequestType = 'transaction' | 'signed_transaction' | 'transactions' | 'delegate_action' | 'message'

/** NEP-413: a message for an app, signed with a full access key. It has a tag that keeps it from being a transaction. */
export interface NearMessage {
  message: string
  recipient: string
  callbackUrl: string | null
}

export interface ParsedNear {
  type: NearRequestType
  /** The account to protect. Null when neither the input nor the caller names it. */
  signer: string | null
  transactions: NearTransaction[]
  /** Delegate actions that are to be signed themselves, not sent. */
  delegates: { delegate: NearDelegate; signature: NearSignature | null }[]
  message: NearMessage | null
  /** Fields next to the known ones, which a wallet could read and Custos does not. */
  unknownFields: string[]
  /** The input as one string, for the cache key. */
  source: string
  known?: KnownAddresses
}

const TOP_FIELDS = new Set(['chain', 'transaction', 'signerId', 'network', 'networkId', ...KNOWN_FIELDS])
const BATCH_FIELDS = ['signerId', 'transactions', 'network', 'networkId', 'callbackUrl']
const DELEGATES_FIELDS = ['signerId', 'delegateActions', 'network', 'networkId', 'callbackUrl']
const MESSAGE_FIELDS = ['message', 'recipient', 'nonce', 'callbackUrl', 'state', 'signerId', 'accountId', 'network', 'networkId']

/** The 400 for a body that names NEAR but does not use the NEAR shape. */
export const NEAR_SHAPE =
  'A NEAR check takes { "chain": "near", "transaction": <a transaction in base64, { signerId, receiverId, actions }, a list of them, or a signMessage request>, "signerId": "alice.near" (optional) } and no chainId.'

const NO_KEYS = `This API does not accept keys or seeds. ${WALLET_SENTENCE}`

const isNear = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === NEAR_CHAIN

/** True when the body asks for a NEAR check. Route it before the Solana test, which claims every body with a `chain`. */
export function isNearBody(body: unknown): boolean {
  if (!isRecord(body)) return false
  return isNear(body.chain) || (body.chain === undefined && isNear(body.chainId))
}

const KEY_NAMES = new Set(['secretkey', 'secret_key', 'privkey', 'priv_key', 'keypair', 'key_pair', 'extendedsecretkey'])
const KEY_TEXT = /(ed25519|secp256k1|ml-dsa-65):([1-9A-HJ-NP-Za-km-z]{40,6000})/g
const SEED_LENGTHS = new Set([12, 15, 18, 21, 24])
/** A public ML-DSA key is 1952 bytes, and its private key 4032. No other key is this long in base58. */
const LONGEST_SHORT_KEY = 100

/** A NEAR private key looks like a public one with other bytes: 64 for ed25519, 32 for secp256k1. */
export function hasPrivateKey(text: string): boolean {
  return [...text.matchAll(KEY_TEXT)].some(([, type, data]) => {
    if (type === 'ml-dsa-65') return data!.length > 3_000
    if (data!.length > LONGEST_SHORT_KEY) return false
    return base58Decode(data!)?.length === (type === 'ed25519' ? 64 : 32)
  })
}

/** Seed words are 3 to 8 letters long and come in fixed numbers. Any normal sentence of that length has a shorter word. */
function isSeedPhrase(words: unknown[]): boolean {
  return SEED_LENGTHS.has(words.length) && words.every((word) => typeof word === 'string' && /^[a-z]{3,8}$/i.test(word))
}

const isSecretText = (text: string): boolean => hasPrivateKey(text) || isSeedPhrase(text.trim().split(/\s+/, 25))

/** A key or seed under any name, at any depth a request has. What a contract gets may have fields with any name. */
function hasSecret(value: unknown, depth = 0, inArgs = false): boolean {
  if (typeof value === 'string') return isSecretText(value)
  if (!value || typeof value !== 'object' || depth > 12) return false
  if (Array.isArray(value)) return isSeedPhrase(value) || value.some((item) => hasSecret(item, depth + 1, inArgs))
  if (!inArgs && (secretField(value) || Object.keys(value).some((key) => KEY_NAMES.has(key.toLowerCase().replaceAll('-', '_'))))) return true
  return Object.entries(value).some(([key, item]) => hasSecret(item, depth + 1, inArgs || key === 'args'))
}

/** A network can be a name, or the object Wallet Selector has for one. */
function mainnetOnly(record: Json): void {
  for (const value of [record.network, record.networkId]) {
    if (value === undefined || value === null) continue
    const name = isRecord(value) ? value.networkId : value
    if (name !== 'mainnet' && name !== 'near:mainnet') bad('network must be "mainnet". Custos does not check the NEAR testnet or other networks.')
  }
}

/** Validates { chain: "near", transaction, signerId? }. `signerId` must be an account that signs in the transaction, if it names one. */
export function parseNearTx(body: unknown): ParsedNear {
  if (!isRecord(body)) return bad('Body must be a JSON object.')
  if (body.chain !== NEAR_CHAIN || body.chainId !== undefined) return bad(NEAR_SHAPE)
  if (hasSecret(body)) return bad(NO_KEYS)
  for (const key of Object.keys(body)) {
    if (!TOP_FIELDS.has(key)) return bad(`Unknown field ${key.slice(0, 32)}. A NEAR check takes chain, transaction and signerId.`)
  }
  mainnetOnly(body)
  const signer = body.signerId === undefined || body.signerId === null ? null : account(body.signerId, 'signerId')
  let parsed: ParsedNear
  try {
    parsed = readInput(body.transaction, signer)
  } catch (err) {
    if (err instanceof HttpError) throw err
    return bad(err instanceof NearParseError ? err.message : 'transaction could not be parsed.')
  }
  const known = parseKnownAddresses(body, knownForm)
  return { ...finish(parsed, signer), ...(known ? { known } : {}) }
}

/** What has to hold for every form of the input. */
function finish(parsed: ParsedNear, wanted: string | null): ParsedNear {
  const { transactions, delegates } = parsed
  const all = [...transactions.flatMap((tx) => tx.actions), ...delegates.flatMap(({ delegate }) => delegate.actions)]
  const inner = all.flatMap((action) => (action.type === 'Delegate' ? [action.delegate] : []))
  const actions = [...all, ...inner.flatMap((delegate) => delegate.actions)]
  if (actions.length > MAX_TOTAL_ACTIONS) return bad(`Custos reads at most ${MAX_TOTAL_ACTIONS} actions in one request.`)
  if (transactions.some((tx) => tx.actions.length === 0) || [...delegates.map((item) => item.delegate), ...inner].some((delegate) => delegate.actions.length === 0)) return bad('The transaction has no actions.')
  const signers = new Set([...transactions.map((tx) => tx.signer), ...delegates.map((item) => item.delegate.sender)])
  if (signers.size > 1) return bad('Every transaction in a batch must have the same signerId.')
  const named = [...signers][0] ?? parsed.signer
  // Whoever signed a delegate action inside a transaction can be the one to protect, and not the relayer that sends it.
  if (wanted !== null && named !== null && wanted !== named && !inner.some((delegate) => delegate.sender === wanted)) return bad('signerId must be an account that signs in the transaction.')
  const accounts = [...signers, ...transactions.map((tx) => tx.receiver), ...[...delegates.map((item) => item.delegate), ...inner].flatMap((item) => [item.sender, item.receiver])]
  if (accounts.some((id) => id !== null && isTestnetId(id))) return bad('This transaction is for the NEAR testnet. Custos checks mainnet only.')
  if (actions.some(leaksKey)) return bad(`${NO_KEYS} The arguments of a call hold a private key, and signing it would publish the key.`)
  return { ...parsed, signer: wanted ?? named }
}

function leaksKey(action: NearAction): boolean {
  return action.type === 'FunctionCall' && hasPrivateKey(utf8(action.args) ?? '')
}

const EMPTY = { transactions: [], delegates: [], message: null, unknownFields: [] }

function readInput(input: unknown, signer: string | null): ParsedNear {
  if (typeof input === 'string') {
    const text = input.trim()
    if (text.length === 0) return bad('transaction is required.')
    if (text.length > MAX_NEAR_TX) return bad(`transaction is too large (at most ${MAX_NEAR_TX} characters).`)
    if (!/^[[{]/.test(text)) return { ...EMPTY, ...fromBytes(text), source: text }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return bad('transaction must be a NEAR transaction in base64, or JSON.')
    }
    if (hasSecret(parsed)) return bad(NO_KEYS)
    return readInput(parsed, signer)
  }
  if (Array.isArray(input)) return { ...batch(input, signer, new Set()), source: JSON.stringify(input) }
  if (!isRecord(input)) return bad(NEAR_SHAPE)
  mainnetOnly(input)
  const unknown = new Set<string>()
  const source = JSON.stringify(input)
  const from = input.signerId === undefined || input.signerId === null ? signer : account(input.signerId, 'signerId')
  if (input.message !== undefined) return { ...EMPTY, ...messageRequest(input, unknown), source, unknownFields: [...unknown] }
  if (input.transactions !== undefined) {
    noteUnknown(input, BATCH_FIELDS, unknown)
    if (!Array.isArray(input.transactions)) return bad('transactions must be a list.')
    return { ...batch(input.transactions, from, unknown), source }
  }
  if (input.delegateActions !== undefined) {
    noteUnknown(input, DELEGATES_FIELDS, unknown)
    if (from === null) return bad('A signDelegateActions request needs a signerId.')
    const list = listed(input.delegateActions, 'delegateActions').map((entry, i) => readJsonTransaction(entry, `delegateActions[${i}].`, from, true, unknown))
    const delegates = list.map((tx) => ({ delegate: { version: 1 as const, sender: tx.signer!, receiver: tx.receiver, actions: tx.actions, key: tx.key, maxBlockHeight: null }, signature: null }))
    return { ...EMPTY, type: 'delegate_action', signer: from, delegates, source, unknownFields: [...unknown] }
  }
  const tx = readJsonTransaction(input, '', from, false, unknown)
  return { ...EMPTY, type: 'transaction', signer: tx.signer, transactions: [tx], source, unknownFields: [...unknown] }
}

function listed(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TRANSACTIONS) return bad(`${name} must be a list of 1 to ${MAX_TRANSACTIONS}.`)
  return value
}

/** Several transactions for one signature request. Each one is base64 or an object. */
function batch(input: unknown[], signer: string | null, unknown: Set<string>): Omit<ParsedNear, 'source'> {
  const transactions = listed(input, 'transactions').map((entry, i): NearTransaction => {
    if (isRecord(entry)) mainnetOnly(entry)
    if (typeof entry !== 'string') return readJsonTransaction(entry, `transactions[${i}].`, signer, false, unknown)
    const { transactions: found } = fromBytes(entry.trim())
    return found[0] ?? bad(`transactions[${i}] must be a transaction. Send a message or a delegate action on its own.`)
  })
  return { ...EMPTY, type: 'transactions', signer: transactions[0]!.signer, transactions, unknownFields: [...unknown] }
}

function fromBytes(text: string): Omit<ParsedNear, 'source' | 'unknownFields'> {
  const bytes = fromBase64(text)
  if (!bytes || bytes.length === 0) return bad('transaction must be a NEAR transaction in base64, or JSON.')
  const found = decode(bytes)
  if (found.kind === 'message') {
    if (isSecretText(found.message)) return bad(NO_KEYS)
    return { ...EMPTY, type: 'message', signer: null, message: { message: found.message, recipient: found.recipient, callbackUrl: found.callbackUrl } }
  }
  if (found.kind === 'delegate') return { ...EMPTY, type: 'delegate_action', signer: found.delegate.sender, delegates: [{ delegate: found.delegate, signature: found.signature }] }
  return { ...EMPTY, type: found.tx.signature ? 'signed_transaction' : 'transaction', signer: found.tx.signer, transactions: [found.tx] }
}

function messageRequest(input: Json, unknown: Set<string>): Pick<ParsedNear, 'type' | 'signer' | 'message'> {
  noteUnknown(input, MESSAGE_FIELDS, unknown)
  const { message, recipient, nonce, callbackUrl } = input
  if (typeof message !== 'string') return bad('message must be text.')
  if (typeof recipient !== 'string' || recipient.length === 0) return bad('A signMessage request needs a recipient.')
  const raw = typeof nonce === 'string' && /^[0-9a-f]{64}$/i.test(nonce) ? nonce.length / 2 : bytesOf(nonce)?.length
  if (raw !== 32) return bad('nonce must be 32 bytes: a list of numbers, base64 or hex.')
  if (callbackUrl !== undefined && callbackUrl !== null && typeof callbackUrl !== 'string') return bad('callbackUrl must be text.')
  const signer = input.signerId ?? input.accountId
  return {
    type: 'message', signer: signer === undefined || signer === null ? null : account(signer, 'signerId'),
    message: { message, recipient, callbackUrl: callbackUrl ?? null },
  }
}
