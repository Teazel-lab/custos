import type { CheckResponse } from './types'
import { hexOf, isNumberLike, searchIn } from './mentions'
import { RIGHTS } from './messages'
import { collect as collectNear } from './near/facts'
import { intentsOf } from './near/message'
import { namesAccount, readInstruction, textsIn, type NearCall, type Texts } from './near/methods'
import type { ParsedNear } from './near/parse'
import { INTENTS, NEAR } from './near/tokens'
import type { SolanaPolicyView } from './solana/analyze'
import { base58Decode } from './solana/bytes'
import { analyze as analyzeStarknet } from './starknet/analyze'
import type { StarknetPolicyView } from './starknet/check'
import { feltHex } from './starknet/felt'
import type { StarknetTx } from './starknet/parse'
import { SN_STRK, starknetToken } from './starknet/tokens'
import { collect as collectStellar } from './stellar/facts'
import { contractOf, issuerOf, XLM } from './stellar/assets'
import type { ParsedStellar } from './stellar/parse'
import type { StellarPolicyView } from './stellar/check'
import { addressOf, encodeKey, keyBytes } from './stellar/strkey'
import { coinTypeOf, SUI_TYPE } from './sui/address'
import { collectFacts as collectSui, KNOWN_PACKAGES, SUI_FRAMEWORK } from './sui/facts'
import { pureAddress, pureAddresses, type SuiArgument, type SuiTransactionData } from './sui/tx'
import type { ParsedSui } from './sui/parse'
import type { SuiPolicyView } from './sui/check'
import { bodyReader, partiesOf, type TonBody } from './ton/body'
import { bitSearch, hexToBytes, type Cell } from './ton/cell'
import type { TonPolicyView } from './ton/check'
import type { ParsedTon, TonSend } from './ton/parse'
import { tonToken } from './ton/tokens'
import { evmHex } from './tron/address'
import { collectFacts as collectTron } from './tron/analyze'
import type { TronPolicyView } from './tron/check'
import { TRON_NOT_SIMULATED } from './tron/plain'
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
  /** Only who is paid in the end is not known. Nobody can get a right over the wallet there, so an allowance is no question. */
  unseen?: boolean
  /**
   * Whether an address stands in a part that Custos has in hand and that names no party by itself: the data of a call it does not
   * decode, or a payment between others in the simulation. Only a blocklist asks, because it says nothing about anybody else.
   */
  mentions: (address: string) => boolean
}

type Seen = Pick<CheckResponse, 'simulation'>
/** `partial`: the simulation ran, and Custos did not read all of it. The called contract can cause that, so what was not read counts against it. */
type Simulated = Seen & { coverage: { simulation: string; notes?: string[] } }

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
    const known = this.list.find((target) => ids.every((item) => target.ids.includes(item)))
    if (known) {
      // What an allowlist has to name in one place, it has to name.
      if (!options.isBuiltin) delete known.isBuiltin
      return
    }
    this.list.push({ label: options.label ?? id, ids, ...(options.isBuiltin ? { isBuiltin: true as const } : {}) })
  }
}

/** The check resolves lookup tables and token account owners, so its own view is used. Without one nothing counts as read. */
export function solanaFacts(view: SolanaPolicyView | undefined): PolicyFacts {
  if (!view?.dark) return { value: null, targets: [], unlimited: false, opaque: true, unread: true, mentions: () => false }
  const { accounts, data } = view.dark
  const isInData = searchIn(data)
  return {
    value: view.value === null ? null : BigInt(view.value), targets: view.targets, unlimited: view.unlimited, opaque: view.opaque, unread: view.unread,
    mentions: (address) => accounts.includes(address) || isInData(hexOf(base58Decode(address)!), address),
  }
}

/** `view` is what the check saw in the events. Without it nothing in the simulation counts as read. */
export function starknetFacts(tx: StarknetTx, result: Simulated, view: StarknetPolicyView | undefined): PolicyFacts {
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
  // The calls also name who gets tokens that are pulled out of another wallet.
  for (const move of said.assetChanges) targets.add(move.to)
  for (const move of [...said.assetChanges, ...result.simulation.assetChanges]) {
    if (move.from !== own) continue
    targets.add(move.to)
    targets.add(move.asset, { isBuiltin: move.asset === SN_STRK })
  }
  // A call to the own account can change who controls it, and no event in a simulation says to whom.
  const isOwnCall = tx.calls.some((call) => call.to === own)
  const opaque = said.gaps.some((gap) => gap.kind === 'contract') || isOwnCall
  const stated = said.assetChanges.reduce((sum, move) => (move.asset === SN_STRK && move.from === own && move.to !== own ? sum + BigInt(move.amount) : sum), 0n)
  const simulated = result.coverage.simulation === 'ok'
  // The called contract chooses how long the trace gets, so one that was cut can hide any transfer or approval.
  const isCutTrace = result.coverage.simulation === 'partial'
  // A contract that is not a known token can do anything under the name `transfer`, and only a simulation shows what.
  const isBlind = opaque || tx.calls.some((call) => call.to !== own && !starknetToken(call.to))
  // One that reverted, or that no node ran, shows as little. The contract can also fail in a simulation on purpose.
  const isHidden = isCutTrace || (isBlind && (!simulated || view === undefined))
  const isDark = (call: StarknetTx['calls'][number]) => call.to === own || analyzeStarknet({ ...tx, calls: [call] }, { kind: 'unavailable' }).gaps.some((gap) => gap.kind === 'contract')
  const written = new Set(tx.calls.filter(isDark).flatMap((call) => call.calldata.map((felt) => feltHex(BigInt(felt)))))
  return {
    value: isHidden ? null : most(stated, simulated ? netOut(result, SN_STRK, own) : 0n),
    targets: targets.list, unlimited: approvals.some((item) => item.unlimited), opaque, unread: isHidden || isOwnCall,
    mentions: (address) => (written.has(address) && !isNumberLike(address)) || view?.named.includes(address) === true,
  }
}

const packageOf = (type: string): string | null => /^0x[0-9a-f]{64}(?=::)/.exec(type)?.[0] ?? null

/** The bytes say of what type this is: SUI that is split off the gas coin, or what a framework call gives, which names its types. */
function isTyped(tx: SuiTransactionData, argument: SuiArgument, steps = tx.commands.length): boolean {
  if (argument.kind === 'gas') return true
  if (argument.kind === 'input') return tx.inputs[argument.index]?.kind === 'withdrawal'
  const source = tx.commands[argument.index]
  // A result can only come from an earlier command, but the bytes are not checked for that.
  if (!source || steps <= 0) return false
  if (source.kind === 'split') return isTyped(tx, source.coin, steps - 1)
  return source.kind === 'publish' || (source.kind === 'moveCall' && KNOWN_PACKAGES.has(source.package))
}

/** The plain values behind an argument, in hex. A list can be put together one command earlier. */
function inputsOf(tx: SuiTransactionData, argument: SuiArgument): string[] {
  const read = (item: SuiArgument): string[] => { const input = item.kind === 'input' ? tx.inputs[item.index] : undefined; return input?.kind === 'pure' ? [hexOf(input.bytes)] : [] }
  const source = argument.kind === 'result' ? tx.commands[argument.index] : undefined
  return source?.kind === 'makeVec' ? source.elements.flatMap(read) : read(argument)
}

/** `view` is what the check saw, with nothing left out for length. Without it there is no amount, and nothing counts as read. */
export function suiFacts(input: ParsedSui, result: Simulated, view: SuiPolicyView | undefined): PolicyFacts {
  const { data } = input
  const own = data.sender
  const said = collectSui(data, { kind: 'unavailable' })
  const targets = new Targets(own)
  const token = (full: string) => {
    const type = coinTypeOf(full) ?? full
    const id = packageOf(type)
    targets.add(id, { label: type, isBuiltin: id !== null && KNOWN_PACKAGES.has(id) })
    // What is inside a container or an app's wrapper leaves with it. A blocklist can name it, and an allowlist goes by the outside.
    for (const inner of type.slice(66).match(/0x[0-9a-f]{64}(?=::)/g) ?? []) targets.add(inner, { label: type, isBuiltin: true })
  }
  const place = (to: string) => (/^0x[0-9a-f]{64}$/.test(to) ? targets.add(to) : undefined)
  for (const id of said.packages) targets.add(id)
  for (const to of said.sendsTo) targets.add(to)
  for (const { spender, coinType, app } of said.allowances) {
    targets.add(spender)
    if (app) token(app)
    if (coinType) token(coinType)
  }
  /** Addresses that a framework call gives a right to. Null for one that could not be read. */
  const named = said.calls.flatMap((call): (string | null)[] => {
    if (call.package !== SUI_FRAMEWORK) return []
    if (call.module === 'address_alias' && call.function === 'add') return [pureAddress(data, call.arguments[1])]
    if (call.module === 'address_alias' && call.function === 'replace_all') return pureAddresses(data, call.arguments[1]) ?? [null]
    return call.module === 'kiosk' && call.function === 'set_owner_custom' ? [pureAddress(data, call.arguments[2])] : []
  })
  for (const to of named) targets.add(to)
  for (const move of result.simulation.assetChanges) {
    if (move.from !== own) continue
    place(move.to)
    token(move.asset)
  }
  view?.parties.forEach(place)
  view?.types.forEach(token)
  const ran = result.coverage.simulation === 'ok'
  const simulated = ran && !isCut(result)
  // An app can do anything, and an object is only an id in the bytes. What it is, and who gets it, shows in the simulation alone.
  // What the commands themselves name is compared either way.
  if (!ran) {
    for (const type of said.coinTypes) token(type)
    for (const call of said.calls) if (KNOWN_PACKAGES.has(call.package)) call.typeArguments.forEach(token)
  }
  // An app gets its receivers as plain arguments. Those of a framework call were read above.
  const isInPlain = searchIn(data.commands.flatMap((command) => (command.kind !== 'moveCall' || KNOWN_PACKAGES.has(command.package) ? [] : command.arguments.flatMap((argument) => inputsOf(data, argument)))))
  const isBlind = !ran && (said.packages.length > 0 || (said.sendsTo.length > 0 && data.commands.some((command) => command.kind === 'transfer' && !command.objects.every((object) => isTyped(data, object)))))
  return {
    // A coin object is only an id in the bytes. What is in it shows in the simulation alone.
    value: simulated && view && view.spent !== null ? most(netOut(result, SUI_TYPE, own), BigInt(view.spent)) : null,
    targets: targets.list, unlimited: said.allowances.some((item) => item.cap === null) || result.simulation.approvals.some((item) => item.owner === own && item.unlimited),
    opaque: !simulated || said.packages.length > 0 || said.publishes || said.upgrades.length > 0,
    unread: isCut(result) || isBlind || result.coverage.simulation === 'partial' || view === undefined || view.isUnread || said.sendsTo.includes(null) || named.includes(null) ||
      said.allowances.some((item) => item.spender === null || item.coinType === null) || result.simulation.assetChanges.some((move) => move.from === own && move.to === 'unknown' && said.packages.length === 0),
    mentions: (address) => isInPlain(address),
  }
}

/** Where a contract type names whoever gets something. */
const NAMED_IN: Partial<Record<string, string>> = {
  TransferContract: 'to_address', TransferAssetContract: 'to_address', ParticipateAssetIssueContract: 'to_address', DelegateResourceContract: 'receiver_address',
  AccountCreateContract: 'account_address', TriggerSmartContract: 'contract_address',
}

/** `view` is what the check saw in the events. Without it nothing in the simulation counts as read. */
export function tronFacts({ tx }: ParsedTron, result: Simulated & { reasons: { code: string; message: string }[] }, view: TronPolicyView | undefined): PolicyFacts {
  const { owner, decoded, unread, type } = tx.contract
  const said = collectTron(tx, null)
  const targets = new Targets(owner)
  for (const address of said.parties.keys()) targets.add(address)
  for (const token of said.tokens) targets.add(token)
  for (const proxy of said.call?.proxies ?? []) targets.add(proxy)
  const approvals = result.simulation.approvals.filter((item) => item.owner === owner)
  for (const approval of approvals) {
    targets.add(approval.spender)
    targets.add(approval.token)
  }
  // An event can also hand over a contract of the wallet, or a right on one. Only the finding says to whom.
  for (const { code, message } of result.reasons) if (RIGHTS.has(code)) for (const address of message.match(/\bT[1-9A-HJ-NP-Za-km-z]{33}\b/g) ?? []) targets.add(address)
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
  // Some nodes leave events out. Then the ones that this very call must cause are missing too.
  const isPatchy = result.coverage.notes?.includes(TRON_NOT_SIMULATED) === true
  // The network refuses these without an address, and Custos has nobody to compare.
  const field = NAMED_IN[type]
  const isNameless = field !== undefined && tx.contract.value[field] === null
  // Only a simulation shows what a contract does that is not a known token, whatever name its function has.
  const isInCall = searchIn(said.call === null ? [] : [said.call.rest])
  const isBlind = said.call !== null && (!said.call.decoded || said.call.carries || !tronToken(tx.contract.value.contract_address as string))
  return {
    value: isRead && !isCutShort ? stated : null,
    targets: targets.list,
    unlimited: approvals.some((item) => item.unlimited) || said.approvals.some((item) => item.operator || (item.amount !== null && isTronUnlimited(item.token, item.amount))) ||
      // Whoever gets a permission on the account can take everything, not only one token.
      (type === 'AccountPermissionUpdateContract' && said.parties.size > 0),
    opaque: !isRead || hasTrc10 || (said.call !== null && (!said.call.decoded || said.call.carries)),
    unread: !isRead || isCut(result) || isCutShort || isNameless || (isBlind && (isPatchy || view === undefined || result.coverage.simulation !== 'ok')) || said.call?.reasons.some((reason) => reason.code === 'permit_batch_unreadable') === true,
    mentions: (address) => view?.named.includes(address) === true || isInCall(evmHex(address), address),
  }
}

/** Token operations that name everybody they concern. What a transfer hands on is a body of its own. */
const CLEAR: ReadonlySet<TonBody['kind']> = new Set(['jetton_transfer', 'jetton_burn', 'nft_transfer', 'ownership'])

/**
 * Nothing, or a text for people. The contract that gets anything else from a transfer decides what it means, also when it has the
 * shape of a token operation. An encrypted text is one only for a wallet, because any other contract can take it for data.
 */
const isNote = (body: TonBody, to: string | null, isStill: (address: string | null) => boolean): boolean => body.kind === 'empty' || body.kind === 'comment' || (body.kind === 'encrypted' && isStill(to))

/**
 * Nobody but the parties a message names can get anything of it: it pays a wallet or an address without code, or it moves a jetton
 * Custos knows to one. Any other contract can pass on what it gets, whatever the message says, and only a simulation shows to whom.
 */
function isPassive(send: TonSend, body: TonBody, master: string | undefined, isStill: (address: string | null) => boolean): boolean {
  if (!send.readable || send.init !== null || send.to === null && master === undefined) return false
  if (body.kind === 'empty' || body.kind === 'comment' || body.kind === 'encrypted') return isStill(send.to)
  if (body.kind !== 'jetton_transfer' && body.kind !== 'jetton_burn') return false
  if (master === undefined || !tonToken(master) || body.custom || (body.response !== null && !isStill(body.response))) return false
  // The receiver of a jetton only hears of it when GRAM is forwarded.
  return body.kind === 'jetton_burn' || (isNote(body.forward, body.to, isStill) && (body.forwardAmount === 0n || isStill(body.to)))
}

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
  // The GRAM in a message is known also when the token or the party in it is not.
  let isAmountUnread = input.unknownRequest || view?.unread === true
  // Whoever builds the request can keep it from being simulated, and the called app can make the simulation too long to read.
  if (view?.trace === 'partial') unread = true
  const isStill = (address: string | null) => address === own || view?.passive?.includes(address ?? '') === true
  // Without a simulation nobody knows whom a contract pays on. It cannot take a right: only the wallet itself gives one, in its request.
  let unseen = false
  /** Bodies with something in them that Custos does not decode. The receiver of a swap can be in there. */
  const dark: Cell[] = input.deploy === null ? [] : [input.deploy.root]
  for (const send of input.sends) {
    const body = read(send.body)
    // The data of a new contract can name whoever it pays.
    if (send.init !== null) dark.push(send.init.root)
    if (view?.trace !== 'ok' && !isPassive(send, body, send.master ?? masters.get(send.to ?? ''), isStill)) unseen = true
    if (!send.readable) {
      unread = isAmountUnread = true
      continue
    }
    if (send.to !== own) {
      value += send.value
      if (send.mode !== null && (send.mode & 128) !== 0) all = true
    }
    // A note of a token, or a batch, only means something to the own wallet, and what is in a batch was read as messages of its own.
    const isClear = CLEAR.has(body.kind) || isNote(body, send.to, isStill) || (send.to === own && (body.kind === 'notice' || body.kind === 'highload_batch'))
    const isHandedOn = 'forward' in body && !isNote(body.forward, body.to, isStill)
    // Only the token knows what its custom payload means. In a burn it can name who gets the funds, as with the TON bridge.
    const hasCustom = 'custom' in body && body.custom
    if (send.extra.length > 0 || send.init !== null || !isClear || isHandedOn || hasCustom) opaque = true
    if (send.body !== null && (!isClear || isHandedOn || hasCustom || body.kind === 'encrypted')) dark.push(send.body)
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
    for (const party of [...partiesOf(body), ...('forward' in body ? partiesOf(body.forward) : [])]) targets.add(party)
    if ((body.kind === 'jetton_transfer' || body.kind === 'nft_transfer') && body.to === null) unread = isAmountUnread = true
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
  const isInBody = bitSearch(dark)
  return {
    value: all ? 'all' : isAmountUnread ? null : value, targets: targets.list, unlimited, opaque, unread, unseen,
    // The address is the workchain, a colon and the 32 bytes that a cell has.
    mentions: (address) => view?.named?.includes(address) === true || (!isNumberLike(address.slice(-64)) && isInBody(hexToBytes(address.slice(-64)))),
  }
}

/** The call names somebody, by what its method is for, and Custos could not read who. */
function isPartyUnread(call: NearCall): boolean {
  if (call.kind === 'unknown') return call.like
  if (call.kind === 'ownership') return call.to === null
  // What goes to NEAR Intents is credited to whoever the message names, and an empty one stands for the sender.
  if (call.kind === 'ft_transfer' && call.to === INTENTS && call.msg) return readInstruction(call.to, call.msg).creditedTo === null
  return call.kind === 'admin'
}

export function nearFacts(input: ParsedNear, result: Seen): PolicyFacts {
  const own = input.signer
  const targets = new Targets(own)
  if (input.message) {
    // A plain login text moves nothing. An order for NEAR Intents moves tokens Custos only partly lists.
    const isOrder = intentsOf(input.message.message) !== null
    for (const move of result.simulation.assetChanges) if (move.from === own) targets.add(move.to)
    return { value: isOrder ? null : 0n, targets: targets.list, unlimited: result.simulation.approvals.some((item) => item.unlimited), opaque: isOrder, unread: isOrder, mentions: () => false }
  }
  const said = collectNear(input)
  // A wallet can read something in a field that Custos does not know.
  const isUnknown = input.unknownFields.length > 0
  let [all, opaque, unread] = [false, isUnknown, isUnknown]
  /** What stands in the arguments of the calls that Custos does not decode in full. */
  const texts: Texts['list'] = []
  for (const unit of said.units) {
    if (unit.signer !== own && unit.signer !== null) continue
    targets.add(unit.receiver)
    for (const { action, call } of unit.steps) {
      if (action.type === 'DeleteAccount') all = true
      if (action.type === 'DeployContract' || action.type === 'DeployGlobalContract' || action.type === 'UseGlobalContract' || action.type === 'UniversalStateInit' || action.type === 'DeterministicStateInit') opaque = true
      if (action.type === 'AddKey' && action.permission.call === null) opaque = true
      if (call && (call.kind === 'unknown' || call.kind === 'swap' || call.kind === 'admin' || ('msg' in call && call.msg !== null && call.msg !== ''))) {
        opaque = true
        if (action.type === 'FunctionCall') {
          const { list, isCut } = textsIn(action.args)
          for (const item of list) texts.push(item)
          if (isCut) unread = true
        }
      }
      // Whoever the storage is paid for can take that NEAR out again.
      if (call?.kind === 'storage_deposit') targets.add(call.account)
      if (call && isPartyUnread(call)) unread = true
    }
  }
  for (const id of said.parties.keys()) targets.add(id)
  for (const token of said.tokens) targets.add(token)
  // What is unwrapped is never taken off: the transactions of one request run on their own, and an unwrap can fail while the rest goes on.
  let value = said.deposited.get(own) ?? 0n
  for (const move of said.moves) if (move.asset === NEAR && move.owner === own) value += move.amount
  return {
    value: all ? 'all' : value, targets: targets.list,
    unlimited: said.approvals.some((item) => item.unlimited && (item.owner === own || item.owner === '')), opaque, unread,
    mentions: (address) => namesAccount(texts, address),
  }
}

/** The characters of a Stellar address that only its key decides. They are the same in the form with an id (M... and W...), which goes to the same account. */
const KEY_PART = [1, 52] as const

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
  const isInArguments = searchIn(view?.data ?? [])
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
    mentions: (address) => view !== undefined && (view.named.includes(address) || isInArguments(hexOf(keyBytes(address)), address.slice(...KEY_PART))),
  }
}
