/** Hand written XDR (RFC 4506) for Stellar: big endian, in units of 4 bytes. Every length is checked against the bytes that are left. */

/** Input that Stellar would not accept. The message goes to the caller, so it never repeats the input. */
export class StellarParseError extends Error {}

/** Values inside values, deeper than Custos reads them. */
export class NestingError extends StellarParseError {}

export const fail = (message: string): never => {
  throw new StellarParseError(message)
}

const CUT_OFF = 'The transaction is cut off.'
/** Nested values and calls. Real ones stay below 10, and the network refuses more than 100. */
export const MAX_NESTING = 48

export class Reader {
  readonly bytes: Uint8Array
  at = 0
  readonly #view: DataView
  #depth = 0

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  get left(): number {
    return this.bytes.length - this.at
  }

  #take(size: number): number {
    if (size > this.left) fail(CUT_OFF)
    const start = this.at
    this.at += size
    return start
  }

  u32(): number {
    return this.#view.getUint32(this.#take(4))
  }

  i32(): number {
    return this.#view.getInt32(this.#take(4))
  }

  u64(): bigint {
    return this.#view.getBigUint64(this.#take(8))
  }

  i64(): bigint {
    return this.#view.getBigInt64(this.#take(8))
  }

  bool(): boolean {
    const value = this.u32()
    return value > 1 ? fail('A yes or no value is neither.') : value === 1
  }

  /** Bytes of a fixed length. The fill up to a multiple of 4 must be zero, as stellar-core wants it. */
  fixed(size: number): Uint8Array {
    const start = this.#take(size)
    const fill = this.#take((4 - (size % 4)) % 4)
    if (this.bytes.subarray(fill, this.at).some((byte) => byte !== 0)) fail('The fill bytes after a value are not zero.')
    return this.bytes.slice(start, start + size)
  }

  opaque(max: number): Uint8Array {
    const size = this.u32()
    if (size > this.left) fail(CUT_OFF)
    return size > max ? fail('A value is longer than Stellar allows.') : this.fixed(size)
  }

  optional<T>(read: () => T): T | null {
    return this.bool() ? read() : null
  }

  /** Every element takes at least 4 bytes, so a length that cannot fit is refused before anything is read. */
  list<T>(max: number, read: () => T): T[] {
    const count = this.u32()
    if (count > max) fail('A list is longer than Stellar allows.')
    if (count * 4 > this.left) fail(CUT_OFF)
    return Array.from({ length: count }, read)
  }

  /** The number of a variant, which must be one of those that exist. */
  tag<T extends string>(names: readonly T[], what: string): T {
    return names[this.u32()] ?? fail(`Unknown kind of ${what}.`)
  }

  /** The `ext` that ends most structures. Only 0 exists. */
  ext(): void {
    if (this.u32() !== 0) fail('A structure has an extension Custos does not know.')
  }

  nested<T>(read: () => T, max = MAX_NESTING): T {
    if (this.#depth >= max) throw new NestingError('The transaction is nested too deeply.')
    this.#depth += 1
    try {
      return read()
    } finally {
      this.#depth -= 1
    }
  }

  end(): void {
    if (this.left > 0) fail('There are bytes left over after the transaction.')
  }
}

const u32 = (value: number): Uint8Array => Uint8Array.of(value >>> 24, value >>> 16, value >>> 8, value)

export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

/** The little Custos writes itself: signature payloads, contract ids and read only calls. */
export const write = {
  u32,
  fixed: (bytes: Uint8Array): Uint8Array => concat(bytes, new Uint8Array((4 - (bytes.length % 4)) % 4)),
  opaque: (bytes: Uint8Array): Uint8Array => concat(u32(bytes.length), bytes, new Uint8Array((4 - (bytes.length % 4)) % 4)),
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
const LOOSE = new TextDecoder()

/** Text, or null when the bytes are not valid UTF-8. */
export function utf8(bytes: Uint8Array): string | null {
  try {
    return UTF8.decode(bytes)
  } catch {
    return null
  }
}

/** Text with a mark for whatever is not UTF-8. */
export const looseText = (bytes: Uint8Array): string => LOOSE.decode(bytes)

export const toHex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
