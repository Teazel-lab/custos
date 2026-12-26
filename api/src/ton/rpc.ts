import type { AppEnv } from '../types'
import { parseAddress } from './address'
import { bytesToHex, fromBase64, parseRoot, toBase64, toBoc, type Cell } from './cell'
import { addressCell, readAddress } from './tlb'
import { walletCode } from './wallet'

/**
 * Where Custos reads TON mainnet: the HTTP API of TON Center, on TON_RPC_URL first when set, and tonapi.io as the fallback.
 * Shapes are from docs.ton.org (TON Center v2, v3 and emulate, read 24 Dec 2026) and the tonapi OpenAPI file.
 */
export const TONCENTER = 'https://toncenter.com'
export const TONAPI = 'https://tonapi.io'
/** The first block of TON mainnet, from the global config on ton.org. */
export const MAINNET_ROOT_HASH = '17a3a92992aabea785a7a090985a265cd31f323d849da51239737e321fb05569'
export const MAINNET_FILE_HASH = '5e994fcf4d425c0a6ce6a792594b7173205f740a39cd56f537defd28b48a0f6e'

const CALL_MS = 4_000
/** Without a key TON Center takes one call a second, so a call that is refused is tried again after these pauses. */
const RETRY_MS = [1_100, 2_200]
const MAX_TRANSACTIONS = 200

type Body = Record<string, unknown>
const object = (value: unknown): Body | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Body) : null)

/** Whether a URL is mainnet, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetTonRpcCache(): void {
  chainCache.clear()
}

/** One check. Each provider is verified once in it, and one that fails that is not waited for again. */
export interface Session {
  env: AppEnv
  signal?: AbortSignal
  verified: Map<string, Promise<boolean>>
}

export const session = (env: AppEnv, signal?: AbortSignal): Session => ({ env, ...(signal ? { signal } : {}), verified: new Map() })

/** TON_RPC_URL first when set, then the public TON Center. */
function centers(env: AppEnv): string[] {
  const configured = env.TON_RPC_URL?.trim().replace(/\/+$/, '')
  return [...new Set(configured ? [configured, TONCENTER] : [TONCENTER])]
}

/** Each key goes to its own provider over https only, as a header. It is never part of a URL, and no other host sees it. */
function headersFor(env: AppEnv, url: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' }
  try {
    const { protocol, hostname } = new URL(url)
    const on = (host: string) => protocol === 'https:' && (hostname === host || hostname.endsWith(`.${host}`))
    const [center, api] = [env.TONCENTER_API_KEY?.trim(), env.TONAPI_KEY?.trim()]
    if (center && on('toncenter.com')) headers['X-API-Key'] = center
    if (api && on('tonapi.io')) headers.authorization = `Bearer ${api}`
  } catch {
    // The fetch below reports the bad URL as a failed node.
  }
  return headers
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    // The event does not fire again for a signal that is already aborted.
    if (signal?.aborted) return reject(new Error('aborted'))
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error('aborted'))
    }, { once: true })
  })

async function call({ env, signal }: Session, base: string, path: string, body?: unknown): Promise<Body> {
  for (let attempt = 0; ; attempt++) {
    const timeout = AbortSignal.timeout(CALL_MS)
    const response = await fetch(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: headersFor(env, base),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      // A redirect would carry the key header to another host.
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const pause = RETRY_MS[attempt]
    if (response.status === 429 && pause !== undefined) {
      await wait(pause, signal)
      continue
    }
    if (!response.ok) throw new Error(`ton http ${response.status}`)
    const answer = object(await response.json())
    // TON Center v2 reports its own errors with ok: false, and the others with an error field.
    if (!answer || answer.ok === false || typeof answer.error === 'string') throw new Error('ton api error')
    return answer
  }
}

export type Answer<T> = { kind: 'ok'; value: T } | { kind: 'wrong_chain' } | { kind: 'unavailable' }

/** 32 bytes as lowercase hex, from hex or base64. */
function hashHex(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  if (/^[0-9a-f]{64}$/i.test(raw)) return raw.toLowerCase()
  const bytes = fromBase64(raw)
  return bytes?.length === 32 ? bytesToHex(bytes) : null
}

function isMainnet(on: Session, base: string): Promise<boolean> {
  const hit = chainCache.get(base)
  if (hit !== undefined) return Promise.resolve(hit)
  const running = on.verified.get(base) ?? verify(on, base)
  on.verified.set(base, running)
  return running
}

async function verify(on: Session, base: string): Promise<boolean> {
  const answer = base === TONAPI ? await call(on, base, '/v2/liteserver/get_masterchain_info') : await call(on, base, '/api/v2/getMasterchainInfo', {})
  const init = object((base === TONAPI ? answer : object(answer.result))?.init)
  const [root, file] = [hashHex(init?.root_hash), hashHex(init?.file_hash)]
  if (root === null || file === null) throw new Error('ton zero state')
  const mainnet = root === MAINNET_ROOT_HASH && file === MAINNET_FILE_HASH
  chainCache.set(base, mainnet)
  return mainnet
}

/** The first answer from a provider verified as mainnet. A provider that fails moves on to the next one. */
async function firstAnswer<T>(on: Session, bases: string[], read: (base: string) => Promise<T>): Promise<Answer<T>> {
  let wrongChain = false
  let reachable = false
  for (const base of bases) {
    if (on.signal?.aborted) break
    try {
      if (!(await isMainnet(on, base))) {
        wrongChain = true
        continue
      }
      reachable = true
      return { kind: 'ok', value: await read(base) }
    } catch {
      // The next provider may answer.
    }
  }
  return { kind: wrongChain && !reachable ? 'wrong_chain' : 'unavailable' }
}

export interface TonAccount {
  status: 'active' | 'uninit' | 'frozen' | 'nonexist'
  /** Nanograms. */
  balance: bigint
  /** Hex. Null when there is no code or the provider did not say. */
  codeHash: string | null
  data: Cell | null
}

const STATUS: ReadonlyMap<unknown, TonAccount['status']> = new Map([
  ['active', 'active'], ['uninit', 'uninit'], ['uninitialized', 'uninit'], ['frozen', 'frozen'], ['nonexist', 'nonexist'],
] as [unknown, TonAccount['status']][])

function whole(raw: unknown): bigint {
  if (typeof raw === 'string' && /^\d{1,40}$/.test(raw)) return BigInt(raw)
  if (typeof raw === 'number' && Number.isInteger(raw) && raw >= 0) return BigInt(raw)
  throw new Error('ton number')
}

const cellOf = (raw: unknown): Cell | null => (typeof raw === 'string' && raw !== '' ? parseRoot(raw) : null)

/** Null when there is none and when it cannot be read. The rules treat both as an unread wallet. */
function safeCell(raw: unknown): Cell | null {
  try {
    return cellOf(raw)
  } catch {
    return null
  }
}

const accountStates = async (on: Session, base: string, addresses: string[]): Promise<{ found: Map<string, TonAccount>; listed: number }> => {
  const query = addresses.map((address) => `address=${encodeURIComponent(address)}`).join('&')
  const answer = await call(on, base, `/api/v3/accountStates?${query}&include_boc=true`)
  if (!Array.isArray(answer.accounts)) throw new Error('ton accounts')
  const out = new Map<string, TonAccount>()
  for (const entry of answer.accounts) {
    const account = object(entry)
    const address = parseAddress(account?.address)?.raw
    const status = STATUS.get(account?.status)
    if (!account || !address || !status || !addresses.includes(address)) continue
    const codeHash = account.code_hash === null || account.code_hash === undefined ? null : hashHex(account.code_hash)
    if (status === 'active' && codeHash === null) continue
    out.set(address, { status, balance: whole(account.balance ?? '0'), codeHash, data: address === addresses[0] ? safeCell(account.data_boc) : null })
  }
  return { found: out, listed: answer.accounts.length }
}

/** The state of the accounts a check needs, by raw address. One that is missing from the answer is not in the map. Data is kept for the first one, the wallet. */
export function readAccounts(on: Session, addresses: string[]): Promise<Answer<Map<string, TonAccount>>> {
  return firstAnswer(on, centers(on.env), async (base) => (await accountStates(on, base, addresses)).found)
}

/**
 * One wallet for policies and revoke. TON Center leaves an address that was never used out of an answer that is otherwise
 * fine, and that is what an empty list for a single address means.
 */
export async function readWallet(on: Session, address: string): Promise<Answer<TonAccount>> {
  const answer = await firstAnswer(on, centers(on.env), (base) => accountStates(on, base, [address]))
  if (answer.kind === 'ok') {
    const account = answer.value.found.get(address)
    if (account) return { kind: 'ok', value: account }
    if (answer.value.listed === 0) return { kind: 'ok', value: { status: 'nonexist', balance: 0n, codeHash: null, data: null } }
  }
  return readWalletFallback(on, address)
}

/** The wallet alone, from tonapi: the fallback when TON Center does not answer. */
export function readWalletFallback(on: Session, address: string): Promise<Answer<TonAccount>> {
  return firstAnswer(on, [TONAPI], async (base) => {
    const answer = await call(on, base, `/v2/blockchain/accounts/${encodeURIComponent(address)}`)
    const status = STATUS.get(answer.status)
    if (!status || parseAddress(answer.address)?.raw !== address) throw new Error('ton account')
    const code = cellOf(answer.code)
    if (status === 'active' && code === null) throw new Error('ton account')
    return { status, balance: whole(answer.balance), codeHash: code?.id ?? null, data: safeCell(answer.data) }
  })
}

/** What tonapi says about an address. It can only raise a finding: no answer here ever counts as checked. */
export interface Label {
  scam: boolean
  status: TonAccount['status'] | null
  isWallet: boolean
}

export function readLabels(on: Session, addresses: string[]): Promise<Answer<Map<string, Label>>> {
  return firstAnswer(on, [TONAPI], async (base) => {
    const answer = await call(on, base, '/v2/accounts/_bulk', { account_ids: addresses })
    if (!Array.isArray(answer.accounts)) throw new Error('ton labels')
    const out = new Map<string, Label>()
    for (const entry of answer.accounts) {
      const account = object(entry)
      const address = parseAddress(account?.address)?.raw
      if (account && address) out.set(address, { scam: account.is_scam === true, status: STATUS.get(account.status) ?? null, isWallet: account.is_wallet === true })
    }
    return out
  })
}

export interface JettonLabel {
  blacklisted: boolean
  symbol: string | null
}

/** The name and the blacklist mark of a jetton. The name is chosen by its creator. */
export function readJettonLabel(on: Session, master: string): Promise<Answer<JettonLabel>> {
  return firstAnswer(on, [TONAPI], async (base) => {
    const answer = await call(on, base, `/v2/jettons/${encodeURIComponent(master)}`)
    const symbol = object(answer.metadata)?.symbol
    const plain = typeof symbol === 'string' ? symbol.replace(/[^A-Za-z0-9 ._]/g, '').trim().slice(0, 12) : ''
    return { blacklisted: answer.verification === 'blacklist', symbol: plain || null }
  })
}

type StackItem = bigint | Cell | null

/** One value of a get method. TON Center v2 writes [type, value], and tonapi { type, num | cell | slice }. */
function stackItem(raw: unknown): StackItem {
  const [type, value] = Array.isArray(raw) ? [raw[0], object(raw[1])?.bytes ?? raw[1]] : [object(raw)?.type, object(raw)?.num ?? object(raw)?.cell ?? object(raw)?.slice ?? object(raw)?.value]
  if (type === 'num' && typeof value === 'string') {
    const found = /^(-?)(0x[0-9a-f]+|\d+)$/i.exec(value)
    return found ? BigInt(found[2]!) * (found[1] ? -1n : 1n) : null
  }
  return safeCell(value)
}

/** Runs a get method. Null when the contract itself refuses it: it has no such method, or no code. */
function getMethod(on: Session, address: string, method: 'get_wallet_data' | 'get_wallet_address', argument: string | null): Promise<Answer<StackItem[] | null>> {
  return firstAnswer(on, [...centers(on.env), TONAPI], async (base) => {
    let result: Body
    if (base === TONAPI) {
      const query = argument === null ? '' : `?args=${encodeURIComponent(argument)}`
      result = await call(on, base, `/v2/blockchain/accounts/${encodeURIComponent(address)}/methods/${method}${query}`)
    } else {
      const stack = argument === null ? [] : [['slice', toBase64(toBoc(addressCell(argument)))]]
      result = object((await call(on, base, '/api/v2/runGetMethod', { address, method, stack })).result) ?? {}
    }
    const code = result.exit_code
    if (typeof code !== 'number' || !Array.isArray(result.stack)) throw new Error('ton get method')
    return code === 0 || code === 1 ? result.stack.map(stackItem) : null
  })
}

const addressItem = (item: StackItem | undefined): string | null => {
  if (item === null || item === undefined || typeof item === 'bigint') return null
  try {
    return readAddress(item.read())
  } catch {
    return null
  }
}

export interface JettonWallet {
  balance: bigint
  owner: string | null
  master: string | null
}

/** get_wallet_data: what a contract says about itself. Anyone can deploy one that lies, so the master has to confirm it. */
export async function readJettonWallet(on: Session, wallet: string): Promise<Answer<JettonWallet | null>> {
  const answer = await getMethod(on, wallet, 'get_wallet_data', null)
  if (answer.kind !== 'ok' || answer.value === null) return answer as Answer<null>
  const [balance, owner, master] = answer.value
  return { kind: 'ok', value: typeof balance === 'bigint' && balance >= 0n ? { balance, owner: addressItem(owner), master: addressItem(master) } : null }
}

/** get_wallet_address: which jetton wallet of this master belongs to `owner`. */
export async function readJettonWalletAddress(on: Session, master: string, owner: string): Promise<Answer<string | null>> {
  const answer = await getMethod(on, master, 'get_wallet_address', owner)
  return answer.kind === 'ok' ? { kind: 'ok', value: addressItem(answer.value?.[0]) } : answer
}

export interface TraceMessage {
  from: string | null
  to: string | null
  value: bigint
  bounced: boolean
  /** Undefined when the provider did not send a body that can be read. */
  body: Cell | null | undefined
}

export interface TraceTransaction {
  account: string
  /** Contract code ran and ended well, and so did what it asked for. Null when no code ran, as for a plain payment. */
  ok: boolean | null
  /** The account has code, the message did not start it, and it is not that of a wallet Custos knows, which does nothing with a message. */
  idle: boolean
  destroyed: boolean
  /** Null when the provider does not say. */
  codeChanged: boolean | null
  before: bigint | null
  after: bigint | null
  /** Null for the external message that starts the trace. */
  in: TraceMessage | null
  out: TraceMessage[]
}

export interface Trace {
  transactions: TraceTransaction[]
  /** The provider stopped before the end, or sent something Custos cannot read. */
  partial: boolean
}

export type EmulateInput =
  | { kind: 'boc'; boc: string }
  | { kind: 'connect'; from: string; validUntil: number | null; messages: { address: string; amount: string; payload?: string; stateInit?: string }[] }

/**
 * Runs the request on the current state of mainnet, without a valid signature: the caller replaces it with zeros, and both APIs
 * are told to ignore it. TON Center takes an external message or a
 * TON Connect request. tonapi takes only the first.
 */
export function emulate(on: Session, input: EmulateInput): Promise<Answer<Trace>> {
  const bases = input.kind === 'boc' ? [...centers(on.env), TONAPI] : centers(on.env)
  return firstAnswer(on, bases, async (base) => {
    if (base === TONAPI) return fromTonapi(await call(on, base, '/v2/traces/emulate?ignore_signature_check=true', { boc: (input as { boc: string }).boc }))
    if (input.kind === 'boc') return fromCenter(await call(on, base, '/api/emulate/v1/emulateTrace', { boc: input.boc, ignore_chksig: true }))
    const { from, messages, validUntil } = input
    return fromCenter(await call(on, base, '/api/emulate/v1/emulateTonConnect', { from, messages, ...(validUntil === null ? {} : { valid_until: validUntil }) }))
  })
}

const required = (raw: unknown): Body => object(raw) ?? unreadable()
const unreadable = (): never => {
  throw new Error('ton trace')
}
const account = (raw: unknown): string => parseAddress(raw)?.raw ?? unreadable()
const party = (raw: unknown): string | null => (raw === null || raw === undefined || raw === '' ? null : account(raw))

function bodyCell(raw: unknown): Cell | null | undefined {
  try {
    return typeof raw === 'string' && raw !== '' ? parseRoot(raw) : undefined
  } catch {
    return undefined
  }
}

/** An address without code has nothing to run. When the provider does not say what was there, the reason has to. */
function isIdle(compute: Body | null, origin: unknown, isWallet: boolean): boolean {
  if ((compute && compute.skipped !== true) || isWallet) return false
  const status = STATUS.get(origin)
  if (status !== undefined) return status === 'active'
  // `no_state` on TON Center, and `cskip_no_state` on tonapi.
  return !/^(?:cskip_)?(?:no_state|bad_state|suspended)$/.test(String(compute?.reason ?? compute?.skip_reason))
}

function fromCenter(answer: Body): Trace {
  const all = Object.values(required(answer.transactions)).map(required)
  // Without a transaction nothing ran, which is not the same as nothing happened.
  if (all.length === 0 || typeof answer.is_incomplete !== 'boolean') unreadable()
  const message = (raw: unknown): TraceMessage => {
    const item = required(raw)
    return { from: party(item.source), to: party(item.destination), value: whole(item.value ?? '0'), bounced: item.bounced === true, body: bodyCell(object(item.message_content)?.body) }
  }
  const lt = (raw: Body) => BigInt(typeof raw.lt === 'string' && /^\d+$/.test(raw.lt) ? raw.lt : 0)
  const transactions = all.sort((a, b) => (lt(a) < lt(b) ? -1 : lt(a) > lt(b) ? 1 : 0)).slice(0, MAX_TRANSACTIONS).map((tx): TraceTransaction => {
    const description = required(tx.description)
    const [compute, action] = [object(description.compute_ph), object(description.action)]
    const [before, after] = [object(tx.account_state_before), object(tx.account_state_after)]
    const inbound = tx.in_msg === null || tx.in_msg === undefined ? unreadable() : message(tx.in_msg)
    const [codeBefore, codeAfter] = [hashHex(before?.code_hash), hashHex(after?.code_hash)]
    if (!Array.isArray(tx.out_msgs)) unreadable()
    return {
      account: account(tx.account),
      ok: !compute || compute.skipped === true ? null : compute.success === true && action?.success !== false,
      idle: isIdle(compute, tx.orig_status ?? before?.account_status, walletCode(codeBefore) !== null),
      destroyed: description.destroyed === true,
      codeChanged: codeBefore === null || codeAfter === null ? null : codeBefore !== codeAfter,
      before: before?.balance === undefined || before.balance === null ? null : whole(before.balance),
      after: after?.balance === undefined || after.balance === null ? null : whole(after.balance),
      in: inbound.from === null ? null : inbound,
      out: (tx.out_msgs as unknown[]).map(message),
    }
  })
  return { transactions, partial: answer.is_incomplete === true || all.length > MAX_TRANSACTIONS }
}

function fromTonapi(answer: Body): Trace {
  const transactions: TraceTransaction[] = []
  let partial = false
  const message = (raw: unknown): TraceMessage => {
    const item = required(raw)
    return {
      from: party(object(item.source)?.address), to: party(object(item.destination)?.address), value: whole(item.value),
      // The body is left out when it is empty.
      bounced: item.bounced === true, body: item.raw_body === undefined ? null : bodyCell(item.raw_body),
    }
  }
  const queue: unknown[] = [answer]
  for (let node = queue.shift(); node !== undefined; node = queue.shift()) {
    if (transactions.length >= MAX_TRANSACTIONS) {
      partial = true
      break
    }
    const { transaction, children, interfaces } = required(node)
    const tx = required(transaction)
    const [compute, action] = [object(tx.compute_phase), object(tx.action_phase)]
    const inbound = tx.in_msg === undefined ? unreadable() : message(tx.in_msg)
    if (!Array.isArray(tx.out_msgs)) unreadable()
    transactions.push({
      account: account(object(tx.account)?.address),
      ok: !compute || compute.skipped === true ? null : compute.success === true && action?.success !== false,
      // It gives no code hash, but names the wallets that it knows by theirs.
      idle: isIdle(compute, tx.orig_status, Array.isArray(interfaces) && interfaces.some((item) => /^wallet_/.test(String(item)))),
      destroyed: tx.destroyed === true,
      codeChanged: null,
      before: null,
      after: whole(tx.end_balance),
      in: inbound.from === null ? null : inbound,
      out: (tx.out_msgs as unknown[]).map(message),
    })
    if (Array.isArray(children)) queue.push(...children)
  }
  return { transactions, partial }
}
