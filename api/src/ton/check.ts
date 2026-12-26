import { cacheGet, cachePut } from '../cache'
import { applyReputationCap, dedupe, judge } from '../check'
import { stateCompleteness, templateExplanation } from '../explain'
import { findLookalikes, knownKey } from '../lookalike'
import type { AppEnv, CheckResponse, Providers } from '../types'
import { friendly, workchainOf } from './address'
import { analyze, compareSends, type ExplainedReason, type GapKind, type JettonFact, type ReadSend, type Receiver } from './analyze'
import { bodyReader, OP, partiesOf } from './body'
import { toBase64, toBoc } from './cell'
import type { ParsedTon, TonRequestType, TonSend } from './parse'
import { clip, coverageExplanation, coverageMessage, Labels, summarize } from './plain'
import {
  emulate, readAccounts, readJettonLabel, readJettonWallet, readJettonWalletAddress, readLabels, readWalletFallback, session,
  type Answer, type EmulateInput, type Session, type TonAccount, type Trace, type TraceTransaction,
} from './rpc'
import { tonToken } from './tokens'
import { carriesSignature, readWalletState, walletCode } from './wallet'

const DEADLINE_MS = 14_000
const CHECK_TTL = 60
/** Accounts read in one call: the wallet, and whoever gets a message. The rest are gaps. */
export const ACCOUNT_CAP = 24
/** Two get methods each, and two more for a jetton item. */
export const JETTON_CAP = 4
const LABEL_CAP = 2
/** TON Center builds a wallet request of up to 4 messages itself. */
const EMULATE_MESSAGES = 4
const UNCHECKED_CAP = 50
const MESSAGE_CAP = 20
const COMMENT_CAP = 120
const TEXT_CAP = 900

/** What TON coverage looked like for this check. */
export interface TonCoverage {
  /** GoPlus does not cover TON, so any token but USDT is `missing`. */
  tokenReputation: 'missing' | 'not_needed'
  /** `missing` as soon as anybody else receives funds, rights or a message. */
  addressReputation: 'missing' | 'not_needed'
  /** `partial`: it ran, but it has more transactions than Custos reads, or something in it that Custos cannot read, so payments can be missing. */
  simulation: 'ok' | 'partial' | 'unavailable' | 'wrong_chain' | 'not_possible'
  accountState: 'ok' | 'unavailable' | 'wrong_chain' | 'no_wallet'
  /** Tokens, addresses and contracts that could not be checked. */
  unchecked: string[]
  notes: string[]
}

export interface TonMessageView {
  to: string | null
  /** Nanograms. */
  amount: string
  mode: number | null
  operation: string
  /** Untrusted text, chosen by whoever built the request. */
  comment?: string
}

/** The EVM check response, with `chain`, `sender`, `requestType`, `messages` and TON coverage added. Reasons always carry an explanation. */
export interface TonCheckResponse extends Omit<CheckResponse, 'reasons'> {
  chain: 'ton'
  /** The wallet that would sign. Null when the request and the caller do not name it. */
  sender: string | null
  requestType: TonRequestType
  /** v4r2, v5r1, ... Null when it is unknown. */
  walletVersion: string | null
  messages: TonMessageView[]
  reasons: ExplainedReason[]
  summary: string
  coverage: TonCoverage
}

/**
 * TON mainnet check. Reads the messages the wallet would send, looks at the wallet, confirms jetton wallets with their master
 * and simulates the request on an API verified as mainnet. No reputation source covers TON, so a request that involves anyone
 * else is always incomplete and never `safe`.
 */
export async function runTonCheck(env: AppEnv, input: ParsedTon, parent?: AbortSignal): Promise<TonCheckResponse> {
  return (await judgeTon(env, input, parent)).result
}

/** What a spending policy looks at besides the result and the request itself. */
export interface TonPolicyView {
  /** The jetton master behind each jetton wallet, only where the master confirmed it. Any other one is not known. */
  masters: [wallet: string, master: string][]
  /** Whoever gets something in a message that only the simulation shows. */
  parties: string[]
  /** The wallet does something, or hands rights to somebody, that the request does not name. */
  unread: boolean
  /** Whoever gets a message in the simulation, from anybody, and whoever such a message names. */
  named: string[]
  /** `ok`: the simulation shows all of what happens. `partial`: a part of it was not read. `none`: it did not run, or not all of it. */
  trace: 'ok' | 'partial' | 'none'
  /** Receivers that do nothing with a message: wallets with code Custos knows, and addresses without code. */
  passive: string[]
}

/** Findings that stand for a party nobody could name: a message the request hides, or code that decides who may move the funds. */
const UNNAMED: ReadonlySet<string> = new Set(['ton_hidden_message', 'ton_code_replacement', 'ton_unknown_wallet_code', 'ton_state_init_mismatch', 'ton_wallet_takeover'])

/** `isFinal` is false when a source was down, so the same check may say more in a moment. */
async function judgeTon(env: AppEnv, tx: ParsedTon, parent?: AbortSignal): Promise<{ result: TonCheckResponse; policyView: TonPolicyView; isFinal: boolean }> {
  const on = session(env, parent ?? AbortSignal.timeout(DEADLINE_MS))
  const { sender } = tx
  const sends = await resolveItems(on, tx)
  const readBody = bodyReader()
  const read = sends.map((send): ReadSend => ({ ...send, read: readBody(send.body) }))
  const named = [...new Set(read.flatMap((send) => [send.to, ...partiesOf(send.read)]).filter((item): item is string => item !== null && item !== sender))].slice(0, ACCOUNT_CAP - 1)
  const [states, labels, trace, jettons] = await Promise.all([
    sender === null && named.length === 0 ? null : readAccounts(on, [...(sender === null ? [] : [sender]), ...named]),
    named.length === 0 ? null : readLabels(on, named),
    simulate(on, tx, read),
    confirmJettons(on, sender, read),
  ])
  let wallet: Answer<TonAccount | null> | null = null
  if (sender !== null) {
    wallet = states!.kind === 'ok' ? { kind: 'ok', value: states!.value.get(sender) ?? null } : states!
    if (wallet.kind !== 'ok' || wallet.value === null) {
      const second = await readWalletFallback(on, sender)
      if (second.kind === 'ok') wallet = second
    }
  }
  const compared = trace?.kind === 'ok' && sender !== null ? compareSends(trace.value, sends, sender) : null
  const hidden = compared?.hidden ?? []
  for (const message of hidden) {
    const body = message.body ?? null
    read.push({
      to: message.to, value: message.value, bounce: true, mode: 0, body, init: null, extra: [], readable: true,
      hidden: true, read: message.body === undefined ? { kind: 'unknown', op: null, name: null } : readBody(body),
    })
  }
  const receivers = receiversOf(named, states, labels)
  const scams = new Set(labels?.kind === 'ok' ? [...labels.value].filter(([, label]) => label.scam).map(([address]) => address) : [])
  const forms = new Map(tx.forms)
  // An address nobody wrote is shown the way wallets show it: wallets and unused addresses as UQ..., contracts as EQ...
  for (const [address, receiver] of receivers) if (!forms.has(address)) forms.set(address, !receiver.isWallet && receiver.status === 'active')
  const names = new Labels(forms, sender)
  const signature = await checkSignature(tx, wallet)
  const analysis = analyze({ tx, sends: read, labels: names, wallet, receivers, scams, jettons, trace, signature, now: Math.floor(Date.now() / 1000) })

  // Compared in the form wallets show for people. The last characters of both forms of an address match or differ together.
  const lookalike = findLookalikes(tx.known, new Map([...analysis.parties].map(([address, role]) => [friendly(address, false), role])))
  const found: ExplainedReason[] = [
    ...lookalike.reasons.map((reason) => ({ ...reason, explanation: reason.explanation ?? reason.message })),
    ...analysis.reasons,
  ]
  const gaps = new Set<GapKind>(analysis.gaps.map((gap) => gap.kind))
  const unchecked = [...new Set(analysis.gaps.flatMap((gap) => (gap.subject ? [names.asset(gap.subject)] : [])))].slice(0, UNCHECKED_CAP)
  if (gaps.size > 0) {
    found.push({ code: 'token_data_unavailable', severity: 'info', message: coverageMessage(gaps), explanation: coverageExplanation(gaps, unchecked) })
  }
  const reasons = ordered(dedupe(found) as ExplainedReason[])
  const providers: Providers = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }
  // Missing data never reads as safe: an incomplete safe is a warn, as on every other chain.
  const { verdict, score, complete } = applyReputationCap(judge(reasons), providers, gaps.size > 0)
  const result: TonCheckResponse = {
    chain: 'ton',
    sender: sender === null ? null : names.full(sender),
    requestType: tx.type,
    walletVersion: analysis.walletCode?.name ?? null,
    verdict,
    score,
    complete,
    providers,
    reasons,
    messages: read.slice(0, MESSAGE_CAP).map((send) => messageView(send, names)),
    simulation: {
      mode: trace?.kind === 'ok' ? 'simulate' : 'call',
      success: analysis.success && trace?.kind === 'ok',
      revertReason: analysis.revertReason ?? (trace?.kind === 'ok' ? null : 'simulation unavailable'),
      assetChanges: analysis.assetChanges,
      approvals: analysis.approvals,
    },
    explanation: stateCompleteness(complete, templateExplanation(verdict, reasons)),
    summary: summarize(analysis.actions, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
    ...(lookalike.lookalikes.length > 0 ? { lookalikes: lookalike.lookalikes } : {}),
    coverage: {
      tokenReputation: gaps.has('token') ? 'missing' : 'not_needed',
      addressReputation: gaps.has('address') ? 'missing' : 'not_needed',
      simulation: trace === null ? 'not_possible' : trace.kind === 'ok' && trace.value.partial ? 'partial' : trace.kind,
      accountState: wallet === null ? 'no_wallet' : wallet.kind === 'ok' && wallet.value === null ? 'unavailable' : wallet.kind,
      unchecked,
      notes: [
        'GoPlus, Honeypot.is, ScamSniffer and the Custos registry do not cover TON. Marks from tonapi can raise a finding, but never count as a check.',
        ...(gaps.has('simulation') ? ['The request was not fully simulated on TON mainnet.'] : []),
      ],
    },
  }
  const down = (answer: Answer<unknown> | null) => answer !== null && answer.kind !== 'ok'
  const isFinal = !down(wallet) && !(wallet?.kind === 'ok' && wallet.value === null) && !down(states) && !down(labels) && !down(trace) && ![...jettons.values()].some((fact) => fact.kind === 'unverified')
  const policyView: TonPolicyView = {
    masters: [...jettons].flatMap(([address, fact]): [string, string][] => (fact.kind === 'verified' && fact.master !== null ? [[address, fact.master]] : [])),
    parties: read.filter((send) => send.hidden).flatMap((send) => [send.to, ...partiesOf(send.read)]).filter((item): item is string => item !== null),
    unread: analysis.reasons.some((item) => UNNAMED.has(item.code)),
    named: trace?.kind !== 'ok' ? [] : [...new Set(trace.value.transactions.flatMap((item) => item.out).filter((message) => !message.bounced)
      .flatMap((message) => [message.to, ...partiesOf(readBody(message.body ?? null))]).filter((item): item is string => item !== null))],
    trace: trace?.kind !== 'ok' ? 'none' : trace.value.partial ? 'partial' : compared !== null && compared.missing.length === 0 && ranThrough(trace.value, sender) ? 'ok' : 'none',
    // Only what TON Center says about the code counts here.
    passive: states?.kind !== 'ok' ? [] : named.filter((address) => { const account = states.value.get(address); return account !== undefined && (account.status !== 'active' || walletCode(account.codeHash) !== null) }),
  }
  return { result, policyView, isFinal }
}

/** What it takes at least to start code on the basechain, in nanograms: flat_gas_price in config parameter 21. */
const LEAST_GAS = 40_000n

/**
 * The wallet took the request, no contract refused a message, every message arrived, and all code ran that a message should start.
 * A contract can refuse on purpose while it is simulated. Left out is the note of a token to its new owner that comes with next to
 * no GRAM, usually 1 nanogram: it never starts any code, and most transfers to a contract have one.
 */
function ranThrough({ transactions }: Trace, sender: string | null): boolean {
  const read = bodyReader()
  const isOnlyTold = ({ in: message }: TraceTransaction) => message !== null && message.from !== sender && message.value < LEAST_GAS && read(message.body ?? null).kind === 'notice'
  return transactions.some((item) => item.in === null && item.ok === true) && transactions.every((item) => item.ok !== false && (!item.idle || isOnlyTold(item))) && isWhole(transactions)
}

/** Every message has its transaction. A log entry goes to nobody and has none. */
function isWhole(transactions: TraceTransaction[]): boolean {
  const left = new Map<string, number>()
  const count = (from: string | null, to: string, by: number) => left.set(`${from} ${to}`, (left.get(`${from} ${to}`) ?? 0) + by)
  for (const item of transactions) {
    if (item.in !== null) count(item.in.from, item.account, -1)
    for (const message of item.out) if (message.to !== null) count(item.account, message.to, 1)
  }
  return [...left.values()].every((missing) => missing <= 0)
}

/** A message between others that Custos cannot read: without a body, or a transfer whose fields do not fit. It can name anybody. */
function hasUnread({ transactions }: Trace, sender: string | null): boolean {
  const read = bodyReader()
  return transactions.filter((item) => item.account !== sender).flatMap((item) => item.out).some((message) => {
    if (message.bounced || message.to === null) return false
    if (message.body === undefined) return true
    const body = read(message.body)
    return body.kind === 'unknown' && (body.op === OP.jettonTransfer || body.op === OP.nftTransfer)
  })
}

function receiversOf(named: string[], states: Answer<Map<string, TonAccount>> | null, labels: Awaited<ReturnType<typeof readLabels>> | null): Map<string, Receiver> {
  const out = new Map<string, Receiver>()
  for (const address of named) {
    const account = states?.kind === 'ok' ? states.value.get(address) : undefined
    const label = labels?.kind === 'ok' ? labels.value.get(address) : undefined
    const status = account?.status ?? label?.status
    if (status) out.set(address, { status, isWallet: walletCode(account?.codeHash) !== null || label?.isWallet === true })
  }
  return out
}

/** Finds the jetton wallet of each TON Connect jetton item, which only names the jetton. */
async function resolveItems(on: Session, { sends, sender }: ParsedTon): Promise<TonSend[]> {
  const masters = [...new Set(sends.flatMap((send) => (send.to === null && send.master !== undefined ? [send.master] : [])))].slice(0, JETTON_CAP)
  if (sender === null || masters.length === 0) return sends
  const found = new Map<string, string>()
  await Promise.all(masters.map(async (master) => {
    const answer = await readJettonWalletAddress(on, master, sender)
    if (answer.kind === 'ok' && answer.value !== null) found.set(master, answer.value)
  }))
  return sends.map((send) => (send.master !== undefined && found.has(send.master) ? { ...send, to: found.get(send.master)! } : send))
}

/**
 * Confirms each contract that gets a jetton transfer or burn with its jetton master. A contract that claims to be a jetton
 * wallet is only believed when the master names it for this owner.
 */
async function confirmJettons(on: Session, sender: string | null, sends: ReadSend[]): Promise<Map<string, JettonFact>> {
  const jettons = new Map<string, JettonFact>()
  if (sender === null) return jettons
  const wallets = [...new Set(sends.flatMap((send) => (send.to !== null && (send.read.kind === 'jetton_transfer' || send.read.kind === 'jetton_burn') ? [send.to] : [])))].slice(0, JETTON_CAP)
  let labelled = 0
  await Promise.all(wallets.map(async (wallet) => {
    const claim = await readJettonWallet(on, wallet)
    const data = claim.kind === 'ok' ? claim.value : null
    const master = data?.master ?? null
    const fact: JettonFact = { kind: 'unverified', master, balance: data?.balance ?? null, label: null }
    if (data && master !== null) {
      const answer = await readJettonWalletAddress(on, master, sender)
      const named = answer.kind === 'ok' ? answer.value : null
      if (named === wallet && data.owner === sender) fact.kind = 'verified'
      else if (named !== null && named !== wallet) fact.kind = data.owner === sender ? 'fake' : 'foreign'
    }
    if (fact.kind === 'verified' && !tonToken(master!) && labelled++ < LABEL_CAP) {
      const label = await readJettonLabel(on, master!)
      if (label.kind === 'ok') fact.label = label.value
    }
    jettons.set(wallet, fact)
  }))
  return jettons
}

/** Null when there is nothing Custos can hand to a simulation. */
async function simulate(on: Session, tx: ParsedTon, sends: ReadSend[]): Promise<Answer<Trace> | null> {
  const input = emulateInput(tx, sends)
  const trace = input && (await emulate(on, input))
  return trace?.kind === 'ok' && hasUnread(trace.value, tx.sender) ? { ...trace, value: { ...trace.value, partial: true } } : trace
}

function emulateInput(tx: ParsedTon, sends: ReadSend[]): EmulateInput | null {
  // A valid signature never leaves Custos: whoever has it can send the request before the user has seen the verdict. The one of
  // the message itself is zeros already. One in a message inside it stays part of what is compared, so nothing is simulated.
  if (sends.some((send) => send.read.kind === 'wallet_request' && carriesSignature(send.body))) return null
  if (tx.boc !== null) return { kind: 'boc', boc: tx.boc }
  // The API builds the wallet request itself, always with mode 3, so anything else would simulate another request.
  if (tx.sender === null || tx.controls.length > 0 || sends.length === 0 || sends.length > EMULATE_MESSAGES) return null
  if (sends.some((send) => !send.readable || send.to === null || send.extra.length > 0 || (send.mode !== null && send.mode !== 3) || (send.init !== null && !send.initCell))) return null
  return {
    kind: 'connect', from: tx.sender, validUntil: tx.validUntil,
    messages: sends.map((send) => ({
      address: friendly(send.to!, send.bounce), amount: send.value.toString(),
      ...(send.body ? { payload: toBase64(toBoc(send.body)) } : {}), ...(send.initCell ? { stateInit: toBase64(toBoc(send.initCell)) } : {}),
    })),
  }
}

/** Checks a signature with the public key in the wallet. An unsigned request, or a key Custos cannot read, is no finding. */
async function checkSignature(tx: ParsedTon, wallet: Answer<TonAccount | null> | null): Promise<'valid' | 'invalid' | 'unchecked'> {
  const { request, sender } = tx
  if (!request?.signed || request.signature === null || sender === null) return 'unchecked'
  const account = wallet?.kind === 'ok' ? wallet.value : null
  const [codeHash, data] = account?.status === 'active' ? [account.codeHash, account.data] : [tx.deploy?.code?.id, tx.deploy?.data ?? null]
  const code = walletCode(codeHash)
  const state = code?.layout === request.layout ? readWalletState(code.layout, data, workchainOf(sender)) : null
  if (!state) return 'unchecked'
  try {
    const key = await crypto.subtle.importKey('raw', state.publicKey as BufferSource, { name: 'Ed25519' }, false, ['verify'])
    return (await crypto.subtle.verify({ name: 'Ed25519' }, key, request.signature as BufferSource, request.signedHash as BufferSource)) ? 'valid' : 'invalid'
  } catch {
    return 'unchecked'
  }
}

const OPERATION: Partial<Record<ReadSend['read']['kind'], string>> = {
  empty: 'transfer', comment: 'transfer with comment', encrypted: 'transfer with encrypted comment', jetton_transfer: 'jetton transfer',
  jetton_burn: 'jetton burn', nft_transfer: 'NFT transfer', highload_batch: 'highload batch',
}

function messageView(send: ReadSend, names: Labels): TonMessageView {
  const body = send.read
  const forward = body.kind === 'jetton_transfer' || body.kind === 'nft_transfer' ? body.forward : body
  const text = forward.kind === 'comment' ? clip(forward.text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, ' ').trim(), COMMENT_CAP) : ''
  return {
    to: send.to === null ? null : names.full(send.to),
    amount: send.value.toString(),
    mode: send.mode,
    operation: !send.readable ? 'unreadable' : OPERATION[body.kind] ?? (body.kind === 'unknown' ? (body.op === null ? 'unknown' : `unknown 0x${body.op.toString(16).padStart(8, '0')}`) : 'name' in body && body.name ? body.name : 'unknown'),
    ...(text ? { comment: text } : {}),
  }
}

const RANK = { danger: 0, warn: 1, info: 2 }

/** Worst first, and with the text cut, so that many findings cannot bury the one that matters. */
function ordered(reasons: ExplainedReason[]): ExplainedReason[] {
  return [...reasons]
    .sort((a, b) => RANK[a.severity] - RANK[b.severity])
    .map((reason) => ({ ...reason, message: clip(reason.message, TEXT_CAP), explanation: clip(reason.explanation, TEXT_CAP) }))
}

export interface CachedTonCheck {
  result: TonCheckResponse
  /** Kept next to the result in the cache, and never sent to the caller. */
  policyView?: TonPolicyView
  hit: boolean
}

/** runTonCheck behind the same 60s request-hash cache as EVM checks. A check with a source that was down is not cached. */
export async function cachedTonCheck(env: AppEnv, input: ParsedTon): Promise<CachedTonCheck> {
  const key = `check:ton:${await tonRequestHash(input)}`
  const cached = await cacheGet(env.CACHE, key)
  if (cached !== null) {
    try {
      const { policyView, ...result } = JSON.parse(cached) as TonCheckResponse & { policyView?: TonPolicyView }
      return { result, hit: true, ...(policyView ? { policyView } : {}) }
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const { result, policyView, isFinal } = await judgeTon(env, input)
  if (isFinal) await cachePut(env.CACHE, key, JSON.stringify({ ...result, policyView }), CHECK_TTL)
  return { result, policyView, hit: false }
}

/** Covers everything the rules read: the whole input, the wallet, how addresses were written, and the known addresses. */
export async function tonRequestHash({ type, source, sender, forms, known }: ParsedTon): Promise<string> {
  const canonical = JSON.stringify(['ton', type, source, sender, [...forms], knownKey(known)])
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** One log line per uncached check. No transaction, no addresses, no comment. */
export function logTonCheck(route: 'check' | 'mcp', plan: string, result: TonCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chain: 'ton',
    requestType: result.requestType,
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    mode: result.simulation.mode,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
