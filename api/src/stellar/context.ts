import type { Approval, AssetChange, Reason, Severity, ValueUsd } from '../types'
import { issuerOf, XLM } from './assets'
import type { Facts, Trade } from './facts'
import type { ParsedStellar } from './parse'
import type { GapKind, Names } from './plain'
import type { Account, Answer, Claim, Offer, Simulated } from './rpc'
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
  /** What trades of the transaction bring in and a later operation sends on, by asset. */
  passedOn: ReadonlyMap<string, bigint>
}

export interface AnalyzeInput {
  input: ParsedStellar
  facts: Facts
  names: Names
  /** Whoever acts, and whoever gets something. One that was not asked for is missing. */
  accounts: ReadonlyMap<string, Answer<Account>>
  /** The two assets of each liquidity pool that could be read. */
  pools: ReadonlyMap<string, [string, string]>
  /** What each claimable balance holds that could be read. */
  claims: ReadonlyMap<string, Claim>
  /** What each open offer that the transaction changes held before, by its id, where it could be read. */
  offers: ReadonlyMap<string, Offer>
  /** Null when there is nothing to simulate. */
  sim: Answer<Simulated> | null
  /** What an owner holds of a token that is not in its account, as balanceKey(). */
  balances: ReadonlyMap<string, bigint>
  /** The two sides of a trade in USD, where every price is known. */
  values: ReadonlyMap<Trade, ValueUsd>
  /** Bad trades that are each too small to count, together. Null when they do not add up to a loss. */
  total: ValueUsd | null
  /** The same for only those sides of a trade that have a price, where another side has none. What comes back without one counts as nothing. */
  parts: ReadonlyMap<Trade, ValueUsd>
  /** Like `parts`, with all that the request allows to leave, also when the simulation shows some of it coming back. */
  covers: ReadonlyMap<Trade, ValueUsd>
  /** USD for one whole unit of an asset, where Custos trusts the price. */
  rates: ReadonlyMap<string, number>
  /** Accounts, pools, claimable balances and balances, as balanceKey(), that were not asked for because the request has too many of them. */
  skipped: ReadonlySet<string>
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
  /** Whatever is in `skipped` and loses funds or gives rights away. */
  unseen: Set<string>
}

/** The same share as on the other chains: this much of a balance leaving is a drain. */
export const DRAIN_PERCENT = 90n

/** Below one XLM a balance is too small to be drained. Another asset can be worth a lot in small parts. */
export const dustOf = (asset: string): bigint => (asset === XLM ? 10n ** 7n : 1n)

export const balanceKey = (owner: string, asset: string): string => `${owner}|${asset}`

/** An asset that Horizon does not know the balance of: of a token contract, or of an account that is a contract itself. */
export const isOnContract = (owner: string, asset: string): boolean => isContract(owner) || (asset !== XLM && issuerOf(asset) === null)

/** What stands for a balance in `skipped`. */
export const sourceOf = (owner: string, asset: string): string => (isOnContract(owner, asset) ? balanceKey(owner, asset) : owner)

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
  if (isOnContract(owner, asset)) return balances.get(balanceKey(owner, asset))
  const answer = accounts.get(owner)
  if (answer?.kind !== 'ok') return undefined
  return asset === XLM ? answer.value.available : answer.value.holdings.get(asset) ?? 0n
}
