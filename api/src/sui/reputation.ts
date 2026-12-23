import { cacheGet, cachePut } from '../cache'
import { fetchGoPlus, ProviderError, providerDetail } from '../goplus'
import { GOPLUS_EMPTY_TTL, GOPLUS_RECORD_TTL } from '../reputation'
import type { AppEnv, Reason } from '../types'
import { USDC_TYPE } from './address'
import { shortType } from './plain'

/**
 * GoPlus token security for Sui: GET /api/v1/sui/token_security?contract_addresses=<coin type>
 * https://docs.gopluslabs.io/reference/suitokensecurityusingget
 * Auth, cooldown and the KV cache are the ones the EVM and Solana paths use. Checked 23 Dec 2026: the endpoint
 * answers for one coin type at a time (given several it returns the first only), so there is one call per type.
 * GoPlus has no address security for Sui, and Honeypot.is and ScamSniffer do not cover it.
 */
const TOKEN_URL = 'https://api.gopluslabs.io/api/v1/sui/token_security'
/** "Address format error!" and "Not coin address": an answer that there is no record, not an outage. */
const NO_RECORD_CODES = new Set([7013, 7014])
/**
 * GoPlus refuses a request line of about 7,000 characters with a plain HTTP 400. A coin type can be longer than that, and
 * whoever made the coin chose it, so it counts as a coin without a record and not as an outage.
 */
export const MAX_LOOKUP_CHARS = 2_000
const TOO_LONG_STATUS = new Set([400, 413, 414, 431])
const SWITCHES = ['blacklist', 'contract_upgradeable', 'metadata_modifiable', 'mintable'] as const

type TokenRecord = Record<string, unknown>

export interface SuiTokenRead {
  /** Coin types with a usable GoPlus record. */
  records: Map<string, TokenRecord>
  /** GoPlus answered and has no usable record. A gap. */
  absent: Set<string>
  /** The call failed. A gap. */
  failed: Set<string>
  detail: string | null
}

function object(value: unknown): TokenRecord | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as TokenRecord) : null
}

function flag(record: TokenRecord, name: (typeof SWITCHES)[number]): unknown {
  return object(record[name])?.value
}

/**
 * Usable when every switch is "0" or "1" and the coin was indexed (it has a holder count). For a coin it has not
 * indexed GoPlus can return a stub with every switch "0", which must not read as clean.
 */
export function suiTokenRecordComplete(record: TokenRecord | null): record is TokenRecord {
  if (!record || !SWITCHES.every((name) => flag(record, name) === '0' || flag(record, name) === '1')) return false
  return Number(record.holder_count) > 0
}

export async function loadSuiTokens(env: AppEnv, coinTypes: string[], signal?: AbortSignal): Promise<SuiTokenRead> {
  const read: SuiTokenRead = { records: new Map(), absent: new Set(), failed: new Set(), detail: null }
  await Promise.all(coinTypes.map(async (type) => {
    if (encodeURIComponent(type).length > MAX_LOOKUP_CHARS) {
      read.absent.add(type)
      return
    }
    const key = `goplus:sui:token:${type}`
    const hit = await cacheGet(env.CACHE, key)
    if (hit === 'none') {
      read.absent.add(type)
      return
    }
    const stored = hit === null ? null : safeParse(hit)
    if (suiTokenRecordComplete(stored)) {
      read.records.set(type, stored)
      return
    }
    try {
      const body = await fetchGoPlus(env, `${TOKEN_URL}?contract_addresses=${encodeURIComponent(type)}`, signal)
      const record = object(object(body.result)?.[type])
      if (suiTokenRecordComplete(record)) {
        // Holder lists are long and not used.
        const { holders: _holders, ...kept } = record
        await cachePut(env.CACHE, key, JSON.stringify(kept), GOPLUS_RECORD_TTL)
        read.records.set(type, kept)
        return
      }
    } catch (err) {
      if (err instanceof ProviderError && err.status !== undefined && TOO_LONG_STATUS.has(err.status)) {
        read.absent.add(type)
        return
      }
      if (!(err instanceof ProviderError) || err.code === undefined || !NO_RECORD_CODES.has(Number(err.code))) {
        read.detail ??= providerDetail(err, 'GoPlus')
        read.failed.add(type)
        return
      }
    }
    await cachePut(env.CACHE, key, 'none', GOPLUS_EMPTY_TTL)
    read.absent.add(type)
  }))
  return read
}

function safeParse(text: string): TokenRecord | null {
  try {
    return object(JSON.parse(text))
  } catch {
    return null
  }
}

/** On the official list, or marked trusted by GoPlus. Issuer powers are normal for these, as for big stablecoins on Solana. */
export function isTrustedCoin(type: string, record: TokenRecord | undefined): boolean {
  return type === USDC_TYPE || record?.trusted_token === '1' || record?.trusted_token === 1
}

export function recordDecimals(record: TokenRecord | undefined): number | null {
  const decimals = record?.decimals
  return typeof decimals === 'number' && Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : null
}

/** Letters, digits and a few separators only: the symbol comes from the coin's own metadata. */
export function recordSymbol(record: TokenRecord | undefined): string | null {
  const symbol = record?.symbol
  return typeof symbol === 'string' ? symbol.replace(/[^A-Za-z0-9 ._-]/g, '').trim().slice(0, 12) || null : null
}

/** Warnings for the powers a coin's issuer keeps. A coin can never be called danger from these alone. */
export function suiTokenReasons(type: string, record: TokenRecord): (Reason & { explanation: string })[] {
  if (isTrustedCoin(type, record)) return []
  const symbol = recordSymbol(record)
  const name = symbol ? `${symbol} (${shortType(type)})` : shortType(type)
  const reasons: (Reason & { explanation: string })[] = []
  const add = (code: string, severity: Reason['severity'], message: string, explanation: string) =>
    reasons.push({ code, severity, message: `Coin ${type}: ${message}`, explanation })
  if (flag(record, 'blacklist') === '1') {
    add('token_blacklist', 'warn', 'its issuer can block addresses from using it.',
      `The issuer of ${name} can block any address from using it, which would lock your coins.`)
  }
  if (flag(record, 'mintable') === '1') {
    add('token_mintable', 'warn', 'new supply can still be minted.',
      `${name} can still be minted by its issuer, so more of it can be created at any time and dilute your share.`)
  }
  if (flag(record, 'contract_upgradeable') === '1') {
    add('token_upgradeable', 'warn', 'its package can be upgraded.',
      `The code behind ${name} can be changed by whoever holds its upgrade rights.`)
  }
  if (flag(record, 'metadata_modifiable') === '1') {
    add('token_metadata_mutable', 'info', 'its name and symbol can be changed.', `The name, symbol and icon of ${name} can still be changed by its issuer.`)
  }
  return reasons
}
