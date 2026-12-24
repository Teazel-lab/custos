import { Builder, bytesToHex, Slice, TonParseError, type Cell } from './cell'
import { readActions, readAddress, readCoins, readDict, readMessage, readStateInit, type StateInit, type TonMessage } from './tlb'

/**
 * The wallet contracts, and the request each of them takes: what the owner signs. Sources: ton-blockchain/wallet-contract
 * (v4), wallet-contract-v5, highload-wallet-contract-v3, highload-wallet-v2-code.fc, and tonkeeper/tongo for v1 to v3 and the
 * v5 beta.
 */

export type Layout = 'v1' | 'v2' | 'v3' | 'v4' | 'v5' | 'v5beta' | 'highload_v2' | 'highload_v3'

export interface WalletCode {
  name: string
  layout: Layout
}

/** Code hashes: docs.ton.org (wallet history) for v1 to v5, and the hash of the published code for the others. */
const WALLETS: ReadonlyMap<string, WalletCode> = new Map([
  ['a0cfc2c48aee16a271f2cfc0b7382d81756cecb1017d077faaab3bb602f6868c', { name: 'v1r1', layout: 'v1' }],
  ['d4902fcc9fad74698fa8e353220a68da0dcf72e32bcb2eb9ee04217c17d3062c', { name: 'v1r2', layout: 'v1' }],
  ['587cc789eff1c84f46ec3797e45fc809a14ff5ae24f1e0c7a6a99cc9dc9061ff', { name: 'v1r3', layout: 'v1' }],
  ['5c9a5e68c108e18721a07c42f9956bfb39ad77ec6d624b60c576ec88eee65329', { name: 'v2r1', layout: 'v2' }],
  ['fe9530d3243853083ef2ef0b4c2908c0abf6fa1c31ea243aacaa5bf8c7d753f1', { name: 'v2r2', layout: 'v2' }],
  ['b61041a58a7980b946e8fb9e198e3c904d24799ffa36574ea4251c41a566f581', { name: 'v3r1', layout: 'v3' }],
  ['84dafa449f98a6987789ba232358072bc0f76dc4524002a5d0918b9a75d2d599', { name: 'v3r2', layout: 'v3' }],
  ['64dd54805522c5be8a9db59cea0105ccf0d08786ca79beb8cb79e880a8d7322d', { name: 'v4r1', layout: 'v4' }],
  ['feb5ff6820e2ff0d9483e7e0d62c817d846789fb4ae580c878866d959dabd5c0', { name: 'v4r2', layout: 'v4' }],
  ['20834b7b72b112147e1b2fb457b84e74d1a30f04f737d4f62a668e9552d2b72f', { name: 'v5r1', layout: 'v5' }],
  // The code of a v5 beta wallet is a reference to a library, and this is the hash of the reference.
  ['f3d7ca53493deedac28b381986a849403cbac3d2c584779af081065af0ac4b93', { name: 'v5 beta', layout: 'v5beta' }],
  ['9494d1cc8edf12f05671a1a9ba09921096eb50811e1924ec65c3c629fbb80812', { name: 'highload v2', layout: 'highload_v2' }],
  ['8ceb45b3cd4b5cc60eaae1c13b9c092392677fe536b2e9b2d801b62eff931fe1', { name: 'highload v2r1', layout: 'highload_v2' }],
  ['203dd4f358adb49993129aa925cac39916b68a0e4f78d26e8f2c2b69eafa5679', { name: 'highload v2r2', layout: 'highload_v2' }],
  ['11acad7955844090f283bf238bc1449871f783e7cc0979408d3f4859483e8525', { name: 'highload v3', layout: 'highload_v3' }],
])

export function walletCode(codeHash: string | null | undefined): WalletCode | null {
  return (codeHash && WALLETS.get(codeHash)) || null
}

/** Something a request does to the wallet itself. */
export type Control =
  | { kind: 'plugin_install' | 'plugin_remove' | 'extension_add' | 'extension_remove'; address: string }
  | { kind: 'signature'; allowed: boolean }
  | { kind: 'set_code'; codeHash: string }
  | { kind: 'reserve' | 'library' }

export interface WalletSend {
  mode: number
  /** Null when the message is in a form Custos does not read. */
  message: TonMessage | null
}

export interface WalletRequest {
  layout: Layout
  /** False when the signature is missing or all zeros, as in a request that is only simulated. */
  signed: boolean
  signature: Uint8Array | null
  /** What the signature covers. */
  signedHash: Uint8Array
  walletId: number | null
  seqno: number | null
  /** Unix seconds. */
  validUntil: number | null
  /** The network a v5 beta request names. */
  networkId: number | null
  sends: WalletSend[]
  controls: Control[]
}

type Parsed = Omit<WalletRequest, 'signed' | 'signature' | 'signedHash' | 'layout'>
const blank = (): Parsed => ({ walletId: null, seqno: null, validUntil: null, networkId: null, sends: [], controls: [] })

function send(mode: number, cell: Cell): WalletSend {
  try {
    return { mode, message: readMessage(cell) }
  } catch (err) {
    if (err instanceof TonParseError) return { mode, message: null }
    throw err
  }
}

/** Modes and messages up to the end: one mode of 8 bits per reference. */
function pairs(slice: Slice): WalletSend[] {
  const out: WalletSend[] = []
  while (slice.refs > 0) out.push(send(slice.num(8), slice.next()))
  return out
}

function fromActions(list: Cell | null, out: Parsed): void {
  for (const action of list ? readActions(list) : []) {
    if (action.kind === 'send') out.sends.push(send(action.mode, action.message))
    else if (action.kind === 'set_code') out.controls.push({ kind: 'set_code', codeHash: action.code.id })
    else out.controls.push({ kind: action.kind })
  }
}

const NOTE = 0x6e6f7465
const DESTRUCT = 0x64737472

function pluginAddress(slice: Slice): string {
  const workchain = slice.num(8)
  return `${workchain > 127 ? workchain - 256 : workchain}:${bytesToHex(slice.bytes(32))}`
}

/** v4 operations 1 to 3. The wallet makes the message itself, always with mode 3 and bounceable. */
function pluginOp(op: number, slice: Slice, out: Parsed): void {
  const message = (to: string, value: bigint, init: StateInit | null, body: Cell) =>
    out.sends.push({ mode: 3, message: { kind: 'internal', bounce: true, bounced: false, from: null, to, value, extra: [], init, body } })
  if (op === 1) {
    const workchain = slice.num(8)
    const value = readCoins(slice)
    const init = readStateInit(slice.next())
    const body = slice.next()
    const address = `${workchain > 127 ? workchain - 256 : workchain}:${init.id}`
    out.controls.push({ kind: 'plugin_install', address })
    message(address, value, init, body)
    return
  }
  const address = pluginAddress(slice)
  const value = readCoins(slice)
  const query = slice.int(64)
  out.controls.push({ kind: op === 2 ? 'plugin_install' : 'plugin_remove', address })
  message(address, value, null, noteBody(op === 2 ? NOTE : DESTRUCT, query))
}

function noteBody(op: number, query: bigint): Cell {
  return new Builder().uint(op, 32).uint(query, 64).end()
}

/** The extended actions of v5: a chain of cells, one action in each. */
function extendedActions(first: Slice, out: Parsed): void {
  let slice = first
  for (let count = 0; ; count++) {
    if (count >= 255) throw new TonParseError('A wallet request has too many actions.')
    const tag = slice.num(8)
    if (tag === 2 || tag === 3) {
      const address = readAddress(slice)
      if (address === null) throw new TonParseError('An extension has no address.')
      out.controls.push({ kind: tag === 2 ? 'extension_add' : 'extension_remove', address })
    } else if (tag === 4) out.controls.push({ kind: 'signature', allowed: slice.bit() })
    else throw new TonParseError('A wallet request has an action of an unknown type.')
    if (slice.refs === 0) {
      // The caller finishes the first cell. Every later one ends here.
      if (count > 0) slice.finish()
      return
    }
    const next = slice.next().read()
    slice.finish()
    slice = next
  }
}

const V5_EXTERNAL = 0x7369676e
export const V5_INTERNAL = 0x73696e74

/** One reader per layout. Each must use every bit and reference, or the layout is not the one. */
const READERS: Record<Layout, (slice: Slice) => Parsed> = {
  v1: (slice) => ({ ...blank(), seqno: slice.num(32), sends: pairs(slice) }),
  v2: (slice) => ({ ...blank(), seqno: slice.num(32), validUntil: slice.num(32), sends: pairs(slice) }),
  v3: (slice) => ({ ...blank(), walletId: slice.num(32), validUntil: slice.num(32), seqno: slice.num(32), sends: pairs(slice) }),
  v4: (slice) => {
    const out = { ...blank(), walletId: slice.num(32), validUntil: slice.num(32), seqno: slice.num(32) }
    const op = slice.num(8)
    if (op > 3) throw new TonParseError('A wallet request has an unknown operation.')
    if (op === 0) out.sends = pairs(slice)
    else pluginOp(op, slice, out)
    return out
  },
  v5: (slice) => {
    v5Prefix(slice)
    const out = { ...blank(), walletId: slice.num(32), validUntil: slice.num(32), seqno: slice.num(32) }
    fromActions(slice.maybeNext(), out)
    if (slice.bit()) extendedActions(slice, out)
    return out
  },
  v5beta: (slice) => {
    v5Prefix(slice)
    const networkId = slice.num(32) | 0
    slice.num(16)
    const out = { ...blank(), networkId, walletId: slice.num(32), validUntil: slice.num(32), seqno: slice.num(32) }
    if (slice.bit()) throw new TonParseError('This v5 beta request has extended actions.')
    fromActions(slice.next(), out)
    return out
  },
  highload_v2: (slice) => {
    const out = { ...blank(), walletId: slice.num(32), validUntil: slice.num(32) }
    slice.num(32)
    out.sends = readDict(slice.maybeNext(), 16, 254).map(([, item]) => {
      const one = send(item.num(8), item.next())
      item.finish()
      return one
    })
    return out
  },
  highload_v3: (slice) => {
    const out = { ...blank(), walletId: slice.num(32) }
    const message = slice.next()
    out.sends = [send(slice.num(8), message)]
    slice.num(23)
    const created = Number(slice.int(64))
    out.validUntil = created + slice.num(22)
    return out
  },
}

function v5Prefix(slice: Slice): void {
  const prefix = slice.num(32)
  if (prefix !== V5_EXTERNAL && prefix !== V5_INTERNAL) throw new TonParseError('This is not a v5 request.')
}

const LAYOUTS = Object.keys(READERS) as Layout[]
const SIGNATURE_BITS = 512

/**
 * Every way to read a cell as the signed or unsigned request of a wallet. The layouts have different lengths for the same
 * number of messages, so an honest request fits one. The caller refuses input that fits more. A reading where every message
 * can be read wins over one where some cannot: a wallet that took the other one would fail on them. Without any such reading a
 * signed one is still returned, so that the check can say what it does not see.
 */
export function readRequests(cell: Cell): WalletRequest[] {
  if (cell.exotic) return []
  const out: WalletRequest[] = []
  for (const layout of LAYOUTS) {
    for (const withSignature of [true, false]) {
      try {
        const found = readRequest(cell, layout, withSignature)
        if (found) out.push(found)
      } catch (err) {
        if (!(err instanceof TonParseError)) throw err
      }
    }
  }
  const clean = out.filter((request) => request.sends.every((item) => item.message !== null))
  return clean.length > 0 ? clean : out.filter((request) => request.signature !== null)
}

function readRequest(cell: Cell, layout: Layout, withSignature: boolean): WalletRequest | null {
  if (withSignature && cell.length < SIGNATURE_BITS) return null
  let slice = new Slice(cell)
  let signature: Uint8Array | null = null
  let signedHash = cell.hash
  if (withSignature && (layout === 'v5' || layout === 'v5beta')) {
    // v5 puts the signature last.
    const end = cell.length - SIGNATURE_BITS
    signature = new Slice(cell, end).bytes(64)
    slice = new Slice(cell, 0, 0, end)
    signedHash = slice.rest().hash
  } else if (withSignature) {
    signature = slice.bytes(64)
    if (layout === 'highload_v3') {
      const inner = slice.next()
      slice.finish()
      slice = inner.read()
      signedHash = inner.hash
    } else signedHash = slice.rest().hash
  }
  const parsed = READERS[layout](slice)
  slice.finish()
  return { layout, signed: signature !== null && signature.some((byte) => byte !== 0), signature, signedHash, ...parsed }
}

/** The same request with zeros for its signature. Nobody can send that one. */
export function withoutSignature(cell: Cell, { layout, signed }: WalletRequest): Cell {
  if (!signed) return cell
  const from = layout === 'v5' || layout === 'v5beta' ? cell.length - SIGNATURE_BITS : 0
  const slice = new Slice(cell)
  const out = new Builder()
  for (let at = 0; at < cell.length; at++) {
    const bit = slice.bit()
    out.bit(bit && (at < from || at >= from + SIGNATURE_BITS))
  }
  for (const ref of cell.refs) out.ref(ref)
  return out.end()
}

/** True when a message body is a v5 request with a signature: whoever sees it can send it. One that cannot be read counts too. */
export function carriesSignature(body: Cell | null): boolean {
  if (body === null || body.exotic || new Slice(body).peek32() !== V5_INTERNAL) return false
  const requests = readRequests(body)
  return requests.length === 0 || requests.some((request) => request.signed)
}

/** The batch a highload v3 wallet sends to itself: internal_transfer with a list of actions. */
export function readBatch(body: Cell): Pick<WalletRequest, 'sends' | 'controls'> {
  const slice = body.read()
  slice.num(32)
  slice.int(64)
  const out = blank()
  fromActions(slice.next(), out)
  slice.finish()
  return out
}

/** What the data of a wallet says. */
export interface WalletState {
  seqno: number | null
  walletId: number | null
  publicKey: Uint8Array
  /** Installed plugins (v4) or extensions (v5): contracts that can act for the wallet. */
  helpers: string[]
  /** Only v5 can turn signatures off. */
  signatureAllowed: boolean
}

/** Null when the data does not have the form of this wallet. */
export function readWalletState(layout: Layout, data: Cell | null, workchain: number): WalletState | null {
  if (!data) return null
  try {
    const slice = data.read()
    const out: WalletState = { seqno: null, walletId: null, publicKey: new Uint8Array(), helpers: [], signatureAllowed: true }
    if (layout === 'highload_v3') {
      out.publicKey = slice.bytes(32)
      out.walletId = slice.num(32)
      return out
    }
    if (layout === 'highload_v2') {
      out.walletId = slice.num(32)
      slice.int(64)
      out.publicKey = slice.bytes(32)
      return out
    }
    if (layout === 'v5') out.signatureAllowed = slice.bit()
    // 33 bits in the beta, whose first one is the sign.
    if (layout === 'v5beta') slice.num(1)
    out.seqno = slice.num(32)
    if (layout === 'v5beta') slice.num(48)
    if (layout !== 'v1' && layout !== 'v2') out.walletId = slice.num(32)
    out.publicKey = slice.bytes(32)
    if (layout === 'v4') out.helpers = readDict(slice.maybeNext(), 264, 100).map(([key]) => rawFromKey(key))
    if (layout === 'v5' || layout === 'v5beta') {
      out.helpers = readDict(slice.maybeNext(), 256, 100).map(([key]) => `${workchain}:${key.toString(16).padStart(64, '0')}`)
    }
    slice.finish()
    return out
  } catch (err) {
    if (err instanceof TonParseError) return null
    throw err
  }
}

function rawFromKey(key: bigint): string {
  const workchain = Number(key >> 256n)
  return `${workchain > 127 ? workchain - 256 : workchain}:${(key & ((1n << 256n) - 1n)).toString(16).padStart(64, '0')}`
}
