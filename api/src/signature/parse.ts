import { isAddress } from '../abi'
import { CHAIN_ERROR, isChainId } from '../chains'
import { HttpError } from '../http'
import type { ChainId } from '../types'

export const TYPED_DATA_METHODS = ['eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData'] as const
export const MESSAGE_METHODS = ['personal_sign', 'eth_sign'] as const
export const SIGN_METHODS = [...TYPED_DATA_METHODS, ...MESSAGE_METHODS] as const
export type SignMethod = (typeof SIGN_METHODS)[number]

export const MAX_MESSAGE = 32_768
/** Seaport bulk orders nest one level per tree layer (24 at most). */
const MAX_DEPTH = 40
const MAX_STRUCTS = 64
const MAX_FIELDS = 64
/** Struct names may hold a colon: Hyperliquid signs "HyperliquidTransaction:UsdSend". */
const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$:]{0,63}$/
const ZERO = '0x' + '0'.repeat(40)

export interface TypedField {
  name: string
  type: string
}

export interface TypedData {
  types: Record<string, TypedField[]>
  primaryType: string
  domain: Record<string, unknown>
  message: Record<string, unknown>
}

/** What POST /check-signature analyses. Exactly one of typedData, legacy and message is set. */
export interface SignatureRequest {
  chainId: ChainId
  /** The wallet that would sign, when the caller named it. */
  from: string | null
  method: SignMethod
  typedData: TypedData | null
  /** The array form of the first eth_signTypedData. It has no domain and no struct names. */
  legacy: boolean
  message: string | null
}

export const SIGNATURE_SHAPE =
  'Send { "chainId": 56, "from": "0x...", "method": "eth_signTypedData_v4", "typedData": { "types": {}, "domain": {}, "primaryType": "Permit", "message": {} } } ' +
  'or { "chainId": 56, "from": "0x...", "method": "personal_sign", "message": "plain text or 0x hex" }.'

export const SIGNATURE_SECRET =
  'This API does not accept keys, seed phrases or signatures. Send only the request that is waiting to be signed. This check does not sign anything.'

const FIELDS = new Set(['chainId', 'from', 'address', 'method', 'typedData', 'message'])
const SECRET_KEYS = new Set([
  'privatekey', 'seed', 'mnemonic', 'secret', 'secretkey', 'seedphrase', 'recoveryphrase', 'passphrase', 'password', 'keystore',
  'signature', 'signatures', 'sig', 'signedmessage', 'signedtransaction', 'rawsignature',
])

/** Own properties only, so a struct or field called "constructor" is never read from Object.prototype. */
export function own(record: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? (record as Record<string, unknown>)[key] : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Rejects a key, seed or signature field at any depth, and input nested deeper than any real request. */
function scan(value: unknown, depth = 0): void {
  if (typeof value !== 'object' || value === null) return
  if (depth > MAX_DEPTH) throw new HttpError(400, 'The request is nested too deeply.')
  if (Array.isArray(value)) {
    for (const item of value) scan(item, depth + 1)
    return
  }
  const keys = Object.keys(value)
  if (keys.some((key) => SECRET_KEYS.has(key.toLowerCase().replace(/[-_ ]/g, '')))) throw new HttpError(400, SIGNATURE_SECRET)
  if (['v', 'r', 's'].every((key) => keys.includes(key))) throw new HttpError(400, SIGNATURE_SECRET)
  for (const key of keys) scan((value as Record<string, unknown>)[key], depth + 1)
}

/** 12, 15, 18, 21 or 24 short lowercase words and nothing else. */
export function looksLikeSeedPhrase(text: string): boolean {
  const words = text.trim().split(/\s+/)
  return [12, 15, 18, 21, 24].includes(words.length) && words.every((word) => /^[a-z]{3,8}$/.test(word))
}

export function parseSignatureRequest(body: unknown): SignatureRequest {
  if (!isRecord(body)) throw new HttpError(400, `Body must be a JSON object. ${SIGNATURE_SHAPE}`)
  scan(body)
  if (own(body, 'chain') !== undefined || typeof body.chainId === 'string') {
    throw new HttpError(400, `Signature checks cover EVM chains only, not Solana or Starknet. ${CHAIN_ERROR} It is a number.`)
  }
  for (const key of Object.keys(body)) {
    if (!FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key.slice(0, 32)}. ${SIGNATURE_SHAPE}`)
  }
  if (!isChainId(body.chainId)) throw new HttpError(400, `${CHAIN_ERROR} ${SIGNATURE_SHAPE}`)
  const method = body.method as SignMethod
  if (!SIGN_METHODS.includes(method)) throw new HttpError(400, `method must be ${SIGN_METHODS.join(', ')}. ${SIGNATURE_SHAPE}`)
  const from = walletField(body.from, 'from')
  const address = walletField(body.address, 'address')
  if (from && address && from !== address) throw new HttpError(400, 'from and address name different wallets. Send one of them.')
  const request = { chainId: body.chainId, from: from ?? address, method, typedData: null, legacy: false, message: null }
  if ((MESSAGE_METHODS as readonly string[]).includes(method)) {
    if (body.typedData !== undefined) throw new HttpError(400, `${method} takes message, not typedData. ${SIGNATURE_SHAPE}`)
    return { ...request, message: messageField(body.message) }
  }
  if (body.message !== undefined) throw new HttpError(400, `${method} takes typedData, not message. ${SIGNATURE_SHAPE}`)
  const typedData = typedDataJson(body.typedData)
  if (Array.isArray(typedData)) {
    if (method !== 'eth_signTypedData' || typedData.length === 0) throw new HttpError(400, `typedData must be an object. ${SIGNATURE_SHAPE}`)
    return { ...request, legacy: true }
  }
  return { ...request, typedData: parseTypedData(typedData) }
}

function walletField(value: unknown, name: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, `${name} must be a 20-byte hex address.`)
  if (value.toLowerCase() === ZERO) throw new HttpError(400, `${name} is the zero address.`)
  return value.toLowerCase()
}

function messageField(value: unknown): string {
  if (typeof value !== 'string') throw new HttpError(400, `message must be a string. ${SIGNATURE_SHAPE}`)
  if (value.trim() === '' || value === '0x') throw new HttpError(400, 'message is empty.')
  if (value.length > MAX_MESSAGE) throw new HttpError(400, `message must be at most ${MAX_MESSAGE} characters.`)
  return value
}

/** Typed data is often passed as the JSON string that eth_signTypedData_v4 takes. */
function typedDataJson(value: unknown): unknown {
  if (typeof value !== 'string') return value
  let parsed: unknown
  try {
    parsed = JSON.parse(value)
  } catch {
    throw new HttpError(400, `typedData is not valid JSON. ${SIGNATURE_SHAPE}`)
  }
  scan(parsed)
  return parsed
}

/** Structure only. Whether the values can be decoded is decided by the analysis, which never answers safe when they cannot. */
export function parseTypedData(value: unknown): TypedData {
  const bad = (what: string) => new HttpError(400, `${what} ${SIGNATURE_SHAPE}`)
  if (!isRecord(value)) throw bad('typedData must be an object or a JSON string.')
  scan(value)
  for (const key of Object.keys(value)) {
    if (!['types', 'domain', 'primaryType', 'message'].includes(key)) throw bad(`Unknown typedData field ${key.slice(0, 32)}.`)
  }
  const { types, domain, primaryType, message } = value
  if (!isRecord(types)) throw bad('typedData.types must be an object.')
  if (!isRecord(domain)) throw bad('typedData.domain must be an object.')
  if (!isRecord(message)) throw bad('typedData.message must be an object.')
  const names = Object.keys(types)
  if (names.length > MAX_STRUCTS) throw bad(`typedData.types holds at most ${MAX_STRUCTS} structs.`)
  for (const name of names) {
    const fields = types[name]
    if (!IDENTIFIER.test(name) || !Array.isArray(fields) || fields.length > MAX_FIELDS || !fields.every(validField)) {
      throw bad('typedData.types must map each struct name to a list of { "name", "type" } fields.')
    }
  }
  if (typeof primaryType !== 'string' || primaryType === 'EIP712Domain' || own(types, primaryType) === undefined) {
    throw bad('typedData.primaryType must name a struct in typedData.types.')
  }
  return { types: types as Record<string, TypedField[]>, domain, primaryType, message }
}

function validField(field: unknown): boolean {
  return isRecord(field) && typeof field.name === 'string' && IDENTIFIER.test(field.name) &&
    typeof field.type === 'string' && /^[A-Za-z_$][A-Za-z0-9_$:]{0,63}(?:\[\d{0,4}\]){0,30}$/.test(field.type)
}
