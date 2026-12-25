import { isKnownAsset, XLM } from './assets'
import { balanceKey, dustOf, holdsOf, type Context } from './context'
import { isKept, ownerOf, type Side, type Trade } from './facts'
import { certainOf, depositCost, FULL, hasLowMinimum, marketOf, mostTaken, withdrawalShift } from './pools'
import { isCovered, keptBy, leftOf, WHOLE } from './worth'

/**
 * Follows funds through the operations of a transaction, in their order. What a trade, a pool, a claim or a closed account
 * brings in still belongs to the balance it came from, so sending it away counts against that balance. Whatever cannot be
 * known for sure, such as whether an offer is taken, is counted the way that is worse for the owner.
 */

/** Something an account had before the transaction. */
export interface Source {
  kind: 'asset' | 'pool'
  owner: string
  /** The asset or the id of the pool. */
  asset: string
  /** Added to it by claimable balances, which were put aside for the owner before. */
  claimed: bigint
  /** Taken out of it, for whatever. An offer may take nothing, so `spent` is what is taken for certain. Below zero when more may come back. */
  drawn: bigint
  spent: bigint
  /** Gone at once, or for something that Custos does not know to be worth it. */
  sent: bigint
  isUnpaid: boolean
  /** Turned into something else first, and how much of that left later or was lost to the terms of the trades. */
  turned: bigint
  passed: bigint
  lost: bigint
  /** Of `sent`, what offers took that were there before and are changed. Some or all of it can have been in them already. */
  repriced: bigint
  isTurned: boolean
  /** The account it belonged to was closed, and another one of the signer got it. */
  isMerged: boolean
  /** Whoever got it, or most of what it was turned into. */
  to: Set<string>
}

/** What of a source is gone in the end. */
export const goneOf = ({ sent, turned, passed, lost }: Source): bigint => sent + (passed + lost < turned ? passed + lost : turned)

/** A claimable balance, a pool, or an account that is closed. `other`: that account is not one of the signer. */
export interface Unread {
  kind: 'claim' | 'pool' | 'account' | 'other'
  id: string
}

export interface Trail {
  sources: Source[]
  /** What the source held before, with what changed offers give back for certain. Undefined when it could not be read. */
  balanceOf: (source: Source) => bigint | undefined
  /** What can leave a balance, with what changed offers can give back. */
  freeOf: (source: Source) => bigint | undefined
  /**
   * What the source held outside of offers, when the transaction changes offers that were there before. Nobody can tell how
   * much these give back, so a loss that takes all of this counts like one next to offers that stay as they are.
   */
  looseOf: (source: Source) => bigint | undefined
  /** What changed offers give back of the asset for certain. `isAll`: every one of them could be read. */
  givenOf: (source: Source) => { amount: bigint; isAll: boolean }
  /** Whether an account may get more of an asset than is certain. */
  isOpen: (owner: string, asset: string) => boolean
  /** What brings in something Custos could not read, by the account that gets it. */
  unread: ReadonlyMap<string, Unread[]>
  /** What trades brought in and what was sent on, by asset. */
  passedOn: Map<string, bigint>
}

interface Part {
  /** How many units of a pot can come from the source. 0 when nobody can tell, and then any unit can be all of it. */
  units: bigint
  /** How much of the source that is. */
  amount: bigint
  /**
   * The amount is the most it can be, and this is what the units stand for. It is less when the rest can still be in a pool, and
   * then few units for a lot of the source are no loss. All of the amount when it is not set.
   */
  known?: bigint
}
const knownOf = ({ amount, known }: Part): bigint => (known === undefined || known > amount ? amount : known)
type Parts = [source: Source, part: Part][]
/** More different rates than this, and the two that are closest become one. */
const PART_CAP = 16

/** What a source paid for something of which more can arrive than is certain. */
interface Maker {
  /** What arrives for certain. */
  units: bigint
  /** How much of the source paid for it, and how much of that counts as lost already. */
  amount: bigint
  lost: bigint
  /** How much of it went on in units beyond the certain ones. */
  paid: bigint
}

/** What the transaction itself brought to an account, of one asset. */
interface Pot {
  /** What arrives for certain, less what is used up. Each unit of it pays for one thing only. */
  sure: bigint
  /** What offers and deposits may have used up. It can still be there, when nobody takes the offer. */
  held: bigint
  /** All of that, with what may arrive. */
  total: bigint
  traded: bigint
  /**
   * What each source made, by how much of it a unit is. They stay apart, so that an offer that asks for far too much, and that
   * nobody takes, cannot make what a real trade brings in look like little.
   */
  parts: Map<Source, Part[]>
  makers: Map<Source, Maker>
  /** Units used up that neither the account had nor the transaction brings in for certain. */
  over: bigint
  /** All that ever came in, whatever happened to it. */
  came: bigint
}
const emptyPot = (): Pot => ({ sure: 0n, held: 0n, total: 0n, traded: 0n, parts: new Map(), makers: new Map(), over: 0n, came: 0n })

/** What a source put into one side of a pool. */
interface Fed {
  /** The units that went in at most, and how much of the source they were. */
  units: bigint
  amount: bigint
  /** How much of it the units on this side stand for. */
  known: bigint
  /** What the price of the deposits can have turned into the other side, and what it can have lost. `charged`: counted as lost. */
  moved: bigint
  lost: bigint
  charged: bigint
  /** What withdrawals showed to be neither of the two. */
  freed: bigint
}

/** What the deposits of an account put into a pool, by side. */
interface Stake {
  /** Units of the first asset for one of the second. */
  market: number | null
  /** The most that can have gone in, and what is certain to have come out again. */
  into: [bigint, bigint]
  back: [bigint, bigint]
  fed: [Map<Source, Fed>, Map<Source, Fed>]
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const most = (a: bigint, b: bigint): bigint => (a > b ? a : b)
const above = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n)
const roundUp = (a: bigint, b: bigint): bigint => (a + b - 1n) / b
const sumOf = (parts: Part[]): bigint => parts.reduce((total, { amount }) => total + amount, 0n)

/** Those first of which a unit is most of the source. */
const byShare = (parts: Part[]): Part[] => [...parts].sort((a, b) => Number(b.amount * a.units > a.amount * b.units) - Number(a.amount * b.units > b.amount * a.units))

/** Up to a number of units, those first that are most of the source. */
function firstOf(parts: Part[], units: bigint): Part[] {
  const found: Part[] = []
  for (const part of byShare(parts)) {
    const { units: all, amount } = part
    const some = least(all, units)
    units -= some
    // Any unit can be all of it, so there can always be more.
    if (all === 0n) found.push(part)
    else if (some > 0n) found.push({ units: some, amount: roundUp(amount * some, all), known: (knownOf(part) * some) / all })
  }
  return found
}

/** Two parts are one when a unit of them is about as much of the source, up to 1%. */
const isSame = (a: Part, b: Part): boolean => {
  const [x, y] = [a.amount * b.units, b.amount * a.units]
  return (a.units === 0n) === (b.units === 0n) && (x > y ? x - y : y - x) * 100n <= (x > y ? x : y)
}

function addTo(parts: Part[], part: Part): Part[] {
  if (part.amount === 0n) return parts
  const old = parts.find((item) => isSame(item, part))
  const all = [...parts.filter((item) => item !== old), old ? { units: old.units + part.units, amount: old.amount + part.amount, known: knownOf(old) + knownOf(part) } : part]
  return all.length > PART_CAP ? joinClosest(all) : all
}

/** Counts both like the one of which a unit is more of the source. */
function joinClosest(parts: Part[]): Part[] {
  const [open, known] = [parts.filter(({ units }) => units === 0n), byShare(parts.filter(({ units }) => units > 0n))]
  const gap = (i: number) => Number(known[i]!.amount * known[i + 1]!.units) / Number(known[i + 1]!.amount * known[i]!.units)
  let at = 0
  for (let i = 1; i + 1 < known.length; i++) if (gap(i) < gap(at)) at = i
  const [more, less] = [known[at]!, known[at + 1]!]
  const amount = more.amount + less.amount
  return [...open, ...known.slice(0, at), { units: (amount * more.units) / more.amount, amount, known: knownOf(more) + knownOf(less) }, ...known.slice(at + 2)]
}

/** Any trade brings in a little more than its minimum. Up to this part of what the others bring in, it can be from them. */
const SLACK = 5n

/** How much of the source left with units beyond the certain ones. What the terms seemed to lose was in them. */
function paidOver({ units, amount, lost }: Maker, { over, came }: Pot): bigint {
  const more = above(over, above(came, units) / SLACK)
  return more === 0n ? 0n : above((amount * more) / (units + more), lost)
}

/** Null for a contract call. That has to be alone, and its simulation says what comes back. */
export function followFunds(ctx: Context): Trail | null {
  const { input, facts, accounts, pools, claims, offers, now } = ctx
  const { tx } = input.envelope
  if (tx.operations.some((op) => op.type === 'invoke_host_function')) return null
  const { isMine } = facts
  const sources = new Map<string, Source>()
  const pots = new Map<string, Pot>()
  const open = new Set<string>()
  const unread = new Map<string, Unread[]>()
  const passedOn = new Map<string, bigint>()
  /** Accounts that change an offer they made before, which can give back what it held. */
  const freed = new Set(tx.operations.flatMap((op) => ((op.type === 'manage_sell_offer' || op.type === 'manage_buy_offer') && op.offerId > 0n ? [ownerOf(input, op)] : [])))
  const lockedOf = (owner: string, asset: string): bigint => {
    const state = accounts.get(owner)
    return state?.kind === 'ok' ? state.value.locked.get(asset) ?? 0n : 0n
  }
  const freeOf = ({ owner, asset }: Pick<Source, 'owner' | 'asset'>): bigint | undefined => {
    const free = holdsOf(ctx, owner, asset)
    return free === undefined ? undefined : free + (freed.has(owner) ? lockedOf(owner, asset) : 0n)
  }

  const sourceId = (kind: Source['kind'], owner: string, asset: string) => `${kind}|${balanceKey(owner, asset)}`
  const sourceOf = (kind: Source['kind'], owner: string, asset: string): Source => {
    const id = sourceId(kind, owner, asset)
    const found = sources.get(id) ?? { kind, owner, asset, claimed: 0n, drawn: 0n, spent: 0n, sent: 0n, isUnpaid: false, turned: 0n, passed: 0n, lost: 0n, repriced: 0n, isTurned: false, isMerged: false, to: new Set<string>() }
    sources.set(id, found)
    return found
  }
  const potOf = (owner: string, asset: string): Pot => {
    const id = balanceKey(owner, asset)
    const found = pots.get(id) ?? emptyPot()
    pots.set(id, found)
    return found
  }
  /** What is left of a source after the terms so far. */
  const remains = ({ turned, lost }: Source): bigint => above(turned, lost)
  /** Counts what one step loses. The same can be in more than one part, so it is never more than the worst part of what is left. */
  const lose = (items: [source: Source, amount: bigint, lost: bigint][]) => {
    for (const source of new Set(items.map(([item]) => item))) {
      const [own, all] = [items.filter(([item, amount]) => item === source && amount > 0n), remains(source)]
      const most = own.reduce((worst, [, amount, lost]) => (lost * worst[0] > worst[1] * amount ? [amount, lost] as const : worst), [1n, 0n] as readonly [bigint, bigint])
      source.lost += least(own.reduce((total, [, , lost]) => total + lost, 0n), roundUp(all * most[1], most[0]))
    }
  }
  const put = (owner: string, asset: string, units: bigint, parts: Parts = [], { isSure = true, isTraded = false } = {}) => {
    const pot = potOf(owner, asset)
    pot.total += units
    pot.came += units
    if (isSure) pot.sure += units
    if (isTraded) pot.traded += units
    const losses: Parameters<typeof lose>[0] = []
    for (const [source, part] of parts) {
      const { units: some, amount } = part
      if (amount === 0n) continue
      const isHome = source.kind === 'asset' && source.owner === owner && source.asset === asset
      // Back in the same asset, the units alone say what the trades cost, also without a price.
      const left = isHome && isTraded && some > 0n ? least(some, amount) : amount
      losses.push([source, amount, above(knownOf(part), left)])
      // What may come back to where it was counts as if it had not left.
      if (isHome && !isSure) source.spent -= left
      else pot.parts.set(source, addTo(pot.parts.get(source) ?? [], { units: isHome ? least(some, left) : some, amount: left, known: least(knownOf(part), left) }))
    }
    lose(losses)
  }
  /** Remembers who paid for something that can be more than what is certain. */
  const made = (owner: string, asset: string, source: Source, units: bigint, amount: bigint, lost = 0n) => {
    const { makers } = potOf(owner, asset)
    const old = makers.get(source) ?? { units: 0n, amount: 0n, lost: 0n, paid: 0n }
    makers.set(source, { ...old, units: old.units + units, amount: old.amount + amount, lost: old.lost + lost })
  }
  /**
   * What a number of units can be made of: `own` was there before, and the rest came in. Each source is taken to be spent
   * first, because nobody can say which units are which. `stays`: they may still be there afterwards.
   */
  const take = (owner: string, asset: string, units: bigint, stays = false): { own: bigint; parts: Parts; traded: bigint } => {
    const [pot, home] = [potOf(owner, asset), sources.get(sourceId('asset', owner, asset))]
    const covered = least(units, pot.sure)
    // An offer may have used these up already. Then the same number of units leaves the balance, as long as it has them.
    const again = least(units - covered, pot.held)
    const before = units - covered - again
    const free = freeOf({ owner, asset })
    const instead = free === undefined ? again : least(again, above(free, (home?.spent ?? 0n) + before))
    const own = before + instead
    const taken = { own, parts: [] as Parts, traded: least(units, pot.traded) }
    if (units === 0n) return taken
    // Only what came out of the pot is gone from it. What the balance pays for leaves the pot as it is.
    const rest = above(pot.total, covered + again - instead)
    for (const [source, parts] of pot.parts) {
      // What leaves the balance does not come out of the same balance a second time. And what may be in two places at once is
      // still there only once, so nothing is more of a source than what is left of it.
      for (const part of firstOf(parts, source === home ? units - own : units)) taken.parts.push([source, { ...part, amount: least(part.amount, remains(source)) }])
      if (!stays) pot.parts.set(source, firstOf(parts, rest))
    }
    // The account does not have that many, so more came in than is certain, and whatever paid for that is in it.
    const over = free === undefined ? 0n : above(own, above(free, home?.spent ?? 0n))
    pot.over += over
    for (const [source, maker] of over > 0n ? pot.makers : []) {
      const all = paidOver(maker, pot)
      if (source === home || all <= maker.paid) continue
      // The certain units that go with them stand for some of the same.
      const others = sumOf(taken.parts.flatMap(([item, part]) => (item === source ? [part] : [])))
      const more = least(above(all - maker.paid, others), above(remains(source), others))
      maker.paid = all
      if (more > 0n) taken.parts.push([source, { units: over, amount: more }])
    }
    pot.sure -= covered
    if (stays) pot.held += covered
    else Object.assign(pot, { total: rest, held: pot.held - (again - instead), traded: least(pot.traded, rest) })
    return taken
  }
  /**
   * How much of some units the balance itself can still give. The rest is more than a trade had to bring in, and must not be
   * charged to the balance, or what comes back to it later would seem to be gone already.
   */
  const givenBy = (source: Source, units: bigint): bigint => {
    const free = freeOf(source)
    return free === undefined ? units : least(units, above(free, source.spent))
  }
  /** `isUnpaid`: something comes back that does not make up for it. `isChange`: an offer that was there before takes it. */
  const send = (owner: string, asset: string, to: string | null, amount: bigint, { stays = false, isUnpaid = false, isChange = false } = {}) => {
    if (amount === 0n || to === owner) return
    const all = new Map([...potOf(owner, asset).parts].map(([source, parts]) => [source, sumOf(parts)]))
    const { own, parts, traded } = take(owner, asset, amount, stays)
    if (own > 0n) {
      const source = sourceOf('asset', owner, asset)
      source.drawn += own
      source.sent += own
      if (!stays) source.spent += givenBy(source, own)
      if (isChange) source.repriced += own
      source.isUnpaid ||= isUnpaid
      if (to !== null) source.to.add(to)
    }
    for (const source of new Set(parts.map(([item]) => item))) {
      const passed = sumOf(parts.flatMap(([item, part]) => (item === source ? [part] : [])))
      source.passed += passed
      source.isUnpaid ||= isUnpaid
      if (to !== null && passed * 2n >= (all.get(source) ?? 0n)) source.to.add(to)
    }
    // What another trade takes is on the other side of that trade already.
    if (traded > 0n && !isUnpaid) passedOn.set(asset, (passedOn.get(asset) ?? 0n) + traded)
  }
  /** Takes something out to turn it into something else, and says what that is made of. */
  const turn = (owner: string, asset: string, amount: bigint, stays: boolean): Parts => {
    const { own, parts } = take(owner, asset, amount, stays)
    for (const [source] of parts) source.isTurned = true
    if (own === 0n) return parts
    const source = sourceOf('asset', owner, asset)
    // Beyond what the account had, it can only be something that a step before brings in, and that is followed already.
    const part = givenBy(source, own)
    source.isTurned = true
    source.drawn += own
    source.turned += part
    if (!stays) source.spent += part
    return part > 0n ? [...parts, [source, { units: part, amount: part }]] : parts
  }
  const areFair = new Map<string, boolean>()
  const markets = new Map<string, number | null>()
  /** Back into the same asset, the units say what it costs, whatever the asset is. */
  const isBack = (trade: Trade): boolean => trade.out[0]!.asset === trade.back[0]!.asset
  /** One bad trade of an asset spoils the others, as two trades can be one. */
  const isFair = (owner: string, asset: string): boolean => {
    const id = balanceKey(owner, asset)
    const known = areFair.get(id) ?? facts.trades.every((trade) => trade.owner !== owner || trade.to !== owner || trade.out[0]!.asset !== asset || isBack(trade) || isCovered(ctx, trade, asset))
    areFair.set(id, known)
    return known
  }
  const swap = (owner: string, trade: Trade, { isSure = true, isChange = false, isMost = false } = {}) => {
    const [give, get] = [trade.out[0]!, trade.back[0]!]
    open.add(balanceKey(owner, get.asset))
    const parts: Parts = []
    if (isBack(trade) || isFair(owner, give.asset)) {
      const kept = keptBy(ctx, trade)
      const isOpen = !isBack(trade) && !ctx.values.has(trade)
      const losses: Parameters<typeof lose>[0] = []
      for (const [source, part] of turn(owner, give.asset, give.amount, !isSure)) {
        const [{ units, amount }, known] = [part, knownOf(part)]
        const back = (get.amount * units) / give.amount
        const apart = isOpen && back > 0n && known > 0n ? known - leftOf(ctx, source.kind === 'pool' ? pools.get(source.asset) ?? [] : [source.asset], known, { asset: get.asset, amount: back }) : 0n
        const left = least(amount - apart, (amount * kept) / WHOLE)
        losses.push([source, amount, amount - left])
        parts.push([source, { units: back, amount: left, known: least(known - apart, (known * kept) / WHOLE) }])
        // A price says how much can arrive, and the terms are judged by that.
        if (isOpen) made(owner, get.asset, source, back, amount, amount - left)
      }
      lose(losses)
      // The amount is the most it takes. What the terms seem to lose may still be there, and can be spent again.
      const home = sources.get(sourceId('asset', owner, give.asset))
      if (isMost && home) home.spent -= give.amount - (give.amount * kept) / WHOLE
    } else send(owner, give.asset, null, give.amount, { stays: !isSure, isUnpaid: true, isChange })
    put(owner, get.asset, get.amount, parts, { isSure, isTraded: true })
  }
  const miss = (owner: string, kind: Unread['kind'], id: string) => unread.set(owner, [...(unread.get(owner) ?? []), { kind, id }])
  /** Shares are followed as two halves, because each one gives another asset back. */
  const half = (pool: string, side: number) => `pool:${pool}/${side}`
  const stakes = new Map<string, Stake>()
  const stakeOf = (owner: string, pool: string): Stake => {
    const id = balanceKey(owner, `pool:${pool}`)
    const found = stakes.get(id) ?? { market: null, into: [0n, 0n], back: [0n, 0n], fed: [new Map(), new Map()] }
    stakes.set(id, found)
    return found
  }
  /** How much of a source comes back with some units, by what it put into that side of the pool. */
  const fedTo = (fed: Fed | undefined, units: bigint): bigint => (fed === undefined ? 0n : units < fed.units ? (fed.known * units) / fed.units : fed.known)
  /**
   * A deposit is judged by the worst price it accepts. The withdrawals can show that it was not that bad: no more of a side can
   * be lost, or have turned into the other one, than what went in at most and is not certain to have come out.
   */
  const settle = (owner: string, pool: string, { into, back, fed }: Stake) => {
    for (const side of [0, 1]) {
      const short = above(into[side]!, back[side]!)
      for (const [source, item] of fed[side]!) {
        if (item.units === 0n) continue
        const missing = roundUp(item.amount * least(short, item.units), item.units)
        const lost = least(item.lost, missing)
        const moved = least(item.moved, missing - lost)
        const [home, away] = [item.lost - lost + item.moved - moved, item.moved - moved]
        if (home === 0n) continue
        source.lost -= above(item.charged, lost)
        const { parts } = potOf(owner, half(pool, 1 - side))
        parts.set(source, addTo([], { units: 0n, amount: above(sumOf(parts.get(source) ?? []), away) }))
        Object.assign(item, { moved, lost, charged: least(item.charged, lost), freed: item.freed + home })
      }
    }
  }

  for (const op of tx.operations) {
    const owner = ownerOf(input, op)
    const mine = isMine(owner)
    switch (op.type) {
      case 'create_account':
      case 'payment': {
        const [to, asset] = op.type === 'payment' ? [op.to.id, op.asset] : [op.to, XLM]
        if (mine) send(owner, asset, to, op.amount)
        if (to !== owner && isMine(to)) put(to, asset, op.amount)
        break
      }
      case 'path_payment_strict_send':
      case 'path_payment_strict_receive':
        if (op.to.id !== owner) {
          if (mine) send(owner, op.sendAsset, op.to.id, op.sendAmount)
          if (isMine(op.to.id)) put(op.to.id, op.destAsset, op.destAmount)
        } else if (mine) swap(owner, facts.tradeOf.get(op)!, { isMost: op.type === 'path_payment_strict_receive' })
        break
      case 'manage_sell_offer':
      case 'manage_buy_offer':
      case 'create_passive_sell_offer': {
        const trade = facts.tradeOf.get(op)
        if (mine && trade) swap(owner, trade, { isSure: false, isChange: op.type !== 'create_passive_sell_offer' && op.offerId > 0n })
        break
      }
      case 'create_claimable_balance':
        if (mine && !isKept(op, owner, now)) send(owner, op.asset, op.claimants.find((item) => item.id !== owner)?.id ?? null, op.amount)
        break
      case 'claim_claimable_balance': {
        if (!mine) break
        const found = claims.get(op.id)
        if (found) {
          const source = sourceOf('asset', owner, found.asset)
          source.claimed += found.amount
          source.turned += found.amount
          put(owner, found.asset, found.amount, [[source, { units: found.amount, amount: found.amount }]])
        } else miss(owner, 'claim', op.id)
        break
      }
      case 'liquidity_pool_withdraw': {
        if (!mine) break
        const pool = pools.get(op.pool)
        if (!pool) {
          miss(owner, 'pool', op.pool)
          break
        }
        const source = sourceOf('pool', owner, op.pool)
        // Beyond the shares the account had, they are from a deposit before, and what paid for that is followed already.
        const shares = holdsOf(ctx, owner, `pool:${op.pool}`)
        const own = shares === undefined ? op.amount : least(op.amount, above(shares, source.spent))
        source.spent += own
        const stake = stakeOf(owner, op.pool)
        if (op.amount > own && stake.market !== null) {
          // More than what went in so far came from the other side, and says nothing about a deposit after this.
          for (const side of [0, 1]) stake.back[side] = least(stake.back[side]! + certainOf(op, op.amount - own, side, stake.market), stake.into[side]!)
          settle(owner, op.pool, stake)
        }
        const halves = pool.map((_, side): Parts => {
          const { parts } = take(owner, half(op.pool, side), op.amount)
          source.turned += own
          return own > 0n ? [...parts, [source, { units: own, amount: own }]] : parts
        })
        for (const [side, asset] of pool.entries()) {
          const minimum = side === 0 ? op.minA : op.minB
          // With a minimum far below what comes, any of it can be all of it.
          const parts = halves[side]!.map(([item, { units, amount }]): Parts[number] => [item, { units: hasLowMinimum(op) ? 0n : (minimum * (units === 0n ? op.amount : units)) / op.amount, amount, known: units === 0n ? fedTo(stake.fed[side]!.get(item), minimum) : amount }])
          // Some of the other side can have turned into this one. The other side still counts in full, as nobody can tell.
          // That includes what `settle` gave back to it, as the pool can have moved after the deposit.
          const shift = withdrawalShift(ctx, op, pool, 1 - side)
          for (const item of new Set(halves[1 - side]!.map(([from]) => from))) {
            const moved = ((sumOf(halves[1 - side]!.flatMap(([from, part]) => (from === item ? [part] : []))) + (stake.fed[1 - side]!.get(item)?.freed ?? 0n)) * shift) / FULL
            const same = parts.find(([from]) => from === item)
            if (same) same[1] = { ...same[1], amount: same[1].amount + moved }
            else parts.push([item, { units: hasLowMinimum(op) ? 0n : minimum, amount: moved, known: 0n }])
          }
          // Units that are certain to come back on the side they went in on are what they were, whatever the price was.
          // How many of them come is only certain up to the minimum, as somebody can move the pool in the same transaction.
          for (const entry of parts) {
            const [[item, part], fed] = [entry, stake.fed[side]!.get(entry[0])]
            if (stake.market === null || fed === undefined || fed.units === 0n) continue
            const all = fed.freed + sumOf(halves.flat().flatMap(([from, one]) => (from === item ? [one] : [])))
            const certain = part.units === 0n ? 0n : least((fed.amount * least(minimum, fed.units)) / fed.units, all)
            const amount = most(part.amount + fed.freed, certain)
            if (amount > part.amount) entry[1] = { units: part.units, amount, known: most(knownOf(part), certain) }
          }
          put(owner, asset, minimum, parts)
          for (const [item, { units, amount }] of parts) if (units > 0n) made(owner, asset, item, units, amount)
          open.add(balanceKey(owner, asset))
        }
        break
      }
      case 'liquidity_pool_deposit': {
        const pool = pools.get(op.pool)
        if (!mine || !pool) break
        const market = markets.get(op.pool) ?? marketOf(ctx, pool, tx.operations.flatMap((other) => (other.type === op.type && other.pool === op.pool && isMine(ownerOf(input, other)) ? [other] : [])))
        markets.set(op.pool, market)
        const stake = stakeOf(owner, op.pool)
        stake.market = market
        for (const side of [0, 1]) stake.into[side]! += mostTaken(op, side)
        for (const [side, asset] of pool.entries()) {
          // Whoever issues the other asset can make more of it and take this one out, so this is like a trade for it.
          if (isKnownAsset(asset) && pool.some((item) => !isKnownAsset(item))) {
            send(owner, asset, null, mostTaken(op, side), { stays: true, isUnpaid: true })
            continue
          }
          // The pool can take less than this, and nobody knows how many shares it gives.
          const parts = turn(owner, asset, mostTaken(op, side), true)
          const cost = depositCost(op, side, market)
          const fed = stake.fed[side]!
          const before = new Map(parts.map(([source]) => [source, source.lost]))
          const losses: Parameters<typeof lose>[0] = []
          for (const [source, part] of parts) {
            const { units, amount } = part
            const [lost, moved] = [(amount * cost.lost) / FULL, (amount * cost.moved) / FULL]
            losses.push([source, amount, lost])
            const old = fed.get(source) ?? { units: 0n, amount: 0n, known: 0n, moved: 0n, lost: 0n, charged: 0n, freed: 0n }
            const known = old.known + (knownOf(part) * (FULL - cost.lost - cost.moved)) / FULL
            // When any unit can be all of it, a single one that is missing can be as well.
            fed.set(source, units === 0n ? { ...old, known } : { ...old, known, units: old.units + units, amount: old.amount + amount, moved: old.moved + moved, lost: old.lost + lost })
            put(owner, half(op.pool, side), 0n, [[source, { units: 0n, amount: amount - lost - moved }]], { isSure: false })
            put(owner, half(op.pool, 1 - side), 0n, [[source, { units: 0n, amount: moved }]], { isSure: false })
          }
          lose(losses)
          for (const [source, lost] of before) {
            const item = fed.get(source)
            if (item) item.charged = least(item.charged + source.lost - lost, item.lost)
          }
        }
        break
      }
      case 'account_merge': {
        const to = op.to.id
        if (to === owner || !isMine(to)) break
        const state = accounts.get(owner)
        if (!mine || state?.kind !== 'ok') {
          miss(to, mine ? 'account' : 'other', owner)
          break
        }
        const source = sourceOf('asset', owner, XLM)
        const [rest, pot] = [above(state.value.balance, source.spent), potOf(owner, XLM)]
        // What offers of the account may have used up only arrives when nobody took them.
        const offered = least(rest, above(source.drawn, source.spent))
        source.turned += rest
        source.isMerged = true
        put(to, XLM, rest + pot.total, [...[...pot.parts].flatMap(([item, parts]) => parts.map((part): Parts[number] => [item, part])), [source, { units: rest, amount: rest }]], { isSure: false })
        const got = potOf(to, XLM)
        for (const [item, { units, amount, lost }] of pot.makers) made(to, XLM, item, units, amount, lost)
        got.sure += pot.sure + rest - offered
        got.held += pot.held + offered
        // Nothing is left, also when the account is made again.
        pots.delete(balanceKey(owner, XLM))
        source.spent += rest
      }
    }
  }

  const givenOf = ({ kind, owner, asset }: Source): { amount: bigint; isAll: boolean } => {
    const last = new Map<bigint, Side | null>()
    for (const op of tx.operations) if ((op.type === 'manage_sell_offer' || op.type === 'manage_buy_offer') && op.offerId > 0n && ownerOf(input, op) === owner) last.set(op.offerId, facts.tradeOf.get(op)?.out[0] ?? null)
    let [amount, isAll] = [0n, true]
    for (const [id, now] of last) {
      const before = offers.get(String(id))
      if (before?.seller !== owner) isAll = false
      else amount += (before.selling === asset ? before.amount : 0n) - (now?.asset === asset ? now.amount : 0n)
    }
    return { amount: kind === 'asset' ? least(above(amount, 0n), lockedOf(owner, asset)) : 0n, isAll }
  }
  const balanceOf = (source: Source): bigint | undefined => {
    const { kind, owner, asset, drawn, claimed } = source
    if (kind === 'pool') {
      const shares = holdsOf(ctx, owner, `pool:${asset}`)
      return shares === undefined ? undefined : shares * 2n
    }
    const free = holdsOf(ctx, owner, asset)
    if (free === undefined) return undefined
    // An offer can hold back nearly all of a balance, and giving it up is one more step.
    return claimed + (free < dustOf(asset) || (drawn > free && freed.has(owner)) ? free + lockedOf(owner, asset) : free + givenOf(source).amount)
  }
  const looseOf = ({ kind, owner, asset, claimed }: Source): bigint | undefined => {
    const free = kind === 'asset' && freed.has(owner) ? holdsOf(ctx, owner, asset) : undefined
    return free === undefined ? undefined : claimed + free
  }
  return {
    sources: [...sources.values()],
    balanceOf, freeOf, looseOf, givenOf, isOpen: (owner, asset) => open.has(balanceKey(owner, asset)) || unread.has(owner), unread, passedOn,
  }
}
