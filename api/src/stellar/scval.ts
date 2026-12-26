import { encodeKey } from './strkey'
import { concat, fail, looseText, toHex, type Reader } from './xdr'

/** Soroban values, contract calls and the authorizations that go with them. */

export type ScVal =
  | { type: 'address'; id: string }
  /** Every number, also a time. */
  | { type: 'u32' | 'i32' | 'u64' | 'i64' | 'u128' | 'i128' | 'u256' | 'i256'; value: bigint }
  | { type: 'symbol'; text: string }
  /** `text` has a mark for whatever is not UTF-8, and `hex` is what stands there. */
  | { type: 'string'; text: string; hex: string }
  | { type: 'bytes'; hex: string }
  | { type: 'vec'; items: ScVal[] }
  | { type: 'map'; entries: [ScVal, ScVal][] }
  | { type: 'bool'; value: boolean }
  /** Void, errors and the values a contract cannot get as an argument. */
  | { type: 'other' }

const VALUES = [
  'bool', 'void', 'error', 'u32', 'i32', 'u64', 'i64', 'timepoint', 'duration', 'u128', 'i128', 'u256', 'i256', 'bytes', 'string', 'symbol', 'vec', 'map', 'address', 'instance',
  'instanceKey', 'nonceKey', 'executableTag',
] as const
const ADDRESSES = ['account', 'contract', 'muxedAccount', 'claimableBalance', 'pool', 'muxedContract'] as const
/** Nothing in a request can be longer, because the request is not. */
const ANY = 0xffff_ffff
const OTHER: ScVal = { type: 'other' }

/** An account key. Only ed25519 exists. */
export function accountId(from: Reader): string {
  if (from.u32() !== 0) fail('Unknown kind of account key.')
  return encodeKey('G', from.fixed(32))
}

export function balanceId(from: Reader): Uint8Array {
  if (from.u32() !== 0) fail('Unknown kind of claimable balance.')
  return from.fixed(32)
}

export function scAddress(from: Reader): string {
  switch (from.tag(ADDRESSES, 'address')) {
    case 'account': return accountId(from)
    case 'contract': return encodeKey('C', from.fixed(32))
    case 'muxedAccount': return muxed(from, 'M')
    case 'muxedContract': return muxed(from, 'W')
    case 'claimableBalance': return encodeKey('B', concat(Uint8Array.of(0), balanceId(from)))
    case 'pool': return encodeKey('L', from.fixed(32))
  }
}

/** In XDR the id comes first, in a StrKey the key does. */
export function muxed(from: Reader, kind: 'M' | 'W'): string {
  const id = from.fixed(8)
  return encodeKey(kind, concat(from.fixed(32), id))
}

/** A number of several 64 bit parts. Only the first one has a sign. */
function parts(from: Reader, count: number, signed: boolean): bigint {
  let value = signed ? from.i64() : from.u64()
  for (let i = 1; i < count; i++) value = (value << 64n) | from.u64()
  return value
}

export function scVal(from: Reader): ScVal {
  return from.nested((): ScVal => {
    const type = from.tag(VALUES, 'contract value')
    switch (type) {
      case 'bool': return { type, value: from.bool() }
      case 'void':
      case 'instanceKey': return OTHER
      case 'error':
        if (from.u32() > 9) fail('Unknown kind of contract error.')
        from.u32()
        return OTHER
      case 'u32': return { type, value: BigInt(from.u32()) }
      case 'i32': return { type, value: BigInt(from.i32()) }
      case 'u64':
      case 'timepoint':
      case 'duration': return { type: 'u64', value: from.u64() }
      case 'i64': return { type, value: from.i64() }
      case 'u128': return { type, value: parts(from, 2, false) }
      case 'i128': return { type, value: parts(from, 2, true) }
      case 'u256': return { type, value: parts(from, 4, false) }
      case 'i256': return { type, value: parts(from, 4, true) }
      case 'bytes': return { type, hex: toHex(from.opaque(ANY)) }
      case 'string': {
        const bytes = from.opaque(ANY)
        return { type, text: looseText(bytes), hex: toHex(bytes) }
      }
      case 'symbol': return { type, text: symbol(from) }
      case 'vec': return { type, items: from.optional(() => from.list(ANY, () => scVal(from))) ?? [] }
      case 'map': return { type, entries: from.optional(() => entries(from)) ?? [] }
      case 'address': return { type, id: scAddress(from) }
      case 'instance':
        executable(from)
        from.optional(() => entries(from))
        return OTHER
      case 'nonceKey':
        from.i64()
        return OTHER
      case 'executableTag':
        from.opaque(ANY)
        return OTHER
    }
  })
}

const entries = (from: Reader): [ScVal, ScVal][] => from.list(ANY, (): [ScVal, ScVal] => [scVal(from), scVal(from)])

function symbol(from: Reader): string {
  const text = looseText(from.opaque(32))
  return /^\w*$/.test(text) ? text : fail('A contract symbol has characters it cannot have.')
}

export type Executable = { type: 'wasm'; hash: string } | { type: 'asset' } | { type: 'external'; owner: string }

function executable(from: Reader): Executable {
  const type = from.tag(['wasm', 'asset', 'external'], 'contract code')
  if (type === 'wasm') return { type, hash: toHex(from.fixed(32)) }
  if (type === 'asset') return { type }
  const owner = scAddress(from)
  from.opaque(ANY)
  return { type, owner }
}

/** What a contract is asked to do, or a contract that is made. `asset` is the key of a Stellar asset that gets its contract, and `args` go to the constructor. */
export type HostCall =
  | { type: 'invoke'; contract: string; fn: string; args: ScVal[] }
  | { type: 'create'; code: Executable; asset: string | null; args: ScVal[] }

export function invokeArgs(from: Reader): HostCall {
  const contract = scAddress(from)
  if (!contract.startsWith('C')) fail('A call goes to something that is not a contract.')
  return { type: 'invoke', contract, fn: symbol(from), args: from.list(ANY, () => scVal(from)) }
}

export function createArgs(from: Reader, hasArguments: boolean, asset: (from: Reader) => string): HostCall {
  const preimage = from.tag(['address', 'asset'], 'contract origin')
  let key: string | null = null
  if (preimage === 'asset') key = asset(from)
  else {
    scAddress(from)
    from.fixed(32)
  }
  const code = executable(from)
  return { type: 'create', code, asset: key, args: hasArguments ? from.list(ANY, () => scVal(from)) : [] }
}

/** One call and everything it may call for the account that signs it. */
export interface Invocation {
  call: HostCall
  subs: Invocation[]
}

export interface AuthEntry {
  /** Null: whoever the operation is from, with the signature of the transaction itself. */
  address: string | null
  /** The ledger until which the signature is good. Null without an address. */
  until: number | null
  isSigned: boolean
  /** Others who sign in place of the address. */
  delegates: string[]
  root: Invocation
}

function invocation(from: Reader, asset: (from: Reader) => string): Invocation {
  return from.nested(() => {
    const type = from.tag(['invoke', 'create', 'createV2'], 'authorized call')
    const call = type === 'invoke' ? invokeArgs(from) : createArgs(from, type === 'createV2', asset)
    return { call, subs: from.list(ANY, () => invocation(from, asset)) }
  })
}

function delegate(from: Reader): string[] {
  return from.nested(() => {
    const id = scAddress(from)
    scVal(from)
    return [id, ...from.list(ANY, () => delegate(from)).flat()]
  })
}

export function authEntry(from: Reader, asset: (from: Reader) => string): AuthEntry {
  const type = from.tag(['source', 'address', 'addressV2', 'delegates'], 'authorization')
  if (type === 'source') return { address: null, until: null, isSigned: false, delegates: [], root: invocation(from, asset) }
  const address = scAddress(from)
  from.i64()
  const until = from.u32()
  const isSigned = scVal(from).type !== 'other'
  const delegates = type === 'delegates' ? from.list(ANY, () => delegate(from)).flat() : []
  return { address, until, isSigned, delegates, root: invocation(from, asset) }
}
