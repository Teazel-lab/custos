import { providerReason } from '../messages'
import { issuerOf } from './assets'
import { DRAIN_PERCENT, fails, holdsOf, reason, sourceOf, type Context } from './context'
import type { FoundCall } from './calls'
import { mostOf } from './facts'
import { plural, clean } from './plain'
import { isContract, shortId } from './strkey'
import type { Operation } from './tx'

/** Contract calls (Soroban): the call itself, what its authorizations allow, and what the simulation saw. */

type Invoke = Extract<Operation, { type: 'invoke_host_function' }>

/** A ledger closes about every 5 seconds. */
const DAY = 17_280n
const FAR = 30n * DAY

export function callRules(ctx: Context, owner: string, op: Invoke, canList: () => boolean): void {
  const { facts, names, out, sim, signer } = ctx
  simulationRules(ctx)
  const { calls, creates, isMine } = facts
  const concerns = calls.filter((call) => call.by.some(isMine) || ('from' in call.read && isMine(call.read.from)))
  if (!isMine(owner)) {
    out.reasons.push(reason('stellar_other_account', 'info', `The contract call in the transaction acts for ${owner}, not for ${signer}.`,
      `The contract call is made by ${shortId(owner)}. ${concerns.length > 0 ? 'Your account is asked to allow a part of it.' : 'Your account is not asked to allow anything in it.'}`))
    if (concerns.length === 0) out.actions.push('carries a contract call of another account')
  }
  if (op.call.type === 'upload' && isMine(owner)) {
    out.actions.push('uploads the code of a contract')
    out.gaps.push({ kind: 'call' })
    out.reasons.push(reason('stellar_contract_upload', 'warn', `The transaction uploads ${op.call.size} bytes of contract code.`, 'This uploads code for a contract, and you pay for it. It moves nothing by itself. Only sign it if you are publishing your own contract.'))
  }
  if (concerns.length > 0 || isMine(owner)) for (const { code, asset } of creates) {
    if (asset !== null && code.type === 'asset') {
      out.actions.push(`sets up the contract of ${names.asset(asset)}`)
      out.reasons.push(reason('stellar_asset_contract', 'info', `The transaction sets up the standard contract of ${asset}.`, `This lets contracts use ${names.asset(asset)}. It is code of the network itself, and it moves nothing.`))
      continue
    }
    out.actions.push('creates a contract')
    out.gaps.push({ kind: 'call' })
    out.reasons.push(reason('stellar_contract_deploy', 'warn', `The transaction creates a contract${code.type === 'wasm' ? ` with the code ${code.hash}` : ''}. Custos does not read the code.`, 'This creates a new contract, and its first call can do more. Custos does not read the code, so only sign it if you trust whoever built it.'))
  }
  for (const call of concerns) oneCall(ctx, call, canList)
  approvalRules(ctx)
  if (sim?.kind === 'ok' && sim.value.ok && sim.value.unreadAuth > 0) {
    out.gaps.push({ kind: 'call' })
    out.reasons.push(reason('stellar_unread_permission', 'danger', `The call needs ${plural(sim.value.unreadAuth, 'permission')} that Custos could not read.`, 'This needs a permission that is written in a way Custos cannot read, and no normal app does that. It could allow anything. Do not sign it.'))
  }
  for (const id of new Set([...op.auth, ...(sim?.kind === 'ok' && sim.value.ok ? sim.value.auth : [])].flatMap(({ address }) => (address !== null && isContract(address) && !isMine(address) ? [address] : [])))) {
    out.gaps.push({ kind: 'signer', subject: id })
    out.reasons.push(reason('stellar_other_account', 'info', `The contract wallet ${id} has to allow a part of the call too. Custos cannot read who controls it.`, `The contract wallet ${shortId(id)} has to allow a part of this too, and Custos cannot tell whether your key controls it. If it is yours, check this again with that address as signer.`))
  }
  for (const { address, until } of op.auth) {
    if (address === null || until === null || !isMine(address) || sim?.kind !== 'ok' || !sim.value.ok) continue
    if (BigInt(until) - BigInt(sim.value.ledger) > DAY) {
      out.reasons.push(reason('stellar_long_validity', 'warn', `The authorization of ${address} stays valid until ledger ${until}, more than a day from now.`, 'Once signed, this permission can be used for more than a day. A normal one is valid for a few minutes. Somebody could keep it and use it later.'))
    }
  }
}

function simulationRules({ sim, out }: Context): void {
  if (sim?.kind === 'ok' && sim.value.ok) {
    if (sim.value.needsRestore) fails(out, 'archived data has to be restored first', 'stellar_restore_needed', 'The call needs contract data that is archived and has to be restored first.', 'The contract was not used for a long time, and its data has to be brought back first, so this would fail now.')
    if (sim.value.truncated) out.gaps.push({ kind: 'simulation' })
    return
  }
  out.gaps.push({ kind: 'simulation' })
  if (sim === null) return
  if (sim.kind === 'ok') {
    // The error can hold words the contract chose, so it only goes where the answer marks it as untrusted.
    out.success = false
    out.failure ??= 'error' in sim.value ? clean(sim.value.error.split('\n')[0]!, 200) : 'reverted'
    out.reasons.push(reason('reverted', 'warn', 'The simulation of the contract call failed.', 'Custos tried this contract call without sending it, and it failed. It may do nothing but cost a fee, or do something else than expected when it does run.'))
  } else if (sim.kind === 'wrong_chain') {
    out.reasons.push(reason('stellar_rpc_wrong_chain', 'info', 'The Stellar RPC did not report Stellar mainnet, so its answers were not used.', 'The Stellar RPC Custos reached is not on mainnet, so it was not trusted.'))
  } else out.reasons.push({ ...providerReason('Stellar RPC'), explanation: 'No Stellar RPC answered, so the contract call could not be simulated.' })
}

function oneCall(ctx: Context, { contract, fn, args, read, by, isInner }: FoundCall, canList: () => boolean): void {
  const { facts, names, out, signer } = ctx
  const asset = facts.assetOf(contract)
  const where = asset === contract ? `the contract ${names.account(contract)}` : `the contract of ${names.asset(asset)}`
  /** The call itself does not show this, only the authorization that is signed with it. */
  const hidden = isInner ? ' This is not in the call itself. It is in the permission you sign with it.' : ''
  switch (read.kind) {
    case 'transfer': {
      const text = names.amount(asset, read.amount)
      if (!facts.isMine(read.from)) {
        out.actions.push(`moves ${text} of ${names.account(read.from)} to ${names.account(read.to)}`)
        out.reasons.push(reason('stellar_transfer_from', 'warn', `${read.amount} units of ${asset} are moved out of ${read.from} to ${read.to}, with a right that ${by.find(facts.isMine) ?? by[0]} was given.`, `This moves ${text} out of the account of ${names.account(read.from)}, which is not yours. Only sign it if that was agreed.`))
        return
      }
      if (read.to === read.from) out.actions.push(`sends ${text} back to the same account`)
      else if (canList()) {
        out.actions.push(`sends ${text} to ${names.account(read.to)}`)
        out.reasons.push(reason('stellar_transfer', 'info', `${read.amount} units of ${asset} leave ${read.from} toward ${read.to}${isInner ? ', by an authorization inside the transaction' : ''}.`, `This sends ${text} to ${names.account(read.to)}.${hidden} Stellar payments cannot be undone, so compare every character of the address.`))
      }
      return
    }
    case 'burn': {
      const text = names.amount(asset, read.amount)
      out.actions.push(`destroys ${text}`)
      out.reasons.push(reason('stellar_burn', 'warn', `${read.amount} units of ${asset} of ${read.from} are destroyed.`, `This destroys ${text}.${hidden} Some apps burn a token to give you what is behind it, but nothing guarantees that you get anything back.`))
      return
    }
    case 'nft_transfer':
      out.actions.push(`sends the item ${clean(read.id, 40)} of ${where} to ${names.account(read.to)}`)
      out.reasons.push(reason('stellar_nft_transfer', 'warn', `The item ${clean(read.id, 80)} of ${contract} leaves ${read.from} toward ${read.to}.`, `This gives the item ${clean(read.id, 40)} of ${where} to ${names.account(read.to)}.${hidden} Make sure that is what you intend.`))
      return
    case 'approve':
      if (read.amount === 0n) {
        out.actions.push(`takes back the right of ${names.account(read.spender)} to spend ${names.asset(asset)}`)
        out.reasons.push(reason('stellar_revoke', 'info', `The transaction ends the allowance of ${read.spender} for ${asset}.`, `This takes away the right of ${names.account(read.spender)} to spend your ${names.asset(asset)}.`))
      }
      return
    case 'nft_approve':
    case 'operator':
      // In approvalRules(), with what the simulation saw.
      return
    case 'clawback':
      out.actions.push(`takes ${names.amount(asset, read.amount)} back from ${names.account(read.from)}`)
      out.reasons.push(reason('stellar_clawback', 'warn', `${read.amount} units of ${asset} are taken out of ${read.from}.`, `As the issuer, this takes ${names.amount(asset, read.amount)} out of ${names.account(read.from)} and destroys it. Only sign it if you run that asset.`))
      return
    case 'mint':
      out.actions.push(`makes ${names.amount(asset, read.amount)} for ${names.account(read.to)}`)
      out.reasons.push(reason('stellar_mint', 'warn', `The transaction makes ${read.amount} new units of ${asset} for ${read.to}.`, `This makes ${names.amount(asset, read.amount)} out of nothing for ${names.account(read.to)}. Only sign it if you run that token.`))
      return
    case 'authorize':
      out.actions.push(`${read.on ? 'gives' : 'takes away'} the right of ${names.account(read.id)} to use ${names.asset(asset)}`)
      out.reasons.push(read.on
        ? reason('stellar_authorization', 'info', `${read.id} gets the right to use ${asset}.`, `As the issuer, this lets ${names.account(read.id)} use ${names.asset(asset)}.`)
        : reason('stellar_authorization_removed', 'warn', `${read.id} loses the right to use ${asset}.`, `As the issuer, this freezes ${names.asset(asset)} in the account ${names.account(read.id)}. Only sign it if you run that asset.`))
      return
    case 'admin':
      out.actions.push(`hands over control of ${where}`)
      out.reasons.push(read.to !== null && read.to === signer
        ? reason('stellar_admin_call', 'warn', `${fn} makes ${read.to} the owner of ${contract}.`, `This makes your own account the owner of ${where}.${hidden}`)
        : reason('ownership_transfer', 'danger', `${fn} gives control of the contract ${contract} to ${read.to ?? 'an owner Custos cannot read'}.`, `This hands ${where} over to ${read.to === null ? 'somebody else' : names.account(read.to)}, who can then use every power you have over it.${hidden} Do not sign it unless you mean to give it away.`))
      return
    case 'upgrade': {
      out.gaps.push({ kind: 'call', subject: contract })
      out.actions.push(`replaces the code of ${where}`)
      const isOwn = contract === signer
      out.reasons.push(reason('contract_upgrade', isOwn ? 'danger' : 'warn', `The transaction replaces the code of the contract ${contract}. Custos does not read the new code.`,
        `This replaces the code of ${isOwn ? 'your own wallet contract' : where}. The new code can do anything with what the contract holds.${hidden} ${isOwn ? 'Do not sign it unless your wallet itself asked for this update.' : 'Only sign it if you started this change yourself.'}`))
      return
    }
    case 'view':
      out.actions.push(`reads ${fn} of ${where}`)
      return
    case 'unknown': {
      out.gaps.push({ kind: 'call', subject: contract })
      out.actions.push(`calls ${fn || 'nothing'} on ${where}`)
      const isOwn = contract === signer
      out.reasons.push(read.isOdd
        ? reason('stellar_unknown_call', 'warn', `${fn} on ${contract} has arguments Custos cannot read.`, `This looks like the standard method ${fn}, but its arguments are not written like one, so Custos does not know what it does.`)
        : reason('stellar_unknown_call', 'warn', `The transaction calls ${fn} on ${contract} with ${plural(args.length, 'argument')}${isInner ? ', by an authorization inside the transaction' : ''}. Custos does not know this method.`,
            isOwn ? `This calls ${fn} on your own wallet contract, which can change who controls it. Only sign it if you know what it does.`
              : `Custos does not know what ${fn} makes ${where} do. That is normal for apps, but only sign it if you trust the app that asked.${hidden}`))
    }
  }
}

/** Without a known balance, an allowance for this many whole tokens is taken for all of it. */
const HUGE_ALLOWANCE = 10n ** 9n

/** How much of a balance the allowances of a request cover: `all` for nearly everything, `unknown` when it could not be read. */
function coverOf(ctx: Context, owner: string, token: string): 'all' | 'part' | 'unknown' {
  const { facts, names, out } = ctx
  // A later allowance for the same spender replaces the one before. Two for half of the balance each are one for all of it.
  const most = new Map<string, bigint>()
  for (const item of facts.approvals) {
    if (item.owner !== owner || item.token !== token || item.amount === null) continue
    const amount = BigInt(item.amount)
    if (amount > (most.get(item.spender) ?? 0n)) most.set(item.spender, amount)
  }
  const total = [...most.values()].reduce((sum, amount) => sum + amount, 0n)
  // An issuer can make as much of its own asset as it likes, so there is no balance to compare with.
  const isIssuer = issuerOf(token) === owner
  const balance = isIssuer ? undefined : holdsOf(ctx, owner, token)
  if (balance === undefined) {
    if (!isIssuer) out.gaps.push({ kind: 'balance', subject: token })
    if (total > 0n && ctx.skipped.has(sourceOf(owner, token))) ctx.unseen.add(sourceOf(owner, token))
    const decimals = names.decimals(token)
    return decimals !== null && total >= HUGE_ALLOWANCE * 10n ** BigInt(decimals) ? 'all' : 'unknown'
  }
  // Judged against what is left when the call also sends some of it away, as on Sui.
  const sent = mostOf(facts, owner, token)
  return total * 100n >= (balance > sent ? balance - sent : 0n) * DRAIN_PERCENT ? 'all' : 'part'
}

function approvalRules(ctx: Context): void {
  const { facts, names, out, sim } = ctx
  const now = sim?.kind === 'ok' && sim.value.ok ? BigInt(sim.value.ledger) : null
  out.approvals = []
  for (const approval of facts.approvals) {
    const { token, owner, spender, amount, operator } = approval
    const cover = operator || amount === null ? null : coverOf(ctx, owner, token)
    const unlimited = approval.unlimited || cover === 'all'
    out.approvals.push({ ...approval, unlimited })
    const [who, asset] = [names.account(spender), names.asset(token)]
    if (!isContract(spender)) {
      out.reasons.push(reason('approval_to_eoa', 'danger', `${spender} gets the right to move ${token} out of ${owner}, and it is a plain account without a contract.`, `This lets ${who} take ${asset} from you, and that is an ordinary account of a person, not an app. Real apps do not ask for that. Do not sign it.`))
    }
    if (operator) {
      out.actions.push(`lets ${who} move every item you have in ${asset}`)
      out.reasons.push(reason('approval_for_all', 'danger', `${spender} gets the right to move every item of ${token}.`, `This lets ${who} take everything you have in ${asset} at any time. Do not sign it unless you fully trust it.`))
    } else if (amount === null) {
      out.actions.push(`lets ${who} move an item of ${asset}`)
      out.reasons.push(reason('stellar_nft_approval', 'warn', `${spender} gets the right to move an item of ${token}.`, `This lets ${who} take one of your items in ${asset}. Marketplaces work this way, and so do thieves. Make sure you know this account.`))
    } else if (unlimited) {
      out.actions.push(`lets ${who} spend all of your ${asset}`)
      out.reasons.push(reason('unlimited_approval', 'danger', approval.unlimited ? `${spender} gets an unlimited allowance for ${token}.` : `${spender} gets an allowance of ${amount} units of ${token}, enough for all or nearly all that ${owner} holds.`, `This lets ${who} take all of your ${asset} at any time. Do not sign it.`))
    } else {
      const until = facts.calls.flatMap(({ read }) => (read.kind === 'approve' && read.spender === spender && read.from === owner ? [read.until] : [])).at(-1)
      const isFar = until !== undefined && now !== null && until - now > FAR
      out.actions.push(`lets ${who} spend ${names.amount(token, BigInt(amount))}`)
      out.reasons.push(reason('stellar_approval', 'warn', `${spender} gets an allowance of ${amount} units of ${token}${until === undefined ? '' : ` until ledger ${until}`}.`,
        `This lets ${who} take ${names.amount(token, BigInt(amount))} ${isFar ? 'at any time in more than a month from now' : 'at any time until it ends'}. ${isFar ? 'Apps only need a few minutes. ' : ''}Make sure you know this contract.`))
    }
  }
}
