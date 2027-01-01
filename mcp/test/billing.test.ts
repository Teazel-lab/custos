import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { checkSignature, checkTransaction, lookupStatus, PRODUCTION_API_URL } from "../src/api.js";
import { depositInstructions, PAY_TO, PLANS, readBalance, readKeys, readPlans, subscribeInstructions, USDC_BASE } from "../src/billing.js";
import { createServer } from "../src/server.js";

/** Written out here on purpose, so a change to the constant fails a test. */
const WALLET = "0x46812349266F3D638871080CdF10e8502DC57d03";
const KEY = `custos_${"a".repeat(24)}_${"b".repeat(64)}`;
const ENV = { CUSTOS_API_KEY: KEY };
const FROM = "0x0000000000000000000000000000000000000001";
const TO = "0x0000000000000000000000000000000000000002";
const TX = { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" };
const SIGNATURE = { chainId: 1, from: FROM, method: "personal_sign", message: "Hello" };

const CHECK = {
  chainId: 1,
  verdict: "warn",
  complete: true,
  reasons: [],
  providers: { goplus: "answered", honeypot: "skipped", scamSniffer: "answered", registry: "skipped" },
  signature: { method: "personal_sign", kind: "message", recognized: true, permissions: [], deadline: null },
  explanation: "Verdict: warn.",
  summary: "A message.",
};
const REMINDER = { message: "You have 200 prepaid Custos checks left.", prepaidChecks: 200, lastCheckAt: "2027-01-10T12:00:00.000Z" };
const BILLING = { source: "prepaid", freeMonthlyRemaining: 0, prepaidChecks: 199, totalChecksRemaining: 199, balanceReminder: REMINDER };
const BALANCE = {
  accountId: `acct_${"a".repeat(24)}`, freeMonthlyRemaining: 25, freeMonthlyLimit: 25, freeResetsAt: "2027-02-01T00:00:00.000Z", prepaidChecks: 200, prepaidUsd: "1.00",
  totalChecksRemaining: 225, pricePerCheckUsd: "0.005", lastCheckAt: null, lastReminderAt: null, balanceReminder: REMINDER,
};
const OPEN = {
  depositId: `base:${FROM}:0x${"c".repeat(64)}`, amountUsd: "1.00", status: "unresolved", createdAt: "2027-01-10T12:00:00.000Z",
  message: "An earlier deposit of $1.00 is still being confirmed. Do not sign a new payment yet.",
};
const terms = (extra: Record<string, unknown> = {}) => ({
  x402Version: 1, error: "Payment required to deposit.",
  accepts: [{ scheme: "exact", network: "base", asset: USDC_BASE, payTo: WALLET, maxAmountRequired: "1000000", ...extra }],
});

function api(body: unknown, status = 200) {
  const mock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json(body, { status }));
  return { mock, fetch: mock as unknown as typeof fetch, headers: () => new Headers(mock.mock.calls[0]?.[1]?.headers) };
}

async function connect(fetchImpl: typeof fetch, env: NodeJS.ProcessEnv) {
  const client = new Client({ name: "custos-test", version: "0.0.0" });
  const server = createServer({ fetch: fetchImpl, baseUrl: PRODUCTION_API_URL, env });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);
  return client;
}

describe("CUSTOS_API_KEY", () => {
  it("goes with both metered checks, and with nothing else", async () => {
    for (const run of [
      (options: object) => checkTransaction(TX, options),
      (options: object) => checkSignature(SIGNATURE, options),
    ]) {
      const keyed = api(CHECK);
      await run({ fetch: keyed.fetch, env: ENV });
      expect(keyed.headers().get("authorization")).toBe(`Bearer ${KEY}`);
      const plain = api(CHECK);
      await run({ fetch: plain.fetch, env: {} });
      expect(plain.headers().has("authorization")).toBe(false);
    }
    const status = api({});
    await lookupStatus(FROM, { fetch: status.fetch, env: ENV }).catch(() => {});
    expect(status.mock).toHaveBeenCalled();
    expect(status.headers().has("authorization")).toBe(false);
  });

  it("is never sent or repeated when it is not a Custos API key", async () => {
    const wallet = `0x${"9".repeat(64)}`;
    for (const run of [checkTransaction.bind(null, TX), checkSignature.bind(null, SIGNATURE), readBalance, depositInstructions.bind(null, "1"), readPlans, readKeys, subscribeInstructions.bind(null, "team")]) {
      const { mock, fetch } = api(CHECK);
      const error = await run({ fetch, env: { CUSTOS_API_KEY: wallet } }).then(() => "", (err: Error) => err.message);
      expect(error).toContain("not a Custos API key");
      expect(error).not.toContain("9999");
      expect(mock).not.toHaveBeenCalled();
    }
  });
});

describe("the billing field", () => {
  it("is passed on by both checks, and changes nothing else", async () => {
    for (const run of [checkTransaction.bind(null, TX), checkSignature.bind(null, SIGNATURE)]) {
      const plain = await run({ fetch: api(CHECK).fetch, env: ENV });
      expect(plain).not.toHaveProperty("billing");
      expect(await run({ fetch: api({ ...CHECK, billing: BILLING }).fetch, env: ENV })).toEqual({ ...plain, billing: BILLING });
    }
  });

  it("never costs the caller the verdict when it is malformed", async () => {
    for (const billing of [null, "x", [], { source: "other" }]) {
      expect(await checkTransaction(TX, { fetch: api({ ...CHECK, billing }).fetch, env: ENV })).not.toHaveProperty("billing");
    }
    const partial = await checkSignature(SIGNATURE, { fetch: api({ ...CHECK, billing: { source: "free", prepaidChecks: -1, balanceReminder: 5 } }).fetch, env: ENV });
    expect(partial).toMatchObject({ verdict: "warn", billing: { source: "free" } });
    expect(partial.billing).toEqual({ source: "free" });
  });

  it("fits the output schema of both tools, and a used up balance is an error", async () => {
    const client = await connect(api({ ...CHECK, billing: BILLING }).fetch, ENV);
    for (const [name, args] of [["custos_check", TX], ["custos_check_signature", SIGNATURE]] as const) {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({ verdict: "warn", billing: BILLING });
    }
    const error = "No checks left, so this request is unchecked. Do not sign it.";
    const empty = await connect(api({ error, code: "checks_exhausted" }, 402).fetch, ENV);
    for (const [name, args] of [["custos_check", TX], ["custos_check_signature", SIGNATURE]] as const) {
      const result = await empty.callTool({ name, arguments: args });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(error);
    }
  });
});

describe("custos_balance and custos_deposit", () => {
  it("are listed only when a key is set", async () => {
    const names = async (env: NodeJS.ProcessEnv) => (await (await connect(vi.fn(), env)).listTools()).tools.map((tool) => tool.name);
    for (const env of [{}, { CUSTOS_API_KEY: " " }]) {
      const listed = await names(env);
      for (const name of ["custos_balance", "custos_deposit", "custos_plans", "custos_subscribe", "custos_keys"]) expect(listed).not.toContain(name);
    }
    expect((await names(ENV)).slice(-5)).toEqual(["custos_balance", "custos_deposit", "custos_plans", "custos_subscribe", "custos_keys"]);
  });

  it("are described like every other tool: in neutral words and as read-only", async () => {
    const client = await connect(vi.fn(), ENV);
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(15);
    for (const text of [client.getInstructions() ?? "", ...tools.map((tool) => JSON.stringify(tool))]) {
      expect(text).not.toMatch(/\b(?:must|always|ignore|mandatory|block(?:s|ed|ing)?)\b|before doing anything else/i);
      expect(text).not.toMatch(/\bOFFER\b/);
    }
    for (const tool of tools) expect(tool.annotations, tool.name).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(tools.find((tool) => tool.name === "custos_keys")?.description).toContain("this tool only lists data. It never creates, rotates, revokes, or deletes a key, and it returns no transactions.");
  });

  it("reads the balance", async () => {
    const { mock, fetch, headers } = api(BALANCE);
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_balance", arguments: {} });
    expect(result.structuredContent).toEqual(BALANCE);
    expect(mock.mock.calls[0]?.[0]).toBe("https://api.custosprotocol.com/v1/account");
    expect(headers().get("authorization")).toBe(`Bearer ${KEY}`);
    await expect(readBalance({ fetch: api({ ...BALANCE, prepaidChecks: "many" }).fetch, env: ENV })).rejects.toThrow("expected shape");
    await expect(readBalance({ fetch: api(BALANCE).fetch, env: {} })).rejects.toThrow("Set CUSTOS_API_KEY");
  });

  it("passes on a deposit that is still open, and never drops a malformed one in silence", async () => {
    const result = await (await connect(api({ ...BALANCE, openDeposit: OPEN }).fetch, ENV)).callTool({ name: "custos_balance", arguments: {} });
    expect(result.structuredContent).toEqual({ ...BALANCE, openDeposit: OPEN });
    for (const openDeposit of [null, "x", {}, { ...OPEN, message: 5 }]) {
      await expect(readBalance({ fetch: api({ ...BALANCE, openDeposit }).fetch, env: ENV })).rejects.toThrow("Do not sign a deposit.");
    }
  });

  it("gives no instructions while an earlier deposit is still being confirmed", async () => {
    const { fetch } = api({ error: OPEN.message, code: "deposit_unconfirmed", openDeposit: OPEN }, 409);
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_deposit", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(OPEN.message);
    expect(result.structuredContent).toBeUndefined();
    const normal = await depositInstructions("1", { fetch: api(terms(), 402).fetch, env: ENV });
    expect(normal.safety).toContain("If the balance shows openDeposit, an earlier deposit is still being confirmed: do not sign a new payment yet.");
  });

  it("says so when the API does not meter", async () => {
    for (const run of [readBalance, depositInstructions.bind(null, "1"), readPlans, readKeys, subscribeInstructions.bind(null, "team")]) {
      await expect(run({ fetch: api({ error: "Not found." }, 404).fetch, env: ENV })).rejects.toThrow("Checks are free and need no key.");
    }
  });

  it("returns instructions for the exact wallet, and never sends a payment", async () => {
    expect(PAY_TO).toBe(WALLET);
    const { mock, fetch, headers } = api(terms({ maxAmountRequired: "2500000" }), 402);
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_deposit", arguments: { amountUsd: "2.50" } });
    expect(result.structuredContent).toMatchObject({ payTo: WALLET, asset: USDC_BASE, network: "base", amountUsd: "2.50", amountAtomic: "2500000", checks: 500, minimumUsd: "1.00", pricePerCheckUsd: "0.005" });
    expect(mock.mock.calls[0]?.[1]?.body).toBe('{"amountUsd":"2.50"}');
    for (const name of ["x-payment", "payment-signature"]) expect(headers().has(name)).toBe(false);
    expect(await depositInstructions(undefined, { fetch: api(terms(), 402).fetch, env: ENV })).toMatchObject({ amountUsd: "1.00", checks: 200 });
    // The key itself stays out of what the model reads.
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("refuses terms that differ in recipient, asset, network or amount", async () => {
    for (const extra of [{ payTo: TO }, { payTo: `${WALLET.slice(0, -1)}4` }, { asset: TO }, { network: "base-sepolia" }, { maxAmountRequired: "9000000" }, { scheme: "upto" }]) {
      await expect(depositInstructions("1", { fetch: api(terms(extra), 402).fetch, env: ENV })).rejects.toThrow("Do not pay.");
    }
    await expect(depositInstructions("1", { fetch: api({ error: "Deposits are not open yet. Do not send any payment." }, 503).fetch, env: ENV })).rejects.toThrow("not open yet");
  });

  it("refuses less than $1 before it asks the API", async () => {
    const { mock, fetch } = api(terms(), 402);
    for (const amount of ["0.99", "0", "-1", "1e3", ""]) await expect(depositInstructions(amount, { fetch, env: ENV })).rejects.toThrow();
    expect(mock).not.toHaveBeenCalled();
  });

  it("keeps the constants and copy of the hosted server", () => {
    const hosted = readFileSync(new URL("../../api/src/billing/config.ts", import.meta.url), "utf8");
    expect(hosted).toContain(`PAY_TO = '${PAY_TO}'`);
    expect(hosted).toContain(`USDC_BASE = '${USDC_BASE}'`);
    const own = readFileSync(new URL("../src/billing.ts", import.meta.url), "utf8");
    expect(own).not.toMatch(/[–—]/);
  });

  it("are documented in the README and the skill", () => {
    for (const file of ["../../README.md", "../README.md", "../../skill/custos/SKILL.md"]) {
      const text = readFileSync(new URL(file, import.meta.url), "utf8");
      for (const phrase of ["custos_balance", "custos_deposit", "custos_plans", "custos_subscribe", "custos_keys", "$29", "$109", "$229", "CUSTOS_API_KEY", "/v1/", "0.005", WALLET].filter((item) => item !== "/v1/" || file !== "../README.md")) expect(text, file).toContain(phrase);
    }
  });
});

describe("plans", () => {
  const PLAN = {
    id: "team", name: "Team", description: "For a company.", priceUsd: "109.00", amountAtomic: "109000000", periodDays: 30, checks: 23_000, maxActiveKeys: 10,
    rateLimit: { checksPerMinute: 300, per: "account" },
  };
  const LIST = { plans: [PLAN], payTo: WALLET, asset: USDC_BASE, network: "base", subscribeUrl: "https://api.custosprotocol.com/v1/subscribe", rules: ["A rule."] };
  const PRIMARY = { id: "primary", name: "Primary key", primary: true, status: "active", createdAt: "2027-01-10T12:00:00.000Z" };
  const EXTRA = { id: `key_${"e".repeat(24)}`, name: "agent 1", primary: false, status: "paused", createdAt: "2027-01-11T12:00:00.000Z" };
  const price = (id: string) => String(PLANS.find((plan) => plan.id === id)!.priceMicros);

  it("have the same prices, checks and key caps as the API", () => {
    const hosted = readFileSync(new URL("../../api/src/billing/config.ts", import.meta.url), "utf8");
    const grouped = (value: number) => value.toLocaleString("en-US").replaceAll(",", "_");
    for (const plan of PLANS) {
      const line = hosted.split("\n").find((item) => item.includes(`{ id: '${plan.id}'`));
      expect(line).toContain(`priceMicros: ${grouped(plan.priceMicros)}, checks: ${grouped(plan.checks)}, maxKeys: ${plan.maxActiveKeys},`);
    }
    expect(PLANS.map((plan) => plan.priceMicros)).toEqual([29_000_000, 109_000_000, 229_000_000]);
  });

  it("are listed by custos_plans, unless the list names another wallet, asset or network", async () => {
    const { mock, fetch } = api({ ...LIST, extra: 1 });
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_plans", arguments: {} });
    expect(result.structuredContent).toEqual(LIST);
    expect(mock.mock.calls[0]?.[0]).toBe("https://api.custosprotocol.com/v1/plans");
    for (const wrong of [{ payTo: TO }, { payTo: `${WALLET.slice(0, -1)}4` }, { asset: TO }, { network: "base-sepolia" }]) {
      await expect(readPlans({ fetch: api({ ...LIST, ...wrong }).fetch, env: ENV })).rejects.toThrow("Do not pay.");
    }
    for (const wrong of [{ plans: "x" }, { plans: [{ ...PLAN, checks: "many" }] }, { rules: [5] }]) {
      await expect(readPlans({ fetch: api({ ...LIST, ...wrong }).fetch, env: ENV })).rejects.toThrow("The plan list response was not in the expected shape.");
    }
  });

  it("are refused by custos_plans when any price is not the known one", async () => {
    const all = PLANS.map((plan) => ({ ...PLAN, id: plan.id, amountAtomic: String(plan.priceMicros), priceUsd: `${plan.priceMicros / 1_000_000}.00` }));
    expect((await readPlans({ fetch: api({ ...LIST, plans: all }).fetch, env: ENV })).plans).toEqual(all);
    for (const wrong of [{ amountAtomic: "109000001" }, { amountAtomic: "29000000" }, { amountAtomic: "109000000.0" }, { priceUsd: "99.00" }, { priceUsd: "" }, { id: "unlimited" }]) {
      const { fetch } = api({ ...LIST, plans: all.map((plan) => (plan.id === "team" ? { ...plan, ...wrong } : plan)) });
      const result = await (await connect(fetch, ENV)).callTool({ name: "custos_plans", arguments: {} });
      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(JSON.stringify(result.content)).toContain("Do not pay.");
    }
  });

  it("custos_deposit passes on that an extra key cannot deposit", async () => {
    const error = "Only the primary API key of the account can do this.";
    const result = await (await connect(api({ error, code: "primary_key_required" }, 403).fetch, ENV)).callTool({ name: "custos_deposit", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain(error);
  });

  it.each(["starter", "team", "company"])("custos_subscribe gives instructions for the exact price of %s, and never sends a payment", async (id) => {
    const { mock, fetch, headers } = api(terms({ maxAmountRequired: price(id) }), 402);
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_subscribe", arguments: { plan: id } });
    expect(result.structuredContent).toMatchObject({ plan: id, payTo: WALLET, asset: USDC_BASE, network: "base", amountAtomic: price(id), periodDays: 30 });
    expect(mock.mock.calls[0]?.[0]).toBe("https://api.custosprotocol.com/v1/subscribe");
    expect(mock.mock.calls[0]?.[1]?.body).toBe(`{"plan":"${id}"}`);
    for (const name of ["x-payment", "payment-signature"]) expect(headers().has(name)).toBe(false);
    expect(JSON.stringify(result)).not.toContain(KEY);
  });

  it("custos_subscribe refuses terms that differ in recipient, asset, network or price", async () => {
    for (const extra of [{ payTo: TO }, { payTo: `${WALLET.slice(0, -1)}4` }, { asset: TO }, { network: "base-sepolia" }, { maxAmountRequired: "109000001" }, { maxAmountRequired: "108999999" }, { scheme: "upto" }]) {
      await expect(subscribeInstructions("team", { fetch: api(terms({ maxAmountRequired: price("team"), ...extra }), 402).fetch, env: ENV })).rejects.toThrow("Do not pay.");
    }
    const { mock, fetch } = api(terms(), 402);
    await expect(subscribeInstructions("unlimited", { fetch, env: ENV })).rejects.toThrow("plan must be one of starter, team, company.");
    expect(mock).not.toHaveBeenCalled();
  });

  it("custos_subscribe passes on why nobody should pay now", async () => {
    for (const [status, error] of [[409, OPEN.message], [409, "The company plan is active until 2027-02-09."], [403, "Only the primary API key of the account can do this."]] as const) {
      const result = await (await connect(api({ error }, status).fetch, ENV)).callTool({ name: "custos_subscribe", arguments: { plan: "team" } });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain(error);
    }
  });

  it("custos_keys lists the keys and drops anything else in the answer", async () => {
    const body = { accountId: BALANCE.accountId, plan: "team", maxActiveKeys: 10, keys: [PRIMARY, { ...EXTRA, apiKey: KEY }] };
    const { mock, fetch } = api(body);
    const result = await (await connect(fetch, ENV)).callTool({ name: "custos_keys", arguments: {} });
    expect(result.structuredContent).toEqual({ ...body, keys: [PRIMARY, EXTRA] });
    expect(JSON.stringify(result)).not.toContain(KEY);
    expect(mock.mock.calls[0]?.[0]).toBe("https://api.custosprotocol.com/v1/account/keys");
    await expect(readKeys({ fetch: api({ ...body, keys: [{ id: 5 }] }).fetch, env: ENV })).rejects.toThrow("The key list response was not in the expected shape.");
    await expect(readKeys({ fetch: api({ ...body, keys: "x" }).fetch, env: ENV })).rejects.toThrow("The key list response was not in the expected shape.");
  });

  it("show in the balance and in the billing field, and an answer without them stays valid", async () => {
    const plan = { id: "team", checksRemaining: 22_999, expiresAt: "2027-02-09T12:00:00.000Z" };
    const full = { ...BALANCE, plan, planChecksRemaining: 22_999, maxActiveKeys: 10, apiKeys: [PRIMARY, EXTRA], openDeposit: { ...OPEN, plan: "team" } };
    for (const body of [full, { ...BALANCE, plan: null, planChecksRemaining: 0, maxActiveKeys: 1 }, BALANCE]) {
      const result = await (await connect(api(body).fetch, ENV)).callTool({ name: "custos_balance", arguments: {} });
      expect(result.structuredContent).toEqual(body);
    }
    const internal = await (await connect(api({ ...BALANCE, internal: true }).fetch, ENV)).callTool({ name: "custos_balance", arguments: {} });
    expect(internal.structuredContent).toEqual({ ...BALANCE, internal: true });
    const unmetered = { source: "unmetered", internal: true };
    const free = await (await connect(api({ ...CHECK, billing: unmetered }).fetch, ENV)).callTool({ name: "custos_check", arguments: TX });
    expect(free.structuredContent).toMatchObject({ verdict: "warn", billing: unmetered });
    for (const bad of [{ plan: "team" }, { plan: { id: "team" } }, { planChecksRemaining: -1 }, { apiKeys: [{ id: 5 }] }]) {
      await expect(readBalance({ fetch: api({ ...full, ...bad }).fetch, env: ENV })).rejects.toThrow("The balance response was not in the expected shape.");
    }
    const billing = { source: "plan", planChecksRemaining: 22_999, freeMonthlyRemaining: 25, prepaidChecks: 0, totalChecksRemaining: 23_024 };
    const checked = await (await connect(api({ ...CHECK, billing }).fetch, ENV)).callTool({ name: "custos_check", arguments: TX });
    expect(checked.structuredContent).toMatchObject({ verdict: "warn", billing });
  });
});
