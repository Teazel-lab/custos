import { secretField } from '../auth'
import { HttpError } from '../http'
import { KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { WALLET_SENTENCE } from '../messages'
import { friendly, mainnetAddress, parseAddress, workchainOf } from './address'
import { Builder, parseRoot, Slice, toBase64, toBoc, TonParseError, type Cell } from './cell'
import { readMessage, readStateInit, type InternalMessage, type StateInit, type TonMessage } from './tlb'
import { bodyReader } from './body'
import { readBatch, readRequests, V5_INTERNAL, withoutSignature, type Control, type WalletRequest } from './wallet'

/** The `chain` value that selects a TON mainnet check. EVM checks keep their numeric `chainId`. */
export const TON = 'ton'
/** Longest BOC or JSON string. The API reads bodies of up to 64 KiB. */
export const MAX_TON_TX = 64_000
/** v5 and highload wallets send up to 255 messages, and older ones 4. */
export const MAX_MESSAGES = 255

export type TonRequestType = 'ton_connect' | 'sign_message' | 'external_message' | 'internal_message' | 'wallet_request'

/** One message the wallet would send. */
export interface TonSend {
  /** Null for a jetton item until the jetton wallet is known, and when the message has no receiver. */
  to: string | null
  value: bigint
  bounce: boolean
  /** Null when the input does not say. */
  mode: number | null
  body: Cell | null
  init: StateInit | null
  /** The cell `init` was read from, for the simulation. */
  initCell?: Cell
  extra: [id: string, amount: bigint][]
  /** The jetton master of a TON Connect jetton item. */
  master?: string
  /** False when the message itself could not be read. */
  readable: boolean
}

export interface ParsedTon {
  type: TonRequestType
  /** The wallet that would sign, raw. Null when neither the input nor the caller names it. */
  sender: string | null
  sends: TonSend[]
  controls: Control[]
  /** The decoded wallet request. Null for TON Connect and a single internal message. */
  request: WalletRequest | null
  /** An external message whose body is not in the form of a wallet Custos knows. */
  unknownRequest: boolean
  /** Code and data the external message brings to its own address. */
  deploy: StateInit | null
  validUntil: number | null
  /** The external message as base64, for the simulation, with zeros for the signature. Null when Custos cannot tell where that is. */
  boc: string | null
  /** Fields next to the known ones, which a wallet could read and Custos does not. */
  unknownFields: string[]
  /** How the caller wrote each address, by raw address. True is bounceable. */
  forms: Map<string, boolean>
  /** The input as one string, for the cache key. */
  source: string
  known?: KnownAddresses
}

const TOP_FIELDS = new Set(['chain', 'transaction', 'wallet', ...KNOWN_FIELDS])
const TX_FIELDS = new Set(['valid_until', 'validUntil', 'network', 'from', 'messages', 'items'])
const MESSAGE_FIELDS = new Set(['address', 'amount', 'payload', 'stateInit', 'state_init', 'extra_currency', 'extraCurrency'])
const TRANSFER_FIELDS = ['attachAmount', 'queryId', 'responseDestination', 'customPayload', 'forwardAmount', 'forwardPayload']
const JETTON_FIELDS = new Set(['type', 'master', 'destination', 'amount', ...TRANSFER_FIELDS])
const NFT_FIELDS = new Set(['type', 'nftAddress', 'newOwner', ...TRANSFER_FIELDS])
const MAINNET = '-239'
/** What a wallet attaches to a token transfer when the request leaves it out. An estimate: wallets choose it themselves. */
const DEFAULT_ATTACH = 50_000_000n

/** The 400 for a body that names TON but does not use the TON shape. */
export const TON_SHAPE =
  'A TON check takes { "chain": "ton", "transaction": <a TON Connect request, or a message BOC in base64 or hex>, "wallet": "UQ..." (optional) } and no chainId.'

const bad = (message: string): never => {
  throw new HttpError(400, message)
}

const isTon = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === TON
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

/** True when the body asks for a TON check. Route it before the Solana test, which claims every body with a `chain`. */
export function isTonBody(body: unknown): boolean {
  if (!isRecord(body)) return false
  return isTon(body.chain) || (body.chain === undefined && isTon(body.chainId))
}

/** Names the shared list does not have: TON libraries call the key pair { publicKey, secretKey }. */
const KEY_NAMES = new Set(['secretkey', 'secret_key', 'privkey', 'priv_key', 'keypair', 'key_pair'])

/** A key or seed under any name, at any depth a request has. */
function hasSecret(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return /^\s*(?:[a-z]+\s+){11,}[a-z]+\s*$/i.test(value)
  if (!value || typeof value !== 'object' || depth > 8) return false
  if (Array.isArray(value)) {
    // A seed phrase as a list of words.
    if (value.length >= 12 && value.every((item) => typeof item === 'string' && /^[a-z]{2,12}$/i.test(item))) return true
    return value.some((item) => hasSecret(item, depth + 1))
  }
  if (secretField(value) || Object.keys(value).some((key) => KEY_NAMES.has(key.toLowerCase().replaceAll('-', '_')))) return true
  return Object.values(value).some((item) => hasSecret(item, depth + 1))
}

/** Validates { chain: "ton", transaction, wallet? }. `wallet` must be the sender the transaction names, if it names one. */
export function parseTonTx(body: unknown): ParsedTon {
  if (!isRecord(body)) return bad('Body must be a JSON object.')
  if (body.chain !== TON || body.chainId !== undefined) return bad(TON_SHAPE)
  for (const key of Object.keys(body)) {
    if (!TOP_FIELDS.has(key)) return bad(`Unknown field ${key.slice(0, 32)}. A TON check takes chain, transaction and wallet.`)
  }
  let wallet: string | null = null
  const forms = new Map<string, boolean>()
  if (body.wallet !== undefined) wallet = address(body.wallet, 'wallet', forms, false)
  let parsed: ParsedTon
  try {
    parsed = readTransaction(body.transaction, wallet, forms)
  } catch (err) {
    if (err instanceof HttpError) throw err
    return bad(err instanceof TonParseError ? err.message : 'transaction could not be parsed.')
  }
  if (wallet !== null && parsed.sender !== null && wallet !== parsed.sender) return bad('wallet must be the sender inside the transaction.')
  if (parsed.request?.networkId === -3) return bad('This request is for the TON testnet. Custos checks mainnet only.')
  const known = parseKnownAddresses(body, (entry) => knownForm(entry))
  const sender = parsed.sender ?? wallet
  const { sends, controls } = unfold(parsed.sends, parsed.controls, sender)
  for (const [raw, form] of parsed.forms) if (!forms.has(raw)) forms.set(raw, form)
  // A message in a bag of cells has no spelling, but it says whether it is bounceable.
  for (const send of sends) if (send.to !== null && !forms.has(send.to)) forms.set(send.to, send.bounce)
  return { ...parsed, sender, sends, controls, forms, ...(known ? { known } : {}) }
}

/** Known addresses are compared in the form wallets show for people: not bounceable. */
export function knownForm(entry: string): string | null {
  const raw = mainnetAddress(entry)
  return raw === null ? null : friendly(raw, false)
}

function readTransaction(input: unknown, wallet: string | null, forms: Map<string, boolean>): ParsedTon {
  if (typeof input !== 'string') {
    if (!isRecord(input)) return bad(TON_SHAPE)
    if (hasSecret(input)) return bad(`This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
    return connectRequest(input, wallet, forms)
  }
  const text = input.trim()
  if (text.length === 0) return bad('transaction is required.')
  if (text.length > MAX_TON_TX) return bad(`transaction is too large (at most ${MAX_TON_TX} characters).`)
  if (hasSecret(text)) return bad(`This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
  if (text.startsWith('{')) {
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return bad('transaction must be a BOC in base64 or hex, or a TON Connect request as JSON.')
    }
    return readTransaction(parsed, wallet, forms)
  }
  return bocRequest(text, wallet)
}

function address(input: unknown, name: string, forms: Map<string, boolean>, bounceable: boolean): string {
  const found = parseAddress(typeof input === 'string' ? input.trim() : input)
  if (!found) return bad(`${name} must be a TON address: UQ... or EQ... with a valid checksum, or raw like 0:<64 hex digits>.`)
  if (found.testOnly) return bad(`${name} is marked for the TON testnet. Custos checks mainnet only.`)
  if (!forms.has(found.raw)) forms.set(found.raw, found.bounceable ?? bounceable)
  return found.raw
}

function amount(input: unknown, name: string): bigint {
  const text = typeof input === 'number' && Number.isSafeInteger(input) ? String(input) : input
  if (typeof text !== 'string' || !/^\d{1,40}$/.test(text)) return bad(`${name} must be a whole number of the smallest unit, as a decimal string.`)
  const value = BigInt(text)
  return value < 1n << 120n ? value : bad(`${name} is larger than TON can hold.`)
}

function cellField(input: unknown, name: string): Cell | null {
  if (input === undefined || input === null || input === '') return null
  if (typeof input !== 'string') return bad(`${name} must be a BOC in base64.`)
  try {
    return parseRoot(input.trim())
  } catch (err) {
    return bad(err instanceof TonParseError ? `${name}: ${err.message}` : `${name} could not be read.`)
  }
}

/** One of two spellings of a field. Both at once could be read in two ways. */
function either<T>(record: Record<string, unknown>, a: string, b: string, read: (value: unknown, name: string) => T): T | undefined {
  if (record[a] !== undefined && record[b] !== undefined) return bad(`Send ${a} or ${b}, not both.`)
  const name = record[a] !== undefined ? a : b
  return record[name] === undefined ? undefined : read(record[name], name)
}

/** A TON Connect sendTransaction or signMessage: the payload itself, or the whole { method, params, id }. */
function connectRequest(input: Record<string, unknown>, wallet: string | null, forms: Map<string, boolean>): ParsedTon {
  let payload = input
  let type: TonRequestType = 'ton_connect'
  if (input.method !== undefined) {
    if (input.method !== 'sendTransaction' && input.method !== 'signMessage') {
      return bad('Custos checks the TON Connect methods sendTransaction and signMessage only. signData is not covered.')
    }
    if (input.method === 'signMessage') type = 'sign_message'
    const params = input.params
    let first = Array.isArray(params) && params.length === 1 ? params[0] : bad('params must be a list with one payload.')
    if (typeof first === 'string') {
      try {
        first = JSON.parse(first)
      } catch {
        return bad('params must hold the payload as JSON.')
      }
    }
    if (!isRecord(first)) return bad('params must hold the payload as JSON.')
    if (hasSecret(first)) return bad(`This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
    payload = first
  }
  const unknownFields = Object.keys(payload).filter((key) => !TX_FIELDS.has(key))
  if (payload !== input) unknownFields.push(...Object.keys(input).filter((key) => !['method', 'params', 'id'].includes(key)))
  if (payload.network !== undefined && payload.network !== null && String(payload.network) !== MAINNET) {
    return bad('network must be "-239", TON mainnet. Custos does not check the testnet or other TON networks.')
  }
  const from = payload.from === undefined || payload.from === null ? null : address(payload.from, 'from', forms, false)
  const sender = from ?? wallet
  const validUntil = either(payload, 'valid_until', 'validUntil', (value, name) => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return bad(`${name} must be a time in seconds.`)
    return value
  })
  const [messages, items] = [payload.messages, payload.items]
  if ((messages === undefined) === (items === undefined)) return bad('A TON Connect request has either messages or items.')
  const list = messages ?? items
  if (!Array.isArray(list) || list.length === 0 || list.length > MAX_MESSAGES) return bad(`A TON Connect request has 1 to ${MAX_MESSAGES} messages.`)
  const sends = list.map((entry: unknown, i) => {
    if (!isRecord(entry)) return bad(`Message ${i + 1} must be an object.`)
    return messages === undefined ? itemSend(entry, i, sender, forms, unknownFields) : messageSend(entry, i, forms, unknownFields)
  })
  return {
    type, sender, sends, controls: [], request: null, unknownRequest: false, deploy: null, validUntil: validUntil ?? null, boc: null,
    unknownFields: [...new Set(unknownFields)].map((name) => name.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32)), forms, source: JSON.stringify(input),
  }
}

function noteUnknown(entry: Record<string, unknown>, fields: ReadonlySet<string>, unknownFields: string[]): void {
  unknownFields.push(...Object.keys(entry).filter((key) => !fields.has(key)))
}

/** Wallets send TON Connect messages with mode 3. signMessage requires it, and for sendTransaction every wallet does it. */
const CONNECT_MODE = 3

function messageSend(entry: Record<string, unknown>, i: number, forms: Map<string, boolean>, unknownFields: string[]): TonSend {
  const at = `Message ${i + 1}`
  noteUnknown(entry, MESSAGE_FIELDS, unknownFields)
  const to = address(entry.address, `${at} address`, forms, true)
  const bounce = parseAddress((entry.address as string).trim())!.bounceable ?? true
  const initCell = either(entry, 'stateInit', 'state_init', (value) => cellField(value, `${at} stateInit`))
  const extra = either(entry, 'extra_currency', 'extraCurrency', (value) => extraCurrencies(value, at))
  return {
    to, bounce, mode: CONNECT_MODE, value: amount(entry.amount, `${at} amount`), body: cellField(entry.payload, `${at} payload`),
    init: initCell ? readStateInit(initCell) : null, ...(initCell ? { initCell } : {}), extra: extra ?? [], readable: true,
  }
}

function extraCurrencies(value: unknown, at: string): [string, bigint][] {
  if (value === null) return []
  if (!isRecord(value)) return bad(`${at} extra_currency must map a currency id to an amount.`)
  return Object.entries(value).map(([id, raw]) => {
    if (!/^\d{1,10}$/.test(id)) return bad(`${at} extra_currency must map a currency id to an amount.`)
    return [id, amount(raw, `${at} extra_currency`)]
  })
}

/** A structured item. Custos builds the message the wallet would build, so the same rules read it. */
function itemSend(entry: Record<string, unknown>, i: number, sender: string | null, forms: Map<string, boolean>, unknownFields: string[]): TonSend {
  const at = `Item ${i + 1}`
  if (entry.type === 'ton') {
    const { type: _type, ...message } = entry
    return messageSend(message, i, forms, unknownFields)
  }
  const jetton = entry.type === 'jetton'
  if (!jetton && entry.type !== 'nft') return bad(`${at} must have the type ton, jetton or nft.`)
  noteUnknown(entry, jetton ? JETTON_FIELDS : NFT_FIELDS, unknownFields)
  const optional = <T>(name: string, read: (value: unknown, label: string) => T): T | null =>
    entry[name] === undefined || entry[name] === null ? null : read(entry[name], `${at} ${name}`)
  const forwardAmount = optional('forwardAmount', amount) ?? 1n
  const query = optional('queryId', amount) ?? 0n
  const receiver = jetton ? address(entry.destination, `${at} destination`, forms, false) : address(entry.newOwner, `${at} newOwner`, forms, false)
  const contract = jetton ? address(entry.master, `${at} master`, forms, true) : address(entry.nftAddress, `${at} nftAddress`, forms, true)
  const response = optional('responseDestination', (value, name) => address(value, name, forms, false)) ?? sender
  const forward = cellField(entry.forwardPayload, `${at} forwardPayload`)
  const body = new Builder().uint(jetton ? 0x0f8a7ea5 : 0x5fcc3d14, 32).uint(query, 64)
  if (jetton) body.coins(amount(entry.amount, `${at} amount`))
  body.address(receiver).address(response).maybeRef(cellField(entry.customPayload, `${at} customPayload`)).coins(forwardAmount).maybeRef(forward)
  return {
    to: jetton ? null : contract, ...(jetton ? { master: contract } : {}), bounce: true, mode: CONNECT_MODE,
    value: optional('attachAmount', amount) ?? DEFAULT_ATTACH + forwardAmount, body: body.end(), init: null, extra: [], readable: true,
  }
}

const NO_FORM = 'transaction is a bag of cells, but not a TON message or a wallet request that Custos can read.'

/** A BOC: a whole external message, one internal message, or the request that a wallet signs. */
function bocRequest(text: string, wallet: string | null): ParsedTon {
  const root = parseRoot(text)
  if (root.exotic) return bad(NO_FORM)
  let message: TonMessage | null = null
  try {
    message = readMessage(root)
    // Without a receiver on a real workchain it is no message anyone can send. A cell full of zeros would look like one.
    if (message.kind === 'log' || message.to === null || ![0, -1].includes(workchainOf(message.to))) message = null
  } catch (err) {
    if (!(err instanceof TonParseError)) throw err
  }
  // A cell with nothing to send says nothing about which wallet it is for.
  const requests = readRequests(root).filter((item) => item.sends.length + item.controls.length > 0)
  if ((message ? 1 : 0) + requests.length > 1) return bad('transaction can be read in more than one way, so Custos cannot say what a wallet would do with it. Send the whole external message or the TON Connect request instead.')
  const base = {
    controls: [] as Control[], request: null, unknownRequest: false, deploy: null, validUntil: null, boc: null,
    unknownFields: [], forms: new Map<string, boolean>(), source: root.id,
  }
  if (message?.kind === 'external') {
    base.forms.set(message.to!, false)
    const read = walletBody(message.body)
    const boc = read.request && toBase64(toBoc(withBody(root, message.body, withoutSignature(message.body, read.request))))
    return { ...base, ...read, type: 'external_message', sender: message.to, deploy: message.init, boc }
  }
  if (message?.kind === 'internal') {
    // What signMessage answers: a message to the wallet of the user, which carries the signed request.
    const toOwn = message.to !== null && message.body.read().peek32() === V5_INTERNAL && (wallet === null || message.to === wallet)
    if (toOwn) return { ...base, ...walletBody(message.body), type: 'sign_message', sender: message.to, deploy: message.init }
    return { ...base, type: 'internal_message', sender: message.from, sends: [toSend(message, null)] }
  }
  const request = requests[0]
  if (!request) return bad(NO_FORM)
  return { ...base, ...expand(request), type: 'wallet_request', sender: null }
}

/** The same message with another body of the same size. */
function withBody(root: Cell, body: Cell, next: Cell): Cell {
  if (body === next) return root
  const out = new Builder()
  // A body in a cell of its own is the last reference. Any other one is the end of the message.
  const apart = root.refs.at(-1) === body
  const [bits, refs] = apart ? [root.length, root.refs.length - 1] : [root.length - body.length, root.refs.length - body.refs.length]
  out.inline(new Slice(root).until(bits, refs))
  return (apart ? out.ref(next) : out.inline(next)).end()
}

function walletBody(body: Cell): Pick<ParsedTon, 'sends' | 'controls' | 'request' | 'unknownRequest' | 'validUntil'> {
  const requests = readRequests(body)
  if (requests.length > 1) return bad('The wallet request can be read in more than one way, so Custos cannot say what a wallet would do with it.')
  return requests[0] ? expand(requests[0]) : { sends: [], controls: [], request: null, unknownRequest: true, validUntil: null }
}

const expand = (request: WalletRequest) => ({ ...actionsOf(request), request, unknownRequest: false, validUntil: request.validUntil })

function toSend(message: InternalMessage, mode: number | null): TonSend {
  return {
    to: message.to, value: message.value, bounce: message.bounce, mode, body: message.body.empty ? null : message.body, init: message.init,
    extra: message.extra.map(([id, value]) => [String(id), value]), readable: true,
  }
}

/** Messages in messages a wallet sends to itself: a highload v3 batch, or a signed v5 request. */
const MAX_NESTING = 3

/**
 * Adds what the messages to the own wallet would make it do. The highload v3 wallet sends its batches that way, and a v5 wallet
 * runs any request with a valid signature, also one that arrives in a message.
 */
function unfold(first: TonSend[], firstControls: Control[], sender: string | null): { sends: TonSend[]; controls: Control[] } {
  const [sends, controls] = [[...first], [...firstControls]]
  // Cells can be shared, so many messages can hold one large request. Equal ones are opened once.
  const read = bodyReader()
  const opened = new Map<string, Opened>()
  let level = first
  for (let depth = 0; level.length > 0; depth++) {
    const inner: TonSend[] = []
    for (const send of level) {
      const kind = read(send.body).kind
      // Only the wallet itself may send it a batch, so without a known sender the receiver is the wallet.
      if (kind !== 'highload_batch' && (kind !== 'wallet_request' || sender === null)) continue
      if (sender !== null && send.to !== sender) continue
      const { id } = send.body!
      const found = depth >= MAX_NESTING ? UNOPENED : opened.get(id) ?? open(send.body!, kind)
      if (depth < MAX_NESTING) opened.set(id, found)
      // Checked before anything is added, so that a small input cannot grow into a huge list.
      if (sends.length + inner.length + controls.length + found.sends.length + found.controls.length > MAX_TOTAL) {
        return bad(`Custos reads at most ${MAX_TOTAL} messages and wallet changes in one request.`)
      }
      inner.push(...found.sends)
      controls.push(...found.controls)
    }
    sends.push(...inner)
    level = inner
  }
  return { sends, controls }
}

type Opened = { sends: TonSend[]; controls: Control[] }

function open(body: Cell, kind: 'highload_batch' | 'wallet_request'): Opened {
  try {
    const requests = kind === 'highload_batch' ? [readBatch(body)] : readRequests(body)
    return requests.length === 1 ? actionsOf(requests[0]!) : UNOPENED
  } catch (err) {
    if (err instanceof TonParseError) return UNOPENED
    throw err
  }
}

/** A highload v3 batch can hold 254 messages, and a highload v2 request too. */
const MAX_TOTAL = 600

const UNREADABLE: TonSend = { to: null, value: 0n, bounce: false, mode: null, body: null, init: null, extra: [], readable: false }
const UNOPENED: Opened = { sends: [UNREADABLE], controls: [] }

/** The messages and changes of a request. A log entry goes to nobody and is left out. */
function actionsOf(request: Pick<WalletRequest, 'sends' | 'controls'>): { sends: TonSend[]; controls: Control[] } {
  const sends: TonSend[] = []
  for (const { mode, message } of request.sends) {
    if (message === null || message.kind === 'external') sends.push({ ...UNREADABLE, mode })
    else if (message.kind === 'internal') sends.push(toSend(message, mode))
  }
  return { sends, controls: request.controls }
}
