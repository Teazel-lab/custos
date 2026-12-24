import type { Action, HandlerCallback, IAgentRuntime, Memory } from "@elizaos/core";
import { describe, expect, it, vi } from "vitest";
import custosPlugin, {
  CHECK_ACTION,
  CHECK_SIGNATURE_ACTION,
  NOTHING_TO_CHECK,
  SAFETY_PROVIDER,
  SCAN_TOKEN_ACTION,
  createCustosPlugin,
  guardPluginActions,
  withCustosGuard,
  type GuardActionOptions,
} from "../src/index.js";

const FROM = "0x1111111111111111111111111111111111111111";
const TO = "0x2222222222222222222222222222222222222222";
const TX = { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" };
const base = { complete: true, providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "answered", registry: "answered" }, explanation: "x" };
const SAFE = { ...base, verdict: "safe", reasons: [], summary: "No risk signals were found." };
const WARN = { ...base, verdict: "warn", reasons: [{ code: "W", severity: "warn", message: "Unlimited approval.", explanation: "The spender could take all of it." }], summary: "Be careful." };
const DANGER = { ...base, verdict: "danger", reasons: [{ code: "D", severity: "danger", message: "Known drainer.", explanation: "Reported for draining wallets." }], summary: "Do not sign this." };

const runtime = {} as IAgentRuntime;
const msg = (content: Record<string, unknown>) => ({ entityId: "u", roomId: "r", content }) as unknown as Memory;
const fetchOf = (body: unknown, status = 200) => vi.fn(async () => new Response(JSON.stringify(body), { status }));
const getAction = (actions: Action[] | undefined, name: string) => actions!.find((a) => a.name === name)!;

describe("plugin shape", () => {
  it("has the check, scan and signature actions and the safety provider", () => {
    expect(custosPlugin.name).toBe("custos");
    expect(custosPlugin.actions!.map((a) => a.name)).toEqual([CHECK_ACTION, SCAN_TOKEN_ACTION, CHECK_SIGNATURE_ACTION]);
    expect(custosPlugin.providers!.map((p) => p.name)).toEqual([SAFETY_PROVIDER]);
    expect(custosPlugin.description).toMatch(/Pre-sign transaction check for onchain AI agents/);
  });

  it("safety provider states the rules and makes no request", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    const result = await custosPlugin.providers![0]!.get(runtime, msg({}), {} as never);
    expect(result.text).toMatch(/BLOCK/);
    expect(result.text).toMatch(/explicit yes/);
    expect(result.text).toMatch(/custosprotocol\.com\/terms/);
    expect(fetch).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("CUSTOS_CHECK", () => {
  it.each([
    ["ElizaOS 2 parameters", msg({ text: "check it" }), { parameters: TX }],
    ["message content", msg({ text: "check", transaction: TX }), undefined],
    ["JSON in the text", msg({ text: `please check ${JSON.stringify(TX)} thanks` }), undefined],
  ])("reads the transaction from %s and returns summary and explanations", async (_l, message, options) => {
    const fetch = fetchOf(WARN);
    const action = getAction(createCustosPlugin({ fetch }).actions, CHECK_ACTION);
    const callback = vi.fn(async () => []) as unknown as HandlerCallback;
    const result = await action.handler(runtime, message, undefined, options as never, callback);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ success: true, values: { custosStatus: "warn", custosVerdict: "warn" } });
    expect(result!.text).toContain("Be careful.");
    expect(result!.text).toContain("The spender could take all of it.");
    expect(result!.text).toMatch(/explicit yes/);
    expect(callback).toHaveBeenCalledWith({ text: result!.text, actions: [CHECK_ACTION] });
  });

  it("returns BLOCK for danger", async () => {
    const action = getAction(createCustosPlugin({ fetch: fetchOf(DANGER) }).actions, CHECK_ACTION);
    const result = await action.handler(runtime, msg({ transaction: TX }));
    expect(result).toMatchObject({ success: true, values: { custosStatus: "block" } });
    expect(result!.text).toMatch(/BLOCK/);
  });

  it("returns UNCHECKED on an API failure and on an unsupported chain", async () => {
    const down = getAction(createCustosPlugin({ fetch: fetchOf({ error: "x" }, 503) }).actions, CHECK_ACTION);
    expect(await down.handler(runtime, msg({ transaction: TX }))).toMatchObject({ success: false, values: { custosStatus: "unchecked" } });
    const fetch = fetchOf(SAFE);
    const eth = getAction(createCustosPlugin({ fetch }).actions, CHECK_ACTION);
    const result = await eth.handler(runtime, msg({ transaction: { ...TX, chainId: 1 } }));
    expect(result).toMatchObject({ success: false, values: { custosStatus: "unchecked" } });
    expect(result!.text).not.toMatch(/ALLOW/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses a secret-looking field and sends nothing", async () => {
    const fetch = fetchOf(SAFE);
    const action = getAction(createCustosPlugin({ fetch }).actions, CHECK_ACTION);
    const result = await action.handler(runtime, msg({ transaction: { ...TX, privateKey: "0x" + "cd".repeat(32) } }));
    expect(fetch).not.toHaveBeenCalled();
    expect(result!.text).toMatch(/never accepts a private key/);
    expect(JSON.stringify(result)).not.toContain("cdcdcdcd");
  });

  it.each(["xprv", "backupPhrase", "privKey"])("refuses a field named %s instead of dropping it", async (name) => {
    const fetch = fetchOf(SAFE);
    const plugin = createCustosPlugin({ fetch });
    const signature = { chainId: 56, method: "personal_sign", message: "Hello" };
    for (const [action, content] of [[CHECK_ACTION, { transaction: { ...TX, [name]: "abc" } }], [CHECK_SIGNATURE_ACTION, { signatureRequest: { ...signature, [name]: "abc" } }]] as const) {
      const result = await getAction(plugin.actions, action).handler(runtime, msg(content));
      expect(result!.text).toMatch(/never accepts a private key/);
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("asks for the exact transaction instead of guessing from free text", async () => {
    const fetch = fetchOf(SAFE);
    const action = getAction(createCustosPlugin({ fetch }).actions, CHECK_ACTION);
    const result = await action.handler(runtime, msg({ text: "send 1 BNB to my friend" }));
    expect(fetch).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false });
  });
});

describe("CUSTOS_SCAN_TOKEN", () => {
  it("scans a token", async () => {
    const fetch = fetchOf({ chainId: 56, address: TO, score: 80, verdict: "danger", reasons: DANGER.reasons, summary: "Do not buy." });
    const action = getAction(createCustosPlugin({ fetch, apiUrl: "https://x.test" }).actions, SCAN_TOKEN_ACTION);
    const result = await action.handler(runtime, msg({}), undefined, { parameters: { chainId: 56, address: TO } } as never);
    expect((fetch.mock.calls[0] as unknown[])[0]).toBe(`https://x.test/token/56/${TO}`);
    expect(result).toMatchObject({ success: true, values: { custosStatus: "block" } });
    expect(result!.text).toContain("Risk score: 80/100");
  });

  it("refuses a secret next to the token", async () => {
    const fetch = fetchOf({});
    const action = getAction(createCustosPlugin({ fetch }).actions, SCAN_TOKEN_ACTION);
    const result = await action.handler(runtime, msg({}), undefined, { parameters: { chainId: 56, address: TO, mnemonic: "a b c" } } as never);
    expect(fetch).not.toHaveBeenCalled();
    expect(result!.text).toMatch(/never accepts/);
  });
});

describe("guard mode", () => {
  const makeWallet = () => {
    const handler = vi.fn(async () => ({ success: true, text: "sent" }));
    const action: Action = { name: "SEND_TOKENS", description: "Send tokens.", validate: async () => true, handler, similes: ["TRANSFER"] };
    return { action, handler };
  };
  const getTransaction = () => TX;

  it("runs the wrapped action on ALLOW and keeps its identity", async () => {
    const { action, handler } = makeWallet();
    const guarded = withCustosGuard(action, { fetch: fetchOf(SAFE), getTransaction });
    expect(guarded.name).toBe("SEND_TOKENS");
    expect(guarded.similes).toEqual(["TRANSFER"]);
    expect(await guarded.handler(runtime, msg({}))).toEqual({ success: true, text: "sent" });
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("blocks danger: the wrapped action never runs, and confirm is never asked", async () => {
    const { action, handler } = makeWallet();
    const confirm = vi.fn(async () => true);
    const callback = vi.fn(async () => []) as unknown as HandlerCallback;
    const result = await withCustosGuard(action, { fetch: fetchOf(DANGER), getTransaction, confirm }).handler(runtime, msg({}), undefined, undefined, callback);
    expect(handler).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, error: "Custos returned a danger verdict.", values: { custosStatus: "block", custosHeld: true } });
    expect(result!.text).toContain("Reported for draining wallets.");
    expect(callback).toHaveBeenCalled();
  });

  it("holds WARN without a confirm hook and never auto-confirms", async () => {
    const { action, handler } = makeWallet();
    const result = await withCustosGuard(action, { fetch: fetchOf(WARN), getTransaction }).handler(runtime, msg({ text: "yes, confirm" }));
    expect(handler).not.toHaveBeenCalled();
    expect(result).toMatchObject({ success: false, values: { custosStatus: "warn", custosHeld: true } });
  });

  it("runs WARN only after the human confirm hook says exactly true", async () => {
    const { action, handler } = makeWallet();
    await withCustosGuard(action, { fetch: fetchOf(WARN), getTransaction, confirm: async () => "yes" as unknown as boolean }).handler(runtime, msg({}));
    expect(handler).not.toHaveBeenCalled();
    await withCustosGuard(action, { fetch: fetchOf(WARN), getTransaction, confirm: async () => true }).handler(runtime, msg({}));
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("treats a failed check, an unreadable transaction, and an unsupported chain as UNCHECKED, never safe", async () => {
    for (const [fetch, extractor] of [
      [vi.fn(async () => { throw new TypeError("down"); }), getTransaction],
      [fetchOf(SAFE), () => null],
      [fetchOf(SAFE), () => { throw new Error("parse"); }],
      [fetchOf(SAFE), () => ({ ...TX, chainId: 1 })],
    ] as const) {
      const { action, handler } = makeWallet();
      const result = await withCustosGuard(action, { fetch: fetch as unknown as typeof globalThis.fetch, getTransaction: extractor }).handler(runtime, msg({}));
      expect(handler).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, values: { custosStatus: "unchecked", custosHeld: true } });
      expect(result!.text).toMatch(/UNCHECKED/);
    }
  });

  it("guardPluginActions wraps only the named actions", async () => {
    const { action, handler } = makeWallet();
    const other: Action = { name: "GET_BALANCE", description: "b", validate: async () => true, handler: async () => ({ success: true }) };
    const plugin = guardPluginActions({ name: "wallet", description: "w", actions: [action, other] }, { fetch: fetchOf(DANGER), getTransaction, actions: ["SEND_TOKENS"] });
    expect(plugin.actions![1]).toBe(other);
    await plugin.actions![0]!.handler(runtime, msg({}));
    expect(handler).not.toHaveBeenCalled();
  });

  describe("signature requests", () => {
    const getSignature = () => ({ chainId: 56, from: FROM, message: "Hello" });

    it("checks getSignature before the wrapped action, with the same rules", async () => {
      const fetch = fetchOf(WARN);
      const held = makeWallet();
      const result = await withCustosGuard(held.action, { fetch, getSignature }).handler(runtime, msg({ text: "yes" }));
      expect(String((fetch.mock.calls[0] as unknown[])[0])).toMatch(/\/check-signature$/);
      expect(held.handler).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, values: { custosStatus: "warn", custosHeld: true } });
      await withCustosGuard(held.action, { fetch: fetchOf(WARN), getSignature, confirm: async () => true }).handler(runtime, msg({}));
      expect(held.handler).toHaveBeenCalledTimes(1);
    });

    it("never runs the action on danger, never asks, and does not say blocked", async () => {
      const { action, handler } = makeWallet();
      const confirm = vi.fn(async () => true);
      const result = await withCustosGuard(action, { fetch: fetchOf(DANGER), getSignature, confirm }).handler(runtime, msg({}));
      expect(handler).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      expect(result).toMatchObject({ success: false, values: { custosStatus: "block" } });
      expect(`${result!.text} ${String(result!.error)}`).not.toMatch(/blocked/i);
    });

    it("holds an unreadable request as UNCHECKED, with one extractor, both, or none", async () => {
      const fail = () => { throw new Error("parse"); };
      for (const extractors of [{ getSignature: () => null }, { getSignature: fail }, { getTransaction: () => null, getSignature: () => null }, { getTransaction, getSignature: fail }, { getTransaction: fail, getSignature }, {},
        // One readable request never covers for the other one.
        { getTransaction: () => null, getSignature }, { getTransaction, getSignature: () => null }, { getTransaction: () => undefined, getSignature }, { getTransaction, getSignature: async () => undefined },
        // Nothing left to check is not a check.
        { getTransaction: () => NOTHING_TO_CHECK }, { getSignature: () => NOTHING_TO_CHECK }, { getTransaction: () => NOTHING_TO_CHECK, getSignature: () => NOTHING_TO_CHECK },
        { getTransaction: () => null, getSignature: () => NOTHING_TO_CHECK }, { getTransaction: () => NOTHING_TO_CHECK, getSignature: () => null }] as Pick<GuardActionOptions, "getTransaction" | "getSignature">[]) {
        const { action, handler } = makeWallet();
        const result = await withCustosGuard(action, { fetch: fetchOf(SAFE), ...extractors }).handler(runtime, msg({}));
        expect(handler).not.toHaveBeenCalled();
        expect(result).toMatchObject({ success: false, values: { custosStatus: "unchecked", custosHeld: true } });
        expect(result!.text).toMatch(/could not be read before it ran/);
      }
    });

    it("checks both when an action sends and signs, and skips one only for NOTHING_TO_CHECK", async () => {
      const both = fetchOf(SAFE);
      const { action, handler } = makeWallet();
      await withCustosGuard(action, { fetch: both, getTransaction, getSignature }).handler(runtime, msg({}));
      expect(both).toHaveBeenCalledTimes(2);
      const urls = (fetch: ReturnType<typeof fetchOf>) => fetch.mock.calls.map((call) => new URL(String((call as unknown[])[0])).pathname);
      const signs = fetchOf(SAFE);
      await withCustosGuard(action, { fetch: signs, getTransaction: () => NOTHING_TO_CHECK, getSignature }).handler(runtime, msg({}));
      expect(urls(signs)).toEqual(["/check-signature"]);
      const sends = fetchOf(SAFE);
      await withCustosGuard(action, { fetch: sends, getTransaction, getSignature: () => NOTHING_TO_CHECK }).handler(runtime, msg({}));
      expect(urls(sends)).toEqual(["/check"]);
      expect(handler).toHaveBeenCalledTimes(3);
    });

    it("asks for each part on its own, so a yes to one does not cover an unknown other", async () => {
      const { action, handler } = makeWallet();
      const asked: string[] = [];
      const confirm = vi.fn(async ({ outcome }: { outcome: { kind: string; status: string } }) => { asked.push(`${outcome.kind} ${outcome.status}`); return outcome.kind === "transaction"; });
      await withCustosGuard(action, { fetch: fetchOf(WARN), getTransaction, getSignature: () => null, confirm }).handler(runtime, msg({}));
      expect(asked).toEqual(["transaction warn", "signature unchecked"]);
      expect(handler).not.toHaveBeenCalled();
      await withCustosGuard(action, { fetch: fetchOf(WARN), getTransaction, getSignature: () => null, confirm: async () => true }).handler(runtime, msg({}));
      expect(handler).toHaveBeenCalledTimes(1);
    });
  });
});

describe("CUSTOS_CHECK_SIGNATURE", () => {
  const TYPED = { types: { Mail: [{ name: "to", type: "address" }] }, domain: { chainId: 56 }, primaryType: "Mail", message: { to: TO } };
  const REQUEST = { chainId: 56, from: FROM, method: "eth_signTypedData_v4", typedData: TYPED };

  it.each([
    ["parameters, with typed data as a JSON string", msg({ text: "check it" }), { parameters: { ...REQUEST, typedData: JSON.stringify(TYPED) } }],
    ["message content", msg({ signatureRequest: REQUEST }), undefined],
    ["JSON in the text", msg({ text: `check ${JSON.stringify(REQUEST)}` }), undefined],
  ])("reads the request from %s", async (_l, message, options) => {
    const fetch = fetchOf(WARN);
    const action = getAction(createCustosPlugin({ fetch, apiUrl: "https://x.test" }).actions, CHECK_SIGNATURE_ACTION);
    const result = await action.handler(runtime, message, undefined, options as never);
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://x.test/check-signature");
    expect(JSON.parse(String(init.body))).toEqual(REQUEST);
    expect(result).toMatchObject({ success: true, values: { custosStatus: "warn" } });
    expect(result!.text).toContain("The spender could take all of it.");
  });

  it("asks for the request instead of guessing, and refuses a key or a signature", async () => {
    const fetch = fetchOf(SAFE);
    const action = getAction(createCustosPlugin({ fetch }).actions, CHECK_SIGNATURE_ACTION);
    expect(await action.handler(runtime, msg({ text: "sign the permit", message: "hi" }))).toMatchObject({ success: false, values: { custosStatus: "unchecked" } });
    for (const extra of [{ privateKey: "0x" + "cd".repeat(32) }, { signature: "0xcdcdcdcd" }]) {
      const result = await action.handler(runtime, msg({ signatureRequest: { ...REQUEST, ...extra } }));
      expect(result).toMatchObject({ success: false, values: { custosStatus: "unchecked" } });
      expect(JSON.stringify(result)).not.toContain("cdcdcdcd");
    }
    expect(fetch).not.toHaveBeenCalled();
  });
});
