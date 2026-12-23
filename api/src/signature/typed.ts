import { isAddress, MAX_UINT } from '../abi'
import { NEAR_UNLIMITED, PERMIT2_UNLIMITED } from '../calldata'
import { chainProfile, isChainId } from '../chains'
import { APPROVAL_FOR_ALL, PERMIT, PERMIT2, unlimitedApproval } from '../messages'
import { formatNative, shortAddress, tokenMeta } from '../plain'
import { isPermit2, knownSpender, PERMIT2_ADDRESS } from '../spenders'
import type { ChainId, Reason, Severity } from '../types'
import { isRecord, own, type SignatureRequest, type TypedData } from './parse'
import { amountText, clean, lifetime, listText, party, permissionText, tokensText } from './plain'
import type { Analysis, Expiry, Permission, SignatureDetails, SignatureDomain, SignatureKind } from './types'

const ZERO = '0x' + '0'.repeat(40)
const DAY = 86_400n
/** Uniswap signs Permit2 allowances for 30 days. Anything longer is worth a warning. */
export const LONG_EXPIRY = 31n * DAY
/** Permit2 expirations are uint48, so its largest value means no limit. */
const NEVER = (1n << 48n) - 1n
const LAST_ISO = 253_402_300_799n

const PERMIT_DETAILS = 'address token,uint160 amount,uint48 expiration,uint48 nonce'
const TOKEN_PERMISSIONS = 'address token,uint256 amount'

/** The exact field list a contract hashes for each type. A different list is still decoded, but never called complete. */
const FIELD_LISTS: Partial<Record<SignatureKind, string>> = {
  erc2612_permit: 'address owner,address spender,uint256 value,uint256 nonce,uint256 deadline',
  dai_permit: 'address holder,address spender,uint256 nonce,uint256 expiry,bool allowed',
  nft_permit: 'address spender,uint256 tokenId,uint256 nonce,uint256 deadline',
  nft_permit_for_all: 'address operator,bool approved,uint256 nonce,uint256 deadline',
  permit2_single: 'PermitDetails details,address spender,uint256 sigDeadline',
  permit2_batch: 'PermitDetails[] details,address spender,uint256 sigDeadline',
  permit2_transfer: 'TokenPermissions permitted,address spender,uint256 nonce,uint256 deadline',
  permit2_batch_transfer: 'TokenPermissions[] permitted,address spender,uint256 nonce,uint256 deadline',
  erc3009_transfer: 'address from,address to,uint256 value,uint256 validAfter,uint256 validBefore,bytes32 nonce',
}

/** A uint256 from JSON: a decimal or 0x string, or a number. Anything else, a negative number included, is null. */
export function uint(value: unknown): bigint | null {
  if (typeof value === 'number') {
    if (!Number.isInteger(value) || value < 0) return null
    const parsed = BigInt(value)
    // 2^256-1 written as a JSON number rounds up to 2^256.
    return parsed > MAX_UINT ? MAX_UINT : parsed
  }
  if (typeof value !== 'string' || !/^(?:\d{1,78}|0x[0-9a-fA-F]{1,64})$/.test(value)) return null
  const parsed = BigInt(value)
  return parsed > MAX_UINT ? null : parsed
}

function addr(value: unknown): string | null {
  return typeof value === 'string' && isAddress(value) ? value.toLowerCase() : null
}

/** An address a permission can really name. */
function realAddr(value: unknown): string | null {
  const address = addr(value)
  return address === ZERO ? null : address
}

function bytes32(value: unknown): string | null {
  return typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value) ? value : null
}

/** Only a real boolean, or 0 or 1. Wallets sign the text "false" as true, so any text is unreadable. */
function bool(value: unknown): boolean | null {
  if (value === true || value === 1) return true
  if (value === false || value === 0) return false
  return null
}

export function expiry(value: bigint, now: number, zeroIsNever = false): Expiry {
  const never = value >= NEVER || (zeroIsNever && value === 0n)
  return {
    unix: value.toString(),
    iso: never || value > LAST_ISO ? null : new Date(Number(value) * 1000).toISOString(),
    expired: !never && value < BigInt(now),
    never,
  }
}

/** Reads only the fields that `types` declares: a wallet does not sign the others, so they must not be reported. */
function reader(td: TypedData, struct: string, value: unknown): (name: string) => unknown {
  const fields = own(td.types, struct)
  const record = isRecord(value) ? value : {}
  return (name) => (Array.isArray(fields) && fields.some((field) => field.name === name) ? own(record, name) : undefined)
}

function fieldList(td: TypedData, struct: string): string {
  return (own(td.types, struct) as { name: string; type: string }[] | undefined)?.map((field) => `${field.type} ${field.name}`).join(',') ?? ''
}

function declares(td: TypedData, ...names: string[]): boolean {
  const fields = own(td.types, td.primaryType) as { name: string }[]
  return names.every((name) => fields.some((field) => field.name === name))
}

function kindOf(td: TypedData): SignatureKind {
  switch (td.primaryType) {
    case 'Permit':
      if (!declares(td, 'spender')) break
      if (declares(td, 'allowed')) return 'dai_permit'
      if (declares(td, 'tokenId')) return 'nft_permit'
      if (declares(td, 'value') || declares(td, 'amount')) return 'erc2612_permit'
      break
    case 'PermitForAll':
      if (declares(td, 'operator', 'approved')) return 'nft_permit_for_all'
      break
    case 'PermitSingle':
      if (declares(td, 'details', 'spender')) return 'permit2_single'
      break
    case 'PermitBatch':
      if (declares(td, 'details', 'spender')) return 'permit2_batch'
      break
    case 'PermitTransferFrom':
    case 'PermitWitnessTransferFrom':
      if (declares(td, 'permitted', 'spender')) return 'permit2_transfer'
      break
    case 'PermitBatchTransferFrom':
    case 'PermitBatchWitnessTransferFrom':
      if (declares(td, 'permitted', 'spender')) return 'permit2_batch_transfer'
      break
    case 'TransferWithAuthorization':
    case 'ReceiveWithAuthorization':
      if (declares(td, 'from', 'to', 'value')) return 'erc3009_transfer'
      break
    case 'OrderComponents':
      if (declares(td, 'offerer', 'offer', 'consideration')) return 'seaport_order'
      break
  }
  return 'unrecognized_typed_data'
}

/** True when the struct is the one contracts hash. A witness adds exactly one struct after the Permit2 fields. */
function standardShape(td: TypedData, kind: SignatureKind): boolean {
  const expected = FIELD_LISTS[kind]
  if (!expected) return true
  const actual = fieldList(td, td.primaryType)
  if (td.primaryType.includes('Witness')) {
    if (!actual.startsWith(`${expected},`) || actual.slice(expected.length + 1).includes(',')) return false
  } else if (actual !== expected) return false
  if (kind === 'permit2_single' || kind === 'permit2_batch') return fieldList(td, 'PermitDetails') === PERMIT_DETAILS
  if (kind === 'permit2_transfer' || kind === 'permit2_batch_transfer') return fieldList(td, 'TokenPermissions') === TOKEN_PERMISSIONS
  return true
}

function readDomain(td: TypedData): SignatureDomain {
  // When EIP712Domain is declared, only the fields it lists are signed.
  const declared = own(td.types, 'EIP712Domain') as { name: string }[] | undefined
  const read = (name: string) => (declared && !declared.some((field) => field.name === name) ? undefined : own(td.domain, name))
  const label = (value: unknown) => (typeof value === 'string' && value.trim() !== '' ? clean(value) : null)
  return {
    name: label(read('name')),
    version: label(read('version')),
    chainId: uint(read('chainId'))?.toString() ?? null,
    verifyingContract: addr(read('verifyingContract')),
  }
}

/** Decodes one EIP-712 request. Pure: no network. Every path adds at least one warning, so nothing here is ever safe. */
export function analyzeTypedData(request: SignatureRequest, td: TypedData, now: number): Analysis {
  const kind = kindOf(td)
  const domain = readDomain(td)
  const domainChain = domain.chainId === null ? null : Number(domain.chainId)
  const chainId: ChainId = isChainId(domainChain) ? domainChain : request.chainId
  const reasons: Reason[] = []
  const add = (code: string, severity: Severity, message: string, explanation: string) => reasons.push({ code, severity, message, explanation })
  const details: SignatureDetails = {
    method: request.method, kind, recognized: kind !== 'unrecognized_typed_data', primaryType: td.primaryType, domain, permissions: [], deadline: null,
  }
  const out: Analysis = {
    details, action: '', reasons, chainId, owner: request.from, tokens: [], spenders: [], addresses: [], checkCode: false, gap: false,
  }
  const contract = domain.verifyingContract
  const get = reader(td, td.primaryType, td.message)

  if (kind === 'unrecognized_typed_data') unrecognized(td, domain, out, add)
  else if (kind === 'seaport_order') seaportOrder(td, get, out, add)
  else permission(td, kind, get, contract, now, out, add)

  if (domainChain !== null && domainChain !== request.chainId) {
    add('signature_chain_mismatch', 'warn',
      `The typed data is for chain ${domain.chainId}, but this request is for chain ${request.chainId}.`,
      `This signature works on ${isChainId(domainChain) ? chainProfile(domainChain).name : `chain ${domain.chainId}`}, not on ${chainProfile(request.chainId).name} where you are signing. Apps do not normally ask for that.`)
    // Reputation is read on the chain where the signature works. Without coverage there, the lookups say little.
    if (!isChainId(domainChain)) out.gap = true
  } else if (domainChain === null && details.recognized) {
    add('signature_no_chain', 'warn', 'The typed data does not name a chain.',
      'This signature is not tied to one chain, so it may also be usable on other chains.')
  }
  const signer = realAddr(get('owner')) ?? realAddr(get('holder')) ?? (kind === 'erc3009_transfer' ? realAddr(get('from')) : kind === 'seaport_order' ? realAddr(get('offerer')) : null)
  if (details.recognized && signer && request.from && signer !== request.from) {
    add('signer_mismatch', 'warn', `The typed data names ${signer} as the owner, not the signing wallet ${request.from}.`,
      `This request is about the wallet ${shortAddress(signer)}, not the wallet you are signing with.`)
  }
  // Only the first few are looked up, so the ones that matter most come before any address the message lists.
  out.addresses = [...out.spenders, ...(contract && !isPermit2(contract) ? [contract] : []), ...out.addresses]
  return out
}

type Add = (code: string, severity: Severity, message: string, explanation: string) => void
type Get = (name: string) => unknown

function permission(td: TypedData, kind: SignatureKind, get: Get, contract: string | null, now: number, out: Analysis, add: Add): void {
  const { chainId, details, reasons } = out
  const permit2 = kind.startsWith('permit2_')
  const oneTime = kind === 'permit2_transfer' || kind === 'permit2_batch_transfer'
  const missing: string[] = []
  const need = <T>(value: T | null, name: string): T | null => {
    if (value === null && !missing.includes(name)) missing.push(name)
    return value
  }
  const ownerField = kind === 'erc2612_permit' ? 'owner' : kind === 'dai_permit' ? 'holder' : kind === 'erc3009_transfer' ? 'from' : null
  const owner = (ownerField ? need(realAddr(get(ownerField)), 'owner') : null) ?? out.owner
  out.owner = owner
  const spender = need(realAddr(get(kind === 'nft_permit_for_all' ? 'operator' : kind === 'erc3009_transfer' ? 'to' : 'spender')), kind === 'erc3009_transfer' ? 'recipient' : 'spender')
  const rows: { token: string | null; amount: bigint | null; expiration?: bigint | null; tokenId?: bigint | null }[] = []
  let approved = true

  if (permit2) {
    const raw = get(oneTime ? 'permitted' : 'details')
    const batch = kind === 'permit2_batch' || kind === 'permit2_batch_transfer'
    const items = batch ? (Array.isArray(raw) ? raw : []) : [raw]
    if (items.length === 0) need(null, 'token')
    for (const item of items) {
      const row = reader(td, oneTime ? 'TokenPermissions' : 'PermitDetails', item)
      rows.push({
        token: need(realAddr(row('token')), 'token'),
        amount: need(uint(row('amount')), 'amount'),
        ...(oneTime ? {} : { expiration: need(uint(row('expiration')), 'expiration') }),
      })
      if (!oneTime) need(uint(row('nonce')), 'nonce')
    }
  } else {
    const token = need(realAddr(contract), 'token')
    if (kind === 'dai_permit' || kind === 'nft_permit_for_all') {
      const flag = need(bool(get(kind === 'dai_permit' ? 'allowed' : 'approved')), 'approval flag')
      approved = flag !== false
      rows.push({ token, amount: null })
    } else if (kind === 'nft_permit') {
      rows.push({ token, amount: null, tokenId: need(uint(get('tokenId')), 'token ID') })
    } else {
      rows.push({ token, amount: need(uint(get('value') ?? get('amount')), 'amount') })
    }
  }

  if (kind === 'erc3009_transfer') {
    need(uint(get('validAfter')), 'start time')
    need(bytes32(get('nonce')), 'nonce')
  } else if (!permit2 || oneTime) need(uint(get('nonce')), 'nonce')
  const deadlineField = kind === 'dai_permit' ? 'expiry' : kind === 'erc3009_transfer' ? 'validBefore' : kind === 'permit2_single' || kind === 'permit2_batch' ? 'sigDeadline' : 'deadline'
  const deadline = need(uint(get(deadlineField)), 'deadline')
  if (deadline !== null) details.deadline = expiry(deadline, now, kind === 'dai_permit')

  for (const row of rows) {
    if (row.token && kind !== 'nft_permit' && kind !== 'nft_permit_for_all') out.tokens.push(row.token)
    if (!row.token || !spender) continue
    const operator = kind === 'nft_permit_for_all' && approved
    const unlimited = operator || (kind === 'dai_permit' && approved) ||
      (kind !== 'erc3009_transfer' && row.amount !== null && row.amount >= (permit2 ? PERMIT2_UNLIMITED : NEAR_UNLIMITED))
    const meta = tokenMeta(chainId, row.token)
    const name = knownSpender(chainId, spender)
    const item: Permission = {
      token: row.token,
      ...(meta ? { tokenSymbol: meta.symbol } : {}),
      owner,
      spender,
      ...(name ? { spenderName: name } : {}),
      amount: kind === 'dai_permit' && !approved ? '0' : row.amount?.toString() ?? null,
      amountText: null,
      unlimited,
      operator,
      ...(row.tokenId !== undefined && row.tokenId !== null ? { tokenId: row.tokenId.toString() } : {}),
      ...(row.expiration !== undefined && row.expiration !== null ? { expiration: expiry(row.expiration, now) } : {}),
    }
    item.amountText = operator || kind === 'nft_permit' ? null : amountText(chainId, row.token, item.amount === null ? null : BigInt(item.amount), unlimited)
    details.permissions.push(item)
  }
  if (spender) out.spenders.push(spender)
  out.tokens = [...new Set(out.tokens)]
  // Paying a plain wallet is normal. Giving one an allowance is not.
  out.checkCode = kind !== 'erc3009_transfer' && approved

  // The rules of an on-chain approval, permit or Permit2 call (calldata.ts, messages.ts).
  const items = details.permissions
  const who = party(chainId, spender)
  if (permit2) {
    reasons.push({
      code: 'permit2', severity: 'warn', message: PERMIT2,
      ...(oneTime && items.length > 0 ? { explanation: `This is a one-time Permit2 transfer: ${who} can take ${tokensText(chainId, items)} from your wallet without asking you again.` } : {}),
    })
  } else if (kind === 'erc3009_transfer') {
    add('token_authorization', 'warn', 'Transfer authorization: whoever holds this signature can submit the payment.',
      `This is a signed payment${items[0] ? ` of ${items[0].amountText} to ${who}` : ''}. Whoever receives it can submit it, and it cannot be taken back once used.`)
  } else if (kind === 'nft_permit') {
    add('nft_permit', 'warn', 'Permit signature that lets a spender move an NFT.', `This lets ${who} move one of your NFTs${items[0] ? ` (#${items[0].tokenId} of ${shortAddress(items[0].token)})` : ''} without a separate approval transaction.`)
  } else if (kind === 'nft_permit_for_all') {
    if (approved) reasons.push({ code: 'approval_for_all', severity: 'danger', message: APPROVAL_FOR_ALL })
    else add('permit', 'warn', PERMIT, `This removes the control ${who} has over your NFTs in this collection.`)
  } else if (!items.some((item) => item.unlimited)) {
    const zero = items.length > 0 && items.every((item) => item.amount === '0')
    if (zero) add('permit', 'warn', PERMIT, `This signs a permit that removes the permission of ${who} to spend ${tokensText(chainId, items, true)}.`)
    else reasons.push({ code: 'permit', severity: 'warn', message: PERMIT })
  }
  if (kind !== 'nft_permit_for_all' && items.some((item) => item.unlimited)) {
    const reason = unlimitedApproval(chainId, spender)
    reasons.push(oneTime ? { ...reason, explanation: `The amount has no real limit, so ${who} can take your whole balance of ${tokensText(chainId, items.filter((item) => item.unlimited), true)}.` } : reason)
  }

  if (missing.length > 0) {
    out.gap = true
    add('signature_malformed', 'danger', `This spending permission has a missing or unreadable ${missing.join(', ')}.`,
      `Custos could not read the ${missing.join(', ')} in this spending permission. A normal app does not send one like that, so do not sign it.`)
  }
  if (!standardShape(td, kind)) {
    out.gap = true
    add('signature_nonstandard', 'warn', `${td.primaryType} does not have the standard fields.`,
      'This request looks like a known token permission, but its fields are not the standard ones, so Custos may have missed part of what it does.')
  }
  if (oneTime && td.primaryType.includes('Witness')) {
    out.gap = true
    add('permit2_witness', 'warn', 'The Permit2 transfer carries extra signed terms (a witness) that Custos does not decode.',
      'This signature also agrees to extra terms, such as what you get in return for the tokens. Custos does not read those terms, so check them in the app.')
  }
  if (permit2 && !isPermit2(contract)) {
    if (!contract) out.gap = true
    add('permit2_contract_mismatch', 'warn', `The verifying contract is not the canonical Permit2 (${PERMIT2_ADDRESS}).`,
      `This is a Permit2 style permission for ${contract ? `the contract ${shortAddress(contract)}` : 'an unnamed contract'}, not for the official Uniswap Permit2 contract.`)
  }
  if (approved) {
    const ends = items.flatMap((item) => (item.expiration ? [item.expiration] : [])).sort((a, b) => (BigInt(a.unix) < BigInt(b.unix) ? 1 : -1))[0]
    lifetimeReasons('signature', details.deadline, now, add)
    if (ends) lifetimeReasons('allowance', ends, now, add)
  } else if (details.deadline?.expired) lifetimeReasons('signature', details.deadline, now, add)
  out.action = missing.length > 0 && items.length === 0
    ? 'This signature is a token permission that Custos could not fully read'
    : permissionText(chainId, kind, items, approved)
}

function lifetimeReasons(what: 'signature' | 'allowance', end: Expiry | null, now: number, add: Add): void {
  if (!end) return
  if (end.never) {
    add('no_expiry', 'warn', `The ${what} never expires.`, `This ${what} has no end date, so it can be used at any time in the future.`)
  } else if (BigInt(end.unix) > BigInt(now) + LONG_EXPIRY) {
    const time = lifetime(BigInt(end.unix) - BigInt(now))
    add('long_expiry', 'warn', `The ${what} stays valid for ${time}.`, `This ${what} can be used for ${time}. Apps normally ask for minutes, or up to 30 days.`)
  } else if (end.expired && what === 'signature') {
    // Information only. It never lowers a verdict: the clock that counts is the chain's.
    add('signature_expired', 'info', 'The deadline of this signature has already passed.', 'The deadline has already passed, so a contract that enforces it will refuse this signature.')
  }
}

const ORDER = /order|listing|offer|bid|auction/i
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/

function unrecognized(td: TypedData, domain: SignatureDomain, out: Analysis, add: Add): void {
  out.gap = true
  const label = `"${td.primaryType}"${domain.name ? ` for "${domain.name}"` : ''}`
  if (ORDER.test(td.primaryType)) {
    add('marketplace_order', 'warn', 'This looks like a marketplace or trading order, which can move your tokens or NFTs.',
      'This looks like a marketplace or trading order. Once signed, someone else can use it to move your tokens or NFTs without asking you again.')
  }
  add('signature_unrecognized', 'warn', `Unrecognized typed data ${label}. Custos could not decode what this signature authorizes.`,
    `Custos could not decode what this signature authorizes. It is typed data named ${label}. Only sign it if you know exactly what it does.`)
  out.action = `This signs typed data named ${label} that Custos cannot decode`
  const seen = new Set<string>()
  const walk = (value: unknown): void => {
    if (typeof value === 'string' && HEX_ADDRESS.test(value)) seen.add(value.toLowerCase())
    else if (Array.isArray(value)) value.forEach(walk)
    else if (isRecord(value)) Object.values(value).forEach(walk)
  }
  walk(td.message)
  seen.delete(ZERO)
  if (out.owner) seen.delete(out.owner)
  // A flagged address anywhere in the data is a danger, even when the rest cannot be read.
  out.addresses.push(...seen)
}

function seaportOrder(td: TypedData, get: Get, out: Analysis, add: Add): void {
  const { chainId } = out
  const offerer = realAddr(get('offerer'))
  out.owner = offerer ?? out.owner
  const itemType = (list: string) => ((own(td.types, td.primaryType) as { name: string; type: string }[]).find((field) => field.name === list)?.type ?? '').replace(/\[\d*\]$/, '')
  let unreadable = offerer === null
  const read = (list: 'offer' | 'consideration') => {
    const raw = get(list)
    if (!Array.isArray(raw)) {
      unreadable = true
      return []
    }
    return raw.map((entry) => {
      const item = reader(td, itemType(list), entry)
      const type = uint(item('itemType'))
      const token = addr(item('token'))
      const start = uint(item('startAmount'))
      const end = uint(item('endAmount'))
      const recipient = addr(item('recipient'))
      if (type === null || type > 5n || token === null || start === null || end === null || (list === 'consideration' && recipient === null)) unreadable = true
      const most = start !== null && end !== null ? (start > end ? start : end) : null
      const least = start !== null && end !== null ? (start < end ? start : end) : null
      const amount = list === 'offer' ? most : least
      let text = 'an unreadable item'
      if (type === 0n && amount !== null) text = formatNative(chainId, amount) ?? text
      else if (type === 1n && token) text = amountText(chainId, token, amount, amount !== null && amount >= NEAR_UNLIMITED) ?? text
      else if (type !== null && type > 1n && token) text = `${type > 3n ? 'an NFT' : `NFT #${uint(item('identifierOrCriteria')) ?? '?'}`} of ${shortAddress(token)}`
      return { text, recipient, amount, erc20: type === 1n ? token : null }
    })
  }
  const offer = read('offer')
  const back = read('consideration').filter((item) => item.recipient === offerer)
  const order = { gives: offer.map((item) => item.text), receives: back.filter((item) => item.amount !== 0n).map((item) => item.text) }
  out.details.order = order
  // The token you are paid in can be a fake one.
  out.tokens = [...new Set([...back, ...offer].flatMap((item) => (item.erc20 && item.erc20 !== ZERO ? [item.erc20] : [])))]
  const zone = realAddr(get('zone'))
  if (zone) out.addresses.push(zone)
  const gives = listText(order.gives)
  const receives = listText(order.receives)
  add('marketplace_order', 'warn', 'Marketplace order: once signed, anyone who meets its terms can take the offered items.',
    `This is a marketplace order. Anyone who meets its terms can take ${gives || 'what it offers'} from your wallet, and you receive ${receives || 'nothing'}.`)
  if (order.gives.length > 0 && order.receives.length === 0) {
    add('order_pays_nothing', 'danger', 'The order gives away items and pays the signer nothing.',
      `This order gives away ${gives} and pays you nothing, which is how marketplace phishing works.`)
  }
  if (unreadable) {
    out.gap = true
    add('signature_malformed', 'danger', 'This marketplace order has missing or unreadable items.',
      'Custos could not read every item in this marketplace order. A normal marketplace does not send one like that, so do not sign it.')
  }
  out.action = `This signs a marketplace order that gives ${gives || 'nothing'} and pays you ${receives || 'nothing'}`
}
