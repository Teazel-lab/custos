import { isAddress } from '../abi'
import { CHAIN_ERROR, isChainId } from '../chains'
import { parseAuthorization } from '../delegation'
import { HttpError } from '../http'
import { evmAddress, KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import type { Authorization, ChainId } from '../types'
import { decodeAuthorization } from './authorization'

export const TYPED_DATA_METHODS = ['eth_signTypedData_v4', 'eth_signTypedData_v3', 'eth_signTypedData'] as const
export const MESSAGE_METHODS = ['personal_sign', 'eth_sign'] as const
/** EIP-7702. No standard names the method yet, so both names in use are accepted. */
export const AUTHORIZATION_METHODS = ['wallet_signAuthorization', 'eth_signAuthorization'] as const
export const SIGN_METHODS = [...TYPED_DATA_METHODS, ...MESSAGE_METHODS, ...AUTHORIZATION_METHODS] as const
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

/** What POST /check-signature analyses. Exactly one of typedData, legacy, message and authorization is set. */
export interface SignatureRequest {
  chainId: ChainId
  /** The wallet that would sign, when the caller named it. */
  from: string | null
  method: SignMethod
  typedData: TypedData | null
  /** The array form of the first eth_signTypedData. It has no domain and no struct names. */
  legacy: boolean
  message: string | null
  authorization: Authorization | null
  /** Addresses the caller knows (lookalike.ts). Never logged. */
  known?: KnownAddresses
}

export const SIGNATURE_SHAPE =
  'Send { "chainId": 56, "from": "0x...", "method": "eth_signTypedData_v4", "typedData": { "types": {}, "domain": {}, "primaryType": "Permit", "message": {} } } ' +
  'or { "chainId": 56, "from": "0x...", "method": "personal_sign", "message": "plain text or 0x hex" } ' +
  'or { "chainId": 56, "from": "0x...", "method": "wallet_signAuthorization", "authorization": { "address": "0x...", "chainId": 56, "nonce": 0 } }.'

export const SIGNATURE_SECRET =
  'This API does not accept keys, seed phrases or signatures. Send only the request that is waiting to be signed. This check does not sign anything.'

const FIELDS = new Set(['chainId', 'from', 'address', 'method', 'typedData', 'message', 'authorization', ...KNOWN_FIELDS])
/** The signed tuple of EIP-7702 and nothing else. A signature is refused here, as everywhere in this request. */
const AUTHORIZATION_FIELDS = new Set(['address', 'contractAddress', 'chainId', 'nonce'])
const AUTHORIZATION_SIGNATURE = ['r', 's', 'v', 'yParity']

/** The name patterns below run on a field name in lowercase with everything but letters and digits removed. */
const KEY_NAME = /priv(?:ate)?key|mnemonic|phrase|passw(?:or)?d|keystore|(?:seed|secret|backup|recovery|wallet)(?:key|words?)|[xyzt]prv/
const SECRET_NAME = /(?:seed|secret)(?:s|hex|bytes|value)?$|signature|signed(?:message|transaction|tx)|(?<!multi)sig(?:s|r|v|hex|bytes|data)?$/
/** Facts about a signature or secret that contracts really hash: signatureType, signatureExpiry, signatureChainId, secretHash. */
const ABOUT = /(?:hash(?:es)?|type|deadline|expiry|expires?|expiration|time|timestamp|at|until|before|after|nonce|count|length|threshold|version|validator|verifier|scheme|kind|id|index|required|algorithm|standard)$/
/** "pk" and "sk" only as a whole word, so "task" and "pkHash" are fine. */
const SHORT_KEY_NAME = /(?:^|[^a-zA-Z])[pPsS][kK][^a-zA-Z]*$|[a-z][PS][kK][^a-zA-Z]*$/
/** Names of fields that hold a hash or an identifier, so 32 bytes in one of them are not a key. */
const HASH_NAME = /(?:hash|id|nonce|root|salt|digest|commitment)$/i
/** Types whose real values can be 32 bytes long. */
const WORD_TYPE = /^(?:bytes(?:32)?|u?int\d*)$/

/** Own properties only, so a struct or field called "constructor" is never read from Object.prototype. */
export function own(record: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(record, key) ? (record as Record<string, unknown>)[key] : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const refuse = () => new HttpError(400, SIGNATURE_SECRET)

/** True for a field name that says it holds a key, a seed phrase or a signature: privKey, wallet_seed, ownerSig. */
export function isSecretName(name: string): boolean {
  const flat = name.toLowerCase().replace(/[^a-z0-9]/g, '')
  return KEY_NAME.test(flat) || SHORT_KEY_NAME.test(name) || (SECRET_NAME.test(flat) && !ABOUT.test(flat))
}

/** A struct definition in `types`. Its key is a type name, such as PostWithSig, and it holds no values. */
function isFieldList(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 && value.every((item) => isRecord(item) && typeof item.name === 'string' && typeof item.type === 'string' && !('value' in item))
}

/**
 * Rejects a key, seed or signature at any depth, by field name or because the text is a seed phrase or a 65-byte
 * signature, and input nested deeper than any real request.
 */
function scan(value: unknown, depth = 0): void {
  if (typeof value === 'string') {
    if (looksLikeSeedPhrase(value) || /^(?:0x)?[0-9a-f]{128}(?:1b|1c|00|01)$/i.test(value.trim())) throw refuse()
    return
  }
  if (typeof value !== 'object' || value === null) return
  if (depth > MAX_DEPTH) throw new HttpError(400, 'The request is nested too deeply.')
  if (Array.isArray(value)) {
    if (value.length <= 24 && value.every((item) => typeof item === 'string') && looksLikeSeedPhrase(value.join(' '))) throw refuse()
    for (const item of value) scan(item, depth + 1)
    return
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.some((key) => isSecretName(key) && !isFieldList(record[key]))) throw refuse()
  if (['v', 'r', 's'].every((key) => keys.includes(key))) throw refuse()
  for (const key of keys) scan(record[key], depth + 1)
}

/**
 * Rejects 32 bytes of hex, the size of a private key, wherever the signed type does not hold 32 bytes: in a string, an
 * address, or a field that `types` does not declare. In a bytes32, bytes or integer field it is a hash, salt or nonce.
 */
function scanWords(types: Record<string, unknown>, type: string, name: string, value: unknown): void {
  if (typeof value === 'string') {
    const text = value.trim()
    if (/^(?:0x)?[0-9a-f]{64}$/i.test(text) && !/^\d+$/.test(text) && !WORD_TYPE.test(type) && !HASH_NAME.test(name)) throw refuse()
  } else if (Array.isArray(value)) {
    for (const item of value) scanWords(types, type.replace(/\[\d*\]$/, ''), name, item)
  } else if (isRecord(value)) {
    const fields = own(types, type) as TypedField[] | undefined
    for (const key of Object.keys(value)) scanWords(types, fields?.find((field) => field.name === key)?.type ?? '', key, value[key])
  }
}

/** The standard EIP-712 domain. A 32-byte contract is a foreign address, and the analysis reports it as unreadable. */
const DOMAIN_FIELDS: TypedField[] = [{ name: 'chainId', type: 'uint256' }, { name: 'salt', type: 'bytes32' }, { name: 'verifyingContract', type: 'bytes32' }]

/** 12, 15, 18, 21 or 24 short lowercase words and nothing else. */
export function looksLikeSeedPhrase(text: string): boolean {
  const words = text.trim().split(/[\s,]+/)
  return [12, 15, 18, 21, 24].includes(words.length) && words.every((word) => /^[a-z]{3,8}$/.test(word))
}

export function parseSignatureRequest(body: unknown): SignatureRequest {
  if (!isRecord(body)) throw new HttpError(400, `Body must be a JSON object. ${SIGNATURE_SHAPE}`)
  scan(body)
  if (own(body, 'chain') !== undefined || typeof body.chainId === 'string') {
    throw new HttpError(400, `Signature checks cover EVM chains only, not Solana, Starknet, Sui, Tron, TON, NEAR or Stellar. ${CHAIN_ERROR} It is a number.`)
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
  const known = parseKnownAddresses(body, evmAddress)
  const request = { chainId: body.chainId, from: from ?? address, method, typedData: null, legacy: false, message: null, authorization: null, ...(known ? { known } : {}) }
  if ((AUTHORIZATION_METHODS as readonly string[]).includes(method)) {
    if (body.typedData !== undefined || body.message !== undefined) throw new HttpError(400, `${method} takes authorization, not typedData or message. ${SIGNATURE_SHAPE}`)
    return { ...request, authorization: authorizationField(body.authorization) }
  }
  if (body.authorization !== undefined) throw new HttpError(400, `${method} does not take authorization. ${SIGNATURE_SHAPE}`)
  if ((MESSAGE_METHODS as readonly string[]).includes(method)) {
    if (body.typedData !== undefined) throw new HttpError(400, `${method} takes message, not typedData. ${SIGNATURE_SHAPE}`)
    return { ...request, message: messageField(body.message) }
  }
  if (body.message !== undefined) throw new HttpError(400, `${method} takes typedData, not message. ${SIGNATURE_SHAPE}`)
  const typedData = typedDataJson(body.typedData)
  if (Array.isArray(typedData)) {
    if (method !== 'eth_signTypedData' || typedData.length === 0) throw new HttpError(400, `typedData must be an object. ${SIGNATURE_SHAPE}`)
    // This format names its fields in a value: { type, name, value }. The depth was checked by scan.
    for (const field of typedData) {
      if (!isRecord(field) || typeof field.name !== 'string') continue
      if (isSecretName(field.name)) throw refuse()
      scanWords({}, typeof field.type === 'string' ? field.type : '', field.name, field.value)
    }
    return { ...request, legacy: true }
  }
  return { ...request, typedData: parseTypedData(typedData) }
}

/** The authorization as an object, or as the 0x05 payload that is hashed and signed. */
function authorizationField(value: unknown): Authorization {
  if (typeof value === 'string') {
    // The payload is at most 67 bytes.
    const bytes = /^0x(?:[0-9a-fA-F]{2}){1,67}$/.test(value) ? Uint8Array.from(value.slice(2).match(/../g) ?? [], (pair) => Number.parseInt(pair, 16)) : null
    const decoded = bytes && decodeAuthorization(bytes)
    if (!decoded) throw new HttpError(400, `authorization is not an EIP-7702 payload (0x05 and the RLP list of chain ID, address and nonce). ${SIGNATURE_SHAPE}`)
    return decoded
  }
  if (!isRecord(value)) throw new HttpError(400, `authorization must be an object. ${SIGNATURE_SHAPE}`)
  if (AUTHORIZATION_SIGNATURE.some((key) => own(value, key) !== undefined)) throw refuse()
  return parseAuthorization(value, 'authorization', AUTHORIZATION_FIELDS)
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
  scanWords(types, primaryType, '', message)
  scanWords({ domain: DOMAIN_FIELDS }, 'domain', '', domain)
  return { types: types as Record<string, TypedField[]>, domain, primaryType, message }
}

function validField(field: unknown): boolean {
  return isRecord(field) && typeof field.name === 'string' && IDENTIFIER.test(field.name) &&
    typeof field.type === 'string' && /^[A-Za-z_$][A-Za-z0-9_$:]{0,63}(?:\[\d{0,4}\]){0,30}$/.test(field.type)
}
