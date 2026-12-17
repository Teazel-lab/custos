import { cacheGet, cachePut } from '../cache'
import { stateCompleteness, templateExplanation } from '../explain'
import type { AppEnv, CheckResponse, Verdict } from '../types'
import { analyze, type ExplainedReason, type GapKind } from './analyze'
import type { StarknetTx } from './parse'
import { coverageExplanation, coverageMessage, summarize } from './plain'
import { simulateInvoke } from './rpc'

const DEADLINE_MS = 10_000
const CHECK_TTL = 60

/** What Starknet reputation coverage looked like for this check. */
export interface StarknetCoverage {
  /** GoPlus, Honeypot.is and ScamSniffer do not cover Starknet (checked 17 Dec 2026). */
  tokenReputation: 'unavailable'
  addressReputation: 'unavailable'
  simulation: 'ok' | 'reverted' | 'unavailable' | 'wrong_chain' | 'not_deployed'
  /** Tokens, spenders, recipients and contracts that could not be checked. */
  unchecked: string[]
  notes: string[]
}

/** The EVM check response, with `chain` and Starknet coverage notes added. Reasons always carry an explanation. */
export interface StarknetCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'starknet'
  account: string
  reasons: ExplainedReason[]
  summary: string
  coverage: StarknetCoverage
}

const PROVIDERS = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' } as const

/**
 * Starknet mainnet check. Simulates the invoke on a verified SN_MAIN node, decodes ERC-20 approve and transfer
 * calls and account-control calls, and reads Transfer and Approval events from the trace. Starknet has no token or
 * address reputation source, so any unknown token or counterparty makes the result incomplete and never `safe`.
 */
export async function runStarknetCheck(env: AppEnv, tx: StarknetTx, parent?: AbortSignal): Promise<StarknetCheckResponse> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const outcome = await simulateInvoke(env, tx, deadline).catch(() => ({ kind: 'unavailable' as const }))
  const analysis = analyze(tx, outcome)
  const reasons = dedupe(analysis.reasons)
  const kinds = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.address ? [gap.address] : [])))]
  const complete = kinds.size === 0
  if (!complete) {
    reasons.push({
      code: 'token_data_unavailable',
      severity: 'info',
      message: coverageMessage(kinds),
      explanation: coverageExplanation(kinds, unchecked, tx.account),
    })
  }
  const judged = judge(reasons)
  // Missing data never reads as safe: an incomplete safe is a warn, as for EVM coverage gaps.
  const verdict: Verdict = !complete && judged.verdict === 'safe' ? 'warn' : judged.verdict
  const score = !complete && judged.verdict === 'safe' ? Math.min(judged.score, 85) : judged.score
  const notes = [
    'GoPlus, Honeypot.is and ScamSniffer do not cover Starknet, so token and address reputation is not available.',
    ...(kinds.has('simulation') ? ['The transaction was not simulated on Starknet mainnet.'] : []),
  ]
  const actions = analysis.actions.length > 0 ? analysis.actions : ['This sends a Starknet transaction']
  const action = actions.length > 2 ? `${actions.slice(0, 2).join('; ')}; and ${actions.length - 2} more call${actions.length - 2 === 1 ? '' : 's'}` : actions.join('; ')
  return {
    chain: 'starknet',
    account: tx.account,
    verdict,
    score,
    complete,
    providers: { ...PROVIDERS },
    reasons,
    simulation: {
      mode: 'simulate',
      success: analysis.success,
      revertReason: analysis.simulated ? analysis.revertReason : 'simulation unavailable',
      assetChanges: analysis.assetChanges,
      approvals: analysis.approvals,
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(action, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    coverage: {
      tokenReputation: 'unavailable',
      addressReputation: 'unavailable',
      simulation: simulationState(outcome.kind, analysis.revertReason !== null),
      unchecked,
      notes,
    },
  }
}

function simulationState(kind: string, reverted: boolean): StarknetCoverage['simulation'] {
  if (kind === 'ok' || kind === 'rejected') return reverted ? 'reverted' : 'ok'
  if (kind === 'wrong_chain' || kind === 'not_deployed') return kind
  return 'unavailable'
}

export interface CachedStarknetCheck {
  result: StarknetCheckResponse
  hit: boolean
}

/** runStarknetCheck behind the same 60s request-hash cache as EVM checks. A failed simulation is not cached. */
export async function cachedStarknetCheck(env: AppEnv, tx: StarknetTx): Promise<CachedStarknetCheck> {
  const key = `check:starknet:${await starknetRequestHash(tx)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      return { result: JSON.parse(cached) as StarknetCheckResponse, hit: true }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const result = await runStarknetCheck(env, tx)
  if (result.coverage.simulation !== 'unavailable' && result.coverage.simulation !== 'wrong_chain') {
    await cachePut(env.CACHE, key, JSON.stringify(result), CHECK_TTL)
  }
  return { result, hit: false }
}

export async function starknetRequestHash(tx: StarknetTx): Promise<string> {
  const canonical = ['starknet', tx.account, ...tx.calls.map((c) => `${c.to}:${c.selector}:${c.calldata.join(',')}`)].join('|')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check, like logCheck for EVM. */
export function logStarknetCheck(route: 'check' | 'mcp', plan: string, result: StarknetCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chainId: 'starknet',
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}

function dedupe(reasons: ExplainedReason[]): ExplainedReason[] {
  const seen = new Set<string>()
  return reasons.filter((reason) => {
    const key = `${reason.code}\n${reason.message}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
}

/** Same scoring as the EVM check: danger -40, warn -15, danger caps the score at 30. */
function judge(reasons: ExplainedReason[]): { verdict: Verdict; score: number } {
  let score = 100
  let verdict: Verdict = 'safe'
  for (const reason of reasons) {
    if (reason.severity === 'danger') {
      score -= 40
      verdict = 'danger'
    } else if (reason.severity === 'warn') {
      score -= 15
      if (verdict === 'safe') verdict = 'warn'
    }
  }
  if (score < 0) score = 0
  if (verdict === 'danger' && score > 30) score = 30
  return { verdict, score }
}
