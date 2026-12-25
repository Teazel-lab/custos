import { base58Decode, base58Encode } from '../solana/bytes'
import { isAccountId } from './account'
import { longDecode, longEncode } from './base58'
import { fail, Reader } from './borsh'

/**
 * NEAR transactions in Borsh, as nearcore writes them (core/primitives, read 25 Dec 2026 at protocol version 89, which is
 * what mainnet runs). An action keeps only what the rules need.
 */

/** Limits of the protocol: a node refuses more. */
export const MAX_ACTIONS = 100
const MAX_METHOD = 256
const MAX_KEY_METHODS = 2_000

/** NEP-461 puts a tag in front of everything else an account key signs, so it is never a transaction. */
export const TAG_DELEGATE = 2 ** 30 + 366
export const TAG_DELEGATE_V2 = 2 ** 30 + 611
export const TAG_MESSAGE = 2 ** 31 + 413

const KEY_TYPES = ['ed25519', 'secp256k1', 'ml-dsa-65'] as const
const KEY_SIZES = [32, 64, 1952] as const
const ML_DSA = 2
/** 64 bytes are at most 88 characters. */
const MAX_SHORT_KEY = 88
const SIGNATURE_SIZES = [64, 65, 3309] as const

export interface Permission {
  /** Null for full access. */
  call: { receiver: string; methods: string[]; allowance: bigint | null } | null
  /** A gas key pays its own fees from a balance. Null for an ordinary key. */
  gasKey: { balance: bigint; nonces: number } | null
}

export type GlobalContract = { hash: string } | { account: string }

export type NearAction =
  | { type: 'CreateAccount' }
  | { type: 'DeployContract'; size: number }
  | { type: 'FunctionCall'; method: string; args: Uint8Array; gas: bigint; deposit: bigint }
  | { type: 'Transfer'; deposit: bigint }
  | { type: 'Stake'; stake: bigint; key: string }
  | { type: 'AddKey'; key: string; permission: Permission }
  | { type: 'DeleteKey'; key: string }
  | { type: 'DeleteAccount'; beneficiary: string }
  | { type: 'Delegate'; delegate: NearDelegate; signature: NearSignature | null }
  | { type: 'DeployGlobalContract'; size: number; mode: 'CodeHash' | 'AccountId' }
  | { type: 'UseGlobalContract'; contract: GlobalContract }
  | { type: 'DeterministicStateInit'; contract: GlobalContract; deposit: bigint }
  | { type: 'TransferToGasKey'; key: string; deposit: bigint }
  | { type: 'WithdrawFromGasKey'; key: string; amount: bigint }
  /** Null when the state is in a form Custos does not know. */
  | { type: 'UniversalStateInit'; state: { hasCode: boolean; keys: number } | null; deposit: bigint }

/** A signature with the bytes whose SHA-256 it signs. */
export interface NearSignature {
  key: string
  signature: Uint8Array
  signed: Uint8Array
}

export interface NearTransaction {
  /** Null when neither the input nor the caller names it. */
  signer: string | null
  receiver: string
  key: string | null
  nonce: bigint | null
  /** False for a gas key, which has nonces of its own. */
  plainNonce: boolean
  actions: NearAction[]
  signature: NearSignature | null
}

/** NEP-366: actions somebody signs and somebody else sends. */
export interface NearDelegate {
  /** 2 is the form with gas keys, which mainnet refuses since protocol version 87. */
  version: 1 | 2
  sender: string
  receiver: string
  actions: NearAction[]
  key: string | null
  /** Null when the input does not say. */
  maxBlockHeight: bigint | null
}

const keyText = (type: number, bytes: Uint8Array): string => `${KEY_TYPES[type]}:${type === ML_DSA ? longEncode(bytes) : base58Encode(bytes)}`

/** "ed25519:<base58>" with the right length, or null. */
export function publicKey(text: string): string | null {
  // The longest is an ML-DSA key: 1952 bytes are at most 2666 characters.
  const found = /^(?:(ed25519|secp256k1|ml-dsa-65):)?([1-9A-HJ-NP-Za-km-z]{32,2700})$/.exec(text)
  if (!found) return null
  const type = found[1] ? KEY_TYPES.indexOf(found[1] as (typeof KEY_TYPES)[number]) : 0
  const data = found[2]!
  if (type !== ML_DSA && data.length > MAX_SHORT_KEY) return null
  const bytes = type === ML_DSA ? longDecode(data) : base58Decode(data)
  // Bytes have only one form in base58, so the text is already the one keyText() gives.
  return bytes?.length === KEY_SIZES[type] ? `${KEY_TYPES[type]}:${data}` : null
}

/** The bytes of a key in the form publicKey() gives. */
export const keyBytes = (key: string): Uint8Array => base58Decode(key.split(':')[1]!)!

/** A key from its type and its bytes, or null. */
export function publicKeyOf(type: number, bytes: Uint8Array): string | null {
  return KEY_SIZES[type] !== undefined && KEY_SIZES[type] === bytes.length ? keyText(type, bytes) : null
}

function readKey(from: Reader): string {
  const type = from.tag(3, 'kind of public key')
  return keyText(type, from.take(KEY_SIZES[type]!))
}

function readAccount(from: Reader, name: string): string {
  const id = from.text(name, 64)
  return isAccountId(id) ? id : fail(`The ${name} is not a valid NEAR account ID.`)
}

const readHash = (from: Reader): string => base58Encode(from.take(32))

function readPermission(from: Reader): Permission {
  const kind = from.tag(4, 'kind of access key')
  const gasKey = kind >= 2 ? { balance: from.big(16), nonces: from.uint(2) } : null
  if (kind === 1 || kind === 3) return { call: null, gasKey }
  const allowance = from.option(() => from.big(16))
  const receiver = readAccount(from, 'receiver of an access key')
  let size = 0
  const methods = from.list('methods on an access key', 1_000, 4, () => {
    const method = from.text('method of an access key', MAX_METHOD)
    size += method.length + 1
    return size <= MAX_KEY_METHODS ? method : fail(`An access key names more than ${MAX_KEY_METHODS} characters of methods.`)
  })
  return { call: { receiver, methods, allowance }, gasKey }
}

function readGlobalContract(from: Reader): GlobalContract {
  return from.tag(2, 'kind of global contract') === 0 ? { hash: readHash(from) } : { account: readAccount(from, 'account of a global contract') }
}

function skipData(from: Reader): void {
  from.list('entries of contract data', 10_000, 8, () => {
    from.blob()
    from.blob()
  })
}

/** The state of a 0u account travels as bytes of its own. Only its account ID vouches for them, so an unknown form is no error. */
function readUniversalState(bytes: Uint8Array): { hasCode: boolean; keys: number } | null {
  try {
    const from = new Reader(bytes)
    from.tag(1, 'version of an account state')
    const code = from.option(() => readGlobalContract(from))
    skipData(from)
    const keys = from.list('keys of an account', 1_000, 33, () => {
      // An ML-DSA key is named by its hash here, with the tag 3.
      const type = from.uint(1)
      from.take(type === 0 || type === 3 ? 32 : type === 1 ? 64 : fail('unknown key'))
    })
    return from.left === 0 ? { hasCode: code !== null, keys: keys.length } : null
  } catch {
    return null
  }
}

const readActions = (from: Reader, nested: boolean): NearAction[] => from.list('actions', MAX_ACTIONS, 1, () => readAction(from, nested))

/** The numbers are the discriminants of `Action` in nearcore. `nested`: inside a delegate action, where no other one may be. */
function readAction(from: Reader, nested: boolean): NearAction {
  switch (from.tag(16, 'kind of action')) {
    case 0:
      return { type: 'CreateAccount' }
    case 1:
      return { type: 'DeployContract', size: from.blob().length }
    case 2:
      return { type: 'FunctionCall', method: from.text('method name', MAX_METHOD), args: from.blob(), gas: from.big(8), deposit: from.big(16) }
    case 3:
      return { type: 'Transfer', deposit: from.big(16) }
    case 4:
      return { type: 'Stake', stake: from.big(16), key: readKey(from) }
    case 5: {
      const key = readKey(from)
      from.big(8)
      return { type: 'AddKey', key, permission: readPermission(from) }
    }
    case 6:
      return { type: 'DeleteKey', key: readKey(from) }
    case 7:
      return { type: 'DeleteAccount', beneficiary: readAccount(from, 'beneficiary') }
    case 8:
      return nested ? fail('A delegate action holds another one, which NEAR refuses.') : readSignedDelegate(from, 1)
    case 9: {
      const size = from.blob().length
      return { type: 'DeployGlobalContract', size, mode: from.tag(2, 'way to deploy a global contract') === 0 ? 'CodeHash' : 'AccountId' }
    }
    case 10:
      return { type: 'UseGlobalContract', contract: readGlobalContract(from) }
    case 11: {
      from.tag(1, 'version of an account state')
      const contract = readGlobalContract(from)
      skipData(from)
      return { type: 'DeterministicStateInit', contract, deposit: from.big(16) }
    }
    case 12:
      return { type: 'TransferToGasKey', key: readKey(from), deposit: from.big(16) }
    case 13:
      return { type: 'WithdrawFromGasKey', key: readKey(from), amount: from.big(16) }
    case 14:
      return nested ? fail('A delegate action holds another one, which NEAR refuses.') : readSignedDelegate(from, 2)
    default:
      return { type: 'UniversalStateInit', state: readUniversalState(from.blob()), deposit: from.big(16) }
  }
}

interface Nonce {
  nonce: bigint
  plainNonce: boolean
}

/** The nonce of the newer forms: tag 1 is one of the nonces of a gas key. */
function readNonce(from: Reader): Nonce {
  const plainNonce = from.tag(2, 'kind of nonce') === 0
  const nonce = from.big(8)
  if (!plainNonce) from.uint(2)
  return { nonce, plainNonce }
}

function readDelegate(from: Reader, version: 1 | 2): NearDelegate {
  if (version === 2) from.tag(1, 'version of a delegate action')
  const sender = readAccount(from, 'sender of a delegate action')
  const receiver = readAccount(from, 'receiver of a delegate action')
  const actions = readActions(from, true)
  if (version === 1) from.big(8)
  else readNonce(from)
  const maxBlockHeight = from.big(8)
  return { version, sender, receiver, actions, maxBlockHeight, key: readKey(from) }
}

function readSignature(from: Reader, key: string, signed: Uint8Array): NearSignature {
  const signature = from.take(SIGNATURE_SIZES[from.tag(3, 'kind of signature')]!)
  return { key, signature, signed }
}

/** The four bytes of a NEP-461 tag in front of what is signed. */
export function tagged(tag: number, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, tag, true)
  out.set(bytes, 4)
  return out
}

function readSignedDelegate(from: Reader, version: 1 | 2): Extract<NearAction, { type: 'Delegate' }> {
  const start = from.at
  const delegate = readDelegate(from, version)
  const signed = tagged(version === 1 ? TAG_DELEGATE : TAG_DELEGATE_V2, from.bytes.subarray(start, from.at))
  return { type: 'Delegate', delegate, signature: readSignature(from, delegate.key!, signed) }
}

/**
 * V0 has no version. It starts with the length of the signer, which is at most 64, so its second byte is 0. Any other
 * version starts with its number and then that length, so its second byte is not 0.
 */
function readTransaction(from: Reader): NearTransaction {
  const v0 = from.bytes[1] === 0
  if (!v0 && from.uint(1) !== 1) return fail('This is not a NEAR transaction Custos can read.')
  const signer = readAccount(from, 'signer')
  const key = readKey(from)
  const { nonce, plainNonce } = v0 ? { nonce: from.big(8), plainNonce: true } : readNonce(from)
  const receiver = readAccount(from, 'receiver')
  from.take(32)
  const actions = readActions(from, false)
  if (!v0) from.tag(2, 'nonce mode')
  return { signer, receiver, key, nonce, plainNonce, actions, signature: null }
}

export type Decoded =
  | { kind: 'transaction'; tx: NearTransaction }
  /** `signature` is null for the bytes a wallet is asked to sign. */
  | { kind: 'delegate'; delegate: NearDelegate; signature: NearSignature | null }
  | { kind: 'message'; message: string; nonce: Uint8Array; recipient: string; callbackUrl: string | null }

const MORE_BYTES = 'The transaction has bytes left over at the end.'

function whole<T>(bytes: Uint8Array, read: (from: Reader) => T, start = 0): T {
  const from = new Reader(bytes)
  from.at = start
  const value = read(from)
  return from.left === 0 ? value : fail(MORE_BYTES)
}

/** Any of the Borsh forms wallets, apps and relayers pass on. Bytes that can be read in two ways are refused. */
export function decode(bytes: Uint8Array): Decoded {
  const tag = bytes.length >= 4 ? new DataView(bytes.buffer, bytes.byteOffset).getUint32(0, true) : 0
  if (tag === TAG_DELEGATE || tag === TAG_DELEGATE_V2) {
    return { kind: 'delegate', delegate: whole(bytes, (from) => readDelegate(from, tag === TAG_DELEGATE ? 1 : 2), 4), signature: null }
  }
  if (tag === TAG_MESSAGE) {
    return whole(bytes, (from) => {
      const message = from.text('message', bytes.length)
      const nonce = from.take(32)
      const recipient = from.text('recipient', bytes.length)
      return { kind: 'message', message, nonce, recipient, callbackUrl: from.option(() => from.text('callback URL', bytes.length)) }
    }, 4)
  }
  const relayed = attempt(() => whole(bytes, (from) => readSignedDelegate(from, 1)))
  const tx = attempt(() => whole(bytes, (from): NearTransaction => {
    const found = readTransaction(from)
    return from.left === 0 ? found : { ...found, signature: readSignature(from, found.key!, bytes.subarray(0, from.at)) }
  }))
  if ('value' in tx && 'value' in relayed) return fail('The transaction can be read in two ways, so Custos cannot say what a wallet would do with it.')
  if ('value' in tx) return { kind: 'transaction', tx: tx.value }
  if ('value' in relayed) return { kind: 'delegate', delegate: relayed.value.delegate, signature: relayed.value.signature }
  throw tx.error
}

function attempt<T>(read: () => T): { value: T } | { error: unknown } {
  try {
    return { value: read() }
  } catch (error) {
    return { error }
  }
}
