import { describe, expect, it, vi } from "vitest";
import { listOtherApprovals, lookupPolicy, OTHER_CHAINS, type OtherChain } from "../src/api.js";

const OWNERS: Record<OtherChain, string> = {
  solana: "GmaDrppBC7P5ARKV8g3djiwP89vz1jLK23V2GBjuAEGB", starknet: "0x1234", sui: "0xabc", tron: "TGkWdpawVNfeset3P6uTBbLaPY7nZVZvXY",
  ton: "UQAqbua3_0G_7K_jgzhjJceolfT-TONGsY65wUoBUtZinP1w", near: "alice.near", stellar: "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57",
};
const report = (chain: string) => ({
  chain, owner: "x", model: "how it works", summary: { total: 1, risky: 1 }, sources: { node: "ok", goplus: "not_covered" }, partial: false, notes: [], updatedAt: "now", killSwitch: { ids: ["key:1"], count: 1 }, all: { ids: ["key:1"], count: 1 },
  approvals: [{ id: "key:1", kind: "access_key", token: null, spender: "ed25519:abc", scope: "Calls app.near", amount: null, unlimited: true, risk: "medium", reasons: [{ code: "NEAR_KEY_NO_ALLOWANCE", severity: "warn", message: "m" }], revoke: { type: "near_delete_key" }, secret: "dropped" }],
});
const answer = (body: unknown) => vi.fn(async (_url: string) => Response.json(body));
const options = (fetchMock: ReturnType<typeof answer>) => ({ fetch: fetchMock as never, baseUrl: "https://api.test" });

describe("approvals on the other chains", () => {
  it.each(OTHER_CHAINS)("asks for %s by name and returns the known fields", async (chain) => {
    const fetchMock = answer(report(chain));
    const result = await listOtherApprovals(OWNERS[chain], chain, options(fetchMock));
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://api.test/approvals/${chain}/${encodeURIComponent(OWNERS[chain])}`);
    expect(result).toMatchObject({ chain, model: "how it works", approvals: [{ id: "key:1", revoke: { type: "near_delete_key" } }] });
    expect(JSON.stringify(result)).not.toContain("dropped");
  });

  it("sends nothing for an address of another chain, or for a secret", async () => {
    const fetchMock = answer({});
    for (const [chain, owner] of [
      ["solana", "alice.near"], ["near", "ed25519:3D4YudUahN1nawWogh8pAKSj92sUNMdbZGjn7kERKzYoTy8tnFQuwoGUC51DowKqorvkr2pytJSnwuSbsNVfqygr"], ["stellar", "SAKICEVQLYWGSOJS4WW7HZJWAHZVEEBS527LHK5V4MLJALYKICQCJXMW"],
      ["tron", "0x12"], ["ton", "x"], ["sui", "sui"], ["starknet", ""], ["near", "word ".repeat(12).trim()],
    ] as const) await expect(listOtherApprovals(owner, chain, options(fetchMock))).rejects.toThrow(/not an address/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refuses an answer in another shape or for another chain", async () => {
    await expect(listOtherApprovals("alice.near", "near", options(answer(report("sui"))))).rejects.toThrow(/expected shape/);
    await expect(listOtherApprovals("alice.near", "near", options(answer({ ...report("near"), approvals: [{ id: 1 }] })))).rejects.toThrow(/expected shape/);
  });
});

describe("policies on the other chains", () => {
  const policy = (chain: string) => ({
    agent: "0:abc", chain, native: { symbol: "GRAM", unit: "nanograms", decimals: 9 }, hash: "0x1", owner: null, nonce: 2, updatedAt: "now",
    policy: { maxValuePerTx: "5", dailyCap: null, allowlist: ["alice.near"], blocklist: [], denyUnlimitedApprovals: true },
  });

  it.each(OTHER_CHAINS)("reads one on %s", async (chain) => {
    const fetchMock = answer(policy(chain));
    const result = await lookupPolicy(OWNERS[chain], chain, options(fetchMock));
    expect(fetchMock.mock.calls[0]![0]).toBe(`https://api.test/policy/${chain}/${encodeURIComponent(OWNERS[chain])}`);
    expect(result).toMatchObject({ chain, native: { unit: "nanograms" }, policy: { maxValuePerTx: "5" } });
    expect(result.chainId).toBeUndefined();
  });

  it("refuses a policy of another chain", async () => {
    await expect(lookupPolicy("alice.near", "near", options(answer(policy("sui"))))).rejects.toThrow(/expected shape/);
    await expect(lookupPolicy("alice.near", "bitcoin", options(answer({})))).rejects.toThrow(/chainId must be/);
  });
});
