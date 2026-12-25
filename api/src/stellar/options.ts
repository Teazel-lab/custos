import { clean, plural } from './plain'
import { reason, type Context } from './context'
import type { Account } from './rpc'
import { shortId } from './strkey'
import type { Operation, SignerKey } from './tx'

/** Who controls an account after the request: signers, their weights and the thresholds. */

type SetOptions = Extract<Operation, { type: 'set_options' }>

interface Control {
  signers: Map<string, number>
  low: number
  med: number
  high: number
}

const controlOf = (account: Account): Control => ({ signers: new Map(account.signers.map(({ key, weight }) => [key, weight])), low: account.low, med: account.med, high: account.high })

/** A threshold of 0 still needs one signature. */
const reaches = (weight: number, threshold: number): boolean => weight >= Math.max(threshold, 1)
const totalOf = ({ signers }: Control): number => [...signers.values()].reduce((sum, weight) => sum + weight, 0)

function apply(control: Control, owner: string, op: SetOptions): Control {
  const signers = new Map(control.signers)
  if (op.masterWeight !== null) signers.set(owner, op.masterWeight)
  if (op.signer) {
    if (op.signer.weight === 0) signers.delete(op.signer.key.id)
    else signers.set(op.signer.key.id, op.signer.weight)
  }
  return { signers, low: op.low ?? control.low, med: op.med ?? control.med, high: op.high ?? control.high }
}

const KIND: Readonly<Record<SignerKey['type'], string>> = {
  key: 'the key', transaction: 'one transaction that somebody already wrote,', hash: 'whoever knows the secret behind', payload: 'the key that signs a certain text,',
}
const nameOf = (key: SignerKey): string => `${KIND[key.type]} ${shortId(key.id)}`
const LISTED = 5
/** "the key GABC…, the main key GDEF… and the key GHIJ…" */
function listOf(ids: string[], owner: string): string {
  const names = ids.slice(0, LISTED).map((id) => `the ${id === owner ? 'main key' : id.startsWith('G') ? 'key' : 'signer'} ${shortId(id)}`)
  if (ids.length > LISTED) names.push(`${ids.length - LISTED} more`)
  const last = names.pop()!
  return names.length > 0 ? `${names.join(', ')} and ${last}` : last
}
const idsOf = (ids: string[]): string => `${ids.slice(0, LISTED).join(', ')}${ids.length > LISTED ? ' and others' : ''}`

const FLAGS: readonly [bit: number, name: string, meaning: string][] = [
  [1, 'AUTH_REQUIRED', 'whoever wants to hold an asset of this account needs its permission first'],
  [2, 'AUTH_REVOCABLE', 'this account can freeze an asset it issued in the accounts of others'],
  [4, 'AUTH_IMMUTABLE', 'these settings can never be changed again, and the account can never be deleted'],
  [8, 'AUTH_CLAWBACK_ENABLED', 'this account can take assets it issues back out of the accounts of others'],
]

export function optionRules(ctx: Context, owner: string, ops: SetOptions[]): void {
  const { names, signer, accounts, out } = ctx
  const whose = names.whose(owner)
  const answer = accounts.get(owner)
  const before: Control | null = answer?.kind === 'ok' && answer.value.exists ? controlOf(answer.value) : null
  // An account nobody changed has its own key with weight 1, and no thresholds.
  let control: Control = before ?? { signers: new Map([[owner, 1]]), low: 0, med: 0, high: 0 }
  const start = control
  for (const op of ops) control = apply(control, owner, op)
  // Nothing is known about an account that was not read, so whatever a key can do afterwards counts as new.
  const base: Control = before ?? { ...start, signers: new Map() }
  const others = othersIn(ctx, owner, start, control)
  const gain = (keys: string[], must?: string) => gainOf(keys, base, control, must)
  // Keys that count for no more than before gain from a lower threshold alone. New and raised ones have a reason of their own.
  const same = before === null ? [] : others.filter((key) => (control.signers.get(key) ?? 0) <= (start.signers.get(key) ?? 0))
  const lowered = loweredFor(same, gain)
  // Who gains from this cannot be told, and the caller could have been made to run into the limit.
  if (ctx.skipped.has(owner) && answer?.kind !== 'ok' && ops.some((op) => [op.masterWeight, op.low, op.med, op.high].some((value) => value !== null))) ctx.unseen.add(owner)
  const locks = lowered === null ? groupFor('low', same, base, control) : null

  for (const op of ops) {
    const done = out.actions.length
    if (op.masterWeight === 0 && start.signers.get(owner) !== 0) {
      out.actions.push(`turns off the main key of ${whose}`)
      out.reasons.push(reason('stellar_master_key_off', 'danger', `The transaction sets the weight of the main key of ${owner} to 0.`,
        `This turns off the main key of ${whose}. That key can no longer sign anything, and only the other signers control the account. No airdrop, claim or login needs this. Do not sign it.`))
    } else if (op.masterWeight !== null && (before === null || op.masterWeight !== start.signers.get(owner))) {
      out.actions.push(`changes the weight of the main key of ${whose}`)
      const isRaised = others.includes(owner) && op.masterWeight > (base.signers.get(owner) ?? 0)
      const group = isRaised ? gain(others, owner) : null
      const helpers = group?.keys.filter((key) => key !== owner) ?? []
      out.reasons.push(group
        ? reason('stellar_master_key_weight', 'danger', `The transaction raises the weight of the main key of ${owner} to ${op.masterWeight}. ${helpers.length > 0 ? `With ${idsOf(helpers)} it` : 'It'} can then ${POWER[group.power]}.`, `This makes the main key of ${whose}, which is not the one you sign with, strong enough to ${POWER[group.power]} without asking you${helpers.length > 0 ? `, together with ${listOf(helpers, owner)}` : ''}. Do not sign it unless you know who has that key.`)
        : reason('stellar_master_key_weight', 'warn', `The transaction sets the weight of the main key of ${owner} to ${op.masterWeight}.`, `This changes how much the main key of ${whose} counts. Only sign it if you started this change yourself.`))
    }
    if (op.signer) signerRules(ctx, owner, op.signer, start, control, gain(others, op.signer.key.id), before !== null)
    const changed = (['low', 'med', 'high'] as const).filter((name) => op[name] !== null && (before === null || op[name] !== start[name]))
    if (changed.length > 0) {
      const text = changed.map((name) => `${name} from ${before ? start[name] : 'an unknown value'} to ${op[name]}`).join(', ')
      out.actions.push(`changes how many signatures ${whose} needs`)
      const [message, change] = [`The transaction changes the thresholds of ${owner}: ${text}.`, `This changes how many signatures it takes to use ${whose} (${text}).`]
      if (lowered) {
        const { keys, power, isEach } = lowered
        const how = keys.length === 1 ? 'alone' : isEach ? 'each alone' : 'together'
        out.reasons.push(reason('stellar_thresholds', 'danger', `${message} Then ${idsOf(keys)} can ${POWER[power]}, ${how}.`,
          `${change} After it, ${listOf(keys, owner)} can ${POWER[power]}, ${how} and without asking you. That was not possible before.${keys.length > 1 ? ' All of them can belong to one person.' : ''} Do not sign it unless you know whose ${keys.length === 1 ? 'key that is' : 'keys these are'} and mean to allow that.`))
      } else {
        out.reasons.push(reason('stellar_thresholds', 'warn', `${message}${locks ? ` Then ${idsOf(locks)} can use up its sequence numbers.` : ''}`,
          `${change}${locks ? ` After it, ${listOf(locks, owner)} can ${LOCK}` : ''} Only sign it if you started this change yourself.`))
      }
    }
    for (const [bit, name, meaning] of FLAGS) {
      if ((op.setFlags & bit) !== 0) {
        out.actions.push(`turns on ${name} for ${whose}`)
        out.reasons.push(reason('stellar_account_flags', 'warn', `The transaction turns on ${name} for ${owner}.`, `This changes ${whose}: ${meaning}. A wallet that only holds funds never needs that. Only sign it if you issue an asset with it.`))
      } else if ((op.clearFlags & bit) !== 0) {
        out.actions.push(`turns off ${name} for ${whose}`)
        out.reasons.push(reason('stellar_account_flags', 'info', `The transaction turns off ${name} for ${owner}.`, `This turns off a setting for issuers of assets in ${whose}.`))
      }
    }
    if (op.homeDomain !== null) {
      const domain = clean(op.homeDomain, 40)
      out.actions.push(`sets the home domain of ${whose}`)
      out.reasons.push(reason('stellar_home_domain', 'warn', `The transaction sets the home domain of ${owner} to "${domain}".`, `This says that ${whose} belongs to the site "${domain}". Only sign it if that is your own site.`))
    }
    if (op.inflation !== null) out.actions.push(`sets an inflation destination for ${whose}, which no longer does anything`)
    if (out.actions.length === done) out.actions.push(`changes nothing in the settings of ${whose}`)
  }

  const total = totalOf(control)
  if (!reaches(total, control.med) || !reaches(total, control.high)) {
    out.reasons.push(reason('stellar_account_lockout', 'danger', `After the transaction all signers of ${owner} together no longer reach its thresholds.`,
      `After this, nobody has enough signatures to ${reaches(total, control.med) ? 'change the signers of' : 'use'} ${whose}. You cannot undo that. Do not sign it.`))
    return
  }
  // Whoever could act alone before, and now depends on somebody else.
  const own = signer ?? owner
  const [was, is] = [start.signers.get(own) ?? 0, control.signers.get(own) ?? 0]
  // Turning off the own main key has a reason of its own.
  if (before === null || (own === owner && is === 0)) return
  const key = own === signer ? 'your key' : `the key ${shortId(own)}`
  const ransom = 'Scammers hold accounts for ransom this way. Do not sign it unless you set up shared control yourself.'
  if (reaches(was, start.med) && !reaches(is, control.med)) {
    out.reasons.push(reason('stellar_control_lost', 'danger', `After the transaction the key ${own} can no longer use ${owner} on its own.`,
      `After this, ${key} is not enough to use ${whose}, and you need the signature of somebody else to send anything. ${ransom}`))
  } else if (reaches(was, start.high) && !reaches(is, control.high)) {
    out.reasons.push(reason('stellar_control_lost', 'danger', `After the transaction the key ${own} can no longer change the signers of ${owner} or close it on its own.`,
      `After this, ${key} is not enough to change who controls ${whose} or to close it, and you need the signature of somebody else for that. Whoever still can may shut you out. ${ransom}`))
  }
}

/** Payments need the medium threshold. Closing the account and changing its signers need the high one, which can be lower. */
type Power = 'med' | 'high'
const POWER: Readonly<Record<Power, string>> = { med: 'send out everything in the account', high: 'close the account or change who controls it' }
const powerOf = (weight: number, { med, high }: Control): Power | null => (weight === 0 ? null : reaches(weight, med) ? 'med' : reaches(weight, high) ? 'high' : null)

/** What the low threshold is enough for. */
const LOCK = 'use up all transaction numbers of the account without asking you. After that it can never send anything again, and everything in it is lost.'

interface Gain {
  keys: string[]
  power: Power
}

/**
 * Signers that can belong to somebody else: all but the key that signs here. The main key is the user's own, unless another key
 * signs here or the main key was turned off before.
 */
function othersIn({ signer }: Context, owner: string, start: Control, end: Control): string[] {
  const isMainForeign = (signer !== null && signer !== owner) || start.signers.get(owner) === 0
  return [...end.signers].flatMap(([key, weight]) => (weight === 0 || key === signer || (key === owner && !isMainForeign) ? [] : [key]))
}

/** Stellar takes no weight and no threshold above 255. */
const MAX_POINTS = 255

/** Keys that were picked, the last one first. */
interface Chain {
  weight: number
  key: string | null
  rest: Chain | null
}

/**
 * Some of the keys that together reach a threshold after the transaction and did not before. Null when there are none. For
 * every sum of old weights below the old threshold, this keeps the keys that have the most weight now. `must` is one of them.
 */
function groupFor(power: Power | 'low', keys: string[], start: Control, end: Control, must?: string): string[] | null {
  const [was, is] = [Math.min(Math.max(start[power], 1), MAX_POINTS + 1), Math.max(end[power], 1)]
  const [before, after] = [(key: string) => start.signers.get(key) ?? 0, (key: string) => end.signers.get(key) ?? 0]
  const best = new Array<Chain | null>(was).fill(null)
  if (must === undefined) best[0] = { weight: 0, key: null, rest: null }
  else if (before(must) < was && after(must) > 0) best[before(must)] = { weight: after(must), key: must, rest: null }
  for (const key of keys) {
    if (key === must || after(key) === 0) continue
    for (let sum = was - 1; sum >= before(key); sum--) {
      const from = best[sum - before(key)]
      if (from && from.weight + after(key) > (best[sum]?.weight ?? -1)) best[sum] = { weight: from.weight + after(key), key, rest: from }
    }
  }
  const found = best.find((item) => item !== null && item.weight >= is)
  if (!found) return null
  const group: string[] = []
  for (let item: Chain | null = found; item; item = item.rest) if (item.key !== null) group.unshift(item.key)
  // Only the ones it takes. Leaving one out never adds to what they had before.
  let spare = found.weight - is
  const extra = new Set<string>()
  for (const key of [...group].sort((a, b) => after(a) - after(b))) {
    if (key === must || after(key) > spare) continue
    spare -= after(key)
    extra.add(key)
  }
  return group.filter((key) => !extra.has(key))
}

function gainOf(keys: string[], start: Control, end: Control, must?: string): Gain | null {
  for (const power of ['med', 'high'] as const) {
    const group = groupFor(power, keys, start, end, must)
    if (group) return { keys: group, power }
  }
  return null
}

/** Who gains from lower thresholds: every key that can now act alone, or else the ones that can together. */
function loweredFor(keys: string[], gain: (keys: string[]) => Gain | null): (Gain & { isEach: boolean }) | null {
  const single = keys.flatMap((key) => gain([key]) ?? [])
  if (single.length === 0) {
    const group = gain(keys)
    return group && { ...group, isEach: false }
  }
  const power = single.some((item) => item.power === 'med') ? 'med' : 'high'
  return { keys: single.filter((item) => item.power === power).flatMap((item) => item.keys), power, isEach: true }
}

/** What the own key is short of after its weight went down, compared with what the account asks for then. */
function powerText(was: number, is: number, start: Control, end: Control): string {
  const short = (weight: number, { med, high }: Control) => Math.max(Math.max(med, high, 1) - weight, 0)
  const [before, after] = [short(was, start), short(is, end)]
  if (after <= before) return 'Others count for more next to it than before.'
  return `${before === 0 ? 'Now you can do everything with that account alone' : `Now others have to add ${plural(before, 'point')} before you can do everything with that account`}. After this, others have to add ${plural(after, 'point')}.`
}

function signerRules({ names, signer, out }: Context, owner: string, { key, weight }: NonNullable<SetOptions['signer']>, start: Control, end: Control, group: Gain | null, isRead: boolean): void {
  const whose = names.whose(owner)
  const was = start.signers.get(key.id) ?? 0
  if (weight === 0) {
    out.actions.push(`removes the signer ${shortId(key.id)} from ${whose}`)
    out.reasons.push(key.id === signer
      ? reason('stellar_signer_removed', 'danger', `The transaction removes the signer ${key.id} from ${owner}.`, `This takes away your own right to sign for ${whose}. Do not sign it unless you mean to give it up.`)
      : reason('stellar_signer_removed', 'warn', `The transaction removes the signer ${key.id} from ${owner}.`, `This takes away the right of ${nameOf(key)} to sign for ${whose}. If that is your backup or your second device, you lose it. Only sign this if you know whose it is.`))
    return
  }
  if (isRead && was === weight) return
  out.actions.push(`${was > 0 ? 'changes the weight of a signer of' : 'adds a signer to'} ${whose}`)
  const what = `${was > 0 ? 'changes the weight of' : 'adds'} the signer ${key.id} ${was > 0 ? `from ${was} to ${weight} on` : `with weight ${weight} to`} ${owner}`
  if (key.id === signer) {
    // Without the state of the account nobody knows how much the key counted before.
    out.reasons.push(!isRead || weight < was
      ? reason('stellar_signer_changed', 'warn', `The transaction ${isRead ? what : `sets the weight of the signer ${key.id} on ${owner} to ${weight}`}.`, `This ${isRead ? 'lowers' : 'sets'} how much your own key counts for ${whose}${isRead ? `, from ${was} to ${weight}. ${powerText(was, weight, start, end)}` : `, to ${weight}. Custos could not read how much it counts now, so you may lose power over it.`} Only sign it if you mean to give up a part of your control.`)
      : reason('stellar_signer_added', 'info', `The transaction ${what}.`, `This changes what your own key can do for ${whose}.`))
    return
  }
  if (isRead && weight < was) {
    out.reasons.push(reason('stellar_signer_changed', 'warn', `The transaction ${what}.`, `This lowers what ${nameOf(key)} can do for ${whose}. Only sign it if you started this change yourself.`))
    return
  }
  // Another step can raise the same key further.
  const alone = powerOf(Math.max(weight, end.signers.get(key.id) ?? 0), end)
  if (alone === 'med' || !isRead) {
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. That is enough to move everything in the account.`,
      `This lets ${nameOf(key)} control ${whose}: it can send out all of the XLM and every asset without asking you. No airdrop, claim or login needs this. Do not sign it unless you made that key yourself.`))
  } else if (alone === 'high') {
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. That is enough to close the account or to change its signers, which needs ${plural(Math.max(end.high, 1), 'point')}.`,
      `This lets ${nameOf(key)} take over ${whose}: it can close it and take all of the XLM, or make itself the only signer, without asking you. No airdrop, claim or login needs this. Do not sign it unless you made that key yourself.`))
  } else if (group) {
    const helpers = group.keys.filter((id) => id !== key.id)
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. Together with ${idsOf(helpers)}, it can then ${POWER[group.power]}.`,
      `This lets ${nameOf(key)} sign for ${whose}. Together with ${listOf(helpers, owner)}, it can ${POWER[group.power]} without asking you, and all of them can belong to one person. Do not sign it unless you know whose keys they are.`))
  } else if (reaches(weight, end.low)) {
    out.reasons.push(reason('stellar_signer_added', 'warn', `The transaction ${what}, which needs ${plural(Math.max(end.med, 1), 'point')} to move funds. It is enough to use up the sequence numbers of the account.`,
      `This lets ${nameOf(key)} sign for ${whose}. It needs others to move funds, but alone it can already ${LOCK} Only sign it if you are setting up shared control and know whose key it is.`))
  } else {
    out.reasons.push(reason('stellar_signer_added', 'warn', `The transaction ${what}, which needs ${plural(Math.max(end.med, 1), 'point')} to move funds.`,
      `This lets ${nameOf(key)} sign for ${whose} together with others. Only sign it if you are setting up shared control and know whose key it is.`))
  }
}
