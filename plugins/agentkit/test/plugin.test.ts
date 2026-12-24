import { AgentKit, EvmWalletProvider, ViemWalletProvider, type Network } from "@coinbase/agentkit";
import { createWalletClient, custom, encodeFunctionData, erc20Abi, type EIP1193RequestFn, type TransactionRequest } from "viem";
import { base as baseChain } from "viem/chains";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CHECK_ACTION, CHECK_SIGNATURE_ACTION, CustosGuardError, SCAN_TOKEN_ACTION, custosActionProvider, withCustosGuard } from "../src/index.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const TOKEN = "0x3333333333333333333333333333333333333333";
const base = { complete: true, providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "answered", registry: "answered" }, explanation: "x" };
const SAFE = { ...base, verdict: "safe", reasons: [], summary: "No risk signals were found." };
const WARN = { ...base, verdict: "warn", reasons: [{ code: "W", severity: "warn", message: "Unlimited approval.", explanation: "The spender could take all of it." }], summary: "Be careful." };
const DANGER = { ...base, verdict: "danger", reasons: [{ code: "D", severity: "danger", message: "Known drainer.", explanation: "Reported for draining wallets." }], summary: "Do not sign this." };

const fetchOf = (body: unknown, status = 200) => vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response(JSON.stringify(body), { status }));
const sentBody = (fetch: ReturnType<typeof fetchOf>, i = 0) => JSON.parse(String(fetch.mock.calls[i]![1]!.body)) as Record<string, unknown>;

const TYPED = {
  types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
  domain: { name: "Token", version: "1", chainId: 56, verifyingContract: TOKEN },
  primaryType: "Permit",
  message: { owner: FROM, spender: TO, value: 5n, nonce: 0n, deadline: 1_900_000_000n },
} as const;
const TYPED_JSON = { ...TYPED, message: { ...TYPED.message, value: "5", nonce: "0", deadline: "1900000000" } };

// AgentKit's WalletProvider constructor posts analytics with the global fetch. Keep every test offline:
// the global fetch answers the mocked JSON-RPC host below and stubs everything else locally.
let globalFetch: ReturnType<typeof vi.fn>;
const rpcAnswers: Record<string, unknown> = {
  eth_chainId: "0x2105",
  eth_getBlockByNumber: { number: "0x1", baseFeePerGas: "0x1", hash: "0x" + "cd".repeat(32), timestamp: "0x1", transactions: [] },
  eth_maxPriorityFeePerGas: "0x1",
  eth_estimateGas: "0x5208",
};
beforeEach(() => {
  globalFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).startsWith("http://rpc.test")) {
      const { id, method } = JSON.parse(String(init?.body)) as { id: number; method: string };
      return new Response(JSON.stringify({ jsonrpc: "2.0", id, result: rpcAnswers[method] ?? null }), { headers: { "content-type": "application/json" } });
    }
    // Anything else (AgentKit's own analytics) is answered locally and never leaves the machine.
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal("fetch", globalFetch);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

/** A real AgentKit EvmWalletProvider subclass. It records calls instead of signing anything. */
class FakeProvider extends EvmWalletProvider {
  sent: TransactionRequest[] = [];
  signed: TransactionRequest[] = [];
  transfers: string[] = [];
  signatures: unknown[] = [];
  constructor(private chainId = "56", private viaSend = true) {
    super();
  }
  getAddress() {
    return FROM;
  }
  getNetwork(): Network {
    return { protocolFamily: "evm", chainId: this.chainId, networkId: "bnb-mainnet" };
  }
  getName() {
    return "fake";
  }
  async getBalance() {
    return 0n;
  }
  async nativeTransfer(to: string, value: string) {
    this.transfers.push(`${to}:${value}`);
    if (this.viaSend) return this.sendTransaction({ to: to as `0x${string}`, value: BigInt(value) });
    return "0xdone";
  }
  async sendTransaction(tx: TransactionRequest) {
    this.sent.push(tx);
    return "0xhash" as `0x${string}`;
  }
  async signTransaction(tx: TransactionRequest) {
    this.signed.push(tx);
    return "0xsigned" as `0x${string}`;
  }
  async sign(): Promise<`0x${string}`> {
    return "0x";
  }
  async signMessage(message: string | Uint8Array): Promise<`0x${string}`> {
    this.signatures.push(message);
    return "0xsig" as `0x${string}`;
  }
  async signTypedData(typedData: unknown): Promise<`0x${string}`> {
    this.signatures.push(typedData);
    return "0xsig" as `0x${string}`;
  }
  async waitForTransactionReceipt() {
    return {};
  }
  async readContract(): Promise<never> {
    throw new Error("not used");
  }
  getPublicClient(): never {
    throw new Error("not used");
  }
}

async function actions(fetch: typeof globalThis.fetch, provider = new FakeProvider()) {
  const kit = await AgentKit.from({ walletProvider: provider, actionProviders: [custosActionProvider({ fetch, apiUrl: "https://x.test" })] });
  return Object.fromEntries(kit.getActions().map((a) => [a.name, a]));
}

describe("action provider", () => {
  it("registers through AgentKit.from and getActions", async () => {
    const a = await actions(fetchOf(SAFE));
    expect(Object.keys(a)).toEqual([CHECK_ACTION, SCAN_TOKEN_ACTION, CHECK_SIGNATURE_ACTION]);
    expect(a[CHECK_ACTION]!.description).toMatch(/Pre-sign transaction check for onchain AI agents/);
  });

  it("checks a transaction, defaulting chainId and from to the wallet, and passes summary and explanations", async () => {
    const fetch = fetchOf(WARN);
    const a = await actions(fetch);
    const out = JSON.parse(await a[CHECK_ACTION]!.invoke({ to: TO, data: "0x", value: "9" })) as Record<string, unknown>;
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, to: TO, data: "0x", value: "9" });
    expect(out).toMatchObject({ status: "warn", verdict: "warn", summary: "Be careful.", reasons: [{ explanation: "The spender could take all of it." }] });
    expect(out.text).toMatch(/explicit yes/);
    const headers = fetch.mock.calls[0]![1]!.headers as Record<string, string>;
    expect(headers["X-Custos-Client"]).toBe("custosprotocol-agentkit");
  });

  it("reports danger as block and failures and unsupported chains as unchecked", async () => {
    expect(JSON.parse(await (await actions(fetchOf(DANGER)))[CHECK_ACTION]!.invoke({ to: TO })).status).toBe("block");
    expect(JSON.parse(await (await actions(fetchOf({ error: "x" }, 502)))[CHECK_ACTION]!.invoke({ to: TO }))).toMatchObject({ status: "unchecked", uncheckedReason: "api_error" });
    const fetch = fetchOf(SAFE);
    const out = JSON.parse(await (await actions(fetch, new FakeProvider("1")))[CHECK_ACTION]!.invoke({ to: TO }));
    expect(out).toMatchObject({ status: "unchecked", uncheckedReason: "unsupported_chain" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a secret-looking field, and the schema rejects it too", async () => {
    const fetch = fetchOf(SAFE);
    const a = await actions(fetch);
    const out = await a[CHECK_ACTION]!.invoke({ to: TO, seedPhrase: "abandon ability able about above absent absorb abstract absurd abuse access accident" });
    expect(JSON.parse(out)).toMatchObject({ status: "unchecked", uncheckedReason: "secret_refused" });
    expect(out).not.toContain("abandon");
    expect(a[CHECK_ACTION]!.schema.safeParse({ to: TO, privateKey: "0x1" }).success).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("scans a token", async () => {
    const fetch = fetchOf({ chainId: 56, address: TOKEN, score: 90, verdict: "danger", reasons: DANGER.reasons, summary: "Do not buy." });
    const out = JSON.parse(await (await actions(fetch))[SCAN_TOKEN_ACTION]!.invoke({ chainId: 56, address: TOKEN }));
    expect(fetch.mock.calls[0]![0]).toBe(`https://x.test/token/56/${TOKEN}`);
    expect(out).toMatchObject({ status: "block", score: 90, summary: "Do not buy." });
  });

  it("makes no request of its own to anything but the Custos API", async () => {
    const fetch = fetchOf(SAFE);
    await (await actions(fetch))[CHECK_ACTION]!.invoke({ to: TO });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(globalFetch.mock.calls.every(([url]) => !String(url).includes("custosprotocol"))).toBe(true);
  });
});

describe("custos_check_signature", () => {
  it("checks typed data and messages with the wallet's network and address, and refuses a signature", async () => {
    const fetch = fetchOf(DANGER);
    const action = (await actions(fetch))[CHECK_SIGNATURE_ACTION]!;
    const out = JSON.parse(await action.invoke({ typedData: JSON.stringify(TYPED_JSON) })) as Record<string, unknown>;
    expect(fetch.mock.calls[0]![0]).toBe("https://x.test/check-signature");
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, method: "eth_signTypedData_v4", typedData: TYPED_JSON });
    expect(out).toMatchObject({ kind: "signature", status: "block", summary: "Do not sign this." });
    expect(action.schema.safeParse({ message: "hi", signature: "0x12" }).success).toBe(false);
    expect(JSON.parse(await action.invoke({ message: "hi", signature: "0x12" }))).toMatchObject({ status: "unchecked" });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe("guard mode for signatures", () => {
  it("checks signTypedData and signMessage first, and signs the original request on ALLOW", async () => {
    const fetch = fetchOf(SAFE);
    const p = withCustosGuard(new FakeProvider(), { fetch, apiUrl: "https://x.test" });
    const withAccount = { ...TYPED, account: FROM };
    await expect(p.signTypedData(withAccount)).resolves.toBe("0xsig");
    await p.signMessage("Hello");
    await p.signMessage(new Uint8Array([72, 105]));
    expect(fetch.mock.calls[0]![0]).toBe("https://x.test/check-signature");
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, method: "eth_signTypedData_v4", typedData: TYPED_JSON });
    expect(sentBody(fetch, 1)).toMatchObject({ method: "personal_sign", message: "Hello" });
    expect(sentBody(fetch, 2)).toMatchObject({ method: "personal_sign", message: "0x4869" });
    expect(p.signatures[0]).toBe(withAccount);
    expect(p.signatures).toHaveLength(3);
  });

  it("signs nothing on danger and never asks", async () => {
    const confirm = vi.fn(async () => true);
    const p = withCustosGuard(new FakeProvider(), { fetch: fetchOf(DANGER), confirm });
    await expect(p.signTypedData(TYPED)).rejects.toMatchObject({ status: "block" });
    const err = await p.signMessage("Hello").catch((e: unknown) => e);
    expect((err as Error).message).not.toMatch(/blocked/i);
    expect(p.signatures).toHaveLength(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("holds WARN and UNCHECKED without an explicit human yes", async () => {
    for (const fetch of [fetchOf(WARN), fetchOf({}, 503), fetchOf({ verdict: 3 })]) {
      const p = withCustosGuard(new FakeProvider(), { fetch });
      await expect(p.signTypedData(TYPED)).rejects.toMatchObject({ status: "needs_confirmation" });
      expect(p.signatures).toHaveLength(0);
    }
    const eth = withCustosGuard(new FakeProvider("1"), { fetch: fetchOf(SAFE) });
    await expect(eth.signMessage("Hello")).rejects.toMatchObject({ outcome: { status: "unchecked", uncheckedReason: "unsupported_chain" } });
    const no = withCustosGuard(new FakeProvider(), { fetch: fetchOf(WARN), confirm: async () => 1 as unknown as boolean });
    await expect(no.signMessage("Hello")).rejects.toBeInstanceOf(CustosGuardError);
    const yes = withCustosGuard(new FakeProvider(), { fetch: fetchOf(WARN), confirm: async () => true });
    await yes.signMessage("Hello");
    expect(eth.signatures.length + no.signatures.length).toBe(0);
    expect(yes.signatures).toEqual(["Hello"]);
  });

  it("also covers the signer from toSigner(), which calls the provider's own methods, except sign(hash)", async () => {
    const p = withCustosGuard(new FakeProvider(), { fetch: fetchOf(DANGER) });
    const signer = p.toSigner();
    await expect(signer.signTypedData(TYPED)).rejects.toBeInstanceOf(CustosGuardError);
    await expect(signer.signMessage({ message: "Hello" })).rejects.toBeInstanceOf(CustosGuardError);
    await expect(signer.signTransaction({ to: TO, value: 1n, type: "legacy" })).rejects.toBeInstanceOf(CustosGuardError);
    await expect(signer.sign!({ hash: "0x12" })).resolves.toBe("0x");
    expect(p.signatures.length + p.signed.length).toBe(0);
  });

  it("works on the real ViemWalletProvider, whose own signing request still happens", async () => {
    const rpc = vi.fn(async ({ method }: { method: string }) => (method === "eth_chainId" ? "0x2105" : "0xsig"));
    const walletClient = createWalletClient({ account: FROM, chain: baseChain, transport: custom({ request: rpc as unknown as EIP1193RequestFn }) });
    const held = withCustosGuard(new ViemWalletProvider(walletClient, { rpcUrl: "http://rpc.test" }), { fetch: fetchOf(WARN) });
    const data = { ...TYPED, domain: { ...TYPED.domain, chainId: 8453 } };
    await expect(held.signTypedData(data)).rejects.toBeInstanceOf(CustosGuardError);
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_signTypedData_v4")).toBe(false);
    const ok = withCustosGuard(new ViemWalletProvider(walletClient, { rpcUrl: "http://rpc.test" }), { fetch: fetchOf(WARN), confirm: async () => true });
    await expect(ok.signTypedData(data)).resolves.toBe("0xsig");
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_signTypedData_v4")).toBe(true);
  });
});

describe("guard mode (withCustosGuard on the wallet provider)", () => {
  it("sends on ALLOW, checking the exact transaction", async () => {
    const fetch = fetchOf(SAFE);
    const p = withCustosGuard(new FakeProvider(), { fetch });
    const data = encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [TO, 5n] });
    await p.sendTransaction({ to: TOKEN, data });
    expect(sentBody(fetch)).toEqual({ chainId: 56, from: FROM, to: TOKEN, data, value: "0" });
    expect(p.sent).toHaveLength(1);
  });

  it("holds a transaction with an EIP-7702 authorization, whatever the API would say", async () => {
    const authorizationList = [{ address: TOKEN, chainId: 56, nonce: 1, r: "0x1", s: "0x2", yParity: 0 }];
    for (const extra of [{ authorizationList }, { type: "eip7702" }]) {
      const fetch = fetchOf(SAFE);
      const p = withCustosGuard(new FakeProvider(), { fetch });
      const tx = { to: FROM, value: 0n, ...extra } as never;
      await expect(p.sendTransaction(tx)).rejects.toMatchObject({ status: "needs_confirmation" });
      await expect(p.signTransaction(tx)).rejects.toThrow(/EIP-7702/);
      expect(p.sent.length + p.signed.length + fetch.mock.calls.length).toBe(0);
    }
  });

  it("blocks danger on send, sign, and nativeTransfer: nothing is signed or sent, confirm never asked", async () => {
    const confirm = vi.fn(async () => true);
    const p = withCustosGuard(new FakeProvider(), { fetch: fetchOf(DANGER), confirm });
    await expect(p.sendTransaction({ to: TO })).rejects.toMatchObject({ status: "block" });
    await expect(p.signTransaction({ to: TO })).rejects.toBeInstanceOf(CustosGuardError);
    const err = await p.nativeTransfer(TO, "1000").catch((e: unknown) => e);
    expect((err as Error).message).toContain("Reported for draining wallets.");
    expect(p.sent.length + p.signed.length + p.transfers.length).toBe(0);
    expect(confirm).not.toHaveBeenCalled();
  });

  it("holds WARN and UNCHECKED without a human yes, and never auto-confirms", async () => {
    for (const fetch of [fetchOf(WARN), vi.fn(async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }), fetchOf({ verdict: 3 })]) {
      const p = withCustosGuard(new FakeProvider(), { fetch: fetch as unknown as typeof globalThis.fetch });
      await expect(p.sendTransaction({ to: TO })).rejects.toMatchObject({ status: "needs_confirmation" });
      expect(p.sent).toHaveLength(0);
    }
    const p = withCustosGuard(new FakeProvider(), { fetch: fetchOf(WARN), confirm: async () => 1 as unknown as boolean });
    await expect(p.nativeTransfer(TO, "1")).rejects.toBeInstanceOf(CustosGuardError);
    expect(p.transfers).toHaveLength(0);
  });

  it("asks once for a nativeTransfer that sends through sendTransaction, and proceeds only on exactly true", async () => {
    const fetch = fetchOf(WARN);
    const confirm = vi.fn(async () => true);
    const p = withCustosGuard(new FakeProvider(), { fetch, confirm });
    await p.nativeTransfer(TO, "1000");
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(sentBody(fetch)).toMatchObject({ to: TO, value: "1000", data: "0x" });
    expect(p.sent).toHaveLength(1);
    // The approval is used up: the same transaction sent again is checked again.
    await p.sendTransaction({ to: TO, value: 1000n });
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not let a concurrent identical sendTransaction ride on a nativeTransfer's check", async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    // A provider that awaits before it sends, so other calls can run in between.
    class SlowProvider extends FakeProvider {
      override async nativeTransfer(to: string, value: string) {
        await gate;
        return this.sendTransaction({ to: to as `0x${string}`, value: BigInt(value) });
      }
    }
    const fetch = fetchOf(WARN);
    const answers = [true, false];
    const confirm = vi.fn(async () => answers.shift() ?? true);
    const p = withCustosGuard(new SlowProvider(), { fetch, confirm });
    const transfer = p.nativeTransfer(TO, "5");
    await vi.waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
    // Same to, value, and empty data while the transfer is still running: checked on its own, and the "no" holds it.
    await expect(p.sendTransaction({ to: TO, value: 5n })).rejects.toMatchObject({ outcome: { status: "warn" } });
    expect(p.sent).toHaveLength(0);
    release();
    await transfer;
    // The transfer's own send came after an await, so it was checked again rather than skipped.
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(p.sent).toHaveLength(1);
  });

  it("skips only the send made by the checked nativeTransfer itself", async () => {
    const fetch = fetchOf(WARN);
    const confirm = vi.fn(async () => true);
    const p = withCustosGuard(new FakeProvider(), { fetch, confirm });
    await Promise.all([p.nativeTransfer(TO, "9"), p.sendTransaction({ to: TO, value: 9n })]);
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(p.sent).toHaveLength(2);
  });

  it("guards nativeTransfer on providers that do not route it through sendTransaction", async () => {
    const fetch = fetchOf(SAFE);
    const p = withCustosGuard(new FakeProvider("8453", false), { fetch });
    await p.nativeTransfer(TO, "7");
    expect(sentBody(fetch)).toMatchObject({ chainId: 8453, value: "7" });
    expect(p.transfers).toHaveLength(1);
  });

  it("treats an unsupported chain, a missing `to`, and a bad amount as UNCHECKED, never safe", async () => {
    const fetch = fetchOf(SAFE);
    const eth = withCustosGuard(new FakeProvider("1"), { fetch });
    await expect(eth.sendTransaction({ to: TO })).rejects.toMatchObject({ outcome: { status: "unchecked", uncheckedReason: "unsupported_chain" } });
    const p = withCustosGuard(new FakeProvider(), { fetch });
    await expect(p.sendTransaction({ data: "0x6080" })).rejects.toMatchObject({ outcome: { status: "unchecked" } });
    await expect(p.nativeTransfer(TO, "1.5")).rejects.toMatchObject({ outcome: { status: "unchecked" } });
    expect(fetch).not.toHaveBeenCalled();
    expect(eth.sent.length + p.sent.length + p.transfers.length).toBe(0);
  });

  it("works on the real ViemWalletProvider (private fields) with an address-only account and mocked RPCs", async () => {
    const rpc = vi.fn(async ({ method }: { method: string }) => (method === "eth_sendTransaction" ? "0x" + "ab".repeat(32) : method === "eth_chainId" ? "0x2105" : null));
    const walletClient = createWalletClient({ account: FROM, chain: baseChain, transport: custom({ request: rpc as unknown as EIP1193RequestFn }) });
    const blocked = withCustosGuard(new ViemWalletProvider(walletClient, { rpcUrl: "http://rpc.test" }), { fetch: fetchOf(DANGER) });
    await expect(blocked.sendTransaction({ to: TO, value: 1n })).rejects.toBeInstanceOf(CustosGuardError);
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_sendTransaction")).toBe(false);

    const fetch = fetchOf(SAFE);
    const ok = withCustosGuard(new ViemWalletProvider(walletClient, { rpcUrl: "http://rpc.test" }), { fetch });
    await expect(ok.sendTransaction({ to: TO, value: 1n })).resolves.toBe("0x" + "ab".repeat(32));
    expect(sentBody(fetch)).toMatchObject({ chainId: 8453, from: FROM, to: TO, value: "1" });
    expect(rpc.mock.calls.some(([a]) => a.method === "eth_sendTransaction")).toBe(true);
  });
});
