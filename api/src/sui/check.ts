import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { providerReason } from '../messages'
import type { AppEnv, CheckResponse, Providers } from '../types'
import { SUI_TYPE } from './address'
import { analyze, capChanges, gasAtStake, type Analysis, type ExplainedReason, type GapKind } from './analyze'
import { collectFacts, outflows, type Facts } from './facts'
import type { ParsedSui, SuiTx } from './parse'
import { coverageExplanation, coverageMessage, summarize } from './plain'
import { loadSuiTokens, type SuiTokenRead } from './reputation'
import { readSuiBalances, simulateSui, type SuiOutcome } from './rpc'

const DEADLINE_MS = 14_000
const CHECK_TTL = 60
/** One GoPlus call each. */
export const TOKEN_CAP = 5
/** Most coin types one balance read asks for. */
const BALANCE_CAP = 50
const UNCHECKED_CAP = 50

/** What Sui reputation coverage looked like for this check. */
export interface SuiCoverage {
  /** GoPlus records for the coins involved. `not_needed` when the only coin is SUI. */
  tokenReputation: 'ok' | 'missing' | 'not_needed'
  /** GoPlus address security, Honeypot.is and ScamSniffer do not cover Sui (checked 23 Dec 2026). */
  addressReputation: 'unavailable'
  simulation: 'ok' | 'reverted' | 'unavailable' | 'wrong_chain'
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
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const { request, data: tx } = input
  const outcome = await simulateSui(env, request.transaction, deadline)
  const facts = collectFacts(tx, outcome)
  // Coins that move come first. Type arguments that only may be coins fill what is left of the cap.
  const wanted = [...facts.coinTypes, ...facts.maybeCoins].slice(0, TOKEN_CAP)
  const [tokens, balances] = await Promise.all([
    loadSuiTokens(env, wanted, deadline),
    readSuiBalances(env, tx.sender, balanceTypes(tx, facts), deadline),
  ])
  const analysis = analyze({ tx, outcome, facts, tokens, balances })
  return respond(tx.sender, outcome, facts, tokens, analysis)
}

/** The coins that leave, the coins an allowance covers, and SUI when the fee is worth judging. */
function balanceTypes(tx: ParsedSui['data'], facts: Facts): string[] {
  const leaving = outflows(facts).map(([type]) => type)
  const allowed = facts.allowances.flatMap((allowance) => (allowance.coinType ? [allowance.coinType] : []))
  return [...new Set([...(gasAtStake(tx, facts) === null ? [] : [SUI_TYPE]), ...allowed, ...leaving])].slice(0, BALANCE_CAP)
}

function respond(sender: string, outcome: SuiOutcome, facts: Facts, tokens: SuiTokenRead, analysis: Analysis): SuiCheckResponse {
  const found = [...analysis.reasons]
  if (tokens.failed.size > 0) {
    found.push({ ...providerReason('GoPlus', tokens.detail ?? undefined), explanation: 'GoPlus did not answer for a coin in this transaction, so that coin was not checked.' })
  }
  const kinds = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.subject ? [gap.subject] : [])))].slice(0, UNCHECKED_CAP)
  if (kinds.size > 0) {
    found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(kinds), explanation: coverageExplanation(kinds, unchecked) })
  }
  const reasons = dedupe(found) as ExplainedReason[]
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
      simulation: outcome.kind === 'ok' ? (outcome.effects.success ? 'ok' : 'reverted') : outcome.kind === 'rejected' ? 'reverted' : outcome.kind,
      unchecked,
      notes: [
        'GoPlus checks coins on Sui. It has no address data for Sui, and Honeypot.is, ScamSniffer and the Custos registry do not cover Sui, so recipients and packages cannot be checked.',
        ...(kinds.has('simulation') ? ['The transaction was not fully simulated on Sui mainnet.'] : []),
      ],
    },
  }
}

export interface CachedSuiCheck {
  result: SuiCheckResponse
  hit: boolean
}

/** runSuiCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedSuiCheck(env: AppEnv, input: ParsedSui): Promise<CachedSuiCheck> {
  const key = `check:sui:${await suiRequestHash(input.request)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      return { result: JSON.parse(cached) as SuiCheckResponse, hit: true }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const result = await runSuiCheck(env, input)
  const { simulation } = result.coverage
  if (simulation !== 'unavailable' && simulation !== 'wrong_chain' && result.providers.goplus !== 'failed') {
    await cachePut(env.CACHE, key, JSON.stringify(result), CHECK_TTL)
  }
  return { result, hit: false }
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
