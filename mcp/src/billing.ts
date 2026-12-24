import { API_HEADERS, apiBase, type RequestOptions } from "./api.js";

/** The only wallet that receives Custos deposits. An API answer that names another one is refused. */
export const PAY_TO = "0x46812349266F3D638871080CdF10e8502DC57d03";
/** Native USDC on Base, 6 decimals. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "base";
const PRICE_MICROS = 5_000;
const MIN_MICROS = 1_000_000;
const API_KEY = /^custos_[0-9a-f]{24}_[0-9a-f]{64}$/;

export interface BalanceReminder {
  message: string;
  prepaidChecks: number;
  lastCheckAt: string | null;
}

/** A deposit that was sent and is not credited yet. While there is one, nobody should sign a new payment. */
export interface OpenDeposit {
  depositId: string;
  amountUsd: string;
  status: string;
  createdAt: string;
  message: string;
}

/** The `billing` field of a metered check. Absent while the API does not meter. */
export interface CheckBilling {
  source: "free" | "prepaid" | "unmetered";
  freeMonthlyRemaining?: number;
  prepaidChecks?: number;
  totalChecksRemaining?: number;
  balanceReminder?: BalanceReminder;
}

export interface BalanceResult {
  accountId: string;
  freeMonthlyRemaining: number;
  freeMonthlyLimit: number;
  freeResetsAt: string;
  prepaidChecks: number;
  prepaidUsd: string;
  totalChecksRemaining: number;
  pricePerCheckUsd: string;
  lastCheckAt: string | null;
  lastReminderAt: string | null;
  openDeposit?: OpenDeposit;
  balanceReminder?: BalanceReminder;
}

export interface DepositResult {
  amountUsd: string;
  checks: number;
  amountAtomic: string;
  minimumUsd: string;
  pricePerCheckUsd: string;
  payTo: string;
  asset: string;
  network: string;
  depositUrl: string;
  balanceUrl: string;
  instructions: string;
  safety: string;
}

/** CUSTOS_API_KEY, or undefined when it is not set. The value is never put in an error: it could be a wallet key pasted by mistake. */
export function apiKey(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const key = env.CUSTOS_API_KEY?.trim();
  if (!key) return undefined;
  if (!API_KEY.test(key)) {
    throw new Error("CUSTOS_API_KEY is not a Custos API key (custos_...). It was not sent. Never put a private key or seed phrase there. Nothing was checked.");
  }
  return key;
}

/** Only the two metered checks and the account calls send the key. */
export function authHeaders(env?: NodeJS.ProcessEnv): Record<string, string> {
  const key = apiKey(env);
  return key ? { authorization: `Bearer ${key}` } : {};
}

function requiredHeaders(env?: NodeJS.ProcessEnv): Record<string, string> {
  const headers = authHeaders(env);
  if (!headers.authorization) throw new Error("Set CUSTOS_API_KEY to use this tool.");
  return headers;
}

export async function readBalance(options: RequestOptions = {}): Promise<BalanceResult> {
  const headers = requiredHeaders(options.env);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}/v1/account`, {
    headers: { ...API_HEADERS, ...headers },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await readBody(response, "Balance lookup failed.");
  if (!response.ok) throw new Error(errorText(response, body, "Balance lookup failed."));
  return parseBalance(body);
}

/**
 * Asks POST /v1/deposit for its payment terms, checks them against the constants above, and returns instructions.
 * It never sends a payment header, so it cannot pay. While an earlier deposit is open the API answers 409 without terms,
 * and its text becomes the error.
 */
export async function depositInstructions(amountUsd: string | undefined, options: RequestOptions = {}): Promise<DepositResult> {
  const amount = parseUsd(amountUsd ?? "1");
  if (amount === null) throw new Error('amountUsd must be a dollar amount such as "5" or "2.50".');
  if (amount < MIN_MICROS) throw new Error("The minimum deposit is $1.");
  const headers = requiredHeaders(options.env);
  const base = options.baseUrl ?? apiBase(options.env);
  const url = `${base}/v1/deposit`;
  const response = await (options.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...API_HEADERS, ...headers },
    body: JSON.stringify({ amountUsd: usd(amount) }),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await readBody(response, "Deposit lookup failed.");
  const accepts = record(body).accepts;
  if (response.status !== 402 || !Array.isArray(accepts)) throw new Error(errorText(response, body, "Deposit lookup failed."));
  const terms = accepts.map(record).find((item) => item.scheme === "exact" && item.network === NETWORK);
  if (!terms || !same(terms.payTo, PAY_TO) || !same(terms.asset, USDC_BASE) || terms.maxAmountRequired !== String(amount)) {
    throw new Error("The deposit terms are not the ones this package expects. Do not pay. Update custosprotocol-mcp or contact Custos.");
  }
  return {
    amountUsd: usd(amount),
    checks: Math.floor(amount / PRICE_MICROS),
    amountAtomic: String(amount),
    minimumUsd: usd(MIN_MICROS),
    pricePerCheckUsd: "0.005",
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK,
    depositUrl: url,
    balanceUrl: `${base}/v1/account`,
    instructions:
      `1. Show the user the amount and the recipient, and wait for an explicit yes. ` +
      `2. With an x402 client, POST ${url} with the header "Authorization: Bearer <CUSTOS_API_KEY>" and the body {"amountUsd":"${usd(amount)}"}. The 402 answer has the payment terms. ` +
      `3. The x402 client signs the USDC authorization in the user's own wallet and sends the request again with the payment header. ` +
      `4. Read the new balance with custos_balance.`,
    safety:
      `Pay only ${PAY_TO}, in USDC on Base, through ${url}. A plain transfer to that address is not credited. ` +
      "If the balance shows openDeposit, an earlier deposit is still being confirmed: do not sign a new payment yet. " +
      "Custos never asks for a private key or seed phrase. Prepaid checks never expire.",
  };
}

/** The `billing` field of a check response, or nothing. A bad one is dropped: it must never cost the caller the verdict. */
export function checkBilling(value: unknown): { billing?: CheckBilling } {
  const body = record(value);
  if (body.source !== "free" && body.source !== "prepaid" && body.source !== "unmetered") return {};
  const billing: CheckBilling = { source: body.source };
  for (const key of ["freeMonthlyRemaining", "prepaidChecks", "totalChecksRemaining"] as const) {
    const count = body[key];
    if (isCount(count)) billing[key] = count;
  }
  const reminder = parseReminder(body.balanceReminder);
  if (reminder) billing.balanceReminder = reminder;
  return { billing };
}

function parseBalance(value: unknown): BalanceResult {
  const body = record(value);
  const { accountId, freeMonthlyRemaining, freeMonthlyLimit, freeResetsAt, prepaidChecks, prepaidUsd, totalChecksRemaining, pricePerCheckUsd, lastCheckAt, lastReminderAt } = body;
  if (
    typeof accountId !== "string" || !/^acct_[0-9a-f]{24}$/.test(accountId) || !isCount(freeMonthlyRemaining) || !isCount(freeMonthlyLimit) ||
    typeof freeResetsAt !== "string" || !isCount(prepaidChecks) || typeof prepaidUsd !== "string" || !isCount(totalChecksRemaining) ||
    typeof pricePerCheckUsd !== "string" || !isTime(lastCheckAt) || !isTime(lastReminderAt)
  ) {
    throw new Error("The balance response was not in the expected shape.");
  }
  const open = parseOpenDeposit(body.openDeposit);
  const reminder = parseReminder(body.balanceReminder);
  return {
    accountId, freeMonthlyRemaining, freeMonthlyLimit, freeResetsAt, prepaidChecks, prepaidUsd, totalChecksRemaining, pricePerCheckUsd, lastCheckAt, lastReminderAt,
    ...(open ? { openDeposit: open } : {}),
    ...(reminder ? { balanceReminder: reminder } : {}),
  };
}

/** Unlike a bad reminder, a bad open deposit is an error: dropping it could cost the user a second payment. */
function parseOpenDeposit(value: unknown): OpenDeposit | undefined {
  if (value === undefined) return undefined;
  const { depositId, amountUsd, status, createdAt, message } = record(value);
  if (typeof depositId !== "string" || typeof amountUsd !== "string" || typeof status !== "string" || typeof createdAt !== "string" || typeof message !== "string") {
    throw new Error("The balance response was not in the expected shape. Do not sign a deposit.");
  }
  return { depositId, amountUsd, status, createdAt, message };
}

function parseReminder(value: unknown): BalanceReminder | undefined {
  const { message, prepaidChecks, lastCheckAt } = record(value);
  return typeof message === "string" && isCount(prepaidChecks) && isTime(lastCheckAt) ? { message, prepaidChecks, lastCheckAt } : undefined;
}

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isTime = (value: unknown): value is string | null => value === null || typeof value === "string";
const same = (value: unknown, expected: string): boolean => typeof value === "string" && value.toLowerCase() === expected.toLowerCase();

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

async function readBody(response: Response, fallback: string): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    throw new Error(fallback);
  }
}

function errorText(response: Response, body: unknown, fallback: string): string {
  // The API answers 404 for these paths while billing is off.
  if (response.status === 404) return "This Custos API has no accounts or deposits yet. Checks are free and need no key.";
  const { error } = record(body);
  return typeof error === "string" ? error : fallback;
}

/** Integer micro-USD from decimal text. Never a float. */
function parseUsd(value: string): number | null {
  const match = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(value);
  return match ? Number(match[1]) * 1_000_000 + Number((match[2] ?? "").padEnd(6, "0")) : null;
}

function usd(micros: number): string {
  const fraction = String(micros % 1_000_000).padStart(6, "0").replace(/0{1,4}$/, "");
  return `${Math.floor(micros / 1_000_000)}.${fraction}`;
}
