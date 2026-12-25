/**
 * Base58 for the 1952 bytes of an ML-DSA key. The digit by digit helpers of the other chains take 20 milliseconds for one,
 * and a request has room for more than 20. These work on nine digits at once, and give the same text.
 */
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
/** The most digits whose value a number holds exactly. */
const DIGITS = 9
const CHUNK = 58n ** BigInt(DIGITS)

export function longEncode(bytes: Uint8Array): string {
  const zeros = bytes.findIndex((byte) => byte !== 0)
  if (zeros < 0) return '1'.repeat(bytes.length)
  let value = BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`)
  const chunks: string[] = []
  while (value > 0n) {
    const rest = value / CHUNK
    let part = Number(value - rest * CHUNK)
    let text = ''
    for (let i = 0; i < DIGITS; i++) {
      text = ALPHABET[part % 58]! + text
      part = Math.floor(part / 58)
    }
    chunks.push(text)
    value = rest
  }
  return '1'.repeat(zeros) + chunks.reverse().join('').replace(/^1+/, '')
}

/** Null for an empty string or a character outside the alphabet. */
export function longDecode(text: string): Uint8Array | null {
  if (!/^[1-9A-HJ-NP-Za-km-z]+$/.test(text)) return null
  const digits = text.replace(/^1+/, '')
  let value = 0n
  for (let i = 0; i < digits.length; i += DIGITS) {
    const part = digits.slice(i, i + DIGITS)
    value = value * 58n ** BigInt(part.length) + BigInt([...part].reduce((sum, char) => sum * 58 + ALPHABET.indexOf(char), 0))
  }
  const hex = value === 0n ? '' : value.toString(16)
  const pairs = hex.padStart(hex.length + (hex.length % 2), '0').match(/../g) ?? []
  const out = new Uint8Array(text.length - digits.length + pairs.length)
  out.set(pairs.map((pair) => parseInt(pair, 16)), text.length - digits.length)
  return out
}
