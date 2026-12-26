import { dataWord, decodeRevertData, decodeWords, padAddress, toAddress } from '../abi'
import { cappedJson } from '../capped'
import { operatorAuthorized, ownershipTransfer, roleGranted, voteDelegation } from '../messages'
import { sanitizeRevert } from '../rpc'
import type { AppEnv, Reason } from '../types'
import { addressFromEvm, BLACK_HOLE, evmHex, hexBytes, tronAddress } from './address'
import { readCall, tronText, type Movement, type TronApproval } from './call'
import type { Values } from './tx'

/** Public mainnet full nodes, in order. Both serve the HTTP API of java-tron. */
export const TRON_PUBLIC_RPCS: readonly string[] = ['https://api.trongrid.io', 'https://tron-rpc.publicnode.com']
/** The chain id of Tron mainnet is the last four bytes of its genesis block id. Nile ends in cd8690dc, Shasta in 94a9059e. */
export const TRON_MAINNET_SUFFIX = '2b6653dc'

const PATHS = new Set(['getblockbynum', 'getaccount', 'triggerconstantcontract', 'getnowblock'])
const CALL_MS = 4_000
const MAX_EVENTS = 500
const TRANSFER = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL = '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const APPROVAL_FOR_ALL = '17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const TRANSFER_SINGLE = 'c3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'
const TRANSFER_BATCH = '4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'
const PERMIT2_APPROVAL = 'da9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'
const PERMIT2_PERMIT = 'c6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'
const OWNERSHIP = new Set(['8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0', '38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700'])

/** The other rights the EVM check reads: AdminChanged, RoleGranted, DelegateChanged, SetAuthorization and OperatorSet. */
const ADMIN_CHANGED = '7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f'
const ROLE_GRANTED = '2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d'
const DELEGATE_CHANGED = '3134e8a2e6d97e929a7e54011ea5485d7d196dd5f0ba4d4ef95803e8e3fc257f'
const SET_AUTHORIZATION = 'd5e969f01efe921d3f766bdebad25f0a05e3f237311f56482bf132d0326309c0'
const OPERATOR_SET = 'ceb576d9f15e4e200fdb5096d64d5dfd667e16def20c1eefd14256d8e3faa267'

/** Whether a URL is mainnet, for the life of the isolate. Only a definite answer is kept. */
const chainCache = new Map<string, boolean>()

/** Test hook. */
export function resetTronRpcCache(): void {
  chainCache.clear()
}

/** TRON_RPC_URL first when set, then the public nodes. */
export function tronRpcs(env: AppEnv): string[] {
  const configured = env.TRON_RPC_URL?.trim().replace(/\/+$/, '')
  return [...new Set(configured ? [configured, ...TRON_PUBLIC_RPCS] : TRON_PUBLIC_RPCS)]
}

/** The key goes to TronGrid over https only, as a header. It is never part of a URL, and no other node sees it. */
function headersFor(env: AppEnv, url: string): Record<string, string> {
  const headers: Record<string, string> = { accept: 'application/json', 'content-type': 'application/json' }
  const key = env.TRONGRID_API_KEY?.trim()
  try {
    const { protocol, hostname } = new URL(url)
    if (key && protocol === 'https:' && (hostname === 'trongrid.io' || hostname.endsWith('.trongrid.io'))) headers['TRON-PRO-API-KEY'] = key
  } catch {
    // The fetch below reports the bad URL as a failed node.
  }
  return headers
}

type Body = Record<string, unknown>
const object = (value: unknown): Body | null => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Body) : null)

async function post(env: AppEnv, url: string, path: string, body: unknown, signal?: AbortSignal): Promise<Body> {
  if (!PATHS.has(path)) throw new Error(`tron path not allowed: ${path}`)
  const timeout = AbortSignal.timeout(CALL_MS)
  const response = await fetch(`${url}/wallet/${path}`, {
    method: 'POST',
    headers: headersFor(env, url),
    body: JSON.stringify(body),
    // A redirect would carry the key header to another host.
    redirect: 'manual',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  if (!response.ok) throw new Error(`tron http ${response.status}`)
  const answer = object(await response.json())
  // The node reports its own errors with HTTP 200 and an Error field.
  if (!answer || answer.Error !== undefined) throw new Error('tron node error')
  return answer
}

export type Answer<T> = { kind: 'ok'; value: T; url: string } | { kind: 'wrong_chain' } | { kind: 'unavailable' }

async function isMainnet(env: AppEnv, url: string, signal?: AbortSignal): Promise<boolean> {
  const hit = chainCache.get(url)
  if (hit !== undefined) return hit
  const { blockID } = await post(env, url, 'getblockbynum', { num: 0 }, signal)
  if (typeof blockID !== 'string' || !/^0{16}[0-9a-f]{48}$/.test(blockID)) throw new Error('tron genesis')
  const mainnet = blockID.endsWith(TRON_MAINNET_SUFFIX)
  chainCache.set(url, mainnet)
  return mainnet
}

/** The first answer from a node verified as mainnet. A node that fails moves on to the next one. */
async function firstAnswer<T>(env: AppEnv, signal: AbortSignal | undefined, read: (url: string) => Promise<T>): Promise<Answer<T>> {
  let wrongChain = false
  let reachable = false
  for (const url of tronRpcs(env)) {
    if (signal?.aborted) break
    try {
      if (!(await isMainnet(env, url, signal))) {
        wrongChain = true
        continue
      }
      reachable = true
      return { kind: 'ok', value: await read(url), url }
    } catch {
      // The next node may answer.
    }
  }
  return { kind: wrongChain && !reachable ? 'wrong_chain' : 'unavailable' }
}

export interface Account {
  exists: boolean
  isContract: boolean
  /** Sun. */
  balance: bigint
  /** TRC-10 balances by id. Null when the node keeps them elsewhere and did not list them. */
  assets: ReadonlyMap<string, bigint> | null
  /** In the shape of the contract field (tx.ts). Null when the node lists none: the account then controls itself alone. */
  ownerPermission: Values | null
  activePermissions: Values[]
}

function whole(raw: unknown): bigint {
  if (raw === undefined) return 0n
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 0) throw new Error('tron number')
  return BigInt(raw)
}

function permission(raw: unknown): Values {
  const record = object(raw)
  const threshold = whole(record?.threshold)
  // Tron keeps no permission without a threshold, and nothing could be compared with one.
  if (!record || !Array.isArray(record.keys) || threshold === 0n) throw new Error('tron permission')
  return {
    threshold,
    operations: typeof record.operations === 'string' ? record.operations.toLowerCase() : '',
    keys: record.keys.map((item: unknown) => {
      const address = tronAddress(object(item)?.address)
      if (address === null) throw new Error('tron key')
      return { address, weight: whole(object(item)?.weight) }
    }),
  }
}

/** A list the node leaves out when it is empty. */
function list(raw: unknown, name: string): unknown[] {
  if (raw !== undefined && !Array.isArray(raw)) throw new Error(name)
  return raw ?? []
}

function account(body: Body, address: string): Account {
  const exists = Object.keys(body).length > 0
  if (exists && tronAddress(body.address) !== address) throw new Error('tron account')
  const assets = body.assetV2 === undefined ? null : list(body.assetV2, 'tron assets')
  return {
    exists,
    isContract: body.type === 'Contract' || body.type === 2,
    balance: whole(body.balance),
    assets: assets === null && body.asset_optimized === true ? null : new Map((assets ?? []).map((item: unknown) => [String(object(item)?.key), whole(object(item)?.value)])),
    ownerPermission: body.owner_permission === undefined ? null : permission(body.owner_permission),
    activePermissions: list(body.active_permission, 'tron permission').map(permission),
  }
}

export function readAccount(env: AppEnv, address: string, signal?: AbortSignal): Promise<Answer<Account>> {
  return firstAnswer(env, signal, async (url) => account(await post(env, url, 'getaccount', { address, visible: true }, signal), address))
}

export interface Trigger {
  owner: string
  contract: string
  data: string
  callValue: bigint
  tokenValue: bigint
  tokenId: bigint
}

export interface Effects {
  movements: Movement[]
  approvals: TronApproval[]
  reasons: Reason[]
  /** An event or an internal transaction was in a form Custos does not read, or there were too many. */
  truncated: boolean
  /** Every transfer and approval the events report, also between others, as effectKey(). Some nodes leave events out. */
  seen: ReadonlySet<string>
  /** Whoever gets a token or TRX from anybody. An app can pass on what it takes. */
  receivers: ReadonlySet<string>
}

type Reading = Effects & { seen: Set<string>; receivers: Set<string> }

/** Names a transfer (from, to) or an approval (owner, spender), to find the event a call must cause. */
export const effectKey = (kind: 'transfer' | 'approval' | 'operator', token: string, a: string, b: string): string => [kind, token, a, b].join('|')

export type Simulation = { kind: 'ok'; effects: Effects } | { kind: 'reverted'; reason: string }

/** triggerconstantcontract runs the call on the node's current state and changes nothing. It needs no signature. */
export function simulateTrigger(env: AppEnv, trigger: Trigger, signal?: AbortSignal): Promise<Answer<Simulation>> {
  return firstAnswer(env, signal, async (url): Promise<Simulation> => {
    const body = await post(env, url, 'triggerconstantcontract', request(trigger), signal)
    const result = object(body.result)
    const message = nodeText(result?.message)
    if (result?.result !== true) {
      // The node looked at the call and refused it. Any other code is a problem of the node.
      if (result?.code === 'CONTRACT_VALIDATE_ERROR' || result?.code === 'CONTRACT_EXE_ERROR') return { kind: 'reverted', reason: sanitizeRevert(message) ?? 'refused by the node' }
      throw new Error('tron simulation')
    }
    const constant = Array.isArray(body.constant_result) ? body.constant_result : null
    const ret = object(body.transaction)?.ret
    const state = Array.isArray(ret) ? object(ret[0])?.ret : undefined
    if (state === 'FAILED' || message) {
      const data = typeof constant?.[0] === 'string' ? decodeRevertData(`0x${constant[0]}`) : null
      return { kind: 'reverted', reason: sanitizeRevert(data ?? message) ?? 'execution reverted' }
    }
    if (constant === null) throw new Error('tron simulation')
    return { kind: 'ok', effects: effectsOf(body, trigger.owner) }
  })
}

function request(trigger: Trigger): Body {
  return {
    owner_address: trigger.owner,
    contract_address: trigger.contract,
    data: trigger.data,
    ...(trigger.callValue > 0n ? { call_value: Number(trigger.callValue) } : {}),
    ...(trigger.tokenValue > 0n ? { call_token_value: Number(trigger.tokenValue), token_id: Number(trigger.tokenId) } : {}),
    visible: true,
  }
}

/** Untrusted text. Some nodes send it as hex. */
function nodeText(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw === '') return null
  const bytes = hexBytes(raw)
  return bytes ? new TextDecoder().decode(bytes) : raw
}

const bareHex = (raw: unknown): string => (typeof raw === 'string' ? raw.replace(/^0x/, '').toLowerCase() : '')
const party = (word: bigint) => addressFromEvm(toAddress(word)) as string
/** Nodes write the address of an event as T..., as 41..., or as the 20 bytes alone. */
const anyAddress = (raw: unknown) => tronAddress(raw) ?? addressFromEvm(bareHex(raw))

/**
 * Token events and TRX moved by the contracts, as far as they concern `owner`. The caller adds what the transaction itself sends.
 * Whatever cannot be read may concern the wallet too, so it sets `truncated`, which makes the check incomplete.
 */
function effectsOf(body: Body, owner: string): Effects {
  const out: Reading = { movements: [], approvals: [], reasons: [], truncated: false, seen: new Set(), receivers: new Set() }
  const all = (raw: unknown): unknown[] => {
    if (Array.isArray(raw)) {
      if (raw.length > MAX_EVENTS) out.truncated = true
      return raw.slice(0, MAX_EVENTS)
    }
    if (raw !== undefined && raw !== null) out.truncated = true
    return []
  }
  for (const log of all(body.logs)) if (!readEvent(object(log) ?? {}, owner, out)) out.truncated = true
  for (const call of all(body.internal_transactions)) if (!readInternal(object(call) ?? {}, owner, out)) out.truncated = true
  return out
}

/** One call between contracts. False when it cannot be read. */
function readInternal(call: Body, owner: string, out: Reading): boolean {
  if (call.rejected === true) return true
  const [from, to] = [anyAddress(call.caller_address), anyAddress(call.transferTo_address)]
  if (!from || !to || !Array.isArray(call.callValueInfo) || (call.rejected !== undefined && call.rejected !== false)) return false
  let clear = true
  for (const raw of call.callValueInfo) {
    const info = object(raw)
    // A call without value is written as {}: the node leaves out zeros.
    const { callValue = 0, tokenId = '', ...rest } = info ?? {}
    if (!info || typeof callValue !== 'number' || !Number.isInteger(callValue) || callValue < 0 || (typeof tokenId !== 'string' && typeof tokenId !== 'number') || Object.keys(rest).length > 0) {
      clear = false
      continue
    }
    if (callValue === 0 || from === to) continue
    out.receivers.add(to)
    if (from !== owner && to !== owner) continue
    out.movements.push({ asset: tokenId === '' ? 'TRX' : `trc10:${String(tokenId).slice(0, 20)}`, from, to, amount: BigInt(callValue) })
  }
  return clear
}

/** How many words each event Custos reads has at least, topics after the first and data together. */
const EVENT_WORDS: ReadonlyMap<string, number> = new Map([
  [TRANSFER, 3], [TRANSFER_SINGLE, 5], [TRANSFER_BATCH, 3], [APPROVAL, 3], [APPROVAL_FOR_ALL, 3], [PERMIT2_APPROVAL, 4], [PERMIT2_PERMIT, 4],
  [ADMIN_CHANGED, 2], [ROLE_GRANTED, 3], [DELEGATE_CHANGED, 3], [SET_AUTHORIZATION, 4], [OPERATOR_SET, 3], ...[...OWNERSHIP].map((topic) => [topic, 2] as const),
])

/** Everything java-tron puts in a log. */
const LOG_FIELDS = new Set(['address', 'topics', 'data'])

/**
 * One event log. False when it cannot be read, or not in full: a field Custos does not know can hold the topics or the amount.
 * A log without topics is valid, and none of the events Custos knows.
 */
function readEvent(log: Body, owner: string, out: Reading): boolean {
  const token = anyAddress(log.address)
  const topics = Array.isArray(log.topics) ? log.topics.map(bareHex) : []
  const data = bareHex(log.data)
  if (!token || (!Array.isArray(log.topics) && log.topics !== undefined && log.topics !== null)) return false
  if (topics.some((topic) => !/^[0-9a-f]{64}$/.test(topic)) || hexBytes(data) === null || (typeof log.data !== 'string' && log.data !== undefined && log.data !== null)) return false
  const clear = Object.keys(log).every((name) => LOG_FIELDS.has(name))
  const kind = topics[0]
  if (!kind) return clear
  // Old tokens do not index the parties, so they are read from the data.
  const words = [...topics.slice(1).map((topic) => BigInt(`0x${topic}`)), ...decodeWords(data)]
  if (words.length < (EVENT_WORDS.get(kind) ?? 0)) return false
  const at = (index: number) => party(words[index]!)
  const move = (from: number, to: number, amount: bigint, nft: boolean) => {
    out.seen.add(effectKey('transfer', token, at(from), at(to)))
    out.receivers.add(at(to))
    if (at(from) === owner || at(to) === owner) out.movements.push({ asset: token, from: at(from), to: at(to), amount, ...(nft ? { nft } : {}) })
  }
  const allow = (asset: string, spender: number, amount: bigint | null) => {
    out.seen.add(effectKey(amount === null ? 'operator' : 'approval', asset, at(0), at(spender)))
    // Nobody can use a right of the zero address. NFTs report one when an earlier approval ends.
    if (at(0) === owner && at(spender) !== BLACK_HOLE) out.approvals.push({ token: asset, owner, spender: at(spender), amount, operator: amount === null })
  }
  /** A right of the wallet that goes to somebody else. */
  const giveAway = (to: number, say: (target: string, to: string) => Reason) => {
    if (at(to) === owner) return
    const reason = say(evmHex(token), toAddress(words[to]!))
    out.reasons.push({ ...reason, message: tronText(reason.message) })
  }
  if (kind === TRANSFER) move(0, 1, topics.length === 4 ? 1n : words[2]!, topics.length === 4)
  else if (kind === TRANSFER_SINGLE) move(1, 2, words[4]!, true)
  else if (kind === TRANSFER_BATCH) move(1, 2, 1n, true)
  else if (kind === APPROVAL) allow(token, 1, topics.length === 4 ? 1n : words[2]!)
  else if (kind === APPROVAL_FOR_ALL && words[2] !== 0n) allow(token, 1, null)
  else if (kind === PERMIT2_APPROVAL || kind === PERMIT2_PERMIT) allow(at(1), 2, words[3]!)
  else if ((OWNERSHIP.has(kind) || kind === ADMIN_CHANGED) && at(0) === owner) giveAway(1, ownershipTransfer)
  else if (kind === ROLE_GRANTED && at(2) === owner) giveAway(1, (target, to) => roleGranted(target, words[0]!, to))
  else if (kind === DELEGATE_CHANGED && at(0) === owner && at(2) !== BLACK_HOLE) giveAway(2, voteDelegation)
  else if (kind === SET_AUTHORIZATION && at(1) === owner && words[3] !== 0n) giveAway(2, operatorAuthorized)
  else if (kind === OPERATOR_SET && at(0) === owner && words[2] !== 0n) giveAway(1, operatorAuthorized)
  return clear
}

/** One view call on a node already verified as mainnet. Null when it cannot be read. */
async function view(env: AppEnv, url: string, owner: string, contract: string, data: string, signal?: AbortSignal): Promise<bigint | null> {
  try {
    const body = await post(env, url, 'triggerconstantcontract', { owner_address: owner, contract_address: contract, data, visible: true }, signal)
    const ret = object(body.transaction)?.ret
    if (object(body.result)?.result !== true || (Array.isArray(ret) && object(ret[0])?.ret === 'FAILED') || !Array.isArray(body.constant_result)) return null
    const word = bareHex(body.constant_result[0])
    return /^[0-9a-f]{64}/.test(word) ? dataWord(word) : null
  } catch {
    return null
  }
}

export function readBalance(env: AppEnv, url: string, token: string, owner: string, signal?: AbortSignal): Promise<bigint | null> {
  return view(env, url, owner, token, `70a08231${padAddress(evmHex(owner))}`, signal)
}

/** Decimals of a token, or null. */
export async function readDecimals(env: AppEnv, url: string, token: string, owner: string, signal?: AbortSignal): Promise<bigint | null> {
  const decimals = await view(env, url, owner, token, '313ce567', signal)
  return decimals !== null && decimals <= 36n ? decimals : null
}

/** The supply of a token that has decimals(). NFTs share approve(), and their token ids must not be compared with a supply. */
export async function readSupply(env: AppEnv, url: string, token: string, owner: string, signal?: AbortSignal): Promise<bigint | null> {
  const [decimals, supply] = await Promise.all([readDecimals(env, url, token, owner, signal), view(env, url, owner, token, '18160ddd', signal)])
  return decimals !== null && supply !== null && supply > 0n ? supply : null
}

/** Whether the spender may still take tokens, as the token itself says. Null when it cannot be read. */
export function readAllowance(env: AppEnv, url: string, token: string, owner: string, spender: string, signal?: AbortSignal): Promise<bigint | null> {
  return view(env, url, owner, token, `dd62ed3e${padAddress(evmHex(owner))}${padAddress(evmHex(spender))}`, signal)
}

export interface BlockRef {
  /** Bytes 6 and 7 of the block number. */
  bytes: string
  /** Bytes 8 to 15 of the block id. */
  hash: string
  timestamp: number
}

/** The newest block, which a transaction refers to so that it is only valid on this chain and for a short time. */
export function readBlockRef(env: AppEnv, signal?: AbortSignal): Promise<Answer<BlockRef>> {
  return firstAnswer(env, signal, async (url) => {
    const block = await post(env, url, 'getnowblock', {}, signal)
    const header = object(object(block.block_header)?.raw_data)
    if (typeof block.blockID !== 'string' || !/^[0-9a-f]{64}$/.test(block.blockID) || typeof header?.timestamp !== 'number') throw new Error('tron block')
    return { bytes: block.blockID.slice(12, 16), hash: block.blockID.slice(16, 32), timestamp: header.timestamp }
  })
}

/** Lists the approvals of a wallet. Fixed host, no key. */
export const TRONSCAN = 'https://apilist.tronscanapi.com'
export const TRONGRID = 'https://api.trongrid.io'
const MAX_LIST_ANSWER = 3_000_000
/** Entries of one page, the most each service gives. */
const SCAN_PAGE = 50
const GRID_PAGE = 200

export interface ApprovalPair {
  token: string
  spender: string
  /** Chosen by whoever made the token. */
  symbol: string | null
}

/**
 * Tokens and spenders the wallet has approved, from TronScan. When that does not answer, from the last 200 transactions the
 * wallet sent, on TronGrid. Both only name candidates: the caller asks each token for the allowance itself.
 */
export async function readApprovalPairs(env: AppEnv, owner: string, signal?: AbortSignal): Promise<{ from: 'tronscan' | 'trongrid'; pairs: ApprovalPair[]; isWhole: boolean } | null> {
  const get = async (url: string): Promise<Body> => {
    const timeout = AbortSignal.timeout(CALL_MS * 2)
    const response = await fetch(url, { headers: headersFor(env, url), redirect: 'manual', signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
    if (!response.ok) throw new Error(`tron http ${response.status}`)
    const body = object(await cappedJson(response, MAX_LIST_ANSWER))
    if (!body || !Array.isArray(body.data)) throw new Error('tron list')
    return body
  }
  const pairs = new Map<string, ApprovalPair>()
  const put = (token: string | null, spender: string | null, symbol: string | null) => {
    if (token && spender && spender !== BLACK_HOLE) pairs.set(`${token}|${spender}`, { token, spender, symbol })
  }
  try {
    const body = await get(`${TRONSCAN}/api/account/approve/list?address=${owner}&start=0&limit=${SCAN_PAGE}&type=token`)
    for (const raw of body.data as unknown[]) {
      const row = object(raw)
      const symbol = object(row?.tokenInfo)?.tokenAbbr
      put(tronAddress(row?.contract_address), tronAddress(row?.to_address), typeof symbol === 'string' ? symbol : null)
    }
    return { from: 'tronscan', pairs: [...pairs.values()], isWhole: typeof body.total === 'number' && body.total <= (body.data as unknown[]).length }
  } catch {
    if (signal?.aborted) return null
  }
  try {
    const body = await get(`${TRONGRID}/v1/accounts/${owner}/transactions?only_from=true&only_confirmed=true&search_internal=false&limit=${GRID_PAGE}`)
    for (const raw of body.data as unknown[]) {
      const contracts = object(object(raw)?.raw_data)?.contract
      const value = object(object(object(Array.isArray(contracts) ? contracts[0] : null)?.parameter)?.value)
      const [token, data] = [tronAddress(value?.contract_address), bareHex(value?.data)]
      if (!token || !/^(?:[0-9a-f]{2})+$/.test(data)) continue
      for (const approval of readCall(owner, token, data).approvals) if (!approval.operator) put(token, approval.spender, null)
    }
    return { from: 'trongrid', pairs: [...pairs.values()], isWhole: false }
  } catch {
    return null
  }
}
