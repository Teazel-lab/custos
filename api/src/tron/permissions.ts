import type { Reason, Severity } from '../types'
import { shortTron } from './plain'
import type { Values } from './tx'

/**
 * AccountPermissionUpdateContract: the way Tron wallets are taken over. One signature replaces every permission of the
 * account at once. Whoever is on the owner permission can do anything, including locking the wallet's own key out. Whoever is
 * on an active permission can send every contract type its operations bitmap allows.
 */

type Explained = Reason & { explanation: string }

/** What an account's permissions are now, from the node. Null when they could not be read. */
export interface CurrentPermissions {
  /** Null when the node lists none: the account then controls itself alone. */
  owner: Values | null
  actives: Values[]
}

export interface PermissionFindings {
  reasons: Explained[]
  actions: string[]
  /** Every other address that gets or keeps rights. */
  others: string[]
  /** True when a part of the update could not be read. */
  unreadable: boolean
}

interface Permission {
  threshold: bigint
  weights: Map<string, bigint>
  /** Contract type numbers. Null when the bitmap is missing or malformed, which is judged as everything. */
  operations: Set<number> | null
}

/** Voting, collecting the account's own rewards, and collecting unstaked TRX: nothing leaves the account. */
const HARMLESS = new Set([4, 13, 56])
const RIGHTS: readonly [ids: number[], text: string][] = [
  [[46], 'change the permissions again'],
  [[31], 'call any contract, which covers sending and approving every TRC-20 token'],
  [[1], 'send TRX'],
  [[2], 'send TRC-10 tokens'],
  [[57, 58], 'delegate your energy and bandwidth'],
  [[11, 12, 54, 55, 59], 'stake and unstake your TRX'],
  [[30], 'deploy contracts'],
  [[41, 42, 43, 44, 52, 53], 'trade your TRC-10 tokens'],
]

/** Contract type n is bit n % 8 of byte n / 8. https://developers.tron.network/docs/multi-signature */
export function operationIds(hex: string): Set<number> | null {
  if (!/^[0-9a-f]{64}$/.test(hex)) return null
  const ids = new Set<number>()
  for (let id = 0; id < 256; id++) {
    const byte = Number.parseInt(hex.slice((id >> 3) * 2, (id >> 3) * 2 + 2), 16)
    if ((byte >> (id & 7)) & 1) ids.add(id)
  }
  return ids
}

function read(value: Values): Permission {
  const weights = new Map<string, bigint>()
  for (const key of value.keys as Values[]) {
    if (typeof key.address === 'string') weights.set(key.address, (weights.get(key.address) ?? 0n) + (key.weight as bigint))
  }
  return { threshold: value.threshold as bigint, weights, operations: operationIds(value.operations as string) }
}

const alone = (permission: Permission, address: string) => permission.threshold > 0n && (permission.weights.get(address) ?? 0n) >= permission.threshold

/** `key` can do more toward the threshold than it could before. */
function stronger(key: string, now: Permission, before: Permission): boolean {
  const old = before.weights.get(key)
  return old === undefined || (now.weights.get(key) as bigint) * before.threshold > old * now.threshold
}

function rightsText(operations: Set<number> | null): string {
  if (operations === null) return 'do anything the account can do'
  const parts = RIGHTS.filter(([ids]) => ids.some((id) => operations.has(id))).map(([, text]) => text)
  if (parts.length === 0) return 'use other rights of the account'
  const last = parts.pop() as string
  return parts.length > 0 ? `${parts.join(', ')} and ${last}` : last
}

const names = (addresses: string[]) => addresses.map(shortTron).join(', ')

export function permissionRules(owner: string, value: Values, current: CurrentPermissions | null): PermissionFindings {
  const out: PermissionFindings = { reasons: [], actions: [], others: [], unreadable: false }
  const add = (code: string, severity: Severity, message: string, explanation: string) => out.reasons.push({ code, severity, message, explanation })
  const foreign = (permission: Permission) => [...permission.weights.keys()].filter((address) => address !== owner)
  const others = new Set<string>()
  const kept = new Set<string>()
  const sole: Permission = { threshold: 1n, weights: new Map([[owner, 1n]]), operations: null }
  const before = current && (current.owner ? read(current.owner) : sole)
  const beforeActives = current?.actives.map(read) ?? []

  if (value.owner === null || (value.actives as Values[]).length === 0) {
    out.unreadable = true
    add('tron_permission_invalid', 'warn', `The permission update of ${owner} leaves out the owner permission or every active permission.`,
      'This permission update is not complete, and Tron would refuse it. Do not sign an update you cannot read in full.')
  }

  if (value.owner !== null) {
    const now = read(value.owner as Values)
    const keys = foreign(now)
    keys.forEach((key) => others.add(key))
    const added = keys.filter((key) => !before || stronger(key, now, before))
    const lost = !alone(now, owner) && (!before || alone(before, owner))
    const together = keys.reduce((sum, key) => sum + (now.weights.get(key) as bigint), 0n)
    const without = keys.length > 0 && together >= now.threshold
    if (added.length > 0 || lost) {
      const who = added.length > 0 ? `gives owner rights to ${added.join(', ')}` : 'takes sole control away from the account itself'
      add('tron_owner_permission_change', 'danger',
        `The owner permission of ${owner} changes: it ${who}. ${without ? 'Other addresses can then act without the wallet' : 'The wallet can then no longer act alone, or shares control'}.`,
        without
          ? `This hands your wallet to ${names(added.length > 0 ? added : keys)}. They could move everything in it and lock you out for good. This is a common way Tron wallets are stolen. Do not sign it.`
          : added.length > 0
            ? `This makes ${names(added)} an owner of your wallet next to you. ${lost ? 'After this you can no longer do anything without them. ' : ''}Do not sign it unless you are setting up a shared wallet with people you know.`
            : keys.length > 0
              ? `After this you can no longer use your wallet without ${names(keys)}. Do not sign it unless you want a shared wallet with people you know.`
              : 'After this your own key can no longer control your wallet, so you would be locked out. Do not sign it.')
    } else if (keys.length > 0 || !alone(now, owner)) {
      keys.forEach((key) => kept.add(key))
    }
  }

  for (const item of value.actives as Values[]) {
    const now = read(item)
    if (now.operations === null) out.unreadable = true
    const keys = foreign(now)
    keys.forEach((key) => others.add(key))
    const added = keys.filter((key) => {
      if (!current) return true
      if (before && !stronger(key, now, before)) return false
      const same = beforeActives.filter((old) => !stronger(key, now, old))
      const rights = new Set(same.flatMap((old) => [...(old.operations ?? [])]))
      return same.length === 0 || now.operations === null || [...now.operations].some((id) => !rights.has(id))
    })
    keys.filter((key) => !added.includes(key)).forEach((key) => kept.add(key))
    if (added.length === 0) continue
    const harmless = now.operations !== null && [...now.operations].every((id) => HARMLESS.has(id))
    const reach = added.reduce((sum, key) => sum + (now.weights.get(key) as bigint), 0n) >= now.threshold
    if (harmless) {
      add('tron_active_permission_change', 'warn', `An active permission of ${owner} gives ${added.join(', ')} rights that cannot move its funds.`,
        `This gives ${names(added)} minor rights on your wallet, such as voting with your staked TRX. They could not move your funds. Make sure you know who that is.`)
    } else {
      add('tron_active_permission_change', 'danger', `An active permission of ${owner} gives rights to ${added.join(', ')}: ${rightsText(now.operations)}.`,
        `This lets ${names(added)} ${rightsText(now.operations)} from your wallet${reach ? ', now and later, without asking you' : ' together with the other keys it lists'}. Do not sign it unless you know exactly who that is.`)
    }
  }

  if (value.witness !== null) {
    const keys = foreign(read(value.witness as Values))
    if (keys.length > 0) {
      keys.forEach((key) => others.add(key))
      add('tron_witness_permission', 'warn', `The witness permission of ${owner} goes to ${keys.join(', ')}.`,
        `This lets ${names(keys)} produce blocks for your Super Representative. Only sign it if you run one.`)
    }
  }

  out.others = [...others]
  if (out.reasons.some((reason) => reason.severity === 'danger')) {
    out.actions.push('changes who controls your wallet')
  } else if (kept.size > 0 || others.size > 0) {
    out.actions.push('changes the permissions of your wallet')
    if (kept.size > 0) {
      add('tron_permission_update', 'warn', `The permission update of ${owner} keeps rights for ${[...kept].join(', ')}, which the account has already given.`,
        `This rewrites the permissions of your wallet. ${names([...kept])} already had rights and ${kept.size === 1 ? 'keeps' : 'keep'} them. Make sure that is what you want.`)
    }
  } else if (!out.unreadable) {
    out.actions.push('sets the permissions of your wallet so that only your own key controls it')
    add('tron_permission_self', 'info', `After this update only ${owner} itself has rights on the account.`,
      'After this only your own key controls your wallet. Tron charges a fee of 100 TRX for a permission update.')
  } else {
    out.actions.push('changes the permissions of your wallet')
  }
  return out
}
