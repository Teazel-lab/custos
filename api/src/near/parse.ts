import { secretField } from '../auth'
import { fromBase64 } from '../ton/cell'
import { HttpError } from '../http'
import { KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { WALLET_SENTENCE } from '../messages'
import { isTestnetId, knownForm } from './account'
import { looseText, NearParseError, utf8 } from './borsh'
import { hasPrivateKey, hasSeedInBorsh, isSecretText, isSeedPhrase, type KeyScan } from './secrets'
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
  /**
   * Only the JSON of the request names the signer, and the caller does not. Whoever built the JSON chose that name, and wallets
   * that ignore it sign with the connected account, so nothing may count as safe or as the user's own because of it. In Borsh
   * the signer is a part of the bytes that are signed.
   */
  isClaimed: boolean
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

/** What a reader finds. `isJson` is true when at least one part of it was JSON. */
type Read = Omit<ParsedNear, 'isClaimed' | 'known'> & { isJson: boolean }

const TOP_FIELDS = new Set(['chain', 'transaction', 'signerId', 'network', 'networkId', ...KNOWN_FIELDS])
const BATCH_FIELDS = ['signerId', 'transactions', 'network', 'networkId', 'callbackUrl']
const DELEGATES_FIELDS = ['signerId', 'delegateActions', 'network', 'networkId', 'callbackUrl']
const MESSAGE_FIELDS = ['message', 'recipient', 'nonce', 'callbackUrl', 'state', 'signerId', 'accountId', 'network', 'networkId']

/** The 400 for a body that names NEAR but does not use the NEAR shape. */
export const NEAR_SHAPE =
  'A NEAR check takes { "chain": "near", "transaction": <a transaction in base64, { signerId, receiverId, actions }, a list of them, or a signMessage request>, "signerId": "alice.near" (the connected account, always send it with JSON) } and no chainId.'

const NO_KEYS = `This API does not accept keys or seeds. ${WALLET_SENTENCE}`

const isNear = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === NEAR_CHAIN

/** True when the body asks for a NEAR check. Route it before the Solana test, which claims every body with a `chain`. */
export function isNearBody(body: unknown): boolean {
  if (!isRecord(body)) return false
  return isNear(body.chain) || (body.chain === undefined && isNear(body.chainId))
}

const KEY_NAMES = new Set(['secretkey', 'secret_key', 'privkey', 'priv_key', 'keypair', 'key_pair', 'extendedsecretkey'])

/** A key or seed under any name, at any depth a request has. What a contract gets may have fields with any name. */
function hasSecret(value: unknown, scan: KeyScan, depth = 0, inArgs = false): boolean {
  if (typeof value === 'string') return isSecretText(value, scan)
  if (!value || typeof value !== 'object' || depth > 12) return false
  if (Array.isArray(value)) return isSeedPhrase(value) || value.some((item) => hasSecret(item, scan, depth + 1, inArgs))
  if (!inArgs && (secretField(value) || Object.keys(value).some((key) => KEY_NAMES.has(key.toLowerCase().replaceAll('-', '_'))))) return true
  return Object.entries(value).some(([key, item]) => hasSecret(item, scan, depth + 1, inArgs || key === 'args'))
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
  const scan: KeyScan = new Map()
  if (hasSecret(body, scan)) return bad(NO_KEYS)
  for (const key of Object.keys(body)) {
    if (!TOP_FIELDS.has(key)) return bad(`Unknown field ${key.slice(0, 32)}. A NEAR check takes chain, transaction and signerId.`)
  }
  mainnetOnly(body)
  const signer = body.signerId === undefined || body.signerId === null ? null : account(body.signerId, 'signerId')
  let parsed: Read
  try {
    parsed = readInput(body.transaction, signer, scan)
  } catch (err) {
    if (err instanceof HttpError) throw err
    return bad(err instanceof NearParseError ? err.message : 'transaction could not be parsed.')
  }
  const known = parseKnownAddresses(body, knownForm)
  return { ...finish(parsed, signer, scan), ...(known ? { known } : {}) }
}

/** What has to hold for every form of the input. */
function finish({ isJson, ...parsed }: Read, wanted: string | null, scan: KeyScan): ParsedNear {
  const { transactions, delegates } = parsed
  const all = [...transactions.flatMap((tx) => tx.actions), ...delegates.flatMap(({ delegate }) => delegate.actions)]
  const inner = all.flatMap((action) => (action.type === 'Delegate' ? [action.delegate] : []))
  const actions = [...all, ...inner.flatMap((delegate) => delegate.actions)]
  if (actions.length > MAX_TOTAL_ACTIONS) return bad(`Custos reads at most ${MAX_TOTAL_ACTIONS} actions in one request.`)
  if (transactions.some((tx) => tx.actions.length === 0) || [...delegates.map((item) => item.delegate), ...inner].some((delegate) => delegate.actions.length === 0)) return bad('The transaction has no actions.')
  const signers = new Set([...transactions.map((tx) => tx.signer), ...delegates.map((item) => item.delegate.sender)])
  if (signers.size > 1) return bad('Every transaction in a batch must have the same signerId.')
  const named = [...signers][0] ?? parsed.signer
  // Whoever signed a delegate action inside a transaction can be the one to protect, and not the relayer that sends it. In JSON
  // both names are only claims, and a made up delegate action would turn a drain of the user into a payment of somebody else.
  const isRelayed = !isJson && inner.some((delegate) => delegate.sender === wanted)
  if (wanted !== null && named !== null && wanted !== named && !isRelayed) return bad('signerId must be an account that signs in the transaction.')
  const accounts = [...signers, ...transactions.map((tx) => tx.receiver), ...[...delegates.map((item) => item.delegate), ...inner].flatMap((item) => [item.sender, item.receiver])]
  if (accounts.some((id) => id !== null && isTestnetId(id))) return bad('This transaction is for the NEAR testnet. Custos checks mainnet only.')
  if (actions.some((action) => leaksSecret(action, scan))) return bad(`${NO_KEYS} The arguments of a call hold a private key or a seed phrase, and signing it would publish it.`)
  return { ...parsed, signer: wanted ?? named, isClaimed: isJson && wanted === null && named !== null }
}

/** A key or seed phrase in the bytes a contract gets: in JSON, in plain text, or in Borsh. */
function leaksSecret(action: NearAction, scan: KeyScan): boolean {
  if (action.type !== 'FunctionCall') return false
  if (hasPrivateKey(looseText(action.args), scan) || hasSeedInBorsh(action.args)) return true
  const text = utf8(action.args)
  return text !== null && hasSecret(jsonOr(text), scan, 0, true)
}

/** The value of JSON text, and any other text as it is. */
function jsonOr(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

const EMPTY = { isJson: false, transactions: [], delegates: [], message: null, unknownFields: [] }

function readInput(input: unknown, signer: string | null, scan: KeyScan): Read {
  if (typeof input === 'string') {
    const text = input.trim()
    if (text.length === 0) return bad('transaction is required.')
    if (text.length > MAX_NEAR_TX) return bad(`transaction is too large (at most ${MAX_NEAR_TX} characters).`)
    if (!/^[[{]/.test(text)) return { ...EMPTY, ...fromBytes(text, scan), source: text }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return bad('transaction must be a NEAR transaction in base64, or JSON.')
    }
    if (hasSecret(parsed, scan)) return bad(NO_KEYS)
    return readInput(parsed, signer, scan)
  }
  if (Array.isArray(input)) return { ...batch(input, signer, new Set(), scan), source: JSON.stringify(input) }
  if (!isRecord(input)) return bad(NEAR_SHAPE)
  mainnetOnly(input)
  const unknown = new Set<string>()
  const source = JSON.stringify(input)
  const outer = input.signerId === undefined || input.signerId === null ? null : account(input.signerId, 'signerId')
  const from = outer ?? signer
  if (input.message !== undefined) return { ...EMPTY, isJson: true, ...messageRequest(input, unknown), source, unknownFields: [...unknown] }
  if (input.transactions !== undefined) {
    noteUnknown(input, BATCH_FIELDS, unknown)
    if (!Array.isArray(input.transactions)) return bad('transactions must be a list.')
    const found = batch(input.transactions, from, unknown, scan)
    oneSigner(outer, found.transactions.map((tx) => tx.signer), 'transactions')
    return { ...found, source }
  }
  if (input.delegateActions !== undefined) {
    noteUnknown(input, DELEGATES_FIELDS, unknown)
    if (from === null) return bad('A signDelegateActions request needs a signerId.')
    const list = listed(input.delegateActions, 'delegateActions').map((entry, i) => {
      if (isRecord(entry)) mainnetOnly(entry)
      return readJsonTransaction(entry, `delegateActions[${i}].`, from, true, unknown)
    })
    oneSigner(outer, list.map((tx) => tx.signer), 'delegateActions')
    const delegates = list.map((tx) => ({ delegate: { version: 1 as const, sender: tx.signer!, receiver: tx.receiver, actions: tx.actions, key: tx.key, maxBlockHeight: null }, signature: null }))
    return { ...EMPTY, isJson: true, type: 'delegate_action', signer: from, delegates, source, unknownFields: [...unknown] }
  }
  const tx = readJsonTransaction(input, '', from, false, unknown)
  return { ...EMPTY, isJson: true, type: 'transaction', signer: tx.signer, transactions: [tx], source, unknownFields: [...unknown] }
}

/**
 * The signerId around a list is the account a wallet signs with. In the types of NEAR Connect the entries have none, so a wallet
 * can ignore one that is there. Taking it for the signer would judge the request for an account that does not sign it.
 */
function oneSigner(outer: string | null, signers: (string | null)[], name: string): void {
  const i = outer === null ? -1 : signers.findIndex((signer) => signer !== outer)
  if (i >= 0) bad(`${name}[${i}] has another signer than the signerId of the request. A wallet signs all of them with one account, so both must be the same.`)
}

function listed(value: unknown, name: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_TRANSACTIONS) return bad(`${name} must be a list of 1 to ${MAX_TRANSACTIONS}.`)
  return value
}

/** Several transactions for one signature request. Each one is base64 or an object. */
function batch(input: unknown[], signer: string | null, unknown: Set<string>, scan: KeyScan): Omit<Read, 'source'> {
  const transactions = listed(input, 'transactions').map((entry, i): NearTransaction => {
    if (isRecord(entry)) mainnetOnly(entry)
    if (typeof entry !== 'string') return readJsonTransaction(entry, `transactions[${i}].`, signer, false, unknown)
    const { transactions: found } = fromBytes(entry.trim(), scan)
    return found[0] ?? bad(`transactions[${i}] must be a transaction. Send a message or a delegate action on its own.`)
  })
  return { ...EMPTY, isJson: input.some((entry) => typeof entry !== 'string'), type: 'transactions', signer: transactions[0]!.signer, transactions, unknownFields: [...unknown] }
}

function fromBytes(text: string, scan: KeyScan): Omit<Read, 'source' | 'unknownFields'> {
  const bytes = fromBase64(text)
  if (!bytes || bytes.length === 0) return bad('transaction must be a NEAR transaction in base64, or JSON.')
  const found = decode(bytes)
  if (found.kind === 'message') {
    if (isSecretText(found.message, scan)) return bad(NO_KEYS)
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
