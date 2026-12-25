import type { Approval, AssetChange, Reason, Severity, ValueUsd } from '../types'
import { issuerOf, XLM } from './assets'
import type { Facts } from './facts'
import type { ParsedStellar } from './parse'
import type { GapKind, Names } from './plain'
import type { Account, Answer, Simulated } from './rpc'
import type { Trade } from './facts'
import { isContract } from './strkey'

export type ExplainedReason = Reason & { explanation: string }

export interface Analysis {
  reasons: ExplainedReason[]
  assetChanges: AssetChange[]
  approvals: Approval[]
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
  /** Bad trades that are each too small to count, together. Null when they do not add up to a loss. */
  total: ValueUsd | null
  /** USD for one whole unit of an asset, where Custos trusts the price. */
  rates: ReadonlyMap<string, number>
  signatures: 'ok' | 'forged' | 'unchecked'
  /** Unix seconds. */
  now: bigint
  /** The last closed ledger. Null when the transaction does not depend on it, or when it could not be read. */
  ledger: bigint | null
}

/** What every rule reads and writes. */
export interface Context extends AnalyzeInput {
  /** The account the caller names. */
  signer: string | null
  out: Analysis
}

/** The same share as on the other chains: this much of a balance leaving is a drain. */
export const DRAIN_PERCENT = 90n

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

/** What an owner can spend of an asset. Undefined when it could not be read. */
export function holdsOf({ accounts, balances }: Context, owner: string, asset: string): bigint | undefined {
  if (isContract(owner) || (asset !== XLM && issuerOf(asset) === null)) return balances.get(balanceKey(owner, asset))
  const answer = accounts.get(owner)
  if (answer?.kind !== 'ok') return undefined
  return asset === XLM ? answer.value.available : answer.value.holdings.get(asset) ?? 0n
}
