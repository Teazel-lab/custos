import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { lookupPrices } from '../prices'
import type { AppEnv, CheckResponse, Providers, ValueUsd } from '../types'
import { compareValue, isComparable } from '../value'
import { analyze, BALANCE_CAP, outflowTokens, valueFlows, type ExplainedReason, type GapKind } from './analyze'
import type { StarknetTx } from './parse'
import { coverageExplanation, coverageMessage, summarize } from './plain'
import { readBalance, readDecimals, simulateInvoke, type SimulationOutcome } from './rpc'

const DEADLINE_MS = 10_000
const CHECK_TTL = 60
/** Tokens that have a price but are not on Custos' own list, whose decimals are read. More is no comparison. */
const DECIMALS_CAP = 4
const DECIMALS_MS = 1_500

/** What Starknet reputation coverage looked like for this check. */
export interface StarknetCoverage {
  /** GoPlus, Honeypot.is and ScamSniffer do not cover Starknet (checked 17 Dec 2026). */
  tokenReputation: 'unavailable'
  addressReputation: 'unavailable'
  /** `partial`: it ran, but its trace was larger than Custos reads, so transfers and approvals can be missing. */
  simulation: 'ok' | 'partial' | 'reverted' | 'unavailable' | 'wrong_chain' | 'not_deployed'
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

const PROVIDERS: Providers = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }

/**
 * Starknet mainnet check. Simulates the invoke on a verified SN_MAIN node, decodes ERC-20 approve and transfer
 * calls and account-control calls, and reads Transfer and Approval events from the trace. Starknet has no token or
 * address reputation source, so any unknown token or counterparty makes the result incomplete and never `safe`.
 */
export async function runStarknetCheck(env: AppEnv, tx: StarknetTx, parent?: AbortSignal): Promise<StarknetCheckResponse> {
  return (await judgeStarknet(env, tx, parent)).result
}

/** What a spending policy looks at besides the result. */
export interface StarknetPolicyView {
  /** Whoever the simulation shows with a token of anybody, or with a right over a contract of the account. */
  named: string[]
}

async function judgeStarknet(env: AppEnv, tx: StarknetTx, parent?: AbortSignal): Promise<{ result: StarknetCheckResponse; policyView: StarknetPolicyView }> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const outcome: SimulationOutcome = await simulateInvoke(env, tx, deadline).catch(() => ({ kind: 'unavailable' as const }))
  const [balances, value] = await Promise.all([balancesBefore(tx, outcome, deadline), valueOf(env, tx, outcome, deadline)])
  const analysis = analyze(tx, outcome, balances, value)
  const reasons = dedupe(analysis.reasons) as ExplainedReason[]
  const kinds = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.address ? [gap.address] : [])))]
  if (kinds.size > 0) {
    reasons.push({
      code: 'token_data_unavailable',
      severity: 'info',
      message: coverageMessage(kinds),
      explanation: coverageExplanation(kinds, unchecked, tx.account),
    })
  }
  // Missing data never reads as safe: an incomplete safe is a warn, as for EVM and Solana coverage gaps.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), PROVIDERS, kinds.size > 0)
  const notes = [
    'GoPlus, Honeypot.is and ScamSniffer do not cover Starknet, so token and address reputation is not available.',
    ...(kinds.has('simulation') ? ['The transaction was not fully simulated on Starknet mainnet.'] : []),
  ]
  const actions = analysis.actions.length > 0 ? analysis.actions : ['This sends a Starknet transaction']
  const action = actions.length > 2 ? `${actions.slice(0, 2).join('; ')}; and ${actions.length - 2} more call${actions.length - 2 === 1 ? '' : 's'}` : actions.join('; ')
  const result: StarknetCheckResponse = {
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
      simulation: simulationState(outcome.kind, analysis),
      unchecked,
      notes,
    },
    ...(value ? { valueUsd: value } : {}),
  }
  return { result, policyView: { named: analysis.named } }
}

/** What leaves against what comes back in USD, or null when it cannot be known. */
async function valueOf(env: AppEnv, tx: StarknetTx, outcome: SimulationOutcome, signal: AbortSignal): Promise<ValueUsd | null> {
  const flows = valueFlows(tx, outcome)
  if (!isComparable(flows) || outcome.kind !== 'ok') return null
  const all = [...flows.out, ...flows.in]
  const prices = await lookupPrices(env, 'starknet', all.map((flow) => flow.asset), signal)
  const unread = all.filter((flow) => flow.decimals === null && prices.get(flow.asset)?.state === 'priced')
  // One missing price already means no comparison, so there is nothing to read decimals for.
  if (unread.length > DECIMALS_CAP || all.some((flow) => (prices.get(flow.asset)?.state ?? 'unknown') === 'unknown')) return null
  const limit = AbortSignal.any([signal, AbortSignal.timeout(DECIMALS_MS)])
  await Promise.all(unread.map(async (flow) => {
    flow.decimals = await readDecimals(outcome.url, flow.asset, limit)
  }))
  return compareValue(prices, flows)
}

/** Balances of the tokens that leave the account, from the endpoint that simulated. A failed read is left out. */
async function balancesBefore(tx: StarknetTx, outcome: SimulationOutcome, signal: AbortSignal): Promise<Map<string, bigint>> {
  const balances = new Map<string, bigint>()
  if (outcome.kind !== 'ok') return balances
  await Promise.all(outflowTokens(tx, outcome).slice(0, BALANCE_CAP).map(async (token) => {
    const balance = await readBalance(outcome.url, token, tx.account, signal)
    if (balance !== null) balances.set(token, balance)
  }))
  return balances
}

function simulationState(kind: SimulationOutcome['kind'], analysis: { simulated: boolean; truncated: boolean; revertReason: string | null }): StarknetCoverage['simulation'] {
  if (analysis.simulated && analysis.revertReason !== null) return 'reverted'
  if (analysis.truncated) return 'partial'
  if (analysis.simulated) return 'ok'
  if (kind === 'wrong_chain' || kind === 'not_deployed') return kind
  return 'unavailable'
}

export interface CachedStarknetCheck {
  result: StarknetCheckResponse
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: StarknetPolicyView
  hit: boolean
}

/** runStarknetCheck behind the same 60s request-hash cache as EVM checks. A failed simulation is not cached. */
export async function cachedStarknetCheck(env: AppEnv, tx: StarknetTx): Promise<CachedStarknetCheck> {
  const key = `check:starknet:${await starknetRequestHash(tx)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as StarknetCheckResponse & { policyView?: StarknetPolicyView }
      return { result, hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView } = await judgeStarknet(env, tx)
  if (result.coverage.simulation !== 'unavailable' && result.coverage.simulation !== 'wrong_chain') {
    await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  }
  return { result, policyView, hit: false }
}

export async function starknetRequestHash(tx: StarknetTx): Promise<string> {
  // The name is part of the key: the rules read it, and a selector sent without its name may not resolve to one.
  const canonical = ['starknet', tx.account, ...tx.calls.map((c) => `${c.to}:${c.selector}:${c.entrypoint ?? ''}:${c.calldata.join(',')}`)].join('|')
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check, like logCheck for EVM. */
export function logStarknetCheck(route: 'check' | 'mcp', plan: string, result: StarknetCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'starknet',
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
