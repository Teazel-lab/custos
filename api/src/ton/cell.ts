import { sha256 } from './sha256'

/**
 * TON cells and bags of cells (BOC), written by hand from the TON docs and block.tlb. A cell has up to 1023 bits and 4
 * references. Everything here reads untrusted input: sizes are bounded before anything is allocated, a cell may only refer to
 * cells after it, so there are no cycles, and one BOC can be read in one way only.
 */

/** Anything that is wrong with a cell, a BOC or the structure inside it. The message is safe to show. */
export class TonParseError extends Error {}

/** TON refuses larger messages itself. */
export const MAX_CELLS = 8_192
export const MAX_DEPTH = 512
const MAX_BITS = 1_023

export const ORDINARY = 0
export const PRUNED = 1
export const LIBRARY = 2
export const MERKLE_PROOF = 3
export const MERKLE_UPDATE = 4

const fail = (message: string): never => {
  throw new TonParseError(message)
}

const popcount = (mask: number) => (mask & 1) + ((mask >> 1) & 1) + ((mask >> 2) & 1)
/** The part of a level mask that counts at one level. */
const applied = (mask: number, level: number) => mask & ((1 << level) - 1)

export class Cell {
  /** Whole bytes. Bits past `length` are zero. */
  readonly bytes: Uint8Array
  readonly length: number
  readonly refs: readonly Cell[]
  /** ORDINARY, or the type of an exotic cell. */
  readonly type: number
  /** Which levels have a hash of their own. Zero unless a pruned branch is below. */
  readonly mask: number
  /** Hash and depth at levels 0 to 3. */
  readonly #hashes: readonly { hash: Uint8Array; depth: number }[]

  constructor(bytes: Uint8Array, length: number, refs: readonly Cell[], exotic = false) {
    if (length > MAX_BITS || refs.length > 4 || bytes.length !== Math.ceil(length / 8)) fail('A cell is too large.')
    this.bytes = bytes
    this.length = length
    this.refs = refs
    this.type = exotic ? exoticType(bytes, length) : ORDINARY
    this.mask = maskOf(this.type, bytes, length, refs)
    this.#hashes = hashesOf(this)
    if (this.depth > MAX_DEPTH) fail(`Cells are nested too deep (at most ${MAX_DEPTH}).`)
    if (this.type === MERKLE_PROOF || this.type === MERKLE_UPDATE) checkMerkle(this)
  }

  at(level: number): { hash: Uint8Array; depth: number } {
    return this.#hashes[Math.min(level, 3)]!
  }

  /** The representation hash: what a contract address and a signature are made from. */
  get hash(): Uint8Array {
    return this.at(3).hash
  }

  get depth(): number {
    return this.at(3).depth
  }

  get id(): string {
    return bytesToHex(this.hash)
  }

  get exotic(): boolean {
    return this.type !== ORDINARY
  }

  get empty(): boolean {
    return this.length === 0 && this.refs.length === 0 && !this.exotic
  }

  /** Reads an ordinary cell. The bits of an exotic cell are not data, and TVM would stop or load another cell instead. */
  read(): Slice {
    if (this.exotic) fail('An exotic cell is where data should be.')
    return new Slice(this)
  }
}

/** Finds bytes at any bit of the cells and of everything below them, because in TON an address starts at any bit. */
export function bitSearch(roots: readonly Cell[]): (wanted: Uint8Array) => boolean {
  const bitsOf = (bytes: Uint8Array) => Array.from(bytes, (byte) => byte.toString(2).padStart(8, '0')).join('')
  let texts: string[] | null = null
  const read = (): string[] => {
    // A small input can point at one large cell many times.
    const seen = new Set<Cell>()
    const open = [...roots]
    for (let cell = open.pop(); cell; cell = open.pop()) {
      if (seen.has(cell)) continue
      seen.add(cell)
      open.push(...cell.refs)
    }
    return [...seen].map((cell) => bitsOf(cell.bytes).slice(0, cell.length))
  }
  return (wanted) => {
    texts ??= read()
    const bits = bitsOf(wanted)
    return texts.some((text) => text.includes(bits))
  }
}

function exoticType(bytes: Uint8Array, length: number): number {
  const type = length >= 8 ? bytes[0]! : 0
  return type >= PRUNED && type <= MERKLE_UPDATE ? type : fail('An exotic cell has an unknown type.')
}

function maskOf(type: number, bytes: Uint8Array, length: number, refs: readonly Cell[]): number {
  const shape = (bits: number, count: number) => {
    if (length !== bits || refs.length !== count) fail('An exotic cell has the wrong size.')
  }
  if (type === ORDINARY) return refs.reduce((mask, ref) => mask | ref.mask, 0)
  if (type === PRUNED) {
    const mask = length >= 16 ? bytes[1]! : 0
    if (mask < 1 || mask > 7) fail('A pruned branch has a wrong level.')
    shape(16 + popcount(mask) * 272, 0)
    return mask
  }
  if (type === LIBRARY) {
    shape(264, 0)
    return 0
  }
  shape(type === MERKLE_PROOF ? 280 : 552, type === MERKLE_PROOF ? 1 : 2)
  return refs.reduce((mask, ref) => mask | ref.mask, 0) >> 1
}

/** The hash of a cell at each level, as the TON node computes it. */
function hashesOf(cell: Cell): { hash: Uint8Array; depth: number }[] {
  const { bytes, length, refs, type, mask } = cell
  const own: { hash: Uint8Array; depth: number }[] = []
  const merkle = type === MERKLE_PROOF || type === MERKLE_UPDATE ? 1 : 0
  for (let level = 0; level <= 3; level++) {
    if (level > 0 && ((mask >> (level - 1)) & 1) === 0) continue
    // A pruned branch carries its lower hashes as data and has only the highest as its own.
    if (type === PRUNED && applied(mask, level) !== mask) continue
    const previous = own.at(-1)
    const data = previous === undefined ? withTag(bytes, length) : previous.hash
    const repr = new Uint8Array(2 + data.length + refs.length * 34)
    repr[0] = refs.length + (type === ORDINARY ? 0 : 8) + applied(mask, level) * 32
    repr[1] = Math.floor(length / 8) + Math.ceil(length / 8)
    repr.set(data, 2)
    let depth = 0
    refs.forEach((ref, i) => {
      const child = ref.at(level + merkle)
      depth = Math.max(depth, child.depth + 1)
      repr[2 + data.length + i * 2] = child.depth >> 8
      repr[3 + data.length + i * 2] = child.depth & 255
      repr.set(child.hash, 2 + data.length + refs.length * 2 + i * 32)
    })
    own.push({ hash: sha256(repr), depth })
  }
  return [0, 1, 2, 3].map((level) => {
    const index = popcount(applied(mask, level))
    if (type !== PRUNED) return own[index]!
    const count = popcount(mask)
    if (index === count) return own[0]!
    return { hash: bytes.slice(2 + index * 32, 34 + index * 32), depth: (bytes[2 + count * 32 + index * 2]! << 8) | bytes[3 + count * 32 + index * 2]! }
  })
}

/** A Merkle cell repeats the hash and depth of what is below it. If they do not match, it proves nothing. */
function checkMerkle(cell: Cell): void {
  cell.refs.forEach((ref, i) => {
    const { hash, depth } = ref.at(0)
    const stored = cell.bytes.subarray(1 + i * 32, 33 + i * 32)
    const at = 1 + cell.refs.length * 32 + i * 2
    if (!sameBytes(stored, hash) || ((cell.bytes[at]! << 8) | cell.bytes[at + 1]!) !== depth) fail('A Merkle cell does not match what it proves.')
  })
}

/** The data bytes with the completion tag: a one and zeros up to the end of the last byte. */
function withTag(bytes: Uint8Array, length: number): Uint8Array {
  if (length % 8 === 0) return bytes
  const out = bytes.slice()
  out[out.length - 1]! |= 0x80 >> (length % 8)
  return out
}

/** Reads bits and references in order. Every read past the end throws. */
export class Slice {
  readonly cell: Cell
  at: number
  ref: number
  /** Where the bits end. Lower than the length of the cell when a signature at the end is left out. */
  end: number

  constructor(cell: Cell, at = 0, ref = 0, end = cell.length) {
    this.cell = cell
    this.at = at
    this.ref = ref
    this.end = end
  }

  get bits(): number {
    return this.end - this.at
  }

  get refs(): number {
    return this.cell.refs.length - this.ref
  }

  get done(): boolean {
    return this.bits === 0 && this.refs === 0
  }

  copy(): Slice {
    return new Slice(this.cell, this.at, this.ref, this.end)
  }

  bit(): boolean {
    if (this.bits < 1) fail('The data ends too early.')
    const value = (this.cell.bytes[this.at >> 3]! >> (7 - (this.at & 7))) & 1
    this.at += 1
    return value === 1
  }

  /** Up to 32 bits. */
  num(count: number): number {
    if (this.bits < count) fail('The data ends too early.')
    let value = 0
    for (let i = 0; i < count; i++) value = value * 2 + (this.bit() ? 1 : 0)
    return value
  }

  int(count: number): bigint {
    if (this.bits < count) fail('The data ends too early.')
    let value = 0n
    let left = count
    while (left > 0) {
      const step = Math.min(left, 32)
      value = (value << BigInt(step)) | BigInt(this.num(step))
      left -= step
    }
    return value
  }

  bytes(count: number): Uint8Array {
    if (this.bits < count * 8) fail('The data ends too early.')
    // Text is long and starts at a whole byte, so it is copied instead of read bit by bit.
    if ((this.at & 7) === 0) {
      const from = this.at >> 3
      this.at += count * 8
      return this.cell.bytes.slice(from, from + count)
    }
    return Uint8Array.from({ length: count }, () => this.num(8))
  }

  /** The next 32 bits without moving, or null when there are fewer. */
  peek32(): number | null {
    return this.bits < 32 ? null : this.copy().num(32)
  }

  next(): Cell {
    const cell = this.cell.refs[this.ref]
    if (!cell) return fail('A reference is missing.')
    this.ref += 1
    return cell
  }

  maybeNext(): Cell | null {
    return this.bit() ? this.next() : null
  }

  /** What is left, as a cell of its own. */
  rest(): Cell {
    return this.until(this.end, this.cell.refs.length)
  }

  /** The bits up to `at` and the references up to `ref`, as a cell of its own. */
  until(at: number, ref: number): Cell {
    const out = new Builder()
    const copy = new Slice(this.cell, this.at, this.ref, at)
    while (copy.bits > 0) out.bit(copy.bit())
    for (const child of this.cell.refs.slice(this.ref, ref)) out.ref(child)
    return out.end()
  }

  /** Throws when something is left: data nobody reads could hide something. */
  finish(): void {
    if (!this.done) fail('There is more data than the structure has room for.')
  }
}

export class Builder {
  readonly #bits: number[] = []
  readonly #refs: Cell[] = []

  bit(value: boolean | number): this {
    this.#bits.push(value ? 1 : 0)
    return this
  }

  uint(value: bigint | number, count: number): this {
    const big = BigInt.asUintN(count, BigInt(value))
    for (let i = count - 1; i >= 0; i--) this.#bits.push(Number((big >> BigInt(i)) & 1n))
    return this
  }

  bytes(value: Uint8Array): this {
    for (const byte of value) this.uint(byte, 8)
    return this
  }

  coins(value: bigint): this {
    const count = value === 0n ? 0 : Math.ceil(value.toString(2).length / 8)
    return this.uint(count, 4).uint(value, count * 8)
  }

  ref(cell: Cell): this {
    this.#refs.push(cell)
    return this
  }

  maybeRef(cell: Cell | null | undefined): this {
    return cell ? this.bit(1).ref(cell) : this.bit(0)
  }

  /** addr_none for null, addr_std for "workchain:hash". */
  address(raw: string | null): this {
    if (raw === null) return this.uint(0, 2)
    const [workchain, hash] = raw.split(':') as [string, string]
    return this.uint(4, 3).uint(BigInt(workchain), 8).uint(BigInt(`0x${hash}`), 256)
  }

  /** The bits and references of another cell, in place. */
  inline(cell: Cell): this {
    const slice = new Slice(cell)
    while (slice.bits > 0) this.bit(slice.bit())
    for (const ref of cell.refs) this.ref(ref)
    return this
  }

  end(exotic = false): Cell {
    const bytes = new Uint8Array(Math.ceil(this.#bits.length / 8))
    this.#bits.forEach((bit, i) => {
      if (bit) bytes[i >> 3]! |= 0x80 >> (i & 7)
    })
    return new Cell(bytes, this.#bits.length, [...this.#refs], exotic)
  }
}

const crcTable = (() => {
  const table = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let value = i
    for (let bit = 0; bit < 8; bit++) value = value & 1 ? (value >>> 1) ^ 0x82f63b78 : value >>> 1
    table[i] = value
  }
  return table
})()

export function crc32c(bytes: Uint8Array): number {
  let crc = 0xffffffff
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255]! ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

const MAGIC = 0xb5ee9c72
/** Two old forms with an index, the second one with a CRC. */
const MAGIC_INDEXED = 0x68ff65f3
const MAGIC_INDEXED_CRC = 0xacc3a728

/**
 * Reads a serialized bag of cells and returns its roots. Refused: another magic, truncated input, bytes after the end, a wrong
 * CRC32C, an index that does not match, cells no root leads to, absent cells, stored hashes, and more than MAX_CELLS cells.
 */
export function parseBoc(bytes: Uint8Array): Cell[] {
  let at = 0
  const read = (size: number): number => {
    if (at + size > bytes.length) fail('The bag of cells is cut off.')
    let value = 0
    for (let i = 0; i < size; i++) value = value * 256 + bytes[at++]!
    // Offsets can take 8 bytes. A value this large is larger than any input.
    return Number.isSafeInteger(value) ? value : fail('The bag of cells has a wrong size.')
  }
  const magic = read(4)
  if (magic !== MAGIC && magic !== MAGIC_INDEXED && magic !== MAGIC_INDEXED_CRC) fail('This is not a bag of cells.')
  const flags = read(1)
  const generic = magic === MAGIC
  const indexed = !generic || (flags & 0x80) !== 0
  const checked = generic ? (flags & 0x40) !== 0 : magic === MAGIC_INDEXED_CRC
  const cached = generic && (flags & 0x20) !== 0
  if (generic ? (flags & 0x18) !== 0 || (cached && !indexed) : flags > 7) fail('The bag of cells has unknown flags.')
  const size = generic ? flags & 7 : flags
  const offsetSize = read(1)
  if (size < 1 || size > 4 || offsetSize < 1 || offsetSize > 8) fail('The bag of cells has a wrong size.')
  const count = read(size)
  const rootCount = read(size)
  const absent = read(size)
  const total = read(offsetSize)
  if (count < 1 || count > MAX_CELLS) fail(`A bag of cells may have 1 to ${MAX_CELLS} cells here.`)
  if (rootCount < 1 || rootCount > count) fail('The bag of cells has a wrong number of roots.')
  if (absent !== 0) fail('The bag of cells leaves cells out.')
  if (!generic && rootCount !== 1) fail('The bag of cells has a wrong number of roots.')
  // The old forms always have one root, and it is the first cell.
  const rootIndexes = generic ? Array.from({ length: rootCount }, () => read(size)) : [0]
  const index = indexed ? Array.from({ length: count }, () => read(offsetSize)) : null
  const start = at
  const end = start + total
  if (end + (checked ? 4 : 0) !== bytes.length) fail(end + (checked ? 4 : 0) > bytes.length ? 'The bag of cells is cut off.' : 'There are bytes after the bag of cells.')
  if (checked) {
    const stored = new DataView(bytes.buffer, bytes.byteOffset + end, 4).getUint32(0, true)
    if (stored !== crc32c(bytes.subarray(0, end))) fail('The checksum of the bag of cells is wrong.')
  }

  const plans: { data: Uint8Array; length: number; refs: number[]; exotic: boolean; mask: number }[] = []
  for (let i = 0; i < count; i++) {
    if (at + 2 > end) fail('The bag of cells is cut off.')
    const [d1, d2] = [bytes[at++]!, bytes[at++]!]
    const refCount = d1 & 7
    if (refCount > 4) fail('A cell has too many references.')
    if ((d1 & 16) !== 0) fail('Bags of cells with stored hashes are not supported.')
    const byteCount = (d2 + 1) >> 1
    if (at + byteCount + refCount * size > end) fail('The bag of cells is cut off.')
    const data = bytes.slice(at, at + byteCount)
    at += byteCount
    let length = byteCount * 8
    if ((d2 & 1) !== 0) {
      const last = data[byteCount - 1]!
      const tag = last & -last
      // Without a tag there is no end, and a tag in the first bit means the byte is not needed.
      if (last === 0 || tag === 0x80) fail('A cell has a wrong ending.')
      data[byteCount - 1] = last ^ tag
      length -= Math.log2(tag) + 1
    }
    const refs = Array.from({ length: refCount }, () => read(size))
    if (refs.some((ref) => ref <= i || ref >= count)) fail('A cell refers to itself, to an earlier cell or to none.')
    if (index) {
      const stored = index[i]!
      if ((cached ? Math.floor(stored / 2) : stored) !== at - start) fail('The index of the bag of cells is wrong.')
    }
    plans.push({ data, length, refs, exotic: (d1 & 8) !== 0, mask: d1 >> 5 })
  }
  if (at !== end) fail('There are bytes after the last cell.')
  const used = new Set(rootIndexes)
  for (const plan of plans) for (const ref of plan.refs) used.add(ref)
  if (rootIndexes.some((root) => root >= count) || used.size !== count) fail('The bag of cells has cells that nothing refers to.')

  // Every reference points forward, so the last cell is built first and nothing is built twice.
  const cells = new Array<Cell>(count)
  for (let i = count - 1; i >= 0; i--) {
    const plan = plans[i]!
    const cell = new Cell(plan.data, plan.length, plan.refs.map((ref) => cells[ref]!), plan.exotic)
    if (cell.mask !== plan.mask) fail('A cell has a wrong level.')
    cells[i] = cell
  }
  return rootIndexes.map((root) => cells[root]!)
}

/** One root, without an index and with a CRC, like the TON SDKs write it. */
export function toBoc(root: Cell): Uint8Array {
  const order: Cell[] = []
  const seen = new Map<string, number>()
  const visit = (cell: Cell) => {
    if (seen.has(cell.id)) return
    seen.set(cell.id, 0)
    for (const ref of cell.refs) visit(ref)
    order.push(cell)
  }
  visit(root)
  order.reverse()
  order.forEach((cell, i) => seen.set(cell.id, i))
  const size = order.length < 256 ? 1 : 2
  const body: number[] = []
  const put = (value: number, count: number) => {
    for (let i = count - 1; i >= 0; i--) body.push(Math.floor(value / 256 ** i) % 256)
  }
  for (const cell of order) {
    put(cell.refs.length + (cell.exotic ? 8 : 0) + cell.mask * 32, 1)
    put(Math.floor(cell.length / 8) + Math.ceil(cell.length / 8), 1)
    body.push(...withTag(cell.bytes, cell.length))
    for (const ref of cell.refs) put(seen.get(ref.id)!, size)
  }
  const data = body.splice(0)
  put(MAGIC, 4)
  put(0x40 + size, 1)
  put(4, 1)
  put(order.length, size)
  put(1, size)
  put(0, size)
  put(data.length, 4)
  put(0, size)
  const out = new Uint8Array(body.length + data.length + 4)
  out.set(body)
  out.set(data, body.length)
  new DataView(out.buffer).setUint32(out.length - 4, crc32c(out.subarray(0, out.length - 4)), true)
  return out
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = ''
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

export function hexToBytes(hex: string): Uint8Array {
  return Uint8Array.from({ length: hex.length / 2 }, (_, i) => Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16))
}

export function toBase64(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text)
}

/** Standard or URL alphabet, with or without padding. Null for anything else. */
export function fromBase64(text: string): Uint8Array | null {
  const body = text.replace(/={1,2}$/, '')
  if (body.length % 4 === 1 || (text !== body && text.length % 4 !== 0)) return null
  if (!/^[A-Za-z0-9+/]*$/.test(body) && !/^[A-Za-z0-9_-]*$/.test(body)) return null
  const binary = atob(body.replaceAll('-', '+').replaceAll('_', '/'))
  return Uint8Array.from(binary, (char) => char.charCodeAt(0))
}

/** The bytes of a BOC written as hex or base64. Hex is taken only when it starts with a BOC magic, which no base64 BOC does. */
export function bocBytes(text: string): Uint8Array {
  if (/^(?:b5ee9c72|68ff65f3|acc3a728)(?:[0-9a-f]{2})*$/i.test(text)) return hexToBytes(text)
  const bytes = fromBase64(text)
  return bytes && bytes.length > 0 ? bytes : fail('This is not a bag of cells in base64 or hex.')
}

/** A BOC with exactly one root. More roots are refused: a wallet uses one, and the others would go unseen. */
export function parseRoot(text: string): Cell {
  const roots = parseBoc(bocBytes(text))
  return roots.length === 1 ? roots[0]! : fail('The bag of cells has more than one root. Send exactly one.')
}

export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i])
}
