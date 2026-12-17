import { providerReason } from '../messages'
import { sanitizeRevert } from '../rpc'
import type { Approval, AssetChange, Reason, Severity } from '../types'
import { feltHex, NEAR_UNLIMITED, rpcFelt, selectorFromName, u256 } from './felt'
import type { StarknetCall, StarknetTx } from './parse'
import { ACCOUNT_CONTROL_TEXT, amountLabel, fallbackExplanation, partyLabel, shortFelt, tokenLabel } from './plain'
import type { SimulationOutcome } from './rpc'
import { starkgateBridge, starknetToken } from './tokens'

/**
 * Entrypoints that change who controls a Starknet account (Argent, Braavos, OpenZeppelin and multisig accounts).
 * Called on the account itself they are danger. `escape_*` and `trigger_escape_*` are matched by prefix.
 */
export const ACCOUNT_CONTROL = new Set([
  'upgrade', 'change_owner', 'set_public_key', 'setPublicKey', 'change_signer', 'change_guardian', 'change_guardian_backup',
  'add_owners', 'remove_owners', 'add_signers', 'remove_signers', 'replace_signer', 'set_threshold',
])
const APPROVE = new Set(['approve', 'increaseAllowance', 'increase_allowance'])
const TRANSFER_FROM = new Set(['transferFrom', 'transfer_from'])
const TRANSFER_KEY = selectorFromName('Transfer')
const APPROVAL_KEY = selectorFromName('Approval')
const MAX_NODES = 2_000
const MAX_DEPTH = 64

export type GapKind = 'token' | 'address' | 'contract' | 'simulation'

export interface Gap {
  kind: GapKind
  /** The address that could not be checked, when there is one. */
  address?: string
}

export type ExplainedReason = Reason & { explanation: string }

export interface Analysis {
  reasons: ExplainedReason[]
  approvals: Approval[]
  assetChanges: AssetChange[]
  gaps: Gap[]
  /** What each call does, in plain English, for the summary. */
  actions: string[]
  simulated: boolean
  success: boolean
  revertReason: string | null
}

interface Movement {
  token: string
  from: string
  to: string
  amount: bigint
}

const REVERTED_MESSAGE = 'Simulation reverted. The transaction would fail on Starknet as sent.'
const REVERTED_TEXT = 'The simulation says this transaction would fail on Starknet mainnet as sent, so it would cost fees and do nothing.'

export function isAccountControl(entrypoint: string | null): boolean {
  if (!entrypoint) return false
  return ACCOUNT_CONTROL.has(entrypoint) || /^(?:trigger_)?escape_/.test(entrypoint)
}

function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Every rule over the calls and the simulation trace. Pure: no network. */
export function analyze(tx: StarknetTx, outcome: SimulationOutcome): Analysis {
  const out: Analysis = { reasons: [], approvals: [], assetChanges: [], gaps: [], actions: [], simulated: false, success: false, revertReason: null }
  const decodedApprovals = new Set<string>()
  const decodedTransfers = new Set<string>()
  const decodedMovements: Movement[] = []

  for (const call of tx.calls) decodeCall(tx, call, out, decodedApprovals, decodedTransfers, decodedMovements)

  if (outcome.kind === 'ok') {
    out.simulated = true
    const trace = outcome.trace && typeof outcome.trace === 'object' ? (outcome.trace as Record<string, unknown>) : {}
    const execute = trace.execute_invocation && typeof trace.execute_invocation === 'object'
      ? (trace.execute_invocation as Record<string, unknown>)
      : null
    if (!execute) {
      unavailable(out)
    } else if (typeof execute.revert_reason === 'string') {
      out.revertReason = sanitizeRevert(execute.revert_reason) ?? 'execution reverted'
      out.reasons.push(reason('reverted', 'warn', REVERTED_MESSAGE, REVERTED_TEXT))
    } else {
      out.success = true
      const walk = walkTrace(execute)
      if (walk.nestedRevert) {
        out.reasons.push(reason('nested_revert', 'warn', 'An inner call reverted and the transaction continued.',
          'One of the inner calls failed while the rest went ahead, so the result may not be what the app showed you.'))
      }
      if (walk.truncated) out.gaps.push({ kind: 'simulation' })
      for (const approval of walk.approvals) {
        if (approval.owner !== tx.account) continue
        const key = `${approval.token}|${approval.spender}`
        if (decodedApprovals.has(key)) continue
        decodedApprovals.add(key)
        out.approvals.push(approvalRecord(approval.token, tx.account, approval.spender, approval.amount))
        approvalRules(tx, approval.token, approval.spender, approval.amount, out, true)
      }
      for (const move of walk.movements) {
        if (move.from !== tx.account && move.to !== tx.account) continue
        out.assetChanges.push({ asset: move.token, from: move.from, to: move.to, amount: move.amount.toString() })
        if (move.from !== tx.account || move.to === tx.account) continue
        const key = `${move.token}|${move.to}`
        if (decodedTransfers.has(key)) continue
        decodedTransfers.add(key)
        transferRules(tx, move.token, move.to, move.amount, out, true)
      }
    }
  } else {
    if (outcome.kind === 'rejected') {
      out.simulated = true
      out.revertReason = sanitizeRevert(outcome.reason) ?? 'execution failed'
      out.reasons.push(reason('reverted', 'warn', REVERTED_MESSAGE, REVERTED_TEXT))
    } else if (outcome.kind === 'not_deployed') {
      out.reasons.push(reason('starknet_account_not_deployed', 'info',
        `Account ${tx.account} is not deployed on Starknet mainnet, so the transaction could not be simulated.`,
        `The account ${shortFelt(tx.account)} is not deployed on Starknet mainnet yet, so Custos could not simulate this transaction.`))
      out.gaps.push({ kind: 'simulation' })
    } else if (outcome.kind === 'wrong_chain') {
      out.reasons.push(reason('starknet_rpc_wrong_chain', 'info',
        'The Starknet RPC did not report Starknet mainnet (SN_MAIN), so its answer was not used and the transaction was not simulated.',
        'The Starknet node Custos reached is not on Starknet mainnet, so its answer was not trusted and the transaction was not simulated.'))
      out.gaps.push({ kind: 'simulation' })
    } else {
      unavailable(out)
    }
    for (const move of decodedMovements) {
      out.assetChanges.push({ asset: move.token, from: move.from, to: move.to, amount: move.amount.toString() })
    }
  }
  return out
}

function unavailable(out: Analysis): void {
  const failed = providerReason('Starknet simulation')
  out.reasons.push({ ...failed, explanation: fallbackExplanation(failed) })
  out.gaps.push({ kind: 'simulation' })
}

function decodeCall(
  tx: StarknetTx,
  call: StarknetCall,
  out: Analysis,
  approvals: Set<string>,
  transfers: Set<string>,
  movements: Movement[],
): void {
  const name = call.entrypoint
  if (call.to === tx.account) {
    if (isAccountControl(name)) {
      out.actions.push(`This calls ${name} on your own account`)
      out.reasons.push(reason('starknet_account_control', 'danger',
        `Call ${name} on the sending account ${tx.account} changes who controls the wallet.`, ACCOUNT_CONTROL_TEXT))
    } else {
      out.actions.push(`This calls ${name ?? 'an unknown function'} on your own account`)
      out.gaps.push({ kind: 'contract', address: call.to })
    }
    return
  }
  if (name === 'upgrade') {
    out.actions.push(`This upgrades the contract ${shortFelt(call.to)}`)
    out.reasons.push(reason('starknet_upgrade', 'warn',
      `Call upgrade on contract ${call.to} replaces that contract's code.`,
      `This replaces the code of the contract ${shortFelt(call.to)}. Only sign it if you control that contract and meant to upgrade it.`))
    out.gaps.push({ kind: 'contract', address: call.to })
    return
  }
  const felts = call.calldata.map((felt) => BigInt(felt))
  if (name && APPROVE.has(name)) {
    const amount = felts.length === 3 ? u256(felts[1], felts[2]) : null
    if (amount === null) return malformed(call, out)
    const spender = feltHex(felts[0]!)
    approvals.add(`${call.to}|${spender}`)
    out.approvals.push(approvalRecord(call.to, tx.account, spender, amount))
    out.actions.push(amount === 0n
      ? `This sets the ${tokenLabel(call.to)} allowance of ${partyLabel(spender, tx.account)} to zero`
      : `This lets ${partyLabel(spender, tx.account)} spend ${amountLabel(call.to, amount)} from your wallet`)
    approvalRules(tx, call.to, spender, amount, out, false)
    return
  }
  if (name === 'transfer') {
    const amount = felts.length === 3 ? u256(felts[1], felts[2]) : null
    if (amount === null) return malformed(call, out)
    const recipient = feltHex(felts[0]!)
    transfers.add(`${call.to}|${recipient}`)
    movements.push({ token: call.to, from: tx.account, to: recipient, amount })
    out.actions.push(`This sends ${amountLabel(call.to, amount)} to ${partyLabel(recipient, tx.account)}`)
    transferRules(tx, call.to, recipient, amount, out, false)
    return
  }
  if (name && TRANSFER_FROM.has(name)) {
    const amount = felts.length === 4 ? u256(felts[2], felts[3]) : null
    if (amount === null) return malformed(call, out)
    const sender = feltHex(felts[0]!)
    const recipient = feltHex(felts[1]!)
    movements.push({ token: call.to, from: sender, to: recipient, amount })
    if (sender !== tx.account) {
      out.actions.push(`This moves ${amountLabel(call.to, amount)} from ${shortFelt(sender)} to ${partyLabel(recipient, tx.account)}`)
      out.reasons.push(reason('transfer_from', 'warn',
        `transfer_from on ${call.to} pulls tokens from ${sender}, which is not the sending account, using an allowance.`,
        `This pulls ${amountLabel(call.to, amount)} out of another wallet (${shortFelt(sender)}) using an allowance it gave earlier.`))
      if (recipient !== tx.account) out.gaps.push({ kind: 'address', address: recipient })
      if (!starknetToken(call.to)) out.gaps.push({ kind: 'token', address: call.to })
      return
    }
    transfers.add(`${call.to}|${recipient}`)
    out.actions.push(`This sends ${amountLabel(call.to, amount)} to ${partyLabel(recipient, tx.account)}`)
    transferRules(tx, call.to, recipient, amount, out, false)
    return
  }
  // A call Custos does not decode, on a contract it cannot check on Starknet.
  const label = name ?? `selector ${shortFelt(call.selector)}`
  out.actions.push(`This calls ${label} on the contract ${shortFelt(call.to)}`)
  out.reasons.push(reason('starknet_unknown_call', 'info',
    `Call ${name ?? call.selector} on contract ${call.to} was not decoded, and Starknet has no contract reputation source.`,
    `Custos did not decode the call ${label} on ${shortFelt(call.to)}, and cannot check that contract on Starknet.`))
  out.gaps.push({ kind: 'contract', address: call.to })
}

function malformed(call: StarknetCall, out: Analysis): void {
  out.actions.push(`This calls ${call.entrypoint} on ${shortFelt(call.to)}`)
  out.reasons.push(reason('starknet_malformed_call', 'warn',
    `Call ${call.entrypoint} on ${call.to} does not have the calldata an ERC-20 ${call.entrypoint} takes.`,
    `The ${call.entrypoint} call on ${shortFelt(call.to)} does not look like a normal token ${call.entrypoint}, so Custos could not read what it does.`))
  out.gaps.push({ kind: 'contract', address: call.to })
}

function approvalRecord(token: string, owner: string, spender: string, amount: bigint): Approval {
  return { token, owner, spender, amount: amount.toString(), operator: false, unlimited: amount >= NEAR_UNLIMITED }
}

/**
 * A limited allowance to an official StarkGate bridge is fine (info). Any other spender is a warning, and an
 * unlimited allowance to it is danger, as on EVM chains with no security data. Unknown spenders and tokens are gaps.
 */
function approvalRules(tx: StarknetTx, token: string, spender: string, amount: bigint, out: Analysis, simulated: boolean): void {
  const prefix = simulated ? 'The simulation shows an allowance: ' : ''
  const seen = simulated ? 'The simulation shows that this also ' : 'This '
  if (!starknetToken(token)) out.gaps.push({ kind: 'token', address: token })
  if (amount === 0n) {
    out.reasons.push(reason('starknet_approval_revoke', 'info', `${prefix}Allowance on ${token} for ${spender} set to zero.`,
      `${seen}removes the ${tokenLabel(token)} allowance of ${partyLabel(spender, tx.account)}.`))
    return
  }
  const bridge = starkgateBridge(spender)
  const who = partyLabel(spender, tx.account)
  if (!bridge) out.gaps.push({ kind: 'address', address: spender })
  if (amount >= NEAR_UNLIMITED) {
    out.reasons.push(bridge
      ? reason('unlimited_approval_known', 'warn',
        `${prefix}Unlimited allowance on ${token} to ${bridge} (${spender}). Prefer approving only the amount you need.`,
        `${seen}lets ${who} spend all of your ${tokenLabel(token)}, now and later. It is an official bridge, but approving only the amount you need is safer.`)
      : reason('unlimited_approval', 'danger', `${prefix}Unlimited allowance on ${token} to unknown spender ${spender}.`,
        `${seen}lets ${who}, an address Custos cannot check on Starknet, take all of your ${tokenLabel(token)} at any time, now and later.`))
    return
  }
  out.reasons.push(bridge
    ? reason('starknet_approval_known', 'info', `${prefix}Allowance of ${amount} on ${token} to ${bridge} (${spender}).`,
      `${seen}lets ${who}, an official StarkGate bridge, spend up to ${amountLabel(token, amount)}.`)
    : reason('approval', 'warn', `${prefix}Allowance of ${amount} on ${token} to spender ${spender}, which Custos cannot check on Starknet.`,
      `${seen}lets ${who} spend up to ${amountLabel(token, amount)} from your wallet. Custos cannot check that address on Starknet, so make sure you trust it.`))
}

/**
 * A known token moving out is described (info). An unknown token is a warning. Any recipient other than the account
 * is a gap: Starknet has no address reputation source. A bridge is a known spender, not a known recipient: tokens
 * sent straight to it are not a withdrawal.
 */
function transferRules(tx: StarknetTx, token: string, recipient: string, amount: bigint, out: Analysis, simulated: boolean): void {
  const prefix = simulated ? 'The simulation shows a transfer: ' : ''
  const seen = simulated ? 'The simulation shows that this also sends ' : 'This sends '
  if (recipient !== tx.account) out.gaps.push({ kind: 'address', address: recipient })
  if (!starknetToken(token)) {
    out.gaps.push({ kind: 'token', address: token })
    out.reasons.push(reason('starknet_unknown_token', 'warn',
      `${prefix}${amount} units of unknown token ${token} leave the account toward ${recipient}.`,
      `${seen}${amountLabel(token, amount)} to ${partyLabel(recipient, tx.account)}. Custos cannot check that token on Starknet.`))
    return
  }
  out.reasons.push(reason('starknet_transfer', 'info',
    `${prefix}${amount} units of ${token} leave the account toward ${recipient}.`,
    `${seen}${amountLabel(token, amount)} to ${partyLabel(recipient, tx.account)}. Check the recipient yourself: Custos cannot check addresses on Starknet.`))
}

interface Walk {
  approvals: { token: string; owner: string; spender: string; amount: bigint }[]
  movements: Movement[]
  nestedRevert: boolean
  truncated: boolean
}

/** Every Transfer and Approval event in the invocation tree. Events take their emitter from the invocation. */
export function walkTrace(root: Record<string, unknown>): Walk {
  const walk: Walk = { approvals: [], movements: [], nestedRevert: false, truncated: false }
  let nodes = 0
  const visit = (node: unknown, depth: number): void => {
    if (!node || typeof node !== 'object') return
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      walk.truncated = true
      return
    }
    const invocation = node as Record<string, unknown>
    if (depth > 0 && invocation.is_reverted === true) walk.nestedRevert = true
    const emitter = rpcFelt(invocation.contract_address)
    if (emitter !== null && Array.isArray(invocation.events)) {
      for (const event of invocation.events) readEvent(feltHex(emitter), event, walk)
    }
    if (Array.isArray(invocation.calls)) for (const child of invocation.calls) visit(child, depth + 1)
  }
  visit(root, 0)
  return walk
}

function readEvent(emitter: string, raw: unknown, walk: Walk): void {
  if (!raw || typeof raw !== 'object') return
  const event = raw as Record<string, unknown>
  if (!Array.isArray(event.keys) || !Array.isArray(event.data)) return
  const keys = event.keys.map(rpcFelt)
  const data = event.data.map(rpcFelt)
  if (keys.some((k) => k === null) || data.some((d) => d === null)) return
  const key = keys[0] === undefined || keys[0] === null ? null : feltHex(keys[0])
  if (key !== TRANSFER_KEY && key !== APPROVAL_KEY) return
  // Cairo 1 (OpenZeppelin) indexes the two parties as keys; Cairo 0 puts everything in data.
  let parts: bigint[]
  if (keys.length === 3 && data.length === 2) parts = [keys[1]!, keys[2]!, data[0]!, data[1]!]
  else if (keys.length === 1 && data.length === 4) parts = data as bigint[]
  else return
  const amount = u256(parts[2], parts[3])
  if (amount === null) return
  const a = feltHex(parts[0]!)
  const b = feltHex(parts[1]!)
  if (key === TRANSFER_KEY) walk.movements.push({ token: emitter, from: a, to: b, amount })
  else walk.approvals.push({ token: emitter, owner: a, spender: b, amount })
}
