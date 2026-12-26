import { sha256 } from '../ton/sha256'
import { assetType, codeOfType, NETWORK_ID, XLM } from './assets'
import type { Condition } from './claims'
import { accountId, authEntry, balanceId, createArgs, invokeArgs, muxed, scAddress, scVal, type AuthEntry, type HostCall } from './scval'
import { addressOf, encodeKey, keyBytes } from './strkey'
import { concat, fail, looseText, Reader, StellarParseError, toHex, utf8, write } from './xdr'

/** Stellar transactions, following Stellar-transaction.x of protocol 30 (read 25 Dec 2026). */

export const MAX_OPERATIONS = 100
const MAX_SIGNATURES = 20
const ANY = 0xffff_ffff

/** An account and, when it was written with an id (M...), that form as well. */
export interface Party {
  id: string
  muxed: string | null
}

export interface Price {
  n: bigint
  d: bigint
}

export interface SignerKey {
  type: 'key' | 'transaction' | 'hash' | 'payload'
  /** G..., T..., X... or P... */
  id: string
}

export interface Claimant {
  id: string
  /** What has to hold for this account to claim it. */
  when: Condition
}

interface Trade {
  selling: string
  buying: string
  amount: bigint
  price: Price
  offerId: bigint
}

export type Body =
  | { type: 'create_account'; to: string; amount: bigint }
  | { type: 'payment'; to: Party; asset: string; amount: bigint }
  | { type: 'path_payment_strict_receive' | 'path_payment_strict_send'; to: Party; sendAsset: string; sendAmount: bigint; destAsset: string; destAmount: bigint }
  | ({ type: 'manage_sell_offer' | 'manage_buy_offer' | 'create_passive_sell_offer' } & Trade)
  | {
      type: 'set_options'
      clearFlags: number; setFlags: number
      masterWeight: number | null; low: number | null; med: number | null; high: number | null
      homeDomain: string | null; inflation: string | null
      signer: { key: SignerKey; weight: number } | null
    }
  /** `asset` is null for shares of a liquidity pool. */
  | { type: 'change_trust'; asset: string | null; pool: { a: string; b: string } | null; limit: bigint }
  | { type: 'allow_trust'; holder: string; code: string; flags: number }
  | { type: 'account_merge'; to: Party }
  | { type: 'inflation' | 'end_sponsoring_future_reserves' | 'restore_footprint' }
  | { type: 'manage_data'; name: string; value: Uint8Array | null }
  | { type: 'bump_sequence'; to: bigint }
  | { type: 'create_claimable_balance'; asset: string; amount: bigint; claimants: Claimant[] }
  | { type: 'claim_claimable_balance' | 'clawback_claimable_balance'; id: string }
  | { type: 'begin_sponsoring_future_reserves'; sponsored: string }
  | { type: 'revoke_sponsorship'; entry: string; account: string | null }
  | { type: 'clawback'; asset: string; from: Party; amount: bigint }
  | { type: 'set_trust_line_flags'; holder: string; asset: string; clearFlags: number; setFlags: number }
  | { type: 'liquidity_pool_deposit'; pool: string; maxA: bigint; maxB: bigint; min: Price; max: Price }
  | { type: 'liquidity_pool_withdraw'; pool: string; amount: bigint; minA: bigint; minB: bigint }
  | { type: 'invoke_host_function'; call: HostCall | { type: 'upload'; size: number }; auth: AuthEntry[] }
  | { type: 'extend_footprint_ttl'; ledgers: number }

/** Named as Horizon names them, in the order of their numbers. */
export const OPERATIONS = [
  'create_account', 'payment', 'path_payment_strict_receive', 'manage_sell_offer', 'create_passive_sell_offer', 'set_options', 'change_trust', 'allow_trust', 'account_merge', 'inflation',
  'manage_data', 'bump_sequence', 'manage_buy_offer', 'path_payment_strict_send', 'create_claimable_balance', 'claim_claimable_balance', 'begin_sponsoring_future_reserves',
  'end_sponsoring_future_reserves', 'revoke_sponsorship', 'clawback', 'clawback_claimable_balance', 'set_trust_line_flags', 'liquidity_pool_deposit', 'liquidity_pool_withdraw',
  'invoke_host_function', 'extend_footprint_ttl', 'restore_footprint',
] as const satisfies readonly Body['type'][]

/** An operation without a source of its own acts for the source of the transaction. */
export type Operation = Body & { source: Party | null }

export type Memo = { type: 'none' } | { type: 'text' | 'id' | 'hash' | 'return'; value: string }

export interface Signature {
  /** The last 4 bytes of the key, to find it by. */
  hint: Uint8Array
  bytes: Uint8Array
}

export interface StellarTx {
  source: Party
  fee: bigint
  sequence: bigint
  /** Unix seconds. 0 is no limit. */
  minTime: bigint
  maxTime: bigint
  /** Valid from this ledger, and before the other one. 0 is no limit. */
  minLedger: bigint
  maxLedger: bigint
  /** Keys that have to sign as well. */
  extraSigners: SignerKey[]
  /** Accepts other sequence numbers than the next one. */
  minSequence: bigint | null
  /** Seconds and ledgers that the sequence number of the source must have stayed the same. 0 is no wait. */
  minSequenceAge: bigint
  minSequenceGap: bigint
  memo: Memo
  operations: Operation[]
  /** Stroops for the resources of a contract call. Null without them. */
  resourceFee: bigint | null
  /** The bytes that are signed, always in the current form (V1), without the network. */
  bytes: Uint8Array
  /** Where the authorizations of the first operation are in `bytes`. */
  authAt: readonly [start: number, end: number] | null
  signatures: Signature[]
}

export interface FeeBump {
  source: Party
  fee: bigint
  bytes: Uint8Array
  signatures: Signature[]
}

export interface Envelope {
  form: 'v0' | 'v1' | 'fee_bump'
  tx: StellarTx
  feeBump: FeeBump | null
}

/** The hash that a signature covers. It holds the network, so a signature for the test network does not fit here. */
export const signedHash = (bytes: Uint8Array, isFeeBump = false): Uint8Array => sha256(concat(NETWORK_ID, write.u32(isFeeBump ? 5 : 2), bytes))

function party(from: Reader): Party {
  const type = from.u32()
  if (type === 0) return { id: encodeKey('G', from.fixed(32)), muxed: null }
  if (type !== 0x100) fail('Unknown kind of account.')
  const id = muxed(from, 'M')
  return { id: addressOf(id)!, muxed: id }
}

/** An asset that is paid with. Shares of a pool cannot be. */
export function decodeAsset(from: Reader): string {
  const type = assetType(from)
  if (type === 'native') return XLM
  if (type === 'pool') return fail('Shares of a liquidity pool are used as an asset.')
  return `${codeOfType(from, type)}:${accountId(from)}`
}

/** Amounts have a sign in XDR, and Stellar refuses one below zero. */
function amount(from: Reader): bigint {
  const value = from.i64()
  return value < 0n ? fail('An amount is below zero.') : value
}

function price(from: Reader): Price {
  const [n, d] = [BigInt(from.i32()), BigInt(from.i32())]
  return n < 0n || d <= 0n ? fail('A price is not a number above zero.') : { n, d }
}

function signerKey(from: Reader): SignerKey {
  const type = from.tag(['key', 'transaction', 'hash', 'payload'], 'signer')
  const key = from.fixed(32)
  if (type !== 'payload') return { type, id: encodeKey(type === 'key' ? 'G' : type === 'transaction' ? 'T' : 'X', key) }
  const payload = from.opaque(64)
  if (payload.length === 0) fail('A signed payload is empty.')
  return { type, id: encodeKey('P', concat(key, write.opaque(payload))) }
}

function predicate(from: Reader): Condition {
  return from.nested((): Condition => {
    const type = from.tag(['always', 'and', 'or', 'not', 'before', 'within'], 'claim condition')
    switch (type) {
      case 'always': return { type }
      case 'and':
      case 'or': {
        const items = from.list(2, () => predicate(from))
        return items.length === 2 ? { type, items } : fail('A claim condition is incomplete.')
      }
      case 'not': return { type, item: from.optional(() => predicate(from)) ?? fail('A claim condition is incomplete.') }
      case 'before': return { type, time: from.i64() }
      case 'within': return { type, seconds: from.i64() }
    }
  }, 5)
}

function claimant(from: Reader): Claimant {
  if (from.u32() !== 0) fail('Unknown kind of claimant.')
  return { id: accountId(from), when: predicate(from) }
}

/** An entry of the ledger, as a sponsorship or a footprint names it. */
function ledgerKey(from: Reader): { entry: string; account: string | null } {
  const type = from.tag(['account', 'trustline', 'offer', 'data', 'claimable balance', 'liquidity pool', 'contract data', 'contract code', 'setting', 'lifetime'], 'ledger entry')
  let account: string | null = null
  switch (type) {
    case 'account':
      account = accountId(from)
      break
    case 'trustline': {
      account = accountId(from)
      const kind = assetType(from)
      if (kind === 'pool') from.fixed(32)
      else if (kind !== 'native') {
        codeOfType(from, kind)
        accountId(from)
      }
      break
    }
    case 'offer':
      account = accountId(from)
      from.i64()
      break
    case 'data':
      account = accountId(from)
      from.opaque(64)
      break
    case 'claimable balance':
      balanceId(from)
      break
    case 'contract data':
      scAddress(from)
      scVal(from)
      if (from.u32() > 1) fail('Unknown kind of contract data.')
      break
    case 'liquidity pool':
    case 'contract code':
    case 'lifetime':
      from.fixed(32)
      break
    case 'setting':
      from.u32()
  }
  return { entry: type, account }
}

function changeTrust(from: Reader): Body {
  const type = assetType(from)
  if (type === 'native') return { type: 'change_trust', asset: XLM, pool: null, limit: amount(from) }
  if (type !== 'pool') return { type: 'change_trust', asset: `${codeOfType(from, type)}:${accountId(from)}`, pool: null, limit: amount(from) }
  if (from.u32() !== 0) fail('Unknown kind of liquidity pool.')
  const pool = { a: decodeAsset(from), b: decodeAsset(from) }
  from.i32()
  return { type: 'change_trust', asset: null, pool, limit: amount(from) }
}

function trade(from: Reader, hasId: boolean): Trade {
  return { selling: decodeAsset(from), buying: decodeAsset(from), amount: amount(from), price: price(from), offerId: hasId ? from.i64() : 0n }
}

function setOptions(from: Reader): Body {
  const number = () => from.optional(() => from.u32())
  const inflation = from.optional(() => accountId(from))
  const [clearFlags, setFlags] = [number() ?? 0, number() ?? 0]
  const [masterWeight, low, med, high] = [number(), number(), number(), number()]
  const homeDomain = from.optional(() => looseText(from.opaque(32)))
  const signer = from.optional(() => ({ key: signerKey(from), weight: from.u32() }))
  return { type: 'set_options', inflation, clearFlags, setFlags, masterWeight, low, med, high, homeDomain, signer }
}

const balanceName = (from: Reader): string => encodeKey('B', concat(Uint8Array.of(0), balanceId(from)))

function body(from: Reader, noteAuth: (range: readonly [number, number]) => void): Body {
  const type = from.tag(OPERATIONS, 'operation')
  switch (type) {
    case 'create_account': return { type, to: accountId(from), amount: amount(from) }
    case 'payment': return { type, to: party(from), asset: decodeAsset(from), amount: amount(from) }
    case 'path_payment_strict_receive':
    case 'path_payment_strict_send': {
      const [sendAsset, sendAmount, to, destAsset, destAmount] = [decodeAsset(from), amount(from), party(from), decodeAsset(from), amount(from)]
      from.list(5, () => decodeAsset(from))
      return { type, to, sendAsset, sendAmount, destAsset, destAmount }
    }
    case 'manage_sell_offer':
    case 'manage_buy_offer': return { type, ...trade(from, true) }
    case 'create_passive_sell_offer': return { type, ...trade(from, false) }
    case 'set_options': return setOptions(from)
    case 'change_trust': return changeTrust(from)
    case 'allow_trust': {
      const holder = accountId(from)
      const kind = assetType(from)
      if (kind !== 'credit4' && kind !== 'credit12') return fail('Unknown kind of asset.')
      return { type, holder, code: codeOfType(from, kind), flags: from.u32() }
    }
    case 'account_merge': return { type, to: party(from) }
    case 'inflation':
    case 'end_sponsoring_future_reserves': return { type }
    case 'manage_data': return { type, name: looseText(from.opaque(64)), value: from.optional(() => from.opaque(64)) }
    case 'bump_sequence': return { type, to: from.i64() }
    case 'create_claimable_balance': return { type, asset: decodeAsset(from), amount: amount(from), claimants: from.list(10, () => claimant(from)) }
    case 'claim_claimable_balance':
    case 'clawback_claimable_balance': return { type, id: balanceName(from) }
    case 'begin_sponsoring_future_reserves': return { type, sponsored: accountId(from) }
    case 'revoke_sponsorship': {
      if (from.tag(['entry', 'signer'], 'sponsorship') === 'entry') return { type, ...ledgerKey(from) }
      const account = accountId(from)
      signerKey(from)
      return { type, entry: 'signer', account }
    }
    case 'clawback': return { type, asset: decodeAsset(from), from: party(from), amount: amount(from) }
    case 'set_trust_line_flags': return { type, holder: accountId(from), asset: decodeAsset(from), clearFlags: from.u32(), setFlags: from.u32() }
    case 'liquidity_pool_deposit': return { type, pool: toHex(from.fixed(32)), maxA: amount(from), maxB: amount(from), min: price(from), max: price(from) }
    case 'liquidity_pool_withdraw': return { type, pool: toHex(from.fixed(32)), amount: amount(from), minA: amount(from), minB: amount(from) }
    case 'invoke_host_function': {
      const kind = from.tag(['invoke', 'create', 'upload', 'createV2'], 'contract operation')
      const call = kind === 'upload' ? { type: kind, size: from.opaque(ANY).length } : kind === 'invoke' ? invokeArgs(from) : createArgs(from, kind === 'createV2', decodeAsset)
      const start = from.at
      const auth = from.list(ANY, () => authEntry(from, decodeAsset))
      noteAuth([start, from.at])
      return { type, call, auth }
    }
    case 'extend_footprint_ttl':
      from.ext()
      return { type, ledgers: from.u32() }
    case 'restore_footprint':
      from.ext()
      return { type }
  }
}

function memo(from: Reader): Memo {
  const type = from.tag(['none', 'text', 'id', 'hash', 'return'], 'memo')
  if (type === 'none') return { type }
  if (type === 'id') return { type, value: from.u64().toString() }
  if (type !== 'text') return { type, value: toHex(from.fixed(32)) }
  const bytes = from.opaque(28)
  // Stellar takes any bytes as a text.
  return { type, value: utf8(bytes) ?? `0x${toHex(bytes)}` }
}

type Conditions = Pick<StellarTx, 'minTime' | 'maxTime' | 'minLedger' | 'maxLedger' | 'extraSigners' | 'minSequence' | 'minSequenceAge' | 'minSequenceGap'>

const time = (from: Reader) => ({ minTime: from.u64(), maxTime: from.u64() })
const ALWAYS: Conditions = { minTime: 0n, maxTime: 0n, minLedger: 0n, maxLedger: 0n, extraSigners: [], minSequence: null, minSequenceAge: 0n, minSequenceGap: 0n }

/** V0 has an optional time here, which is written like the first two forms of the later conditions. */
function conditions(from: Reader): Conditions {
  const type = from.tag(['none', 'time', 'more'], 'condition')
  if (type === 'none') return ALWAYS
  if (type === 'time') return { ...ALWAYS, ...time(from) }
  // Read in the order of the bytes.
  return {
    ...ALWAYS,
    ...from.optional(() => time(from)),
    ...from.optional(() => ({ minLedger: BigInt(from.u32()), maxLedger: BigInt(from.u32()) })),
    minSequence: from.optional(() => from.i64()),
    minSequenceAge: from.u64(),
    minSequenceGap: BigInt(from.u32()),
    extraSigners: from.list(2, () => signerKey(from)),
  }
}

/** Reads what the network needs to run a contract call, and keeps its price. */
function sorobanData(from: Reader): bigint {
  const ext = from.u32()
  if (ext > 1) fail('Unknown kind of contract resources.')
  if (ext === 1) from.list(ANY, () => from.u32())
  for (let i = 0; i < 2; i++) from.list(ANY, () => ledgerKey(from))
  for (let i = 0; i < 3; i++) from.u32()
  return amount(from)
}

function transaction(from: Reader, isV0: boolean): StellarTx {
  const start = from.at
  const source = isV0 ? { id: encodeKey('G', from.fixed(32)), muxed: null } : party(from)
  const [fee, sequence] = [BigInt(from.u32()), from.i64()]
  const cond = isV0 ? { ...ALWAYS, ...from.optional(() => time(from)) } : conditions(from)
  const note = memo(from)
  let authAt: StellarTx['authAt'] = null
  const operations = from.list(MAX_OPERATIONS, (): Operation => {
    const own = from.optional(() => party(from))
    // V0 has no key type in front of the source, so in the signed bytes everything is 4 further on.
    return { source: own, ...body(from, ([a, b]) => { authAt ??= [a - start + (isV0 ? 4 : 0), b - start + (isV0 ? 4 : 0)] }) }
  })
  if (operations.length === 0) fail('The transaction has no operations.')
  let resourceFee: bigint | null = null
  const ext = from.u32()
  if (ext > 1 || (isV0 && ext !== 0)) fail('The transaction has an extension Custos does not know.')
  if (ext === 1) resourceFee = sorobanData(from)
  const own = from.bytes.slice(start, from.at)
  return { source, fee, sequence, ...cond, memo: note, operations, resourceFee, authAt, bytes: isV0 ? concat(write.u32(0), own) : own, signatures: [] }
}

const signatures = (from: Reader): Signature[] => from.list(MAX_SIGNATURES, () => ({ hint: from.fixed(4), bytes: from.opaque(64) }))

function envelope(from: Reader): Envelope {
  const type = from.u32()
  if (type === 0 || type === 2) {
    const tx = transaction(from, type === 0)
    return { form: type === 0 ? 'v0' : 'v1', tx: { ...tx, signatures: signatures(from) }, feeBump: null }
  }
  if (type === 9 || type === 10) return fail('This is an authorization for a contract call, not a transaction. Custos cannot check it on its own. Send the transaction it belongs to.')
  if (type !== 5) return fail('This is not a Stellar transaction.')
  const start = from.at
  const [source, fee] = [party(from), amount(from)]
  if (from.u32() !== 2) fail('A fee bump can only hold a transaction in the current form.')
  const tx = transaction(from, false)
  tx.signatures = signatures(from)
  from.ext()
  const bytes = from.bytes.slice(start, from.at)
  return { form: 'fee_bump', tx, feeBump: { source, fee, bytes, signatures: signatures(from) } }
}

const whole = <T>(bytes: Uint8Array, read: (from: Reader) => T): T => {
  const from = new Reader(bytes)
  const found = read(from)
  from.end()
  return found
}

/** An envelope, or the transaction alone in either form. Bytes that can be read in two ways are refused. */
export function decode(bytes: Uint8Array): Envelope {
  const readers: ((from: Reader) => Envelope)[] = [
    envelope,
    (from) => ({ form: 'v1', tx: transaction(from, false), feeBump: null }),
    (from) => ({ form: 'v0', tx: transaction(from, true), feeBump: null }),
  ]
  const found: Envelope[] = []
  const errors: StellarParseError[] = []
  for (const read of readers) {
    try {
      found.push(whole(bytes, read))
    } catch (err) {
      if (!(err instanceof StellarParseError)) throw err
      errors.push(err)
    }
  }
  if (found.length > 1) return fail('The transaction can be read in more than one way. Send it as a transaction envelope.')
  // What is wrong with the envelope says the most, because that is what nearly everybody sends.
  return found[0] ?? fail(errors[0]!.message)
}

/** The transaction as an envelope without any signature, and without signed authorizations, which anybody could use. */
export function unsignedEnvelope(tx: StellarTx, keepAuth: boolean): Uint8Array {
  const { bytes, authAt } = tx
  const plain = keepAuth || authAt === null ? bytes : concat(bytes.subarray(0, authAt[0]), write.u32(0), bytes.subarray(authAt[1]))
  return concat(write.u32(2), plain, write.u32(0))
}

const text = (value: string): Uint8Array => write.opaque(new TextEncoder().encode(value))
const address = (id: string): Uint8Array => concat(id.startsWith('C') ? write.u32(1) : concat(write.u32(0), write.u32(0)), keyBytes(id))

/** A call that only reads, for a simulation. It is never signed or sent. */
export function viewEnvelope(source: string, contract: string, fn: string, args: string[]): Uint8Array {
  const none = write.u32(0)
  return concat(
    write.u32(2), none, keyBytes(source), write.u32(100), new Uint8Array(8), none, none, write.u32(1),
    none, write.u32(24), none, address(contract), text(fn), write.u32(args.length), ...args.map((id) => concat(write.u32(18), address(id))), none, none, none,
  )
}
