/**
 * Custos core shared by custosprotocol-elizaos-plugin, custosprotocol-goat-plugin and custosprotocol-agentkit.
 * The three copies must stay identical (plugins/agent-core.sync.test.mjs checks it).
 *
 * Zero dependencies. It only calls the Custos API (POST /check, POST /check-signature, GET /token/:chainId/:address).
 * It never signs, never sends, never reads a key, and refuses any input that looks like a key, seed, or mnemonic.
 *
 *   verdict "danger" (even with complete false)          -> "block"      the action is not started
 *   verdict "warn", complete false, or any other verdict -> "warn"       needs the user's explicit yes
 *   verdict "safe" and complete true                     -> "allow"      the wallet still confirms as usual
 *   error, timeout, rate limit, malformed answer,
 *   input refused, or a chain Custos does not cover      -> "unchecked"  never safe; needs the user's explicit yes
 *
 * Using Custos means accepting the Terms of Use: https://custosprotocol.com/terms
 */

export const PRODUCTION_API_URL = "https://api.custosprotocol.com";
export const TERMS_URL = "https://custosprotocol.com/terms";
export const DEFAULT_TIMEOUT_MS = 20_000;
/** BNB Smart Chain, BSC testnet, Base. */
export const SUPPORTED_CHAINS = [56, 97, 8453] as const;
export type ChainId = (typeof SUPPORTED_CHAINS)[number];

export type Verdict = "safe" | "warn" | "danger";
export type GuardStatus = "allow" | "warn" | "block" | "unchecked";
export type UncheckedReason =
  | "unsupported_chain"
  | "invalid_input"
  | "secret_refused"
  | "network_error"
  | "timeout"
  | "rate_limited"
  | "api_error"
  | "malformed_response";

export interface Reason {
  code: string;
  severity: string;
  message: string;
  /** One plain-English sentence from the API. Absent on older API responses. */
  explanation?: string;
}

/** The transaction Custos checks. Exactly what POST /check takes. */
export interface CheckInput {
  chainId: ChainId;
  from: string;
  to: string;
  data: string;
  value: string;
}

/** Looser input: chainId may be a number, decimal string, or 0x hex; value may be a bigint or number. */
export interface TransactionLike {
  chainId: number | string | bigint;
  from: string;
  to: string;
  data?: string;
  value?: string | number | bigint;
}

export const TYPED_DATA_METHODS = ["eth_signTypedData_v4", "eth_signTypedData_v3", "eth_signTypedData"] as const;
export const MESSAGE_METHODS = ["personal_sign", "eth_sign"] as const;
export const SIGN_METHODS = [...TYPED_DATA_METHODS, ...MESSAGE_METHODS] as const;
export type SignMethod = (typeof SIGN_METHODS)[number];

/** An EIP-712 request, as viem and ethers take it. Amounts may be bigint, and bytes may be Uint8Array. */
export interface TypedDataLike {
  types: Record<string, unknown>;
  domain?: Record<string, unknown>;
  primaryType: string;
  message: Record<string, unknown>;
}

/** A signature request that is waiting to be signed. Give typedData or message, not both. Never a signature. */
export interface SignatureLike {
  chainId: number | string | bigint;
  /** The wallet that would sign. */
  from?: string;
  /** Default: eth_signTypedData_v4 for typedData, personal_sign for message. */
  method?: SignMethod;
  /** The EIP-712 object, or the same as a JSON string. */
  typedData?: TypedDataLike | string;
  /** Plain text, 0x hex, or raw bytes. */
  message?: string | Uint8Array;
}

/** Exactly what POST /check-signature takes. */
export interface SignatureInput {
  chainId: ChainId;
  from?: string;
  method: SignMethod;
  typedData?: unknown;
  message?: string;
}

/** What a signature request would authorize, as the API decoded it. Names and text come from the app that asked. */
export interface SignatureDetails {
  kind?: string;
  /** False when Custos could not decode the request. */
  recognized?: boolean;
  permissions?: { token?: string; spender?: string; amount?: string | null; amountText?: string | null; unlimited?: boolean }[];
  deadline?: { unix?: string; iso?: string | null; expired?: boolean; never?: boolean } | null;
  [field: string]: unknown;
}

export interface CheckOutcome {
  /** "signature" for a message or typed data, "transaction" for everything else. */
  kind: "transaction" | "signature";
  status: GuardStatus;
  /** The API verdict as sent. Absent when unchecked. */
  verdict?: string;
  complete?: boolean;
  /** One plain-English line for the whole result, from the API. */
  summary?: string;
  reasons: Reason[];
  /** Only when status is "unchecked". */
  uncheckedReason?: UncheckedReason;
  /** A short, safe error description when unchecked. Never contains user input. */
  error?: string;
  /** The normalized transaction, when the input was valid. Not set for a signature request. */
  request?: CheckInput;
  /** Only for a checked signature request. */
  signature?: SignatureDetails;
  terms: string;
}

export interface TokenOutcome {
  kind: "token";
  status: GuardStatus;
  verdict?: string;
  /** 0 to 100, higher is riskier. */
  score?: number;
  summary?: string;
  reasons: Reason[];
  uncheckedReason?: UncheckedReason;
  error?: string;
  chainId?: number;
  address?: string;
  terms: string;
}

export type Outcome = CheckOutcome | TokenOutcome;

export interface CustosClientOptions {
  /** API base. Default: env CUSTOS_API_URL, then https://api.custosprotocol.com. Must be https, or http on this machine. */
  apiUrl?: string;
  /** Request timeout in milliseconds. Default 20000. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  env?: Record<string, string | undefined>;
}

export interface ClientIdentity {
  /** npm package name, sent as X-Custos-Client. */
  name: string;
  version: string;
}

const SECRET_KEY = /(private[-_ ]?key|^key$|^pk$|seed|mnemonic|secret|passphrase|password|pairing|keystore)/i;
/**
 * The name patterns of the API (api/src/signature/parse.ts), so that what the API would refuse never leaves the machine.
 * They must stay the same as the API's (plugins/agent-core.sync.test.mjs checks it). KEY_NAME, SECRET_NAME, and ABOUT run
 * on a name in lowercase with everything but letters and digits removed.
 */
const KEY_NAME = /priv(?:ate)?key|mnemonic|phrase|passw(?:or)?d|keystore|(?:seed|secret|backup|recovery|wallet)(?:key|words?)|[xyzt]prv/;
const SECRET_NAME = /(?:seed|secret)(?:s|hex|bytes|value)?$|signature|signed(?:message|transaction|tx)|(?<!multi)sig(?:s|r|v|hex|bytes|data)?$/;
/** Facts about a signature or secret that contracts really hash: signatureType, sigDeadline, secretHash. */
const ABOUT = /(?:hash(?:es)?|type|deadline|expiry|expires?|expiration|time|timestamp|at|until|before|after|nonce|count|length|threshold|version|validator|verifier|scheme|kind|id|index|required|algorithm|standard)$/;
const SHORT_KEY_NAME = /(?:^|[^a-zA-Z])[pPsS][kK][^a-zA-Z]*$|[a-z][PS][kK][^a-zA-Z]*$/;
const ALLOWED_KEYS = new Set(["chainId", "from", "to", "data", "value"]);
const SIGNATURE_KEYS = new Set(["chainId", "from", "method", "typedData", "message"]);
/** The API's limit for a message, in characters. */
const MAX_MESSAGE = 32_768;
const ZERO = "0x" + "0".repeat(40);
const MAX_UINT256 = (1n << 256n) - 1n;
const MAX_DEPTH = 16;
export const SECRET_MESSAGE =
  "Custos never accepts a private key, seed phrase, mnemonic, or pairing code, and it never signs. The input was refused and nothing was sent.";

export class CustosInputError extends Error {
  constructor(
    message: string,
    readonly reason: "invalid_input" | "secret_refused" = "invalid_input",
  ) {
    super(message);
    this.name = "CustosInputError";
  }
}

function envValue(env: Record<string, string | undefined> | undefined, key: string): string | undefined {
  if (env) return env[key];
  const proc = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process;
  return proc?.env?.[key];
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** Throws CustosInputError for a base that is not https (or http on this machine): anyone in between could answer "safe". */
export function apiBase(options: CustosClientOptions = {}): string {
  const configured = (options.apiUrl ?? envValue(options.env, "CUSTOS_API_URL"))?.trim() || PRODUCTION_API_URL;
  let url: URL | undefined;
  try {
    url = new URL(configured);
  } catch {
    // Not a URL.
  }
  if (url?.protocol !== "https:" && !(url?.protocol === "http:" && LOCAL_HOSTS.has(url.hostname))) {
    throw new CustosInputError("The Custos API address (CUSTOS_API_URL or apiUrl) must be https. Nothing was checked.");
  }
  return configured.replace(/\/+$/, "");
}

export function isSupportedChain(chainId: number): chainId is ChainId {
  return (SUPPORTED_CHAINS as readonly number[]).includes(chainId);
}

/** True when a string looks like a BIP-39 style phrase: 12 to 24 lowercase words. */
function looksLikeMnemonic(text: string): boolean {
  const words = text.trim().split(/\s+/);
  return words.length >= 12 && words.length <= 24 && words.every((w) => /^[a-z]{3,8}$/.test(w));
}

const flatName = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

/** True for a field name that says it holds a key or a seed phrase: privKey, recoveryKey, backupPhrase, xprv. */
export function isKeyName(name: string): boolean {
  return SECRET_KEY.test(name) || KEY_NAME.test(flatName(name)) || SHORT_KEY_NAME.test(name);
}

/** True for a field name that says it holds a signature: signature, ownerSig, signatureHex. Not for sigDeadline or signatureType. */
export function isSignatureName(name: string): boolean {
  const flat = flatName(name);
  return SECRET_NAME.test(flat) && !ABOUT.test(flat);
}

/** A struct definition in `types`. Its key is a type name, such as PostWithSig, and it holds no values. */
function isFieldList(value: unknown): boolean {
  return (
    Array.isArray(value) && value.length > 0 &&
    value.every((item) => !!item && typeof item === "object" && typeof item.name === "string" && typeof item.type === "string" && !("value" in item))
  );
}

/** True when the value, at any depth, has a secret-looking key, or a string that looks like a seed phrase. */
export function containsSecret(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH) return true;
  if (typeof value === "string") return looksLikeMnemonic(value);
  if (Array.isArray(value)) return value.some((v) => containsSecret(v, depth + 1));
  if (value && typeof value === "object") {
    return Object.entries(value).some(([k, v]) => SECRET_KEY.test(k) || (isKeyName(k) && !isFieldList(v)) || containsSecret(v, depth + 1));
  }
  return false;
}

export function parseChainId(raw: unknown): number {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0) return raw;
  if (typeof raw === "bigint" && raw > 0n && raw <= BigInt(Number.MAX_SAFE_INTEGER)) return Number(raw);
  if (typeof raw === "string") {
    const text = raw.trim().toLowerCase().replace(/^eip155:/, "");
    if (/^\d{1,15}$/.test(text) && Number(text) > 0) return Number(text);
    if (/^0x[0-9a-f]{1,12}$/.test(text) && Number.parseInt(text.slice(2), 16) > 0) return Number.parseInt(text.slice(2), 16);
  }
  throw new CustosInputError("chainId must be a positive integer such as 56, 97, or 8453.");
}

function addressField(raw: unknown, name: string): string {
  if (typeof raw !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new CustosInputError(`${name} must be a 20-byte 0x address.`);
  const address = raw.toLowerCase();
  if (address === ZERO) throw new CustosInputError(`${name} is the zero address.`);
  return address;
}

function dataField(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "0x";
  if (typeof raw !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(raw)) throw new CustosInputError("data must be even-length 0x hex.");
  // Exactly 32 bytes with no function selector is the size of a private key, not calldata.
  if (raw.length === 66) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
  return raw.toLowerCase();
}

function valueField(raw: unknown): string {
  if (raw === undefined || raw === null || raw === "") return "0";
  let n: bigint;
  if (typeof raw === "bigint") n = raw;
  else if (typeof raw === "number" && Number.isSafeInteger(raw)) n = BigInt(raw);
  else if (typeof raw === "string" && /^\d{1,78}$/.test(raw)) n = BigInt(raw);
  else if (typeof raw === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(raw)) {
    // A full 32-byte hex word as a value is the size of a private key.
    if (raw.length === 66) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
    n = BigInt(raw);
  } else throw new CustosInputError("value must be a non-negative integer amount in wei (decimal or 0x hex).");
  if (n < 0n || n > MAX_UINT256) throw new CustosInputError("value is out of range.");
  return n.toString();
}

/** True for a transaction with an EIP-7702 authorization list, or one of type eip7702 (4) whatever its list holds. */
export function carriesAuthorization(tx: unknown): boolean {
  if (!tx || typeof tx !== "object") return false;
  const { authorizationList: list, type } = tx as { authorizationList?: unknown; type?: unknown };
  if (type === "eip7702" || type === "0x4" || type === 4) return true;
  return list !== undefined && list !== null && !(Array.isArray(list) && list.length === 0);
}

/**
 * Validate a transaction before anything is sent. Throws CustosInputError for bad or secret-looking input.
 * Returns { unsupported: chainId } for a chain Custos does not cover, without any request.
 */
export function normalizeTransaction(input: unknown): CheckInput | { unsupported: number } {
  if (containsSecret(input)) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CustosInputError("The transaction must be an object with chainId, from, to, data, and value.");
  const record = input as Record<string, unknown>;
  if (carriesAuthorization(record)) {
    throw new CustosInputError("This transaction carries an EIP-7702 authorization, which hands control of the account to contract code. Custos did not check that code.");
  }
  for (const [key, v] of Object.entries(record)) {
    // Unknown keys are ignored only when empty; never echo them, they could hold a secret.
    if (!ALLOWED_KEYS.has(key) && v !== undefined) throw new CustosInputError("Unknown transaction field. Allowed: chainId, from, to, data, value.");
  }
  const chainId = parseChainId(record.chainId);
  if (!isSupportedChain(chainId)) return { unsupported: chainId };
  return {
    chainId,
    from: addressField(record.from, "from"),
    to: addressField(record.to, "to"),
    data: dataField(record.data),
    value: valueField(record.value),
  };
}

/** True when a signature is in the input. Custos checks a request before it is signed and never takes the result. */
function containsSignature(value: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || !value || typeof value !== "object" || value instanceof Uint8Array) return false;
  if (Array.isArray(value)) return value.some((v) => containsSignature(v, depth + 1));
  return Object.entries(value).some(([k, v]) => (isSignatureName(k) && v !== undefined && !isFieldList(v)) || containsSignature(v, depth + 1));
}

const toHex = (bytes: Uint8Array): string => `0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;

/** Typed data as plain JSON: bigint to a decimal string, bytes to hex. Throws for a value whose signed form is not certain. */
function toJson(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) throw new CustosInputError("The typed data is nested too deeply.");
  if (value === null || typeof value === "string" || typeof value === "boolean" || value === undefined) return value;
  if (typeof value === "bigint") return value.toString();
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (value instanceof Uint8Array) return toHex(value);
  if (Array.isArray(value)) return value.map((item) => toJson(item, depth + 1));
  if (typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toJson(v, depth + 1)]));
  throw new CustosInputError("The typed data holds a value that is not a string, whole number, boolean, bytes, list, or object.");
}

/** The four signed fields of a wallet's typed-data argument. Anything else (such as viem's `account`) is not signed and not sent. */
export function typedDataFields(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const { types, domain, primaryType, message } = data as Record<string, unknown>;
  return { types, domain: domain ?? {}, primaryType, message };
}

/**
 * Validate a signature request before anything is sent. Throws CustosInputError for bad or secret-looking input.
 * Returns { unsupported: chainId } for a chain Custos does not cover, without any request.
 */
export function normalizeSignature(input: unknown): SignatureInput | { unsupported: number } {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new CustosInputError("The signature request must be an object with chainId, from, method, and typedData or message.");
  const record = { ...(input as Record<string, unknown>) };
  if (typeof record.typedData === "string") {
    try {
      record.typedData = JSON.parse(record.typedData);
    } catch {
      throw new CustosInputError("typedData is not valid JSON.", containsSecret(record) ? "secret_refused" : "invalid_input");
    }
  }
  if (record.message instanceof Uint8Array) record.message = toHex(record.message);
  if (containsSecret(record)) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
  // The old list format names its fields in a value: { type, name, value }.
  const names = Array.isArray(record.typedData) ? record.typedData.map((field: { name?: unknown } | null) => String(field?.name ?? "")) : [];
  if (names.some(isKeyName)) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
  if (containsSignature(record) || names.some(isSignatureName)) throw new CustosInputError("Custos does not accept a signature. Send only the request that is waiting to be signed.");
  for (const [key, v] of Object.entries(record)) {
    if (!SIGNATURE_KEYS.has(key) && v !== undefined) throw new CustosInputError("Unknown signature request field. Allowed: chainId, from, method, typedData, message.");
  }
  const chainId = parseChainId(record.chainId);
  if (!isSupportedChain(chainId)) return { unsupported: chainId };
  const { typedData, message } = record;
  if ((typedData === undefined) === (message === undefined)) throw new CustosInputError("Send typedData or message, and not both.");
  const method = (record.method ?? (typedData === undefined ? "personal_sign" : "eth_signTypedData_v4")) as SignMethod;
  const allowed: readonly string[] = typedData === undefined ? MESSAGE_METHODS : TYPED_DATA_METHODS;
  if (!allowed.includes(method)) throw new CustosInputError(`method must be ${allowed.join(", ")} for ${typedData === undefined ? "a message" : "typed data"}.`);
  const base = { chainId, ...(record.from === undefined ? {} : { from: addressField(record.from, "from") }), method };
  if (typedData !== undefined) {
    if (!typedData || typeof typedData !== "object") throw new CustosInputError("typedData must be an object with types, domain, primaryType, and message.");
    return { ...base, typedData: toJson(typedData) };
  }
  if (typeof message !== "string" || message.trim() === "" || message === "0x") throw new CustosInputError("message must be text, 0x hex, or bytes, and not empty.");
  if (message.length > MAX_MESSAGE) throw new CustosInputError("The message is too long to check.");
  // Exactly 32 bytes of hex is the size of a private key. It could be a hash, but it is not sent anywhere to find out.
  if (/^(?:0x)?[0-9a-fA-F]{64}$/.test(message.trim())) throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
  return { ...base, message };
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function parseReasons(raw: unknown): Reason[] {
  if (!Array.isArray(raw)) return [];
  const reasons: Reason[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const r = item as Record<string, unknown>;
    if (typeof r.code !== "string" || typeof r.message !== "string") continue;
    const reason: Reason = { code: r.code, severity: typeof r.severity === "string" ? r.severity : "info", message: r.message };
    const explanation = text(r.explanation);
    if (explanation) reason.explanation = explanation;
    reasons.push(reason);
  }
  return reasons;
}

/** Danger blocks first, even when the rest of the body is not in the expected shape. */
export function statusForCheck(body: unknown): GuardStatus | "malformed" {
  const b = body as Record<string, unknown> | null;
  if (b && typeof b === "object" && b.verdict === "danger") return "block";
  if (!b || typeof b !== "object" || typeof b.verdict !== "string" || typeof b.complete !== "boolean" || !Array.isArray(b.reasons)) return "malformed";
  if (b.verdict === "safe" && b.complete === true) return "allow";
  return "warn";
}

/** GET /token has no `complete`; the API already turns a partial safe scan into warn. */
export function statusForToken(body: unknown): GuardStatus | "malformed" {
  const b = body as Record<string, unknown> | null;
  if (b && typeof b === "object" && b.verdict === "danger") return "block";
  if (!b || typeof b !== "object" || typeof b.verdict !== "string" || !Array.isArray(b.reasons)) return "malformed";
  return b.verdict === "safe" ? "allow" : "warn";
}

/** Collapses control characters (including newlines) so an API error string stays one plain line. */
function oneLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, " ").replace(/\s+/g, " ").trim();
}

type Fetched = { body: unknown } | { failure: UncheckedReason; error: string };

export class CustosClient {
  readonly timeoutMs: number;
  private readonly options: CustosClientOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly headers: Record<string, string>;

  constructor(identity: ClientIdentity, options: CustosClientOptions = {}) {
    this.options = options;
    this.timeoutMs = options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    const f = options.fetch ?? (globalThis as { fetch?: typeof fetch }).fetch;
    if (!f) throw new Error("No fetch implementation. Use Node 18 or newer, or pass options.fetch.");
    this.fetchImpl = f;
    // A fixed product name and version: no address or user text.
    this.headers = { accept: "application/json", "user-agent": `${identity.name}/${identity.version}`, "X-Custos-Client": identity.name };
  }

  /** Read on every request, so a CUSTOS_API_URL set after start-up (for example by dotenv) is used. */
  get baseUrl(): string {
    return apiBase(this.options);
  }

  private async request(path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<Fetched> {
    let base: string;
    try {
      base = this.baseUrl;
    } catch (err) {
      return { failure: "invalid_input", error: err instanceof CustosInputError ? err.message : "The Custos API address could not be read." };
    }
    let response: Response;
    try {
      response = await this.fetchImpl(`${base}${path}`, {
        method: init.method,
        headers: init.body === undefined ? this.headers : { ...this.headers, "content-type": "application/json" },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      const name = err instanceof Error ? err.name : "";
      if (name === "TimeoutError" || name === "AbortError") return { failure: "timeout", error: "Custos did not answer in time." };
      return { failure: "network_error", error: "Custos could not be reached." };
    }
    if (response.status === 429) return { failure: "rate_limited", error: "Custos rate limited this request." };
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      return response.ok
        ? { failure: "malformed_response", error: "Custos answered without valid JSON." }
        : { failure: "api_error", error: `Custos answered HTTP ${response.status}.` };
    }
    if (!response.ok) {
      const message = body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? oneLine((body as { error: string }).error).slice(0, 200) : "";
      return { failure: "api_error", error: `Custos answered HTTP ${response.status}.${message ? ` ${message}` : ""}` };
    }
    return { body };
  }

  /** POST /check. Never throws: bad input, failures, and uncovered chains come back as status "unchecked". */
  async check(input: unknown): Promise<CheckOutcome> {
    const base = { kind: "transaction" as const, reasons: [] as Reason[], terms: TERMS_URL };
    let tx: CheckInput | { unsupported: number };
    try {
      tx = normalizeTransaction(input);
    } catch (err) {
      const e = err instanceof CustosInputError ? err : new CustosInputError("The transaction could not be read.");
      return { ...base, status: "unchecked", uncheckedReason: e.reason, error: e.message };
    }
    if ("unsupported" in tx) {
      return {
        ...base,
        status: "unchecked",
        uncheckedReason: "unsupported_chain",
        error: `Custos does not cover chain ${tx.unsupported}. It checks BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`,
      };
    }
    return this.submit("/check", tx, { ...base, request: tx });
  }

  /**
   * POST /check-signature, for typed data (Permit, Permit2, x402, orders) and messages. Never throws: bad input, failures,
   * and uncovered chains come back as status "unchecked". The request itself is not echoed in the outcome.
   */
  async checkSignature(input: unknown): Promise<CheckOutcome> {
    const base = { kind: "signature" as const, reasons: [] as Reason[], terms: TERMS_URL };
    let request: SignatureInput | { unsupported: number };
    try {
      request = normalizeSignature(input);
    } catch (err) {
      const e = err instanceof CustosInputError ? err : new CustosInputError("The signature request could not be read.");
      return { ...base, status: "unchecked", uncheckedReason: e.reason, error: e.message };
    }
    if ("unsupported" in request) {
      return {
        ...base,
        status: "unchecked",
        uncheckedReason: "unsupported_chain",
        error: `Custos does not cover chain ${request.unsupported}. It checks signature requests on BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`,
      };
    }
    return this.submit("/check-signature", request, base);
  }

  private async submit(path: string, body: unknown, base: Pick<CheckOutcome, "kind" | "reasons" | "terms" | "request">): Promise<CheckOutcome> {
    const fetched = await this.request(path, { method: "POST", body });
    if ("failure" in fetched) return { ...base, status: "unchecked", uncheckedReason: fetched.failure, error: fetched.error };
    const status = statusForCheck(fetched.body);
    if (status === "malformed") {
      return { ...base, status: "unchecked", uncheckedReason: "malformed_response", error: "The Custos response was not in the expected shape." };
    }
    const answer = fetched.body as Record<string, unknown>;
    const outcome: CheckOutcome = { ...base, status, verdict: String(answer.verdict), reasons: parseReasons(answer.reasons) };
    if (typeof answer.complete === "boolean") outcome.complete = answer.complete;
    const summary = text(answer.summary);
    if (summary) outcome.summary = summary;
    if (base.kind === "signature" && answer.signature && typeof answer.signature === "object" && !Array.isArray(answer.signature)) {
      outcome.signature = answer.signature as SignatureDetails;
    }
    return outcome;
  }

  /** GET /token/:chainId/:address. Read-only. Never throws. */
  async scanToken(chainIdRaw: unknown, addressRaw: unknown): Promise<TokenOutcome> {
    const base = { kind: "token" as const, reasons: [] as Reason[], terms: TERMS_URL };
    let chainId: number;
    let address: string;
    try {
      if (containsSecret(addressRaw) || (typeof addressRaw === "string" && /^0x[0-9a-fA-F]{64}$/.test(addressRaw))) {
        throw new CustosInputError(SECRET_MESSAGE, "secret_refused");
      }
      chainId = parseChainId(chainIdRaw);
      address = addressField(addressRaw, "address");
    } catch (err) {
      const e = err instanceof CustosInputError ? err : new CustosInputError("The token could not be read.");
      return { ...base, status: "unchecked", uncheckedReason: e.reason, error: e.message };
    }
    if (!isSupportedChain(chainId)) {
      return {
        ...base,
        status: "unchecked",
        uncheckedReason: "unsupported_chain",
        chainId,
        address,
        error: `Custos does not cover chain ${chainId}. It scans tokens on BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`,
      };
    }
    const fetched = await this.request(`/token/${chainId}/${address}`, { method: "GET" });
    if ("failure" in fetched) return { ...base, status: "unchecked", uncheckedReason: fetched.failure, error: fetched.error, chainId, address };
    const status = statusForToken(fetched.body);
    if (status === "malformed") {
      return { ...base, status: "unchecked", uncheckedReason: "malformed_response", error: "The Custos response was not in the expected shape.", chainId, address };
    }
    const body = fetched.body as Record<string, unknown>;
    const outcome: TokenOutcome = { ...base, status, verdict: String(body.verdict), reasons: parseReasons(body.reasons), chainId, address };
    if (typeof body.score === "number") outcome.score = body.score;
    const summary = text(body.summary);
    if (summary) outcome.summary = summary;
    return outcome;
  }
}

const LABEL: Record<GuardStatus, string> = { allow: "ALLOW", warn: "WARN", block: "BLOCK", unchecked: "UNCHECKED" };

const ADVICE: Record<GuardStatus, string> = {
  allow: "No risk signals. The wallet's own confirmation still applies: Custos does not sign or send anything.",
  warn: "Show these reasons to the user and wait for their explicit yes before going on. Do not proceed on your own.",
  block: "Do not sign or send this. Tell the user the reasons.",
  unchecked: "This is UNCHECKED, which is not the same as safe. Tell the user and wait for their explicit yes before going on.",
};

/** Plain-English text for an agent or a user: label, summary, every reason with its explanation, and what to do. */
export function formatOutcome(outcome: Outcome): string {
  const signature = outcome.kind === "signature";
  const label = signature && outcome.status === "block" ? "DANGER" : LABEL[outcome.status];
  const lines = [`Custos: ${label}${outcome.verdict ? ` (verdict ${outcome.verdict}${outcome.kind !== "token" && outcome.complete === false ? ", incomplete" : ""})` : ""}`];
  if (outcome.summary) lines.push(outcome.summary);
  if (outcome.error) lines.push(outcome.error);
  if (outcome.kind === "token" && typeof outcome.score === "number") lines.push(`Risk score: ${outcome.score}/100 (higher is riskier).`);
  for (const r of outcome.reasons) lines.push(`- [${r.severity}] ${r.message}${r.explanation ? ` ${r.explanation}` : ""}`);
  lines.push(signature && outcome.status === "block" ? "Do not sign this. Tell the user the reasons." : ADVICE[outcome.status]);
  lines.push(`Custos Terms: ${TERMS_URL}`);
  return lines.join("\n");
}

// ---------------------------------------------------------------- guard

export interface ConfirmationRequest {
  /** "warn" or "unchecked". A "block" is never offered for confirmation. */
  status: "warn" | "unchecked";
  outcome: CheckOutcome;
  /** Text to show the user. */
  message: string;
}

/**
 * Must ask a human and resolve to exactly `true` only on their explicit yes. Never answer it from code or a model.
 * Anything other than `true` (false, "yes", 1, a throw, a timeout) holds the transaction or signature.
 * `request.outcome.kind` says which of the two it is.
 */
export type ConfirmFn = (request: ConfirmationRequest) => Promise<boolean> | boolean;

export interface GuardOptions extends CustosClientOptions {
  /** Optional human confirmation for warn and unchecked. Without it, those are held, never auto-approved. */
  confirm?: ConfirmFn;
  /** Called with every outcome, for logging or UI. Errors in it are ignored. */
  onOutcome?: (outcome: CheckOutcome) => void;
}

export class CustosGuardError extends Error {
  constructor(
    readonly status: "block" | "needs_confirmation",
    readonly outcome: CheckOutcome,
  ) {
    const [what, nothing] = outcome.kind === "signature" ? ["signature request", "Nothing was signed."] : ["transaction", "Nothing was signed or sent."];
    super(
      status === "block"
        ? `Custos returned a danger verdict for this ${what}. ${nothing}\n${formatOutcome(outcome)}`
        : `Custos needs the user's explicit confirmation before this ${what} goes on. ${nothing}\n${formatOutcome(outcome)}`,
    );
    this.name = "CustosGuardError";
  }
}

/**
 * Check a transaction and decide whether the caller may go on to its wallet.
 * Resolves with the outcome on ALLOW, or on WARN/UNCHECKED after the human said yes through `confirm`.
 * Throws CustosGuardError on BLOCK, and on WARN/UNCHECKED without an explicit yes.
 * It never signs or sends; going on still goes through the wallet's own confirmation.
 */
export async function guardTransaction(client: CustosClient, tx: unknown, options: Pick<GuardOptions, "confirm" | "onOutcome"> = {}): Promise<CheckOutcome> {
  return decide(await client.check(tx), options);
}

/** The same decision for a message or typed data that is about to be signed. It never signs; going on still goes through the wallet. */
export async function guardSignature(client: CustosClient, request: unknown, options: Pick<GuardOptions, "confirm" | "onOutcome"> = {}): Promise<CheckOutcome> {
  return decide(await client.checkSignature(request), options);
}

async function decide(outcome: CheckOutcome, options: Pick<GuardOptions, "confirm" | "onOutcome">): Promise<CheckOutcome> {
  try {
    options.onOutcome?.(outcome);
  } catch {
    // Logging must never change the decision.
  }
  if (outcome.status === "allow") return outcome;
  if (outcome.status === "block") throw new CustosGuardError("block", outcome);
  if (!options.confirm) throw new CustosGuardError("needs_confirmation", outcome);
  let answer: unknown;
  try {
    answer = await options.confirm({ status: outcome.status, outcome, message: formatOutcome(outcome) });
  } catch {
    answer = false;
  }
  if (answer !== true) throw new CustosGuardError("needs_confirmation", outcome);
  return outcome;
}
