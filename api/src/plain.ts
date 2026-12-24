import { addressAt, isAddress, isUnlimitedAmount, selectorOf, wordAt } from './abi'
import { decodeCalldata } from './calldata'
import {
  ARB_DAI, ARB_USDC, ARB_USDCE, ARB_USDT, ARB_WETH, CHAINS, ETH_DAI, ETH_USDC, ETH_USDT, ETH_WETH,
  ARC_CIRBTC, ARC_EURC, ARC_USDC, ARC_WETH, ELYSIUM_USDC, ELYSIUM_WHYPE, ROBINHOOD_USDG, ROBINHOOD_WETH, HYPEREVM_WHYPE, HYPEREVM_USDC, AVAX_WAVAX, AVAX_USDC, AVAX_USDT, OP_WETH, OP_USDC, OP_USDT, WORLD_WETH, WORLD_USDC, POLYGON_DAI, POLYGON_USDC, POLYGON_USDCE, POLYGON_USDT, POLYGON_WETH, POLYGON_WPOL,
} from './chains'
import { isPermit2, knownSpender } from './spenders'
import type { TokenReport } from './token'
import type { Approval, AssetChange, ChainId, CheckResponse, Reason, Tx, Verdict } from './types'

/**
 * Plain-English, one-line explanations for check results. Built only from templates over what the
 * decoder, simulation and rules already found: no LLM and no network. The verdict, score and reasons are
 * inputs; nothing here can change them. Every output is a single line of plain text (callers escape it).
 */

const ZERO = '0x' + '0'.repeat(40)
const ADDRESS_RE = /0x[0-9a-fA-F]{40}/g
const MAX_DECIMALS_SHOWN = 6
const NATIVE_DECIMALS = 18
const INCREASE_ALLOWANCE = '39509351'
const DAI_PERMIT = '8fcbaf0c'

interface TokenMeta {
  symbol: string
  decimals: number
}

/** Display-only metadata for well-known tokens. Unknown tokens fall back to raw units. */
const DECIMALS: Record<ChainId, Record<string, number>> = {
  56: {
    '0x55d398326f99059ff775485246999027b3197955': 18, // USDT
    '0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d': 18, // USDC
  },
  97: {},
  8453: {
    '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913': 6, // USDC
    '0xfde4c96c8593536e31f229ea8f37b2ada2699bb2': 6, // USDT
  },
  1: {
    [ETH_USDT]: 6,
    [ETH_USDC]: 6,
    [ETH_DAI]: 18,
    [ETH_WETH]: 18,
  },
  42161: {
    [ARB_USDT]: 6,
    [ARB_USDC]: 6,
    [ARB_USDCE]: 6,
    [ARB_DAI]: 18,
    [ARB_WETH]: 18,
  },
  137: {
    [POLYGON_USDT]: 6,
    [POLYGON_USDC]: 6,
    [POLYGON_USDCE]: 6,
    [POLYGON_DAI]: 18,
    [POLYGON_WETH]: 18,
    [POLYGON_WPOL]: 18,
  },
  5042: {
    [ARC_USDC]: 6, // ERC-20 interface of native USDC; native balances use 18
    [ARC_EURC]: 6,
    [ARC_CIRBTC]: 8,
    [ARC_WETH]: 18,
  },
  99901: {
    [ELYSIUM_WHYPE]: 18,
    [ELYSIUM_USDC]: 6,
  },
  4663: {
    [ROBINHOOD_WETH]: 18,
    [ROBINHOOD_USDG]: 6,
  },
  999: {
    [HYPEREVM_WHYPE]: 18,
    [HYPEREVM_USDC]: 6,
  },
  43114: {
    [AVAX_WAVAX]: 18,
    [AVAX_USDC]: 6,
    [AVAX_USDT]: 6,
  },
  10: {
    [OP_WETH]: 18,
    [OP_USDC]: 6,
    [OP_USDT]: 6,
  },
  480: {
    [WORLD_WETH]: 18,
    [WORLD_USDC]: 6,
  },
  3338: {},
}
const EXTRA_TOKENS: Record<ChainId, Record<string, TokenMeta>> = {
  56: { '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': { symbol: 'WBNB', decimals: 18 } },
  97: {},
  8453: { '0x4200000000000000000000000000000000000006': { symbol: 'WETH', decimals: 18 } },
  1: {},
  42161: {},
  137: {},
  5042: {},
  99901: {},
  4663: {},
  999: {},
  43114: {},
  10: {},
  480: {},
  3338: {},
}

export function tokenMeta(chainId: ChainId, address: string): TokenMeta | null {
  const wanted = address.toLowerCase()
  const extra = EXTRA_TOKENS[chainId]?.[wanted]
  if (extra) return extra
  const known = CHAINS[chainId]?.knownTokens.find((token) => token.address === wanted)
  const decimals = DECIMALS[chainId]?.[wanted]
  return known && decimals !== undefined ? { symbol: known.symbol, decimals } : null
}

/** 0x1234…abcd. Anything that is not an address comes back trimmed and unchanged. */
export function shortAddress(address: string | null | undefined): string {
  if (typeof address !== 'string') return 'an unknown address'
  const value = address.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(value)) return value || 'an unknown address'
  const lower = value.toLowerCase()
  return `${lower.slice(0, 6)}…${lower.slice(-4)}`
}

/** 1,234.5 from a raw integer amount. At most 6 decimals, truncated. A dust amount is "<0.000001". */
export function formatUnits(raw: bigint, decimals: number): string {
  const negative = raw < 0n
  const value = negative ? -raw : raw
  const base = 10n ** BigInt(decimals)
  const whole = value / base
  const fraction = value % base
  const shown = decimals > 0 ? fraction.toString().padStart(decimals, '0').slice(0, MAX_DECIMALS_SHOWN).replace(/0+$/, '') : ''
  if (whole === 0n && fraction > 0n && shown === '') return `<0.${'0'.repeat(MAX_DECIMALS_SHOWN - 1)}1`
  const grouped = whole.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ',')
  return `${negative ? '-' : ''}${grouped}${shown ? `.${shown}` : ''}`
}

function toBig(raw: string | bigint | null | undefined): bigint | null {
  if (typeof raw === 'bigint') return raw
  if (typeof raw !== 'string' || !/^(?:\d+|0x[0-9a-fA-F]+)$/.test(raw)) return null
  try {
    return BigInt(raw)
  } catch {
    return null
  }
}

/** "USDT" for a known token, otherwise "the token 0x1234…abcd". */
export function tokenName(chainId: ChainId, address: string | null | undefined): string {
  if (typeof address !== 'string' || !isAddress(address.toLowerCase())) return 'the token'
  return tokenMeta(chainId, address)?.symbol ?? `the token ${shortAddress(address)}`
}

/** "your USDT" or "your 0x1234…abcd tokens". */
function yourTokens(chainId: ChainId, token: string | null | undefined): string {
  const meta = typeof token === 'string' ? tokenMeta(chainId, token) : null
  if (meta) return `your ${meta.symbol}`
  return typeof token === 'string' && isAddress(token.toLowerCase()) ? `your ${shortAddress(token)} tokens` : 'your tokens'
}

/** "all your USDT" or "all your 0x1234…abcd tokens". */
function allOf(chainId: ChainId, token: string | null | undefined): string {
  return `all ${yourTokens(chainId, token)}`
}

/** "0.5 USDT", "unlimited USDT", or "1000 raw units of the token 0x1234…abcd". Null when the amount is unknown. */
export function formatTokenAmount(chainId: ChainId, token: string, raw: string | bigint | null | undefined, unlimited = false): string | null {
  const amount = toBig(raw)
  const meta = tokenMeta(chainId, token)
  if (unlimited || (amount !== null && isUnlimitedAmount(amount))) return meta ? `an unlimited amount of ${meta.symbol}` : `an unlimited amount of ${tokenName(chainId, token)}`
  if (amount === null) return null
  if (meta) return `${formatUnits(amount, meta.decimals)} ${meta.symbol}`
  return `${amount.toString()} raw units of ${tokenName(chainId, token)}`
}

export function formatNative(chainId: ChainId, raw: string | bigint | null | undefined): string | null {
  const amount = toBig(raw)
  if (amount === null) return null
  return `${formatUnits(amount, NATIVE_DECIMALS)} ${CHAINS[chainId]?.native.symbol ?? 'native coin'}`
}

/** A simulated asset is a token address or the native coin's name. */
function formatAsset(chainId: ChainId, change: AssetChange): string | null {
  if (isAddress(change.asset.toLowerCase())) return formatTokenAmount(chainId, change.asset.toLowerCase(), change.amount)
  const amount = toBig(change.amount)
  if (amount === null) return null
  const symbol = CHAINS[chainId]?.native.symbol ?? change.asset
  return `${formatUnits(amount, NATIVE_DECIMALS)} ${symbol}`
}

/* ---- context ---- */

export interface PlainContext {
  chainId: ChainId
  from: string
  to: string
  value: bigint
  data: string
  approvals: Approval[]
  /** Simulated movements that leave the sender. */
  outflows: AssetChange[]
  /** Address to a short "why it is flagged" phrase, from danger reasons on the same check. */
  flags: Map<string, string>
}

export function checkContext(tx: Tx, result: Pick<CheckResponse, 'reasons' | 'simulation'>): PlainContext {
  const from = tx.from.toLowerCase()
  let decodedApprovals: Approval[] = []
  try {
    decodedApprovals = decodeCalldata(tx).approvals
  } catch {
    // Display only. A decode problem leaves the generic wording.
  }
  const approvals: Approval[] = []
  // Simulated approvals by other contracts (a router approving a pool) are not the user's and are skipped.
  const simulated = (result.simulation?.approvals ?? []).filter((approval) => approval && typeof approval.owner === 'string' && approval.owner.toLowerCase() === from)
  for (const approval of [...decodedApprovals, ...simulated]) {
    if (!approval || typeof approval.spender !== 'string' || typeof approval.token !== 'string' || approval.spender.toLowerCase() === ZERO) continue
    const exists = approvals.some((item) =>
      item.token === approval.token.toLowerCase() && item.spender === approval.spender.toLowerCase() && item.operator === approval.operator && item.unlimited === approval.unlimited)
    if (!exists) approvals.push({ ...approval, token: approval.token.toLowerCase(), spender: approval.spender.toLowerCase() })
  }
  const outflows = (result.simulation?.assetChanges ?? []).filter((change) =>
    change && typeof change.from === 'string' && change.from.toLowerCase() === from && typeof change.to === 'string' && change.to.toLowerCase() !== from)
  return {
    chainId: tx.chainId,
    from,
    to: tx.to.toLowerCase(),
    value: tx.value,
    data: tx.data,
    approvals,
    outflows,
    flags: flagsFrom(result.reasons),
  }
}

const FLAG_RANK = ['reported as a drainer', 'blocked by your policy', 'on a scam blacklist', 'flagged as malicious', 'reported by Custos users']

function flagsFrom(reasons: Reason[]): Map<string, string> {
  const flags = new Map<string, string>()
  const mark = (address: string, label: string) => {
    const key = address.toLowerCase()
    const current = flags.get(key)
    if (!current || FLAG_RANK.indexOf(label) < FLAG_RANK.indexOf(current)) flags.set(key, label)
  }
  for (const reason of reasons) {
    const addresses = addressesIn(reason.message)
    if (reason.code === 'scam_blacklist') addresses.forEach((a) => mark(a, 'on a scam blacklist'))
    else if (reason.code === 'address_malicious') addresses.forEach((a) => mark(a, 'flagged as malicious'))
    else if (reason.code === 'POLICY_BLOCKLISTED') addresses.forEach((a) => mark(a, 'blocked by your policy'))
    else if (reason.code === 'registry_reports') {
      const drainer = /\bdrainer [1-9]/.test(reason.message)
      addresses.forEach((a) => mark(a, drainer ? 'reported as a drainer' : 'reported by Custos users'))
    }
  }
  return flags
}

function addressesIn(text: string): string[] {
  return [...new Set((text.match(ADDRESS_RE) ?? []).map((a) => a.toLowerCase()))]
}

function firstAddress(text: string): string | null {
  return addressesIn(text)[0] ?? null
}

/** "0x1234…abcd" or "PancakeSwap V2 Router (0x10ed…024e)", plus ", an address reported as a drainer" when flagged. */
function party(ctx: PlainContext, address: string | null | undefined, withFlag = true): string {
  if (typeof address !== 'string' || !isAddress(address.toLowerCase())) return 'another address'
  const name = knownSpender(ctx.chainId, address)
  const label = name ? `${name} (${shortAddress(address)})` : shortAddress(address)
  const flag = withFlag ? ctx.flags.get(address.toLowerCase()) : undefined
  return flag ? `${label}, an address ${flag}` : label
}

function cap(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1)
}

function oneLine(text: string, max = 120): string {
  const flat = text.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

function plural(count: number | string, word: string): string {
  return `${count} ${word}${String(count) === '1' ? '' : 's'}`
}

function listAddresses(addresses: string[]): string {
  const shown = addresses.slice(0, 3).map(shortAddress)
  const more = addresses.length - shown.length
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(shown.length === 2 ? ' and ' : ', ')
}

/* ---- per-reason ---- */

type ApprovalKind = 'unlimited' | 'unlimitedKnown' | 'limited' | 'operator'

function approvalPool(ctx: PlainContext, kind: ApprovalKind): Approval[] {
  const fungible = ctx.approvals.filter((a) => !a.operator)
  if (kind === 'operator') return ctx.approvals.filter((a) => a.operator)
  if (kind === 'limited') return fungible.filter((a) => !a.unlimited)
  const unlimited = fungible.filter((a) => a.unlimited)
  const known = unlimited.filter((a) => knownSpender(ctx.chainId, a.spender) !== null)
  const unknown = unlimited.filter((a) => knownSpender(ctx.chainId, a.spender) === null)
  const preferred = kind === 'unlimitedKnown' ? known : unknown
  return preferred.length > 0 ? preferred : unlimited
}

/**
 * `reassure` is false for `unlimited_approval` (danger): even when the address is a known router (say, its
 * calldata word had dirty high bits), the text must not play down a danger verdict.
 */
function unlimitedSentence(ctx: PlainContext, approval: Approval | undefined, reassure = true): string {
  if (!approval) return 'This gives another address unlimited access to one of your tokens.'
  const base = `This gives ${party(ctx, approval.spender)} unlimited access to ${allOf(ctx.chainId, approval.token)}`
  if (reassure && isPermit2(approval.spender)) return `${base}; any Permit2 signature you sign later can move it.`
  if (reassure && knownSpender(ctx.chainId, approval.spender)) return `${base}. It is a well-known router, but approving only what you need is safer.`
  return `${base}, now and in the future.`
}

/** True when this approval is the one decoded from the transaction's own selector call. */
function decodedFrom(ctx: PlainContext, approval: Approval, selector: string, spenderIndex: number): boolean {
  return selectorOf(ctx.data) === selector && approval.token === ctx.to && approval.spender === addressAt(ctx.data, spenderIndex)
}

/** increaseAllowance(spender, n) adds n on top of whatever allowance already exists. */
function isIncrease(ctx: PlainContext, approval: Approval): boolean {
  return decodedFrom(ctx, approval, INCREASE_ALLOWANCE, 0) && approval.amount === wordAt(ctx.data, 1)?.toString()
}

/** A DAI-style permit(holder, spender, nonce, expiry, allowed, …) with allowed = false sets the allowance to zero. */
function isDaiRevoke(ctx: PlainContext, approval: Approval): boolean {
  return decodedFrom(ctx, approval, DAI_PERMIT, 1) && wordAt(ctx.data, 4) === 0n
}

/** "spend up to 100 USDT", "spend an extra 100 USDT on top of any existing allowance", or "spend your USDT". */
function spendPhrase(ctx: PlainContext, approval: Approval): string {
  const amount = formatTokenAmount(ctx.chainId, approval.token, approval.amount, approval.unlimited)
  if (isIncrease(ctx, approval)) {
    return amount ? `spend an extra ${amount.replace(/^an /, '')} on top of any existing allowance` : `spend more of ${yourTokens(ctx.chainId, approval.token)} on top of any existing allowance`
  }
  return amount ? `spend up to ${amount}` : `spend ${yourTokens(ctx.chainId, approval.token)}`
}

function limitedSentence(ctx: PlainContext, approval: Approval | undefined, permit: boolean): string {
  if (!approval) return permit ? 'This signs a permit that lets another address spend your tokens without a separate approval transaction.' : 'This lets another address spend some of your tokens.'
  if (permit && isDaiRevoke(ctx, approval)) {
    return `This signs a permit that removes the permission of ${party(ctx, approval.spender)} to spend ${yourTokens(ctx.chainId, approval.token)}.`
  }
  const lead = permit ? 'This signs a permit that lets' : 'This lets'
  const tail = permit ? ' without a separate approval transaction.' : ' from your wallet.'
  return `${lead} ${party(ctx, approval.spender)} ${spendPhrase(ctx, approval)}${tail}`
}

function sends(ctx: PlainContext, recipient: string): string | null {
  const amounts = ctx.outflows
    .filter((change) => change.to.toLowerCase() === recipient)
    .map((change) => formatAsset(ctx.chainId, change))
    .filter((text): text is string => text !== null)
  if (amounts.length === 0 && recipient === ctx.to && ctx.value > 0n) amounts.push(formatNative(ctx.chainId, ctx.value)!)
  if (amounts.length === 0) return null
  const shown = amounts.slice(0, 3)
  const more = amounts.length - shown.length
  return shown.join(' and ') + (more > 0 ? ` and ${more} more` : '')
}

function tokenFromMessage(message: string, fallback?: string): string | null {
  const prefixed = /^Token (0x[0-9a-fA-F]{40})/.exec(message)
  return (prefixed?.[1] ?? fallback ?? firstAddress(message))?.toLowerCase() ?? null
}

function numberIn(text: string, pattern: RegExp): string | null {
  return pattern.exec(text)?.[1] ?? null
}

function weiPair(message: string): [string | null, string | null] {
  const values = [...message.matchAll(/(\d+) wei/g)].map((m) => m[1]!)
  return [values[0] ?? null, values[1] ?? null]
}

interface ReasonOptions {
  /** The token a GET /token report is about. */
  token?: string
}

/** One plain-English sentence for one reason. Unknown codes fall back to the rule's own message. */
export function explainReason(reason: Reason, ctx: PlainContext, counters = new Map<string, number>(), options: ReasonOptions = {}): string {
  const nth = (key: string) => {
    const index = counters.get(key) ?? 0
    counters.set(key, index + 1)
    return index
  }
  const pick = (kind: ApprovalKind): Approval | undefined => {
    const pool = approvalPool(ctx, kind)
    return pool[nth(`approval:${kind}`)] ?? pool[0]
  }
  const message = typeof reason.message === 'string' ? reason.message : ''
  const subject = (fallback?: string) => tokenName(ctx.chainId, tokenFromMessage(message, fallback ?? options.token))
  const pct = () => numberIn(message, /(\d+(?:\.\d+)?)%/)

  switch (reason.code) {
    case 'unlimited_approval':
      return unlimitedSentence(ctx, pick('unlimited'), false)
    case 'unlimited_approval_known':
      return unlimitedSentence(ctx, pick('unlimitedKnown'))
    case 'approval':
      return limitedSentence(ctx, pick('limited'), false)
    case 'permit':
      return limitedSentence(ctx, pick('limited'), true)
    case 'permit2': {
      const approval = ctx.approvals.find((a) => !a.operator)
      return approval
        ? `This goes through Permit2, which can let ${party(ctx, approval.spender)} pull ${yourTokens(ctx.chainId, approval.token)} from your wallet.`
        : 'This goes through Permit2, which can let another address pull tokens from your wallet.'
    }
    case 'approval_for_all': {
      const approval = pick('operator')
      return approval
        ? `This gives ${party(ctx, approval.spender)} control of every NFT you own in the collection ${shortAddress(approval.token)}.`
        : 'This gives another address control of every NFT you own in a collection.'
    }
    case 'transfer_from': {
      if (selectorOf(ctx.data) === '23b872dd') {
        const owner = addressAt(ctx.data, 0)
        const recipient = addressAt(ctx.data, 1)
        // ERC-721 shares this selector, and then the third word is a token ID. Only a known ERC-20 gets an amount.
        const amount = tokenMeta(ctx.chainId, ctx.to) ? formatTokenAmount(ctx.chainId, ctx.to, wordAt(ctx.data, 2)) : null
        if (owner && recipient) {
          const what = amount ?? 'tokens (or an NFT)'
          // Moving your own assets needs no allowance; someone else's needs one they gave earlier.
          if (owner === ctx.from) return `This moves ${what} from your wallet to ${party(ctx, recipient)}.`
          return `This moves ${what} from ${shortAddress(owner)} to ${party(ctx, recipient)} using an approval that wallet gave earlier.`
        }
      }
      return 'This uses transferFrom to move tokens that someone has already approved.'
    }
    case 'value_to_eoa': {
      const recipient = firstAddress(message)
      if (!recipient) return 'This sends funds to a personal wallet.'
      const what = sends(ctx, recipient)
      return `This sends ${what ?? 'funds'} to the wallet ${party(ctx, recipient)}.`
    }
    case 'value_to_unverified': {
      const recipient = firstAddress(message)
      if (!recipient) return 'This sends funds to a contract that Custos has not verified.'
      const what = sends(ctx, recipient)
      return `This sends ${what ?? 'funds'} to the contract ${party(ctx, recipient)}, which Custos has not verified.`
    }
    case 'eoa_delegated':
      return `${cap(shortAddress(firstAddress(message)))} is a wallet that has handed control to smart-contract code, so it can act like a contract.`
    case 'approval_to_eoa':
      return `The address getting access, ${party(ctx, firstAddress(message))}, is a plain wallet rather than an app contract, a common pattern in drainer scams.`
    case 'trace_unavailable':
      return 'Custos could not simulate this transaction, so it cannot show exactly which tokens would move.'
    case 'value_unsimulated': {
      const amount = ctx.value > 0n ? formatNative(ctx.chainId, ctx.value) : null
      return `Custos could not trace where the ${amount ?? 'native coins'} sent with this transaction would end up.`
    }
    case 'unknown_calldata':
      if (ctx.to === ctx.from) return 'This sends your own address a call Custos does not recognize. A smart account runs a batch of actions that way, so it may do more than Custos can see.'
      return `Custos does not recognize this call to ${party(ctx, ctx.to)}, so it cannot tell what it will do.`
    case 'reverted':
      // The contract writes its own revert text, and an agent reads this one. It stays in simulation.revertReason.
      return 'This transaction would fail if you sent it, and you could still pay gas.'
    case 'nested_revert':
      return 'Part of this transaction fails internally, but the transaction as a whole still goes through.'
    case 'provider_failed': {
      const name = numberIn(message, /^(.+?) did not answer/)
      return name
        ? `The ${oneLine(name, 40)} safety source did not respond, so Custos relied on the others.`
        : 'A safety data source did not respond, so Custos relied on the others.'
    }
    case 'unsupported_on_testnet':
      return 'Token safety databases do not cover this testnet, so those checks were skipped.'
    case 'token_data_unavailable':
      return CHAINS[ctx.chainId]?.tokenReputation
        ? `Spender safety databases do not cover ${CHAINS[ctx.chainId]?.name ?? 'this chain'} yet. Token risk was checked, but spender and contract risk could not be, so a result that depends on them is incomplete.`
        : `Token safety databases do not cover ${CHAINS[ctx.chainId]?.name ?? 'this chain'} yet, so token and spender risk could not be checked and the result is incomplete.`
    case 'registry_unsupported':
      return `The Custos community report registry is on BNB Chain, so it is not used for ${CHAINS[ctx.chainId]?.name ?? 'this chain'}.`
    case 'registry_unconfigured':
      return 'The Custos community report registry is not set up on this chain yet.'
    case 'registry_reports': {
      const match = /has (\d+) report\(s\) on (0x[0-9a-fA-F]{40}): (.*)\.$/.exec(message)
      if (!match) return 'Custos users have filed reports against an address in this transaction.'
      const details = match[3] && match[3] !== 'unspecified' ? ` (${oneLine(match[3], 80)})` : ''
      return `Custos users have filed ${plural(match[1]!, 'report')} against ${shortAddress(match[2])}${details}.`
    }
    case 'honeypot':
      return `${cap(subject())} looks like a honeypot: you may be able to buy it but not sell it.`
    case 'cannot_sell':
      return `${cap(subject())} may not let you sell all of it.`
    case 'high_tax': {
      const tax = pct()
      return tax ? `${cap(subject())} takes a ${tax}% tax when you sell it.` : `${cap(subject())} takes a high tax when you sell it.`
    }
    case 'unknown_token':
      return `GoPlus has no record of ${subject()}, so it may be new or obscure.`
    case 'address_malicious':
      return `${cap(shortAddress(firstAddress(message)))} is flagged as malicious by GoPlus address security.`
    case 'scam_blacklist':
      return `${cap(shortAddress(firstAddress(message)))} is on the ScamSniffer blacklist of known scam and drainer addresses.`

    // Token scan rules (GET /token, and token reports inside POST /check).
    case 'NOT_A_CONTRACT':
      return `${cap(shortAddress(options.token ?? tokenFromMessage(message)))} has no contract code on this chain, so it is not a real token.`
    case 'TOKEN_HONEYPOT':
      return `${cap(subject())} looks like a honeypot: you may not be able to sell it.`
    case 'TOKEN_REGISTRY_REPORTED': {
      const count = numberIn(message, /has (\d+) /)
      const honeypot = /honeypot report/.test(message) ? ' as a honeypot' : ''
      return count
        ? `Custos users have reported ${subject()}${honeypot} ${plural(count, 'time')}.`
        : `Custos users have reported ${subject()}.`
    }
    case 'TOKEN_HIGH_SELL_TAX': {
      const tax = pct()
      return `Selling ${subject()} costs a ${tax ? `${tax}%` : 'high'} tax.`
    }
    case 'TOKEN_HIGH_BUY_TAX': {
      const tax = pct()
      return `Buying ${subject()} costs a ${tax ? `${tax}%` : 'high'} tax.`
    }
    case 'TOKEN_OWNER_CHANGE_BALANCE':
      return `The owner of ${subject()} can change anyone's balance, including yours.`
    case 'TOKEN_TAKE_BACK_OWNERSHIP':
      return `The owner of ${subject()} can take back control even after giving it up.`
    case 'TOKEN_HIDDEN_OWNER':
      return `${cap(subject())} has a hidden owner with special control over it.`
    case 'TOKEN_MINTABLE':
      return `The owner of ${subject()} can create new tokens, which can dilute what you hold.`
    case 'TOKEN_PAUSABLE':
      return `Transfers of ${subject()} can be paused, which could freeze your tokens.`
    case 'TOKEN_BLACKLIST':
      return `${cap(subject())} can block specific wallets from trading it.`
    case 'TOKEN_FEE_SETTER':
      return `The owner of ${subject()} can change its fees or trading limits at any time.`
    case 'TOKEN_UPGRADEABLE':
      return `The code of ${subject()} can be replaced by its admin, so its rules can change.`
    case 'TOKEN_OWNER_NOT_RENOUNCED':
      return `${cap(subject())} still has an owner who controls the contract.`
    case 'TOKEN_LOW_LIQUIDITY': {
      const usd = numberIn(message, /\$(\d+)/)
      return `${cap(subject())} has ${usd ? `only about $${formatUnits(BigInt(usd), 0)} of liquidity` : 'very little liquidity'}, so selling may move the price a lot.`
    }
    case 'TOKEN_LP_UNLOCKED': {
      const locked = pct()
      return `Only ${locked ? `${locked}%` : 'part'} of the liquidity for ${subject()} is locked, so the rest can be pulled at any time.`
    }
    case 'TOKEN_HOLDER_CONCENTRATION': {
      const top = pct()
      return `The top 10 holders own ${top ? `${top}%` : 'most'} of ${subject()}, so a few wallets could crash the price.`
    }
    case 'TOKEN_DATA_PARTIAL': {
      const detail = numberIn(message, /Scan is incomplete: (.*?)\.?$/)
      return `Some data about ${subject()} could not be loaded${detail ? ` (${oneLine(detail, 80)})` : ''}, so this scan is incomplete.`
    }

    // Owner spending policy.
    case 'POLICY_UNAVAILABLE':
      return /daily/i.test(message)
        ? 'Your daily spending total could not be read, so your daily cap was not enforced on this check.'
        : 'Your spending policy could not be read, so its limits were not enforced on this check.'
    case 'POLICY_BLOCKLISTED': {
      const addresses = addressesIn(message)
      return addresses.length ? `Your policy blocks ${listAddresses(addresses)}, which this transaction touches.` : 'Your policy blocks an address this transaction touches.'
    }
    case 'POLICY_NOT_ALLOWLISTED': {
      const addresses = addressesIn(message)
      if (addresses.length === 0) return 'This transaction touches an address that is not on your policy allowlist.'
      return `${cap(listAddresses(addresses))} ${addresses.length === 1 ? 'is' : 'are'} not on your policy allowlist.`
    }
    case 'POLICY_UNVERIFIED_CALLDATA':
      if (/blocklist/.test(message)) return 'Your policy blocks some addresses, but Custos cannot read every spender and token in this call to check them.'
      return 'Your policy only allows listed addresses, but Custos cannot decode this call to see where it goes.'
    case 'POLICY_MAX_VALUE': {
      const [value, limit] = weiPair(message)
      const sent = formatNative(ctx.chainId, value)
      const max = formatNative(ctx.chainId, limit)
      return sent && max ? `This sends ${sent}, above your per-transaction limit of ${max}.` : 'This sends more than your per-transaction limit.'
    }
    case 'POLICY_UNLIMITED_APPROVAL':
      if (/could not be read/.test(message)) return 'Your policy does not allow unlimited approvals, and not every approval in this transaction could be read.'
      return 'Your policy does not allow unlimited approvals, and this transaction grants one.'
    case 'POLICY_DAILY_CAP': {
      const [total, limit] = weiPair(message)
      const spent = formatNative(ctx.chainId, total)
      const max = formatNative(ctx.chainId, limit)
      return spent && max
        ? `This would bring your spending in the last 24 hours to ${spent}, above your daily cap of ${max}.`
        : 'This would go over your daily spending cap.'
    }
    default:
      if (reason.explanation) return oneLine(reason.explanation, 300)
      return oneLine(message || 'Custos found a signal on this transaction.', 240)
  }
}

/* ---- summary ---- */

const APPROVAL_CODES = new Set(['unlimited_approval', 'unlimited_approval_known', 'approval', 'permit', 'permit2', 'approval_for_all', 'approval_to_eoa', 'POLICY_UNLIMITED_APPROVAL'])
const SEND_CODES = new Set(['value_to_eoa', 'value_to_unverified', 'transfer_from'])
const FLAG_CODES = new Set(['scam_blacklist', 'address_malicious', 'registry_reports', 'POLICY_BLOCKLISTED'])

interface Action {
  text: string
  kind: 'approval' | 'send' | 'call'
  parties: string[]
}

function action(ctx: PlainContext): Action {
  const operator = ctx.approvals.find((a) => a.operator)
  if (operator) {
    return { kind: 'approval', parties: [operator.spender], text: `This gives ${party(ctx, operator.spender)} control of every NFT you own in the collection ${shortAddress(operator.token)}` }
  }
  const unlimited = ctx.approvals.find((a) => !a.operator && a.unlimited)
  if (unlimited) {
    return { kind: 'approval', parties: [unlimited.spender], text: `This gives ${party(ctx, unlimited.spender)} unlimited access to ${allOf(ctx.chainId, unlimited.token)}` }
  }
  const limited = ctx.approvals.find((a) => !a.operator)
  if (limited) {
    if (isDaiRevoke(ctx, limited)) {
      return { kind: 'approval', parties: [limited.spender], text: `This removes the permission of ${party(ctx, limited.spender)} to spend ${yourTokens(ctx.chainId, limited.token)}` }
    }
    return { kind: 'approval', parties: [limited.spender], text: `This lets ${party(ctx, limited.spender)} ${spendPhrase(ctx, limited)}` }
  }
  const recipients = [...new Set(ctx.outflows.map((change) => change.to.toLowerCase()))].filter((address) => isAddress(address))
  if (recipients.length > 0) {
    const first = recipients[0]!
    const what = sends(ctx, first) ?? 'funds'
    const others = recipients.length - 1
    const more = others > 0 ? ` and moves assets to ${others} other address${others === 1 ? '' : 'es'}` : ''
    // Only the first recipient is named (and flagged) in the text, so only it counts as covered.
    return { kind: 'send', parties: [first], text: `This sends ${what} to ${party(ctx, first)}${more}` }
  }
  const selector = selectorOf(ctx.data)
  if (selector === 'a9059cbb') {
    const recipient = addressAt(ctx.data, 0)
    const amount = formatTokenAmount(ctx.chainId, ctx.to, wordAt(ctx.data, 1))
    if (recipient) return { kind: 'send', parties: [recipient], text: `This sends ${amount ?? tokenName(ctx.chainId, ctx.to)} to ${party(ctx, recipient)}` }
  }
  if (ctx.value > 0n) {
    return { kind: 'send', parties: [ctx.to], text: `This sends ${formatNative(ctx.chainId, ctx.value)} to ${party(ctx, ctx.to)}` }
  }
  if (selector.length === 0) return { kind: 'call', parties: [ctx.to], text: `This sends an empty transaction to ${party(ctx, ctx.to)}` }
  return { kind: 'call', parties: [ctx.to], text: `This calls ${party(ctx, ctx.to)}` }
}

function covered(reason: Reason, act: Action, ctx: PlainContext): boolean {
  if (act.kind === 'approval' && APPROVAL_CODES.has(reason.code) && reason.code !== 'approval_to_eoa') return true
  if (act.kind === 'send' && SEND_CODES.has(reason.code)) return true
  if (FLAG_CODES.has(reason.code)) {
    const named = addressesIn(reason.message)
    return named.length > 0 && named.every((address) => act.parties.includes(address) && ctx.flags.has(address))
  }
  return false
}

/** One line for the whole check: what the transaction does, then what Custos thinks of it. */
export function summarizeCheck(verdict: Verdict | string, complete: boolean, reasons: (Reason & { explanation?: string })[], ctx: PlainContext): string {
  const act = action(ctx)
  const severity = verdict === 'danger' ? 'danger' : verdict === 'warn' ? 'warn' : null
  const parts = [`${act.text}.`]
  if (severity) {
    const ranked = reasons.filter((reason) => reason.severity === severity).concat(reasons.filter((reason) => reason.severity !== severity && reason.severity !== 'info'))
    const extra = ranked.filter((reason) => !covered(reason, act, ctx))
    const top = extra[0]
    const lead = severity === 'danger' ? 'Custos returns a danger verdict.' : 'Check it carefully before signing.'
    const more = extra.length > 1 ? ` (${plural(extra.length - 1, 'more finding')})` : ''
    parts.push(top ? `${lead} ${(top.explanation ?? top.message).replace(/\.$/, '')}${more}.` : lead)
  } else {
    parts.push('No risk signals were found.')
  }
  if (!complete) parts.push('Some safety checks did not finish, so this result is incomplete.')
  return oneLine(parts.join(' '), 600)
}

/** A result with `summary` added and every reason carrying an `explanation`. */
export type WithPlain<T extends { reasons: Reason[] }> = Omit<T, 'reasons'> & {
  reasons: (T['reasons'][number] & { explanation: string })[]
  summary: string
}

function fallbackReasons<R extends Reason>(reasons: R[]): (R & { explanation: string })[] {
  return reasons.map((reason) => ({ ...reason, explanation: oneLine(typeof reason.message === 'string' && reason.message ? reason.message : 'Custos found a signal.', 240) }))
}

/** Adds `summary` and a per-reason `explanation`. Nothing else in the result changes. */
export function withPlainEnglish<T extends CheckResponse>(tx: Tx, result: T): WithPlain<T> {
  try {
    const ctx = checkContext(tx, result)
    const counters = new Map<string, number>()
    const reasons = result.reasons.map((reason) => ({ ...reason, explanation: explainReason(reason, ctx, counters) }))
    return { ...result, reasons, summary: summarizeCheck(result.verdict, result.complete, reasons, ctx) }
  } catch {
    // Display text must never fail a check.
    return { ...result, reasons: fallbackReasons(result.reasons), summary: `Verdict: ${result.verdict}.` }
  }
}

/** The same for a GET /token report. */
export function withTokenPlainEnglish<T extends Pick<TokenReport, 'chainId' | 'address' | 'verdict' | 'reasons'>>(report: T): WithPlain<T> {
  try {
    const ctx: PlainContext = {
      chainId: report.chainId, from: ZERO, to: report.address.toLowerCase(), value: 0n, data: '0x',
      approvals: [], outflows: [], flags: new Map(),
    }
    const options = { token: report.address.toLowerCase() }
    const reasons = report.reasons.map((reason) => ({ ...reason, explanation: explainReason(reason, ctx, new Map(), options) }))
    const name = tokenName(report.chainId, report.address)
    const severity = report.verdict === 'danger' ? 'danger' : report.verdict === 'warn' ? 'warn' : null
    let summary: string
    if (!severity) {
      summary = `No risk signals were found for ${name}.`
    } else {
      const ranked = reasons.filter((r) => r.severity === severity).concat(reasons.filter((r) => r.severity !== severity && r.severity !== 'info'))
      const top = ranked[0]
      const lead = severity === 'danger' ? `Avoid ${name}.` : `Be careful with ${name}.`
      const more = ranked.length > 1 ? ` (${plural(ranked.length - 1, 'more finding')})` : ''
      summary = top ? `${lead} ${top.explanation.replace(/\.$/, '')}${more}.` : lead
    }
    return { ...report, reasons, summary: oneLine(cap(summary), 600) }
  } catch {
    return { ...report, reasons: fallbackReasons(report.reasons), summary: `Token verdict: ${report.verdict}.` }
  }
}
