import { keccak256 } from '../keccak'

/** The Stark field prime: 2^251 + 17 * 2^192 + 1. A felt is an integer below it. */
export const FELT_PRIME = (1n << 251n) + 17n * (1n << 192n) + 1n
/** starknet_keccak keeps the low 250 bits of keccak256. */
const MASK_250 = (1n << 250n) - 1n
export const U128 = 1n << 128n
export const MAX_U256 = (1n << 256n) - 1n
/**
 * At or above this a u256 amount counts as unlimited for any token. Lower than the EVM decoder's 2^128, because
 * Starknet apps often send 2^128 - 1 (a full low half) as "max". No real supply is close to 2^120 base units.
 */
export const NEAR_UNLIMITED = 1n << 120n

const HEX_FELT = /^0x[0-9a-fA-F]{1,64}$/
const DECIMAL_FELT = /^(?:0|[1-9][0-9]{0,76})$/

/** 0x + 64 lowercase hex digits. */
export function feltHex(value: bigint): string {
  return '0x' + value.toString(16).padStart(64, '0')
}

/** 0x + minimal lowercase hex, the form RPC nodes return. */
export function shortHex(value: bigint): string {
  return '0x' + value.toString(16)
}

/** A felt from 0x hex (or, when `decimal` is true, a decimal string). Null when malformed or not below the prime. */
export function parseFelt(raw: unknown, decimal = false): bigint | null {
  if (typeof raw !== 'string') return null
  let value: bigint
  if (HEX_FELT.test(raw)) value = BigInt(raw)
  else if (decimal && DECIMAL_FELT.test(raw)) value = BigInt(raw)
  else return null
  return value < FELT_PRIME ? value : null
}

/** A felt from an RPC answer, which is untrusted. Null when it is not a felt. */
export function rpcFelt(raw: unknown): bigint | null {
  return parseFelt(raw)
}

/** starknet_keccak(name): keccak256 of the ASCII name, masked to 250 bits. */
export function selectorFromName(name: string): string {
  const digest = BigInt(keccak256(new TextEncoder().encode(name)))
  return feltHex(digest & MASK_250)
}

/** u256 from its two felts, low first. Null when either half does not fit in 128 bits. */
export function u256(low: bigint | undefined, high: bigint | undefined): bigint | null {
  if (low === undefined || high === undefined || low >= U128 || high >= U128) return null
  return low + (high << 128n)
}
