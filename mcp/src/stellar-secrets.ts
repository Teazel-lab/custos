import { isNearSeedPhrase } from "./near-secrets.js";

/**
 * Finds Stellar secret seeds: S and 55 more characters of base32 with the right version byte and checksum. An account (G),
 * a contract (C), a hash, a signature or base64 never fits. The API has the same rules.
 */

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const SEED_VERSION = 18 << 3;
/** The value of each character, by its code. */
const DIGIT = Uint8Array.from({ length: 128 }, (_, code) => Math.max(ALPHABET.indexOf(String.fromCharCode(code)), 0));
/**
 * The lookahead finds one at every place, also right after or before other letters. The version byte fixes the first letter
 * and three bits of the second one, so that is always A to D.
 */
const SEED = /S(?=([A-D][A-Z2-7]{54}))/g;

const CRC = Uint16Array.from({ length: 256 }, (_, byte) => {
  let crc = byte << 8;
  for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? (crc << 1) ^ 0x1021 : crc << 1;
  return crc;
});

function crc16(bytes: Uint8Array): number {
  let crc = 0;
  for (const byte of bytes) crc = ((crc << 8) & 0xffff) ^ CRC[(crc >> 8) ^ byte]!;
  return crc;
}

/** 56 characters are exactly 35 bytes: the version, the seed and the checksum, low byte first. */
function isSeed(text: string): boolean {
  const bytes = new Uint8Array(35);
  let [at, bits, value] = [0, 0, 0];
  for (let i = 0; i < text.length; i++) {
    value = ((value << 5) | DIGIT[text.charCodeAt(i)]!) & 0xfff;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes[at++] = (value >> bits) & 255;
    }
  }
  return bytes[0] === SEED_VERSION && crc16(bytes.subarray(0, 33)) === bytes[33]! + bytes[34]! * 256;
}

function hasSeed(text: string): boolean {
  let last = "";
  for (const match of text.matchAll(SEED)) {
    const rest = match[1]!;
    if (rest !== last && isSeed(`S${rest}`)) return true;
    last = rest;
  }
  return false;
}

export const hasStellarSecret = (text: string): boolean => hasSeed(text) || isNearSeedPhrase(text.trim().split(/\s+/, 25));
