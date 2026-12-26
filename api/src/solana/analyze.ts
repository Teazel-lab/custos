import type { Approval, AssetChange, Reason, ValueUsd } from '../types'
import { decodeIx, innerInstructions, isDecodedProgram, isPlainTokenOut, isUndecoded, tokenFlow, topLevel, usesKey, type ControlledKind, type Ix, type Op } from './instructions'
import type { Role } from '../lookalike'
import { hexOf } from '../mentions'
import { nonceAdvance, nonceReason } from './nonce'
import { ATA_PROGRAM, isTokenProgram, knownProgram, JUPITER_V6_PROGRAM, NATIVE_MINT, STAKE_PROGRAM, SYSTEM_PROGRAM, VOTE_PROGRAM } from './programs'
import { shortKey, solText, tokenText } from './plain'
import { callFlows, paymentFor, takenBy, type Payment } from './swap'
import { isLopsidedFor, lopsidedText, valueMismatch, valueSentence, type Flow, type Flows } from '../value'
import type { PolicyTarget } from '../policyfacts'
import type { RpcAccount, SimulationValue } from './rpc'
import type { ParsedTransaction } from './tx'
import { associatedAccount } from './ata'

/** An approval of at least this many base units is "unlimited" (half the u64 range, like the EVM 2^128 rule). */
const UNLIMITED_AT = 1n << 63n
/**
 * Without a known balance, an approval this large is treated as effectively unlimited for an unknown delegate.
 * 2^53 base units is more than any real spending allowance for a token with 9 or fewer decimals.
 */
const HUGE_APPROVAL = 1n << 53n
/**
 * Lamports of SOL or wSOL that count as getting something back for a token sold through Jupiter. SOL that comes back in
 * any other transaction never cancels a drain. USD prices (value.ts) can only add to these rules, never lift one.
 */
const MIN_SWAP_RETURN = 1_000_000n
/** Tips and the rent of somebody else's account that a swap transaction may cost on top of the swap. 0.005 SOL. */
const SIDE_COST = 5_000_000n
/** A return below this is called "only" in the text. 0.01 SOL. */
const SMALL_RETURN = 10_000_000n
/** Rent of a standard token account, used when a closed account's balance was not returned. */
const TOKEN_ACCOUNT_RENT = 2_039_280n
/** A balance is only called drained above this many lamports; below it the account is dust. 0.01 SOL. */
const SOL_DRAIN_FLOOR = 10_000_000n
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
/** Lamports per signature, the fee when the node does not report one. */
const BASE_FEE = 5_000n
const CHANGE_CAP = 20

export interface AnalyzeInput {
  tx: ParsedTransaction
  /** Full account list as instructions index it. Entries past the static keys are undefined when lookups are unresolved. */
  accounts: (string | undefined)[]
  signer: string
  /** Null when the simulation did not run. */
  sim: SimulationValue | null
  /** The addresses whose state was read, in order. `pre` and `post` are aligned with them. */
  stateAddresses: string[]
  pre: (RpcAccount | null)[] | null
  post: (RpcAccount | null)[] | null
  /** Mints GoPlus returned a complete record for and marks trusted. Only these count as value coming back. */
  trustedMints?: Set<string>
  /** Received mints with a complete, clean GoPlus record that is not marked trusted. */
  cleanMints?: Set<string>
  /** Received mints whose GoPlus lookup failed outright. */
  failedMints?: Set<string>
  /** State before the transaction of accounts named in `unread`, read in a second call. */
  late?: Map<string, RpcAccount | null>
  /** `flows` of an earlier pass in USD. Null or absent when a price is missing: then every rule is as if there were none. */
  value?: ValueUsd | null
}

export interface Analysis {
  reasons: Reason[]
  assetChanges: AssetChange[]
  approvals: Approval[]
  /** Mints worth a token check, most important first. */
  mints: string[]
  /** Addresses that get rights or funds, most important first. Each needs a GoPlus answer for the check to be complete. */
  sensitive: string[]
  /** Whoever the signer pays or gives rights to, token accounts and their owners alike. Compared with the known addresses. */
  counterparties: Map<string, Role>
  /** Accounts that get SOL and are not in `stateAddresses` (behind a lookup table), so which program owns them is not known. */
  unread: string[]
  /** Why the analysis could not see everything. Any entry makes the check incomplete. */
  gaps: string[]
  /** What the owner's spending policy looks at (policy.ts). */
  policy: SolanaPolicyView
  /** Net change of the signer's assets, for the USD comparison. SOL and wSOL are one asset, "SOL". Null when balances were not seen. */
  flows: Flows | null
}

/** The part of the analysis a spending policy needs, in a form that can be stored with the cached check. */
export interface SolanaPolicyView {
  /** Lamports that leave the wallet, without the fee. Null when neither the message nor a simulation says. */
  value: string | null
  targets: PolicyTarget[]
  unlimited: boolean
  opaque: boolean
  unread: boolean
  /** The accounts and the data, in hex, of the instructions that Custos has no reading of. An NFT program can name a receiver only there. */
  dark: { accounts: string[]; data: string[] }
}

interface Bal {
  mint: string
  owner: string | null
  /** The owner before the transaction. Null when the account did not exist yet, or when its owner is not known. */
  oldOwner: string | null
  /** The owner when the transaction ends, when it is not the one it started with. */
  newOwner?: string
  /** It is a token account when the transaction ends. */
  open: boolean
  decimals: number
  pre: bigint
  post: bigint
}

interface Pending {
  source: string
  delegate: string
  amount: bigint
  mint: string | null
}

type Parsed = Record<string, unknown>

function parsedInfo(account: RpcAccount | null | undefined, type: string): Parsed | null {
  const data = account?.data as { parsed?: { type?: unknown; info?: unknown } } | undefined
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  if (data.parsed?.type !== type || !data.parsed.info || typeof data.parsed.info !== 'object') return null
  return data.parsed.info as Parsed
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function big(value: unknown): bigint {
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return 0n
}

function pct(part: bigint, whole: bigint): bigint {
  return whole === 0n ? 0n : (part * 100n) / whole
}

export function analyze(input: AnalyzeInput): Analysis {
  const { tx, accounts, signer, sim, stateAddresses, pre, post } = input
  const trustedMints = input.trustedMints ?? new Set<string>()
  const cleanMints = input.cleanMints ?? new Set<string>()
  const failedMints = input.failedMints ?? new Set<string>()
  const reasons: Reason[] = []
  const gaps: string[] = []
  const seen = new Set<string>()
  const add = (key: string, reason: Reason) => {
    if (seen.has(key)) return
    seen.add(key)
    reasons.push(reason)
  }
  const index = new Map<string, number>()
  accounts.forEach((key, i) => {
    if (key !== undefined && !index.has(key)) index.set(key, i)
  })
  const preBy = new Map<string, RpcAccount | null>()
  const postBy = new Map<string, RpcAccount | null>()
  stateAddresses.forEach((address, i) => {
    if (pre) preBy.set(address, pre[i] ?? null)
    if (post) postBy.set(address, post[i] ?? null)
  })

  // ---- instructions: top level and inner (CPI)
  const top = topLevel(tx.instructions, accounts)
  const inner = innerInstructions(sim?.innerInstructions, accounts, () => gaps.push('inner_unavailable'))
  if (sim && sim.err === null && (sim.innerInstructions === null || sim.innerInstructions === undefined)) {
    if (top.some((ix) => !knownProgram(ix.programId) || ix.programId === JUPITER_V6_PROGRAM)) gaps.push('inner_unavailable')
  }
  const ixs: Ix[] = [...top, ...inner]
  const ops: (Op & { inner: boolean })[] = []
  const undecoded: Ix[] = []
  for (const ix of ixs) {
    const op = decodeIx(ix)
    if (op) ops.push({ ...op, inner: ix.inner })
    // A top-level program gets the signer's signature whenever the signer is among its accounts. Unknown programs
    // that a known one calls (the pools behind a Jupiter swap) are its business; the programs read here are not.
    else if (usesKey(ix, signer) && isUndecoded(ix) && (!ix.inner || isDecodedProgram(ix.programId))) undecoded.push(ix)
  }
  if (undecoded.length > 0) gaps.push('undecoded_instruction')

  // ---- balances
  const bals = tokenBalances(sim, accounts, preBy, postBy, index, gaps)
  const ownerOf = (account: string): string | null => {
    const at = index.get(account)
    const fromBal = at === undefined ? undefined : bals.get(at)?.owner
    return fromBal ?? str(parsedInfo(preBy.get(account), 'account')?.owner) ?? str(parsedInfo(postBy.get(account), 'account')?.owner)
  }
  const mintOf = (account: string): string | null => {
    const at = index.get(account)
    return (at === undefined ? undefined : bals.get(at)?.mint) ?? str(parsedInfo(preBy.get(account), 'account')?.mint) ?? str(parsedInfo(postBy.get(account), 'account')?.mint)
  }
  const closed = new Set(ops.map((op) => (op.kind === 'closeAccount' ? op.account : null)))
  /** Something Custos did not see, or a token instruction it cannot read, may have closed an account. */
  const closesUnseen = gaps.includes('inner_unavailable') || accounts.includes(undefined) || ixs.some((ix) => isTokenProgram(ix.programId) && !decodeIx(ix) && isUndecoded(ix))
  /**
   * The signer's own token account from start to end, so that SOL sent to it stays theirs (wrapping SOL). Once a token account
   * is closed, its address is an ordinary wallet again, and whoever holds its key owns what it is sent, also when it becomes
   * the signer's token account again later. The same goes for one that somebody else may close. The order of the instructions
   * is ignored, and an account whose state was not read does not count.
   */
  const staysOwn = (account: string): boolean => {
    if (closesUnseen || closed.has(account)) return false
    const bal = bals.get(index.get(account) ?? -1)
    const [before, after] = [preBy, postBy].map((states) => parsedInfo(states.get(account), 'account'))
    if (!before && !after) return false
    const ownerAfter = bal?.open ? bal.newOwner ?? bal.owner : str(after?.owner)
    return (bal?.oldOwner ?? str(before?.owner)) === signer && ownerAfter === signer &&
      [before, after].every((info) => (str(info?.closeAuthority) ?? signer) === signer)
  }
  /** Who owned a token account before the transaction, or null when that was not seen. */
  const ownerBefore = (account: string): string | null => bals.get(index.get(account) ?? -1)?.oldOwner ?? str(parsedInfo(preBy.get(account), 'account')?.owner)
  const mine = (authority: string, account: string, cosigners: string[] = []) => authority === signer || cosigners.includes(signer) || ownerOf(account) === signer

  // ---- danger and warn from instructions
  const approvals = new Map<string, Pending>()
  const sensitive: string[] = []
  /** The SOL in an account of the signer goes straight to somebody else. Only a simulation says how much that is. */
  let emptiesOwn = false
  const flagAddress = (list: string[], address: string | null | undefined) => {
    if (!address || address === signer || knownProgram(address) || list.includes(address)) return
    list.push(address)
  }
  for (const op of ops) {
    if (op.kind === 'approve') {
      if (op.delegate === signer || op.amount === 0n || !mine(op.authority, op.source, op.cosigners)) continue
      approvals.set(`${op.source}|${op.delegate}`, { source: op.source, delegate: op.delegate, amount: op.amount, mint: op.mint ?? mintOf(op.source) })
    } else if (op.kind === 'setAuthority') {
      authorityChange(op, signer, mine, add, sensitive, flagAddress)
    } else if (op.kind === 'closeAccount') {
      if (!mine(op.authority, op.account, op.cosigners) || op.destination === signer) continue
      // The signer only holds the close authority: the account is somebody else's, and its rent goes back to that owner.
      // Not when the account changes hands on the way: it may be the signer's by the time it is closed.
      const owner = ownerBefore(op.account)
      const handedOver = ops.some((other) => other.kind === 'setAuthority' && other.target === op.account)
      if (owner !== null && owner !== signer && owner === op.destination && !handedOver) continue
      emptiesOwn = true
      add(`close:${op.account}`, {
        code: 'close_account_to_other',
        severity: 'danger',
        message: `Closing token account ${op.account} sends its remaining balance and rent to ${op.destination}, not to you.`,
        explanation: `This closes your token account ${shortKey(op.account)} and sends what is left in it to ${shortKey(op.destination)} instead of back to you.`,
      })
      const steps = beforeClosing(ops, ixs, op.account)
      if (steps.length > 0) {
        add(`closedrain:${op.account}`, {
          code: 'close_account_drain',
          severity: 'danger',
          message: `The transaction also ${steps.join(' and ')} token account ${op.account}, which it closes to ${op.destination}.`,
          explanation: `This ${steps.join(' and ')} your token account ${shortKey(op.account)}, then closes it and gives the leftover SOL to ${shortKey(op.destination)}. Drainers clean out a wallet this way.`,
        })
      }
      flagAddress(sensitive, op.destination)
    } else if (op.kind === 'init' && op.nonce) {
      const [authority] = op.authorities
      if (!authority || authority === signer || signer !== tx.staticKeys[0]) continue
      add(`nonceinit:${op.account}`, {
        code: 'nonce_authority_other',
        severity: 'warn',
        message: `Nonce account ${op.account} is set up under the control of ${authority}, not you.`,
        explanation: `This sets up a nonce account that ${shortKey(authority)} controls. They could use it to keep transactions you sign valid for as long as they like.`,
      })
      flagAddress(sensitive, authority)
    } else if (op.kind === 'assign') {
      if (op.account !== signer || op.owner === SYSTEM_PROGRAM) continue
      add(`assign:${signer}`, assignedReason(signer, op.owner))
      flagAddress(sensitive, op.owner)
    } else if (op.kind === 'handover') {
      if (!heldBy(op.authority, signer) || op.newAuthority === signer) continue
      add(`handover:${op.target}:${op.newAuthority}`, handoverReason(op.what, op.target, op.newAuthority))
      flagAddress(sensitive, op.newAuthority)
    } else if (op.kind === 'withdraw') {
      if (!heldBy(op.authority, signer) || op.destination === signer) continue
      emptiesOwn = true
      add(`withdraw:${op.account}`, {
        code: 'withdraw_to_other',
        severity: 'danger',
        message: `SOL in your ${CONTROLLED[op.what].name} ${op.account} is withdrawn to ${op.destination}, not to you.`,
        explanation: `This takes SOL out of your ${CONTROLLED[op.what].name} ${shortKey(op.account)} and sends it to ${shortKey(op.destination)} instead of back to you.`,
      })
      flagAddress(sensitive, op.destination)
    }
  }

  // ---- danger and warn from the account state diff
  stateAddresses.forEach((address) => {
    const before = preBy.get(address)
    const after = postBy.get(address)
    if (address === signer && after && after.owner !== SYSTEM_PROGRAM && (before?.owner ?? SYSTEM_PROGRAM) === SYSTEM_PROGRAM) {
      add(`assign:${signer}`, assignedReason(signer, after.owner))
      flagAddress(sensitive, after.owner)
    }
    const was = parsedInfo(before, 'account')
    const now = parsedInfo(after, 'account')
    if (!now) return
    const wasOwner = str(was?.owner)
    const nowOwner = str(now.owner)
    const wasMine = wasOwner === signer
    if (wasMine && nowOwner && nowOwner !== signer) {
      add(`owner:${address}`, ownerReason(address, nowOwner))
      flagAddress(sensitive, nowOwner)
    }
    if (wasMine || nowOwner === signer) {
      const closeAuthority = str(now.closeAuthority)
      if (closeAuthority && closeAuthority !== signer && closeAuthority !== str(was?.closeAuthority)) {
        add(`closeauth:${address}`, {
          code: 'authority_transfer',
          severity: 'danger',
          message: `Token account ${address} gets a close authority, ${closeAuthority}, that is not you.`,
          explanation: `This lets ${shortKey(closeAuthority)} close your token account ${shortKey(address)} and take what is in it.`,
        })
        flagAddress(sensitive, closeAuthority)
      }
      const delegate = str(now.delegate)
      const amount = big((now.delegatedAmount as { amount?: unknown } | undefined)?.amount)
      if (delegate && delegate !== signer && amount > 0n && (delegate !== str(was?.delegate) || amount !== big((was?.delegatedAmount as { amount?: unknown } | undefined)?.amount))) {
        approvals.set(`${address}|${delegate}`, { source: address, delegate, amount, mint: str(now.mint) })
      }
    }
  })

  // ---- approvals
  const sourceBalance = (account: string): bigint | null => {
    const at = index.get(account)
    const bal = at === undefined ? undefined : bals.get(at)
    if (bal) return bal.pre > bal.post ? bal.pre : bal.post
    const amounts = [preBy.get(account), postBy.get(account)]
      .map((item) => parsedInfo(item, 'account')?.tokenAmount as { amount?: unknown } | undefined)
      .filter((item): item is { amount?: unknown } => !!item)
      .map((item) => big(item.amount))
    return amounts.length > 0 ? amounts.reduce((a, b) => (a > b ? a : b)) : null
  }
  const approvalList: Approval[] = []
  for (const approval of approvals.values()) {
    const program = knownProgram(approval.delegate)
    const balance = sourceBalance(approval.source)
    // An unknown delegate that can take everything in the account (or an absurd amount when the balance is unknown) is unlimited in effect.
    const covers = !program && (balance === null ? approval.amount >= HUGE_APPROVAL : approval.amount >= balance)
    const unlimited = approval.amount >= UNLIMITED_AT || covers
    const mint = approval.mint ?? approval.source
    approvalList.push({ token: mint, owner: signer, spender: approval.delegate, amount: approval.amount.toString(), operator: false, unlimited })
    flagAddress(sensitive, approval.delegate)
    const who = shortKey(approval.delegate)
    const what = approval.mint ? `your token ${shortKey(approval.mint)}` : `your token account ${shortKey(approval.source)}`
    if (unlimited && program) {
      add(`approval:${approval.source}|${approval.delegate}`, {
        code: 'unlimited_approval_known',
        severity: 'warn',
        message: `Unlimited token delegate for ${approval.source} granted to ${approval.delegate} (${program}).`,
        explanation: `This lets ${program} (${who}) spend any amount of ${what}. Prefer approving only the amount you need.`,
      })
    } else if (unlimited) {
      const all = approval.amount < UNLIMITED_AT
      add(`approval:${approval.source}|${approval.delegate}`, {
        code: 'unlimited_approval',
        severity: 'danger',
        message: `Unlimited token delegate for ${approval.source} granted to ${approval.delegate}.`,
        explanation: `This lets ${who} spend ${all ? 'everything in' : 'any amount of'} ${what}, now or later, until you revoke it. It could empty the account.`,
      })
    } else {
      add(`approval:${approval.source}|${approval.delegate}`, {
        code: 'approval',
        severity: 'warn',
        message: `Token delegate for ${approval.source} granted to ${approval.delegate} (up to ${approval.amount} base units).`,
        explanation: `This lets ${who} spend up to ${approval.amount} base units of ${what}. Check that you trust it and that the amount is what you expect.`,
      })
    }
  }

  // ---- value leaving the signer
  const assetChanges: AssetChange[] = []
  /** Tokens the signer sends, wherever they go. The signer's key is enough: the state of the accounts may be unknown. */
  const tokenOuts = ixs.flatMap((ix) => {
    const flow = tokenFlow(ix)
    return flow?.from && flow.amount > 0n && (ownerOf(flow.from) ?? (usesKey(ix, signer) ? signer : null)) === signer ? [flow] : []
  })
  const mints: string[] = []
  const receivedMints: string[] = []
  const sentMints: string[] = []
  const signerIndex = index.get(signer)
  let solOut = 0n
  let solPre = 0n
  let solIn = 0n
  let solNet = 0n
  let solSeen = false
  if (signerIndex !== undefined) {
    const before = sim?.preBalances?.[signerIndex] ?? lamportsOf(preBy.get(signer))
    const after = sim?.postBalances?.[signerIndex] ?? lamportsOf(postBy.get(signer))
    if (before !== null && after !== null && sim && sim.err === null) {
      solSeen = true
      solPre = BigInt(before)
      const fee = signerIndex === 0 ? BigInt(sim.fee ?? Number(BASE_FEE) * tx.signatureCount) : 0n
      const delta = BigInt(after) - BigInt(before)
      const net = delta + fee
      solNet = net
      if (net < 0n) solOut = -net
      else solIn = net
    } else if (sim && sim.err === null) {
      gaps.push('balances_unavailable')
    }
  }
  const outs: { asset: string; out: bigint; pre: bigint; decimals: number }[] = []
  if (solOut > 0n) outs.push({ asset: 'SOL', out: solOut, pre: solPre, decimals: 9 })
  const perMint = new Map<string, { pre: bigint; post: bigint; decimals: number }>()
  for (const bal of bals.values()) {
    if (bal.owner !== signer) continue
    const sum = perMint.get(bal.mint) ?? { pre: 0n, post: 0n, decimals: bal.decimals }
    sum.pre += bal.pre
    sum.post += bal.post
    perMint.set(bal.mint, sum)
  }
  // The signer's own SOL coming home (rent of a closed token account, a stake or nonce withdrawal) is not a payment.
  const heldLamports = (account: string): { pre: bigint; post: bigint } | null => {
    const at = index.get(account)
    const before = (at === undefined ? undefined : sim?.preBalances?.[at]) ?? lamportsOf(preBy.get(account))
    const after = (at === undefined ? undefined : sim?.postBalances?.[at]) ?? lamportsOf(postBy.get(account)) ?? 0
    return before === null || before === undefined ? null : { pre: BigInt(before), post: BigInt(after) }
  }
  const ownAccounts = new Set<string>()
  for (const [at, bal] of bals) if (bal.owner === signer && accounts[at] !== undefined) ownAccounts.add(accounts[at] as string)
  let ownSol = 0n
  for (const op of ops) {
    if (op.kind === 'closeAccount' && op.destination === signer && mine(op.authority, op.account, op.cosigners)) {
      if (heldLamports(op.account) === null) ownSol += TOKEN_ACCOUNT_RENT
      else ownAccounts.add(op.account)
    } else if (op.kind === 'withdraw' && op.destination === signer && heldBy(op.authority, signer)) {
      const held = heldLamports(op.account)
      ownSol += op.lamports ?? (held && held.pre > held.post ? held.pre - held.post : 0n)
    }
  }
  for (const account of ownAccounts) {
    const held = heldLamports(account)
    if (!held || held.pre <= held.post) continue
    // The lamports of a wSOL account are also its token balance, which the per-mint sums already count.
    const at = index.get(account)
    const bal = at === undefined ? undefined : bals.get(at)
    const wrapped = bal?.mint === NATIVE_MINT && bal.pre > bal.post ? bal.pre - bal.post : 0n
    const rent = held.pre - held.post - wrapped
    if (rent > 0n) ownSol += rent
  }
  const wsol = perMint.get(NATIVE_MINT)
  const wsolNet = wsol ? wsol.post - wsol.pre : 0n
  const positive = (value: bigint) => (value > 0n ? value : 0n)
  const unknown = [...new Set(top.map((ix) => ix.programId).filter((program) => !knownProgram(program)))]
  /** SOL that came back for this outflow. Wrapping and unwrapping move the same SOL, so they are compared by amount. */
  const solBack = (asset: string): bigint =>
    asset === 'SOL' ? positive(wsolNet) : asset === NATIVE_MINT ? positive(solNet - ownSol) : positive(solNet - ownSol + wsolNet)

  // Only a meaningful return cancels a drain: SOL sold through Jupiter, or a mint GoPlus lists as trusted.
  // A real amount of a clean but untrusted mint, or of a mint GoPlus could not answer about, only downgrades the drain to a warning.
  // Junk mints, dust, mints with no record and mints GoPlus flags as risky still count as nothing coming back.
  const got = new Map<string, Payment>()
  for (const [mint, sum] of perMint) {
    if (sum.post > sum.pre) {
      if (mint === NATIVE_MINT) continue
      receivedMints.push(mint)
      if (sum.post - sum.pre < 10n ** BigInt(Math.max(sum.decimals - 3, 0))) continue
      if (trustedMints.has(mint)) got.set(mint, 'trusted')
      else if (cleanMints.has(mint)) got.set(mint, 'untrusted')
      else if (failedMints.has(mint)) got.set(mint, 'unchecked')
    } else if (sum.pre > sum.post) {
      outs.push({ asset: mint, out: sum.pre - sum.post, pre: sum.pre, decimals: sum.decimals })
      if (mint !== NATIVE_MINT) sentMints.push(mint)
    }
  }

  // And only when a swap paid it: the program call that took the asset must have paid the return to the signer itself.
  const controllers = new Map<string, string[]>()
  for (const op of ops) if (op.kind === 'init') controllers.set(op.account, [...(controllers.get(op.account) ?? []), ...op.authorities])
  /** Also for a token account that is opened and closed in this transaction, which no balance or state shows. */
  const holderOf = (account: string): string | null => {
    const set = new Set(controllers.get(account))
    return ownerOf(account) ?? (set.size === 1 ? ([...set][0] as string) : null)
  }
  const swapCalls = new Map<number, string>()
  for (const ix of top) if (ix.programId === JUPITER_V6_PROGRAM || (!knownProgram(ix.programId) && !isDecodedProgram(ix.programId) && usesKey(ix, signer))) swapCalls.set(ix.at, ix.programId)
  const flows = callFlows(inner, new Set(swapCalls.keys()), { signer, ownerOf: holderOf, mintOf })
  /** An instruction outside the swap that Custos cannot read may have moved the asset. */
  const blindMove = undecoded.some((ix) => !ix.inner && isDecodedProgram(ix.programId))
  /** Mints the transaction also sends or burns outside the swap. Null stands for one that could not be told. */
  const sentBeside = new Set(top.filter((ix) => isPlainTokenOut(ix)).map((ix) => mintOf(ix.accounts[0] ?? '')))
  /** SOL is only taken as a return for a token sold through Jupiter and nothing else. There is no price to judge any other sale by. */
  const soldOnJupiter = (mint: string): boolean =>
    unknown.length === 0 && !accounts.includes(undefined) && !sentBeside.has(mint) && !sentBeside.has(null)
  let ownRent = 0n
  for (const account of ownAccounts) {
    const held = heldLamports(account)
    const bal = bals.get(index.get(account) ?? -1)
    // SOL sent to an address that is no longer the signer's token account is not rent.
    if (held && bal?.open) ownRent += positive(held.post - held.pre - (bal?.mint === NATIVE_MINT ? positive(bal.post - bal.pre) : 0n))
  }
  const most = (a: bigint, b: bigint) => (a > b ? a : b)
  const paymentOf = (out: { asset: string; out: bigint }): Payment | null => {
    const native = out.asset === 'SOL' || out.asset === NATIVE_MINT
    if (native && solBack(out.asset) * 2n >= out.out) return 'sol'
    if (blindMove) return null
    const asset = native ? NATIVE_MINT : out.asset
    // SOL and wSOL leave together when SOL is wrapped for the swap.
    const left = native ? positive(-(solNet + wsolNet)) : out.out
    if (left - takenBy(flows, asset) > (native ? most(left / 10n, SIDE_COST + ownRent) : left / 10n)) return null
    return paymentFor(asset, flows, {
      rate: (mint, at) => (mint === NATIVE_MINT ? (swapCalls.get(at) === JUPITER_V6_PROGRAM && soldOnJupiter(asset) ? 'sol' : null) : got.get(mint) ?? null),
      kept: (mint, paid) => {
        if (mint !== NATIVE_MINT) return positive((perMint.get(mint)?.post ?? 0n) - (perMint.get(mint)?.pre ?? 0n)) * 10n >= paid * 9n
        const now = positive(solNet - ownSol + wsolNet)
        return now >= MIN_SWAP_RETURN && paid - now <= most(paid / 10n, SIDE_COST + ownRent)
      },
    })
  }
  const kinds = new Set(got.values())
  if (kinds.has('unchecked') && kinds.size === 1 && (outs.length === 0 || !outs.every((out) => paymentOf(out) === 'sol'))) gaps.push('received_token_unchecked')

  // ---- who receives it
  // SOL sent by a System Program transfer, or that funds a new account, is the sender's own choice of recipient. It belongs to
  // the account, to whoever controls it, and to the program that owns it. Every one of them is looked up.
  const funded = new Map<string, { lamports: bigint; inner: boolean; sent: boolean; owners: Set<string> }>()
  for (const op of ops) {
    if (op.kind !== 'sysTransfer' && op.kind !== 'create') continue
    if (op.source !== signer && !(op.kind === 'sysTransfer' && op.base === signer)) continue
    const account = op.kind === 'sysTransfer' ? op.destination : op.account
    const entry = funded.get(account) ?? { lamports: 0n, inner: op.inner, sent: false, owners: new Set<string>() }
    entry.lamports += op.lamports
    entry.inner &&= op.inner
    entry.sent ||= op.kind === 'sysTransfer'
    funded.set(account, entry)
  }
  // Transfer, Allocate and Assign are createAccount in three steps, which may come in any order.
  for (const op of ops) if (op.kind === 'create' || op.kind === 'assign') funded.get(op.account)?.owners.add(op.owner)
  const unread: string[] = []
  /** The addresses behind each payment, the largest payment first. */
  const solPaid = new Map<string, string[]>()
  const byAmount = [...funded].sort(([, a], [, b]) => (a.inner !== b.inner ? (a.inner ? 1 : -1) : a.lamports === b.lamports ? 0 : a.lamports > b.lamports ? -1 : 1))
  for (const [account, { inner: viaProgram, sent, owners }] of byAmount) {
    const program = [...owners].find((owner) => owner !== SYSTEM_PROGRAM) ?? (owners.size > 0 ? SYSTEM_PROGRAM : null)
    if (!stateAddresses.includes(account) && !input.late?.has(account) && ownerOf(account) !== signer) unread.push(account)
    const recipients = new Set<string>()
    const states = [preBy.get(account), postBy.get(account), input.late?.get(account)]
    const token = states.map((state) => parsedInfo(state, 'account')).filter((info): info is Parsed => info !== null)
    const known = new Set(controllers.get(account))
    const holder = ownerOf(account) ?? str(token[0]?.owner)
    if (known.size === 0 && holder && (program === null || isTokenProgram(program))) known.add(holder)
    // A token account that is created here is only a container: its owner is who gets the SOL in it. An address that is sent
    // SOL, or that another program owns at any point, is always looked up, unless it is the signer's own token account all
    // along (wrapping SOL): whoever holds its key may pass the SOL on first and make it a token account, even the signer's,
    // afterwards.
    if (known.size === 0 || ![...owners].every(isTokenProgram) || (sent && !staysOwn(account))) recipients.add(account)
    known.forEach((authority) => recipients.add(authority))
    // Whoever may close the token account takes the SOL in it, so they are looked up. They do not count as known: once it is
    // closed they control nothing, and must not hide that a new account at this address has nobody in control.
    for (const info of token) {
      const closer = str(info.closeAuthority)
      if (closer) recipients.add(closer)
    }
    for (const owner of [...owners, ...states.map((state) => state?.owner)]) if (owner && !isDecodedProgram(owner)) recipients.add(owner)
    // Anyone could set the account up later, and then own what is in it. A program Custos does not know may already do so.
    // Accounts a program opens on the way (a pool's bookkeeping behind Jupiter) are not the user's choice.
    if (known.size === 0 && program !== null && program !== SYSTEM_PROGRAM && (isDecodedProgram(program) || (!viaProgram && !knownProgram(program)))) gaps.push('new_account_control')
    solPaid.set(account, [...recipients])
  }
  /** Plain token transfers, the largest share of what the signer holds first. */
  const tokensPaid: { to: string; share: bigint }[] = []
  /** Accounts that got something from the signer. What happens to them later in the transaction decides who ends up with it. */
  const paidAccounts = new Set(funded.keys())
  for (const ix of top) {
    const flow = tokenFlow(ix)
    if (!flow?.from || !flow.to || flow.amount === 0n || holderOf(flow.from) !== signer) continue
    const held = perMint.get(mintOf(flow.from) ?? '')?.pre ?? 0n
    tokensPaid.push({ to: holderOf(flow.to) ?? flow.to, share: held > 0n ? (flow.amount * 1_000_000n) / held : 1_000_000n })
    paidAccounts.add(flow.to)
  }
  tokensPaid.sort((a, b) => (a.share === b.share ? 0 : a.share > b.share ? -1 : 1))
  // Whoever only gains tokens, then those who also give some (pools).
  const gives = new Set([...bals.values()].filter((bal) => bal.pre > bal.post).map((bal) => bal.owner))
  const gains = [...bals.values()].filter((bal) => bal.post > bal.pre).flatMap((bal) => [bal.owner, bal.newOwner]).filter((owner): owner is string => !!owner)
  // GoPlus may stop answering part of the way. The lists take turns, so that no pile of payments puts off the others: SOL by
  // amount, plain token transfers, SOL in the order of the transaction (the flagged one may be paid the least), token gains.
  const queues: (string[] | undefined)[][] = [
    [...solPaid.values()],
    tokensPaid.map((paid) => [paid.to]),
    [...funded.keys()].map((account) => solPaid.get(account)),
    [...gains.filter((owner) => !gives.has(owner)), ...gains].map((owner) => [owner]),
  ]
  const recipients = new Set<string>()
  for (let i = 0; i < Math.max(...queues.map((queue) => queue.length)); i++) queues.forEach((queue) => queue[i]?.forEach((address) => recipients.add(address)))
  for (const [at, bal] of bals) if (bal.post > bal.pre && accounts[at] !== undefined) paidAccounts.add(accounts[at] as string)
  for (const address of passedOn(ops, top, paidAccounts, (account) => account === signer || staysOwn(account))) recipients.add(address)
  // Without a simulation nothing shows who owns a token account that is opened here, but the message itself does.
  const wallets = openedFor(top)
  for (const account of [...tokenOuts.map((flow) => flow.to), ...funded.keys()]) wallets.get(account ?? '')?.forEach((wallet) => recipients.add(wallet))
  const recipientList = [...recipients].filter((address) => address !== signer && !knownProgram(address))
  /** Who the signer paid the most of this asset, as the instructions say. Someone paid in another asset is never named for it. */
  const payeeOf = (asset: string): string => {
    const paid = new Map<string, bigint>()
    /** Accounts that are the signer's before or after, but not all along. Named only when nobody else was paid. */
    const becameOwn = new Map<string, bigint>()
    const pay = (list: Map<string, bigint>, to: string, amount: bigint) => list.set(to, (list.get(to) ?? 0n) + amount)
    const payAccount = (account: string, amount: bigint) => {
      const holder = bals.get(index.get(account) ?? -1)?.newOwner ?? holderOf(account) ?? account
      if (holder !== signer) pay(paid, holder, amount)
      else if (account !== signer && !staysOwn(account)) pay(becameOwn, account, amount)
    }
    // SOL is often wrapped on its way out. When wSOL leaves as well, it is an outflow of its own.
    const mints = asset !== 'SOL' ? [asset] : wsolNet < 0n ? [] : [NATIVE_MINT]
    if (asset === 'SOL') for (const [account, { lamports }] of funded) payAccount(account, lamports)
    for (const ix of ixs) {
      const flow = tokenFlow(ix)
      if (!flow?.from || !flow.to || holderOf(flow.from) !== signer) continue
      if (mints.includes(flow.mint ?? mintOf(flow.from) ?? mintOf(flow.to) ?? '')) payAccount(flow.to, flow.amount)
    }
    return largest(paid) ?? largest(becameOwn) ?? 'unknown'
  }
  /** USD prices show that what comes back is worth far less than what leaves, and this asset is a real part of it. */
  const value = input.value ?? null
  const lopsided = (asset: string) => isLopsidedFor(value, asset === NATIVE_MINT ? 'SOL' : asset)
  for (const out of outs) {
    const payment = paymentOf(out)
    const gotSomething = payment === 'trusted' || payment === 'sol'
    if (assetChanges.length < CHANGE_CAP) {
      assetChanges.push({ asset: out.asset, from: signer, to: payeeOf(out.asset), amount: out.out.toString() })
    }
    const nearAll = out.asset === 'SOL' ? out.pre >= SOL_DRAIN_FLOOR && pct(out.out, out.pre) >= DRAIN_PERCENT : out.pre > 0n && pct(out.out, out.pre) >= DRAIN_PERCENT
    const large = out.pre > 0n && pct(out.out, out.pre) >= LARGE_PERCENT && (out.asset !== 'SOL' || out.pre >= SOL_DRAIN_FLOOR)
    const amount = out.asset === 'SOL' ? solText(out.out) : tokenText(out.asset, out.out, out.decimals)
    const share = out.pre > 0n ? `${pct(out.out, out.pre)}%` : 'most'
    const back = solBack(out.asset)
    const isToken = out.asset !== 'SOL' && out.asset !== NATIVE_MINT
    const other = receivedMints.length > 0
    if (nearAll && !payment && isToken && back >= SMALL_RETURN) {
      add(`drain:${out.asset}`, {
        code: 'balance_drain',
        severity: 'danger',
        message: `${amount} (${share} of the wallet's balance of ${out.asset}) leaves the wallet and ${solText(back)} comes back. ${value ? `${valueSentence(value)} Custos could not tie that return to a swap.` : 'Custos has no price for this token, so it cannot tell whether that is a fair return.'}`,
        explanation: `This sends out ${amount}, ${share} of what you hold, and you get ${solText(back)} back. ${value ? `${valueSentence(value)} Custos could not tie that return to a swap.` : 'Custos has no price for this token, so that could be far less than it is worth.'}`,
      })
    } else if (nearAll && !payment) {
      add(`drain:${out.asset}`, {
        code: 'balance_drain',
        severity: 'danger',
        message: `${amount} (${share} of the wallet's ${out.asset === 'SOL' ? 'SOL' : `balance of ${out.asset}`}) leaves the wallet and ${back > 0n ? `only ${solText(back)} comes back` : other ? 'the tokens that come back do not look like payment for it' : 'nothing comes back'}.`,
        explanation: `This sends out ${amount}, ${share} of what you hold, and ${back > 0n ? `you get only ${solText(back)} back` : other ? 'the tokens you get do not look like payment for it' : 'you get nothing back'}. That looks like a drain.`,
      })
    } else if (nearAll && value && lopsided(out.asset)) {
      // Without prices this return would lower the drain to a warning.
      add(`drain:${out.asset}`, {
        code: 'balance_drain',
        severity: 'danger',
        message: `${amount} (${share} of the wallet's ${out.asset === 'SOL' ? 'SOL' : `balance of ${out.asset}`}) leaves the wallet. ${lopsidedText(value)}`,
        explanation: `This sends out ${amount}, ${share} of what you hold. ${lopsidedText(value)}`,
      })
    } else if (nearAll && !gotSomething) {
      add(`large:${out.asset}`, {
        code: 'large_outflow',
        severity: 'warn',
        message: `${amount} (${share} of the wallet's ${out.asset === 'SOL' ? 'SOL' : `balance of ${out.asset}`}) leaves the wallet for a token Custos does not recognise as trusted.`,
        explanation: `This sends out ${amount}, ${share} of what you hold, and what you get back is a token Custos does not recognise as trusted${payment === 'untrusted' ? '' : ' (its security record could not be checked)'}. Make sure that is what you intend.`,
      })
    } else if (large) {
      add(`large:${out.asset}`, {
        code: 'large_outflow',
        severity: 'warn',
        message: `${amount} (${share} of the wallet's ${out.asset === 'SOL' ? 'SOL' : `balance of ${out.asset}`}) leaves the wallet.`,
        explanation: `This sends out ${amount}, ${share} of what you hold${isToken && back > 0n && payment !== 'trusted' ? `, and ${solText(back)} comes back. ${value ? `By CoinGecko prices that is ${value.returnedPercent}% of the value you send` : 'Custos has no price for this token, so check that this is a fair return'}` : gotSomething ? ' in exchange for something else' : ''}. Make sure that is what you intend.`,
      })
    }
  }
  if (sim && sim.err === null) {
    for (const [mint, sum] of perMint) {
      if (sum.post > sum.pre && assetChanges.length < CHANGE_CAP) {
        assetChanges.push({ asset: mint, from: 'unknown', to: signer, amount: (sum.post - sum.pre).toString() })
      }
    }
    if (solIn > 0n && assetChanges.length < CHANGE_CAP) assetChanges.push({ asset: 'SOL', from: 'unknown', to: signer, amount: solIn.toString() })
  }

  if (value?.lopsided && !reasons.some((reason) => reason.code === 'balance_drain')) add('value', valueMismatch(value, 'warn'))

  // ---- a signed copy that never expires
  const advance = nonceAdvance(tx, accounts)
  if (advance) {
    /** Paying into an account that is the signer's own, or that this transaction sets up for the signer, gives nothing away. */
    const given = (account: string) => account !== signer && !staysOwn(account) && holderOf(account) !== signer
    const does = (test: (op: Op) => boolean, name: string) => (ops.some(test) ? [name] : [])
    const paired = [
      ...does((op) => (op.kind === 'sysTransfer' && op.lamports > 0n && (op.source === signer || op.base === signer) && op.destination !== signer && !staysOwn(op.destination)) ||
        (op.kind === 'create' && op.lamports > 0n && op.source === signer && given(op.account)), 'a SOL transfer'),
      ...(tokenOuts.some((flow) => flow.to !== null && given(flow.to)) ? ['a token transfer'] : []),
      // Read from the instruction, so a burn counts without a simulation and however little it takes.
      ...(tokenOuts.some((flow) => flow.to === null) ? ['a token burn'] : []),
      ...(approvalList.length > 0 ? ['a token approval'] : []),
      ...does((op) => (op.kind === 'setAuthority' && mine(op.authority, op.target, op.cosigners) && op.newAuthority !== signer) ||
        (op.kind === 'handover' && heldBy(op.authority, signer) && op.newAuthority !== signer) ||
        (op.kind === 'assign' && op.account === signer && op.owner !== SYSTEM_PROGRAM), 'a change of who controls an account'),
      ...does((op) => op.kind === 'closeAccount' && mine(op.authority, op.account, op.cosigners), 'the closing of a token account'),
      ...does((op) => op.kind === 'withdraw' && heldBy(op.authority, signer) && op.destination !== signer, 'a withdrawal'),
    ]
    // Whatever moved it: rent and wrapped SOL that stay in the signer's own accounts are not gone.
    const gone = outs.some((out) => out.asset !== 'SOL' && out.asset !== NATIVE_MINT) || -(solNet + wsolNet) > ownRent
    if (paired.length === 0 && gone) paired.push('funds leaving your wallet')
    // An instruction whose accounts are behind an unresolved lookup table is not in `top`.
    if (paired.length === 0 && top.length < tx.instructions.length) paired.push('an instruction Custos could not read')
    add('nonce', nonceReason(advance, signer, paired))
  }

  // ---- programs and instructions Custos cannot read, when value leaves or the signer's authority is used
  const valueMoves = outs.length > 0 || approvalList.length > 0
  if (unknown.length > 0 && valueMoves) {
    add('unknown_program', {
      code: 'unknown_program',
      severity: 'warn',
      message: `The transaction calls ${unknown.length === 1 ? 'a program' : 'programs'} Custos does not recognise (${unknown.slice(0, 3).join(', ')}) while funds leave the wallet.`,
      explanation: `This calls ${unknown.length === 1 ? `a program (${shortKey(unknown[0])})` : `${unknown.length} programs`} that Custos has no verified name for while your funds move. That is common for swaps and apps, but make sure you trust it.`,
    })
  }

  const blind = [...new Set(undecoded.map((ix) => ix.programId))]
  const blindUnknown = blind.filter((program) => !isDecodedProgram(program))
  if (blindUnknown.length > 0 && !valueMoves) {
    add('unknown_program', {
      code: 'unknown_program',
      severity: 'warn',
      message: `The transaction gives your signature to ${blindUnknown.length === 1 ? 'a program' : 'programs'} Custos does not recognise (${blindUnknown.slice(0, 3).join(', ')}). No funds move now, but it may change who controls something you own.`,
      explanation: `This lets ${blindUnknown.length === 1 ? `a program (${shortKey(blindUnknown[0])})` : `${blindUnknown.length} programs`} that Custos has no verified name for act with your signature. No funds move now, but it may hand over control of something you own. Make sure you trust it.`,
    })
  }
  const blindKnown = blind.filter(isDecodedProgram)
  if (blindKnown.length > 0) {
    add('undecoded_instruction', {
      code: 'undecoded_instruction',
      severity: 'warn',
      message: `The transaction uses your signature in an instruction of ${blindKnown.map(programName).join(', ')} that Custos does not read.`,
      explanation: `This uses your signature for a ${blindKnown.map(programName).join(' and ')} action that Custos cannot explain. It may change who controls an account you own, so make sure you know what it does.`,
    })
  }

  // ---- who needs a reputation answer
  for (const address of recipientList) flagAddress(sensitive, address)
  const counterparties = new Map<string, Role>()
  const meet = (address: string | null, role: Role) => {
    if (address && address !== signer && !knownProgram(address) && !counterparties.has(address) && !staysOwn(address)) counterparties.set(address, role)
  }
  approvalList.forEach((approval) => meet(approval.spender, 'spender'))
  for (const flow of tokenOuts) if (flow.to) [flow.to, holderOf(flow.to)].forEach((address) => meet(address, 'recipient'))
  for (const account of funded.keys()) meet(account, 'recipient')
  sensitive.forEach((address) => meet(address, 'recipient'))

  // ---- tokens worth a check
  const approvedMints = [...approvals.values()].map((approval) => approval.mint)
  for (const mint of [...receivedMints, ...approvedMints, ...sentMints]) {
    if (mint && mint !== NATIVE_MINT && !mints.includes(mint)) mints.push(mint)
  }

  if (sim && sim.err === null && solSeen === false && signerIndex === undefined) gaps.push('balances_unavailable')
  const policy = policyView()
  return { reasons, assetChanges, approvals: approvalList, mints, sensitive, counterparties, policy, unread, gaps: [...new Set(gaps)], flows: solSeen && !gaps.includes('balances_unavailable') ? netFlows() : null }

  function policyView(): SolanaPolicyView {
    const targets: PolicyTarget[] = []
    const programs = new Set(top.map((ix) => ix.programId))
    const has = (address: string) => targets.some((target) => target.ids.includes(address))
    const put = (address: string, also: (string | null | undefined)[] = [], isBuiltin = false) => {
      const ids = [...new Set([address, ...also])].filter((id): id is string => !!id)
      // Everything that is the signer's own from start to end is no party.
      if (ids.includes(signer) || ids.every(has)) return
      targets.push({ label: ids.length > 1 ? `${ids[1]} (${address})` : address, ids, ...(isBuiltin ? { isBuiltin: true as const } : {}) })
    }
    const opaque = unknown.length > 0 || programs.has(JUPITER_V6_PROGRAM) || undecoded.length > 0 || top.length < tx.instructions.length || gaps.includes('inner_unavailable')
    const opened = openedMints(ixs)
    const mintFor = (...of: (string | null)[]) => of.map((account) => (account === null ? null : mintOf(account) || opened.get(account))).find((mint) => mint) ?? null
    /** The node said who owns every token account in the transaction, before and after. */
    const hasOwners = sim !== null && sim.err === null && Array.isArray(sim.preTokenBalances) && Array.isArray(sim.postTokenBalances)
    const isForeign = (ix: Ix) => { const flow = tokenFlow(ix); return !!flow?.from && flow.amount > 0n && !usesKey(ix, signer) && holderOf(flow.from) === null }
    const sawAll = sim !== null && sim.err === null && !gaps.includes('inner_unavailable') && (hasOwners || !ixs.some(isForeign))
    // A party can be in what a program does while no simulation shows it, in an instruction of a program Custos reads that it has
    // no reading of, or behind a new account. The last two are not in what a simulation shows either.
    let hidden = accounts.includes(undefined) || (opaque && !sawAll) || undecoded.some((ix) => isDecodedProgram(ix.programId)) || gaps.includes('new_account_control')
    for (const flow of tokenOuts) {
      // A plain Transfer does not name its mint, so that is only known from the state of the accounts.
      const mint = flow.mint ?? mintFor(flow.from, flow.to)
      if (mint === null) hidden = true
      else put(mint, [], mint === NATIVE_MINT)
      if (!flow.to) continue
      const holder = holderOf(flow.to) ?? wallets.get(flow.to)?.[0] ?? null
      if (holder === null) hidden = true
      put(flow.to, [holder])
    }
    let stated = 0n
    /** With what goes into the signer's own accounts, such as SOL that is wrapped. */
    let funding = 0n
    for (const [account, { lamports }] of funded) {
      const holder = holderOf(account) ?? wallets.get(account)?.[0] ?? null
      // It can be the token account of somebody on a list. Only its state says so, and that was not read.
      if (holder === null && account !== signer && !hasOwners && !preBy.has(account) && !postBy.has(account) && !input.late?.has(account)) hidden = true
      if (account !== signer) funding += lamports
      if (holder !== signer && account !== signer) stated += lamports
      put(account, [holder])
    }
    for (const { source, delegate, mint: named } of approvals.values()) {
      const mint = named ?? mintFor(source)
      if (mint === null) hidden = true
      else put(mint, [], mint === NATIVE_MINT)
      put(delegate)
    }
    for (const address of sensitive) if (!has(address)) put(address)
    for (const program of programs) put(program, [], program !== JUPITER_V6_PROGRAM && knownProgram(program) !== undefined)
    for (const mint of sentMints) put(mint)
    // Without the balances of a simulation, nothing says how much SOL sits in the signer's own accounts. So there is no amount
    // when one of them is emptied to somebody else or pays out wrapped SOL. A plain token transfer does not name its mint. It is
    // taken for wrapped SOL only when it comes from the signer's associated wrapped SOL account, whose address follows from the
    // wallet, or when this transaction put SOL into the account. So an ordinary token payment still has an amount.
    // Whatever else went into the own accounts may have left again by other ways, so it counts, as it does in a simulation.
    const wrappedOwn = solSeen ? null : associatedAccount(signer, NATIVE_MINT)
    const leavesOwn = emptiesOwn || tokenOuts.some((flow) => {
      const mint = flow.mint ?? mintOf(flow.from!) ?? (flow.to === null ? null : mintOf(flow.to))
      return mint === NATIVE_MINT || (mint === null && (funded.has(flow.from!) || flow.from === wrappedOwn))
    })
    const value = solSeen ? (solOut > stated ? solOut : stated) : opaque || leavesOwn ? null : funding
    // The accounts of a Jupiter route are pools and mints on the way. Whoever gains something there is compared by the balances.
    const routes = new Set(top.filter((ix) => ix.programId === JUPITER_V6_PROGRAM).map((ix) => ix.at))
    const dark = ixs.filter((ix) => undecoded.includes(ix) || (!isDecodedProgram(ix.programId) && !knownProgram(ix.programId) && !routes.has(ix.at)))
    return {
      value: value?.toString() ?? null, targets, unlimited: approvalList.some((item) => item.unlimited), opaque, unread: hidden,
      dark: { accounts: [...new Set(dark.flatMap((ix) => [ix.programId, ...ix.accounts]))].filter((account) => account !== signer), data: dark.flatMap((ix) => (ix.data === null ? [] : [hexOf(ix.data)])) },
    }
  }

  /** The signer's own SOL coming home is no return, as in `solBack`. */
  function netFlows(): Flows {
    const flows: Flows = { out: [], in: [] }
    const push = (flow: Flow, net: bigint) => {
      if (net !== 0n) flows[net > 0n ? 'in' : 'out'].push({ ...flow, amount: net > 0n ? net : -net })
    }
    push({ asset: 'SOL', amount: 0n, decimals: 9 }, solNet - ownSol + wsolNet)
    for (const [mint, sum] of perMint) if (mint !== NATIVE_MINT) push({ asset: mint, amount: 0n, decimals: sum.decimals }, sum.post - sum.pre)
    return flows
  }
}

/**
 * Whoever ends up with what the signer paid, when the accounts in `paid` are handed over, emptied or paid on in the same
 * transaction (a co-signer can do that). Order is ignored, which can only name too many. Accounts that are the signer's own
 * all along are not followed: what happens to those has rules of its own.
 */
function passedOn(ops: Op[], top: Ix[], paid: Set<string>, own: (account: string) => boolean): Set<string> {
  const held = new Set([...paid].filter((account) => !own(account)))
  const out = new Set<string>()
  const moves = top.map((ix) => tokenFlow(ix)).filter((flow) => flow !== null)
  const pass = (to: string) => {
    out.add(to)
    if (!own(to)) held.add(to)
  }
  for (let before = -1; before !== held.size; ) {
    before = held.size
    for (const op of ops) {
      if (op.kind === 'sysTransfer' && held.has(op.source)) pass(op.destination)
      else if (op.kind === 'create' && held.has(op.source)) {
        pass(op.account)
        if (!isDecodedProgram(op.owner)) out.add(op.owner)
      } else if ((op.kind === 'closeAccount' || op.kind === 'withdraw') && held.has(op.account)) pass(op.destination)
      else if ((op.kind === 'setAuthority' || op.kind === 'handover') && held.has(op.target) && op.newAuthority) out.add(op.newAuthority)
      else if (op.kind === 'init' && held.has(op.account)) op.authorities.forEach((authority) => out.add(authority))
      else if (op.kind === 'assign' && held.has(op.account) && !isDecodedProgram(op.owner)) out.add(op.owner)
    }
    for (const flow of moves) if (flow.from && flow.to && flow.amount > 0n && held.has(flow.from)) pass(flow.to)
  }
  return out
}

/**
 * The wallet behind each token account that a top-level Associated Token Account instruction opens: Create (no data, or 0) and
 * CreateIdempotent (1) have the accounts [payer, token account, wallet, mint, ...]. The program refuses a wallet that is not the
 * owner, and then the whole transaction fails.
 * https://github.com/solana-program/associated-token-account/blob/main/interface/src/instruction.rs
 */
function openedFor(top: Ix[]): Map<string, string[]> {
  const out = new Map<string, string[]>()
  for (const { programId, accounts, data } of top) {
    const [, account, wallet] = accounts
    if (programId !== ATA_PROGRAM || (data?.[0] ?? 0) > 1 || !account || !wallet) continue
    out.set(account, [...(out.get(account) ?? []), wallet])
  }
  return out
}

/** The mint of each token account that is opened here, which no balance shows when it is closed again before the end. */
function openedMints(ixs: Ix[]): Map<string, string> {
  const out = new Map<string, string>()
  for (const { programId, accounts, data, parsed } of ixs) {
    const isAta = programId === ATA_PROGRAM
    if (!isAta && !isTokenProgram(programId)) continue
    const [account, mint] = parsed
      ? /^(?:create|createIdempotent|initializeAccount[23]?)$/.test(parsed.type) ? [str(parsed.info.account), str(parsed.info.mint)] : []
      : isAta ? ((data?.[0] ?? 0) <= 1 ? [accounts[1], accounts[3]] : []) : [1, 16, 18].includes(data?.[0] ?? -1) ? [accounts[0], accounts[1]] : []
    if (account && mint) out.set(account, mint)
  }
  return out
}

/** What else happens to a token account that is closed to somebody else. The order is ignored: closing it is always last. */
function beforeClosing(ops: Op[], ixs: Ix[], account: string): string[] {
  return [
    ...(ixs.some((ix) => { const flow = tokenFlow(ix); return flow?.from === account && flow.amount > 0n }) ? ['moves the tokens out of'] : []),
    ...(ops.some((op) => op.kind === 'setAuthority' && op.target === account) ? ['changes who controls'] : []),
  ]
}

function largest(paid: Map<string, bigint>): string | null {
  let best: [string, bigint] | null = null
  for (const entry of paid) if (!best || entry[1] > best[1]) best = entry
  return best && best[0]
}

function lamportsOf(account: RpcAccount | null | undefined): number | null {
  return account && typeof account.lamports === 'number' ? account.lamports : null
}

const CONTROLLED: Record<ControlledKind, { name: string; risk: string }> = {
  stake: { name: 'stake account', risk: 'They could then withdraw the stake.' },
  vote: { name: 'vote account', risk: 'They could then withdraw its balance or vote for you.' },
  nonce: { name: 'nonce account', risk: 'They could then withdraw its balance.' },
  program: { name: 'program or buffer', risk: 'They could then replace its code or close it.' },
}

/** An authority the RPC did not name may be the signer's. */
function heldBy(authority: string, signer: string): boolean {
  return authority === signer || authority === ''
}

function programName(program: string): string {
  return knownProgram(program) ?? (program === STAKE_PROGRAM ? 'Stake Program' : program === VOTE_PROGRAM ? 'Vote Program' : 'Upgradeable Loader')
}

function handoverReason(what: ControlledKind, target: string, to: string | null): Reason {
  const { name, risk } = CONTROLLED[what]
  if (to === null) {
    return {
      code: 'authority_change',
      severity: 'warn',
      message: `The authority of ${name} ${target} is removed for good.`,
      explanation: `This removes your authority over the ${name} ${shortKey(target)}. Nobody could change it after that, and it cannot be undone.`,
    }
  }
  return {
    code: 'authority_transfer',
    severity: 'danger',
    message: `Control of ${name} ${target} is handed to ${to}.`,
    explanation: `This hands control of your ${name} ${shortKey(target)} to ${shortKey(to)}. ${risk}`,
  }
}

function assignedReason(signer: string, owner: string): Reason {
  return {
    code: 'account_assigned',
    severity: 'danger',
    message: `The wallet account ${signer} would be assigned to program ${owner}, which takes control of it from you.`,
    explanation: `This hands your wallet account ${shortKey(signer)} to program ${shortKey(owner)}. After that you may no longer be able to move your SOL.`,
  }
}

function ownerReason(account: string, owner: string): Reason {
  return {
    code: 'authority_transfer',
    severity: 'danger',
    message: `Ownership of token account ${account} is handed to ${owner}.`,
    explanation: `This hands control of your token account ${shortKey(account)} to ${shortKey(owner)}. They could then take everything in it.`,
  }
}

function authorityChange(
  op: Extract<Op, { kind: 'setAuthority' }>,
  signer: string,
  mine: (authority: string, account: string, cosigners?: string[]) => boolean,
  add: (key: string, reason: Reason) => void,
  sensitive: string[],
  flagAddress: (list: string[], address: string | null | undefined) => void,
): void {
  if (!mine(op.authority, op.target, op.cosigners)) return
  if (op.newAuthority === null || op.newAuthority === signer) return
  flagAddress(sensitive, op.newAuthority)
  if (op.authorityKind === 'accountOwner') {
    add(`owner:${op.target}`, ownerReason(op.target, op.newAuthority))
  } else if (op.authorityKind === 'closeAccount') {
    add(`closeauth:${op.target}`, {
      code: 'authority_transfer',
      severity: 'danger',
      message: `Token account ${op.target} gets a close authority, ${op.newAuthority}, that is not you.`,
      explanation: `This lets ${shortKey(op.newAuthority)} close your token account ${shortKey(op.target)} and take what is in it.`,
    })
  } else {
    const what = op.authorityKind === 'mint' ? 'mint' : op.authorityKind === 'freeze' ? 'freeze' : op.authorityKind === 'permanentDelegate' ? 'permanent delegate' : 'token'
    add(`authority:${op.target}:${op.authorityKind}`, {
      code: 'authority_change',
      severity: 'warn',
      message: `The ${what} authority of ${op.target} is being handed to ${op.newAuthority}.`,
      explanation: `This gives ${shortKey(op.newAuthority)} the ${what} authority over ${shortKey(op.target)}. Only do this if you mean to hand over control of it.`,
    })
  }
}

/**
 * Per-token-account balances before and after, keyed by account index. From the simulation's
 * preTokenBalances/postTokenBalances when present; otherwise rebuilt from the jsonParsed account states.
 */
function tokenBalances(
  sim: SimulationValue | null,
  accounts: (string | undefined)[],
  preBy: Map<string, RpcAccount | null>,
  postBy: Map<string, RpcAccount | null>,
  index: Map<string, number>,
  gaps: string[],
): Map<number, Bal> {
  const out = new Map<number, Bal>()
  if (!sim || sim.err !== null) return out
  const pre = sim.preTokenBalances
  const post = sim.postTokenBalances
  if (Array.isArray(pre) && Array.isArray(post)) {
    for (const balance of pre) {
      out.set(balance.accountIndex, { mint: balance.mint, owner: balance.owner ?? null, oldOwner: balance.owner ?? null, open: false, decimals: balance.uiTokenAmount.decimals, pre: big(balance.uiTokenAmount.amount), post: 0n })
    }
    for (const balance of post) {
      const existing = out.get(balance.accountIndex)
      if (existing) {
        existing.open = true
        existing.post = big(balance.uiTokenAmount.amount)
        existing.owner ??= balance.owner ?? null
        if (balance.owner && balance.owner !== existing.owner) existing.newOwner = balance.owner
      } else {
        out.set(balance.accountIndex, { mint: balance.mint, owner: balance.owner ?? null, oldOwner: null, open: true, decimals: balance.uiTokenAmount.decimals, pre: 0n, post: big(balance.uiTokenAmount.amount) })
      }
    }
    return out
  }
  // Fallback: token accounts we read directly (static writable accounts only).
  const addresses = new Set([...preBy.keys(), ...postBy.keys()])
  for (const address of addresses) {
    const at = index.get(address)
    if (at === undefined) continue
    const before = parsedInfo(preBy.get(address), 'account')
    const after = parsedInfo(postBy.get(address), 'account')
    const info = after ?? before
    if (!info) continue
    const tokenAmount = (side: Parsed | null) => side?.tokenAmount as { amount?: unknown; decimals?: unknown } | undefined
    out.set(at, {
      mint: str(info.mint) ?? '',
      owner: str(info.owner),
      oldOwner: str(before?.owner),
      open: after !== null,
      decimals: Number(tokenAmount(info)?.decimals ?? 0),
      pre: big(tokenAmount(before)?.amount),
      post: big(tokenAmount(after)?.amount),
    })
  }
  // Token accounts behind a lookup table or never read cannot be seen this way.
  if (accounts.some((key) => key === undefined)) gaps.push('balances_unavailable')
  return out
}
