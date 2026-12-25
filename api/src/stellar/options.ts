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
  const gained = gainedBy(ctx, owner, ops, start, control, before !== null)

  for (const op of ops) {
    if (op.masterWeight === 0 && start.signers.get(owner) !== 0) {
      out.actions.push(`turns off the main key of ${whose}`)
      out.reasons.push(reason('stellar_master_key_off', 'danger', `The transaction sets the weight of the main key of ${owner} to 0.`,
        `This turns off the main key of ${whose}. That key can no longer sign anything, and only the other signers control the account. No airdrop, claim or login needs this. Do not sign it.`))
    } else if (op.masterWeight !== null && op.masterWeight !== start.signers.get(owner)) {
      out.actions.push(`changes the weight of the main key of ${whose}`)
      out.reasons.push(gained.keys.has(owner) && gained.power !== null
        ? reason('stellar_master_key_weight', 'danger', `The transaction raises the weight of the main key of ${owner} to ${op.masterWeight}. The keys it adds or raises can then ${POWER[gained.power]}.`, `This makes the main key of ${whose}, which is not yours, strong enough to ${POWER[gained.power]} without asking you. Do not sign it unless you know who has that key.`)
        : reason('stellar_master_key_weight', 'warn', `The transaction sets the weight of the main key of ${owner} to ${op.masterWeight}.`, `This changes how much the main key of ${whose} counts. Only sign it if you started this change yourself.`))
    }
    if (op.signer) signerRules(ctx, owner, op.signer, start, control, gained, before !== null)
    const changed = (['low', 'med', 'high'] as const).filter((name) => op[name] !== null && op[name] !== start[name])
    if (changed.length > 0) {
      const text = changed.map((name) => `${name} from ${before ? start[name] : 'an unknown value'} to ${op[name]}`).join(', ')
      out.actions.push(`changes how many signatures ${whose} needs`)
      out.reasons.push(reason('stellar_thresholds', 'warn', `The transaction changes the thresholds of ${owner}: ${text}.`, `This changes how many signatures it takes to use ${whose} (${text}). Only sign it if you started this change yourself.`))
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
  if (before !== null && reaches(was, start.med) && !reaches(is, control.med) && ops.every((op) => op.masterWeight !== 0)) {
    out.reasons.push(reason('stellar_control_lost', 'danger', `After the transaction the key ${own} can no longer use ${owner} on its own.`,
      `After this, ${own === signer ? 'your key' : `the key ${shortId(own)}`} is not enough to use ${whose}, and you need the signature of somebody else for everything. Scammers hold accounts for ransom this way. Do not sign it unless you set up shared control yourself.`))
  }
}

/** Payments need the medium threshold. Closing the account and changing its signers need the high one, which can be lower. */
type Power = 'med' | 'high'
const POWER: Readonly<Record<Power, string>> = { med: 'send out everything in the account', high: 'close the account or change who controls it' }
const powerOf = (weight: number, { med, high }: Control): Power | null => (weight === 0 ? null : reaches(weight, med) ? 'med' : reaches(weight, high) ? 'high' : null)

interface Gained {
  keys: Set<string>
  /** What all of them can do together after the transaction. */
  power: Power | null
}

/** Keys of others that count for more after the transaction. They can belong to one person, so they are added up. */
function gainedBy({ signer }: Context, owner: string, ops: SetOptions[], start: Control, end: Control, isRead: boolean): Gained {
  // The main key is the user's own, unless another key signs here or the main key was turned off before.
  const isMainForeign = (signer !== null && signer !== owner) || start.signers.get(owner) === 0
  const keys = [...end.signers].filter(([key, weight]) => {
    if (weight === 0 || key === signer) return false
    if (key === owner && (!isMainForeign || !ops.some((op) => op.masterWeight !== null))) return false
    return !isRead || weight > (start.signers.get(key) ?? 0)
  })
  return { keys: new Set(keys.map(([key]) => key)), power: powerOf(keys.reduce((sum, [, weight]) => sum + weight, 0), end) }
}

function signerRules({ names, signer, out }: Context, owner: string, { key, weight }: NonNullable<SetOptions['signer']>, start: Control, end: Control, gained: Gained, isRead: boolean): void {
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
    out.reasons.push(reason('stellar_signer_added', 'info', `The transaction ${what}.`, `This changes what your own key can do for ${whose}.`))
    return
  }
  if (isRead && weight < was) {
    out.reasons.push(reason('stellar_signer_changed', 'warn', `The transaction ${what}.`, `This lowers what ${nameOf(key)} can do for ${whose}. Only sign it if you started this change yourself.`))
    return
  }
  const alone = powerOf(weight, end)
  if (alone === 'med' || !isRead) {
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. That is enough to move everything in the account.`,
      `This lets ${nameOf(key)} control ${whose}: it can send out all of the XLM and every asset without asking you. No airdrop, claim or login needs this. Do not sign it unless you made that key yourself.`))
  } else if (alone === 'high') {
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. That is enough to close the account or to change its signers, which needs ${plural(Math.max(end.high, 1), 'point')}.`,
      `This lets ${nameOf(key)} take over ${whose}: it can close it and take all of the XLM, or make itself the only signer, without asking you. No airdrop, claim or login needs this. Do not sign it unless you made that key yourself.`))
  } else if (gained.power !== null && gained.keys.has(key.id)) {
    out.reasons.push(reason('stellar_signer_added', 'danger', `The transaction ${what}. Together, the ${plural(gained.keys.size, 'key')} it adds or raises can ${POWER[gained.power]}.`,
      `This lets ${nameOf(key)} sign for ${whose}. With the other keys that this transaction adds or raises, it can ${POWER[gained.power]} without asking you, and all of them can belong to one person. Do not sign it unless you know whose keys they are.`))
  } else {
    out.reasons.push(reason('stellar_signer_added', 'warn', `The transaction ${what}, which needs ${plural(Math.max(end.med, 1), 'point')} to move funds.`,
      `This lets ${nameOf(key)} sign for ${whose} together with others. Only sign it if you are setting up shared control and know whose key it is.`))
  }
}
