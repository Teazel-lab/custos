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

const STAKED_SUI = `${SUI_SYSTEM}::staking_pool::StakedSui`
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
  /** SUI that became stake the sender owns. */
  staked: bigint
  leaving: Leaving[]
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
    if (recipient) sendsTo.add(pureAddress(tx, recipient))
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
    staked: 0n,
    leaving: [],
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
  for (const change of effects.objects) {
    if (change.after?.type === STAKED_SUI && change.after.owner.address === sender) facts.staked += change.after.principal ?? 0n
    if (change.before?.type === STAKED_SUI && change.before.owner.address === sender) facts.staked -= change.before.principal ?? 0n
    const leaving = leavingObject(change, sender, facts.sendsTo)
    if (leaving) facts.leaving.push(leaving)
  }
  if (facts.staked < 0n) facts.staked = 0n
}

/** An object the sender had, or took out of something they control, that is not theirs afterwards. Coins are counted by balance instead. */
function leavingObject(change: ObjectChange, sender: string, sendsTo: (string | null)[]): Leaving | null {
  const { before, after } = change
  const type = before?.type ?? after?.type ?? null
  if (type === null || isCoinObject(type)) return null
  const mine = before?.owner.address === sender
  const to = after?.owner.kind === 'address' && after.owner.address !== sender ? after.owner.address : null
  if (!mine) {
    if (!to) return null
    // Taken out of a kiosk or another object and then sent, or a capability made here and given away.
    const unpacked = !change.created && (before === null || before.owner.kind === 'object') && (sendsTo.includes(to) || sendsTo.includes(null))
    const newCap = change.created && authorityOf(type)?.framework === true
    return unpacked || newCap ? { id: change.id, type, how: 'sent', to } : null
  }
  if (to) return { id: change.id, type, how: 'sent', to }
  if (after === null) {
    // Using up a receipt or a position is normal. Destroying a capability is worth saying.
    if (change.deleted) return authorityOf(type) ? { id: change.id, type, how: 'destroyed', to: null } : null
    return { id: change.id, type, how: 'stored', to: null }
  }
  if (after.owner.kind === 'shared') return { id: change.id, type, how: 'shared', to: null }
  if (after.owner.kind === 'immutable') return { id: change.id, type, how: 'frozen', to: null }
  if (after.owner.kind === 'object') return { id: change.id, type, how: 'stored', to: null }
  return null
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
