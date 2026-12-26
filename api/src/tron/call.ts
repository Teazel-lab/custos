import { addressAt, selectorOf, strip0x, wordAt } from '../abi'
import { carriesData, decodeCalldata, isDecodedCall, unreadPart } from '../calldata'
import type { Reason, Tx } from '../types'
import { addressFromEvm, BLACK_HOLE, evmHex } from './address'
import { TRX, WTRX } from './tokens'

/** What a TriggerSmartContract call does, read from its data. The TVM uses Ethereum's ABI, so the EVM decoder does the work. */

export interface TronApproval {
  token: string
  owner: string
  spender: string
  /** Null for an operator approval, or when the call has no amount. */
  amount: bigint | null
  operator: boolean
}

/** `asset` is TRX, a TRC-20 address, or trc10:<id>. */
export interface Movement {
  asset: string
  from: string
  to: string
  amount: bigint
  nft?: boolean
}

export interface TronCall {
  /** The function name when Custos knows the selector, else null. */
  name: string | null
  selector: string
  /** False when Custos cannot tell what the call does. */
  decoded: boolean
  /** Bytes in a decoded call that another contract gets, and that Custos does not read. */
  carries: boolean
  /** The part of the data in which nobody was compared yet, in hex. All of it when the call is not decoded. */
  rest: string
  approvals: TronApproval[]
  movements: Movement[]
  /** Who gets a right that is not an allowance, such as the ownership of a contract. */
  receivers: string[]
  /** Contracts that the call changes and names in an argument. Only a policy looks at them. */
  proxies: string[]
  /** Findings about who controls a contract or an account on it. */
  reasons: Reason[]
  /** Who the call takes an allowance or a right from. The zero address when it gives one to nobody. */
  revokes: string | null
  /** Takes away a part of an allowance, so the rest of it can stay. */
  lowers: boolean
  /** Turns TRX into WTRX or back. `movements` is then all there is. */
  wraps: boolean
}

const NAMES: ReadonlyMap<string, string> = new Map([
  ['a9059cbb', 'transfer'], ['23b872dd', 'transferFrom'], ['42842e0e', 'safeTransferFrom'], ['b88d4fde', 'safeTransferFrom'], ['f242432a', 'safeTransferFrom'], ['2eb2c2d6', 'safeBatchTransferFrom'],
  ['095ea7b3', 'approve'], ['39509351', 'increaseAllowance'], ['d73dd623', 'increaseApproval'], ['a457c2d7', 'decreaseAllowance'], ['66188463', 'decreaseApproval'],
  ['a22cb465', 'setApprovalForAll'], ['d505accf', 'permit'], ['8fcbaf0c', 'permit'], ['87517c45', 'Permit2 approve'], ['2b67b570', 'Permit2 permit'], ['2a2d80d1', 'Permit2 permit'],
  ['d0e30db0', 'deposit'], ['2e1a7d4d', 'withdraw'],
])
/** increaseApproval(address,uint256), which USDT on Tron has, takes the same arguments as increaseAllowance. */
const INCREASE_APPROVAL = 'd73dd623'
const INCREASE_ALLOWANCE = '39509351'
/** Where the calls that give a right name who gets it. */
const SPENDER_AT: ReadonlyMap<string, number> = new Map([['095ea7b3', 0], [INCREASE_ALLOWANCE, 0], [INCREASE_APPROVAL, 0], ['a22cb465', 0], ['d505accf', 1], ['8fcbaf0c', 1]])
const DECREASE = new Set(['a457c2d7', '66188463'])
const WRAP = new Set(['d0e30db0', '2e1a7d4d'])
/** Codes from the EVM decoder that keep their severity here. Allowances and transfers are judged by the Tron rules instead. */
const KEPT = new Set([
  'permit2', 'permit_batch_unreadable', 'ownership_transfer', 'ownership_renounced', 'operator_authorized', 'role_granted', 'contract_upgrade', 'vote_delegation', 'credit_delegation',
])

/** The addresses in a message of the EVM decoder, in the Tron form. */
export function tronText(text: string): string {
  return text.replace(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g, (hex) => addressFromEvm(hex) ?? hex)
}

const tron = (hex: string) => addressFromEvm(hex) as string

/** `callValue` is the TRX sent with the call, which only matters for wrapping TRX. */
export function readCall(owner: string, contract: string, data: string, callValue = 0n): TronCall {
  const selector = selectorOf(data)
  const known = selector === INCREASE_APPROVAL ? INCREASE_ALLOWANCE + data.slice(8) : data
  const out: TronCall = { name: NAMES.get(selector) ?? null, selector, decoded: false, carries: false, rest: strip0x(data), approvals: [], movements: [], receivers: [], proxies: [], reasons: [], revokes: null, lowers: false, wraps: false }
  if (DECREASE.has(selector)) {
    const spender = addressAt(data, 0)
    if (spender && wordAt(data, 1) !== null) return { ...out, decoded: true, rest: '', revokes: tron(spender), lowers: true }
    return out
  }
  if (WRAP.has(selector) && contract === WTRX) {
    // WTRX has its own events for these two, not Transfer.
    const amount = selector === 'd0e30db0' ? callValue : wordAt(data, 0)
    if (amount === null) return out
    const wrapped: Movement = selector === 'd0e30db0' ? { asset: WTRX, from: WTRX, to: owner, amount } : { asset: WTRX, from: owner, to: WTRX, amount }
    return { ...out, decoded: true, rest: '', wraps: true, movements: selector === 'd0e30db0' ? [wrapped] : [wrapped, { asset: TRX, from: WTRX, to: owner, amount }] }
  }
  // The chain id only picks the EVM allowlist and registry, and none of the reasons that use them are kept.
  const tx: Tx = { chainId: 8453, from: evmHex(owner), to: evmHex(contract), data: `0x${strip0x(known)}`, value: 0n }
  const read = decodeCalldata(tx)
  // Empty data runs the fallback function, which nobody has read.
  out.decoded = selector.length > 0 && isDecodedCall(tx)
  if (out.decoded) {
    out.carries = carriesData(tx.data)
    out.rest = unreadPart(tx)
    out.approvals = read.approvals.map((item) => ({
      token: tron(item.token), owner: tron(item.owner), spender: tron(item.spender), amount: item.amount === null ? null : BigInt(item.amount), operator: item.operator,
    }))
    if (selector === 'a22cb465' && wordAt(data, 1) === 0n) out.revokes = tron(addressAt(data, 0) as string)
    // The zero address cannot use a right, so the decoder lists no approval for it.
    const spenderAt = SPENDER_AT.get(selector)
    if (spenderAt !== undefined && addressAt(data, spenderAt) === `0x${'0'.repeat(40)}`) out.revokes = BLACK_HOLE
    out.movements = transfers(owner, contract, selector, data)
    const seen = new Set([...out.approvals.map((item) => item.spender), ...out.movements.map((item) => item.to)])
    out.proxies = read.proxies.map(tron)
    out.receivers = read.spenders.map(tron).filter((address) => !seen.has(address))
  }
  out.reasons = read.reasons.filter((reason) => KEPT.has(reason.code)).map((reason) => ({ ...reason, message: tronText(reason.message) }))
  return out
}

function transfers(owner: string, contract: string, selector: string, data: string): Movement[] {
  const [first, second] = [addressAt(data, 0), addressAt(data, 1)]
  if (selector === 'a9059cbb' && first) return [{ asset: contract, from: owner, to: tron(first), amount: wordAt(data, 1) as bigint }]
  if (!first || !second) return []
  if (selector === '23b872dd') return [{ asset: contract, from: tron(first), to: tron(second), amount: wordAt(data, 2) as bigint }]
  if (selector === '42842e0e' || selector === 'b88d4fde') return [{ asset: contract, from: tron(first), to: tron(second), amount: 1n, nft: true }]
  if (selector === 'f242432a') return [{ asset: contract, from: tron(first), to: tron(second), amount: wordAt(data, 3) as bigint, nft: true }]
  // The event of a batch is read the same way, whatever is in it.
  if (selector === '2eb2c2d6') return [{ asset: contract, from: tron(first), to: tron(second), amount: 1n, nft: true }]
  return []
}
