import { Builder, Slice, TonParseError, type Cell } from './cell'

/** The structures of block.tlb that a wallet request is made of: messages, contract code and data, and output actions. */

const fail = (message: string): never => {
  throw new TonParseError(message)
}

/** An internal address: "workchain:hash", or null for addr_none. Every other form throws, because Custos could not name it. */
export function readAddress(slice: Slice): string | null {
  const tag = slice.num(2)
  if (tag === 0) return null
  if (tag !== 2) return fail('An address is in a form Custos does not read.')
  // Anycast rewrites the first bits of an address, so the one shown would not be the real one.
  if (slice.bit()) return fail('An address is in a form Custos does not read.')
  const workchain = slice.num(8)
  return `${workchain > 127 ? workchain - 256 : workchain}:${slice.int(256).toString(16).padStart(64, '0')}`
}

function skipExternalAddress(slice: Slice): void {
  const tag = slice.num(2)
  if (tag === 0) return
  if (tag !== 1) fail('An address is in a form Custos does not read.')
  let left = slice.num(9)
  for (; left > 0; left -= Math.min(left, 32)) slice.num(Math.min(left, 32))
}

/** VarUInteger 16: the form of every amount. */
export function readCoins(slice: Slice): bigint {
  return slice.int(slice.num(4) * 8)
}

/**
 * The entries of a dictionary (HashmapE) with keys of `keyBits`. A dictionary is a tree where one cell can be used in many
 * places, so a small input can describe a huge one. Reading stops with an error after `limit` entries.
 */
export function readDict(root: Cell | null, keyBits: number, limit: number): [key: bigint, value: Slice][] {
  const out: [bigint, Slice][] = []
  const walk = (cell: Cell, prefix: bigint, left: number) => {
    const slice = cell.read()
    const [label, length] = readLabel(slice, left)
    const key = (prefix << BigInt(length)) | label
    const rest = left - length
    if (rest === 0) {
      if (out.length >= limit) fail(`A dictionary has more than ${limit} entries.`)
      out.push([key, slice])
      return
    }
    const [zero, one] = [slice.next(), slice.next()]
    walk(zero, key << 1n, rest - 1)
    walk(one, (key << 1n) | 1n, rest - 1)
  }
  if (root) walk(root, 0n, keyBits)
  return out
}

function readLabel(slice: Slice, max: number): [label: bigint, length: number] {
  let length = 0
  const sizeBits = max === 0 ? 0 : max.toString(2).length
  if (!slice.bit()) {
    while (slice.bit()) length += 1
  } else if (!slice.bit()) {
    length = slice.num(sizeBits)
  } else {
    const bit = slice.bit()
    length = slice.num(sizeBits)
    if (length > max) fail('A dictionary is broken.')
    return [bit ? (1n << BigInt(length)) - 1n : 0n, length]
  }
  if (length > max) fail('A dictionary is broken.')
  return [slice.int(length), length]
}

/** Extra currencies by id. */
export function readExtra(root: Cell | null): [id: number, amount: bigint][] {
  return readDict(root, 32, 64).map(([id, slice]) => {
    const amount = slice.int(slice.num(5) * 8)
    slice.finish()
    return [Number(id), amount]
  })
}

/** Code and data that come with a message. `id` is their hash: the address they belong to. */
export interface StateInit {
  id: string
  code: Cell | null
  data: Cell | null
  /** Public libraries, a split depth or a tick tock flag. No wallet or token uses them. */
  unusual: boolean
  /** All of it in one cell. */
  root: Cell
}

export function readStateInit(cell: Cell): StateInit {
  const slice = cell.read()
  const init = stateInitIn(slice)
  slice.finish()
  return init
}

function stateInitIn(slice: Slice): StateInit {
  const from = slice.copy()
  const split = slice.bit()
  if (split) slice.num(5)
  const special = slice.bit()
  if (special) slice.num(2)
  const code = slice.maybeNext()
  const data = slice.maybeNext()
  const library = slice.maybeNext()
  const root = from.until(slice.at, slice.ref)
  return { id: root.id, root, code, data, unusual: split || special || library !== null }
}

export interface InternalMessage {
  kind: 'internal'
  bounce: boolean
  bounced: boolean
  from: string | null
  to: string | null
  value: bigint
  extra: [id: number, amount: bigint][]
  init: StateInit | null
  body: Cell
}

export interface ExternalMessage {
  kind: 'external'
  to: string | null
  init: StateInit | null
  body: Cell
}

/** A log entry of a contract. It goes to nobody and moves nothing. */
export interface LogMessage {
  kind: 'log'
}

export type TonMessage = InternalMessage | ExternalMessage | LogMessage

/** MessageRelaxed: what a wallet sends, and what is sent to it. The whole cell must be used. */
export function readMessage(cell: Cell): TonMessage {
  const slice = cell.read()
  let head: Omit<InternalMessage, 'init' | 'body'> | Omit<ExternalMessage, 'init' | 'body'> | LogMessage
  if (!slice.bit()) {
    slice.bit()
    const [bounce, bounced] = [slice.bit(), slice.bit()]
    const from = readAddress(slice)
    const to = readAddress(slice)
    const value = readCoins(slice)
    const extra = readExtra(slice.maybeNext())
    readCoins(slice)
    readCoins(slice)
    slice.num(32)
    slice.num(32)
    slice.num(32)
    head = { kind: 'internal', bounce, bounced, from, to, value, extra }
  } else if (!slice.bit()) {
    skipExternalAddress(slice)
    const to = readAddress(slice)
    readCoins(slice)
    head = { kind: 'external', to }
  } else {
    readAddress(slice)
    skipExternalAddress(slice)
    slice.num(32)
    slice.num(32)
    slice.num(32)
    head = { kind: 'log' }
  }
  const init = slice.bit() ? (slice.bit() ? readStateInit(slice.next()) : stateInitIn(slice)) : null
  const body = either(slice)
  return head.kind === 'log' ? head : { ...head, init, body }
}

/** Either X ^X: the rest of the cell, or one reference and nothing else. */
export function either(slice: Slice): Cell {
  if (!slice.bit()) {
    const rest = slice.rest()
    slice.at = slice.end
    slice.ref = slice.cell.refs.length
    return rest
  }
  const cell = slice.next()
  slice.finish()
  return cell
}

export type OutAction =
  | { kind: 'send'; mode: number; message: Cell }
  | { kind: 'set_code'; code: Cell }
  | { kind: 'reserve'; mode: number }
  | { kind: 'library' }

/** TON runs at most 255 actions. */
export const MAX_ACTIONS = 255

/** OutList: a chain where every cell holds one action and a reference to the ones before it. Oldest first. */
export function readActions(list: Cell): OutAction[] {
  const out: OutAction[] = []
  let cell = list
  while (!cell.empty) {
    if (out.length >= MAX_ACTIONS) fail(`A wallet request has more than ${MAX_ACTIONS} actions.`)
    const slice = cell.read()
    const previous = slice.next()
    const tag = slice.num(32)
    if (tag === 0x0ec3c86d) out.push({ kind: 'send', mode: slice.num(8), message: slice.next() })
    else if (tag === 0xad4de08e) out.push({ kind: 'set_code', code: slice.next() })
    else if (tag === 0x36e6b809) {
      out.push({ kind: 'reserve', mode: slice.num(8) })
      readCoins(slice)
      slice.maybeNext()
    } else if (tag === 0x26fa1dd4) {
      slice.num(7)
      if (slice.bit()) slice.next()
      else slice.int(256)
      out.push({ kind: 'library' })
    } else fail('A wallet request has an action of an unknown type.')
    slice.finish()
    cell = previous
  }
  return out.reverse()
}

/** An address as the only content of a cell: how one is passed to a get method. */
export const addressCell = (raw: string): Cell => new Builder().address(raw).end()
