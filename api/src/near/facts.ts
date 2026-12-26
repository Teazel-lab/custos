import type { Role } from '../lookalike'
import type { Approval } from '../types'
import type { ParsedNear } from './parse'
import { readCall, readInstruction, type NearCall } from './methods'
import { itemOf } from './plain'
import { NEAR, nearToken, WNEAR } from './tokens'
import type { NearAction, NearDelegate, NearSignature } from './tx'

/** What a request says, before anything is read from the chain. Pure: no network. */

/** One thing an account does to a receiver. */
export interface Step {
  action: NearAction
  /** What a function call asks for. Null for any other action. */
  call: NearCall | null
  /** An earlier step of the same transaction made the receiver a new account, so changes to it are its setup. */
  isNew: boolean
}

/** Steps with one signer and one receiver: a transaction, or a delegate action. NEAR runs all of them or none. */
export interface Unit {
  signer: string | null
  receiver: string
  steps: Step[]
  key: string | null
  nonce: bigint | null
  plainNonce: boolean
  signature: NearSignature | null
  /** Set for a delegate action. `relayer` sends it, and is null when only the delegate action was given. */
  delegate: { of: NearDelegate; relayer: string | null } | null
}

export interface Movement {
  owner: string | null
  asset: string
  /** Null for a burn. The owner itself for NEAR that goes to a gas key of the own account. */
  to: string | null
  amount: bigint
  /** One of a kind, so there is no share of a balance. */
  isItem?: boolean
  /** Goes to a pool of the official staking factory, which the owner can take it back from. */
  isStake?: boolean
}

export interface Facts {
  units: Unit[]
  /** Every account that signs something here. */
  owners: string[]
  moves: Movement[]
  approvals: Approval[]
  /** Who receives funds, rights or a call. */
  parties: Map<string, Role>
  tokens: Set<string>
  /** Yocto NEAR that becomes wNEAR, by owner. Unwrapping counts the other way. */
  wrapped: Map<string | null, bigint>
  /** The same without what is unwrapped. Each transaction of a request runs on its own, so an unwrap that fails gives nothing back. */
  deposited: Map<string | null, bigint>
}

const OPERATOR_ANY = '*'

function unit(signer: string | null, receiver: string, actions: NearAction[], rest: Omit<Unit, 'signer' | 'receiver' | 'steps'>): Unit {
  let isNew = false
  const steps = actions.map((action): Step => {
    const call = action.type === 'FunctionCall' ? readCall(receiver, action.method, action.args) : null
    const step = { action, call, isNew }
    // Nobody can create the account they already have, so this never hides a change to the own one.
    if (action.type === 'CreateAccount' && signer !== null && receiver !== signer) isNew = true
    return step
  })
  return { signer, receiver, steps, ...rest }
}

function delegateUnit(delegate: NearDelegate, signature: NearSignature | null, relayer: string | null): Unit {
  return unit(delegate.sender, delegate.receiver, delegate.actions, { key: delegate.key, nonce: null, plainNonce: false, signature, delegate: { of: delegate, relayer } })
}

export function collect({ transactions, delegates, isClaimed }: ParsedNear): Facts {
  const units = transactions.flatMap((tx) => [
    unit(tx.signer, tx.receiver, tx.actions, { key: tx.key, nonce: tx.nonce, plainNonce: tx.plainNonce, signature: tx.signature, delegate: null }),
    ...tx.actions.flatMap((action) => (action.type === 'Delegate' ? [delegateUnit(action.delegate, action.signature, tx.signer)] : [])),
  ])
  units.push(...delegates.map((item) => delegateUnit(item.delegate, item.signature, null)))
  const out: Facts = {
    units, owners: [...new Set(units.flatMap((item) => (item.signer === null ? [] : [item.signer])))],
    moves: [], approvals: [], parties: new Map(), tokens: new Set(), wrapped: new Map(), deposited: new Map(),
  }
  for (const item of units) for (const step of item.steps) collectStep(item, step, isClaimed, out)
  return out
}

function collectStep({ signer, receiver }: Unit, { action, call }: Step, isClaimed: boolean, out: Facts): void {
  const isOwn = signer === receiver
  const move = (asset: string, to: string | null, amount: bigint, extra: Pick<Movement, 'isItem' | 'isStake'> = {}) => {
    if (to !== signer || signer === null) out.moves.push({ owner: signer, asset, to, amount, ...extra })
  }
  const pay = (amount: bigint, extra?: Pick<Movement, 'isStake'>) => {
    if (!isOwn && amount > 0n) move(NEAR, receiver, amount, extra)
  }
  // Only the signer of this very step is no other party: a relayer that sends a delegate action can also be paid by it.
  // A signer that only the JSON names is one too, because the user may be somebody else.
  const party = (id: string | null, role: Role) => {
    if (id !== null && (id !== signer || isClaimed) && !out.parties.has(id)) out.parties.set(id, role)
  }
  const allow = (token: string, spender: string, amount: string | null, operator: boolean, unlimited: boolean) =>
    out.approvals.push({ token, owner: signer ?? '', spender, amount, operator, unlimited })
  switch (action.type) {
    case 'Transfer':
      pay(action.deposit)
      party(receiver, 'recipient')
      return
    case 'TransferToGasKey':
      // On the own account too: the NEAR leaves what the account can spend, and whoever has the key can burn it on fees.
      if (action.deposit > 0n) out.moves.push({ owner: signer, asset: NEAR, to: receiver, amount: action.deposit })
      party(receiver, 'recipient')
      return
    case 'DeterministicStateInit':
    case 'UniversalStateInit':
      pay(action.deposit)
      party(receiver, 'contract')
      return
    case 'CreateAccount':
      party(receiver, 'recipient')
      return
    case 'DeleteAccount':
      party(action.beneficiary, 'recipient')
      return
    case 'UseGlobalContract':
      if ('account' in action.contract) party(action.contract.account, 'contract')
      return
    case 'AddKey': {
      const { call: limited } = action.permission
      if (limited) {
        party(limited.receiver, 'contract')
        allow(limited.receiver, action.key, limited.allowance?.toString() ?? null, limited.methods.length === 0, limited.allowance === null && action.permission.gasKey === null)
      } else allow(NEAR, action.key, null, true, true)
      return
    }
    case 'FunctionCall':
      break
    default:
      return
  }
  const { deposit } = action
  // One yocto is only proof that a full access key signed.
  if (deposit > 1n && call!.kind !== 'wrap') pay(deposit, { isStake: call!.kind === 'staking' })
  if (!nearToken(receiver)) party(receiver, 'contract')
  switch (call!.kind) {
    case 'ft_transfer': {
      out.tokens.add(receiver)
      move(receiver, call!.to, call!.amount)
      party(call!.to, 'recipient')
      if (call!.msg !== null) party(readInstruction(call!.to, call!.msg).creditedTo, 'recipient')
      return
    }
    case 'ft_burn':
      out.tokens.add(receiver)
      move(receiver, null, call!.amount)
      return
    case 'ft_approve':
      out.tokens.add(receiver)
      party(call!.spender, 'spender')
      allow(receiver, call!.spender, call!.amount.toString(), false, call!.amount >= 1n << 127n)
      return
    case 'nft_transfer':
      out.tokens.add(receiver)
      move(itemOf(receiver, call!.id), call!.to, 1n, { isItem: true })
      party(call!.to, 'recipient')
      return
    case 'mt_transfer':
      out.tokens.add(receiver)
      for (const [id, amount] of call!.items) move(itemOf(receiver, id), call!.to, amount)
      party(call!.to, 'recipient')
      return
    case 'nft_approve':
      out.tokens.add(receiver)
      party(call!.spender, 'spender')
      allow(itemOf(receiver, call!.id), call!.spender, '1', false, false)
      return
    case 'operator':
      out.tokens.add(receiver)
      party(call!.spender, 'spender')
      allow(itemOf(receiver, OPERATOR_ANY), call!.spender, null, true, true)
      return
    case 'ownership':
      party(call!.to, 'spender')
      return
    case 'intents_key':
      allow(receiver, call!.key, null, true, true)
      return
    case 'wrap':
    case 'unwrap':
      out.tokens.add(WNEAR)
      out.wrapped.set(signer, (out.wrapped.get(signer) ?? 0n) + (call!.kind === 'wrap' ? deposit : -call!.amount))
      if (call!.kind === 'wrap') out.deposited.set(signer, (out.deposited.get(signer) ?? 0n) + deposit)
  }
}
