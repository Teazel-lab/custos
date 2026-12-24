import { dataWord, decodeRevertData, decodeWords, padAddress, toAddress } from '../abi'
import { ownershipTransfer } from '../messages'
import { sanitizeRevert } from '../rpc'
import type { AppEnv, Reason } from '../types'
import { addressFromEvm, evmHex, hexBytes, tronAddress } from './address'
import { tronText, type Movement, type TronApproval } from './call'
import type { Values } from './tx'

/** Public mainnet full nodes, in order. Both serve the HTTP API of java-tron. */
export const TRON_PUBLIC_RPCS: readonly string[] = ['https://api.trongrid.io', 'https://tron-rpc.publicnode.com']
/** The chain id of Tron mainnet is the last four bytes of its genesis block id. Nile ends in cd8690dc, Shasta in 94a9059e. */
export const TRON_MAINNET_SUFFIX = '2b6653dc'

const PATHS = new Set(['getblockbynum', 'getaccount', 'triggerconstantcontract'])
const CALL_MS = 4_000
const MAX_EVENTS = 500
const TRANSFER = 'ddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL = '8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const APPROVAL_FOR_ALL = '17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const TRANSFER_SINGLE = 'c3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'
const TRANSFER_BATCH = '4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'
const PERMIT2_APPROVAL = 'da9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'
const OWNERSHIP = new Set(['8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0', '38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700'])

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
  if (!record || !Array.isArray(record.keys)) throw new Error('tron permission')
  return {
    threshold: whole(record.threshold),
    operations: typeof record.operations === 'string' ? record.operations.toLowerCase() : '',
    keys: record.keys.map((item: unknown) => {
      const address = tronAddress(object(item)?.address)
      if (address === null) throw new Error('tron key')
      return { address, weight: whole(object(item)?.weight) }
    }),
  }
}

function account(body: Body, address: string): Account {
  const exists = Object.keys(body).length > 0
  if (exists && tronAddress(body.address) !== address) throw new Error('tron account')
  const list = Array.isArray(body.assetV2) ? body.assetV2 : null
  return {
    exists,
    isContract: body.type === 'Contract' || body.type === 2,
    balance: whole(body.balance),
    assets: list === null && body.asset_optimized === true ? null : new Map((list ?? []).map((item: unknown) => [String(object(item)?.key), whole(object(item)?.value)])),
    ownerPermission: body.owner_permission === undefined ? null : permission(body.owner_permission),
    activePermissions: Array.isArray(body.active_permission) ? body.active_permission.map(permission) : [],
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
  /** An event was in a form Custos does not read, or there were too many. */
  truncated: boolean
  /** The node returned events. Some nodes leave them out. */
  hasEvents: boolean
}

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

/** Token events and TRX moved by the contracts, as far as they concern `owner`. The caller adds what the transaction itself sends. */
function effectsOf(body: Body, owner: string): Effects {
  const out: Effects = { movements: [], approvals: [], reasons: [], truncated: false, hasEvents: Array.isArray(body.logs) && body.logs.length > 0 }
  const logs = Array.isArray(body.logs) ? body.logs : []
  const inner = Array.isArray(body.internal_transactions) ? body.internal_transactions : []
  if (logs.length > MAX_EVENTS || inner.length > MAX_EVENTS) out.truncated = true
  for (const log of logs.slice(0, MAX_EVENTS)) readEvent(object(log) ?? {}, owner, out)
  for (const raw of inner.slice(0, MAX_EVENTS)) {
    const call = object(raw)
    const [from, to] = [anyAddress(call?.caller_address), anyAddress(call?.transferTo_address)]
    if (!call || call.rejected === true || !from || !to || !Array.isArray(call.callValueInfo)) continue
    if ((from !== owner && to !== owner) || from === to) continue
    for (const info of call.callValueInfo) {
      const { callValue, tokenId } = object(info) ?? {}
      if (typeof callValue !== 'number' || !Number.isInteger(callValue) || callValue <= 0) continue
      out.movements.push({ asset: tokenId === undefined || tokenId === '' ? 'TRX' : `trc10:${String(tokenId).slice(0, 20)}`, from, to, amount: BigInt(callValue) })
    }
  }
  return out
}

function readEvent(log: Body, owner: string, out: Effects): void {
  const token = anyAddress(log.address)
  const topics = Array.isArray(log.topics) ? log.topics.map(bareHex) : []
  const kind = topics[0]
  if (!token || !kind || topics.some((topic) => !/^[0-9a-f]{64}$/.test(topic))) return
  const data = bareHex(log.data)
  if (!/^[0-9a-f]*$/.test(data)) return
  // Old tokens do not index the parties, so they are read from the data.
  const words = [...topics.slice(1).map((topic) => BigInt(`0x${topic}`)), ...decodeWords(data)]
  const mine = (index: number) => words[index] !== undefined && party(words[index]) === owner
  const move = (from: number, to: number, amount: bigint, nft: boolean) => {
    if (mine(from) || mine(to)) out.movements.push({ asset: token, from: party(words[from]!), to: party(words[to]!), amount, ...(nft ? { nft } : {}) })
  }
  if (kind === TRANSFER && words.length >= 3) move(0, 1, topics.length === 4 ? 1n : words[2]!, topics.length === 4)
  else if (kind === TRANSFER_SINGLE && words.length >= 5) move(1, 2, words[4]!, true)
  else if (kind === TRANSFER_BATCH && words.length >= 3) move(1, 2, 1n, true)
  else if (kind === APPROVAL && words.length >= 3 && mine(0)) {
    out.approvals.push({ token, owner, spender: party(words[1]!), amount: topics.length === 4 ? 1n : words[2]!, operator: false })
  } else if (kind === APPROVAL_FOR_ALL && words.length >= 3 && mine(0)) {
    if (words[2] !== 0n) out.approvals.push({ token, owner, spender: party(words[1]!), amount: null, operator: true })
  } else if (kind === PERMIT2_APPROVAL && words.length >= 4 && mine(0)) {
    out.approvals.push({ token: party(words[1]!), owner, spender: party(words[2]!), amount: words[3]!, operator: false })
  } else if (OWNERSHIP.has(kind) && words.length >= 2 && mine(0) && !mine(1)) {
    const reason = ownershipTransfer(evmHex(token), toAddress(words[1]!))
    out.reasons.push({ ...reason, message: tronText(reason.message) })
  }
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
