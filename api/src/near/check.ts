import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { knownKey } from '../lookalike'
import { lookupPrices } from '../prices'
import type { AppEnv, Approval, CheckResponse, Providers, ValueUsd } from '../types'
import { compareValue, isComparable, type Flows } from '../value'
import { analyze, balanceKey, type Analysis, type ExplainedReason, type GapKind } from './analyze'
import { collect, type Facts, type Unit } from './facts'
import { nearLookalikes } from './lookalike'
import { analyzeMessage, intentsOf } from './message'
import type { NearRequestType, ParsedNear } from './parse'
import { clean, clip, coverageExplanation, coverageMessage, Names, summarize } from './plain'
import { readAccount, readBalance, readKeys, readLabel, session, type Account, type Answer, type Session } from './rpc'
import { NEAR, NEAR_DECIMALS, nearToken, WNEAR } from './tokens'
import { keyBytes, type NearSignature } from './tx'

const DEADLINE_MS = 14_000
const CHECK_TTL = 60
/** Two calls each. More than two only when a transaction carries several delegate actions. */
export const OWNER_CAP = 3
/** One call each. Whoever is past a cap is a gap. */
export const PARTY_CAP = 6
export const TOKEN_CAP = 3
const UNCHECKED_CAP = 50
const ACTION_CAP = 20
const TEXT_CAP = 900
const MESSAGE_SHOWN = 500

/** What NEAR coverage looked like for this check. */
export interface NearCoverage {
  /** GoPlus does not cover NEAR, so any token but the known ones is `missing`. */
  tokenReputation: 'missing' | 'not_needed'
  /** `missing` as soon as anybody else receives funds, rights or a call. */
  addressReputation: 'missing' | 'not_needed'
  /** NEAR cannot simulate a call that changes something. `not_needed` when the actions are all done by the protocol itself. */
  simulation: 'not_possible' | 'not_needed'
  accountState: 'ok' | 'unavailable' | 'wrong_chain' | 'no_signer' | 'not_needed'
  /** Tokens and accounts that could not be checked. */
  unchecked: string[]
  notes: string[]
}

export interface NearActionView {
  signer: string | null
  receiver: string
  /** Transfer, FunctionCall, AddKey, ... */
  type: string
  /** The method of a function call, chosen by whoever built the request. */
  method?: string
  /** Yocto NEAR. */
  deposit?: string
  gas?: string
  /** True for an action inside a delegate action. */
  delegated?: boolean
}

/** The EVM check response, with `chain`, `signer`, `requestType`, `actions` and NEAR coverage added. Reasons always carry an explanation. */
export interface NearCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'near'
  /** The account that would sign, which is the one Custos looked at. Null when the request and the caller do not name it. */
  signer: string | null
  requestType: NearRequestType
  actions: NearActionView[]
  /** Untrusted text, chosen by whoever built the request. Present for a signMessage request. */
  message?: { recipient: string; text: string }
  reasons: ExplainedReason[]
  summary: string
  coverage: NearCoverage
}

/**
 * NEAR mainnet check. Reads every action the account would sign, also inside delegate actions, and looks at the accounts, keys
 * and token balances on an RPC verified as mainnet. NEAR offers no simulation and no reputation source covers it, so a
 * request with a function call, or one that involves anyone else, is always incomplete and never `safe`.
 */
export async function runNearCheck(env: AppEnv, input: ParsedNear, parent?: AbortSignal): Promise<NearCheckResponse> {
  return (await judgeNear(env, input, parent)).result
}

/** What a transaction or a message comes to, in one shape. */
interface Findings {
  analysis: Analysis
  parties: Facts['parties']
  approvals: Approval[]
  hasCalls: boolean
  account: Answer<Account> | null
  value: ValueUsd | null
  down: boolean
}

/** `isFinal` is false when a source was down, so the same check may say more in a moment. */
async function judgeNear(env: AppEnv, input: ParsedNear, parent?: AbortSignal): Promise<{ result: NearCheckResponse; isFinal: boolean }> {
  const on = session(env, parent ?? AbortSignal.timeout(DEADLINE_MS))
  const facts = collect(input)
  const { analysis, parties, approvals, hasCalls, account, value, down } = input.message ? await messageFindings(on, input) : await transactionFindings(on, input, facts)

  const lookalike = nearLookalikes(input.known, parties)
  const found: ExplainedReason[] = [
    ...lookalike.reasons.map((reason) => ({ ...reason, explanation: reason.explanation ?? reason.message })),
    ...analysis.reasons,
  ]
  const gaps = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  if (parties.size > 0 && input.message) gaps.add('address')
  const subjects = [...analysis.gaps.flatMap((gap) => (gap.subject ? [gap.subject] : [])), ...(input.message ? parties.keys() : [])]
  const unchecked = [...new Set(subjects.map((item) => clean(item, 200)))].slice(0, UNCHECKED_CAP)
  if (gaps.size > 0) {
    found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(gaps), explanation: coverageExplanation(gaps, unchecked) })
  }
  const reasons = ordered(dedupe(found) as ExplainedReason[])
  const providers: Providers = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }
  // Missing data never reads as safe: an incomplete safe is a warn, as on every other chain.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), providers, gaps.size > 0)
  const result: NearCheckResponse = {
    chain: 'near',
    signer: input.signer,
    requestType: input.type,
    verdict,
    score,
    complete,
    providers,
    reasons,
    actions: actionViews(facts.units),
    ...(input.message ? { message: { recipient: clean(input.message.recipient, 200), text: clean(input.message.message, MESSAGE_SHOWN) } } : {}),
    simulation: {
      // NEAR has no simulation, so this is only what the request itself says.
      mode: 'call',
      success: analysis.success && !hasCalls,
      revertReason: analysis.failure ?? (hasCalls ? 'simulation unavailable' : null),
      assetChanges: analysis.assetChanges,
      approvals: approvals.slice(0, ACTION_CAP).map((item) => ({ ...item, token: clean(item.token, 200) })),
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(analysis.actions, input.message !== null, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    ...(lookalike.lookalikes.length > 0 ? { lookalikes: lookalike.lookalikes } : {}),
    ...(value ? { valueUsd: value } : {}),
    coverage: {
      tokenReputation: gaps.has('token') ? 'missing' : 'not_needed',
      addressReputation: gaps.has('address') ? 'missing' : 'not_needed',
      simulation: hasCalls ? 'not_possible' : 'not_needed',
      accountState: account !== null ? account.kind : input.message !== null ? 'not_needed' : 'no_signer',
      unchecked,
      notes: [
        'GoPlus, Honeypot.is, ScamSniffer and the Custos registry do not cover NEAR, so tokens and accounts there cannot be checked.',
        ...(hasCalls ? ['NEAR has no simulation for transactions. Custos describes what a call asks for, not what the contract does.'] : []),
      ],
    },
  }
  return { result, isFinal: !down }
}

/** Only an account the caller or the signed bytes name is "your own account" in the text. */
const namesFor = ({ signer, isClaimed }: ParsedNear): Names => new Names(isClaimed ? null : signer)

async function messageFindings(on: Session, input: ParsedNear): Promise<Findings> {
  const { signer } = input
  const message = input.message!
  // Only an intent that adds a key needs the chain: the key may be the user's own.
  const needsKeys = signer !== null && intentsOf(message.message) !== null && message.message.includes('add_public_key')
  const keys = needsKeys ? await readKeys(on, signer) : null
  const { analysis, parties, approvals } = analyzeMessage(message, { signer, isClaimed: input.isClaimed, names: namesFor(input), keys: new Map(keys && signer ? [[signer, keys]] : []) }, input.unknownFields, Date.now())
  if (keys && keys.kind !== 'ok') analysis.gaps.push({ kind: 'state', subject: signer! })
  return { analysis, parties, approvals, hasCalls: analysis.gaps.some((gap) => gap.kind === 'simulation'), account: null, value: null, down: keys !== null && keys.kind !== 'ok' }
}

async function transactionFindings(on: Session, input: ParsedNear, facts: Facts): Promise<Findings> {
  const owners = facts.owners.slice(0, OWNER_CAP)
  const parties = [...facts.parties.keys()].filter((id) => !owners.includes(id) && !nearToken(id)).slice(0, PARTY_CAP)
  const pairs = balancePairs(facts)
  const unknown = [...facts.tokens].filter((token) => !nearToken(token)).slice(0, TOKEN_CAP)
  const flows = wrapFlows(facts)
  const [accounts, keys, balances, labels, signatures, prices] = await Promise.all([
    readAll([...owners, ...parties], (id) => readAccount(on, id)),
    readAll(owners, (id) => readKeys(on, id)),
    readAll(pairs, (pair) => readBalance(on, ...(pair.split('|').reverse() as [string, string]))),
    readAll(unknown, (token) => readLabel(on, token)),
    checkSignatures(facts.units),
    isComparable(flows) ? lookupPrices(on.env, 'near', [NEAR, WNEAR], on.signal) : null,
  ])
  const analysis = analyze({
    facts, signer: input.signer, isClaimed: input.isClaimed, names: namesFor(input), accounts, keys, forged: signatures.forged, hasUncheckedSignature: signatures.hasUnchecked, unknownFields: input.unknownFields,
    balances: values(balances), labels: values(labels),
  })
  const down = [accounts, keys, balances, labels].some((answers: ReadonlyMap<string, Answer<unknown>>) => [...answers.values()].some((answer) => answer.kind !== 'ok'))
  const hasCalls = facts.units.some((unit) => unit.steps.some((step) => step.call !== null))
  return {
    analysis, parties: facts.parties, approvals: facts.approvals, hasCalls, down,
    account: input.signer === null ? null : accounts.get(input.signer) ?? { kind: 'unavailable' }, value: prices && flows ? compareValue(prices, flows) : null,
  }
}

async function readAll<T>(items: string[], read: (item: string) => Promise<Answer<T>>): Promise<Map<string, Answer<T>>> {
  return new Map(await Promise.all(items.map(async (item): Promise<[string, Answer<T>]> => [item, await read(item)])))
}

/** What was read. A token that does not answer is left out, and the rules treat it as a gap. */
function values<T>(answers: Map<string, Answer<T | null>>): Map<string, T> {
  return new Map([...answers].flatMap(([key, answer]): [string, T][] => (answer.kind === 'ok' && answer.value !== null ? [[key, answer.value]] : [])))
}

/** The token balances the rules compare with: tokens that leave, wNEAR next to a wrap, and what a forced exit would burn. */
function balancePairs({ moves, wrapped, units }: Facts): string[] {
  const pairs = new Set<string>()
  for (const { owner, asset, isItem } of moves) if (owner !== null && asset !== NEAR && !isItem && !asset.includes(':')) pairs.add(balanceKey(owner, asset))
  for (const owner of wrapped.keys()) if (owner !== null) pairs.add(balanceKey(owner, WNEAR))
  for (const { signer, receiver, steps } of units) if (signer !== null && steps.some((step) => step.call?.kind === 'storage_unregister' && step.call.force)) pairs.add(balanceKey(signer, receiver))
  return [...pairs].slice(0, TOKEN_CAP)
}

/**
 * NEAR against wNEAR, when a request only wraps or unwraps. wrap.near turns one into the other at one to one. Nothing else has
 * a known return on NEAR, so nothing else can be compared.
 */
function wrapFlows({ units, wrapped }: Facts): Flows | null {
  const only = units.every((unit) => unit.delegate === null && unit.steps.every(({ call }) => call !== null && ['wrap', 'unwrap', 'storage_deposit'].includes(call.kind)))
  const amount = only && wrapped.size === 1 ? [...wrapped.values()][0]! : 0n
  if (amount === 0n) return null
  const flow = (asset: string) => [{ asset, amount: amount < 0n ? -amount : amount, decimals: NEAR_DECIMALS }]
  return amount > 0n ? { out: flow(NEAR), in: flow(WNEAR) } : { out: flow(WNEAR), in: flow(NEAR) }
}

interface Signatures {
  /** Transactions and delegate actions that carry a signature for other content. */
  forged: Set<Unit>
  /** Something is signed, and Custos cannot tell whether the signature belongs to it. */
  hasUnchecked: boolean
}

async function checkSignatures(units: Unit[]): Promise<Signatures> {
  const states = await Promise.all(units.map((unit) => (unit.signature === null ? null : verifySignature(unit.signature))))
  // A signed delegate action in JSON has no signature here: it signs the Borsh form, which Custos does not build.
  const isJson = units.some((unit) => unit.steps.some(({ action }) => action.type === 'Delegate' && action.signature === null))
  return { forged: new Set(units.filter((_, i) => states[i] === 'forged')), hasUnchecked: isJson || states.includes('unchecked') }
}

async function verifySignature({ key, signature, signed }: NearSignature): Promise<'ok' | 'forged' | 'unchecked'> {
  if (!key.startsWith('ed25519:')) return 'unchecked'
  if (signature.length !== 64) return 'forged'
  try {
    const hash = await crypto.subtle.digest('SHA-256', signed as BufferSource)
    const imported = await crypto.subtle.importKey('raw', keyBytes(key) as BufferSource, { name: 'Ed25519' }, false, ['verify'])
    return (await crypto.subtle.verify({ name: 'Ed25519' }, imported, signature as BufferSource, hash)) ? 'ok' : 'forged'
  } catch {
    return 'unchecked'
  }
}

function actionViews(units: Unit[]): NearActionView[] {
  return units.flatMap((unit) => unit.steps.map(({ action }): NearActionView => ({
    signer: unit.signer,
    receiver: unit.receiver,
    type: action.type,
    ...(action.type === 'FunctionCall' ? { method: clean(action.method, 100), gas: action.gas.toString() } : {}),
    ...('deposit' in action ? { deposit: action.deposit.toString() } : {}),
    ...(unit.delegate ? { delegated: true } : {}),
  }))).slice(0, ACTION_CAP)
}

const RANK = { danger: 0, warn: 1, info: 2 }

/** Worst first, and with the text cut, so that many findings cannot bury the one that matters. */
function ordered(reasons: ExplainedReason[]): ExplainedReason[] {
  return [...reasons]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((reason) => ({ ...reason, message: clip(reason.message, TEXT_CAP), explanation: clip(reason.explanation, TEXT_CAP) }))
}

export interface CachedNearCheck {
  result: NearCheckResponse
  hit: boolean
}

/** runNearCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedNearCheck(env: AppEnv, input: ParsedNear): Promise<CachedNearCheck> {
  const key = `check:near:${await nearRequestHash(input)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      return { result: JSON.parse(cached) as NearCheckResponse, hit: true }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, isFinal } = await judgeNear(env, input)
  if (isFinal) await cachePut(env.CACHE, key, JSON.stringify(result), CHECK_TTL)
  return { result, hit: false }
}

/** Covers everything the rules read: the whole input, the account to protect, who named it, and the known addresses. */
export async function nearRequestHash({ type, source, signer, isClaimed, known }: ParsedNear): Promise<string> {
  const canonical = JSON.stringify(['near', type, source, signer, isClaimed, knownKey(known)])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check. No transaction, no accounts, no message. */
export function logNearCheck(route: 'check' | 'mcp', plan: string, result: NearCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'near',
    requestType: result.requestType,
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
