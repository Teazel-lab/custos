import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HANDLE_NOTICE } from "../src/activate.js";
import { PRODUCTION_API_URL } from "../src/api.js";
import { createServer } from "../src/server.js";

const FROM = "0x0000000000000000000000000000000000000001";
const TO = "0x0000000000000000000000000000000000000002";

interface ToolResult {
  isError?: boolean;
  content: { type: string; text?: string }[];
  structuredContent?: Record<string, unknown>;
}

async function connect(fetchImpl: typeof fetch) {
  const client = new Client({ name: "custos-test", version: "0.0.0" });
  const server = createServer({ fetch: fetchImpl, baseUrl: PRODUCTION_API_URL });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return {
    client,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("stdio tools", () => {
  describe("drainer checks", () => {
    const FRIEND = "0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045";
    const POISON = "0xd8da111111111111111111111111111111116045";
    const lookalikes = [{ address: POISON, lookalikeOf: FRIEND.toLowerCase(), role: "recipient", matchingStart: 4, matchingEnd: 4 }];
    const answer = {
      verdict: "danger", score: 30, complete: true, providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
      reasons: [{ code: "address_lookalike", severity: "danger", message: "Looks like it." }], explanation: "Verdict: danger.", lookalikes,
    };
    const evm = { chainId: 8453, from: FROM, to: TO, data: "0x", value: "0" };
    /** Calls a tool and returns its result with the body that was sent to the API. */
    async function call(name: string, args: Record<string, unknown>, extra: object = {}) {
      const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({ ...answer, ...extra }));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
        const init = fetchMock.mock.calls[0]?.[1];
        return { result, sent: init ? JSON.parse(String(init.body)) as Record<string, unknown> : null };
      } finally {
        await session.close();
      }
    }

    it("lists the new optional fields", async () => {
      const session = await connect(vi.fn());
      try {
        const { tools } = await session.client.listTools();
        const [check, signature] = ["custos_check", "custos_check_signature"].map((name) => tools.find((tool) => tool.name === name));
        expect(Object.keys(check?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["authorizationList", "recentAddresses", "knownAddresses"]));
        expect(Object.keys(signature?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["authorization", "recentAddresses", "knownAddresses"]));
        expect(check?.inputSchema.required ?? []).toEqual([]);
        expect(signature?.inputSchema.required).toEqual(["chainId", "method"]);
        expect(check?.description).toContain("authorizationList when the transaction has one");
        // The hosted tool says the same about the new fields.
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const poisoning = /For an EVM, Solana, Tron, TON, NEAR or Stellar check you may add recentAddresses[^"']*/.exec(check?.description ?? "")?.[0].split(". Custos then")[0] ?? "missing";
        expect(hosted).toContain(poisoning);
      } finally {
        await session.close();
      }
    });

    it("sends authorizations on without their signature, and returns the lookalikes", async () => {
      const { result, sent } = await call("custos_check", {
        ...evm, authorizationList: [{ address: TO, chainId: 0, nonce: "0x1", r: "0x1", s: "0x2", yParity: 0 }, { contractAddress: TO }],
        recentAddresses: [FRIEND, 5, null, "friend.eth"], knownAddresses: [],
      });
      expect(result.isError).toBeUndefined();
      expect(sent).toEqual({ ...evm, authorizationList: [{ address: TO, chainId: 0, nonce: "0x1" }, { contractAddress: TO }], recentAddresses: [FRIEND, "friend.eth"], knownAddresses: [] });
      expect(result.structuredContent?.lookalikes).toEqual(lookalikes);
    });

    it("sends the same request as before without the new fields, and drops a malformed detail", async () => {
      const { result, sent } = await call("custos_check", evm, { lookalikes: [{ address: 5 }, null] });
      expect(sent).toEqual(evm);
      expect(result.structuredContent).not.toHaveProperty("lookalikes");
    });

    it("takes known addresses with a Solana transaction, and not with Starknet", async () => {
      const solana = { chain: "solana", transaction: "AAAA", signer: "4uQeVj5tqViQh7yWWGStvkEG1Zmhx6uasJtWCJziofM" };
      expect((await call("custos_check", { ...solana, recentAddresses: ["8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"] })).sent).toEqual({ ...solana, recentAddresses: ["8qbHbw2BbbTHBW1sbeqakYXVKRQM8Ne7pLK7m6CVfeR"] });
      const starknet = await call("custos_check", { chain: "starknet", account: "0x1", calls: [{ contract_address: "0x2", entrypoint: "x", calldata: [] }], recentAddresses: [] });
      expect(starknet.result.isError).toBe(true);
      expect(starknet.sent).toBeNull();
    });

    it("sends an EIP-7702 authorization to the signature check", async () => {
      const details = { chainId: 8453, signature: { method: "wallet_signAuthorization", kind: "eip7702_authorization", recognized: true } };
      const base = { chainId: 8453, from: FROM, method: "wallet_signAuthorization" };
      for (const authorization of [{ address: TO, chainId: 8453, nonce: 1 }, "0x05d7"]) {
        const { result, sent } = await call("custos_check_signature", { ...base, authorization, recentAddresses: [FRIEND] }, details);
        expect(result.isError).toBeUndefined();
        expect(sent).toEqual({ ...base, authorization, recentAddresses: [FRIEND] });
        expect(result.structuredContent?.lookalikes).toEqual(lookalikes);
      }
    });

    it("refuses malformed input before anything is sent", async () => {
      const signature = { chainId: 8453, method: "eth_signAuthorization" };
      for (const [name, args] of [
        ["custos_check", { ...evm, authorizationList: "x" }],
        ["custos_check", { ...evm, authorizationList: [{}] }],
        ["custos_check", { ...evm, authorizationList: [{ address: "0x12" }] }],
        ["custos_check", { ...evm, authorizationList: [{ address: TO, chainId: -1 }] }],
        ["custos_check", { ...evm, authorizationList: [{ address: TO, privateKey: "x" }] }],
        ["custos_check", { ...evm, authorizationList: new Array(17).fill({ address: TO }) }],
        ["custos_check", { ...evm, recentAddresses: FRIEND }],
        ["custos_check_signature", signature],
        ["custos_check_signature", { ...signature, authorization: { address: TO, r: "0x1", s: "0x2" } }],
        ["custos_check_signature", { ...signature, authorization: { address: TO }, message: "hi" }],
        ["custos_check_signature", { chainId: 8453, method: "personal_sign", message: "hi", authorization: { address: TO } }],
      ] as [string, Record<string, unknown>][]) {
        const { result, sent } = await call(name, args);
        expect(result.isError, JSON.stringify(args)).toBe(true);
        expect(sent).toBeNull();
        expect(result.content[0]?.text).not.toContain("privateKey");
      }
    });
  });

  it("returns the pre-sign instructions from initialize", async () => {
    const session = await connect(vi.fn());
    try {
      const instructions = session.client.getInstructions() ?? "";
      for (const phrase of ["Call custos_check before preparing, signing or broadcasting", "BSC, 56", "Base (8453)", "Ethereum (1)", "Arbitrum One (42161)", "Polygon (137)", "Arc (5042)", "HyperEVM (999)", "Avalanche (43114)", "Optimism (10)", "World Chain (480)", "peaq (3338)", "Solana", "Starknet", "Sui", "setApprovalForAll", "danger", "warn", "unchecked", "Never send a private key", "Use custos_activate only if the user asks.", "you can offer custos_log_check; call it only after a yes.", "get explicit user consent", "custos_check_signature", "chain solana: transaction, signer", "starknet: account, calls", "sui: transaction, sender", "Tron", "tron: transaction", "TON", "ton: transaction", "NEAR", "near: transaction", "Stellar", "stellar: transaction, signer", "do not sign or submit", "times out"]) {
        expect(instructions).toContain(phrase);
      }
      // The wording for the other chains stays as it was before Tron, which adds 25 characters to the 1,199, TON, which adds 23, NEAR, which adds 25, and Stellar, which adds 39.
      for (const phrase of ["On danger: do not sign or submit; say why. Danger stands even when complete is false.", "On warn, or complete false: show it; get an explicit yes.", "Safe still needs wallet confirmation.", "times out or is rate limited", "recheck on change", "(approve, permit, setApprovalForAll)"]) {
        expect(instructions).toContain(phrase);
      }
      expect(instructions.length).toBeLessThanOrEqual(1311);
      // The hosted server keeps its own copy of the same text.
      const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
      const block = /const PRESIGN_INSTRUCTIONS =\n([\s\S]*?)\n\n/.exec(hosted)?.[1] ?? "";
      expect([...block.matchAll(/^ +(['"])(.*)\1(?: \+)?$/gm)].map((match) => match[2]).join("")).toBe(instructions);
    } finally {
      await session.close();
    }
  });

  it("lists the ten tools", async () => {
    const session = await connect(vi.fn());
    try {
      const listed = await session.client.listTools();
      expect(listed.tools.map((tool) => tool.name).sort()).toEqual(["custos_activate", "custos_check", "custos_check_signature", "custos_get_policy", "custos_get_reputation", "custos_list_approvals", "custos_log_check", "custos_report", "custos_scan_token", "custos_status"]);
      const check = listed.tools.find((tool) => tool.name === "custos_check");
      expect(check?.description).toContain("Danger stands even when complete is false: do not sign, and tell the owner.");
      expect(check?.description).toMatch(/^Call this before preparing, signing, or broadcasting/);
      expect(check?.description).toContain("The verdict is safe, warn, or danger. On danger, do not sign.");
      expect(check?.description).toContain("On warn, warn the user and get explicit confirmation.");
      const activate = listed.tools.find((tool) => tool.name === "custos_activate");
      for (const phrase of ['"custos activate"', '"activate custos"', '"/custos activate"', "call this tool. This call is read-only", "follow the client's normal approval rules", HANDLE_NOTICE]) {
        expect(activate?.description).toContain(phrase);
      }
      expect(listed.tools.find((tool) => tool.name === "custos_status")?.description).toContain(HANDLE_NOTICE);
    } finally {
      await session.close();
    }
  });

  it("returns the check verdict through the MCP client", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      verdict: "danger",
      score: 30,
      complete: true,
      providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
      reasons: [{ code: "honeypot", severity: "danger", message: "Token looks like a honeypot." }],
      simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
      explanation: "Verdict: danger. Token looks like a honeypot.",
      checkedAt: "2026-11-26T00:00:00.000Z",
    }));
    const session = await connect(fetchMock);
    try {
      const result = await session.client.callTool({
        name: "custos_check",
        arguments: { chainId: 8453, from: FROM, to: TO, data: "0x", value: "0" },
      }) as ToolResult;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        verdict: "danger",
        complete: true,
        providers: { honeypot: "answered" },
      });
      expect(result.structuredContent?.reasons).toEqual([
        { code: "honeypot", severity: "danger", message: "Token looks like a honeypot." },
      ]);
      expect(fetchMock).toHaveBeenCalledOnce();
    } finally {
      await session.close();
    }
  });

  describe("Solana", () => {
    const SIGNER = "11111111111111111111111111111112";
    const TX = "AQAAAA==";
    const reply = () => Response.json({
      verdict: "safe",
      score: 100,
      complete: true,
      providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
      reasons: [],
      simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
      explanation: "Verdict: safe.",
      checkedAt: "2026-12-17T00:00:00.000Z",
    });

    it("accepts the Solana shape and posts exactly chain, transaction and signer", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => reply());
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "solana", transaction: TX, signer: SIGNER } }) as ToolResult;
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({ verdict: "safe", providers: { scamSniffer: "skipped" } });
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ chain: "solana", transaction: TX, signer: SIGNER });
      } finally {
        await session.close();
      }
    });

    it("lists the Solana fields and mentions Solana in the description and instructions", async () => {
      const session = await connect(vi.fn());
      try {
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        expect(Object.keys(check?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(["chainId", "chain", "transaction", "signer"]));
        expect(check?.description).toContain("Solana");
        expect(session.client.getInstructions()).toContain("Solana");
      } finally {
        await session.close();
      }
    });

    it("rejects a mixed or incomplete Solana call before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const args of [
          { chain: "solana", transaction: TX, signer: SIGNER, from: FROM },
          { chain: "solana", transaction: TX },
          { chain: "solana", transaction: "not base64!", signer: SIGNER },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError).toBe(true);
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });

    it("refuses chainId solana on the EVM-only tools with a plain message", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "solana" }],
          ["custos_report", { address: FROM, chainId: "solana" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError).toBe(true);
          expect(result.content[0]?.text).toContain("Solana is only supported by custos_check, custos_list_approvals and custos_get_policy. This tool works on EVM chains only.");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("Starknet", () => {
    const ACCOUNT = "0xacc0";
    const CALL = { contract_address: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d", entrypoint: "approve", calldata: ["0xbad1", "1000", "0x0"] };
    const good = { chain: "starknet", account: ACCOUNT, calls: [CALL] };

    it("accepts the Starknet shape and posts exactly chain, account and calls", async () => {
      // The API's Starknet answer has extra fields (chain, account, coverage). The tool returns only its own.
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({
        chain: "starknet", account: ACCOUNT, verdict: "warn", score: 70, complete: false,
        providers: { goplus: "skipped", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
        reasons: [{ code: "approval", severity: "warn", message: "Allowance.", explanation: "This lets 0x0000 spend." }],
        simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
        coverage: { simulation: "ok", unchecked: [], notes: [] },
        explanation: "Verdict: warn.", summary: "Check it.", checkedAt: "2026-12-23T00:00:00.000Z",
      }));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        const result = await session.client.callTool({ name: "custos_check", arguments: good }) as ToolResult;
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false, summary: "Check it." });
        expect(result.structuredContent).not.toHaveProperty("coverage");
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(good);
      } finally {
        await session.close();
      }
    });

    it("lists the Starknet fields beside the EVM and Solana ones", async () => {
      const session = await connect(vi.fn());
      try {
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        const properties = (check?.inputSchema.properties ?? {}) as Record<string, { enum?: string[]; items?: { required?: string[] } }>;
        expect(Object.keys(properties)).toEqual(expect.arrayContaining(["chainId", "chain", "transaction", "signer", "account", "calls"]));
        expect(properties.chain?.enum).toEqual(["solana", "starknet", "sui", "tron", "ton", "near", "stellar"]);
        expect(properties.calls?.items?.required).toEqual(["contract_address", "entrypoint", "calldata"]);
        expect(check?.description).toContain("Starknet");
      } finally {
        await session.close();
      }
    });

    it("rejects a mixed or incomplete Starknet call before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const args of [
          { ...good, from: FROM },
          { ...good, signer: "11111111111111111111111111111112" },
          { chain: "starknet", account: ACCOUNT },
          { chain: "starknet", calls: [CALL] },
          { ...good, account: "0x0" },
          { ...good, calls: [] },
          { ...good, calls: new Array(21).fill(CALL) },
          { ...good, calls: [{ ...CALL, extra: "1" }] },
          { ...good, calls: [{ ...CALL, calldata: ["zz"] }] },
          { chain: "solana", account: ACCOUNT, calls: [CALL] },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });

    it("refuses chainId starknet on the EVM-only tools with a plain message", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "starknet" }],
          ["custos_get_reputation", { address: FROM, chainId: "starknet" }],
          ["custos_report", { address: FROM, chainId: "starknet" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on Starknet yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("custos_check_signature", () => {
    const TYPED = { types: { Permit: [{ name: "spender", type: "address" }] }, domain: { chainId: 1 }, primaryType: "Permit", message: { spender: TO } };
    const ANSWER = {
      chainId: 1, verdict: "danger", score: 30, complete: true,
      providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
      reasons: [{ code: "unlimited_approval", severity: "danger", message: "Unlimited token allowance.", explanation: "This gives 0x0000…0002 unlimited access." }],
      signature: { method: "eth_signTypedData_v4", kind: "erc2612_permit", recognized: true, permissions: [{ token: TO, spender: TO, unlimited: true }], deadline: null },
      explanation: "Verdict: danger.", summary: "Danger: do not sign this.", checkedAt: "2026-12-23T00:00:00.000Z",
    };
    const call = async (fetchMock: typeof fetch, args: Record<string, unknown>) => {
      const session = await connect(fetchMock);
      try {
        return await session.client.callTool({ name: "custos_check_signature", arguments: args }) as ToolResult;
      } finally {
        await session.close();
      }
    };

    it("posts typed data or a message to /check-signature and returns what was decoded", async () => {
      const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(ANSWER));
      const result = await call(fetchMock as typeof fetch, { chainId: 1, from: FROM, method: "eth_signTypedData_v4", typedData: TYPED });
      expect(result.isError).toBeUndefined();
      expect(fetchMock.mock.calls[0]?.[0]).toBe(`${PRODUCTION_API_URL}/check-signature`);
      expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({ chainId: 1, from: FROM, method: "eth_signTypedData_v4", typedData: TYPED });
      expect(result.structuredContent).toMatchObject({ verdict: "danger", complete: true, summary: ANSWER.summary, signature: ANSWER.signature });
      await call(fetchMock as typeof fetch, { chainId: 1, method: "personal_sign", message: "Hello" });
      expect(JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body))).toEqual({ chainId: 1, method: "personal_sign", message: "Hello" });
    });

    it("is read-only and has the same description as the hosted tool", async () => {
      const session = await connect(vi.fn());
      try {
        const tool = (await session.client.listTools()).tools.find((item) => item.name === "custos_check_signature");
        expect(tool?.annotations?.readOnlyHint).toBe(true);
        expect(tool?.description).toMatch(/^Call this before signing any off-chain message or typed data/);
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const block = /const SIGNATURE_DESCRIPTION =\n([\s\S]*?)\n\n/.exec(hosted)?.[1] ?? "";
        expect([...block.matchAll(/^ +'(.*)'(?: \+)?$/gm)].map((match) => match[1]).join("")).toBe(tool?.description);
      } finally {
        await session.close();
      }
    });

    it("refuses a signature, a key, another chain and a mixed request before any API call", async () => {
      const fetchMock = vi.fn();
      const message = { chainId: 1, method: "personal_sign", message: "Hello" };
      for (const args of [
        { ...message, signature: "0x1234abcd" }, { ...message, privateKey: "0x1234abcd" }, { ...message, chainId: "solana" }, { ...message, chainId: "starknet" }, { ...message, chainId: "sui" }, { ...message, chain: "sui" }, { ...message, chainId: 250 },
        { ...message, typedData: TYPED }, { chainId: 1, method: "eth_signTypedData_v4" }, { chainId: 1, method: "personal_sign" }, { ...message, method: "eth_sendTransaction" },
      ]) {
        const result = await call(fetchMock as typeof fetch, args);
        expect(result.isError).toBe(true);
        expect(JSON.stringify(result)).not.toContain("1234abcd");
      }
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("fails, and does not look safe, when the API errors or answers without the decoded signature", async () => {
      const { signature: _signature, ...rest } = ANSWER;
      for (const answer of [Response.json({ error: "Not found." }, { status: 404 }), Response.json({ ...rest, verdict: "safe" })]) {
        const result = await call(vi.fn(async () => answer) as typeof fetch, { chainId: 1, method: "personal_sign", message: "Hello" });
        expect(result.isError).toBe(true);
      }
    });
  });

  describe("Tron", () => {
    const OWNER = "TNUC9Qb1rRpS5CbWLmNMxXBjyFoydXjWFR";
    const tx = JSON.stringify({ visible: true, txID: "00", raw_data: { contract: [] }, raw_data_hex: "0a02" });
    const answer = {
      chain: "tron", owner: OWNER, contractType: "TransferContract", verdict: "safe", score: 100, complete: true,
      providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
      reasons: [{ code: "tron_transfer", severity: "info", message: "Transfer.", explanation: "This sends 1 TRX." }],
      simulation: { mode: "call", success: true, revertReason: null, assetChanges: [], approvals: [] },
      coverage: { simulation: "not_needed", accountState: "ok", unchecked: [], notes: [] },
      explanation: "Verdict: safe.", summary: "Fine.", checkedAt: "2026-12-24T00:00:00.000Z",
    };

    it("accepts a JSON string or raw_data_hex, and posts only the declared fields", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(answer));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        for (const args of [{ chain: "tron", transaction: tx, owner: OWNER, recentAddresses: [OWNER] }, { chain: "tron", transaction: "0a02ff" }]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError).toBeUndefined();
          expect(result.structuredContent).toMatchObject({ verdict: "safe", complete: true });
          expect(result.structuredContent).not.toHaveProperty("coverage");
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual(args);
        }
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        expect(Object.keys(check?.inputSchema.properties ?? {})).toContain("owner");
        expect(check?.description).toContain("Tron mainnet has a fifth shape");
        // The hosted tool says the same, apart from the quotes around the chain name.
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const shape = /, transaction \(the unsigned TronWeb[\s\S]*?hand over the wallet\./.exec(check?.description ?? "")?.[0] ?? "missing";
        expect(hosted).toContain(shape);
      } finally {
        await session.close();
      }
    });

    it("refuses a bad or mixed call, and a key next to the transaction, before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const args of [
          { chain: "tron" }, { chain: "tron", transaction: "" }, { chain: "tron", transaction: "xyz" }, { chain: "tron", transaction: "{oops" }, { chain: "tron", transaction: "0a0" },
          { chain: "tron", transaction: "00".repeat(32_001) }, { chain: "tron", transaction: tx, sender: FROM }, { chain: "tron", transaction: tx, chainId: 1 }, { chain: "tron", transaction: tx, owner: FROM },
          { chain: "tron", transaction: JSON.stringify({ raw_data_hex: "0a02", privateKey: "x" }) }, { chain: "tron", transaction: JSON.stringify({ transaction: { raw_data_hex: "0a02", mnemonic: "x" } }) },
          { chain: "sui", transaction: "AAAACACB", sender: FROM, owner: OWNER },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "tron" }], 
          ["custos_get_reputation", { address: FROM, chainId: "tron" }], ["custos_report", { address: FROM, chainId: "tron" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on Tron yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("TON", () => {
    const WALLET = "UQCxE6mUtQJKFnGfaROTKOt1lZbDiiX1kCixRv7Nw2Id_p0p";
    const request = JSON.stringify({ valid_until: 1, network: "-239", messages: [{ address: WALLET, amount: "1" }] });
    const answer = {
      chain: "ton", sender: WALLET, requestType: "ton_connect", walletVersion: "v5r1", verdict: "warn", score: 85, complete: false,
      providers: { goplus: "skipped", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
      reasons: [{ code: "ton_transfer", severity: "info", message: "Transfer.", explanation: "This sends 1 GRAM." }], messages: [],
      simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
      coverage: { simulation: "ok", accountState: "ok", unchecked: [], notes: [] },
      explanation: "Verdict: warn.", summary: "Check it.", checkedAt: "2026-12-24T00:00:00.000Z",
    };

    it("accepts a TON Connect JSON string or a BOC, and posts only the declared fields", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(answer));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        for (const args of [{ chain: "ton", transaction: request, wallet: WALLET, recentAddresses: [WALLET] }, { chain: "ton", transaction: "te6cckEBAQEAAgAAAEysuc0=" }, { chain: "ton", transaction: "b5ee9c724101010100020000004cacb9cd", wallet: `0:${"1".repeat(64)}` }]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError).toBeUndefined();
          expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false });
          expect(result.structuredContent).not.toHaveProperty("messages");
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual(args);
        }
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        expect(Object.keys(check?.inputSchema.properties ?? {})).toContain("wallet");
        // The hosted tool says the same, apart from the quotes around the chain name.
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const shape = /, transaction \(the TON Connect[\s\S]*?with a recipient is incomplete\./.exec(check?.description ?? "")?.[0] ?? "missing";
        expect(hosted).toContain(shape);
      } finally {
        await session.close();
      }
    });

    it("refuses a bad or mixed call, and a key or seed, before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
      try {
        for (const args of [
          { chain: "ton" }, { chain: "ton", transaction: "" }, { chain: "ton", transaction: "not a boc" }, { chain: "ton", transaction: "{oops" }, { chain: "ton", transaction: "A".repeat(64_001) },
          { chain: "ton", transaction: request, sender: FROM }, { chain: "ton", transaction: request, chainId: 1 }, { chain: "ton", transaction: request, wallet: FROM }, { chain: "sui", transaction: "AAAACACB", sender: FROM, wallet: WALLET },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        for (const transaction of [
          words, JSON.stringify({ messages: [], secretKey: "x" }), JSON.stringify({ messages: [{ mnemonic: "x" }] }), JSON.stringify({ note: words.split(" ") }),
          JSON.stringify({ method: "sendTransaction", params: [JSON.stringify({ messages: [], seed: "x" })] }),
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "ton", transaction } }) as ToolResult;
          expect(result.isError, transaction).toBe(true);
          expect(result.content[0]?.text, transaction).toContain("does not accept a key or a seed");
        }
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "ton" }], 
          ["custos_get_reputation", { address: FROM, chainId: "ton" }], ["custos_report", { address: FROM, chainId: "ton" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on TON yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("NEAR", () => {
    const WALLET = "alice.near";
    const PUBLIC_KEY = `ed25519:${"5".repeat(44)}`;
    // The key pair and the signature of the first test in RFC 8032.
    const PRIVATE_KEY = "ed25519:49W385L4rePHy6PAaQUovbD2aacgN4HsKXSMeUzRg4fmwXszN91JuMFrQRj3vMDpZuRF3ZknQBuRBoWQJEfXstMw";
    const SIGNATURE = "ed25519:5awYiUvGiDFA33EJjj4TXJG44a5afJc8QjWRpGgQiu6b23jCr7yndW2fmp9ujwqJVe32J456wV3VF78Asb1obnTc";
    const intents = { signed: [{ standard: "nep413", payload: { message: "{}", nonce: "AQ==", recipient: "intents.near" }, public_key: PUBLIC_KEY, signature: SIGNATURE }] };
    const execute = (args: unknown) => JSON.stringify({ signerId: WALLET, receiverId: "intents.near", actions: [{ type: "FunctionCall", params: { methodName: "execute_intents", args, gas: "1", deposit: "0" } }] });
    const text = (value: string) => [...Buffer.from(new Uint32Array([value.length]).buffer), ...Buffer.from(value)];
    /** The same call as a V0 transaction in Borsh. */
    const borsh = (args: string) => Buffer.from([
      ...text(WALLET), 0, ...new Array<number>(32).fill(7), ...new Array<number>(8).fill(1), ...text("intents.near"), ...new Array<number>(32).fill(3),
      1, 0, 0, 0, 2, ...text("execute_intents"), ...text(args), ...new Array<number>(8 + 16).fill(0),
    ]).toString("base64");
    const request = JSON.stringify({ signerId: WALLET, receiverId: "bob.near", actions: [{ type: "DeleteKey", params: { publicKey: PUBLIC_KEY } }, { type: "FunctionCall", params: { methodName: "roll", args: { seed: 5 }, gas: "1", deposit: "0" } }] });
    const message = JSON.stringify({ message: "I would like to log in to this app and accept all of its terms", recipient: "app.near", nonce: new Array(32).fill(1) });
    const answer = {
      chain: "near", signer: WALLET, requestType: "transaction", verdict: "warn", score: 85, complete: false,
      providers: { goplus: "skipped", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
      reasons: [{ code: "near_transfer", severity: "info", message: "Transfer.", explanation: "This sends 1 NEAR." }], actions: [],
      simulation: { mode: "call", success: true, revertReason: null, assetChanges: [], approvals: [] },
      coverage: { simulation: "not_needed", accountState: "ok", unchecked: [], notes: [] },
      explanation: "Verdict: warn.", summary: "Check it.", checkedAt: "2026-12-25T00:00:00.000Z",
    };

    it("gives no verdict when the entries of a list name another signer, as the API answers", async () => {
      // The API reads every form, also base64, so it is the one place that compares the signers.
      const error = "transactions[0] has another signer than the signerId of the request.";
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ error }, { status: 400 }));
      const session = await connect(fetchMock as unknown as typeof fetch);
      const entry = { receiverId: "bob.near", actions: [{ type: "Transfer", params: { deposit: "5" } }] };
      try {
        for (const form of [
          { signerId: WALLET, transactions: [{ ...entry, signerId: "bob.near" }] }, { signerId: WALLET, delegateActions: [{ ...entry, signerId: "bob.near" }] }, { signerId: "bob.near", transactions: [borsh("{}")] },
        ]) {
          const transaction = JSON.stringify(form);
          const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "near", transaction } }) as ToolResult;
          expect(result.isError).toBe(true);
          expect(result.content[0]?.text).toContain(error);
          expect(result.structuredContent).toBeUndefined();
          // Both signers reach the API as they are.
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ chain: "near", transaction });
        }
        expect(fetchMock).toHaveBeenCalledTimes(3);
      } finally {
        await session.close();
      }
    });

    it("shows which account was looked at, and passes on that only the JSON names it", async () => {
      const claimed = {
        ...answer, signer: "bob.near", summary: "Check it carefully before signing. This NEAR request sends 9.9 NEAR to bob.near.",
        reasons: [{ code: "near_signer_claimed", severity: "warn", message: "Only the request itself says that bob.near signs it.", explanation: "If bob.near is not your account, do not sign this." }],
      };
      const fetchMock = vi.fn(async (_url: unknown, init?: RequestInit) => Response.json("signerId" in (JSON.parse(String(init?.body)) as object) ? { ...answer, verdict: "safe", complete: true, signer: "bob.near", reasons: [] } : claimed));
      const session = await connect(fetchMock as unknown as typeof fetch);
      const pay = { receiverId: "bob.near", actions: [{ type: "Transfer", params: { deposit: "9900000000000000000000000" } }] };
      try {
        for (const form of [
          { transactions: [{ signerId: "bob.near", ...pay }] }, [{ signerId: "bob.near", ...pay }], { signerId: "bob.near", transactions: [pay] }, { signerId: "bob.near", delegateActions: [pay] }, { signerId: "bob.near", ...pay },
        ]) {
          const transaction = JSON.stringify(form);
          const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "near", transaction } }) as ToolResult;
          expect(result.isError, transaction).toBeUndefined();
          expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false, signer: "bob.near", reasons: [{ code: "near_signer_claimed" }] });
          expect(result.content[0]?.text).toContain('"signer":"bob.near"');
          // The API can only tell a claim when nothing is added to the call.
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ chain: "near", transaction });
          const named = await session.client.callTool({ name: "custos_check", arguments: { chain: "near", transaction, signerId: "bob.near" } }) as ToolResult;
          expect(named.structuredContent).toMatchObject({ verdict: "safe", complete: true, signer: "bob.near" });
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual({ chain: "near", transaction, signerId: "bob.near" });
        }
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        const { description } = (check?.inputSchema.properties as Record<string, { description?: string }>).signerId ?? {};
        expect(description).toContain("Send it when transaction is JSON, also when the JSON has a signerId");
        expect(check?.description).toContain("Send signerId with JSON too");
        // The hosted field says the same.
        expect(readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8")).toContain(description);
        for (const file of ["../README.md", "../../README.md", "../../skill/custos/SKILL.md"]) expect(readFileSync(new URL(file, import.meta.url), "utf8"), file).toMatch(/always send `signerId`/i);
      } finally {
        await session.close();
      }
    });

    it("says null when nobody names the account, and leaves the field out for other chains", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({ ...answer, signer: null }));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        const nobody = await session.client.callTool({ name: "custos_check", arguments: { chain: "near", transaction: JSON.stringify({ receiverId: WALLET, actions: [{ type: "CreateAccount" }] }) } }) as ToolResult;
        expect(nobody.structuredContent).toMatchObject({ signer: null });
        const evm = await session.client.callTool({ name: "custos_check", arguments: { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" } }) as ToolResult;
        expect(evm.isError, JSON.stringify(evm.content)).toBeUndefined();
        expect(evm.structuredContent).not.toHaveProperty("signer");
      } finally {
        await session.close();
      }
    });

    it("accepts base64, JSON, a list and a message, and posts only the declared fields", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(answer));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        for (const args of [
          { chain: "near", transaction: request, recentAddresses: ["bob.near"] }, { chain: "near", transaction: "CgAAAGFsaWNlLm5lYXI=", signerId: WALLET },
          { chain: "near", transaction: execute(intents) }, { chain: "near", transaction: execute(JSON.stringify(intents)) }, { chain: "near", transaction: borsh(JSON.stringify(intents)) },
          { chain: "near", transaction: JSON.stringify({ receiverId: WALLET, actions: [{ signedDelegate: { delegateAction: { senderId: WALLET, receiverId: "bob.near", actions: [] }, signature: SIGNATURE } }] }) },
          { chain: "near", transaction: JSON.stringify({ message: "please sign this message with your wallet and log into our app", recipient: "app.near", nonce: new Array(32).fill(1) }) },
          { chain: "near", transaction: execute({ signature: `ml-dsa-65:${"z".repeat(4519)}` }) },
          { chain: "near", transaction: `[${request}]` }, { chain: "near", transaction: message, signerId: WALLET, knownAddresses: [] },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
          expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false });
          expect(result.structuredContent).not.toHaveProperty("actions");
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toMatchObject({ chain: "near", transaction: args.transaction });
        }
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        expect(Object.keys(check?.inputSchema.properties ?? {})).toContain("signerId");
        // The hosted tool says the same, apart from the quotes around the chain name.
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const shape = /, transaction \(a transaction in base64 Borsh[\s\S]*?or a recipient is incomplete\./.exec(check?.description ?? "")?.[0] ?? "missing";
        expect(hosted).toContain(shape);
      } finally {
        await session.close();
      }
    });

    it("refuses a bad or mixed call, and a key or seed, before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
      try {
        for (const args of [
          { chain: "near" }, { chain: "near", transaction: "" }, { chain: "near", transaction: "not base64" }, { chain: "near", transaction: "{oops" }, { chain: "near", transaction: "A".repeat(64_001) },
          { chain: "near", transaction: request, wallet: WALLET }, { chain: "near", transaction: request, chainId: 1 }, { chain: "near", transaction: request, signerId: "Alice.near" }, { chain: "near", transaction: request, signerId: "a" },
          { chain: "tron", transaction: "0a", signerId: WALLET },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        for (const transaction of [
          words, PRIVATE_KEY, `secp256k1:${"5".repeat(44)}`, JSON.stringify({ actions: [], secretKey: "x" }), JSON.stringify([{ mnemonic: "x" }]), JSON.stringify({ note: words.split(" ") }), execute({ signed: [...intents.signed, { signature: PRIVATE_KEY }] }),
          execute({ signature: `ml-dsa-65:${"z".repeat(5507)}` }),
          JSON.stringify({ message: `my key is ${PRIVATE_KEY}`, recipient: "a" }), JSON.stringify({ actions: [{ type: "FunctionCall", params: { args: { k: PRIVATE_KEY } } }] }),
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "near", transaction } }) as ToolResult;
          expect(result.isError, transaction).toBe(true);
          expect(result.content[0]?.text, transaction).toContain("does not accept a key or a seed");
        }
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "near" }], 
          ["custos_get_reputation", { address: FROM, chainId: "near" }], ["custos_report", { address: FROM, chainId: "near" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on NEAR yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("Stellar", () => {
    const WALLET = "GCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYOJR";
    const FRIEND = "GCATS5YOVB6ROX2WUNKGNQ2MP3GMXDMKSG2O4N5CLX3A6W4PZGZZI55U";
    const CONTRACT = "CAEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQSCIJBEEQTD2L";
    const MUXED = "MCFIRY65OQE7DFP5KLNS2PF2LVZMUZYJX4OZIEQ36N2IQANUB5XVYAAAAAAAAAAAAUWOC";
    /** The seed of a test account that controls nothing. */
    const SEED = "SAAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQCAIBAEAQC5MY";
    const XDR = "AAAAAgAAAACKiOPddAnxlf1S2y08ul1yymcJvx2UEhvzdIgBtA9vXAAAAGQAAAAAAAATiQAAAAAAAAAAAAAAAQAAAAAAAAABAAAAAIE5dw6ofRdfVqNUZsNMfszLjYqRtO43ol32D1uPybOUAAAAAAAAAAAAmJaAAAAAAAAAAAA=";
    const PASSPHRASE = "Public Global Stellar Network ; September 2015";
    const answer = {
      chain: "stellar", signer: WALLET, source: WALLET, requestType: "transaction", verdict: "warn", score: 85, complete: false,
      providers: { goplus: "skipped", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
      reasons: [{ code: "stellar_transfer", severity: "info", message: "Payment.", explanation: "This sends 1 XLM." }], operations: [], hash: "ab",
      simulation: { mode: "call", success: true, revertReason: null, assetChanges: [], approvals: [] },
      coverage: { simulation: "not_needed", accountState: "ok", unchecked: [], notes: [] },
      explanation: "Verdict: warn.", summary: "Check it.", checkedAt: "2026-12-25T00:00:00.000Z",
    };

    it("accepts base64, a link and JSON, and posts only the declared fields", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json(answer));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        for (const args of [
          { chain: "stellar", transaction: XDR, signer: WALLET }, { chain: "stellar", transaction: XDR }, { chain: "stellar", transaction: XDR, signer: MUXED }, { chain: "stellar", transaction: XDR, signer: CONTRACT, recentAddresses: [FRIEND] },
          { chain: "stellar", transaction: `web+stellar:tx?xdr=${encodeURIComponent(XDR)}&msg=hello`, signer: WALLET }, { chain: "stellar", transaction: JSON.stringify({ xdr: XDR, networkPassphrase: PASSPHRASE }), signer: WALLET },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(result.content)).toBeUndefined();
          expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false, signer: WALLET, source: WALLET });
          expect(result.structuredContent).not.toHaveProperty("operations");
          expect(JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body))).toEqual(args);
        }
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        // The hosted tool says the same, apart from the quotes around the chain name.
        const hosted = readFileSync(new URL("../../api/src/mcp.ts", import.meta.url), "utf8");
        const shape = /, transaction \(the transaction envelope in base64 XDR[\s\S]*?or an app contract is incomplete\./.exec(check?.description ?? "")?.[0] ?? "missing";
        expect(hosted).toContain(shape);
        expect(shape).toContain("Send signer with every Stellar check");
        const signer = (check?.inputSchema.properties as Record<string, { description?: string }>).signer?.description ?? "missing";
        expect(hosted).toContain(signer);
      } finally {
        await session.close();
      }
    });

    it("shows that nobody named the signer", async () => {
      const session = await connect(vi.fn(async () => Response.json({ ...answer, signer: null })) as unknown as typeof fetch);
      try {
        const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "stellar", transaction: XDR } }) as ToolResult;
        expect(result.structuredContent).toMatchObject({ signer: null, source: WALLET });
      } finally {
        await session.close();
      }
    });

    it("refuses a bad or mixed call, and a seed, before any request", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      const words = "abandon ability able about above absent absorb abstract absurd abuse access accident";
      try {
        for (const args of [
          { chain: "stellar" }, { chain: "stellar", transaction: "" }, { chain: "stellar", transaction: "not base64" }, { chain: "stellar", transaction: "{oops" }, { chain: "stellar", transaction: "A".repeat(64_001) }, { chain: "stellar", transaction: `web+stellar:pay?destination=${FRIEND}` },
          { chain: "stellar", transaction: XDR, signer: "5".repeat(40) }, { chain: "stellar", transaction: XDR, signer: WALLET.toLowerCase() }, { chain: "stellar", transaction: XDR, chainId: 1 }, { chain: "stellar", transaction: XDR, signerId: "alice.near" },
          // A Stellar address is no Solana key.
          { chain: "solana", transaction: "AAAA", signer: WALLET },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        for (const transaction of [
          SEED, words, JSON.stringify({ xdr: XDR, address: SEED }), JSON.stringify({ xdr: XDR, note: [`seed: ${SEED}`] }), JSON.stringify({ xdr: XDR, secretKey: "x" }), JSON.stringify({ xdr: XDR, secretSeed: "x" }), JSON.stringify({ xdr: XDR, words: words.split(" ") }),
          `web+stellar:tx?xdr=${encodeURIComponent(XDR)}&msg=${SEED}`,
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: { chain: "stellar", transaction, signer: WALLET } }) as ToolResult;
          expect(result.isError, transaction).toBe(true);
          expect(result.content[0]?.text, transaction).toContain("does not accept a key or a seed");
          expect(result.content[0]?.text).not.toContain(SEED);
        }
        const signer = await session.client.callTool({ name: "custos_check", arguments: { chain: "stellar", transaction: XDR, signer: SEED } }) as ToolResult;
        expect(signer.isError).toBe(true);
        expect(signer.content[0]?.text).not.toContain(SEED);
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "stellar" }], 
          ["custos_get_reputation", { address: FROM, chainId: "stellar" }], ["custos_report", { address: FROM, chainId: "stellar" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on Stellar yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  describe("Sui", () => {
    const SENDER = `0x${"a11ce".padStart(64, "0")}`;
    const good = { chain: "sui", transaction: "AAAACACB", sender: SENDER };

    it("accepts the Sui shape and posts exactly chain, transaction and sender", async () => {
      const fetchMock = vi.fn(async (_url: unknown, _init?: RequestInit) => Response.json({
        chain: "sui", sender: SENDER, verdict: "warn", score: 85, complete: false,
        providers: { goplus: "skipped", honeypot: "skipped", scamSniffer: "skipped", registry: "skipped" },
        reasons: [{ code: "sui_transfer", severity: "info", message: "Transfer.", explanation: "This sends 1 SUI." }],
        simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
        coverage: { simulation: "ok", unchecked: [], notes: [] },
        explanation: "Verdict: warn.", summary: "Check it.", checkedAt: "2026-12-23T00:00:00.000Z",
      }));
      const session = await connect(fetchMock as unknown as typeof fetch);
      try {
        const result = await session.client.callTool({ name: "custos_check", arguments: { ...good, sender: "0xA11CE" } }) as ToolResult;
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toMatchObject({ verdict: "warn", complete: false, summary: "Check it." });
        expect(result.structuredContent).not.toHaveProperty("coverage");
        expect(fetchMock).toHaveBeenCalledOnce();
        expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual(good);
      } finally {
        await session.close();
      }
    });

    it("lists the Sui fields beside the others", async () => {
      const session = await connect(vi.fn());
      try {
        const check = (await session.client.listTools()).tools.find((tool) => tool.name === "custos_check");
        const properties = (check?.inputSchema.properties ?? {}) as Record<string, { enum?: string[]; maxLength?: number }>;
        expect(Object.keys(properties)).toEqual(expect.arrayContaining(["chainId", "chain", "transaction", "signer", "sender", "account", "calls"]));
        expect(properties.chain?.enum).toContain("sui");
        expect(properties.transaction?.maxLength).toBe(64_000);
        expect(check?.description).toContain("Sui mainnet");
      } finally {
        await session.close();
      }
    });

    it("rejects a mixed or incomplete Sui call before any request, and keeps the Solana size limit", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const args of [
          { ...good, from: FROM },
          { ...good, signer: "11111111111111111111111111111112" },
          { chain: "sui", transaction: good.transaction },
          { chain: "sui", sender: SENDER },
          { ...good, sender: "0x0" },
          { ...good, sender: "a11ce" },
          { ...good, transaction: "" },
          { ...good, transaction: "AAA" },
          { ...good, transaction: "A".repeat(64_004) },
          { chain: "solana", transaction: good.transaction, sender: SENDER },
          { chain: "solana", transaction: "A".repeat(1648), signer: "11111111111111111111111111111112" },
        ]) {
          const result = await session.client.callTool({ name: "custos_check", arguments: args }) as ToolResult;
          expect(result.isError, JSON.stringify(args).slice(0, 100)).toBe(true);
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });

    it("refuses chainId sui on the EVM-only tools with a plain message", async () => {
      const fetchMock = vi.fn();
      const session = await connect(fetchMock);
      try {
        for (const [name, args] of [
          ["custos_scan_token", { address: FROM, chainId: "sui" }],
          ["custos_get_reputation", { address: FROM, chainId: "sui" }],
          ["custos_report", { address: FROM, chainId: "sui" }],
          ["custos_check_signature", { method: "personal_sign", message: "Hello", chainId: "sui" }],
        ] as const) {
          const result = await session.client.callTool({ name, arguments: args }) as ToolResult;
          expect(result.isError, name).toBe(true);
          expect(result.content[0]?.text, name).toContain("not supported on Sui yet");
        }
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        await session.close();
      }
    });
  });

  it("passes the plain-English summary and per-reason explanation through custos_check", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      verdict: "danger",
      score: 30,
      complete: true,
      providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
      reasons: [
        { code: "unlimited_approval", severity: "danger", message: "Unlimited approval.", explanation: "This gives 0x0000…0002 unlimited access to all your USDT, now and in the future." },
        { code: "provider_failed", severity: "info", message: "GoPlus did not answer." },
      ],
      simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
      explanation: "Verdict: danger.",
      summary: "This gives 0x0000…0002 unlimited access to all your USDT. Custos returns a danger verdict.",
      futureField: "dropped",
      checkedAt: "2026-12-17T00:00:00.000Z",
    }));
    const session = await connect(fetchMock);
    try {
      const listed = await session.client.listTools();
      const schema = listed.tools.find((tool) => tool.name === "custos_check")?.outputSchema;
      const properties = (schema?.properties ?? {}) as Record<string, { items?: { properties: Record<string, unknown>; required?: string[] } }>;
      expect(Object.keys(properties)).toEqual(expect.arrayContaining(["verdict", "complete", "reasons", "providers", "explanation", "summary", "activationHint"]));
      expect(schema?.required).not.toContain("summary");
      expect(Object.keys(properties.reasons?.items?.properties ?? {})).toEqual(["code", "severity", "message", "explanation"]);
      expect(properties.reasons?.items?.required).not.toContain("explanation");

      const result = await session.client.callTool({
        name: "custos_check",
        arguments: { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" },
      }) as ToolResult;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        verdict: "danger",
        complete: true,
        reasons: [
          { code: "unlimited_approval", severity: "danger", message: "Unlimited approval.", explanation: "This gives 0x0000…0002 unlimited access to all your USDT, now and in the future." },
          { code: "provider_failed", severity: "info", message: "GoPlus did not answer." },
        ],
        providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
        explanation: "Verdict: danger.",
        summary: "This gives 0x0000…0002 unlimited access to all your USDT. Custos returns a danger verdict.",
      });
      expect(JSON.parse(result.content[0]?.text ?? "{}").summary).toBe(result.structuredContent?.summary);
    } finally {
      await session.close();
    }
  });

  it("ignores empty or non-string plain-English fields from the API", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      verdict: "safe",
      complete: true,
      providers: { goplus: "answered", honeypot: "answered", scamSniffer: "answered", registry: "answered" },
      reasons: [{ code: "x", severity: "info", message: "m", explanation: 7 }],
      explanation: "Verdict: safe.",
      summary: "",
    }));
    const session = await connect(fetchMock);
    try {
      const result = await session.client.callTool({
        name: "custos_check",
        arguments: { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" },
      }) as ToolResult;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).not.toHaveProperty("summary");
      expect(result.structuredContent?.reasons).toEqual([{ code: "x", severity: "info", message: "m" }]);
    } finally {
      await session.close();
    }
  });

  it("does not forward a private key", async () => {
    const fetchMock = vi.fn();
    const session = await connect(fetchMock);
    try {
      const result = await session.client.callTool({
        name: "custos_check",
        arguments: { chainId: 56, from: FROM, to: TO, data: "0x", value: "0", privateKey: "0xsecret-seed" },
      }) as ToolResult;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).not.toContain("0xsecret-seed");
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it("looks up a registry report", async () => {
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${PRODUCTION_API_URL}/report/${TO}?chainId=56`);
      return Response.json({
        address: TO,
        chainId: 56,
        configured: false,
        reportCount: "0",
        reasons: { drainer: "0", honeypot: "0", phishing: "0", mintOrRug: "0", other: "0" },
        message: "Custos registry is not deployed on this chain yet.",
      });
    });
    const session = await connect(fetchMock as typeof fetch);
    try {
      const result = await session.client.callTool({
        name: "custos_report",
        arguments: { address: TO, chainId: 56 },
      }) as ToolResult;
      expect(result.structuredContent).toMatchObject({
        chainId: 56,
        configured: false,
        reportCount: "0",
      });
    } finally {
      await session.close();
    }
  });

  it("lists approvals with unsigned revoke transactions", async () => {
    const tx = { to: TO, data: "0x095ea7b3" + FROM.slice(2).padStart(64, "0") + "0".repeat(64), value: "0x0", chainId: 56 };
    const report = {
      chainId: 56, owner: FROM, summary: { total: 1, risky: 1 }, sources: { goplus: "ok", rpc: "ok", registry: "ok" }, partial: false, notes: [],
      updatedAt: "2026-01-01T00:00:00.000Z",
      approvals: [{
        kind: "erc20", token: TO, tokenSymbol: "TKN", spenderName: "PancakeSwap Router", spenderNameVerified: true, spender: FROM, allowance: "1", unlimited: true, approvedForAll: false, risk: "medium",
        reasons: [{ code: "APPROVAL_UNLIMITED", severity: "warn", message: "x" }], revokeTx: tx,
      }],
      killSwitch: { txs: [tx], count: 1, note: "Unsigned transactions." },
      allTxs: { txs: [tx], count: 1, note: "Unsigned transactions." },
    };
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${PRODUCTION_API_URL}/approvals/56/${FROM}`);
      return Response.json(report);
    });
    const session = await connect(fetchMock as typeof fetch);
    try {
      const listed = await session.client.listTools();
      const tool = listed.tools.find((item) => item.name === "custos_list_approvals");
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.description).toContain("the wallet owner reviews and signs each revoke transaction in their own wallet");
      expect(tool?.description).toContain("this tool only lists data and, on EVM chains, returns unsigned transactions. It never revokes, deletes, signs, or sends anything itself.");
      const result = await session.client.callTool({ name: "custos_list_approvals", arguments: { owner: FROM, chainId: 56 } }) as ToolResult;
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ summary: { risky: 1 }, killSwitch: { count: 1, txs: [tx] }, allTxs: { count: 1, txs: [tx] } });
      expect(tool?.description).toContain("allTxs");
      expect((result.structuredContent as { approvals: Array<{ spenderNameVerified?: boolean }> }).approvals[0]?.spenderNameVerified).toBe(true);
      expect(tool?.description).toContain("any approval, not only risky ones");
      const bad = await session.client.callTool({ name: "custos_list_approvals", arguments: { owner: "nope", chainId: 56 } }) as ToolResult;
      expect(bad.isError).toBe(true);
      for (const [name, args, text] of [
        ["custos_list_approvals", { owner: "alice.near", chainId: "near" }, /"chain": "near"/], ["custos_get_policy", { address: "alice.near", chainId: "near" }, /"chain": "near"/],
        ["custos_list_approvals", { owner: FROM }, /not both/], ["custos_get_policy", { address: "alice.near", chain: "near", chainId: 56 }, /not both/],
      ] as const) {
        const refused = await session.client.callTool({ name, arguments: args }) as ToolResult;
        expect(refused.isError).toBe(true);
        expect(refused.content[0]?.text).toMatch(text);
      }
      const unsupported = await session.client.callTool({ name: "custos_list_approvals", arguments: { owner: FROM, chainId: 11 } }) as ToolResult;
      expect(unsupported.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  it("reads agent reputation, read-only, and refuses a name instead of an address", async () => {
    const rep = {
      chainId: 8453, address: TO, score: null, tier: "unknown",
      reasons: [{ code: "REP_INSUFFICIENT_DATA", impact: "neutral", points: 0, message: "x" }],
      inputs: {}, sources: { registry: "not_applicable" }, formula: "agent-rep-v1", updatedAt: "2026-12-16T00:00:00.000Z", cached: true,
    };
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${PRODUCTION_API_URL}/reputation/8453/${TO}`);
      return Response.json(rep);
    });
    const session = await connect(fetchMock as typeof fetch);
    try {
      const listed = await session.client.listTools();
      const tool = listed.tools.find((item) => item.name === "custos_get_reputation");
      expect(tool?.annotations?.readOnlyHint).toBe(true);
      expect(tool?.outputSchema).toBeDefined();
      const result = await session.client.callTool({ name: "custos_get_reputation", arguments: { address: TO, chainId: 8453 } }) as ToolResult;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ tier: "unknown", score: null, formula: "agent-rep-v1" });
      const bad = await session.client.callTool({ name: "custos_get_reputation", arguments: { address: "alice.ai", chainId: 56 } }) as ToolResult;
      expect(bad.isError).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      await session.close();
    }
  });

  it("scans a token", async () => {
    const report = {
      chainId: 56, address: TO, score: 100, verdict: "danger",
      reasons: [{ code: "TOKEN_HONEYPOT", severity: "danger", message: "x" }],
      signals: { honeypot: true }, sources: { goplus: "ok", rpc: "ok", registry: "ok" }, updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const fetchMock = vi.fn(async (url: string) => {
      expect(url).toBe(`${PRODUCTION_API_URL}/token/56/${TO}`);
      return Response.json(report);
    });
    const session = await connect(fetchMock as typeof fetch);
    try {
      const result = await session.client.callTool({ name: "custos_scan_token", arguments: { address: TO, chainId: 56 } }) as ToolResult;
      expect(result.structuredContent).toMatchObject({ verdict: "danger", score: 100 });
      // An older API response has no plain-English fields, and none are invented.
      expect(result.structuredContent).not.toHaveProperty("summary");
      expect((result.structuredContent?.reasons as object[])[0]).not.toHaveProperty("explanation");
      const bad = await session.client.callTool({ name: "custos_scan_token", arguments: { address: "nope", chainId: 56 } }) as ToolResult;
      expect(bad.isError).toBe(true);
    } finally {
      await session.close();
    }
  });

  it("passes plain-English text through custos_scan_token", async () => {
    const report = {
      chainId: 56, address: TO, score: 100, verdict: "danger",
      reasons: [{ code: "TOKEN_HONEYPOT", severity: "danger", message: "x", explanation: "The token 0x0000…0002 looks like a honeypot: you may not be able to sell it." }],
      signals: { honeypot: true }, sources: { goplus: "ok", rpc: "ok", registry: "ok" }, updatedAt: "2026-01-01T00:00:00.000Z",
      summary: "Avoid the token 0x0000…0002. The token 0x0000…0002 looks like a honeypot: you may not be able to sell it.",
    };
    const session = await connect(vi.fn(async () => Response.json(report)) as unknown as typeof fetch);
    try {
      const listed = await session.client.listTools();
      const schema = listed.tools.find((tool) => tool.name === "custos_scan_token")?.outputSchema;
      expect(Object.keys(schema?.properties ?? {})).toContain("summary");
      expect(schema?.required).not.toContain("summary");
      const result = await session.client.callTool({ name: "custos_scan_token", arguments: { address: TO, chainId: 56 } }) as ToolResult;
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({ verdict: "danger", summary: report.summary, reasons: [report.reasons[0]] });
    } finally {
      await session.close();
    }
  });
});
