import { afterEach, describe, expect, it, vi } from "vitest";
import { apiBase, checkTransaction, listApprovals, lookupPolicy, lookupReputation, lookupReport, lookupStatus, PRODUCTION_API_URL } from "../src/api.js";
import { USER_AGENT } from "../src/version.js";

const FROM = "0x0000000000000000000000000000000000000001";
const TO = "0x0000000000000000000000000000000000000002";

const CHECK = {
  verdict: "warn",
  score: 70,
  complete: true,
  providers: { goplus: "failed", honeypot: "answered", scamSniffer: "answered", registry: "unconfigured" },
  reasons: [{
    code: "provider_failed",
    severity: "info",
    message: "GoPlus did not answer (rate limited); other providers were used where possible.",
  }],
  simulation: { mode: "simulate", success: true, revertReason: null, assetChanges: [], approvals: [] },
  explanation: "Verdict: warn. GoPlus did not answer (rate limited); other providers were used where possible.",
  checkedAt: "2026-11-26T00:00:00.000Z",
};

/** Every header the API gets. The client name is a literal here, so a change to it fails. */
const HEADERS = {
  accept: "application/json",
  "user-agent": USER_AGENT,
  "x-custos-client": "custosprotocol-mcp",
};

function sentHeaders(init?: RequestInit) {
  return Object.fromEntries(new Headers(init?.headers));
}

afterEach(() => {
  vi.unstubAllGlobals();
  delete process.env.CUSTOS_API_URL;
});

describe("api base", () => {
  it("defaults to the production API", () => {
    expect(apiBase({})).toBe(PRODUCTION_API_URL);
    expect(PRODUCTION_API_URL).toBe("https://api.custosprotocol.com");
  });

  it("uses CUSTOS_API_URL when it is set", () => {
    expect(apiBase({ CUSTOS_API_URL: "http://localhost:8787/" })).toBe("http://localhost:8787");
  });
});

describe("security review regressions", () => {
  it("sends nothing to a CUSTOS_API_URL that is not https, except on this machine", async () => {
    for (const url of ["http://api.custosprotocol.com", "http://localhost.example.com", "ftp://x", "nonsense"]) {
      expect(() => apiBase({ CUSTOS_API_URL: url })).toThrow("must be https");
      const fetchMock = vi.fn();
      const input = { chainId: 56, from: FROM, to: TO, data: "0x", value: 0 };
      await expect(checkTransaction(input, { fetch: fetchMock as unknown as typeof fetch, env: { CUSTOS_API_URL: url } })).rejects.toThrow("must be https");
      expect(fetchMock).not.toHaveBeenCalled();
    }
    for (const url of ["http://localhost:8787", "http://127.0.0.1:1", "http://[::1]:1"]) expect(apiBase({ CUSTOS_API_URL: `${url}/` })).toBe(url);
  });
});

describe("custos_check", () => {
  it("posts the five fields and returns verdict, complete, reasons, and providers", async () => {
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json(CHECK));
    const result = await checkTransaction(
      { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" },
      { fetch: fetchMock, baseUrl: "https://api.custosprotocol.com" },
    );
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(String(url)).toBe("https://api.custosprotocol.com/check");
    expect(init?.method).toBe("POST");
    expect(sentHeaders(init)).toEqual({ ...HEADERS, "content-type": "application/json" });
    expect(JSON.parse(String(init?.body))).toEqual({ chainId: 56, from: FROM, to: TO, data: "0x", value: "0" });
    expect(result).toEqual({
      verdict: "warn",
      complete: true,
      reasons: CHECK.reasons,
      providers: CHECK.providers,
      explanation: CHECK.explanation,
    });
    expect(result.explanation).not.toMatch(/incomplete/i);
  });

  it("treats a covered provider miss as data, not as a failed tool call", async () => {
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json({ ...CHECK, verdict: "safe", complete: true }));
    const result = await checkTransaction(
      { chainId: 8453, from: FROM, to: TO, data: "0x", value: 0 },
      { fetch: fetchMock, baseUrl: PRODUCTION_API_URL },
    );
    const sent = fetchMock.mock.calls[0]?.[1];
    expect(JSON.parse(String(sent?.body)).value).toBe("0");
    expect(result.verdict).toBe("safe");
    expect(result.complete).toBe(true);
    expect(result.providers.honeypot).toBe("answered");
  });

  it("refuses a key or seed and does not call the API", async () => {
    const fetchMock = vi.fn();
    await expect(checkTransaction(
      { chainId: 56, from: FROM, to: TO, data: "0x", value: "0", privateKey: "0xsecret" },
      { fetch: fetchMock, baseUrl: PRODUCTION_API_URL },
    )).rejects.toThrow(/does not accept a key or a seed/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("surfaces an API error", async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: "chainId must be 56, 97, or 8453." }, { status: 400 }));
    await expect(checkTransaction(
      { chainId: 56, from: FROM, to: TO, data: "0x", value: "0" },
      { fetch: fetchMock, baseUrl: PRODUCTION_API_URL },
    )).rejects.toThrow(/chainId must be 56, 97, or 8453/);
  });
});

describe("custos_report", () => {
  it("reads registry counts for the requested chain", async () => {
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json({
      address: TO,
      chainId: 97,
      configured: true,
      reportCount: "2",
      reasons: { drainer: "1", honeypot: "1", phishing: "0", mintOrRug: "0", other: "0" },
    }));
    const result = await lookupReport(TO, 97, { fetch: fetchMock, baseUrl: PRODUCTION_API_URL });
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${PRODUCTION_API_URL}/report/${TO}?chainId=97`);
    expect(sentHeaders(fetchMock.mock.calls[0]?.[1])).toEqual(HEADERS);
    expect(result.reportCount).toBe("2");
    expect(result.reasons.honeypot).toBe("1");
  });

  it("keeps the Base message when the registry is absent", async () => {
    const fetchMock = vi.fn(async () => Response.json({
      address: TO,
      chainId: 8453,
      configured: false,
      reportCount: "0",
      reasons: { drainer: "0", honeypot: "0", phishing: "0", mintOrRug: "0", other: "0" },
      message: "The Custos registry is on BNB Chain. Base has no registry.",
    }));
    const result = await lookupReport(TO, 8453, { fetch: fetchMock, baseUrl: PRODUCTION_API_URL });
    expect(result.configured).toBe(false);
    expect(result.message).toMatch(/Base has no registry/);
  });
});

describe("custos_status", () => {
  it("reads the status with the client header", async () => {
    const status = {
      address: TO,
      chainId: 56,
      hasAgentId: true,
      handle: null,
      isProtected: false,
      checkCount: 0,
      degraded: false,
      nextStep: "Ready to activate.",
    };
    const fetchMock = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json(status));
    expect(await lookupStatus(TO, { fetch: fetchMock, baseUrl: PRODUCTION_API_URL })).toEqual(status);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(`${PRODUCTION_API_URL}/status/${TO}`);
    expect(sentHeaders(fetchMock.mock.calls[0]?.[1])).toEqual(HEADERS);
  });
});

describe("custos_get_policy", () => {
  const AGENT = "0x00000000000000000000000000000000000000aa";
  const POLICY = {
    agent: AGENT,
    chainId: 56,
    policy: { maxValuePerTx: "100", dailyCap: null, allowlist: [TO], blocklist: [], denyUnlimitedApprovals: true },
    hash: "0x" + "ab".repeat(32),
    nonce: 7,
    updatedAt: "2026-12-09T00:00:00.000Z",
  };

  it("reads GET /policy/:chainId/:address and sends no body", async () => {
    const fetchMock = vi.fn(async () => Response.json(POLICY));
    const result = await lookupPolicy(AGENT.toUpperCase().replace("0X", "0x"), 56, { fetch: fetchMock as never, baseUrl: "https://api.test" });
    expect(result).toEqual(POLICY);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.test/policy/56/${AGENT}`);
    expect(init.method).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it("accepts an empty policy and rejects a bad shape or chain", async () => {
    const empty = { ...POLICY, policy: null, hash: null, nonce: 0, updatedAt: null };
    expect((await lookupPolicy(AGENT, 56, { fetch: (async () => Response.json(empty)) as never, baseUrl: "https://api.test" })).policy).toBeNull();
    await expect(lookupPolicy(AGENT, 56, { fetch: (async () => Response.json({ ...POLICY, policy: { allowlist: "x" } })) as never, baseUrl: "https://api.test" })).rejects.toThrow(/expected shape/);
    await expect(lookupPolicy(AGENT, 11, { baseUrl: "https://api.test" })).rejects.toThrow(/chainId/);
  });
});

describe("Ethereum, Arbitrum One and Polygon", () => {
  it("sends checks, reports and approval lists for chains 1, 42161, 137 and 5042", async () => {
    for (const chainId of [1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338] as const) {
      const check = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json({ ...CHECK, verdict: "safe", complete: true }));
      await checkTransaction({ chainId, from: FROM, to: TO, data: "0x", value: 0 }, { fetch: check, baseUrl: PRODUCTION_API_URL });
      expect(JSON.parse(String(check.mock.calls[0]?.[1]?.body)).chainId).toBe(chainId);
      const list = vi.fn(async (_input: Parameters<typeof fetch>[0], _init?: RequestInit) => Response.json({ error: "Rate limit exceeded." }, { status: 429 }));
      await expect(listApprovals(FROM, chainId, { fetch: list as typeof fetch, baseUrl: PRODUCTION_API_URL })).rejects.toThrow("Rate limit exceeded.");
      expect(String(list.mock.calls[0]?.[0])).toBe(`${PRODUCTION_API_URL}/approvals/${chainId}/${FROM}`);
    }
  });
});

describe("listApprovals", () => {
  it("rejects bad input before any request and surfaces an API error", async () => {
    const fetchMock = vi.fn(async () => Response.json({ error: "Rate limit exceeded." }, { status: 429 }));
    await expect(listApprovals("0x12", 56, { fetch: fetchMock as typeof fetch })).rejects.toThrow("owner must be a 20-byte hex address");
    await expect(listApprovals(FROM, 11 as never, { fetch: fetchMock as typeof fetch })).rejects.toThrow("chainId must be 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338");
    expect(fetchMock).not.toHaveBeenCalled();
    await expect(listApprovals(FROM, 56, { fetch: fetchMock as typeof fetch })).rejects.toThrow("Rate limit exceeded.");
  });

  it("rejects a response that is not the expected shape", async () => {
    const fetchMock = vi.fn(async () => Response.json({ approvals: "nope" }));
    await expect(listApprovals(FROM, 56, { fetch: fetchMock as typeof fetch })).rejects.toThrow("not in the expected shape");
  });
});
describe("custos_get_reputation", () => {
  const AGENT = "0x00000000000000000000000000000000000000aa";
  const REP = {
    chainId: 56,
    address: AGENT,
    score: 72,
    tier: "ok",
    reasons: [{ code: "REP_ACTIVATED", impact: "positive", points: 10, message: "Activated." }],
    inputs: { activated: { value: true, available: true, source: "hub" } },
    sources: { hub: "ok", registry: "unavailable", reportsFiled: "not_applicable" },
    formula: "agent-rep-v1",
    updatedAt: "2026-12-16T00:00:00.000Z",
    cached: false,
  };

  it("reads GET /reputation/:chainId/:address and sends no body", async () => {
    const fetchMock = vi.fn(async () => Response.json(REP));
    const result = await lookupReputation(AGENT.toUpperCase().replace("0X", "0x"), 56, { fetch: fetchMock as never, baseUrl: "https://api.test" });
    expect(result).toEqual(REP);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`https://api.test/reputation/56/${AGENT}`);
    expect(init.method).toBeUndefined();
    expect(init.body).toBeUndefined();
  });

  it("accepts unknown with a null score and rejects a bad shape, chain, or address", async () => {
    const opts = (body: unknown) => ({ fetch: (async () => Response.json(body)) as never, baseUrl: "https://api.test" });
    expect((await lookupReputation(AGENT, 56, opts({ ...REP, score: null, tier: "unknown" }))).score).toBeNull();
    for (const bad of [{ ...REP, score: null }, { ...REP, tier: "great" }, { ...REP, score: 101 }, { ...REP, address: TO }, { ...REP, sources: { hub: "maybe" } }, { ...REP, reasons: [{ code: "x" }] }]) {
      await expect(lookupReputation(AGENT, 56, opts(bad))).rejects.toThrow(/expected shape/);
    }
    await expect(lookupReputation(AGENT, 11, { baseUrl: "https://api.test" })).rejects.toThrow(/chainId/);
    await expect(lookupReputation("alice.ai", 56, { baseUrl: "https://api.test" })).rejects.toThrow(/address/);
    await expect(lookupReputation(AGENT, 56, { fetch: (async () => Response.json({ error: "Rate limit exceeded." }, { status: 429 })) as never, baseUrl: "https://api.test" })).rejects.toThrow(/Rate limit/);
  });
});
