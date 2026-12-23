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
}

/** A request the endpoint understood and refused. `text` is untrusted. */
export class SuiGraphqlError extends Error {
  constructor(readonly text: string, readonly code: string | undefined) {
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
  // Partial data is not used: a field that failed would read as "nothing happened".
  if (Array.isArray(body?.errors) && body.errors.length > 0) {
    const first = body.errors[0]
    const chain = Array.isArray(first?.extensions?.chain) ? first.extensions.chain.filter((item) => typeof item === 'string').join(' ') : ''
    const code = first?.extensions?.code
    throw new SuiGraphqlError(`${typeof first?.message === 'string' ? first.message : ''} ${chain}`.trim(), typeof code === 'string' ? code : undefined)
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
  /** More objects changed than one page lists. */
  truncated: boolean
}

export type SuiOutcome =
  | { kind: 'ok'; effects: SuiEffects }
  /** The network would not run the transaction as built: expired, stale objects, missing funds. */
  | { kind: 'rejected'; reason: string }
  | { kind: 'wrong_chain' }
  | { kind: 'unavailable' }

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
      objectChanges(first: 1024) {
        pageInfo { hasNextPage }
        nodes { address idCreated idDeleted inputState { ...State } outputState { ...State } }
      }
    }
  }
}
fragment State on Object {
  owner { __typename ... on AddressOwner { address { address } } ... on ObjectOwner { address { address } } ... on ConsensusAddressOwner { address { address } } }
  asMovePackage { address }
  asMoveObject { contents { type { repr } extract(path: "principal") { json } } }
}`

const BALANCE_QUERY = `query ($s: SuiAddress!, $k: [String!]!) {
  address(address: $s) { multiGetBalances(keys: $k) { coinType { repr } totalBalance } }
}`

/** Simulates the exact bytes the agent would sign. Needs no signature and commits nothing. Never throws. */
export async function simulateSui(env: AppEnv, transaction: string, signal?: AbortSignal): Promise<SuiOutcome> {
  const url = suiGraphqlUrl(env)
  try {
    if (!(await isMainnet(url, signal))) return { kind: 'wrong_chain' }
    const data = await graphql(url, SIMULATE_QUERY, { t: { bcs: { value: transaction } } }, SIMULATE_MS, signal)
    const effects = parseEffects((data.simulateTransaction as { effects?: unknown } | null)?.effects)
    return effects ? { kind: 'ok', effects } : { kind: 'unavailable' }
  } catch (err) {
    if (err instanceof SuiGraphqlError && (err.code === 'BAD_USER_INPUT' || /transaction expired/i.test(err.text))) {
      return { kind: 'rejected', reason: err.text }
    }
    return { kind: 'unavailable' }
  }
}

/** What the wallet holds of each coin type, coins and address balance together. A type that could not be read is left out. */
export async function readSuiBalances(env: AppEnv, owner: string, coinTypes: string[], signal?: AbortSignal): Promise<Map<string, bigint>> {
  const out = new Map<string, bigint>()
  if (coinTypes.length === 0) return out
  try {
    const url = suiGraphqlUrl(env)
    if (!(await isMainnet(url, signal))) return out
    const data = await graphql(url, BALANCE_QUERY, { s: owner, k: coinTypes }, CALL_MS, signal)
    const list = (data.address as { multiGetBalances?: unknown } | null)?.multiGetBalances
    if (!Array.isArray(list)) return out
    for (const item of list as { coinType?: { repr?: unknown }; totalBalance?: unknown }[]) {
      const total = integer(item?.totalBalance)
      if (typeof item?.coinType?.repr === 'string' && total !== null) out.set(normalizeType(item.coinType.repr), total)
    }
  } catch {
    // A missing balance is a coverage gap, reported by the caller.
  }
  return out
}

function integer(raw: unknown): bigint | null {
  if (typeof raw === 'number' && Number.isSafeInteger(raw)) return BigInt(raw)
  return typeof raw === 'string' && /^-?\d{1,78}$/.test(raw) ? BigInt(raw) : null
}

type Raw = Record<string, unknown>
const record = (value: unknown): Raw | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : null)

/** The effects of a simulation, or null when any part is missing or malformed. A half-read result is not a result. */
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
  if (!connection || !Array.isArray(connection.nodes)) return null
  const objects: ObjectChange[] = []
  for (const item of connection.nodes as unknown[]) {
    const change = record(item)
    const id = normalizeAddress(change?.address)
    const before = parseState(change?.inputState)
    const after = parseState(change?.outputState)
    if (!change || !id || before === undefined || after === undefined) return null
    objects.push({ id, created: change.idCreated === true, deleted: change.idDeleted === true, before, after })
  }
  const message = record(effects.executionError)?.message
  return {
    success,
    error: success ? null : typeof message === 'string' ? message : 'execution failed',
    gas: computation + storage - rebate,
    balances,
    objects,
    truncated: record(connection.pageInfo)?.hasNextPage !== false,
  }
}

const OWNER_KINDS: Record<string, ObjectState['owner']['kind']> = {
  AddressOwner: 'address', ConsensusAddressOwner: 'address', ObjectOwner: 'object', Shared: 'shared', Immutable: 'immutable',
}

/** Null when the object is not there on that side. Undefined when it is there but cannot be read. */
function parseState(raw: unknown): ObjectState | null | undefined {
  if (raw === null || raw === undefined) return null
  const state = record(raw)
  const owner = record(state?.owner)
  const kind = OWNER_KINDS[String(owner?.__typename)]
  if (!state || !kind) return undefined
  const holder = normalizeAddress(record(owner?.address)?.address)
  const address = kind === 'address' ? holder : null
  if (kind === 'address' && !address) return undefined
  const contents = record(record(state.asMoveObject)?.contents)
  const repr = record(contents?.type)?.repr
  if (typeof repr !== 'string' && !record(state.asMovePackage)) return undefined
  return { owner: { kind, address, parent: kind === 'object' ? holder : null }, type: typeof repr === 'string' ? normalizeType(repr) : null, principal: integer(record(contents?.extract)?.json) }
}
