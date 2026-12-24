import { cacheGet, cachePut } from '../cache'
import { fetchGoPlus, providerDetail } from '../goplus'
import { GOPLUS_ADDRESS_CLEAN_TTL, GOPLUS_EMPTY_TTL, GOPLUS_RECORD_TTL } from '../reputation'
import type { AppEnv, Reason } from '../types'
import { shortTron } from './plain'
import { tronToken } from './tokens'

/**
 * GoPlus on Tron. Both endpoints list the chain id "tron" (docs read 24 Dec 2026):
 *  - Token security: GET /api/v1/token_security/tron?contract_addresses=<T...>, the endpoint of the EVM chains. The result is
 *    keyed by contract address. https://docs.gopluslabs.io/reference/tokensecurityusingget_1
 *  - Address security: GET /api/v1/address_security/<T...>?chain_id=tron, one flat record.
 *    https://docs.gopluslabs.io/reference/addresscontractusingget_1
 * Auth, cooldown and the KV cache are the ones the other chains use. Honeypot.is and ScamSniffer do not cover Tron.
 */
const TOKEN_URL = 'https://api.gopluslabs.io/api/v1/token_security/tron'
const ADDRESS_URL = 'https://api.gopluslabs.io/api/v1/address_security'
const ADDRESS_FLAGS = [
  'honeypot_related_address', 'phishing_activities', 'cybercrime', 'money_laundering',
  'stealing_attack', 'blackmail_activities', 'financial_crime', 'sanctioned',
] as const
/** A Worker has six connections. */
const LANES = 6

export type GoPlusRecord = Record<string, unknown>
type Explained = Reason & { explanation: string }

export interface TronRead {
  /** What GoPlus returned, also when it is not complete: a flag in it still counts. */
  records: Map<string, GoPlusRecord>
  /** Tokens or addresses with an answer that is complete enough to be called checked. */
  checked: Set<string>
  /** The call failed. A gap, like everything that is not in `checked`. */
  failed: Set<string>
  detail: string | null
}

function object(value: unknown): GoPlusRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as GoPlusRecord) : null
}

/**
 * The EVM rule: both honeypot answers must be there. GoPlus leaves them out for a closed-source token or one that is not on a
 * DEX. USDT, USDC and WTRX are named by Custos itself, so for them any real record will do.
 */
export function tokenRecordComplete(token: string, record: GoPlusRecord): boolean {
  if (tronToken(token)) return record.is_open_source === '0' || record.is_open_source === '1'
  return (record.is_honeypot === '0' || record.is_honeypot === '1') && typeof record.cannot_sell_all === 'string' && record.cannot_sell_all !== ''
}

const addressAnswered = (record: GoPlusRecord) => ADDRESS_FLAGS.some((flag) => Object.prototype.hasOwnProperty.call(record, flag))
const addressFlagged = (record: GoPlusRecord) => ADDRESS_FLAGS.some((flag) => record[flag] === '1' || record[flag] === 1)

/** Base58 is case sensitive. GoPlus lowercases the keys of EVM results, so a key that differs in case only is accepted too. */
function byAddress(result: GoPlusRecord | null, token: string): GoPlusRecord | null {
  if (!result) return null
  const key = token in result ? token : Object.keys(result).find((name) => name.toLowerCase() === token.toLowerCase())
  return key === undefined ? null : object(result[key])
}

/** One call per subject: the docs do not say how several are answered. */
async function load(env: AppEnv, subjects: string[], kind: 'token' | 'addr', signal?: AbortSignal): Promise<TronRead> {
  const read: TronRead = { records: new Map(), checked: new Set(), failed: new Set(), detail: null }
  const isComplete = (subject: string, record: GoPlusRecord) => (kind === 'token' ? tokenRecordComplete(subject, record) : addressAnswered(record))
  const keep = (subject: string, record: GoPlusRecord) => {
    read.records.set(subject, record)
    if (isComplete(subject, record)) read.checked.add(subject)
  }
  const queue = [...subjects]
  const lane = async () => {
    for (let subject = queue.shift(); subject !== undefined; subject = queue.shift()) {
      const key = `goplus:tron:${kind}:${subject}`
      const stored = object(safeParse(await cacheGet(env.CACHE, key)))
      if (stored) {
        keep(subject, stored)
        continue
      }
      try {
        const url = kind === 'token' ? `${TOKEN_URL}?contract_addresses=${subject}` : `${ADDRESS_URL}/${subject}?chain_id=tron`
        const result = object((await fetchGoPlus(env, url, signal)).result)
        const full = (kind === 'token' ? byAddress(result, subject) : result) ?? {}
        // Holder lists are long and not used.
        const { holders: _holders, lp_holders: _lpHolders, dex: _dex, ...record } = full
        const ttl = !isComplete(subject, record) ? GOPLUS_EMPTY_TTL : kind === 'token' || addressFlagged(record) ? GOPLUS_RECORD_TTL : GOPLUS_ADDRESS_CLEAN_TTL
        await cachePut(env.CACHE, key, JSON.stringify(record), ttl)
        keep(subject, record)
      } catch (err) {
        read.detail ??= providerDetail(err, 'GoPlus')
        read.failed.add(subject)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(LANES, subjects.length) }, lane))
  return read
}

export const loadTronTokens = (env: AppEnv, tokens: string[], signal?: AbortSignal) => load(env, tokens, 'token', signal)
export const loadTronAddresses = (env: AppEnv, addresses: string[], signal?: AbortSignal) => load(env, addresses, 'addr', signal)

function safeParse(text: string | null): unknown {
  try {
    return text === null ? null : JSON.parse(text)
  } catch {
    return null
  }
}

export function tronAddressReasons(read: TronRead): Explained[] {
  return [...read.records].filter(([, record]) => addressFlagged(record)).map(([address]) => ({
    code: 'address_malicious',
    severity: 'danger',
    message: `Address ${address} is flagged by address security.`,
    explanation: `GoPlus flags ${shortTron(address)} as linked to scams or theft. Do not send it anything or give it any rights.`,
  }))
}

/** Letters, digits and a few separators only: the symbol comes from the token itself. */
export function recordSymbol(record: GoPlusRecord | undefined): string | null {
  const symbol = record?.token_symbol
  return typeof symbol === 'string' ? symbol.replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 12) || null : null
}

const DANGER_TAX = 0.5
const HIGH_TAX = 0.1

/** Findings for one token. Issuer powers are normal for the tokens Custos names and the ones GoPlus lists as trusted. */
export function tronTokenReasons(token: string, record: GoPlusRecord): Explained[] {
  const symbol = tronToken(token)?.symbol ?? recordSymbol(record)
  const name = symbol ? `${symbol} (${shortTron(token)})` : `The token ${shortTron(token)}`
  const reasons: Explained[] = []
  const on = (field: string) => record[field] === '1' || record[field] === 1
  const add = (code: string, severity: Reason['severity'], message: string, explanation: string) =>
    reasons.push({ code, severity, message: `Token ${token}: ${message}`, explanation })

  if (on('is_honeypot')) add('honeypot', 'danger', 'it looks like a honeypot.', `${name} looks like a honeypot: you could buy it but not sell it.`)
  if (on('cannot_sell_all')) add('cannot_sell', 'danger', 'it may not be fully sellable.', `${name} may stop you from selling all of it.`)
  if (on('is_airdrop_scam')) add('airdrop_scam', 'danger', 'it is a known airdrop scam.', `${name} is a known airdrop scam. Do not trade it or approve anything for it.`)
  const fake = object(record.fake_token)
  if (fake && (fake.value === 1 || fake.value === '1')) add('fake_token', 'danger', 'it imitates another token.', `${name} pretends to be a well-known token, but is another contract.`)
  const tax = Math.max(...['sell_tax', 'transfer_tax'].map((field) => (typeof record[field] === 'string' && record[field] !== '' ? Number(record[field]) : 0)).filter(Number.isFinite), 0)
  if (tax >= HIGH_TAX) {
    const percent = Math.round(tax * 100)
    add('high_tax', tax >= DANGER_TAX ? 'danger' : 'warn', `it takes a tax of ${percent}%.`, `${name} takes ${percent}% when you sell or move it.`)
  }
  if (tronToken(token) || on('trust_list')) return reasons
  if (on('owner_change_balance')) add('token_balance_mutable', 'danger', 'its owner can change holder balances.', `The owner of ${name} can change or take any holder's balance.`)
  if (on('hidden_owner')) add('token_hidden_owner', 'warn', 'it has a hidden owner.', `${name} has a hidden owner, who may still control it.`)
  if (on('can_take_back_ownership')) add('token_owner_return', 'warn', 'ownership can be taken back.', `Someone who gave up control of ${name} can take it back.`)
  if (record.is_open_source === '0') add('token_closed_source', 'warn', 'its source code is not published.', `The code of ${name} is not published, so nobody can read what it does.`)
  if (on('is_mintable')) add('token_mintable', 'warn', 'new supply can still be minted.', `More of ${name} can be created at any time, which would dilute your share.`)
  if (on('transfer_pausable')) add('token_pausable', 'warn', 'transfers can be paused.', `The owner of ${name} can pause transfers, which would lock your tokens.`)
  if (on('is_blacklisted')) add('token_blacklist', 'warn', 'its owner can bar addresses from using it.', `The owner of ${name} can bar any address from moving it, which would lock your tokens.`)
  if (on('is_proxy')) add('token_upgradeable', 'warn', 'its code can be replaced.', `The code behind ${name} can be replaced by whoever controls it.`)
  return reasons
}
