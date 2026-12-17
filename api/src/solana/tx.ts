import { base58Encode, readCompactU16 } from './bytes'

/**
 * Wire format of a Solana transaction, parsed by hand.
 * https://solana.com/docs/core/transactions (legacy and versioned layout)
 * https://github.com/anza-xyz/solana-sdk/blob/master/message/src/versions/v0/mod.rs (v0 message and lookups)
 *
 *   compact-u16 signature count | 64-byte signatures |
 *   message: [0x80 | version] (v0 only) | 3-byte header | compact-u16 keys | 32-byte keys | 32-byte blockhash |
 *            compact-u16 instructions (u8 program index, compact-u16 account indexes, compact-u16 data) |
 *            v0 only: compact-u16 lookups (32-byte table, compact-u16 writable indexes, compact-u16 readonly indexes)
 */
export interface CompiledInstruction {
  programIdIndex: number
  accountIndexes: number[]
  data: Uint8Array
}

export interface AddressLookup {
  table: string
  writableIndexes: number[]
  readonlyIndexes: number[]
}

export interface ParsedTransaction {
  version: 'legacy' | 0
  signatureCount: number
  numRequiredSignatures: number
  numReadonlySigned: number
  numReadonlyUnsigned: number
  /** Static account keys, base58. */
  staticKeys: string[]
  recentBlockhash: string
  instructions: CompiledInstruction[]
  lookups: AddressLookup[]
}

export class TxParseError extends Error {}

class Reader {
  offset = 0
  constructor(readonly bytes: Uint8Array) {}

  u8(): number {
    const value = this.bytes[this.offset]
    if (value === undefined) throw new TxParseError('Transaction is truncated.')
    this.offset += 1
    return value
  }

  compact(): number {
    const read = readCompactU16(this.bytes, this.offset)
    if (!read) throw new TxParseError('Transaction has a bad length prefix.')
    this.offset = read.next
    return read.value
  }

  take(length: number): Uint8Array {
    if (this.offset + length > this.bytes.length) throw new TxParseError('Transaction is truncated.')
    const out = this.bytes.subarray(this.offset, this.offset + length)
    this.offset += length
    return out
  }
}

export function parseTransaction(bytes: Uint8Array): ParsedTransaction {
  const reader = new Reader(bytes)
  const signatureCount = reader.compact()
  reader.take(signatureCount * 64)
  let version: 'legacy' | 0 = 'legacy'
  let first = reader.u8()
  if (first & 0x80) {
    const number = first & 0x7f
    if (number !== 0) throw new TxParseError(`Transaction version ${number} is not supported.`)
    version = 0
    first = reader.u8()
  }
  const numRequiredSignatures = first
  const numReadonlySigned = reader.u8()
  const numReadonlyUnsigned = reader.u8()
  const keyCount = reader.compact()
  const staticKeys: string[] = []
  for (let i = 0; i < keyCount; i++) staticKeys.push(base58Encode(reader.take(32)))
  const recentBlockhash = base58Encode(reader.take(32))
  const instructionCount = reader.compact()
  const instructions: CompiledInstruction[] = []
  for (let i = 0; i < instructionCount; i++) {
    const programIdIndex = reader.u8()
    const accountCount = reader.compact()
    const accountIndexes = [...reader.take(accountCount)]
    const dataLength = reader.compact()
    instructions.push({ programIdIndex, accountIndexes, data: new Uint8Array(reader.take(dataLength)) })
  }
  const lookups: AddressLookup[] = []
  if (version === 0) {
    const lookupCount = reader.compact()
    for (let i = 0; i < lookupCount; i++) {
      const table = base58Encode(reader.take(32))
      const writableIndexes = [...reader.take(reader.compact())]
      const readonlyIndexes = [...reader.take(reader.compact())]
      lookups.push({ table, writableIndexes, readonlyIndexes })
    }
  }
  if (reader.offset !== bytes.length) throw new TxParseError('Transaction has trailing bytes.')
  if (numRequiredSignatures < 1) throw new TxParseError('Transaction needs at least one signer.')
  if (signatureCount !== numRequiredSignatures) throw new TxParseError('Signature count does not match the message header.')
  if (staticKeys.length < numRequiredSignatures || numReadonlySigned >= numRequiredSignatures) {
    throw new TxParseError('Message header does not match its account keys.')
  }
  if (numReadonlySigned + numReadonlyUnsigned > staticKeys.length) throw new TxParseError('Message header does not match its account keys.')
  const loaded = lookups.reduce((sum, lookup) => sum + lookup.writableIndexes.length + lookup.readonlyIndexes.length, 0)
  const total = staticKeys.length + loaded
  for (const instruction of instructions) {
    if (instruction.programIdIndex >= total || instruction.accountIndexes.some((index) => index >= total)) {
      throw new TxParseError('An instruction points at an account that is not in the message.')
    }
  }
  return { version, signatureCount, numRequiredSignatures, numReadonlySigned, numReadonlyUnsigned, staticKeys, recentBlockhash, instructions, lookups }
}

/** The keys that must sign: the first `numRequiredSignatures` static keys. The first is the fee payer. */
export function signerKeys(tx: ParsedTransaction): string[] {
  return tx.staticKeys.slice(0, tx.numRequiredSignatures)
}

export function isWritableStatic(tx: ParsedTransaction, index: number): boolean {
  if (index < tx.numRequiredSignatures) return index < tx.numRequiredSignatures - tx.numReadonlySigned
  return index < tx.staticKeys.length - tx.numReadonlyUnsigned
}

export function lookupCounts(tx: ParsedTransaction): { writable: number; readonly: number } {
  return {
    writable: tx.lookups.reduce((sum, lookup) => sum + lookup.writableIndexes.length, 0),
    readonly: tx.lookups.reduce((sum, lookup) => sum + lookup.readonlyIndexes.length, 0),
  }
}

/**
 * The full account list as instructions index it: static keys, then every writable lookup result, then every
 * readonly one. Null when a lookup cannot be resolved (no loadedAddresses, or counts that do not match).
 */
export function resolveAccounts(tx: ParsedTransaction, loaded: { writable?: unknown; readonly?: unknown } | null | undefined): string[] | null {
  if (tx.lookups.length === 0) return tx.staticKeys
  const counts = lookupCounts(tx)
  const writable = loaded?.writable
  const readonly = loaded?.readonly
  if (!Array.isArray(writable) || !Array.isArray(readonly)) return null
  if (writable.length !== counts.writable || readonly.length !== counts.readonly) return null
  if (![...writable, ...readonly].every((key) => typeof key === 'string' && key.length > 0)) return null
  return [...tx.staticKeys, ...(writable as string[]), ...(readonly as string[])]
}
