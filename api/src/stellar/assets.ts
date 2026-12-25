import { sha256 } from '../ton/sha256'
import { encodeKey, keyBytes } from './strkey'
import { concat, looseText, write, type Reader } from './xdr'

/**
 * Assets are named by a key: XLM, CODE:ISSUER, or the C address of a token contract. Every classic asset also has one contract
 * (the Stellar Asset Contract), whose address follows from the asset, so both names are the same thing here.
 */

export const MAINNET_PASSPHRASE = 'Public Global Stellar Network ; September 2015'
export const NETWORK_ID = sha256(new TextEncoder().encode(MAINNET_PASSPHRASE))

export const XLM = 'XLM'
export const STELLAR_DECIMALS = 7
/** Issued by Circle, as listed in https://www.circle.com/.well-known/stellar.toml (read 25 Dec 2026). */
export const USDC = 'USDC:GA5ZSEJYB37JRC5AVCIA5MOP4RHTM335X2KGX3IHOJAPP5RE34K4KZVN'
export const EURC = 'EURC:GDHU6WRG4IEQXM5NZ4BMPKOXHW76MZM4Y2IEMFDVXBSDP6SJY4ITNPP2'
/** Assets Custos names by itself. Any other one is unknown, whatever its code says, because anyone can choose that. */
export const KNOWN_ASSETS: readonly string[] = [XLM, USDC, EURC]

export const isKnownAsset = (key: string): boolean => KNOWN_ASSETS.includes(key)
export const codeOf = (key: string): string => key.split(':')[0]!
/** Null for XLM and for a token that is only a contract. */
export const issuerOf = (key: string): string | null => key.split(':')[1] ?? null

export const KNOWN_ISSUERS: readonly string[] = KNOWN_ASSETS.flatMap((key) => issuerOf(key) ?? [])

const CODE = /^[A-Za-z0-9]{1,12}$/
/** Stellar takes only plain letters and digits in a code. An operation with anything else in it fails. */
export const hasValidCode = (key: string): boolean => CODE.test(codeOf(key))

function assetCode(bytes: Uint8Array): string {
  const end = bytes.findIndex((byte) => byte === 0)
  const text = looseText(end < 0 ? bytes : bytes.subarray(0, end))
  const isPlain = (end < 0 || bytes.subarray(end).every((byte) => byte === 0)) && CODE.test(text) && (bytes.length === 4 || text.length > 4)
  // Something that is not a valid code must never read as one, or as the key of another asset.
  return isPlain ? text : `${text.replace(/[\p{C}\p{Z}:]+/gu, '') || '?'}​`
}

const TYPES = ['native', 'credit4', 'credit12', 'pool'] as const
type AssetType = (typeof TYPES)[number]

export const assetType = (from: Reader): AssetType => from.tag(TYPES, 'asset')

/** The code alone, as AllowTrust has it. */
export const codeOfType = (from: Reader, type: AssetType): string => assetCode(from.fixed(type === 'credit4' ? 4 : 12))

const NATIVE_XDR = write.u32(0)

function assetXdr(key: string): Uint8Array {
  const issuer = issuerOf(key)
  if (issuer === null) return NATIVE_XDR
  const code = new TextEncoder().encode(codeOf(key))
  const padded = new Uint8Array(code.length <= 4 ? 4 : 12)
  padded.set(code)
  return concat(write.u32(code.length <= 4 ? 1 : 2), padded, write.u32(0), keyBytes(issuer))
}

const contracts = new Map<string, string>()

/** The contract of a classic asset: a hash of the network, the kind of origin and the asset. */
export function contractOf(key: string): string {
  if (key.startsWith('C') && !key.includes(':')) return key
  const known = contracts.get(key)
  if (known) return known
  const id = encodeKey('C', sha256(concat(write.u32(8), NETWORK_ID, write.u32(1), assetXdr(key))))
  // Only the few assets Custos knows are kept, so nobody can fill the memory.
  if (isKnownAsset(key)) contracts.set(key, id)
  return id
}

/** Codes people know, so that USDT does not count as a misspelled USDC. */
const FAMILIAR: ReadonlySet<string> = new Set(['XLM', 'USDC', 'EURC', 'USDT', 'EURT', 'PYUSD', 'BTC', 'ETH', 'SOL', 'XRP'])
/** Letters of other alphabets that look like Latin ones. */
const FOREIGN: Readonly<Record<string, string>> = {
  А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', У: 'Y', Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Χ: 'X', Υ: 'Y',
}
const DIGITS: Readonly<Record<string, string>> = { 0: 'O', 1: 'I', L: 'I', 5: 'S', 8: 'B', 2: 'Z' }
const skeleton = (code: string): string => [...code.normalize('NFKC').toUpperCase()].map((char) => FOREIGN[char] ?? DIGITS[char] ?? (/[A-Z0-9]/.test(char) ? char : '')).join('')

/** `same`: the same code from another issuer. `twin`: another code that reads the same. `close`: one character differs. */
export type CodeMatch = { like: string; how: 'same' | 'twin' | 'close' }

/** Compares the code of an unknown asset with assets that are known or already held. */
export function matchCode(key: string, others: readonly string[]): CodeMatch | null {
  if (others.includes(key)) return null
  const code = codeOf(key)
  const shape = skeleton(code)
  const found = others.flatMap((like): CodeMatch[] => {
    const other = codeOf(like)
    if (code === other) return [{ like, how: 'same' }]
    if (shape === skeleton(other)) return [{ like, how: 'twin' }]
    return !FAMILIAR.has(code.toUpperCase()) && FAMILIAR.has(other) && isClose(shape, skeleton(other)) ? [{ like, how: 'close' }] : []
  })
  return found.find((match) => match.how !== 'close') ?? found[0] ?? null
}

/** One character replaced or added, in a code of four or more. */
function isClose(a: string, b: string): boolean {
  if (b.length < 4 || Math.abs(a.length - b.length) > 1) return false
  if (a.length === b.length) return [...a].filter((char, i) => char !== b[i]).length === 1
  const [short, long] = a.length < b.length ? [a, b] : [b, a]
  return [...long].some((_, i) => long.slice(0, i) + long.slice(i + 1) === short)
}
