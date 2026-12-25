import { isNearSeedPhrase } from "./near-secrets.js";

/**
 * Finds Stellar secret seeds: S and 55 more characters of base32 with the right version byte and checksum. An account (G),
 * a contract (C), a hash, a signature or base64 never fits. The API has the same rules.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SEED_VERSION = 18 << 3;
/** The lookahead finds one at every place, also right after or before other letters. */
const SEED = /(?=(S[A-Z2-7]{55}))/g;

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** 56 characters are exactly 35 bytes: the version, the seed and the checksum, low byte first. */
function isSeed(text: string): boolean {
  const bytes = new Uint8Array(35);
  let [at, bits, value] = [0, 0, 0];
  for (const char of text) {
    value = ((value << 5) | ALPHABET.indexOf(char)) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (value >> bits) & 255;
    }
  }
  return bytes[0] === SEED_VERSION && crc16(bytes.subarray(0, 33)) === bytes[33]! + bytes[34]! * 256;
}

export function hasStellarSecret(text: string): boolean {
  return [...text.matchAll(SEED)].some((match) => isSeed(match[1]!)) || isNearSeedPhrase(text.trim().split(/\s+/, 25));
}
