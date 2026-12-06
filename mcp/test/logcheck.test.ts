import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { PRODUCTION_API_URL } from "../src/api.js";
import { keccak256 } from "../src/keccak.js";
import * as local from "../src/logcheck.js";
import { createServer } from "../src/server.js";

const WALLET = "0xb35d6f2dcf3c193a575f77b10b2b75dac342f516";
const TO = "0x0000000000000000000000000000000000000002";
const HUB = "0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945";
// Reference value from foundry: `cast abi-encode` + `cast keccak`.
const REFERENCE_HASH = "0xd8e51b5afaafc80919b078f39d77e7eb384a7c0e45a04eea55afccba1d8fd557";
const TX = { chainId: 56, from: WALLET, to: TO, data: "0x095ea7b3", value: "0" };
const STATUS = {
  address: WALLET, chainId: 56, hasAgentId: true, handle: "teazel.ai", isProtected: true,
  checkCount: 0, degraded: false, nextStep: "Protected.",
};

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

async function session(status: () => Response | Promise<Response>) {
  const paths: string[] = [];
  const fetchMock = vi.fn(async (url: string) => {
    paths.push(url.slice(PRODUCTION_API_URL.length));
    return status();
  });
  const client = new Client({ name: "custos-test", version: "0.0.0" });
  const server = createServer({ fetch: fetchMock as unknown as typeof fetch, baseUrl: PRODUCTION_API_URL });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  const call = async (args: Record<string, unknown>) =>
    await client.callTool({ name: "custos_log_check", arguments: args }) as ToolResult;
  return { paths, call };
}

describe("keccak256 and calldata", () => {
  it("matches the known vectors and derives the selector", () => {
    expect(keccak256(new Uint8Array())).toBe("0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
    expect(keccak256(new TextEncoder().encode("abc"))).toBe("0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45");
    expect(keccak256(new TextEncoder().encode("logCheck(bytes32,uint8)")).slice(0, 10)).toBe(local.LOG_CHECK_SELECTOR);
  });

  it("encodes selector, txHash, and a padded verdict", () => {
    const hash = "0x" + "ab".repeat(32);
    expect(local.logCheckCalldata(hash, 2)).toBe("0xdbfe3d6e" + "ab".repeat(32) + "0".repeat(63) + "2");
  });

  it("hashes the exact reviewed transaction, as abi.encode would", () => {
    const tx = { chainId: 56 as const, from: WALLET, to: TO, data: "0x095ea7b3", value: 0n };
    expect(local.reviewedTxHash(tx)).toBe(REFERENCE_HASH);
    expect(local.reviewedTxHash({ ...tx, value: 1n })).not.toBe(REFERENCE_HASH);
    expect(local.reviewedTxHash({ ...tx, data: "0x" })).not.toBe(REFERENCE_HASH);
  });

  it("maps verdicts, and an incomplete safe is a warn", () => {
    expect(local.verdictCode("safe", true)).toBe(0);
    expect(local.verdictCode("safe", false)).toBe(1);
    expect(local.verdictCode("warn", true)).toBe(1);
    expect(local.verdictCode("danger", false)).toBe(2);
  });
});

describe("hosted and stdio copies", () => {
  it("have the same constants, text, hashes, and payloads", async () => {
    // Not a static import: the API is outside this package's tsconfig.
    const logPath = "../../api/src/logcheck";
    const keccakPath = "../../api/src/keccak";
    const hosted = await import(/* @vite-ignore */ logPath) as typeof local & { buildPayload: (...args: unknown[]) => unknown };
    const hostedKeccak = await import(/* @vite-ignore */ keccakPath) as { keccak256: typeof keccak256 };
    for (const name of ["LOG_CHECK_SELECTOR", "VERDICT_CODES", "LOG_CHECK_SAFETY", "LOG_CHECK_NOTE", "LOG_CHECK_DESCRIPTION", "BAW_EXECUTE"] as const) {
      expect(local[name]).toEqual(hosted[name]);
    }
    for (const length of [0, 1, 31, 32, 135, 136, 137, 300]) {
      const bytes = Uint8Array.from({ length }, (_, i) => (i * 7) % 256);
      expect(keccak256(bytes)).toBe(hostedKeccak.keccak256(bytes));
    }
    const tx = { chainId: 56 as const, from: WALLET, to: TO, data: "0x" + "11".repeat(70), value: 10n ** 18n };
    expect(local.reviewedTxHash(tx)).toBe(hosted.reviewedTxHash(tx));
    for (const activated of [true, false, null]) {
      for (const [verdict, complete] of [["safe", true], ["safe", false], ["warn", true], ["danger", true]] as const) {
        expect(local.logCheckPayload(tx, verdict, complete, activated)).toEqual(
          hosted.buildPayload(tx, verdict, hosted.verdictCode(verdict, complete), hosted.reviewedTxHash(tx), activated),
        );
      }
    }
  });

  it("say execute may submit at once, and never that the Binance app will confirm", () => {
    const ready = local.logCheckPayload({ chainId: 56, from: WALLET, to: TO, data: "0x", value: 0n }, "safe", true, true).instructions;
    for (const text of [local.LOG_CHECK_DESCRIPTION, local.LOG_CHECK_SAFETY, ready]) {
      expect(text).toContain(
        "`execute` may submit the transaction immediately — the user's explicit yes to the preview is the final approval; the Binance app may also ask them to confirm.",
      );
      expect(text).not.toMatch(/confirms? in the Binance app|must confirm|own wallet/);
    }
    expect(local.LOG_CHECK_SAFETY).toMatch(/Never run execute without/);
    expect(local.LOG_CHECK_SAFETY).toMatch(/value is always 0/);
  });

  it("are documented in the skill and the READMEs", () => {
    for (const file of ["../../skill/custos/SKILL.md", "../../README.md", "../README.md"]) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const part of ["custos_log_check", "logCheck(bytes32 txHash, uint8 verdict)", "keccak256(abi.encode(uint256 chainId, address from, address to, bytes data, uint256 value))"]) {
        expect(text).toContain(part);
      }
      expect(text).not.toMatch(/confirms? in the Binance app/);
    }
  });
});

describe("custos_log_check", () => {
  it("returns the transaction, txHash, and baw command for an activated wallet", async () => {
    const { call, paths } = await session(() => Response.json(STATUS));
    const result = await call({ ...TX, verdict: "safe" });
    expect(result.isError).toBeUndefined();
    const data = local.logCheckCalldata(REFERENCE_HASH, 0);
    expect(result.structuredContent).toMatchObject({
      activated: true, to: HUB, chainId: 56, value: "0", data, txHash: REFERENCE_HASH, verdict: "safe", verdictCode: 0,
      baw: `baw contract-call preview --binanceChainId 56 --from ${WALLET} --to ${HUB} --value 0 --inputData ${data} --json`,
      bawExecute: "baw contract-call execute --requestId <requestId from preview> --json",
    });
    expect(paths).toEqual([`/status/${WALLET}`]);
  });

  it("records an incomplete safe as warn", async () => {
    const { call } = await session(() => Response.json(STATUS));
    const result = await call({ ...TX, verdict: "safe", complete: false });
    expect(result.structuredContent).toMatchObject({ verdictCode: 1 });
    expect(String(result.structuredContent?.data).endsWith("1".padStart(64, "0"))).toBe(true);
  });

  it("returns no transaction for a wallet that is not activated", async () => {
    const { call } = await session(() => Response.json({ ...STATUS, isProtected: false }));
    const result = await call({ ...TX, verdict: "warn" });
    expect(result.structuredContent?.activated).toBe(false);
    for (const key of ["to", "data", "baw", "bawExecute"]) expect(result.structuredContent).not.toHaveProperty(key);
    expect(String(result.structuredContent?.instructions)).toContain("custos_activate");
  });

  it("fails open, and says so, when the status lookup fails", async () => {
    for (const status of [() => Response.json({ error: "boom" }, { status: 503 }), () => Response.json(null)]) {
      const { call } = await session(status);
      const result = await call({ ...TX, verdict: "danger" });
      expect(result.structuredContent).toMatchObject({ activated: null, verdictCode: 2 });
      expect(String(result.structuredContent?.message)).toContain("could not be read");
      expect(result.structuredContent?.data).toBeDefined();
    }
  });

  it("refuses other chains, unknown fields, secrets, and bad input without a network call", async () => {
    const { call, paths } = await session(() => Response.json(STATUS));
    const text = async (args: Record<string, unknown>) => {
      try {
        const result = await call(args);
        expect(result.isError).toBe(true);
        return result.content[0]?.text ?? "";
      } catch (err) {
        return String(err);
      }
    };
    expect(await text({ ...TX, chainId: 8453, verdict: "safe" })).toContain("chainId 56");
    expect(await text({ ...TX, chainId: 97, verdict: "safe" })).toContain("chainId 56");
    expect(await text({ ...TX, verdict: "safe", privateKey: "0x1" })).toMatch(/Unrecognized|unknown|privateKey/i);
    expect(await text({ ...TX, verdict: "safe", extra: 1 })).toMatch(/Unrecognized|extra/i);
    expect(await text({ ...TX, verdict: "green" })).toMatch(/verdict/i);
    expect(await text({ ...TX })).toMatch(/verdict/i);
    expect(await text({ ...TX, verdict: "safe", from: "0x12" })).toMatch(/from/);
    expect(await text({ ...TX, verdict: "safe", from: "0x" + "0".repeat(40) })).toContain("zero address");
    expect(await text({ ...TX, verdict: "safe", value: "0x" + "f".repeat(65) })).toContain("out of range");
    expect(paths).toEqual([]);
  });

  it("has no input that takes a key, a seed, or a pairing code", async () => {
    const { call } = await session(() => Response.json(STATUS));
    void call;
    const source = readFileSync(new URL("../src/server.ts", import.meta.url), "utf8");
    const block = /const logCheckInput = z\.object\(\{[\s\S]*?\}\)\.strict\(\);/.exec(source)?.[0] ?? "";
    expect(block).toContain(".strict()");
    const fields = [...block.matchAll(/^ {2}(\w+):/gm)].map((match) => match[1]);
    expect(fields).toEqual(["chainId", "from", "to", "data", "value", "verdict", "complete"]);
  });
});
