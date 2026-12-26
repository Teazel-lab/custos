import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { providerReason } from '../messages'
import { lookupPrices, type Prices } from '../prices'
import type { AppEnv, CheckResponse, Providers, ValueUsd } from '../types'
import { compareValue, isComparable } from '../value'
import { SUI_TYPE, USDC_TYPE } from './address'
import { analyze, capChanges, gasAtStake, valueFlows, type Analysis, type ExplainedReason, type GapKind } from './analyze'
import { collectFacts, leavingFor, outflows, suiSpent, type Facts } from './facts'
import type { ParsedSui, SuiTx } from './parse'
import { clip, coverageExplanation, coverageMessage, summarize } from './plain'
import { loadSuiTokens, type SuiTokenRead } from './reputation'
import { readSuiBalances, simulateSui, type SuiOutcome } from './rpc'

const DEADLINE_MS = 14_000
const CHECK_TTL = 60
/** One GoPlus call each. */
export const TOKEN_CAP = 5
const UNCHECKED_CAP = 50
/** Longest message or explanation of one finding. A Move type can be thousands of characters long. */
const TEXT_CAP = 900

/** What Sui reputation coverage looked like for this check. */
export interface SuiCoverage {
  /** GoPlus records for the coins involved. `not_needed` when the only coin is SUI. */
  tokenReputation: 'ok' | 'missing' | 'not_needed'
  /** GoPlus address security, Honeypot.is and ScamSniffer do not cover Sui (checked 23 Dec 2026). */
  addressReputation: 'unavailable'
  /** `partial`: it ran, but some of the objects it changed could not be read. */
  simulation: 'ok' | 'partial' | 'reverted' | 'unavailable' | 'wrong_chain'
  /** Recipients, spenders, packages and coin types that could not be checked. */
  unchecked: string[]
  notes: string[]
}

/** The EVM check response, with `chain`, `sender` and Sui coverage notes added. Reasons always carry an explanation. */
export interface SuiCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'sui'
  sender: string
  reasons: ExplainedReason[]
  summary: string
  coverage: SuiCoverage
}

/**
 * Sui mainnet check. Reads the commands from the BCS bytes, simulates them on an endpoint verified as mainnet, and
 * checks the coins involved with GoPlus. Nothing covers recipient addresses or packages on Sui, so either one makes
 * the result incomplete and never `safe`.
 */
export async function runSuiCheck(env: AppEnv, input: ParsedSui, parent?: AbortSignal): Promise<SuiCheckResponse> {
  return (await judgeSui(env, input, parent)).result
}

/** `isFinal` is false when a source was down or answered in part, so the same check may say more in a moment. */
async function judgeSui(env: AppEnv, input: ParsedSui, parent?: AbortSignal): Promise<{ result: SuiCheckResponse; policyView: SuiPolicyView; isFinal: boolean }> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const { request, data: tx } = input
  const outcome = await simulateSui(env, request.transaction, deadline)
  const facts = collectFacts(tx, outcome)
  // Coins that move come first. Type arguments that only may be coins fill what is left of the cap.
  const wanted = [...facts.coinTypes, ...facts.maybeCoins].slice(0, TOKEN_CAP)
  const moved = valueFlows(outcome, facts)
  const [tokens, balances, prices] = await Promise.all([
    loadSuiTokens(env, wanted, deadline),
    readSuiBalances(env, tx.sender, balanceTypes(tx, facts), deadline),
    isComparable(moved) ? lookupPrices(env, 'sui', [...moved.out, ...moved.in].map((flow) => flow.asset), deadline) : (new Map() as Prices),
  ])
  // Again, now that the GoPlus records say how many decimals each coin has.
  const flows = valueFlows(outcome, facts, tokens)
  const value = isComparable(flows) ? compareValue(prices, flows) : null
  const analysis = analyze({ tx, outcome, facts, tokens, balances, value })
  const isWhole = outcome.kind !== 'unavailable' && outcome.kind !== 'wrong_chain' && !(outcome.kind === 'ok' && outcome.effects.truncated)
  const isFinal = isWhole && tokens.failed.size === 0 && !analysis.gaps.some((gap) => gap.kind === 'balance')
  return { result: respond(tx.sender, outcome, facts, tokens, analysis, value), policyView: { spent: suiSpent(facts)?.toString() ?? null, ...leavingFor(facts) }, isFinal }
}

/**
 * The balances to read, in groups that are read apart: SUI (also when the fee is worth judging) and USDC, then the other
 * coins that leave, then coins that only an allowance names. Short types come first: a real coin
 * has one, and junk coins with long types then use up the room of the last queries only.
 */
function balanceTypes(tx: ParsedSui['data'], facts: Facts): string[][] {
  const leaving = new Set(outflows(facts).map(([type]) => type))
  const allowed = new Set(facts.allowances.flatMap((allowance) => (allowance.coinType ? [allowance.coinType] : [])))
  const known = [SUI_TYPE, USDC_TYPE].filter((type) => leaving.has(type) || allowed.has(type) || (type === SUI_TYPE && gasAtStake(tx, facts) !== null))
  const others = (types: string[]) => types.filter((type) => !known.includes(type)).sort((a, b) => a.length - b.length)
  return [known, others([...leaving]), others([...allowed].filter((type) => !leaving.has(type)))]
}

const RANK = { danger: 0, warn: 1, info: 2 }

/** Worst first, and with the text cut, so that neither many findings nor very long names can bury the one that matters. */
function ordered(reasons: ExplainedReason[]): ExplainedReason[] {
  return [...reasons]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((reason) => ({ ...reason, message: clip(reason.message, TEXT_CAP), explanation: clip(reason.explanation, TEXT_CAP) }))
}

function respond(sender: string, outcome: SuiOutcome, facts: Facts, tokens: SuiTokenRead, analysis: Analysis, value: ValueUsd | null): SuiCheckResponse {
  const found = [...analysis.reasons]
  if (tokens.failed.size > 0) {
    found.push({ ...providerReason('GoPlus', tokens.detail ?? undefined), explanation: 'GoPlus did not answer for a coin in this transaction, so that coin was not checked.' })
  }
  const kinds = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.subject ? [gap.subject] : [])))].slice(0, UNCHECKED_CAP)
  if (kinds.size > 0) {
    found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(kinds), explanation: coverageExplanation(kinds, unchecked) })
  }
  const reasons = ordered(dedupe(found) as ExplainedReason[])
  const providers: Providers = {
    goplus: tokens.failed.size > 0 ? 'failed' : tokens.records.size + tokens.absent.size > 0 ? 'answered' : 'skipped',
    honeypot: 'skipped',
    scamSniffer: 'skipped',
    registry: 'skipped',
  }
  // Missing data never reads as safe: an incomplete safe is a warn, as for EVM, Solana and Starknet coverage gaps.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), providers, kinds.size > 0)
  return {
    chain: 'sui',
    sender,
    verdict,
    score,
    complete,
    providers,
    reasons,
    simulation: {
      mode: 'simulate',
      success: analysis.success,
      revertReason: analysis.revertReason,
      assetChanges: capChanges(analysis.assetChanges),
      approvals: analysis.approvals,
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(analysis.actions, analysis.success, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    coverage: {
      tokenReputation: kinds.has('token') ? 'missing' : facts.coinTypes.length > 0 ? 'ok' : 'not_needed',
      addressReputation: 'unavailable',
      simulation: outcome.kind === 'ok' ? (!outcome.effects.success ? 'reverted' : outcome.effects.truncated ? 'partial' : 'ok') : outcome.kind === 'rejected' ? 'reverted' : outcome.kind,
      unchecked,
      notes: [
        'GoPlus checks coins on Sui. It has no address data for Sui, and Honeypot.is, ScamSniffer and the Custos registry do not cover Sui, so recipients and packages cannot be checked.',
        ...(kinds.has('simulation') ? ['The transaction was not fully simulated on Sui mainnet.'] : []),
      ],
    },
    ...(value ? { valueUsd: value } : {}),
  }
}

/** What a spending policy looks at besides the result. */
export interface SuiPolicyView {
  /** MIST that leave the wallet as coins or as stake. Null: not known. */
  spent: string | null
  /** Everybody the simulation shows with something they did not have before. */
  parties: string[]
  /** Types of the coins and objects that leave. */
  types: string[]
  /** The simulation shows rights or objects that go to somebody it does not name. */
  isUnread: boolean
}

export interface CachedSuiCheck {
  result: SuiCheckResponse
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: SuiPolicyView
  hit: boolean
}

/** runSuiCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedSuiCheck(env: AppEnv, input: ParsedSui): Promise<CachedSuiCheck> {
  const key = `check:sui:${await suiRequestHash(input.request)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as SuiCheckResponse & { policyView?: SuiPolicyView }
      return { result, hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView, isFinal } = await judgeSui(env, input)
  if (isFinal) await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  return { result, policyView, hit: false }
}

export async function suiRequestHash(request: SuiTx): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`sui|${request.sender}|${request.transaction}`))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check. No transaction bytes, no addresses. */
export function logSuiCheck(route: 'check' | 'mcp', plan: string, result: SuiCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'sui',
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
