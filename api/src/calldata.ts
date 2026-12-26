import { addressAt, isAddress, isCleanAddressWord, isUnlimitedAmount, selectorOf, strip0x, toAddress, wordAt } from './abi'
import { wrappedNative } from './chains'
import { HUB_56 } from './hub'
import {
  APPROVAL, APPROVAL_FOR_ALL, contractUpgrade, creditDelegation, operatorAuthorized, ownershipTransfer,
  PERMIT, PERMIT2, PERMIT_BATCH_UNREADABLE, roleGranted, TRANSFER_FROM, unlimitedApproval, voteDelegation,
} from './messages'
import { REGISTRIES } from './registry'
import { PERMIT2_ADDRESS } from './spenders'
import type { Approval, Reason, Tx } from './types'

const APPROVE = '095ea7b3'
const INCREASE_ALLOWANCE = '39509351'
const SET_APPROVAL_FOR_ALL = 'a22cb465'
const TRANSFER_FROM_SELECTOR = '23b872dd'
const PERMIT_SELECTOR = 'd505accf'
const DAI_PERMIT = '8fcbaf0c'
const PERMIT2_PERMIT = '2b67b570'
const PERMIT2_APPROVE = '87517c45'
const PERMIT2_BATCH = '2a2d80d1'
const TRANSFER = 'a9059cbb'
const SAFE_TRANSFER = '42842e0e'
const SAFE_TRANSFER_DATA = 'b88d4fde'
const ZERO = '0x' + '0'.repeat(40)
/** ERC-1155 safeTransferFrom(address,address,uint256,uint256,bytes). */
const SAFE_TRANSFER_1155 = 'f242432a'
/** ERC-1155 safeBatchTransferFrom(address,address,uint256[],uint256[],bytes). */
const SAFE_BATCH_TRANSFER_1155 = '2eb2c2d6'
/** decreaseAllowance and decreaseApproval(address,uint256), and lockdown((address,address)[]) on Permit2. They only take rights away. */
const LOWERING = new Set(['a457c2d7', '66188463', 'cc53287f'])
/** More rows than this are not all read, and the batch is then danger. */
const PERMIT_BATCH_ROWS = 16

/** Selectors the decoder reads, with the argument words it needs. Fewer words is not a known decode. */
const KNOWN_SELECTORS = new Map<string, number>([
  [APPROVE, 2],
  [INCREASE_ALLOWANCE, 2],
  [SET_APPROVAL_FOR_ALL, 2],
  [TRANSFER_FROM_SELECTOR, 3],
  [PERMIT_SELECTOR, 3],
  [DAI_PERMIT, 5],
  [PERMIT2_PERMIT, 6],
  [PERMIT2_APPROVE, 3],
  [PERMIT2_BATCH, 2],
  [TRANSFER, 2],
  [SAFE_TRANSFER, 3],
  [SAFE_TRANSFER_DATA, 3],
])

/**
 * Decoded calls whose last argument is `bytes` for another contract: the receiver of an NFT, or the new code of a proxy. Custos reads
 * whom the call itself names and not what is in there. The number is the argument that says where the bytes start.
 */
const BYTES_AT = new Map<string, number>([
  [SAFE_TRANSFER_DATA, 3],
  [SAFE_TRANSFER_1155, 4],
  [SAFE_BATCH_TRANSFER_1155, 4],
  ['4f1ef286', 1], // upgradeToAndCall(address,bytes)
  ['9623609d', 2], // upgradeAndCall(address,address,bytes)
])

type ControlKind = 'owner' | 'renounce' | 'operator' | 'role' | 'upgrade' | 'votes' | 'credit'

/** Calls that change who controls a contract, or who may act for the sender on it. `at` is the argument that receives the right. */
interface ControlRule {
  kind: ControlKind
  at: number
  /** The argument that says on or off, for operator approvals. */
  flag?: number
  /** The argument that names the affected contract, when it is not `to` (ProxyAdmin). */
  target?: number
}

const CONTROL_RULES = new Map<string, ControlRule>([
  ['f2fde38b', { kind: 'owner', at: 0 }], // transferOwnership(address)
  ['078dfbe7', { kind: 'owner', at: 0 }], // transferOwnership(address,bool,bool)
  ['13af4035', { kind: 'owner', at: 0 }], // setOwner(address)
  ['a6f9dae1', { kind: 'owner', at: 0 }], // changeOwner(address)
  ['c42069ec', { kind: 'owner', at: 0 }], // setPendingOwner(address)
  ['b5ed298a', { kind: 'owner', at: 0 }], // proposeOwner(address)
  ['1627540c', { kind: 'owner', at: 0 }], // nominateNewOwner(address)
  ['634e93da', { kind: 'owner', at: 0 }], // beginDefaultAdminTransfer(address)
  ['704b6c02', { kind: 'owner', at: 0 }], // setAdmin(address)
  ['4dd18bf5', { kind: 'owner', at: 0 }], // setPendingAdmin(address)
  ['75829def', { kind: 'owner', at: 0 }], // transferAdmin(address)
  ['c42cf535', { kind: 'owner', at: 0 }], // setGovernor(address)
  ['7a9e5e4b', { kind: 'owner', at: 0 }], // setAuthority(address)
  ['8f283970', { kind: 'owner', at: 0 }], // changeAdmin(address), on a proxy
  ['7eff275e', { kind: 'owner', at: 1, target: 0 }], // changeProxyAdmin(address,address)
  ['715018a6', { kind: 'renounce', at: -1 }], // renounceOwnership()
  ['eecea000', { kind: 'operator', at: 0, flag: 1 }], // setAuthorization(address,bool), Morpho
  ['558a7297', { kind: 'operator', at: 0, flag: 1 }], // setOperator(address,bool), ERC-6909
  ['110496e5', { kind: 'operator', at: 0, flag: 1 }], // allow(address,bool), Compound III
  ['959b8c3f', { kind: 'operator', at: 0 }], // authorizeOperator(address), ERC-777
  ['2f2ff15d', { kind: 'role', at: 1 }], // grantRole(bytes32,address)
  ['3659cfe6', { kind: 'upgrade', at: 0 }], // upgradeTo(address)
  ['4f1ef286', { kind: 'upgrade', at: 0 }], // upgradeToAndCall(address,bytes)
  ['99a88ec4', { kind: 'upgrade', at: 1, target: 0 }], // upgrade(address,address)
  ['9623609d', { kind: 'upgrade', at: 1, target: 0 }], // upgradeAndCall(address,address,bytes)
  ['5c19a95c', { kind: 'votes', at: 0 }], // delegate(address)
  ['c04a8a10', { kind: 'credit', at: 0 }], // approveDelegation(address,uint256), Aave
])

/** activate() and logCheck(bytes32,uint8) on CustosHub, report(address,uint8) and retract(address) on the Custos registry. */
const HUB_CALLS = new Set(['0f15f4c0', 'dbfe3d6e'])
const REGISTRY_CALLS = new Set(['54cae545', 'f9fb51c8'])
/** deposit() and withdraw(uint256) on the chain's wrapped native token. */
const WRAP_CALLS = new Set(['d0e30db0', '2e1a7d4d'])

export interface DecodedCall {
  reasons: Reason[]
  tokens: string[]
  spenders: string[]
  /** Contracts that the call changes and names in an argument, as a ProxyAdmin does with its proxies. Only a policy looks at them. */
  proxies: string[]
  approvals: Approval[]
}

/**
 * Empty calldata is a plain transfer. A short or unknown selector, or a known one whose arguments could not all be
 * read, is not a known decode. Owner policies depend on this: a call that is not known cannot be matched to an allowlist.
 */
export function isKnownCalldata(data: string): boolean {
  const selector = selectorOf(data)
  if (selector.length === 0) return true
  const needed = KNOWN_SELECTORS.get(selector)
  if (needed === undefined || !hasWords(data, needed)) return false
  return !permitBatchUnreadable(data)
}

/** A Permit2 batch with more rows than are read, or whose layout does not parse. */
export function permitBatchUnreadable(data: string): boolean {
  if (selectorOf(data) !== PERMIT2_BATCH) return false
  const batch = readPermitBatch(data)
  return batch === null || batch.truncated
}

/**
 * True when Custos knows what this call does, so a simulation that shows nothing is an answer. Wider than
 * isKnownCalldata: it adds control changes, ERC-1155 transfers, and a few calls on contracts Custos knows.
 * An upgrade is named by its own reason, and check.ts counts it as a gap because the new code is not read.
 */
export function isDecodedCall(tx: Tx): boolean {
  if (isKnownCalldata(tx.data)) return true
  const selector = selectorOf(tx.data)
  const to = tx.to.toLowerCase()
  const rule = CONTROL_RULES.get(selector)
  if (rule) return hasWords(tx.data, wordsOf(rule))
  if (selector === SAFE_TRANSFER_1155) return hasWords(tx.data, 4)
  if (selector === SAFE_BATCH_TRANSFER_1155) return isBatchReadable(tx.data)
  if (HUB_CALLS.has(selector)) return tx.chainId === 56 && to === HUB_56
  if (REGISTRY_CALLS.has(selector)) return to === REGISTRIES[tx.chainId]
  if (WRAP_CALLS.has(selector)) return to === wrappedNative(tx.chainId)
  return false
}

const wordsOf = (rule: ControlRule): number => Math.max(rule.at, rule.flag ?? -1, rule.kind === 'credit' ? 1 : -1) + 1

/** A decoded call hands bytes to another contract that Custos does not read. Bytes that are not where they should be count too. */
export function carriesData(data: string): boolean {
  const at = BYTES_AT.get(selectorOf(data))
  if (at === undefined) return false
  const offset = Number(wordAt(data, at) ?? -1n)
  return !Number.isSafeInteger(offset) || wordFrom(strip0x(data).slice(8), offset) !== 0n
}

/**
 * The part of the call data in which Custos has compared nobody yet, in hex: all of it for a call that is not decoded, and what
 * comes after the arguments it reads for one that is. Whoever a call takes something from is none of its receivers.
 */
export function unreadPart(tx: Tx): string {
  const selector = selectorOf(tx.data)
  if (onlyLowers(tx.data)) return ''
  const data = strip0x(tx.data)
  if (!isDecodedCall(tx) || tx.to.toLowerCase() === tx.from.toLowerCase()) return data
  // A report to the Custos registry names an address to warn about it.
  if (HUB_CALLS.has(selector) || REGISTRY_CALLS.has(selector) || WRAP_CALLS.has(selector)) return ''
  const rule = CONTROL_RULES.get(selector)
  const words = rule ? wordsOf(rule) : KNOWN_SELECTORS.get(selector) ?? 2
  return data.slice(8 + words * 64)
}

/** Whoever such a call names loses something, so a blocklist has no reason to stop it. */
export function onlyLowers(data: string): boolean {
  return LOWERING.has(selectorOf(data))
}

/** The ids and the amounts of a batch are there, one for one. A token refuses anything else. */
function isBatchReadable(data: string): boolean {
  const args = strip0x(data).slice(8)
  const count = (index: number): number | null => {
    const offset = Number(wordAt(data, index) ?? -1n)
    const length = Number.isSafeInteger(offset) ? Number(wordFrom(args, offset) ?? -1n) : -1
    return length >= 0 && (offset + 32 + length * 32) * 2 <= args.length ? length : null
  }
  const ids = count(2)
  return hasWords(data, 5) && ids !== null && ids === count(3)
}

function hasWords(data: string, count: number): boolean {
  return count <= 0 || wordAt(data, count - 1) !== null
}

export function decodeCalldata(tx: Tx): DecodedCall {
  const reasons: Reason[] = []
  const tokens = new Set<string>()
  const spenders = new Set<string>()
  const approvals: Approval[] = []
  const selector = selectorOf(tx.data)
  const to = tx.to.toLowerCase()

  const addApproval = (approval: Approval) => {
    approvals.push(approval)
    if (isAddress(approval.token)) tokens.add(approval.token)
    if (isAddress(approval.spender) && approval.spender !== ZERO) spenders.add(approval.spender)
  }

  if (selector === PERMIT2_APPROVE) {
    decodePermit2Approve(tx, reasons, addApproval)
  } else if (selector === PERMIT2_PERMIT) {
    decodePermit2Permit(tx, reasons, addApproval)
  } else if (selector === PERMIT2_BATCH) {
    decodePermit2Batch(tx, reasons, addApproval)
  } else if (to === PERMIT2_ADDRESS) {
    reasons.push(permit2Reason())
  }

  if (selector === APPROVE || selector === INCREASE_ALLOWANCE) {
    const spender = addressAt(tx.data, 0)
    const amount = wordAt(tx.data, 1)
    if (spender === ZERO) {
      // spender == address(0) is the only revoke. tokenId 0 is still an approval.
    } else if (spender && amount !== null) {
      const unlimited = isUnlimitedAmount(amount)
      addApproval({
        token: to,
        owner: tx.from,
        spender,
        amount: amount.toString(),
        operator: false,
        unlimited,
      })
      reasons.push(unlimited ? unlimitedApproval(tx.chainId, allowlistable(tx.data, 0, spender)) : approvalReason())
    } else {
      reasons.push(approvalReason())
      if (isAddress(to)) tokens.add(to)
    }
  }

  if (selector === SET_APPROVAL_FOR_ALL) {
    const operator = addressAt(tx.data, 0)
    const approved = wordAt(tx.data, 1)
    if (approved !== 0n) {
      if (operator && operator !== ZERO && approved !== null) {
        addApproval({
          token: to,
          owner: tx.from,
          spender: operator,
          amount: null,
          operator: true,
          unlimited: true,
        })
      } else if (isAddress(to)) {
        tokens.add(to)
      }
      reasons.push({ code: 'approval_for_all', severity: 'danger', message: APPROVAL_FOR_ALL })
    }
  }

  if (selector === PERMIT_SELECTOR || selector === DAI_PERMIT) {
    const owner = addressAt(tx.data, 0) ?? tx.from
    const spender = addressAt(tx.data, 1)
    const amount = selector === DAI_PERMIT ? null : wordAt(tx.data, 2)
    // Any non-zero `allowed` word may be read as true, so only an explicit zero is a revoke.
    const allowed = wordAt(tx.data, 4)
    const unlimited = selector === DAI_PERMIT ? allowed !== null && allowed !== 0n : amount !== null && isUnlimitedAmount(amount)
    if (spender && spender !== ZERO) {
      addApproval({
        token: to,
        owner,
        spender,
        amount: amount === null ? null : amount.toString(),
        operator: false,
        unlimited,
      })
    } else if (isAddress(to)) {
      tokens.add(to)
    }
    reasons.push(
      unlimited
        ? unlimitedApproval(tx.chainId, allowlistable(tx.data, 1, spender))
        : { code: 'permit', severity: 'warn', message: PERMIT },
    )
  }

  if (selector === TRANSFER_FROM_SELECTOR) {
    const recipient = addressAt(tx.data, 1)
    if (isAddress(to)) tokens.add(to)
    if (recipient && recipient !== ZERO) spenders.add(recipient)
    reasons.push({ code: 'transfer_from', severity: 'warn', message: TRANSFER_FROM })
  }

  if (selector === TRANSFER) {
    const recipient = addressAt(tx.data, 0)
    if (isAddress(to)) tokens.add(to)
    if (recipient && recipient !== ZERO) spenders.add(recipient)
  }

  if (selector === SAFE_TRANSFER || selector === SAFE_TRANSFER_DATA || selector === SAFE_TRANSFER_1155 || selector === SAFE_BATCH_TRANSFER_1155) {
    const recipient = addressAt(tx.data, 1)
    if (isAddress(to)) tokens.add(to)
    if (recipient && recipient !== ZERO) spenders.add(recipient)
  }

  const control = CONTROL_RULES.get(selector)
  if (control) decodeControl(tx, control, reasons, spenders)
  const proxy = control?.target === undefined ? null : addressAt(tx.data, control.target)

  // Looked up like a spender. What is said about them depends on their code (delegation.ts).
  for (const { address } of tx.authorizations ?? []) if (address !== ZERO) spenders.add(address)

  return {
    reasons,
    tokens: [...tokens],
    spenders: [...spenders],
    proxies: proxy === null || proxy === ZERO ? [] : [proxy],
    approvals,
  }
}

function decodeControl(tx: Tx, rule: ControlRule, reasons: Reason[], spenders: Set<string>): void {
  const target = (rule.target === undefined ? tx.to : addressAt(tx.data, rule.target) ?? tx.to).toLowerCase()
  if (rule.kind === 'renounce') {
    reasons.push(ownershipTransfer(target, ZERO))
    return
  }
  const recipient = addressAt(tx.data, rule.at)
  // Truncated arguments are reported as unknown calldata. A right given to the sender takes nothing away.
  if (recipient === null || recipient === tx.from.toLowerCase()) return
  if (rule.kind === 'owner') {
    reasons.push(ownershipTransfer(target, recipient))
  } else if (recipient === ZERO) {
    return
  } else if (rule.kind === 'operator') {
    if (rule.flag !== undefined && wordAt(tx.data, rule.flag) === 0n) return
    reasons.push(operatorAuthorized(target, recipient))
  } else if (rule.kind === 'role') {
    reasons.push(roleGranted(target, wordAt(tx.data, 0) ?? 0n, recipient))
  } else if (rule.kind === 'upgrade') {
    reasons.push(contractUpgrade(target, recipient))
  } else if (rule.kind === 'votes') {
    reasons.push(voteDelegation(target, recipient))
  } else {
    const amount = wordAt(tx.data, 1)
    if (amount === 0n) return
    reasons.push(creditDelegation(target, recipient, amount === null || isUnlimitedAmount(amount)))
  }
  if (recipient !== ZERO) spenders.add(recipient)
}

function decodePermit2Approve(tx: Tx, reasons: Reason[], addApproval: (approval: Approval) => void): void {
  reasons.push(permit2Reason())
  const token = addressAt(tx.data, 0)
  const spender = addressAt(tx.data, 1)
  const amount = wordAt(tx.data, 2)
  if (!token || !spender || spender === ZERO || amount === null) return
  const unlimited = isUnlimitedAmount(amount)
  addApproval({
    token,
    owner: tx.from,
    spender,
    amount: amount.toString(),
    operator: false,
    unlimited,
  })
  if (unlimited) reasons.push(unlimitedApproval(tx.chainId, allowlistable(tx.data, 1, spender)))
}

function decodePermit2Permit(tx: Tx, reasons: Reason[], addApproval: (approval: Approval) => void): void {
  reasons.push(permit2Reason())
  const owner = addressAt(tx.data, 0) ?? tx.from
  const token = addressAt(tx.data, 1)
  const amount = wordAt(tx.data, 2)
  const spender = addressAt(tx.data, 5)
  if (!token || !spender || spender === ZERO) return
  const unlimited = amount !== null && isUnlimitedAmount(amount)
  addApproval({
    token,
    owner,
    spender,
    amount: amount === null ? null : amount.toString(),
    operator: false,
    unlimited,
  })
  if (unlimited) reasons.push(unlimitedApproval(tx.chainId, allowlistable(tx.data, 5, spender)))
}

function decodePermit2Batch(tx: Tx, reasons: Reason[], addApproval: (approval: Approval) => void): void {
  reasons.push(permit2Reason())
  const decoded = readPermitBatch(tx.data)
  if (!decoded || decoded.truncated) reasons.push({ code: 'permit_batch_unreadable', severity: 'danger', message: PERMIT_BATCH_UNREADABLE })
  if (!decoded) return
  const owner = decoded.owner ?? tx.from
  let unlimited = false
  for (const detail of decoded.details) {
    if (!isAddress(detail.token) || !decoded.spender || decoded.spender === ZERO) continue
    const rowUnlimited = isUnlimitedAmount(detail.amount)
    if (rowUnlimited) unlimited = true
    addApproval({
      token: detail.token,
      owner,
      spender: decoded.spender,
      amount: detail.amount.toString(),
      operator: false,
      unlimited: rowUnlimited,
    })
  }
  // PermitBatch has a single `spender` field in the struct, shared by every row.
  if (unlimited) reasons.push(unlimitedApproval(tx.chainId, decoded.spenderClean ? decoded.spender : null))
}

interface PermitDetail {
  token: string
  amount: bigint
}

function readPermitBatch(
  data: string,
): { owner: string | null; spender: string | null; spenderClean: boolean; details: PermitDetail[]; truncated: boolean } | null {
  const args = strip0x(data).slice(8)
  const owner = wordFrom(args, 0)
  const batchOffset = wordFrom(args, 32)
  if (owner === null || batchOffset === null || !Number.isSafeInteger(Number(batchOffset))) return null
  const tuple = Number(batchOffset)
  const arrayOffset = wordFrom(args, tuple)
  const spender = wordFrom(args, tuple + 32)
  if (arrayOffset === null || spender === null || !Number.isSafeInteger(Number(arrayOffset))) return null
  const arrayPos = tuple + Number(arrayOffset)
  if (!Number.isSafeInteger(arrayPos)) return null
  const lengthWord = wordFrom(args, arrayPos)
  if (lengthWord === null) return null
  const length = Number(lengthWord)
  if (!Number.isSafeInteger(length) || length < 0) return null
  const details: PermitDetail[] = []
  for (let i = 0; i < Math.min(length, PERMIT_BATCH_ROWS); i++) {
    const base = arrayPos + 32 + i * 128
    const token = wordFrom(args, base)
    const amount = wordFrom(args, base + 32)
    if (token === null || amount === null) return null
    details.push({ token: toAddress(token), amount })
  }
  return { owner: toAddress(owner), spender: toAddress(spender), spenderClean: spender >> 160n === 0n, details, truncated: length > PERMIT_BATCH_ROWS }
}

function wordFrom(args: string, byteOffset: number): bigint | null {
  const start = byteOffset * 2
  if (start < 0 || start + 64 > args.length) return null
  const hex = args.slice(start, start + 64)
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) return null
  return BigInt('0x' + hex)
}

/**
 * The spender to look up on the allowlist. A word with non-zero high 12 bytes is not a cleanly
 * encoded address, so it is treated as unknown (null) and the unlimited approval stays danger.
 */
function allowlistable(data: string, index: number, spender: string | null): string | null {
  return isCleanAddressWord(data, index) ? spender : null
}

function permit2Reason(): Reason {
  return { code: 'permit2', severity: 'warn', message: PERMIT2 }
}

function approvalReason(): Reason {
  return { code: 'approval', severity: 'warn', message: APPROVAL }
}
