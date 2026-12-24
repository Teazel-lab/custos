import { providerReason } from '../messages'
import { sanitizeRevert } from '../rpc'
import type { Approval, AssetChange, Reason, Severity, ValueUsd } from '../types'
import { isLopsidedFor, lopsidedText, valueMismatch, valueSentence, type Flows } from '../value'
import { SUI_TYPE, USDC_TYPE } from './address'
import { authorityIn, isContainer, KIOSK_LISTS, outflow, outflows, pulled, STAKED_SUI, SUI_FRAMEWORK, SUI_SYSTEM, TREASURY_CAP, type Call, type Facts, type Leaving, type Packed } from './facts'
import { callLabel, coinAmount, coinLabel, knownCoin, partyLabel, shortAddress, shortType, type CoinMeta } from './plain'
import { isTrustedCoin, recordDecimals, recordSymbol, suiTokenReasons, type SuiTokenRead } from './reputation'
import type { SuiOutcome } from './rpc'
import { littleEndian, pureAddress, pureAddresses, pureBytes, type SuiTransactionData } from './tx'

/** Same thresholds as the Solana and Starknet checks: this share of a balance leaving is a drain, or a large outflow. */
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
/** Below these a known coin is dust: too little to be drained, or to count as something coming back. 0.1 SUI, 0.1 USDC. */
const DUST: ReadonlyMap<string, bigint> = new Map([[SUI_TYPE, 10n ** 8n], [USDC_TYPE, 10n ** 5n]])
const SUI_DUST = DUST.get(SUI_TYPE) as bigint
/**
 * Below 1 USDC for this much SUI, USDC is not a price for SUI but a token payment. It is a bound and not a price: SUI has
 * traded at many times that since it launched.
 */
const SUI_PER_USDC = 100n
/** Without a known balance, an allowance this large is treated as unlimited, as for a Solana delegate. */
const HUGE_ALLOWANCE = 1n << 53n
/** This many different coins and objects going to one address is a sweep of the wallet, whatever comes back. */
export const SWEEP_AT = 5
const CHANGE_CAP = 20

export type GapKind = 'token' | 'address' | 'package' | 'simulation' | 'balance'
export type ExplainedReason = Reason & { explanation: string }

export interface Analysis {
  reasons: ExplainedReason[]
  approvals: Approval[]
  assetChanges: AssetChange[]
  /** `subject` is the address, package or coin type that could not be checked. */
  gaps: { kind: GapKind; subject?: string }[]
  /** What the transaction does, as verb phrases for the summary. */
  actions: string[]
  success: boolean
  revertReason: string | null
}

export interface AnalyzeInput {
  tx: SuiTransactionData
  outcome: SuiOutcome
  facts: Facts
  tokens: SuiTokenRead
  /** The wallet's balance per coin type. A type missing from it is a gap. */
  balances: ReadonlyMap<string, bigint>
  /** `valueFlows` in USD. Null or absent when a price is missing: then every rule is as if there were none. */
  value?: ValueUsd | null
}

/**
 * Coins that leave against coins an app brings in, for the USD comparison. Null when the simulation was not seen whole, or
 * when a coin that comes in may have been the sender's already. Without a record its decimals are not known yet.
 */
export function valueFlows(outcome: SuiOutcome, facts: Facts, tokens?: SuiTokenRead): Flows | null {
  if (outcome.kind !== 'ok' || !outcome.effects.success || outcome.effects.truncated || facts.packages.length === 0) return null
  const incoming = [...facts.flows].filter(([, amount]) => amount > 0n)
  if (incoming.some(([type]) => facts.released.has(type) || facts.reached.has(type))) return null
  const flow = (asset: string, amount: bigint) => {
    const record = tokens?.records.get(asset)
    return { asset, amount, decimals: knownCoin(asset)?.decimals ?? recordDecimals(record), vouched: isTrustedCoin(asset, record), unchecked: tokens?.failed.has(asset) }
  }
  return { out: outflows(facts).map(([type, amount]) => flow(type, amount)), in: incoming.map(([type, amount]) => flow(type, amount)) }
}

function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Every rule over what the transaction does. Pure: no network. */
export function analyze(input: AnalyzeInput): Analysis {
  const { facts, tokens } = input
  const out: Analysis = { reasons: [], approvals: [], assetChanges: [], gaps: [], actions: [], success: false, revertReason: null }
  const meta = (type: string): CoinMeta => ({ symbol: recordSymbol(tokens.records.get(type)), decimals: recordDecimals(tokens.records.get(type)) })
  simulationRules(input.outcome, out)
  accountRules(input.tx, facts, out)
  namedCapRules(facts, out)
  allowanceRules(input, out, meta)
  flowRules(input, out, meta)
  mintRules(input, out, meta)
  gasRules(input, out)
  objectRules(input.tx, facts, out)
  finalRules(facts, out)
  sweepRules(input, out, meta)
  packageRules(input.tx.sender, facts, out)
  for (const address of new Set([...facts.sendsTo, ...facts.gains.map((gain) => gain.owner), ...facts.recipients])) {
    out.gaps.push(address ? { kind: 'address', subject: address } : { kind: 'address' })
  }
  for (const [type, record] of tokens.records) out.reasons.push(...suiTokenReasons(type, record))
  for (const type of facts.coinTypes) if (!tokens.records.has(type)) out.gaps.push({ kind: 'token', subject: type })
  return out
}

function simulationRules(outcome: SuiOutcome, out: Analysis): void {
  if (outcome.kind === 'ok' && outcome.effects.success) {
    out.success = true
    if (outcome.effects.truncated) out.gaps.push({ kind: 'simulation' })
    return
  }
  // From here the effects were not seen, so whatever the commands do not show is missing.
  out.gaps.push({ kind: 'simulation' })
  if (outcome.kind === 'ok' || outcome.kind === 'rejected') {
    const text = sanitizeRevert(outcome.kind === 'ok' ? outcome.effects.error : refusal(outcome.reason)) ?? 'execution failed'
    out.revertReason = text
    out.reasons.push(reason('reverted', 'warn',
      outcome.kind === 'ok' ? `Simulation failed: ${text}` : `Sui would not run this transaction as built: ${text}`,
      'The simulation says this transaction would fail on Sui mainnet as sent, so it would not do what it was built to do. If it expired or an object changed, build it again and check the new one.'))
    return
  }
  out.revertReason = 'simulation unavailable'
  if (outcome.kind === 'wrong_chain') {
    out.reasons.push(reason('sui_rpc_wrong_chain', 'info',
      'The Sui endpoint did not report Sui mainnet, so its answer was not used and the transaction was not simulated.',
      'The Sui endpoint Custos reached is not on Sui mainnet, so it was not trusted and the transaction was not simulated.'))
    return
  }
  out.reasons.push({ ...providerReason('Sui simulation'), explanation: 'The Sui endpoint did not answer the simulation, so Custos could not see what this transaction would do.' })
}

/** The part of a refusal that says why, without the node's own prefixes. */
function refusal(text: string): string {
  if (/transaction expired/i.test(text)) return 'the transaction has expired'
  return text.replace(/^(?:Invalid argument: )?(?:Error checking transaction input objects: )?/, '')
}

const ALIAS_TEXT =
  'This changes who controls your wallet: it lets another address sign as you and move everything you own, now and later. Do not sign it unless you started this change yourself.'

/** Framework calls that change who can act for the wallet, or give its items away without a transfer. */
function accountRules(tx: SuiTransactionData, facts: Facts, out: Analysis): void {
  for (const call of facts.calls) {
    if (call.package !== SUI_FRAMEWORK) continue
    if (call.module === 'address_alias') aliasRules(tx, call, out)
    else if (call.module === 'kiosk') kioskRules(tx, call, out)
  }
  if (facts.hiddenListings > 0) {
    out.actions.push('lets an app list items from your kiosk')
    out.reasons.push(reason('sui_kiosk_listing', 'warn', `An app puts ${facts.hiddenListings} item${facts.hiddenListings === 1 ? '' : 's'} from the sender's kiosk up for sale. The simulation does not show the price.`,
      'An app puts something from your kiosk up for sale, and Custos cannot see for how much. At 0 SUI anyone could take it, so check the price in the app first.'))
  }
  for (const funder of facts.foreignFunders) {
    out.actions.push(`takes funds from ${shortAddress(funder)}`)
    out.reasons.push(reason('sui_allowance_spend', 'warn',
      `The transaction withdraws from the balance of ${funder}, which is not the sender.`,
      `This pulls funds out of another wallet (${shortAddress(funder)}) using rights it gave earlier.`))
  }
}

/** 0x2::address_alias: an alias can sign as the wallet. Live on mainnet (protocol flag address_aliases). */
function aliasRules(tx: SuiTransactionData, call: Call, out: Analysis): void {
  if (call.function === 'add' || call.function === 'replace_all') {
    const added = call.function === 'add' ? [pureAddress(tx, call.arguments[1])] : pureAddresses(tx, call.arguments[1])
    if (added?.every((address) => address === tx.sender)) return
    const who = added?.filter((address) => address !== tx.sender).map((address) => address ?? 'an unread address').join(', ') || 'an unread address'
    out.actions.push('lets another address sign as your wallet')
    out.reasons.push(reason('sui_account_control', 'danger', `address_alias::${call.function} lets ${who} sign as the sender ${tx.sender}.`, ALIAS_TEXT))
    for (const address of added ?? [null]) if (address !== tx.sender) out.gaps.push(address ? { kind: 'address', subject: address } : { kind: 'address' })
  } else if (call.function === 'enable' || call.function === 'remove') {
    out.actions.push(call.function === 'enable' ? 'turns on address aliases for your wallet' : 'removes an address that can sign as your wallet')
    out.reasons.push(reason('sui_alias_change', 'warn', `address_alias::${call.function} changes the alias settings of the sender ${tx.sender}.`,
      call.function === 'enable'
        ? 'This turns on a setting that later lets other addresses sign as your wallet. Only sign it if you asked for that.'
        : 'This changes which addresses can sign as your wallet. If your own address is removed you lose access, so check it carefully.'))
  }
}

/** A kiosk listing is a sale at a fixed price. At price zero it gives the item away without any transfer. */
function kioskRules(tx: SuiTransactionData, call: Call, out: Analysis): void {
  if (call.function === 'purchase' || call.function === 'purchase_with_cap') {
    // The payment may come out of the sender's own kiosk, where no wallet balance shows it.
    const bought = shortType(call.typeArguments[0] ?? 'an item')
    out.actions.push(`buys an item from a kiosk (${bought})`)
    out.gaps.push({ kind: 'address' })
    out.reasons.push(reason('sui_kiosk_purchase', 'info', `kiosk::${call.function} pays a kiosk for an item (${bought}).`,
      `This buys the item ${bought} from a kiosk. Custos cannot check the seller or what the item is worth.`))
    return
  }
  if (call.function === 'set_allow_extensions') {
    const allow = pureBytes(tx, call.arguments[2])
    if (allow?.length === 1 && allow[0] === 0) return
    out.actions.push('opens a kiosk to changes by anyone')
    out.reasons.push(reason('sui_kiosk_access', 'warn', 'kiosk::set_allow_extensions lets anyone change the data attached to the kiosk.',
      'This lets anyone attach data to your kiosk, or take what was sent to its address. Few apps need it, so only sign it if you asked for that.'))
    return
  }
  if (call.function === 'set_owner_custom') {
    const owner = pureAddress(tx, call.arguments[2])
    if (owner === tx.sender) return
    const who = partyLabel(owner, tx.sender)
    out.actions.push(`names ${who} as the owner of a kiosk`)
    out.gaps.push(owner ? { kind: 'address', subject: owner } : { kind: 'address' })
    out.reasons.push(reason('sui_kiosk_access', 'warn', `kiosk::set_owner_custom names ${owner ?? 'an unread address'} as the owner of the kiosk.`,
      `This names ${who} as the owner of your kiosk. Your KioskOwnerCap still controls it, but some apps go by that name, so only sign it if you asked for that.`))
    return
  }
  if (call.function === 'profits_mut' || call.function === 'uid_mut' || call.function === 'uid_mut_as_owner') {
    // Hands the next commands the kiosk's own SUI or storage. The node lists the kiosk as changed, and not what changed.
    out.actions.push('changes what a kiosk holds directly')
    out.gaps.push({ kind: 'address' })
    out.reasons.push(reason('sui_kiosk_access', 'warn', `kiosk::${call.function} gives the rest of the transaction direct access to ${call.function === 'profits_mut' ? 'the SUI' : 'the storage'} of a kiosk.`,
      'This works on the inside of a kiosk directly, and the simulation does not list what is added or taken out. Few apps need it, so only sign it if you asked for that.'))
    return
  }
  if (call.function === 'lock') {
    const item = shortType(call.typeArguments[0] ?? 'an item')
    out.actions.push(`locks an item in a kiosk (${item})`)
    out.reasons.push(reason('sui_kiosk_lock', 'warn', `kiosk::lock locks an item (${item}) in a kiosk.`,
      `This locks the item ${item} in a kiosk. After that it cannot be taken out, only sold under the trading rules of its collection.`))
    return
  }
  if (!KIOSK_LISTS.has(call.function)) return
  const bytes = pureBytes(tx, call.arguments[3])
  const price = bytes?.length === 8 ? littleEndian(bytes) : null
  const item = shortType(call.typeArguments[0] ?? 'an item')
  const cost = price === null ? 'a price Custos could not read' : coinAmount(SUI_TYPE, price)
  out.actions.push(`lists an item for sale for ${cost}`)
  out.reasons.push(price === 0n
    ? reason('sui_kiosk_listing', 'danger', `kiosk::${call.function} offers an item (${item}) for 0 SUI.`,
      `This offers your item ${item} for nothing, so anyone could take it. That is a known way to steal NFTs.`)
    : reason('sui_kiosk_listing', 'warn', `kiosk::${call.function} offers an item (${item}) for ${cost}.`,
      `This puts your item ${item} up for sale for ${cost}. Someone can buy it right away, so make sure the price is right.`))
}

/** Capability objects the commands hand over by name. Without a whole simulation this can be all there is to see of them. */
function namedCapRules(facts: Facts, out: Analysis): void {
  if (facts.effects?.success && !facts.effects.truncated) return
  for (const { type, how, to } of facts.namedCaps) {
    if (facts.leaving.some((item) => item.type === type)) continue
    const name = shortType(type)
    const who = how === 'shared' ? 'anyone' : to ? shortAddress(to) : 'an address Custos could not read'
    out.actions.push(`hands the control object ${name} to ${who}`)
    out.gaps.push(to ? { kind: 'address', subject: to } : { kind: 'address' })
    out.reasons.push(reason('authority_transfer', 'danger', `The commands hand a capability object (${type}) to ${to ?? who}. The simulation did not show the result.`,
      `This can hand over control of a package or coins: it gives ${who} your ${name}, which lets its holder ${authorityIn(type)?.power}. Do not sign it unless you mean to give that control away.`))
  }
}

/** 0x2::allowance is Sui's ERC-20 approval. No source covers spenders on Sui, so every one is unknown. */
function allowanceRules(input: AnalyzeInput, out: Analysis, meta: (type: string) => CoinMeta): void {
  /** What all allowances on one coin add up to. Two for half of the balance each are one for all of it. */
  const totals = new Map<string | null, bigint>()
  for (const { coinType, cap } of input.facts.allowances) totals.set(coinType, (totals.get(coinType) ?? 0n) + (cap ?? 0n))
  for (const { coinType, spender, app, cap, capKnown } of input.facts.allowances) {
    const balance = coinType === null ? undefined : input.balances.get(coinType)
    const total = totals.get(coinType) ?? 0n
    // Judged against what is left when this transaction also sends some of the coin away.
    const flow = coinType === null ? 0n : input.facts.flows.get(coinType) ?? 0n
    const left = balance === undefined || flow >= 0n ? balance : balance + flow > 0n ? balance + flow : 0n
    const unlimited = cap === null || (left === undefined ? total >= HUGE_ALLOWANCE : total * 100n >= left * DRAIN_PERCENT)
    // The app can hand the allowance to another spender, so naming the sender as the spender does not make it theirs.
    const who = app && spender === input.tx.sender ? `the app ${shortType(app)}` : partyLabel(spender, input.tx.sender)
    const coin = coinType === null ? 'your funds' : coinLabel(coinType, meta(coinType))
    out.approvals.push({ token: coinType ?? 'unknown', owner: input.tx.sender, spender: spender ?? 'unknown', amount: cap?.toString() ?? null, operator: false, unlimited })
    out.gaps.push(spender ? { kind: 'address', subject: spender } : { kind: 'address' })
    if (coinType === null) out.gaps.push({ kind: 'token' })
    const rateOnly = cap === null && capKnown
    const limit = cap === null ? (rateOnly ? 'with only a rate limit and no total cap' : 'with a cap Custos could not read') : `up to ${coinType === null ? `${cap} raw units` : coinAmount(coinType, cap, meta(coinType))}`
    out.actions.push(`lets ${who} spend ${coin}, ${limit}`)
    out.reasons.push(unlimited
      ? reason('unlimited_approval', 'danger', `Spending allowance on ${coinType ?? 'an unread type'} to unknown spender ${spender ?? 'unknown'}, ${cap === null ? limit : left === undefined ? 'for a very large amount' : `for ${DRAIN_PERCENT}% or more of what the wallet holds${total > cap ? ', together with the other allowances here' : ''}`}.`,
        `This lets ${who}, which Custos cannot check on Sui, keep taking ${coin} from your wallet, ${limit}, without asking again.${rateOnly ? ' The rate limit only sets how much can be taken in each period, not how much in total.' : ''} It could empty your balance.`)
      : reason('approval', 'warn', `Spending allowance of ${cap} on ${coinType ?? 'an unread type'} to spender ${spender ?? 'unknown'}, which Custos cannot check on Sui.`,
        `This lets ${who} take ${coin} from your wallet later, ${limit}. Custos cannot check who that is on Sui, so make sure you trust it.`))
  }
}

/** A thousandth of a whole coin, the least that counts as something coming back. Most Sui coins have 9 decimals. */
const realAmount = (record: Record<string, unknown> | undefined) => 10n ** BigInt(Math.max((recordDecimals(record) ?? 9) - 3, 0))

interface Back {
  /** `known`: USDC or a trusted coin. `unknown`: a clean but unlisted coin, or one GoPlus could not answer for. */
  kind: 'known' | 'unknown' | 'none'
  known: ReadonlyMap<string, bigint>
  /** The SUI an app pays. Said in the text, and never a reason to call an outflow less than a drain. */
  sui: bigint
}

/**
 * What the wallet gets back. As on Solana, a real amount of a clean but unlisted coin, or of one GoPlus could not answer
 * for, only lowers a drain to a warning. A coin GoPlus has no record for, one it warns about, or an object, counts as
 * nothing. So does SUI: no verified router on Sui would vouch for it, and a USD price can only make a rule stricter.
 *
 * Neither does anything count that was the sender's already. No framework call trades one coin for another, so only an
 * app can bring something in, and a coin that this transaction also redeems from stake, takes out of a kiosk or a
 * container, or mints, is never counted, whatever the amount.
 */
function whatComesBack({ facts, tokens }: AnalyzeInput): Back {
  const known = new Map<string, bigint>()
  let kind: Back['kind'] = 'none'
  let sui = 0n
  if (facts.packages.length > 0) {
    for (const [type, amount] of facts.flows) {
      if (amount <= 0n || facts.released.has(type) || facts.reached.has(type)) continue
      if (type === SUI_TYPE) {
        sui = amount
        continue
      }
      const record = tokens.records.get(type)
      if (amount < (DUST.get(type) ?? realAmount(record))) continue
      if (isTrustedCoin(type, record)) known.set(type, amount)
      else if (tokens.failed.has(type) || (record !== undefined && !suiTokenReasons(type, record).some((item) => item.severity !== 'info'))) kind = 'unknown'
    }
  }
  return { kind: known.size > 0 ? 'known' : kind, known, sui }
}

/** "90 USDC and 0.1 SUI", or null when nothing Custos can name comes back. */
function backText({ known, sui }: Back, meta: (type: string) => CoinMeta): string | null {
  const parts = [...known].slice(0, 2).map(([type, amount]) => coinAmount(type, amount, meta(type)))
  if (sui > 0n) parts.push(coinAmount(SUI_TYPE, sui))
  return parts.length > 0 ? `${sui < SUI_DUST && known.size === 0 ? 'only ' : ''}${parts.join(' and ')}` : null
}

/**
 * Whether what comes back can be the price of this outflow, or is only there to look like one. It goes by the shape
 * of a trade: one coin goes into a pool, which is an object, and another comes out. USD prices are applied after it.
 */
function priceOf(type: string, sent: bigint, back: Back, drained: number, facts: Facts): Back['kind'] {
  // One payment cannot be the price of several balances that are emptied together.
  if (back.kind === 'none' || drained > 1) return 'none'
  // Straight to someone's address is a payment, not a trade. Coins that an object holds are listed by the object's id.
  const objects = new Set((facts.effects?.objects ?? []).flatMap(({ id, before, after }) => [id, before?.owner.parent, after?.owner.parent]))
  const direct = facts.gains.reduce((sum, gain) => (gain.coinType === type && !objects.has(gain.owner) ? sum + gain.amount : sum), 0n)
  if (direct * 2n >= sent) return 'none'
  const usdc = back.known.get(USDC_TYPE)
  // 9 decimals against 6.
  if (type === SUI_TYPE && usdc !== undefined && back.known.size === 1 && usdc * 1000n * SUI_PER_USDC < sent) return 'none'
  return back.kind
}

function boxFact({ how, to }: Packed): string {
  return how === 'sent' ? `a container that goes to ${to}` : how === 'shared' ? 'a container that is shared with everyone' : how === 'frozen' ? 'a container that is frozen' : 'an object that the sender does not hold'
}

function boxLabel({ how, to }: Packed): string {
  return how === 'sent' && to ? `a container that goes to ${shortAddress(to)}` : how === 'shared' ? 'a container that anyone can open' : how === 'frozen' ? 'a container that is frozen for good' : 'an object that is not yours'
}

/** The share of a coin that leaves, in percent. Null when the balance is not known. */
function shareLeaving({ facts, balances }: AnalyzeInput, type: string, sent: bigint): bigint | null {
  const balance = balances.get(type)
  if (balance === undefined) return null
  const share = (part: bigint, whole: bigint) => {
    // More leaves than the balance that was read. The simulation is right about that, so the balance is out of date.
    const total = part > whole ? part : whole
    return part <= 0n || total < (DUST.get(type) ?? 0n) ? 0n : (part * 100n) / total
  }
  // Stake in the transaction counts as SUI held, and so does what comes out of a kiosk or a container. What leaves the
  // wallet balance is also judged alone, so neither can hide a drain of it.
  const extra = pulled(facts, type)
  const flow = facts.flows.get(type) ?? 0n
  const stake = type === SUI_TYPE ? facts.stakeBefore : 0n
  const staked = type === SUI_TYPE && facts.stakeDelta > 0n && extra === 0n ? facts.stakeDelta : 0n
  const held = balance + stake + extra + (extra > 0n && stake === 0n && flow > 0n ? flow : 0n)
  const [all, liquid] = [share(sent, held), share(-flow - staked, balance)]
  return all > liquid ? all : liquid
}

/** Coins that leave the wallet, by balance. */
function flowRules(input: AnalyzeInput, out: Analysis, meta: (type: string) => CoinMeta): void {
  const { facts, tx } = input
  if (!out.success) {
    if (facts.sendsTo.length > 0) {
      const who = facts.sendsTo.map((address) => partyLabel(address, tx.sender)).join(', ')
      out.actions.push(`sends coins or objects to ${who}`)
      out.reasons.push(reason('sui_transfer', 'warn', `The transaction sends coins or objects to ${facts.sendsTo.map((address) => address ?? 'an unread address').join(', ')}, and the simulation did not show which.`,
        `This sends coins or objects to ${who}, but the simulation did not show what or how much.`))
    }
    return
  }
  const back = whatComesBack(input)
  const got = backText(back, meta)
  const value = input.value ?? null
  const leaves = outflows(facts).map(([type, sent]) => ({ type, sent, percent: shareLeaving(input, type, sent) }))
  const drained = leaves.filter(({ percent }) => percent !== null && percent >= DRAIN_PERCENT).length
  let listed = 0
  if (facts.stakeDelta > 0n) out.actions.push(`stakes ${coinAmount(SUI_TYPE, facts.stakeDelta)}`)
  for (const { type, sent, percent } of leaves) {
    const label = coinAmount(type, sent, meta(type))
    const gains = facts.gains.filter((gain) => gain.coinType === type)
    const extra = pulled(facts, type)
    const source = extra > 0n ? ' Some or all of it does not come from your wallet balance but from something else you control, such as a kiosk, a container or stake.' : ''
    // Stake that goes away is listed with the objects. Here it only counts toward the share that leaves.
    let rest = sent - (type === SUI_TYPE ? facts.leaving.reduce((sum, item) => sum + item.principal, 0n) : 0n)
    for (const gain of gains) {
      const amount = gain.amount < rest ? gain.amount : rest
      if (amount <= 0n) break
      rest -= amount
      const text = coinAmount(type, amount, meta(type))
      out.assetChanges.push({ asset: type, from: tx.sender, to: gain.owner, amount: amount.toString() })
      // A long payout list is not repeated line by line. Each recipient is still a gap.
      if (++listed > CHANGE_CAP) continue
      out.actions.push(`sends ${text} to ${shortAddress(gain.owner)}`)
      out.reasons.push(reason('sui_transfer', 'info', `${amount} units of ${type} leave the wallet toward ${gain.owner}.`,
        `This sends ${text} to ${shortAddress(gain.owner)}. Check the recipient yourself: Custos cannot check addresses on Sui.${source}`))
    }
    if (rest > 0n) {
      // Into a pool, a contract or an object. Without an app call to explain it the destination is a gap of its own.
      const text = coinAmount(type, rest, meta(type))
      const box = facts.packages.length === 0 ? facts.packed.find((item) => item.coinType === type) : undefined
      out.assetChanges.push({ asset: type, from: tx.sender, to: box?.to ?? 'unknown', amount: rest.toString() })
      out.gaps.push(box?.to ? { kind: 'address', subject: box.to } : { kind: 'address' })
      if (box) {
        out.actions.push(`puts ${text} into ${boxLabel(box)}`)
        out.reasons.push(reason('sui_transfer', 'info', `${rest} units of ${type} leave the wallet inside ${boxFact(box)}.`,
          `This puts ${text} into ${boxLabel(box)}. ${box.how === 'frozen' ? 'Nobody can take them out again.' : 'Whoever controls it can take the coins.'}`))
      } else {
        out.actions.push(`puts ${text} into a contract`)
        out.reasons.push(reason('sui_transfer', 'info', `${rest} units of ${type} leave the wallet into a contract or an object, not to an address.`,
          `This puts ${text} into a contract or an object that Custos cannot check on Sui.`))
      }
    }
    if (percent === null) {
      out.gaps.push({ kind: 'balance' })
      continue
    }
    const stake = type === SUI_TYPE ? facts.stakeBefore : 0n
    const fact = `${sent} units of ${type} (${percent}% of the balance) leave the wallet`
    const what = `${label}${stake > 0n ? ' (staked SUI included)' : ''}, ${percent}% of what ${stake > 0n || extra > 0n ? 'Custos can see you hold' : 'you hold'}`
    const price = priceOf(type, sent, back, drained, facts)
    if (percent >= DRAIN_PERCENT && price === 'none') {
      const compared = value && `${valueSentence(value)} Custos cannot check on Sui that this return is a real trade.`
      out.reasons.push(got
        ? reason('balance_drain', 'danger', `${fact} and ${got} comes back. ${compared ?? 'Custos has no price to compare them with, so it cannot tell whether that is a fair return.'}`,
          `This sends out ${what}, and you get ${got} back. ${compared ?? 'Custos has no price to compare them with, so that could be far less than it is worth.'}`)
        : reason('balance_drain', 'danger', `${fact} and nothing Custos can value comes back.`,
          `This sends out ${what}, and Custos sees nothing of known value coming back. That looks like a drain.`))
    } else if (percent >= DRAIN_PERCENT && isLopsidedFor(value, type)) {
      // Without prices this return would lower the drain to a warning.
      out.reasons.push(reason('balance_drain', 'danger', `${fact}${got ? ` and ${got} comes back` : ''}. ${lopsidedText(value)}`,
        `This sends out ${what}${got ? `, and you get ${got} back` : ''}. ${lopsidedText(value)}`))
    } else if (percent >= DRAIN_PERCENT && price === 'unknown') {
      out.reasons.push(reason('large_outflow', 'warn', `${fact} for a coin that is not on a trusted list.`,
        `This sends out ${what}, and what you get back is a coin Custos does not recognise as trusted. Make sure that is what you intend.`))
    } else if (percent >= LARGE_PERCENT) {
      out.reasons.push(reason('large_outflow', 'warn', `${fact}${got ? ` and ${got} comes back` : ''}.`,
        got
          ? `This sends out ${what}, and you get ${got} back. ${value ? valueSentence(value) : 'Custos has no price to compare them with, so check that this is a fair return.'}`
          : `This sends out ${what}. Make sure that is what you intend.`))
    }
  }
  if (value?.lopsided && !out.reasons.some((item) => item.code === 'balance_drain')) out.reasons.push(valueMismatch(value, 'warn'))
  for (const box of facts.packed) {
    // Out of one container and into another. The amount is not listed, and no balance shows it.
    if (outflow(facts, box.coinType) > 0n) continue
    out.gaps.push(box.to ? { kind: 'address', subject: box.to } : { kind: 'address' })
    if (facts.minted.includes(box.coinType)) continue
    if (facts.packages.length > 0 && !facts.released.has(box.coinType)) continue
    const label = coinLabel(box.coinType, meta(box.coinType))
    out.actions.push(`puts ${label} into ${boxLabel(box)}`)
    out.reasons.push(reason('sui_transfer', 'warn', `An amount of ${box.coinType} that was not in the wallet balance ends up inside ${boxFact(box)}.`,
      `This moves ${label} from something you control, such as a kiosk or a container, into ${boxLabel(box)}. The simulation does not list how much.`))
  }
  for (const type of facts.unplaced) {
    const label = coinLabel(type, meta(type))
    out.gaps.push({ kind: 'address' })
    out.actions.push(`takes ${label} out of something you control`)
    out.reasons.push(reason('sui_transfer', 'warn', `${type} is taken out of a kiosk, a container or stake, and the simulation does not show it reach the wallet.`,
      `This takes ${label} out of something you control, such as a kiosk, a container or stake, and Custos does not see it arrive in your wallet. Someone else may end up with it.`))
  }
  for (const [type, amount] of facts.flows) {
    if (amount <= 0n) continue
    out.assetChanges.push({ asset: type, from: 'unknown', to: tx.sender, amount: amount.toString() })
    out.actions.push(`brings in ${coinAmount(type, amount, meta(type))}`)
  }
}

/** Coins minted here that go straight to someone else. They never were in the wallet, so no balance shows them leaving. */
function mintRules({ facts }: AnalyzeInput, out: Analysis, meta: (type: string) => CoinMeta): void {
  for (const type of facts.minted) {
    let own = outflow(facts, type)
    let total = 0n
    const owners = new Set<string | null>()
    for (const gain of facts.gains) {
      if (gain.coinType !== type) continue
      const covered = gain.amount < own ? gain.amount : own
      own -= covered
      if (gain.amount === covered) continue
      total += gain.amount - covered
      owners.add(gain.owner)
      out.assetChanges.push({ asset: type, from: 'unknown', to: gain.owner, amount: (gain.amount - covered).toString() })
    }
    // In a container the amount is not listed, so only say that they are new.
    if (outflow(facts, type) === 0n) for (const item of facts.packed) if (item.coinType === type && (item.how === 'sent' || item.how === 'shared')) owners.add(item.to)
    if (owners.size === 0) continue
    const what = total > 0n ? coinAmount(type, total, meta(type)) : `new units of ${coinLabel(type, meta(type))}`
    const [first] = owners
    const who = owners.size > 1 ? `${owners.size} other addresses` : first ? shortAddress(first) : 'a container anyone can open'
    out.actions.push(`mints ${what} to ${who}`)
    out.reasons.push(reason('sui_mint', 'warn', `The transaction mints ${total > 0n ? `${total} units` : 'new units'} of ${type} to ${[...owners].slice(0, 3).map((owner) => owner ?? 'a shared container').join(', ')}${owners.size > 3 ? ' and more' : ''}.`,
      `This creates ${what} and gives it to ${who}, using a TreasuryCap (the right to mint that coin). More supply can lower the value for everyone who holds it, so only sign it if you mean to mint for that address.`))
  }
}

/** The most SUI the sender may pay in fees: the simulated fee or the budget. Null when someone else pays, or it is dust. */
export function gasAtStake(tx: SuiTransactionData, facts: Facts): bigint | null {
  if (tx.gas.owner !== tx.sender) return null
  const fee = facts.effects?.gas ?? 0n
  const most = fee > tx.gas.budget ? fee : tx.gas.budget
  return most >= SUI_DUST ? most : null
}

/** The fee is left out of the outflow, so one that takes a large part of the wallet needs its own warning. */
function gasRules({ tx, facts, balances }: AnalyzeInput, out: Analysis): void {
  const most = gasAtStake(tx, facts)
  if (most === null) return
  const balance = balances.get(SUI_TYPE)
  if (balance === undefined) {
    out.gaps.push({ kind: 'balance' })
    return
  }
  const isLarge = (amount: bigint) => amount >= SUI_DUST && amount * 100n >= balance * LARGE_PERCENT
  if (!isLarge(most)) return
  const fee = facts.effects?.gas ?? 0n
  const charged = isLarge(fee)
  const amount = charged ? fee : most
  const text = coinAmount(SUI_TYPE, amount)
  const percent = amount >= balance ? 100n : (amount * 100n) / balance
  out.actions.push(charged ? `pays a network fee of ${text}` : `allows a network fee of up to ${text}`)
  out.reasons.push(reason('sui_high_gas', 'warn', `The ${charged ? 'simulated gas fee' : 'gas budget'} is ${amount} MIST, ${percent}% of the SUI balance.`,
    charged
      ? `The network fee for this is ${text}, ${percent}% of the SUI you hold. Fees on Sui are normally a small fraction of 1 SUI, so check the gas price before you sign.`
      : `This lets the network charge a fee of up to ${text}, ${percent}% of the SUI you hold. The simulated fee is lower, but the budget is what you agree to. Set a smaller one unless you need it.`))
}

const HOW_TEXT: Record<Exclude<Leaving['how'], 'sent' | 'open'>, string> = {
  shared: 'made public, so anyone may be able to use it',
  frozen: 'frozen for good, so it can never be moved or changed again',
  stored: 'put inside another object, which then controls it',
  destroyed: 'destroyed for good',
  converted: 'turned into another object that carries the same rights',
}

/** Objects that leave the wallet. A capability object is judged on its own, the rest once per destination. */
function objectRules(tx: SuiTransactionData, facts: Facts, out: Analysis): void {
  const plain = new Map<string, Leaving[]>()
  for (const item of facts.leaving) {
    if (item.how === 'open') {
      const name = shortType(item.type)
      out.actions.push(`uses a shared object that anyone can take from (${name})`)
      out.gaps.push({ kind: 'address', subject: item.id })
      out.reasons.push(reason('sui_shared_value', 'warn', `The transaction changes ${item.id} (${item.type}), which is shared with everyone.`,
        `This uses ${name} at ${shortAddress(item.id)}, which is shared, so anyone can take what is in it. If this adds coins or stake to it, you may lose them, and the simulation does not list how much.`))
      continue
    }
    // An app may move its own objects too. Only what was the wallet's, or can only have been, is listed as coming from it.
    if (item.how !== 'destroyed' && item.how !== 'converted') out.assetChanges.push({ asset: item.type, from: item.mine || facts.packages.length === 0 ? tx.sender : 'unknown', to: item.to ?? item.how, amount: '1' })
    if (item.to) out.gaps.push({ kind: 'address', subject: item.to })
    const authority = authorityIn(item.type)
    if (!authority) {
      const key = item.to ?? item.how
      plain.set(key, [...(plain.get(key) ?? []), item])
      continue
    }
    const name = shortType(item.type)
    const how = item.how === 'converted' && item.type.startsWith(TREASURY_CAP) ? 'turned into a Supply object, which carries the same right to mint' : HOW_TEXT[item.how as 'frozen']
    // Most capabilities work by reference, and anyone can read a frozen object.
    const opened = item.how === 'frozen' && authority.open
    if (item.how === 'sent' || item.how === 'shared' || opened || (item.how === 'stored' && facts.packages.length > 0)) {
      const inside = item.via ? ` inside ${shortType(item.via)}` : ''
      const where = item.how === 'sent' ? `goes to ${item.to}${inside}` : item.how === 'shared' ? `is shared with everyone${inside}` : opened ? 'is frozen, and anyone can use a frozen object' : 'goes into an object of a package Custos cannot check'
      const who = item.how === 'sent' ? shortAddress(item.to as string) : item.how === 'shared' || opened ? 'anyone' : 'code Custos cannot check'
      out.actions.push(`hands the control object ${name} to ${who}`)
      out.reasons.push(reason('authority_transfer', 'danger', `Capability object ${item.id} (${item.type}) ${where}.`,
        `This can hand over control of a package or coins: it gives ${who} your ${name}, which lets its holder ${authority.power}. Do not sign it unless you mean to give that control away.`))
    } else {
      if (item.how === 'stored') out.gaps.push({ kind: 'address' })
      out.actions.push(`${item.how === 'converted' ? 'converts' : 'gives up'} the control object ${name}`)
      out.reasons.push(reason('authority_change', 'warn', `Capability object ${item.id} (${item.type}) is ${how}.`,
        `Your ${name}, which lets its holder ${authority.power}, is ${how}. ${item.how === 'converted' ? 'Make sure you know who ends up with it.' : 'Only sign it if you mean to give that up.'}`))
    }
  }
  for (const [key, items] of plain) {
    const first = items[0] as Leaving
    const types = [...new Set(items.map((item) => shortType(item.type)))]
    const stake = items.reduce((sum, item) => sum + item.principal, 0n)
    const what = `${items.length} object${items.length === 1 ? '' : 's'} (${types.slice(0, 3).join(', ')}${types.length > 3 ? ', and more' : ''})${stake > 0n ? ` holding ${coinAmount(SUI_TYPE, stake)} of stake` : ''}`
    const value = items.every((item) => item.type === STAKED_SUI && item.principal > 0n) ? '' : ' or put a value on the objects'
    const contents = items.some((item) => isContainer(item.type)) ? ' Anything already stored inside goes with it, and Custos did not list what that is.' : ''
    const box = items.some((item) => item.via) ? ', inside a container that goes there' : ''
    const from = items.every((item) => item.mine) ? ' from your wallet' : items.length === 1 ? ', which your wallet did not hold directly (it was in a kiosk or another object, or is new),' : ', which were not all held by your wallet directly (they were in a kiosk or another object, or are new),'
    if (first.to) {
      out.actions.push(`sends ${what} to ${shortAddress(first.to)}`)
      out.reasons.push(reason('object_outflow', 'warn', `${what} ${items.every((item) => item.mine) ? 'leave the wallet toward' : 'go to'} ${key}.`,
        `This gives ${what}${from} to ${shortAddress(first.to)}${box}. Custos cannot check that address${value}.${contents}`))
    } else {
      const how = HOW_TEXT[first.how as 'shared']
      out.actions.push(`gives up ${what}`)
      out.gaps.push({ kind: 'address' })
      out.reasons.push(reason('object_outflow', 'warn', `${what}${items.every((item) => item.mine) ? ' from the wallet' : ''}: ${how}.`, `You do not hold ${what} after this: ${how}.${contents}`))
    }
  }
}

/**
 * Framework calls that destroy coins, or limit or end the rights of a capability object for good. The object may have
 * been inside a container, where the node does not list it, so this goes by the call.
 */
const FINAL_CALLS: Readonly<Record<string, string>> = {
  'coin::burn': 'destroys coins', 'coin_registry::burn': 'destroys coins', 'coin_registry::burn_balance': 'destroys coins',
  'balance::decrease_supply': 'destroys coins', 'token::burn': 'destroys tokens', 'token::spend': 'uses up tokens',
  'package::make_immutable': 'makes a package impossible to upgrade',
  'package::only_additive_upgrades': 'limits a package to upgrades that add code',
  'package::only_dep_upgrades': 'limits a package to upgrades that change its dependencies',
  'package::burn_publisher': 'destroys the Publisher object of a package',
  'coin_registry::make_supply_fixed': 'ends the right to mint a coin', 'coin_registry::make_supply_fixed_init': 'ends the right to mint a coin',
  'coin_registry::make_supply_burn_only': 'ends the right to mint a coin', 'coin_registry::make_supply_burn_only_init': 'ends the right to mint a coin',
  'coin_registry::delete_metadata_cap': 'ends the right to change the details of a coin',
}

/**
 * What the issuer of a coin does to those who hold it, or a validator to itself. Nothing leaves the wallet and no control
 * changes hands, but it is far more than a transfer. The second value says that it cannot be undone.
 */
const ISSUER_CALLS: Readonly<Record<string, [what: string, isFinal?: true]>> = {
  'coin_regulation::permanently_freeze_address': ['freezes an address for a coin you issue, for good', true],
  'coin_regulation::freeze_address': ['freezes an address for a coin you issue'],
  'coin_regulation::enable_global_pause': ['stops a coin you issue for everyone who holds it'],
  'coin_regulation::issue_seize_auth': ['makes an object that can seize a coin you issue from a frozen address'],
  'coin::deny_list_v2_enable_global_pause': ['stops a coin you issue for everyone who holds it'],
  'coin::deny_list_v2_add': ['freezes an address for a coin you issue'],
  'coin::deny_list_add': ['freezes an address for a coin you issue'],
}
/** Calls of 0x3::sui_system that only work for a validator. */
const VALIDATOR_CALL = /validator|commission|gas_price|operation_cap/

function issuerCall({ package: id, module, function: name }: Call): [what: string, isFinal?: true] | undefined {
  if (id === SUI_FRAMEWORK) return ISSUER_CALLS[`${module}::${name}`]
  if (id !== SUI_SYSTEM || module !== 'sui_system' || !VALIDATOR_CALL.test(name)) return undefined
  if (name === 'request_remove_validator') return ['takes your validator out of the active set from the next epoch', true]
  if (name === 'request_remove_validator_candidate') return ['withdraws your validator candidate', true]
  return name.endsWith('pubkey') || name.endsWith('operation_cap') ? ['changes the keys or rights your validator works with'] : ['changes how your validator is set up']
}

function finalRules(facts: Facts, out: Analysis): void {
  const destroyed = facts.leaving.some((item) => item.how === 'destroyed')
  for (const call of facts.calls) {
    const name = `${call.module}::${call.function}`
    const [action, isFinal] = issuerCall(call) ?? []
    if (action) {
      const coin = call.package === SUI_FRAMEWORK && call.typeArguments[0] ? ` (${shortType(call.typeArguments[0])})` : ''
      out.actions.push(action)
      out.reasons.push(reason(coin ? 'sui_issuer_action' : 'sui_validator_action', 'warn', `${name} ${action}${coin}.${isFinal ? ' It cannot be undone.' : ''}`,
        `This ${action}${coin}${isFinal ? ', and that cannot be undone' : ''}. Only sign it if you mean to do that.`))
      continue
    }
    const what = call.package === SUI_FRAMEWORK ? FINAL_CALLS[name] : undefined
    if (!what) continue
    const isCoin = what.includes('coins') || what.includes('tokens')
    // Already said when the object was the wallet's own.
    if (!isCoin && destroyed) continue
    out.actions.push(what)
    out.reasons.push(reason(isCoin ? 'sui_burn' : 'authority_change', 'warn', `${name} ${what}. It cannot be undone.`,
      `This ${what}, and that cannot be undone. Only sign it if you mean to do that.`))
  }
}

/**
 * Many different assets to one address, or opened to everyone: the shape of a wallet drainer. A trade does not look like
 * that, because what is sold goes into an object. So nothing that comes back makes up for it.
 */
function sweepRules(input: AnalyzeInput, out: Analysis, meta: (type: string) => CoinMeta): void {
  const { facts } = input
  /** Keyed by address. Null is a shared object, which anyone may use. */
  const assets = new Map<string | null, Set<string>>()
  const add = (to: string | null, asset: string) => assets.set(to, (assets.get(to) ?? new Set()).add(asset))
  for (const item of facts.leaving) {
    if (item.how === 'sent' || item.how === 'shared') add(item.to, item.id)
    // Taken by an app that also gives an object of its own to someone else. The node does not say what is in that one.
    else if (item.how === 'stored') for (const to of facts.boxesTo) add(to, item.id)
  }
  const lost = new Set(outflows(facts).map(([type]) => type))
  for (const gain of facts.gains) if (lost.has(gain.coinType)) add(gain.owner, gain.coinType)
  for (const { coinType, how, to } of facts.packed) {
    if ((how === 'sent' || how === 'shared') && (lost.has(coinType) || (facts.packages.length === 0 && !facts.minted.includes(coinType)))) add(to, coinType)
  }
  const got = backText(whatComesBack(input), meta)
  const value = input.value
  const fact = got ? `${got} comes back${value ? '' : ', which Custos has no price to compare with them'}` : 'nothing of known value comes back'
  const text = `That is what a wallet drainer does.${got ? ` You get ${got} back${value ? '.' : ', and Custos has no price to compare it with.'}` : ''}`
  let isFound = false
  for (const [to, set] of assets) {
    if (set.size < SWEEP_AT) continue
    isFound = true
    out.reasons.push(to === null
      ? reason('asset_sweep', 'danger', `${set.size} different coins and objects leave the wallet and are shared with everyone, and ${fact}.`,
        `This moves ${set.size} different coins and objects from your wallet to a place anyone can use. ${text}`)
      : reason('asset_sweep', 'danger', `${set.size} different coins and objects leave the wallet toward one address, ${to}, and ${fact}.`,
        `This moves ${set.size} different coins and objects from your wallet to one address, ${shortAddress(to)}. ${text}`))
  }
  // Split over a few addresses it is the same sweep. One gift each to many people is not.
  const all = new Set([...assets.values()].flatMap((set) => [...set]))
  if (isFound || all.size < SWEEP_AT || assets.size * 2 > all.size) return
  out.reasons.push(reason('asset_sweep', 'danger', `${all.size} different coins and objects leave the wallet toward ${assets.size} places, and ${fact}.`,
    `This moves ${all.size} different coins and objects from your wallet to only ${assets.size} other places. ${text}`))
}

function packageRules(sender: string, facts: Facts, out: Analysis): void {
  if (facts.publishes) {
    out.actions.push('publishes a Move package')
    out.gaps.push({ kind: 'package' })
    out.reasons.push(reason('sui_publish', 'warn', 'The transaction publishes a Move package. Custos does not read its code.',
      'This puts new code on Sui from your wallet, and the code runs once when it is published. Only sign it if you built this package.'))
  }
  for (const id of facts.upgrades) {
    out.actions.push(`upgrades the package ${shortAddress(id)}`)
    out.gaps.push({ kind: 'package', subject: id })
    out.reasons.push(reason('sui_upgrade', 'warn', `The transaction upgrades the Move package ${id}. Custos does not read the new code.`,
      `This replaces the code of the package ${shortAddress(id)}, which can affect everyone who uses it. Only sign it if you built the new version.`))
  }
  if (facts.packages.length === 0) return
  for (const id of facts.packages) out.gaps.push({ kind: 'package', subject: id })
  const calls = [...new Set(facts.calls.filter((call) => facts.packages.includes(call.package)).map(callLabel))]
  out.actions.push(`calls ${calls.length > 2 ? `${calls.slice(0, 2).join(', ')} and ${calls.length - 2} more functions` : calls.join(' and ')}`.replace('and 1 more functions', 'and 1 more function'))
  const one = facts.packages.length === 1
  const moves = out.assetChanges.some((change) => change.from === sender) || out.approvals.length > 0
  out.reasons.push(reason('sui_unknown_package', moves ? 'warn' : 'info',
    `The transaction calls ${one ? 'a package' : `${facts.packages.length} packages`} Custos has no verified name for (${facts.packages.slice(0, 3).join(', ')}).`,
    `This runs code from ${one ? `the package ${shortAddress(facts.packages[0] as string)}` : `${facts.packages.length} packages`} that Custos cannot check on Sui. That is normal for swaps and apps, but make sure you trust the app that built this.`))
}

/** Only the first changes are listed in the response. Every one of them was judged. */
export function capChanges(changes: AssetChange[]): AssetChange[] {
  return changes.slice(0, CHANGE_CAP)
}
