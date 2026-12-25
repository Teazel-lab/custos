import { describe, expect, it } from "vitest";
import { hasStellarSecret } from "../src/stellar-secrets.js";

/** The seed of a test account that controls nothing. */
const SEED = "SAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC5MY";
const WALLET = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";

describe("Stellar secrets", () => {
  it("finds a seed, also inside other text", () => {
    for (const text of [SEED, ` ${SEED}\n`, `my seed: ${SEED}.`, `A${SEED}B`, `${SEED}${SEED}`]) expect(hasStellarSecret(text), text).toBe(true);
    expect(hasStellarSecret("abandon ability able about above absent absorb abstract absurd abuse access accident")).toBe(true);
  });

  it("takes nothing else for a seed", () => {
    for (const text of [
      "", WALLET, "MCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYAAAAAAAAAAAAUWOC", "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L", "AAAAAgAAAACKiOPddAnxlf1S2y08ul1yymcJvx2UEhvzdIgBtA9vXAAAAGQAAAAAAAATiQAAAAAAAAAAAAAAAQAAAAAAAAABAAAAAIE5dw6ofRdfVqNUZsNMfszLjYqRtO43ol32D1uPybOUAAAAAAAAAAAAmJaAAAAAAAAAAAA=", `S${WALLET.slice(1)}`, SEED.toLowerCase(), SEED.slice(0, 55), `${SEED.slice(0, 55)}${SEED.endsWith("A") ? "B" : "A"}`, `S${"A".repeat(300)}`, "ab".repeat(32),
      "please sign this message with your wallet and log into our app",
    ]) expect(hasStellarSecret(text), text.slice(0, 60)).toBe(false);
  });

  it("is quick with text that only looks like many seeds", () => {
    const start = performance.now();
    for (const text of ["S".repeat(64_000), "SA".repeat(32_000), "SASBSCSDSAA".repeat(5_800)]) expect(hasStellarSecret(text)).toBe(false);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(hasStellarSecret(`${"SA".repeat(20_000)}${SEED}${"SD".repeat(9_000)}`)).toBe(true);
  });

  it("never fires on random base64, which signatures and transactions are", () => {
    for (let i = 0; i < 200; i++) expect(hasStellarSecret(Buffer.from(crypto.getRandomValues(new Uint8Array(3_000))).toString("base64"))).toBe(false);
  });
});
