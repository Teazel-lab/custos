import type { CheckResponse } from './types'
import { collect as collectNear } from './near/facts'
import { intentsOf } from './near/message'
import type { ParsedNear } from './near/parse'
import { NEAR } from './near/tokens'
import type { SolanaPolicyView } from './solana/analyze'
import { analyze as analyzeStarknet } from './starknet/analyze'
import type { StarknetTx } from './starknet/parse'
import { SN_STRK, starknetToken } from './starknet/tokens'
import { collect as collectStellar } from './stellar/facts'
import { contractOf, issuerOf, XLM } from './stellar/assets'
import type { ParsedStellar } from './stellar/parse'
import type { StellarPolicyView } from './stellar/check'
import { addressOf, encodeKey, keyBytes } from './stellar/strkey'
import { SUI_TYPE } from './sui/address'
import { collectFacts as collectSui, KNOWN_PACKAGES } from './sui/facts'
import type { ParsedSui } from './sui/parse'
import type { SuiPolicyView } from './sui/check'
import { bodyReader, type TonBody } from './ton/body'
import type { TonPolicyView } from './ton/check'
import type { ParsedTon } from './ton/parse'
import { collectFacts as collectTron } from './tron/analyze'
import type { ParsedTron } from './tron/parse'
import { isUnlimited as isTronUnlimited, tronToken, TRX } from './tron/tokens'

/**
 * What an owner's policy looks at in one transaction, in one shape for every chain. Each reader combines what the
 * transaction itself says, read again here, with what the finished check saw in the simulation. Nothing is guessed: what
 * could not be read is said so, and applyPolicy() then takes the strict side.
 */
export interface PolicyTarget {
  /** Shown in the reason. */
  label: string
  /** The same party under other names, such as a token account and the wallet that owns it. One of them on a list is enough. */
  ids: string[]
  /** A part of the chain itself, such as the System Program. An allowlist does not have to name it. A blocklist still can. */
  isBuiltin?: true
}

export interface PolicyFacts {
  /** Base units of the native coin that leave the wallet, without the network fee. `all`: the whole balance. Null: not known. */
  value: bigint | 'all' | null
  targets: PolicyTarget[]
  unlimited: boolean
  /** Something in the transaction was not decoded, so an allowlist cannot vouch for where it goes. */
  opaque: boolean
  /** There is, or there can be, a party or an allowance that Custos could not read. A blocklist could name it. */
  unread: boolean
}

type Seen = Pick<CheckResponse, 'simulation'>
/** `partial`: the simulation ran, and Custos did not read all of it. The called contract can cause that, so what was not read counts against it. */
type Simulated = Seen & { coverage: { simulation: string } }

/** The checks list at most this many changes. A list that is this long can have been cut, so it does not count as the whole. */
const LISTED = 20
const isCut = (result: Seen): boolean => result.simulation.assetChanges.length >= LISTED
const most = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const amountOf = (text: string): bigint => (/^\d+$/.test(text) ? BigInt(text) : 0n)
/** What leaves `owner` of one asset in the simulation, less what comes back of it. */
function netOut(result: Seen, asset: string, owner: string): bigint {
  let sum = 0n
  for (const change of result.simulation.assetChanges) {
    if (change.asset !== asset || change.from === change.to) continue
    if (change.from === owner) sum += amountOf(change.amount)
    else if (change.to === owner) sum -= amountOf(change.amount)
  }
  return most(sum, 0n)
}

/** Collects parties once each. */
class Targets {
  readonly list: PolicyTarget[] = []
  constructor(private readonly own: string | null) {}

  add(id: string | null | undefined, options: { label?: string; also?: (string | null | undefined)[]; isBuiltin?: boolean } = {}): void {
    if (!id || id === this.own) return
    const ids = [...new Set([id, ...(options.also ?? [])])].filter((item): item is string => !!item)
    if (this.list.some((target) => ids.every((item) => target.ids.includes(item)))) return
    this.list.push({ label: options.label ?? id, ids, ...(options.isBuiltin ? { isBuiltin: true as const } : {}) })
  }
}

/** The check resolves lookup tables and token account owners, so its own view is used. Without one nothing counts as read. */
export function solanaFacts(view: SolanaPolicyView | undefined): PolicyFacts {
  if (!view) return { value: null, targets: [], unlimited: false, opaque: true, unread: true }
  return { value: view.value === null ? null : BigInt(view.value), targets: view.targets, unlimited: view.unlimited, opaque: view.opaque, unread: view.unread }
}

export function starknetFacts(tx: StarknetTx, result: Simulated): PolicyFacts {
  const own = tx.account
  const said = analyzeStarknet(tx, { kind: 'unavailable' })
  const targets = new Targets(own)
  // STRK is the coin itself, although it is a contract like any other token.
  for (const call of tx.calls) targets.add(call.to, { isBuiltin: call.to === SN_STRK })
  const approvals = [...said.approvals, ...result.simulation.approvals.filter((item) => item.owner === own)]
  for (const approval of approvals) {
    if (approval.amount !== '0' && (!approval.operator || approval.unlimited)) targets.add(approval.spender)
    targets.add(approval.token, { isBuiltin: approval.token === SN_STRK })
  }
  for (const move of [...said.assetChanges, ...result.simulation.assetChanges]) {
    if (move.from !== own) continue
    targets.add(move.to)
    targets.add(move.asset, { isBuiltin: move.asset === SN_STRK })
  }
  const opaque = said.gaps.some((gap) => gap.kind === 'contract') || tx.calls.some((call) => call.to === own)
  const stated = said.assetChanges.reduce((sum, move) => (move.asset === SN_STRK && move.from === own && move.to !== own ? sum + BigInt(move.amount) : sum), 0n)
  const simulated = result.coverage.simulation === 'ok'
  // The called contract chooses how long the trace gets, so one that was cut can hide any transfer or approval.
  const isCutTrace = result.coverage.simulation === 'partial'
  // A contract that is not a known token can do anything under the name `transfer`, and only a simulation shows what.
  const isBlind = opaque || tx.calls.some((call) => call.to !== own && !starknetToken(call.to))
  // One that reverted, or that no node ran, shows as little. The contract can also fail in a simulation on purpose.
  const isHidden = isCutTrace || (isBlind && !simulated)
  return {
    value: isHidden ? null : most(stated, simulated ? netOut(result, SN_STRK, own) : 0n),
    targets: targets.list, unlimited: approvals.some((item) => item.unlimited), opaque, unread: isHidden,
  }
}

const packageOf = (type: string): string | null => /^0x[0-9a-f]{64}(?=::)/.exec(type)?.[0] ?? null

/** `view` is what the check saw of staked SUI, which is an object and not a coin. Without it there is no amount. */
export function suiFacts(input: ParsedSui, result: Simulated, view: SuiPolicyView | undefined): PolicyFacts {
  const { data } = input
  const own = data.sender
  const said = collectSui(data, { kind: 'unavailable' })
  const targets = new Targets(own)
  const token = (type: string) => {
    const id = packageOf(type)
    targets.add(id, { label: type, isBuiltin: id !== null && KNOWN_PACKAGES.has(id) })
  }
  const place = (to: string) => (/^0x[0-9a-f]{64}$/.test(to) ? targets.add(to) : undefined)
  for (const id of said.packages) targets.add(id)
  for (const to of said.sendsTo) targets.add(to)
  for (const { spender, coinType, app } of said.allowances) {
    targets.add(spender)
    if (app) token(app)
    if (coinType) token(coinType)
  }
  for (const move of result.simulation.assetChanges) {
    if (move.from !== own) continue
    place(move.to)
    token(move.asset)
  }
  const simulated = result.coverage.simulation === 'ok' && !isCut(result)
  return {
    // A coin object is only an id in the bytes. What is in it shows in the simulation alone.
    value: simulated && view && view.spent !== null ? most(netOut(result, SUI_TYPE, own), BigInt(view.spent)) : null,
    targets: targets.list, unlimited: said.allowances.some((item) => item.cap === null) || result.simulation.approvals.some((item) => item.owner === own && item.unlimited),
    opaque: !simulated || said.packages.length > 0 || said.publishes || said.upgrades.length > 0,
    unread: isCut(result) || result.coverage.simulation === 'partial' || said.sendsTo.includes(null) || said.allowances.some((item) => item.spender === null) || result.simulation.assetChanges.some((move) => move.from === own && move.to === 'unknown' && said.packages.length === 0),
  }
}

export function tronFacts({ tx }: ParsedTron, result: Simulated): PolicyFacts {
  const { owner, decoded, unread, type } = tx.contract
  const said = collectTron(tx, null)
  const targets = new Targets(owner)
  for (const address of said.parties.keys()) targets.add(address)
  for (const token of said.tokens) targets.add(token)
  const approvals = result.simulation.approvals.filter((item) => item.owner === owner)
  for (const approval of approvals) {
    targets.add(approval.spender)
    targets.add(approval.token)
  }
  let hasTrc10 = false
  for (const move of result.simulation.assetChanges) {
    if (move.from !== owner) continue
    targets.add(move.to)
    if (move.asset.startsWith('trc10:')) hasTrc10 = true
    else if (move.asset !== TRX) targets.add(move.asset)
  }
  const stated = said.movements.reduce((sum, move) => (move.asset === TRX && move.from === owner && move.to !== owner ? sum + move.amount : sum), 0n)
  // Creating a contract, an exchange or a token can cost TRX in a field Custos does not read.
  const isRead = decoded && !unread && tx.mismatch === null && type !== 'CreateSmartContract'
  // The called contract chooses how many events it writes, so a long list can hide any transfer or approval.
  const isCutShort = result.coverage.simulation === 'partial'
  // Only a simulation shows what a contract does that is not a known token, whatever name its function has.
  const isBlind = said.call !== null && (!said.call.decoded || !tronToken(tx.contract.value.contract_address as string))
  return {
    value: isRead && !isCutShort ? stated : null,
    targets: targets.list,
    unlimited: approvals.some((item) => item.unlimited) || said.approvals.some((item) => item.operator || (item.amount !== null && isTronUnlimited(item.token, item.amount))) ||
      // Whoever gets a permission on the account can take everything, not only one token.
      (type === 'AccountPermissionUpdateContract' && said.parties.size > 0),
    opaque: !isRead || hasTrc10 || (said.call !== null && !said.call.decoded),
    unread: !isRead || isCut(result) || isCutShort || (isBlind && result.coverage.simulation !== 'ok') || said.call?.reasons.some((reason) => reason.code === 'permit_batch_unreadable') === true,
  }
}

/** Bodies that do what they say and name everybody they concern. */
const CLEAR: ReadonlySet<TonBody['kind']> = new Set(['empty', 'comment', 'encrypted', 'notice', 'jetton_transfer', 'jetton_burn', 'nft_transfer', 'ownership', 'highload_batch'])

/** `view` is what the check asked the network. Without it no jetton that is only named by its jetton wallet counts as read. */
export function tonFacts(input: ParsedTon, result: Seen, view: TonPolicyView | undefined): PolicyFacts {
  const own = input.sender
  const targets = new Targets(own)
  const read = bodyReader()
  const masters = new Map(view?.masters)
  for (const party of view?.parties ?? []) targets.add(party)
  let value = 0n
  // A wallet can read something in a field that Custos does not know.
  const isUnknown = input.unknownRequest || input.unknownFields.length > 0
  let [all, opaque, unread] = [false, isUnknown || input.deploy !== null, isUnknown || view?.unread === true || (view === undefined && input.deploy !== null)]
  for (const send of input.sends) {
    const body = read(send.body)
    if (!send.readable) {
      unread = true
      continue
    }
    if (send.to !== own) {
      value += send.value
      if (send.mode !== null && (send.mode & 128) !== 0) all = true
    }
    if (send.extra.length > 0 || send.init !== null || !CLEAR.has(body.kind)) opaque = true
    if (send.to === null && send.master === undefined) unread = true
    if (body.kind === 'jetton_transfer' || body.kind === 'jetton_burn') {
      // The contract that gets the message is the wallet's own jetton wallet, which nobody knows by its address. Custos asks the
      // network for the jetton of the first few only, and the answer can fail, so without one any jetton could be behind it.
      const master = send.master ?? (send.to === null ? undefined : masters.get(send.to))
      targets.add(master ?? send.to, { also: master === undefined ? [] : [send.to] })
      if (master === undefined) unread = true
    } else {
      targets.add(send.to)
      // The operation of a token whose content does not fit, or one of a token contract, which can name whoever gets something.
      if ((body.kind === 'unknown' && body.name !== null) || body.kind === 'admin') unread = true
    }
    if (body.kind === 'jetton_transfer' || body.kind === 'nft_transfer') {
      targets.add(body.to)
      targets.add(body.response)
      if (body.to === null) unread = true
      if (!CLEAR.has(body.forward.kind) || body.custom) opaque = true
    } else if (body.kind === 'jetton_burn') targets.add(body.response)
    else if (body.kind === 'ownership') targets.add(body.to)
  }
  let unlimited = result.simulation.approvals.some((item) => item.unlimited)
  for (const control of input.controls) {
    if (control.kind === 'plugin_install' || control.kind === 'extension_add') {
      targets.add(control.address)
      unlimited = true
    } else if (control.kind !== 'plugin_remove' && control.kind !== 'extension_remove') opaque = true
    // Whoever wrote the new code decides who can move the funds.
    if (control.kind === 'set_code') unread = true
  }
  return { value: all ? 'all' : unread ? null : value, targets: targets.list, unlimited, opaque, unread }
}

export function nearFacts(input: ParsedNear, result: Seen): PolicyFacts {
  const own = input.signer
  const targets = new Targets(own)
  if (input.message) {
    // A plain login text moves nothing. An order for NEAR Intents moves tokens Custos only partly lists.
    const isOrder = intentsOf(input.message.message) !== null
    for (const move of result.simulation.assetChanges) if (move.from === own) targets.add(move.to)
    return { value: isOrder ? null : 0n, targets: targets.list, unlimited: result.simulation.approvals.some((item) => item.unlimited), opaque: isOrder, unread: isOrder }
  }
  const said = collectNear(input)
  let [all, opaque] = [false, input.unknownFields.length > 0]
  for (const unit of said.units) {
    if (unit.signer !== own && unit.signer !== null) continue
    targets.add(unit.receiver)
    for (const { action, call } of unit.steps) {
      if (action.type === 'DeleteAccount') all = true
      if (action.type === 'DeployContract' || action.type === 'DeployGlobalContract' || action.type === 'UseGlobalContract' || action.type === 'UniversalStateInit' || action.type === 'DeterministicStateInit') opaque = true
      if (action.type === 'AddKey' && action.permission.call === null) opaque = true
      if (call && (call.kind === 'unknown' || call.kind === 'swap' || call.kind === 'admin' || ('msg' in call && call.msg !== null && call.msg !== ''))) opaque = true
    }
  }
  for (const id of said.parties.keys()) targets.add(id)
  for (const token of said.tokens) targets.add(token)
  // What is unwrapped is never taken off: the transactions of one request run on their own, and an unwrap can fail while the rest goes on.
  let value = said.deposited.get(own) ?? 0n
  for (const move of said.moves) if (move.asset === NEAR && move.owner === own) value += move.amount
  return {
    value: all ? 'all' : value, targets: targets.list,
    unlimited: said.approvals.some((item) => item.unlimited && (item.owner === own || item.owner === '')), opaque, unread: false,
  }
}

/** `view` is what the check saw, with nothing left out for length. Without it nothing of a contract call counts as read. */
export function stellarFacts(input: ParsedStellar, result: Simulated & { source: string; reasons: { code: string }[] }, view: StellarPolicyView | undefined): PolicyFacts {
  const own = input.signer ?? result.source
  const { tx } = input.envelope
  const said = collectStellar(input, new Map(), new Map(), null, BigInt(Math.floor(Date.now() / 1000)))
  const targets = new Targets(own)
  /** An asset is named by its issuer, or by the contract of the token. */
  const token = (asset: string) => {
    if (asset === XLM) return
    const issuer = issuerOf(asset)
    targets.add(issuer ?? asset, { label: asset, also: issuer === null ? [] : [contractOf(asset)] })
  }
  for (const id of [...said.parties.keys(), ...(view?.parties ?? [])]) targets.add(addressOf(id) ?? id)
  for (const asset of [...[...said.moves, ...said.allowed].map((move) => move.asset), ...said.approvals.map((item) => item.token), ...(view?.tokens ?? [])]) token(asset)
  const mine = (type: string) => tx.operations.some((op) => op.type === type && (op.source ?? tx.source).id === own)
  /** The key in a signer that also needs a certain text signed. Whoever holds it is a party like any other. */
  let hasHiddenSigner = false
  for (const op of tx.operations) {
    if (op.type === 'invoke_host_function' && op.call.type === 'invoke') targets.add(op.call.contract)
    if (op.type !== 'set_options' || op.signer === null || op.signer.weight === 0) continue
    if (op.signer.key.type === 'payload') targets.add(encodeKey('G', keyBytes(op.signer.key.id).subarray(0, 32)))
    // A hash stands for whoever knows what is behind it, or for a transaction nobody has seen.
    else if (op.signer.key.type !== 'key') hasHiddenSigner = true
  }
  for (const call of said.calls) if (call.read.kind === 'mint') targets.add(call.read.to)
  const isOpaqueCall = said.calls.some((call) => call.read.kind === 'unknown' || call.read.kind === 'upgrade' || call.read.kind === 'admin')
  const blind = said.creates.length > 0 || isOpaqueCall || tx.operations.some((op) => op.type === 'invoke_host_function' && op.call.type === 'upload')
  // The called contract chooses how many events it writes, so a long list can hide any transfer or approval.
  const isCutShort = result.coverage.simulation === 'partial'
  const simulated = result.coverage.simulation === 'ok' && view !== undefined
  // The network runs the contract of a classic asset. Any other one can do anything under the name `transfer`, also with a right
  // it was given before, and only a simulation shows what. Setting up the contract of an asset or uploading code moves nothing.
  const isHidden = isCutShort || (!simulated && (isOpaqueCall || said.creates.some((item) => item.asset === null) || said.calls.some((call) => said.assetOf(call.contract) === call.contract)))
  const sum = (moves: { owner: string; asset: string; amount: bigint }[]) => moves.reduce((total, move) => (move.asset === XLM && move.owner === own ? total + move.amount : total), 0n)
  // Which assets a pool holds is not in the transaction, and neither is what is in a balance that is claimed.
  const isUnread = view === undefined ? mine('liquidity_pool_deposit') || mine('claim_claimable_balance') : view.unread
  const isAmountUnread = view === undefined ? mine('liquidity_pool_deposit') : view.spent === null
  const hasNamelessAdmin = said.calls.some((call) => call.read.kind === 'admin' && call.read.to === null)
  return {
    // The check read the accounts, so its amount also has what leaves another account that the wallet has a key for.
    value: mine('account_merge') || result.reasons.some((item) => item.code === 'stellar_account_merge') ? 'all' : isAmountUnread || isHidden || (blind && !simulated) ? null : most(most(sum(said.moves), sum(said.allowed)), BigInt(view?.spent ?? '0')),
    targets: targets.list,
    // A signer on the account can move everything in it.
    unlimited: said.approvals.some((item) => item.unlimited) || view?.unlimited === true ||
      tx.operations.some((op) => op.type === 'set_options' && op.signer !== null && op.signer.weight > 0 && op.signer.key.id !== own),
    opaque: blind || input.isTemplate || input.unknownFields.length > 0,
    unread: input.isTemplate || input.unknownFields.length > 0 || isHidden || isUnread || hasHiddenSigner || hasNamelessAdmin,
  }
}
