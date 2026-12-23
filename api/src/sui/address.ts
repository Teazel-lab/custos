/** Sui addresses, object ids and Move type strings. Everything is compared in one form: 0x + 64 lowercase hex. */

const HEX = /^0x[0-9a-fA-F]{1,64}$/

/** 0x + 64 lowercase hex, or null when `raw` is not 0x and 1 to 64 hex digits. */
export function normalizeAddress(raw: unknown): string | null {
  if (typeof raw !== 'string' || !HEX.test(raw)) return null
  return `0x${raw.slice(2).toLowerCase().padStart(64, '0')}`
}

export function bytesToAddress(bytes: Uint8Array): string {
  let out = '0x'
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0')
  return out
}

/** A Move type string with every package address padded and lowercased, and no spaces. Module and type names keep their case. */
export function normalizeType(raw: string): string {
  return raw.replace(/\s+/g, '').replace(/(^|[<,])0x([0-9a-fA-F]{1,64})(?=::)/g, (_match, before: string, hex: string) => `${before}0x${hex.toLowerCase().padStart(64, '0')}`)
}

const COIN_TYPE = /^0x[0-9a-f]{64}::[A-Za-z_][A-Za-z0-9_]*::[A-Za-z_][A-Za-z0-9_]*(?:<.+>)?$/

/** A normalised struct type (package::module::Name, with or without type arguments), which is what a coin type must be. */
export function isStructType(type: string): boolean {
  return COIN_TYPE.test(type)
}

const fw = (suffix: string) => `0x${'2'.padStart(64, '0')}::${suffix}`
export const SUI_TYPE = fw('sui::SUI')
/** Native USDC issued by Circle. https://developers.circle.com/stablecoins/usdc-contract-addresses */
export const USDC_TYPE = '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC'

const BALANCE_WRAPPERS = [fw('coin::Coin<'), fw('balance::Balance<'), fw('token::Token<')]

/** T of 0x2::coin::Coin<T>, 0x2::balance::Balance<T> or 0x2::token::Token<T>. Null for any other type. */
export function coinTypeOf(type: string): string | null {
  const wrapper = BALANCE_WRAPPERS.find((prefix) => type.startsWith(prefix))
  if (!wrapper || !type.endsWith('>')) return null
  const inner = type.slice(wrapper.length, -1)
  return isStructType(inner) ? inner : null
}

export function isCoinObject(type: string | null): boolean {
  return type !== null && type.startsWith(BALANCE_WRAPPERS[0] as string)
}
