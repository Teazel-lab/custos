import { addressAt, dataWord, decodeRevertData, decodeWords, isAddress, isUnlimitedAmount, selectorOf, strip0x, topicAddress, wordAt } from './abi'
import { ARC_USDC, ARC_USDC_SYSTEM, nativeSymbol } from './chains'
import { isDecodedCall, type DecodedCall } from './calldata'
import {
  APPROVAL,
  APPROVAL_FOR_ALL,
  NESTED_REVERT,
  REVERTED,
  TRACE_UNAVAILABLE,
  operatorAuthorized,
  ownershipTransfer,
  roleGranted,
  UNKNOWN_CALLDATA,
  UNKNOWN_CALLDATA_SELF,
  UNKNOWN_CALLDATA_SIMULATED,
  SELF_CALL_NO_CODE,
  unlimitedApproval,
  VALUE_UNSIMULATED,
  approvalToEoa,
  eoaDelegated,
  providerReason,
  valueToContract,
  valueToEoa,
  voteDelegation,
} from './messages'
import { codeKind, getCode, plainRpc, probe, rpc, rpcMatchesChain, sanitizeRevert, traceRpc, txCall, type CodeKind } from './rpc'
import { isPermit2, knownSpender } from './spenders'
import { withTimeout } from './time'
import type { AppEnv, Approval, AssetChange, Reason, Simulation, Tx } from './types'

const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const APPROVAL_FOR_ALL_TOPIC = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
/** ERC-1155 TransferSingle(address operator, address from, address to, uint256 id, uint256 value). */
const TRANSFER_SINGLE_TOPIC = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'
/** ERC-1155 TransferBatch(address operator, address from, address to, uint256[] ids, uint256[] values). */
const TRANSFER_BATCH_TOPIC = '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'
/** ERC-6909 Transfer(address caller, address sender, address receiver, uint256 id, uint256 amount). The caller is not indexed. */
const TRANSFER_6909_TOPIC = '0x1b3d7edb2e9c0b0e7c525b20aaaef0f5940d2ed71663c7d39266ecafac728859'
/** Permit2 Approval(address owner, address token, address spender, uint160 amount, uint48 expiration). */
const PERMIT2_APPROVAL_TOPIC = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'
/** Permit2 Permit(address owner, address token, address spender, uint160 amount, uint48 expiration, uint48 nonce). */
const PERMIT2_PERMIT_TOPIC = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'
/** OwnershipTransferred and OwnershipTransferStarted(address previousOwner, address newOwner). */
const OWNERSHIP_TOPICS = new Set([
  '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0',
  '0x38d16b8cac22d99fc7c124b9cd0de2d3fa1faef420bfe791d8c362d765e22700',
])
/** ERC-1967 AdminChanged(address previousAdmin, address newAdmin). Neither argument is indexed. */
const ADMIN_CHANGED_TOPIC = '0x7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f'
/** RoleGranted(bytes32 role, address account, address sender). */
const ROLE_GRANTED_TOPIC = '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d'
/** ERC-20 Votes DelegateChanged(address delegator, address fromDelegate, address toDelegate). */
const DELEGATE_CHANGED_TOPIC = '0x3134e8a2e6d97e929a7e54011ea5485d7d196dd5f0ba4d4ef95803e8e3fc257f'
/** Morpho SetAuthorization(address caller, address authorizer, address authorized, bool newIsAuthorized). */
const SET_AUTHORIZATION_TOPIC = '0xd5e969f01efe921d3f766bdebad25f0a05e3f237311f56482bf132d0326309c0'
/** ERC-6909 OperatorSet(address owner, address spender, bool approved). */
const OPERATOR_SET_TOPIC = '0xceb576d9f15e4e200fdb5096d64d5dfd667e16def20c1eefd14256d8e3faa267'
/** Address geth uses for synthetic native-transfer logs when traceTransfers is set. */
const NATIVE_LOG = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const ZERO = '0x' + '0'.repeat(40)
const LOOKUP_CAP = 8

interface TraceLog {
  address?: string
  topics?: string[]
  data?: string
}

interface TraceFrame {
  type?: string
  from?: string
  to?: string
  value?: string
  error?: string
  revertReason?: string
  logs?: TraceLog[]
  calls?: TraceFrame[]
}

export interface SimulationResult {
  simulation: Simulation
  reasons: Reason[]
  tokens: string[]
  spenders: string[]
  /** The call was not recognised and the simulation did not explain it. A coverage gap. */
  undecoded?: boolean
  /** `assetChanges` lists movements that did not happen that way, so they must not be added up. */
  inexact?: boolean
  /** Rows of `assetChanges` that stand for more than one kind of item, so a price of the contract says nothing about them. */
  mixed?: ReadonlySet<AssetChange>
  /** Native coin that leaves the wallet, in wei, also what a smart account sends on its own. Nothing that comes back is taken off. */
  sent?: bigint
}

export function callModeReasons(tx: Tx): Reason[] {
  const reasons: Reason[] = [{ code: 'trace_unavailable', severity: 'warn', message: TRACE_UNAVAILABLE }]
  if (tx.value > 0n) {
    reasons.push({ code: 'value_unsimulated', severity: 'warn', message: VALUE_UNSIMULATED })
  }
  if (!isDecodedCall(tx)) {
    reasons.push({ code: 'unknown_calldata', severity: 'warn', message: toSelf(tx) ? UNKNOWN_CALLDATA_SELF : UNKNOWN_CALLDATA })
  }
  return reasons
}

export async function simulate(
  env: AppEnv,
  tx: Tx,
  decoded: DecodedCall,
  parent?: AbortSignal,
): Promise<SimulationResult> {
  const extra: Reason[] = []
  const traceUrl = traceRpc(env, tx.chainId)
  if (traceUrl) {
    const traceOk = await rpcMatchesChain(env, tx.chainId, traceUrl, parent)
    if (!traceOk) {
      extra.push(providerReason('Trace RPC'))
    } else {
      try {
        const traced = await withTimeout((signal) => traceSimulation(env, traceUrl, tx, signal), 6_000, 'trace', parent)
        traced.simulation.approvals = mergeApprovals(traced.simulation.approvals, decoded.approvals)
        traced.reasons.unshift(...extra)
        return traced
      } catch (err) {
        if (parent?.aborted) throw err
      }
    }
  }

  const plain = plainRpc(env, tx.chainId)
  const plainOk = await rpcMatchesChain(env, tx.chainId, plain, parent)
  if (!plainOk) {
    return {
      simulation: emptySimulation('call', decoded.approvals, null),
      reasons: [...extra, providerReason('RPC'), ...callModeReasons(tx)],
      tokens: [],
      spenders: [],
      undecoded: !isDecodedCall(tx) || sendsSelfData(tx),
    }
  }

  try {
    const simulated = await withTimeout((signal) => ethSimulate(env, tx, signal), 6_000, 'simulate', parent)
    simulated.simulation.approvals = mergeApprovals(simulated.simulation.approvals, decoded.approvals)
    simulated.reasons.unshift(...extra)
    return simulated
  } catch (err) {
    if (parent?.aborted) throw err
    const result = await callFallback(env, tx, decoded, parent)
    result.reasons.unshift(...extra)
    return result
  }
}

async function callFallback(
  env: AppEnv,
  tx: Tx,
  decoded: DecodedCall,
  parent?: AbortSignal,
): Promise<SimulationResult> {
  const limits = callModeReasons(tx)
  try {
    const result = await withTimeout((signal) => callSimulation(env, tx, decoded, signal), 4_000, 'call', parent)
    result.reasons.unshift(...limits)
    result.undecoded = !isDecodedCall(tx)
    if (!result.undecoded && (await selfCallWithoutCode(env, tx, parent))) {
      result.undecoded = true
      result.reasons.push(selfCallReason())
    }
    return result
  } catch {
    return {
      simulation: emptySimulation('call', decoded.approvals, 'simulation unavailable'),
      reasons: [...limits, providerReason('Simulation')],
      tokens: [],
      spenders: [],
      undecoded: !isDecodedCall(tx) || sendsSelfData(tx),
    }
  }
}

async function callSimulation(
  env: AppEnv,
  tx: Tx,
  decoded: DecodedCall,
  signal: AbortSignal,
): Promise<SimulationResult> {
  const url = plainRpc(env, tx.chainId)
  const call = txCall(tx)
  const [executed, estimated] = await Promise.all([
    probe(url, 'eth_call', [call, 'latest'], signal),
    probe(url, 'eth_estimateGas', [call, 'latest'], signal),
  ])
  if (executed.failed && estimated.failed) throw new Error('simulation unavailable')
  const reverted = executed.reverted || estimated.reverted
  const revertReason = sanitizeRevert(executed.reason ?? estimated.reason)
  const reasons: Reason[] = []
  if (reverted) reasons.push(revertedReason())
  return {
    simulation: {
      mode: 'call',
      success: !reverted,
      revertReason: reverted ? revertReason : null,
      assetChanges: [],
      approvals: decoded.approvals,
    },
    reasons,
    tokens: [],
    spenders: [],
  }
}

async function traceSimulation(
  env: AppEnv,
  traceUrl: string,
  tx: Tx,
  signal: AbortSignal,
): Promise<SimulationResult> {
  const result = await rpc(
    traceUrl,
    'debug_traceCall',
    [txCall(tx), 'latest', { tracer: 'callTracer', tracerConfig: { withLog: true } }],
    signal,
  )
  if (!result || typeof result !== 'object') throw new Error('empty trace')
  return resultFromAcc(env, tx, walk(result as TraceFrame, tx.from.toLowerCase(), nativeSymbol(tx.chainId)), 'trace', signal)
}

interface SimCall {
  status?: string | number
  returnData?: string
  logs?: TraceLog[]
  error?: { message?: string; data?: unknown }
}

async function ethSimulate(env: AppEnv, tx: Tx, signal: AbortSignal): Promise<SimulationResult> {
  const result = await rpc(
    plainRpc(env, tx.chainId),
    'eth_simulateV1',
    [
      {
        blockStateCalls: [{ calls: [txCall(tx)] }],
        traceTransfers: true,
        validation: false,
      },
      'latest',
    ],
    signal,
  )
  if (!Array.isArray(result)) throw new Error('empty simulate')
  const calls = result.flatMap((block) => {
    if (!block || typeof block !== 'object') return []
    const list = (block as { calls?: SimCall[] }).calls
    return Array.isArray(list) ? list : []
  })
  if (calls.length === 0) throw new Error('empty simulate')
  const acc = emptyAcc()
  const user = tx.from.toLowerCase()
  for (const call of calls) {
    if (call.error || statusReverted(call.status)) {
      acc.reverted = true
      if (!acc.revertReason) acc.revertReason = reasonFromSimCall(call)
    }
    for (const log of call.logs ?? []) readLog(log, acc, user, nativeSymbol(tx.chainId))
  }
  return resultFromAcc(env, tx, acc, 'simulate', signal)
}

function statusReverted(status: string | number | undefined): boolean {
  if (typeof status === 'number') return status === 0
  if (typeof status !== 'string' || status.length === 0) return false
  try {
    return BigInt(status) === 0n
  } catch {
    return false
  }
}

function reasonFromSimCall(call: SimCall): string {
  const decoded = decodeRevertData(call.error?.data) ?? decodeRevertData(call.returnData)
  if (decoded) return decoded
  const message = call.error?.message?.replace(/^execution reverted:?\s*/i, '').trim()
  return message || 'execution reverted'
}

async function resultFromAcc(
  env: AppEnv,
  tx: Tx,
  acc: Acc,
  mode: 'trace' | 'simulate',
  signal: AbortSignal,
): Promise<SimulationResult> {
  const reasons: Reason[] = []
  if (acc.reverted) reasons.push(revertedReason())
  else if (acc.nested) reasons.push({ code: 'nested_revert', severity: 'warn', message: NESTED_REVERT })
  await flagCounterparties(env, tx, acc, reasons, signal)
  reasons.push(...acc.controls)
  const undecoded = await unexplained(env, tx, acc, reasons, signal)
  const unrun = !undecoded && (await selfCallWithoutCode(env, tx, signal))
  if (undecoded) reasons.push({ code: 'unknown_calldata', severity: 'warn', message: toSelf(tx) ? UNKNOWN_CALLDATA_SELF : UNKNOWN_CALLDATA_SIMULATED })
  else if (unrun) reasons.push(selfCallReason())
  return {
    simulation: {
      mode,
      success: !acc.reverted,
      revertReason: acc.reverted ? sanitizeRevert(acc.revertReason) : null,
      assetChanges: acc.assets,
      approvals: acc.approvals,
    },
    reasons,
    // Sent and approved tokens first, so a received one never pushes them past the token cap.
    tokens: [...new Set([...acc.tokens, ...acc.received])],
    spenders: [...acc.spenders],
    undecoded: undecoded || unrun,
    ...(acc.inexact ? { inexact: true } : {}),
    mixed: acc.mixed,
    sent: tx.chainId === 5042 ? arcSent(tx, acc) : acc.sent,
  }
}

/** The ERC-20 side of Arc's USDC counts in 6 decimals, and the coin itself in 18. */
const ARC_SCALE = 10n ** 12n

/**
 * On Arc the native coin is USDC, which also leaves through its ERC-20 address. The system event repeats both kinds of payment, so
 * it is compared with their sum and not added to it. A node that leaves one of the three out never makes the amount smaller.
 */
function arcSent({ from }: Tx, { sent, assets }: Acc): bigint {
  const user = from.toLowerCase()
  const out = (asset: string) => assets.reduce((sum, move) => (move.asset === asset && move.from === user && move.to !== user ? sum + BigInt(move.amount) : sum), 0n)
  const [paid, logged] = [sent + out(ARC_USDC) * ARC_SCALE, out(ARC_USDC_SYSTEM)]
  return paid > logged ? paid : logged
}

/** What a call to the ERC-20 address of Arc's USDC says leaves the wallet, in wei of the native coin. Zero for any other call. */
export function arcStated(tx: Tx): bigint {
  if (tx.chainId !== 5042 || tx.to.toLowerCase() !== ARC_USDC) return 0n
  const [from, selector] = [tx.from.toLowerCase(), selectorOf(tx.data)]
  const at = selector === 'a9059cbb' ? 0 : selector === '23b872dd' && addressAt(tx.data, 0) === from ? 1 : null
  return at === null || addressAt(tx.data, at) === from ? 0n : (wordAt(tx.data, at + 1) ?? 0n) * ARC_SCALE
}

/**
 * A call Custos does not recognise. Handing over a contract, a vault position or a smart account often shows nothing at
 * all, so what the simulation does show never explains such a call: any contract in a batch can emit an event about the
 * sender, or send them one wei. Another warning does not explain it either.
 * Two exceptions: data sent to a plain wallet runs no code, and a well-known router can only spend what the sender gave
 * it, so a call to one that already has a warning of its own (a swap) is not a gap. Permit2 is no router.
 * Neither holds for a call to the sender's own address: that is a smart account batch, and an account without code yet may
 * get it from an EIP-7702 authorization the caller left out. A call that reverted showed nothing, so nothing explains it.
 */
async function unexplained(env: AppEnv, tx: Tx, acc: Acc, reasons: Reason[], signal: AbortSignal): Promise<boolean> {
  if (isDecodedCall(tx)) return false
  if (toSelf(tx)) return true
  const router = knownSpender(tx.chainId, tx.to) !== null && !isPermit2(tx.to)
  if (router && !acc.reverted && reasons.some((reason) => reason.severity !== 'info')) return false
  return codeKind(await getCode(env, tx.chainId, tx.to, signal)) !== 'eoa'
}

/**
 * A selector Custos knows, sent to the sender's own address, says nothing when no code is seen there: it names a function of
 * a token or another contract, and a wallet is neither. Only an authorization the caller left out would make it run.
 */
async function selfCallWithoutCode(env: AppEnv, tx: Tx, signal?: AbortSignal): Promise<boolean> {
  if (!sendsSelfData(tx)) return false
  const kind = codeKind(await getCode(env, tx.chainId, tx.to, signal))
  return kind !== 'contract' && kind !== 'delegated'
}

function sendsSelfData(tx: Tx): boolean {
  return toSelf(tx) && strip0x(tx.data).length > 0
}

function selfCallReason(): Reason {
  return { code: 'unknown_calldata', severity: 'warn', message: SELF_CALL_NO_CODE }
}

function toSelf(tx: Tx): boolean {
  return tx.to.toLowerCase() === tx.from.toLowerCase()
}

function revertedReason(): Reason {
  return { code: 'reverted', severity: 'warn', message: REVERTED }
}

interface Acc {
  reverted: boolean
  nested: boolean
  revertReason: string | null
  assets: AssetChange[]
  approvals: Approval[]
  tokens: Set<string>
  /** ERC-20 tokens that arrive in the sender's wallet. */
  received: Set<string>
  spenders: Set<string>
  /** Rights over a contract or account that the sender gives away, from events. */
  controls: Reason[]
  /** A part of the trace was rolled back, or repeats the value of the call around it (a delegatecall). */
  inexact: boolean
  mixed: Set<AssetChange>
  sent: bigint
}

function emptyAcc(): Acc {
  return {
    reverted: false,
    nested: false,
    revertReason: null,
    assets: [],
    approvals: [],
    tokens: new Set(),
    received: new Set(),
    spenders: new Set(),
    controls: [],
    inexact: false,
    mixed: new Set(),
    sent: 0n,
  }
}

function walk(frame: TraceFrame, user: string, native: string): Acc {
  const acc = emptyAcc()
  visit(frame, acc, true, user, native, false)
  return acc
}

function visit(frame: TraceFrame, acc: Acc, top: boolean, user: string, native: string, undone: boolean): void {
  if (frame.error || frame.revertReason) {
    undone = true
    if (top) {
      acc.reverted = true
      if (!acc.revertReason) acc.revertReason = frame.revertReason || frame.error || 'execution reverted'
    } else {
      acc.nested = true
      acc.inexact = true
    }
  }
  if (frame.from && frame.to && frame.value) {
    try {
      const amount = BigInt(frame.value)
      if (amount > 0n) {
        const isBorrowed = frame.type === 'DELEGATECALL' || frame.type === 'CALLCODE'
        if (isBorrowed) acc.inexact ||= frame.from.toLowerCase() === user
        // A borrowed call only repeats the value of the one around it, and a failed one gave it back.
        else if (!undone && frame.from.toLowerCase() === user && frame.to.toLowerCase() !== user) acc.sent += amount
        acc.assets.push({
          asset: native,
          from: frame.from.toLowerCase(),
          to: frame.to.toLowerCase(),
          amount: amount.toString(),
        })
      }
    } catch {
      // Ignore a trace value that is not a hex quantity.
    }
  }
  for (const log of frame.logs ?? []) readLog(log, acc, user, native)
  for (const call of frame.calls ?? []) visit(call, acc, false, user, native, undone)
}

/** Adds what an event says about the sender. An unknown or malformed event adds nothing. */
function readLog(log: TraceLog, acc: Acc, user: string, nativeName: string): void {
  const topics = (log.topics ?? []).map((topic) => topic.toLowerCase())
  const token = log.address?.toLowerCase() ?? ''
  const kind = topics[0]
  if (!isAddress(token) || kind === undefined) return
  const party = (index: number) => topicAddress(topics[index] ?? '0x0')
  /** A right of the sender's that goes to someone else. */
  const giveAway = (to: string, reason: Reason) => {
    acc.controls.push(reason)
    if (isAddress(to) && to !== ZERO) acc.spenders.add(to)
  }

  if (kind === ADMIN_CHANGED_TOPIC) {
    const [before, after] = decodeWords(log.data ?? '')
    if (before === undefined || after === undefined) return
    const admin = topicAddress('0x' + after.toString(16))
    if (topicAddress('0x' + before.toString(16)) === user && admin !== user) giveAway(admin, ownershipTransfer(token, admin))
    return
  }
  if (topics.length < 3) return

  if (kind === TRANSFER) {
    const amount = topics.length >= 4 ? 1n : dataWord(log.data)
    if (amount === null) return
    const from = party(1)
    const to = party(2)
    const native = token === NATIVE_LOG
    acc.assets.push({
      asset: native ? nativeName : token,
      from,
      to,
      amount: amount.toString(),
    })
    if (native && from === user && to !== user) acc.sent += amount
    if (!native && from === user) acc.tokens.add(token)
    // A bought or claimed token can be a honeypot whatever route it came through, so it is checked too. NFTs are not.
    else if (!native && to === user && topics.length < 4 && amount > 0n) acc.received.add(token)
    if (from === user && to !== user && isAddress(to)) acc.spenders.add(to)
    return
  }
  if (kind === TRANSFER_SINGLE_TOPIC) {
    const amount = decodeWords(log.data ?? '')[1]
    if (topics.length < 4 || amount === undefined) return
    const from = party(2)
    const to = party(3)
    acc.assets.push({ asset: token, from, to, amount: amount.toString() })
    if (from === user && to !== user) {
      acc.tokens.add(token)
      acc.spenders.add(to)
    }
    return
  }
  if (kind === TRANSFER_BATCH_TOPIC || kind === TRANSFER_6909_TOPIC) {
    if (topics.length < 4) return
    const isBatch = kind === TRANSFER_BATCH_TOPIC
    const [from, to] = isBatch ? [party(2), party(3)] : [party(1), party(2)]
    // Who gets something counts even when the amounts do not parse.
    const amount = isBatch ? batchTotal(log.data ?? '') : decodeWords(log.data ?? '')[1]
    const change: AssetChange = { asset: token, from, to, amount: (amount ?? 1n).toString() }
    acc.assets.push(change)
    acc.mixed.add(change)
    if (from === user && to !== user) {
      acc.tokens.add(token)
      acc.spenders.add(to)
    }
    return
  }
  if (kind === APPROVAL_TOPIC) {
    const owner = party(1)
    const spender = party(2)
    // ERC-721 indexes the token id and has no data. It approves one NFT, and the zero address clears that.
    const nft = topics.length >= 4
    const amount = nft ? null : dataWord(log.data)
    if (nft ? spender === ZERO : amount === null || amount === 0n) return
    pushApproval(acc, user, { token, owner, spender, amount: amount === null ? null : amount.toString(), operator: false, unlimited: amount !== null && isUnlimitedAmount(amount) })
    return
  }
  if (kind === APPROVAL_FOR_ALL_TOPIC) {
    const approved = dataWord(log.data)
    if (approved === null || approved === 0n) return
    pushApproval(acc, user, { token, owner: party(1), spender: party(2), amount: null, operator: true, unlimited: true })
    return
  }
  if (OWNERSHIP_TOPICS.has(kind)) {
    const next = party(2)
    if (party(1) === user && next !== user) giveAway(next, ownershipTransfer(token, next))
    return
  }
  if (topics.length < 4) {
    if (kind !== OPERATOR_SET_TOPIC) return
    const approved = dataWord(log.data)
    if (approved === null) return
    if (party(1) === user && party(2) !== user && approved !== 0n) giveAway(party(2), operatorAuthorized(token, party(2)))
    return
  }
  if (kind === PERMIT2_APPROVAL_TOPIC || kind === PERMIT2_PERMIT_TOPIC) {
    const amount = dataWord(log.data)
    if (amount === null || amount === 0n) return
    pushApproval(acc, user, { token: party(2), owner: party(1), spender: party(3), amount: amount.toString(), operator: false, unlimited: isUnlimitedAmount(amount) })
    return
  }
  if (kind === ROLE_GRANTED_TOPIC) {
    const account = party(2)
    if (party(3) === user && account !== user) giveAway(account, roleGranted(token, BigInt(topics[1] ?? '0x0'), account))
    return
  }
  if (kind === DELEGATE_CHANGED_TOPIC) {
    const to = party(3)
    if (party(1) === user && to !== user && to !== ZERO) giveAway(to, voteDelegation(token, to))
    return
  }
  if (kind === SET_AUTHORIZATION_TOPIC) {
    const allowed = dataWord(log.data)
    if (allowed === null) return
    if (party(2) === user && party(3) !== user && allowed !== 0n) giveAway(party(3), operatorAuthorized(token, party(3)))
    return
  }
}

/** How many items a TransferBatch moves, of all ids together. Null when the list of values cannot be read. */
function batchTotal(data: string): bigint | null {
  const words = decodeWords(data)
  const at = Number(words[1] ?? -1n) / 32
  const length = Number.isSafeInteger(at) ? Number(words[at] ?? -1n) : -1
  if (length < 0 || at + 1 + length > words.length) return null
  return words.slice(at + 1, at + 1 + length).reduce((sum, value) => sum + value, 0n)
}

function pushApproval(acc: Acc, user: string, approval: Approval): void {
  acc.approvals.push(approval)
  if (approval.owner !== user) return
  acc.tokens.add(approval.token)
  acc.spenders.add(approval.spender)
}

async function flagCounterparties(
  env: AppEnv,
  tx: Tx,
  acc: Acc,
  reasons: Reason[],
  signal: AbortSignal,
): Promise<void> {
  const user = tx.from.toLowerCase()
  const needed = new Set<string>()
  for (const approval of acc.approvals) {
    if (approval.owner === user) needed.add(approval.spender)
  }
  for (const change of acc.assets) {
    if (change.from === user && change.to !== user) needed.add(change.to)
  }
  const kinds = new Map<string, CodeKind>()
  let codeFailed = false
  await Promise.all(
    [...needed].slice(0, LOOKUP_CAP).map(async (address) => {
      const code = await getCode(env, tx.chainId, address, signal)
      const kind = codeKind(code)
      if (kind === 'unknown') codeFailed = true
      kinds.set(address, kind)
    }),
  )
  if (signal.aborted) throw new Error('trace timed out')
  if (codeFailed) reasons.push(providerReason('Code lookup'))

  // One reason per kind of approval, token, and spender, so a limited approval (possibly a fake log)
  // cannot hide a later unlimited approval to the same spender. Spender reasons stay once per spender.
  const seenApproval = new Set<string>()
  const seenSpender = new Set<string>()
  for (const approval of acc.approvals) {
    if (approval.owner !== user) continue
    const type = approval.operator ? 'all' : approval.unlimited ? 'max' : 'one'
    const key = `${type}:${approval.token}:${approval.spender}`
    if (seenApproval.has(key)) continue
    seenApproval.add(key)
    if (approval.operator) {
      reasons.push({ code: 'approval_for_all', severity: 'danger', message: APPROVAL_FOR_ALL })
    } else if (approval.unlimited) {
      reasons.push(unlimitedApproval(tx.chainId, approval.spender))
    } else {
      reasons.push({ code: 'approval', severity: 'warn', message: APPROVAL })
    }
    if (seenSpender.has(approval.spender)) continue
    seenSpender.add(approval.spender)
    const kind = kinds.get(approval.spender)
    if (kind === 'delegated') reasons.push(eoaDelegated(approval.spender))
    if (kind === 'eoa' || kind === 'delegated') reasons.push(approvalToEoa(approval.spender))
  }

  const seenValue = new Set<string>()
  for (const change of acc.assets) {
    if (change.from !== user || change.to === user || seenValue.has(change.to)) continue
    seenValue.add(change.to)
    const kind = kinds.get(change.to)
    if (kind === 'delegated') reasons.push(eoaDelegated(change.to))
    if (kind === 'eoa' || kind === 'delegated') reasons.push(valueToEoa(change.to))
    else if (kind === 'contract') reasons.push(valueToContract(change.to))
  }
}

function mergeApprovals(primary: Approval[], extra: Approval[]): Approval[] {
  const merged = [...primary]
  for (const approval of extra) {
    const exists = merged.some(
      (item) =>
        item.token === approval.token &&
        item.spender === approval.spender &&
        item.operator === approval.operator,
    )
    if (!exists) merged.push(approval)
  }
  return merged
}

function emptySimulation(mode: Simulation['mode'], approvals: Approval[], revertReason: string | null): Simulation {
  return { mode, success: false, revertReason, assetChanges: [], approvals }
}
