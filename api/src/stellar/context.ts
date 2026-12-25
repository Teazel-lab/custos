import type { AssetChange, Reason, Severity, ValueUsd } from '../types'
import type { Facts } from './facts'
import type { ParsedStellar } from './parse'
import type { GapKind, Names } from './plain'
import type { Account, Answer, Simulated } from './rpc'
import type { Trade } from './facts'

export type ExplainedReason = Reason & { explanation: string }

export interface Analysis {
  reasons: ExplainedReason[]
  assetChanges: AssetChange[]
  gaps: { kind: GapKind; subject?: string }[]
  actions: string[]
  success: boolean
  failure: string | null
}

export interface AnalyzeInput {
  input: ParsedStellar
  facts: Facts
  names: Names
  /** Whoever acts, and whoever gets something. One that was not asked for is missing. */
  accounts: ReadonlyMap<string, Answer<Account>>
  /** The two assets of each liquidity pool that could be read. */
  pools: ReadonlyMap<string, [string, string]>
  /** Null when there is nothing to simulate. */
  sim: Answer<Simulated> | null
  /** What an owner holds of a token that is not in its account, as balanceKey(). */
  balances: ReadonlyMap<string, bigint>
  /** The two sides of a trade in USD, where every price is known. */
  values: ReadonlyMap<Trade, ValueUsd>
  /** All of those together. */
  total: ValueUsd | null
  signatures: 'ok' | 'forged' | 'unchecked'
  /** Unix seconds. */
  now: bigint
}

/** What every rule reads and writes. */
export interface Context extends AnalyzeInput {
  /** The account the caller names. */
  signer: string | null
  out: Analysis
}

export const balanceKey = (owner: string, asset: string): string => `${owner}|${asset}`

export function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Stellar would refuse this, so nothing in it would happen. Never a reason to call something safe. */
export function fails(out: Analysis, failure: string, code: string, message: string, explanation: string): void {
  out.success = false
  out.failure ??= failure
  out.reasons.push(reason(code, 'warn', message, explanation))
}
