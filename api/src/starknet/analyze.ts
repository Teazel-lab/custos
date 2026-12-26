import { providerReason } from '../messages'
import { sanitizeRevert } from '../rpc'
import type { Approval, AssetChange, Reason, Severity, ValueUsd } from '../types'
import { isLopsidedFor, lopsidedText, valueMismatch, type Flows } from '../value'
import { feltHex, rpcFelt, selectorFromName, u256 } from './felt'
import { entrypointOf, type StarknetCall, type StarknetTx } from './parse'
import { ACCOUNT_CONTROL_TEXT, amountLabel, fallbackExplanation, partyLabel, shortFelt, tokenLabel } from './plain'
import type { SimulationOutcome } from './rpc'
import { isUnlimited, starkgateBridge, starknetToken } from './tokens'

/**
 * Entrypoints that change who controls a Starknet account (Argent, Braavos, OpenZeppelin and multisig accounts).
 * Called on the account itself they are danger. `escape_*` and `trigger_escape_*` are matched by prefix, and any
 * other non-read function about owners, guardians, signers, public keys or thresholds is matched by CONTROL_WORDS.
 */
export const ACCOUNT_CONTROL = new Set([
  'upgrade', 'change_owner', 'set_public_key', 'setPublicKey', 'change_signer', 'change_guardian', 'change_guardian_backup',
  'add_owners', 'remove_owners', 'add_signers', 'remove_signers', 'replace_signer', 'set_threshold', 'change_owners', 'change_guardians',
])
const CONTROL_WORDS = /owner|guardian|signer|public_?key|threshold|^upgrade/i
const READ_ONLY = /^(?:get|is|has|supports|assert)(?:_|[A-Z])/
const APPROVE = new Set(['approve', 'increaseAllowance', 'increase_allowance'])
const TRANSFER_FROM = new Set(['transferFrom', 'transfer_from'])
const APPROVE_ALL = new Set(['set_approval_for_all', 'setApprovalForAll'])
const TRANSFER_KEY = selectorFromName('Transfer')
const APPROVAL_KEY = selectorFromName('Approval')
const APPROVAL_FOR_ALL_KEY = selectorFromName('ApprovalForAll')
/** ERC-1155: operator, from and to, then an id and a value, or a list of each. */
const TRANSFER_SINGLE_KEY = selectorFromName('TransferSingle')
const TRANSFER_BATCH_KEY = selectorFromName('TransferBatch')
/** The old owner, then the new one. */
const OWNERSHIP_KEYS = new Set([selectorFromName('OwnershipTransferred'), selectorFromName('OwnershipTransferStarted')])
/** The role, who gets it, and who gives it. */
const ROLE_KEYS = new Set([selectorFromName('RoleGranted'), selectorFromName('RoleGrantedWithDelay')])
const EVENT_KEYS = new Set([TRANSFER_KEY, APPROVAL_KEY, APPROVAL_FOR_ALL_KEY, TRANSFER_SINGLE_KEY, TRANSFER_BATCH_KEY, ...OWNERSHIP_KEYS, ...ROLE_KEYS])
/** Same thresholds as the Solana check: this share of a balance leaving is a drain, or a large outflow. */
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
/** Most tokens whose balance is read for the outflow rule. */
export const BALANCE_CAP = 5
const MAX_NODES = 2_000
const MAX_DEPTH = 64

export type GapKind = 'token' | 'address' | 'contract' | 'simulation' | 'balance'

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
  /** The trace was larger, longer or deeper than Custos reads, so transfers and approvals can be missing. */
  truncated: boolean
  success: boolean
  revertReason: string | null
  /** Whoever the events name as getting a token from anybody, or a right over a contract from the account. For a spending policy. */
  named: string[]
}

interface Movement {
  token: string
  from: string
  to: string
  amount: bigint
  /** Moved by an ERC-721 event (`amount` is then 1) or an ERC-1155 one (then it is how many items). */
  nft?: boolean
}

const REVERTED_MESSAGE = 'Simulation reverted. The transaction would fail on Starknet as sent.'
const REVERTED_TEXT = 'The simulation says this transaction would fail on Starknet mainnet as sent, so it would cost fees and do nothing.'

export function isAccountControl(entrypoint: string | null): boolean {
  if (!entrypoint) return false
  if (ACCOUNT_CONTROL.has(entrypoint) || /^(?:trigger_)?escape_/.test(entrypoint)) return true
  return CONTROL_WORDS.test(entrypoint) && !READ_ONLY.test(entrypoint)
}

function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Raises the largest amount seen for a key. True when `amount` is more than what was already judged. */
function raises(seen: Map<string, bigint>, key: string, amount: bigint): boolean {
  const before = seen.get(key)
  if (before !== undefined && amount <= before) return false
  seen.set(key, amount)
  return true
}

/** The execute_invocation of a successful simulation, or null. */
function executed(outcome: SimulationOutcome): Record<string, unknown> | null {
  if (outcome.kind !== 'ok' || !outcome.trace || typeof outcome.trace !== 'object') return null
  const execute = (outcome.trace as Record<string, unknown>).execute_invocation
  return execute && typeof execute === 'object' ? (execute as Record<string, unknown>) : null
}

/** Tokens (not NFTs) with a net outflow from the account in the simulation: the balances the outflow rule needs. */
export function outflowTokens(tx: StarknetTx, outcome: SimulationOutcome): string[] {
  const execute = executed(outcome)
  if (!execute || typeof execute.revert_reason === 'string') return []
  return [...netFlows(tx.account, walkTrace(execute).movements)].filter(([, net]) => net < 0n).map(([token]) => token)
}

/** Net token flows of the account in a simulation that was seen whole, for the USD comparison. Null otherwise. */
export function valueFlows(tx: StarknetTx, outcome: SimulationOutcome): Flows | null {
  const execute = executed(outcome)
  if (!execute || typeof execute.revert_reason === 'string') return null
  const walk = walkTrace(execute)
  if (walk.truncated) return null
  const flows: Flows = { out: [], in: [] }
  for (const [asset, net] of netFlows(tx.account, walk.movements)) {
    const known = starknetToken(asset)
    if (net !== 0n) flows[net > 0n ? 'in' : 'out'].push({ asset, amount: net > 0n ? net : -net, decimals: known?.decimals ?? null, vouched: known !== undefined })
  }
  return flows
}

function netFlows(account: string, movements: Movement[]): Map<string, bigint> {
  const net = new Map<string, bigint>()
  for (const move of movements) {
    if (move.nft || move.from === move.to) continue
    const delta = move.to === account ? move.amount : move.from === account ? -move.amount : 0n
    if (delta !== 0n) net.set(move.token, (net.get(move.token) ?? 0n) + delta)
  }
  return net
}

/**
 * Every rule over the calls and the simulation trace. Pure: no network. `balances` holds the account's balance before
 * the transaction for the tokens outflowTokens() named; a token missing from it is a gap. `value` is valueFlows() in USD,
 * or null when a price is missing: then every rule is as if there were none.
 */
export function analyze(tx: StarknetTx, outcome: SimulationOutcome, balances: ReadonlyMap<string, bigint> = new Map(), value: ValueUsd | null = null): Analysis {
  const out: Analysis = { reasons: [], approvals: [], assetChanges: [], gaps: [], actions: [], simulated: false, truncated: false, success: false, revertReason: null, named: [] }
  const decodedApprovals = new Map<string, bigint>()
  const decodedTransfers = new Map<string, bigint>()
  const decodedMovements: Movement[] = []

  for (const call of tx.calls) decodeCall(tx, call, out, decodedApprovals, decodedTransfers, decodedMovements)

  if (outcome.kind === 'ok') {
    out.simulated = true
    const execute = executed(outcome)
    if (!execute) {
      out.simulated = false
      unavailable(out)
    } else if (typeof execute.revert_reason === 'string') {
      out.revertReason = sanitizeRevert(execute.revert_reason) ?? 'execution reverted'
      out.reasons.push(reason('reverted', 'warn', REVERTED_MESSAGE, REVERTED_TEXT))
    } else {
      out.success = true
      const walk = walkTrace(execute, tx.account)
      out.named = [...walk.named]
      const direct = new Set(tx.calls.filter((call) => call.to === tx.account).map((call) => call.selector))
      for (const selector of walk.selfCalls) {
        const name = entrypointOf(selector)
        if (!direct.has(selector) && isAccountControl(name)) out.reasons.push(accountControl(name!, tx.account, true))
      }
      if (walk.nestedRevert) {
        out.reasons.push(reason('nested_revert', 'warn', 'An inner call reverted and the transaction continued.',
          'One of the inner calls failed while the rest went ahead, so the result may not be what the app showed you.'))
      }
      if (walk.truncated) {
        out.truncated = true
        out.gaps.push({ kind: 'simulation' })
      }
      for (const approval of walk.approvals) {
        if (approval.owner !== tx.account) continue
        if (approval.all) {
          if (!raises(decodedApprovals, `${approval.token}|${approval.spender}|all`, 1n)) continue
          out.approvals.push({ token: approval.token, owner: tx.account, spender: approval.spender, amount: null, operator: true, unlimited: true })
          approveAllRules(tx, approval.token, approval.spender, out, true)
          continue
        }
        // An event for no more than the call already judged (or what is left of it) adds nothing.
        if (!raises(decodedApprovals, `${approval.token}|${approval.spender}`, approval.amount)) continue
        out.approvals.push(approvalRecord(approval.token, tx.account, approval.spender, approval.amount))
        approvalRules(tx, approval.token, approval.spender, approval.amount, out, true)
      }
      for (const move of walk.movements) {
        if (move.from !== tx.account && move.to !== tx.account) continue
        out.assetChanges.push({ asset: move.token, from: move.from, to: move.to, amount: move.amount.toString() })
        if (move.from !== tx.account || move.to === tx.account) continue
        if (!raises(decodedTransfers, `${move.token}|${move.to}`, move.amount)) continue
        if (move.nft) nftTransfer(tx, move.token, move.to, out)
        else transferRules(tx, move.token, move.to, move.amount, out, true)
      }
      outflowRules(netFlows(tx.account, walk.movements), balances, out, value)
    }
  } else {
    if (outcome.kind === 'rejected') {
      out.simulated = true
      out.revertReason = sanitizeRevert(outcome.reason) ?? 'execution failed'
      out.reasons.push(reason('reverted', 'warn', REVERTED_MESSAGE, REVERTED_TEXT))
    } else if (outcome.kind === 'too_large') {
      out.truncated = true
      out.gaps.push({ kind: 'simulation' })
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
  approvals: Map<string, bigint>,
  transfers: Map<string, bigint>,
  movements: Movement[],
): void {
  const name = call.entrypoint
  if (call.to === tx.account) {
    if (isAccountControl(name)) {
      out.actions.push(`This calls ${name} on your own account`)
      out.reasons.push(accountControl(name!, tx.account, false))
    } else {
      out.actions.push(`This calls ${name ?? 'an unknown function'} on your own account`)
      out.reasons.push(reason('starknet_account_call', 'warn',
        `Call ${name ?? call.selector} on the sending account ${tx.account} was not decoded. It may change the wallet's settings.`,
        `This calls ${name ?? 'a function Custos does not know'} on your own wallet contract, which may change its settings. Only sign it if you started this change yourself.`))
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
    raises(approvals, `${call.to}|${spender}`, amount)
    out.approvals.push(approvalRecord(call.to, tx.account, spender, amount))
    out.actions.push(amount === 0n
      ? `This sets the ${tokenLabel(call.to)} allowance of ${partyLabel(spender, tx.account)} to zero`
      : `This lets ${partyLabel(spender, tx.account)} spend ${amountLabel(call.to, amount)} from your wallet`)
    approvalRules(tx, call.to, spender, amount, out, false)
    return
  }
  if (name && APPROVE_ALL.has(name)) {
    if (felts.length !== 2 || felts[1]! > 1n) return malformed(call, out)
    const operator = feltHex(felts[0]!)
    const granted = felts[1] === 1n
    if (granted) raises(approvals, `${call.to}|${operator}|all`, 1n)
    out.approvals.push({ token: call.to, owner: tx.account, spender: operator, amount: null, operator: true, unlimited: granted })
    out.actions.push(granted
      ? `This lets ${partyLabel(operator, tx.account)} move every NFT you hold in ${shortFelt(call.to)}`
      : `This removes the NFT operator rights of ${partyLabel(operator, tx.account)} on ${shortFelt(call.to)}`)
    if (granted) approveAllRules(tx, call.to, operator, out, false)
    else out.gaps.push({ kind: 'token', address: call.to })
    return
  }
  if (name === 'transfer') {
    const amount = felts.length === 3 ? u256(felts[1], felts[2]) : null
    if (amount === null) return malformed(call, out)
    const recipient = feltHex(felts[0]!)
    raises(transfers, `${call.to}|${recipient}`, amount)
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
    raises(transfers, `${call.to}|${recipient}`, amount)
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
    `Call ${call.entrypoint} on ${call.to} does not have the calldata a token ${call.entrypoint} takes.`,
    `The ${call.entrypoint} call on ${shortFelt(call.to)} does not look like a normal token ${call.entrypoint}, so Custos could not read what it does.`))
  out.gaps.push({ kind: 'contract', address: call.to })
}

function approvalRecord(token: string, owner: string, spender: string, amount: bigint): Approval {
  return { token, owner, spender, amount: amount.toString(), operator: false, unlimited: isUnlimited(token, amount) }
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
  if (isUnlimited(token, amount)) {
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

function accountControl(name: string, account: string, simulated: boolean): ExplainedReason {
  return reason('starknet_account_control', 'danger',
    `${simulated ? 'The simulation shows an inner call: ' : ''}Call ${name} on the sending account ${account} changes who controls the wallet.`, ACCOUNT_CONTROL_TEXT)
}

/** Operator approval for a whole collection: danger for any operator, as on EVM chains. */
function approveAllRules(tx: StarknetTx, collection: string, operator: string, out: Analysis, simulated: boolean): void {
  out.gaps.push({ kind: 'token', address: collection }, { kind: 'address', address: operator })
  out.reasons.push(reason('approval_for_all', 'danger',
    `${simulated ? 'The simulation shows an operator approval: ' : ''}Operator approval for the entire collection ${collection} to ${operator}.`,
    `This lets ${partyLabel(operator, tx.account)} move every NFT you hold in ${shortFelt(collection)}, now and later, until you remove it.`))
}

function nftTransfer(tx: StarknetTx, collection: string, recipient: string, out: Analysis): void {
  out.gaps.push({ kind: 'token', address: collection }, { kind: 'address', address: recipient })
  out.reasons.push(reason('starknet_nft_transfer', 'warn',
    `The simulation shows an NFT of ${collection} leaving the account toward ${recipient}.`,
    `The simulation shows an NFT from ${shortFelt(collection)} leaving your wallet for ${partyLabel(recipient, tx.account)}. Custos cannot check either on Starknet.`))
}

/**
 * Share of a balance that leaves, with the Solana check's thresholds. 90% or more with nothing coming back is danger;
 * a known token above dust coming back cancels that, and an unknown token (which cannot be checked) lowers it to a
 * warning. 50% or more is a warning. Neither helps when USD prices show that it is worth far less than what leaves.
 */
function outflowRules(net: Map<string, bigint>, balances: ReadonlyMap<string, bigint>, out: Analysis, value: ValueUsd | null): void {
  const incoming = [...net].filter(([, amount]) => amount > 0n)
  const gotKnown = incoming.some(([token, amount]) => amount >= (starknetToken(token)?.dust ?? amount + 1n))
  const gotUnknown = incoming.some(([token]) => !starknetToken(token))
  for (const [token, amount] of net) {
    if (amount >= 0n) continue
    const balance = balances.get(token)
    if (balance === undefined) {
      out.gaps.push({ kind: 'balance' })
      continue
    }
    if (balance === 0n || balance < (starknetToken(token)?.dust ?? 0n)) continue
    const sent = -amount
    const percent = sent >= balance ? 100n : (sent * 100n) / balance
    const what = `${amountLabel(token, sent)}, ${percent}% of what you hold`
    const fact = `${sent} units of ${token} (${percent}% of the balance) leave the account`
    if (percent >= DRAIN_PERCENT && !gotKnown && !gotUnknown) {
      out.reasons.push(reason('balance_drain', 'danger', `${fact} and nothing comes back.`,
        `This sends out ${what}, and you get nothing back. That looks like a drain.`))
    } else if (percent >= DRAIN_PERCENT && isLopsidedFor(value, token)) {
      out.reasons.push(reason('balance_drain', 'danger', `${fact}. ${lopsidedText(value)}`, `This sends out ${what}. ${lopsidedText(value)}`))
    } else if (percent >= DRAIN_PERCENT && !gotKnown) {
      out.reasons.push(reason('large_outflow', 'warn', `${fact} for a token Custos cannot check on Starknet.`,
        `This sends out ${what}, and what you get back is a token Custos cannot check on Starknet. Make sure that is what you intend.`))
    } else if (percent >= LARGE_PERCENT) {
      out.reasons.push(reason('large_outflow', 'warn', `${fact}.`,
        `This sends out ${what}${gotKnown ? ' in exchange for something else' : ''}. Make sure that is what you intend.`))
    }
  }
  if (value?.lopsided && !out.reasons.some((item) => item.code === 'balance_drain')) out.reasons.push(valueMismatch(value, 'warn'))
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
  /** `all` is an ERC-721 operator approval; `amount` is then 1. */
  approvals: { token: string; owner: string; spender: string; amount: bigint; all?: boolean }[]
  /** Selectors the account called on itself below the top level (a wrapped multicall, for example). */
  selfCalls: string[]
  movements: Movement[]
  nestedRevert: boolean
  truncated: boolean
  /** See Analysis. */
  named: Set<string>
}

/** Every Transfer and approval event in the invocation tree. Events take their emitter from the invocation. */
export function walkTrace(root: Record<string, unknown>, account?: string): Walk {
  const walk: Walk = { approvals: [], selfCalls: [], movements: [], nestedRevert: false, truncated: false, named: new Set() }
  let nodes = 0
  const visit = (node: unknown, depth: number, undone: boolean): void => {
    if (!node || typeof node !== 'object') return
    if (++nodes > MAX_NODES || depth > MAX_DEPTH) {
      walk.truncated = true
      return
    }
    const invocation = node as Record<string, unknown>
    if (depth > 0 && invocation.is_reverted === true) walk.nestedRevert = undone = true
    const emitter = rpcFelt(invocation.contract_address)
    const caller = rpcFelt(invocation.caller_address)
    const selector = rpcFelt(invocation.entry_point_selector)
    if (depth > 0 && emitter !== null && caller === emitter && selector !== null && feltHex(emitter) === account) walk.selfCalls.push(feltHex(selector))
    // What a reverted call did was rolled back, so its events are not effects (and must not offset an outflow).
    if (!undone && emitter !== null && Array.isArray(invocation.events)) {
      for (const event of invocation.events) readEvent(feltHex(emitter), event, walk, account)
    }
    if (Array.isArray(invocation.calls)) for (const child of invocation.calls) visit(child, depth + 1, undone)
  }
  visit(root, 0, false)
  return walk
}

function readEvent(emitter: string, raw: unknown, walk: Walk, account?: string): void {
  if (!raw || typeof raw !== 'object') return
  const event = raw as Record<string, unknown>
  if (!Array.isArray(event.keys) || !Array.isArray(event.data)) return
  let keys = event.keys.map(rpcFelt)
  const data = event.data.map(rpcFelt)
  if (keys.some((k) => k === null) || data.some((d) => d === null)) return
  const isKnown = (at: number) => keys[at] !== undefined && EVENT_KEYS.has(feltHex(keys[at]!))
  // A contract that does not flatten the events of a component writes the name of the component first.
  if (!isKnown(0) && isKnown(1)) keys = keys.slice(1)
  if (!isKnown(0)) return
  const key = feltHex(keys[0]!)
  const words = [...keys.slice(1), ...data] as bigint[]
  const move = (from: number, to: number, amount: bigint) => walk.movements.push({ token: emitter, from: feltHex(words[from]!), to: feltHex(words[to]!), amount, nft: true })
  // Before the layout is looked at any closer: who gets something counts even when the rest does not parse.
  const receiver = key === TRANSFER_KEY ? words[1] : key === TRANSFER_SINGLE_KEY || key === TRANSFER_BATCH_KEY ? words[2]
    : OWNERSHIP_KEYS.has(key) && words[0] !== undefined && feltHex(words[0]) === account ? words[1]
      : ROLE_KEYS.has(key) && words[2] !== undefined && feltHex(words[2]) === account ? words[1] : undefined
  if (receiver !== undefined) walk.named.add(feltHex(receiver))
  if (key === TRANSFER_SINGLE_KEY || key === TRANSFER_BATCH_KEY) {
    if (words.length >= 3) move(1, 2, (key === TRANSFER_SINGLE_KEY ? u256(words[5], words[6]) : batchTotal(words)) ?? 1n)
    return
  }
  if (key === APPROVAL_FOR_ALL_KEY) {
    const [owner, spender, approved] = words
    if (words.length === 3 && approved === 1n) walk.approvals.push({ token: emitter, owner: feltHex(owner!), spender: feltHex(spender!), amount: 1n, all: true })
    return
  }
  if (key !== TRANSFER_KEY && key !== APPROVAL_KEY) return
  // ERC-721 (OpenZeppelin) indexes the token id too. A single-NFT Approval is read as an allowance of 1.
  if (keys.length === 5 && data.length === 0) {
    const [from, to] = [feltHex(keys[1]!), feltHex(keys[2]!)]
    if (key === TRANSFER_KEY) walk.movements.push({ token: emitter, from, to, amount: 1n, nft: true })
    else walk.approvals.push({ token: emitter, owner: from, spender: to, amount: 1n })
    return
  }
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

/** How many items a TransferBatch moves: operator, from, to, a list of ids, a list of values. Null when it does not parse. */
function batchTotal(words: bigint[]): bigint | null {
  const ids = Number(words[3] ?? -1n)
  const at = 4 + ids * 2
  if (ids < 0 || words[at] !== BigInt(ids) || words.length !== at + 1 + ids * 2) return null
  let sum = 0n
  for (let i = at + 1; i < words.length; i += 2) {
    const value = u256(words[i], words[i + 1])
    if (value === null) return null
    sum += value
  }
  return sum
}
