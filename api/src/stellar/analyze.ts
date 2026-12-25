import { providerReason } from '../messages'
import type { ValueUsd } from '../types'
import { LOPSIDED_PERCENT, valueSentence } from '../value'
import { codeOf, hasValidCode, isKnownAsset, issuerOf, KNOWN_ASSETS, matchCode, XLM } from './assets'
import { claimWindow, isOpen, windowText } from './claims'
import { callRules } from './contracts'
import { DRAIN_PERCENT, fails, holdsOf, reason, sourceOf, type Analysis, type AnalyzeInput, type Context } from './context'
import { mostOf, ownerOf, totalOf, type Movement, type Side, type Trade } from './facts'
import { optionRules } from './options'
import { clean, plural, xlm } from './plain'
import { depositRules, lossRules, withdrawalRules, type Loss } from './pools'
import { isContract, shortId } from './strkey'
import type { Operation } from './tx'

/** The same share as on the other chains: this much of a balance leaving is a large outflow. */
const LARGE_PERCENT = 50n
const ONE = 10n ** 7n
/** Below this many XLM a balance is too small to be drained. */
const XLM_DUST = ONE
/** A plain operation costs 0.00001 XLM, and a large contract call a few XLM. */
const HIGH_FEE = 10n * ONE
/** This many different assets going to a few places is a sweep. */
const SWEEP_AT = 4
const MANY_RECIPIENTS = 5
/** Payments and calls that get a reason of their own. The amounts of all of them count. */
export const TEXT_CAP = 20
/** A minimum of this many units is none, whatever the asset is. */
const NO_MINIMUM = 10n
/** Neither is 0.01 of XLM, USDC or EURC. Another asset can be worth a lot in small parts. */
const NO_KNOWN_MINIMUM = ONE / 100n
/** Without a price, less than one XLM, USDC or EURC does not make up for nearly all of an asset Custos does not know. */
const REAL_RETURN = ONE
/** Without a price, neither does less than this part of the number of units sent, between assets Custos knows. No two of them are that far apart. */
const REAL_PART = 100n
/** A minute, as for the time a transaction starts to be valid. */
const SOON_SECONDS = 60n
const SOON_LEDGERS = 12n
/** Assets an account holds that names are compared with. */
const HELD_CAP = 200
/** Sequence numbers end here. Past it an account can never send anything again. */
const LAST_SEQUENCE = 2n ** 63n - 1n
const SEQUENCE_ROOM = 2n ** 40n

/** Every rule over one request. Pure: no network. */
export function analyze(given: AnalyzeInput): Analysis {
  const out: Analysis = { reasons: [], assetChanges: [], approvals: [], gaps: [], actions: [], success: true, failure: null }
  const ctx: Context = { ...given, signer: given.input.signer, out, unseen: new Set() }
  const { facts, input } = given
  const { tx } = input.envelope
  requestRules(ctx)
  const isLogin = loginRules(ctx)
  if (!isLogin) sourceRules(ctx)
  for (const id of facts.acting) if (!isContract(id)) stateRules(ctx, id, isLogin)

  let listed = 0
  const canList = () => ++listed <= TEXT_CAP
  const [foreign, unsure] = [new Map<string, number>(), new Map<string, number>()]
  const losses: Loss[] = []
  if (!isLogin) {
    for (const op of tx.operations) {
      const owner = ownerOf(input, op)
      const [isMine, isUnsure] = [facts.isMine(owner), facts.isUnsure(owner)]
      if (op.type !== 'invoke_host_function' && (!isMine || isUnsure)) {
        const list = isUnsure ? unsure : foreign
        list.set(owner, (list.get(owner) ?? 0) + 1)
        againstRules(ctx, owner, op)
      }
      if (op.type === 'liquidity_pool_deposit' && isMine) losses.push(...[depositRules(ctx, op)].filter((loss) => loss !== null))
      else if (op.type === 'invoke_host_function' || isMine) operationRules(ctx, owner, op, canList)
    }
  }
  for (const owner of new Set(tx.operations.map((op) => ownerOf(input, op)))) {
    if (!facts.isMine(owner)) continue
    const options = tx.operations.filter((op): op is Extract<Operation, { type: 'set_options' }> => op.type === 'set_options' && ownerOf(input, op) === owner)
    if (options.length > 0) optionRules(ctx, owner, options)
  }
  lossRules(ctx, losses)
  for (const list of [foreign, unsure]) {
    if (list.size === 0) continue
    const [ids, isRead] = [[...list.keys()], list === foreign]
    const count = [...list.values()].reduce((sum, value) => sum + value, 0)
    if (isRead) out.actions.push(`carries ${plural(count, 'action')} of another account`)
    out.reasons.push(reason('stellar_other_account', 'info', `${plural(count, 'operation')} in the transaction ${count === 1 ? 'acts' : 'act'} for ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ' and others' : ''}, not for ${ctx.signer}.`,
      `${plural(count, 'step')} in this transaction ${count === 1 ? 'is' : 'are'} done by ${ids.slice(0, 3).map(shortId).join(', ')}${ids.length > 3 ? ' and others' : ''}. ${ids.length === 1 ? 'That account has' : 'Those accounts have'} to sign too${isRead ? ', and your signature does not allow it for them' : '. Custos could not read whether your key also controls them, so it judges them as if it does'}.`))
  }
  partyRules(ctx)
  assetRules(ctx)
  tradeRules(ctx)
  for (const owner of new Set([...facts.moves, ...facts.allowed].map((move) => move.owner))) flowRules(ctx, owner)
  spreadRules(ctx)
  unseenRules(ctx)
  for (const { asset, owner, to, amount } of facts.moves.slice(0, TEXT_CAP)) out.assetChanges.push({ asset: clean(asset, 200), from: owner, to: to ?? '', amount: amount.toString() })
  return out
}

function requestRules({ input, facts, accounts, signatures, signer, out }: Context): void {
  const { claimed, unknownFields, isTemplate, envelope: { tx, feeBump } } = input
  if (facts.part === 'unnamed') {
    const source = tx.source.id
    const others = [...facts.acting.slice(1), ...(feeBump && feeBump.source.id !== source ? [feeBump.source.id] : [])]
    if (claimed !== null) {
      out.gaps.push({ kind: 'signer', subject: claimed })
      out.reasons.push(reason('stellar_signer_claimed', 'warn', `Only the request itself says that ${claimed} signs it. A wallet can ignore that and sign with the account that is connected.`,
        `The app that made this request says that ${shortId(claimed)} signs it, but your wallet may sign with the account you are connected with. Check it again with your account as signer.`))
    } else if (others.length > 0) {
      out.gaps.push({ kind: 'signer', subject: source })
      out.reasons.push(reason('stellar_signer_unknown', 'warn', `The transaction needs more than one account (${[source, ...others].slice(0, 4).join(', ')}), and the caller did not say which one signs.`,
        `This transaction acts for more than one account, and Custos does not know which one is yours. Check it again with your account as signer.`))
    } else {
      out.reasons.push(reason('stellar_signer_source', 'info', `The caller named no signer, so Custos looked at ${source}, the source of the transaction.`,
        `Custos looked at the account ${shortId(source)}, which sends this transaction. If that is not your account, check it again with your account as signer.`))
    }
  }
  if (facts.part === 'none') {
    out.gaps.push({ kind: 'signer', subject: signer! })
    const unread = facts.acting.filter((id) => !isContract(id) && accounts.get(id)?.kind !== 'ok')
    out.reasons.push(unread.length > 0
      ? reason('stellar_signer_not_involved', 'warn', `The signer ${signer} is not named in the transaction, and Custos could not read whether it controls ${unread.slice(0, 3).join(', ')}${unread.length > 3 ? ' and others' : ''}.`,
        `Your account ${shortId(signer!)} is not named in this transaction. Custos could not read whether your key also controls ${unread.slice(0, 3).map(shortId).join(', ')}${unread.length > 3 ? ' and others' : ''}, so it judges everything in it. Do not sign it unless you know why you were asked.`)
      : reason('stellar_signer_not_involved', 'warn', `The signer ${signer} has no part in the transaction. It acts for ${facts.acting.slice(0, 3).join(', ')}.`,
      `Your account ${shortId(signer!)} has no part in this transaction. It acts for ${facts.acting.slice(0, 3).map(shortId).join(', ')}. Do not sign it unless you know why you were asked.`))
  }
  if (facts.part === 'pays') {
    out.gaps.push({ kind: 'signer', subject: signer! })
    const pays = feeBump?.source.id === signer
    out.reasons.push(reason('stellar_fee_only', 'info', `The signer ${signer} ${pays ? 'only pays the fee' : 'only has to sign as a condition'}. The transaction itself acts for ${facts.acting.slice(0, 3).join(', ')}.`,
      pays ? `Your account only pays the network fee, at most ${xlm(feeBump!.fee)}. Everything in the transaction is done by ${shortId(tx.source.id)}, which signs it itself.`
        : `Your signature is only a condition here. Everything in the transaction is done by ${shortId(tx.source.id)}.`))
  }
  if (facts.part === 'cosigns') {
    out.reasons.push(reason('stellar_cosigner', 'info', `The signer ${signer} is not the source, but has the right to sign for an account in the transaction.`, 'You sign this for another account that you share control of. What happens here happens to that account.'))
  }
  if (feeBump && facts.part !== 'pays' && feeBump.source.id !== tx.source.id) {
    out.reasons.push(reason('stellar_fee_bump', 'info', `${feeBump.source.id} pays the fee, and the transaction acts for ${tx.source.id}.`, `Another account, ${shortId(feeBump.source.id)}, pays the network fee. Everything else is done by ${shortId(tx.source.id)}.`))
  }
  if (unknownFields.length > 0) {
    out.gaps.push({ kind: 'request' })
    out.reasons.push(reason('stellar_unknown_field', 'warn', `The request has fields Custos does not know: ${unknownFields.slice(0, 5).join(', ')}.`, 'This request has fields Custos does not know. A wallet could read something in them that is not described here.'))
  }
  if (isTemplate) {
    out.gaps.push({ kind: 'request' })
    out.reasons.push(reason('stellar_template', 'warn', 'The link lets the wallet replace parts of the transaction before it is signed.', 'This link is only a template. Your wallet fills in some parts, so what you sign is not what Custos looked at. Check the finished transaction again.'))
  }
  if (signatures === 'unchecked') out.gaps.push({ kind: 'signature' })
  if (signatures === 'forged') {
    out.reasons.push(reason('stellar_signature_mismatch', 'danger', 'A signature in the transaction does not belong to its content on Stellar mainnet.',
      'This is already signed, but the signature does not fit. Somebody changed the transaction, or it was signed for another network. Do not use it.'))
  }
}

/** SEP-10: a site proves who you are with a transaction that can never be sent, because its number is 0. */
function loginRules({ input, out }: Context): boolean {
  const { tx, feeBump } = input.envelope
  const data = tx.operations.filter((op) => op.type === 'manage_data')
  if (tx.sequence !== 0n || feeBump || data.length !== tx.operations.length) return false
  const domain = clean(/^(.*) auth$/.exec(data[0]!.name)?.[1] ?? '', 60)
  out.actions.push(domain ? `signs you in at ${domain}` : 'proves that you control the account')
  out.reasons.push(reason('stellar_login', 'warn', `This is a login request${domain ? ` for "${domain}"` : ''}. Its sequence number is 0, so it can never be sent as a transaction.`,
    `This does not move anything. It proves to ${domain ? `the site "${domain}"` : 'a site'} that you control the account. Only sign it if you are logging in there yourself right now, because whoever gets the signature is logged in as you.`))
  return true
}

/** The fee, the time and the number of the transaction. */
function sourceRules({ input, accounts, facts, signer, now, ledger, out }: Context): void {
  const { tx, feeBump } = input.envelope
  const payer = feeBump?.source.id ?? tx.source.id
  const fee = feeBump?.fee ?? tx.fee
  if (fee >= HIGH_FEE && (facts.isMine(payer) || payer === signer)) {
    out.reasons.push(reason('stellar_high_fee', 'warn', `The transaction offers a fee of up to ${fee} stroops.`, `This allows a network fee of up to ${xlm(fee)}. A normal transaction costs far less than one XLM.`))
  }
  if (tx.maxTime !== 0n && tx.maxTime < now) fails(out, 'the transaction has expired', 'stellar_expired', 'The time in which the transaction was valid is over.', 'This has expired. Build it again and check the new one.')
  if (tx.minTime > now + SOON_SECONDS) {
    out.reasons.push(reason('stellar_not_yet_valid', 'warn', `The transaction is valid from ${tx.minTime - now} seconds from now.`, 'This cannot be sent yet. Once signed, somebody can keep it and send it later, when your balance is different.'))
  }
  if (ledger === null && (tx.minLedger > 0n || tx.maxLedger > 0n || tx.minSequenceGap > 0n)) out.gaps.push({ kind: 'ledger' })
  if (ledger !== null) {
    // It can go into the next ledger at the earliest, and has to be in one before the last.
    if (tx.maxLedger !== 0n && tx.maxLedger <= ledger + 1n) fails(out, 'the transaction has expired', 'stellar_expired', `The transaction is only valid before ledger ${tx.maxLedger}, and the last one was ${ledger}.`, 'This has expired. Build it again and check the new one.')
    if (tx.minLedger > ledger + SOON_LEDGERS) {
      out.reasons.push(reason('stellar_not_yet_valid', 'warn', `The transaction is valid from ledger ${tx.minLedger}, and the last one was ${ledger}.`, 'This cannot be sent yet. Once signed, somebody can keep it and send it later, when your balance is different.'))
    }
  }
  if (tx.maxTime === 0n && tx.maxLedger === 0n) out.reasons.push(reason('stellar_no_expiry', 'info', 'The transaction has no end time.', 'Once signed, this stays valid until the account sends something else. Do not sign it for later.'))
  const source = accounts.get(tx.source.id)
  if (source?.kind === 'ok' && source.value.exists) {
    const next = source.value.sequence + 1n
    if (tx.sequence < next) {
      fails(out, 'the sequence number was used', 'stellar_sequence_used', `The transaction has the number ${tx.sequence}, and the account is already at ${source.value.sequence}.`, 'This has a number the account already used, so it would fail. Build it again and check the new one.')
    } else if (tx.sequence > next && tx.minSequence === null) {
      out.reasons.push(reason('stellar_sequence_later', 'warn', `The transaction has the number ${tx.sequence}, and the next one of the account is ${next}.`, 'This cannot be sent now, only after other transactions of the account. Once signed, somebody can keep it and send it later.'))
    }
  }
  // Both count from the last time the number of the account changed. Without that time, the account may have to wait.
  const last = source?.kind === 'ok' ? source.value : null
  const isTooYoung = tx.minSequenceAge > SOON_SECONDS && (last === null || last.sequenceTime === null || last.sequenceTime + tx.minSequenceAge > now)
  const isTooClose = tx.minSequenceGap > SOON_LEDGERS && (ledger === null || last === null || last.sequenceLedger === null || last.sequenceLedger + tx.minSequenceGap > ledger)
  if (isTooYoung || isTooClose) {
    const wait = [...(isTooYoung ? [plural(Number(tx.minSequenceAge), 'second')] : []), ...(isTooClose ? [plural(Number(tx.minSequenceGap), 'ledger')] : [])].join(' and ')
    out.reasons.push(reason('stellar_sequence_wait', 'warn', `The transaction is only valid when ${tx.source.id} has sent nothing for ${wait}.`, `This may only be sent after the account has sent nothing for ${wait}. Once signed, somebody can keep it and send it then, when your balance is different.`))
  }
  const contracts = tx.operations.filter((op) => ['invoke_host_function', 'extend_footprint_ttl', 'restore_footprint'].includes(op.type))
  if (contracts.length > 0 && tx.operations.length > 1) fails(out, 'a contract operation must be alone', 'stellar_not_alone', 'The transaction has a contract operation next to others, which Stellar refuses.', 'Stellar takes a contract call only when it is the only thing in the transaction, so this would fail.')
}

function stateRules({ accounts, names, input, facts, out }: Context, id: string, isLogin: boolean): void {
  const answer = accounts.get(id)
  if (answer?.kind === 'ok') {
    // A new account may be made by an earlier step of the same transaction, and a login needs none.
    const isMade = input.envelope.tx.operations.some((op) => op.type === 'create_account' && op.to === id)
    if (!answer.value.exists && !isMade && !isLogin) fails(out, 'the account does not exist', 'stellar_account_missing', `The account ${id} does not exist on Stellar mainnet, so it cannot do anything.`, `${facts.isMine(id) ? 'The' : 'Another'} account in this transaction, ${names.account(id)}, does not exist on Stellar mainnet, so this would fail.`)
    return
  }
  out.gaps.push({ kind: 'state', subject: id })
  if (answer?.kind === 'wrong_chain') out.reasons.push(reason('stellar_rpc_wrong_chain', 'info', 'The Horizon server did not report Stellar mainnet, so its answers were not used.', 'The Stellar server Custos reached is not on mainnet, so it was not trusted.'))
  else if (answer) out.reasons.push({ ...providerReason('Stellar Horizon'), explanation: 'No Stellar server answered for an account, so Custos could not read all of it.' })
}

/** What another account does to the one that signs. It needs no signature of the user. */
function againstRules({ signer, names, out }: Context, owner: string, op: Operation): void {
  if (op.type === 'clawback' && op.from.id === signer) {
    out.reasons.push(reason('stellar_clawback', 'warn', `${owner} takes ${op.amount} units of ${op.asset} out of ${signer}.`, `The issuer takes ${names.amount(op.asset, op.amount)} back out of your account in this transaction.`))
  }
  const isFrozen = (op.type === 'set_trust_line_flags' && op.holder === signer && (op.clearFlags & 3) !== 0) || (op.type === 'allow_trust' && op.holder === signer && op.flags === 0)
  if (isFrozen) out.reasons.push(reason('stellar_authorization_removed', 'warn', `${owner} takes away the right of ${signer} to use an asset.`, 'The issuer freezes an asset in your account in this transaction.'))
}

function operationRules(ctx: Context, owner: string, op: Operation, canList: () => boolean): void {
  const { names, accounts, facts, signer, out } = ctx
  const whose = names.whose(owner)
  const state = accounts.get(owner)
  const account = state?.kind === 'ok' && state.value.exists ? state.value : null
  const sends = (asset: string, amount: bigint, to: string, note = '') => {
    const [text, who] = [names.amount(asset, amount), names.account(to)]
    if (to === owner) {
      out.actions.push(`sends ${text} back to the same account`)
      return
    }
    if (!canList()) return
    out.actions.push(`sends ${text} to ${who}${note}`)
    out.reasons.push(issuerOf(asset) === to
      ? reason('stellar_burn', 'warn', `${amount} units of ${asset} go back to the issuer, which destroys them.`, `This sends ${text} back to the account that issued it, which destroys it. Issuers use this to pay you out another way, but nothing in the transaction says that you get anything.`)
      : reason('stellar_transfer', 'info', `${amount} units of ${asset} leave ${owner} toward ${to}.`, `This sends ${text} to ${who}. Stellar payments cannot be undone, so compare every character of the address.`))
  }
  switch (op.type) {
    case 'create_account':
      if (canList()) {
        out.actions.push(`opens the account ${names.account(op.to)} with ${xlm(op.amount)}`)
        out.reasons.push(reason('stellar_transfer', 'info', `The transaction opens the account ${op.to} with ${op.amount} stroops from ${owner}.`, `This opens a new account, ${names.account(op.to)}, and puts ${xlm(op.amount)} in it. Whoever has its key owns that.`))
      }
      return
    case 'payment':
      sends(op.asset, op.amount, op.to.id)
      return
    case 'path_payment_strict_send':
    case 'path_payment_strict_receive': {
      const [out1, back] = [names.amount(op.sendAsset, op.sendAmount), names.amount(op.destAsset, op.destAmount)]
      const [upTo, atLeast] = op.type === 'path_payment_strict_send' ? ['', 'at least '] : ['up to ', '']
      if (op.to.id === owner) out.actions.push(`trades ${upTo}${out1} for ${atLeast}${back}`)
      else sends(op.sendAsset, op.sendAmount, op.to.id, `, who gets ${atLeast}${back}`)
      return
    }
    case 'manage_sell_offer':
    case 'manage_buy_offer':
    case 'create_passive_sell_offer': {
      if (op.amount === 0n) {
        out.actions.push('takes back an open offer')
        return
      }
      const trade = facts.trades.find((item) => item.kind === 'offer' && item.owner === owner && item.out[0]!.asset === op.selling && item.back[0]!.asset === op.buying && (item.out[0]!.amount === op.amount || item.back[0]!.amount === op.amount))
      const [give, get] = [names.amount(op.selling, trade?.out[0]!.amount ?? op.amount), names.amount(op.buying, trade?.back[0]!.amount ?? op.amount)]
      out.actions.push(`offers ${give} for ${get}`)
      if (canList()) {
        out.reasons.push(reason('stellar_offer', 'info', `The transaction ${op.offerId > 0n ? 'changes an offer' : 'makes an offer'}: ${give} for ${get}.`, `This offers ${give} for ${get}. Anyone can take it at that price until you take it back, also when the market has moved.`))
      }
      return
    }
    case 'change_trust':
      trustRules(ctx, owner, op)
      return
    case 'account_merge': {
      const [to, holds] = [names.account(op.to.id), account ? ` (${xlm(account.balance)} now)` : '']
      if (account) out.assetChanges.push({ asset: XLM, from: owner, to: op.to.id, amount: account.balance.toString() })
      out.actions.push(`closes ${whose} and sends all of its XLM to ${to}`)
      out.reasons.push(op.to.id === signer && owner !== signer
        ? reason('stellar_account_merge', 'warn', `The transaction closes the account ${owner} and sends its whole balance to ${op.to.id}.`, `This closes ${whose} and sends all of its XLM${holds} to your own account. You cannot undo it. Make sure nothing else needs that account.`)
        : reason('stellar_account_merge', 'danger', `The transaction closes the account ${owner} and sends its whole balance to ${op.to.id}.`,
            `This closes ${whose} and sends all of its XLM${holds} to ${to}. You cannot undo it. No airdrop, claim or login needs this. Do not sign it.`))
      if (account && account.holdings.size > 0) fails(out, 'the account still has trustlines', 'stellar_merge_trustlines', `The account ${owner} still has trustlines, so it cannot be closed.`, 'The account still has other assets or trustlines, so closing it would fail now. A signed request can still go through later.')
      return
    }
    case 'inflation':
      out.actions.push('asks for inflation, which Stellar no longer pays')
      return
    case 'manage_data':
      out.actions.push(`${op.value === null ? 'removes' : 'stores'} the note "${clean(op.name, 40)}" ${op.value === null ? 'from' : 'in'} ${whose}`)
      return
    case 'bump_sequence': {
      const isEnd = op.to > LAST_SEQUENCE - SEQUENCE_ROOM
      const isUseless = account !== null && op.to <= account.sequence
      out.actions.push(`moves the transaction counter of ${whose}`)
      out.reasons.push(isEnd
        ? reason('stellar_sequence_end', 'danger', `The transaction moves the sequence number of ${owner} to ${op.to}, close to the last one there is.`, `This uses up the transaction numbers of ${whose}. After that it can never send anything again, and everything in it is lost. Do not sign it.`)
        : reason('stellar_bump_sequence', isUseless ? 'info' : 'warn', `The transaction moves the sequence number of ${owner} to ${op.to}.`, `This moves the transaction counter of ${whose}. Transactions that were signed before with a lower number can no longer be sent. Only sign it if you started this yourself.`))
      return
    }
    case 'create_claimable_balance':
      claimableRules(ctx, owner, op)
      return
    case 'claim_claimable_balance':
      out.actions.push('claims a balance that was put aside')
      out.gaps.push({ kind: 'token' })
      out.reasons.push(reason('stellar_claim', 'info', `The transaction claims the balance ${op.id}.`, 'This claims something that was put aside for the account. Custos did not look up what it is. Scammers put worthless assets there to lead you to a site.'))
      return
    case 'begin_sponsoring_future_reserves':
      out.actions.push(`pays the reserves of ${names.account(op.sponsored)}`)
      out.reasons.push(reason('stellar_sponsorship', 'warn', `${owner} holds back XLM for whatever ${op.sponsored} adds in this transaction.`, `This holds back 0.5 XLM of ${whose} for every entry that ${names.account(op.sponsored)} adds in this transaction, until it is removed. Only sign it if you mean to pay for that account.`))
      return
    case 'end_sponsoring_future_reserves':
      out.actions.push('ends the sponsorship')
      return
    case 'revoke_sponsorship':
      out.actions.push('changes who pays for an entry of the ledger')
      out.reasons.push(reason('stellar_sponsorship_end', 'info', `${owner} stops paying the reserve of ${op.entry === 'signer' ? 'a signer' : `an entry (${op.entry})`}${op.account ? ` of ${op.account}` : ''}.`, 'This gives back XLM that was held back for somebody else, or hands that over to another sponsor.'))
      return
    case 'clawback':
      out.actions.push(`takes ${names.amount(op.asset, op.amount)} back from ${names.account(op.from.id)}`)
      out.reasons.push(reason('stellar_clawback', 'warn', `${owner} takes ${op.amount} units of ${op.asset} out of ${op.from.id}.`, `As the issuer, this takes ${names.amount(op.asset, op.amount)} out of the account of ${names.account(op.from.id)} and destroys it. Only sign it if you run that asset.`))
      return
    case 'clawback_claimable_balance':
      out.actions.push('takes back a balance that was put aside')
      out.reasons.push(reason('stellar_clawback', 'warn', `${owner} destroys the claimable balance ${op.id}.`, 'As the issuer, this destroys a balance that was put aside for others. Only sign it if you run that asset.'))
      return
    case 'set_trust_line_flags':
    case 'allow_trust': {
      const isRemoval = op.type === 'allow_trust' ? op.flags === 0 : (op.clearFlags & 3) !== 0
      const asset = op.type === 'allow_trust' ? clean(op.code, 24) : names.asset(op.asset)
      out.actions.push(`${isRemoval ? 'takes away' : 'changes'} the right of ${names.account(op.holder)} to use ${asset}`)
      out.reasons.push(isRemoval
        ? reason('stellar_authorization_removed', 'warn', `${owner} takes away the right of ${op.holder} to use ${asset}.`, `As the issuer, this freezes ${asset} in the account ${names.account(op.holder)}, and its open offers are removed. Only sign it if you run that asset.`)
        : reason('stellar_authorization', 'info', `${owner} changes the right of ${op.holder} to use ${asset}.`, `As the issuer, this changes whether ${names.account(op.holder)} may use ${asset}.`))
      return
    }
    case 'liquidity_pool_withdraw':
      withdrawalRules(ctx, op)
      return
    case 'extend_footprint_ttl':
      out.actions.push('pays to keep contract data available for longer')
      return
    case 'restore_footprint':
      out.actions.push('pays to bring back archived contract data')
      return
    case 'invoke_host_function':
      callRules(ctx, owner, op, canList)
      return
    case 'liquidity_pool_deposit':
    case 'set_options':
      // In depositRules(), and every one of an account together in optionRules().
  }
}

/** A balance that is put aside leaves the account, also when the only one who can claim it is the owner. */
function claimableRules(ctx: Context, owner: string, op: Extract<Operation, { type: 'create_claimable_balance' }>): void {
  const { names, facts, signer, now, out } = ctx
  const whose = names.whose(owner)
  const text = names.amount(op.asset, op.amount)
  const others = op.claimants.filter((item) => item.id !== owner)
  const list = `${others.slice(0, 3).map((item) => names.account(item.id)).join(', ')}${others.length > 3 ? ' and others' : ''}`
  out.actions.push(`puts ${text} aside for ${op.claimants.length === 1 ? names.account(op.claimants[0]!.id) : plural(op.claimants.length, 'account')}`)
  const own = op.claimants.filter(({ id }) => id === owner || id === signer || facts.isMine(id))
  const windows = own.map((item) => claimWindow(item.when, now)).filter((item) => item !== null)
  const isLost = op.claimants.every((item) => claimWindow(item.when, now) === null)
  if (isLost || (own.length > 0 && windows.length === 0)) {
    out.reasons.push(reason('stellar_claim_never', 'danger', `${op.amount} units of ${op.asset} go into a balance whose condition ${isLost ? 'lets nobody' : `does not let ${own.map((item) => item.id).join(', ')}`} claim it in practice.`,
      `This takes ${text} out of ${whose} and puts it aside under a condition that never comes true, or only for a moment or after more than 100 years. ${isLost ? 'Nobody can get it back, so it is lost.' : `Only ${list} can claim it, and you never can.`} Do not sign it.`))
  } else if (own.length > 0 && !own.some((item) => isOpen(item.when, now))) {
    out.reasons.push(reason('stellar_claim_condition', 'warn', `${op.amount} units of ${op.asset} leave ${owner}, and ${own.map((item) => item.id).join(', ')} can only claim them back under a condition.`,
      `This takes ${text} out of ${whose}. You can only claim it back ${windows.map((item) => windowText(item, now)).join(', or ')}${windows.some((item) => item.until !== null) ? ', and after that it can be lost' : ''}. Only sign it if you want to lock it up.`))
  }
  if (others.length === 0) return
  out.reasons.push(reason('stellar_claimable_balance', 'info', `${op.amount} units of ${op.asset} leave ${owner} into a balance that ${others.slice(0, 3).map((item) => item.id).join(', ')}${others.length > 3 ? ' and others' : ''} can claim.`,
    `This takes ${text} out of ${whose}. ${list} can claim it${others.every((item) => isOpen(item.when, now)) ? ' at any time' : ' under conditions the transaction sets'}. ${windows.length === 0 ? 'You cannot take it back.' : 'You can only claim it back yourself if nobody else does first.'}`))
}

function trustRules({ names, accounts, out }: Context, owner: string, op: Extract<Operation, { type: 'change_trust' }>): void {
  const whose = names.whose(owner)
  if (op.pool) {
    const pair = `${names.asset(op.pool.a)} and ${names.asset(op.pool.b)}`
    out.actions.push(op.limit === 0n ? `stops holding shares of a pool in ${whose}` : `lets ${whose} hold shares of the pool of ${pair}`)
    return
  }
  const asset = op.asset!
  const text = names.asset(asset)
  if (asset === XLM || issuerOf(asset) === owner) {
    fails(out, 'no trustline is needed', 'stellar_trustline_invalid', `The transaction sets a trustline for ${asset}, which ${owner} does not need.`, 'An account needs no trustline for XLM or for an asset it issues, so this would fail.')
    return
  }
  const state = accounts.get(owner)
  const holds = state?.kind === 'ok' ? state.value.holdings.get(asset) : undefined
  if (op.limit === 0n) {
    out.actions.push(`removes ${text} from ${whose}`)
    if (holds !== undefined && holds > 0n) fails(out, 'the account still holds the asset', 'stellar_trustline_in_use', `The account ${owner} still holds ${holds} units of ${asset}, so the trustline cannot be removed.`, `The account still holds ${names.amount(asset, holds)}, so removing it would fail.`)
    return
  }
  out.actions.push(`lets ${whose} hold ${text}`)
  if (isKnownAsset(asset) || holds !== undefined) return
  const issuer = accounts.get(issuerOf(asset)!)
  const powers = issuer?.kind === 'ok' ? [...(issuer.value.isClawback ? ['take it back out of your account'] : []), ...(issuer.value.isRevocable ? ['freeze it'] : [])] : []
  const isOpen = op.limit >= 2n ** 62n
  out.reasons.push(reason('stellar_trustline', 'warn', `The transaction lets ${owner} hold ${isOpen ? 'any amount' : `up to ${op.limit} units`} of ${asset}, which Custos does not know.`,
    `This lets ${whose} hold ${isOpen ? 'any amount of ' : ''}${text}. It moves nothing, but Custos does not know who issues it, and anyone can make an asset with any name. ${powers.length > 0 ? `The issuer can ${powers.join(' and ')}. ` : ''}Only sign it if you trust the issuer.`))
}

/** Whoever gets something, whether the account is there and whether it can hold what it gets. */
function partyRules({ facts, input, accounts, names, out }: Context): void {
  const { tx } = input.envelope
  const made = new Set(tx.operations.flatMap((op) => (op.type === 'create_account' ? [op.to] : [])))
  for (const [id, role] of facts.parties) {
    const isIssuer = role === 'contract' && !isContract(id)
    if (!isIssuer) out.gaps.push({ kind: 'address', subject: id })
    if (isContract(id) || !id.startsWith('G')) continue
    const answer = accounts.get(id)
    if (answer?.kind !== 'ok') {
      out.gaps.push({ kind: 'state', subject: id })
      continue
    }
    if (made.has(id)) {
      if (answer.value.exists) fails(out, 'the account already exists', 'stellar_account_exists', `The transaction opens the account ${id}, which already exists.`, `The account ${names.account(id)} already exists, so this would fail.`)
      continue
    }
    if (!answer.value.exists) {
      if (role === 'spender') continue
      const text = isIssuer ? 'The issuer of an asset in this transaction' : 'The receiver'
      fails(out, 'the receiver does not exist', 'stellar_receiver_missing', `The account ${id} does not exist on Stellar mainnet.`, `${text}, ${names.account(id)}, does not exist on Stellar. ${isIssuer ? 'Nobody stands behind that asset any more.' : 'Check the address. A plain payment to it would fail.'}`)
    }
  }
  for (const op of tx.operations) {
    if (!facts.isMine(ownerOf(input, op))) continue
    if (op.type !== 'payment' && op.type !== 'account_merge' && op.type !== 'path_payment_strict_receive' && op.type !== 'path_payment_strict_send') continue
    const { id, muxed } = op.to
    const answer = accounts.get(id)
    if (answer?.kind !== 'ok' || !answer.value.exists) continue
    if (answer.value.needsMemo && tx.memo.type === 'none' && muxed === null) {
      out.reasons.push(reason('stellar_memo_required', 'warn', `The account ${id} asks for a memo with every payment, and the transaction has none.`, `${names.account(id)} needs a memo to know who paid, as exchanges do. Without one you will probably lose the payment. Add the memo they gave you.`))
    }
    if (op.type === 'account_merge') continue
    const asset = op.type === 'payment' ? op.asset : op.destAsset
    const trusts = tx.operations.some((item) => item.type === 'change_trust' && item.asset === asset && ownerOf(input, item) === id)
    if (asset !== XLM && issuerOf(asset) !== id && !answer.value.holdings.has(asset) && !trusts) {
      fails(out, 'the receiver cannot hold the asset', 'stellar_no_trustline', `The account ${id} has no trustline for ${asset}.`, `${names.account(id)} has not agreed to hold ${names.asset(asset)}, so this would fail.`)
    }
  }
}

function assetRules({ facts, accounts, names, out }: Context): void {
  const held = [...new Set(facts.acting.filter(facts.isMine).flatMap((id) => {
    const answer = accounts.get(id)
    return answer?.kind === 'ok' ? [...answer.value.holdings.keys()].filter((key) => !key.startsWith('pool:')) : []
  }))].slice(0, HELD_CAP)
  for (const [asset, isTaken] of facts.assets) {
    if (isKnownAsset(asset)) continue
    out.gaps.push({ kind: 'token', subject: asset })
    const label = names.label(asset)
    const issuer = issuerOf(asset)
    // A token contract only has the name it gives itself, so it is compared by that.
    const key = issuer !== null ? asset : label ? `${label.symbol}:${asset}` : null
    if (key === null) continue
    const text = names.asset(asset)
    if (issuer !== null && !hasValidCode(asset)) {
      out.reasons.push(reason('fake_token', 'danger', `The code of the asset issued by ${issuer} has characters that Stellar does not allow in one.`, `The asset that calls itself ${text} has characters in its name that Stellar does not allow. That is how an imitation is made. Do not sign it.`))
      continue
    }
    const known = matchCode(key, KNOWN_ASSETS)
    if (known) {
      const isDanger = known.how !== 'close' && isTaken && !held.includes(asset)
      const real = `${codeOf(known.like)}${issuerOf(known.like) ? `, which is issued by ${issuerOf(known.like)}` : ''}`
      out.reasons.push(reason('fake_token', isDanger ? 'danger' : 'warn', `The asset ${asset} is not ${real}, but its name ${known.how === 'same' ? 'is the same' : known.how === 'twin' ? 'reads the same' : 'is almost the same'}.`,
        `${text} is not the ${codeOf(known.like)} Custos knows. ${known.how === 'same' ? 'It has the same name' : 'Its name looks like it'}, but somebody else made it. Anyone can choose any name on Stellar.${isDanger ? ' Do not sign it unless you know this issuer.' : ''}`))
      continue
    }
    const other = isTaken && !held.includes(asset) ? matchCode(key, held) : null
    if (other) {
      out.reasons.push(reason('fake_token', 'warn', `The asset ${asset} is not ${other.like}, which the account already holds, but its name ${other.how === 'same' ? 'is the same' : 'looks the same'}.`,
        `The account already holds ${names.asset(other.like)}. ${text} has the same or nearly the same name, but another issuer. Make sure it is the one you mean.`))
    }
  }
}

/** Whether a trade can give back next to nothing. With prices that is less than half, also when it is too small to be a danger. */
function isForNothing({ values }: Context, trade: Trade): boolean {
  const value = values.get(trade)
  if (value) return value.returnedPercent < LOPSIDED_PERCENT
  return trade.back.every((side) => side.amount <= (isKnownAsset(side.asset) ? NO_KNOWN_MINIMUM : NO_MINIMUM))
}

const unitsOf = (sides: Side[]): bigint => sides.reduce((total, { asset, amount }) => (isKnownAsset(asset) ? total + amount : total), 0n)

/**
 * Whether what comes back can make up for nearly all of an asset. Only what Custos knows counts, against all that may leave: a
 * contract can make up assets of its own, and what a simulation gives back of the same asset can stay away later.
 */
function isCovered({ covers }: Context, trade: Trade, asset: string): boolean {
  const [value, back, left] = [covers.get(trade), unitsOf(trade.back), unitsOf(trade.allowed)]
  if (back === 0n) return false
  if (isKnownAsset(asset)) return value ? value.returnedPercent >= LOPSIDED_PERCENT : back * REAL_PART >= left
  // What pays for the known assets does not pay for this one as well.
  if (left > 0n) return value !== undefined && value.in - value.out >= 1
  return back >= REAL_RETURN
}

/** Below half of the value coming back, or a minimum that is none. */
function tradeRules(ctx: Context): void {
  const { facts, names, values, out } = ctx
  for (const trade of facts.trades) {
    const value = values.get(trade)
    const [give, get] = [trade.out[0]!, trade.back[0]!]
    if (trade.kind !== 'contract' && give.asset === get.asset && get.amount * 2n < give.amount) {
      out.reasons.push(reason('value_mismatch', 'danger', `${give.amount} units of ${give.asset} are sent for ${get.amount} units of the same asset.`, `This gives ${names.amount(give.asset, give.amount)} for only ${names.amount(get.asset, get.amount)}. Do not sign it.`))
      continue
    }
    if (trade.kind !== 'contract' && give.asset !== get.asset && !value?.lopsided && isForNothing(ctx, trade)) {
      out.reasons.push(reason('stellar_no_minimum', 'warn', `The trade accepts ${get.amount} units of ${get.asset}, which is ${value ? 'less than half of what is sent' : 'almost nothing'}.`, 'This trade has no real minimum, so you could get far less than what you send is worth, or almost nothing. A normal app sets a minimum close to the shown price.'))
    }
    if (!value) {
      if (give.asset !== get.asset || trade.kind === 'contract') out.gaps.push({ kind: 'price' })
      const part = trade.kind === 'contract' ? ctx.parts.get(trade) : undefined
      if (part?.lopsided) lopsided(ctx, false, part)
      continue
    }
    if (value.lopsided) lopsided(ctx, trade.kind !== 'contract', value)
  }
  // Many small trades are each below what is worth a danger.
  const total = ctx.total
  if (total?.lopsided && ![...values.values()].some((value) => value.lopsided)) lopsided(ctx, facts.trades.every((trade) => trade.kind !== 'contract'), total)
}

/** In a path payment or an offer the terms are part of what is signed, so bad ones are no accident of the market. */
function lopsided({ out }: Context, isFixed: boolean, value: ValueUsd): void {
  const text = `${valueSentence(value)} That is less than half of what is sent.`
  out.reasons.push(reason('value_mismatch', isFixed ? 'danger' : 'warn', text, `${text} ${isFixed ? 'The transaction itself allows that, so you can lose the difference. Do not sign it.' : 'A fair trade returns close to what you pay. Make sure you know what else you get for it.'}`))
}

const sum = (moves: Movement[]): bigint => moves.reduce((total, move) => total + move.amount, 0n)

/** Share of each balance that leaves. */
function flowRules(ctx: Context, owner: string): void {
  const { facts, names, out } = ctx
  const own = facts.moves.filter((move) => move.owner === owner)
  const allowed = facts.allowed.filter((move) => move.owner === owner)
  const trades = facts.trades.filter((trade) => trade.owner === owner && trade.to === owner)
  for (const asset of new Set([...own, ...allowed].map((move) => move.asset))) {
    // An issuer can make as much of its own asset as it likes.
    if (issuerOf(asset) === owner) continue
    const moves = own.filter((move) => move.asset === asset)
    const balance = holdsOf(ctx, owner, asset)
    const [sent, most] = [totalOf(moves, owner, asset), mostOf(facts, owner, asset)]
    const related = trades.filter((trade) => trade.allowed.some((side) => side.asset === asset))
    // Something that comes back only counts when Custos knows what it is.
    const isFair = related.length > 0 && related.every((trade) => isCovered(ctx, trade, asset))
    // A simulation can show funds coming back that the contract keeps later, so whatever may leave counts.
    const isMore = most > sent
    const unpaid = isMore ? (isFair ? 0n : most) : sum(moves.filter((move) => move.kind === 'sent' || (move.kind === 'trade' && !isFair)))
    if (balance === undefined) {
      out.gaps.push({ kind: 'balance', subject: asset })
      if (unpaid > 0n && ctx.skipped.has(sourceOf(owner, asset))) ctx.unseen.add(sourceOf(owner, asset))
      continue
    }
    const text = names.amount(asset, sent)
    if (sent > balance && !trades.some((trade) => trade.back.some((side) => side.asset === asset))) {
      fails(out, 'insufficient balance', 'insufficient_balance', `${sent} units of ${asset} leave, and ${owner} can spend ${balance}.`, `This needs ${text}, which is more than ${names.account(owner)} can spend. It would fail now, but a signed request can still go through later if more comes in.`)
    }
    if (most === 0n || balance < (asset === XLM ? XLM_DUST : 1n)) continue
    const share = (amount: bigint) => (amount >= balance ? 100n : (amount * 100n) / balance)
    const [percent, gone] = [share(most), share(unpaid)]
    if (isMore && percent >= LARGE_PERCENT) {
      const [facts, allows] = [`The request allows ${most} units of ${asset} (${percent}% of the balance) to leave ${owner}, and the simulation shows ${sent} of them gone at the end.`, `Your signature allows this to take ${names.amount(asset, most)}, ${percent}% of what ${names.holds(owner)}. Custos saw some or all of it come back when it tried the call, but the contract can keep it when it really runs.`]
      out.reasons.push(gone >= DRAIN_PERCENT ? reason('balance_drain', 'danger', facts, `${allows} Do not sign it unless you mean to move nearly everything.`) : reason('large_outflow', 'warn', facts, `${allows} Make sure that is what you intend.`))
      continue
    }
    const message = `${sent} units of ${asset} (${percent}% of the balance) leave ${owner}.`
    const what = `${text}, ${percent}% of what ${names.holds(owner)}`
    if (gone >= DRAIN_PERCENT) {
      out.reasons.push(reason('balance_drain', 'danger', message, `This sends out ${what}. ${related.length > 0 ? 'Custos does not know that what comes back is worth it.' : 'That looks like a drain.'} Do not sign it unless you mean to move nearly everything.`))
    } else if (percent >= LARGE_PERCENT) {
      const kind = moves.every((move) => move.kind === 'pool') ? 'puts' : 'sends out'
      out.reasons.push(reason('large_outflow', 'warn', message, `This ${kind} ${what}${kind === 'puts' ? ', into a liquidity pool' : related.length > 0 ? ', in exchange for something else' : ''}. Make sure that is what you intend.`))
    }
  }
}

/** What was past a limit and matters. Whoever builds a transaction can add enough to it to reach every limit. */
function unseenRules({ unseen, out }: Context): void {
  if (unseen.size === 0) return
  const ids = [...new Set([...unseen].map((key) => key.split('|').at(-1)!))]
  const list = (show: (id: string) => string) => `${ids.slice(0, 3).map(show).join(', ')}${ids.length > 3 ? ' and others' : ''}`
  out.reasons.push(reason('stellar_past_limit', 'danger', `The transaction involves more accounts, tokens or pools than Custos reads, and funds or rights depend on some that it did not read: ${list((id) => id)}.`,
    `This involves so many accounts, tokens or pools that Custos could not read all of them. What it did not read sends out funds or gives rights away: ${list(shortId)}. A normal app never needs that many at once, and a scammer can use them to hide a theft. Do not sign it.`))
}

function spreadRules({ facts, names, out }: Context): void {
  const outgoing = facts.moves.filter((move) => move.kind === 'sent' && move.to !== null)
  const places = new Set(outgoing.map((move) => move.to!))
  // Something small that comes back does not make a trade of a sweep.
  const swept = [...facts.moves, ...facts.allowed].filter((move) => move.to !== null)
  const [assets, takers] = [new Set(swept.map((move) => move.asset)), new Set(swept.map((move) => move.to!))]
  if (assets.size >= SWEEP_AT && takers.size * 2 <= assets.size) {
    const where = takers.size === 1 ? `one account, ${names.account([...takers][0]!)}` : `only ${takers.size} accounts`
    out.reasons.push(reason('asset_sweep', 'danger', `${assets.size} different assets leave the account toward ${where}.`, `This moves ${assets.size} different assets to ${where}. That is what a wallet drainer does.`))
  } else if (places.size >= MANY_RECIPIENTS) {
    out.reasons.push(reason('stellar_many_recipients', 'warn', `The transaction pays ${places.size} different accounts.`, `This pays ${places.size} different accounts at once. Make sure you know every one of them.`))
  }
}
