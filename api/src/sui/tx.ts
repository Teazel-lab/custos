import { bytesToAddress } from './address'

/**
 * BCS TransactionData (what `tx.build()` returns), parsed by hand. Layout from the official source,
 * https://github.com/MystenLabs/sui/blob/main/crates/sui-types/src/transaction.rs (TransactionData, TransactionKind,
 * ProgrammableTransaction, CallArg, ObjectArg, FundsWithdrawalArg, Command, Argument, GasData, TransactionExpiration)
 * and the Move TypeTag. BCS: ULEB128 lengths and enum tags, little-endian integers.
 *
 * A tag this file does not know is an error, never a guess: the check then answers 400 instead of missing a command.
 */
export type SuiArgument =
  | { kind: 'gas' }
  | { kind: 'input'; index: number }
  | { kind: 'result'; index: number; nested: number | null }

export type SuiInput =
  | { kind: 'pure'; bytes: Uint8Array }
  | { kind: 'owned' | 'shared' | 'receiving'; id: string }
  | { kind: 'withdrawal'; amount: bigint; coinType: string; from: 'sender' | 'sponsor' | 'allowance' | 'frozen'; funder: string | null }

export type SuiCommand =
  | { kind: 'moveCall'; package: string; module: string; function: string; typeArguments: string[]; arguments: SuiArgument[] }
  | { kind: 'transfer'; objects: SuiArgument[]; recipient: SuiArgument }
  | { kind: 'split'; coin: SuiArgument; amounts: SuiArgument[] }
  | { kind: 'merge'; coin: SuiArgument; sources: SuiArgument[] }
  | { kind: 'publish' }
  | { kind: 'makeVec'; type: string | null; elements: SuiArgument[] }
  | { kind: 'upgrade'; package: string; ticket: SuiArgument }

export interface SuiTransactionData {
  sender: string
  inputs: SuiInput[]
  commands: SuiCommand[]
  gas: { payment: string[]; owner: string; price: bigint; budget: bigint }
  /** The 32-byte chain identifier a ValidDuring or Validity expiration is bound to, as 0x hex. Null when there is none. */
  expirationChain: string | null
}

export class SuiParseError extends Error {}

/** Deeper type nesting than the network accepts. */
const MAX_TYPE_DEPTH = 16
const PRIMITIVES = ['bool', 'u8', 'u64', 'u128', 'address', 'signer'] as const
const LATE_PRIMITIVES = ['u16', 'u32', 'u256'] as const
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

class Reader {
  offset = 0
  constructor(readonly bytes: Uint8Array) {}

  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new SuiParseError('Transaction is truncated.')
    const out = this.bytes.subarray(this.offset, this.offset + length)
    this.offset += length
    return out
  }

  u8(): number {
    return this.take(1)[0] as number
  }

  u16(): number {
    const [low, high] = this.take(2) as unknown as [number, number]
    return low | (high << 8)
  }

  u64(): bigint {
    return littleEndian(this.take(8))
  }

  /** A minimal ULEB128 number that fits in 32 bits, the BCS rule. */
  uleb(): number {
    let value = 0
    for (let shift = 0; shift < 35; shift += 7) {
      const byte = this.u8()
      value += (byte & 0x7f) * 2 ** shift
      if ((byte & 0x80) === 0) {
        if ((shift > 0 && byte === 0) || value > 0xffffffff) break
        return value
      }
    }
    throw new SuiParseError('Transaction has a bad length prefix.')
  }

  /** A length. Every element takes at least one byte, so a length past the end is a truncated transaction. */
  length(): number {
    const value = this.uleb()
    if (value > this.bytes.length - this.offset) throw new SuiParseError('Transaction is truncated.')
    return value
  }

  vector<T>(read: () => T): T[] {
    const length = this.length()
    const out: T[] = []
    for (let i = 0; i < length; i++) out.push(read())
    return out
  }

  option<T>(read: () => T): T | null {
    const tag = this.u8()
    if (tag > 1) throw new SuiParseError('Transaction has a bad optional value.')
    return tag === 1 ? read() : null
  }

  address = (): string => bytesToAddress(this.take(32))

  identifier(): string {
    const text = new TextDecoder().decode(this.take(this.length()))
    if (!IDENTIFIER.test(text)) throw new SuiParseError('Transaction has a bad Move identifier.')
    return text
  }
}

export function littleEndian(bytes: Uint8Array): bigint {
  let value = 0n
  for (let i = bytes.length - 1; i >= 0; i--) value = (value << 8n) | BigInt(bytes[i] as number)
  return value
}

export function parseTransactionData(bytes: Uint8Array): SuiTransactionData {
  const r = new Reader(bytes)
  if (r.uleb() !== 0) throw new SuiParseError('Transaction version is not supported.')
  if (r.uleb() !== 0) throw new SuiParseError('Only programmable transactions can be checked.')
  const inputs = r.vector(() => readInput(r))
  const commands = r.vector(() => readCommand(r))
  const sender = r.address()
  const payment = r.vector(() => readObjectRef(r))
  const gas = { payment, owner: r.address(), price: r.u64(), budget: r.u64() }
  const expirationChain = readExpiration(r)
  if (r.offset !== bytes.length) throw new SuiParseError('Transaction has trailing bytes.')
  return { sender, inputs, commands, gas, expirationChain }
}

function readObjectRef(r: Reader): string {
  const id = r.address()
  r.u64()
  readDigest(r)
  return id
}

function readDigest(r: Reader): Uint8Array {
  if (r.uleb() !== 32) throw new SuiParseError('Transaction has a bad digest.')
  return r.take(32)
}

function readInput(r: Reader): SuiInput {
  const tag = r.uleb()
  if (tag === 0) return { kind: 'pure', bytes: r.take(r.length()) }
  if (tag === 1) {
    const object = r.uleb()
    if (object === 0) return { kind: 'owned', id: readObjectRef(r) }
    if (object === 1) {
      const id = r.address()
      r.u64()
      if (r.uleb() > 2) throw new SuiParseError('Transaction has an unknown shared object mode.')
      return { kind: 'shared', id }
    }
    if (object === 2) return { kind: 'receiving', id: readObjectRef(r) }
    throw new SuiParseError('Transaction has an unknown object input.')
  }
  if (tag === 2) {
    if (r.uleb() !== 0) throw new SuiParseError('Transaction has an unknown withdrawal limit.')
    const amount = r.u64()
    if (r.uleb() !== 0) throw new SuiParseError('Transaction has an unknown withdrawal type.')
    const coinType = readType(r, 0)
    const source = r.uleb()
    const from = (['sender', 'sponsor', 'allowance', 'frozen'] as const)[source]
    if (!from) throw new SuiParseError('Transaction has an unknown withdrawal source.')
    let funder: string | null = null
    if (source >= 2) {
      funder = r.address()
      r.address()
    }
    return { kind: 'withdrawal', amount, coinType, from, funder }
  }
  throw new SuiParseError('Transaction has an unknown input.')
}

function readArgument(r: Reader): SuiArgument {
  const tag = r.uleb()
  if (tag === 0) return { kind: 'gas' }
  if (tag === 1) return { kind: 'input', index: r.u16() }
  if (tag === 2) return { kind: 'result', index: r.u16(), nested: null }
  if (tag === 3) return { kind: 'result', index: r.u16(), nested: r.u16() }
  throw new SuiParseError('Transaction has an unknown argument.')
}

function readCommand(r: Reader): SuiCommand {
  const argument = () => readArgument(r)
  const tag = r.uleb()
  switch (tag) {
    case 0:
      return {
        kind: 'moveCall',
        package: r.address(),
        module: r.identifier(),
        function: r.identifier(),
        typeArguments: r.vector(() => readType(r, 0)),
        arguments: r.vector(argument),
      }
    case 1:
      return { kind: 'transfer', objects: r.vector(argument), recipient: argument() }
    case 2:
      return { kind: 'split', coin: argument(), amounts: r.vector(argument) }
    case 3:
      return { kind: 'merge', coin: argument(), sources: r.vector(argument) }
    case 4:
      skipModules(r)
      return { kind: 'publish' }
    case 5:
      return { kind: 'makeVec', type: r.option(() => readType(r, 0)), elements: r.vector(argument) }
    case 6:
      skipModules(r)
      return { kind: 'upgrade', package: r.address(), ticket: argument() }
    default:
      throw new SuiParseError('Transaction has an unknown command.')
  }
}

/** Module bytes, then dependency ids. Custos does not read bytecode. */
function skipModules(r: Reader): void {
  r.vector(() => r.take(r.length()))
  r.vector(r.address)
}

function readType(r: Reader, depth: number): string {
  if (depth > MAX_TYPE_DEPTH) throw new SuiParseError('Transaction has a type that is nested too deeply.')
  const tag = r.uleb()
  const primitive = PRIMITIVES[tag] ?? LATE_PRIMITIVES[tag - 8]
  if (primitive) return primitive
  if (tag === 6) return `vector<${readType(r, depth + 1)}>`
  if (tag !== 7) throw new SuiParseError('Transaction has an unknown type.')
  const name = `${r.address()}::${r.identifier()}::${r.identifier()}`
  const parameters = r.vector(() => readType(r, depth + 1))
  return parameters.length > 0 ? `${name}<${parameters.join(',')}>` : name
}

function readExpiration(r: Reader): string | null {
  const tag = r.uleb()
  if (tag === 0) return null
  if (tag === 1) {
    r.u64()
    return null
  }
  if (tag > 3) throw new SuiParseError('Transaction has an unknown expiration.')
  for (let i = 0; i < 4; i++) r.option(() => r.u64())
  const chain = bytesToAddress(readDigest(r))
  r.take(4)
  if (tag === 3) {
    // Option<AllowedProposers>: an epoch and the committee indexes that may propose the transaction.
    r.option(() => {
      r.u64()
      r.vector(() => r.take(4))
    })
  }
  return chain
}

/** The address of a 32-byte pure input. Null for anything else, including the result of another command. */
export function pureAddress(tx: Pick<SuiTransactionData, 'inputs'>, argument: SuiArgument | undefined): string | null {
  const bytes = pureBytes(tx, argument)
  return bytes?.length === 32 ? bytesToAddress(bytes) : null
}

export function pureBytes(tx: Pick<SuiTransactionData, 'inputs'>, argument: SuiArgument | undefined): Uint8Array | null {
  if (argument?.kind !== 'input') return null
  const input = tx.inputs[argument.index]
  return input?.kind === 'pure' ? input.bytes : null
}

/** A pure vector<address>, or null when it is not one. */
export function pureAddresses(tx: Pick<SuiTransactionData, 'inputs'>, argument: SuiArgument | undefined): string[] | null {
  const bytes = pureBytes(tx, argument)
  if (!bytes) return null
  try {
    const r = new Reader(bytes)
    const out = r.vector(r.address)
    return r.offset === bytes.length ? out : null
  } catch {
    return null
  }
}
