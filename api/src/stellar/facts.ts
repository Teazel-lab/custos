import type { Role } from '../lookalike'
import type { Approval } from '../types'
import { contractOf, hasValidCode, isKnownAsset, issuerOf, KNOWN_ASSETS, KNOWN_ISSUERS, XLM } from './assets'
import { needsOf, readCall, readCalls, type Calls, type FoundCall } from './calls'
import { isOpen } from './claims'
import type { Account, Answer, Claim, Simulated } from './rpc'
import type { ParsedStellar } from './parse'
import type { AuthEntry, ScVal } from './scval'
import { decodeKey } from './strkey'
import type { Operation, Price } from './tx'

/** Who does what in a transaction, before any rule looks at it. */

export interface Movement {
  owner: string
  asset: string
  /** Null when it is destroyed or when nobody is named. */
  to: string | null
  amount: bigint
  /** `trade`: the transaction itself or its simulation says what comes back. `pool`: it stays the property of the owner. */
  kind: 'sent' | 'trade' | 'pool'
}

export interface Side {
  asset: string
  amount: bigint
}

export interface Trade {
  owner: string
  out: Side[]
  /** The least that comes back, or what the simulation of a contract gave. */
  back: Side[]
  /** Who gets it. */
  to: string
  kind: 'offer' | 'path' | 'contract'
  /** `out` as the authorizations allow it, before anything the simulation gave back. */
  allowed: Side[]
  /** `back` without what the authorizations allow to be taken again, whatever the simulation did with that. */
  kept: Side[]
}

export interface Facts {
  /** Accounts whose signature the request needs, in order. The source of the transaction is first. */
  acting: string[]
  /** Whether what an account does concerns the account to protect. */
  isMine: (id: string) => boolean
  /** Whether Custos could not read if the signer controls it too. It is judged like an account of the signer. */
  isUnsure: (id: string) => boolean
  /** Accounts that were not read, and that the signer has no key for. */
  cleared: ReadonlySet<string>
  /** How the signer the caller named takes part. `unnamed`: the caller named nobody. */
  part: 'unnamed' | 'acts' | 'cosigns' | 'pays' | 'none'
  moves: Movement[]
  /** What contract calls may take, by the calls and the authorizations alone. A simulation can show less than what happens later. */
  allowed: Movement[]
  trades: Trade[]
  /** The trade that an operation makes for its own account, or that pays somebody else. */
  tradeOf: Map<Operation, Trade>
  /** Whoever gets funds, rights or a call, apart from the account to protect. */
  parties: Map<string, Role>
  /** Assets that move or are trusted. `true` when the request makes the account take or hold it. */
  assets: Map<string, boolean>
  calls: FoundCall[]
  creates: Calls['creates']
  /** `unlimited` only says what the amount alone does. The balance is compared later. */
  approvals: Approval[]
  /** The classic asset behind a token contract, when Custos can tell. */
  assetOf: (contract: string) => string
  /** The events name more assets than Custos works out, so a token contract can be a classic asset without `assetOf` saying so. */
  isNamesCut: boolean
  /**
   * Whoever the events name as getting something of an account that is judged, and of which token, one by one. `moves` is net and
   * leaves out what has no amount, such as an NFT, which must not hide anybody from a spending policy.
   */
  witnessed: { to: string; asset: string }[]
  /** Whoever the events name as getting something of anybody, or a contract of an account that is judged. */
  receivers: Set<string>
}

export const ownerOf = (input: ParsedStellar, op: Operation): string => (op.source ?? input.envelope.tx.source).id

const isAccount = (id: string): boolean => id.startsWith('G')

/** Accounts to read. The signer comes first, so that nothing in the transaction can push it past the limit. */
export function actors({ envelope: { tx, feeBump }, signer }: ParsedStellar): string[] {
  const all = [...(signer !== null ? [signer] : []), tx.source.id, ...tx.operations.flatMap((op) => [...callers(op), ...(op.type === 'invoke_host_function' ? authorizers(op.auth) : [])]), ...tx.operations.flatMap((op) => op.source?.id ?? []), ...(feeBump ? [feeBump.source.id] : [])]
  return [...new Set(all)].filter(isAccount)
}

/** Whoever has to sign an authorization of its own. */
export const authorizers = (auth: AuthEntry[]): string[] => [...new Set(auth.flatMap(({ address }) => (address === null ? [] : [address])))]
export const accountsOf = (auth: AuthEntry[]): string[] => authorizers(auth).filter(isAccount)

/** Whoever has to allow a contract call, as the call itself shows, also when no authorization is attached yet. */
function callers(op: Operation): string[] {
  if (op.type !== 'invoke_host_function' || op.call.type !== 'invoke') return []
  const id = needsOf(op.call.fn, op.call.args)
  return id === null ? [] : [id]
}

/** Assets whose contract is worked out. Each one is a hash. */
const HOLDING_CAP = 100
/** 900 million units of a classic asset, which has 7 decimals. No app needs that, as on Solana and Sui. */
const ASSET_UNLIMITED = 2n ** 53n
/** A token contract counts in up to 2^127 units, and one with 18 decimals has large numbers in normal use. */
const TOKEN_UNLIMITED = 2n ** 110n
const NAMED_CAP = 30

/**
 * The contract of a classic asset ends its events with the name of the asset. Any contract can write such a name, so a name
 * only counts when the address of its contract, which follows from the name, is the one that wrote it.
 */
function assetFinder(accounts: ReadonlyMap<string, Answer<Account>>, sim: Simulated | null): Pick<Facts, 'assetOf' | 'isNamesCut'> {
  const texts = sim?.ok ? sim.events.flatMap(({ topics }) => { const last = topics.at(-1); return last?.type === 'string' ? [last.text] : [] }) : []
  const names = [...new Set(texts)].filter((text) => hasValidCode(text) && decodeKey(issuerOf(text) ?? '')?.kind === 'G' && text.split(':').length === 2)
  const named = names.slice(0, NAMED_CAP)
  const held = [...accounts.values()].flatMap((answer) => (answer.kind === 'ok' ? [...answer.value.holdings.keys()].filter((key) => key.includes(':') && !key.startsWith('pool:')) : []))
  let byContract: Map<string, string> | null = null
  const assetOf = (contract: string) => {
    byContract ??= new Map([...KNOWN_ASSETS, ...held.slice(0, HOLDING_CAP), ...named].map((key) => [contractOf(key), key]))
    return byContract.get(contract) ?? contract
  }
  return { assetOf, isNamesCut: names.length > named.length }
}

/** A balance put aside only stays with the owner when nobody else can claim it and nothing keeps the owner from it. */
export const isKept = ({ claimants }: Extract<Operation, { type: 'create_claimable_balance' }>, owner: string, now: bigint): boolean =>
  claimants.every((item) => item.id === owner) && claimants.some((item) => isOpen(item.when, now))

/** What an amount is worth at the price of an offer. */
const atPrice = (amount: bigint, { n, d }: Price): bigint => (amount * n) / d

const amountIn = (data: ScVal): bigint | null => {
  const value = data.type === 'map' ? data.entries.find(([key]) => key.type === 'symbol' && key.text === 'amount')?.[1] : data
  return value?.type === 'i128' && value.value > 0n ? value.value : null
}

export function collect(input: ParsedStellar, accounts: ReadonlyMap<string, Answer<Account>>, pools: ReadonlyMap<string, [string, string]>, sim: Simulated | null, now: bigint, claims: ReadonlyMap<string, Claim> = new Map(), cleared: ReadonlySet<string> = new Set()): Facts {
  const { signer, envelope: { tx, feeBump } } = input
  const { assetOf, isNamesCut } = assetFinder(accounts, sim)
  const calls: Calls = { calls: [], creates: [] }
  const delegated = new Set<string>()
  const acting = new Set([tx.source.id, ...tx.operations.flatMap((op) => op.source?.id ?? [])])
  for (const op of tx.operations) {
    if (op.type !== 'invoke_host_function') continue
    for (const id of callers(op)) acting.add(id)
    // What somebody was allowed to take from the signer concerns the signer, who does not have to sign for it again.
    const read = op.call.type === 'invoke' ? readCall(op.call.fn, op.call.args) : null
    if (read && 'from' in read && read.from === signer) acting.add(signer)
    // What the network says is needed counts too: a wallet or an app adds it before the transaction is sent.
    const auth = [...op.auth, ...(sim?.ok ? sim.auth : [])]
    for (const { address, delegates } of auth) {
      if (address === null) continue
      acting.add(address)
      if (signer !== null && delegates.includes(signer)) delegated.add(address)
    }
    const found = readCalls(op, ownerOf(input, op), sim?.ok ? sim.auth : [])
    calls.calls.push(...found.calls)
    calls.creates.push(...found.creates)
  }

  const signsFor = (id: string): boolean => {
    const account = accounts.get(id)
    return delegated.has(id) || (account?.kind === 'ok' && account.value.signers.some((item) => item.key === signer && item.weight > 0))
  }
  const isOutside = signer !== null && !acting.has(signer) && ![...acting].some(signsFor)
  const pays = signer !== null && (feeBump?.source.id === signer || tx.extraSigners.some((item) => item.id === signer))
  const part = signer === null ? 'unnamed' : acting.has(signer) ? 'acts' : !isOutside ? 'cosigns' : pays ? 'pays' : 'none'
  // When nobody says who signs, or the signer has no part in it, whatever is in the transaction is judged in full.
  // An authorization has a signature of its own, which the one on the transaction does not stand in for. Whoever gave it is done.
  const entries = tx.operations.flatMap((op) => (op.type === 'invoke_host_function' ? op.auth : []))
  const sources = new Set([tx.source.id, ...tx.operations.flatMap((op) => op.source?.id ?? [])])
  const isDone = new Set(authorizers(entries).filter((id) => !sources.has(id) && entries.every((entry) => entry.address !== id || entry.isSigned)))
  // The signer could have a key for an account that could not be read, or that was past the limit.
  const isUnsure = (id: string): boolean => !isDone.has(id) && part !== 'unnamed' && part !== 'none' && id !== signer && !delegated.has(id) && isAccount(id) && acting.has(id) && accounts.get(id)?.kind !== 'ok' && !cleared.has(id)
  const isMine = (id: string): boolean => (part === 'unnamed' || part === 'none' ? acting.has(id) : isUnsure(id) || (part !== 'pays' && (id === signer || signsFor(id))))

  const facts: Facts = { acting: [...acting], isMine, isUnsure, cleared, part, moves: [], allowed: [], trades: [], tradeOf: new Map(), parties: new Map(), assets: new Map(), ...calls, approvals: [], assetOf, isNamesCut, witnessed: [], receivers: new Set() }
  const meet = (id: string, role: Role) => {
    if (id !== signer && !facts.parties.has(id)) facts.parties.set(id, role)
  }
  const touch = (asset: string, isTaken: boolean) => facts.assets.set(asset, isTaken || (facts.assets.get(asset) ?? false))
  const send = (owner: string, asset: string, to: string | null, amount: bigint, kind: Movement['kind'] = 'sent') => {
    touch(asset, false)
    if (to !== null && to !== owner) meet(to, 'recipient')
    if (amount > 0n && to !== owner) facts.moves.push({ owner, asset, to, amount, kind })
  }
  const trade = (op: Operation, owner: string, out: Side, back: Side, to: string, kind: Trade['kind']) => {
    const made: Trade = { owner, out: [out], back: [back], to, kind, allowed: [out], kept: [back] }
    facts.trades.push(made)
    facts.tradeOf.set(op, made)
  }
  const swap = (op: Operation, owner: string, out: Side, back: Side, kind: Trade['kind']) => {
    touch(out.asset, false)
    touch(back.asset, true)
    trade(op, owner, out, back, owner, kind)
    facts.moves.push({ owner, asset: out.asset, to: null, amount: out.amount, kind: 'trade' })
  }

  for (const op of tx.operations) {
    const owner = ownerOf(input, op)
    if (!isMine(owner)) continue
    switch (op.type) {
      case 'create_account':
        send(owner, XLM, op.to, op.amount)
        break
      case 'payment':
        send(owner, op.asset, op.to.id, op.amount)
        break
      case 'path_payment_strict_send':
      case 'path_payment_strict_receive': {
        const [out, back] = [{ asset: op.sendAsset, amount: op.sendAmount }, { asset: op.destAsset, amount: op.destAmount }]
        if (op.to.id === owner) swap(op, owner, out, back, 'path')
        else {
          send(owner, op.sendAsset, op.to.id, op.sendAmount)
          touch(op.destAsset, false)
          trade(op, owner, out, back, op.to.id, 'path')
        }
        break
      }
      case 'manage_sell_offer':
      case 'create_passive_sell_offer':
        if (op.amount > 0n) swap(op, owner, { asset: op.selling, amount: op.amount }, { asset: op.buying, amount: atPrice(op.amount, op.price) }, 'offer')
        break
      case 'manage_buy_offer':
        if (op.amount > 0n) swap(op, owner, { asset: op.selling, amount: atPrice(op.amount, op.price) }, { asset: op.buying, amount: op.amount }, 'offer')
        break
      case 'account_merge':
        meet(op.to.id, 'recipient')
        break
      case 'create_claimable_balance': {
        const others = op.claimants.filter((item) => item.id !== owner)
        for (const item of others) meet(item.id, 'recipient')
        touch(op.asset, false)
        if (!isKept(op, owner, now)) send(owner, op.asset, others[0]?.id ?? null, op.amount)
        break
      }
      case 'claim_claimable_balance': {
        const claim = claims.get(op.id)
        if (claim) touch(claim.asset, true)
        break
      }
      case 'change_trust':
        if (op.limit > 0n) for (const asset of op.pool ? [op.pool.a, op.pool.b] : [op.asset!]) touch(asset, true)
        break
      case 'liquidity_pool_deposit': {
        const pool = pools.get(op.pool)
        pool?.forEach((asset, i) => {
          touch(asset, false)
          facts.moves.push({ owner, asset, to: null, amount: i === 0 ? op.maxA : op.maxB, kind: 'pool' })
        })
        break
      }
      case 'begin_sponsoring_future_reserves':
        meet(op.sponsored, 'recipient')
        break
      case 'set_options':
        // A signer can be an account that is known, or one that only looks like it.
        if (op.signer?.key.type === 'key' && op.signer.weight > 0 && op.signer.key.id !== owner) meet(op.signer.key.id, 'spender')
    }
  }
  contractFacts(facts, sim, { send, touch, meet })
  // The issuer of an unknown asset decides what it is worth, and can be an imitation of one that is known.
  for (const asset of facts.assets.keys()) {
    const issuer = issuerOf(asset)
    if (issuer !== null && !isKnownAsset(asset) && !isMine(issuer)) meet(issuer, 'contract')
  }
  for (const issuer of KNOWN_ISSUERS) if (facts.parties.get(issuer) === 'contract') facts.parties.delete(issuer)
  return facts
}

/** Something the simulation saw coming in. */
interface Arrival extends Side {
  owner: string
  /** Null when it was made for the owner. */
  from: string | null
}

/**
 * Takes what came in off what left, so that both sides are net: an asset that only passes through is no trade. What went to
 * the one it came from goes first. Gives what is left of the arrivals, by owner.
 */
function settle(moves: Movement[], came: Arrival[]): Map<string, Side[]> {
  const back = new Map<string, Side[]>()
  for (const { owner, asset, amount, from } of came) {
    const same = moves.filter((move) => move.owner === owner && move.asset === asset)
    let left = amount
    for (const move of [...same.filter((item) => item.to === from), ...same.filter((item) => item.to !== from)]) {
      const part = move.amount < left ? move.amount : left
      move.amount -= part
      left -= part
    }
    if (left === 0n) continue
    const sides = back.get(owner) ?? []
    const side = sides.find((item) => item.asset === asset)
    if (side) side.amount += left
    else sides.push({ asset, amount: left })
    back.set(owner, sides)
  }
  return back
}

export const totalOf = (moves: Movement[], owner: string, asset: string): bigint => moves.reduce((sum, move) => (move.owner === owner && move.asset === asset ? sum + move.amount : sum), 0n)

/** Most that can leave: what the simulation showed, or what the authorizations allow when that is more. */
export function mostOf({ moves, allowed }: Facts, owner: string, asset: string): bigint {
  const [net, gross] = [totalOf(moves, owner, asset), totalOf(allowed, owner, asset)]
  return net > gross ? net : gross
}

const atLeast = (amount: bigint): bigint => (amount > 0n ? amount : 0n)

interface Tools {
  send: (owner: string, asset: string, to: string | null, amount: bigint) => void
  touch: (asset: string, isTaken: boolean) => void
  meet: (id: string, role: Role) => void
}

function contractFacts(facts: Facts, sim: Simulated | null, { send, touch, meet }: Tools): void {
  const { isMine, assetOf } = facts
  const allow = (contract: string, from: string, spender: string, amount: bigint | null, isOperator = false) => {
    meet(spender, 'spender')
    facts.approvals.push({ token: assetOf(contract), owner: from, spender, amount: amount?.toString() ?? null, operator: isOperator, unlimited: isOperator || (amount !== null && amount >= (assetOf(contract) === contract ? TOKEN_UNLIMITED : ASSET_UNLIMITED)) })
  }
  for (const { contract, read, by } of facts.calls) {
    if ('from' in read && isMine(read.from)) {
      if (read.kind === 'transfer' || read.kind === 'burn') {
        const [asset, to] = [assetOf(contract), read.kind === 'transfer' ? read.to : null]
        send(read.from, asset, to, read.amount)
        if (read.amount > 0n && to !== read.from) facts.allowed.push({ owner: read.from, asset, to, amount: read.amount, kind: 'sent' })
      }
      if (read.kind === 'approve' && read.amount > 0n) allow(contract, read.from, read.spender, read.amount)
      if (read.kind === 'nft_approve') allow(contract, read.from, read.spender, null)
      if (read.kind === 'operator') allow(contract, read.from, read.spender, null, true)
      if (read.kind === 'nft_transfer') meet(read.to, 'recipient')
    }
    if (read.kind === 'admin' && read.to !== null && by.some(isMine)) meet(read.to, 'spender')
    const asset = assetOf(contract)
    // The contract of a classic asset is run by the network itself, so only the asset matters.
    if (asset !== contract) touch(asset, false)
    else if (by.some(isMine)) meet(contract, 'contract')
  }
  if (!sim?.ok) return

  // What the simulation saw. A contract can say in an event that funds moved when they did not, which only makes the result stricter.
  const seen: Movement[] = []
  const came: Arrival[] = []
  for (const { contract, topics, data } of sim.events) {
    const [name, a, b] = topics
    if (name?.type !== 'symbol' || a?.type !== 'address') continue
    const [asset, amount, first, second] = [assetOf(contract), amountIn(data), a.id, b?.type === 'address' ? b.id : null]
    if ((name.text === 'transfer' || name.text === 'approve' || name.text === 'approve_for_all') && second !== null && second !== first && isMine(first)) facts.witnessed.push({ to: second, asset })
    if (name.text === 'approve' && second !== null && isMine(first)) {
      const limit = data.type === 'vec' ? amountIn(data.items[0] ?? data) : amountIn(data)
      if (limit !== null && !facts.approvals.some((item) => item.token === asset && item.owner === first && item.spender === second && BigInt(item.amount ?? 0) >= limit)) allow(contract, first, second, limit)
    }
    // An app can pass on what it takes. A mint names the receiver last, after the admin when that one is named too.
    if (name.text === 'transfer' && second !== null) facts.receivers.add(second)
    if (name.text === 'mint') facts.receivers.add(second ?? first)
    if (name.text === 'set_admin' && data.type === 'address' && isMine(first)) facts.receivers.add(data.id)
    if (amount === null) continue
    if (name.text === 'transfer' && second !== null && first !== second) {
      if (isMine(first)) seen.push({ owner: first, asset, to: second, amount, kind: 'sent' })
      // Only the network can report a payment for the contract of an asset it knows, so nobody can make this up.
      if (isMine(second) && asset !== contract) came.push({ owner: second, asset, amount, from: first })
    } else if ((name.text === 'burn' || name.text === 'clawback') && isMine(first)) seen.push({ owner: first, asset, to: null, amount, kind: 'sent' })
    else if (name.text === 'mint' && isMine(second ?? first) && asset !== contract) came.push({ owner: second ?? first, asset, amount, from: null })
  }
  for (const pair of new Set(seen.map((move) => `${move.owner}|${move.asset}`))) {
    const [owner, asset] = pair.split('|') as [string, string]
    if (totalOf(seen, owner, asset) <= totalOf(facts.moves, owner, asset)) continue
    facts.moves = facts.moves.filter((move) => move.owner !== owner || move.asset !== asset)
    for (const move of seen) if (move.owner === owner && move.asset === asset) send(owner, asset, move.to, move.amount)
  }
  // What came in may have left again in the part that was not read, so then it makes up for nothing.
  const back = settle(facts.moves, sim.truncated ? [] : came)
  facts.moves = facts.moves.filter((move) => move.amount > 0n)
  for (const [owner, sides] of back) {
    const out = facts.moves.filter((move) => move.owner === owner)
    for (const side of sides) touch(side.asset, true)
    if (out.length === 0) continue
    const assets = new Set([...out, ...facts.allowed.filter((move) => move.owner === owner)].map((move) => move.asset))
    facts.trades.push({ owner, out: out.map(({ asset, amount }) => ({ asset, amount })), back: sides, to: owner, kind: 'contract', allowed: [...assets].map((asset) => ({ asset, amount: mostOf(facts, owner, asset) })), kept: sides.map(({ asset, amount }) => ({ asset, amount: atLeast(amount - totalOf(facts.allowed, owner, asset)) })) })
    for (const move of out) move.kind = 'trade'
  }
}
