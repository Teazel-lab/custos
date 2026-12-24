import { providerReason } from '../messages'
import type { Role } from '../lookalike'
import type { Approval, AssetChange, Reason, Severity } from '../types'
import { workchainOf, ZERO_ADDRESS } from './address'
import { OP, type TonBody } from './body'
import type { Cell } from './cell'
import type { ParsedTon, TonSend } from './parse'
import { gram, type Labels } from './plain'
import type { Answer, JettonLabel, TonAccount, Trace, TraceMessage, TraceTransaction } from './rpc'
import { GRAM, tonToken } from './tokens'
import { readWalletState, walletCode, type Layout, type WalletCode, type WalletState } from './wallet'

/** Same thresholds as on the other non EVM chains: this share of a balance leaving is a drain, or a large outflow. */
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
const ONE = 1_000_000_000n
/** Below half a GRAM a balance is too small to be drained: a token transfer alone attaches 0.05 or more for fees. */
const GRAM_DUST = ONE / 2n
/** What a token message needs for fees is far below this. */
const LARGE_ATTACHED = ONE / 2n
/** More than any normal request costs. */
const LARGE_FEE = ONE / 10n
/** This many different assets going to a few places is a sweep. Older wallets send 4 messages at most. */
const SWEEP_AT = 4
const MANY_RECIPIENTS = 5
const TEXT_CAP = 20
const DAY = 86_400
/** Bits a send mode may have: 1 fees apart, 2 ignore errors, 16 bounce on error, 32 destroy, 64 incoming value, 128 whole balance. */
const MODE_BITS = 1 | 2 | 16 | 32 | 64 | 128
/** Text that promises money, on a message that only takes it. */
const PROMISE = /\b(?:receiv\w*|claim\w*|reward\w*|airdrop\w*|bonus\w*|refund\w*|cashback|compensation|migrat\w*|verif\w*|whitelist\w*|you won|congratulations)\b|^\s*\+\s?\d/i

export type GapKind = 'sender' | 'request' | 'mode' | 'state' | 'simulation' | 'call' | 'token' | 'address' | 'balance'
export type ExplainedReason = Reason & { explanation: string }

export interface ReadSend extends TonSend {
  read: TonBody
  /** Seen in the simulation only. */
  hidden?: boolean
}

/** What a contract that takes a jetton transfer turned out to be. */
export interface JettonFact {
  /**
   * verified: the jetton master names it as the wallet's own. fake: it claims a master that names another one.
   * foreign: it says itself that somebody else owns it. unverified: anything else.
   */
  kind: 'verified' | 'fake' | 'foreign' | 'unverified'
  master: string | null
  balance: bigint | null
  label: JettonLabel | null
}

export interface Receiver {
  status: TonAccount['status']
  isWallet: boolean
}

export interface AnalyzeInput {
  tx: ParsedTon
  sends: ReadSend[]
  labels: Labels
  /** Null when no wallet is known. */
  wallet: Answer<TonAccount | null> | null
  receivers: ReadonlyMap<string, Receiver>
  /** Addresses tonapi marks as a scam. */
  scams: ReadonlySet<string>
  /** By jetton wallet. */
  jettons: ReadonlyMap<string, JettonFact>
  /** Null when Custos could not build a simulation for this input. */
  trace: Answer<Trace> | null
  signature: 'valid' | 'invalid' | 'unchecked'
  /** Unix seconds. */
  now: number
}

export interface Movement {
  asset: string
  from: string | null
  to: string | null
  amount: bigint
  nft?: boolean
}

export interface Analysis {
  reasons: ExplainedReason[]
  approvals: Approval[]
  assetChanges: AssetChange[]
  gaps: { kind: GapKind; subject?: string }[]
  actions: string[]
  /** Who receives funds, rights or a message, by raw address. */
  parties: Map<string, Role>
  /** Jetton masters and contracts of tokens. */
  tokens: Set<string>
  success: boolean
  revertReason: string | null
  walletCode: WalletCode | null
}

function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Every rule over one request. Pure: no network. */
export function analyze(input: AnalyzeInput): Analysis {
  const out: Analysis = {
    reasons: [], approvals: [], assetChanges: [], gaps: [], actions: [], parties: new Map(), tokens: new Set(),
    success: true, revertReason: null, walletCode: null,
  }
  requestRules(input, out)
  const account = input.wallet?.kind === 'ok' ? input.wallet.value : null
  const state = walletRules(input, account, out)
  controlRules(input, state, out)
  const moves: Movement[] = []
  let listed = 0
  for (const send of input.sends) sendRules(input, send, moves, out, () => ++listed <= TEXT_CAP)
  const back = traceRules(input, account, out)
  flowRules(input, account, moves, back.lost, out)
  spreadRules(input, moves, out)
  partyRules(input, out)
  for (const { asset, from, to, amount } of [...moves, ...back.moves].slice(0, TEXT_CAP)) {
    out.assetChanges.push({ asset: input.labels.asset(asset), from: from === null ? '' : input.labels.full(from), to: to === null ? '' : input.labels.full(to), amount: amount.toString() })
  }
  for (const token of out.tokens) if (!tonToken(token)) out.gaps.push({ kind: 'token', subject: token.replace(/^unknown:/, '') })
  return out
}

function fails(out: Analysis, revert: string, code: string, message: string, explanation: string): void {
  out.success = false
  out.revertReason ??= revert
  out.reasons.push(reason(code, 'warn', message, explanation))
}

function party(input: AnalyzeInput, out: Analysis, address: string | null, role: Role): void {
  if (address !== null && address !== input.tx.sender && !out.parties.has(address)) out.parties.set(address, role)
}

function requestRules({ tx, now, signature, labels }: AnalyzeInput, out: Analysis): void {
  if (tx.sender === null) out.gaps.push({ kind: 'sender' })
  if (tx.unknownFields.length > 0) {
    out.gaps.push({ kind: 'request' })
    out.reasons.push(reason('ton_unknown_field', 'warn', `The request has fields Custos does not know: ${tx.unknownFields.slice(0, 5).join(', ')}.`,
      'This request has fields Custos does not know. A wallet could read something in them that is not described here.'))
  }
  if (tx.unknownRequest) {
    out.gaps.push({ kind: 'request' })
    out.actions.push('runs a wallet request that Custos cannot read')
    out.reasons.push(reason('ton_unknown_request', 'warn', 'The body of the external message is not the request of a wallet Custos knows.',
      'Custos cannot read this wallet request, and does not simulate it, because it could hold a valid signature. Only sign it if you know exactly what it does.'))
  }
  if (signature === 'invalid') {
    out.reasons.push(reason('ton_signature_mismatch', 'danger', 'The signature in the message does not belong to its content.',
      'This message is signed, but the signature is for something else than what is in it. Somebody changed it, or it was signed with another key. Do not use it.'))
  }
  if (tx.type === 'sign_message') {
    out.reasons.push(reason('ton_offline_signature', 'info', 'The signed message can be sent later, by anyone who has it, until it expires.',
      'This signs a message without sending it. Whoever gets it can send it later, until it expires, and the transfers in it then happen.'))
  }
  const until = tx.validUntil
  if (until !== null && until <= now) {
    fails(out, 'request expired', 'ton_expired', 'The request has expired, so the wallet would refuse it.', 'This request has expired. Build it again and check the new one.')
  } else if (until !== null && until > now + DAY && tx.deploy === null) {
    out.reasons.push(reason('ton_long_validity', 'warn', `The request stays valid for more than a day (until ${new Date(Math.min(until, 0xffffffff) * 1000).toISOString()}).`,
      'Once signed, this can be sent at any time for more than a day. A normal request is valid for a few minutes. Somebody could keep it and use it when your balance is higher.'))
  }
  if (tx.deploy !== null && tx.sender !== null) deployRules(tx, labels, out)
}

/** Code and data that come with an external message, for the wallet itself. */
function deployRules({ deploy, sender }: ParsedTon, labels: Labels, out: Analysis): void {
  const init = deploy!
  if (init.id !== sender!.split(':')[1]) {
    out.reasons.push(reason('ton_state_init_mismatch', 'danger', `The code and data in the message do not belong to ${labels.full(sender!)}.`,
      'This message brings contract code that does not belong to your wallet address. That is not how a wallet is set up. Do not sign it.'))
    return
  }
  const code = walletCode(init.code?.id)
  const state = code && readWalletState(code.layout, init.data, workchainOf(sender!))
  out.actions.push('puts the wallet contract on TON')
  if (!code || !state || init.unusual) {
    out.gaps.push({ kind: 'call' })
    out.reasons.push(reason('ton_unknown_wallet_code', 'warn', 'The message puts a contract at the sender address that is not a wallet Custos knows.',
      'This puts code at your address that Custos does not know. Whoever wrote it decides who can move your funds. Only sign it if you trust the wallet app.'))
    return
  }
  out.reasons.push(reason('ton_wallet_deploy', 'info', `The message puts a wallet ${code.name} at ${labels.full(sender!)}.`, `This is the first use of this address: it puts a normal wallet contract (${code.name}) there.`))
  if (state.helpers.length > 0 || !state.signatureAllowed) {
    for (const helper of state.helpers) out.parties.set(helper, 'spender')
    out.reasons.push(reason('ton_wallet_takeover', 'danger', `The new wallet starts with ${state.helpers.length > 0 ? `${state.helpers.length} plugin${state.helpers.length === 1 ? '' : 's'} or extension${state.helpers.length === 1 ? '' : 's'}` : 'its own key turned off'}.`,
      'This sets up a wallet that somebody else can move funds from, from the first second. A normal new wallet has no plugins or extensions. Do not sign it.'))
  }
}

const OLD_LAYOUTS: ReadonlySet<Layout> = new Set(['v1', 'v2', 'v3', 'v4'])

function walletRules({ tx, wallet, labels }: AnalyzeInput, account: TonAccount | null, out: Analysis): WalletState | null {
  if (wallet === null || tx.sender === null) return null
  const name = labels.full(tx.sender)
  if (account === null) {
    out.gaps.push({ kind: 'state', subject: tx.sender })
    if (wallet.kind === 'wrong_chain') {
      out.reasons.push(reason('ton_rpc_wrong_chain', 'info', 'The TON API did not report TON mainnet, so its answers were not used.', 'The TON API Custos reached is not on TON mainnet, so it was not trusted.'))
    } else out.reasons.push({ ...providerReason('TON API'), explanation: 'No TON API answered for the wallet, so Custos could not read it.' })
    return null
  }
  if (account.status === 'frozen') {
    fails(out, 'wallet frozen', 'ton_wallet_frozen', `The account ${name} is frozen, so it cannot send anything.`, 'Your wallet is frozen on TON because it could not pay for its storage, so this would fail.')
    return null
  }
  if (account.status !== 'active') {
    if (tx.type === 'external_message' && tx.deploy === null) {
      fails(out, 'wallet not deployed', 'ton_wallet_not_active', `The account ${name} has no contract yet, and the message does not bring one.`, 'Your wallet contract is not on TON yet and this message does not bring it, so this would fail.')
    } else if (tx.deploy === null) {
      out.reasons.push(reason('ton_wallet_not_active', 'info', `The account ${name} has no contract yet. The wallet app puts it there with the first request.`, 'This wallet was never used to send. The wallet app adds the wallet contract to the first request by itself.'))
    }
    return null
  }
  const code = walletCode(account.codeHash)
  out.walletCode = code
  const state = code && readWalletState(code.layout, account.data, workchainOf(tx.sender))
  if (!code || !state) {
    out.gaps.push({ kind: 'state', subject: tx.sender })
    out.reasons.push(reason('ton_unknown_wallet_code', 'warn', `The contract at ${name} is not a wallet Custos knows, so it may treat the request in its own way.`,
      'Your wallet runs a contract Custos does not know. It could do more with this request than is described here.'))
    return null
  }
  const request = tx.request
  if (tx.unknownRequest || (request && request.layout !== code.layout)) {
    // Older wallets do not check for leftover data, and read the bytes of another layout with other send modes.
    out.gaps.push({ kind: 'request' })
    out.success = false
    out.revertReason ??= 'wrong wallet version'
    out.reasons.push(reason('ton_wallet_mismatch', 'danger', `The request is not written the way a wallet ${code.name} takes it, and that is the wallet at ${name}.`,
      `Your wallet is a ${code.name}, and this request is not one that a wallet app makes for it. Your wallet could read it as something else than what is shown here. Do not use it.`))
  } else if (request) {
    if (request.walletId !== null && state.walletId !== null && request.walletId !== state.walletId) {
      fails(out, 'wrong wallet id', 'ton_wallet_id', `The request has the wallet id ${request.walletId}, and the wallet has ${state.walletId}.`, 'This request is for another wallet of the same key, or for another network, so it would fail here.')
    }
    if (request.seqno !== null && state.seqno !== null && request.seqno !== state.seqno) {
      const later = request.seqno > state.seqno
      fails(out, 'wrong seqno', 'ton_seqno', `The request has the number ${request.seqno}, and the wallet expects ${state.seqno}.`,
        later ? 'This request is numbered ahead of your wallet, so it fails now but can work after your next transactions. Do not leave it signed somewhere.'
          : 'This request has a number your wallet already used, so it would fail. Build it again and check the new one.')
    }
  }
  if (tx.request === null && OLD_LAYOUTS.has(code.layout) && tx.sends.length > 4) {
    fails(out, 'too many messages', 'ton_too_many_messages', `The request has ${tx.sends.length} messages, and a wallet ${code.name} sends at most 4.`, `Your wallet (${code.name}) can send 4 messages at once, and this has ${tx.sends.length}, so it would fail.`)
  }
  if (code.layout === 'v5' && tx.type === 'external_message' && tx.request?.sends.some((send) => (send.mode & 2) === 0)) {
    fails(out, 'send mode refused', 'ton_send_mode', 'A v5 wallet refuses an external request with a send mode that does not ignore errors.', 'Your wallet refuses the send mode of a message in this request, so it would fail.')
  }
  if (!state.signatureAllowed && state.helpers.length > 0) {
    fails(out, 'signature turned off', 'ton_signature_off', `The wallet ${name} does not take signed requests. Only its extensions can use it.`, 'Your own key is turned off on this wallet and only its extensions can move funds. If you did not set that up, somebody else controls it.')
  }
  if (state.helpers.length > 0) {
    const names = state.helpers.slice(0, 3).map((helper) => labels.full(helper)).join(', ')
    const what = code.layout === 'v4' ? 'plugin' : 'extension'
    out.reasons.push(reason('ton_shared_control', 'info', `The wallet ${name} already has ${state.helpers.length} ${what}${state.helpers.length === 1 ? '' : 's'}: ${names}${state.helpers.length > 3 ? ', and more' : ''}.`,
      `Your wallet already lets ${state.helpers.length === 1 ? `one ${what}` : `${state.helpers.length} ${what}s`} take funds from it. If you did not set that up, remove ${state.helpers.length === 1 ? 'it' : 'them'}.`))
  }
  return state
}

/** Changes to the wallet itself. TON has no token allowances, so this is where lasting rights are given. */
function controlRules({ tx, labels }: AnalyzeInput, state: WalletState | null, out: Analysis): void {
  const owner = tx.sender === null ? '' : labels.full(tx.sender)
  for (const control of tx.controls) {
    if (control.kind === 'plugin_install' || control.kind === 'extension_add') {
      const plugin = control.kind === 'plugin_install'
      const who = labels.short(control.address)
      out.parties.set(control.address, 'spender')
      out.approvals.push({ token: GRAM, owner, spender: labels.full(control.address), amount: null, operator: true, unlimited: true })
      out.actions.push(plugin ? `lets the plugin ${who} take GRAM from the wallet` : `gives the extension ${who} full control of the wallet`)
      out.reasons.push(plugin
        ? reason('ton_plugin_install', 'danger', `The request installs the plugin ${labels.full(control.address)} on the wallet.`,
            `This lets the contract ${who} take GRAM out of your wallet at any time, up to all of it, without asking again. Subscriptions work this way, and so do thieves. Do not sign it unless you know exactly what this contract does.`)
        : reason('ton_wallet_takeover', 'danger', `The request adds the extension ${labels.full(control.address)} to the wallet.`,
            `This gives ${who} full control of your wallet: it can send all of your GRAM, jettons and NFTs at any time, without your signature. No airdrop, claim or check needs this. Do not sign it.`))
    } else if (control.kind === 'plugin_remove' || control.kind === 'extension_remove') {
      const what = control.kind === 'plugin_remove' ? 'plugin' : 'extension'
      out.actions.push(`removes the ${what} ${labels.short(control.address)}`)
      out.reasons.push(reason('ton_plugin_remove', 'info', `The request removes the ${what} ${labels.full(control.address)} from the wallet.`, `This takes away the rights of the ${what} ${labels.short(control.address)} on your wallet.`))
      if (state && !state.helpers.includes(control.address)) {
        fails(out, 'nothing to remove', 'ton_plugin_unknown', `The ${what} ${labels.full(control.address)} is not on the wallet.`, `Your wallet does not have this ${what}, so there is nothing to remove and this may fail.`)
      }
    } else if (control.kind === 'signature') {
      out.actions.push(control.allowed ? 'turns the own key on again' : 'turns the own key off')
      out.reasons.push(control.allowed
        ? reason('ton_signature_on', 'info', 'The request lets the wallet take requests signed with its own key.', 'This lets your own key use the wallet again.')
        : reason('ton_wallet_takeover', 'danger', 'The request turns off the own key of the wallet and leaves it to its extensions.',
            'This turns off your own key. After that only the extensions of the wallet can move your funds, and you cannot undo it yourself. Do not sign it.'))
    } else if (control.kind === 'set_code') {
      out.actions.push('replaces the code of the wallet')
      out.reasons.push(reason('ton_code_replacement', 'danger', `The request replaces the code of the wallet with other code (hash ${control.codeHash}).`,
        'This replaces the contract that guards your wallet. Whoever wrote the new code decides who can move your funds. Do not sign it.'))
    } else {
      out.gaps.push({ kind: 'request' })
      out.actions.push(control.kind === 'reserve' ? 'sets GRAM aside in the wallet' : 'changes the code libraries of the wallet')
      out.reasons.push(reason('ton_unusual_action', 'warn', `The request has an action that wallets do not normally use (${control.kind === 'reserve' ? 'reserve currency' : 'change library'}).`,
        'This makes your wallet do something a normal transfer never needs. Only sign it if you know exactly why.'))
    }
  }
}

/** The asset of a jetton message: the master when it is verified, or a name that says it is not. */
function jettonAsset(fact: JettonFact | undefined, wallet: string): string {
  return fact?.kind === 'verified' && fact.master !== null ? fact.master : `unknown:${wallet}`
}

function sendRules(input: AnalyzeInput, send: ReadSend, moves: Movement[], out: Analysis, listed: () => boolean): void {
  const { tx, labels, receivers } = input
  const { sender } = tx
  if (!send.readable) {
    out.gaps.push({ kind: 'request' })
    out.actions.push('sends a message that Custos cannot read')
    out.reasons.push(reason('ton_unreadable_message', 'warn', 'A message in the request is in a form Custos does not read.', 'One of the messages in this request cannot be read, so Custos does not know where it goes or what it does.'))
    return
  }
  modeRules(input, send, out)
  const own = send.to !== null && send.to === sender
  if (send.to === null) {
    if (send.master !== undefined) {
      // A jetton item: the jetton wallet could not be resolved, so the transfer is judged with what the item says.
      out.gaps.push({ kind: 'token', subject: send.master }, { kind: 'balance', subject: send.master })
      if (send.read.kind === 'jetton_transfer') jettonRules(input, send, { kind: 'verified', master: send.master, balance: null, label: null }, moves, out, listed)
      return
    }
    fails(out, 'no receiver', 'ton_no_receiver', 'A message has no receiver.', 'One of the messages goes to no address, so it would fail.')
    return
  }
  if (send.hidden) {
    out.reasons.push(reason('ton_hidden_message', 'warn', `The simulation shows a message to ${labels.full(send.to)} that the request does not show.`,
      `When this runs, your wallet also sends a message to ${labels.short(send.to)}. The request itself does not show that.`))
  }
  if (!own && send.value > 0n) moves.push({ asset: GRAM, from: sender, to: send.to, amount: send.value })
  for (const [id, amount] of send.extra) {
    out.gaps.push({ kind: 'token', subject: `extra:${id}` })
    if (own || amount === 0n) continue
    moves.push({ asset: `extra:${id}`, from: sender, to: send.to, amount })
    out.actions.push(`sends ${labels.amount(`extra:${id}`, amount)} to ${labels.party(send.to)}`)
  }
  initRules(input, send, out)
  const workchain = workchainOf(send.to)
  if (workchain !== 0 && !own) {
    out.reasons.push(workchain === -1
      ? reason('ton_masterchain', 'info', `${labels.full(send.to)} is on the masterchain, where fees are higher.`, 'This address is on the masterchain of TON, where fees are higher. Normal wallets and apps are not there.')
      : reason('ton_unknown_workchain', 'warn', `${labels.full(send.to)} is on workchain ${workchain}, which TON mainnet does not have.`, 'This address is on a part of TON that does not exist, so what you send there may be lost.'))
  }
  const receiver = receivers.get(send.to)
  const token = send.read.kind === 'jetton_transfer' || send.read.kind === 'jetton_burn' || send.read.kind === 'nft_transfer'
  if (!own && !token) {
    if (!receiver) out.gaps.push({ kind: 'state', subject: send.to })
    else if (receiver.status !== 'active' && send.init === null && send.to !== ZERO_ADDRESS) inactiveRules(send, labels, out)
  }
  const what = gram(send.value)
  const who = labels.party(send.to)
  const plain = (extra = '') => {
    if (own) {
      out.actions.push(`sends ${what} to your own wallet${extra}`)
      return
    }
    party(input, out, send.to, receiver?.isWallet === false && receiver.status === 'active' ? 'contract' : 'recipient')
    if (send.to === ZERO_ADDRESS && send.value > 0n) {
      out.reasons.push(reason('ton_burn', 'warn', `${send.value} nanograms go to the zero address and are gone.`, `This destroys ${what}. Nobody can get it back.`))
    }
    // With mode 128 the amount says nothing, and the whole balance is named instead.
    if ((send.mode !== null && (send.mode & 128) !== 0) || !listed()) return
    out.actions.push(`sends ${what} to ${who}${extra}`)
    out.reasons.push(reason('ton_transfer', 'info', `${send.value} nanograms leave the wallet toward ${labels.full(send.to!)}.`, `This sends ${what} to ${who}. TON transfers cannot be undone, so compare every character of the address.`))
  }
  const body = send.read
  switch (body.kind) {
    case 'empty':
      plain()
      return
    case 'comment':
      plain(' with a comment')
      commentRules(body.text, send.value > 0n && !own, out)
      return
    case 'encrypted':
      plain(' with an encrypted comment')
      out.reasons.push(reason('ton_encrypted_comment', 'warn', 'The message has an encrypted comment, which only the receiver can read.', 'This sends a comment you cannot read. If you did not write it in your own wallet, ask what is in it before you sign.'))
      return
    case 'jetton_transfer':
    case 'jetton_burn':
      jettonRules(input, send, input.jettons.get(send.to), moves, out, listed)
      return
    case 'nft_transfer':
      nftRules(input, send, body, moves, out, listed)
      return
    default:
      if (own) ownMessageRules(input, body, out)
      else contractRules(input, send, body, out)
  }
}

function modeRules({ labels }: AnalyzeInput, { mode, to }: ReadSend, out: Analysis): void {
  if (mode === null) {
    out.gaps.push({ kind: 'mode' })
    return
  }
  if ((mode & ~MODE_BITS) !== 0 || (mode & 192) === 192) {
    fails(out, 'send mode refused', 'ton_send_mode', `TON does not have the send mode ${mode}.`, 'One of the messages has a send mode TON does not have, so it would fail.')
    return
  }
  if ((mode & 32) === 0) return
  out.actions.push('deletes the wallet contract')
  out.reasons.push((mode & 128) !== 0
    ? reason('ton_wallet_destroy', 'danger', `Send mode ${mode} sends the whole balance to ${to === null ? 'nobody' : labels.full(to)} and deletes the wallet contract.`,
        'This sends out everything and deletes your wallet contract, with the record of requests already used. Old signed requests can then work again. A normal transfer never needs this.')
    : reason('ton_wallet_destroy', 'warn', `Send mode ${mode} deletes the wallet contract if nothing is left in it.`,
        'This deletes your wallet contract if the balance reaches zero. A normal transfer never needs this.'))
}

function commentRules(text: string, pays: boolean, out: Analysis): void {
  if (!pays || !PROMISE.test(text)) return
  // The text is not repeated: whoever built the request chose it.
  out.reasons.push(reason('ton_misleading_comment', 'warn', 'The comment talks about receiving, claiming or verifying something, but the message only sends GRAM away.',
    'The comment on this payment promises you something, but the payment only takes GRAM from you. Scammers write such comments so that a payment looks like a reward.'))
}

function inactiveRules(send: ReadSend, labels: Labels, out: Analysis): void {
  const who = labels.full(send.to!)
  if (send.bounce) {
    out.reasons.push(reason('ton_receiver_not_active', 'warn', `${who} has no contract yet, and the message is bounceable, so it would come back.`,
      `The address ${labels.short(send.to!)} was never used to send. This message would come back to you, minus fees. If the address is right, use its non bounceable form (UQ...).`))
  } else {
    out.reasons.push(reason('ton_receiver_not_active', 'info', `${who} has no contract yet: it was never used to send.`, `The address ${labels.short(send.to!)} was never used to send. That is normal for a new wallet, but also for a mistyped or made up address.`))
  }
}

/** Code and data on an outgoing message put a contract at the receiver. */
function initRules({ labels, receivers, tx }: AnalyzeInput, send: ReadSend, out: Analysis): void {
  if (send.init === null || send.to === null) return
  const who = labels.full(send.to)
  if (send.init.id !== send.to.split(':')[1]) {
    out.reasons.push(reason('ton_state_init_mismatch', 'danger', `A message brings contract code to ${who} that does not belong to that address.`,
      `This message brings contract code to ${labels.short(send.to)}, but the code belongs to another address. A real app never does that. Do not sign it.`))
    return
  }
  // A plugin that is installed with its code has a finding of its own. One that is removed does not.
  if (tx.controls.some((control) => (control.kind === 'plugin_install' || control.kind === 'extension_add') && control.address === send.to)) return
  if (receivers.get(send.to)?.status === 'active') return
  const code = walletCode(send.init.code?.id)
  out.actions.push(code ? `puts a wallet at ${labels.short(send.to)}` : `deploys a contract at ${labels.short(send.to)}`)
  if (code && !send.init.unusual) {
    out.reasons.push(reason('ton_contract_deploy', 'info', `The message puts a wallet ${code.name} at ${who}.`, `This also sets up the wallet at ${labels.short(send.to)}, which is a normal wallet contract (${code.name}).`))
    return
  }
  out.gaps.push({ kind: 'call', subject: send.to })
  out.reasons.push(reason('ton_contract_deploy', 'warn', `The message deploys a contract at ${who}. Custos does not read its code.`,
    `This puts a new contract at ${labels.short(send.to)} and pays it. Custos does not read its code, so only sign it if you trust the app that built it.`))
}

function ownMessageRules(input: AnalyzeInput, body: TonBody, out: Analysis): void {
  // What these make the wallet do was already added to the request.
  if (body.kind === 'highload_batch' || body.kind === 'wallet_request') {
    out.actions.push('sends a further request to the own wallet')
    return
  }
  out.actions.push('sends a message to your own wallet')
  if (walletCode(input.wallet?.kind === 'ok' ? input.wallet.value?.codeHash : null)) return
  out.gaps.push({ kind: 'call' })
}

/** Everything between a wallet and an app that is not a token transfer. */
function contractRules(input: AnalyzeInput, send: ReadSend, body: TonBody, out: Analysis): void {
  const { labels, tx, receivers } = input
  const to = send.to!
  const who = labels.short(to)
  const paid = send.value > 0n ? ` with ${gram(send.value)}` : ''
  party(input, out, to, 'contract')
  out.gaps.push({ kind: 'call', subject: to })
  switch (body.kind) {
    case 'ownership':
      out.actions.push(`hands over control of the contract ${who}`)
      if (body.to === tx.sender && body.to !== null) {
        out.reasons.push(reason('ton_admin_call', 'warn', `The message sets the wallet itself as the owner of ${labels.full(to)}.`, `This makes your own wallet the owner of the contract ${who}.`))
        return
      }
      if (body.to !== null) out.parties.set(body.to, 'spender')
      out.reasons.push(reason('ownership_transfer', 'danger', `The message gives control of the contract ${labels.full(to)} to ${body.to === null ? 'nobody' : labels.full(body.to)} (${body.name}).`,
        body.to === null ? `This gives up control of the contract ${who}, and nobody can take it back.` : `This hands the contract ${who} over to ${labels.short(body.to)}, who can then use every power you have over it. Do not sign it unless you mean to give it away.`))
      return
    case 'admin':
      out.actions.push(`does admin work on the contract ${who}${paid}`)
      out.reasons.push(reason('ton_admin_call', 'warn', `The message asks ${labels.full(to)} for admin work: ${body.name}.`, `This changes a contract you manage (${body.name}). Only sign it if you started this change yourself.`))
      return
    case 'notice':
      out.actions.push(`sends a made up token notice to ${who}${paid}`)
      out.reasons.push(reason('ton_fake_notification', 'warn', `The message to ${labels.full(to)} pretends to be a ${body.name}, which only a token contract sends.`,
        `This tells ${who} that tokens arrived, but no tokens move. Only a token contract has a reason to send that, so this may be part of a trick.`))
      return
    case 'plugin': {
      // A v4 wallet writes this message itself when it installs or removes a plugin. A v5 wallet never does.
      const change = body.name === 'plugin installed' ? 'plugin_install' : body.name === 'plugin removed' ? 'plugin_remove' : null
      if (tx.controls.some((item) => item.kind === change && 'address' in item && item.address === to)) {
        pluginValueRules(labels, send, change === 'plugin_remove', out)
        return
      }
      out.actions.push(`sends a plugin message to ${who}${paid}`)
      out.reasons.push(reason('ton_plugin_message', 'warn', `The message to ${labels.full(to)} is a wallet plugin message: ${body.name}.${send.value > 0n ? ` It carries ${send.value} nanograms.` : ''}`,
        `This is a message for a wallet plugin (${body.name})${send.value > 0n ? `, and it sends ${gram(send.value)} to ${who}` : ''}. Only sign it if you use that plugin.`))
      return
    }
    case 'wallet_request':
      out.actions.push(`passes a ${body.name} to the wallet ${who}${paid}`)
      out.reasons.push(reason('ton_wallet_relay', 'warn', `The message brings a ${body.name} to another wallet, ${labels.full(to)}.`, `This makes another wallet (${who}) act. Only sign it if you control that wallet or relay its request on purpose.`))
      return
    default: {
      const op = body.kind === 'unknown' && body.op !== null ? `0x${body.op.toString(16).padStart(8, '0')}` : null
      const broken = body.kind === 'unknown' ? body.name : null
      out.actions.push(`sends a message Custos does not know to ${who}${paid}`)
      out.reasons.push(broken
        ? reason('ton_unknown_call', 'warn', `The message to ${labels.full(to)} starts like a ${broken}, but the rest cannot be read.`, `This looks like a ${broken}, but it is not written like one, so Custos does not know what it does.`)
        : reason('ton_unknown_call', 'warn', `The message to ${labels.full(to)} has the operation ${op ?? 'without a code'}, which Custos does not know.`,
          receivers.get(to)?.isWallet
            ? `This sends data Custos does not know to a normal wallet (${who}). A transfer does not need it.`
            : `Custos does not know what this message makes the contract ${who} do. That is normal for swaps and apps, but only sign it if you trust the app that asked.`))
    }
  }
}

/** The GRAM a plugin gets while it is installed or removed. Whoever built the request chose the amount. */
function pluginValueRules(labels: Labels, send: ReadSend, removed: boolean, out: Analysis): void {
  if (send.value === 0n) return
  const [who, what] = [labels.short(send.to!), gram(send.value)]
  const large = send.value > LARGE_ATTACHED
  out.actions.push(`sends ${what} to the plugin ${who}`)
  out.reasons.push(reason('ton_plugin_value', large ? 'warn' : 'info', `${send.value} nanograms go to the plugin ${labels.full(send.to!)} while it is ${removed ? 'removed' : 'installed'}${large ? ', far more than the fees need' : ''}.`,
    large
      ? `This also sends ${what} to the plugin ${who}. ${removed ? 'Removing' : 'Installing'} a plugin normally costs well below 0.1 GRAM, and the plugin can keep the rest. Do not sign it unless you mean to pay that much.`
      : `This also sends ${what} to the plugin ${who} for fees. Whether the rest comes back is up to the plugin.`))
}

/** The GRAM attached to a message for a token contract, and who gets what is left of it. `passed` goes on to the receiver of the token. */
function attachedRules(input: AnalyzeInput, send: ReadSend, body: Extract<TonBody, { kind: 'jetton_transfer' | 'jetton_burn' | 'nft_transfer' }>, passed: bigint, out: Analysis): void {
  const { labels, tx } = input
  const { response } = body
  const burn = body.kind === 'jetton_burn'
  const what = burn ? 'burn' : 'transfer'
  const spare = send.value - passed
  if (response === null) {
    if (spare > 0n) {
      out.reasons.push(reason('ton_excess_kept', 'info', `${send.value} nanograms are attached to the ${what}, and it names no address for what is left of them.`,
        `This attaches ${gram(send.value)} to the ${what} and names no address for the rest, so what the fees do not use stays with the token contracts and does not come back to you.`))
    }
  } else if (response !== tx.sender && (burn || response !== body.to)) {
    party(input, out, response, 'recipient')
    out.reasons.push(reason('ton_excess_elsewhere', 'info', `The GRAM left over from the ${what} goes to ${labels.full(response)}, not back to the wallet.`, `What is left of the attached GRAM goes to ${labels.short(response)} and not back to you.`))
  }
  if (spare > LARGE_ATTACHED) {
    out.reasons.push(reason('ton_large_attached', 'warn', `${send.value} nanograms are attached to a token ${what}, far more than its fees need.`, `This attaches ${gram(send.value)} to a token ${what}. Fees are normally well below 0.1 GRAM, and a dishonest token contract can keep the rest.`))
  }
}

/** What goes along with a token transfer: who gets the rest of the GRAM, and what the receiver is told. */
function forwardRules(input: AnalyzeInput, send: ReadSend, body: Extract<TonBody, { kind: 'jetton_transfer' | 'nft_transfer' }>, out: Analysis): void {
  const { labels } = input
  attachedRules(input, send, body, body.forwardAmount, out)
  if (body.forwardAmount > ONE) {
    out.reasons.push(reason('ton_large_attached', 'warn', `${body.forwardAmount} nanograms are passed on to the receiver of the token.`, `This also passes ${gram(body.forwardAmount)} on to whoever receives the token.`))
  }
  if (body.custom) out.gaps.push({ kind: 'call', subject: send.to ?? undefined })
  const { forward } = body
  if (forward.kind === 'comment') commentRules(forward.text, true, out)
  else if (forward.kind === 'encrypted') out.reasons.push(reason('ton_encrypted_comment', 'warn', 'The transfer has an encrypted comment, which only the receiver can read.', 'This sends a comment you cannot read. If you did not write it in your own wallet, ask what is in it before you sign.'))
  else if (forward.kind !== 'empty') {
    out.gaps.push({ kind: 'call', subject: body.to ?? undefined })
    out.reasons.push(reason('ton_unknown_call', 'warn', `The transfer tells ${body.to === null ? 'the receiver' : labels.full(body.to)} to do something Custos does not know.`,
      'The receiver of these tokens is a contract that gets an instruction with them. That is normal for swaps, but Custos does not know what it does, so only sign it if you trust the app that asked.'))
  }
}

function jettonRules(input: AnalyzeInput, send: ReadSend, fact: JettonFact | undefined, moves: Movement[], out: Analysis, listed: () => boolean): void {
  const { labels, tx } = input
  const body = send.read
  if (body.kind !== 'jetton_transfer' && body.kind !== 'jetton_burn') return
  const contract = send.to
  const where = contract === null ? 'the jetton wallet' : labels.full(contract)
  const asset = contract === null ? fact!.master! : jettonAsset(fact, contract)
  out.tokens.add(asset)
  if (fact?.master && fact.kind !== 'fake' && fact.label?.symbol) labels.symbols.set(fact.master, fact.label.symbol)
  if (fact?.kind !== 'verified' && contract !== null) party(input, out, contract, 'contract')
  if (fact?.kind === 'fake') {
    const known = tonToken(fact.master!)
    out.reasons.push(reason('fake_token', 'danger', `${where} says it is a jetton wallet of ${labels.full(fact.master!)}, but that jetton names another one for this wallet.`,
      `This contract pretends to hold your ${known ? known.symbol : 'jettons'}, but the real token does not know it. It is made to look like a normal transfer. Do not sign it.`))
  } else if (fact?.kind === 'foreign') {
    fails(out, 'not the own jetton wallet', 'ton_foreign_jetton_wallet', `${where} belongs to another owner, so it refuses this request.`, 'This goes to a jetton wallet that belongs to somebody else, so it would fail, and the attached GRAM may be lost.')
  } else if (fact?.kind !== 'verified') {
    out.reasons.push(reason('ton_unverified_jetton', 'warn', `${where} could not be confirmed as the jetton wallet of the sender.`, 'Custos could not confirm which token this is. The contract may be something else than a wallet for your tokens.'))
  }
  if (fact?.label?.blacklisted && fact.kind === 'verified') {
    out.reasons.push(reason('token_blacklisted', 'danger', `tonapi marks the jetton ${labels.full(fact.master!)} as blacklisted.`, `${labels.assetName(fact.master!)} is marked as a scam token by tonapi. Do not trade it or send anything for it.`))
  }
  if (fact?.label?.symbol?.toUpperCase() === 'USDT' && fact.kind === 'verified') {
    out.reasons.push(reason('fake_token', 'warn', `The jetton ${labels.full(fact.master!)} calls itself USDT, but it is not the USDT of Tether.`, 'This token calls itself USDT, but it is another contract than the real USDT. Anyone can choose that name.'))
  }
  const text = labels.amount(asset, body.amount)
  if (body.kind === 'jetton_burn') {
    moves.push({ asset, from: tx.sender, to: null, amount: body.amount })
    out.actions.push(`burns ${text}`)
    out.reasons.push(reason('ton_burn', 'warn', `${body.amount} units of ${labels.asset(asset)} are burned.`, `This destroys ${text}. Some apps burn a token to give you what is behind it, but nothing guarantees that you get anything back.`))
    attachedRules(input, send, body, 0n, out)
    if (body.custom) out.gaps.push({ kind: 'call', subject: contract ?? undefined })
    return
  }
  if (body.to === null) {
    fails(out, 'no receiver', 'ton_no_receiver', 'The jetton transfer has no receiver.', 'This jetton transfer goes to no address, so it would fail.')
    forwardRules(input, send, body, out)
    return
  }
  party(input, out, body.to, 'recipient')
  if (body.to !== tx.sender) moves.push({ asset, from: tx.sender, to: body.to, amount: body.amount })
  if (body.to === ZERO_ADDRESS) out.reasons.push(reason('ton_burn', 'warn', `${body.amount} units of ${labels.asset(asset)} go to the zero address and are gone.`, `This destroys ${text}. Nobody can get it back.`))
  forwardRules(input, send, body, out)
  if (body.to === tx.sender) {
    out.actions.push(`sends ${text} to your own wallet`)
    return
  }
  if (!listed()) return
  out.actions.push(`sends ${text} to ${labels.party(body.to)}`)
  out.reasons.push(reason('ton_transfer', 'info', `${body.amount} units of ${labels.asset(asset)} leave the wallet toward ${labels.full(body.to)}.`,
    `This sends ${text} to ${labels.party(body.to)}. TON transfers cannot be undone, so compare every character of the address.`))
}

function nftRules(input: AnalyzeInput, send: ReadSend, body: Extract<TonBody, { kind: 'nft_transfer' }>, moves: Movement[], out: Analysis, listed: () => boolean): void {
  const { labels, tx } = input
  const item = send.to!
  out.tokens.add(item)
  if (body.to === null) {
    fails(out, 'no receiver', 'ton_no_receiver', 'The NFT transfer has no receiver.', 'This NFT transfer goes to no address, so it would fail.')
    forwardRules(input, send, body, out)
    return
  }
  party(input, out, body.to, 'recipient')
  if (body.to !== tx.sender) moves.push({ asset: item, from: tx.sender, to: body.to, amount: 1n, nft: true })
  forwardRules(input, send, body, out)
  if (!listed()) return
  out.actions.push(`sends the NFT ${labels.short(item)} to ${labels.party(body.to)}`)
  out.reasons.push(reason('ton_nft_transfer', 'warn', `The NFT ${labels.full(item)} leaves the wallet toward ${labels.full(body.to)}.`,
    `This gives the NFT ${labels.short(item)} to ${labels.party(body.to)}. Telegram usernames, numbers and TON domains are NFTs too. Make sure that is what you intend.`))
}

const EMPTY = 'empty'
const bodyKey = (body: Cell | null | undefined) => (body === undefined ? undefined : body === null || body.empty ? EMPTY : body.id)

/** Compares the messages of the wallet in a simulation with the ones in the request. */
export function compareSends(trace: Trace, sends: TonSend[], sender: string): { hidden: TraceMessage[]; missing: TonSend[] } {
  const seen = trace.transactions.filter((tx) => tx.account === sender).flatMap((tx) => tx.out).filter((message) => message.to !== null)
    .map((message) => ({ message, body: bodyKey(message.body) }))
  const missing: TonSend[] = []
  for (const send of sends) {
    if (send.to === null) continue
    const wanted = bodyKey(send.body)
    const toIt = seen.filter(({ message }) => message.to === send.to)
    // The value only differs when the send mode changes it. Without a body the receiver has to do.
    const match = toIt.find(({ message, body }) => body === wanted && message.value === send.value) ?? toIt.find(({ body }) => body === wanted) ?? toIt.find(({ body }) => body === undefined)
    if (match) seen.splice(seen.indexOf(match), 1)
    else missing.push(send)
  }
  // What bounced off the wallet itself is no message of its owner.
  return { hidden: seen.map(({ message }) => message).filter((message) => !message.bounced), missing }
}

function traceRules(input: AnalyzeInput, account: TonAccount | null, out: Analysis): { lost: bigint; moves: Movement[] } {
  const { tx, trace, labels, sends, jettons } = input
  const nothing = { lost: 0n, moves: [] }
  if (trace?.kind !== 'ok' || tx.sender === null) {
    out.gaps.push({ kind: 'simulation' })
    if (trace?.kind === 'unavailable') out.reasons.push({ ...providerReason('TON simulation'), explanation: 'No TON API could simulate this request, so Custos could not see what it would do.' })
    return nothing
  }
  const { transactions, partial } = trace.value
  const mine = transactions.filter((item) => item.account === tx.sender)
  const first = mine.find((item) => item.in === null)
  if (partial || !first) out.gaps.push({ kind: 'simulation' })
  if (mine.some((item) => item.codeChanged === true) && !tx.controls.some((item) => item.kind === 'set_code')) {
    out.reasons.push(reason('ton_code_replacement', 'danger', 'The simulation shows other code in the wallet afterwards.', 'After this your wallet runs other code than now. Whoever wrote it decides who can move your funds. Do not sign it.'))
  }
  if (mine.some((item) => item.destroyed) && !sends.some((item) => item.mode !== null && (item.mode & 32) !== 0)) {
    out.reasons.push(reason('ton_wallet_destroy', 'danger', 'The simulation shows that the wallet contract is deleted.', 'This deletes your wallet contract. A normal transfer never needs this.'))
  }
  if (!first || first.ok !== true) {
    if (first) {
      out.gaps.push({ kind: 'simulation' })
      fails(out, 'the wallet refuses the request', 'reverted', 'In the simulation the wallet refuses the request, so it would fail on TON as sent.', 'The simulation says your wallet would refuse this, so it would do nothing now.')
    }
    return nothing
  }
  if (compareSends(trace.value, sends.filter((item) => !item.hidden), tx.sender).missing.length > 0) out.gaps.push({ kind: 'simulation' })
  // A jetton wallet that accepts a transfer tells the other jetton wallet, and a burn tells the master.
  for (const send of sends) {
    if (send.to === null || jettons.get(send.to)?.kind !== 'verified') continue
    const wanted = send.read.kind === 'jetton_burn' ? OP.jettonBurnNotification : OP.jettonInternal
    const isDone = transactions.some((item) => item.account === send.to && item.in?.from === tx.sender && item.ok === true && item.out.some((message) => message.body?.read().peek32() === wanted))
    if (!isDone) out.gaps.push({ kind: 'simulation' })
  }
  const failed = transactions.filter((item) => item.account !== tx.sender && item.ok === false)
  if (failed.length > 0) {
    const names = [...new Set(failed.map((item) => labels.full(item.account)))]
    fails(out, 'a later step fails', 'ton_step_fails', `In the simulation ${names.slice(0, 2).join(' and ')}${names.length > 2 ? ' and more' : ''} refuse${names.length === 1 ? 's' : ''} a message of this request.`,
      'The simulation says a contract refuses a part of this. The GRAM sent with that part may come back or stay there.')
  }
  const moves = mine.flatMap((item) => (item.in && item.in.from !== null && item.in.from !== tx.sender && item.in.value > 0n ? [{ asset: GRAM, from: item.in.from, to: tx.sender, amount: item.in.value }] : []))
  return { lost: lossOf(mine, account), moves }
}

/** How much GRAM the wallet has less after the simulation, fees included. */
function lossOf(mine: TraceTransaction[], account: TonAccount | null): bigint {
  const before = mine[0]?.before ?? account?.balance
  const after = mine.at(-1)?.after
  return before !== undefined && after !== undefined && after !== null && before > after ? before - after : 0n
}

/** Share of each balance that leaves. TON has no prices here, so what comes back never makes up for a drain. */
function flowRules(input: AnalyzeInput, account: TonAccount | null, moves: Movement[], lost: bigint, out: Analysis): void {
  const { labels, sends, tx, jettons } = input
  const total = new Map<string, bigint>()
  for (const move of moves) if (!move.nft) total.set(move.asset, (total.get(move.asset) ?? 0n) + move.amount)
  const everything = sends.filter((send) => send.to !== null && send.mode !== null && (send.mode & 128) !== 0)
  const away = everything.filter((send) => send.to !== tx.sender)
  for (const send of everything) {
    const who = labels.party(send.to)
    out.actions.push(`sends the whole GRAM balance to ${who}`)
    if (send.to === tx.sender) continue
    const holds = account ? ` (${gram(account.balance)} now)` : ''
    out.reasons.push(reason('balance_drain', 'danger', `Send mode ${send.mode} sends the whole GRAM balance to ${labels.full(send.to!)}, not only the amount in the message.`,
      `This sends all of your GRAM${holds} to ${who}, also what arrives before it runs, no matter which amount is shown. That looks like a drain.`))
  }
  const sentGram = total.get(GRAM) ?? 0n
  // A little more is the network fee. A lot more is something the messages do not show.
  if (lost > sentGram + LARGE_FEE) total.set(GRAM, lost)
  for (const [asset, sent] of total) {
    if (sent === 0n || (asset === GRAM && away.length > 0)) continue
    if (asset.startsWith('extra:')) {
      out.gaps.push({ kind: 'balance', subject: asset })
      continue
    }
    const balance = asset === GRAM ? account?.balance : [...jettons.values()].find((fact) => fact.kind === 'verified' && fact.master === asset)?.balance
    if (balance === undefined || balance === null) {
      // For GRAM the wallet itself was not read, which is already a gap.
      if (asset !== GRAM) out.gaps.push({ kind: 'balance', subject: asset.replace(/^unknown:/, '') })
      continue
    }
    const text = labels.amount(asset, sent)
    if (sent > balance) {
      fails(out, 'insufficient balance', 'insufficient_balance', `${sent} units of ${labels.asset(asset)} leave, and the wallet holds ${balance}.`,
        `This sends ${text}, which is more than you hold. It would fail now, but a signed request can still go through later if you receive more before it expires.`)
    }
    if (balance < (asset === GRAM ? GRAM_DUST : 1n)) continue
    const percent = sent >= balance ? 100n : (sent * 100n) / balance
    if (percent >= DRAIN_PERCENT) {
      out.reasons.push(reason('balance_drain', 'danger', `${sent} units of ${labels.asset(asset)} (${percent}% of the balance) leave the wallet.`,
        `This sends out ${text}, ${percent}% of what you hold. That looks like a drain. Custos has no price to compare it with anything you may get back.`))
    } else if (percent >= LARGE_PERCENT) {
      out.reasons.push(reason('large_outflow', 'warn', `${sent} units of ${labels.asset(asset)} (${percent}% of the balance) leave the wallet.`, `This sends out ${text}, ${percent}% of what you hold. Make sure that is what you intend.`))
    }
  }
}

function spreadRules({ tx, sends, labels }: AnalyzeInput, moves: Movement[], out: Analysis): void {
  const direct = new Set(sends.filter((send) => send.read.kind === 'empty' || send.read.kind === 'comment').map((send) => send.to))
  const outgoing = moves.filter((move) => move.to !== null && move.to !== tx.sender && (move.asset !== GRAM || direct.has(move.to)))
  const places = new Set(outgoing.map((move) => move.to))
  const assets = new Set(outgoing.map((move) => move.asset))
  if (assets.size >= SWEEP_AT && places.size * 2 <= assets.size) {
    const where = places.size === 1 ? `one address, ${labels.full([...places][0]!)}` : `only ${places.size} addresses`
    out.reasons.push(reason('asset_sweep', 'danger', `${assets.size} different assets leave the wallet toward ${where}.`, `This moves ${assets.size} different tokens and coins from your wallet to ${places.size === 1 ? 'one address' : `only ${places.size} addresses`}. That is what a wallet drainer does.`))
  } else if (places.size >= MANY_RECIPIENTS) {
    out.reasons.push(reason('ton_many_recipients', 'warn', `The request pays ${places.size} different addresses.`, `This pays ${places.size} different addresses at once. Make sure you know every one of them.`))
  }
}

function partyRules({ scams, labels }: AnalyzeInput, out: Analysis): void {
  for (const address of out.parties.keys()) {
    if (address === ZERO_ADDRESS) continue
    out.gaps.push({ kind: 'address', subject: address })
  }
  for (const address of scams) {
    out.reasons.push(reason('address_malicious', 'danger', `Address ${labels.full(address)} is marked as a scam by tonapi.`, `tonapi marks ${labels.short(address)} as a scam. Do not send it anything or give it any rights.`))
  }
}
