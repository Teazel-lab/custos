import { isKnownAsset, XLM } from './assets'
import { balanceKey, dustOf, holdsOf, type Context } from './context'
import { isKept, ownerOf, type Trade } from './facts'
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
  /** Taken out of it, for whatever. An offer may take nothing, so `spent` is what is taken for certain. */
  drawn: bigint
  spent: bigint
  /** Gone at once, or for something that Custos does not know to be worth it. */
  sent: bigint
  isUnpaid: boolean
  /** Turned into something else first, and how much of that left later or was lost to the terms of the trades. */
  turned: bigint
  passed: bigint
  lost: bigint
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

/** What the transaction itself brought to an account, of one asset. */
interface Pot {
  /** What arrives for certain, and with what may arrive. */
  sure: bigint
  total: bigint
  traded: bigint
  parts: Map<Source, Part>
}

const least = (a: bigint, b: bigint): bigint => (a < b ? a : b)
const above = (a: bigint, b: bigint): bigint => (a > b ? a - b : 0n)
const roundUp = (a: bigint, b: bigint): bigint => (a + b - 1n) / b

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
  const freeOf = ({ owner, asset }: Source): bigint | undefined => {
    const free = holdsOf(ctx, owner, asset)
    return free === undefined ? undefined : free + (freed.has(owner) ? lockedOf(owner, asset) : 0n)
  }

  const sourceOf = (kind: Source['kind'], owner: string, asset: string): Source => {
    const id = `${kind}|${balanceKey(owner, asset)}`
    const found = sources.get(id) ?? { kind, owner, asset, claimed: 0n, drawn: 0n, spent: 0n, sent: 0n, isUnpaid: false, turned: 0n, passed: 0n, lost: 0n, isTurned: false, isMerged: false, to: new Set<string>() }
    sources.set(id, found)
    return found
  }
  const potOf = (owner: string, asset: string): Pot => {
    const id = balanceKey(owner, asset)
    const found = pots.get(id) ?? { sure: 0n, total: 0n, traded: 0n, parts: new Map<Source, Part>() }
    pots.set(id, found)
    return found
  }
  const add = (parts: Map<Source, Part>, source: Source, { units, amount }: Part): Map<Source, Part> => {
    const old = parts.get(source)
    return parts.set(source, { units: (old?.units ?? 0n) + units, amount: (old?.amount ?? 0n) + amount })
  }
  const put = (owner: string, asset: string, units: bigint, parts: Iterable<[Source, Part]> = [], { isSure = true, isTraded = false } = {}) => {
    const pot = potOf(owner, asset)
    pot.total += units
    if (isSure) pot.sure += units
    if (isTraded) pot.traded += units
    for (const [source, { units: some, amount }] of parts) {
      if (amount === 0n) continue
      const isHome = source.kind === 'asset' && source.owner === owner && source.asset === asset
      // Back in the same asset, the units alone say what the trades cost, also without a price.
      const left = isHome && isTraded ? least(some, amount) : amount
      source.lost += amount - left
      // What may come back to where it was counts as if it had not left.
      if (isHome && !isSure) source.spent = above(source.spent, left)
      else add(pot.parts, source, { units: some, amount: left })
    }
  }
  /**
   * What a number of units can be made of: `own` was there before, and the rest came in. Each source is taken to be spent
   * first, because nobody can say which units are which. `stays`: they may still be there afterwards.
   */
  const take = (owner: string, asset: string, units: bigint, stays = false): { own: bigint; parts: Map<Source, Part>; isMost: boolean; traded: bigint } => {
    const pot = potOf(owner, asset)
    const taken = { own: above(units, pot.sure), parts: new Map<Source, Part>(), isMost: units * 2n >= pot.total, traded: least(units, pot.traded) }
    if (units === 0n) return taken
    const rest = above(pot.total, units)
    for (const [source, part] of pot.parts) {
      const some = least(units, part.units)
      taken.parts.set(source, part.units === 0n ? { units, amount: part.amount } : { units: some, amount: roundUp(part.amount * some, part.units) })
      if (stays) continue
      const left = least(part.units, rest)
      if (left === 0n) pot.parts.delete(source)
      else pot.parts.set(source, { units: left, amount: roundUp(part.amount * left, part.units) })
    }
    if (!stays) Object.assign(pot, { total: rest, sure: above(pot.sure, units), traded: least(pot.traded, rest) })
    return taken
  }
  /** `isUnpaid`: something comes back that does not make up for it. */
  const send = (owner: string, asset: string, to: string | null, amount: bigint, { stays = false, isUnpaid = false } = {}) => {
    if (amount === 0n || to === owner) return
    const { own, parts, isMost, traded } = take(owner, asset, amount, stays)
    if (own > 0n) {
      const source = sourceOf('asset', owner, asset)
      source.drawn += own
      source.sent += own
      if (!stays) source.spent += own
      source.isUnpaid ||= isUnpaid
      if (to !== null) source.to.add(to)
    }
    for (const [source, part] of parts) {
      source.passed += part.amount
      source.isUnpaid ||= isUnpaid
      if (to !== null && isMost) source.to.add(to)
    }
    // What another trade takes is on the other side of that trade already.
    if (traded > 0n && !isUnpaid) passedOn.set(asset, (passedOn.get(asset) ?? 0n) + traded)
  }
  /** Takes something out to turn it into something else, and says what that is made of. */
  const turn = (owner: string, asset: string, amount: bigint, stays: boolean): Map<Source, Part> => {
    const { own, parts } = take(owner, asset, amount, stays)
    for (const source of parts.keys()) source.isTurned = true
    if (own === 0n) return parts
    const source = sourceOf('asset', owner, asset)
    // Beyond what the account had, it can only be something that a step before brings in, and that is followed already.
    const free = freeOf(source)
    const part = free === undefined ? own : least(own, above(free, source.spent))
    source.isTurned = true
    source.drawn += own
    source.turned += part
    if (!stays) source.spent += own
    return add(parts, source, { units: own, amount: part })
  }
  const areFair = new Map<string, boolean>()
  /** One bad trade of an asset spoils the others, as two trades can be one. */
  const isFair = (owner: string, asset: string): boolean => {
    const id = balanceKey(owner, asset)
    const known = areFair.get(id) ?? facts.trades.every((trade) => trade.owner !== owner || trade.to !== owner || trade.out[0]!.asset !== asset || isCovered(ctx, trade, asset))
    areFair.set(id, known)
    return known
  }
  const swap = (owner: string, trade: Trade, isSure: boolean) => {
    const [give, get] = [trade.out[0]!, trade.back[0]!]
    open.add(balanceKey(owner, get.asset))
    const made = new Map<Source, Part>()
    if (isFair(owner, give.asset)) {
      const kept = keptBy(ctx, trade)
      for (const [source, { units, amount }] of turn(owner, give.asset, give.amount, !isSure)) {
        const left = (amount * kept) / WHOLE
        source.lost += amount - left
        made.set(source, { units: (get.amount * units) / give.amount, amount: left })
      }
    } else send(owner, give.asset, null, give.amount, { stays: !isSure, isUnpaid: true })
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
        } else if (mine) swap(owner, facts.tradeOf.get(op)!, true)
        break
      case 'manage_sell_offer':
      case 'manage_buy_offer':
      case 'create_passive_sell_offer': {
        const trade = facts.tradeOf.get(op)
        if (mine && trade) swap(owner, trade, false)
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
          if (own > 0n) add(parts, source, { units: own, amount: own })
          const minimum = side === 0 ? op.minA : op.minB
          // The minimum can be far below what comes, so any of it can be all of it when there is none.
          put(owner, asset, minimum, [...parts].map(([item, { units, amount }]): [Source, Part] => [item, { units: op.amount > 0n ? (minimum * units) / op.amount : 0n, amount }]))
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
          put(owner, half(op.pool, side), 0n, [...parts].map(([source, { amount }]): [Source, Part] => [source, { units: 0n, amount }]), { isSure: false })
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
        const [units, { parts }] = [rest + pot.sure, take(owner, XLM, pot.total)]
        source.turned += rest
        source.isMerged = true
        put(to, XLM, units, add(parts, source, { units: rest, amount: rest }))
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
  return {
    sources: [...sources.values()],
    balanceOf, freeOf, isOpen: (owner, asset) => open.has(balanceKey(owner, asset)) || unread.has(owner), unread, passedOn,
  }
}
