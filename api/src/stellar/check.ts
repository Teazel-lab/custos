import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { knownKey } from '../lookalike'
import { lookupPrices, type Prices } from '../prices'
import type { AppEnv, Approval, CheckResponse, Providers, ValueUsd } from '../types'
import { compareValue, LOPSIDED_PERCENT, type Flow } from '../value'
import { analyze } from './analyze'
import { contractOf, isKnownAsset, issuerOf, XLM } from './assets'
import { balanceKey, isOnContract, type ExplainedReason } from './context'
import { accountsOf, actors, collect, ownerOf, type Facts, type Side, type Trade } from './facts'
import { stellarLookalikes } from './lookalike'
import type { ParsedStellar, StellarRequestType } from './parse'
import type { ScVal } from './scval'
import { clean, clip, coverageExplanation, coverageMessage, Names, summarize, type GapKind } from './plain'
import { readAccount, readBalance, readClaim, readControlled, readLabel, readLedger, readOffer, readPool, session, simulate, type Account, type Answer, type Session, type Simulated } from './rpc'
import { addressOf, isContract, keyBytes } from './strkey'
import { signedHash, type Memo, type Operation, type Signature } from './tx'

const DEADLINE_MS = 14_000
const CHECK_TTL = 60
/** One call each. Whoever is past a cap is a gap. */
export const ACTOR_CAP = 5
export const PARTY_CAP = 8
export const POOL_CAP = 4
export const CLAIM_CAP = 4
/** Open offers that are changed. What one past the cap gives back is not known, which only makes the result stricter. */
export const OFFER_CAP = 4
/** Balances of token contracts, and of accounts that are contracts. */
export const BALANCE_CAP = 6
/** Names of token contracts, two calls each. */
export const TOKEN_CAP = 2
const UNCHECKED_CAP = 50
const OPERATION_CAP = 20
const TEXT_CAP = 900

/** What Stellar coverage looked like for this check. */
export interface StellarCoverage {
  /** GoPlus does not cover Stellar, so any asset but the known ones is `missing`. */
  tokenReputation: 'missing' | 'not_needed'
  /** `missing` as soon as anybody else receives funds, rights or a call. */
  addressReputation: 'missing' | 'not_needed'
  /** Only contract calls are simulated. Everything else is done by the network itself, exactly as it is written. */
  /** `partial`: it ran, but it has more events than Custos reads, so transfers and approvals can be missing. */
  simulation: 'ok' | 'partial' | 'failed' | 'unavailable' | 'wrong_chain' | 'not_needed'
  accountState: 'ok' | 'unavailable' | 'wrong_chain' | 'not_needed'
  /** Assets and accounts that could not be checked. */
  unchecked: string[]
  notes: string[]
}

export interface StellarOperationView {
  /** The account the operation acts for. */
  source: string
  /** As Horizon names it: payment, set_options, invoke_host_function, ... */
  type: string
  /** The contract and method of a contract call. */
  contract?: string
  method?: string
}

/** The EVM check response, with the accounts, the operations and Stellar coverage added. Reasons always carry an explanation. */
export interface StellarCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'stellar'
  /** The account the caller named as the one that signs. Null when the caller named none. */
  signer: string | null
  /** The account the transaction acts for, unless an operation names another one. */
  source: string
  /** Whoever pays the fee, when that is somebody else (a fee bump). */
  feeSource?: string
  requestType: StellarRequestType
  /** The hash of the transaction on mainnet, as wallets and explorers show it. */
  hash: string
  operations: StellarOperationView[]
  /** Untrusted text or number, chosen by whoever built the transaction. */
  memo?: { type: string; value: string }
  reasons: ExplainedReason[]
  summary: string
  coverage: StellarCoverage
}

/**
 * Stellar mainnet check. Reads every operation, looks at the accounts on a Horizon server verified as mainnet, and simulates
 * contract calls on a Stellar RPC verified the same way. No reputation source covers Stellar, so a request that involves
 * anyone else is always incomplete and never `safe`.
 */
export async function runStellarCheck(env: AppEnv, input: ParsedStellar, parent?: AbortSignal): Promise<StellarCheckResponse> {
  return (await judgeStellar(env, input, parent)).result
}

/** What a spending policy looks at besides the result: whole lists, where the result only shows the first lines of each. */
export interface StellarPolicyView {
  /** Accounts and contracts that get funds, rights or a call. */
  parties: string[]
  /** Assets and token contracts that leave or may be spent. */
  tokens: string[]
  /** Stroops of XLM that leave the accounts the signer has a key for. Null when a part of it could not be read. */
  spent: string | null
  unlimited: boolean
  /** Something that can name a party or a token could not be read. */
  unread: boolean
  /** Whoever gets something in the simulation, and every address in the arguments of a constructor, or of a call that Custos does not decode. */
  named: string[]
  /** The bytes in those arguments, in hex. */
  data: string[]
  /** The caller named no signer, and the transaction can belong to another wallet than its source. */
  isSignerOpen: boolean
}

/** Every address, and all bytes, in the arguments of a call. */
function mentionsIn(values: ScVal[], named: Set<string>, data: Set<string>): void {
  for (const value of values) {
    if (value.type === 'address') named.add(addressOf(value.id) ?? value.id)
    else if (value.type === 'string') named.add(value.text)
    else if (value.type === 'bytes') data.add(value.hex)
    else if (value.type === 'vec') mentionsIn(value.items, named, data)
    else if (value.type === 'map') mentionsIn(value.entries.flat(), named, data)
  }
}

/** With one account in it, a transaction is that account's own, unless somebody else has a key for it too. */
function isSignerOpen(input: ParsedStellar, facts: Facts, accounts: ReadonlyMap<string, Answer<Account>>): boolean {
  if (input.signer !== null) return false
  const { tx: { source }, feeBump } = input.envelope
  const account = accounts.get(source.id)
  const isShared = account?.kind !== 'ok' || account.value.signers.some((item) => item.weight > 0 && item.key !== source.id)
  return input.claimed !== null || input.isTemplate || facts.acting.length > 1 || (feeBump !== null && feeBump.source.id !== source.id) || isShared
}

/** No list is cut here. Whatever a cap or a failed read left out sets `unread`, because the called contract can cause that. */
function policyViewOf(input: ParsedStellar, facts: Facts, approvals: Approval[], sim: Answer<Simulated> | null, pools: ReadonlyMap<string, unknown>, claims: ReadonlyMap<string, Answer<unknown>>, accounts: ReadonlyMap<string, Answer<Account>>): StellarPolicyView {
  const own = input.signer ?? input.envelope.tx.source.id
  const moves = [...facts.moves, ...facts.allowed]
  const tokens = [...new Set([...moves.map((move) => move.asset), ...facts.approvals.map((item) => item.token), ...facts.witnessed.map((item) => item.asset)])]
  const operations = input.envelope.tx.operations.filter((op) => facts.isMine(ownerOf(input, op)))
  const isAmountUnread = (sim?.kind === 'ok' && sim.value.ok && sim.value.unreadAuth > 0) || operations.some((op) => op.type === 'liquidity_pool_deposit' && !pools.has(op.pool))
  const [named, data] = [new Set([...facts.receivers].map((id) => addressOf(id) ?? id)), new Set<string>()]
  for (const { read, args } of facts.calls) if (read.kind === 'unknown' || read.kind === 'upgrade' || read.kind === 'admin') mentionsIn(args, named, data)
  // Nobody reads what a constructor does with its arguments. Code that another contract keeps is named by that contract.
  for (const { args, code } of facts.creates) {
    mentionsIn(args, named, data)
    if (code.type === 'external') named.add(addressOf(code.owner) ?? code.owner)
  }
  const isClaimUnread = operations.some((op) => op.type === 'claim_claimable_balance' && claims.get(op.id)?.kind !== 'ok')
  return {
    parties: [...new Set([...facts.parties.keys(), ...moves.flatMap((move) => move.to ?? []), ...facts.approvals.map((item) => item.spender), ...facts.witnessed.map((item) => item.to)])],
    tokens,
    spent: isAmountUnread ? null : facts.moves.reduce((sum, move) => (move.asset === XLM && move.to !== move.owner && move.to !== own ? sum + move.amount : sum), 0n).toString(),
    unlimited: approvals.some((item) => item.unlimited),
    unread: isAmountUnread || isClaimUnread || (facts.isNamesCut && tokens.some((token) => token !== XLM && issuerOf(token) === null)),
    named: [...named],
    data: [...data],
    isSignerOpen: isSignerOpen(input, facts, accounts),
  }
}

/** `isFinal` is false when a source was down, so the same check may say more in a moment. */
async function judgeStellar(env: AppEnv, input: ParsedStellar, parent?: AbortSignal): Promise<{ result: StellarCheckResponse; policyView: StellarPolicyView; isFinal: boolean }> {
  const on = session(env, parent ?? AbortSignal.timeout(DEADLINE_MS))
  const { tx, feeBump } = input.envelope
  const { signer } = input
  const hasCalls = tx.operations.some((op) => op.type === 'invoke_host_function')
  // Deposits first, because what they lose depends on the pool. A withdrawal is judged without it.
  const poolIds = [...new Set((['liquidity_pool_deposit', 'liquidity_pool_withdraw'] as const).flatMap((type) => tx.operations.flatMap((op) => (op.type === type ? [op.pool] : []))))]
  // Stellar runs a contract call only when it is the only operation, and so does the simulation.
  const canSimulate = hasCalls && tx.operations.length === 1
  const needsLedger = tx.minLedger > 0n || tx.maxLedger > 0n || tx.minSequenceGap > 0n
  const claimIds = [...new Set(tx.operations.flatMap((op) => (op.type === 'claim_claimable_balance' ? [op.id] : [])))]
  // What a changed offer gives back only matters next to something that can take it.
  const isChange = (op: Operation) => (op.type === 'manage_sell_offer' || op.type === 'manage_buy_offer') && op.offerId > 0n
  const offerIds = tx.operations.every(isChange) ? [] : [...new Set(tx.operations.flatMap((op) => (isChange(op) && 'offerId' in op ? [String(op.offerId)] : [])))]
  const acting = actors(input)
  // With more accounts than Custos reads, one question more tells which of them the signer has a key for.
  const askControl = async (count: number) => (signer !== null && !isContract(signer) && count > ACTOR_CAP ? readControlled(on, signer) : null)
  const [firstStates, poolStates, sim, ledger, claimStates, offerStates, firstControl] = await Promise.all([
    readAll(acting.slice(0, ACTOR_CAP), (id) => readAccount(on, id)),
    readAll(poolIds.slice(0, POOL_CAP), (id) => readPool(on, id)),
    canSimulate ? simulate(on, tx) : null,
    needsLedger ? readLedger(on) : null,
    readAll(claimIds.slice(0, CLAIM_CAP), (id) => readClaim(on, id)),
    readAll(offerIds.slice(0, OFFER_CAP), (id) => readOffer(on, id)),
    askControl(acting.length),
  ])
  // Whoever has to allow the call can only show up in the simulation.
  const late = sim?.kind === 'ok' && sim.value.ok ? accountsOf(sim.value.auth).filter((id) => !acting.includes(id)) : []
  const [lateStates, lateControl] = await Promise.all([
    readAll(late.slice(0, Math.max(ACTOR_CAP - firstStates.size, 0)), (id) => readAccount(on, id)),
    firstControl === null && late.length > 0 ? askControl(acting.length + late.length) : null,
  ])
  const actorStates = new Map([...firstStates, ...lateStates])
  const control = firstControl ?? lateControl
  const controlled = control?.kind === 'ok' ? control.value : null
  const cleared = new Set<string>()
  for (const id of [...acting, ...late]) {
    if (controlled === null || actorStates.get(id)?.kind === 'ok') continue
    const own = controlled.get(id)
    if (own) actorStates.set(id, { kind: 'ok', value: own })
    else if (id !== signer) cleared.add(id)
  }
  const [pools, claims] = [values(poolStates), values(claimStates)]
  const now = BigInt(Math.floor(Date.now() / 1000))
  const facts = collect(input, actorStates, pools, sim?.kind === 'ok' ? sim.value : null, now, claims, cleared)

  const parties = [...facts.parties.keys()].filter((id) => id.startsWith('G') && !actorStates.has(id)).slice(0, PARTY_CAP)
  const tokens = tokensToRead(facts)
  const held = balancesToRead(facts)
  const skipped = new Set([...[...acting, ...late].filter((id) => !actorStates.has(id)), ...poolIds.slice(POOL_CAP), ...claimIds.slice(CLAIM_CAP), ...[...held.keys()].slice(BALANCE_CAP)])
  const names = new Names(signer)
  const [partyStates, balances, labels, signatures] = await Promise.all([
    readAll(parties, (id) => readAccount(on, id)),
    readAll([...held.keys()].slice(0, BALANCE_CAP), (key) => readBalance(on, tx.source.id, ...held.get(key)!)),
    readAll(tokens, (token) => readLabel(on, tx.source.id, token)),
    checkSignatures(input, actorStates),
  ])
  for (const [token, label] of values(labels)) names.setLabel(token, label)
  const accounts = new Map([...actorStates, ...partyStates])
  // Both assets of each pool that gets a deposit of the account, or that pays out something that can go on from there.
  const pooled = tx.operations.flatMap((op) => ((op.type === 'liquidity_pool_deposit' || (op.type === 'liquidity_pool_withdraw' && facts.moves.length > 0)) && facts.isMine(ownerOf(input, op)) ? [pools.get(op.pool) ?? []] : []))
  const { values: trades, parts, covers, total, shown, rates } = await compareTrades(on, facts, names, pooled)
  const analysis = analyze({ input, facts, names, accounts, pools, claims, offers: values(offerStates), sim, balances: values(balances), values: trades, parts, covers, total, rates, skipped, signatures, now, ledger: ledger?.kind === 'ok' ? ledger.value : null })
  const valueUsd = shown(analysis.passedOn)

  const lookalike = stellarLookalikes(input.known, facts.parties)
  const found: ExplainedReason[] = [...lookalike.reasons.map((reason) => ({ ...reason, explanation: reason.explanation ?? reason.message })), ...analysis.reasons]
  const gaps = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.subject ? [clean(gap.subject, 200)] : [])))].slice(0, UNCHECKED_CAP)
  if (gaps.size > 0) found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(gaps), explanation: coverageExplanation(gaps, unchecked) })
  const reasons = ordered(dedupe(found) as ExplainedReason[])
  const providers: Providers = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }
  // Missing data never reads as safe: an incomplete safe is a warn, as on every other chain.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), providers, gaps.size > 0)
  const simulation = simulationState(hasCalls, sim)
  const result: StellarCheckResponse = {
    chain: 'stellar',
    signer,
    source: tx.source.id,
    ...(feeBump ? { feeSource: feeBump.source.id } : {}),
    requestType: input.type,
    hash: hex(feeBump ? signedHash(feeBump.bytes, true) : signedHash(tx.bytes)),
    verdict,
    score,
    complete,
    providers,
    reasons,
    operations: operationViews(input),
    ...memoView(tx.memo),
    simulation: {
      mode: simulation === 'ok' || simulation === 'partial' || simulation === 'failed' ? 'simulate' : 'call',
      success: analysis.success && simulation !== 'unavailable' && simulation !== 'wrong_chain',
      revertReason: analysis.failure ?? (simulation === 'unavailable' || simulation === 'wrong_chain' ? 'simulation unavailable' : null),
      assetChanges: analysis.assetChanges,
      approvals: analysis.approvals.slice(0, OPERATION_CAP).map((item) => ({ ...item, token: clean(item.token, 200) })),
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(analysis.actions, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    ...(lookalike.lookalikes.length > 0 ? { lookalikes: lookalike.lookalikes } : {}),
    ...(valueUsd ? { valueUsd } : {}),
    coverage: {
      tokenReputation: gaps.has('token') ? 'missing' : 'not_needed',
      addressReputation: gaps.has('address') ? 'missing' : 'not_needed',
      simulation,
      accountState: stateOf(actorStates.get(signer ?? tx.source.id), signer),
      unchecked,
      notes: ['GoPlus, Honeypot.is, ScamSniffer and the Custos registry do not cover Stellar, so assets and accounts there cannot be checked.'],
    },
  }
  const down = control?.kind === 'unavailable' || control?.kind === 'wrong_chain' || [actorStates, partyStates, poolStates, claimStates, offerStates, balances, labels].some((answers: ReadonlyMap<string, Answer<unknown>>) => [...answers.values()].some((answer) => answer.kind !== 'ok'))
  return { result, policyView: policyViewOf(input, facts, analysis.approvals, sim, pools, claimStates, actorStates), isFinal: !down && ledger?.kind !== 'unavailable' && ledger?.kind !== 'wrong_chain' && (sim === null || sim.kind === 'ok') && !gaps.has('price') }
}

function simulationState(hasCalls: boolean, sim: Answer<Simulated> | null): StellarCoverage['simulation'] {
  if (!hasCalls) return 'not_needed'
  if (sim === null) return 'failed'
  if (sim.kind !== 'ok') return sim.kind
  if (!sim.value.ok) return 'failed'
  return sim.value.truncated ? 'partial' : 'ok'
}

function stateOf(answer: Answer<Account> | undefined, signer: string | null): StellarCoverage['accountState'] {
  if (signer !== null && isContract(signer)) return 'not_needed'
  return answer?.kind ?? 'unavailable'
}

const hex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')
const memoView = (memo: Memo): Pick<StellarCheckResponse, 'memo'> => (memo.type === 'none' ? {} : { memo: { type: memo.type, value: clean(memo.value, 100) } })

function operationViews({ envelope: { tx } }: ParsedStellar): StellarOperationView[] {
  return tx.operations.slice(0, OPERATION_CAP).map((op) => ({
    source: (op.source ?? tx.source).id,
    type: op.type,
    ...(op.type === 'invoke_host_function' && op.call.type === 'invoke' ? { contract: op.call.contract, method: op.call.fn } : {}),
  }))
}

async function readAll<T>(items: string[], read: (item: string) => Promise<Answer<T>>): Promise<Map<string, Answer<T>>> {
  return new Map(await Promise.all(items.map(async (item): Promise<[string, Answer<T>]> => [item, await read(item)])))
}

/** What was read. Anything that did not answer is left out, and the rules treat it as a gap. */
function values<T>(answers: Map<string, Answer<T | null>>): Map<string, T> {
  return new Map([...answers].flatMap(([key, answer]): [string, T][] => (answer.kind === 'ok' && answer.value !== null ? [[key, answer.value]] : [])))
}

/** Everything that leaves or may be spent. What the calls and authorizations name comes first, because any contract can make up an event. */
function outgoing({ calls, moves, allowed, approvals, assetOf }: Facts): { owner: string; asset: string }[] {
  const named = new Set(calls.map((call) => assetOf(call.contract)))
  const all = [...allowed, ...moves, ...approvals.filter((item) => item.amount !== null).map((item) => ({ owner: item.owner, asset: item.token }))]
  return [...all.filter((item) => named.has(item.asset)), ...all.filter((item) => !named.has(item.asset))]
}

/** Token contracts that no classic asset stands behind. */
const tokensToRead = (facts: Facts): string[] => [...new Set([...outgoing(facts).map((item) => item.asset), ...facts.approvals.map((item) => item.token)])].filter((asset) => asset !== XLM && issuerOf(asset) === null).slice(0, TOKEN_CAP)

/** Balances that Horizon does not know: the contract to ask and the owner, by balanceKey(). */
const balancesToRead = (facts: Facts): Map<string, [contract: string, owner: string]> =>
  new Map(outgoing(facts).flatMap(({ owner, asset }): [string, [string, string]][] => (isOnContract(owner, asset) ? [[balanceKey(owner, asset), [contractOf(asset), owner]]] : [])))

type Shown = (passedOn: ReadonlyMap<string, bigint>) => ValueUsd | null

/** What each trade gives and gets in USD, for the assets Custos knows, and the prices of what goes into pools. CoinGecko lists them by their contract. */
async function compareTrades(on: Session, facts: Facts, names: Names, pooled: string[][]): Promise<{ values: Map<Trade, ValueUsd>; parts: Map<Trade, ValueUsd>; covers: Map<Trade, ValueUsd>; total: ValueUsd | null; shown: Shown; rates: Map<string, number> }> {
  // An asset nobody vouches for has no price Custos would trust, and then the other side cannot be compared either.
  const trades = facts.trades.filter((trade) => [...trade.out, ...trade.back].every((side) => isKnownAsset(side.asset)))
  const [found, parts, covers] = [new Map<Trade, ValueUsd>(), new Map<Trade, ValueUsd>(), new Map<Trade, ValueUsd>()]
  // The part that Custos knows can be compared on its own. Nobody can hide a loss there with an asset they made up.
  const known = facts.trades.filter((trade) => trade.allowed.some((side) => isKnownAsset(side.asset)))
  const assets = new Set([...known.flatMap((trade) => [...trade.allowed, ...trade.back].map((side) => side.asset)).filter(isKnownAsset), ...pooled.filter((pair) => pair.every(isKnownAsset)).flat()])
  if (assets.size === 0) return { values: found, parts, covers, total: null, shown: () => null, rates: new Map() }
  const priced = (asset: string) => (asset === XLM ? XLM : contractOf(asset))
  const prices = await lookupPrices(on.env, 'stellar', [...assets].map(priced), on.signal)
  const byKey = new Map([...prices].map(([asset, price]) => [facts.assetOf(asset), price]))
  const flow = (sides: Side[]): Flow[] => {
    const sums = new Map<string, bigint>()
    for (const { asset, amount } of sides) sums.set(asset, (sums.get(asset) ?? 0n) + amount)
    return [...sums].map(([asset, amount]) => ({ asset, amount, decimals: names.decimals(asset), vouched: isKnownAsset(asset) }))
  }
  const compare = (list: Trade[]) => compareValue(byKey, { out: flow(list.flatMap((trade) => trade.out)), in: flow(list.flatMap((trade) => trade.back)) })
  for (const trade of trades) {
    const value = compare([trade])
    if (value) found.set(trade, value)
  }
  const knownOnly = (sides: Side[]) => sides.filter((side) => isKnownAsset(side.asset))
  for (const trade of known) {
    // An unknown asset that comes back is worth nothing here, as one that CoinGecko does not list.
    const withUnknown: Prices = new Map([...trade.back.filter((side) => !isKnownAsset(side.asset)).map((side) => [side.asset, { state: 'unpriced' }] as const), ...byKey])
    const [part, cover] = [trade.out, trade.allowed].map((sides) => compareValue(withUnknown, { out: flow(knownOnly(sides)), in: flow(sides === trade.out ? trade.back : trade.kept) }))
    if (part) parts.set(trade, part)
    if (cover) covers.set(trade, cover)
  }
  const rates = new Map([...byKey].flatMap(([asset, price]): [string, number][] => (price.state === 'priced' ? [[asset, price.usd]] : [])))
  const all = trades.length > 0 ? compare(trades) : null
  // Fair trades must not hide the bad ones next to them.
  const bad = trades.filter((trade) => (found.get(trade)?.returnedPercent ?? 100) < LOPSIDED_PERCENT)
  const total = [bad.length > 0 ? compare(bad) : null, all].find((value) => value?.lopsided) ?? null
  // The field is about what comes back to the wallet, so it needs every trade, and none that pays somebody else.
  const isWhole = trades.length === facts.trades.length && trades.every((trade) => trade.to === trade.owner)
  /** Net: what one trade brings in and another takes is no part of it, and neither is what is sent on afterwards. */
  const shown: Shown = (passedOn) => {
    if (!isWhole || all === null) return null
    const sums = new Map<string, bigint>()
    for (const { back } of trades) for (const { asset, amount } of back) sums.set(asset, (sums.get(asset) ?? 0n) + amount)
    for (const [asset, amount] of passedOn) sums.set(asset, amount < (sums.get(asset) ?? 0n) ? sums.get(asset)! - amount : 0n)
    for (const { out } of trades) for (const { asset, amount } of out) sums.set(asset, (sums.get(asset) ?? 0n) - amount)
    const sides = [...sums].map(([asset, amount]): Side => ({ asset, amount }))
    const [out, back] = [sides.filter(({ amount }) => amount < 0n).map(({ asset, amount }) => ({ asset, amount: -amount })), sides.filter(({ amount }) => amount > 0n)]
    return out.length === 0 || (back.length === 0 && passedOn.size === 0) ? null : compareValue(byKey, { out: flow(out), in: flow(back) })
  }
  return { values: found, parts, covers, total, shown, rates }
}

/**
 * Finds the key of each signature by its hint and verifies it on the hash for mainnet. A signature that fits none of the
 * accounts in the transaction can be from anybody.
 */
async function checkSignatures({ envelope: { tx, feeBump }, signer }: ParsedStellar, accounts: ReadonlyMap<string, Answer<Account>>): Promise<'ok' | 'forged' | 'unchecked'> {
  const keys = new Set([...actorsOf(accounts), tx.source.id, ...tx.operations.flatMap((op) => op.source?.id ?? []), ...(feeBump ? [feeBump.source.id] : []), ...tx.extraSigners.filter((item) => item.type === 'key').map((item) => item.id), ...(signer !== null && !isContract(signer) ? [signer] : [])])
  const all: [Signature, Uint8Array][] = [...tx.signatures.map((item): [Signature, Uint8Array] => [item, signedHash(tx.bytes)]), ...(feeBump ? feeBump.signatures.map((item): [Signature, Uint8Array] => [item, signedHash(feeBump.bytes, true)]) : [])]
  const states = await Promise.all(all.map(async ([{ hint, bytes }, hash]) => {
    const fitting = [...keys].filter((id) => keyBytes(id).subarray(28).every((byte, i) => byte === hint[i]))
    if (fitting.length === 0) return 'unchecked'
    const results = await Promise.all(fitting.map((id) => verify(keyBytes(id), bytes, hash)))
    return results.includes('ok') ? 'ok' : results.includes('unchecked') ? 'unchecked' : 'forged'
  }))
  return states.includes('forged') ? 'forged' : states.includes('unchecked') ? 'unchecked' : 'ok'
}

/** Accounts that were read, and the keys that may sign for them. */
const actorsOf = (accounts: ReadonlyMap<string, Answer<Account>>): string[] =>
  [...accounts].flatMap(([id, answer]) => [id, ...(answer.kind === 'ok' ? answer.value.signers.flatMap((item) => (item.key.startsWith('G') && addressOf(item.key) ? [item.key] : [])) : [])])

async function verify(key: Uint8Array, signature: Uint8Array, hash: Uint8Array): Promise<'ok' | 'forged' | 'unchecked'> {
  if (signature.length !== 64) return 'forged'
  try {
    const imported = await crypto.subtle.importKey('raw', key as BufferSource, { name: 'Ed25519' }, false, ['verify'])
    return (await crypto.subtle.verify({ name: 'Ed25519' }, imported, signature as BufferSource, hash as BufferSource)) ? 'ok' : 'forged'
  } catch {
    return 'unchecked'
  }
}

const RANK = { danger: 0, warn: 1, info: 2 }

/** Worst first, and with the text cut, so that many findings cannot bury the one that matters. */
function ordered(reasons: ExplainedReason[]): ExplainedReason[] {
  return [...reasons]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((reason) => ({ ...reason, message: clip(reason.message, TEXT_CAP), explanation: clip(reason.explanation, TEXT_CAP) }))
}

export interface CachedStellarCheck {
  result: StellarCheckResponse
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: StellarPolicyView
  hit: boolean
}

/** runStellarCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedStellarCheck(env: AppEnv, input: ParsedStellar): Promise<CachedStellarCheck> {
  const key = `check:stellar:${await stellarRequestHash(input)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as StellarCheckResponse & { policyView?: StellarPolicyView }
      return { result, hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView, isFinal } = await judgeStellar(env, input)
  if (isFinal) await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  return { result, policyView, hit: false }
}

/** Covers everything the rules read: the whole input, the account to protect, who named it, and the known addresses. */
export async function stellarRequestHash({ source, signer, claimed, known }: ParsedStellar): Promise<string> {
  const canonical = JSON.stringify(['stellar', source, signer, claimed, knownKey(known)])
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))))
}

/** One log line per uncached check. No transaction, no accounts, no memo. */
export function logStellarCheck(route: 'check' | 'mcp', plan: string, result: StellarCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'stellar',
    requestType: result.requestType,
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
