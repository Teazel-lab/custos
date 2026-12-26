import { dataWord, isAddress } from './abi'
import { cacheGet, cachePut } from './cache'
import { ARC_USDC, nativeSymbol } from './chains'
import { tokenMeta } from './plain'
import { lookupPrices } from './prices'
import { plainRpc, rpc, rpcMatchesChain } from './rpc'
import type { SimulationResult } from './simulate'
import { isPermit2, knownSpender } from './spenders'
import { swapRecipient, swapsForNative } from './token'
import type { AppEnv, ChainId, Reason, Tx, ValueUsd } from './types'
import { compareValue, isComparable, valueMismatch, type Flow, type Flows } from './value'

const DECIMALS = '0x313ce567'
/** Tokens outside Custos' own list whose decimals() is read. More is no comparison. */
const DECIMALS_CAP = 4
const DECIMALS_MS = 1_500
/** decimals() of a listed token does not change. */
const DECIMALS_TTL = 86_400
const NATIVE_DECIMALS = 18

/**
 * The USD comparison for EVM chains, from the balance changes the simulation already shows. In call mode there are none.
 *
 * Custos does not read what the wallet holds here, so it cannot tell how much of a balance leaves, and deposits that also pay
 * out a small reward look just like a bad trade. So a lopsided result is a warning, and danger only for what is surely a
 * swap: a Uniswap V2 style call that pays the sender, or a call to a router on Custos' list, when everything that comes back
 * has a price. A new token has none, so buying one stays a warning.
 */
export async function evmValue(env: AppEnv, tx: Tx, sim: SimulationResult, signal: AbortSignal): Promise<{ value: ValueUsd | null; reasons: Reason[] }> {
  const none = { value: null, reasons: [] }
  const flows = evmFlows(tx, sim)
  if (!flows || flows.out.length === 0) return none
  // Without any native transfer in the list, the node may have left out the payment for an ordinary sale.
  if (swapsForNative(tx) && !showsNative(tx.chainId, sim)) return none
  const paysSender = swapRecipient(tx) === tx.from.toLowerCase()
  // A V2 swap to the sender that returns nothing at all is the worst rate there is. Some nodes list no token events; then
  // nothing can be said.
  const isEmptySwap = paysSender && flows.in.length === 0 && sim.simulation.assetChanges.some((change) => isAddress(change.asset))
  if (!isComparable(flows) && !isEmptySwap) return none
  const all = [...flows.out, ...flows.in]
  const prices = await lookupPrices(env, tx.chainId, all.map((flow) => flow.asset), signal)
  if (all.some((flow) => (prices.get(flow.asset)?.state ?? 'unknown') === 'unknown')) return none
  const unread = all.filter((flow) => flow.decimals === null && prices.get(flow.asset)?.state === 'priced')
  if (unread.length > DECIMALS_CAP) return none
  if (unread.length > 0) {
    const limit = AbortSignal.any([signal, AbortSignal.timeout(DECIMALS_MS)])
    await Promise.all(unread.map(async (flow) => {
      flow.decimals = await readDecimals(env, tx.chainId, flow.asset, limit)
    }))
  }
  const value = compareValue(prices, flows)
  if (!value?.lopsided) return { value, reasons: [] }
  const isSwap = paysSender || (knownSpender(tx.chainId, tx.to) !== null && !isPermit2(tx.to))
  const isPriced = value.assets.every((item) => item.priceUsd !== null)
  return { value, reasons: [valueMismatch(value, isSwap && isPriced ? 'danger' : 'warn')] }
}

/** A trace shows every native transfer. A node that answers eth_simulateV1 may list token events only. */
function showsNative(chainId: ChainId, { simulation }: SimulationResult): boolean {
  return simulation.mode === 'trace' || simulation.assetChanges.some((change) => change.asset === nativeSymbol(chainId))
}

/** Net change per asset for the sender. Null when the listed changes cannot be added up. */
function evmFlows(tx: Tx, sim: SimulationResult): Flows | null {
  const { mode, success, assetChanges } = sim.simulation
  const user = tx.from.toLowerCase()
  // A call to the sender's own address is a smart account batch.
  if (mode === 'call' || !success || sim.inexact || tx.to.toLowerCase() === user) return null
  const native = nativeSymbol(tx.chainId)
  const net = new Map<string, bigint>()
  for (const change of assetChanges) {
    if (sim.mixed?.has(change)) continue
    const { asset, from, to, amount } = change
    const sign = (to.toLowerCase() === user ? 1n : 0n) - (from.toLowerCase() === user ? 1n : 0n)
    if (sign === 0n) continue
    const key = asset === native ? native : asset.toLowerCase()
    net.set(key, (net.get(key) ?? 0n) + sign * BigInt(amount))
  }
  // Arc's native USDC and its ERC-20 interface move the same balance, so one payment can be listed twice.
  if (tx.chainId === 5042 && net.has(native) && net.has(ARC_USDC)) return null
  const flows: Flows = { out: [], in: [] }
  for (const [asset, amount] of net) {
    if (amount === 0n) continue
    const known = asset === native ? { decimals: NATIVE_DECIMALS } : tokenMeta(tx.chainId, asset)
    const flow: Flow = { asset, amount: amount > 0n ? amount : -amount, decimals: known?.decimals ?? null, vouched: known !== null }
    flows[amount > 0n ? 'in' : 'out'].push(flow)
  }
  return flows
}

async function readDecimals(env: AppEnv, chainId: ChainId, token: string, signal: AbortSignal): Promise<number | null> {
  const key = `decimals:${chainId}:${token}`
  const hit = await cacheGet(env.CACHE, key)
  if (hit !== null && /^\d{1,2}$/.test(hit)) return Number(hit)
  try {
    const url = plainRpc(env, chainId)
    if (!(await rpcMatchesChain(env, chainId, url, signal))) return null
    const result = await rpc(url, 'eth_call', [{ to: token, data: DECIMALS }, 'latest'], signal)
    const decimals = typeof result === 'string' ? dataWord(result) : null
    if (decimals === null || decimals > 36n) return null
    await cachePut(env.CACHE, key, decimals.toString(), DECIMALS_TTL)
    return Number(decimals)
  } catch {
    return null
  }
}
