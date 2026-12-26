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
export const FUNGIBLE_STAKED_SUI = `${SUI_SYSTEM}::staking_pool::FungibleStakedSui`
/** A dynamic field: what a bag or a table stores is held in one of these, or owned by one. */
const FIELD = `${SUI_FRAMEWORK}::dynamic_field::Field<`
/** Framework containers. Whoever holds one can take out what is inside, and anyone can when it is shared. A kiosk is not one: it is shared by design and only its KioskOwnerCap opens it. */
const CONTAINERS = ['bag::Bag', 'object_bag::ObjectBag', 'table::Table<', 'object_table::ObjectTable<', 'linked_table::LinkedTable<', 'versioned::Versioned'].map((name) => `${SUI_FRAMEWORK}::${name}`)
const UPGRADE_CAP = `${SUI_FRAMEWORK}::package::UpgradeCap`
export const TREASURY_CAP = `${SUI_FRAMEWORK}::coin::TreasuryCap<`
/** Capability objects that a public framework call deletes and turns into another object with the same rights. An app can make that call and keep the new object, and nothing in the effects shows it. */
const CONVERTS: readonly [prefix: string, call: string][] = [[TREASURY_CAP, 'treasury_into_supply'], [`${SUI_FRAMEWORK}::coin::DenyCap<`, 'migrate_regulated_currency_to_v2']]
/** Framework calls that use up a capability object for good, by the start of its type. */
const ENDS: Readonly<Record<string, string>> = {
  'package::make_immutable': UPGRADE_CAP, 'package::burn_publisher': `${SUI_FRAMEWORK}::package::Publisher`,
  'coin_registry::delete_metadata_cap': `${SUI_FRAMEWORK}::coin_registry::MetadataCap<`,
}
const KIOSK = `${SUI_FRAMEWORK}::kiosk::Kiosk`
const KIOSK_CAP = `${SUI_FRAMEWORK}::kiosk::KioskOwnerCap`
/** The field a kiosk keeps the price of a listed item in. */
const LISTING_FIELD = `${FIELD}${SUI_FRAMEWORK}::kiosk::Listing,`
/** Framework calls that create new units of a coin. The first type argument is the coin. */
const MINTS = new Set(['coin::mint', 'coin::mint_balance', 'coin::mint_and_transfer', 'balance::increase_supply', 'token::mint'])
/** Framework calls that hand something to an address, by the index of that address in the arguments. */
const FRAMEWORK_SENDS: Readonly<Record<string, number>> = {
  'transfer::public_transfer': 1, 'coin::send_funds': 1, 'balance::send_funds': 1, 'token::transfer': 1,
  'pay::split_and_transfer': 2, 'pay::join_vec_and_transfer': 1, 'coin::mint_and_transfer': 2, 'sui::transfer': 1,
  'transfer::public_party_transfer': 1, 'coin_regulation::transfer_seize_auth': 1,
}
/** System calls that turn stake back into SUI. */
const REDEEMS = new Set(['request_withdraw_stake', 'request_withdraw_stake_non_entry', 'redeem_fungible_staked_sui'])
/** Kiosk calls that offer an item for sale. */
export const KIOSK_LISTS: ReadonlySet<string> = new Set(['list', 'place_and_list', 'list_with_purchase_cap'])
/** Kiosk calls that put something in a kiosk, or open it up, under the KioskOwnerCap in their second argument. */
const KIOSK_WRITES = new Set(['place', 'lock', 'place_and_list', 'profits_mut', 'uid_mut_as_owner', 'borrow_mut', 'borrow_val'])
/** Framework modules whose structs are records, not something a wallet can own. */
const DATA_MODULES = new Set(['object', 'config', 'accumulator', 'deny_list', 'coin_regulation', 'url'])
/** Framework calls that pay out SUI held by a kiosk or a transfer policy of the caller. */
const PAYOUTS = new Set(['kiosk::withdraw', 'kiosk::close_and_withdraw', 'kiosk::profits_mut', 'transfer_policy::withdraw', 'transfer_policy::destroy_and_withdraw'])
/** Framework modules that store values, and the calls that take one out. The value is one of the type arguments. */
const STORES = new Set(['bag', 'object_bag', 'table', 'object_table', 'table_vec', 'linked_table', 'versioned', 'borrow', 'dynamic_field', 'dynamic_object_field', 'kiosk'])
const TAKES = /^(?:remove|pop|swap_remove|destroy|take)/
/** Framework modules whose first type argument is a coin type. */
const COIN_MODULES = new Set(['coin', 'balance', 'pay', 'token', 'coin_registry'])

/**
 * Framework objects that carry rights over a package, a coin or a kiosk. `open` marks the ones that work by reference:
 * a frozen object can be read by anyone, so freezing one of these hands its rights to everyone.
 */
const FRAMEWORK_CAPS: readonly [prefix: string, power: string, open: boolean][] = [
  [`${SUI_FRAMEWORK}::package::UpgradeCap`, 'replace the code of a package you control', false],
  [`${SUI_FRAMEWORK}::package::Publisher`, 'act as the publisher of a package you control', true],
  [`${SUI_FRAMEWORK}::coin::TreasuryCap<`, 'mint new coins without limit', false],
  [`${SUI_FRAMEWORK}::balance::Supply<`, 'mint new coins without limit', false],
  [`${SUI_FRAMEWORK}::coin::DenyCap`, 'block addresses from using a coin', false],
  [`${SUI_FRAMEWORK}::coin_regulation::ComplianceCap<`, 'freeze addresses and seize a coin from them', false],
  [`${SUI_FRAMEWORK}::coin_regulation::SeizeAuth<`, 'seize a coin from a frozen address', false],
  [`${SUI_FRAMEWORK}::coin_registry::MetadataCap<`, 'change the name and details of a coin', true],
  [`${SUI_FRAMEWORK}::display_registry::DisplayCap<`, 'change how your objects are shown', true],
  [`${SUI_FRAMEWORK}::kiosk::KioskOwnerCap`, 'take or sell everything in your kiosk', true],
  [`${SUI_FRAMEWORK}::kiosk::PurchaseCap<`, 'buy an item from your kiosk at the price set here', false],
  [`${SUI_FRAMEWORK}::token::TokenPolicyCap<`, 'change the rules of a token you control', true],
  [`${SUI_FRAMEWORK}::transfer_policy::TransferPolicyCap<`, 'change the trading rules and take the fees of an NFT collection', true],
]
/** AdminCap, OwnerCap, TreasuryCapability... By Sui convention a capability object is named this way. */
const CAP_NAME = /(?:Cap|Capability)(?:V?\d+)?$/

export interface Authority {
  power: string
  framework: boolean
  /** Anyone can use it once it is frozen. */
  open: boolean
}

/** What holding the object lets someone do, or null when it is not a capability object. */
export function authorityOf(type: string): Authority | null {
  const known = FRAMEWORK_CAPS.find(([prefix]) => type.startsWith(prefix))
  if (known) return { power: known[1], framework: true, open: known[2] }
  const [address, , name] = (type.split('<')[0] as string).split('::')
  return CAP_NAME.test(name ?? '') ? { power: 'control an app or its assets', framework: KNOWN_PACKAGES.has(address as string), open: true } : null
}

/** The same for a container or an app's wrapper whose type says that it holds capability objects, such as Table<u64, UpgradeCap> or app::Box<UpgradeCap>. */
export function authorityIn(type: string): Authority | null {
  return authorityOf(type) ?? (isContainer(type) ? authorityOf(storedType(type)) : authorityOf(wrappedCaps(type)[0] ?? ''))
}

/** The framework capability types named in the type arguments of an app's object, at any depth. */
function wrappedCaps(type: string): string[] {
  if (isFramework(type)) return []
  return typeArguments(type).flatMap((inner) => (authorityOf(inner)?.framework ? [inner] : wrappedCaps(inner)))
}

export type Call = Extract<SuiCommand, { kind: 'moveCall' }>

export interface Allowance {
  coinType: string | null
  /** Null when it is computed inside the transaction. */
  spender: string | null
  /** Set for propose_for_app: the type that names the app. The app can change the spender later. */
  app: string | null
  /** The lifetime cap in base units. Null when there is none, or it could not be read. */
  cap: bigint | null
  capKnown: boolean
}

export interface Leaving {
  id: string
  type: string
  /** `open`: a coin or stake that was already shared. What the transaction adds to it is there for anyone to take. */
  how: 'sent' | 'shared' | 'frozen' | 'stored' | 'destroyed' | 'converted' | 'open'
  /** Set when `how` is `sent`. */
  to: string | null
  /** The type of the container it went out in, or null when it went out on its own. */
  via: string | null
  /** SUI held by a 0x3::staking_pool::StakedSui. Zero for anything else. */
  principal: bigint
  /** The wallet held it directly. False when it came out of a kiosk, a container or another object, or was made here. */
  mine: boolean
}

/** Coins put in a container or another object that the sender does not end up with. */
export interface Packed {
  coinType: string
  how: 'sent' | 'shared' | 'frozen' | 'stored'
  to: string | null
}

export interface Gain {
  owner: string
  coinType: string
  amount: bigint
}

/** A capability object that a command hands over, by the type the command names. */
export interface NamedCap {
  type: string
  how: 'sent' | 'shared'
  to: string | null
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
  /** What other addresses pay, per coin type: a sponsor, or the funder of an allowance. */
  losses: Map<string, bigint>
  /**
   * Coin types this transaction takes out of something the sender already controls (stake, a kiosk, a container), or
   * mints. Getting them is not a return for what leaves.
   */
  released: Set<string>
  /** Coin types in a kiosk or a container of the sender that an app changes. What it pays in them may be the sender's own. */
  reached: Set<string>
  /** Capability objects that commands hand over. For when the simulation does not show what they do. */
  namedCaps: NamedCap[]
  /** Addresses that receive an app's object. What the app took from the wallet may be inside. */
  boxesTo: string[]
  /** Listings in the sender's kiosk that no command asks for, so an app made them. */
  hiddenListings: number
  /** Other addresses that own a changed object afterwards, whether or not a command names them. */
  recipients: string[]
  /** Change in the SUI the sender holds as StakedSui: positive when they stake, negative when stake is redeemed or goes away. */
  stakeDelta: bigint
  /** SUI the sender held before in the StakedSui objects this transaction touches. */
  stakeBefore: bigint
  leaving: Leaving[]
  packed: Packed[]
  /** Coin types taken out of a kiosk, a container or stake that neither reach the wallet nor show up anywhere else. */
  unplaced: string[]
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
    losses: new Map(),
    released: new Set(),
    reached: new Set(),
    namedCaps: readNamedCaps(tx),
    boxesTo: [],
    hiddenListings: 0,
    recipients: [],
    stakeDelta: 0n,
    stakeBefore: 0n,
    leaving: [],
    packed: [],
    unplaced: [],
    minted: [...new Set(calls.flatMap((call) => (call.package === SUI_FRAMEWORK && MINTS.has(`${call.module}::${call.function}`) && call.typeArguments[0] ? [call.typeArguments[0]] : [])))],
    coinTypes: [],
    maybeCoins: [],
  }
  facts.released = releasedCoins(calls, facts.minted)
  if (effects?.success) readEffects(tx, effects, facts)
  collectCoinTypes(tx, facts)
  return facts
}

function readEffects(tx: SuiTransactionData, effects: SuiEffects, facts: Facts): void {
  const { sender } = tx
  if (facts.packages.length > 0) {
    // An app that gets a TreasuryCap to work with can mint. No call shows it, but the cap is listed as used.
    for (const { before } of effects.objects) {
      const coinType = before?.owner.address === sender && before.type?.startsWith(TREASURY_CAP) ? lastArgument(before.type) : null
      if (!coinType || facts.minted.includes(coinType)) continue
      facts.minted.push(coinType)
      facts.released.add(coinType)
    }
  }
  /** What the calls themselves take out, before stake that only changes form is added. */
  const taken = [...facts.released]
  let fee = effects.gas
  for (const change of effects.balances) {
    // The gas owner's SUI change includes the fee. Without it, what is left is what the transaction moved.
    const isPayer = change.coinType === SUI_TYPE && change.owner === tx.gas.owner
    const amount = isPayer ? change.amount + fee : change.amount
    if (isPayer) fee = 0n
    if (amount === 0n) continue
    if (change.owner === sender) facts.flows.set(change.coinType, (facts.flows.get(change.coinType) ?? 0n) + amount)
    else if (amount > 0n) facts.gains.push({ owner: change.owner, coinType: change.coinType, amount })
    else facts.losses.set(change.coinType, (facts.losses.get(change.coinType) ?? 0n) - amount)
  }
  const trace = tracer(effects.objects, sender, openKiosks(tx, facts.calls, effects.objects))
  const converted = convertedStake(tx, effects.objects)
  const recipients = new Set<string>()
  /** Shared or frozen coins that may have come out of the wallet balance. */
  const ownCoins = new Set<Leaving>()
  /** Objects that went into a container by value, so that the field that holds one is not counted again. */
  const wrapped = new Map<string, number>()
  for (const change of effects.objects) {
    const { before, after } = change
    const owner = after?.owner.address
    if (owner && owner !== sender && owner !== before?.owner.address) recipients.add(owner)
    const leaving = leavingObject(change, sender, facts, trace)
    if (leaving) {
      facts.leaving.push(leaving)
      if (isCoinObject(leaving.type) && leaving.how !== 'open' && (leaving.mine || change.created)) ownCoins.add(leaving)
      if (after === null) wrapped.set(spotKey(leaving), (wrapped.get(spotKey(leaving)) ?? 0) + 1)
    }
    if (before?.owner.address === sender && (before.type === FUNGIBLE_STAKED_SUI || (before.type === STAKED_SUI && after === null))) facts.released.add(SUI_TYPE)
    if (before?.type === STAKED_SUI && before.owner.address === sender) {
      if (!converted.has(change.id)) facts.stakeBefore += before.principal ?? 0n
    } else if (leaving && !change.created) {
      // Stake taken out of the sender's kiosk or container and sent away was theirs too.
      facts.stakeBefore += leaving.principal
    } else if (!change.created && facts.packages.length === 0 && after?.type === STAKED_SUI && owner === sender) {
      // So was stake that only moves from there to the wallet. It is not newly staked.
      facts.stakeBefore += after.principal ?? 0n
    } else if (facts.packages.length === 0 && before?.type === STAKED_SUI && after?.type === STAKED_SUI && (before.principal ?? 0n) > (after.principal ?? 0n)) {
      // And so was a part split off stake that stays in a kiosk or a container.
      facts.stakeBefore += (before.principal ?? 0n) - (after.principal ?? 0n)
    }
    if (after?.type === STAKED_SUI && owner === sender) facts.stakeDelta += after.principal ?? 0n
  }
  facts.recipients = [...recipients]
  facts.stakeDelta -= facts.stakeBefore
  if (facts.stakeDelta < 0n) facts.released.add(SUI_TYPE)
  // A coin from the wallet balance is listed by amount, unless something else made up for it in the balance.
  facts.leaving = facts.leaving.filter((item) => !ownCoins.has(item) || outflow(facts, coinTypeOf(item.type) ?? '') === 0n)
  for (const change of effects.objects) readStored(change, trace, wrapped, facts)
  if (facts.packages.length > 0) {
    readApp(tx, effects.objects, trace, facts)
    return
  }
  for (const type of taken) {
    if (facts.minted.includes(type) || (facts.flows.get(type) ?? 0n) + (type === SUI_TYPE ? facts.stakeDelta : 0n) > 0n) continue
    const isSeen = outflow(facts, type) + pulled(facts, type) > 0n || facts.packed.some((item) => item.coinType === type) || facts.leaving.some((item) => coinTypeOf(item.type) === type)
    if (!isSeen) facts.unplaced.push(type)
  }
}

/**
 * What an app does with the sender's things where the node lists no object for it: something that was inside a kiosk or
 * a container, or was made here, and goes into an object of the app is at most seen as a field that is gone.
 */
function readApp(tx: SuiTransactionData, objects: ObjectChange[], trace: Trace, facts: Facts): void {
  const { sender } = tx
  const hasKioskCap = objects.some(({ before }) => before?.type === KIOSK_CAP && before.owner.address === sender)
  const kiosks = new Set(hasKioskCap ? objects.filter((change) => (change.before ?? change.after)?.type === KIOSK).map((change) => change.id) : [])
  /** Things taken out, by type, and how many of a type are seen again somewhere. */
  const taken = new Map<string, string[]>()
  const seen = new Map<string, number>()
  const take = (type: string, id: string) => taken.set(type, [...(taken.get(type) ?? []), id])
  const see = (type: string) => seen.set(type, (seen.get(type) ?? 0) + 1)
  const boxes = new Set<string>()
  let listings = 0
  for (const change of objects) {
    const { id, before, after } = change
    const owner = after?.owner.address
    if (owner && owner !== sender && owner !== before?.owner.address && after.type && !isFramework(after.type)) boxes.add(owner)
    const top = before?.owner.kind === 'object' ? trace.holderBefore(change) : null
    const isInside = top !== null && (top === sender || kiosks.has(top))
    const isField = (before ?? after)?.type?.startsWith(FIELD) ?? false
    if (isInside && before?.type) {
      const value = isField ? storedType(lastArgument(before.type)) : before.type
      const coinType = coinTypeOf(value)
      if (coinType) (after === null ? facts.released : facts.reached).add(coinType)
      else if (after === null && change.deleted && !isField && !canConvert(value)) {
        // Used up. Only a capability object is worth saying, as for one the wallet holds directly.
        if (authorityOf(value)) facts.leaving.push({ id, type: value, how: 'destroyed', to: null, via: null, principal: 0n, mine: false })
      } else if (after === null && (authorityOf(value) || isValue(value) || (isStructType(value) && !isFramework(value)))) take(value, id)
    }
    // Opening an app's wrapper around a capability object takes it out too.
    if (before?.type && after === null && change.deleted && (before.owner.address === sender || isInside)) for (const cap of wrappedCaps(before.type)) take(cap, id)
    if (after?.type && !isField && before?.owner.address !== sender && (!change.created || after.type === UPGRADE_CAP)) see(after.type)
    if (after?.type && isField && before === null) {
      if (after.type.startsWith(LISTING_FIELD) && after.owner.parent !== null && kiosks.has(after.owner.parent)) listings++
      const { how, own } = trace.where(change)
      if (own || how !== 'stored') see(storedType(lastArgument(after.type)))
    }
  }
  // The commands name what they take out, also when the container itself is not listed. Publishing makes an UpgradeCap.
  const named = new Map<string, number>()
  const name = (type: string) => named.set(type, (named.get(type) ?? 0) + 1)
  for (const command of tx.commands) if (command.kind === 'publish') name(UPGRADE_CAP)
  for (const call of facts.calls) takenCaps(call).forEach(name)
  for (const [type, count] of named) while ((taken.get(type)?.length ?? 0) < count) take(type, '(not listed)')
  for (const call of facts.calls) {
    if (call.package !== SUI_FRAMEWORK) continue
    if (call.module === 'kiosk' && KIOSK_LISTS.has(call.function)) listings--
    const ended = ENDS[`${call.module}::${call.function}`]
    if (ended) for (const type of taken.keys()) if (type.startsWith(ended)) see(type)
  }
  for (const [type, ids] of taken) {
    const lost = ids.length - (seen.get(type) ?? 0)
    // A capability object is judged on its own and needs saying once.
    for (const id of ids.slice(0, authorityOf(type) ? Math.min(lost, 1) : Math.max(lost, 0))) if (lost > 0) facts.leaving.push({ id, type, how: 'stored', to: null, via: null, principal: 0n, mine: false })
  }
  facts.boxesTo = [...boxes]
  facts.hiddenListings = Math.max(listings, 0)
}

const isFramework = (type: string) => KNOWN_PACKAGES.has(type.split('::')[0] as string)
const canConvert = (type: string) => CONVERTS.some(([prefix]) => type.startsWith(prefix))

/** Capability types that a framework call takes out of a kiosk or a container. */
function takenCaps(call: Call): string[] {
  if (call.package !== SUI_FRAMEWORK || !STORES.has(call.module) || !TAKES.test(call.function)) return []
  return call.typeArguments.map(storedType).filter((type) => authorityOf(type) !== null)
}

/** Capability objects that a command sends to someone else or shares, as far as the commands name their type. */
function readNamedCaps(tx: SuiTransactionData): NamedCap[] {
  const out: NamedCap[] = []
  const add = (type: string | null | undefined, how: NamedCap['how'], to: string | null) => {
    if (type && authorityIn(type) && to !== tx.sender) out.push({ type, how, to })
  }
  const typeOf = (argument: SuiArgument): string | null => {
    const source = argument.kind === 'result' ? tx.commands[argument.index] : undefined
    if (source?.kind === 'publish') return UPGRADE_CAP
    return source?.kind === 'moveCall' ? takenCaps(source)[0] ?? null : null
  }
  for (const command of tx.commands) {
    if (command.kind === 'transfer') for (const object of command.objects) add(typeOf(object), 'sent', recipientOf(tx, command.recipient))
    if (command.kind !== 'moveCall' || command.package !== SUI_FRAMEWORK || command.module !== 'transfer') continue
    if (command.function === 'public_share_object') add(command.typeArguments[0], 'shared', null)
    if (command.function === 'public_transfer' || command.function === 'public_party_transfer') add(command.typeArguments[0], 'sent', recipientOf(tx, command.arguments[1]))
  }
  return out
}

/** How much of a coin leaves the wallet, or 0. SUI the sender stakes for themselves is still theirs, and stake they lose is SUI that leaves. */
export function outflow(facts: Facts, type: string): bigint {
  const net = (facts.flows.get(type) ?? 0n) + (type === SUI_TYPE ? facts.stakeDelta : 0n)
  return net < 0n ? -net : 0n
}

/**
 * Coins that reach other addresses and that neither the wallet balance nor another payer accounts for. With framework
 * calls only, they can only come out of something the sender controls: kiosk profits, a container, staking rewards. An
 * app moves its own funds too, so there this needs a call that takes the coin out.
 */
export function pulled(facts: Facts, type: string): bigint {
  if (facts.minted.includes(type) || (facts.packages.length > 0 && !facts.released.has(type))) return 0n
  const gained = facts.gains.reduce((sum, gain) => (gain.coinType === type ? sum + gain.amount : sum), 0n)
  const rest = gained - outflow(facts, type) - (facts.losses.get(type) ?? 0n)
  return rest > 0n ? rest : 0n
}

/**
 * SUI that leaves the wallet as coins or as stake, in MIST, for a spending limit. Null when some of it has no amount: a
 * FungibleStakedSui counts shares of a pool, a StakedSui inside a container is not listed with its principal, and an object that
 * was not read can be either of them.
 */
export function suiSpent(facts: Facts): bigint | null {
  if (!facts.effects?.success || facts.effects.truncated) return null
  const isUnknown = facts.leaving.some((item) => item.how !== 'open' && (item.type === FUNGIBLE_STAKED_SUI || (item.type === STAKED_SUI && item.principal === 0n)))
  return isUnknown ? null : outflow(facts, SUI_TYPE)
}

/**
 * Everybody who ends up with something, and every type that leaves, for a spending policy. The changes the check lists are matched
 * by amount and cut for length, so an app that pays others first could keep somebody out of them.
 */
export function leavingFor(facts: Facts): { parties: string[]; types: string[]; isUnread: boolean } {
  const gone = facts.leaving.filter((item) => item.how !== 'open' && item.how !== 'destroyed' && item.how !== 'converted')
  const made = (name: string) => (facts.effects?.success ? facts.effects.objects : []).filter((change) => change.created && change.after?.type?.startsWith(`${SUI_FRAMEWORK}::allowance::${name}<`)).length
  const asked = facts.calls.filter((call) => call.package === SUI_FRAMEWORK && call.module === 'allowance' && (call.function === 'new' || call.function === 'propose_for_app')).length
  return {
    parties: [...new Set([...facts.gains.map((gain) => gain.owner), ...facts.recipients, ...[...gone, ...facts.packed].flatMap((item) => item.to ?? [])])],
    types: [...new Set([...outflows(facts).map(([type]) => type), ...gone.map((item) => item.type), ...facts.packed.map((item) => item.coinType)])],
    // An app made an allowance, and nothing says who may use it. Or something went into a container that Custos could not follow.
    isUnread: Math.max(made('Allowance'), made('AllowanceCap')) > asked || (facts.packages.length === 0 && gone.some((item) => item.how === 'stored')),
  }
}

/** Every coin the sender loses, out of the wallet balance or out of something else they control. */
export function outflows(facts: Facts): [type: string, amount: bigint][] {
  const types = new Set([...facts.flows.keys(), SUI_TYPE, ...facts.gains.map((gain) => gain.coinType)])
  return [...types].map((type): [string, bigint] => [type, outflow(facts, type) + pulled(facts, type)]).filter(([, amount]) => amount > 0n)
}

function releasedCoins(calls: Call[], minted: string[]): Set<string> {
  const out = new Set(minted)
  for (const call of calls) {
    if (call.package === SUI_SYSTEM && REDEEMS.has(call.function)) out.add(SUI_TYPE)
    if (call.package !== SUI_FRAMEWORK) continue
    if (PAYOUTS.has(`${call.module}::${call.function}`)) out.add(SUI_TYPE)
    if (call.module === 'balance' && call.function === 'withdraw_funds_from_object' && call.typeArguments[0]) out.add(call.typeArguments[0])
    if (call.module === 'token' && call.function === 'to_coin' && call.typeArguments[0]) out.add(call.typeArguments[0])
    if (!STORES.has(call.module) || !TAKES.test(call.function)) continue
    for (const type of call.typeArguments) {
      const coinType = coinTypeOf(storedType(type))
      if (coinType) out.add(coinType)
    }
  }
  return out
}

/** The object an argument passes in, or null when it is not an object input. */
function inputObject(tx: SuiTransactionData, argument: SuiArgument | undefined): string | null {
  const input = argument?.kind === 'input' ? tx.inputs[argument.index] : undefined
  return input && 'id' in input ? input.id : null
}

/**
 * StakedSui objects turned into FungibleStakedSui that the sender keeps. That is not a loss, and FungibleStakedSui has no
 * `principal` to count instead. Stake merged into a converted object goes with it. Any other object is counted as usual.
 */
function convertedStake(tx: SuiTransactionData, objects: ObjectChange[]): Set<string> {
  const converted = new Set<string>()
  const fungible = objects.filter(({ after }) => after?.type && (after.type === FUNGIBLE_STAKED_SUI || mentions(after.type, FUNGIBLE_STAKED_SUI)))
  if (fungible.length === 0 || !fungible.every(({ after }) => after?.type === FUNGIBLE_STAKED_SUI && after.owner.address === tx.sender)) return converted
  for (const command of [...tx.commands].reverse()) {
    if (command.kind !== 'moveCall' || command.package !== SUI_SYSTEM) continue
    const first = inputObject(tx, command.arguments[0])
    const second = inputObject(tx, command.arguments[1])
    if (command.function === 'redeem_fungible_staked_sui') return new Set()
    if (command.function === 'convert_to_fungible_staked_sui' && second) converted.add(second)
    if (command.function === 'join_staked_sui' && first && second && converted.has(first)) converted.add(second)
    // Only part of it was converted, so count it in full.
    if ((command.function === 'split' || command.function === 'split_staked_sui') && first) converted.delete(first)
  }
  return converted
}

/** True for an object the wallet holds, or that comes from a call on one: a KioskOwnerCap borrowed from the sender's own Bag. */
function isHeld(tx: SuiTransactionData, argument: SuiArgument | undefined, objects: ObjectChange[]): boolean {
  let at = argument
  // A result can only come from an earlier command, but the bytes are not checked for that.
  for (let steps = tx.commands.length; at?.kind === 'result' && steps > 0; steps--) {
    const source = tx.commands[at.index]
    if (source?.kind !== 'moveCall') return false
    if (source.package === SUI_FRAMEWORK && source.module === 'kiosk' && source.function === 'new') return true
    at = source.arguments[0]
  }
  const id = inputObject(tx, at)
  return id !== null && objects.some((change) => change.id === id && change.before?.owner.address === tx.sender)
}

/**
 * Kiosks that things go into and that others can open: under a KioskOwnerCap that is not the sender's, which only works
 * when that cap is shared or frozen, or through uid_mut, which works for anyone. An owned cap that is used is always
 * listed as a change.
 */
function openKiosks(tx: SuiTransactionData, calls: Call[], objects: ObjectChange[]): Set<string> {
  const open = new Set<string>()
  for (const call of calls) {
    if (call.package !== SUI_FRAMEWORK || call.module !== 'kiosk') continue
    const kiosk = inputObject(tx, call.arguments[0])
    if (kiosk && (call.function === 'uid_mut' || (KIOSK_WRITES.has(call.function) && !isHeld(tx, call.arguments[1], objects)))) open.add(kiosk)
  }
  return open
}

/** Where an object is after the transaction. */
interface Spot {
  how: 'sent' | 'shared' | 'frozen' | 'stored'
  to: string | null
  via: string | null
  /** It is inside an object that the sender holds. */
  own: boolean
}
interface Trace {
  where(change: ObjectChange): Spot
  /** True when the same address or top object controls it before and after. */
  unmoved(change: ObjectChange): boolean
  /** The address, or the id of the top object, that controlled it before. Null when it was not there. */
  holderBefore(change: ObjectChange): string | null
}

const spotKey = (item: { type: string; how: string; to: string | null }) => `${item.type}|${item.how}|${item.to}`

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
function tracer(objects: ObjectChange[], sender: string, kiosks: ReadonlySet<string>): Trace {
  const byId = new Map(objects.map((change) => [change.id, change]))
  const byType = new Map<string, ObjectChange | null>()
  const isForeign = (root: ObjectChange) => root.after?.owner.kind === 'address' && root.after.owner.address !== sender
  const isOpen = (root: ObjectChange) => root.after?.owner.kind === 'shared' && (isContainer(root.after.type) || kiosks.has(root.id))
  const isOwn = (root: ObjectChange) => root.after?.owner.address === sender
  /** The root that is worst for the sender. Null, for not known, is worse than one of their own. */
  const worst = (roots: (ObjectChange | null)[]): ObjectChange | null => {
    const found = roots.filter((root): root is ObjectChange => root !== null)
    const bad = found.find(isForeign) ?? found.find(isOpen)
    if (bad || found.length < roots.length) return bad ?? null
    return found.find((root) => !isOwn(root)) ?? found[0] ?? null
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
  /** The address, or the id of the last object in the chain of owners. Null when it is not there on that side. */
  const topOf = (change: ObjectChange, side: 'before' | 'after'): string | null => {
    let id = change.id
    let owner = change[side]?.owner
    for (const seen = new Set<string>(); owner?.kind === 'object'; owner = byId.get(id)?.[side]?.owner) {
      if (owner.parent === null || seen.has(id)) return null
      seen.add(id)
      id = owner.parent
    }
    return change[side] === null ? null : owner?.address ?? id
  }

  return {
    where(change) {
      const root = rootOf(change)
      const via = root && root !== change ? root.after?.type ?? null : null
      if (root && isForeign(root)) return { how: 'sent', to: root.after?.owner.address ?? null, via, own: false }
      if (root && (root === change ? root.after?.owner.kind === 'shared' : isOpen(root))) return { how: 'shared', to: null, via, own: false }
      if (root?.after?.owner.kind === 'immutable' && (root === change || isContainer(root.after.type))) return { how: 'frozen', to: null, via, own: false }
      return { how: 'stored', to: null, via: null, own: root !== null && isOwn(root) }
    },
    unmoved(change) {
      const top = topOf(change, 'after')
      return top !== null && top === topOf(change, 'before')
    },
    holderBefore: (change) => topOf(change, 'before'),
  }
}

/**
 * An object the sender had, or that came out of something they control, that is not theirs afterwards. This goes by who
 * controls it before and after, not by which command moved it.
 */
function leavingObject(change: ObjectChange, sender: string, facts: Facts, trace: Trace): Leaving | null {
  const { before, after } = change
  const type = before?.type ?? after?.type ?? null
  const mine = before?.owner.address === sender
  if (type === null || type.startsWith(FIELD) || after?.owner.address === sender) return null
  if (!mine && trace.unmoved(change)) {
    // Nothing else shows that a coin or stake was merged into one that is already shared.
    const isOpen = after?.owner.kind === 'shared' && isValue(type)
    return isOpen ? { id: change.id, type, how: 'open', to: null, via: null, principal: 0n, mine } : null
  }
  const authority = authorityOf(type)
  const frameworkOnly = facts.packages.length === 0
  const principal = type === STAKED_SUI ? after?.principal ?? before?.principal ?? 0n : 0n
  if (after === null && change.deleted) {
    // Using up a receipt or a position is normal. Destroying a capability is worth saying.
    if (!authority || !(mine || frameworkOnly)) return null
    // A Supply still mints. An app that is called may have made one out of the TreasuryCap, and may now hold it.
    const into = CONVERTS.find(([prefix]) => type.startsWith(prefix))?.[1]
    const isConverted = into !== undefined && facts.calls.some((call) => call.package === SUI_FRAMEWORK && call.function === into)
    return { id: change.id, type, how: into && !frameworkOnly ? 'stored' : isConverted ? 'converted' : 'destroyed', to: null, via: null, principal, mine }
  }
  // Counted by balance when it goes to an address, and by its field or as a stored coin when it goes into something.
  if (isCoinObject(type) && (after === null || (after.owner.kind !== 'shared' && after.owner.kind !== 'immutable'))) return null
  const { how, to, via, own } = trace.where(change)
  const item: Leaving = { id: change.id, type, how, to, via, principal, mine }
  if (mine) return item
  // Made here. Only rights and value count, not a new receipt or an empty container.
  if (change.created && !authority?.framework && !isValue(type)) return null
  if (change.created && how === 'frozen' && authority && !authority.open) return null
  // Apps move things between their own objects all the time. With framework calls only, it was the sender's.
  if (how === 'stored') return !own && frameworkOnly ? item : null
  return item
}

/**
 * What a field or a stored coin says about the container it is in. The node does not list an object that was wrapped
 * before and still is, or that was made and wrapped here, so its field is the only trace of it. A field that is only
 * changed counts too: a value can be merged into the one that is there, or swapped for it under the same key.
 */
function readStored(change: ObjectChange, trace: Trace, wrapped: Map<string, number>, facts: Facts): void {
  const type = change.after?.type
  if (!type || change.after?.owner.kind !== 'object') return
  const isField = type.startsWith(FIELD)
  // Any other object that moved is listed on its own.
  if (!isField && !isCoinObject(type) && !(isValue(type) && !change.created && trace.unmoved(change))) return
  const held = isField ? lastArgument(type) : type
  const value = storedType(held)
  if (isData(value)) return
  const coinType = coinTypeOf(value)
  const authority = authorityOf(value)
  const { how, to, via, own } = trace.where(change)
  const frameworkOnly = facts.packages.length === 0
  const isNew = isField ? change.created : !trace.unmoved(change)
  // With framework calls only, nobody but the sender put it there. An app changes its own fields all the time.
  if (own || (!frameworkOnly && (how === 'stored' || (how !== 'sent' && !isNew)))) return
  if (coinType) {
    if (!facts.packed.some((item) => item.coinType === coinType && item.how === how && item.to === to)) facts.packed.push({ coinType, how, to })
    return
  }
  const item: Leaving = { id: change.id, type: isContainer(held) ? held : value, how, to, via, principal: 0n, mine: false }
  const listed = wrapped.get(spotKey(item)) ?? 0
  if (listed > 0) wrapped.set(spotKey(item), listed - 1)
  else if (how === 'sent' || frameworkOnly || authority?.framework) facts.leaving.push(item)
}

/** Coins and stake: objects that can be merged into another one of the same type. */
function isValue(type: string): boolean {
  return type === STAKED_SUI || type === FUNGIBLE_STAKED_SUI || coinTypeOf(type) !== null
}

/** True for a stored value that nobody owns as such: numbers, text, ids and the records of the system objects. Any other type counts as an asset. */
function isData(value: string): boolean {
  if (!isStructType(value)) return true
  if (isValue(value) || authorityOf(value)) return false
  const [address, module] = value.split('::') as [string, string]
  return address === MOVE_STDLIB || address === SUI_SYSTEM || (address === SUI_FRAMEWORK && DATA_MODULES.has(module))
}

/** What a stored value holds, past the vectors, options and list nodes of the framework around it. */
function storedType(type: string): string {
  let value = type
  while (value.endsWith('>') && !coinTypeOf(value) && !authorityOf(value) && (value.startsWith('vector<') || KNOWN_PACKAGES.has(value.split('::')[0] as string))) value = lastArgument(value)
  return value
}

/** The type arguments of a type, each as it is written. */
function typeArguments(type: string): string[] {
  const out: string[] = []
  const open = type.indexOf('<')
  if (open < 0 || !type.endsWith('>')) return out
  let depth = 0
  let from = open + 1
  for (let i = from; i < type.length; i++) {
    if (type[i] === '<') depth++
    else if (type[i] === '>') depth--
    if (depth < 0 || (depth === 0 && type[i] === ',')) {
      out.push(type.slice(from, i))
      from = i + 1
    }
  }
  return out
}

/** The last type argument, which is V of 0x2::dynamic_field::Field<K,V>. */
function lastArgument(type: string): string {
  return typeArguments(type).at(-1) ?? type
}

/** The address a transfer names, given as a value or as 0x2::party::single_owner. 0x2::tx_context::sender is always the sender. */
function recipientOf(tx: SuiTransactionData, argument: SuiArgument | undefined): string | null {
  const source = argument?.kind === 'result' && !argument.nested ? tx.commands[argument.index] : undefined
  if (source?.kind !== 'moveCall' || source.package !== SUI_FRAMEWORK) return pureAddress(tx, argument)
  if (source.module === 'tx_context' && source.function === 'sender') return tx.sender
  // A result can only come from an earlier command, but the bytes are not checked for that. An address is one step away.
  if (source.module !== 'party' || source.function !== 'single_owner') return null
  const owner = source.arguments[0]
  const inner = owner?.kind === 'result' && !owner.nested ? tx.commands[owner.index] : undefined
  if (inner?.kind === 'moveCall' && inner.package === SUI_FRAMEWORK && inner.module === 'tx_context' && inner.function === 'sender') return tx.sender
  return pureAddress(tx, owner)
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
  const app = call.function === 'propose_for_app' ? call.typeArguments[1] ?? 'unknown' : null
  if (spender === tx.sender && !app) return []
  const cap = readOption(tx, call.arguments[2])
  return [{ coinType: coinTypeOf(call.typeArguments[0] ?? ''), spender, app, cap: cap ?? null, capKnown: cap !== undefined }]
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
