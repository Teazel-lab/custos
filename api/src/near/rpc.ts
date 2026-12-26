import { toBase64 } from '../ton/cell'
import type { AppEnv } from '../types'
import { utf8 } from './borsh'

/**
 * Public mainnet JSON-RPC endpoints, in order. Both answered with the mainnet genesis block on 25 Dec 2026. FastNEAR comes
 * first because near.org then refused most calls (429) and took over 3 seconds for the rest, and a check makes 4 or more at once.
 */
export const NEAR_PUBLIC_RPCS: readonly string[] = ['https://free.rpc.fastnear.com', 'https://rpc.mainnet.near.org']
export const NEAR_GENESIS = 'EPnLgE7iEq9s7yTkos96M3cWymH5avBAPm3qx3NXqR8H'
/** The code hash of an account without a contract: 32 zero bytes. */
const NO_CODE = '1'.repeat(32)
const CALL_MS = 4_000
/** A token contract chooses the size of its metadata, up to megabytes. The list of keys can be long too. */
const MAX_ANSWER = 1_500_000

type Body = Record<string, unknown>
const object = (value: unknown): Body | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Body) : null)

/** Whether a URL is mainnet, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetNearRpcCache(): void {
  chainCache.clear()
}

/** One check. Each endpoint is verified once in it, and one that fails that is not asked again. */
export interface Session {
  env: AppEnv
  signal: AbortSignal
  verified: Map<string, Promise<boolean>>
}

export const session = (env: AppEnv, signal: AbortSignal): Session => ({ env, signal, verified: new Map() })

/** NEAR_RPC_URL first when set, then the public endpoints. */
export function nearRpcs(env: AppEnv): string[] {
  const configured = env.NEAR_RPC_URL?.trim()
  return [...new Set(configured ? [configured, ...NEAR_PUBLIC_RPCS] : NEAR_PUBLIC_RPCS)]
}

/** The key goes to FastNEAR over https only, as a header. It is never part of a URL, and no other endpoint sees it. */
function headersFor(env: AppEnv, url: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' }
  const key = env.FASTNEAR_API_KEY?.trim()
  try {
    const { protocol, hostname } = new URL(url)
    if (key && protocol === 'https:' && (hostname === 'fastnear.com' || hostname.endsWith('.fastnear.com'))) headers.authorization = `Bearer ${key}`
  } catch {
    // The fetch below reports the bad URL as a failed endpoint.
  }
  return headers
}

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
      throw new Error('near answer too large')
    }
    text += decoder.decode(value, { stream: true })
  }
}

/** The answer of the node, or the name of the error the node gave for the request itself. */
async function call({ env, signal }: Session, url: string, method: 'status' | 'query', params: unknown): Promise<{ result: Body } | { error: string }> {
  const response = await fetch(url, {
    method: 'POST',
    headers: headersFor(env, url),
    body: JSON.stringify({ jsonrpc: '2.0', id: 'custos', method, params }),
    // A redirect would carry the key header to another host.
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(CALL_MS)]),
  })
  if (!response.ok) throw new Error(`near http ${response.status}`)
  const body = object(JSON.parse(await readCapped(response)))
  const result = object(body?.result)
  if (result) return { result }
  const name = object(object(body?.error)?.cause)?.name
  if (typeof name !== 'string') throw new Error('near rpc error')
  return { error: name }
}

export type Answer<T> = { kind: 'ok'; value: T } | { kind: 'wrong_chain' } | { kind: 'unavailable' }

async function verify(on: Session, url: string): Promise<boolean> {
  const answer = await call(on, url, 'status', [])
  const status = 'result' in answer ? answer.result : null
  if (typeof status?.chain_id !== 'string' || typeof status.genesis_hash !== 'string') throw new Error('near status')
  const mainnet = status.chain_id === 'mainnet' && status.genesis_hash === NEAR_GENESIS
  chainCache.set(url, mainnet)
  return mainnet
}

function isMainnet(on: Session, url: string): Promise<boolean> {
  const hit = chainCache.get(url)
  if (hit !== undefined) return Promise.resolve(hit)
  const running = on.verified.get(url) ?? verify(on, url)
  on.verified.set(url, running)
  return running
}

/** The first answer from an endpoint verified as mainnet. One that fails moves on to the next one. */
async function firstAnswer<T>(on: Session, read: (url: string) => Promise<T>): Promise<Answer<T>> {
  let wrongChain = false
  let reachable = false
  for (const url of nearRpcs(on.env)) {
    if (on.signal.aborted) break
    try {
      if (!(await isMainnet(on, url))) {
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

function whole(raw: unknown): bigint {
  if (typeof raw === 'string' && /^\d{1,39}$/.test(raw)) return BigInt(raw)
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return BigInt(raw)
  throw new Error('near number')
}

const query = (on: Session, url: string, account: string, request: Body) => call(on, url, 'query', { finality: 'final', account_id: account, ...request })

export interface Account {
  exists: boolean
  /** Yocto NEAR that is not staked by the protocol. */
  balance: bigint
  /** What of it can leave: the rest pays for the storage the account uses. */
  available: bigint
  isContract: boolean
  /** The block the answer is from. */
  height: bigint
}

/** Each byte of storage holds back 10^19 yocto NEAR. */
const BYTE_COST = 10n ** 19n
const MISSING: Omit<Account, 'height'> = { exists: false, balance: 0n, available: 0n, isContract: false }

export function readAccount(on: Session, id: string): Promise<Answer<Account>> {
  return firstAnswer(on, async (url) => {
    const answer = await query(on, url, id, { request_type: 'view_account' })
    if ('error' in answer) {
      if (answer.error === 'UNKNOWN_ACCOUNT') return { ...MISSING, height: 0n }
      throw new Error('near account')
    }
    const { result } = answer
    if (typeof result.code_hash !== 'string') throw new Error('near account')
    const [balance, locked, storage] = [whole(result.amount), whole(result.locked), whole(result.storage_usage)]
    const held = storage * BYTE_COST > locked ? storage * BYTE_COST - locked : 0n
    return {
      exists: true, balance, available: balance > held ? balance - held : 0n, height: whole(result.block_height),
      // An account can also run a global contract, and then its own code hash is empty.
      isContract: result.code_hash !== NO_CODE || typeof result.global_contract_hash === 'string' || typeof result.global_contract_account_id === 'string',
    }
  })
}

export interface AccessKey {
  isFull: boolean
  /** Has a balance of its own, which pays the fees of what it signs. */
  isGas: boolean
  nonce: bigint
  /** What a function call key may do. Null for a full access key, and when the node left it out. */
  call: { receiver: string; methods: string[]; /** Yocto NEAR it may still burn on fees. */ allowance: bigint | null } | null
}

function callPermission(permission: Body | null): AccessKey['call'] {
  const inner = object(permission && Object.values(permission)[0])
  const receiver = inner?.receiver_id
  if (typeof receiver !== 'string') return null
  return {
    receiver, methods: Array.isArray(inner!.method_names) ? inner!.method_names.filter((name) => typeof name === 'string') : [],
    allowance: typeof inner!.allowance === 'string' ? whole(inner!.allowance) : null,
  }
}

/** Every access key of an account by public key. An account that does not exist has none. */
export function readKeys(on: Session, id: string): Promise<Answer<Map<string, AccessKey>>> {
  return firstAnswer(on, async (url) => {
    const answer = await query(on, url, id, { request_type: 'view_access_key_list' })
    if ('error' in answer) {
      if (answer.error === 'UNKNOWN_ACCOUNT') return new Map()
      throw new Error('near keys')
    }
    if (!Array.isArray(answer.result.keys)) throw new Error('near keys')
    return new Map(answer.result.keys.map((item: unknown): [string, AccessKey] => {
      const [entry, access] = [object(item), object(object(item)?.access_key)]
      if (typeof entry?.public_key !== 'string' || !access) throw new Error('near keys')
      const { permission } = access
      const kind = typeof permission === 'string' ? permission : Object.keys(object(permission) ?? {})[0]
      if (!kind) throw new Error('near keys')
      return [entry.public_key, { isFull: kind === 'FullAccess' || kind === 'GasKeyFullAccess', isGas: kind.startsWith('GasKey'), nonce: whole(access.nonce), call: callPermission(object(permission)) }]
    }))
  })
}

/** Errors that say something about the contract and not about the endpoint. */
const CONTRACT_ERRORS = new Set(['UNKNOWN_ACCOUNT', 'NO_CONTRACT_CODE', 'CONTRACT_EXECUTION_ERROR'])

/** The JSON a view method returns. Null when the contract has no such method, fails or answers something else. */
function view(on: Session, contract: string, method: string, args: Body): Promise<Answer<unknown>> {
  return firstAnswer(on, async (url) => {
    const answer = await query(on, url, contract, { request_type: 'call_function', method_name: method, args_base64: toBase64(new TextEncoder().encode(JSON.stringify(args))) })
    if ('error' in answer) {
      if (CONTRACT_ERRORS.has(answer.error)) return null
      throw new Error('near view')
    }
    const { result, error } = answer.result
    if (typeof error === 'string') return null
    if (!Array.isArray(result)) throw new Error('near view')
    try {
      return JSON.parse(utf8(Uint8Array.from(result as number[])) ?? 'null') as unknown
    } catch {
      return null
    }
  })
}

const mapped = <T, U>(answer: Answer<T>, map: (value: T) => U): Answer<U> => (answer.kind === 'ok' ? { kind: 'ok', value: map(answer.value) } : answer)

export async function readBalance(on: Session, token: string, owner: string): Promise<Answer<bigint | null>> {
  return mapped(await view(on, token, 'ft_balance_of', { account_id: owner }), (value) => (typeof value === 'string' && /^\d{1,39}$/.test(value) ? BigInt(value) : null))
}

export interface TokenLabel {
  /** Chosen by whoever made the token. */
  symbol: string
  decimals: number
}

export async function readLabel(on: Session, token: string): Promise<Answer<TokenLabel | null>> {
  return mapped(await view(on, token, 'ft_metadata', {}), (value) => {
    const { symbol, decimals } = object(value) ?? {}
    const plain = typeof symbol === 'string' ? symbol.replace(/[^A-Za-z0-9 ._]/g, '').trim().slice(0, 12) : ''
    return plain && typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 38 ? { symbol: plain, decimals } : null
  })
}
