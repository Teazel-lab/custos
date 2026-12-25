/** Hand written Borsh reading for NEAR. Every length is checked against the bytes that are left before anything is read. */

/** Input that is not what NEAR would accept. The message goes to the caller, so it never repeats the input. */
export class NearParseError extends Error {}

export const fail = (message: string): never => {
  throw new NearParseError(message)
}

const UTF8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

/** Text, or null when the bytes are not valid UTF-8. */
export function utf8(bytes: Uint8Array): string | null {
  try {
    return UTF8.decode(bytes)
  } catch {
    return null
  }
}

const LOOSE = new TextDecoder()

/** Text with a mark for whatever is not UTF-8. ASCII between other bytes, such as a key, comes out as it is. */
export const looseText = (bytes: Uint8Array): string => LOOSE.decode(bytes)

export class Reader {
  readonly bytes: Uint8Array
  at = 0

  constructor(bytes: Uint8Array) {
    this.bytes = bytes
  }

  get left(): number {
    return this.bytes.length - this.at
  }

  take(size: number): Uint8Array {
    if (size > this.left) return fail('The transaction is cut off.')
    this.at += size
    return this.bytes.subarray(this.at - size, this.at)
  }

  /** An unsigned little endian number of up to 4 bytes. */
  uint(size: 1 | 2 | 4): number {
    return this.take(size).reduceRight((value, byte) => value * 256 + byte, 0)
  }

  /** An unsigned little endian number of 8 or 16 bytes. */
  big(size: 8 | 16): bigint {
    return this.take(size).reduceRight((value, byte) => (value << 8n) | BigInt(byte), 0n)
  }

  /** The tag of an enum or an option. */
  tag(count: number, name: string): number {
    const tag = this.uint(1)
    return tag < count ? tag : fail(`The transaction has an unknown ${name} (${tag}).`)
  }

  /** Bytes with their length in front. */
  blob(): Uint8Array {
    return this.take(this.uint(4))
  }

  text(name: string, max: number): string {
    const bytes = this.blob()
    if (bytes.length > max) return fail(`The ${name} is longer than ${max} bytes.`)
    return utf8(bytes) ?? fail(`The ${name} is not valid text.`)
  }

  option<T>(read: () => T): T | null {
    return this.tag(2, 'option') === 1 ? read() : null
  }

  /** A list. The count is checked first: `least` is the size of the smallest item, so a huge count fails at once. */
  list<T>(name: string, max: number, least: number, read: () => T): T[] {
    const count = this.uint(4)
    if (count > max) return fail(`The transaction has more than ${max} ${name}.`)
    if (count * least > this.left) return fail('The transaction is cut off.')
    return Array.from({ length: count }, read)
  }
}
