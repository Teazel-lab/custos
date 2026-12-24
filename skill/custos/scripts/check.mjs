#!/usr/bin/env node
/**
 * POST one transaction to Custos /check and print the action to take.
 * Custos does not sign. This script does not accept a key or a seed.
 *
 * node scripts/check.mjs --chain 56 --from 0x... --to 0x... --data 0x --value 0
 * node scripts/check.mjs log --chain 56 --from 0x... --to 0x... --data 0x --value 0 --verdict safe [--complete false]
 *   Prints the unsigned CustosHub logCheck() transaction and a ready `baw contract-call preview` command that
 *   record the check on-chain. It only prints. It never runs baw, never signs, and never sends.
 * CUSTOS_API_KEY, when set, is sent with a check so it counts against that Custos account. It is not a wallet key.
 * CUSTOS_API_URL overrides the default https://api.custosprotocol.com. It must be https, or http on this machine.
 */
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

const FIELDS = new Set(["chainId", "from", "to", "data", "value"]);
const LOG_FIELDS = new Set([...FIELDS, "verdict", "complete"]);
const SECRET = new Set([
  "privatekey",
  "private_key",
  "seed",
  "mnemonic",
  "secret",
  "seedphrase",
  "seed_phrase",
]);

function fail(message) {
  console.error(message);
  process.exit(1);
}

/** Refuses a base that is not https (or http on this machine): anyone in between could answer "safe". */
function apiBase() {
  const raw = process.env.CUSTOS_API_URL || "https://api.custosprotocol.com";
  let url;
  try {
    url = new URL(raw);
  } catch {
    // Not a URL.
  }
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url?.protocol !== "https:" && !local) fail("CUSTOS_API_URL must be https. Nothing was checked. Do not sign.");
  return raw.replace(/\/$/, "");
}

/** Never prints the value: it could be a wallet key pasted by mistake. */
export function authHeaders(env = process.env) {
  const key = env.CUSTOS_API_KEY?.trim();
  if (!key) return {};
  if (!/^custos_[0-9a-f]{24}_[0-9a-f]{64}$/.test(key)) fail("CUSTOS_API_KEY is not a Custos API key. It was not sent. Nothing was checked. Do not sign.");
  return { authorization: `Bearer ${key}` };
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) fail(`Unknown argument ${arg}.`);
    const key = arg.slice(2);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) fail(`Missing value for --${key}.`);
    out[key] = value;
    i += 1;
  }
  return out;
}

export function actionFor(body) {
  if (!body || typeof body.verdict !== "string" || typeof body.complete !== "boolean") return "error";
  if (body.verdict === "danger") return "block";
  if (body.verdict === "warn" || body.complete === false) return "warn";
  if (body.verdict === "safe" && body.complete === true) return "allow";
  return "warn";
}

function assertBody(payload, fields = FIELDS) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) fail("Body must be a JSON object.");
  for (const key of Object.keys(payload)) {
    const normalized = key.toLowerCase().replaceAll("-", "_");
    if (SECRET.has(normalized)) fail("Custos does not accept a key or a seed, and it never signs.");
    if (!fields.has(key)) fail(`Unknown field ${key}.`);
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return chunks.join("");
}

/** The /log-check body from the flags. Only BNB Smart Chain, and verdict and complete are the check result. */
export function logBody(args) {
  for (const key of Object.keys(args)) {
    if (SECRET.has(key.toLowerCase().replaceAll("-", "_"))) fail("Custos does not accept a key or a seed, and it never signs.");
    if (!["chain", "from", "to", "data", "value", "verdict", "complete"].includes(key)) fail(`Unknown argument --${key}.`);
  }
  const chainId = Number(args.chain);
  if (chainId !== 56) fail("Recording a check on-chain is only available on BNB Smart Chain (--chain 56).");
  if (!["safe", "warn", "danger"].includes(args.verdict)) fail("--verdict must be safe, warn, or danger.");
  if (args.complete !== undefined && args.complete !== "true" && args.complete !== "false") fail("--complete must be true or false.");
  return {
    chainId,
    from: args.from,
    to: args.to,
    data: args.data ?? "0x",
    value: args.value ?? "0",
    verdict: args.verdict,
    ...(args.complete === undefined ? {} : { complete: args.complete === "true" }),
  };
}

async function log(argv) {
  const args = parseArgs(argv);
  const payload = logBody(args);
  assertBody(payload, LOG_FIELDS);
  const response = await fetch(`${apiBase()}/log-check`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Custos-Client": "custos-skill" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    fail("Log-check lookup failed.");
  }
  if (!response.ok) fail(body && typeof body.error === "string" ? body.error : "Log-check lookup failed.");
  if (!body || typeof body.txHash !== "string" || typeof body.verdictCode !== "number") fail("The log-check response was not in the expected shape.");
  // Print only. Whoever runs this offers the baw command to the user and runs it only after an explicit yes.
  console.log(JSON.stringify(body, null, 2));
  // 4: the wallet is not activated, so there is no transaction to send.
  process.exit(body.activated === false || typeof body.baw !== "string" ? 4 : 0);
}

async function main() {
  if (process.argv[2] === "log") return log(process.argv.slice(3));
  const args = parseArgs(process.argv.slice(2));
  let payload;
  if (args.chain !== undefined || args.from !== undefined || args.to !== undefined) {
    const chainId = Number(args.chain);
    payload = {
      chainId,
      from: args.from,
      to: args.to,
      data: args.data ?? "0x",
      value: args.value ?? "0",
    };
  } else {
    const text = await readStdin();
    if (!text.trim()) fail("Pass --chain, --from, --to, --data, and --value, or pipe a JSON body.");
    try {
      payload = JSON.parse(text);
    } catch {
      fail("Body must be JSON.");
    }
  }
  assertBody(payload);
  const response = await fetch(`${apiBase()}/check`, {
    method: "POST",
    headers: { "content-type": "application/json", "X-Custos-Client": "custos-skill", ...authHeaders() },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(20_000),
  });
  let body;
  try {
    body = await response.json();
  } catch {
    fail("Check failed.");
  }
  if (!response.ok) {
    fail(body && typeof body.error === "string" ? body.error : "Check failed.");
  }
  const action = actionFor(body);
  if (action === "error") fail("The check response was not in the expected shape.");
  console.log(JSON.stringify({
    action,
    verdict: body.verdict,
    complete: body.complete,
    reasons: body.reasons,
    providers: body.providers,
    ...(body.billing ? { billing: body.billing } : {}),
  }, null, 2));
  process.exit(action === "allow" ? 0 : action === "warn" ? 2 : 3);
}

function isDirectRun() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().catch((err) => {
    const name = err instanceof Error ? err.name : "";
    if (name === "TimeoutError" || name === "AbortError") fail("Check timed out. Do not sign.");
    fail(err instanceof Error ? err.message : "Check failed.");
  });
}
