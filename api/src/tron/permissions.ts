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

/** 0 for an address that is not on the permission. Every weight is read through this, because an address can be on one and not on the other. */
const weightOf = (permission: Permission, address: string): bigint => permission.weights.get(address) ?? 0n
const holds = (permission: Permission, address: string) => weightOf(permission, address) > 0n
const sum = (permission: Permission, addresses: string[]) => addresses.reduce((total, address) => total + weightOf(permission, address), 0n)
/** `addresses` can act under the permission with nobody else. */
const reaches = (permission: Permission, addresses: string[]) => permission.threshold > 0n && sum(permission, addresses) >= permission.threshold
const alone = (permission: Permission, address: string) => reaches(permission, [address])

/** `key` can do more toward the threshold than it could before. A key that is new counts, with any weight. */
function stronger(key: string, now: Permission, before: Permission): boolean {
  return !before.weights.has(key) || weightOf(now, key) * before.threshold > weightOf(before, key) * now.threshold
}

const MAX_ACTIVES = 8

/**
 * Why Tron would refuse a permission, or null.
 * https://github.com/tronprotocol/java-tron, AccountPermissionUpdateActuator.checkPermission
 */
function refusal(value: Values, active: boolean): string | null {
  const keys = value.keys as Values[]
  const threshold = value.threshold as bigint
  if (keys.length === 0) return 'has no keys'
  if (keys.some((key) => typeof key.address !== 'string')) return 'has a key without an address'
  if (new Set(keys.map((key) => key.address)).size !== keys.length) return 'lists a key twice'
  if (keys.some((key) => (key.weight as bigint) <= 0n)) return 'has a key without weight'
  if (threshold <= 0n) return 'has no threshold'
  const total = keys.reduce((all, key) => all + (key.weight as bigint), 0n)
  if (total < threshold) return `needs a weight of ${threshold}, and all its keys together have ${total}`
  if (!active && value.operations !== '') return 'has an operations bitmap, which only an active permission can have'
  return null
}

function rightsText(operations: Set<number> | null): string {
  if (operations === null) return 'do anything the account can do'
  const parts = RIGHTS.filter(([ids]) => ids.some((id) => operations.has(id))).map(([, text]) => text)
  if (parts.length === 0) return 'use other rights of the account'
  const last = parts.pop() as string
  return parts.length > 0 ? `${parts.join(', ')} and ${last}` : last
}

/** The contract types `address` can send without anybody else. */
function soloRights(actives: Permission[], address: string): Set<number> {
  return new Set(actives.filter((item) => alone(item, address)).flatMap((item) => [...(item.operations ?? [])]))
}

/** Tron allows 5 keys on a permission. With more than this, not every group is tried and the worst is assumed. */
const MAX_GROUP_KEYS = 8

/**
 * Other keys that can act together under `now` without the wallet, and could not before. Each of them may have had the same
 * share somewhere already, on different permissions that all needed the wallet's signature too.
 */
function jointRights(keys: string[], now: Permission, before: Permission, beforeActives: Permission[]): { keys: string[]; operations: Set<number> | null } | null {
  if (!reaches(now, keys)) return null
  if (keys.length > MAX_GROUP_KEYS) return { keys, operations: now.operations }
  const gained = new Set<string>()
  const operations = new Set<number>()
  let everything = false
  for (let mask = 1; mask < 1 << keys.length; mask++) {
    const group = keys.filter((_, i) => (mask >> i) & 1)
    // A group with somebody it does not need gains nothing that the smaller group does not gain.
    if (!reaches(now, group) || group.some((key) => reaches(now, group.filter((other) => other !== key)))) continue
    if (reaches(before, group)) continue
    const had = new Set(beforeActives.filter((old) => reaches(old, group)).flatMap((old) => [...(old.operations ?? [])]))
    const more = [...(now.operations ?? [])].filter((id) => !had.has(id))
    if (now.operations !== null && more.length === 0) continue
    group.forEach((key) => gained.add(key))
    more.forEach((id) => operations.add(id))
    everything ||= now.operations === null
  }
  return gained.size > 0 ? { keys: [...gained], operations: everything ? null : operations } : null
}

const isHarmless = (operations: Set<number> | null) => operations !== null && [...operations].every((id) => HARMLESS.has(id))

const names = (addresses: string[]) => addresses.map(shortTron).join(', ')

/** What a dangerous change of the owner permission means for whoever holds the wallet's own key. */
function ownerText({ keys, added, lost, removed, without }: { keys: string[]; added: string[]; lost: boolean; removed: boolean; without: boolean }): string {
  if (without) {
    const gone = removed ? 'It also takes your own key off the owner permission, so you lose all owner rights and cannot undo it yourself. ' : ''
    return `This hands your wallet to ${names(added.length > 0 ? added : keys)}. ${gone}They could move everything in it and lock you out for good. This is a common way Tron wallets are stolen. Do not sign it.`
  }
  if (removed && keys.length > 0) {
    return `This takes your own key off the owner permission of your wallet, so you lose all owner rights and cannot undo it yourself. Only ${names(keys)} would be left on it. Do not sign it.`
  }
  if (added.length > 0) {
    return `This makes ${names(added)} an owner of your wallet next to you. ${lost ? 'After this you can no longer do anything without them. ' : ''}Do not sign it unless you are setting up a shared wallet with people you know.`
  }
  if (keys.length > 0) return `After this you can no longer use your wallet without ${names(keys)}. Do not sign it unless you want a shared wallet with people you know.`
  return 'After this your own key can no longer control your wallet, so you would be locked out. Do not sign it.'
}

export function permissionRules(owner: string, value: Values, current: CurrentPermissions | null): PermissionFindings {
  const out: PermissionFindings = { reasons: [], actions: [], others: [], unreadable: false }
  const add = (code: string, severity: Severity, message: string, explanation: string) => out.reasons.push({ code, severity, message, explanation })
  const foreign = (permission: Permission) => [...permission.weights.keys()].filter((address) => address !== owner)
  const others = new Set<string>()
  const kept = new Set<string>()
  const sole: Permission = { threshold: 1n, weights: new Map([[owner, 1n]]), operations: null }
  const before = current && (current.owner ? read(current.owner) : sole)
  const beforeActives = current?.actives.map(read) ?? []
  const nowActives = (value.actives as Values[]).map(read)
  const nowOwner = value.owner === null ? null : read(value.owner as Values)
  /** The wallet's own key was on the owner permission, or may have been, and is not any more. */
  const removed = nowOwner !== null && !holds(nowOwner, owner) && (!before || holds(before, owner))

  if (value.owner === null || (value.actives as Values[]).length === 0) {
    out.unreadable = true
    add('tron_permission_invalid', 'warn', `The permission update of ${owner} leaves out the owner permission or every active permission.`,
      'This permission update is not complete, and Tron would refuse it. Do not sign an update you cannot read in full.')
  }
  const problems = [
    ...(value.owner === null ? [] : [['The owner permission', refusal(value.owner as Values, false)]]),
    ...(value.actives as Values[]).map((item) => ['An active permission', refusal(item, true)]),
    ...(value.witness === null ? [] : [['The witness permission', refusal(value.witness as Values, false)]]),
  ].flatMap(([where, why]) => (why ? [`${where} ${why}.`] : []))
  if ((value.actives as Values[]).length > MAX_ACTIVES) problems.push(`There are more than ${MAX_ACTIVES} active permissions.`)
  const refused = problems.length > 0
  if (refused) {
    add('tron_permission_invalid', 'warn', `Tron would refuse the permission update of ${owner}. ${[...new Set(problems)].join(' ')}`,
      'This permission update breaks the rules of Tron, so it should fail instead of doing what it says. Do not sign it. Ask for a corrected update, and check that one.')
  }

  if (nowOwner !== null) {
    const now = nowOwner
    const keys = foreign(now)
    keys.forEach((key) => others.add(key))
    const added = keys.filter((key) => !before || stronger(key, now, before))
    const lost = !alone(now, owner) && (!before || alone(before, owner))
    const without = keys.length > 0 && sum(now, keys) >= now.threshold
    if (added.length > 0 || lost || removed) {
      const who = [
        ...(added.length > 0 ? [`gives owner rights to ${added.join(', ')}`] : []),
        ...(removed ? ["removes the account's own key"] : added.length > 0 ? [] : ['takes sole control away from the account itself']),
      ].join(' and ')
      const then = without ? 'Other addresses can then act without the wallet'
        : removed ? 'The wallet then has no owner rights' : 'The wallet can then no longer act alone, or shares control'
      add('tron_owner_permission_change', 'danger', `The owner permission of ${owner} changes: it ${who}. ${then}.`, ownerText({ keys, added, lost, removed, without }))
    } else if (keys.length > 0 || !alone(now, owner)) {
      keys.forEach((key) => kept.add(key))
      // A key that was not on it before, or had no weight, cannot count for less.
      if (before && holds(before, owner) && holds(now, owner) && !alone(now, owner) && stronger(owner, before, now)) {
        add('tron_owner_key_weaker', 'warn', `The own key of ${owner} counts for less on its owner permission than it does now.`,
          'After this your own key counts for less on your wallet, so you need more of the other key holders to agree with you. Make sure that is what you want.')
      }
    }
  }

  // Whoever is on the owner permission can set the active ones again, so losing one of those is only final without it.
  const ownerNow = nowOwner ?? before
  if (!removed && nowActives.length > 0 && beforeActives.some((item) => holds(item, owner)) && ownerNow) {
    const left = soloRights(nowActives, owner)
    const lostRights = new Set([...soloRights(beforeActives, owner)].filter((id) => !left.has(id)))
    if (!nowActives.some((item) => holds(item, owner))) {
      const last = !holds(ownerNow, owner)
      add('tron_own_key_removed', last ? 'danger' : 'warn', `The update takes the own key of ${owner} off every active permission${last ? ', and it is not on the owner permission either' : ''}.`,
        last
          ? 'After this your own key has no rights left on your wallet, and you cannot undo it yourself. Do not sign it.'
          : 'This takes your own key off every active permission of your wallet. It stays on the owner permission, so you can only act with your owner rights. Make sure that is what you want.')
    } else if (lostRights.size > 0 && !alone(ownerNow, owner)) {
      add('tron_own_key_weaker', 'warn', `The own key of ${owner} can no longer do this alone: ${rightsText(lostRights)}.`,
        `Today your own key alone can ${rightsText(lostRights)}. After this it cannot do that alone any more. Make sure that is what you want.`)
    }
  }

  for (const now of nowActives) {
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
    if (added.length === 0) {
      // Nobody gains anything alone. Together they may.
      const joint = before && jointRights(keys, now, before, beforeActives)
      if (!joint) continue
      const minor = isHarmless(joint.operations)
      add('tron_active_permission_change', minor ? 'warn' : 'danger', `An active permission of ${owner} lets ${joint.keys.join(', ')} act together without the wallet, which they cannot do now: ${rightsText(joint.operations)}.`,
        `After this ${names(joint.keys)} can act together without your signature, and ${rightsText(joint.operations)} from your wallet. ${minor ? 'That could not move your funds. Make sure that is what you want.' : 'Today they cannot do that on their own. Do not sign it unless you want them to control your funds without you.'}`)
      continue
    }
    const reach = sum(now, added) >= now.threshold
    if (isHarmless(now.operations)) {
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
  } else if (!out.unreadable && !refused) {
    out.actions.push('sets the permissions of your wallet so that only your own key controls it')
    add('tron_permission_self', 'info', `After this update only ${owner} itself has rights on the account.`,
      'After this only your own key controls your wallet. Tron charges a fee of 100 TRX for a permission update.')
  } else {
    out.actions.push('changes the permissions of your wallet')
  }
  return out
}
