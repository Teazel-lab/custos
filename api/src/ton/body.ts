import { TonParseError, type Cell, type Slice } from './cell'
import { either, readAddress, readCoins } from './tlb'

/**
 * What a message says to its receiver. Operation codes are from TEP-62 (NFT), TEP-74 (jettons), TEP-81 and TEP-85, and from
 * ton-blockchain/stablecoin-contract, wallet-contract (v4 plugins), wallet-contract-v5 and highload-wallet-contract-v3.
 */

export type TonBody =
  | { kind: 'empty' }
  | { kind: 'comment'; text: string }
  | { kind: 'encrypted' }
  | {
      kind: 'jetton_transfer'
      amount: bigint
      to: string | null
      /** Who gets the GRAM that is left over. */
      response: string | null
      forwardAmount: bigint
      forward: TonBody
      /** Extra data for the jetton wallet itself, which Custos does not read. */
      custom: boolean
    }
  | { kind: 'jetton_burn'; amount: bigint; response: string | null; custom: boolean }
  | { kind: 'nft_transfer'; to: string | null; response: string | null; forwardAmount: bigint; forward: TonBody; custom: boolean }
  | { kind: 'ownership'; name: string; to: string | null }
  /** Admin work on a contract the sender manages. */
  | { kind: 'admin'; name: string }
  /** A message that only a token contract has a reason to send. */
  | { kind: 'notice'; name: string }
  | { kind: 'plugin'; name: string }
  /** A signed v5 request, or one an extension makes, for the wallet that receives it. */
  | { kind: 'wallet_request'; name: string }
  /** The second half of a highload v3 batch, which the wallet sends to itself. */
  | { kind: 'highload_batch' }
  | { kind: 'unknown'; op: number | null; name: string | null }

/** Operation codes, exported for the tests. */
export const OP = {
  comment: 0,
  encrypted: 0x2167da4b,
  jettonTransfer: 0x0f8a7ea5,
  jettonInternal: 0x178d4519,
  jettonNotification: 0x7362d09c,
  jettonBurn: 0x595f07bc,
  jettonBurnNotification: 0x7bdd97de,
  excesses: 0xd53276db,
  nftTransfer: 0x5fcc3d14,
  nftAssigned: 0x05138d91,
  setStatus: 0xeed236d3,
  changeAdmin: 0x6501f354,
  highloadInternal: 0xae42e5a4,
  pluginNote: 0x6e6f7465,
  pluginDestruct: 0x64737472,
  pluginFunds: 0x706c7567,
  v5Internal: 0x73696e74,
  v5Extension: 0x6578746e,
} as const

const NOTICES: ReadonlyMap<number, string> = new Map([
  [OP.jettonInternal, 'jetton internal transfer'],
  [OP.jettonNotification, 'jetton transfer notification'],
  [OP.jettonBurnNotification, 'jetton burn notification'],
  [OP.excesses, 'returned excess'],
  [OP.nftAssigned, 'NFT ownership assigned'],
  [0x8b771735, 'NFT static data report'],
  [0xd1735400, 'jetton wallet address answer'],
])
const ADMIN: ReadonlyMap<number, string> = new Map([
  [0x642b7d07, 'jetton mint'],
  [0xfb88e119, 'jetton admin claim'],
  [0x7431f221, 'jetton admin removal'],
  [0x2508d66a, 'jetton contract upgrade'],
  [0x235caf52, 'jetton admin call'],
  [0xcb862902, 'jetton metadata change'],
  [OP.setStatus, 'jetton wallet status change'],
  [0x4eb1f0f9, 'TON DNS record change'],
])
const PLUGIN: ReadonlyMap<number, string> = new Map([
  [OP.pluginNote, 'plugin installed'],
  [OP.pluginDestruct, 'plugin removed'],
  [OP.pluginFunds, 'plugin payment request'],
])
/** A forward payload is read once more, and what is inside that is not. */
const MAX_FORWARD = 1
const MAX_COMMENT_CELLS = 64

/** Never throws for bad input: whatever Custos cannot read in full is `unknown`. */
export function readBody(cell: Cell | null, level = 0): TonBody {
  if (cell === null || cell.empty) return { kind: 'empty' }
  let op: number | null = null
  let name: string | null = null
  try {
    const slice = cell.read()
    op = slice.peek32()
    if (op === null) return { kind: 'unknown', op: null, name: null }
    slice.num(32)
    if (op === OP.comment) return { kind: 'comment', text: commentText(slice) }
    if (op === OP.encrypted) return { kind: 'encrypted' }
    if (op === OP.jettonTransfer) {
      name = 'jetton transfer'
      return jettonTransfer(slice, level)
    }
    if (op === OP.jettonBurn) {
      name = 'jetton burn'
      slice.int(64)
      const [amount, response] = [readCoins(slice), readAddress(slice)]
      // Some jettons leave this bit out.
      const custom = slice.done ? null : slice.maybeNext()
      slice.finish()
      return { kind: 'jetton_burn', amount, response, custom: custom !== null }
    }
    if (op === OP.nftTransfer) {
      name = 'NFT transfer'
      return nftTransfer(slice, level)
    }
    if (op === OP.changeAdmin || op === 3) {
      name = op === 3 ? 'owner change' : 'jetton admin change'
      slice.int(64)
      const to = readAddress(slice)
      slice.finish()
      return { kind: 'ownership', name, to }
    }
    if (op === OP.v5Internal || op === OP.v5Extension) return { kind: 'wallet_request', name: op === OP.v5Internal ? 'signed wallet request' : 'extension request' }
    if (op === OP.highloadInternal) return { kind: 'highload_batch' }
    const [notice, admin, plugin] = [NOTICES.get(op), ADMIN.get(op), PLUGIN.get(op)]
    if (notice) return { kind: 'notice', name: notice }
    if (admin) return { kind: 'admin', name: admin }
    if (plugin) return { kind: 'plugin', name: plugin }
  } catch (err) {
    if (!(err instanceof TonParseError)) throw err
  }
  return { kind: 'unknown', op, name }
}

/** Whoever the body of a message names. What it carries on to somebody else is a body of its own. */
export function partiesOf(body: TonBody): (string | null)[] {
  if (body.kind === 'jetton_transfer' || body.kind === 'nft_transfer') return [body.to, body.response]
  if (body.kind === 'jetton_burn') return [body.response]
  return body.kind === 'ownership' ? [body.to] : []
}

/** `readBody` that reads equal cells once. A small input can point many messages at one large body. */
export function bodyReader(): (cell: Cell | null) => TonBody {
  const seen = new Map<string, TonBody>()
  return (cell) => {
    if (cell === null) return readBody(null)
    const { id } = cell
    const body = seen.get(id) ?? readBody(cell)
    seen.set(id, body)
    return body
  }
}

function forwardPayload(slice: Slice, level: number): TonBody {
  const cell = either(slice)
  return level >= MAX_FORWARD && !cell.empty ? { kind: 'unknown', op: null, name: null } : readBody(cell, level + 1)
}

function jettonTransfer(slice: Slice, level: number): TonBody {
  slice.int(64)
  const amount = readCoins(slice)
  const to = readAddress(slice)
  const response = readAddress(slice)
  const custom = slice.maybeNext() !== null
  const forwardAmount = readCoins(slice)
  return { kind: 'jetton_transfer', amount, to, response, custom, forwardAmount, forward: forwardPayload(slice, level) }
}

function nftTransfer(slice: Slice, level: number): TonBody {
  slice.int(64)
  const to = readAddress(slice)
  const response = readAddress(slice)
  const custom = slice.maybeNext() !== null
  const forwardAmount = readCoins(slice)
  return { kind: 'nft_transfer', to, response, custom, forwardAmount, forward: forwardPayload(slice, level) }
}

/** Text over a chain of cells. */
function commentText(first: Slice): string {
  const bytes: number[] = []
  let slice = first
  for (let count = 0; ; count++) {
    if (count >= MAX_COMMENT_CELLS || slice.bits % 8 !== 0 || slice.refs > 1) throw new TonParseError('This is not a comment.')
    bytes.push(...slice.bytes(slice.bits / 8))
    if (slice.refs === 0) break
    slice = slice.next().read()
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(Uint8Array.from(bytes))
  } catch {
    throw new TonParseError('This is not a comment.')
  }
}
