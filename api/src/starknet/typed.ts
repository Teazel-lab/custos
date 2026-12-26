import { starknetTypedData } from '../signing'
import { sha256 } from '../ton/sha256'
import { feltHex, FELT_PRIME, selectorFromName } from './felt'

/**
 * The SNIP-12 (revision 1) hash of a Custos message, which is what a Starknet account signs. Poseidon over the Stark field
 * with the Hades parameters of Starknet: 3 words, 8 full and 83 partial rounds. The tests compare it with starknet.js.
 */

const FULL = 8
const PARTIAL = 83
const mod = (value: bigint): bigint => ((value % FELT_PRIME) + FELT_PRIME) % FELT_PRIME
const utf8 = (text: string) => new TextEncoder().encode(text)
const number = (bytes: Uint8Array): bigint => bytes.reduce((sum, byte) => (sum << 8n) | BigInt(byte), 0n)

let constants: bigint[] | null = null
/** SHA-256 of "Hades0", "Hades1", ... below the prime. Made on first use, because few requests need them. */
const roundConstants = (): bigint[] => (constants ??= Array.from({ length: (FULL + PARTIAL) * 3 }, (_, i) => mod(number(sha256(utf8(`Hades${i}`))))))

const cube = (x: bigint): bigint => (((x * x) % FELT_PRIME) * x) % FELT_PRIME

function permute([a, b, c]: readonly [bigint, bigint, bigint]): [bigint, bigint, bigint] {
  const keys = roundConstants()
  for (let round = 0; round < FULL + PARTIAL; round++) {
    const isFull = round < FULL / 2 || round >= FULL / 2 + PARTIAL
    a += keys[round * 3]!
    b += keys[round * 3 + 1]!
    c = cube((c + keys[round * 3 + 2]!) % FELT_PRIME)
    if (isFull) [a, b] = [cube(a % FELT_PRIME), cube(b % FELT_PRIME)]
    const sum = a + b + c
    ;[a, b, c] = [mod(sum + 2n * a), mod(sum - 2n * b), mod(sum - 3n * c)]
  }
  return [a, b, c]
}

export function poseidonMany(values: readonly bigint[]): bigint {
  const padded = [...values, 1n]
  if (padded.length % 2) padded.push(0n)
  let state: [bigint, bigint, bigint] = [0n, 0n, 0n]
  for (let i = 0; i < padded.length; i += 2) state = permute([mod(state[0] + padded[i]!), mod(state[1] + padded[i + 1]!), state[2]])
  return state[0]
}

const short = (text: string): bigint => number(utf8(text))

/** A Cairo ByteArray: words of 31 bytes, then what is left and its length. */
function byteArray(text: string): bigint[] {
  const bytes = utf8(text)
  const words = Math.floor(bytes.length / 31)
  const full = Array.from({ length: words }, (_, i) => number(bytes.subarray(i * 31, i * 31 + 31)))
  const rest = bytes.subarray(words * 31)
  return [BigInt(words), ...full, number(rest), BigInt(rest.length)]
}

export function messageHash(message: string, account: string): string {
  const { types, primaryType, domain } = starknetTypedData(message)
  const typeHash = (name: string) => BigInt(selectorFromName(`"${name}"(${types[name]!.map((field) => `"${field.name}":"${field.type}"`).join(',')})`))
  const domainHash = poseidonMany([typeHash('StarknetDomain'), short(domain.name), BigInt(domain.version), short(domain.chainId), BigInt(domain.revision)])
  const structHash = poseidonMany([typeHash(primaryType), poseidonMany(byteArray(message))])
  return feltHex(poseidonMany([short('StarkNet Message'), domainHash, BigInt(account), structHash]))
}
