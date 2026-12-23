import { getTools, type Chain } from "@goat-sdk/core";
import { EVMWalletClient } from "@goat-sdk/wallet-evm";
import { ViemEVMWalletClient } from "@goat-sdk/wallet-viem";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, type EIP1193RequestFn } from "viem";
import { bsc, mainnet } from "viem/chains";
import { describe, expect, it, vi } from "vitest";
import { CHECK_TOOL, CustosGuardError, CustosPlugin, SCAN_TOKEN_TOOL, custos, withCustosGuard, type ToolOutput } from "../src/index.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const base = { complete: true, providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "answered", registry: "answered" }, explanation: "x" };
const SAFE = { ...base, verdict: "safe", reasons: [], summary: "No risk signals were found." };
const WARN = { ...base, verdict: "warn", reasons: [{ code: "W", severity: "warn", message: "Unlimited approval.", explanation: "The spender could take all of it." }], summary: "Be careful." };
const DANGER = { ...base, verdict: "danger", reasons: [{ code: "D", severity: "danger", message: "Known drainer.", explanation: "Reported for draining wallets." }], summary: "Do not sign this." };

const fetchOf = (body: unknown, status = 200) => vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(JSON.stringify(body), { status }));
const sentBody = (fetch: ReturnType<typeof fetchOf>, i = 0) => JSON.parse(String(fetch.mock.calls[i]![1]!.body)) as Record<string, unknown>;

/** A real GOAT EVMWalletClient subclass. It records sends instead of signing anything. */
class FakeWallet extends EVMWalletClient {
  sent: unknown[] = [];
  constructor(private chainId = 56) {
    super({ enableSend: true });
  }
  getAddress() {
    return FROM;
  }
  getChain() {
    return { type: "evm" as const, id: this.chainId, nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 } };
  }
  async sendTransaction(tx: Parameters<EVMWalletClient["sendTransaction"]>[0]) {
    this.sent.push(tx);
    return { hash: "0xhash" };
  }
  async read() {
    return { value: 18n };
  }
  async getNativeBalance() {
    return 0n;
  }
  async signMessage() {
    return { signature: "0x" };
  }
  async signTypedData() {
    return { signature: "0x" };
  }
}

async function tools(fetch: typeof globalThis.fetch, wallet = new FakeWallet()) {
  const list = await getTools({ wallet, plugins: [custos({ fetch, apiUrl: "https://x.test" })] });
  return Object.fromEntries(list.map((t) => [t.name, t]));
}

describe("plugin", () => {
  it("registers through GOAT getTools", async () => {
    const t = await tools(fetchOf(SAFE));
    expect(t[CHECK_TOOL]).toBeDefined();
    expect(t[SCAN_TOKEN_TOOL]).toBeDefined();
    expect(t[CHECK_TOOL]!.description).toMatch(/Pre-sign transaction check for onchain AI agents/);
    expect(new CustosPlugin().supportsChain({ type: "solana" } as Chain)).toBe(true);
  });

  it("checks a transaction, defaulting chainId and from to the wallet, and passes summary and explanations", async () => {
    const fetch = fetchOf(WARN);
    const t = await tools(fetch);
    const out = (await t[CHECK_TOOL]!.execute({ to: TO, data: "0x", value: "5" })) as ToolOutput;
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, to: TO, data: "0x", value: "5" });
    expect(out).toMatchObject({ status: "warn", verdict: "warn", summary: "Be careful." });
    expect(out.reasons[0]!.explanation).toBe("The spender could take all of it.");
    expect(out.text).toMatch(/explicit yes/);
  });

  it("reports danger as block and failures as unchecked", async () => {
    expect(((await (await tools(fetchOf(DANGER)))[CHECK_TOOL]!.execute({ to: TO })) as ToolOutput).status).toBe("block");
    const out = (await (await tools(fetchOf({}, 429)))[CHECK_TOOL]!.execute({ to: TO })) as ToolOutput;
    expect(out).toMatchObject({ status: "unchecked", uncheckedReason: "rate_limited" });
    const eth = (await (await tools(fetchOf(SAFE)))[CHECK_TOOL]!.execute({ to: TO, chainId: 1 })) as ToolOutput;
    expect(eth).toMatchObject({ status: "unchecked", uncheckedReason: "unsupported_chain" });
  });

  it("refuses a secret-looking field, and the schema rejects it too", async () => {
    const fetch = fetchOf(SAFE);
    const t = await tools(fetch);
    const out = (await t[CHECK_TOOL]!.execute({ to: TO, privateKey: "0x" + "ab".repeat(32) })) as ToolOutput;
    expect(out).toMatchObject({ status: "unchecked", uncheckedReason: "secret_refused" });
    expect(JSON.stringify(out)).not.toContain("abababab");
    expect(t[CHECK_TOOL]!.parameters.safeParse({ to: TO, mnemonic: "x" }).success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("scans a token", async () => {
    const fetch = fetchOf({ chainId: 8453, address: TOKEN, score: 10, verdict: "safe", reasons: [], summary: "Looks fine." });
    const out = (await (await tools(fetch))[SCAN_TOKEN_TOOL]!.execute({ chainId: 8453, address: TOKEN })) as ToolOutput;
    expect(fetch.mock.calls[0]![0]).toBe(`https://x.test/token/8453/${TOKEN}`);
    expect(out).toMatchObject({ status: "allow", score: 10, summary: "Looks fine." });
  });
});

describe("guard mode (withCustosGuard on the wallet)", () => {
  it("sends on ALLOW, checking the exact transaction", async () => {
    const fetch = fetchOf(SAFE);
    const wallet = withCustosGuard(new FakeWallet(), { fetch });
    await wallet.sendTransaction({ to: TO, value: 7n });
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, to: TO, data: "0x", value: "7" });
    expect(wallet.sent).toHaveLength(1);
  });

  it("encodes abi + functionName calls, so approve() through the wallet is checked", async () => {
    const fetch = fetchOf(SAFE);
    const wallet = withCustosGuard(new FakeWallet(), { fetch });
    await wallet.approve({ tokenAddress: TOKEN, spender: TO, amount: "1000" });
    expect(sentBody(fetch)).toMatchObject({ to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [TO, 1000n] }) });
    expect(wallet.sent).toHaveLength(1);
  });

  it("holds a transaction with an EIP-7702 authorization, whatever the API would say", async () => {
    const authorizationList = [{ address: TOKEN, chainId: 56, nonce: 1, r: "0x1", s: "0x2", yParity: 0 }];
    for (const extra of [{ authorizationList }, { options: { authorizationList } }, { type: "eip7702" }]) {
      const fetch = fetchOf(SAFE);
      const wallet = withCustosGuard(new FakeWallet(), { fetch });
      const err = await wallet.sendTransaction({ to: FROM, value: 0n, ...extra } as never).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: "needs_confirmation" });
      expect((err as Error).message).toContain("EIP-7702");
      expect(wallet.sent.length + fetch.mock.calls.length).toBe(0);
    }
  });

  it("blocks danger: nothing is sent and confirm is never asked", async () => {
    const confirm = vi.fn(async () => true);
    const wallet = withCustosGuard(new FakeWallet(), { fetch: fetchOf(DANGER), confirm });
    const err = await wallet.sendToken({ recipient: TO, amountInBaseUnits: "1" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(CustosGuardError);
    expect((err as CustosGuardError).status).toBe("block");
    expect((err as Error).message).toContain("Reported for draining wallets.");
    expect(wallet.sent).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("holds WARN and UNCHECKED without a human yes, and never auto-confirms", async () => {
    for (const fetch of [fetchOf(WARN), vi.fn(async () => { throw new TypeError("down"); }), fetchOf("not json shape")]) {
      const wallet = withCustosGuard(new FakeWallet(), { fetch: fetch as unknown as typeof globalThis.fetch });
      await expect(wallet.sendTransaction({ to: TO })).rejects.toMatchObject({ status: "needs_confirmation" });
      expect(wallet.sent).toHaveLength(0);
    }
    const wallet = withCustosGuard(new FakeWallet(), { fetch: fetchOf(WARN), confirm: async () => "yes" as unknown as boolean });
    await expect(wallet.sendTransaction({ to: TO })).rejects.toBeInstanceOf(CustosGuardError);
    expect(wallet.sent).toHaveLength(0);
  });

  it("sends WARN only after confirm resolves to exactly true", async () => {
    const confirm = vi.fn(async () => true);
    const wallet = withCustosGuard(new FakeWallet(), { fetch: fetchOf(WARN), confirm });
    await wallet.sendTransaction({ to: TO });
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(wallet.sent).toHaveLength(1);
  });

  it("treats an unsupported chain and an unencodable call as UNCHECKED, never safe", async () => {
    const fetch = fetchOf(SAFE);
    const eth = withCustosGuard(new FakeWallet(1), { fetch });
    await expect(eth.sendTransaction({ to: TO })).rejects.toMatchObject({ outcome: { status: "unchecked", uncheckedReason: "unsupported_chain" } });
    const bad = withCustosGuard(new FakeWallet(), { fetch });
    await expect(bad.sendTransaction({ to: TO, functionName: "nope", abi: erc20Abi })).rejects.toMatchObject({ outcome: { status: "unchecked" } });
    expect(fetch).not.toHaveBeenCalled();
    expect(eth.sent.length + bad.sent.length).toBe(0);
  });

  it("is idempotent", async () => {
    const fetch = fetchOf(SAFE);
    const wallet = withCustosGuard(withCustosGuard(new FakeWallet(), { fetch }), { fetch });
    await wallet.sendTransaction({ to: TO });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("works on the real ViemEVMWalletClient (private fields) with an address-only account and a mocked RPC", async () => {
    const rpc = vi.fn(async ({ method }: { method: string }) => {
      switch (method) {
        case "eth_chainId":
          return "0x38";
        case "eth_sendTransaction":
          return "0x" + "ab".repeat(32);
        case "eth_getTransactionReceipt":
          return { status: "0x1", transactionHash: "0x" + "ab".repeat(32), blockNumber: "0x1", blockHash: "0x" + "cd".repeat(32), logs: [], logsBloom: "0x" + "0".repeat(512), contractAddress: null, cumulativeGasUsed: "0x1", effectiveGasPrice: "0x1", from: FROM, gasUsed: "0x1", to: TO, transactionIndex: "0x0", type: "0x0" };
        case "eth_blockNumber":
          return "0x2";
        case "eth_getTransactionByHash":
          return { hash: "0x" + "ab".repeat(32), blockNumber: "0x1", blockHash: "0x" + "cd".repeat(32), from: FROM, to: TO, value: "0x1", input: "0x", nonce: "0x0", gas: "0x5208", gasPrice: "0x1", transactionIndex: "0x0", type: "0x0", v: "0x25", r: "0x1", s: "0x1", chainId: "0x38" };
        default:
          return null;
      }
    });
    const client = createWalletClient({ account: FROM, chain: bsc, pollingInterval: 5, transport: custom({ request: rpc as unknown as EIP1193RequestFn }) });
    const fetch = fetchOf(DANGER);
    const wallet = withCustosGuard(new ViemEVMWalletClient(client), { fetch });
    await expect(wallet.sendTransaction({ to: TO, value: 1n })).rejects.toBeInstanceOf(CustosGuardError);
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_sendTransaction")).toBe(false);

    const ok = withCustosGuard(new ViemEVMWalletClient(client), { fetch: fetchOf(SAFE) });
    await ok.sendTransaction({ to: TO, value: 1n });
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_sendTransaction")).toBe(true);
    expect(mainnet.id).toBe(1);
  });
});
