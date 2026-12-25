import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BIP39_WORDS } from "../src/bip39.js";
import { hasNearPrivateKey, isNearSeedPhrase } from "../src/near-secrets.js";

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes: Buffer): string {
  let value = BigInt(`0x${bytes.toString("hex")}`);
  let text = "";
  for (; value > 0n; value /= 58n) text = ALPHABET[Number(value % 58n)]! + text;
  return "1".repeat(bytes.findIndex((byte) => byte !== 0)) + text;
}

describe("NEAR keys and signatures", () => {
  it("are told apart, although both are 64 bytes", () => {
    for (let i = 0; i < 50; i++) {
      const { privateKey, publicKey } = generateKeyPairSync("ed25519");
      const secret = privateKey.export({ format: "der", type: "pkcs8" }).subarray(-32);
      const open = publicKey.export({ format: "der", type: "spki" }).subarray(-32);
      const [key, signature] = [Buffer.concat([secret, open]), sign(null, Buffer.from([i]), privateKey)].map((bytes) => `ed25519:${base58(bytes)}`) as [string, string];
      expect(hasNearPrivateKey(`{"signature":"${key}"}`)).toBe(true);
      expect(hasNearPrivateKey(`{"signature":"${signature}"}`)).toBe(false);
      expect(hasNearPrivateKey(`${signature} ${key}`)).toBe(true);
      expect(hasNearPrivateKey(`ed25519:${base58(open)}`)).toBe(false);
      // A public half that no signature can have is refused, whether it belongs to the key or not.
      expect(hasNearPrivateKey(`ed25519:${base58(Buffer.concat([secret, Buffer.alloc(32, 255)]))}`)).toBe(true);
    }
    // Zeros in front are ones in base58, and count as bytes.
    expect(hasNearPrivateKey(`ed25519:${base58(Buffer.concat([Buffer.alloc(8), Buffer.alloc(56, 255)]))}`)).toBe(true);
  });
});

describe("ML-DSA keys and signatures", () => {
  it("are told apart by their length", () => {
    const text = (size: number, fill: number) => `ml-dsa-65:${fill === 0 ? "1".repeat(size) : base58(Buffer.alloc(size, fill))}`;
    for (const fill of [0, 1, 201, 255]) expect([1952, 3309, 4031, 4032].map((size) => hasNearPrivateKey(`{"signature":"${text(size, fill)}"}`))).toEqual([false, false, false, true]);
    expect(text(3309, 201).length).toBeGreaterThan(4500);
    expect(hasNearPrivateKey(`${text(3309, 201)} ${text(4032, 201)}`)).toBe(true);
    // A key with something behind it is still a key.
    expect(hasNearPrivateKey(`${text(4032, 201)}${"z".repeat(2000)}`)).toBe(true);
  });
});

describe("NEAR seed phrases", () => {
  it("are words of BIP-39 in one of its lengths", () => {
    const words = [...BIP39_WORDS];
    for (const count of [12, 15, 18, 21, 24]) {
      expect(isNearSeedPhrase(words.slice(100, 100 + count))).toBe(true);
      expect(isNearSeedPhrase(words.slice(100, 100 + count).map((word) => word.toUpperCase()))).toBe(true);
      expect(isNearSeedPhrase([...words.slice(100, 99 + count), "with"])).toBe(false);
    }
    expect(isNearSeedPhrase(words.slice(0, 13))).toBe(false);
    expect(isNearSeedPhrase("please sign this message with your wallet and log into our app".split(" "))).toBe(false);
  });

  it("are checked with the same list as in the API", () => {
    const list = (path: string) => readFileSync(new URL(path, import.meta.url), "utf8").match(/[a-z]{3,8}(?=[a-z ]* ['"])/g);
    expect(BIP39_WORDS.size).toBe(2048);
    expect(list("../../api/src/near/bip39.ts")).toEqual(list("../src/bip39.ts"));
    expect(list("../src/bip39.ts")).toEqual([...BIP39_WORDS]);
  });
});
