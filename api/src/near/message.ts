import type { Role } from '../lookalike'
import { formatUnits } from '../plain'
import { ASSETS, HIDDEN, secretFinding } from '../signature/message'
import type { Approval } from '../types'
import { isAccountId } from './account'
import { claimRules, intentsKeyRules, reason, type AnalyzeInput, type Analysis } from './analyze'
import type { NearMessage } from './parse'
import { clean } from './plain'
import { INTENTS, nearToken } from './tokens'
import { publicKey } from './tx'

/**
 * NEP-413 messages. The tag in front of one keeps it from being a transaction, so a plain text only proves who signed it.
 * NEAR Intents is the exception: a message for intents.near that lists intents moves the tokens an account keeps there.
 * The kinds of intents are those of near/intents (contracts/defuse/core, read 25 Dec 2026).
 */

type Json = Record<string, unknown>
const isRecord = (value: unknown): value is Json => !!value && typeof value === 'object' && !Array.isArray(value)
const DAY_MS = 86_400_000
const MAX_INTENTS = 100

export interface MessageAnalysis {
  analysis: Analysis
  parties: Map<string, Role>
  approvals: Approval[]
}

/** The intents in a message, or null when it holds none. */
export function intentsOf(message: string): { intents: unknown[]; body: Json } | null {
  if (!message.trimStart().startsWith('{')) return null
  try {
    const body: unknown = JSON.parse(message)
    return isRecord(body) && Array.isArray(body.intents) ? { intents: body.intents, body } : null
  } catch {
    return null
  }
}

type MessageInput = Pick<AnalyzeInput, 'names' | 'keys' | 'signer' | 'isClaimed'>

export function analyzeMessage(message: NearMessage, input: MessageInput, unknownFields: string[], now: number): MessageAnalysis {
  const out: MessageAnalysis = {
    analysis: { reasons: [], assetChanges: [], gaps: [], actions: [], success: true, failure: null }, parties: new Map(), approvals: [],
  }
  const { reasons, gaps, actions } = out.analysis
  if (unknownFields.length > 0) {
    gaps.push({ kind: 'request' })
    reasons.push(reason('near_unknown_field', 'warn', `The request has fields Custos does not know: ${unknownFields.slice(0, 5).join(', ')}.`, 'This request has fields Custos does not know. A wallet could read something in them that is not described here.'))
  }
  claimRules(input, out.analysis)
  callbackRules(message, out.analysis)
  const found = intentsOf(message.message)
  if (found) {
    intentRules(found, message.recipient, input, now, out)
    return out
  }
  const recipient = clean(message.recipient, 60)
  if (message.recipient === INTENTS) {
    // Everything intents.near takes is an order, so this must never read like a login.
    gaps.push({ kind: 'request' })
    actions.push(`signs an order for ${INTENTS} that Custos cannot read`)
    reasons.push(reason('near_unknown_intent', 'warn', `The message is for ${INTENTS}, but Custos cannot read an intent in it.`, `Messages for ${INTENTS} move the tokens you keep there. Custos cannot read this one, so only sign it if you know exactly what it does.`))
    return out
  }
  actions.push(`signs a text for ${recipient}`)
  const text = message.message.trim()
  if (/^(?:0x)?[0-9a-f]{64}$/i.test(text)) {
    reasons.push(reason('blind_hash', 'danger', 'The message is a bare hash with no readable text. What it authorizes cannot be seen.',
      'This is blind signing: it asks you to sign a bare hash with no readable text. It could stand for an order or a permission, and there is no way to see that. Drainers use this trick.'))
  } else {
    reasons.push(reason('text_message', 'warn', `Plain text message for ${recipient}. It is not a transaction, but Custos cannot tell what the app will do with it.`,
      `This proves to ${recipient} that the account is yours, which usually just logs you in. An app can also take a signed text as an order, so read it. Only sign it if you are on that app right now and started this yourself.`))
  }
  const secret = secretFinding(message.message)
  if (secret) reasons.push(secret)
  if (HIDDEN.test(message.message) || HIDDEN.test(message.recipient)) {
    reasons.push(reason('hidden_characters', 'warn', 'The message holds hidden characters, so it may read differently than it looks.', 'This message has hidden characters in it, which can make it look different from what you really sign.'))
  }
  if (ASSETS.test(message.message)) {
    reasons.push(reason('mentions_assets', 'warn', 'The message mentions moving, approving or claiming assets.', 'This message talks about moving, approving or claiming assets. A normal login does not.'))
  }
  return out
}

/** A web wallet hands the signature to this address. */
function callbackRules({ callbackUrl, recipient }: NearMessage, out: Analysis): void {
  if (callbackUrl === null || callbackUrl === '') return
  let url: URL | null = null
  try {
    // An example in the standard has no scheme.
    url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(callbackUrl) ? callbackUrl : `https://${callbackUrl}`)
  } catch {
    // Judged below.
  }
  const isLocal = url?.hostname === 'localhost' || url?.hostname === '127.0.0.1'
  if (!url || (url.protocol !== 'https:' && !isLocal)) {
    out.reasons.push(reason('near_callback', 'warn', 'The signature would go to an address that is not a secure web page.', 'After signing, the wallet sends your signature to an address that is not a secure web page. Others could read it on the way.'))
    return
  }
  // A recipient can also be an account, and then nothing can be compared.
  const app = /^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:]|$)/i.exec(recipient)?.[1]?.toLowerCase()
  if (!app || /\.(?:near|tg)$/.test(app)) return
  const host = url.hostname.toLowerCase()
  if (host !== app && !host.endsWith(`.${app}`) && !app.endsWith(`.${host}`)) {
    out.reasons.push(reason('near_callback', 'warn', `The message is for ${clean(app, 80)}, but the signature would go to ${clean(host, 80)}.`,
      `This message is meant for ${clean(app, 80)}, but the wallet would send your signature to ${clean(host, 80)}. Whoever runs that page could log in as you. Do not sign it unless both belong together.`))
  }
}

/** nep141:wrap.near, nep171:nft.near:12, nep245:contract.near:id */
function tokenOf(id: string): { contract: string | null; label: (amount: bigint) => string } {
  const [standard, contract = ''] = id.split(':')
  const known = standard === 'nep141' ? nearToken(contract) : undefined
  return { contract: isAccountId(contract) ? contract : null, label: (amount) => (known ? `${formatUnits(amount, known.decimals)} ${known.symbol}` : `${amount} raw units of ${clean(id, 80)}`) }
}

const whole = (value: unknown): bigint | null => (typeof value === 'string' && /^-?\d{1,39}$/.test(value) ? BigInt(value) : null)
/** Token ids with their amounts, or null when one cannot be read. */
function amounts(value: unknown): [string, bigint][] | null {
  if (!isRecord(value)) return null
  const items = Object.entries(value).map(([id, raw]): [string, bigint | null] => [id, whole(raw)])
  return items.length > 0 && items.every((item): item is [string, bigint] => item[1] !== null) ? items : null
}

function intentRules({ intents, body }: { intents: unknown[]; body: Json }, recipient: string, input: MessageInput, now: number, out: MessageAnalysis): void {
  const { analysis, parties } = out
  const { reasons, gaps, actions } = analysis
  const { names } = input
  const owner = typeof body.signer_id === 'string' && isAccountId(body.signer_id) ? body.signer_id : input.signer
  gaps.push({ kind: 'simulation' })
  if (input.signer === null) gaps.push({ kind: 'signer' })
  else if (owner !== input.signer) {
    reasons.push(reason('near_other_signer', 'warn', `The intents are for ${owner}, and not for ${input.signer}, which signs the message.`, `These intents act for another account, ${names.account(owner!)}. Your signature only counts there if you control that account too.`))
  }
  reasons.push(reason('near_intents', 'info', `The message holds ${intents.length} intent${intents.length === 1 ? '' : 's'} for ${clean(recipient, 80)}. Whoever has the signature can run them.`,
    `This is not a login. It is an order for NEAR Intents, and whoever gets your signature can carry it out until it expires. It can only touch what you keep on NEAR Intents.`))
  if (recipient !== INTENTS) {
    reasons.push(reason('near_intents_recipient', 'warn', `The intents are addressed to ${clean(recipient, 80)}, and not to ${INTENTS}.`, `This order is not addressed to ${INTENTS}, the contract Custos knows. Only sign it if you know the contract ${clean(recipient, 60)}.`))
    if (isAccountId(recipient)) parties.set(recipient, 'contract')
  }
  const until = typeof body.deadline === 'string' ? Date.parse(body.deadline) : NaN
  if (!(until - now <= DAY_MS)) {
    reasons.push(reason('near_long_validity', 'warn', Number.isNaN(until) ? 'The intents have no deadline Custos can read.' : 'The intents stay valid for more than a day.', 'Once signed, this order can be carried out for more than a day, or with no end Custos can see. A normal one is valid for a few minutes.'))
  }
  if (intents.length === 0) actions.push('signs an empty order')
  if (intents.length > MAX_INTENTS) gaps.push({ kind: 'request' })
  for (const raw of intents.slice(0, MAX_INTENTS)) intentRule(isRecord(raw) ? raw : {}, owner, input, out)
}

function intentRule(intent: Json, owner: string | null, { names, keys, signer, isClaimed }: MessageInput, out: MessageAnalysis): void {
  const { analysis, parties, approvals } = out
  const { reasons, gaps, actions, assetChanges } = analysis
  const kind = typeof intent.intent === 'string' ? intent.intent : ''
  const unreadable = () => {
    gaps.push({ kind: 'request' })
    actions.push('has an intent that Custos cannot read')
    reasons.push(reason('near_unknown_intent', 'warn', `The message has an intent Custos cannot read: ${clean(kind, 40) || 'without a name'}.`, 'Custos does not know what one of the orders in this message does. Only sign it if you know exactly what it is.'))
  }
  const useToken = (contract: string | null) => {
    if (contract === null || !nearToken(contract)) gaps.push({ kind: 'token', ...(contract ? { subject: contract } : {}) })
  }
  const send = (to: unknown, items: [string, bigint][], how: string) => {
    if (!isAccountId(to) || items.some(([, amount]) => amount < 0n)) return unreadable()
    if (to !== owner && !parties.has(to)) parties.set(to, 'recipient')
    for (const [id, amount] of items) {
      const token = tokenOf(id)
      useToken(token.contract)
      if (to !== owner) assetChanges.push({ asset: clean(id, 200), from: owner ?? '', to, amount: amount.toString() })
      actions.push(`${how} ${token.label(amount)} to ${names.account(to)}`)
    }
    if (to !== owner) {
      reasons.push(reason('near_intents_transfer', 'warn', `The message sends ${items.length === 1 ? 'a token' : `${items.length} tokens`} from the balance on NEAR Intents to ${to}.`,
        `By signing this you send ${items.slice(0, 3).map(([id, amount]) => tokenOf(id).label(amount)).join(', ')}${items.length > 3 ? ' and more' : ''} to ${names.account(to)}. A login never does that. It cannot be undone, so compare every character of the account ID.`))
    }
    if (typeof intent.msg === 'string' || isRecord(intent.notification)) gaps.push({ kind: 'call', subject: to })
  }
  switch (kind) {
    case 'transfer': {
      const items = amounts(intent.tokens)
      return items ? send(intent.receiver_id, items, 'sends') : unreadable()
    }
    case 'ft_withdraw': {
      const amount = whole(intent.amount)
      return amount === null || !isAccountId(intent.token) ? unreadable() : send(intent.receiver_id, [[`nep141:${intent.token}`, amount]], 'withdraws')
    }
    case 'nft_withdraw':
      return typeof intent.token_id !== 'string' || !isAccountId(intent.token) ? unreadable() : send(intent.receiver_id, [[`nep171:${intent.token}:${intent.token_id}`, 1n]], 'withdraws')
    case 'mt_withdraw': {
      const [ids, values] = [intent.token_ids, intent.amounts]
      if (!Array.isArray(ids) || !Array.isArray(values) || ids.length !== values.length || !isAccountId(intent.token)) return unreadable()
      const items = amounts(Object.fromEntries(ids.map((id, i) => [`nep245:${String(intent.token)}:${String(id)}`, values[i] as unknown])))
      return items ? send(intent.receiver_id, items, 'withdraws') : unreadable()
    }
    case 'native_withdraw': {
      const amount = whole(intent.amount)
      return amount === null ? unreadable() : send(intent.receiver_id, [['nep141:wrap.near', amount]], 'withdraws')
    }
    case 'token_diff': {
      const items = amounts(intent.diff)
      if (!items) return unreadable()
      for (const [id] of items) useToken(tokenOf(id).contract)
      const side = (list: [string, bigint][]) => list.slice(0, 3).map(([id, amount]) => tokenOf(id).label(amount < 0n ? -amount : amount)).join(', ')
      const [gives, gets] = [items.filter(([, amount]) => amount < 0n), items.filter(([, amount]) => amount > 0n)]
      for (const [id, amount] of items) assetChanges.push({ asset: clean(id, 200), from: amount < 0n ? owner ?? '' : '', to: amount < 0n ? '' : owner ?? '', amount: (amount < 0n ? -amount : amount).toString() })
      actions.push(`trades ${side(gives) || 'nothing'} for ${side(gets) || 'nothing'}`)
      reasons.push(gets.length === 0
        ? reason('near_intents_transfer', 'danger', 'The message gives tokens away from the balance on NEAR Intents and gets nothing for them.', `By signing this you give away ${side(gives)} and get nothing back. Do not sign it.`)
        : reason('near_intents_trade', 'warn', 'The message trades tokens from the balance on NEAR Intents.', `By signing this you give ${side(gives) || 'nothing'} and get ${side(gets)}. Check that both amounts are what the app showed you.`))
      return
    }
    case 'add_public_key':
    case 'remove_public_key': {
      if (typeof intent.public_key !== 'string') return unreadable()
      const key = publicKey(intent.public_key) ?? intent.public_key.slice(0, 200)
      if (kind === 'remove_public_key') {
        actions.push('removes a key from NEAR Intents')
        reasons.push(reason('near_intents_key', 'warn', 'The message removes a key from the account on NEAR Intents.', 'This takes away the right of a key to use your balance on NEAR Intents. If it is your only one there, you could lose access from your wallet.'))
        return
      }
      approvals.push({ token: INTENTS, owner: owner ?? '', spender: key, amount: null, operator: true, unlimited: true })
      intentsKeyRules({ names, keys, isClaimed }, { signer: owner === signer ? signer : null }, key, analysis)
      return
    }
    case 'set_auth_by_predecessor_id':
      actions.push(intent.enabled === false ? 'stops the account from using NEAR Intents directly' : 'lets the account use NEAR Intents directly')
      reasons.push(intent.enabled === false
        ? reason('near_intents_lockout', 'danger', 'The message stops the account from using its balance on NEAR Intents directly. Only keys registered there can use it afterwards.', 'After this your account can no longer reach its own balance on NEAR Intents by itself. Only registered keys can, and somebody may have added one. Do not sign it.')
        : reason('near_intents_access', 'info', 'The message lets the account use its balance on NEAR Intents directly.', 'This lets your account use its own balance on NEAR Intents.'))
      return
    case 'auth_call':
      if (!isAccountId(intent.contract_id)) return unreadable()
      parties.set(intent.contract_id, 'contract')
      gaps.push({ kind: 'call', subject: intent.contract_id })
      actions.push(`calls the contract ${names.account(intent.contract_id)} in your name`)
      reasons.push(reason('near_unknown_call', 'warn', `The message calls ${intent.contract_id} in the name of the account.`, `This makes the contract ${names.account(intent.contract_id)} act with your permission. Custos does not know what it does, so only sign it if you trust it.`))
      return
    case 'storage_deposit':
      if (!isAccountId(intent.contract_id)) return unreadable()
      parties.set(intent.contract_id, 'contract')
      actions.push(`pays for storage on ${names.account(intent.contract_id)}`)
      return
    default:
      unreadable()
  }
}

