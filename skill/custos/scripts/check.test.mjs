import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { actionFor, authHeaders, logBody } from "./check.mjs";

const FROM = "0x0000000000000000000000000000000000000001";
const TO = "0x0000000000000000000000000000000000000002";
const script = fileURLToPath(new URL("./check.mjs", import.meta.url));

test("danger blocks even when complete is false", () => {
  assert.equal(actionFor({ verdict: "danger", complete: false }), "block");
  assert.equal(actionFor({ verdict: "danger", complete: true }), "block");
  assert.equal(actionFor({ verdict: "warn", complete: false }), "warn");
  assert.equal(actionFor({ verdict: "warn", complete: true }), "warn");
  assert.equal(actionFor({ verdict: "safe", complete: false }), "warn");
  assert.equal(actionFor({ verdict: "safe", complete: true }), "allow");
  assert.equal(actionFor({ verdict: "unknown", complete: true }), "warn");
});

test("check.mjs exits 3 when the API returns danger and complete false", async () => {
  const requests = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, client: req.headers["x-custos-client"] });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      verdict: "danger",
      complete: false,
      reasons: [{ code: "honeypot", severity: "danger", message: "Token looks like a honeypot." }],
      providers: { goplus: "failed", honeypot: "answered", scamSniffer: "answered", registry: "skipped" },
    }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 0;
  try {
    const result = await runCheck(port);
    assert.equal(result.code, 3, result.stderr);
    assert.match(result.stdout, /"action": "block"/);
    assert.match(result.stdout, /"complete": false/);
    assert.deepEqual(requests, [{ method: "POST", url: "/check", client: "custos-skill" }]);
  } finally {
    server.close();
  }
});

function runCheck(port) {
  const child = spawn(process.execPath, [
    script,
    "--chain", "56",
    "--from", FROM,
    "--to", TO,
    "--data", "0x",
    "--value", "0",
  ], {
    env: { ...process.env, CUSTOS_API_URL: `http://127.0.0.1:${port}` },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

const HUB = "0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945";
const LOG_ARGS = ["log", "--chain", "56", "--from", FROM, "--to", TO, "--data", "0x095ea7b3", "--value", "0", "--verdict", "safe", "--complete", "false"];

function runScript(port, args) {
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, CUSTOS_API_URL: `http://127.0.0.1:${port}` },
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withApi(reply, run) {
  const requests = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => { body += chunk; });
    req.on("end", () => {
      requests.push({ method: req.method, url: req.url, client: req.headers["x-custos-client"], body: body ? JSON.parse(body) : null });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const address = server.address();
  try {
    return await run(address && typeof address === "object" ? address.port : 0, requests);
  } finally {
    server.close();
  }
}

test("log builds the body from the flags, for chain 56 only", () => {
  const args = { chain: "56", from: FROM, to: TO, verdict: "safe", complete: "false" };
  assert.deepEqual(logBody(args), { chainId: 56, from: FROM, to: TO, data: "0x", value: "0", verdict: "safe", complete: false });
  assert.equal("complete" in logBody({ ...args, complete: undefined }), false);
});

test("log prints the transaction and the baw command, and POSTs only to /log-check", async () => {
  const reply = {
    activated: true, to: HUB, chainId: 56, value: "0", data: "0xdbfe3d6e", txHash: "0x" + "ab".repeat(32),
    verdict: "safe", verdictCode: 1, baw: `baw contract-call preview --binanceChainId 56 --from ${FROM} --to ${HUB} --value 0 --inputData 0xdbfe3d6e --json`,
  };
  await withApi(reply, async (port, requests) => {
    const result = await runScript(port, LOG_ARGS);
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), reply);
    assert.deepEqual(requests, [{
      method: "POST", url: "/log-check", client: "custos-skill",
      body: { chainId: 56, from: FROM, to: TO, data: "0x095ea7b3", value: "0", verdict: "safe", complete: false },
    }]);
  });
});

test("log exits 4 and prints no baw command for a wallet that is not activated", async () => {
  await withApi({ activated: false, txHash: "0x" + "ab".repeat(32), verdict: "warn", verdictCode: 1, instructions: "Call custos_activate." }, async (port) => {
    const result = await runScript(port, LOG_ARGS);
    assert.equal(result.code, 4, result.stderr);
    assert.doesNotMatch(result.stdout, /baw contract-call/);
  });
});

test("log refuses other chains, a bad verdict, and secrets, without a request", async () => {
  await withApi({}, async (port, requests) => {
    const base = ["log", "--from", FROM, "--to", TO, "--verdict", "safe"];
    const cases = [
      [[...base, "--chain", "8453"], /only available on BNB Smart Chain/],
      [[...base.slice(0, -1), "green", "--chain", "56"], /--verdict must be/],
      [[...base, "--chain", "56", "--complete", "maybe"], /--complete must be/],
      [[...base, "--chain", "56", "--privateKey", "0x1"], /does not accept a key or a seed/],
      [[...base, "--chain", "56", "--seed", "x"], /does not accept a key or a seed/],
      [[...base, "--chain", "56", "--pairingCode", "x"], /Unknown argument/],
    ];
    for (const [args, pattern] of cases) {
      const result = await runScript(port, args);
      assert.equal(result.code, 1);
      assert.match(result.stderr, pattern);
    }
    assert.deepEqual(requests, []);
  });
});

test("refuses a plain http API address and makes no request", async () => {
  for (const url of ["http://api.custosprotocol.example", "http://localhost.example.com", "nonsense"]) {
    for (const args of [["--chain", "56", "--from", FROM, "--to", TO], LOG_ARGS]) {
      const child = spawn(process.execPath, [script, ...args], { env: { ...process.env, CUSTOS_API_URL: url } });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      const code = await new Promise((resolve) => child.on("close", resolve));
      assert.equal(code, 1, url);
      assert.match(stderr, /must be https/, url);
    }
  }
});

const API_KEY = `custos_${"a".repeat(24)}_${"b".repeat(64)}`;

test("CUSTOS_API_KEY is sent as a bearer token, and only when it is set", () => {
  assert.deepEqual(authHeaders({}), {});
  assert.deepEqual(authHeaders({ CUSTOS_API_KEY: "  " }), {});
  assert.deepEqual(authHeaders({ CUSTOS_API_KEY: ` ${API_KEY} ` }), { authorization: `Bearer ${API_KEY}` });
});

/** Runs one check with an API key against a server that gives `status` and `body`. */
async function checkWithKey(key, status, body) {
  const seen = [];
  const server = createServer((req, res) => {
    seen.push(req.headers.authorization);
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(undefined)));
  const before = process.env.CUSTOS_API_KEY;
  process.env.CUSTOS_API_KEY = key;
  try {
    return { ...await runCheck(server.address().port), seen };
  } finally {
    if (before === undefined) delete process.env.CUSTOS_API_KEY;
    else process.env.CUSTOS_API_KEY = before;
    server.close();
  }
}

test("a metered check prints what is left and keeps the action of the verdict", async () => {
  const billing = { source: "free", freeMonthlyRemaining: 24, prepaidChecks: 0, totalChecksRemaining: 24 };
  const result = await checkWithKey(API_KEY, 200, { verdict: "warn", complete: true, reasons: [], providers: {}, billing });
  assert.equal(result.code, 2, result.stderr);
  assert.deepEqual(result.seen, [`Bearer ${API_KEY}`]);
  assert.deepEqual(JSON.parse(result.stdout).billing, billing);
});

test("no checks left is a failed check, never an allow", async () => {
  const result = await checkWithKey(API_KEY, 402, { error: "No checks left, so this request is unchecked. Do not sign it.", code: "checks_exhausted" });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /No checks left/);
});

test("a wallet key in CUSTOS_API_KEY is neither sent nor printed", async () => {
  const wallet = `0x${"9".repeat(64)}`;
  const result = await checkWithKey(wallet, 200, { verdict: "safe", complete: true });
  assert.equal(result.code, 1);
  assert.deepEqual(result.seen, []);
  assert.match(result.stderr, /not a Custos API key/);
  assert.ok(!(result.stdout + result.stderr).includes("9999"));
});
