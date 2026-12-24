import { addressFromBytes, bytesToHex, hexBytes, sha256, tronAddress } from './address'
import { readFields, TronParseError } from './proto'

/**
 * Decodes one Tron transaction from raw_data_hex (the protobuf bytes that are signed) or from the raw_data JSON of TronWeb and
 * the node. Both go through the same field table, so they can be compared.
 * Messages: https://github.com/tronprotocol/protocol, core/Tron.proto and core/contract/*.proto
 */

/** `opaque` fields are allowed and not read: a name, a URL, the code of a new contract. */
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
  [10, 'AccountUpdateContract', [[1, 'account_name', 'opaque'], [2, 'owner_address', 'address']]],
  [11, 'FreezeBalanceContract', [OWNER, [2, 'frozen_balance', 'int'], [3, 'frozen_duration', 'opaque'], [10, 'resource', 'resource'], [15, 'receiver_address', 'address']]],
  [12, 'UnfreezeBalanceContract', [OWNER, [10, 'resource', 'resource'], [15, 'receiver_address', 'address']]],
  [13, 'WithdrawBalanceContract', [OWNER]],
  [14, 'UnfreezeAssetContract', [OWNER]],
  [15, 'UpdateAssetContract'],
  [16, 'ProposalCreateContract'],
  [17, 'ProposalApproveContract'],
  [18, 'ProposalDeleteContract'],
  [19, 'SetAccountIdContract', [[1, 'account_id', 'opaque'], [2, 'owner_address', 'address']]],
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
  /** The message holds fields Custos does not know. */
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
  /** A txID came without the bytes it is the hash of, so what is signed could not be compared. */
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

/** Field numbers of Transaction.raw. */
const RAW_FIELDS = new Set([1, 3, 4, 8, 9, 10, 11, 12, 14, 18])
const ONE_CONTRACT = 'A Tron transaction holds exactly one contract.'

/** Transaction.raw, or a whole Transaction (signed or not) that has it in field 1. */
function readRaw(bytes: Uint8Array): { contract: TronContract; expiration: number | null; raw: Uint8Array } {
  let raw = bytes
  let fields = readFields(raw)
  if (!fields.some((field) => field.no === 11)) {
    const wrapped = fields.filter((field) => field.no === 1)
    if (wrapped.length !== 1 || !wrapped[0] || !('bytes' in wrapped[0])) throw fail(ONE_CONTRACT)
    raw = wrapped[0].bytes
    fields = readFields(raw)
  }
  const contracts = fields.filter((field) => field.no === 11)
  const only = contracts[0]
  if (contracts.length !== 1 || !only || !('bytes' in only)) throw fail(ONE_CONTRACT)
  const single = new Set<number>()
  for (const { no } of fields) {
    if (single.has(no) && no !== 9) throw fail('A field of the transaction is given twice.')
    single.add(no)
  }
  const expiration = fields.find((field) => field.no === 8)
  const parts = new Map(readFields(only.bytes).map((field) => [field.no, field]))
  if (parts.size !== readFields(only.bytes).length) throw fail('A field of the contract is given twice.')
  const int = (no: number): number => {
    const field = parts.get(no)
    if (field && !('int' in field)) throw fail('The contract could not be read.')
    return field && 'int' in field ? Number(field.int) : 0
  }
  const parameter = parts.get(2)
  if (!parameter || !('bytes' in parameter)) throw fail('The contract has no parameter.')
  const any = new Map(readFields(parameter.bytes).map((field) => [field.no, field]))
  const [url, value] = [any.get(1), any.get(2)]
  if (!url || !('bytes' in url) || (value && !('bytes' in value)) || readFields(parameter.bytes).length !== any.size) throw fail('The contract parameter could not be read.')
  const body = value && 'bytes' in value ? value.bytes : new Uint8Array()
  const contract = contractOf(int(1), int(5), utf8(url.bytes), (spec) => fromBytes(spec, body))
  return {
    contract: { ...contract, unread: contract.unread || fields.some((field) => !RAW_FIELDS.has(field.no)) },
    expiration: expiration && 'int' in expiration ? Number(expiration.int) : null,
    raw,
  }
}

function readJson(raw: unknown, visible: boolean): { contract: TronContract; expiration: number | null } {
  if (!isObject(raw)) throw fail('transaction.raw_data must be an object.')
  if (!Array.isArray(raw.contract) || raw.contract.length !== 1 || !isObject(raw.contract[0])) throw fail(ONE_CONTRACT)
  const contract = raw.contract[0]
  const known = CONTRACTS.find(([id, name]) => contract.type === name || contract.type === id)
  if (!known) throw fail('transaction.raw_data.contract[0].type is not a Tron contract type.')
  const parameter = contract.parameter
  if (!isObject(parameter)) throw fail('transaction.raw_data.contract[0].parameter must be an object.')
  const { fee_limit: feeLimit, expiration } = raw
  if (feeLimit !== undefined) integer(feeLimit, 'fee_limit')
  const permission = contract.Permission_id === undefined ? 0 : Number(integer(contract.Permission_id, 'Permission_id'))
  return {
    contract: contractOf(known[0], permission, typeof parameter.type_url === 'string' ? parameter.type_url : null, (spec) => fromJson(spec, parameter.value, visible)),
    expiration: expiration === undefined ? null : Number(integer(expiration, 'expiration')),
  }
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

export function parseHex(hex: string): TronTransaction {
  const bytes = hexBytes(hex)
  if (!bytes || bytes.length === 0) throw fail('transaction must be hex.')
  const { contract, expiration, raw } = readRaw(bytes)
  return { contract, expiration, rawHex: bytesToHex(raw), mismatch: null, unverified: false }
}

/**
 * The transaction object of TronWeb or the node: raw_data, raw_data_hex, txID, visible. The bytes in raw_data_hex are what is
 * signed, so they are what is judged. raw_data and txID are compared with them: a page can show one and have the other signed.
 */
export function parseObject(tx: Record<string, unknown>): TronTransaction {
  const visible = tx.visible === true
  const given = tx.raw_data === undefined || tx.raw_data === null ? null : tx.raw_data
  const id = typeof tx.txID === 'string' ? tx.txID.replace(/^0x/, '').toLowerCase() : null
  if (tx.raw_data_hex === undefined || tx.raw_data_hex === null || tx.raw_data_hex === '') {
    if (given === null) throw fail('transaction needs raw_data or raw_data_hex.')
    return { ...readJson(given, visible), rawHex: null, mismatch: null, unverified: id !== null }
  }
  const parsed = parseHex(hexField(tx.raw_data_hex, 'raw_data_hex'))
  let mismatch: TronTransaction['mismatch'] = null
  if (id !== null && id !== bytesToHex(sha256(hexBytes(parsed.rawHex as string) as Uint8Array))) mismatch = 'txID'
  if (given !== null) {
    const shown = readJson(given, visible)
    const { contract } = parsed
    if (shown.contract.type !== contract.type || shown.contract.permissionId !== contract.permissionId || !same(shown.contract.value, contract.value)) mismatch = 'raw_data'
  }
  return { ...parsed, mismatch }
}
