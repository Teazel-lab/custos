/** The little of the protobuf wire format a Tron transaction needs. https://protobuf.dev/programming-guides/encoding/ */

export class TronParseError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'TronParseError'
  }
}

export type Field = { no: number; int: bigint } | { no: number; bytes: Uint8Array } | { no: number; fixed: true }

const bad = () => new TronParseError('transaction is not a valid Tron protobuf message.')

/** Every field of one message, in order. Throws on truncated or malformed input. */
export function readFields(bytes: Uint8Array): Field[] {
  const fields: Field[] = []
  let at = 0
  const varint = (): bigint => {
    let value = 0n
    for (let i = 0; i < 10; i++) {
      const byte = bytes[at++]
      if (byte === undefined) throw bad()
      value |= BigInt(byte & 0x7f) << BigInt(7 * i)
      if (byte < 0x80) return BigInt.asUintN(64, value)
    }
    throw bad()
  }
  while (at < bytes.length) {
    const tag = Number(varint())
    const no = Math.floor(tag / 8)
    const wire = tag % 8
    if (no < 1 || no > 0x1fffffff) throw bad()
    if (wire === 0) {
      fields.push({ no, int: varint() })
      continue
    }
    const size = wire === 2 ? Number(varint()) : wire === 1 ? 8 : wire === 5 ? 4 : NaN
    if (!(size <= bytes.length - at)) throw bad()
    fields.push(wire === 2 ? { no, bytes: bytes.subarray(at, at + size) } : { no, fixed: true })
    at += size
  }
  return fields
}
