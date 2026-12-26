import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { explain, stateCompleteness } from '../explain'
import { HttpError } from '../http'
import { findLookalikes, knownKey, KNOWN_FIELDS, parseKnownAddresses, type KnownAddresses } from '../lookalike'
import { providerReason } from '../messages'
import { lookupPrices, type Prices } from '../prices'
import type { AppEnv, CheckResponse, ProviderState, Providers, Reason, SolanaTx } from '../types'
import { compareValue, isComparable } from '../value'
import { analyze, type SolanaPolicyView } from './analyze'
import { base64Decode, isPubkey } from './bytes'
import { withSolanaPlainEnglish } from './plain'
import { checkSolanaAddresses, loadSolanaTokens, solanaTokenReasons } from './reputation'
import { MAX_STATE_ACCOUNTS, readAccounts, simulateSolana, type RpcAccount, type SimulationValue } from './rpc'
import { isWritableStatic, parseTransaction, resolveAccounts, signerKeys, TxParseError, type ParsedTransaction } from './tx'

/** Largest packet a transaction may be, and its base64 length. https://solana.com/docs/core/transactions#transaction-size */
export const MAX_TX_BYTES = 1232
export const MAX_TX_BASE64 = 1644
const TOKEN_CAP = 5
/**
 * A bound on work, not a budget: everybody a transaction pays or gives rights to is looked up. A packet of 1232 bytes has
 * room for about 60 transfers, so an ordinary recipient is never past this.
 */
const ADDRESS_CAP = 128
const DEADLINE_MS = 12_000
const CHECK_TTL = 60
const ALLOWED_FIELDS = new Set(['chain', 'transaction', 'signer', ...KNOWN_FIELDS])

export const SOLANA_COVERAGE =
  'ScamSniffer, Honeypot.is and the Custos registry do not cover Solana, so GoPlus is the only reputation source for this check.'

export interface ParsedSolana {
  request: SolanaTx
  parsed: ParsedTransaction
  /** Addresses the caller knows: wallets or token accounts. Never logged. */
  known?: KnownAddresses
}

/** A body that names a `chain` is a Solana request. EVM bodies use `chainId` and never `chain`. */
export function isSolanaBody(body: unknown): boolean {
  return !!body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'chain')
}

export function parseSolanaTx(body: unknown): ParsedSolana {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!ALLOWED_FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key}.`)
  }
  if (record.chain !== 'solana') throw new HttpError(400, 'chain must be "solana" for a Solana check.')
  const signer = record.signer
  if (typeof signer !== 'string' || !isPubkey(signer)) throw new HttpError(400, 'signer must be a base58 32-byte Solana public key.')
  const transaction = record.transaction
  if (typeof transaction !== 'string' || transaction.length === 0) throw new HttpError(400, 'transaction must be a base64 string.')
  if (transaction.length > MAX_TX_BASE64) throw new HttpError(400, `transaction is too large (at most ${MAX_TX_BYTES} bytes, ${MAX_TX_BASE64} base64 characters).`)
  const bytes = base64Decode(transaction)
  if (!bytes) throw new HttpError(400, 'transaction must be standard base64 (with padding).')
  if (bytes.length > MAX_TX_BYTES) throw new HttpError(400, `transaction is too large (at most ${MAX_TX_BYTES} bytes).`)
  let parsed: ParsedTransaction
  try {
    parsed = parseTransaction(bytes)
  } catch (err) {
    throw new HttpError(400, err instanceof TxParseError ? err.message : 'transaction could not be parsed.')
  }
  if (!signerKeys(parsed).includes(signer)) throw new HttpError(400, 'signer must be one of the transaction signers.')
  // Base58 is case sensitive, so an entry is compared as it was written.
  const known = parseKnownAddresses(record, (entry) => (isPubkey(entry) ? entry : null))
  return { request: { chain: 'solana', signer, transaction }, parsed, ...(known ? { known } : {}) }
}

/** Static writable accounts, the signer first, capped at what one RPC call reads. */
function stateAddresses(parsed: ParsedTransaction, signer: string): { addresses: string[]; truncated: boolean } {
  const list = [signer]
  parsed.staticKeys.forEach((key, index) => {
    if (isWritableStatic(parsed, index) && !list.includes(key)) list.push(key)
  })
  return { addresses: list.slice(0, MAX_STATE_ACCOUNTS), truncated: list.length > MAX_STATE_ACCOUNTS }
}

function describeError(err: unknown): string {
  const text = typeof err === 'string' ? err : JSON.stringify(err)
  return (text ?? 'unknown error').replace(/[^\x20-\x7e]/g, '').slice(0, 140)
}

const GAP_TEXT: Record<string, string> = {
  simulation_unavailable: 'The simulation did not run, so what the transaction does to the wallet was not seen.',
  state_unavailable: 'Account state could not be read before the transaction, so ownership changes may be missed.',
  post_state_unavailable: 'Account state after the transaction was not returned, so ownership changes may be missed.',
  state_truncated: 'The transaction writes to more accounts than were read, so some changes may be missed.',
  lookups_unresolved: 'Address lookup table accounts could not be resolved, so part of the transaction cannot be read.',
  lookup_state_unread: 'Accounts loaded through lookup tables could not be read, so changes to them may be missed.',
  inner_unavailable: 'The RPC did not return inner (CPI) instructions, so part of what the programs do was not seen.',
  undecoded_instruction: 'An instruction that uses your signature could not be read, so what it does to accounts you control was not seen.',
  new_account_control: 'The transaction pays for a new account but does not say who will control it.',
  balances_unavailable: 'Balances before and after were not available, so outflows could not be measured.',
  token_data_missing: 'GoPlus has no usable security record for a token in this transaction.',
  received_token_unchecked: 'GoPlus gave no answer for a token that comes back, so it could not be judged.',
  token_cap: 'More tokens are involved than Custos checks at once.',
  address_data_missing: 'GoPlus has no answer for an address that receives rights or funds.',
  address_cap: 'More addresses are involved than Custos checks at once.',
}

/** Gaps after which token balances rebuilt from account states may miss a token account of the signer. */
const UNSEEN_BALANCES = ['state_truncated', 'state_unavailable', 'post_state_unavailable', 'lookup_state_unread', 'lookups_unresolved']

/** The node listed every token balance, or every account that may hold one was read before and after. */
function balancesSeen(sim: SimulationValue | null, gaps: ReadonlySet<string>): boolean {
  return (Array.isArray(sim?.preTokenBalances) && Array.isArray(sim.postTokenBalances)) || !UNSEEN_BALANCES.some((gap) => gaps.has(gap))
}

export async function runSolanaCheck(env: AppEnv, input: ParsedSolana, parent?: AbortSignal): Promise<CheckResponse> {
  return (await judgeSolana(env, input, parent)).result
}

async function judgeSolana(env: AppEnv, input: ParsedSolana, parent?: AbortSignal): Promise<{ result: CheckResponse; policyView: SolanaPolicyView }> {
  const deadline = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const { request, parsed } = input
  const { signer, transaction } = request
  const gaps = new Set<string>()
  const reasons: Reason[] = []
  const wanted = stateAddresses(parsed, signer)
  if (wanted.truncated) gaps.add('state_truncated')

  const [simResult, preResult] = await Promise.allSettled([
    simulateSolana(env, transaction, wanted.addresses, deadline),
    readAccounts(env, wanted.addresses, deadline),
  ])
  let sim: SimulationValue | null = null
  let pre: (RpcAccount | null)[] | null = null
  if (simResult.status === 'fulfilled') sim = simResult.value
  else {
    gaps.add('simulation_unavailable')
    reasons.push(providerReason('Simulation', simResult.reason instanceof Error ? simResult.reason.message : undefined))
  }
  if (preResult.status === 'fulfilled') pre = preResult.value
  else {
    gaps.add('state_unavailable')
    if (sim) reasons.push(providerReason('Account state', preResult.reason instanceof Error ? preResult.reason.message : undefined))
  }

  let post: (RpcAccount | null)[] | null = null
  if (sim && sim.err === null) {
    if (Array.isArray(sim.accounts) && sim.accounts.length === wanted.addresses.length) post = sim.accounts
    else gaps.add('post_state_unavailable')
  }

  // Writable accounts loaded through lookup tables are not in the state reads above. Their balances are only
  // visible in the simulation's pre/postTokenBalances, so without those the check cannot see what happens to them.
  if (sim && sim.err === null && Array.isArray(sim.loadedAddresses?.writable) && sim.loadedAddresses.writable.length > 0) {
    if (!Array.isArray(sim.preTokenBalances) || !Array.isArray(sim.postTokenBalances)) gaps.add('lookup_state_unread')
  }

  const resolved = resolveAccounts(parsed, sim?.loadedAddresses)
  let accounts: (string | undefined)[]
  if (resolved) accounts = resolved
  else {
    gaps.add('lookups_unresolved')
    const missing = parsed.lookups.reduce((sum, lookup) => sum + lookup.writableIndexes.length + lookup.readonlyIndexes.length, 0)
    accounts = [...parsed.staticKeys, ...new Array<undefined>(missing).fill(undefined)]
  }

  if (sim && sim.err !== null) {
    reasons.push({
      code: 'reverted',
      severity: 'warn',
      message: `Simulation failed: ${describeError(sim.err)}.`,
      explanation: 'The network says this transaction would fail if sent now, so it would not do what it was built to do.',
    })
  }

  const base = { tx: parsed, accounts, signer, sim, stateAddresses: wanted.addresses, pre, post }
  // Two passes: the first finds the mints worth a GoPlus look, the second knows which of them are trusted,
  // because only a trusted token coming back can offset a drain.
  const first = analyze(base)
  const tokens = first.mints.slice(0, TOKEN_CAP)
  if (first.mints.length > tokens.length) gaps.add('token_cap')
  // Token and address lookups do not depend on each other (the second pass only changes the drain judgement), so run them together.
  // Whoever is not looked up, past the cap or because GoPlus gave no answer, may be a flagged address: always a gap.
  const addresses = first.sensitive.slice(0, ADDRESS_CAP)
  if (first.sensitive.length > addresses.length) gaps.add('address_cap')
  // Accounts behind a lookup table are only known once the simulation has run. Reading who owns them runs beside the lookups,
  // so that a slow RPC never costs an answer about somebody already known.
  // Before the lookups below add gaps of their own. Without a whole view of the balances, what comes back may be missing.
  const flows = balancesSeen(sim, gaps) && isComparable(first.flows) ? first.flows : null
  const unread = first.unread.slice(0, MAX_STATE_ACCOUNTS)
  if (first.unread.length > unread.length) gaps.add('state_truncated')
  const [tokenRead, addressRead, lateRead, prices] = await Promise.all([
    loadSolanaTokens(env, tokens, deadline),
    checkSolanaAddresses(env, addresses, deadline),
    readAccounts(env, unread, deadline).catch(() => null),
    flows ? lookupPrices(env, 'solana', [...flows.out, ...flows.in].map((flow) => flow.asset), deadline) : (new Map() as Prices),
  ])
  if (lateRead === null) gaps.add('lookup_state_unread')
  const late = new Map(lateRead?.map((account, i) => [unread[i] as string, account]))
  const trustedMints = new Set(tokens.filter((mint) => isTrusted(tokenRead.records.get(mint))))
  const cleanMints = new Set(
    tokens.filter((mint) => {
      const record = tokenRead.records.get(mint)
      return !!record && !isTrusted(record) && !solanaTokenReasons(mint, record).some((reason) => reason.severity === 'danger' || reason.severity === 'warn')
    }),
  )
  const failedMints = tokenRead.failed
  const back = flows?.in.map((flow) => ({ ...flow, vouched: trustedMints.has(flow.asset), unchecked: failedMints.has(flow.asset) }))
  const value = flows && back ? compareValue(prices, { out: flows.out, in: back }) : null
  const analysis = analyze({ ...base, trustedMints, cleanMints, failedMints, late, value })
  analysis.gaps.forEach((gap) => gaps.add(gap))
  const lookalike = findLookalikes(input.known, analysis.counterparties)
  reasons.push(...lookalike.reasons, ...analysis.reasons)
  const added = analysis.sensitive.filter((address) => !first.sensitive.includes(address))
  const addedNow = added.slice(0, ADDRESS_CAP - addresses.length)
  if (added.length > addedNow.length) gaps.add('address_cap')
  const addedRead = await checkSolanaAddresses(env, addedNow, deadline)

  for (const mint of tokens) {
    const record = tokenRead.records.get(mint)
    if (record) reasons.push(...solanaTokenReasons(mint, record))
    else gaps.add('token_data_missing')
  }
  if (tokenRead.failed.size > 0) reasons.push(providerReason('GoPlus', tokenRead.detail ?? undefined))
  reasons.push(...addressRead.reasons, ...addedRead.reasons)
  if (addresses.some((address) => !addressRead.answered.has(address)) || addedNow.some((address) => !addedRead.answered.has(address))) gaps.add('address_data_missing')
  reasons.push({ code: 'solana_coverage', severity: 'info', message: SOLANA_COVERAGE, explanation: SOLANA_COVERAGE })
  for (const gap of gaps) {
    const text = GAP_TEXT[gap]
    if (text) reasons.push({ code: 'incomplete_data', severity: 'info', message: text, explanation: text })
  }

  const tokenState: ProviderState = tokenRead.failed.size > 0 ? 'failed' : tokens.length > 0 ? 'answered' : 'skipped'
  const providers: Providers = {
    goplus: worse(tokenState, addressRead.state, addedRead.state),
    honeypot: 'skipped',
    scamSniffer: 'skipped',
    registry: 'skipped',
  }
  const all = dedupe(reasons)
  const judged = applyReputationCap(judge(all), providers, gaps.size > 0)
  const result: CheckResponse = {
    verdict: judged.verdict,
    score: judged.score,
    complete: judged.complete,
    providers,
    reasons: all,
    simulation: {
      mode: 'simulate',
      success: sim !== null && sim.err === null,
      revertReason: sim === null ? 'simulation unavailable' : sim.err === null ? null : describeError(sim.err),
      assetChanges: analysis.assetChanges,
      approvals: analysis.approvals,
    },
    explanation: stateCompleteness(judged.complete, await explain(env, judged.verdict, all, deadline)),
    checkedAt: new Date().toISOString(),
    ...(lookalike.lookalikes.length > 0 ? { lookalikes: lookalike.lookalikes } : {}),
    ...(value ? { valueUsd: value } : {}),
  }
  return { result: withSolanaPlainEnglish(signer, result), policyView: analysis.policy }
}

/** Only reads the trusted_token flag. Callers pass records from loadSolanaTokens, which are already filtered for completeness (tokenRecordComplete). */
function isTrusted(record: Record<string, unknown> | undefined): boolean {
  return !!record && (record.trusted_token === 1 || record.trusted_token === '1')
}

function worse(...states: ProviderState[]): ProviderState {
  if (states.includes('failed')) return 'failed'
  if (states.includes('answered')) return 'answered'
  return 'skipped'
}

export interface CachedSolanaCheck {
  result: CheckResponse
  encoded: string
  /** What a spending policy looks at. Kept next to the result in the cache, and never sent to the caller. */
  policyView?: SolanaPolicyView
  hit: boolean
}

export async function solanaRequestHash(request: SolanaTx, known?: KnownAddresses): Promise<string> {
  const canonical = `solana|${request.signer}|${request.transaction}${known ? `|${knownKey(known)}` : ''}`
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The same 60s request-hash cache as EVM checks. A check with a provider miss or a gap is not stored. */
export async function cachedSolanaCheck(env: AppEnv, input: ParsedSolana): Promise<CachedSolanaCheck> {
  const key = `check:${await solanaRequestHash(input.request, input.known)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as CheckResponse & { policyView?: SolanaPolicyView }
      return { result, encoded: JSON.stringify(result), hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView } = await judgeSolana(env, input)
  const encoded = JSON.stringify(result)
  if (result.complete && !result.reasons.some((reason) => reason.code === 'provider_failed')) {
    await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  }
  return { result, encoded, policyView, hit: false }
}

/** One log line per uncached check. No transaction bytes, no addresses. */
export function logSolanaCheck(route: 'check' | 'mcp', plan: string, result: CheckResponse): void {
  console.log(
    JSON.stringify({
      route,
      plan,
      chain: 'solana',
      verdict: result.verdict,
      score: result.score,
      complete: result.complete,
      mode: result.simulation.mode,
      reasons: result.reasons.map((reason) => reason.code),
    }),
  )
}
