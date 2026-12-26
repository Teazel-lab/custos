import { issuerOf } from './assets'
import { DRAIN_PERCENT, dustOf, fails, holdsOf, reason, sourceOf, type Context } from './context'
import { mostOf, totalOf, type Movement } from './facts'
import { atLikelyPrices } from './likely'
import { shortId } from './strkey'
import { followFunds, goneOf, type Source, type Trail } from './trail'
import { isCovered } from './worth'

/** How much of what an account has leaves it. */

/** The same share as on the other chains: this much of a balance leaving is a large outflow. */
const LARGE_PERCENT = 50n
/** This many different assets going to a few places is a sweep. */
const SWEEP_AT = 4
const MANY_RECIPIENTS = 5

export function flowRules(ctx: Context): void {
  const { facts, out } = ctx
  const found = followFunds(ctx)
  // The search takes time, and next to another danger it cannot change the verdict.
  const likely = found === null || out.reasons.some(({ severity }) => severity === 'danger') ? null : drainAtAnyPrice(ctx, found)
  const trail = likely ?? found
  if (trail === null) for (const owner of new Set([...facts.moves, ...facts.allowed].map((move) => move.owner))) callFlow(ctx, owner)
  else {
    out.passedOn = trail.passedOn
    for (const source of trail.sources) sourceFlow(ctx, trail, source, likely !== null)
    unreadFlow(ctx, trail)
  }
  spreadRules(ctx, trail)
}

/** Without a price: the trail that looks best, when nearly everything is lost at each likely price. */
function drainAtAnyPrice(ctx: Context, found: Trail): Trail | null {
  const worstOf = (trail: Trail): bigint => trail.sources.reduce((worst, source) => {
    const share = drainShare(trail, source)
    return share > worst ? share : worst
  }, 0n)
  if (worstOf(found) >= DRAIN_PERCENT) return null
  let best: { trail: Trail; worst: bigint } | null = null
  for (const priced of atLikelyPrices(ctx)) {
    const trail = followFunds(priced)!
    const worst = worstOf(trail)
    if (worst < DRAIN_PERCENT) return null
    if (best === null || worst < best.worst) best = { trail, worst }
  }
  return best?.trail ?? null
}

/** How much of a source is gone, in percent. 0 when it is too small to be drained, or when nobody knows how much was there. */
function drainShare(trail: Trail, source: Source): bigint {
  const { kind, owner, asset } = source
  const balance = trail.balanceOf(source)
  // An issuer can make as much of its own asset as it likes.
  if ((kind === 'asset' && issuerOf(asset) === owner) || balance === undefined || balance < (kind === 'asset' ? dustOf(asset) : 1n)) return 0n
  const gone = goneOf(source)
  const [share, loose] = [shareOf(gone, balance), looseLoss(trail, source, gone)]
  return loose?.isLost && loose.percent > share ? loose.percent : share
}

const shareOf = (amount: bigint, balance: bigint): bigint => (amount >= balance ? 100n : (amount * 100n) / balance)

/** What a contract call takes. It is the only operation then, and its simulation or its authorizations say what leaves. */
function callFlow(ctx: Context, owner: string): void {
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
    if (sent > balance && !trades.some((trade) => trade.back.some((side) => side.asset === asset))) tooLittle(ctx, owner, asset, sent, balance)
    if (most === 0n || balance < dustOf(asset)) continue
    const [percent, gone] = [shareOf(most, balance), shareOf(unpaid, balance)]
    if (isMore && percent >= LARGE_PERCENT) {
      const [facts, allows] = [`The request allows ${most} units of ${asset} (${percent}% of the balance) to leave ${owner}, and the simulation shows ${sent} of them gone at the end.`, `Your signature allows this to take ${names.amount(asset, most)}, ${percent}% of what ${names.holds(owner)}. Custos saw some or all of it come back when it tried the call, but the contract can keep it when it really runs.`]
      out.reasons.push(gone >= DRAIN_PERCENT ? reason('balance_drain', 'danger', facts, `${allows} Do not sign it unless you mean to move nearly everything.`) : reason('large_outflow', 'warn', facts, `${allows} Make sure that is what you intend.`))
      continue
    }
    const message = `${sent} units of ${asset} (${percent}% of the balance) leave ${owner}.`
    const what = `${names.amount(asset, sent)}, ${percent}% of what ${names.holds(owner)}`
    if (gone >= DRAIN_PERCENT) {
      out.reasons.push(reason('balance_drain', 'danger', message, `This sends out ${what}. ${related.length > 0 ? UNPAID : 'That looks like a drain.'} ${NEARLY_ALL}`))
    } else if (percent >= LARGE_PERCENT) {
      out.reasons.push(reason('large_outflow', 'warn', message, `This sends out ${what}${related.length > 0 ? ', in exchange for something else' : ''}. Make sure that is what you intend.`))
    }
  }
}

const sum = (moves: Movement[]): bigint => moves.reduce((total, move) => total + move.amount, 0n)
const UNPAID = 'Custos does not know that what comes back is worth it.'
const ANY_PRICE = 'Custos has no price for this, but it is so at any likely one.'
const NEARLY_ALL = 'Do not sign it unless you mean to move nearly everything.'

function tooLittle({ names, out }: Context, owner: string, asset: string, amount: bigint, balance: bigint): void {
  fails(out, 'insufficient balance', 'insufficient_balance', `${amount} units of ${asset} leave, and ${owner} can spend ${balance}.`, `This needs ${names.amount(asset, amount)}, which is more than ${names.account(owner)} can spend. It would fail now, but a signed request can still go through later if more comes in.`)
}

/** What is gone in the end of one balance or of the shares of one pool. */
function sourceFlow(ctx: Context, trail: Trail, source: Source, isAtAnyPrice: boolean): void {
  const { out } = ctx
  const { kind, owner, asset, drawn } = source
  // An issuer can make as much of its own asset as it likes.
  if (kind === 'asset' && issuerOf(asset) === owner) return
  const [balance, gone] = [trail.balanceOf(source), goneOf(source)]
  if (balance === undefined) {
    out.gaps.push({ kind: 'balance', subject: asset })
    if (gone > 0n && ctx.skipped.has(owner)) ctx.unseen.add(owner)
    return
  }
  const free = trail.freeOf(source) ?? 0n
  if (kind === 'asset' && drawn > free && !trail.isOpen(owner, asset)) tooLittle(ctx, owner, asset, drawn, free)
  if (balance < (kind === 'asset' ? dustOf(asset) : 1n)) return
  const amount = drawn > gone ? drawn : gone
  const percent = shareOf(amount, balance)
  const loose = looseLoss(trail, source, gone)
  const nearlyAll = isAtAnyPrice ? `${ANY_PRICE} ${NEARLY_ALL}` : NEARLY_ALL
  if (loose?.isLost && shareOf(gone, balance) < DRAIN_PERCENT) {
    const [message, explanation] = flowText(ctx, source, loose.amount, loose.percent, true)
    const note = loose.isKnown ? 'That counts what the changed offers give back.' : 'The transaction also changes an open offer, and Custos cannot tell how much of your funds that gives back.'
    out.reasons.push(reason('balance_drain', 'danger', message, `${explanation} ${note} ${nearlyAll}`))
  } else if (shareOf(gone, balance) >= DRAIN_PERCENT) {
    const [message, explanation] = flowText(ctx, source, amount, percent)
    out.reasons.push(reason('balance_drain', 'danger', message, `${explanation} ${source.isUnpaid ? UNPAID : 'That looks like a drain.'} ${nearlyAll}`))
  } else if (percent >= LARGE_PERCENT) {
    const [message, explanation] = flowText(ctx, source, amount, percent)
    out.reasons.push(reason('large_outflow', 'warn', message, `${explanation} Make sure that is what you intend.`))
  } else if (loose) {
    const [message, explanation] = flowText(ctx, source, loose.amount, loose.percent, true)
    out.reasons.push(reason('large_outflow', 'warn', message, `${explanation} ${UNPAID} Some or all of it can be in the offer already that this changes. Make sure that is what you intend.`))
  }
}

/**
 * A loss of nearly everything outside of offers, in a transaction that changes some. It is the same loss when the offers stay
 * as they are. `isLost`: also without what a changed offer takes for something unknown, as that can have been in it before, and
 * with what the changed offers give back where Custos could read them.
 */
function looseLoss(trail: Trail, source: Source, gone: bigint): { amount: bigint; percent: bigint; isLost: boolean; isKnown: boolean } | null {
  const { asset, sent, turned, passed, lost, repriced } = source
  const loose = trail.looseOf(source)
  if (loose === undefined || loose < dustOf(asset)) return null
  // When everything stays in the account, the terms of its trades only count when they are far off.
  const all = passed > 0n || sent > repriced || (turned > 0n && shareOf(lost, turned) >= DRAIN_PERCENT) ? gone : sent
  const sure = all > repriced ? all - repriced : 0n
  const given = trail.givenOf(source)
  const isLost = shareOf(sure, loose + given.amount) >= DRAIN_PERCENT
  if (isLost) return { amount: sure, percent: shareOf(sure, loose + given.amount), isLost, isKnown: given.isAll }
  return repriced > 0n && shareOf(all, loose) >= DRAIN_PERCENT ? { amount: all, percent: shareOf(all, loose), isLost, isKnown: given.isAll } : null
}

/** The facts, and the same for the user: what leaves, and where it or what it was turned into ends up. */
function flowText({ facts, names }: Context, source: Source, amount: bigint, percent: bigint, isLoose = false): [message: string, explanation: string] {
  const { kind, owner, asset, claimed, sent, turned, passed, lost, isTurned, isMerged, isUnpaid } = source
  const [ids, more] = [[...source.to].slice(0, 3), source.to.size > 3 ? ' and others' : '']
  const listOf = (show: (id: string) => string) => `${ids.map(show).join(', ')}${more}`
  /** How much of what came out of it, or back for it, is gone again. */
  const all = shareOf(passed + lost, turned > 0n ? turned : 1n) >= DRAIN_PERCENT ? 'what' : 'a part of what'
  const goes = (verb: string): [string, string] => (ids.length > 0 ? [`${all} ${verb} is sent on to ${listOf((id) => id)}`, `sends ${all} ${verb} on to ${listOf((id) => names.account(id))}`] : [`${all} ${verb} leaves again`, `lets ${all} ${verb} leave again`])
  const moves = facts.moves.filter((move) => move.owner === owner && move.asset === asset)
  const [inPools, inTrades] = ['pool', 'trade'].map((name) => facts.moves.some((move) => move.owner === owner && move.kind === name))
  const isLost = lost * 2n > turned ? `. The terms of the ${inPools && inTrades ? 'trades and deposits' : inPools ? 'deposits' : 'trades'} allow most of it to be lost on the way` : ''
  if (kind === 'pool') {
    const [message, text] = goes('comes out')
    return [`Shares of ${owner} in the liquidity pool ${asset} are taken out, and ${message}. That is ${percent}% of what the account has there.`,
      `This takes shares out of the liquidity pool ${shortId(asset)}, and then ${text}. That is ${percent}% of what ${names.holds(owner)} there${isLost}.`]
  }
  const [units, text] = [`${amount} units of ${asset} (${percent}% of the balance${isLoose ? ' outside of offers' : ''})`, names.amount(asset, amount)]
  if (isMerged && passed > 0n) {
    const [on, onTo] = ids.length > 0 ? [` to ${listOf((id) => id)}`, ` to ${listOf((id) => names.account(id))}`] : ['', '']
    return [`The transaction closes ${owner}, and ${units} go on from there${on}.`, `This closes ${names.whose(owner)}, and then ${text} that was in it goes on${onTo}.`]
  }
  const what = `${text}, ${percent}% of what ${names.holds(owner)}${isLoose ? ' outside of offers' : ''}${claimed > 0n ? ', counting what this claims' : ''}`
  if (isTurned && passed > 0n && !isUnpaid) {
    const [message, onward] = goes('comes back')
    return [`${units} leave ${owner}${sent > 0n ? ', in part directly' : ''}, and ${message}.`,
      `This takes ${what}. It turns ${sent > 0n ? 'some of that' : 'that'} into something else, and then ${onward}${sent > 0n ? '. The rest is sent out directly' : ''}.`]
  }
  const message = `${units} leave ${owner}.`
  if (moves.length > 0 && moves.every((move) => move.kind === 'pool')) return [message, `This puts ${what}, into a liquidity pool${isUnpaid ? ' with an asset Custos does not know. Whoever issues that can make more of it and take yours out' : ''}${isLost}.`]
  const isTrade = !isUnpaid && isTurned && turned > claimed
  return [message, `This sends out ${what}${isTrade ? `, ${sent > 0n ? 'partly ' : ''}in exchange for something else${isLost}` : ''}.`]
}

/** What brings something in that was past a limit, when the account also sends something that could be it. */
function unreadFlow(ctx: Context, { sources, unread }: Trail): void {
  const { facts, skipped, unseen } = ctx
  for (const [owner, items] of unread) {
    const isShort = sources.some((source) => source.kind === 'asset' && source.owner === owner && goneOf(source) > 0n && source.drawn > (holdsOf(ctx, owner, source.asset) ?? 0n))
    const isSending = facts.moves.some((move) => move.owner === owner && move.kind === 'sent')
    for (const { kind, id } of items) if (skipped.has(id) && kind !== 'other' && (kind === 'claim' ? isShort : isSending)) unseen.add(id)
  }
}

function spreadRules({ facts, names, out }: Context, trail: Trail | null): void {
  const outgoing = facts.moves.filter((move) => move.kind === 'sent' && move.to !== null)
  const places = new Set(outgoing.map((move) => move.to!))
  // Something small that comes back does not make a trade of a sweep, and neither does trading everything into one asset first.
  const swept = [...facts.moves, ...facts.allowed].filter((move) => move.to !== null)
  const followed = (trail?.sources ?? []).filter((source) => source.to.size > 0 && trail!.balanceOf(source) !== 0n)
  const ways: [assets: Set<string>, takers: Set<string>][] = [
    [new Set(swept.map((move) => move.asset)), new Set(swept.map((move) => move.to!))],
    [new Set(followed.map((source) => source.asset)), new Set(followed.flatMap((source) => [...source.to]))],
  ]
  const sweep = ways.find(([assets, takers]) => assets.size >= SWEEP_AT && takers.size * 2 <= assets.size)
  if (sweep) {
    const [assets, takers] = sweep
    const where = takers.size === 1 ? `one account, ${names.account([...takers][0]!)}` : `only ${takers.size} accounts`
    out.reasons.push(reason('asset_sweep', 'danger', `${assets.size} different assets leave the account toward ${where}.`, `This moves ${assets.size} different assets to ${where}. That is what a wallet drainer does.`))
  } else if (places.size >= MANY_RECIPIENTS) {
    out.reasons.push(reason('stellar_many_recipients', 'warn', `The transaction pays ${places.size} different accounts.`, `This pays ${places.size} different accounts at once. Make sure you know every one of them.`))
  }
}
