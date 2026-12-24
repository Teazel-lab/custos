import { providerReason } from '../messages'
import type { Role } from '../lookalike'
import type { Approval, AssetChange, Reason, Severity } from '../types'
import { BLACK_HOLE } from './address'
import { readCall, type Movement, type TronApproval, type TronCall } from './call'
import { permissionRules } from './permissions'
import { amountLabel, assetLabel, partyLabel, shortTron, trx } from './plain'
import { recordSymbol, tronAddressReasons, tronTokenReasons, type TronRead } from './reputation'
import { effectKey, type Account, type Answer, type Simulation } from './rpc'
import { isUnlimited, tronSpender, tronToken, TRX, USDC, USDT, WTRX } from './tokens'
import type { TronTransaction, Values } from './tx'

/** Same thresholds as the Solana, Starknet and Sui checks: this share of a balance leaving is a drain, or a large outflow. */
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
const TRX_UNIT = 1_000_000n
/** Below these a balance is too small to be drained. 1 TRX, 0.1 USD. */
const DUST: ReadonlyMap<string, bigint> = new Map([[TRX, TRX_UNIT], [WTRX, TRX_UNIT], [USDT, 100_000n], [USDC, 100_000n]])
/**
 * US cents per whole unit, as a lowest and highest value. Bounds, not prices: TRX has not been outside them since 2020. They
 * only tell a trade from a token payment that is there to look like one. All four have 6 decimals.
 */
const CENTS: ReadonlyMap<string, readonly [low: bigint, high: bigint]> = new Map([[TRX, [2n, 100n]], [WTRX, [2n, 100n]], [USDT, [100n, 100n]], [USDC, [100n, 100n]]])
/** 0.1 USD in the units of CENTS. */
const REAL_VALUE = 10n * TRX_UNIT
const CHANGE_CAP = 20
const DAY_MS = 86_400_000n
/** Tron makes a block every 3 seconds, and a delegation lock is counted in blocks. */
const BLOCK_MS = 3_000n

export type GapKind = 'token' | 'address' | 'call' | 'simulation' | 'state' | 'balance' | 'bytes'
export type ExplainedReason = Reason & { explanation: string }

/** What the transaction does, before anybody is looked up. */
export interface Facts {
  call: TronCall | null
  movements: Movement[]
  approvals: TronApproval[]
  /** Who receives funds, rights or the call. The contract that is called comes last. */
  parties: Map<string, Role>
  /** TRC-20 contracts involved, the ones that leave the wallet first. */
  tokens: string[]
}

export interface Analysis {
  reasons: ExplainedReason[]
  approvals: Approval[]
  assetChanges: AssetChange[]
  gaps: { kind: GapKind; subject?: string }[]
  /** What the transaction does, as verb phrases for the summary. */
  actions: string[]
  success: boolean
  revertReason: string | null
}

export interface AnalyzeInput {
  tx: TronTransaction
  facts: Facts
  account: Answer<Account>
  /** Null when the transaction is not a contract call: its effects are what it says. */
  simulation: Answer<Simulation> | null
  tokens: TronRead
  addresses: TronRead
  /** Whether each spender is a contract. One that could not be read is missing, which is a gap. */
  spenders: ReadonlyMap<string, boolean>
  /** TRC-20 balances of the wallet. A token missing from it is a gap. */
  balances: ReadonlyMap<string, bigint>
  /** Supply of the tokens with a large limited approval. */
  supplies: ReadonlyMap<string, bigint>
  /** Decimals of the unlisted tokens that come in. */
  decimals: ReadonlyMap<string, bigint>
  now: number
}

const isToken = (asset: string) => asset !== TRX && !asset.startsWith('trc10:')
const int = (value: Values, name: string) => value[name] as bigint
const addressIn = (value: Values, name: string) => (value[name] ?? null) as string | null

function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** The id of a TRC-10 token, or its old name. The issuer chose the name, so only plain characters are kept. */
function trc10(raw: string | bigint): string {
  return `trc10:${String(raw).replace(/[^A-Za-z0-9._]/g, '').slice(0, 32) || 'unnamed'}`
}

export function collectFacts(tx: TronTransaction, simulation: Answer<Simulation> | null): Facts {
  const { type, owner, value } = tx.contract
  const facts: Facts = { call: null, movements: [], approvals: [], parties: new Map(), tokens: [] }
  const party = (address: string | null, role: Role) => {
    if (address && address !== owner && !facts.parties.has(address)) facts.parties.set(address, role)
  }
  const send = (asset: string, to: string | null, amount: bigint) => {
    if (to && amount > 0n) facts.movements.push({ asset, from: owner, to, amount })
  }
  if (type === 'TransferContract') send(TRX, addressIn(value, 'to_address'), int(value, 'amount'))
  if (type === 'TransferAssetContract') send(trc10(value.asset_name as string), addressIn(value, 'to_address'), int(value, 'amount'))
  if (type === 'ParticipateAssetIssueContract') send(TRX, addressIn(value, 'to_address'), int(value, 'amount'))
  if (type === 'AccountPermissionUpdateContract') permissionRules(owner, value, null).others.forEach((address) => party(address, 'spender'))
  const contract = type === 'TriggerSmartContract' ? addressIn(value, 'contract_address') : null
  if (contract) {
    send(TRX, contract, int(value, 'call_value'))
    send(trc10(int(value, 'token_id')), contract, int(value, 'call_token_value'))
    const call = readCall(owner, contract, value.data as string, int(value, 'call_value'))
    facts.call = call
    const seen = simulation?.kind === 'ok' && simulation.value.kind === 'ok' ? simulation.value.effects : null
    for (const move of call.movements) {
      // Events win over the calldata: a token can take a fee, and transferFrom of an NFT carries an id and no amount.
      const events = (call.wraps ? [] : seen?.movements ?? []).filter((item) => item.asset === move.asset && item.from === move.from)
      const total = events.reduce((sum, item) => sum + item.amount, 0n)
      if (move.amount > 0n && total < move.amount && !events.some((item) => item.nft)) facts.movements.push(move)
      else if (!events.some((item) => item.to === move.to)) party(move.to, 'recipient')
    }
    const decodedOnly = new Set(facts.movements)
    for (const move of call.wraps ? [] : seen?.movements ?? []) {
      if ([...decodedOnly].some((item) => isToken(item.asset) && item.asset === move.asset && item.from === move.from && item.to === move.to)) continue
      facts.movements.push(move)
    }
    facts.approvals = [...call.approvals]
    for (const event of seen?.approvals ?? []) {
      // An event for no more than what the call already asks for adds nothing.
      const covered = facts.approvals.some((item) => item.token === event.token && item.spender === event.spender && item.operator === event.operator && (item.amount ?? 0n) >= (event.amount ?? 0n))
      if (!covered) facts.approvals.push(event)
    }
  }
  for (const approval of facts.approvals) party(approval.spender, 'spender')
  for (const address of facts.call?.receivers ?? []) party(address, 'spender')
  for (const move of facts.movements) if (move.to !== owner) party(move.to, 'recipient')
  if (type === 'DelegateResourceContract' || type === 'FreezeBalanceContract') party(addressIn(value, 'receiver_address'), 'recipient')
  if (type === 'AccountCreateContract') party(addressIn(value, 'account_address'), 'recipient')
  party(contract, 'contract')
  const moved = facts.movements.filter((move) => isToken(move.asset))
  facts.tokens = [...new Set([...moved.filter((move) => move.from === owner), ...moved].map((move) => move.asset).concat(facts.approvals.map((item) => item.token)))]
  return facts
}

/** What each asset gains or loses for the wallet. NFTs are listed one by one instead. */
export function netFlows(owner: string, movements: Movement[]): Map<string, bigint> {
  const net = new Map<string, bigint>()
  for (const move of movements) {
    if (move.nft || move.from === move.to) continue
    const delta = move.to === owner ? move.amount : move.from === owner ? -move.amount : 0n
    if (delta !== 0n) net.set(move.asset, (net.get(move.asset) ?? 0n) + delta)
  }
  return net
}

/** Every rule over one transaction. Pure: no network. */
export function analyze(input: AnalyzeInput): Analysis {
  const out: Analysis = { reasons: [], approvals: [], assetChanges: [], gaps: [], actions: [], success: true, revertReason: null }
  const { tx, facts, tokens, addresses } = input
  byteRules(tx, out)
  stateRules(input, out)
  if (tx.contract.type === 'TriggerSmartContract') callRules(input, out)
  else nativeRules(input, out)
  approvalRules(input, out)
  movementRules(input, out)
  flowRules(input, out)
  const called = addressIn(tx.contract.value, 'contract_address')
  if (out.actions.length === 0 && facts.call && called) out.actions.push(`calls ${facts.call.name ?? facts.call.selector} on ${partyName(called)}`)
  out.reasons.push(...tronAddressReasons(addresses))
  for (const token of facts.tokens) {
    const record = tokens.records.get(token)
    if (record) out.reasons.push(...tronTokenReasons(token, record))
    if (!tokens.checked.has(token)) out.gaps.push({ kind: 'token', subject: token })
  }
  for (const { asset } of facts.movements) if (asset.startsWith('trc10:')) out.gaps.push({ kind: 'token', subject: asset })
  for (const address of lookups(facts)) if (!addresses.checked.has(address)) out.gaps.push({ kind: 'address', subject: address })
  return out
}

const partyName = (contract: string) => tronToken(contract)?.symbol ?? `the contract ${shortTron(contract)}`

/** Whoever GoPlus address security is asked about. A token Custos names itself is not, and nobody holds the key of the zero address. */
export function lookups(facts: Facts): string[] {
  return [...facts.parties.keys()].filter((address) => address !== BLACK_HOLE && !tronToken(address))
}

function byteRules(tx: TronTransaction, out: Analysis): void {
  if (tx.mismatch !== null) {
    out.reasons.push(reason('tron_transaction_mismatch', 'danger',
      tx.mismatch === 'txID' ? 'The txID is not the hash of raw_data_hex, so a signature on it would be for another transaction.' : `raw_data and raw_data_hex describe two different transactions. They differ in: ${tx.differs.join(', ')}.`,
      tx.mismatch === 'txID'
        ? 'The id of this transaction does not belong to it. A wallet that signs the id would sign something you were not shown. Do not sign it.'
        : 'The readable part of this transaction says something else than the bytes you would sign. That is a way to hide a theft. Do not sign it.'))
  }
  if (tx.unverified || tx.contract.unread) out.gaps.push({ kind: 'bytes' })
}

function stateRules({ tx, account, now }: AnalyzeInput, out: Analysis): void {
  const { owner, permissionId } = tx.contract
  if (tx.expiration !== null && tx.expiration < now) {
    out.success = false
    out.revertReason = 'transaction expired'
    out.reasons.push(reason('tron_expired', 'warn', 'The transaction has expired, so Tron would refuse it.', 'This transaction has expired. Build it again and check the new one.'))
  }
  if (permissionId > 0) {
    out.reasons.push(reason('tron_permission_id', 'info', `The transaction is signed under permission ${permissionId} of ${owner}, not under its owner permission.`,
      `This uses permission ${permissionId} of the account ${shortTron(owner)}, which may belong to a shared wallet.`))
  }
  if (account.kind !== 'ok') {
    out.gaps.push({ kind: 'state' })
    out.success = false
    out.revertReason ??= 'wallet state unavailable'
    if (account.kind === 'wrong_chain') {
      out.reasons.push(reason('tron_rpc_wrong_chain', 'info', 'The Tron node did not report Tron mainnet, so its answers were not used.',
        'The Tron node Custos reached is not on Tron mainnet, so it was not trusted.'))
    } else {
      out.reasons.push({ ...providerReason('Tron RPC'), explanation: 'No Tron node answered, so Custos could not read the wallet.' })
    }
    return
  }
  const { exists, ownerPermission } = account.value
  if (!exists) {
    fails(out, 'account not activated', 'tron_account_not_active', `Account ${owner} does not exist on Tron mainnet yet, so it cannot send a transaction.`,
      `The account ${shortTron(owner)} is not active on Tron mainnet, so this transaction would fail.`)
  }
  const keys = ((ownerPermission?.keys ?? []) as Values[]).map((key) => key.address as string).filter((address) => address !== owner)
  if (keys.length > 0) {
    out.reasons.push(reason('tron_shared_control', 'info', `The owner permission of ${owner} already lists ${keys.join(', ')}.`,
      `Your wallet is already shared: ${keys.map(shortTron).join(', ')} ${keys.length === 1 ? 'has' : 'have'} owner rights on it. If you did not set that up, somebody else controls it.`))
  }
}

function fails(out: Analysis, revert: string, code: string, message: string, explanation: string): void {
  out.success = false
  out.revertReason ??= revert
  out.reasons.push(reason(code, 'warn', message, explanation))
}

function callRules({ tx, facts, simulation }: AnalyzeInput, out: Analysis): void {
  const { owner, value } = tx.contract
  const call = facts.call
  const contract = addressIn(value, 'contract_address')
  if (!call || !contract) {
    out.gaps.push({ kind: 'call' })
    fails(out, 'no contract', 'tron_malformed_call', 'The contract call does not name a contract.', 'This contract call names no contract, so it would fail.')
    return
  }
  const label = call.name ?? (call.selector ? `the function ${call.selector}` : 'the fallback function')
  if (!call.decoded) {
    out.actions.push(`calls ${label} on the contract ${shortTron(contract)}`)
    out.gaps.push({ kind: 'call', subject: contract })
    out.reasons.push(reason('tron_unknown_call', 'warn', `Call ${call.name ?? (call.selector || 'without data')} on contract ${contract} was not decoded.`,
      `Custos does not know what ${label} on ${shortTron(contract)} does. It may do more than the simulation shows, so only sign it if you trust the app that asked.`))
  }
  if (call.revokes === BLACK_HOLE) {
    out.actions.push('approves nobody')
    out.reasons.push(reason('tron_approval_revoke', 'info', `${call.name} on ${contract} names the zero address, so it gives no rights to anyone.`,
      'This names the zero address, which nobody controls, so nobody gets any rights.'))
  } else if (call.revokes) {
    out.actions.push(`lowers or removes the rights of ${partyLabel(call.revokes, owner)}`)
    out.reasons.push(reason('tron_approval_revoke', 'info', `${call.name} on ${contract} lowers or removes rights and gives none.`, 'This only takes rights away from a spender.'))
  }
  const effects = simulation?.kind === 'ok' && simulation.value.kind === 'ok' ? simulation.value.effects : null
  for (const item of [...call.reasons, ...(effects?.reasons ?? [])]) {
    out.reasons.push({ ...item, explanation: item.message })
    if (item.code === 'contract_upgrade' || item.code === 'permit_batch_unreadable') out.gaps.push({ kind: 'call', subject: contract })
    if (item.code === 'ownership_transfer') out.actions.push('hands over control of a contract')
  }
  if (effects) {
    // A normal token emits these very events, also for an amount of zero, which can be the id of an NFT. Any other event proves
    // nothing. Wrapped TRX has other events for wrapping.
    const expected = [
      ...(call.wraps ? [] : call.movements).map((move) => effectKey('transfer', move.asset, move.from, move.to)),
      ...call.approvals.map((item) => effectKey(item.operator ? 'operator' : 'approval', item.token, item.owner, item.spender)),
    ]
    if (effects.truncated || expected.some((key) => !effects.seen.has(key))) out.gaps.push({ kind: 'simulation' })
    return
  }
  // The effects were not seen, so whatever the calldata does not show is missing.
  out.gaps.push({ kind: 'simulation' })
  if (simulation?.kind === 'ok' && simulation.value.kind === 'reverted') {
    const text = simulation.value.reason
    fails(out, text, 'reverted', 'Simulation reverted. The transaction would fail on Tron as sent.',
      'The simulation says this transaction would fail on Tron mainnet as sent, so it would cost energy and do nothing.')
    return
  }
  out.success = false
  out.revertReason ??= 'simulation unavailable'
  if (simulation?.kind !== 'wrong_chain') {
    out.reasons.push({ ...providerReason('Tron simulation'), explanation: 'No Tron node answered the simulation, so Custos could not see what this call would do.' })
  }
}

const RESOURCE: Record<string, string> = { BANDWIDTH: 'bandwidth', ENERGY: 'energy', TRON_POWER: 'voting power' }
const resourceOf = (value: Values) => RESOURCE[value.resource as string] ?? 'resources'

function nativeRules({ tx, account }: AnalyzeInput, out: Analysis): void {
  const { type, owner, value, decoded } = tx.contract
  const info = (code: string, action: string, message: string, explanation: string, severity: Severity = 'info') => {
    out.actions.push(action)
    out.reasons.push(reason(code, severity, message, explanation))
  }
  const state = account.kind === 'ok' ? account.value : null
  if (!decoded) {
    out.gaps.push({ kind: 'call' })
    info('tron_unknown_contract', `runs a ${type}`, `Custos does not decode ${type}, so what it does was not seen.`,
      `This is a ${type}, which Custos does not read. Only sign it if you know exactly what it does.`, 'warn')
    return
  }
  switch (type) {
    case 'TransferContract':
    case 'TransferAssetContract': {
      const to = addressIn(value, 'to_address')
      if (to === null || to === owner || int(value, 'amount') === 0n) {
        out.actions.push('sends nothing to anyone else')
        fails(out, 'invalid transfer', 'tron_invalid_transfer', 'The transfer has no amount, or goes to the sender itself. Tron refuses it.', 'This transfer has no amount or no other recipient, so it would fail.')
      }
      return
    }
    case 'ParticipateAssetIssueContract':
      out.gaps.push({ kind: 'token', subject: trc10(value.asset_name as string) })
      info('tron_asset_purchase', `buys ${assetLabel(trc10(value.asset_name as string))} from its issuer`, 'The transaction pays the issuer of a TRC-10 token for new tokens.',
        'This buys a TRC-10 token straight from its issuer. Anyone can issue one, and no source covers them, so it may be worth nothing.', 'warn')
      return
    case 'AccountPermissionUpdateContract': {
      const found = permissionRules(owner, value, state && { owner: state.ownerPermission, actives: state.activePermissions })
      out.reasons.push(...found.reasons)
      out.actions.push(...found.actions)
      if (found.unreadable) out.gaps.push({ kind: 'bytes' })
      return
    }
    case 'DelegateResourceContract': {
      const to = addressIn(value, 'receiver_address')
      const what = `${resourceOf(value)} from ${trx(int(value, 'balance'))} of staked TRX`
      const who = to === null ? 'an address Custos could not read' : partyLabel(to, owner)
      if (to === null) out.gaps.push({ kind: 'address' })
      const blocks = int(value, 'lock_period')
      // Without a period Tron locks for 3 days.
      const days = blocks === 0n ? 3n : (blocks * BLOCK_MS + DAY_MS - 1n) / DAY_MS
      if (value.lock === true) {
        info('tron_delegate_resource', `lends ${what} to ${who}, locked`, `Delegates ${what} to ${to ?? 'an unread address'}, locked for about ${days} days.`,
          `This lends ${what} to ${who}. The TRX stays yours, but you cannot take it back or unstake it for about ${days} day${days === 1n ? '' : 's'}.`, 'warn')
      } else {
        info('tron_delegate_resource', `lends ${what} to ${who}`, `Delegates ${what} to ${to ?? 'an unread address'}, not locked.`,
          `This lends ${what} to ${who}. The TRX stays staked and yours, and you can take the delegation back at any time.`)
      }
      return
    }
    case 'UnDelegateResourceContract':
      info('tron_undelegate_resource', `takes back ${resourceOf(value)} it had lent`, `Ends a delegation of ${resourceOf(value)} from ${trx(int(value, 'balance'))} of staked TRX.`,
        `This takes back ${resourceOf(value)} you had lent to another address. Nothing leaves your wallet.`)
      return
    case 'FreezeBalanceV2Contract':
    case 'FreezeBalanceContract': {
      const amount = int(value, 'frozen_balance')
      const to = type === 'FreezeBalanceContract' ? addressIn(value, 'receiver_address') : null
      info('tron_stake', `stakes ${trx(amount)}`, `Stakes ${amount} sun for ${resourceOf(value)}.`,
        `This stakes ${trx(amount)} for ${resourceOf(value)}${to && to !== owner ? `, which ${partyLabel(to, owner)} gets to use` : ''}. The TRX stays yours, but unstaking takes 14 days.`)
      if (state && state.balance >= TRX_UNIT && amount * 100n >= state.balance * DRAIN_PERCENT) {
        out.reasons.push(reason('tron_large_stake', 'warn', `The stake is ${amount >= state.balance ? 100n : (amount * 100n) / state.balance}% of the TRX the wallet can use.`,
          'This stakes nearly all of the TRX you can use. You would wait 14 days to get it back, with little left for fees.'))
      }
      return
    }
    case 'UnfreezeBalanceV2Contract':
    case 'UnfreezeBalanceContract':
      info('tron_unstake', type === 'UnfreezeBalanceV2Contract' ? `unstakes ${trx(int(value, 'unfreeze_balance'))}` : 'unstakes TRX from the old staking system', `Unstakes TRX of ${owner}.`,
        `This unstakes your TRX. ${type === 'UnfreezeBalanceV2Contract' ? 'It comes back to your own wallet after 14 days, and you lose the votes and resources it gave.' : 'It comes back to your own wallet.'}`)
      return
    case 'WithdrawExpireUnfreezeContract':
      info('tron_withdraw', 'collects unstaked TRX into your own wallet', 'Collects unstaked TRX whose waiting time is over.', 'This moves TRX you unstaked earlier into your own wallet balance.')
      return
    case 'CancelAllUnfreezeV2Contract':
      info('tron_withdraw', 'cancels every pending unstake', 'Cancels every pending unstake and stakes that TRX again.', 'This stakes the TRX again that you were unstaking. It stays yours, but the 14 days start over when you unstake it.')
      return
    case 'WithdrawBalanceContract':
      info('tron_withdraw', 'collects voting rewards into your own wallet', 'Collects the voting rewards of the account.', 'This moves your voting rewards into your own wallet balance.')
      return
    case 'UnfreezeAssetContract':
      info('tron_withdraw', 'releases frozen TRC-10 tokens to your own wallet', 'Releases frozen TRC-10 supply to its issuer, the sender.', 'This releases TRC-10 tokens you issued into your own wallet.')
      return
    case 'VoteWitnessContract': {
      const count = (value.votes as Values[]).length
      info('tron_vote', `votes for ${count} Super Representative${count === 1 ? '' : 's'}`, `Votes for ${count} Super Representative${count === 1 ? '' : 's'}, replacing every earlier vote.`,
        'This votes with your staked TRX and replaces your earlier votes. Nothing leaves your wallet.')
      return
    }
    case 'AccountCreateContract': {
      const to = addressIn(value, 'account_address')
      info('tron_account_create', `activates the account ${to === null ? 'at an unread address' : shortTron(to)}`, `Activates the account ${to ?? 'at an unread address'}.`, 'This activates another account and costs you a small fee.')
      if (to === null) out.gaps.push({ kind: 'address' })
      return
    }
    case 'AccountUpdateContract':
    case 'SetAccountIdContract':
      info('tron_account_name', 'sets a public name for your account', `${type} sets a public name or id for ${owner}.`, 'This gives your account a public name or id, which may not be possible to change later. Nobody gets any rights.')
      return
    case 'ClearABIContract':
    case 'UpdateSettingContract':
    case 'UpdateEnergyLimitContract':
    case 'UpdateBrokerageContract': {
      const contract = addressIn(value, 'contract_address')
      const effect = type === 'ClearABIContract' ? 'removes the published interface of the contract for good, so explorers and wallets can no longer show what its calls do'
        : type === 'UpdateBrokerageContract' ? 'changes the share of voting rewards your Super Representative keeps'
          : 'changes who pays the energy for calls to the contract, which can cost you TRX'
      info('tron_contract_settings', 'changes settings that you manage', `${type}${contract ? ` on ${contract}` : ''} changes settings the sender manages.`, `This ${effect}. Only sign it if you started this change yourself.`, 'warn')
      return
    }
    default:
      // CreateSmartContract: the code is not read, and its constructor can already do things.
      out.gaps.push({ kind: 'call' }, { kind: 'simulation' })
      info('tron_contract_create', 'deploys a new contract', 'The transaction deploys a contract. Its code was not read.', 'This deploys a new contract from your wallet, and Custos does not read its code. Only sign it if you built it.', 'warn')
  }
}

const TO_ZERO = 'If you do not trust that address, set the allowance to zero instead.'

function approvalRules({ tx, facts, tokens, spenders, supplies }: AnalyzeInput, out: Analysis): void {
  const { owner } = tx.contract
  for (const { token, owner: from, spender, amount, operator } of facts.approvals) {
    const symbol = recordSymbol(tokens.records.get(token))
    const coin = assetLabel(token, symbol)
    const who = partyLabel(spender, owner)
    const mine = from === owner ? 'your wallet' : `the wallet ${shortTron(from)}`
    const supply = supplies.get(token)
    // A DAI style permit has no amount: it is all or nothing.
    const unlimited = operator || amount === null || isUnlimited(token, amount) || (supply !== undefined && amount >= supply)
    out.approvals.push({ token, owner: from, spender, amount: amount?.toString() ?? null, operator, unlimited })
    // What the simulation says is left after a decrease. It is no new right, and as dangerous as one.
    const left = facts.call?.lowers === true && facts.call.revokes === spender && token === addressIn(tx.contract.value, 'contract_address') && from === owner && !operator
    if (amount === 0n) {
      out.actions.push(`sets the ${coin} allowance of ${who} to zero`)
      out.reasons.push(reason('tron_approval_revoke', 'info', `Allowance on ${token} for ${spender} set to zero.`, `This removes the ${coin} allowance of ${who}.`))
      continue
    }
    if (operator) {
      out.actions.push(`lets ${who} move every NFT you hold in ${shortTron(token)}`)
      out.reasons.push(reason('approval_for_all', 'danger', `Operator approval for the entire collection ${token} to ${spender}.`,
        `This lets ${who} move every NFT you hold in ${shortTron(token)}, now and later, until you remove it.`))
    } else if (unlimited) {
      const known = tronSpender(spender)
      out.actions.push(`${left ? 'still ' : ''}lets ${who} spend an unlimited amount of ${coin}`)
      out.reasons.push(known
        ? reason('unlimited_approval_known', 'warn', left ? `The allowance on ${token} to ${known} (${spender}) is still unlimited after this decrease.` : `Unlimited allowance on ${token} to ${known} (${spender}). Prefer approving only the amount you need.`,
          left ? `This is meant to lower an allowance, but ${who} could still spend all of the ${coin} in ${mine} afterwards, whenever a Permit2 signature of yours allows it. ${TO_ZERO}`
            : `This lets ${who} spend all of the ${coin} in ${mine}, now and later, whenever a Permit2 signature of yours allows it. Approving only the amount you need is safer.`)
        : reason('unlimited_approval', 'danger', left ? `The allowance on ${token} to ${spender} is still unlimited after this decrease.` : `Unlimited allowance on ${token} to ${spender}.`,
          left ? `This is meant to lower an allowance, but ${who} could still take all of the ${coin} in ${mine} afterwards, at any time and without asking again. ${TO_ZERO}`
            : `This lets ${who} take all of the ${coin} in ${mine} at any time, now and later, without asking again.`))
    } else {
      const text = amountLabel(token, amount as bigint, symbol)
      out.actions.push(`${left ? 'still ' : ''}lets ${who} spend ${text}`)
      out.reasons.push(left
        ? reason('approval', 'warn', `Allowance of ${amount} on ${token} to ${spender} is left after this decrease.`, `After this ${who} can still take ${text} from ${mine}. ${TO_ZERO}`)
        : reason('approval', 'warn', `Allowance of ${amount} on ${token} to ${spender}.`, `This lets ${who} take ${text} from ${mine} later. Make sure you trust that address.`))
    }
    const isContract = spenders.get(spender)
    if (isContract === false) {
      out.reasons.push(reason('approval_to_eoa', 'danger', `Approval spender ${spender} is a plain account (no contract code).`,
        `${shortTron(spender)} is somebody's wallet and not an app. Real apps ask you to approve a contract. This is how approval thieves work.`))
    } else if (isContract !== true && spender !== owner) {
      out.gaps.push({ kind: 'state', subject: spender })
    }
  }
}

function movementRules({ tx, facts, tokens }: AnalyzeInput, out: Analysis): void {
  const { owner } = tx.contract
  let listed = 0
  for (const { asset, from, to, amount, nft } of facts.movements) {
    out.assetChanges.push({ asset, from, to, amount: amount.toString() })
    const symbol = recordSymbol(tokens.records.get(asset))
    if (from !== owner) {
      if (to === owner && facts.call?.name !== 'transferFrom') continue
      if (!facts.call?.movements.some((move) => move.asset === asset && move.from === from)) continue
      const text = nft ? `an NFT of ${shortTron(asset)}` : amountLabel(asset, amount, symbol)
      out.actions.push(`moves ${text} from ${shortTron(from)} to ${partyLabel(to, owner)}`)
      out.reasons.push(reason('transfer_from', 'warn', `transferFrom on ${asset} pulls tokens from ${from}, which is not the sender, using an allowance.`,
        `This pulls ${text} out of another wallet (${shortTron(from)}) using an allowance it gave earlier.`))
      continue
    }
    if (to === owner) continue
    if (nft) {
      out.actions.push(`sends an NFT of ${shortTron(asset)} to ${shortTron(to)}`)
      out.reasons.push(reason('tron_nft_transfer', 'warn', `An NFT of ${asset} leaves the wallet toward ${to}.`, `This sends an NFT from ${shortTron(asset)} to ${shortTron(to)}. Make sure that is what you intend.`))
      continue
    }
    const text = amountLabel(asset, amount, symbol)
    if (to === BLACK_HOLE) {
      out.reasons.push(reason('tron_burn', 'warn', `${amount} units of ${asset} go to the zero address and are gone.`, `This destroys ${text}. Nobody can get it back.`))
    }
    // A long payout list is not repeated line by line. Every recipient is still looked up or a gap.
    if (++listed > CHANGE_CAP) continue
    out.actions.push(`sends ${text} to ${partyLabel(to, owner)}`)
    out.reasons.push(reason('tron_transfer', 'info', `${amount} units of ${asset} leave the wallet toward ${to}.`, `This sends ${text} to ${partyLabel(to, owner)}. Tron transfers cannot be undone, so compare every character of the address.`))
  }
}

/** The balance of an asset before the transaction. Undefined when it is not known. */
function balanceOf({ account, balances }: AnalyzeInput, asset: string): bigint | undefined {
  if (isToken(asset)) return balances.get(asset)
  if (account.kind !== 'ok') return undefined
  return asset === TRX ? account.value.balance : account.value.assets === null ? undefined : account.value.assets.get(asset.slice(6)) ?? 0n
}

type Back = 'known' | 'unknown' | 'none'

/**
 * Whether what comes back can be the price of what leaves. TRX, WTRX, USDT and USDC count when at the most generous price they
 * are worth half of the lowest value of what leaves. At least a thousandth of a whole clean unlisted token, or of one GoPlus
 * could not answer for, lowers a drain to a warning. Anything else counts as nothing.
 */
function whatComesBack({ tokens, decimals }: AnalyzeInput, net: Map<string, bigint>): Back {
  let [gained, spent] = [0n, 0n]
  let unknown = false
  for (const [asset, amount] of net) {
    const cents = CENTS.get(asset)
    const places = decimals.get(asset)
    if (amount < 0n) spent += cents ? -amount * cents[0] : 0n
    else if (cents) gained += amount * cents[1]
    else if (places === undefined || amount < 10n ** (places > 3n ? places - 3n : 0n)) continue
    else if (tokens.failed.has(asset)) unknown = true
    else if (tokens.checked.has(asset) && !tronTokenReasons(asset, tokens.records.get(asset) ?? {}).some((item) => item.severity !== 'info')) unknown = true
  }
  if (gained >= REAL_VALUE && gained * 2n >= spent) return 'known'
  return unknown ? 'unknown' : 'none'
}

/** Share of a balance that leaves. */
function flowRules(input: AnalyzeInput, out: Analysis): void {
  const net = netFlows(input.tx.contract.owner, input.facts.movements)
  const back = whatComesBack(input, net)
  for (const [asset, flow] of net) {
    if (flow >= 0n) continue
    const sent = -flow
    const balance = balanceOf(input, asset)
    if (balance === undefined) {
      // For TRX the account itself was not read, which is already a gap.
      if (asset !== TRX) out.gaps.push({ kind: 'balance', subject: asset })
      continue
    }
    const text = amountLabel(asset, sent, recordSymbol(input.tokens.records.get(asset)))
    if (sent > balance) {
      out.reasons.push(reason('insufficient_balance', 'warn', `${sent} units of ${asset} leave, and the wallet holds ${balance}.`,
        `This sends ${text}, which is more than you hold. It would fail now, but a signed transaction can still go through later if you receive more before it expires.`))
      if (input.simulation === null) {
        out.success = false
        out.revertReason ??= 'insufficient balance'
      }
    }
    if (balance < (DUST.get(asset) ?? 1n)) continue
    const percent = sent >= balance ? 100n : (sent * 100n) / balance
    const fact = `${sent} units of ${asset} (${percent}% of the balance) leave the wallet`
    const what = `${text}, ${percent}% of what you hold`
    if (percent >= DRAIN_PERCENT && back === 'none') {
      const some = [...net.values()].some((value) => value > 0n)
      out.reasons.push(reason('balance_drain', 'danger', `${fact} and nothing of similar value comes back.`,
        `This sends out ${what}, and ${some ? 'what comes back is worth far less or cannot be valued' : 'you get nothing back'}. That looks like a drain.`))
    } else if (percent >= DRAIN_PERCENT && back === 'unknown') {
      out.reasons.push(reason('large_outflow', 'warn', `${fact} for a token that is not on a trusted list.`,
        `This sends out ${what}, and what you get back is a token Custos does not recognise as trusted. Make sure that is what you intend.`))
    } else if (percent >= LARGE_PERCENT) {
      out.reasons.push(reason('large_outflow', 'warn', `${fact}.`, `This sends out ${what}${back === 'none' ? '' : ' in exchange for something else'}. Make sure that is what you intend.`))
    }
  }
}
