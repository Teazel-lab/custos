import { createPrivateKey, createPublicKey } from "node:crypto";
import { BIP39_WORDS } from "./bip39.js";

/** Finds NEAR private keys and seed phrases, and lets signatures through, which NEAR writes in the same form. The API has the same rules. */

/** A secp256k1 private key is 32 bytes, 40 to 46 base58 characters. An ML-DSA one is 4032 bytes, and its public key 1952. */
const OTHER_PRIVATE_KEY = /secp256k1:[1-9A-HJ-NP-Za-km-z]{40,46}(?![1-9A-HJ-NP-Za-km-z])|ml-dsa-65:[1-9A-HJ-NP-Za-km-z]{3000}/;
/** 64 bytes are 86 to 88 characters, or a few less with zeros in front. A public key is 43 or 44. */
const ED25519_64 = /ed25519:([1-9A-HJ-NP-Za-km-z]{64,90})(?![1-9A-HJ-NP-Za-km-z])/g;
const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
/** The order of the ed25519 group. The second half of a signature is a number below it. */
const ORDER = 2n ** 252n + 27742317777372353535851937790883648493n;
/** What PKCS #8 puts in front of the 32 secret bytes of an ed25519 key. */
const PKCS8 = Buffer.from("302e020100300506032b657004220420", "hex");

/** The bytes of base58 text, when there are exactly 64 of them. */
function bytes64(text: string): Buffer | null {
  const value = [...text].reduce((sum, char) => sum * 58n + BigInt(ALPHABET.indexOf(char)), 0n);
  const hex = value === 0n ? "" : value.toString(16);
  const zeros = /^1*/.exec(text)![0].length;
  return zeros + Math.ceil(hex.length / 2) === 64 ? Buffer.from(hex.padStart(128, "0"), "hex") : null;
}

/**
 * A private key is 32 secret bytes and the public key that belongs to them. A signature has the same length, but its second
 * half is another number, so deriving the public key tells them apart. A second half that is too large for a signature is
 * refused without that: it can be a real key with a damaged public half, which some wallets still accept.
 */
function isSecretKey(text: string): boolean {
  const bytes = bytes64(text);
  if (!bytes) return false;
  const second = bytes.subarray(32);
  if (BigInt(`0x${Buffer.from(second).reverse().toString("hex")}`) >= ORDER) return true;
  const key = createPrivateKey({ key: Buffer.concat([PKCS8, bytes.subarray(0, 32)]), format: "der", type: "pkcs8" });
  // The public key is the end of its SPKI form.
  return createPublicKey(key).export({ format: "der", type: "spki" }).subarray(-32).equals(second);
}

export function hasNearPrivateKey(text: string): boolean {
  return OTHER_PRIVATE_KEY.test(text) || [...new Set([...text.matchAll(ED25519_64)].map((match) => match[1]!))].some(isSecretKey);
}

/** Seed words come in fixed numbers and all from one list. An ordinary sentence of that length has a word that is not on it. */
export function isNearSeedPhrase(words: unknown[]): boolean {
  return [12, 15, 18, 21, 24].includes(words.length) && words.every((word) => typeof word === "string" && BIP39_WORDS.has(word.toLowerCase()));
}
