import { providerReason } from '../messages'
import type { AssetChange, Reason, Severity } from '../types'
import { accountKind, shortId } from './account'
import type { Facts, Movement, Step, Unit } from './facts'
import { readInstruction, type NearCall } from './methods'
import { clean, near, plural, shortKey, type Names } from './plain'
import type { AccessKey, Account, Answer, TokenLabel } from './rpc'
import { INTENTS, NEAR, nearToken, WNEAR } from './tokens'
import type { NearAction } from './tx'

/** Same thresholds as on the other non EVM chains: this share of a balance leaving is a drain, or a large outflow. */
const DRAIN_PERCENT = 90n
const LARGE_PERCENT = 50n
const ONE = 10n ** 24n
/** Below a tenth of a NEAR a balance is too small to be drained: storage and fees alone take that much. */
const NEAR_DUST = ONE / 10n
/** What a token method needs for storage is far below these. */
const LARGE_ATTACHED = ONE / 10n
const LARGE_STORAGE = ONE / 2n
/** Wallets and apps give an app key a quarter of a NEAR. */
const LARGE_ALLOWANCE = ONE
/** This many different assets going to a few places is a sweep. */
const SWEEP_AT = 4
const MANY_RECIPIENTS = 5
const TEXT_CAP = 20
/** Blocks in a day at 0.6 seconds each. */
const DAY_OF_BLOCKS = 144_000n

export type GapKind = 'signer' | 'claim' | 'request' | 'signature' | 'state' | 'simulation' | 'call' | 'token' | 'address' | 'balance'
export type ExplainedReason = Reason & { explanation: string }

export interface AnalyzeInput {
  facts: Facts
  names: Names
  /** The account to protect. */
  signer: string | null
  /** Only the JSON of the request names the signer. The user may sign with another account, so it never makes a finding milder. */
  isClaimed: boolean
  /** Owners, receivers and spenders. One that was not asked for is missing. */
  accounts: ReadonlyMap<string, Answer<Account>>
  /** Access keys of the owners. */
  keys: ReadonlyMap<string, Answer<Map<string, AccessKey>>>
  /** By owner and token, as balanceKey(). */
  balances: ReadonlyMap<string, bigint>
  labels: ReadonlyMap<string, TokenLabel>
  /** Units whose signature does not belong to their content. */
  forged: ReadonlySet<Unit>
  /** A signature Custos could not verify. */
  hasUncheckedSignature: boolean
  unknownFields: string[]
}

export interface Analysis {
  reasons: ExplainedReason[]
  assetChanges: AssetChange[]
  gaps: { kind: GapKind; subject?: string }[]
  actions: string[]
  success: boolean
  failure: string | null
}

export const balanceKey = (owner: string, token: string): string => `${owner}|${token}`

export function reason(code: string, severity: Severity, message: string, explanation: string): ExplainedReason {
  return { code, severity, message, explanation }
}

/** Every rule over one request. Pure: no network. */
export function analyze(input: AnalyzeInput): Analysis {
  const out: Analysis = { reasons: [], assetChanges: [], gaps: [], actions: [], success: true, failure: null }
  const { facts, names } = input
  for (const [token, label] of input.labels) names.setLabel(token, label)
  requestRules(input, out)
  for (const owner of facts.owners) ownerRules(input, owner, out)
  let listed = 0
  const canList = () => ++listed <= TEXT_CAP
  for (const unit of facts.units) {
    unitRules(input, unit, out)
    for (const step of unit.steps) stepRules(input, unit, step, out, canList)
  }
  partyRules(input, out)
  for (const owner of new Set(facts.units.map((unit) => unit.signer))) flowRules(input, owner, out)
  spreadRules(input, out)
  tokenRules(input, out)
  for (const { asset, owner, to, amount } of facts.moves.slice(0, TEXT_CAP)) {
    out.assetChanges.push({ asset: clean(asset, 200), from: owner ?? '', to: to ?? '', amount: amount.toString() })
  }
  return out
}

/** NEAR would refuse this, so nothing in it would happen. Never a reason to call something safe. */
function fails(out: Analysis, failure: string, code: string, message: string, explanation: string): void {
  out.success = false
  out.failure ??= failure
  out.reasons.push(reason(code, 'warn', message, explanation))
}

/** The app that asks for the signature also wrote the signer into its JSON, and a wallet can ignore that. */
export function claimRules({ signer, isClaimed }: Pick<AnalyzeInput, 'signer' | 'isClaimed'>, out: Pick<Analysis, 'gaps' | 'reasons'>): void {
  if (!isClaimed || signer === null) return
  out.gaps.push({ kind: 'claim', subject: signer })
  out.reasons.push(reason('near_signer_claimed', 'warn', `Only the request itself says that ${signer} signs it. A wallet can ignore that and sign with the account that is connected.`,
    `The app that made this request says that ${shortId(signer)} signs it, but your wallet may sign with the account you are connected with. If ${shortId(signer)} is not your account, do not sign this. Check it again with your account as signerId.`))
}

function requestRules(input: AnalyzeInput, out: Analysis): void {
  const { facts, signer, unknownFields, forged, hasUncheckedSignature } = input
  claimRules(input, out)
  if (signer === null) out.gaps.push({ kind: 'signer' })
  if (unknownFields.length > 0) {
    out.gaps.push({ kind: 'request' })
    out.reasons.push(reason('near_unknown_field', 'warn', `The request has fields Custos does not know: ${unknownFields.slice(0, 5).join(', ')}.`,
      'This request has fields Custos does not know. A wallet could read something in them that is not described here.'))
  }
  if (hasUncheckedSignature) out.gaps.push({ kind: 'signature' })
  if (forged.size > 0) {
    out.reasons.push(reason('near_signature_mismatch', 'danger', 'A signature in the transaction does not belong to its content.',
      'This is already signed, but the signature is for something else than what is in it. Somebody changed it, or it was signed with another key. Do not use it.'))
  }
  if (facts.units.some((unit) => unit.steps.some((step) => step.call !== null))) out.gaps.push({ kind: 'simulation' })
}

function ownerRules({ accounts, keys, names, facts }: AnalyzeInput, owner: string, out: Analysis): void {
  const [account, list] = [accounts.get(owner), keys.get(owner)]
  if (account?.kind !== 'ok' || list?.kind !== 'ok') {
    out.gaps.push({ kind: 'state', subject: owner })
    if (account?.kind === 'wrong_chain' || list?.kind === 'wrong_chain') {
      out.reasons.push(reason('near_rpc_wrong_chain', 'info', 'The NEAR RPC did not report NEAR mainnet, so its answers were not used.', 'The NEAR RPC Custos reached is not on NEAR mainnet, so it was not trusted.'))
    } else if (account || list) out.reasons.push({ ...providerReason('NEAR RPC'), explanation: 'No NEAR RPC answered for the account, so Custos could not read all of it.' })
  }
  if (account?.kind === 'ok' && !account.value.exists && !facts.units.some((unit) => unit.receiver === owner && unit.steps.some((step) => step.action.type === 'UniversalStateInit'))) {
    fails(out, 'the signer does not exist', 'near_signer_missing', `The account ${owner} does not exist on NEAR mainnet, so it cannot sign anything.`, `The account ${names.account(owner)} does not exist on NEAR mainnet, so this would fail.`)
  }
  if (list?.kind !== 'ok') return
  const full = [...list.value].filter(([, key]) => key.isFull).map(([key]) => key)
  if (full.length > 1) {
    out.reasons.push(reason('near_full_access_keys', 'info', `The account ${owner} has ${full.length} full access keys: ${full.slice(0, 3).map(shortKey).join(', ')}${full.length > 3 ? ', and more' : ''}.`,
      `${plural(full.length, 'key')} can do everything with ${names.whose(owner)}. If you do not know one of them, remove it.`))
  }
  lockoutRules(facts, owner, list.value, names, out)
  gasKeyRules(facts, owner, list.value, names, out)
}

/** NEAR can only go to a gas key that is on the account, and only come back from one. One that the request adds first counts. */
function gasKeyRules(facts: Facts, owner: string, list: Map<string, AccessKey>, names: Names, out: Analysis): void {
  const known = new Set([...list].filter(([, key]) => key.isGas).map(([key]) => key))
  for (const { signer, receiver, steps, delegate } of facts.units) {
    if (signer !== owner || receiver !== owner) continue
    for (const { action } of steps) {
      if (action.type === 'AddKey' && action.permission.gasKey) known.add(action.key)
      else if (action.type === 'DeleteKey') known.delete(action.key)
      // NEAR refuses every withdrawal in a delegate action, whatever the key is.
      const isWithdrawal = action.type === 'WithdrawFromGasKey' && delegate === null
      if ((action.type !== 'TransferToGasKey' && !isWithdrawal) || known.has(action.key)) continue
      // The chain lists an ML-DSA key by its hash, so Custos cannot tell whether it is there.
      if (action.key.startsWith('ml-dsa-65:')) out.gaps.push({ kind: 'state', subject: owner })
      else if (isWithdrawal) {
        fails(out, 'the gas key is not on the account', 'near_unknown_gas_key', `The key ${shortKey(action.key)} to take NEAR back from is not a gas key on ${owner}.`,
          `The key ${shortKey(action.key)} is not a gas key on ${names.whose(owner)}, so there is nothing to take back and this would fail.`)
      } else {
        fails(out, 'the gas key is not on the account', 'near_unknown_gas_key', `The key ${shortKey(action.key)} that gets the NEAR is not a gas key on ${owner}.`,
          `The key ${shortKey(action.key)} is not a gas key on ${names.whose(owner)}, so this would fail. Do not sign it if you do not know that key.`)
      }
    }
  }
}

/** Whether the owner still has a full access key after the request. */
function lockoutRules(facts: Facts, owner: string, list: Map<string, AccessKey>, names: Names, out: Analysis): void {
  const full = new Set([...list].filter(([, key]) => key.isFull).map(([key]) => key))
  let removed = false
  let removesOwn = false
  for (const { signer, receiver, steps, key } of facts.units) {
    if (signer !== owner || receiver !== owner) continue
    for (const { action } of steps) {
      if (action.type === 'AddKey' && !action.permission.call) full.add(action.key)
      if (action.type !== 'DeleteKey') continue
      // The chain lists an ML-DSA key by its hash, so Custos cannot tell which one goes.
      if (action.key.startsWith('ml-dsa-65:')) out.gaps.push({ kind: 'state', subject: owner })
      else if (!list.has(action.key) && !full.has(action.key)) {
        fails(out, 'the key is not on the account', 'near_key_missing', `The key ${shortKey(action.key)} is not on ${owner}, so it cannot be removed.`, `The key to remove is not on ${names.whose(owner)}, so this would fail.`)
      }
      if (!full.delete(action.key)) continue
      removed = true
      if (action.key === key) removesOwn = true
      else {
        out.reasons.push(reason('near_full_key_removed', 'warn', `The key ${shortKey(action.key)} to remove has full access to ${owner}.`,
          `The key ${shortKey(action.key)} can do everything with ${names.whose(owner)}. If it is the key of your wallet or your backup, you lose access with it. Only sign this if you know whose key it is, and that you still have another one.`))
      }
    }
  }
  if (removed && full.size === 0) {
    out.reasons.push(reason('near_account_lockout', 'danger', `The request removes the last full access key of ${owner}.`,
      `This takes away the last key that fully controls ${names.whose(owner)}. After that nobody can move what is in it, and you cannot undo it. Do not sign it.`))
  } else if (removesOwn) {
    out.reasons.push(reason('near_own_key_removed', 'danger', `The request removes the full access key of ${owner} that signs it.`,
      `This takes away the key you are signing with. After that only the other keys control ${names.whose(owner)}, and your wallet no longer does. Do not sign it unless you hold one of the other keys yourself.`))
  }
}

/** What concerns a transaction or delegate action as a whole. */
function unitRules(input: AnalyzeInput, unit: Unit, out: Analysis): void {
  const { names, keys, accounts } = input
  const { delegate } = unit
  if (delegate) {
    const { of, relayer } = delegate
    if (relayer === null) {
      out.reasons.push(reason('near_meta_transaction', 'info', `This is a delegate action: ${of.sender} signs it, and somebody else sends it and pays the fees.`,
        'You sign this, and somebody else sends it for you. Whoever gets the signature can send it until it expires, and everything in it then happens.'))
    } else {
      out.actions.push(`sends ${plural(unit.steps.length, 'action')} that ${names.you(of.sender)} signed`)
      out.reasons.push(reason('near_meta_transaction', 'info', `The transaction carries a delegate action of ${of.sender}, which acts for that account.`,
        `The actions of ${names.account(of.sender)} are inside this transaction. The account that sends it pays the fees for them.`))
    }
    if (of.version === 2) {
      fails(out, 'NEAR refuses this kind of delegate action', 'near_delegate_refused', 'NEAR mainnet refuses delegate actions of the second version.', 'This uses a kind of delegate action that NEAR mainnet refuses, so it would fail.')
    }
    if (of.maxBlockHeight !== null) expiryRules(of.maxBlockHeight, accounts, out)
  }
  const own = unit.steps.find(({ action }) => action.type === 'Delegate')?.action
  if (own?.type === 'Delegate' && own.delegate.sender !== unit.receiver) {
    fails(out, 'wrong receiver', 'near_delegate_receiver', `The transaction goes to ${unit.receiver}, but the delegate action in it is from ${own.delegate.sender}.`, 'A transaction with a delegate action has to go to the account that signed it, so this would fail.')
  }
  const list = unit.signer === null ? undefined : keys.get(unit.signer)
  if (unit.key === null || unit.key.startsWith('ml-dsa-65:') || list?.kind !== 'ok' || list.value.size === 0) return
  const key = list.value.get(unit.key)
  if (!key) {
    fails(out, 'the key is not on the account', 'near_unknown_key', `The key ${shortKey(unit.key)} is not on ${unit.signer}.`, `The key in this transaction does not belong to ${names.whose(unit.signer)}, so it would fail.`)
    return
  }
  if (unit.nonce !== null && unit.plainNonce && unit.nonce <= key.nonce) {
    fails(out, 'the nonce was used', 'near_nonce', `The transaction has the nonce ${unit.nonce}, and the key already used ${key.nonce}.`, 'This transaction has a number your key already used, so it would fail. Build it again and check the new one.')
  }
  const [first, ...more] = unit.steps
  if (!key.isFull && (more.length > 0 || first?.action.type !== 'FunctionCall' || first.action.deposit > 0n)) {
    fails(out, 'the key may not do this', 'near_key_not_allowed', `The key ${shortKey(unit.key)} can only call methods without a deposit.`, 'The key in this transaction is an app key, which cannot do this, so it would fail.')
  }
}

function expiryRules(until: bigint, accounts: AnalyzeInput['accounts'], out: Analysis): void {
  const now = [...accounts.values()].reduce((height, answer) => (answer.kind === 'ok' && answer.value.height > height ? answer.value.height : height), 0n)
  if (now === 0n) return
  if (until <= now) fails(out, 'the delegate action has expired', 'near_expired', `The delegate action was valid until block ${until}, and NEAR is at ${now}.`, 'This has expired. Build it again and check the new one.')
  else if (until - now > DAY_OF_BLOCKS) {
    out.reasons.push(reason('near_long_validity', 'warn', `The delegate action stays valid for ${until - now} more blocks, which is more than a day.`,
      'Once signed, this can be sent at any time for more than a day. A normal request is valid for a few minutes. Somebody could keep it and use it when your balance is higher.'))
  }
}

/** Actions that change the account they are sent to. Only that account itself may do them. */
const OWN_ONLY: ReadonlySet<NearAction['type']> = new Set(['DeployContract', 'Stake', 'AddKey', 'DeleteKey', 'DeleteAccount', 'UseGlobalContract', 'WithdrawFromGasKey', 'DeployGlobalContract'])

function stepRules(input: AnalyzeInput, unit: Unit, { action, call, isNew }: Step, out: Analysis, canList: () => boolean): void {
  const { names, accounts, isClaimed } = input
  const { signer, receiver } = unit
  const [whose, who] = [names.whose(receiver), names.account(receiver)]
  const isOwn = signer === receiver
  if (OWN_ONLY.has(action.type) && !isOwn && !isNew && isClaimed) {
    out.reasons.push(reason('near_not_allowed', 'warn', `Only ${receiver} itself may do ${action.type} on it, and the request names ${signer} as the signer.`,
      `Only ${who} itself can make this change. The request names another signer, but if ${who} is your account and your wallet signs with it, the change happens.`))
  } else if (OWN_ONLY.has(action.type) && !isOwn && !isNew && signer !== null) {
    fails(out, 'only the account itself may do this', 'near_not_allowed', `${signer} has no right to do ${action.type} on ${receiver}.`, `Only ${who} itself can make this change, so it would fail.`)
  }
  switch (action.type) {
    case 'CreateAccount':
      if (isOwn) {
        // Somebody who signs with an account already has it. One that does not exist is a finding of its own.
        out.actions.push(`creates ${whose} again`)
        const own = accounts.get(receiver)
        if (own?.kind === 'ok' && own.value.exists) {
          fails(out, 'the account already exists', 'near_account_exists', `The request creates the account ${receiver}, which already exists.`, `This creates ${whose} again, which already exists, so it would fail.`)
        }
        return
      }
      out.actions.push(`creates the account ${who}`)
      if (nearToken(receiver)) return tokenExists(names, receiver, out)
      out.reasons.push(reason('near_create_account', 'info', `The request creates the account ${receiver}.`, `This makes a new account, ${who}. Whoever has its key controls what you send there.`))
      return
    case 'Transfer':
      transferRules(input, unit, NEAR, receiver, action.deposit, out, canList)
      if (nearToken(receiver)) strandedRules(names, receiver, NEAR, action.deposit, out)
      else if (!isOwn || isClaimed) contractReceiverRules(names, receiver, accounts.get(receiver), out)
      return
    case 'FunctionCall':
      callRules(input, unit, action, call!, out, canList)
      return
    case 'AddKey':
      keyRules(names, receiver, action, isNew, out)
      return
    case 'DeleteKey':
      out.actions.push(`removes the key ${shortKey(action.key)} from ${whose}`)
      out.reasons.push(reason('near_key_removed', 'info', `The request removes the key ${shortKey(action.key)} from ${receiver}.`, `This takes the key ${shortKey(action.key)} off ${whose}. Whoever uses it can no longer sign with it.`))
      return
    case 'DeleteAccount': {
      const account = accounts.get(receiver)
      const balance = account?.kind === 'ok' ? account.value.balance : 0n
      const holds = balance > 0n ? ` (${near(balance)} now)` : ''
      const beneficiary = names.account(action.beneficiary)
      if (balance > 0n) out.assetChanges.push({ asset: NEAR, from: receiver, to: action.beneficiary, amount: balance.toString() })
      out.actions.push(`deletes ${whose} and sends all of its NEAR to ${beneficiary}`)
      out.reasons.push(reason('near_account_delete', 'danger', `The request deletes the account ${receiver} and sends its whole balance to ${action.beneficiary}.`,
        `This deletes ${whose} and sends all of its NEAR${holds} to ${beneficiary}. Tokens and NFTs that are still in the account are lost. You cannot undo it. Do not sign it.`))
      const target = accounts.get(action.beneficiary)
      if (target?.kind === 'ok' && !target.value.exists) {
        out.reasons.push(reason('near_burn', 'warn', `The beneficiary ${action.beneficiary} does not exist, so NEAR destroys the balance.`, `The account that would get the NEAR, ${beneficiary}, does not exist, so all of it is destroyed.`))
      }
      return
    }
    case 'DeployContract':
    case 'UseGlobalContract': {
      const from = action.type === 'DeployContract' ? `${action.size} bytes of code` : 'account' in action.contract ? `the global contract of ${action.contract.account}` : `the global contract ${action.contract.hash}`
      out.actions.push(`puts a contract on ${whose}`)
      out.gaps.push({ kind: 'call', subject: receiver })
      out.reasons.push(isNew
        ? reason('near_contract_deploy', 'warn', `The request puts ${from} on the new account ${receiver}. Custos does not read the code.`, `This puts a contract on the new account ${who}. Custos does not read its code, so only sign it if you trust whoever built it.`)
        : reason('near_contract_deploy', 'danger', `The request puts ${from} on ${receiver}. Custos does not read the code.`,
            `This puts a contract on ${whose}. Its code can send out everything in the account whenever somebody calls it, without your signature. No airdrop, claim or login needs this. Do not sign it unless you are deploying your own contract.`))
      return
    }
    case 'DeployGlobalContract':
      out.actions.push('publishes a contract that every account can use')
      out.gaps.push({ kind: 'call', subject: receiver })
      out.reasons.push(reason('near_global_contract', 'warn', `The request publishes ${action.size} bytes of code as a global contract, by its ${action.mode === 'CodeHash' ? 'hash' : 'account'}.`,
        `This publishes a contract for all of NEAR, and the NEAR it costs is not paid back.${action.mode === 'AccountId' ? ' Accounts that already use the contract of this account get the new code.' : ''} Only sign it if you are publishing your own contract.`))
      return
    case 'Stake':
      out.actions.push(action.stake > 0n ? `locks ${near(action.stake)} of ${whose} as a validator` : `ends the validator stake of ${whose}`)
      out.reasons.push(action.stake > 0n
        ? reason('near_validator_stake', 'danger', `The request stakes ${action.stake} yoctoNEAR of ${receiver} directly, with the validator key ${shortKey(action.key)}.`,
            `This locks ${near(action.stake)} of ${whose} for a validator that runs with a key somebody chose. Normal staking goes through a staking pool and never does this. Do not sign it unless you run that validator.`)
        : reason('near_unstake', 'info', `The request ends the validator stake of ${receiver}.`, `This ends the stake of ${whose} as a validator. The NEAR is unlocked a few days later.`))
      return
    case 'TransferToGasKey':
      out.actions.push(`puts ${near(action.deposit)} on the gas key ${shortKey(action.key)} of ${who}`)
      out.reasons.push(reason('near_gas_key', isOwn && !isClaimed ? 'info' : 'warn', `${action.deposit} yoctoNEAR go to the gas key ${shortKey(action.key)} of ${receiver}.`,
        `This puts ${near(action.deposit)} on a key of ${who}. The key can only spend it on network fees.${!isOwn ? ' It is gone for you.' : isClaimed ? ' If that is not your account, it is gone for you.' : ''}`))
      return
    case 'WithdrawFromGasKey':
      out.actions.push(`takes ${near(action.amount)} back from a gas key`)
      if (unit.delegate) fails(out, 'NEAR refuses this in a delegate action', 'near_not_allowed', 'NEAR refuses to take NEAR from a gas key in a delegate action.', 'NEAR does not allow this in a transaction that somebody else sends, so it would fail.')
      return
    case 'DeterministicStateInit':
    case 'UniversalStateInit': {
      const state = action.type === 'UniversalStateInit' ? action.state : { hasCode: true, keys: 0 }
      out.actions.push(`sets up the account ${who}`)
      if (nearToken(receiver)) tokenExists(names, receiver, out)
      if (state === null) out.gaps.push({ kind: 'request' })
      // The account ID is a hash of this state, so nobody can add a key to an account that is in use.
      const plain = state !== null && !state.hasCode && state.keys === 1
      if (!plain) out.gaps.push({ kind: 'call', subject: receiver })
      out.reasons.push(reason('near_state_init', plain ? 'info' : 'warn', `The request sets up the account ${receiver}${state ? ` with ${plural(state.keys, 'full access key')}${state.hasCode ? ' and a contract' : ''}` : ' with a state Custos cannot read'}.`,
        plain ? `This is the first use of ${who}, with one key that controls it.` : `This sets up ${who}, and Custos did not check ${state === null || state.hasCode ? 'what is in it' : 'who has the keys'}. Only sign it if you trust the app that built it.`))
      return
    }
    case 'Delegate':
      // The actions in it are a unit of their own.
  }
}

/** Custos does not read the tokens it knows, but they are there. */
function tokenExists(names: Names, token: string, out: Analysis): void {
  fails(out, 'the account already exists', 'near_account_exists', `The request creates the account ${token}, which already exists: it is the ${nearToken(token)!.symbol} contract.`,
    `The account ${names.account(token)} is the ${nearToken(token)!.symbol} contract and already exists, so this would fail.`)
}

function keyRules(names: Names, receiver: string, { key, permission }: Extract<NearAction, { type: 'AddKey' }>, isNew: boolean, out: Analysis): void {
  const [whose, short] = [names.whose(receiver), shortKey(key)]
  const { call, gasKey } = permission
  if (!call) {
    out.actions.push(`gives the key ${short} full control of ${whose}`)
    out.reasons.push(isNew
      ? reason('near_new_account_key', 'warn', `The new account ${receiver} gets the full access key ${short}.`, `Whoever has the key ${short} controls the new account ${names.account(receiver)} and everything you send to it. Make sure the key is yours, or that you mean to give the account away.`)
      : reason('near_full_access_key', 'danger', `The request adds the full access key ${short} to ${receiver}.`,
          `This gives the key ${short} full control of ${whose}. Whoever has it can send out all of your NEAR, tokens and NFTs, add and remove keys and delete the account, without asking you. No airdrop, claim or login needs this. Do not sign it.`))
    return
  }
  const contract = names.account(call.receiver)
  const methods = call.methods.length === 0 ? 'any method' : call.methods.length <= 3 ? call.methods.map((name) => clean(name, 40)).join(', ') : plural(call.methods.length, 'method')
  out.actions.push(`lets the key ${short} call ${methods} on ${contract}`)
  const risks: string[] = []
  if (call.methods.length === 0) risks.push('It can call every method of that contract, not only the ones an app needs.')
  if (gasKey === null && call.allowance === null) risks.push('It can spend all of your NEAR on network fees, because it has no limit.')
  else if (call.allowance !== null && call.allowance > LARGE_ALLOWANCE) risks.push(`It can spend up to ${near(call.allowance)} on network fees, which is far more than an app needs.`)
  if (call.receiver === receiver) risks.push(`It can call the contract on ${names.account(receiver)}, which may be able to move your funds.`)
  const limit = gasKey ? 'its own balance for fees' : call.allowance === null ? 'no fee limit' : `up to ${near(call.allowance)} for fees`
  const message = `The request adds an app key ${short} to ${receiver}: ${methods} on ${call.receiver}, ${limit}.`
  out.reasons.push(risks.length > 0
    ? reason('near_function_key', 'warn', message, `This lets an app call ${contract} for ${names.whose(receiver)} without asking you. ${risks.join(' ')} The key cannot send NEAR or tokens that need a deposit.`)
    : reason('near_function_key', 'info', message, `This lets an app call ${methods} on ${contract} for ${names.whose(receiver)} without asking you, with ${limit}. It cannot attach NEAR. Remove the key when you no longer use the app.`))
}

function transferRules({ names, isClaimed }: AnalyzeInput, { signer }: Unit, asset: string, to: string, amount: bigint, out: Analysis, canList: () => boolean): void {
  const text = names.amount(asset, amount)
  const isSelf = to === signer
  if (isSelf && !isClaimed) {
    // The signer can be a relayer, and not the account to protect.
    out.actions.push(`sends ${text} to ${names.account(to)}`)
    return
  }
  // Who sends it is not known, so it is no movement of the account the JSON names.
  if (isSelf) out.assetChanges.push({ asset: clean(asset, 200), from: '', to, amount: amount.toString() })
  if (!canList()) return
  const who = names.account(to)
  out.actions.push(`sends ${text} to ${who}`)
  out.reasons.push(reason('near_transfer', 'info', isSelf ? `${units(amount, asset)} go to ${to}, which the request names as its signer.` : `${units(amount, asset)} leave ${signer ?? 'the account'} toward ${to}.`,
    `This sends ${text} to ${who}. NEAR transfers cannot be undone, so compare every character of the account ID.`))
}

/** Ethereum accounts on NEAR always have a wallet contract, so it says nothing about them. */
function contractReceiverRules(names: Names, id: string, account: Answer<Account> | undefined, out: Analysis): void {
  if (account?.kind !== 'ok' || !account.value.isContract || accountKind(id) === 'eth') return
  out.reasons.push(reason('near_receiver_contract', 'info', `The receiver ${id} has a contract.`, `${names.account(id)} runs a contract. A plain transfer tells it nothing, so an app may not credit it to you. Use the app itself if you mean to deposit.`))
}

/** A token contract has no use for what is sent to it, and no way to give it back. */
function strandedRules(names: Names, contract: string, asset: string, amount: bigint, out: Analysis): void {
  out.reasons.push(reason('near_sent_to_token', 'warn', `${units(amount, asset)} go to the token contract ${contract} itself.`,
    `This sends ${names.amount(asset, amount)} to the contract of a token, not to a person or an app. It would most likely be lost.`))
}

/** NEP-141 and its relatives want this deposit as proof of a full access key. */
const NEEDS_YOCTO: ReadonlySet<NearCall['kind']> = new Set(['ft_transfer', 'nft_transfer', 'mt_transfer', 'unwrap'])

function callRules(input: AnalyzeInput, unit: Unit, { method, args, deposit }: Extract<NearAction, { type: 'FunctionCall' }>, call: NearCall, out: Analysis, canList: () => boolean): void {
  const { names, accounts, isClaimed } = input
  const { signer, receiver } = unit
  const who = names.account(receiver)
  const name = clean(method, 60)
  const paid = deposit > 1n ? ` with ${near(deposit)}` : ''
  if (method === '') fails(out, 'no method name', 'near_no_method', 'A call has no method name, which NEAR refuses.', 'A call in this request names no method, so it would fail.')
  if (NEEDS_YOCTO.has(call.kind) && deposit === 0n) {
    fails(out, 'one yoctoNEAR is missing', 'near_no_yocto', `${name} on ${receiver} needs a deposit of 1 yoctoNEAR, and there is none.`, 'Token contracts want a deposit of 1 yoctoNEAR with this call, and it is missing, so this would fail.')
  }
  attachedRules(names, receiver, name, deposit, call, out)
  switch (call.kind) {
    case 'ft_transfer':
      transferRules(input, unit, receiver, call.to, call.amount, out, canList)
      if (call.to === receiver) strandedRules(names, receiver, receiver, call.amount, out)
      if (call.msg !== null) instructionRules(input, unit, call.to, call.msg, out)
      return
    case 'mt_transfer':
      for (const [id, amount] of call.items) transferRules(input, unit, `${receiver}:${id}`, call.to, amount, out, canList)
      if (call.msg !== null) instructionRules(input, unit, call.to, call.msg, out)
      return
    case 'nft_transfer':
      if (call.to === signer && !isClaimed) out.actions.push(`sends an NFT of ${who} to ${names.account(call.to)}`)
      else if (canList()) {
        out.actions.push(`sends the NFT ${clean(call.id, 40)} of ${who} to ${names.account(call.to)}`)
        out.reasons.push(reason('near_nft_transfer', 'warn', `The NFT ${clean(call.id, 80)} of ${receiver} leaves toward ${call.to}.`, `This gives the NFT ${clean(call.id, 40)} of ${who} to ${names.account(call.to)}. Make sure that is what you intend.`))
      }
      if (call.msg !== null) instructionRules(input, unit, call.to, call.msg, out)
      return
    case 'ft_burn':
      out.actions.push(`burns ${names.amount(receiver, call.amount)}`)
      out.reasons.push(reason('near_burn', 'warn', `${call.amount} units of ${receiver} are burned.`, `This destroys ${names.amount(receiver, call.amount)}. Some apps burn a token to give you what is behind it, but nothing guarantees that you get anything back.`))
      return
    case 'ft_approve':
    case 'nft_approve':
    case 'operator':
      approvalRules(names, receiver, call, accounts.get(call.spender), out)
      return
    case 'nft_revoke':
      out.actions.push(`takes back rights to ${call.id === null ? 'the NFTs' : 'an NFT'} of ${who}`)
      out.reasons.push(reason('near_nft_revoke', 'info', `The request takes back ${call.spender === null ? 'every approval' : `the approval of ${call.spender}`} for ${call.id === null ? 'the NFTs' : `the NFT ${clean(call.id, 80)}`} of ${receiver}.`,
        `This takes away the right to move ${call.id === null ? 'your NFTs' : 'this NFT'}${call.spender === null ? ' from everybody who had it' : ` from ${names.account(call.spender)}`}.`))
      return
    case 'storage_deposit':
      out.actions.push(`pays ${near(deposit)} for storage on ${who}${call.account !== null && (call.account !== signer || isClaimed) ? ` for ${names.account(call.account)}` : ''}`)
      return
    case 'storage_withdraw':
      out.actions.push(`takes unused storage NEAR back from ${who}`)
      return
    case 'storage_unregister':
      unregisterRules(input, unit, call.force, out)
      return
    case 'wrap':
      out.actions.push(`wraps ${near(deposit)} as wNEAR`)
      return
    case 'unwrap':
      out.actions.push(`unwraps ${names.amount(WNEAR, call.amount)} to NEAR`)
      return
    case 'staking':
      out.actions.push(`calls ${name} on the staking pool ${who}${paid}`)
      out.reasons.push(reason('near_staking_pool', 'info', `${name} on the staking pool ${receiver}${deposit > 1n ? `, with ${deposit} yoctoNEAR` : ''}.`,
        `${receiver} is a pool of the official staking factory. ${call.adds ? 'Your NEAR stays yours, but taking it out again takes a few days.' : 'It moves NEAR only between your own stake and your account.'}`))
      return
    case 'ownership':
      out.actions.push(`hands over control of the contract ${who}`)
      out.reasons.push(call.to !== null && call.to === signer && !isClaimed
        ? reason('near_admin_call', 'warn', `${name} sets ${signer} as the owner of ${receiver}.`, `This makes ${names.account(call.to)} the owner of the contract ${who}.`)
        : reason('ownership_transfer', 'danger', `${name} gives control of the contract ${receiver} to ${call.to ?? 'an owner Custos cannot read'}.`,
            `This hands the contract ${who} over to ${call.to === null ? 'somebody else' : names.account(call.to)}, who can then use every power you have over it. Do not sign it unless you mean to give it away.`))
      return
    case 'admin':
      out.actions.push(`does admin work on the contract ${who}${paid}`)
      out.gaps.push({ kind: 'call', subject: receiver })
      out.reasons.push(reason('near_admin_call', 'warn', `The request asks ${receiver} for admin work: ${name}.`, `This changes a contract you manage (${name}). Only sign it if you started this change yourself.`))
      return
    case 'intents_key':
      intentsKeyRules(input, unit, call.key, out)
      return
    case 'swap':
      out.actions.push(`swaps tokens on ${who}${paid}`)
      out.gaps.push({ kind: 'call', subject: receiver })
      out.reasons.push(reason('near_unknown_call', 'warn', `The request swaps tokens on ${receiver}. Custos cannot see what comes back.`, `This swaps tokens you keep on ${who}. Custos cannot see what comes back, so only sign it if you trust the app that asked.`))
      if (call.hasNoMinimum) noMinimum(out)
      return
    case 'unknown': {
      out.actions.push(`calls ${name || 'nothing'} on ${who}${paid}`)
      out.gaps.push({ kind: 'call', subject: receiver })
      const own = receiver === signer
      out.reasons.push(call.like
        ? reason('near_unknown_call', 'warn', `${name} on ${receiver} has arguments Custos cannot read.`, `This looks like the standard method ${name}, but its arguments are not written like one, so Custos does not know what it does.`)
        : reason('near_unknown_call', 'warn', `The request calls ${name} on ${receiver}${deposit > 1n ? ` with ${deposit} yoctoNEAR` : ''} and ${args.length} bytes of arguments. Custos does not know this method.`,
            own ? `This calls ${name} in the contract on ${who}, which may be able to move everything in it. Only sign it if you know what it does.`
              : `Custos does not know what ${name} makes the contract ${who} do${deposit > 1n ? `, and it gets ${near(deposit)}` : ''}. That is normal for apps, but only sign it if you trust the app that asked.`))
    }
  }
}

/** NEAR that goes along with a standard method. The contract can keep all of it. */
function attachedRules(names: Names, receiver: string, name: string, deposit: bigint, call: NearCall, out: Analysis): void {
  if (['wrap', 'staking', 'swap', 'admin', 'unknown', 'ownership'].includes(call.kind)) return
  if (deposit <= (call.kind === 'storage_deposit' ? LARGE_STORAGE : LARGE_ATTACHED)) return
  out.reasons.push(reason('near_large_attached', 'warn', `${deposit} yoctoNEAR are attached to ${name} on ${receiver}, far more than it needs.`,
    `This attaches ${near(deposit)} to ${name}, which normally needs almost nothing. The contract ${names.account(receiver)} can keep it.`))
}

const noMinimum = (out: Analysis) => out.reasons.push(reason('near_no_minimum', 'warn', 'The swap accepts any amount back, also nothing: its minimum is 0.',
  'This swap has no minimum, so you could get far less than the tokens are worth, or almost nothing. A normal app sets a minimum close to the shown price.'))

function instructionRules({ names, isClaimed }: AnalyzeInput, { signer }: Unit, to: string, msg: string, out: Analysis): void {
  const { creditedTo, hasNoMinimum } = readInstruction(to, msg)
  out.gaps.push({ kind: 'call', subject: to })
  out.reasons.push(reason('near_unknown_call', 'warn', `The transfer tells ${to} to do something with what it gets.`,
    `The receiver ${names.account(to)} is a contract that gets an instruction with this transfer. That is normal for swaps and deposits, but Custos does not know what it does, so only sign it if you trust the app that asked.`))
  if (creditedTo !== null && creditedTo === signer && isClaimed) {
    out.reasons.push(reason('near_credited_elsewhere', 'warn', `The deposit to ${to} is credited to ${creditedTo}, which the request names as its signer.`, `What you deposit here goes to the balance of ${names.account(creditedTo)}. If that is not your account, it is gone for you.`))
  } else if (creditedTo !== null && creditedTo !== signer) {
    out.reasons.push(reason('near_credited_elsewhere', 'warn', `The deposit to ${to} is credited to ${creditedTo}, not to the sender.`, `What you deposit here goes to the balance of ${names.account(creditedTo)} and not to yours.`))
  }
  if (hasNoMinimum) noMinimum(out)
}

function approvalRules(names: Names, contract: string, call: Extract<NearCall, { kind: 'ft_approve' | 'nft_approve' | 'operator' }>, spender: Answer<Account> | undefined, out: Analysis): void {
  const [who, where] = [names.account(call.spender), names.account(contract)]
  if (spender?.kind === 'ok' && !spender.value.isContract) {
    out.reasons.push(reason('approval_to_eoa', 'danger', `${call.spender} gets the right to move assets of ${contract}, and it is a plain account without a contract.`,
      `This lets ${who} take what it is approved for, and that is an ordinary account of a person, not an app. Real apps do not ask for that. Do not sign it.`))
  }
  if (call.kind === 'operator') {
    out.actions.push(`lets ${who} move every NFT you have in ${where}`)
    out.reasons.push(reason('approval_for_all', 'danger', `${call.spender} gets the right to move every NFT of ${contract}.`, `This lets ${who} take all of your NFTs in ${where} at any time. Do not sign it unless you fully trust it.`))
  } else if (call.kind === 'nft_approve') {
    out.actions.push(`lets ${who} move the NFT ${clean(call.id, 40)} of ${where}`)
    out.reasons.push(reason('near_nft_approval', 'warn', `${call.spender} gets the right to move the NFT ${clean(call.id, 80)} of ${contract}.`, `This lets ${who} take the NFT ${clean(call.id, 40)} at any time, until you revoke it. Marketplaces work this way, and so do thieves. Make sure you know this account.`))
    if (call.msg !== null) out.gaps.push({ kind: 'call', subject: call.spender })
  } else if (call.amount >= 1n << 127n) {
    out.actions.push(`lets ${who} spend all of your ${names.asset(contract)}`)
    out.reasons.push(reason('unlimited_approval', 'danger', `${call.spender} gets an unlimited allowance for ${contract}.`, `This lets ${who} take all of your ${names.asset(contract)} at any time. Do not sign it.`))
  } else {
    out.actions.push(`lets ${who} spend ${names.amount(contract, call.amount)}`)
    out.reasons.push(reason('near_approval', 'warn', `${call.spender} gets an allowance of ${call.amount} units of ${contract}.`, `This lets ${who} take ${names.amount(contract, call.amount)} at any time. Make sure you know this account.`))
  }
}

function unregisterRules({ names, balances, isClaimed }: AnalyzeInput, { signer, receiver }: Unit, force: boolean, out: Analysis): void {
  const who = names.account(receiver)
  out.actions.push(`removes your registration on ${who}`)
  if (!force) {
    out.reasons.push(reason('near_storage_unregister', 'info', `The request ends the registration on ${receiver}. It fails while the account still holds tokens there.`, `This ends your registration on ${who} and gives the storage deposit back. It fails if you still have tokens there.`))
    return
  }
  // That the account the JSON names has no tokens says nothing about the one that signs.
  const balance = signer === null || isClaimed ? undefined : balances.get(balanceKey(signer, receiver))
  if (balance === undefined) out.gaps.push({ kind: 'balance', subject: receiver })
  out.reasons.push(balance === 0n
    ? reason('near_storage_unregister', 'info', `The request forces the end of the registration on ${receiver}, which holds none of the tokens of the account.`, `This ends your registration on ${who}. You have no tokens there, so nothing is lost.`)
    : reason('near_storage_burn', 'danger', `The request forces the end of the registration on ${receiver}, which burns ${balance === undefined ? 'every token' : `${balance} units`} the account still has there.`,
        `This destroys ${balance === undefined ? `all of your tokens on ${who}` : names.amount(receiver, balance)}, to get back a tiny storage deposit. Do not sign it. Move the tokens first.`))
}

/** A key on NEAR Intents signs for the balance the account keeps there. */
export function intentsKeyRules({ names, keys, isClaimed }: Pick<AnalyzeInput, 'names' | 'keys' | 'isClaimed'>, { signer }: Pick<Unit, 'signer'>, key: string, out: Pick<Analysis, 'reasons' | 'actions'>): void {
  const list = signer === null ? undefined : keys.get(signer)
  const isOwn = list?.kind === 'ok' && list.value.get(key)?.isFull === true
  out.actions.push(`lets the key ${shortKey(key)} use the balance of ${names.whose(signer)} on ${INTENTS}`)
  if (isOwn && isClaimed) {
    out.reasons.push(reason('near_intents_key', 'warn', `The key ${shortKey(key)}, which controls ${signer}, is registered on ${INTENTS}.`,
      `This lets the key ${shortKey(key)}, which controls ${names.account(signer!)}, move what the account that signs holds on NEAR Intents. Do not sign it if ${names.account(signer!)} is not your account.`))
    return
  }
  out.reasons.push(isOwn
    ? reason('near_intents_key', 'info', `The key ${shortKey(key)}, which already controls the account, is registered on ${INTENTS}.`, `This registers your own key on NEAR Intents, so that you can sign for your balance there.`)
    : reason('near_intents_key', 'danger', `The key ${shortKey(key)} gets control of the balance on ${INTENTS}, and it is not a known full access key of the account.`,
        `This lets the key ${shortKey(key)} move everything ${names.whose(signer)} holds on NEAR Intents, without asking you. Do not sign it unless you made that key yourself.`))
}

/** Whoever gets something, and whether the account is there. */
function partyRules({ facts, accounts, names }: AnalyzeInput, out: Analysis): void {
  const made = new Set(facts.units.flatMap((unit) => (unit.steps.some((step) => ['CreateAccount', 'DeterministicStateInit', 'UniversalStateInit'].includes(step.action.type)) ? [unit.receiver] : [])))
  for (const [id, role] of facts.parties) {
    if (!facts.tokens.has(id) && !nearToken(id)) out.gaps.push({ kind: 'address', subject: id })
    const kind = accountKind(id)
    if (kind === 'named' && (/^0[xsu][0-9a-z]{38,}$/.test(id) || (id.length === 64 && !/[._-]/.test(id)))) {
      out.reasons.push(reason('near_odd_account', 'warn', `${id} is written like an address made from a key, but it is not one.`, `The account ${id} looks like a normal long address, but some characters in it cannot be in one. Somebody registered it as a name. Compare every character with the address you mean.`))
    }
    const answer = accounts.get(id)
    if (answer?.kind !== 'ok') {
      if (!nearToken(id)) out.gaps.push({ kind: 'state', subject: id })
      continue
    }
    if (answer.value.exists && facts.units.some((unit) => unit.receiver === id && unit.signer !== id && unit.steps.some((step) => step.action.type === 'CreateAccount'))) {
      fails(out, 'the account already exists', 'near_account_exists', `The request creates the account ${id}, which already exists.`, `The account ${names.account(id)} already exists, so this would fail.`)
    }
    if (answer.value.exists || made.has(id)) continue
    out.reasons.push(kind === 'named' || role !== 'recipient'
      ? reason('near_receiver_missing', 'warn', `The account ${id} does not exist on NEAR mainnet.`, `The account ${names.account(id)} does not exist. Check the spelling. Somebody else could register the name later.`)
      : reason('near_receiver_new', 'info', `The account ${id} was never used on NEAR.`, `The account ${names.account(id)} was never used on NEAR. That is normal for a new wallet, but also for a mistyped or made up address.`))
    if (role !== 'spender' && kind === 'named') {
      out.success = false
      out.failure ??= 'the receiver does not exist'
    }
  }
}

function tokenRules({ facts, labels, names }: AnalyzeInput, out: Analysis): void {
  for (const token of facts.tokens) {
    if (nearToken(token)) continue
    out.gaps.push({ kind: 'token', subject: token })
    const label = labels.get(token)
    const claimed = label && ['USDT', 'USDC', 'NEAR', 'WNEAR'].find((symbol) => label.symbol.toUpperCase().replaceAll(' ', '') === symbol)
    if (claimed) {
      out.reasons.push(reason('fake_token', 'warn', `The token ${token} calls itself ${label.symbol}, but it is not the ${claimed} contract Custos knows.`,
        `The token at ${names.account(token)} calls itself ${label.symbol}, but it is another contract than the one Custos knows by that name. It can be a bridged version, or a fake. Anyone can choose that name.`))
    }
  }
}

/** One NEAR is 10^24 of these, so the unit is always named. */
const units = (amount: bigint, asset: string): string => (asset === NEAR ? `${amount} yoctoNEAR` : `${amount} units of ${asset}`)
const sum = (moves: Movement[]): bigint => moves.reduce((total, move) => total + move.amount, 0n)

/** Share of each balance that leaves. What a contract gives back cannot be known, so it never makes up for a drain. */
function flowRules(input: AnalyzeInput, owner: string | null, out: Analysis): void {
  const { facts, names, accounts, balances } = input
  const moves = facts.moves.filter((move) => move.owner === owner && !move.isItem)
  const assets = new Set(moves.map((move) => move.asset))
  const account = owner === null ? undefined : accounts.get(owner)
  const holds = (asset: string): bigint | undefined => (asset !== NEAR ? balances.get(balanceKey(owner ?? '', asset)) : account?.kind === 'ok' ? account.value.available : undefined)
  const wrapped = facts.wrapped.get(owner) ?? 0n
  // NEAR and wNEAR that turn into one another in the request are one balance. Judged apart, a swap of 1 wrapped NEAR would look like all of the wNEAR.
  const isPool = wrapped !== 0n && assets.has(wrapped > 0n ? WNEAR : NEAR)
  if (wrapped > 0n) {
    const [available, needed] = [holds(NEAR), wrapped + sum(moves.filter((move) => move.asset === NEAR))]
    if (available !== undefined && needed > available) short(names, owner, NEAR, needed, available, out)
  } else if (wrapped < 0n) {
    const [available, needed] = [holds(WNEAR), sum(moves.filter((move) => move.asset === WNEAR)) - wrapped]
    if (available !== undefined && needed > available) short(names, owner, WNEAR, needed, available, out)
  }
  if (isPool) {
    const [a, b] = [holds(NEAR), holds(WNEAR)]
    const both = moves.filter((move) => move.asset === NEAR || move.asset === WNEAR)
    if (a === undefined || b === undefined) out.gaps.push({ kind: 'balance', subject: WNEAR })
    else shareRules(names, owner, NEAR, both, a + b, out)
    for (const asset of [NEAR, WNEAR]) assets.delete(asset)
  }
  for (const asset of assets) {
    const own = moves.filter((move) => move.asset === asset)
    const balance = holds(asset)
    if (balance === undefined) {
      // For NEAR the account itself was not read, which is already a gap.
      if (asset !== NEAR) out.gaps.push({ kind: 'balance', subject: asset })
      continue
    }
    if (sum(own) > balance && !(asset === NEAR && wrapped > 0n) && !(asset === WNEAR && wrapped < 0n)) short(names, owner, asset, sum(own), balance, out)
    shareRules(names, owner, asset, own, balance, out)
  }
}

function short(names: Names, owner: string | null, asset: string, needed: bigint, balance: bigint, out: Analysis): void {
  fails(out, 'insufficient balance', 'insufficient_balance', `${units(needed, asset)} leave, and the account can spend ${balance}.`,
    `This needs ${names.amount(asset, needed)}, which is more than ${names.you(owner)} can spend. It would fail now, but a signed request can still go through later if more comes in.`)
}

function shareRules(names: Names, owner: string | null, asset: string, moves: Movement[], balance: bigint, out: Analysis): void {
  const sent = sum(moves)
  if (sent === 0n || balance < (asset === NEAR ? NEAR_DUST : 1n)) return
  const share = (amount: bigint) => (amount >= balance ? 100n : (amount * 100n) / balance)
  const [percent, gone] = [share(sent), share(sum(moves.filter((move) => !move.isStake)))]
  const text = names.amount(asset, sent)
  // NEAR on a gas key of the own account is not sent to anybody, so it gets words of its own.
  if (moves.every((move) => move.to === move.owner)) {
    if (percent < LARGE_PERCENT) return
    const message = `${units(sent, asset)} (${percent}% of the balance) go to a gas key of the account.`
    const explanation = `This puts ${text}, ${percent}% of what ${names.holds(owner)}, on a gas key. Whoever has that key can use up all of it on network fees.`
    out.reasons.push(percent >= DRAIN_PERCENT
      ? reason('balance_drain', 'danger', message, `${explanation} No normal use needs that much. Do not sign it unless the key is yours and you mean to do this.`)
      : reason('large_outflow', 'warn', message, `${explanation} Make sure the key is yours and that you mean to do this.`))
    return
  }
  if (gone >= DRAIN_PERCENT) {
    out.reasons.push(reason('balance_drain', 'danger', `${units(sent, asset)} (${percent}% of the balance) leave the account.`,
      `This sends out ${text}, ${percent}% of what ${names.holds(owner)}. That looks like a drain. Custos cannot see what you may get back.`))
  } else if (percent >= LARGE_PERCENT) {
    out.reasons.push(reason('large_outflow', 'warn', `${units(sent, asset)} (${percent}% of the balance) leave the account.`, `This sends out ${text}, ${percent}% of what ${names.holds(owner)}. Make sure that is what you intend.`))
  }
}

function spreadRules({ facts, names }: AnalyzeInput, out: Analysis): void {
  const outgoing = facts.moves.filter((move) => move.to !== null && move.to !== move.owner && !move.isStake)
  const places = new Set(outgoing.map((move) => move.to!))
  const assets = new Set(outgoing.map((move) => move.asset))
  if (assets.size >= SWEEP_AT && places.size * 2 <= assets.size) {
    const where = places.size === 1 ? `one account, ${names.account([...places][0]!)}` : `only ${places.size} accounts`
    out.reasons.push(reason('asset_sweep', 'danger', `${assets.size} different assets leave the account toward ${where}.`, `This moves ${assets.size} different tokens and coins from your account to ${where}. That is what a wallet drainer does.`))
  } else if (places.size >= MANY_RECIPIENTS) {
    out.reasons.push(reason('near_many_recipients', 'warn', `The request pays ${places.size} different accounts.`, `This pays ${places.size} different accounts at once. Make sure you know every one of them.`))
  }
}
