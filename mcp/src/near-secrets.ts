import { createPrivateKey, createPublicKey } from "node:crypto";
import { BIP39_WORDS } from "./bip39.js";

/** Finds NEAR private keys and seed phrases, and lets signatures through, which NEAR writes in the same form. The API has the same rules. */

/** A secp256k1 private key is 32 bytes, 40 to 46 base58 characters. */
const SECP256K1_32 = /secp256k1:[1-9A-HJ-NP-Za-km-z]{40,46}(?![1-9A-HJ-NP-Za-km-z])/;
/** An ML-DSA private key in bytes. Its public key is 1952 and a signature 3309, so the length alone tells them apart. */
const ML_DSA_PRIVATE = 4032;
/** A byte takes at least one character, so shorter text cannot be a key. */
const ML_DSA_LONG = /ml-dsa-65:([1-9A-HJ-NP-Za-km-z]{4032,6000})/g;
/** 64 bytes are 86 to 88 characters, or a few less with zeros in front. A public key is 43 or 44. */
const ED25519_64 = /ed25519:([1-9A-HJ-NP-Za-km-z]{64,90})(?![1-9A-HJ-NP-Za-km-z])/g;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** The order of the ed25519 group. The second half of a signature is a number below it. */
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
/** What PKCS #8 puts in front of the 32 secret bytes of an ed25519 key. */
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/** The bytes of base58 text. Nine digits at once are the most a number holds exactly, and keep long text fast. */
function decode(text: string): Buffer {
  const digits = text.replace(/^1+/, "");
  let value = 0n;
  for (let i = 0; i < digits.length; i += 9) {
    const part = digits.slice(i, i + 9);
    value = value * 58n ** BigInt(part.length) + BigInt([...part].reduce((sum, char) => sum * 58 + ALPHABET.indexOf(char), 0));
  }
  const hex = value === 0n ? "" : value.toString(16);
  return Buffer.concat([Buffer.alloc(text.length - digits.length), Buffer.from(hex.padStart(hex.length + (hex.length % 2), "0"), "hex")]);
}

/**
 * A private key is 32 secret bytes and the public key that belongs to them. A signature has the same length, but its second
 * half is another number, so deriving the public key tells them apart. A second half that is too large for a signature is
 * refused without that: it can be a real key with a damaged public half, which some wallets still accept.
 */
function isSecretKey(text: string): boolean {
  const bytes = decode(text);
  if (bytes.length !== 64) return false;
  const second = bytes.subarray(32);
  if (BigInt(`0x${Buffer.from(second).reverse().toString("hex")}`) >= ORDER) return true;
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, bytes.subarray(0, 32)]), format: "der", type: "pkcs8" });
  // The public key is the end of its SPKI form.
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).equals(second);
}

export function hasNearPrivateKey(text: string): boolean {
  // Longer than a key is a key with something behind it.
  if (SECP256K1_32.test(text) || [...text.matchAll(ML_DSA_LONG)].some((match) => decode(match[1]!).length >= ML_DSA_PRIVATE)) return true;
  return [...new Set([...text.matchAll(ED25519_64)].map((match) => match[1]!))].some(isSecretKey);
}

/** Seed words come in fixed numbers and all from one list. An ordinary sentence of that length has a word that is not on it. */
export function isNearSeedPhrase(words: unknown[]): boolean {
  return [12, 15, 18, 21, 24].includes(words.length) && words.every((word) => typeof word === "string" && BIP39_WORDS.has(word.toLowerCase()));
}
