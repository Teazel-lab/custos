import type { AuthEntry, HostCall, Invocation, ScVal } from './scval'
import { addressOf } from './strkey'
import type { Operation } from './tx'

/** What the standard token methods (SEP-41, the Stellar Asset Contract and SEP-50 for NFTs) and a few others mean. */
export type ContractCall =
  | { kind: 'transfer'; from: string; to: string; amount: bigint; spender: string | null }
  | { kind: 'burn'; from: string; amount: bigint; spender: string | null }
  /** `until` is a ledger. */
  | { kind: 'approve'; from: string; spender: string; amount: bigint; until: bigint }
  | { kind: 'nft_transfer'; from: string; to: string; id: string }
  | { kind: 'nft_approve'; from: string; spender: string; id: string }
  | { kind: 'operator'; from: string; spender: string }
  | { kind: 'clawback'; from: string; amount: bigint }
  | { kind: 'mint'; to: string; amount: bigint }
  | { kind: 'authorize'; id: string; on: boolean }
  /** Somebody else gets control of the contract. Null when the new one cannot be read. */
  | { kind: 'admin'; to: string | null }
  /** The code of the contract is replaced. */
  | { kind: 'upgrade' }
  | { kind: 'view' }
  /** `isOdd`: the name of a standard method with arguments that do not fit. */
  | { kind: 'unknown'; isOdd: boolean }

const VIEWS = new Set(['allowance', 'balance', 'authorized', 'decimals', 'name', 'symbol', 'admin', 'owner_of', 'token_uri', 'total_supply'])
const ADMIN = new Set(['set_admin', 'set_owner', 'transfer_ownership', 'transfer_admin', 'change_admin', 'propose_admin', 'set_new_admin'])
const UPGRADE = new Set(['upgrade', 'upgrade_contract', 'update_contract', 'update_current_contract_wasm', 'update_wasm', 'set_wasm', 'upgrade_wasm', 'commit_upgrade', 'apply_upgrade', 'apply_upgrades'])
const STANDARD = new Set(['transfer', 'transfer_from', 'approve', 'burn', 'burn_from', 'clawback', 'mint', 'set_authorized', 'approve_for_all'])

/** Without the id that a muxed address adds: the same account gets it. */
const address = (value: ScVal | undefined): string | null => (value?.type === 'address' ? addressOf(value.id) ?? value.id : null)
/** Amounts are i128. */
const amount = (value: ScVal | undefined): bigint | null => (value?.type === 'i128' && value.value >= 0n ? value.value : null)
/** The id of an NFT is a plain number. */
const item = (value: ScVal | undefined): string | null => (value && ['u32', 'u64', 'u128', 'u256', 'i32', 'i64'].includes(value.type) && 'value' in value ? String(value.value) : null)
const ledger = (value: ScVal | undefined): bigint | null => (value?.type === 'u32' ? value.value : null)

export function readCall(fn: string, args: ScVal[]): ContractCall {
  const [a, b, c, d] = args
  const [first, second, third] = [address(a), address(b), address(c)]
  if (fn === 'transfer' && args.length === 3 && first && second) {
    const [sum, id] = [amount(c), item(c)]
    if (sum !== null) return { kind: 'transfer', from: first, to: second, amount: sum, spender: null }
    if (id !== null) return { kind: 'nft_transfer', from: first, to: second, id }
  }
  if (fn === 'transfer_from' && args.length === 4 && first && second && third) {
    const [sum, id] = [amount(d), item(d)]
    if (sum !== null) return { kind: 'transfer', from: second, to: third, amount: sum, spender: first }
    if (id !== null) return { kind: 'nft_transfer', from: second, to: third, id }
  }
  if (fn === 'approve' && args.length === 4 && first && second) {
    const [sum, id, until] = [amount(c), item(c), ledger(d)]
    if (sum !== null && until !== null) return { kind: 'approve', from: first, spender: second, amount: sum, until }
    if (id !== null) return { kind: 'nft_approve', from: first, spender: second, id }
  }
  if (fn === 'approve_for_all' && first && second) return { kind: 'operator', from: first, spender: second }
  if (fn === 'burn' && args.length === 2 && first && amount(b) !== null) return { kind: 'burn', from: first, amount: amount(b)!, spender: null }
  if (fn === 'burn_from' && args.length === 3 && first && second && amount(c) !== null) return { kind: 'burn', from: second, amount: amount(c)!, spender: first }
  if (fn === 'clawback' && args.length === 2 && first && amount(b) !== null) return { kind: 'clawback', from: first, amount: amount(b)! }
  if (fn === 'mint' && args.length === 2 && first && amount(b) !== null) return { kind: 'mint', to: first, amount: amount(b)! }
  if (fn === 'set_authorized' && args.length === 2 && first && b?.type === 'bool') return { kind: 'authorize', id: first, on: b.value }
  // The new one comes last when the old one is named too.
  if (ADMIN.has(fn)) return { kind: 'admin', to: args.map(address).filter((id) => id !== null).at(-1) ?? null }
  if (UPGRADE.has(fn)) return { kind: 'upgrade' }
  if (VIEWS.has(fn)) return { kind: 'view' }
  return { kind: 'unknown', isOdd: STANDARD.has(fn) }
}

const ASKS_FIRST = new Set<ContractCall['kind']>(['transfer', 'burn', 'approve', 'nft_transfer', 'nft_approve', 'operator'])

/** Whoever a standard call needs a signature of. It is always named first: the owner, or the one an owner allowed to take something. */
export const needsOf = (fn: string, args: ScVal[]): string | null => (ASKS_FIRST.has(readCall(fn, args).kind) ? address(args[0]) : null)

/** One call in a request. */
export interface FoundCall {
  contract: string
  fn: string
  args: ScVal[]
  read: ContractCall
  /** The accounts whose signature allows it. More than one can have to. */
  by: string[]
  /** Somewhere below the call the transaction makes, so only the authorization shows it. */
  isInner: boolean
}

/** Everything a contract operation does or allows, and contracts that authorizations let somebody make. */
export interface Calls {
  calls: FoundCall[]
  creates: Extract<HostCall, { type: 'create' }>[]
}

const textOf = (content: unknown): string => JSON.stringify(content, (_, value: unknown) => (typeof value === 'bigint' ? value.toString() : value))
const keyOf = ({ contract, fn, args }: { contract: string; fn: string; args: ScVal[] }): string => textOf([contract, fn, args])

/**
 * Reads the call itself and the tree of every authorization. The same call shows up in more than one tree when more than one
 * account has to allow it, but it happens once. One account that allows it twice, in one tree or in two, allows it to happen
 * twice, so the most that any account allows counts. What the simulation recorded repeats what the request already has.
 */
export function readCalls(operation: Extract<Operation, { type: 'invoke_host_function' }>, owner: string, recorded: AuthEntry[] = []): Calls {
  const found = new Map<string, FoundCall[]>()
  const creates = new Map<string, Calls['creates'][number]>()
  const addCreate = (call: Calls['creates'][number]) => creates.set(textOf(call), call)
  const counts = new Map<string, Map<string, number>>()
  const addTree = (root: Invocation, by: string, from: 'call' | 'request' | 'simulation') => {
    const seen = counts.get(`${from}|${by}`) ?? new Map<string, number>()
    counts.set(`${from}|${by}`, seen)
    const walk = ({ call, subs }: Invocation, isInner: boolean) => {
      if (call.type === 'create') addCreate(call)
      else {
        const key = keyOf(call)
        const count = (seen.get(key) ?? 0) + 1
        seen.set(key, count)
        const list = found.get(key) ?? []
        if (list.length < count) list.push({ contract: call.contract, fn: call.fn, args: call.args, read: readCall(call.fn, call.args), by: [by], isInner })
        else if (!list[count - 1]!.by.includes(by)) list[count - 1]!.by.push(by)
        found.set(key, list)
      }
      for (const sub of subs) walk(sub, true)
    }
    walk(root, false)
  }
  if (operation.call.type === 'create') addCreate(operation.call)
  if (operation.call.type === 'invoke') addTree({ call: operation.call, subs: [] }, owner, 'call')
  const top = operation.call.type === 'invoke' ? keyOf(operation.call) : null
  for (const [entry, from] of [...operation.auth.map((entry) => [entry, 'request'] as const), ...recorded.map((entry) => [entry, 'simulation'] as const)]) {
    addTree(entry.root, entry.address ?? owner, from)
    // A tree may start below the call of the transaction: a contract asks for a transfer that is its own root.
    if (entry.root.call.type === 'invoke' && keyOf(entry.root.call) !== top) found.get(keyOf(entry.root.call))!.forEach((call) => { call.isInner = true })
  }
  return { calls: [...found.values()].flat(), creates: [...creates.values()] }
}
