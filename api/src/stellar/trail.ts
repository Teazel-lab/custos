import { isKnownAsset, XLM } from './assets'
import { balanceKey, dustOf, holdsOf, type Context } from './context'
import { isKept, ownerOf, type Trade } from './facts'
import { hasLowMinimum } from './pools'
import { isCovered, keptBy, WHOLE } from './worth'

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
  /** What the source held before. Undefined when it could not be read. */
  balanceOf: (source: Source) => bigint | undefined
  /** What can leave a balance, with what changed offers can give back. */
  freeOf: (source: Source) => bigint | undefined
  /**
   * What the source held outside of offers, when the transaction changes offers that were there before. Nobody can tell how
   * much these give back, so a loss that takes all of this counts like one next to offers that stay as they are.
   */
  looseOf: (source: Source) => bigint | undefined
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
}
type Parts = [source: Source, part: Part][]
/** More different rates than this, and nobody can tell any more how much of the source a unit is. */
const PART_CAP = 16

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
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const above = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n)
const roundUp = (a: bigint, b: bigint): bigint => (a + b - 1n) / b
const sumOf = (parts: Part[]): bigint => parts.reduce((total, { amount }) => total + amount, 0n)

/** Up to a number of units, those first that are most of the source. */
function firstOf(parts: Part[], units: bigint): Part[] {
  const found: Part[] = []
  for (const { units: all, amount } of [...parts].sort((a, b) => Number(b.amount * a.units > a.amount * b.units) - Number(a.amount * b.units > b.amount * a.units))) {
    const some = least(all, units)
    units -= some
    // Any unit can be all of it, so there can always be more.
    if (all === 0n) found.push({ units: 0n, amount })
    else if (some > 0n) found.push({ units: some, amount: roundUp(amount * some, all) })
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
  const all = [...parts.filter((item) => item !== old), old ? { units: old.units + part.units, amount: old.amount + part.amount } : part]
  return all.length > PART_CAP ? [{ units: 0n, amount: sumOf(all) }] : all
}

/** Null for a contract call. That has to be alone, and its simulation says what comes back. */
export function followFunds(ctx: Context): Trail | null {
  const { input, facts, accounts, pools, claims, now } = ctx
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
    const found = pots.get(id) ?? { sure: 0n, held: 0n, total: 0n, traded: 0n, parts: new Map<Source, Part[]>() }
    pots.set(id, found)
    return found
  }
  const put = (owner: string, asset: string, units: bigint, parts: Parts = [], { isSure = true, isTraded = false } = {}) => {
    const pot = potOf(owner, asset)
    pot.total += units
    if (isSure) pot.sure += units
    if (isTraded) pot.traded += units
    for (const [source, { units: some, amount }] of parts) {
      if (amount === 0n) continue
      const isHome = source.kind === 'asset' && source.owner === owner && source.asset === asset
      // Back in the same asset, the units alone say what the trades cost, also without a price.
      const left = isHome && isTraded && some > 0n ? least(some, amount) : amount
      source.lost += amount - left
      // What may come back to where it was counts as if it had not left.
      if (isHome && !isSure) source.spent -= left
      else pot.parts.set(source, addTo(pot.parts.get(source) ?? [], { units: isHome ? least(some, left) : some, amount: left }))
    }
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
    const rest = above(pot.total, units - instead)
    for (const [source, parts] of pot.parts) {
      // What leaves the balance does not come out of the same balance a second time.
      for (const part of firstOf(parts, source === home ? units - own : units)) taken.parts.push([source, part])
      if (!stays) pot.parts.set(source, firstOf(parts, rest))
    }
    pot.sure -= covered
    if (stays) pot.held += covered
    else Object.assign(pot, { total: rest, held: pot.held - (again - instead), traded: least(pot.traded, rest) })
    return taken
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
      if (!stays) source.spent += own
      if (isChange) source.repriced += own
      source.isUnpaid ||= isUnpaid
      if (to !== null) source.to.add(to)
    }
    for (const source of new Set(parts.map(([item]) => item))) {
      const passed = sumOf(parts.flatMap(([item, part]) => (item === source ? [part] : [])))
      source.passed += passed
      source.isUnpaid ||= isUnpaid
      if (to !== null && passed * 2n >= all.get(source)!) source.to.add(to)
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
    const free = freeOf(source)
    const part = free === undefined ? own : least(own, above(free, source.spent))
    source.isTurned = true
    source.drawn += own
    source.turned += part
    if (!stays) source.spent += own
    return part > 0n ? [...parts, [source, { units: part, amount: part }]] : parts
  }
  const areFair = new Map<string, boolean>()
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
    const made: Parts = []
    if (isBack(trade) || isFair(owner, give.asset)) {
      const kept = keptBy(ctx, trade)
      for (const [source, { units, amount }] of turn(owner, give.asset, give.amount, !isSure)) {
        const left = (amount * kept) / WHOLE
        source.lost += amount - left
        made.push([source, { units: (get.amount * units) / give.amount, amount: left }])
      }
      // The amount is the most it takes. What the terms seem to lose may still be there, and can be spent again.
      const home = sources.get(sourceId('asset', owner, give.asset))
      if (isMost && home) home.spent -= give.amount - (give.amount * kept) / WHOLE
    } else send(owner, give.asset, null, give.amount, { stays: !isSure, isUnpaid: true, isChange })
    put(owner, get.asset, get.amount, made, { isSure, isTraded: true })
  }
  const miss = (owner: string, kind: Unread['kind'], id: string) => unread.set(owner, [...(unread.get(owner) ?? []), { kind, id }])
  /** Shares are followed as two halves, because each one gives another asset back. */
  const half = (pool: string, side: number) => `pool:${pool}/${side}`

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
        for (const [side, asset] of pool.entries()) {
          const { own, parts } = take(owner, half(op.pool, side), op.amount)
          source.turned += own
          if (own > 0n) parts.push([source, { units: own, amount: own }])
          const minimum = side === 0 ? op.minA : op.minB
          // With a minimum far below what comes, any of it can be all of it.
          put(owner, asset, minimum, parts.map(([item, { units, amount }]) => [item, { units: hasLowMinimum(op) ? 0n : (minimum * (units === 0n ? op.amount : units)) / op.amount, amount }]))
          open.add(balanceKey(owner, asset))
        }
        break
      }
      case 'liquidity_pool_deposit':
        if (!mine) break
        for (const [side, asset] of (pools.get(op.pool) ?? []).entries()) {
          // Whoever issues the other asset can make more of it and take this one out, so this is like a trade for it.
          if (isKnownAsset(asset) && pools.get(op.pool)!.some((item) => !isKnownAsset(item))) {
            send(owner, asset, null, side === 0 ? op.maxA : op.maxB, { stays: true, isUnpaid: true })
            continue
          }
          // The pool can take less than this, and nobody knows how many shares it gives.
          const parts = turn(owner, asset, side === 0 ? op.maxA : op.maxB, true)
          put(owner, half(op.pool, side), 0n, parts.map(([source, { amount }]) => [source, { units: 0n, amount }]), { isSure: false })
        }
        break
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
        got.sure += pot.sure + rest - offered
        got.held += pot.held + offered
        // Nothing is left, also when the account is made again.
        pots.delete(balanceKey(owner, XLM))
        source.spent += rest
      }
    }
  }

  const balanceOf = ({ kind, owner, asset, drawn, claimed }: Source): bigint | undefined => {
    if (kind === 'pool') {
      const shares = holdsOf(ctx, owner, `pool:${asset}`)
      return shares === undefined ? undefined : shares * 2n
    }
    const free = holdsOf(ctx, owner, asset)
    if (free === undefined) return undefined
    // An offer can hold back nearly all of a balance, and giving it up is one more step.
    return claimed + (free < dustOf(asset) || (drawn > free && freed.has(owner)) ? free + lockedOf(owner, asset) : free)
  }
  const looseOf = ({ kind, owner, asset, claimed }: Source): bigint | undefined => {
    const free = kind === 'asset' && freed.has(owner) ? holdsOf(ctx, owner, asset) : undefined
    return free === undefined ? undefined : claimed + free
  }
  return {
    sources: [...sources.values()],
    balanceOf, freeOf, looseOf, isOpen: (owner, asset) => open.has(balanceKey(owner, asset)) || unread.has(owner), unread, passedOn,
  }
}
