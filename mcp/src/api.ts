import { authHeaders, checkBilling, type CheckBilling } from "./billing.js";
import { hasNearPrivateKey, isNearSeedPhrase } from "./near-secrets.js";
import { hasStellarSecret } from "./stellar-secrets.js";
import { CLIENT_HEADERS, USER_AGENT } from "./version.js";

/** Live Custos API. Override with CUSTOS_API_URL for a local worker. It must be https, or http on this machine. */
export const PRODUCTION_API_URL = "https://api.custosprotocol.com";

/** On every request to the API. */
export const API_HEADERS = {
  accept: "application/json",
  "user-agent": USER_AGENT,
  ...CLIENT_HEADERS,
};

/** Both names mean the same list: addresses the user already knows, for the address poisoning check. EVM, Solana, Tron, TON, NEAR and Stellar only. */
const KNOWN_FIELDS = ["recentAddresses", "knownAddresses"] as const;
const CHECK_FIELDS = new Set(["chainId", "from", "to", "data", "value", "authorizationList", ...KNOWN_FIELDS]);
const SOLANA_FIELDS = new Set(["chain", "transaction", "signer", ...KNOWN_FIELDS]);
/** The parts of an EIP-7702 authorization that are sent on. Its signature is never needed, so it is dropped. */
const AUTHORIZATION_FIELDS = ["address", "contractAddress", "chainId", "nonce"] as const;
const AUTHORIZATION_SIGNATURE = new Set(["r", "s", "v", "yParity"]);
const MAX_AUTHORIZATIONS = 16;
/** The API compares the first 100 and says so when there were more. A longer list only makes the request bigger. */
const MAX_KNOWN = 200;
const STARKNET_FIELDS = new Set(["chain", "account", "calls"]);
const SUI_FIELDS = new Set(["chain", "transaction", "sender"]);
const TRON_FIELDS = new Set(["chain", "transaction", "owner", ...KNOWN_FIELDS]);
const TON_FIELDS = new Set(["chain", "transaction", "wallet", ...KNOWN_FIELDS]);
const NEAR_FIELDS = new Set(["chain", "transaction", "signerId", ...KNOWN_FIELDS]);
const STELLAR_FIELDS = new Set(["chain", "transaction", "signer", ...KNOWN_FIELDS]);
const STARKNET_CALL_FIELDS = new Set(["contract_address", "entrypoint", "calldata"]);
const SIGNATURE_FIELDS = new Set(["chainId", "from", "method", "typedData", "message", "authorization", ...KNOWN_FIELDS]);
const SECRET_FIELDS = new Set([
  "privatekey",
  "private_key",
  "seed",
  "mnemonic",
  "secret",
  "seedphrase",
  "seed_phrase",
]);

/** What the API's handles.ts produces: one lowercase label and .ai. */
const HANDLE = /^(?!0x[0-9a-f]{40}\.ai$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ai$/;
const NEXT_STEP_MAX = 300;

export type ChainId = 56 | 97 | 8453 | 1 | 42161 | 137 | 5042 | 99901 | 4663 | 999 | 43114 | 10 | 480 | 3338;

/** Chains the API accepts. Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480) and peaq (3338) work like Base: no Custos registry. */
export const CHAIN_IDS: readonly ChainId[] = [56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338];

/** The other chains that policies and approvals cover, by name. */
export const OTHER_CHAINS = ["solana", "starknet", "sui", "tron", "ton", "near", "stellar"] as const;
export type OtherChain = (typeof OTHER_CHAINS)[number];

/** The outline of an address on each of them. The API checks the rest, checksums included. None of these fits a private key or a seed. */
const OTHER_ADDRESS: Readonly<Record<OtherChain, RegExp>> = {
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  starknet: /^0x[0-9a-fA-F]{1,64}$/,
  sui: /^0x[0-9a-fA-F]{1,64}$/,
  tron: /^T[1-9A-HJ-NP-Za-km-z]{33}$/,
  ton: /^(?:[A-Za-z0-9+/_-]{48}|(?:0|-1):[0-9a-fA-F]{64})$/,
  near: /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/,
  stellar: /^(?:G[A-Z2-7]{55}|M[A-Z2-7]{68})$/,
};

export function isOtherChain(value: unknown): value is OtherChain {
  return typeof value === "string" && (OTHER_CHAINS as readonly string[]).includes(value);
}

function otherAddress(chain: OtherChain, value: unknown, name: string): string {
  if (typeof value !== "string" || value.length < 2 || value.length > 70 || !OTHER_ADDRESS[chain].test(value)) throw new Error(`${name} is not an address on ${chain}.`);
  return value;
}

/** Addresses the user already pays or trusts. The API flags a target that only looks like one of them. */
export interface KnownAddresses {
  recentAddresses?: string[];
  knownAddresses?: string[];
}

/** One EIP-7702 authorization, without its signature. chainId 0 is every chain. */
export interface Authorization {
  address?: string;
  contractAddress?: string;
  chainId?: number | string;
  nonce?: number | string;
}

/** The Solana request: the base64 wire transaction and the base58 key that signs it. */
export interface SolanaCheckInput extends KnownAddresses {
  chain: "solana";
  transaction: string;
  signer: string;
}

/** One call of a Starknet invoke. `calldata` is compiled felts, 0x hex or decimal. */
export interface StarknetCall {
  contract_address: string;
  entrypoint: string;
  calldata: string[];
}

/** The Starknet request: the account contract that sends the invoke, and its calls. */
export interface StarknetCheckInput {
  chain: "starknet";
  account: string;
  calls: StarknetCall[];
}

/** The Sui request: the base64 BCS TransactionData and the address that sends it. */
export interface SuiCheckInput {
  chain: "sui";
  transaction: string;
  sender: string;
}

/** The Tron request: the TronWeb transaction as a JSON string, or its raw_data_hex, and the wallet that owns it. */
export interface TronCheckInput extends KnownAddresses {
  chain: "tron";
  transaction: string;
  owner?: string;
}

/** The TON request: a TON Connect request as a JSON string or a message BOC, and the wallet that signs it. */
export interface TonCheckInput extends KnownAddresses {
  chain: "ton";
  transaction: string;
  wallet?: string;
}

/** The NEAR request: a transaction in base64 or as JSON, or a signMessage request, and the account that signs it. */
export interface NearCheckInput extends KnownAddresses {
  chain: "near";
  transaction: string;
  signerId?: string;
}

/** The Stellar request: a transaction envelope in base64 XDR, a web+stellar:tx link or JSON with an xdr, and the account that signs it. */
export interface StellarCheckInput extends KnownAddresses {
  chain: "stellar";
  transaction: string;
  signer?: string;
}

export interface CheckInput extends KnownAddresses {
  chainId: ChainId;
  from: string;
  to: string;
  data: string;
  value: string;
  authorizationList?: Authorization[];
}

/** A target that starts and ends like a known address, but is another one. */
export interface Lookalike {
  address: string;
  lookalikeOf: string;
  role: string;
  matchingStart: number;
  matchingEnd: number;
}

export interface Reason {
  code: string;
  severity: string;
  message: string;
  /** One plain-English sentence from the API's templates. Absent on older API responses. */
  explanation?: string;
}

export interface Providers {
  goplus: string;
  honeypot: string;
  scamSniffer: string;
  registry: string;
}

export interface CheckResult {
  verdict: string;
  complete: boolean;
  /** NEAR and Stellar only: the account Custos looked at as the one that signs. Null when nobody named one. */
  signer?: string | null;
  /** Stellar only: the account the transaction acts for. */
  source?: string;
  reasons: Reason[];
  providers: Providers;
  explanation: string;
  /** One plain-English line for the whole result. Absent on older API responses. */
  summary?: string;
  /** Only when known addresses were sent and a target looks like one of them. */
  lookalikes?: Lookalike[];
  /** What this check cost, when the API meters it. Never part of the verdict. */
  billing?: CheckBilling;
}

export const SIGN_METHODS = ["eth_signTypedData_v4", "eth_signTypedData_v3", "eth_signTypedData", "personal_sign", "eth_sign", "wallet_signAuthorization", "eth_signAuthorization"] as const;
/** The API's limit for a message. Typed data is limited by the 64 KB request body. */
export const MAX_MESSAGE = 32_768;

export interface SignatureCheckInput extends KnownAddresses {
  chainId: ChainId;
  from?: string;
  method: (typeof SIGN_METHODS)[number];
  /** The EIP-712 object, or the same as a JSON string. */
  typedData?: unknown;
  message?: string;
  /** EIP-7702: the authorization, or its 0x05 payload as hex. */
  authorization?: Authorization | string;
}

export interface SignatureCheckResult {
  chainId: ChainId;
  verdict: string;
  complete: boolean;
  reasons: Reason[];
  providers: Providers;
  /** What the request would authorize: kind, permissions (token, spender, amount), and deadline. Never a signature. */
  signature: Record<string, unknown>;
  explanation: string;
  summary?: string;
  /** Only when known addresses were sent and a target looks like one of them. */
  lookalikes?: Lookalike[];
  /** What this check cost, when the API meters it. Never part of the verdict. */
  billing?: CheckBilling;
}

export interface ReportResult {
  address: string;
  chainId: ChainId;
  configured: boolean;
  reportCount: string;
  reasons: {
    drainer: string;
    honeypot: string;
    phishing: string;
    mintOrRug: string;
    other: string;
  };
  message?: string;
}

export interface TokenScanResult {
  chainId: ChainId;
  address: string;
  score: number;
  verdict: "safe" | "warn" | "danger";
  reasons: Reason[];
  signals: Record<string, unknown>;
  sources: { goplus: string; rpc: string; registry: string };
  updatedAt: string;
  /** One plain-English line for the whole scan. Absent on older API responses. */
  summary?: string;
}

export interface RevokeTx {
  to: string;
  data: string;
  value: "0x0";
  chainId: ChainId;
}

export interface ApprovalEntry {
  kind: "erc20" | "erc721" | "erc1155";
  token: string;
  tokenSymbol?: string;
  tokenName?: string;
  spender: string;
  spenderName?: string;
  /** True only when spenderName is from the Custos allowlist. Other names are unverified claims. */
  spenderNameVerified?: boolean;
  tokenId?: string;
  allowance: string | null;
  unlimited: boolean;
  approvedForAll: boolean;
  risk: "high" | "medium" | "low";
  reasons: Reason[];
  revokeTx: RevokeTx;
}

/** One permission on a chain that is not an EVM one. */
export interface OtherApproval {
  id: string;
  kind: string;
  token: string | null;
  tokenSymbol?: string;
  spender: string | null;
  spenderName?: string;
  spenderNameVerified?: boolean;
  /** What the right covers, as text. */
  scope: string;
  amount: string | null;
  unlimited: boolean;
  risk: "high" | "medium" | "low";
  reasons: Reason[];
  /** What takes it away. Null when Custos does not offer that, and then note says why. */
  revoke: Record<string, unknown> | null;
  note?: string;
}

export interface OtherApprovalsResult {
  chain: OtherChain;
  owner: string;
  /** How permissions work on this chain. */
  model: string;
  approvals: OtherApproval[];
  summary: { total: number; risky: number };
  sources: { goplus: string; node: string };
  partial: boolean;
  notes: string[];
  updatedAt: string;
  killSwitch: { ids: string[]; count: number };
  all: { ids: string[]; count: number };
}

export interface ApprovalsResult {
  chainId: ChainId;
  owner: string;
  approvals: ApprovalEntry[];
  summary: { total: number; risky: number };
  sources: { goplus: string; rpc: string; registry: string };
  partial: boolean;
  notes: string[];
  updatedAt: string;
  killSwitch: { txs: RevokeTx[]; count: number; note: string };
  /** An unsigned revoke for every listed approval, whatever its risk. */
  allTxs: { txs: RevokeTx[]; count: number; note: string };
}

export interface StatusResult {
  address: string;
  chainId: 56;
  /** Null when the read failed. The same goes for the next three. */
  hasAgentId: boolean | null;
  handle: string | null;
  isProtected: boolean | null;
  checkCount: number | null;
  degraded: boolean;
  nextStep: string;
}

export interface PolicyResult {
  agent: string;
  /** Set on EVM chains, and chain on the others. */
  chainId?: ChainId;
  chain?: OtherChain;
  /** The coin and the unit the limits are in. Not on EVM chains, where they are wei. */
  native?: { symbol: string; unit: string; decimals: number };
  policy: {
    maxValuePerTx: string | null;
    dailyCap: string | null;
    allowlist: string[];
    blocklist: string[];
    denyUnlimitedApprovals: boolean;
  } | null;
  hash: string | null;
  owner?: string | null;
  nonce: number;
  updatedAt: string | null;
}

export interface ReputationResult {
  chainId: ChainId;
  address: string;
  score: number | null;
  tier: "trusted" | "ok" | "risky" | "unknown";
  reasons: { code: string; impact: "positive" | "negative" | "neutral"; points: number; message: string }[];
  inputs: Record<string, unknown>;
  sources: Record<string, "ok" | "unavailable" | "not_applicable">;
  formula: string;
  updatedAt: string;
  cached: boolean;
}

export interface RequestOptions {
  fetch?: typeof fetch;
  baseUrl?: string;
  env?: NodeJS.ProcessEnv;
}

export function apiBase(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CUSTOS_API_URL?.trim() || PRODUCTION_API_URL;
  let url: URL | undefined;
  try {
    url = new URL(configured);
  } catch {
    // Not a URL.
  }
  // Anyone between this process and a plain http server could answer "safe".
  if (url?.protocol !== "https:" && !(url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) {
    throw new Error("CUSTOS_API_URL must be https. Nothing was checked.");
  }
  return configured.replace(/\/$/, "");
}

export async function checkTransaction(input: unknown, options: RequestOptions = {}): Promise<CheckResult> {
  const tx = parseCheckInput(input);
  const base = options.baseUrl ?? apiBase(options.env);
  const auth = authHeaders(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/check`, {
    method: "POST",
    headers: { "content-type": "application/json", ...API_HEADERS, ...auth },
    body: JSON.stringify(tx),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await readJson(response, "Check failed.");
  const result = parseCheckResult(payload);
  if (!("chain" in tx) || (tx.chain !== "near" && tx.chain !== "stellar")) return result;
  // "your own account" in the text means this one, so the caller has to see which it is.
  const { signer, source } = payload as Record<string, unknown>;
  return {
    ...result,
    ...(typeof signer === "string" || signer === null ? { signer } : {}),
    ...(tx.chain === "stellar" && typeof source === "string" ? { source } : {}),
  };
}

/** POST /check-signature. The request that is waiting to be signed, never a signature. */
export async function checkSignature(input: unknown, options: RequestOptions = {}): Promise<SignatureCheckResult> {
  const body = parseSignatureInput(input);
  const base = options.baseUrl ?? apiBase(options.env);
  const auth = authHeaders(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/check-signature`, {
    method: "POST",
    headers: { "content-type": "application/json", ...API_HEADERS, ...auth },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await readJson(response, "Signature check failed.");
  const result = parseCheckResult(payload);
  const { signature, chainId } = payload as Record<string, unknown>;
  if (!signature || typeof signature !== "object" || Array.isArray(signature)) throw new Error("The check response was not in the expected shape.");
  return { chainId: chainField(chainId), ...result, signature: signature as Record<string, unknown> };
}

export async function lookupReport(
  address: unknown,
  chainId: unknown = 97,
  options: RequestOptions = {},
): Promise<ReportResult> {
  const target = addressField(address, "address");
  const chain = chainField(chainId);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/report/${target}?chainId=${chain}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(20_000),
  });
  const payload = await readJson(response, "Registry lookup failed.");
  return parseReportResult(payload);
}

export async function scanToken(
  address: unknown,
  chainId: unknown,
  options: RequestOptions = {},
): Promise<TokenScanResult> {
  const target = addressField(address, "address");
  const chain = chainField(chainId);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/token/${chain}/${target}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(20_000),
  });
  return parseTokenScan(await readJson(response, "Token scan failed."));
}

function parseTokenScan(value: unknown): TokenScanResult {
  const bad = () => new Error("The token scan response was not in the expected shape.");
  if (!value || typeof value !== "object") throw bad();
  const body = value as Record<string, unknown>;
  const sources = body.sources as Record<string, unknown> | undefined;
  if (
    typeof body.address !== "string" || typeof body.score !== "number" || typeof body.updatedAt !== "string" ||
    (body.verdict !== "safe" && body.verdict !== "warn" && body.verdict !== "danger") ||
    !Array.isArray(body.reasons) || !body.signals || typeof body.signals !== "object" ||
    !sources || typeof sources.goplus !== "string" || typeof sources.rpc !== "string" || typeof sources.registry !== "string"
  ) {
    throw bad();
  }
  const reasons: Reason[] = [];
  for (const item of body.reasons) {
    if (!item || typeof item !== "object") continue;
    const reason = item as Record<string, unknown>;
    if (typeof reason.code !== "string" || typeof reason.message !== "string") continue;
    reasons.push({
      code: reason.code,
      severity: typeof reason.severity === "string" ? reason.severity : "info",
      message: reason.message,
      ...plainText("explanation", reason.explanation),
    });
  }
  return {
    chainId: chainField(body.chainId),
    address: body.address,
    score: body.score,
    verdict: body.verdict,
    reasons,
    signals: body.signals as Record<string, unknown>,
    sources: { goplus: sources.goplus, rpc: sources.rpc, registry: sources.registry },
    updatedAt: body.updatedAt,
    ...plainText("summary", body.summary),
  };
}

/** Optional plain-English text from the API: kept only when it is a non-empty string. */
function plainText<K extends "summary" | "explanation">(key: K, value: unknown): { [P in K]?: string } {
  return (typeof value === "string" && value.trim() !== "" ? { [key]: value } : {}) as { [P in K]?: string };
}

/** GET /approvals/:chainId/:owner. Read-only. The revoke transactions it returns are unsigned. */
export async function listApprovals(
  owner: unknown,
  chainId: unknown,
  options: RequestOptions = {},
): Promise<ApprovalsResult> {
  const target = addressField(owner, "owner");
  const chain = chainField(chainId);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/approvals/${chain}/${target}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(30_000),
  });
  return parseApprovals(await readJson(response, "Approvals lookup failed."));
}

/** GET /approvals/:chain/:owner for a chain that is not an EVM one. Read-only. */
export async function listOtherApprovals(owner: unknown, chain: OtherChain, options: RequestOptions = {}): Promise<OtherApprovalsResult> {
  const target = otherAddress(chain, owner, "owner");
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/approvals/${chain}/${encodeURIComponent(target)}`, { headers: API_HEADERS, signal: AbortSignal.timeout(30_000) });
  return parseOtherApprovals(await readJson(response, "Approvals lookup failed."), chain);
}

function parseOtherApprovals(value: unknown, chain: OtherChain): OtherApprovalsResult {
  const bad = () => new Error("The approvals response was not in the expected shape.");
  const body = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const [summary, sources, kill, all] = [body.summary, body.sources, body.killSwitch, body.all].map((item) => (item && typeof item === "object" ? item : {}) as Record<string, unknown>) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  const text = (item: unknown) => typeof item === "string";
  const ids = (item: Record<string, unknown>) => Array.isArray(item.ids) && item.ids.every(text);
  if (
    body.chain !== chain || !text(body.owner) || !text(body.model) || !text(body.updatedAt) || typeof body.partial !== "boolean" || !Array.isArray(body.approvals) ||
    typeof summary.total !== "number" || typeof summary.risky !== "number" || !text(sources.goplus) || !text(sources.node) || !ids(kill) || !ids(all)
  ) {
    throw bad();
  }
  const approvals = (body.approvals as unknown[]).map((raw): OtherApproval => {
    const item = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
    const nullable = (field: unknown) => field === null || text(field);
    if (
      !text(item.id) || !text(item.kind) || !nullable(item.token) || !nullable(item.spender) || !text(item.scope) || !nullable(item.amount) || typeof item.unlimited !== "boolean" ||
      (item.risk !== "high" && item.risk !== "medium" && item.risk !== "low") || !Array.isArray(item.reasons) || (item.revoke !== null && (typeof item.revoke !== "object" || Array.isArray(item.revoke)))
    ) {
      throw bad();
    }
    const reasons = (item.reasons as Partial<Reason>[]).flatMap((entry): Reason[] => (entry && typeof entry.code === "string" && typeof entry.message === "string" ? [{ code: entry.code, severity: typeof entry.severity === "string" ? entry.severity : "info", message: entry.message }] : []));
    const entry: OtherApproval = {
      id: item.id as string, kind: item.kind as string, token: item.token as string | null, spender: item.spender as string | null, scope: item.scope as string, amount: item.amount as string | null,
      unlimited: item.unlimited, risk: item.risk, reasons, revoke: item.revoke as Record<string, unknown> | null,
    };
    for (const key of ["tokenSymbol", "spenderName", "note"] as const) if (typeof item[key] === "string") entry[key] = item[key];
    if (item.spenderNameVerified === true) entry.spenderNameVerified = true;
    return entry;
  });
  const list = (item: Record<string, unknown>) => ({ ids: item.ids as string[], count: (item.ids as string[]).length });
  return {
    chain, owner: body.owner as string, model: body.model as string, approvals, summary: { total: summary.total, risky: summary.risky }, sources: { goplus: sources.goplus as string, node: sources.node as string },
    partial: body.partial, notes: Array.isArray(body.notes) ? body.notes.filter((note): note is string => typeof note === "string") : [], updatedAt: body.updatedAt as string, killSwitch: list(kill), all: list(all),
  };
}

function parseApprovals(value: unknown): ApprovalsResult {
  const bad = () => new Error("The approvals response was not in the expected shape.");
  if (!value || typeof value !== "object") throw bad();
  const body = value as Record<string, unknown>;
  const sources = body.sources as Record<string, unknown> | undefined;
  const kill = body.killSwitch as Record<string, unknown> | undefined;
  const summary = body.summary as Record<string, unknown> | undefined;
  if (
    typeof body.owner !== "string" || typeof body.updatedAt !== "string" || typeof body.partial !== "boolean" ||
    !Array.isArray(body.approvals) || !sources || typeof sources.goplus !== "string" || typeof sources.rpc !== "string" ||
    typeof sources.registry !== "string" || !summary || typeof summary.total !== "number" || typeof summary.risky !== "number" ||
    !kill || !Array.isArray(kill.txs)
  ) {
    throw bad();
  }
  const chain = chainField(body.chainId);
  const tx = (item: unknown): RevokeTx => {
    const record = item as Record<string, unknown> | null;
    if (!record || typeof record.to !== "string" || typeof record.data !== "string" || record.value !== "0x0") throw bad();
    return { to: record.to, data: record.data, value: "0x0", chainId: chainField(record.chainId) };
  };
  const approvals: ApprovalEntry[] = body.approvals.map((raw) => {
    const item = raw as Record<string, unknown> | null;
    if (
      !item || (item.kind !== "erc20" && item.kind !== "erc721" && item.kind !== "erc1155") ||
      typeof item.token !== "string" || typeof item.spender !== "string" || typeof item.unlimited !== "boolean" ||
      typeof item.approvedForAll !== "boolean" || (item.risk !== "high" && item.risk !== "medium" && item.risk !== "low") ||
      (item.allowance !== null && typeof item.allowance !== "string") || !Array.isArray(item.reasons)
    ) {
      throw bad();
    }
    const reasons: Reason[] = [];
    for (const entry of item.reasons) {
      const reason = entry as Record<string, unknown> | null;
      if (!reason || typeof reason.code !== "string" || typeof reason.message !== "string") continue;
      reasons.push({ code: reason.code, severity: typeof reason.severity === "string" ? reason.severity : "info", message: reason.message });
    }
    const entry: ApprovalEntry = {
      kind: item.kind, token: item.token, spender: item.spender, allowance: item.allowance, unlimited: item.unlimited,
      approvedForAll: item.approvedForAll, risk: item.risk, reasons, revokeTx: tx(item.revokeTx),
    };
    for (const key of ["tokenSymbol", "tokenName", "spenderName", "tokenId"] as const) {
      if (typeof item[key] === "string") entry[key] = item[key];
    }
    if (item.spenderNameVerified === true) entry.spenderNameVerified = true;
    return entry;
  });
  const all = body.allTxs as Record<string, unknown> | undefined;
  // An older API has no allTxs: every approval already carries its own revokeTx.
  const allList = all && Array.isArray(all.txs) ? all.txs.map(tx) : approvals.map((entry) => entry.revokeTx);
  return {
    chainId: chain,
    owner: body.owner,
    approvals,
    summary: { total: summary.total, risky: summary.risky },
    sources: { goplus: sources.goplus, rpc: sources.rpc, registry: sources.registry },
    partial: body.partial,
    notes: Array.isArray(body.notes) ? body.notes.filter((note): note is string => typeof note === "string") : [],
    updatedAt: body.updatedAt,
    killSwitch: {
      txs: kill.txs.map(tx),
      count: typeof kill.count === "number" ? kill.count : kill.txs.length,
      note: typeof kill.note === "string" ? kill.note : "",
    },
    allTxs: {
      txs: allList,
      count: all && typeof all.count === "number" ? all.count : allList.length,
      note: all && typeof all.note === "string" ? all.note : "",
    },
  };
}

export async function lookupStatus(address: unknown, options: RequestOptions = {}, timeoutMs = 20_000): Promise<StatusResult> {
  const target = addressField(address, "address");
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/status/${target}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const payload = await readJson(response, "Status lookup failed.");
  return parseStatusResult(payload, target);
}

/** Read-only: the owner-set spending policy that POST /check enforces for this agent. Setting one needs the owner's own wallet signature. */
export async function lookupPolicy(
  address: unknown,
  chainId: unknown,
  options: RequestOptions = {},
): Promise<PolicyResult> {
  const chain = isOtherChain(chainId) ? chainId : chainField(chainId);
  const target = isOtherChain(chain) ? otherAddress(chain, address, "address") : addressField(address, "address");
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/policy/${chain}/${encodeURIComponent(target)}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(20_000),
  });
  return parsePolicyResult(await readJson(response, "Policy lookup failed."), target, chain);
}

/** Read-only: the deterministic agent reputation from GET /reputation/:chainId/:address. Address only, never an Agent ID name. */
export async function lookupReputation(
  address: unknown,
  chainId: unknown,
  options: RequestOptions = {},
): Promise<ReputationResult> {
  const target = addressField(address, "address");
  const chain = chainField(chainId);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/reputation/${chain}/${target}`, {
    headers: API_HEADERS,
    signal: AbortSignal.timeout(20_000),
  });
  return parseReputationResult(await readJson(response, "Reputation lookup failed."), target, chain);
}

const TIERS = new Set(["trusted", "ok", "risky", "unknown"]);
const IMPACTS = new Set(["positive", "negative", "neutral"]);
const SOURCE_STATES = new Set(["ok", "unavailable", "not_applicable"]);

function parseReputationResult(value: unknown, target: string, chain: ChainId): ReputationResult {
  const bad = () => new Error("The reputation response was not in the expected shape.");
  const body = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { address, chainId, score, tier, reasons, inputs, sources, formula, updatedAt, cached } = body;
  if (
    typeof address !== "string" || address.toLowerCase() !== target || chainId !== chain ||
    !(score === null || (typeof score === "number" && Number.isInteger(score) && score >= 0 && score <= 100)) ||
    typeof tier !== "string" || !TIERS.has(tier) || (tier === "unknown") !== (score === null) ||
    !Array.isArray(reasons) || !inputs || typeof inputs !== "object" || Array.isArray(inputs) ||
    !sources || typeof sources !== "object" || Array.isArray(sources) ||
    !Object.values(sources).every((state) => typeof state === "string" && SOURCE_STATES.has(state)) ||
    typeof formula !== "string" || typeof updatedAt !== "string" || typeof cached !== "boolean"
  ) {
    throw bad();
  }
  const list: ReputationResult["reasons"] = [];
  for (const item of reasons) {
    if (!item || typeof item !== "object") throw bad();
    const reason = item as Record<string, unknown>;
    if (typeof reason.code !== "string" || typeof reason.message !== "string" || typeof reason.points !== "number" ||
      typeof reason.impact !== "string" || !IMPACTS.has(reason.impact)) {
      throw bad();
    }
    list.push({ code: reason.code, impact: reason.impact as ReputationResult["reasons"][number]["impact"], points: reason.points, message: reason.message });
  }
  return {
    chainId: chain,
    address: target,
    score,
    tier: tier as ReputationResult["tier"],
    reasons: list,
    inputs: inputs as Record<string, unknown>,
    sources: sources as ReputationResult["sources"],
    formula,
    updatedAt,
    cached,
  };
}

function parsePolicyResult(value: unknown, target: string, chain: ChainId | OtherChain): PolicyResult {
  const body = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { agent, policy, hash, nonce, updatedAt } = body;
  const p = policy as Record<string, unknown> | null;
  const isOther = isOtherChain(chain);
  const entry = isOther ? /^[A-Za-z0-9:._-]{2,70}$/ : /^0x[0-9a-f]{40}$/;
  const list = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === "string" && entry.test(x));
  const wei = (v: unknown) => v === null || (typeof v === "string" && /^\d+$/.test(v));
  // The API answers with the stored form of an address, which can be another spelling on TON, Starknet and Sui.
  const isSame = isOther ? typeof agent === "string" && entry.test(agent) && body.chain === chain : typeof agent === "string" && agent.toLowerCase() === target && body.chainId === chain;
  if (
    !isSame || typeof nonce !== "number" || !(hash === null || typeof hash === "string") ||
    !(updatedAt === null || typeof updatedAt === "string") ||
    !(p === null || (typeof p === "object" && wei(p.maxValuePerTx) && wei(p.dailyCap) && list(p.allowlist) &&
      list(p.blocklist) && typeof p.denyUnlimitedApprovals === "boolean"))
  ) {
    throw new Error("The policy response was not in the expected shape.");
  }
  const rest = { policy: p as PolicyResult["policy"], hash, nonce, updatedAt };
  if (!isOther) return { agent: target, chainId: chain, ...rest };
  const native = body.native as PolicyResult["native"];
  if (!native || typeof native.symbol !== "string" || typeof native.unit !== "string" || typeof native.decimals !== "number") throw new Error("The policy response was not in the expected shape.");
  return { agent: agent as string, chain, native: { symbol: native.symbol, unit: native.unit, decimals: native.decimals }, ...rest };
}

function parseSolanaInput(record: Record<string, unknown>): SolanaCheckInput {
  for (const key of Object.keys(record)) {
    const normalized = key.toLowerCase().replaceAll("-", "_");
    if (SECRET_FIELDS.has(normalized)) throw new Error("Custos does not accept a key or a seed, and it never signs.");
    if (!SOLANA_FIELDS.has(key)) throw new Error(`Unknown field ${key}.`);
  }
  if (record.chain !== "solana") throw new Error('chain must be "solana" for a Solana check.');
  const { transaction, signer } = record;
  if (typeof signer !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(signer)) {
    throw new Error("signer must be a base58 Solana public key.");
  }
  if (typeof transaction !== "string" || transaction.length === 0 || transaction.length > 1644 || !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction) || transaction.length % 4 !== 0) {
    throw new Error("transaction must be a standard base64 string of at most 1644 characters.");
  }
  return { chain: "solana", transaction, signer, ...knownAddresses(record) };
}

function rejectUnknown(record: Record<string, unknown>, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(record)) {
    if (SECRET_FIELDS.has(key.toLowerCase().replaceAll("-", "_"))) throw new Error("Custos does not accept a key or a seed, and it never signs.");
    if (!allowed.has(key)) throw new Error(`Unknown field ${key}.`);
  }
}

/** Shape only. The API checks each felt against the Stark prime and normalises it. */
function parseStarknetInput(record: Record<string, unknown>): StarknetCheckInput {
  rejectUnknown(record, STARKNET_FIELDS);
  const calls = record.calls;
  if (!Array.isArray(calls) || calls.length === 0 || calls.length > 20) throw new Error("calls must be an array of 1 to 20 calls.");
  return {
    chain: "starknet",
    account: starknetAddress(record.account, "account"),
    calls: calls.map((item: unknown, index) => {
      const where = `calls[${index}]`;
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error(`${where} must be an object.`);
      const call = item as Record<string, unknown>;
      rejectUnknown(call, STARKNET_CALL_FIELDS);
      const { entrypoint, calldata } = call;
      if (typeof entrypoint !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(entrypoint)) throw new Error(`${where}.entrypoint must be a Cairo function name.`);
      if (!Array.isArray(calldata) || calldata.length > 256 || !calldata.every((felt) => typeof felt === "string" && /^(?:0x[0-9a-fA-F]{1,64}|\d{1,77})$/.test(felt))) {
        throw new Error(`${where}.calldata must be an array of at most 256 felts (0x hex or decimal strings).`);
      }
      return { contract_address: starknetAddress(call.contract_address, `${where}.contract_address`), entrypoint, calldata: calldata as string[] };
    }),
  };
}

function starknetAddress(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(value)) throw new Error(`${name} must be a Starknet address (0x hex, up to 64 digits).`);
  if (/^0x0+$/.test(value)) throw new Error(`${name} is the zero address.`);
  return value.toLowerCase();
}

/** Shape only. The API decodes the transaction and checks that its sender matches. */
function parseSuiInput(record: Record<string, unknown>): SuiCheckInput {
  rejectUnknown(record, SUI_FIELDS);
  const { transaction, sender } = record;
  if (typeof sender !== "string" || !/^0x[0-9a-fA-F]{1,64}$/.test(sender)) throw new Error("sender must be a Sui address (0x hex, up to 64 digits).");
  if (/^0x0+$/.test(sender)) throw new Error("sender is the zero address.");
  if (typeof transaction !== "string" || transaction.length === 0 || transaction.length > 64_000 || transaction.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(transaction)) {
    throw new Error("transaction must be a standard base64 string of at most 64000 characters (the BCS TransactionData).");
  }
  return { chain: "sui", transaction, sender: `0x${sender.slice(2).toLowerCase().padStart(64, "0")}` };
}

/** Shape only. The API decodes the transaction, and checks the address and that it is the owner inside. */
function parseTronInput(record: Record<string, unknown>): TronCheckInput {
  rejectUnknown(record, TRON_FIELDS);
  const { owner } = record;
  if (owner !== undefined && (typeof owner !== "string" || !/^(?:T[1-9A-HJ-NP-Za-km-z]{33}|(?:0x)?41[0-9a-fA-F]{40})$/.test(owner))) {
    throw new Error("owner must be a Tron address (T..., or hex starting with 41).");
  }
  const transaction = typeof record.transaction === "string" ? record.transaction.trim() : "";
  if (transaction.length === 0 || transaction.length > 64_000) throw new Error("transaction must be a string of at most 64000 characters.");
  if (transaction.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(transaction);
    } catch {
      throw new Error("transaction must be the TronWeb transaction as JSON, or the hex of raw_data_hex.");
    }
    // A key next to the transaction must not leave this machine.
    if (hasSecret(parsed)) throw new Error("Custos does not accept a key or a seed, and it never signs.");
  } else if (!/^(?:0x)?(?:[0-9a-fA-F]{2})+$/.test(transaction)) {
    throw new Error("transaction must be the TronWeb transaction as JSON, or the hex of raw_data_hex.");
  }
  return { chain: "tron", transaction, ...(owner === undefined ? {} : { owner: owner as string }), ...knownAddresses(record) };
}

/** A key or seed field in the object or in the transaction inside it. */
function hasSecret(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  return Object.keys(record).some((key) => SECRET_FIELDS.has(key.toLowerCase().replaceAll("-", "_"))) || hasSecret(record.transaction);
}

/** Shape only. The API decodes the transaction, and checks the address and that it is the sender inside. */
function parseTonInput(record: Record<string, unknown>): TonCheckInput {
  if (hasKey(record)) throw new Error(NO_KEYS);
  rejectUnknown(record, TON_FIELDS);
  const { wallet } = record;
  if (wallet !== undefined && (typeof wallet !== "string" || !TON_ADDRESS.test(wallet))) throw new Error("wallet must be a TON address (UQ..., EQ... or raw 0:<64 hex digits>).");
  const transaction = typeof record.transaction === "string" ? record.transaction.trim() : "";
  if (transaction.length === 0 || transaction.length > 64_000) throw new Error("transaction must be a string of at most 64000 characters.");
  // A key or seed must not leave this machine.
  if (isSeedPhrase(transaction)) throw new Error(NO_KEYS);
  if (transaction.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(transaction);
    } catch {
      throw new Error(TON_TRANSACTION);
    }
    if (hasKey(parsed)) throw new Error(NO_KEYS);
  } else if (!/^(?:[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9_-]+={0,2})$/.test(transaction)) {
    throw new Error(TON_TRANSACTION);
  }
  return { chain: "ton", transaction, ...(wallet === undefined ? {} : { wallet: wallet as string }), ...knownAddresses(record) };
}

const NO_KEYS = "Custos does not accept a key or a seed, and it never signs.";
const TON_TRANSACTION = "transaction must be a TON Connect request as JSON, or a message BOC in base64 or hex.";
const TON_ADDRESS = /^(?:[A-Za-z0-9+/]{48}|[A-Za-z0-9_-]{48}|(?:0|-1):[0-9a-fA-F]{64})$/;
/** TON libraries call the key pair { publicKey, secretKey }. */
const TON_KEY_FIELDS = new Set(["secretkey", "secret_key", "privkey", "priv_key", "keypair", "key_pair"]);
const isSeedPhrase = (text: string) => /^\s*(?:[a-z]+\s+){11,}[a-z]+\s*$/i.test(text);

/** A key or seed under any name, at any depth a request has, also in the JSON text of a TON Connect request. */
function hasKey(value: unknown, depth = 0): boolean {
  if (typeof value === "string") {
    if (isSeedPhrase(value)) return true;
    if (!value.trimStart().startsWith("{") || depth > 8) return false;
    try {
      return hasKey(JSON.parse(value), depth + 1);
    } catch {
      return false;
    }
  }
  if (!value || typeof value !== "object" || depth > 8) return false;
  if (Array.isArray(value) && value.length >= 12 && value.every((item) => typeof item === "string" && /^[a-z]{2,12}$/i.test(item))) return true;
  return Object.entries(value).some(([key, item]) => {
    const name = key.toLowerCase().replaceAll("-", "_");
    return SECRET_FIELDS.has(name) || TON_KEY_FIELDS.has(name) || hasKey(item, depth + 1);
  });
}

/** Shape only. The API decodes the transaction, and checks that the account is the signer inside. */
function parseNearInput(record: Record<string, unknown>): NearCheckInput {
  if (hasNearKey(record)) throw new Error(NO_KEYS);
  rejectUnknown(record, NEAR_FIELDS);
  const { signerId } = record;
  if (signerId !== undefined && (typeof signerId !== "string" || signerId.length < 2 || signerId.length > 64 || !NEAR_ACCOUNT.test(signerId))) {
    throw new Error("signerId must be a NEAR account ID, like alice.near.");
  }
  const transaction = typeof record.transaction === "string" ? record.transaction.trim() : "";
  if (transaction.length === 0 || transaction.length > 64_000) throw new Error("transaction must be a string of at most 64000 characters.");
  if (/^[[{]/.test(transaction)) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(transaction);
    } catch {
      throw new Error(NEAR_TRANSACTION);
    }
    // A key or seed must not leave this machine.
    if (hasNearKey(parsed)) throw new Error(NO_KEYS);
  } else if (!/^(?:[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9_-]+={0,2})$/.test(transaction)) {
    throw new Error(NEAR_TRANSACTION);
  }
  return { chain: "near", transaction, ...(signerId === undefined ? {} : { signerId: signerId as string }), ...knownAddresses(record) };
}

const NEAR_TRANSACTION = "transaction must be a NEAR transaction in base64, or JSON.";
const NEAR_ACCOUNT = /^[a-z0-9]+(?:[._-][a-z0-9]+)*$/;

/** A key or seed under any name, at any depth. The arguments of a call may have fields with any name. */
function hasNearKey(value: unknown, depth = 0, inArgs = false): boolean {
  if (typeof value === "string") return hasNearPrivateKey(value) || isNearSeedPhrase(value.trim().split(/\s+/, 25));
  if (!value || typeof value !== "object" || depth > 12) return false;
  if (Array.isArray(value) && isNearSeedPhrase(value)) return true;
  return Object.entries(value).some(([key, item]) => {
    const name = key.toLowerCase().replaceAll("-", "_");
    return (!inArgs && (SECRET_FIELDS.has(name) || TON_KEY_FIELDS.has(name))) || hasNearKey(item, depth + 1, inArgs || key === "args");
  });
}

/** Shape only. The API decodes the transaction, and checks who acts in it. */
function parseStellarInput(record: Record<string, unknown>): StellarCheckInput {
  if (hasStellarKey(record)) throw new Error(NO_KEYS);
  rejectUnknown(record, STELLAR_FIELDS);
  const { signer } = record;
  if (signer !== undefined && (typeof signer !== "string" || !/^(?:[GC][A-Z2-7]{55}|M[A-Z2-7]{68})$/.test(signer))) {
    throw new Error("signer must be a Stellar address (G..., or C... for a contract wallet).");
  }
  const transaction = typeof record.transaction === "string" ? record.transaction.trim() : "";
  if (transaction.length === 0 || transaction.length > 64_000) throw new Error("transaction must be a string of at most 64000 characters.");
  if (transaction.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(transaction);
    } catch {
      throw new Error(STELLAR_TRANSACTION);
    }
    // A key or seed must not leave this machine.
    if (hasStellarKey(parsed)) throw new Error(NO_KEYS);
  } else if (/^web\+stellar:tx\?/i.test(transaction)) {
    for (const value of new URLSearchParams(transaction.slice(transaction.indexOf("?") + 1)).values()) if (hasStellarSecret(value)) throw new Error(NO_KEYS);
  } else if (!/^(?:[A-Za-z0-9+/]+={0,2}|[A-Za-z0-9_-]+={0,2})$/.test(transaction)) {
    throw new Error(STELLAR_TRANSACTION);
  }
  return { chain: "stellar", transaction, ...(signer === undefined ? {} : { signer: signer as string }), ...knownAddresses(record) };
}

const STELLAR_TRANSACTION = "transaction must be a Stellar transaction in base64 XDR, a web+stellar:tx link, or JSON with an xdr.";

/** A key or seed under any name, at any depth. */
function hasStellarKey(value: unknown, depth = 0): boolean {
  if (typeof value === "string") return hasStellarSecret(value);
  if (!value || typeof value !== "object" || depth > 12) return false;
  if (Array.isArray(value) && isNearSeedPhrase(value)) return true;
  return Object.entries(value).some(([key, item]) => {
    const name = key.toLowerCase().replaceAll("-", "_");
    return SECRET_FIELDS.has(name) || TON_KEY_FIELDS.has(name) || STELLAR_KEY_FIELDS.has(name) || hasStellarKey(item, depth + 1);
  });
}

const STELLAR_KEY_FIELDS = new Set(["secretseed", "secret_seed"]);

export function parseCheckInput(input: unknown): CheckInput | SolanaCheckInput | StarknetCheckInput | SuiCheckInput | TronCheckInput | TonCheckInput | NearCheckInput | StellarCheckInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Body must be a JSON object.");
  const record = input as Record<string, unknown>;
  if (record.chain === "starknet") return parseStarknetInput(record);
  if (record.chain === "sui") return parseSuiInput(record);
  if (record.chain === "tron") return parseTronInput(record);
  if (record.chain === "ton") return parseTonInput(record);
  if (record.chain === "near") return parseNearInput(record);
  if (record.chain === "stellar") return parseStellarInput(record);
  if (Object.prototype.hasOwnProperty.call(record, "chain")) return parseSolanaInput(record);
  for (const key of Object.keys(record)) {
    const normalized = key.toLowerCase().replaceAll("-", "_");
    if (SECRET_FIELDS.has(normalized)) throw new Error("Custos does not accept a key or a seed, and it never signs.");
    if (!CHECK_FIELDS.has(key)) throw new Error(`Unknown field ${key}.`);
  }
  return {
    chainId: chainField(record.chainId),
    from: addressField(record.from, "from"),
    to: addressField(record.to, "to"),
    data: dataField(record.data),
    value: valueField(record.value),
    ...authorizationList(record.authorizationList),
    ...knownAddresses(record),
  };
}

/** Entries that are not text are dropped here. The API ignores, and counts, text that is not an address. */
function knownAddresses(record: Record<string, unknown>): KnownAddresses {
  const out: KnownAddresses = {};
  for (const field of KNOWN_FIELDS) {
    const value = record[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) throw new Error(`${field} must be an array of addresses.`);
    out[field] = value.filter((entry): entry is string => typeof entry === "string" && entry.length <= 64).slice(0, MAX_KNOWN);
  }
  return out;
}

function authorizationList(value: unknown): { authorizationList?: Authorization[] } {
  if (value === undefined || value === null) return {};
  if (!Array.isArray(value) || value.length > MAX_AUTHORIZATIONS) throw new Error(`authorizationList must be an array of at most ${MAX_AUTHORIZATIONS} entries.`);
  return {
    authorizationList: value.map((item: unknown) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("authorizationList must hold objects.");
      return authorizationEntry(item as Record<string, unknown>, AUTHORIZATION_SIGNATURE);
    }),
  };
}

/** Shape only. The API checks the values, and that address and contractAddress agree. The name of an unknown field is not repeated. */
function authorizationEntry(record: Record<string, unknown>, dropped: ReadonlySet<string>): Authorization {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(record)) {
    if (dropped.has(key) || value === undefined || value === null) continue;
    if (!(AUTHORIZATION_FIELDS as readonly string[]).includes(key)) throw new Error("An EIP-7702 authorization has an unknown field.");
    if (typeof value !== "string" && typeof value !== "number") throw new Error("An EIP-7702 authorization holds only text and numbers.");
    out[key] = value;
  }
  if (out.address === undefined && out.contractAddress === undefined) throw new Error("An EIP-7702 authorization needs an address.");
  return out;
}

/** Shape only. The API validates the typed data itself. */
function parseSignatureInput(input: unknown): SignatureCheckInput {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Body must be a JSON object.");
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (/^(?:signatures?|sig)$/i.test(key)) throw new Error("Custos does not accept a signature. Send only the request that is waiting to be signed.");
  }
  rejectUnknown(record, SIGNATURE_FIELDS);
  const { method, typedData, message, authorization } = record;
  if (!(SIGN_METHODS as readonly unknown[]).includes(method)) throw new Error(`method must be ${SIGN_METHODS.join(", ")}.`);
  const body: SignatureCheckInput = { chainId: chainField(record.chainId), method: method as SignatureCheckInput["method"], ...knownAddresses(record) };
  if (record.from !== undefined) body.from = addressField(record.from, "from");
  if (method === "wallet_signAuthorization" || method === "eth_signAuthorization") {
    if (typedData !== undefined || message !== undefined) throw new Error(`${method} takes authorization, not typedData or message.`);
    if (typeof authorization === "string") return { ...body, authorization };
    if (!authorization || typeof authorization !== "object" || Array.isArray(authorization)) throw new Error("authorization must be an EIP-7702 authorization { address, chainId, nonce } or its 0x05 payload.");
    if (Object.keys(authorization).some((key) => AUTHORIZATION_SIGNATURE.has(key))) throw new Error("Custos does not accept a signature. Send only the request that is waiting to be signed.");
    return { ...body, authorization: authorizationEntry(authorization as Record<string, unknown>, new Set()) };
  }
  if (authorization !== undefined) throw new Error(`${String(method)} does not take authorization.`);
  if (method === "personal_sign" || method === "eth_sign") {
    if (typedData !== undefined) throw new Error(`${method} takes message, not typedData.`);
    if (typeof message !== "string" || message === "" || message.length > MAX_MESSAGE) throw new Error(`message must be a string of 1 to ${MAX_MESSAGE} characters.`);
    return { ...body, message };
  }
  if (message !== undefined) throw new Error(`${String(method)} takes typedData, not message.`);
  if (typeof typedData !== "string" && (typeof typedData !== "object" || typedData === null)) throw new Error("typedData must be an EIP-712 object or a JSON string.");
  return { ...body, typedData };
}

function parseCheckResult(value: unknown): CheckResult {
  if (!value || typeof value !== "object") throw new Error("The check response was not in the expected shape.");
  const body = value as Record<string, unknown>;
  if (typeof body.verdict !== "string" || typeof body.complete !== "boolean" || typeof body.explanation !== "string") {
    throw new Error("The check response was not in the expected shape.");
  }
  if (!Array.isArray(body.reasons) || !body.providers || typeof body.providers !== "object") {
    throw new Error("The check response was not in the expected shape.");
  }
  const providers = body.providers as Record<string, unknown>;
  for (const key of ["goplus", "honeypot", "scamSniffer", "registry"] as const) {
    if (typeof providers[key] !== "string") throw new Error("The check response was not in the expected shape.");
  }
  const reasons: Reason[] = [];
  for (const item of body.reasons) {
    if (!item || typeof item !== "object") continue;
    const reason = item as Record<string, unknown>;
    if (typeof reason.code !== "string" || typeof reason.message !== "string") continue;
    reasons.push({
      code: reason.code,
      severity: typeof reason.severity === "string" ? reason.severity : "info",
      message: reason.message,
      ...plainText("explanation", reason.explanation),
    });
  }
  return {
    verdict: body.verdict,
    complete: body.complete,
    reasons,
    providers: {
      goplus: providers.goplus as string,
      honeypot: providers.honeypot as string,
      scamSniffer: providers.scamSniffer as string,
      registry: providers.registry as string,
    },
    explanation: body.explanation,
    ...plainText("summary", body.summary),
    ...lookalikes(body.lookalikes),
    ...checkBilling(body.billing),
  };
}

/** Additive detail. The finding itself is in reasons, so an entry in another shape is left out. */
function lookalikes(value: unknown): { lookalikes?: Lookalike[] } {
  if (!Array.isArray(value)) return {};
  const list = value.flatMap((item: unknown): Lookalike[] => {
    const { address, lookalikeOf, role, matchingStart, matchingEnd } = (item ?? {}) as Record<string, unknown>;
    return typeof address === "string" && typeof lookalikeOf === "string" && typeof role === "string" && typeof matchingStart === "number" && typeof matchingEnd === "number"
      ? [{ address, lookalikeOf, role, matchingStart, matchingEnd }]
      : [];
  });
  return list.length > 0 ? { lookalikes: list } : {};
}

function parseReportResult(value: unknown): ReportResult {
  if (!value || typeof value !== "object") throw new Error("The registry response was not in the expected shape.");
  const body = value as Record<string, unknown>;
  const reasons = body.reasons;
  if (typeof body.address !== "string" || typeof body.configured !== "boolean" || typeof body.reportCount !== "string") {
    throw new Error("The registry response was not in the expected shape.");
  }
  if (!reasons || typeof reasons !== "object") throw new Error("The registry response was not in the expected shape.");
  const counts = reasons as Record<string, unknown>;
  for (const key of ["drainer", "honeypot", "phishing", "mintOrRug", "other"] as const) {
    if (typeof counts[key] !== "string") throw new Error("The registry response was not in the expected shape.");
  }
  return {
    address: body.address,
    chainId: chainField(body.chainId),
    configured: body.configured,
    reportCount: body.reportCount,
    reasons: {
      drainer: counts.drainer as string,
      honeypot: counts.honeypot as string,
      phishing: counts.phishing as string,
      mintOrRug: counts.mintOrRug as string,
      other: counts.other as string,
    },
    ...(typeof body.message === "string" ? { message: body.message } : {}),
  };
}

function parseStatusResult(value: unknown, target: string): StatusResult {
  const body = (value && typeof value === "object" ? value : {}) as Record<string, unknown>;
  const { address, chainId, hasAgentId, handle, isProtected, checkCount, degraded, nextStep } = body;
  if (
    typeof address !== "string" || address.toLowerCase() !== target || chainId !== 56 || typeof degraded !== "boolean" ||
    typeof nextStep !== "string" || nextStep.length > NEXT_STEP_MAX ||
    !(hasAgentId === null || typeof hasAgentId === "boolean") ||
    !(handle === null || (typeof handle === "string" && HANDLE.test(handle))) ||
    !(isProtected === null || typeof isProtected === "boolean") ||
    !(checkCount === null || (typeof checkCount === "number" && Number.isSafeInteger(checkCount) && checkCount >= 0))
  ) {
    throw new Error("The status response was not in the expected shape.");
  }
  return { address: target, chainId, hasAgentId, handle, isProtected, checkCount, degraded, nextStep };
}

function chainField(value: unknown): ChainId {
  if (typeof value === "number" && (CHAIN_IDS as readonly number[]).includes(value)) return value as ChainId;
  throw new Error("chainId must be 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338.");
}

function addressField(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) {
    throw new Error(`${name} must be a 20-byte hex address.`);
  }
  const address = value.toLowerCase();
  if (/^0x0{40}$/.test(address)) throw new Error(`${name} is the zero address.`);
  return address;
}

function dataField(value: unknown): string {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(value)) {
    throw new Error("data must be even-length hex.");
  }
  return value.toLowerCase();
}

function valueField(value: unknown): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error("value is out of range.");
    return String(value);
  }
  if (typeof value === "string" && (/^\d+$/.test(value) || /^0x[0-9a-fA-F]+$/.test(value))) return value;
  throw new Error("value must be a decimal or hex amount.");
}

async function readJson(response: Response, fallback: string): Promise<unknown> {
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new Error(fallback);
  }
  if (!response.ok) {
    const message = payload && typeof payload === "object" && "error" in payload
      ? String((payload as { error: unknown }).error)
      : fallback;
    throw new Error(message);
  }
  return payload;
}
