import { cacheGet, cachePut } from '../cache'
import { fetchGoPlus, providerDetail } from '../goplus'
import { providerReason } from '../messages'
import { GOPLUS_ADDRESS_CLEAN_TTL, GOPLUS_EMPTY_TTL, GOPLUS_RECORD_TTL } from '../reputation'
import type { AppEnv, ProviderState, Reason } from '../types'
import { shortKey } from './plain'

/**
 * GoPlus on Solana.
 *  - Token security (Beta): GET https://api.gopluslabs.io/api/v1/solana/token_security?contract_addresses=<mint>
 *    https://docs.gopluslabs.io/reference/solanatokensecurityusingget (result is keyed by mint, case-sensitive)
 *  - Address security: GET https://api.gopluslabs.io/api/v1/address_security/{address}?chain_id=solana
 *    https://docs.gopluslabs.io/reference/addresscontractusingget_1 (supported_chains?name=address_security lists
 *    {"name":"Solana","id":"solana"})
 * Auth, rate-limit cooldown and the token cache are the same as the EVM path (goplus.ts).
 */
const TOKEN_URL = 'https://api.gopluslabs.io/api/v1/solana/token_security'
const ADDRESS_URL = 'https://api.gopluslabs.io/api/v1/address_security'
const ADDRESS_FLAGS = [
  'honeypot_related_address', 'phishing_activities', 'cybercrime', 'money_laundering',
  'stealing_attack', 'blackmail_activities', 'financial_crime', 'sanctioned',
] as const

/** Address lookups at a time. A Worker has six connections, and a lookup that waits for one would spend its timeout waiting. */
const ADDRESS_LANES = 6

type Record_ = Record<string, unknown>

export interface SolanaTokenRead {
  /** Mints with a usable GoPlus record. */
  records: Map<string, Record_>
  /** Mints GoPlus answered about but has no usable record for. A gap. */
  absent: Set<string>
  /** The call failed for these mints. A gap. */
  failed: Set<string>
  detail: string | null
}

function object(value: unknown): Record_ | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record_) : null
}

/** A record is usable when GoPlus filled in the authority switches, not just a stub. */
export function tokenRecordComplete(record: Record_ | null): boolean {
  if (!record) return false
  return object(record.mintable) !== null && object(record.freezable) !== null
}

export async function loadSolanaTokens(env: AppEnv, mints: string[], signal?: AbortSignal): Promise<SolanaTokenRead> {
  const read: SolanaTokenRead = { records: new Map(), absent: new Set(), failed: new Set(), detail: null }
  const missing: string[] = []
  for (const mint of mints) {
    const hit = await cacheGet(env.CACHE, `goplus:sol:token:${mint}`)
    if (hit === null) {
      missing.push(mint)
    } else if (hit === 'none') {
      read.absent.add(mint)
    } else {
      try {
        const record = object(JSON.parse(hit))
        if (tokenRecordComplete(record)) read.records.set(mint, record as Record_)
        else read.absent.add(mint)
      } catch {
        missing.push(mint)
      }
    }
  }
  if (missing.length === 0) return read
  try {
    const body = await fetchGoPlus(env, `${TOKEN_URL}?contract_addresses=${missing.join(',')}`, signal)
    const result = object(body.result) ?? {}
    for (const mint of missing) {
      const record = object(result[mint])
      if (!record || !tokenRecordComplete(record)) {
        await cachePut(env.CACHE, `goplus:sol:token:${mint}`, 'none', GOPLUS_EMPTY_TTL)
        read.absent.add(mint)
        continue
      }
      await cachePut(env.CACHE, `goplus:sol:token:${mint}`, JSON.stringify(record), GOPLUS_RECORD_TTL)
      read.records.set(mint, record)
    }
  } catch (err) {
    read.detail = providerDetail(err, 'GoPlus')
    for (const mint of missing) read.failed.add(mint)
  }
  return read
}

export interface SolanaAddressRead {
  reasons: Reason[]
  /** Addresses GoPlus answered about, flagged or not. */
  answered: Set<string>
  /** Addresses with no usable answer. */
  failed: Set<string>
  state: ProviderState
}

export async function checkSolanaAddresses(env: AppEnv, addresses: string[], signal?: AbortSignal): Promise<SolanaAddressRead> {
  const out: SolanaAddressRead = { reasons: [], answered: new Set(), failed: new Set(), state: 'skipped' }
  if (addresses.length === 0) return out
  let detail: string | undefined
  const queue = [...addresses]
  const lane = async () => {
    for (let address = queue.shift(); address !== undefined; address = queue.shift()) {
      try {
        const record = await goplusAddress(env, address, signal)
        if (!ADDRESS_FLAGS.some((flag) => Object.prototype.hasOwnProperty.call(record, flag))) {
          out.failed.add(address)
          detail ??= 'empty result'
          continue
        }
        out.answered.add(address)
        if (ADDRESS_FLAGS.some((flag) => record[flag] === '1')) {
          out.reasons.push({
            code: 'address_malicious',
            severity: 'danger',
            message: `Address ${address} is flagged by address security.`,
            explanation: `GoPlus flags ${shortKey(address)} as linked to scams or theft. Do not send it anything or give it any rights.`,
          })
        }
      } catch (err) {
        out.failed.add(address)
        detail ??= providerDetail(err, 'GoPlus')
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(ADDRESS_LANES, addresses.length) }, lane))
  if (out.failed.size > 0) out.reasons.push(providerReason('GoPlus', detail))
  out.state = out.failed.size > 0 ? 'failed' : 'answered'
  return out
}

async function goplusAddress(env: AppEnv, address: string, signal?: AbortSignal): Promise<Record_> {
  const key = `goplus:sol:addr:${address}`
  const hit = await cacheGet(env.CACHE, key)
  if (hit !== null) {
    const stored = object(safeParse(hit))
    if (stored) return stored
  }
  const body = await fetchGoPlus(env, `${ADDRESS_URL}/${address}?chain_id=solana`, signal)
  const record = object(body.result) ?? {}
  const flagged = ADDRESS_FLAGS.some((flag) => record[flag] === '1')
  const ttl = flagged ? GOPLUS_RECORD_TTL : Object.keys(record).length === 0 ? GOPLUS_EMPTY_TTL : GOPLUS_ADDRESS_CLEAN_TTL
  await cachePut(env.CACHE, key, JSON.stringify(record), ttl)
  return record
}

function safeParse(text: string): unknown {
  try {
    return JSON.parse(text)
  } catch {
    return null
  }
}

function status(value: unknown): boolean {
  return object(value)?.status === '1'
}

function maliciousIn(list: unknown): boolean {
  return Array.isArray(list) && list.some((entry) => object(entry)?.malicious_address === 1 || object(entry)?.malicious_address === '1')
}

/** Letters, digits and a few separators only: the symbol comes from the token's own metadata. */
function label(record: Record_, mint: string): string {
  const symbol = object(record.metadata)?.symbol
  const clean = typeof symbol === 'string' ? symbol.replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 12) : ''
  return clean ? `${clean} (${shortKey(mint)})` : shortKey(mint)
}

/**
 * Reasons for one token record. A token GoPlus marks `trusted_token` keeps the rules it cannot reasonably
 * pass (mintable, freezable, closable are normal for big stablecoins) quiet; the rest still apply.
 */
export function solanaTokenReasons(mint: string, record: Record_): Reason[] {
  const name = label(record, mint)
  const trusted = record.trusted_token === 1 || record.trusted_token === '1'
  const reasons: Reason[] = []
  const add = (code: string, severity: Reason['severity'], message: string, explanation: string) =>
    reasons.push({ code, severity, message: `Token ${mint}: ${message}`, explanation })

  if (status(record.balance_mutable_authority)) {
    add('token_balance_mutable', trusted ? 'warn' : 'danger', 'an authority can change holder balances.',
      `${name} has an authority that can change or take any holder's balance (a permanent delegate or balance authority), so your balance of it is not fully yours.`)
  }
  const malicious = [record.mintable, record.freezable, record.balance_mutable_authority, record.closable, record.metadata_mutable]
    .some((entry) => maliciousIn(object(entry)?.authority) || maliciousIn(object(entry)?.metadata_upgrade_authority)) || maliciousIn(record.creators)
  if (malicious) {
    add('token_malicious_authority', 'danger', 'its creator or an authority address is flagged as malicious.',
      `${name} is controlled by an address that GoPlus flags as malicious. Avoid it.`)
  }
  if (Array.isArray(record.transfer_hook) && record.transfer_hook.length > 0) {
    add('token_transfer_hook', 'warn', 'it runs a transfer hook program on every transfer.',
      `${name} runs extra program code on every transfer, which can block you from selling or moving it.`)
  }
  const fee = Number(object(object(record.transfer_fee)?.current_fee_rate)?.fee_rate)
  if (Number.isFinite(fee) && fee > 0) {
    const severity = fee >= 0.1 ? 'danger' : 'warn'
    add('token_transfer_fee', severity, `it charges a transfer fee of ${(fee * 100).toFixed(2).replace(/\.?0+$/, '')}%.`,
      `${name} takes ${(fee * 100).toFixed(2).replace(/\.?0+$/, '')}% of every transfer, so you receive less than is sent.`)
  }
  if (record.non_transferable === '1' || record.none_transferable === '1') {
    add('token_non_transferable', 'warn', 'it cannot be transferred.', `${name} cannot be transferred once you hold it.`)
  }
  if (record.default_account_state === '2') {
    add('token_default_frozen', 'warn', 'new token accounts start frozen.', `${name} creates token accounts that start frozen, so you may not be able to move it.`)
  }
  if (!trusted) {
    if (status(record.mintable)) {
      add('token_mintable', 'warn', 'new supply can still be minted.', `${name} can still be minted by its authority, so more of it can be created at any time and dilute your share.`)
    }
    if (status(record.freezable)) {
      add('token_freezable', 'warn', 'holder accounts can be frozen.', `${name} has an authority that can freeze holder accounts, which would lock your tokens.`)
    }
    if (status(record.closable)) {
      add('token_closable', 'warn', 'the token can be closed by its authority.', `${name} can be closed by its authority, which would wipe out its balances.`)
    }
  }
  return reasons
}
