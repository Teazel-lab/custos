import { fromBase64 } from '../ton/cell'
import { base58Decode } from '../solana/bytes'
import { HttpError } from '../http'
import { isAccountId, isTestnetId } from './account'
import { MAX_ACTIONS, publicKey, publicKeyOf, type GlobalContract, type NearAction, type NearDelegate, type NearTransaction, type Permission } from './tx'

/**
 * The JSON forms of a NEAR transaction: { signerId, receiverId, actions }, as apps hand it to a wallet. An action is
 * { type: "FunctionCall", params } (Wallet Selector, NEAR Connect) or { functionCall: {...} } (near-api-js).
 */

export const bad = (message: string): never => {
  throw new HttpError(400, message)
}

export type Json = Record<string, unknown>
export const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const isUnset = (value: unknown): value is null | undefined => value === undefined || value === null

const TX_FIELDS = new Set(['signerId', 'receiverId', 'actions', 'publicKey', 'nonce', 'blockHash', 'network', 'networkId', 'callbackUrl'])
const DELEGATE_FIELDS = new Set(['senderId', 'receiverId', 'actions', 'nonce', 'maxBlockHeight', 'publicKey'])

export function account(value: unknown, name: string): string {
  if (!isAccountId(value)) return bad(`${name} must be a NEAR account ID: 2 to 64 lowercase letters, digits and single separators, like alice.near.`)
  return isTestnetId(value) ? bad(`${name} is an account of the NEAR testnet. Custos checks mainnet only.`) : value
}

function amount(value: unknown, name: string, bits: 64 | 128 = 128): bigint {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof text !== 'string' || !/^\d{1,39}$/.test(text)) return bad(`${name} must be a whole number, as a decimal string.`)
  const number = BigInt(text)
  return number < 1n << BigInt(bits) ? number : bad(`${name} is larger than NEAR can hold.`)
}

/** Bytes as JSON writes them: a Buffer, a list, a Uint8Array ({"0":1,"1":2}) or base64. Null for anything else. */
export function bytesOf(value: unknown): Uint8Array | null {
  if (typeof value === 'string') return fromBase64(value)
  const data = isRecord(value) && value.type === 'Buffer' ? value.data : value
  const items = Array.isArray(data) ? data : isRecord(data) && Object.keys(data).every((key, i) => key === String(i)) ? Object.values(data) : null
  return items?.every((item) => Number.isInteger(item) && (item as number) >= 0 && (item as number) < 256) ? Uint8Array.from(items as number[]) : null
}

function bytes(value: unknown, name: string): Uint8Array {
  return bytesOf(value) ?? bad(`${name} must be bytes: base64, or a list of numbers.`)
}

const KEY_FIELDS = ['ed25519Key', 'secp256k1Key', 'mlDsa65Key']

/** "ed25519:..." or the object near-api-js has for a key. */
function key(value: unknown, name: string): string {
  if (typeof value === 'string') return publicKey(value) ?? bad(`${name} must be a public key, like ed25519:<base58>.`)
  let found: string | null = null
  if (isRecord(value)) {
    const field = KEY_FIELDS.findIndex((item) => isRecord(value[item]))
    const [type, data] = field >= 0 ? [field, (value[KEY_FIELDS[field]!] as Json).data] : [value.keyType, value.data]
    const raw = bytesOf(data)
    found = typeof type === 'number' && raw ? publicKeyOf(type, raw) : null
  }
  return found ?? bad(`${name} must be a public key, like ed25519:<base58>.`)
}

/** The bytes a contract gets: JSON for an object, and the bytes themselves for a Uint8Array or base64. */
function callArgs(value: unknown, name: string): Uint8Array {
  if (isUnset(value)) return new Uint8Array()
  // Base64 has no braces, so JSON as text cannot be mistaken for it.
  if (typeof value === 'string' && value.trimStart().startsWith('{')) return new TextEncoder().encode(value)
  if (typeof value === 'string' || Array.isArray(value)) return bytes(value, name)
  if (!isRecord(value)) return bad(`${name} must be an object or bytes.`)
  const raw = Object.keys(value).length > 0 ? bytesOf(value) : null
  return raw ?? new TextEncoder().encode(JSON.stringify(value))
}

function gasKeyInfo(value: unknown, name: string, unknown: Set<string>): Permission['gasKey'] {
  if (!isRecord(value)) return bad(`${name} gasKeyInfo must be an object.`)
  noteUnknown(value, ['balance', 'numNonces'], unknown)
  return { balance: amount(value.balance, `${name} gasKeyInfo balance`), nonces: Number(amount(value.numNonces, `${name} gasKeyInfo numNonces`, 64)) }
}

function callPermission(value: Json, name: string, unknown: Set<string>): Permission['call'] {
  // With fullAccess next to receiverId a wallet could read another permission than Custos.
  noteUnknown(value, ['receiverId', 'allowance', 'methodNames'], unknown)
  const methods = value.methodNames ?? []
  if (!Array.isArray(methods) || methods.some((item) => typeof item !== 'string')) return bad(`${name} methodNames must be a list of names.`)
  return {
    receiver: account(value.receiverId, `${name} receiverId`),
    methods: methods as string[],
    // Left out means no limit, in every wallet and on the chain.
    allowance: isUnset(value.allowance) ? null : amount(value.allowance, `${name} allowance`),
  }
}

function permission(value: unknown, gasKey: unknown, name: string, unknown: Set<string>): Permission {
  const info = isUnset(gasKey) ? null : gasKeyInfo(gasKey, name, unknown)
  if (value === 'FullAccess') return { call: null, gasKey: info }
  if (!isRecord(value)) return bad(`${name} needs a permission: "FullAccess", or an object with receiverId.`)
  if (value.receiverId !== undefined) return { call: callPermission(value, name, unknown), gasKey: info }
  const kinds = Object.keys(value).filter((item) => item !== 'enum' && !isUnset(value[item]))
  const inner = kinds.length === 1 ? value[kinds[0]!] : undefined
  if (isRecord(inner)) {
    if (kinds[0] === 'fullAccess') return { call: null, gasKey: info }
    if (kinds[0] === 'functionCall') return { call: callPermission(inner, name, unknown), gasKey: info }
    if (kinds[0] === 'gasKeyFullAccess') return { call: null, gasKey: gasKeyInfo(inner, name, unknown) }
    if (kinds[0] === 'gasKeyFunctionCall' && isRecord(inner.functionCall)) return { call: callPermission(inner.functionCall, name, unknown), gasKey: gasKeyInfo(inner.gasKeyInfo, name, unknown) }
  }
  return bad(`${name} has a permission Custos cannot read.`)
}

function globalContract(value: unknown, name: string): GlobalContract {
  if (isRecord(value)) {
    const [id, hash] = [value.accountId ?? value.AccountId, value.codeHash ?? value.CodeHash]
    if (!isUnset(id) && isUnset(hash)) return { account: account(id, `${name} account`) }
    // Bytes of a hash are not needed as text by any rule, so only their length counts.
    if (typeof hash === 'string' && isUnset(id) && (/^[0-9a-f]{64}$/i.test(hash) || (hash.length <= 44 && base58Decode(hash)?.length === 32))) return { hash }
    if (typeof hash === 'object' && isUnset(id) && bytesOf(hash)?.length === 32) return { hash: 'bytes' }
  }
  return bad(`${name} needs a contractIdentifier with an accountId or a codeHash.`)
}

/** Each kind with the fields a wallet reads in it. */
const FIELDS: Record<string, readonly string[]> = {
  CreateAccount: [], DeployContract: ['code'], FunctionCall: ['methodName', 'args', 'gas', 'deposit'], Transfer: ['deposit'], Stake: ['stake', 'publicKey'],
  AddKey: ['publicKey', 'accessKey', 'gasKeyInfo'], DeleteKey: ['publicKey'], DeleteAccount: ['beneficiaryId'], SignedDelegate: ['delegateAction', 'signature'],
  DeployGlobalContract: ['code', 'deployMode'], UseGlobalContract: ['contractIdentifier'], TransferToGasKey: ['publicKey', 'deposit'], WithdrawFromGasKey: ['publicKey', 'amount'],
}

/** Collects fields Custos does not know. A wallet could read something in them. */
export function noteUnknown(record: Json, fields: Iterable<string>, unknown: Set<string>): void {
  const known = new Set(fields)
  for (const name of Object.keys(record)) if (!known.has(name)) unknown.add(name.replace(/[^A-Za-z0-9_]/g, '').slice(0, 32) || 'unnamed')
}

/** The kind and the fields of an action in either form. */
function unwrap(entry: unknown, name: string, unknown: Set<string>): [kind: string, params: Json] {
  if (!isRecord(entry)) return bad(`${name} must be an object.`)
  if (typeof entry.type === 'string') {
    noteUnknown(entry, ['type', 'params'], unknown)
    if (entry.params !== undefined && !isRecord(entry.params)) return bad(`${name} params must be an object.`)
    return [entry.type, entry.params ?? {}]
  }
  // near-api-js adds the name of the kind in a field called enum.
  const kinds = Object.keys(entry).filter((item) => item !== 'enum' && !isUnset(entry[item]))
  const kind = kinds[0]
  if (kinds.length !== 1 || !kind || !isRecord(entry[kind])) return bad(`${name} must be { type, params } or an object with exactly one kind of action, like { functionCall }.`)
  return [kind.charAt(0).toUpperCase() + kind.slice(1), entry[kind]]
}

function readAction(entry: unknown, at: string, nested: boolean, unknown: Set<string>): NearAction {
  const [kind, params] = unwrap(entry, at, unknown)
  const fields = Object.prototype.hasOwnProperty.call(FIELDS, kind) ? FIELDS[kind] : undefined
  if (!fields) return bad(`${at} has a type Custos does not read in JSON. Send the transaction as Borsh in base64 instead.`)
  noteUnknown(params, fields, unknown)
  const name = `${at} (${kind})`
  switch (kind) {
    case 'CreateAccount':
      return { type: 'CreateAccount' }
    case 'DeployContract':
      return { type: 'DeployContract', size: bytes(params.code, `${name} code`).length }
    case 'FunctionCall': {
      const method = params.methodName
      if (typeof method !== 'string' || method.length > 256) return bad(`${name} methodName must be the name of a method.`)
      return {
        type: 'FunctionCall', method, args: callArgs(params.args, `${name} args`),
        // Wallets fill in what is left out: 30 Tgas and no deposit.
        gas: isUnset(params.gas) ? 30_000_000_000_000n : amount(params.gas, `${name} gas`, 64), deposit: isUnset(params.deposit) ? 0n : amount(params.deposit, `${name} deposit`),
      }
    }
    case 'Transfer':
      return { type: 'Transfer', deposit: amount(params.deposit, `${name} deposit`) }
    case 'Stake':
      return { type: 'Stake', stake: amount(params.stake, `${name} stake`), key: key(params.publicKey, `${name} publicKey`) }
    case 'AddKey': {
      const access = params.accessKey
      if (!isRecord(access)) return bad(`${name} needs an accessKey.`)
      noteUnknown(access, ['nonce', 'permission'], unknown)
      return { type: 'AddKey', key: key(params.publicKey, `${name} publicKey`), permission: permission(access.permission, params.gasKeyInfo, name, unknown) }
    }
    case 'DeleteKey':
      return { type: 'DeleteKey', key: key(params.publicKey, `${name} publicKey`) }
    case 'DeleteAccount':
      return { type: 'DeleteAccount', beneficiary: account(params.beneficiaryId, `${name} beneficiaryId`) }
    case 'SignedDelegate':
      return nested ? bad(`${name} is inside another delegate action, which NEAR refuses.`) : { type: 'Delegate', delegate: readDelegate(params.delegateAction, name, unknown), signature: null }
    case 'DeployGlobalContract': {
      const mode = isRecord(params.deployMode) ? Object.keys(params.deployMode).filter((item) => item !== 'enum')[0] : params.deployMode
      if (mode !== 'CodeHash' && mode !== 'AccountId') return bad(`${name} deployMode must be CodeHash or AccountId.`)
      return { type: 'DeployGlobalContract', size: bytes(params.code, `${name} code`).length, mode }
    }
    case 'UseGlobalContract':
      return { type: 'UseGlobalContract', contract: globalContract(params.contractIdentifier, name) }
    case 'TransferToGasKey':
      return { type: 'TransferToGasKey', key: key(params.publicKey, `${name} publicKey`), deposit: amount(params.deposit, `${name} deposit`) }
    default:
      return { type: 'WithdrawFromGasKey', key: key(params.publicKey, `${name} publicKey`), amount: amount(params.amount, `${name} amount`) }
  }
}

function readActions(value: unknown, at: string, nested: boolean, unknown: Set<string>): NearAction[] {
  if (!Array.isArray(value) || value.length === 0) return bad(`${at}actions must be a list with at least one action.`)
  if (value.length > MAX_ACTIONS) return bad(`${at}actions has more than ${MAX_ACTIONS} actions, which NEAR refuses.`)
  return value.map((entry, i) => readAction(entry, `${at}actions[${i}]`, nested, unknown))
}

/** The delegateAction of near-api-js. */
export function readDelegate(value: unknown, at: string, unknown: Set<string>): NearDelegate {
  if (!isRecord(value)) return bad(`${at} needs a delegateAction.`)
  noteUnknown(value, DELEGATE_FIELDS, unknown)
  return {
    version: 1, sender: account(value.senderId, `${at} senderId`), receiver: account(value.receiverId, `${at} receiverId`), actions: readActions(value.actions, `${at} `, true, unknown),
    key: isUnset(value.publicKey) ? null : key(value.publicKey, `${at} publicKey`), maxBlockHeight: isUnset(value.maxBlockHeight) ? null : amount(value.maxBlockHeight, `${at} maxBlockHeight`, 64),
  }
}

/** { signerId?, receiverId, actions }. `signer` is used when the transaction does not name one. */
export function readJsonTransaction(value: unknown, at: string, signer: string | null, nested: boolean, unknown: Set<string>): NearTransaction {
  if (!isRecord(value)) return bad(`${at || 'transaction'} must be an object with receiverId and actions.`)
  noteUnknown(value, TX_FIELDS, unknown)
  return {
    signer: isUnset(value.signerId) ? signer : account(value.signerId, `${at}signerId`),
    receiver: account(value.receiverId, `${at}receiverId`),
    key: isUnset(value.publicKey) ? null : key(value.publicKey, `${at}publicKey`),
    nonce: isUnset(value.nonce) ? null : amount(value.nonce, `${at}nonce`, 64),
    plainNonce: true,
    actions: readActions(value.actions, at, nested, unknown),
    signature: null,
  }
}
