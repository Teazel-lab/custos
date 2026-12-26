import { toBase64 } from '../ton/cell'
import type { AppEnv } from '../types'
import { MAINNET_PASSPHRASE, XLM } from './assets'
import { authEntry, scVal, type AuthEntry, type ScVal } from './scval'
import { encodeKey, keyBytes } from './strkey'
import { decodeAsset, unsignedEnvelope, viewEnvelope, type StellarTx } from './tx'
import { NestingError, Reader, StellarParseError, toHex } from './xdr'

/** Public mainnet endpoints, in order. All four answered with the mainnet passphrase on 25 Dec 2026. */
export const HORIZONS: readonly string[] = ['https://horizon.stellar.org', 'https://horizon.stellar.lobstr.co']
export const SOROBAN_RPCS: readonly string[] = ['https://mainnet.sorobanrpc.com', 'https://soroban-rpc.mainnet.stellar.gateway.fm']
const CALL_MS = 4_000
/** An account can hold 1,000 trustlines. */
const MAX_ANSWER = 2_000_000
/** Events of one simulation that are read. The network allows far fewer. More of them make the answer `truncated`. */
const MAX_EVENTS = 500

type Body = Record<string, unknown>
const object = (value: unknown): Body | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Body) : null)

/** Whether a URL is mainnet, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetStellarRpcCache(): void {
  chainCache.clear()
}

/** One check. Each endpoint is verified once in it, and one that fails that is not asked again. */
export interface Session {
  env: AppEnv
  signal: AbortSignal
  verified: Map<string, Promise<boolean>>
}

export const session = (env: AppEnv, signal: AbortSignal): Session => ({ env, signal, verified: new Map() })

const endpoints = (configured: string | undefined, open: readonly string[]): string[] => {
  const own = configured?.trim().replace(/\/+$/, '')
  return [...new Set(own ? [own, ...open] : open)]
}
/** STELLAR_HORIZON_URL first when set, then the public ones. */
export const horizons = (env: AppEnv): string[] => endpoints(env.STELLAR_HORIZON_URL, HORIZONS)
/** STELLAR_SOROBAN_RPC_URL first when set, then the public ones. */
export const sorobanRpcs = (env: AppEnv): string[] => endpoints(env.STELLAR_SOROBAN_RPC_URL, SOROBAN_RPCS)

/** An answer larger than the cap counts as a failure, before it is read into memory as a whole. */
async function readCapped(response: Response): Promise<string> {
  const reader = response.body?.getReader()
  if (!reader) return ''
  const decoder = new TextDecoder()
  let text = ''
  for (let total = 0; ;) {
    const { done, value } = await reader.read()
    if (done) return text + decoder.decode()
    total += value.byteLength
    if (total > MAX_ANSWER) {
      await reader.cancel()
      throw new Error('stellar answer too large')
    }
    text += decoder.decode(value, { stream: true })
  }
}

const limit = (on: Session) => AbortSignal.any([on.signal, AbortSignal.timeout(CALL_MS)])

/** Null when Horizon says that there is no such thing. */
async function horizon(on: Session, url: string, path: string): Promise<Body | null> {
  const response = await fetch(`${url}/${path}`, { headers: { accept: 'application/json' }, redirect: 'manual', signal: limit(on) })
  const body = object(JSON.parse(await readCapped(response)))
  if (response.status === 404 && typeof body?.type === 'string' && body.type.endsWith('/not_found')) return null
  if (!response.ok || !body) throw new Error(`horizon http ${response.status}`)
  return body
}

async function soroban(on: Session, url: string, method: string, params: Body): Promise<Body> {
  const response = await fetch(url, {
    method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/json' }, redirect: 'manual', signal: limit(on),
    body: JSON.stringify({ jsonrpc: '2.0', id: 'custos', method, params }),
  })
  if (!response.ok) throw new Error(`soroban http ${response.status}`)
  const result = object(object(JSON.parse(await readCapped(response)))?.result)
  if (!result) throw new Error('soroban rpc error')
  return result
}

export type Answer<T> = { kind: 'ok'; value: T } | { kind: 'wrong_chain' } | { kind: 'unavailable' }

function isMainnet(on: Session, url: string, passphrase: () => Promise<unknown>): Promise<boolean> {
  const hit = chainCache.get(url)
  if (hit !== undefined) return Promise.resolve(hit)
  const running = on.verified.get(url) ?? passphrase().then((name) => {
    if (typeof name !== 'string') throw new Error('stellar network')
    chainCache.set(url, name === MAINNET_PASSPHRASE)
    return name === MAINNET_PASSPHRASE
  })
  on.verified.set(url, running)
  return running
}

/** The first answer from an endpoint verified as mainnet. One that fails moves on to the next one. */
async function firstAnswer<T>(on: Session, urls: string[], passphrase: (url: string) => Promise<unknown>, read: (url: string) => Promise<T>): Promise<Answer<T>> {
  let wrongChain = false
  let reachable = false
  for (const url of urls) {
    if (on.signal.aborted) break
    try {
      if (!(await isMainnet(on, url, () => passphrase(url)))) {
        wrongChain = true
        continue
      }
      reachable = true
      return { kind: 'ok', value: await read(url) }
    } catch {
      // The next endpoint may answer.
    }
  }
  return { kind: wrongChain && !reachable ? 'wrong_chain' : 'unavailable' }
}

const fromHorizon = <T>(on: Session, read: (url: string) => Promise<T>) =>
  firstAnswer(on, horizons(on.env), async (url) => (await horizon(on, url, ''))?.network_passphrase, read)
const fromSoroban = <T>(on: Session, read: (url: string) => Promise<T>) =>
  firstAnswer(on, sorobanRpcs(on.env), async (url) => (await soroban(on, url, 'getNetwork', {})).passphrase, read)

/** "12.3456789" in units of 0.0000001. */
function units(raw: unknown): bigint {
  const match = typeof raw === 'string' ? /^(\d{1,20})\.(\d{7})$/.exec(raw) : null
  if (!match) throw new Error('stellar amount')
  return BigInt(match[1]! + match[2]!)
}

function count(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw new Error('stellar number')
  return raw
}

/** A number Horizon leaves out for some accounts. */
const optional = (raw: unknown): bigint | null => (/^\d{1,19}$/.test(String(raw)) ? BigInt(String(raw)) : null)

export interface Account {
  exists: boolean
  /** XLM that can leave: the rest is the minimum balance and what open offers hold back. */
  available: bigint
  balance: bigint
  /** Other assets by key, less what open offers hold back. */
  holdings: Map<string, bigint>
  /** What open offers hold back, by asset. */
  locked: Map<string, bigint>
  /** Assets with a trustline, no balance and no open offers. Their trustline can be removed. */
  empty: string[]
  sequence: bigint
  /** Unix seconds and the ledger in which that number was last changed. Null when Horizon does not say. */
  sequenceTime: bigint | null
  sequenceLedger: bigint | null
  signers: { key: string; weight: number }[]
  low: number
  med: number
  high: number
  isRevocable: boolean
  isClawback: boolean
  /** SEP-29: payments need a memo, as at an exchange. */
  needsMemo: boolean
  homeDomain: string | null
}

const MISSING: Account = {
  exists: false, available: 0n, balance: 0n, holdings: new Map(), locked: new Map(), empty: [], sequence: 0n, sequenceTime: null, sequenceLedger: null, signers: [], low: 0, med: 0, high: 0, isRevocable: false, isClawback: false, needsMemo: false, homeDomain: null,
}
/** Each entry an account keeps holds back half an XLM, and the account itself counts as two. */
const BASE_RESERVE = 5_000_000n

function accountFrom(body: Body): Account {
  const [thresholds, flags] = [object(body.thresholds), object(body.flags)]
  if (!thresholds || !flags || !Array.isArray(body.balances) || !Array.isArray(body.signers) || typeof body.sequence !== 'string') throw new Error('stellar account')
  const [holdings, locks] = [new Map<string, bigint>(), new Map<string, bigint>()]
  const empty: string[] = []
  let [balance, held] = [0n, 0n]
  for (const item of body.balances as unknown[]) {
    const row = object(item)
    if (!row) throw new Error('stellar balance')
    if (row.asset_type === 'native') [balance, held] = [units(row.balance), units(row.selling_liabilities)]
    else if (typeof row.asset_code === 'string' && typeof row.asset_issuer === 'string') {
      const [total, locked] = [units(row.balance), units(row.selling_liabilities)]
      holdings.set(`${row.asset_code}:${row.asset_issuer}`, total > locked ? total - locked : 0n)
      locks.set(`${row.asset_code}:${row.asset_issuer}`, locked)
      if (total === 0n && locked === 0n && row.buying_liabilities === '0.0000000') empty.push(`${row.asset_code}:${row.asset_issuer}`)
    } else if (typeof row.liquidity_pool_id === 'string') holdings.set(`pool:${row.liquidity_pool_id}`, units(row.balance))
  }
  const entries = 2 + count(body.subentry_count) + count(body.num_sponsoring ?? 0) - count(body.num_sponsored ?? 0)
  locks.set(XLM, held)
  const kept = BigInt(Math.max(entries, 0)) * BASE_RESERVE + held
  return {
    exists: true, balance, available: balance > kept ? balance - kept : 0n, holdings, locked: locks, empty, sequence: BigInt(body.sequence), sequenceTime: optional(body.sequence_time), sequenceLedger: optional(body.sequence_ledger),
    signers: (body.signers as unknown[]).map((item) => {
      const row = object(item)
      if (typeof row?.key !== 'string') throw new Error('stellar signer')
      return { key: row.key, weight: count(row.weight) }
    }),
    low: count(thresholds.low_threshold), med: count(thresholds.med_threshold), high: count(thresholds.high_threshold),
    isRevocable: flags.auth_revocable === true, isClawback: flags.auth_clawback_enabled === true,
    needsMemo: object(body.data)?.['config.memo_required'] === 'MQ==',
    homeDomain: typeof body.home_domain === 'string' ? body.home_domain : null,
  }
}

export const readAccount = (on: Session, id: string): Promise<Answer<Account>> =>
  fromHorizon(on, async (url) => {
    const body = await horizon(on, url, `accounts/${id}`)
    return body ? accountFrom(body) : MISSING
  })

/** Accounts in one answer of Horizon, which gives no more than that. */
export const CONTROLLED_CAP = 200

/**
 * Every account the signer has a key for, by its id. One question settles who else in a transaction matters to the signer,
 * however many accounts it has. Null when there are more than fit in one answer, because then a missing one says nothing.
 */
export const readControlled = (on: Session, signer: string): Promise<Answer<Map<string, Account> | null>> =>
  fromHorizon(on, async (url) => {
    const found = object((await horizon(on, url, `accounts?signer=${signer}&limit=${CONTROLLED_CAP}`))?._embedded)?.records
    if (!Array.isArray(found)) throw new Error('stellar accounts')
    if (found.length >= CONTROLLED_CAP) return null
    return new Map((found as unknown[]).map((item): [string, Account] => {
      const body = object(item)
      if (typeof body?.account_id !== 'string') throw new Error('stellar accounts')
      return [body.account_id, accountFrom(body)]
    }))
  })

/** What a claimable balance holds. */
export interface Claim {
  asset: string
  amount: bigint
}

/** By its B address. Null when there is no such balance, also when it was claimed. */
export const readClaim = (on: Session, id: string): Promise<Answer<Claim | null>> =>
  fromHorizon(on, async (url) => {
    // Horizon names it by its XDR: the kind as four bytes, where the address has one.
    const body = await horizon(on, url, `claimable_balances/000000${toHex(keyBytes(id))}`)
    if (!body) return null
    if (typeof body.asset !== 'string') throw new Error('stellar claim')
    return { asset: body.asset === 'native' ? XLM : body.asset, amount: units(body.amount) }
  })

/** An open offer. */
export interface Offer {
  seller: string
  selling: string
  /** What it still sells. */
  amount: bigint
}

/** Null when there is no such offer, also when it was taken in full or taken back. */
export const readOffer = (on: Session, id: string): Promise<Answer<Offer | null>> =>
  fromHorizon(on, async (url) => {
    const body = await horizon(on, url, `offers/${id}`)
    if (!body) return null
    const selling = object(body.selling)
    const asset = selling?.asset_type === 'native' ? XLM : typeof selling?.asset_code === 'string' && typeof selling.asset_issuer === 'string' ? `${selling.asset_code}:${selling.asset_issuer}` : null
    if (asset === null || typeof body.seller !== 'string') throw new Error('stellar offer')
    return { seller: body.seller, selling: asset, amount: units(body.amount) }
  })

/** The last ledger that closed. */
export const readLedger = (on: Session): Promise<Answer<bigint>> =>
  fromHorizon(on, async (url) => BigInt(count((await horizon(on, url, ''))?.history_latest_ledger)))

/** The two assets of a liquidity pool. Null when there is no such pool. */
export const readPool = (on: Session, id: string): Promise<Answer<[string, string] | null>> =>
  fromHorizon(on, async (url) => {
    const body = await horizon(on, url, `liquidity_pools/${id}`)
    if (!body) return null
    const keys = Array.isArray(body.reserves) ? (body.reserves as unknown[]).map((item) => object(item)?.asset) : []
    if (keys.length !== 2 || !keys.every((key) => typeof key === 'string')) throw new Error('stellar pool')
    return (keys as string[]).map((key) => (key === 'native' ? XLM : key)) as [string, string]
  })

const bytesOf = (raw: unknown): Reader => {
  if (typeof raw !== 'string') throw new Error('stellar xdr')
  return new Reader(Uint8Array.from(atob(raw), (char) => char.charCodeAt(0)))
}

/** An event of a contract: who, what and the data. */
export interface ContractEvent {
  contract: string
  topics: ScVal[]
  data: ScVal
}

/** Something a contract wrote. It can nest values deeper than Custos reads them, which must not hide everything else. */
function lenient<T>(read: () => T, kind: typeof StellarParseError = StellarParseError): T | null {
  try {
    return read()
  } catch (err) {
    if (err instanceof kind) return null
    throw err
  }
}

/** Null for an event that is only for debugging or that was undone. Those are not counted, because a contract can cause any number of them. */
function eventFrom(raw: unknown): (() => ContractEvent) | null {
  const from = bytesOf(raw)
  const counts = from.bool()
  from.ext()
  const contract = from.optional(() => encodeKey('C', from.fixed(32)))
  const type = from.u32()
  from.ext()
  return counts && type === 1 && contract ? () => ({ contract, topics: from.list(100, () => scVal(from)), data: scVal(from) }) : null
}

export type Simulated =
  /** `auth` is what the call needs, as the network recorded it. */
  | { ok: true; events: ContractEvent[]; auth: AuthEntry[]; /** Entries that could not be read. */ unreadAuth: number; ledger: number; needsRestore: boolean; /** There are more events than Custos reads, so any transfer or approval can be missing. */ truncated: boolean }
  /** The text of the error can hold words the contract chose. */
  | { ok: false; error: string }

/** Runs a contract call without sending it. Signatures never leave Custos, because anyone who has them can use them. */
export const simulate = (on: Session, tx: StellarTx): Promise<Answer<Simulated>> => {
  const auth = tx.operations.flatMap((item) => (item.type === 'invoke_host_function' ? item.auth : []))
  // Whatever needs a signature of its own would fail without it, so then the network records what is needed instead.
  const keepAuth = auth.length > 0 && auth.every((entry) => entry.address === null)
  const transaction = toBase64(unsignedEnvelope(tx, keepAuth))
  return fromSoroban(on, async (url): Promise<Simulated> => {
    const body = await soroban(on, url, 'simulateTransaction', { transaction, ...(keepAuth ? {} : { authMode: 'record_allow_nonroot' }) })
    if (typeof body.error === 'string') return { ok: false, error: body.error }
    const [result] = Array.isArray(body.results) ? (body.results as unknown[]) : []
    if (!object(result)) throw new Error('soroban simulation')
    const events = body.events ?? []
    const needed = object(result)!.auth ?? []
    if (!Array.isArray(events) || !Array.isArray(needed)) throw new Error('soroban simulation')
    // The called contract chooses how many events it writes, so a long list is an answer of its own and not a failed node.
    const counted = events.flatMap((raw: unknown) => eventFrom(raw) ?? [])
    const entries = needed.map((raw: unknown) => { const from = bytesOf(raw); return lenient(() => authEntry(from, decodeAsset), NestingError) })
    return {
      ok: true, ledger: count(body.latestLedger), needsRestore: object(body.restorePreamble) !== null,
      // The contract of a real asset only writes plain events, so one that cannot be read is not about one.
      truncated: counted.length > MAX_EVENTS,
      events: counted.slice(0, MAX_EVENTS).flatMap((read) => lenient(read) ?? []), auth: entries.filter((entry) => entry !== null), unreadAuth: entries.filter((entry) => entry === null).length,
    }
  })
}

/** The value a read only method gives, or null when the contract has no such method. */
const view = (on: Session, source: string, contract: string, fn: string, args: string[] = []): Promise<Answer<ScVal | null>> => {
  const transaction = toBase64(viewEnvelope(source, contract, fn, args))
  return fromSoroban(on, async (url) => {
    const body = await soroban(on, url, 'simulateTransaction', { transaction })
    if (typeof body.error === 'string') return null
    const [result] = Array.isArray(body.results) ? (body.results as unknown[]) : []
    return scVal(bytesOf(object(result)?.xdr))
  })
}

/** What an account or contract holds of a token. `source` is any account, because a simulation has to name one. */
export async function readBalance(on: Session, source: string, contract: string, owner: string): Promise<Answer<bigint | null>> {
  const found = await view(on, source, contract, 'balance', [owner])
  return found.kind === 'ok' ? { kind: 'ok', value: found.value?.type === 'i128' && found.value.value >= 0n ? found.value.value : null } : found
}

export interface TokenLabel {
  /** Chosen by whoever made the token. */
  symbol: string
  decimals: number
}

export async function readLabel(on: Session, source: string, contract: string): Promise<Answer<TokenLabel | null>> {
  const [symbol, decimals] = await Promise.all([view(on, source, contract, 'symbol'), view(on, source, contract, 'decimals')])
  if (symbol.kind !== 'ok') return symbol
  if (decimals.kind !== 'ok') return decimals
  const plain = symbol.value?.type === 'string' || symbol.value?.type === 'symbol' ? symbol.value.text.replace(/[^A-Za-z0-9 ._]/g, '').trim().slice(0, 12) : ''
  const places = decimals.value?.type === 'u32' ? Number(decimals.value.value) : -1
  return { kind: 'ok', value: plain && places >= 0 && places <= 38 ? { symbol: plain, decimals: places } : null }
}
