import { isAccountId } from './account'
import { utf8 } from './borsh'
import { INTENTS, isStakingPool, WNEAR } from './tokens'
import { publicKey } from './tx'

/**
 * What a function call asks for, from its method name and JSON arguments: NEP-141 and NEP-245 tokens, NEP-171 and NEP-178
 * NFTs, NEP-145 storage, wrapped NEAR, staking pools and the usual DeFi names. The contract decides what a method really does.
 */
export type NearCall =
  /** `msg` is not null for the _call forms, which make the receiver act on it. */
  | { kind: 'ft_transfer'; to: string; amount: bigint; msg: string | null }
  | { kind: 'ft_burn'; amount: bigint }
  | { kind: 'ft_approve'; spender: string; amount: bigint }
  | { kind: 'nft_transfer'; to: string; id: string; msg: string | null }
  | { kind: 'mt_transfer'; to: string; items: [id: string, amount: bigint][]; msg: string | null }
  | { kind: 'nft_approve'; spender: string; id: string; msg: string | null }
  | { kind: 'operator'; spender: string }
  | { kind: 'nft_revoke'; id: string | null; spender: string | null }
  | { kind: 'storage_deposit'; account: string | null }
  | { kind: 'storage_withdraw' }
  | { kind: 'storage_unregister'; force: boolean }
  | { kind: 'wrap' }
  | { kind: 'unwrap'; amount: bigint }
  /** A call to a pool of the official staking factory. */
  | { kind: 'staking'; verb: string; adds: boolean }
  | { kind: 'ownership'; to: string | null }
  | { kind: 'admin' }
  | { kind: 'intents_key'; key: string }
  | { kind: 'swap'; hasNoMinimum: boolean }
  /** `like` names the standard method whose arguments cannot be read. */
  | { kind: 'unknown'; like: boolean }

type Args = Record<string, unknown>

/** The arguments as an object, or null. No arguments are an empty object, as contracts see them. */
export function jsonArgs(args: Uint8Array): Args | null {
  if (args.length === 0) return {}
  const text = utf8(args)
  if (text === null) return null
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Args) : null
  } catch {
    return null
  }
}

export interface Texts {
  /** `isBytes`: these are bytes and no plain text, so the length of a name can stand in front of it. */
  list: { text: string; isName: boolean; isBytes?: true }[]
  /** There was more than Custos reads, so a name can be missing. */
  isCut: boolean
}

/** Characters read in one call, over all layers. Each layer of base64 or hex is shorter than the one around it, so no ordinary call comes near. */
const MAX_TEXT = 1 << 20

/** What a text can stand for: the bytes in base64, with either alphabet, and the ones in hex. */
function bytesIn(text: string): Uint8Array[] {
  const out: Uint8Array[] = []
  if (/^(?:0x)?(?:[0-9a-f]{2}){2,}$/i.test(text)) out.push(Uint8Array.from(text.replace(/^0x/i, '').match(/../g)!, (pair) => parseInt(pair, 16)))
  if (/^[A-Za-z0-9+/_-]{3,}={0,2}$/.test(text)) {
    try {
      out.push(Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (char) => char.charCodeAt(0)))
    } catch {
      // Not base64.
    }
  }
  return out
}

const isByte = (value: unknown): value is number => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value < 256

/**
 * Every name and every text in the arguments, also inside JSON that is a text, base64, hex or a list of bytes itself, as routers and
 * DAOs take it, at any depth. Bytes are one text more, with a character for each, because not every contract takes JSON.
 */
export function textsIn(args: Uint8Array): Texts {
  const list: Texts['list'] = []
  let left = MAX_TEXT
  // A list and not a function that calls itself: whoever writes the arguments chooses how deep they go.
  const open: unknown[] = [args]
  const parse = (text: string) => {
    if (!/^\s*[[{"]/.test(text)) return
    try {
      open.push(JSON.parse(text))
    } catch {
      // Not JSON.
    }
  }
  for (let value = open.pop(); value !== undefined; value = open.pop()) {
    if (value instanceof Uint8Array) {
      left -= value.length
      if (left < 0) return { list, isCut: true }
      const text = Array.from(value, (byte) => String.fromCharCode(byte)).join('')
      // JSON has none of these, and in it a character in front of a name is never its length.
      list.push({ text, isName: false, ...(/[\0-\x08\x0e-\x1f]/.test(text) ? { isBytes: true as const } : {}) })
      parse(utf8(value) ?? '')
    } else if (typeof value === 'string') {
      left -= value.length
      if (left < 0) return { list, isCut: true }
      list.push({ text: value, isName: false })
      parse(value)
      for (const bytes of bytesIn(value)) open.push(bytes)
    } else if (Array.isArray(value)) {
      if (value.length > 1 && value.every(isByte)) open.push(Uint8Array.from(value))
      else for (const item of value) open.push(item)
    } else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) {
        list.push({ text: name, isName: true })
        open.push(item)
      }
    }
  }
  return { list, isCut: false }
}

/** The widest length that a format writes in front of a text, less the byte that is not zero. */
const LENGTH_ZEROS = 7

/** How many zeros follow the length of the name in the bytes in front of it, as Borsh writes 4 bytes with the lowest first. Null when it is not there. */
function zerosOfLength(text: string, at: number, length: number): number | null {
  let zeros = 0
  while (zeros < LENGTH_ZEROS && text.charCodeAt(at - 1 - zeros) === 0) zeros++
  return text.charCodeAt(at - 1 - zeros) === length ? zeros : null
}

/**
 * Whether one of the texts has this account ID in it. An ID without a dot can be an ordinary word, so it has to be the whole of a
 * value. Any other one may stand in a longer text, but not as a part of a longer ID. In bytes the length in front says where a name
 * ends, whatever comes after it.
 */
export function namesAccount(texts: Texts['list'], account: string): boolean {
  const isWord = !account.includes('.') && account.length < 32
  const isPart = (char: string | undefined) => char !== undefined && /[a-z0-9._-]/.test(char)
  return texts.some(({ text, isName, isBytes }) => {
    if (isWord && !isBytes) return !isName && text === account
    if (isWord && text === account) return true
    for (let at = text.indexOf(account); at >= 0; at = text.indexOf(account, at + 1)) {
      const zeros = isBytes ? zerosOfLength(text, at, account.length) : null
      // A word needs the whole length of Borsh, because one byte in front of it can be anything.
      if (isWord ? zeros === 3 : zeros !== null || (!isPart(text[at - 1]) && !isPart(text[at + account.length]))) return true
    }
    return false
  })
}

/** The SDK writes a u128 as a decimal string and refuses anything else. */
const u128 = (value: unknown): bigint | null => (typeof value === 'string' && /^\d{1,39}$/.test(value) && BigInt(value) < 1n << 128n ? BigInt(value) : null)
const id = (value: unknown): string | null => (isAccountId(value) ? value : null)
const text = (value: unknown): string | null => (typeof value === 'string' ? value : null)

const OWNERSHIP = new Set(['set_owner', 'set_owner_id', 'change_owner', 'transfer_ownership', 'propose_owner', 'propose_new_owner', 'update_owner', 'new_owner', 'owner_set'])
const OWNER_FIELDS = ['owner_id', 'new_owner', 'new_owner_id', 'owner', 'account_id', 'proposed_owner', 'receiver_id']
const ADMIN = /^(?:upgrade|update_contract|deploy|up_\w+|acl_\w+|pa_\w+|migrate|add_(?:full_access|public)_key|attach_full_access_key|set_admin|add_admin|add_operator|set_operator|grant_role|withdraw_owner)$/
const STAKING: Readonly<Record<string, boolean>> = { deposit: true, deposit_and_stake: true, stake: false, stake_all: false, unstake: false, unstake_all: false, withdraw: false, withdraw_all: false, ping: false }

const UNREADABLE: NearCall = { kind: 'unknown', like: true }
const UNKNOWN: NearCall = { kind: 'unknown', like: false }

export function readCall(contract: string, method: string, bytes: Uint8Array): NearCall {
  const args = jsonArgs(bytes)
  if (contract === WNEAR && method === 'near_deposit') return { kind: 'wrap' }
  if (isStakingPool(contract) && Object.prototype.hasOwnProperty.call(STAKING, method)) return { kind: 'staking', verb: method, adds: STAKING[method]! }
  const known = standard(contract, method, args ?? {})
  if (known) return args === null ? UNREADABLE : known
  if (OWNERSHIP.has(method)) {
    const field = OWNER_FIELDS.find((name) => args?.[name] !== undefined)
    return { kind: 'ownership', to: field ? id(args![field]) : null }
  }
  if (ADMIN.test(method)) return { kind: 'admin' }
  return UNKNOWN
}

/** Null when the method is no standard one. */
function standard(contract: string, method: string, args: Args): NearCall | null {
  const to = id(args.receiver_id)
  const amount = u128(args.amount)
  const isCall = method.endsWith('_call')
  const msg = isCall ? text(args.msg) : null
  // The _call forms need a message, also an empty one.
  const complete = !isCall || msg !== null
  switch (method) {
    case 'ft_transfer':
    case 'ft_transfer_call':
      return to !== null && amount !== null && complete ? { kind: 'ft_transfer', to, amount, msg } : UNREADABLE
    case 'ft_burn':
    case 'burn':
      return amount === null ? UNREADABLE : { kind: 'ft_burn', amount }
    case 'ft_approve':
    case 'approve':
    case 'inc_allowance': {
      const spender = id(args.spender_id ?? args.escrow_account_id ?? args.account_id ?? args.spender)
      return spender !== null && amount !== null ? { kind: 'ft_approve', spender, amount } : UNREADABLE
    }
    case 'nft_transfer':
    case 'nft_transfer_call': {
      const token = text(args.token_id)
      return to !== null && token !== null && complete ? { kind: 'nft_transfer', to, id: token, msg } : UNREADABLE
    }
    case 'mt_transfer':
    case 'mt_transfer_call': {
      const token = text(args.token_id)
      return to !== null && token !== null && amount !== null && complete ? { kind: 'mt_transfer', to, items: [[token, amount]], msg } : UNREADABLE
    }
    case 'mt_batch_transfer':
    case 'mt_batch_transfer_call': {
      const [ids, amounts] = [args.token_ids, args.amounts]
      if (to === null || !complete || !Array.isArray(ids) || !Array.isArray(amounts) || ids.length !== amounts.length) return UNREADABLE
      const items = ids.map((token, i): [string | null, bigint | null] => [text(token), u128(amounts[i])])
      return items.every((item): item is [string, bigint] => item[0] !== null && item[1] !== null) ? { kind: 'mt_transfer', to, items, msg } : UNREADABLE
    }
    case 'nft_approve': {
      const [token, spender] = [text(args.token_id), id(args.account_id)]
      return token !== null && spender !== null ? { kind: 'nft_approve', spender, id: token, msg: text(args.msg) } : UNREADABLE
    }
    case 'nft_approve_all':
    case 'nft_set_approval_for_all':
    case 'set_approval_for_all': {
      const spender = id(args.account_id ?? args.operator_id ?? args.operator)
      return spender === null ? UNREADABLE : args.approved === false ? { kind: 'nft_revoke', id: null, spender } : { kind: 'operator', spender }
    }
    case 'nft_revoke':
    case 'nft_revoke_all': {
      const token = text(args.token_id)
      return token === null ? UNREADABLE : { kind: 'nft_revoke', id: token, spender: method === 'nft_revoke' ? id(args.account_id) : null }
    }
    case 'storage_deposit':
      return args.account_id === undefined || args.account_id === null || id(args.account_id) !== null ? { kind: 'storage_deposit', account: id(args.account_id) } : UNREADABLE
    case 'storage_withdraw':
      return { kind: 'storage_withdraw' }
    case 'storage_unregister':
      return args.force === undefined || args.force === null || typeof args.force === 'boolean' ? { kind: 'storage_unregister', force: args.force === true } : UNREADABLE
    case 'near_withdraw':
      return contract !== WNEAR ? null : amount === null ? UNREADABLE : { kind: 'unwrap', amount }
    case 'add_public_key': {
      if (contract !== INTENTS) return null
      const key = typeof args.public_key === 'string' ? publicKey(args.public_key) ?? args.public_key.slice(0, 200) : null
      return key === null ? UNREADABLE : { kind: 'intents_key', key }
    }
    case 'swap':
    case 'swap_by_output':
      return { kind: 'swap', hasNoMinimum: hasNoMinimum(args.actions) }
    default:
      return null
  }
}

/**
 * True for a swap that takes any price. The actions are those of Ref Finance: a route has several steps, and only the ones
 * that end in the token of the last step need a minimum.
 */
export function hasNoMinimum(actions: unknown): boolean {
  if (!Array.isArray(actions) || actions.length === 0) return false
  const steps = actions.map((item) => (item && typeof item === 'object' ? (item as Args) : {}))
  const wanted = steps.at(-1)!.token_out
  if (typeof wanted !== 'string') return false
  return steps.filter((step) => step.token_out === wanted).every((step) => u128(step.min_amount_out) === 0n)
}

/** What a token transfer tells its receiver to do. */
export function readInstruction(receiver: string, msg: string): { creditedTo: string | null; hasNoMinimum: boolean } {
  let body: Args = {}
  try {
    const value: unknown = JSON.parse(msg)
    if (value && typeof value === 'object') body = value as Args
  } catch {
    // Not JSON. NEAR Intents also takes the bare account ID.
  }
  return { creditedTo: receiver === INTENTS ? id(body.receiver_id) ?? id(msg) : null, hasNoMinimum: hasNoMinimum(body.actions) }
}
