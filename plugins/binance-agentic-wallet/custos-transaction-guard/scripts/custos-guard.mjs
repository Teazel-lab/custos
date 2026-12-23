#!/usr/bin/env node
/**
 * custos-guard: run a Custos pre-sign check for a high-level wallet action and print what to do.
 *
 * Zero dependencies (Node 18+). It only calls the Custos API (POST /check, GET /token/:chainId/:address).
 * It never runs a wallet CLI, never signs, never sends, and refuses any key, seed, mnemonic, or pairing code.
 *
 *   node custos-guard.mjs tx      --chain 56 --from 0x.. --to 0x.. [--data 0x] [--value 0]
 *   node custos-guard.mjs send    --chain 56 --from 0x.. --recipient 0x.. --token native|0x.. (--amount 1.5 [--decimals 18] | --raw-amount 1500000000000000000)
 *   node custos-guard.mjs approve --chain 56 --from 0x.. --token 0x.. --spender 0x.. (--amount 100 --decimals 18 | --raw-amount N | --unlimited)
 *   node custos-guard.mjs swap    --chain 56 --from 0x.. [--from-token native|0x..] [--to-token native|0x..] [--recipient 0x..]
 *                                 (at least one token; for a cross-chain swap run one check per covered chain)
 *   node custos-guard.mjs x402    --from 0x.. (--accept-file <path>|- | --network base --pay-to 0x.. --asset 0x.. --raw-amount N)
 *   node custos-guard.mjs nft     --chain 56 --from 0x.. --token 0x.. --recipient 0x.. --token-id 1
 *   node custos-guard.mjs erc1155 --chain 56 --from 0x.. --token 0x.. --recipient 0x.. --token-id 1 --raw-amount 1
 *
 * --chain accepts 56, 97, 8453 (decimal or 0x hex), bsc, bnb, binance, bsc-testnet, base, or CAIP-2 eip155:<id>.
 *
 * x402: the accepts[] entry is third-party JSON. Never put it in a command line, not even quoted. Write it to a file
 * (with a file tool, not the shell) and pass --accept-file <path>, or pipe it from another program with --accept-file -.
 *
 * Output: one JSON object { action, chainId, coverage, checks, notes }.
 * Exit codes:  0 allow (verdict safe and complete, full coverage only)
 *              2 warn (verdict warn, complete false, unknown verdict, or partial coverage such as swaps and x402)
 *              3 block (verdict danger, whatever the rest of the response looks like)
 *              1 unchecked: the check failed or the input was rejected
 *              4 unchecked: Custos does not cover this chain (56, 97, and 8453 only)
 * Exit 1 and 4 both mean the action is UNCHECKED. That is never the same as safe.
 *
 * CUSTOS_API_URL overrides the default https://api.custosprotocol.com. It must be https, or http on this machine.
 * Using Custos means accepting the Terms of Use: https://custosprotocol.com/terms
 */
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const TERMS = "https://custosprotocol.com/terms";
const CLIENT = "custos-guard";
const TIMEOUT_MS = 20_000;
export const NATIVE = "0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const ZERO = "0x" + "0".repeat(40);
const MAX_UINT256 = (1n << 256n) - 1n;

export const SUPPORTED = new Set([56, 97, 8453]);
const CHAIN_ALIASES = new Map([
  ["bsc", 56],
  ["bnb", 56],
  ["binance", 56],
  ["bsc-mainnet", 56],
  ["bsc-testnet", 97],
  ["bsctestnet", 97],
  ["base", 8453],
  ["base-mainnet", 8453],
]);

/** Flag names that look like a credential. The guard refuses them before doing anything else. */
const SECRET_FLAG = /(private[-_]?key|^key$|^pk$|seed|mnemonic|secret|passphrase|password|pairing|keystore)/i;

const COMMANDS = {
  tx: ["chain", "from", "to", "data", "value"],
  send: ["chain", "from", "recipient", "token", "amount", "decimals", "raw-amount"],
  approve: ["chain", "from", "token", "spender", "amount", "decimals", "raw-amount", "unlimited"],
  swap: ["chain", "from", "from-token", "to-token", "recipient"],
  x402: ["from", "accept-file", "network", "chain", "pay-to", "asset", "raw-amount"],
  nft: ["chain", "from", "token", "recipient", "token-id"],
  erc1155: ["chain", "from", "token", "recipient", "token-id", "raw-amount"],
};
const BOOLEAN_FLAGS = new Set(["unlimited"]);
const KNOWN_FLAGS = new Set(Object.values(COMMANDS).flat());
const MAX_ACCEPT_BYTES = 64 * 1024;
const MAX_JSON_DEPTH = 32;
const SECRET_MESSAGE = "Custos never accepts a private key, seed phrase, mnemonic, or pairing code, and it never signs.";

export class GuardError extends Error {}

function reject(message) {
  throw new GuardError(message);
}

/** Name a flag in an error message only if it is one of ours. Unknown input is never echoed: it could be a secret. */
const flagLabel = (key) => (KNOWN_FLAGS.has(key) ? `--${key}` : "an unknown flag");

// ---------------------------------------------------------------- parsing

export function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith("--")) reject(`Unexpected bare value at argument position ${i + 1}. Every value must follow a --flag.`);
    const key = arg.slice(2);
    if (SECRET_FLAG.test(key)) reject(SECRET_MESSAGE);
    if (key === "accept") {
      reject("--accept is not supported: never put x402 JSON in a command line. Write it to a file and pass --accept-file <path>, or pipe it with --accept-file -.");
    }
    if (BOOLEAN_FLAGS.has(key)) {
      out[key] = true;
      continue;
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) reject(`Missing value for ${flagLabel(key)}.`);
    out[key] = value;
    i += 1;
  }
  return out;
}

/** A label we are willing to repeat back in output. Anything else is replaced. */
const printable = (text) => (/^[A-Za-z0-9:_.\-]{1,64}$/.test(text) ? text : "this chain");

/**
 * Map a chain label to a Custos chainId. Returns { chainId } for 56, 97, 8453,
 * or { unsupported: label } for anything else (Solana CT_501, solana:*, eip155:1, opbnb, 204, ...).
 * Decimal and 0x hex ids are both accepted (0x38 is 56). A label that is not a chain label at all is rejected.
 */
export function resolveChain(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === "") reject("--chain (or --network) is required.");
  const original = String(raw).trim();
  const label = original.toLowerCase();
  if (!/^[a-z0-9:_.\-]{1,128}$/.test(label)) reject("--chain (or --network) is not a valid chain label.");
  let id = null;
  if (/^\d+$/.test(label)) id = Number(label);
  else if (/^0x[0-9a-f]+$/.test(label)) id = Number.parseInt(label.slice(2), 16);
  else if (/^eip155:\d+$/.test(label)) id = Number(label.slice("eip155:".length));
  else if (/^eip155:0x[0-9a-f]+$/.test(label)) id = Number.parseInt(label.slice("eip155:0x".length), 16);
  else if (CHAIN_ALIASES.has(label)) id = CHAIN_ALIASES.get(label);
  if (id !== null && SUPPORTED.has(id)) return { chainId: id };
  return { unsupported: printable(original) };
}

/** True if any key, at any depth, looks like a credential. */
export function hasSecretKey(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) reject("The x402 entry is nested too deeply.");
  if (Array.isArray(value)) return value.some((v) => hasSecretKey(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([k, v]) => SECRET_FLAG.test(k) || hasSecretKey(v, depth + 1));
  }
  return false;
}

/** Read --accept-file: a path, or "-" for stdin. */
function defaultReadAccept(path) {
  try {
    return readFileSync(path === "-" ? 0 : path);
  } catch {
    return reject("--accept-file could not be read.");
  }
}

export function isNative(token) {
  if (token === undefined) return false;
  const t = String(token).toLowerCase();
  return t === "native" || t === NATIVE || t === ZERO;
}

function address(value, name) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) reject(`--${name} must be a 20-byte 0x address.`);
  if (value.toLowerCase() === ZERO) reject(`--${name} is the zero address.`);
  return value.toLowerCase();
}

function uint(value, name) {
  const text = String(value ?? "");
  if (!/^(0x[0-9a-fA-F]+|\d+)$/.test(text)) reject(`--${name} must be a non-negative integer (decimal or 0x hex).`);
  const n = BigInt(text);
  if (n > MAX_UINT256) reject(`--${name} is out of range.`);
  return n;
}

/** Human amount ("1.5") to base units with `decimals`. No floating point. */
export function toBaseUnits(amount, decimals) {
  const text = String(amount ?? "");
  if (!/^\d+(\.\d+)?$/.test(text)) reject("--amount must be a plain decimal number such as 1.5.");
  const d = Number(decimals);
  if (!Number.isInteger(d) || d < 0 || d > 77) reject("--decimals must be an integer from 0 to 77.");
  const [whole, frac = ""] = text.split(".");
  if (frac.length > d) reject(`--amount has more than ${d} decimal places.`);
  const n = BigInt(whole + frac.padEnd(d, "0"));
  if (n > MAX_UINT256) reject("--amount is out of range.");
  return n;
}

function amountFrom(args, { nativeDecimals = false } = {}) {
  if (args["raw-amount"] !== undefined) {
    if (args.amount !== undefined) reject("Pass --amount or --raw-amount, not both.");
    return uint(args["raw-amount"], "raw-amount");
  }
  if (args.amount === undefined) reject("Pass --amount (with --decimals) or --raw-amount.");
  if (args.decimals === undefined) {
    if (nativeDecimals) return toBaseUnits(args.amount, 18);
    reject("--decimals is required with --amount for a token. Read it from the wallet's token info, or pass --raw-amount.");
  }
  return toBaseUnits(args.amount, args.decimals);
}

// ---------------------------------------------------------------- calldata

const word = (n) => BigInt(n).toString(16).padStart(64, "0");
const addrWord = (a) => a.slice(2).toLowerCase().padStart(64, "0");

/** transfer(address,uint256) */
export const encodeTransfer = (to, amount) => "0xa9059cbb" + addrWord(to) + word(amount);
/** approve(address,uint256) */
export const encodeApprove = (spender, amount) => "0x095ea7b3" + addrWord(spender) + word(amount);
/** transferFrom(address,address,uint256), as used for ERC-721 transfers */
export const encodeTransferFrom = (from, to, id) => "0x23b872dd" + addrWord(from) + addrWord(to) + word(id);
/** safeTransferFrom(address,address,uint256,uint256,bytes) with empty bytes, as used for ERC-1155 transfers */
export const encodeErc1155Transfer = (from, to, id, amount) =>
  "0xf242432a" + addrWord(from) + addrWord(to) + word(id) + word(amount) + word(0xa0) + word(0);

// ---------------------------------------------------------------- verdicts

/**
 * Same mapping as the Custos skill helper. Danger blocks even when complete is false, and even when the rest of
 * the response is not in the expected shape: the danger test comes before any shape check.
 */
export function actionFor(body) {
  if (body && typeof body === "object" && body.verdict === "danger") return "block";
  if (!body || typeof body.verdict !== "string" || typeof body.complete !== "boolean") return "error";
  if (body.verdict === "warn" || body.complete === false) return "warn";
  if (body.verdict === "safe" && body.complete === true) return "allow";
  return "warn";
}

/** GET /token reports have no `complete`; the API already turns a partial safe scan into warn. */
export function tokenActionFor(body) {
  if (body && typeof body === "object" && body.verdict === "danger") return "block";
  if (!body || typeof body.verdict !== "string") return "error";
  if (body.verdict === "safe") return "allow";
  return "warn";
}

/** Any block wins. Otherwise any failed check makes the whole action unchecked. Otherwise any warn. */
export function combine(actions) {
  if (actions.length === 0) return "error";
  if (actions.includes("block")) return "block";
  if (actions.includes("error")) return "error";
  if (actions.includes("warn")) return "warn";
  return "allow";
}

const EXIT = { allow: 0, warn: 2, block: 3, error: 1, unsupported: 4 };

// ---------------------------------------------------------------- plans

/**
 * Build the list of Custos requests for a command, without any network access.
 * Returns { chainId, coverage, requests: [{ kind, method, path, body? }], notes } or { unsupported, notes }.
 * `io.readAccept(path)` reads --accept-file (default: the file, or stdin for "-").
 */
export function plan(command, args, io = {}) {
  const allowed = Object.hasOwn(COMMANDS, command) ? COMMANDS[command] : null;
  if (!allowed) reject(`Unknown command. Use one of: ${Object.keys(COMMANDS).join(", ")}.`);
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) reject(`Unknown argument ${flagLabel(key)} for ${command}. Allowed: ${allowed.map((k) => `--${k}`).join(", ")}.`);
  }

  if (command === "x402") return planX402(args, io.readAccept ?? defaultReadAccept);

  const chain = resolveChain(args.chain);
  if (chain.unsupported) return unsupported(chain.unsupported);
  const { chainId } = chain;
  const from = address(args.from, "from");
  const notes = [];
  const check = (kind, to, data, value) => ({
    kind,
    method: "POST",
    path: "/check",
    body: { chainId, from, to, data, value: value.toString() },
  });
  const scan = (kind, token) => ({ kind, method: "GET", path: `/token/${chainId}/${token}` });

  switch (command) {
    case "tx": {
      const to = address(args.to, "to");
      const data = args.data ?? "0x";
      if (!/^0x([0-9a-fA-F]{2})*$/.test(data)) reject("--data must be even-length 0x hex.");
      return { chainId, coverage: "full", requests: [check("transaction", to, data.toLowerCase(), uint(args.value ?? "0", "value"))], notes };
    }
    case "send": {
      const recipient = address(args.recipient, "recipient");
      if (args.token === undefined) reject("--token is required (native, or the token contract).");
      if (isNative(args.token)) {
        return { chainId, coverage: "full", requests: [check("native-transfer", recipient, "0x", amountFrom(args, { nativeDecimals: true }))], notes };
      }
      const token = address(args.token, "token");
      return { chainId, coverage: "full", requests: [check("token-transfer", token, encodeTransfer(recipient, amountFrom(args)), 0n)], notes };
    }
    case "approve": {
      const token = address(args.token, "token");
      const spender = address(args.spender, "spender");
      let amount;
      if (args.unlimited) {
        if (args.amount !== undefined || args["raw-amount"] !== undefined) reject("Pass --unlimited or an amount, not both.");
        amount = MAX_UINT256;
      } else {
        amount = amountFrom(args);
      }
      return { chainId, coverage: "full", requests: [check("approve", token, encodeApprove(spender, amount), 0n)], notes };
    }
    case "swap": {
      // One side may be omitted for a cross-chain swap: run one check per covered chain.
      if (args["from-token"] === undefined && args["to-token"] === undefined) reject("--from-token or --to-token is required.");
      const requests = [];
      for (const [kind, raw, name] of [["to-token-scan", args["to-token"], "to-token"], ["from-token-scan", args["from-token"], "from-token"]]) {
        if (raw === undefined) continue;
        if (isNative(raw)) notes.push(`${name} is the native coin; there is no token contract to scan.`);
        else requests.push(scan(kind, address(raw, name)));
      }
      if (args.recipient !== undefined) {
        const recipient = address(args.recipient, "recipient");
        if (recipient !== from) requests.push(check("recipient-address", recipient, "0x", 0n));
      }
      notes.push(
        "Partial check: the token contracts (and the recipient, if given) were checked. The swap route, router, and calldata were not, because the wallet builds them and does not expose them before signing.",
      );
      if (requests.length === 0) notes.push("Only the native coin is involved, so there was nothing to scan.");
      return { chainId, coverage: "partial", requests, notes };
    }
    case "nft": {
      const token = address(args.token, "token");
      const recipient = address(args.recipient, "recipient");
      return { chainId, coverage: "full", requests: [check("nft-transfer", token, encodeTransferFrom(from, recipient, uint(args["token-id"], "token-id")), 0n)], notes };
    }
    case "erc1155": {
      const token = address(args.token, "token");
      const recipient = address(args.recipient, "recipient");
      const data = encodeErc1155Transfer(from, recipient, uint(args["token-id"], "token-id"), uint(args["raw-amount"], "raw-amount"));
      return { chainId, coverage: "full", requests: [check("erc1155-transfer", token, data, 0n)], notes };
    }
    default:
      return reject(`Unknown command ${command}.`);
  }
}

/**
 * x402: the payer signs an authorization that moves `amount` of `asset` to `payTo`. Custos models it as the
 * equivalent ERC-20 transfer(payTo, amount) on the asset, which checks the token and the payTo address,
 * and also scans the asset with GET /token. It does not see the signed authorization itself.
 */
function planX402(args, readAccept) {
  let accept = {};
  if (args["accept-file"] !== undefined) {
    if (args.network !== undefined || args.chain !== undefined || args["pay-to"] !== undefined || args.asset !== undefined || args["raw-amount"] !== undefined) {
      reject("Pass --accept-file, or --network/--pay-to/--asset/--raw-amount, not both.");
    }
    const raw = readAccept(args["accept-file"]);
    const text = typeof raw === "string" ? raw : Buffer.from(raw ?? "").toString("utf8");
    if (Buffer.byteLength(text, "utf8") > MAX_ACCEPT_BYTES) reject("The x402 entry is too large.");
    try {
      accept = JSON.parse(text);
    } catch {
      reject("--accept-file must contain one x402 accepts[] entry as JSON.");
    }
    if (!accept || typeof accept !== "object" || Array.isArray(accept)) reject("--accept-file must contain one x402 accepts[] entry (a JSON object).");
    if (hasSecretKey(accept)) reject(SECRET_MESSAGE);
    for (const field of ["network", "payTo", "asset", "amount", "maxAmountRequired"]) {
      if (accept[field] !== undefined && typeof accept[field] !== "string") reject(`The x402 field ${field} must be a string.`);
    }
  }
  const network = accept.network ?? args.network ?? args.chain;
  const chain = resolveChain(network);
  if (chain.unsupported) return unsupported(chain.unsupported);
  const { chainId } = chain;
  const from = address(args.from, "from");
  const payTo = address(accept.payTo ?? args["pay-to"], "pay-to (payTo)");
  const assetRaw = accept.asset ?? args.asset;
  // v2 entries carry `amount`, v1 entries carry `maxAmountRequired`.
  const rawAmount = accept.amount ?? accept.maxAmountRequired ?? args["raw-amount"];
  const notes = [
    "x402 is checked as the equivalent token transfer to payTo plus a scan of the asset contract. The signed payment authorization itself is not inspected.",
  ];
  if (isNative(assetRaw)) {
    return {
      chainId,
      coverage: "partial",
      requests: [{ kind: "payto-address", method: "POST", path: "/check", body: { chainId, from, to: payTo, data: "0x", value: uint(rawAmount ?? "0", "amount").toString() } }],
      notes,
    };
  }
  const asset = address(assetRaw, "asset");
  const amount = uint(rawAmount, "amount (x402 amount or maxAmountRequired)");
  return {
    chainId,
    coverage: "partial",
    requests: [
      { kind: "x402-payment", method: "POST", path: "/check", body: { chainId, from, to: asset, data: encodeTransfer(payTo, amount), value: "0" } },
      { kind: "asset-scan", method: "GET", path: `/token/${chainId}/${asset}` },
    ],
    notes,
  };
}

function unsupported(label) {
  return {
    unsupported: label,
    notes: [
      `Custos does not cover "${label}". It checks only BNB Smart Chain (56), BSC testnet (97), and Base (8453). This action is UNCHECKED, which is not the same as safe. Tell the user; do not block it silently and do not call it safe.`,
    ],
  };
}

// ---------------------------------------------------------------- network

async function call(api, request, fetchImpl) {
  const init = {
    method: request.method,
    headers: { accept: "application/json", "X-Custos-Client": CLIENT },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  };
  if (request.body) {
    init.headers["content-type"] = "application/json";
    init.body = JSON.stringify(request.body);
  }
  let response;
  try {
    response = await fetchImpl(`${api}${request.path}`, init);
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    return { error: name === "TimeoutError" || name === "AbortError" ? "Custos timed out." : "Custos could not be reached." };
  }
  let body;
  try {
    body = await response.json();
  } catch {
    return { error: `Custos answered ${response.status} without JSON.` };
  }
  if (!response.ok) return { error: body && typeof body.error === "string" ? body.error : `Custos answered ${response.status}.` };
  return { body };
}

/** Refuses a base that is not https (or http on this machine): anyone in between could answer "safe". */
export function apiBase(raw = "https://api.custosprotocol.com") {
  let url;
  try {
    url = new URL(raw);
  } catch {
    // Not a URL.
  }
  const local = url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url?.protocol !== "https:" && !local) throw new GuardError("CUSTOS_API_URL must be https. Nothing was checked.");
  return raw.replace(/\/$/, "");
}

/** Run a plan against the API. Returns the printable result and its exit code. */
export async function run(command, args, { api, fetchImpl = fetch, readAccept } = {}) {
  const base = apiBase(api || process.env.CUSTOS_API_URL || undefined);
  const p = plan(command, args, { readAccept });
  if (p.unsupported) {
    return { code: EXIT.unsupported, result: { action: "unchecked", reason: "unsupported_chain", chain: p.unsupported, checks: [], notes: p.notes, terms: TERMS } };
  }
  const checks = [];
  for (const request of p.requests) {
    const { body, error } = await call(base, request, fetchImpl);
    const isCheck = request.path === "/check";
    const action = error ? "error" : isCheck ? actionFor(body) : tokenActionFor(body);
    const entry = { kind: request.kind, request: request.body ?? `${request.method} ${request.path}`, action };
    if (error) entry.error = error;
    else if (action === "error") entry.error = "The Custos response was not in the expected shape.";
    if (body && action !== "error") {
      entry.verdict = body.verdict;
      if (isCheck) {
        entry.complete = body.complete;
        entry.providers = body.providers;
      } else {
        entry.score = body.score;
        entry.sources = body.sources;
      }
      entry.reasons = Array.isArray(body.reasons) ? body.reasons : [];
    }
    checks.push(entry);
  }
  let combined = p.requests.length === 0 ? "warn" : combine(checks.map((c) => c.action));
  const notes = [...p.notes];
  if (p.requests.length === 0) notes.push("Nothing could be checked, so this is reported as warn.");
  else if (combined === "allow" && p.coverage !== "full") {
    // Partial coverage is never a plain allow: part of what will be signed was not seen.
    combined = "warn";
    notes.push("The checks that ran found no risk, but coverage is partial, so this is reported as warn. Tell the user what was not checked and get an explicit yes.");
  }
  const action = combined === "error" ? "unchecked" : combined;
  if (action === "unchecked") notes.push("At least one Custos check failed. The action is UNCHECKED, not safe. Do not sign until a check succeeds, unless the user explicitly accepts an unchecked action.");
  return {
    code: EXIT[combined],
    result: { action, chainId: p.chainId, coverage: p.coverage, checks, notes, terms: TERMS },
  };
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined || command === "--help" || command === "-h") {
    console.log("Usage: node custos-guard.mjs <tx|send|approve|swap|x402|nft|erc1155> [--flags]. See the header of this file.");
    process.exit(command === undefined ? 1 : 0);
  }
  try {
    const { code, result } = await run(command, parseArgs(rest));
    console.log(JSON.stringify(result, null, 2));
    process.exit(code);
  } catch (err) {
    const message = err instanceof GuardError ? err.message : "Check failed.";
    console.log(JSON.stringify({ action: "unchecked", reason: "rejected_input", error: message, terms: TERMS }, null, 2));
    console.error(message);
    process.exit(EXIT.error);
  }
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

if (isDirectRun()) main();
