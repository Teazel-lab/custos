import { linked } from '../goplus'
import type { AppEnv } from '../types'
import { normalizeAddress, normalizeType } from './address'

/**
 * Sui GraphQL RPC, https://docs.sui.io/concepts/data-access/graphql-rpc. JSON-RPC is gone from the public fullnodes.
 * The endpoint is used only after its `chainIdentifier` is the mainnet one (the base58 genesis checkpoint digest).
 */
export const SUI_PUBLIC_GRAPHQL = 'https://graphql.mainnet.sui.io/graphql'
export const SUI_MAINNET = '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S'
/** The same digest as bytes, the form a ValidDuring expiration carries. */
export const SUI_MAINNET_HEX = '0x35834a8ac17ca48fb14ac8f99c17c98747e95dd07294ae41a46b382246a4499b'
const CALL_MS = 4_000
const SIMULATE_MS = 8_000
/** All further pages of a long object list together. The balance reads still have to fit in the deadline. */
const PAGES_MS = 2_500
/** The endpoint lists 1,024 changed objects a page, and a transaction can change a few thousand. */
const EXTRA_PAGES = 4
/** The endpoint refuses a query of more than 5,000 bytes, variables included (maxQueryPayloadSize, read 23 Dec 2026). */
export const MAX_QUERY_BYTES = 5_000
/** Room to spare under that limit. */
const BALANCE_BODY_BYTES = 4_800
/** Most balance queries for one group of coin types, and how many more a failed one may add. */
const BATCHES_PER_GROUP = 15
const RETRIES = 10

/** chainIdentifier is mainnet, per URL, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetSuiRpcCache(): void {
  chainCache.clear()
}

export function suiGraphqlUrl(env: AppEnv): string {
  return env.SUI_GRAPHQL_URL?.trim() || SUI_PUBLIC_GRAPHQL
}

interface GraphQLError {
  message?: unknown
  extensions?: { code?: unknown; chain?: unknown }
  path?: unknown
}

/** A request the endpoint understood and refused. `text` is untrusted. */
export class SuiGraphqlError extends Error {
  constructor(
    readonly text: string,
    readonly code: string | undefined,
    /** Set when every error is about a field below the first one. The rest of the answer is then in `data`. */
    readonly partial: { data: Record<string, unknown>; paths: string[] } | null = null,
  ) {
    super('sui graphql error')
    this.name = 'SuiGraphqlError'
  }
}

async function graphql(url: string, query: string, variables: Record<string, unknown>, ms: number, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, variables }),
    signal: linked(signal, ms),
  })
  if (!response.ok) throw new Error(`sui graphql http ${response.status}`)
  const body = (await response.json()) as { data?: unknown; errors?: GraphQLError[] } | null
  // Partial data is an error: a field that failed would read as "nothing happened". Only simulateSui looks at what is left.
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    const first = body.errors[0]
    const chain = Array.isArray(first?.extensions?.chain) ? first.extensions.chain.filter((item) => typeof item === 'string').join(' ') : ''
    const code = first?.extensions?.code
    const paths = body.errors.map((error) => (Array.isArray(error?.path) ? error.path.join('.') : ''))
    const partial = body.data && typeof body.data === 'object' && paths.every((path) => path.includes('.')) ? { data: body.data as Record<string, unknown>, paths } : null
    throw new SuiGraphqlError(`${typeof first?.message === 'string' ? first.message : ''} ${chain}`.trim(), typeof code === 'string' ? code : undefined, partial)
  }
  if (!body?.data || typeof body.data !== 'object') throw new Error('sui graphql returned no data')
  return body.data as Record<string, unknown>
}

async function isMainnet(url: string, signal?: AbortSignal): Promise<boolean> {
  const hit = chainCache.get(url)
  if (hit !== undefined) return hit
  const { chainIdentifier } = await graphql(url, 'query { chainIdentifier }', {}, CALL_MS, signal)
  if (typeof chainIdentifier !== 'string') throw new Error('sui graphql returned no chainIdentifier')
  const mainnet = chainIdentifier === SUI_MAINNET
  chainCache.set(url, mainnet)
  return mainnet
}

export interface BalanceChange {
  owner: string
  /** Normalised. */
  coinType: string
  amount: bigint
}

export interface ObjectState {
  /** `address` covers objects owned by an address, party (consensus) objects included. */
  owner: {
    kind: 'address' | 'object' | 'shared' | 'immutable'
    address: string | null
    /** The object that owns this one: the bag or table for a dynamic field, the field for an object stored with one. */
    parent: string | null
  }
  /** Normalised Move type. Null for a package. */
  type: string | null
  /** `principal` of a 0x3::staking_pool::StakedSui. */
  principal: bigint | null
}

export interface ObjectChange {
  id: string
  created: boolean
  deleted: boolean
  before: ObjectState | null
  after: ObjectState | null
}

export interface SuiEffects {
  success: boolean
  /** The execution error of a failed simulation. Untrusted. */
  error: string | null
  /** Computation and storage cost less the rebate, in MIST. The gas owner's SUI change includes it. */
  gas: bigint
  balances: BalanceChange[]
  objects: ObjectChange[]
  /** Some changed objects are not listed, or could not be read. */
  truncated: boolean
}

export type SuiOutcome =
  | { kind: 'ok'; effects: SuiEffects }
  /** The network would not run the transaction as built: expired, stale objects, missing funds. */
  | { kind: 'rejected'; reason: string }
  | { kind: 'wrong_chain' }
  | { kind: 'unavailable' }

const CHANGES = `fragment Changes on ObjectChangeConnection {
  pageInfo { hasNextPage endCursor }
  nodes { address idCreated idDeleted inputState { ...State } outputState { ...State } }
}
fragment State on Object {
  owner { __typename ... on AddressOwner { address { address } } ... on ObjectOwner { address { address } } ... on ConsensusAddressOwner { address { address } } }
  asMovePackage { address }
  asMoveObject { contents { type { repr } extract(path: "principal") { json } } }
}`

/**
 * balanceChangesJson has the whole list; the balanceChanges connection stops at 50 a page. Any address, object or
 * coin type here is as the node reports it, so parseEffects checks each one.
 */
export const SIMULATE_QUERY = `query ($t: JSON!) {
  simulateTransaction(transaction: $t, checksEnabled: false, doGasSelection: false) {
    effects {
      status
      executionError { message }
      gasEffects { gasSummary { computationCost storageCost storageRebate } }
      balanceChangesJson
      objectChanges(first: 1024) { ...Changes }
    }
  }
}
${CHANGES}`

/** The same simulation again, for the next page of changed objects. */
export const PAGE_QUERY = `query ($t: JSON!, $c: String!) {
  simulateTransaction(transaction: $t, checksEnabled: false, doGasSelection: false) {
    effects { objectChanges(first: 1024, after: $c) { ...Changes } }
  }
}
${CHANGES}`

const BALANCE_QUERY = 'query ($s: SuiAddress!, $k: [String!]!) { address(address: $s) { multiGetBalances(keys: $k) { coinType { repr } totalBalance } } }'

type Effects = { effects?: unknown } | null

/** Simulates the exact bytes the agent would sign. Needs no signature and commits nothing. Never throws. */
export async function simulateSui(env: AppEnv, transaction: string, signal?: AbortSignal): Promise<SuiOutcome> {
  const url = suiGraphqlUrl(env)
  const t = { bcs: { value: transaction } }
  try {
    if (!(await isMainnet(url, signal))) return { kind: 'wrong_chain' }
    let data: Record<string, unknown>
    let isPartial = false
    try {
      data = await graphql(url, SIMULATE_QUERY, { t }, SIMULATE_MS, signal)
    } catch (err) {
      // An object the endpoint cannot read must not hide the balance changes, or anyone could add one to hide a drain.
      const partial = err instanceof SuiGraphqlError ? err.partial : null
      if (!partial?.paths.every((path) => path.startsWith('simulateTransaction.effects.objectChanges.'))) throw err
      data = partial.data
      isPartial = true
    }
    const raw = (data.simulateTransaction as Effects)?.effects
    const effects = parseEffects(raw)
    if (!effects) return { kind: 'unavailable' }
    if (isPartial) effects.truncated = true
    else if (effects.success && effects.truncated) await readPages(url, t, raw, effects, signal)
    return { kind: 'ok', effects }
  } catch (err) {
    // An error inside the answer is about the answer, not about the transaction.
    if (err instanceof SuiGraphqlError && !err.partial && (err.code === 'BAD_USER_INPUT' || /transaction expired/i.test(err.text))) {
      return { kind: 'rejected', reason: err.text }
    }
    return { kind: 'unavailable' }
  }
}

/** Adds the objects past the first page, so that padding a transaction cannot hide one. What cannot be read stays a gap. */
async function readPages(url: string, t: unknown, first: unknown, effects: SuiEffects, signal?: AbortSignal): Promise<void> {
  const limit = linked(signal, PAGES_MS)
  let last = record(record(first)?.objectChanges)
  let isWhole = parseObjects(last).isWhole
  try {
    for (let page = 0; page < EXTRA_PAGES; page++) {
      const info = record(last?.pageInfo)
      if (info?.hasNextPage !== true || typeof info.endCursor !== 'string') return
      const data = await graphql(url, PAGE_QUERY, { t, c: info.endCursor }, PAGES_MS, limit)
      last = record(record((data.simulateTransaction as Effects)?.effects)?.objectChanges)
      const more = parseObjects(last)
      effects.objects.push(...more.objects)
      isWhole &&= more.isWhole
      if (record(last?.pageInfo)?.hasNextPage === false) {
        effects.truncated = !isWhole
        return
      }
    }
  } catch {
    // `truncated` is still set.
  }
}

const balanceBody = (owner: string, keys: string[]) => ({ s: owner, k: keys })
const bodyBytes = (owner: string, keys: string[]) => new TextEncoder().encode(JSON.stringify({ query: BALANCE_QUERY, variables: balanceBody(owner, keys) })).length

/** Coin types in lists that each fit in one query. A type that is too long for a query of its own is left out. */
function balanceBatches(owner: string, coinTypes: string[]): string[][] {
  const out: string[][] = []
  const empty = bodyBytes(owner, [])
  let size = Infinity
  for (const type of coinTypes) {
    // The type, two quotes and a comma.
    const bytes = new TextEncoder().encode(type).length + 3
    if (empty + bytes > BALANCE_BODY_BYTES) continue
    if (size + bytes > BALANCE_BODY_BYTES) {
      out.push([])
      size = empty
    }
    ;(out[out.length - 1] as string[]).push(type)
    size += bytes
  }
  return out.slice(0, BATCHES_PER_GROUP)
}

/**
 * What the wallet holds of each coin type, coins and address balance together. A type that could not be read is left out.
 *
 * Each group gets queries of its own, and a query that fails is read again in halves. So neither a long list nor a type
 * the endpoint cannot read takes the balance of another coin with it.
 */
export async function readSuiBalances(env: AppEnv, owner: string, groups: string[][], signal?: AbortSignal): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  const batches = groups.flatMap((group) => balanceBatches(owner, group))
  if (batches.length === 0) return out
  const url = suiGraphqlUrl(env)
  let retries = RETRIES
  const read = async (keys: string[], isRetry = false): Promise<void> => {
    try {
      const data = await graphql(url, BALANCE_QUERY, balanceBody(owner, keys), CALL_MS, signal)
      const list = (data.address as { multiGetBalances?: unknown } | null)?.multiGetBalances
      if (!Array.isArray(list)) throw new Error('sui graphql returned no balances')
      for (const item of list as { coinType?: { repr?: unknown }; totalBalance?: unknown }[]) {
        const total = integer(item?.totalBalance)
        if (typeof item?.coinType?.repr === 'string' && total !== null) out.set(normalizeType(item.coinType.repr), total)
      }
    } catch {
      // What is still missing is a coverage gap, reported by the caller.
      if (signal?.aborted || (keys.length === 1 && isRetry)) return
      const half = Math.ceil(keys.length / 2)
      const parts = keys.length === 1 ? [keys] : [keys.slice(0, half), keys.slice(half)]
      if (retries < parts.length) return
      retries -= parts.length
      await Promise.all(parts.map((part) => read(part, true)))
    }
  }
  try {
    if (await isMainnet(url, signal)) await Promise.all(batches.map((keys) => read(keys)))
  } catch {
    // The same: every balance is missing.
  }
  return out
}

function integer(raw: unknown): bigint | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return BigInt(raw)
  return typeof raw === 'string' && /^-?\d{1,78}$/.test(raw) ? BigInt(raw) : null
}

type Raw = Record<string, unknown>
const record = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null)

/**
 * The effects of a simulation, or null when the status, the fee or the balance changes are missing or malformed. Those
 * are never read in part. An object that cannot be read is left out, and `truncated` says so.
 */
export function parseEffects(raw: unknown): SuiEffects | null {
  const effects = record(raw)
  if (!effects || (effects.status !== 'SUCCESS' && effects.status !== 'FAILURE')) return null
  const success = effects.status === 'SUCCESS'
  const summary = record(record(effects.gasEffects)?.gasSummary)
  const [computation, storage, rebate] = [integer(summary?.computationCost), integer(summary?.storageCost), integer(summary?.storageRebate)]
  if (computation === null || storage === null || rebate === null) return null
  if (!Array.isArray(effects.balanceChangesJson)) return null
  const balances: BalanceChange[] = []
  for (const item of effects.balanceChangesJson as unknown[]) {
    const change = record(item)
    const owner = normalizeAddress(change?.address)
    const amount = integer(change?.amount)
    if (!owner || amount === null || typeof change?.coinType !== 'string') return null
    balances.push({ owner, coinType: normalizeType(change.coinType), amount })
  }
  const connection = record(effects.objectChanges)
  const { objects, isWhole } = parseObjects(connection)
  const message = record(effects.executionError)?.message
  return {
    success,
    error: success ? null : typeof message === 'string' ? message : 'execution failed',
    gas: computation + storage - rebate,
    balances,
    objects,
    truncated: !isWhole || record(connection?.pageInfo)?.hasNextPage !== false,
  }
}

function parseObjects(connection: Raw | null): { objects: ObjectChange[]; isWhole: boolean } {
  const objects: ObjectChange[] = []
  if (!Array.isArray(connection?.nodes)) return { objects, isWhole: false }
  let isWhole = true
  for (const item of connection.nodes as unknown[]) {
    const change = record(item)
    const id = normalizeAddress(change?.address)
    if (!change || !id) {
      isWhole = false
      continue
    }
    const [before, after] = [parseState(change.inputState), parseState(change.outputState)]
    if (before?.isPartial || after?.isPartial) isWhole = false
    objects.push({ id, created: change.idCreated === true, deleted: change.idDeleted === true, before: before?.state ?? null, after: after?.state ?? null })
  }
  return { objects, isWhole }
}

const OWNER_KINDS: Record<string, ObjectState['owner']['kind']> = {
  AddressOwner: 'address', ConsensusAddressOwner: 'address', ObjectOwner: 'object', Shared: 'shared', Immutable: 'immutable',
}

/**
 * Null when the object is not there on that side. An owner that cannot be read is taken for an object Custos does not
 * know, so what was the sender's still counts as gone.
 */
function parseState(raw: unknown): { state: ObjectState; isPartial: boolean } | null {
  if (raw === null || raw === undefined) return null
  const state = record(raw)
  const owner = record(state?.owner)
  const holder = normalizeAddress(record(owner?.address)?.address)
  const named = OWNER_KINDS[String(owner?.__typename)]
  const kind = named === undefined || (named === 'address' && !holder) ? 'object' : named
  const contents = record(record(state?.asMoveObject)?.contents)
  const repr = record(contents?.type)?.repr
  return {
    state: {
      owner: { kind, address: kind === 'address' ? holder : null, parent: named === 'object' ? holder : null },
      type: typeof repr === 'string' ? normalizeType(repr) : null,
      principal: integer(record(contents?.extract)?.json),
    },
    isPartial: kind !== named || (typeof repr !== 'string' && !record(state?.asMovePackage)),
  }
}

const VERIFY_QUERY = `query ($m: Base64!, $s: Base64!, $a: SuiAddress!) {
  verifySignature(message: $m, signature: $s, intentScope: PERSONAL_MESSAGE, author: $a, checkAddressAliases: true) { success }
}`

/**
 * Whether the network accepts `signature` as one of `author` for a personal message. It covers what no local check can: zkLogin,
 * multisig and passkeys, and an address whose key was replaced by an alias. Null when the endpoint is not mainnet or gave no answer.
 */
export async function verifyPersonalMessage(env: AppEnv, author: string, message: string, signature: string, signal?: AbortSignal): Promise<boolean | null> {
  const url = suiGraphqlUrl(env)
  try {
    if (!(await isMainnet(url, signal))) return null
    const data = await graphql(url, VERIFY_QUERY, { m: message, s: signature, a: author }, CALL_MS, signal)
    return record(data.verifySignature)?.success === true
  } catch (err) {
    // The endpoint reports a signature it refuses as bad input.
    return err instanceof SuiGraphqlError && err.code === 'BAD_USER_INPUT' ? false : null
  }
}

const CAPS_QUERY = `query ($a: SuiAddress!) {
  address(address: $a) { objects(first: 40, filter: { type: "0x2::allowance::AllowanceCap" }) { pageInfo { hasNextPage } nodes { address contents { type { repr } json } } } }
}`
const ALLOWANCES_QUERY = `query ($k: [ObjectKey!]!) { multiGetObjects(keys: $k) { address asMoveObject { contents { type { repr } json } } } }`
const CAP_TYPE = `0x${'2'.padStart(64, '0')}::allowance::AllowanceCap<`

/** An allowance of 0x2::allowance the wallet gave. Numbers are base units. */
export interface SuiAllowance {
  cap: string
  allowance: string
  /** The type argument, such as 0x2::balance::Balance<0x2::sui::SUI>. */
  fundsType: string
  spender: string | null
  /** The type that names the app that may spend it, and can name another spender. */
  app: string | null
  name: string | null
  lifetimeCap: bigint | null
  spent: bigint
  /** Per window, with no word on how long the window is. Null without a rate limit. */
  rateLimit: bigint | null
  /** Milliseconds. */
  expires: number | null
}

/** Every allowance whose cap the wallet holds, up to 40. Null when no mainnet endpoint answered in full. */
export async function readSuiAllowances(env: AppEnv, owner: string, signal?: AbortSignal): Promise<{ list: SuiAllowance[]; isWhole: boolean } | null> {
  const url = suiGraphqlUrl(env)
  try {
    if (!(await isMainnet(url, signal))) return null
    const data = await graphql(url, CAPS_QUERY, { a: owner }, SIMULATE_MS, signal)
    const objects = record(record(data.address)?.objects)
    if (!Array.isArray(objects?.nodes)) return null
    const caps = (objects.nodes as unknown[]).flatMap((raw) => {
      const node = record(raw)
      const contents = record(node?.contents)
      const type = normalizeType(String(record(contents?.type)?.repr))
      const [cap, allowance] = [normalizeAddress(node?.address), normalizeAddress(record(contents?.json)?.allowance)]
      return cap && allowance && type.startsWith(CAP_TYPE) && type.endsWith('>') ? [{ cap, allowance, fundsType: type.slice(CAP_TYPE.length, -1) }] : []
    })
    let isWhole = record(objects.pageInfo)?.hasNextPage === false && caps.length === objects.nodes.length
    if (caps.length === 0) return { list: [], isWhole }
    const found = (await graphql(url, ALLOWANCES_QUERY, { k: caps.map((item) => ({ address: item.allowance })) }, SIMULATE_MS, signal)).multiGetObjects
    if (!Array.isArray(found)) return null
    const list = caps.flatMap((item, i): SuiAllowance[] => {
      const json = record(record(record(record(found[i])?.asMoveObject)?.contents)?.json)
      const settings = record(json?.settings)
      if (!settings || normalizeAddress(settings.funder) !== owner) {
        // Without its allowance a cap can do nothing. One that is there and cannot be read is a gap.
        if (found[i] !== null) isWhole = false
        return []
      }
      const text = (raw: unknown) => (typeof raw === 'string' && raw !== '' ? raw : null)
      const app = text(settings.app)
      const expires = integer(settings.expiration_timestamp_ms)
      return [{
        ...item, spender: normalizeAddress(settings.spender), app: app === null ? null : normalizeType(app.startsWith('0x') ? app : `0x${app}`), name: text(settings.name),
        lifetimeCap: integer(settings.lifetime_cap), spent: integer(json!.current_spend) ?? 0n, rateLimit: integer(record(settings.rate_limit)?.limit),
        expires: expires === null ? null : Number(expires),
      }]
    })
    return { list, isWhole }
  } catch {
    return null
  }
}
