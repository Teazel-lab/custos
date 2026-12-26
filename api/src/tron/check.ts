import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge, worse } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { findLookalikes, knownKey } from '../lookalike'
import { providerReason } from '../messages'
import type { AppEnv, CheckResponse, Providers, ProviderState } from '../types'
import { analyze, collectFacts, lookups, netFlows, type ExplainedReason, type GapKind } from './analyze'
import type { ParsedTron } from './parse'
import { clip, coverageExplanation, coverageMessage, summarize, TRON_NOT_SIMULATED } from './plain'
import { loadTronAddresses, loadTronTokens, type TronRead } from './reputation'
import { readAccount, readBalance, readDecimals, readSupply, simulateTrigger, type Answer, type Simulation } from './rpc'
import { isUnlimited, tronToken, TRX } from './tokens'

const DEADLINE_MS = 14_000
/** Hanging nodes must leave time for the GoPlus lookups that need a simulation. */
const NODE_MS = 9_000
const CHECK_TTL = 60
/** One GoPlus call each. Whoever is past a cap is a gap. */
export const TOKEN_CAP = 5
export const ADDRESS_CAP = 16
/** One node call each. */
const SPENDER_CAP = 3
const SUPPLY_CAP = 2
const ARRIVING_CAP = 3
/** Below this an amount is a token id or dust, not worth two reads. */
const SUPPLY_FLOOR = 1_000_000n
const UNCHECKED_CAP = 50
const TEXT_CAP = 900

/** What Tron coverage looked like for this check. */
export interface TronCoverage {
  /** GoPlus records for the TRC-20 tokens involved. No source covers TRC-10, so one of those is always `missing`. */
  tokenReputation: 'ok' | 'missing' | 'not_needed'
  /** GoPlus address security for whoever receives funds, rights or the call. */
  addressReputation: 'ok' | 'missing' | 'not_needed'
  /** `not_needed` for native contracts, whose effects are what the transaction says. */
  /** `partial`: it ran, but it has more events than Custos reads, or one it cannot read, so transfers and approvals can be missing. */
  simulation: 'ok' | 'partial' | 'reverted' | 'unavailable' | 'wrong_chain' | 'not_needed'
  /** Whether the wallet's balance and permissions could be read. */
  accountState: 'ok' | 'unavailable' | 'wrong_chain'
  /** Tokens, addresses and contracts that could not be checked. */
  unchecked: string[]
  notes: string[]
}

/** The EVM check response, with `chain`, `owner`, `contractType` and Tron coverage notes added. Reasons always carry an explanation. */
export interface TronCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'tron'
  /** The wallet the transaction acts for. */
  owner: string
  /** TransferContract, TriggerSmartContract, AccountPermissionUpdateContract, ... */
  contractType: string
  reasons: ExplainedReason[]
  summary: string
  coverage: TronCoverage
}

/**
 * Tron mainnet check. Decodes the bytes that would be signed, reads the wallet and simulates a contract call on a node verified
 * as mainnet, and asks GoPlus about the tokens and everybody who receives funds or rights. Whatever is missing makes the
 * result incomplete and never `safe`.
 */
export async function runTronCheck(env: AppEnv, input: ParsedTron, parent?: AbortSignal): Promise<TronCheckResponse> {
  return (await judgeTron(env, input, parent)).result
}

/** `isFinal` is false when a source was down, so the same check may say more in a moment. */
async function judgeTron(env: AppEnv, input: ParsedTron, parent?: AbortSignal): Promise<{ result: TronCheckResponse; policyView: TronPolicyView; isFinal: boolean }> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const { tx } = input
  const { owner, type, value } = tx.contract
  const nodes = AbortSignal.any([deadline, AbortSignal.timeout(NODE_MS)])
  const contract = type === 'TriggerSmartContract' ? value.contract_address : null
  // Whoever the transaction itself names is looked up at once, so a slow node never costs an answer about them.
  const named = collectFacts(tx, null)
  const first = { tokens: named.tokens.slice(0, TOKEN_CAP), addresses: lookups(named).slice(0, ADDRESS_CAP) }
  const [account, simulation, firstTokens, firstAddresses] = await Promise.all([
    readAccount(env, owner, nodes),
    typeof contract === 'string'
      ? simulateTrigger(env, {
          owner, contract, data: value.data as string,
          callValue: value.call_value as bigint, tokenValue: value.call_token_value as bigint, tokenId: value.token_id as bigint,
        }, nodes)
      : Promise.resolve<Answer<Simulation> | null>(null),
    loadTronTokens(env, first.tokens, deadline),
    loadTronAddresses(env, first.addresses, deadline),
  ])
  const facts = collectFacts(tx, simulation)
  const spenders = [...new Set(facts.approvals.filter((item) => item.amount !== 0n && item.spender !== owner).map((item) => item.spender))].slice(0, SPENDER_CAP)
  const flows = [...netFlows(owner, facts.movements)].filter(([asset]) => asset !== TRX && !asset.startsWith('trc10:'))
  const leaving = flows.filter(([, amount]) => amount < 0n).map(([asset]) => asset).slice(0, TOKEN_CAP)
  const arriving = flows.filter(([asset, amount]) => amount > 0n && !tronToken(asset)).map(([asset]) => asset).slice(0, ARRIVING_CAP)
  const large = [...new Set(facts.approvals.filter((item) => item.amount !== null && item.amount >= SUPPLY_FLOOR && !isUnlimited(item.token, item.amount)).map((item) => item.token))].slice(0, SUPPLY_CAP)
  const node = simulation?.kind === 'ok' ? simulation.url : account.kind === 'ok' ? account.url : null
  const rest = (all: string[], done: string[], cap: number) => all.filter((item) => !done.includes(item)).slice(0, cap - done.length)
  const [moreTokens, moreAddresses, kinds, balances, supplies, decimals] = await Promise.all([
    loadTronTokens(env, rest(facts.tokens, first.tokens, TOKEN_CAP), deadline),
    loadTronAddresses(env, rest(lookups(facts), first.addresses, ADDRESS_CAP), deadline),
    readAll(spenders, async (address) => {
      const answer = await readAccount(env, address, deadline)
      return answer.kind === 'ok' ? answer.value.isContract : null
    }),
    readAll(leaving, (token) => (node ? readBalance(env, node, token, owner, deadline) : Promise.resolve(null))),
    readAll(large, (token) => (node ? readSupply(env, node, token, owner, deadline) : Promise.resolve(null))),
    readAll(arriving, (token) => (node ? readDecimals(env, node, token, owner, deadline) : Promise.resolve(null))),
  ])
  const tokens = merge(firstTokens, moreTokens)
  const addresses = merge(firstAddresses, moreAddresses)
  const analysis = analyze({ tx, facts, account, simulation, tokens, addresses, spenders: kinds, balances, supplies, decimals, now: Date.now() })

  const lookalike = findLookalikes(input.known, facts.parties)
  const found: ExplainedReason[] = [
    ...lookalike.reasons.map((reason) => ({ ...reason, explanation: reason.explanation ?? reason.message })),
    ...analysis.reasons,
  ]
  const failed = tokens.failed.size + addresses.failed.size > 0
  if (failed) {
    found.push({ ...providerReason('GoPlus', tokens.detail ?? addresses.detail ?? undefined), explanation: 'GoPlus did not answer for a token or an address in this transaction, so it was not checked.' })
  }
  const gaps = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.subject ? [gap.subject] : [])))].slice(0, UNCHECKED_CAP)
  if (gaps.size > 0) {
    found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(gaps), explanation: coverageExplanation(gaps, unchecked) })
  }
  const reasons = ordered(dedupe(found) as ExplainedReason[])
  const providers: Providers = { goplus: worse(stateOf(tokens), stateOf(addresses)), honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }
  // Missing data never reads as safe: an incomplete safe is a warn, as on every other chain.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), providers, gaps.size > 0)
  const result: TronCheckResponse = {
    chain: 'tron',
    owner,
    contractType: type,
    verdict,
    score,
    complete,
    providers,
    reasons,
    simulation: {
      mode: simulation ? 'simulate' : 'call',
      success: analysis.success,
      revertReason: analysis.revertReason,
      assetChanges: analysis.assetChanges,
      approvals: analysis.approvals,
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(analysis.actions, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    ...(lookalike.lookalikes.length > 0 ? { lookalikes: lookalike.lookalikes } : {}),
    coverage: {
      tokenReputation: gaps.has('token') ? 'missing' : facts.tokens.length > 0 ? 'ok' : 'not_needed',
      addressReputation: gaps.has('address') ? 'missing' : lookups(facts).length > 0 ? 'ok' : 'not_needed',
      simulation: simulationState(simulation),
      accountState: account.kind,
      unchecked,
      notes: [
        'GoPlus checks TRC-20 tokens and addresses on Tron. Honeypot.is, ScamSniffer and the Custos registry do not cover Tron, and nothing covers TRC-10 tokens.',
        ...(gaps.has('simulation') ? [TRON_NOT_SIMULATED] : []),
      ],
    },
  }
  const isFinal = account.kind === 'ok' && (simulation === null || simulation.kind === 'ok') && !failed && !gaps.has('state') && !gaps.has('balance')
  const effects = simulation?.kind === 'ok' && simulation.value.kind === 'ok' ? simulation.value.effects : null
  return { result, policyView: { named: [...(effects?.receivers ?? [])] }, isFinal }
}

/** What a spending policy looks at besides the result. */
export interface TronPolicyView {
  /** Whoever the simulation shows with a token or TRX of anybody. */
  named: string[]
}

function simulationState(simulation: Answer<Simulation> | null): TronCoverage['simulation'] {
  if (!simulation) return 'not_needed'
  if (simulation.kind !== 'ok') return simulation.kind
  return simulation.value.kind === 'ok' && simulation.value.effects.truncated ? 'partial' : simulation.value.kind
}

/** Reads every item. What could not be read is left out, and the rules treat it as a gap. */
async function readAll<T extends bigint | boolean>(items: string[], read: (item: string) => Promise<T | null>): Promise<Map<string, T>> {
  const out = new Map<string, T>()
  await Promise.all(items.map(async (item) => {
    const value = await read(item)
    if (value !== null) out.set(item, value)
  }))
  return out
}

function merge(a: TronRead, b: TronRead): TronRead {
  return { records: new Map([...a.records, ...b.records]), checked: new Set([...a.checked, ...b.checked]), failed: new Set([...a.failed, ...b.failed]), detail: a.detail ?? b.detail }
}

function stateOf(read: TronRead): ProviderState {
  return read.failed.size > 0 ? 'failed' : read.records.size > 0 ? 'answered' : 'skipped'
}

const RANK = { danger: 0, warn: 1, info: 2 }

/** Worst first, and with the text cut, so that many findings cannot bury the one that matters. */
function ordered(reasons: ExplainedReason[]): ExplainedReason[] {
  return [...reasons]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((reason) => ({ ...reason, message: clip(reason.message, TEXT_CAP), explanation: clip(reason.explanation, TEXT_CAP) }))
}

export interface CachedTronCheck {
  result: TronCheckResponse
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: TronPolicyView
  hit: boolean
}

/** runTronCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedTronCheck(env: AppEnv, input: ParsedTron): Promise<CachedTronCheck> {
  const key = `check:tron:${await tronRequestHash(input)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as TronCheckResponse & { policyView?: TronPolicyView }
      return { result, hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView, isFinal } = await judgeTron(env, input)
  if (isFinal) await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  return { result, policyView, hit: false }
}

/** Covers everything the rules read: the decoded contract, the signed bytes, how they compare, and the known addresses. */
export async function tronRequestHash({ tx, known }: ParsedTron): Promise<string> {
  const canonical = `tron|${JSON.stringify(tx, (_key, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))}|${knownKey(known)}`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check. No transaction, no addresses. */
export function logTronCheck(route: 'check' | 'mcp', plan: string, result: TronCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'tron',
    contractType: result.contractType,
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
