import { decodeIx, tokenFlow, type Ix } from './instructions'
import { NATIVE_MINT } from './programs'

/**
 * What a swap pays for the asset it takes. A drain is only softened by a return that the same program call paid, so that
 * tokens sold to somebody else's account, or a coin the drainer sends back next to the swap, do not count as proceeds.
 * SOL and wrapped SOL are one asset here, under the wSOL mint.
 */
export interface CallFlow {
  /** Net change per asset for the signer, inside one top-level program call. */
  signer: Map<string, bigint>
  /** The same for everyone else, by token account owner, or by address where the owner is not known. */
  others: Map<string, Map<string, bigint>>
}

export interface FlowContext {
  signer: string
  ownerOf: (account: string) => string | null
  mintOf: (account: string) => string | null
}

/** Net flows of the top-level calls listed in `calls`, from the inner instructions that ran under each of them. */
export function callFlows(inner: Ix[], calls: Set<number>, ctx: FlowContext): Map<number, CallFlow> {
  const flows = new Map<number, CallFlow>()
  /** Lamports put into an account during a call, so that closing a temporary wSOL account pays out what went in. */
  const parked = new Map<string, bigint>()
  for (const ix of inner) {
    if (!calls.has(ix.at)) continue
    const flow = flows.get(ix.at) ?? { signer: new Map<string, bigint>(), others: new Map<string, Map<string, bigint>>() }
    flows.set(ix.at, flow)
    const post = (account: string | null, asset: string, amount: bigint) => {
      if (account === null) return
      const holder = ctx.ownerOf(account) ?? account
      let side = holder === ctx.signer ? flow.signer : flow.others.get(holder)
      if (!side) flow.others.set(holder, (side = new Map<string, bigint>()))
      side.set(asset, (side.get(asset) ?? 0n) + amount)
      if (asset === NATIVE_MINT) parked.set(account, (parked.get(account) ?? 0n) + amount)
    }
    const move = (from: string | null, to: string | null, asset: string, amount: bigint) => {
      post(from, asset, -amount)
      post(to, asset, amount)
    }
    const tokens = tokenFlow(ix)
    if (tokens) {
      const mint = tokens.mint ?? (tokens.from && ctx.mintOf(tokens.from)) ?? (tokens.to && ctx.mintOf(tokens.to))
      // A mint that cannot be told is no payment and explains no outflow.
      if (mint) move(tokens.from, tokens.to, mint, tokens.amount)
      continue
    }
    const op = decodeIx(ix)
    if (op?.kind === 'sysTransfer') move(op.source, op.destination, NATIVE_MINT, op.lamports)
    else if (op?.kind === 'create') move(op.source, op.account, NATIVE_MINT, op.lamports)
    else if (op?.kind === 'closeAccount') {
      const held = parked.get(op.account) ?? 0n
      if (held > 0n) move(op.account, op.destination, NATIVE_MINT, held)
    }
  }
  return flows
}

/** How good a return is. SOL and trusted tokens end the suspicion of a drain; the other two only lower it to a warning. */
export type Payment = 'trusted' | 'sol' | 'untrusted' | 'unchecked'
const RANK: Record<Payment, number> = { trusted: 3, sol: 3, untrusted: 2, unchecked: 1 }

export interface PaymentRules {
  /** What `asset` is worth as a return from the call at `at`. Null for nothing. */
  rate: (asset: string, at: number) => Payment | null
  /** The signer still has (nearly) all of the `paid` amount when the transaction ends. */
  kept: (asset: string, paid: bigint) => boolean
}

const sum = (flows: Map<number, CallFlow>, asset: string, sign: 1n | -1n): bigint =>
  [...flows.values()].reduce((total, flow) => {
    const net = (flow.signer.get(asset) ?? 0n) * sign
    return net > 0n ? total + net : total
  }, 0n)

/** How much of an asset the calls took from the signer. */
export const takenBy = (flows: Map<number, CallFlow>, asset: string): bigint => sum(flows, asset, -1n)

/** Pools pay the output, so whoever else ends up with it was paid by the swap too. Fees stay well under a tenth. */
function diverted(flow: CallFlow, asset: string, amount: bigint): boolean {
  let elsewhere = 0n
  for (const side of flow.others.values()) {
    const net = side.get(asset) ?? 0n
    if (net > 0n) elsewhere += net
  }
  return elsewhere * 10n > amount
}

/** What the calls that took `asset` from the signer paid for it. Every one of them must pay; the poorest return decides. */
export function paymentFor(asset: string, flows: Map<number, CallFlow>, rules: PaymentRules, seen: string[] = []): Payment | null {
  let worst: Payment | null = null
  for (const [at, flow] of flows) {
    if ((flow.signer.get(asset) ?? 0n) >= 0n) continue
    let best: Payment | null = null
    for (const [got, amount] of flow.signer) {
      if (got === asset || amount <= 0n || seen.includes(got) || diverted(flow, got, amount)) continue
      const paid = sum(flows, got, 1n)
      const payment = rules.kept(got, paid) ? rules.rate(got, at)
        // A route in several calls: what the first one pays is what the next one sells.
        : takenBy(flows, got) * 10n >= paid * 9n ? paymentFor(got, flows, rules, [...seen, asset]) : null
      if (payment && (!best || RANK[payment] > RANK[best])) best = payment
    }
    if (!best) return null
    if (!worst || RANK[best] < RANK[worst]) worst = best
  }
  return worst
}
