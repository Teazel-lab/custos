import { coinTypeOf, isCoinObject, isStructType, SUI_TYPE } from './address'
import type { ObjectChange, SuiEffects, SuiOutcome } from './rpc'
import { littleEndian, pureAddress, pureBytes, type SuiArgument, type SuiCommand, type SuiTransactionData } from './tx'

/**
 * What a transaction does, read from its commands and from the simulated effects. No judgement here (analyze.ts) and
 * no network.
 */

const system = (id: string) => `0x${id.padStart(64, '0')}`
/**
 * Framework packages, from SYSTEM_PACKAGE_ADDRESSES in the official source
 * (github.com/MystenLabs/sui, crates/sui-types/src/lib.rs): 0x1 Move standard library, 0x2 Sui framework, 0x3 Sui
 * system. 0x5 is the system state object, not a package. Two more system packages are left out on purpose: 0xb (the
 * native bridge, which sends coins to an address on another chain that Custos cannot see) and 0xdee9 (DeepBook V2).
 */
export const MOVE_STDLIB = system('1')
export const SUI_FRAMEWORK = system('2')
export const SUI_SYSTEM = system('3')
export const KNOWN_PACKAGES: ReadonlySet<string> = new Set([MOVE_STDLIB, SUI_FRAMEWORK, SUI_SYSTEM])

export const STAKED_SUI = `${SUI_SYSTEM}::staking_pool::StakedSui`
const FUNGIBLE_STAKED_SUI = `${SUI_SYSTEM}::staking_pool::FungibleStakedSui`
/** A dynamic field: what a bag or a table stores is held in one of these, or owned by one. */
const FIELD = `${SUI_FRAMEWORK}::dynamic_field::Field<`
/** Framework containers. Whoever holds one can take out what is inside, and anyone can when it is shared. A kiosk is not one: it is shared by design and only its KioskOwnerCap opens it. */
const CONTAINERS = ['bag::Bag', 'object_bag::ObjectBag', 'table::Table<', 'object_table::ObjectTable<', 'linked_table::LinkedTable<'].map((name) => `${SUI_FRAMEWORK}::${name}`)
/** Framework calls that create new units of a coin. The first type argument is the coin. */
const MINTS = new Set(['coin::mint', 'coin::mint_balance', 'coin::mint_and_transfer', 'balance::increase_supply'])
/** Framework calls that hand something to an address, by the index of that address in the arguments. */
const FRAMEWORK_SENDS: Readonly<Record<string, number>> = {
  'transfer::public_transfer': 1, 'coin::send_funds': 1, 'balance::send_funds': 1, 'token::transfer': 1,
  'pay::split_and_transfer': 2, 'pay::join_vec_and_transfer': 1, 'coin::mint_and_transfer': 2,
}
/** Framework modules whose first type argument is a coin type. */
const COIN_MODULES = new Set(['coin', 'balance', 'pay', 'token', 'coin_registry'])

/** Framework objects that carry rights over a package, a coin or a kiosk. */
const FRAMEWORK_CAPS: readonly [prefix: string, power: string][] = [
  [`${SUI_FRAMEWORK}::package::UpgradeCap`, 'replace the code of a package you control'],
  [`${SUI_FRAMEWORK}::package::Publisher`, 'act as the publisher of a package you control'],
  [`${SUI_FRAMEWORK}::coin::TreasuryCap<`, 'mint new coins without limit'],
  [`${SUI_FRAMEWORK}::coin::DenyCap`, 'block addresses from using a coin'],
  [`${SUI_FRAMEWORK}::coin_registry::MetadataCap<`, 'change the name and details of a coin'],
  [`${SUI_FRAMEWORK}::kiosk::KioskOwnerCap`, 'take or sell everything in your kiosk'],
  [`${SUI_FRAMEWORK}::kiosk::PurchaseCap<`, 'buy an item from your kiosk at the price set here'],
  [`${SUI_FRAMEWORK}::token::TokenPolicyCap<`, 'change the rules of a token you control'],
  [`${SUI_FRAMEWORK}::transfer_policy::TransferPolicyCap<`, 'change the trading rules and take the fees of an NFT collection'],
]
/** AdminCap, OwnerCap, TreasuryCapability... By Sui convention a capability object is named this way. */
const CAP_NAME = /(?:Cap|Capability)(?:V?\d+)?$/

/** What holding the object lets someone do, or null when it is not a capability object. */
export function authorityOf(type: string): { power: string; framework: boolean } | null {
  const known = FRAMEWORK_CAPS.find(([prefix]) => type.startsWith(prefix))
  if (known) return { power: known[1], framework: true }
  const name = (type.split('<')[0] as string).split('::')[2] ?? ''
  return CAP_NAME.test(name) ? { power: 'control an app or its assets', framework: false } : null
}

export type Call = Extract<SuiCommand, { kind: 'moveCall' }>

export interface Allowance {
  coinType: string | null
  /** Null when it is computed inside the transaction. */
  spender: string | null
  /** The lifetime cap in base units. Null when there is none, or it could not be read. */
  cap: bigint | null
  capKnown: boolean
}

export interface Leaving {
  id: string
  type: string
  how: 'sent' | 'shared' | 'frozen' | 'stored' | 'destroyed'
  /** Set when `how` is `sent`. */
  to: string | null
  /** The type of the container it went out in, or null when it went out on its own. */
  via: string | null
  /** SUI held by a 0x3::staking_pool::StakedSui. Zero for anything else. */
  principal: bigint
}

export interface Gain {
  owner: string
  coinType: string
  amount: bigint
}

export interface Facts {
  calls: Call[]
  /** Packages called that are not part of the Sui framework. */
  packages: string[]
  publishes: boolean
  upgrades: string[]
  allowances: Allowance[]
  /** Addresses other than the sender that a transfer command names. Null stands for one that could not be read. */
  sendsTo: (string | null)[]
  /** Withdrawals that take from another address's balance. */
  foreignFunders: string[]
  effects: SuiEffects | null
  /** Net change per coin type for the sender, with the gas fee taken out. */
  flows: Map<string, bigint>
  /** Coins that arrive at any other address. */
  gains: Gain[]
  /** Change in the SUI the sender holds as StakedSui: positive when they stake, negative when stake is redeemed or goes away. */
  stakeDelta: bigint
  /** SUI the sender held before in the StakedSui objects this transaction touches. */
  stakeBefore: bigint
  leaving: Leaving[]
  /** Coins put in a container that goes to another address, or that is shared (`to` is null). */
  packed: { coinType: string; to: string | null }[]
  /** Coin types a framework call mints. */
  minted: string[]
  /** Coin types that need a GoPlus record, most important first. SUI is the native coin and is not listed. */
  coinTypes: string[]
  /** Type arguments of app calls that may be coins. Worth a look, but no record for them is not a gap by itself. */
  maybeCoins: string[]
}

export function collectFacts(tx: SuiTransactionData, outcome: SuiOutcome): Facts {
  const { sender } = tx
  const calls = tx.commands.filter((command): command is Call => command.kind === 'moveCall')
  const sendsTo = new Set<string | null>()
  for (const command of tx.commands) {
    let recipient: SuiArgument | undefined
    if (command.kind === 'transfer') recipient = command.recipient
    else if (command.kind === 'moveCall' && command.package === SUI_FRAMEWORK) recipient = command.arguments[FRAMEWORK_SENDS[`${command.module}::${command.function}`] ?? -1]
    if (recipient) sendsTo.add(recipientOf(tx, recipient))
  }
  sendsTo.delete(sender)
  const allowances = calls.flatMap((call) => readAllowance(tx, call))
  const effects = outcome.kind === 'ok' ? outcome.effects : null
  const facts: Facts = {
    calls,
    packages: [...new Set(calls.map((call) => call.package).filter((id) => !KNOWN_PACKAGES.has(id)))],
    publishes: tx.commands.some((command) => command.kind === 'publish'),
    upgrades: [...new Set(tx.commands.flatMap((command) => (command.kind === 'upgrade' ? [command.package] : [])))],
    allowances,
    sendsTo: [...sendsTo],
    foreignFunders: [...new Set(tx.inputs.flatMap((input) => (input.kind === 'withdrawal' && input.funder && input.funder !== sender ? [input.funder] : [])))],
    effects,
    flows: new Map(),
    gains: [],
    stakeDelta: 0n,
    stakeBefore: 0n,
    leaving: [],
    packed: [],
    minted: [...new Set(calls.flatMap((call) => (call.package === SUI_FRAMEWORK && MINTS.has(`${call.module}::${call.function}`) && call.typeArguments[0] ? [call.typeArguments[0]] : [])))],
    coinTypes: [],
    maybeCoins: [],
  }
  if (effects?.success) readEffects(tx, effects, facts)
  collectCoinTypes(tx, facts)
  return facts
}

function readEffects(tx: SuiTransactionData, effects: SuiEffects, facts: Facts): void {
  const { sender } = tx
  for (const change of effects.balances) {
    // The gas owner's SUI change includes the fee. Without it, what is left is what the transaction moved.
    const amount = change.coinType === SUI_TYPE && change.owner === tx.gas.owner ? change.amount + effects.gas : change.amount
    if (amount === 0n) continue
    if (change.owner === sender) facts.flows.set(change.coinType, (facts.flows.get(change.coinType) ?? 0n) + amount)
    else if (amount > 0n) facts.gains.push({ owner: change.owner, coinType: change.coinType, amount })
  }
  const where = tracer(effects.objects, sender)
  const converted = stakeConverted(effects.objects, facts.calls, sender)
  for (const change of effects.objects) {
    const leaving = leavingObject(change, sender, facts.sendsTo, where)
    if (leaving) facts.leaving.push(leaving)
    const { before, after } = change
    if (before?.type === STAKED_SUI && before.owner.address === sender) {
      if (!(change.deleted && converted)) facts.stakeBefore += before.principal ?? 0n
    } else if (leaving && !change.created) {
      // Stake taken out of the sender's kiosk or container and sent away was theirs too.
      facts.stakeBefore += leaving.principal
    }
    if (after?.type === STAKED_SUI && after.owner.address === sender) facts.stakeDelta += after.principal ?? 0n
  }
  facts.stakeDelta -= facts.stakeBefore
  for (const change of effects.objects) readStored(change, where, facts)
}

/** How much of a coin leaves the wallet, or 0. SUI the sender stakes for themselves is still theirs, and stake they lose is SUI that leaves. */
export function outflow(facts: Facts, type: string): bigint {
  const net = (facts.flows.get(type) ?? 0n) + (type === SUI_TYPE ? facts.stakeDelta : 0n)
  return net < 0n ? -net : 0n
}

export function outflows(facts: Facts): [type: string, amount: bigint][] {
  return [...new Set([...facts.flows.keys(), SUI_TYPE])].map((type): [string, bigint] => [type, outflow(facts, type)]).filter(([, amount]) => amount > 0n)
}

/** StakedSui turned into FungibleStakedSui that the sender keeps is not a loss. It has no `principal` to count. */
function stakeConverted(objects: ObjectChange[], calls: Call[], sender: string): boolean {
  const system = calls.filter((call) => call.package === SUI_SYSTEM).map((call) => call.function)
  if (!system.includes('convert_to_fungible_staked_sui') || system.some((name) => name.startsWith('request_withdraw_stake'))) return false
  const after = objects.filter((change) => change.after?.type === FUNGIBLE_STAKED_SUI)
  return after.length > 0 && after.every((change) => change.after?.owner.address === sender)
}

/** Where an object is after the transaction. */
interface Spot {
  how: 'sent' | 'shared' | 'frozen' | 'stored'
  to: string | null
  via: string | null
  /** The container it is in was made here, or was the sender's. */
  fresh: boolean
}
type Trace = (change: ObjectChange) => Spot

export function isContainer(type: string | null): boolean {
  return type !== null && CONTAINERS.some((name) => (name.endsWith('<') ? type.startsWith(name) : type === name))
}

/** True when `inner` is one of the type arguments of `type`, at any depth. */
function mentions(type: string, inner: string): boolean {
  for (let at = type.indexOf(inner, 1); at > 0; at = type.indexOf(inner, at + 1)) {
    if ('<,'.includes(type[at - 1] as string) && ',>'.includes(type[at + inner.length] ?? '-')) return true
  }
  return false
}

/**
 * Follows an object to the address or shared object that controls it in the end. An object in an ObjectBag is owned by
 * a field that the bag owns. An object in a Bag is wrapped: it disappears, and a field with its type inside appears.
 */
function tracer(objects: ObjectChange[], sender: string): Trace {
  const byId = new Map(objects.map((change) => [change.id, change]))
  const byType = new Map<string, ObjectChange | null>()
  const isForeign = (root: ObjectChange) => root.after?.owner.kind === 'address' && root.after.owner.address !== sender
  const isOpen = (root: ObjectChange) => root.after?.owner.kind === 'shared' && isContainer(root.after.type)
  const isFresh = (root: ObjectChange) => root.created || root.before?.owner.address === sender
  const worst = (roots: (ObjectChange | null)[]) => {
    const found = roots.filter((root): root is ObjectChange => root !== null)
    return found.find(isForeign) ?? found.find(isOpen) ?? found[0] ?? null
  }
  // A container inside another container is not listed by the node, so the trail ends there. If the transaction touches a
  // container that someone else ends up with, or that is shared, that is where the trail is taken to lead.
  const lost = worst(objects.filter((change) => isContainer(change.after?.type ?? null) && (isForeign(change) || isOpen(change))))

  const rootOf = (change: ObjectChange): ObjectChange | null => {
    let at = change
    for (const seen = new Set<ObjectChange>(); at.after?.owner.kind === 'object'; ) {
      if (seen.has(at)) return null
      seen.add(at)
      const parent = at.after.owner.parent === null ? undefined : byId.get(at.after.owner.parent)
      if (!parent) return lost
      at = parent
    }
    return at.after ? at : holderOf(at.before?.type ?? null)
  }
  const holderOf = (type: string | null): ObjectChange | null => {
    if (type === null) return lost
    const known = byType.get(type)
    if (known !== undefined) return known
    byType.set(type, null)
    const holders = objects.filter((change) => change.after?.type && mentions(change.after.type, type))
    const root = holders.length > 0 ? worst(holders.map(rootOf)) : lost
    byType.set(type, root)
    return root
  }

  return (change) => {
    const root = rootOf(change)
    const via = root && root !== change ? root.after?.type ?? null : null
    const fresh = root !== null && isFresh(root)
    if (root && isForeign(root)) return { how: 'sent', to: root.after?.owner.address ?? null, via, fresh }
    if (root && (root === change ? root.after?.owner.kind === 'shared' : isOpen(root))) return { how: 'shared', to: null, via, fresh }
    return { how: root === change && change.after?.owner.kind === 'immutable' ? 'frozen' : 'stored', to: null, via: null, fresh }
  }
}

/** An object the sender had, or took out of something they control, that is not theirs afterwards. Coins are counted by balance instead. */
function leavingObject(change: ObjectChange, sender: string, sendsTo: (string | null)[], where: Trace): Leaving | null {
  const { before, after } = change
  const type = before?.type ?? after?.type ?? null
  if (type === null || isCoinObject(type) || type.startsWith(FIELD) || after?.owner.address === sender) return null
  const principal = type === STAKED_SUI ? after?.principal ?? before?.principal ?? 0n : 0n
  const mine = before?.owner.address === sender
  if (after === null && change.deleted) {
    // Using up a receipt or a position is normal. Destroying a capability is worth saying.
    return mine && authorityOf(type) ? { id: change.id, type, how: 'destroyed', to: null, via: null, principal } : null
  }
  const { how, to, via, fresh } = where(change)
  const item: Leaving = { id: change.id, type, how, to, via, principal }
  if (mine) return item
  if (how !== 'sent' && how !== 'shared') return null
  // A capability or stake made here and given away.
  if (change.created) return authorityOf(type)?.framework === true || type === STAKED_SUI ? item : null
  // Taken out of a kiosk or another object, and then sent or put in a container that goes out.
  if (before !== null && before.owner.kind !== 'object') return null
  const moved = fresh || after?.owner.kind !== 'object' || before?.owner.parent !== after.owner.parent
  const named = how === 'shared' ? via !== null : sendsTo.includes(to) || sendsTo.includes(null)
  return moved && named ? item : null
}

/** What a field or a stored coin says about a container that goes out: which coins are in it, and any capability made here, which the node does not list on its own. */
function readStored(change: ObjectChange, where: Trace, facts: Facts): void {
  const type = change.after?.type
  if (!type || change.after?.owner.kind !== 'object') return
  const isField = type.startsWith(FIELD)
  const value = isField ? storedType(lastArgument(type)) : type
  const coinType = coinTypeOf(value)
  const isCap = isField && authorityOf(value)?.framework === true
  if (!coinType && !isCap) return
  const { how, to, via, fresh } = where(change)
  if (how !== 'sent' && how !== 'shared') return
  if (coinType && (fresh || how === 'shared') && !facts.packed.some((item) => item.coinType === coinType && item.to === to)) facts.packed.push({ coinType, to })
  if (isCap && (change.created || (fresh && how === 'sent')) && !facts.leaving.some((item) => item.type === value && item.how === how && item.to === to)) {
    facts.leaving.push({ id: change.id, type: value, how, to, via, principal: 0n })
  }
}

/** What a stored value holds, past the vectors, options and list nodes of the framework around it. */
function storedType(type: string): string {
  let value = type
  while (value.endsWith('>') && !coinTypeOf(value) && !authorityOf(value) && (value.startsWith('vector<') || KNOWN_PACKAGES.has(value.split('::')[0] as string))) value = lastArgument(value)
  return value
}

/** The last type argument, which is V of 0x2::dynamic_field::Field<K,V>. */
function lastArgument(type: string): string {
  let depth = 0
  for (let i = type.length - 2; i > 0; i--) {
    if (type[i] === '>') depth++
    else if (type[i] === '<') depth--
    if (depth < 0 || (depth === 0 && type[i] === ',')) return type.slice(i + 1, -1)
  }
  return type
}

/** The address a transfer names. 0x2::tx_context::sender called in the transaction is always the sender. */
function recipientOf(tx: SuiTransactionData, argument: SuiArgument): string | null {
  const source = argument.kind === 'result' && !argument.nested ? tx.commands[argument.index] : undefined
  if (source?.kind === 'moveCall' && source.package === SUI_FRAMEWORK && source.module === 'tx_context' && source.function === 'sender') return tx.sender
  return pureAddress(tx, argument)
}

function collectCoinTypes(tx: SuiTransactionData, facts: Facts): void {
  const types = new Set<string>()
  const add = (type: string | null | undefined) => {
    if (type && type !== SUI_TYPE && isStructType(type)) types.add(type)
  }
  for (const [type, amount] of facts.flows) if (amount > 0n) add(type)
  for (const allowance of facts.allowances) add(allowance.coinType)
  for (const [type, amount] of facts.flows) if (amount < 0n) add(type)
  for (const input of tx.inputs) if (input.kind === 'withdrawal') add(input.coinType)
  for (const change of facts.effects?.objects ?? []) {
    for (const state of [change.before, change.after]) if (state?.type && state.owner.address === tx.sender) add(coinTypeOf(state.type))
  }
  const maybe = new Set<string>()
  for (const command of tx.commands) {
    const args = command.kind === 'moveCall' ? command.typeArguments : command.kind === 'makeVec' && command.type ? [command.type] : []
    for (const arg of args) add(coinTypeOf(arg))
    if (command.kind !== 'moveCall') continue
    if (command.package === SUI_FRAMEWORK && COIN_MODULES.has(command.module)) add(command.typeArguments[0])
    if (!KNOWN_PACKAGES.has(command.package)) for (const arg of args) if (isStructType(arg) && arg !== SUI_TYPE && !coinTypeOf(arg)) maybe.add(arg)
  }
  facts.coinTypes = [...types]
  facts.maybeCoins = [...maybe].filter((type) => !types.has(type))
}

/**
 * 0x2::allowance::new<Balance<C>>(name, spender, lifetime_cap, start, expiration, rate_limit) and propose_for_app, which
 * takes the same arguments. The funder is always the sender. It is Sui's version of an ERC-20 approval.
 */
function readAllowance(tx: SuiTransactionData, call: Call): Allowance[] {
  if (call.package !== SUI_FRAMEWORK || call.module !== 'allowance' || (call.function !== 'new' && call.function !== 'propose_for_app')) return []
  const spender = pureAddress(tx, call.arguments[1])
  if (spender === tx.sender) return []
  const cap = readOption(tx, call.arguments[2])
  return [{ coinType: coinTypeOf(call.typeArguments[0] ?? ''), spender, cap: cap ?? null, capKnown: cap !== undefined }]
}

/** An Option<u256> argument, sent as a pure value or built with 0x1::option. Null is none. Undefined could not be read. */
function readOption(tx: SuiTransactionData, argument: SuiArgument | undefined): bigint | null | undefined {
  const pure = pureBytes(tx, argument)
  if (pure) {
    if (pure.length === 1 && pure[0] === 0) return null
    return pure.length === 33 && pure[0] === 1 ? littleEndian(pure.subarray(1)) : undefined
  }
  const source = argument?.kind === 'result' ? tx.commands[argument.index] : undefined
  if (source?.kind !== 'moveCall' || source.package !== MOVE_STDLIB || source.module !== 'option') return undefined
  if (source.function === 'none') return null
  const value = source.function === 'some' ? pureBytes(tx, source.arguments[0]) : null
  return value?.length === 32 ? littleEndian(value) : undefined
}
