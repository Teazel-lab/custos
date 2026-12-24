import { addressFromBytes, bytesToHex, hexBytes, sha256, tronAddress } from './address'
import { readFields, TronParseError } from './proto'

/**
 * Decodes one Tron transaction from raw_data_hex (the protobuf bytes that are signed) or from the raw_data JSON of TronWeb and
 * the node. Both go through the same field table, so they can be compared.
 * Messages: https://github.com/tronprotocol/protocol, core/Tron.proto and core/contract/*.proto
 */

/** `opaque` fields are allowed and not read: the name of a permission, the code of a new contract. */
type Kind = 'address' | 'int' | 'bool' | 'hex' | 'text' | 'opaque' | 'resource' | { message: Spec } | { list: Spec }
type Spec = readonly (readonly [no: number, name: string, kind: Kind])[]
export type Value = string | bigint | boolean | null | Values | Values[]
export interface Values { [name: string]: Value }

const RESOURCES = ['BANDWIDTH', 'ENERGY', 'TRON_POWER']
const OWNER = [1, 'owner_address', 'address'] as const
const CONTRACT = [2, 'contract_address', 'address'] as const
const KEY: Spec = [[1, 'address', 'address'], [2, 'weight', 'int']]
const PERMISSION: Spec = [
  [1, 'type', 'opaque'], [2, 'id', 'opaque'], [3, 'permission_name', 'opaque'], [4, 'threshold', 'int'], [5, 'parent_id', 'opaque'],
  [6, 'operations', 'hex'], [7, 'keys', { list: KEY }],
]

/** Contract type numbers, names, and the fields Custos reads. A type without fields is known by name only. */
const CONTRACTS: readonly (readonly [id: number, name: string, spec?: Spec])[] = [
  [0, 'AccountCreateContract', [OWNER, [2, 'account_address', 'address'], [3, 'type', 'opaque']]],
  [1, 'TransferContract', [OWNER, [2, 'to_address', 'address'], [3, 'amount', 'int']]],
  [2, 'TransferAssetContract', [[1, 'asset_name', 'text'], [2, 'owner_address', 'address'], [3, 'to_address', 'address'], [4, 'amount', 'int']]],
  [3, 'VoteAssetContract'],
  [4, 'VoteWitnessContract', [OWNER, [2, 'votes', { list: [[1, 'vote_address', 'address'], [2, 'vote_count', 'int']] }], [3, 'support', 'opaque']]],
  [5, 'WitnessCreateContract'],
  [6, 'AssetIssueContract'],
  [8, 'WitnessUpdateContract'],
  [9, 'ParticipateAssetIssueContract', [OWNER, [2, 'to_address', 'address'], [3, 'asset_name', 'text'], [4, 'amount', 'int']]],
  [10, 'AccountUpdateContract', [[1, 'account_name', 'text'], [2, 'owner_address', 'address']]],
  [11, 'FreezeBalanceContract', [OWNER, [2, 'frozen_balance', 'int'], [3, 'frozen_duration', 'opaque'], [10, 'resource', 'resource'], [15, 'receiver_address', 'address']]],
  [12, 'UnfreezeBalanceContract', [OWNER, [10, 'resource', 'resource'], [15, 'receiver_address', 'address']]],
  [13, 'WithdrawBalanceContract', [OWNER]],
  [14, 'UnfreezeAssetContract', [OWNER]],
  [15, 'UpdateAssetContract'],
  [16, 'ProposalCreateContract'],
  [17, 'ProposalApproveContract'],
  [18, 'ProposalDeleteContract'],
  [19, 'SetAccountIdContract', [[1, 'account_id', 'text'], [2, 'owner_address', 'address']]],
  [20, 'CustomContract'],
  [30, 'CreateSmartContract', [OWNER, [2, 'new_contract', 'opaque'], [3, 'call_token_value', 'int'], [4, 'token_id', 'int']]],
  [31, 'TriggerSmartContract', [OWNER, CONTRACT, [3, 'call_value', 'int'], [4, 'data', 'hex'], [5, 'call_token_value', 'int'], [6, 'token_id', 'int']]],
  [32, 'GetContract'],
  [33, 'UpdateSettingContract', [OWNER, CONTRACT, [3, 'consume_user_resource_percent', 'int']]],
  [41, 'ExchangeCreateContract'],
  [42, 'ExchangeInjectContract'],
  [43, 'ExchangeWithdrawContract'],
  [44, 'ExchangeTransactionContract'],
  [45, 'UpdateEnergyLimitContract', [OWNER, CONTRACT, [3, 'origin_energy_limit', 'int']]],
  [46, 'AccountPermissionUpdateContract', [OWNER, [2, 'owner', { message: PERMISSION }], [3, 'witness', { message: PERMISSION }], [4, 'actives', { list: PERMISSION }]]],
  [48, 'ClearABIContract', [OWNER, CONTRACT]],
  [49, 'UpdateBrokerageContract', [OWNER, [2, 'brokerage', 'int']]],
  [51, 'ShieldedTransferContract'],
  [52, 'MarketSellAssetContract'],
  [53, 'MarketCancelOrderContract'],
  [54, 'FreezeBalanceV2Contract', [OWNER, [2, 'frozen_balance', 'int'], [3, 'resource', 'resource']]],
  [55, 'UnfreezeBalanceV2Contract', [OWNER, [2, 'unfreeze_balance', 'int'], [3, 'resource', 'resource']]],
  [56, 'WithdrawExpireUnfreezeContract', [OWNER]],
  [57, 'DelegateResourceContract', [OWNER, [2, 'resource', 'resource'], [3, 'balance', 'int'], [4, 'receiver_address', 'address'], [5, 'lock', 'bool'], [6, 'lock_period', 'int']]],
  [58, 'UnDelegateResourceContract', [OWNER, [2, 'resource', 'resource'], [3, 'balance', 'int'], [4, 'receiver_address', 'address']]],
  [59, 'CancelAllUnfreezeV2Contract', [OWNER]],
]

/** The envelope around a contract. provider and ContractName exist too, but no wallet sets them, so they count as unknown. */
const ANY: Spec = [[1, 'type_url', 'text'], [2, 'value', 'hex']]
const ENVELOPE: Spec = [[1, 'type', 'int'], [2, 'parameter', { message: ANY }], [5, 'Permission_id', 'int']]
/** Transaction.raw without its contract and its memo. auths (9) and scripts (12) are not read, so they count as unknown. */
const HEADER: Spec = [
  [1, 'ref_block_bytes', 'hex'], [3, 'ref_block_num', 'int'], [4, 'ref_block_hash', 'hex'], [8, 'expiration', 'int'], [14, 'timestamp', 'int'], [18, 'fee_limit', 'int'],
]
const RAW: Spec = [...HEADER, [10, 'data', 'hex'], [11, 'contract', { list: ENVELOPE }]]

export interface TronContract {
  /** TransferContract, TriggerSmartContract, ... */
  type: string
  /** The wallet the contract acts for. */
  owner: string
  value: Values
  /** The account permission it is signed under. 0 is the owner permission. */
  permissionId: number
  /** False when Custos knows this type by name only. */
  decoded: boolean
  /** The transaction holds fields Custos does not know, in the bytes or in the JSON. */
  unread: boolean
}

export interface TronTransaction {
  contract: TronContract
  /** Milliseconds. Null when the transaction names none. */
  expiration: number | null
  /** The signed bytes, lowercase hex. Null when only raw_data was sent. */
  rawHex: string | null
  /** raw_data or txID does not belong to raw_data_hex. */
  mismatch: 'raw_data' | 'txID' | null
  /** The raw_data fields that say something else than the bytes. `contract` stands for the whole contract. */
  differs: string[]
  /** The bytes that are signed were not sent, or raw_data leaves out something they hold. */
  unverified: boolean
}

interface Decoded { value: Values; unread: boolean }

const MAX_LIST = 100
const fail = (text: string) => new TronParseError(text)

function empty(kind: Kind): Value {
  if (typeof kind === 'object') return 'list' in kind ? [] : null
  if (kind === 'int') return 0n
  if (kind === 'bool') return false
  if (kind === 'address') return null
  return kind === 'resource' ? 'BANDWIDTH' : ''
}

const blank = (spec: Spec): Values => Object.fromEntries(spec.filter(([, , kind]) => kind !== 'opaque').map(([, name, kind]) => [name, empty(kind)]))
const utf8 = (bytes: Uint8Array) => new TextDecoder().decode(bytes)
const isObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function amount(name: string, value: bigint): bigint {
  if (value < 0n) throw fail(`${name} is negative.`)
  return value
}

function fromBytes(spec: Spec, bytes: Uint8Array): Decoded {
  const out: Decoded = { value: blank(spec), unread: false }
  const seen = new Set<number>()
  for (const field of readFields(bytes)) {
    const entry = spec.find(([no]) => no === field.no)
    if (!entry) {
      out.unread = true
      continue
    }
    const [, name, kind] = entry
    const list = typeof kind === 'object' && 'list' in kind
    // Parsers disagree on which copy of a repeated single field counts, so two readings of one transaction would be possible.
    if (seen.has(field.no) && !list) throw fail(`${name} is given twice.`)
    seen.add(field.no)
    if (kind === 'opaque') continue
    if (kind === 'int' || kind === 'bool' || kind === 'resource') {
      if (!('int' in field)) throw fail(`${name} has the wrong type.`)
      const int = BigInt.asIntN(64, field.int)
      out.value[name] = kind === 'bool' ? int !== 0n : kind === 'int' ? amount(name, int) : RESOURCES[Number(int)] ?? `resource ${int}`
      continue
    }
    if (!('bytes' in field)) throw fail(`${name} has the wrong type.`)
    if (kind === 'address') out.value[name] = field.bytes.length === 0 ? null : must(addressFromBytes(field.bytes), name)
    else if (kind === 'hex') out.value[name] = bytesToHex(field.bytes)
    else if (kind === 'text') out.value[name] = utf8(field.bytes)
    else {
      const inner = fromBytes('list' in kind ? kind.list : kind.message, field.bytes)
      out.unread ||= inner.unread
      if (!list) out.value[name] = inner.value
      else push(out.value[name] as Values[], inner.value, name)
    }
  }
  return out
}

function push(list: Values[], item: Values, name: string): void {
  if (list.length >= MAX_LIST) throw fail(`${name} has more than ${MAX_LIST} entries.`)
  list.push(item)
}

function must(address: string | null, name: string): string {
  if (address === null) throw fail(`${name} is not a valid Tron address.`)
  return address
}

function integer(raw: unknown, name: string): bigint {
  if (typeof raw === 'number' && Number.isInteger(raw) && Math.abs(raw) < 2 ** 63) return amount(name, BigInt(raw))
  if (typeof raw === 'string' && /^\d{1,19}$/.test(raw) && BigInt(raw) < 1n << 63n) return BigInt(raw)
  throw fail(`${name} must be a whole number.`)
}

function hexField(raw: unknown, name: string): string {
  const text = typeof raw === 'string' ? raw.replace(/^0x/, '').toLowerCase() : null
  if (text === null || hexBytes(text) === null) throw fail(`${name} must be a hex string.`)
  return text
}

/** `visible` is TronWeb's flag: true writes names as text and addresses as T..., false writes both as hex. */
function fromJson(spec: Spec, raw: unknown, visible: boolean): Decoded {
  if (!isObject(raw)) throw fail('The contract parameter must be an object.')
  const out: Decoded = { value: blank(spec), unread: false }
  for (const [key, item] of Object.entries(raw)) {
    const entry = spec.find(([, name]) => name === key)
    if (!entry) {
      out.unread = true
      continue
    }
    const [, name, kind] = entry
    if (item === undefined || item === null || kind === 'opaque') continue
    if (kind === 'address') out.value[name] = item === '' ? null : must(tronAddress(item), name)
    else if (kind === 'int') out.value[name] = integer(item, name)
    else if (kind === 'hex') out.value[name] = hexField(item, name)
    else if (kind === 'bool') {
      if (typeof item !== 'boolean') throw fail(`${name} must be true or false.`)
      out.value[name] = item
    } else if (kind === 'text') {
      if (typeof item !== 'string') throw fail(`${name} must be a string.`)
      const bytes = visible ? null : hexBytes(item)
      out.value[name] = bytes ? utf8(bytes) : item
    } else if (kind === 'resource') {
      const resource = typeof item === 'number' ? RESOURCES[item] : RESOURCES.find((known) => known === item)
      if (resource === undefined) throw fail(`${name} must be BANDWIDTH, ENERGY or TRON_POWER.`)
      out.value[name] = resource
    } else {
      const inner = 'list' in kind ? kind.list : kind.message
      if ('list' in kind) {
        if (!Array.isArray(item)) throw fail(`${name} must be an array.`)
        for (const one of item) {
          const read = fromJson(inner, one, visible)
          out.unread ||= read.unread
          push(out.value[name] as Values[], read.value, name)
        }
      } else {
        const read = fromJson(inner, item, visible)
        out.unread ||= read.unread
        out.value[name] = read.value
      }
    }
  }
  return out
}

function contractOf(id: number, permissionId: number, typeUrl: string | null, decode: (spec: Spec) => Decoded): TronContract {
  const known = CONTRACTS.find(([no]) => no === id)
  const type = known?.[1] ?? `contract type ${id}`
  if (typeUrl !== null && typeUrl.replace(/^.*[./]/, '') !== type) throw fail('The contract type and its parameter do not match.')
  const spec = known?.[2]
  const { value, unread } = decode(spec ?? [OWNER])
  const owner = value.owner_address
  if (typeof owner !== 'string') throw fail('The transaction does not name a valid owner_address.')
  return { type, owner, value, permissionId, decoded: spec !== undefined, unread: spec !== undefined && unread }
}

interface Raw {
  contract: TronContract
  /** The fields of HEADER, and `data`: the memo. */
  header: Values
}

const ONE_CONTRACT = 'A Tron transaction holds exactly one contract.'
/** Both are int32 in the protobuf definition. Other parsers cut off a larger number. */
const MAX_INT32 = 0x7fffffffn

function int32(value: Value | undefined, name: string): number {
  if (typeof value !== 'bigint' || value > MAX_INT32) throw fail(`${name} is out of range.`)
  return Number(value)
}

/**
 * Transaction.raw. The two block references are what tells it from every other message, so both must be there in full: field 1 is
 * then 2 bytes long, and nothing can hide in it from a signer that reads the same bytes as a whole Transaction.
 */
function readRaw(bytes: Uint8Array): Raw {
  const { value, unread } = fromBytes(RAW, bytes)
  const { contract: contracts, ...header } = value
  const only = (contracts as Values[])[0]
  if (!only || (contracts as Values[]).length !== 1) throw fail(ONE_CONTRACT)
  if ((header.ref_block_bytes as string).length !== 4 || (header.ref_block_hash as string).length !== 16) {
    throw fail('transaction is not a Tron raw_data message: ref_block_bytes must be 2 bytes and ref_block_hash 8 bytes.')
  }
  const parameter = only.parameter as Values | null
  if (parameter === null || parameter.type_url === '') throw fail('The contract has no parameter, or one without a type.')
  const body = hexBytes(parameter.value as string) as Uint8Array
  const contract = contractOf(int32(only.type, 'The contract type'), int32(only.Permission_id, 'Permission_id'), parameter.type_url as string, (spec) => fromBytes(spec, body))
  return { contract: { ...contract, unread: contract.unread || unread }, header }
}

/** The raw bytes inside a whole Transaction, signed or not: raw_data (1), signature (2) and ret (5), and nothing else. */
function unwrap(bytes: Uint8Array): Uint8Array {
  const fields = readFields(bytes)
  if (fields.some((field) => field.no === 11)) return bytes
  const inner = fields.filter((field) => field.no === 1)[0]
  if (!inner || !('bytes' in inner) || fields.filter((field) => field.no === 1).length !== 1) throw fail(ONE_CONTRACT)
  if (fields.some((field) => ![1, 2, 5].includes(field.no) || !('bytes' in field))) throw fail('transaction has fields that a Tron transaction does not have.')
  return inner.bytes
}

const absent = (value: unknown) => value === undefined || value === null
const others = (record: Record<string, unknown>, known: string[]) => Object.keys(record).some((key) => !known.includes(key))

function readJson(raw: unknown, visible: boolean): Raw {
  if (!isObject(raw)) throw fail('transaction.raw_data must be an object.')
  const { contract: contracts, data, ...rest } = raw
  if (!Array.isArray(contracts) || contracts.length !== 1 || !isObject(contracts[0])) throw fail(ONE_CONTRACT)
  const envelope = contracts[0]
  const known = CONTRACTS.find(([id, name]) => envelope.type === name || envelope.type === id)
  if (!known) throw fail('transaction.raw_data.contract[0].type is not a Tron contract type.')
  const parameter = envelope.parameter
  if (!isObject(parameter)) throw fail('transaction.raw_data.contract[0].parameter must be an object.')
  if (!absent(parameter.type_url) && typeof parameter.type_url !== 'string') throw fail('type_url must be a string.')
  if (!absent(data) && typeof data !== 'string') throw fail('transaction.raw_data.data must be a string.')
  const header = fromJson(HEADER, rest, visible)
  const permission = absent(envelope.Permission_id) ? 0 : int32(integer(envelope.Permission_id, 'Permission_id'), 'Permission_id')
  const contract = contractOf(known[0], permission, (parameter.type_url as string | null | undefined) ?? null, (spec) => fromJson(spec, parameter.value, visible))
  const unread = header.unread || others(envelope, ['type', 'parameter', 'Permission_id']) || others(parameter, ['type_url', 'value'])
  return { contract: { ...contract, unread: contract.unread || unread }, header: { ...header.value, data: (data as string | null | undefined) ?? '' } }
}

/** Equal, except that JSON cannot hold a whole number above 2^53 exactly. */
function same(a: Value | undefined, b: Value | undefined): boolean {
  if (typeof a === 'bigint' && typeof b === 'bigint') return a === b || (a > BigInt(Number.MAX_SAFE_INTEGER) && Number(a) === Number(b))
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, i) => same(item, b[i]))
  if (a && b && typeof a === 'object' && typeof b === 'object' && !Array.isArray(a) && !Array.isArray(b)) {
    return Object.keys({ ...a, ...b }).every((key) => same(a[key], b[key]))
  }
  return a === b
}

/** A memo is hex in the JSON of TronWeb. Text is accepted when it is the same memo. */
function sameMemo(shown: string, signed: string): boolean {
  return shown.replace(/^0x/, '').toLowerCase() === signed || shown === utf8(hexBytes(signed) as Uint8Array)
}

/** How the readable raw_data compares with the bytes. A field it leaves out is not a lie, but nobody was shown it. */
function compare(given: Record<string, unknown>, shown: Raw, signed: Raw): { differs: string[]; omits: boolean } {
  const [a, b] = [shown.contract, signed.contract]
  const differs = a.type !== b.type || a.permissionId !== b.permissionId || !same(a.value, b.value) ? ['contract'] : []
  let omits = false
  for (const [name, value] of Object.entries(signed.header)) {
    if (absent(given[name])) omits ||= value !== '' && value !== 0n
    else if (name === 'data' ? !sameMemo(shown.header.data as string, value as string) : !same(shown.header[name], value)) differs.push(name)
  }
  return { differs, omits }
}

const expirationOf = ({ header }: Raw) => (header.expiration === 0n ? null : Number(header.expiration))

/** A bare hex string: raw_data_hex, or a whole Transaction. The two cannot be mistaken for each other. */
export function parseHex(hex: string): TronTransaction {
  const bytes = hexBytes(hex)
  if (!bytes || bytes.length === 0) throw fail('transaction must be hex.')
  const inner = unwrap(bytes)
  const raw = readRaw(inner)
  return { contract: raw.contract, expiration: expirationOf(raw), rawHex: bytesToHex(inner), mismatch: null, differs: [], unverified: false }
}

/** What TronWeb and the node put next to raw_data. contract_address is the address of a contract that is being deployed. */
const OBJECT_FIELDS = ['visible', 'txID', 'raw_data', 'raw_data_hex', 'signature', 'ret', 'contract_address']

/**
 * The transaction object of TronWeb or the node: raw_data, raw_data_hex, txID, visible. The bytes in raw_data_hex are what is
 * signed, so they are what is judged. raw_data and txID are compared with them: a page can show one and have the other signed.
 */
export function parseObject(tx: Record<string, unknown>): TronTransaction {
  const visible = tx.visible === true
  const given = absent(tx.raw_data) ? null : tx.raw_data
  if (!absent(tx.txID) && typeof tx.txID !== 'string') throw fail('transaction.txID must be a string.')
  const id = typeof tx.txID === 'string' ? tx.txID.replace(/^0x/, '').toLowerCase() : null
  const shown = given === null ? null : readJson(given, visible)
  const unread = others(tx, OBJECT_FIELDS) || shown?.contract.unread === true
  if (absent(tx.raw_data_hex) || tx.raw_data_hex === '') {
    if (shown === null) throw fail('transaction needs raw_data or raw_data_hex.')
    return { contract: { ...shown.contract, unread }, expiration: expirationOf(shown), rawHex: null, mismatch: null, differs: [], unverified: true }
  }
  // Only the raw message: a signer hashes these bytes as they are.
  const rawHex = hexField(tx.raw_data_hex, 'raw_data_hex')
  const bytes = hexBytes(rawHex) as Uint8Array
  const signed = readRaw(bytes)
  const { differs, omits } = shown === null ? { differs: [], omits: false } : compare(given as Record<string, unknown>, shown, signed)
  return {
    contract: { ...signed.contract, unread: signed.contract.unread || unread },
    expiration: expirationOf(signed),
    rawHex,
    mismatch: differs.length > 0 ? 'raw_data' : id !== null && id !== bytesToHex(sha256(bytes)) ? 'txID' : null,
    differs,
    unverified: omits,
  }
}
