import { API_HEADERS, apiBase, type RequestOptions } from "./api.js";

/** The only wallet that receives Custos deposits and plan payments. An API answer that names another one is refused. */
export const PAY_TO = "0x46812349266F3D638871080CdF10e8502DC57d03";
/** Native USDC on Base, 6 decimals. */
export const USDC_BASE = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const NETWORK = "base";
const PRICE_MICROS = 5_000;
const MIN_MICROS = 1_000_000;
/** The plans and their exact prices. Terms with another price are refused, so a changed API answer cannot raise what a user signs. */
export const PLANS = [
  { id: "starter", priceMicros: 29_000_000, checks: 6_000, maxActiveKeys: 1 },
  { id: "team", priceMicros: 109_000_000, checks: 23_000, maxActiveKeys: 10 },
  { id: "company", priceMicros: 229_000_000, checks: 47_000, maxActiveKeys: 50 },
] as const;
export type PlanId = (typeof PLANS)[number]["id"];
const PLAN_DAYS = 30;
const API_KEY = /^custos_[0-9a-f]{24}_[0-9a-f]{64}$/;

export interface BalanceReminder {
  message: string;
  prepaidChecks: number;
  lastCheckAt: string | null;
}

/** A deposit or plan payment that was sent and is not credited yet. While there is one, nobody should sign a new payment. */
export interface OpenDeposit {
  depositId: string;
  amountUsd: string;
  /** Only for a plan payment. */
  plan?: string;
  status: string;
  createdAt: string;
  message: string;
}

/** The `billing` field of a metered check. Absent while the API does not meter. */
export interface CheckBilling {
  source: "plan" | "free" | "prepaid" | "unmetered";
  /** Only for an internal account of Custos, whose checks are not charged. */
  internal?: true;
  planChecksRemaining?: number;
  freeMonthlyRemaining?: number;
  prepaidChecks?: number;
  totalChecksRemaining?: number;
  balanceReminder?: BalanceReminder;
}

export interface ApiKeyInfo {
  id: string;
  name: string;
  primary: boolean;
  status: string;
  createdAt: string | null;
}

export interface BalanceResult {
  accountId: string;
  /** Only for an internal account of Custos: its checks are unlimited and not charged, whatever the counts say. */
  internal?: true;
  /** The active plan. The three plan fields are absent on an API without plans. */
  plan?: { id: string; checksRemaining: number; expiresAt: string } | null;
  planChecksRemaining?: number;
  maxActiveKeys?: number;
  freeMonthlyRemaining: number;
  freeMonthlyLimit: number;
  freeResetsAt: string;
  prepaidChecks: number;
  prepaidUsd: string;
  totalChecksRemaining: number;
  pricePerCheckUsd: string;
  lastCheckAt: string | null;
  lastReminderAt: string | null;
  /** Only for the primary API key. */
  apiKeys?: ApiKeyInfo[];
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

export interface PlanInfo {
  id: string;
  name: string;
  description: string;
  priceUsd: string;
  amountAtomic: string;
  periodDays: number;
  checks: number;
  maxActiveKeys: number;
  rateLimit: { checksPerMinute: number; per: string };
}

export interface PlansResult {
  plans: PlanInfo[];
  payTo: string;
  asset: string;
  network: string;
  subscribeUrl: string;
  rules: string[];
}

export interface SubscribeResult {
  plan: string;
  amountUsd: string;
  amountAtomic: string;
  checks: number;
  periodDays: number;
  maxActiveKeys: number;
  payTo: string;
  asset: string;
  network: string;
  subscribeUrl: string;
  balanceUrl: string;
  instructions: string;
  safety: string;
}

export interface KeysResult {
  accountId: string;
  plan: string | null;
  maxActiveKeys: number;
  keys: ApiKeyInfo[];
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

/** Only the two metered checks and the billing tools send the key. */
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
  return parseBalance(await get("/v1/account", "Balance lookup failed.", options));
}

/** GET with the key. */
async function get(path: string, failed: string, options: RequestOptions): Promise<unknown> {
  const headers = requiredHeaders(options.env);
  const base = options.baseUrl ?? apiBase(options.env);
  const response = await (options.fetch ?? fetch)(`${base}${path}`, {
    headers: { ...API_HEADERS, ...headers },
    signal: AbortSignal.timeout(20_000),
  });
  const body = await readBody(response, failed);
  if (!response.ok) throw new Error(errorText(response, body, failed));
  return body;
}

/**
 * Asks for payment terms without sending a payment header, so it cannot pay. Throws unless they are for exactly `amount`,
 * in USDC on Base, to PAY_TO. While an earlier payment is open the API answers 409 without terms, and its text becomes
 * the error.
 */
async function askTerms(path: string, request: object, amount: number, failed: string, options: RequestOptions): Promise<{ url: string; base: string }> {
  const headers = requiredHeaders(options.env);
  const base = options.baseUrl ?? apiBase(options.env);
  const url = `${base}${path}`;
  const response = await (options.fetch ?? fetch)(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...API_HEADERS, ...headers },
    body: JSON.stringify(request),
    signal: AbortSignal.timeout(20_000),
  });
  const body = await readBody(response, failed);
  const accepts = record(body).accepts;
  if (response.status !== 402 || !Array.isArray(accepts)) throw new Error(errorText(response, body, failed));
  const terms = accepts.map(record).find((item) => item.scheme === "exact" && item.network === NETWORK);
  if (!terms || !same(terms.payTo, PAY_TO) || !same(terms.asset, USDC_BASE) || terms.maxAmountRequired !== String(amount)) {
    throw new Error("The payment terms are not the ones this package expects. Do not pay. Update custosprotocol-mcp or contact Custos.");
  }
  return { url, base };
}

/** Checks the terms of POST /v1/deposit and returns instructions. */
export async function depositInstructions(amountUsd: string | undefined, options: RequestOptions = {}): Promise<DepositResult> {
  const amount = parseUsd(amountUsd ?? "1");
  if (amount === null) throw new Error('amountUsd must be a dollar amount such as "5" or "2.50".');
  if (amount < MIN_MICROS) throw new Error("The minimum deposit is $1.");
  const { url, base } = await askTerms("/v1/deposit", { amountUsd: usd(amount) }, amount, "Deposit lookup failed.", options);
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

/** GET /v1/plans. Refuses a list that names another wallet or asset, or a plan whose price is not the one in PLANS. */
export async function readPlans(options: RequestOptions = {}): Promise<PlansResult> {
  const { plans, payTo, asset, network, subscribeUrl, rules } = record(await get("/v1/plans", "Plan lookup failed.", options));
  if (!same(payTo, PAY_TO) || !same(asset, USDC_BASE) || network !== NETWORK) {
    throw new Error("The plans name a wallet, asset or network that this package does not expect. Do not pay. Update custosprotocol-mcp or contact Custos.");
  }
  if (!Array.isArray(plans) || typeof subscribeUrl !== "string" || !Array.isArray(rules) || !rules.every((rule) => typeof rule === "string")) throw malformed("plan list");
  const listed = plans.map(parsePlan);
  for (const { id, priceUsd, amountAtomic } of listed) {
    const known = PLANS.find((plan) => plan.id === id);
    if (!known || amountAtomic !== String(known.priceMicros) || priceUsd !== usd(known.priceMicros)) {
      throw new Error("The plan list has a plan or price that this package does not expect. Do not pay. Update custosprotocol-mcp or contact Custos.");
    }
  }
  return { plans: listed, payTo: PAY_TO, asset: USDC_BASE, network: NETWORK, subscribeUrl, rules: rules as string[] };
}

/** Checks the terms of POST /v1/subscribe against the plans above and returns instructions. */
export async function subscribeInstructions(planId: string, options: RequestOptions = {}): Promise<SubscribeResult> {
  const plan = PLANS.find((item) => item.id === planId);
  if (!plan) throw new Error(`plan must be one of ${PLANS.map((item) => item.id).join(", ")}.`);
  const { url, base } = await askTerms("/v1/subscribe", { plan: plan.id }, plan.priceMicros, "Plan lookup failed.", options);
  const price = usd(plan.priceMicros);
  return {
    plan: plan.id,
    amountUsd: price,
    amountAtomic: String(plan.priceMicros),
    checks: plan.checks,
    periodDays: PLAN_DAYS,
    maxActiveKeys: plan.maxActiveKeys,
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK,
    subscribeUrl: url,
    balanceUrl: `${base}/v1/account`,
    instructions:
      `1. Show the user the plan, the amount and the recipient, and wait for an explicit yes. ` +
      `2. With an x402 client, POST ${url} with the header "Authorization: Bearer <CUSTOS_API_KEY>" and the body {"plan":"${plan.id}"}. The 402 answer has the payment terms. ` +
      `3. The x402 client signs the USDC authorization in the user's own wallet and sends the request again with the payment header. ` +
      `4. Read the plan with custos_balance.`,
    safety:
      `Pay exactly $${price}, only to ${PAY_TO}, in USDC on Base, through ${url}. A plain transfer to that address does not start a plan. ` +
      "If the balance shows openDeposit, an earlier payment is still being confirmed: do not sign a new payment yet. " +
      `Custos never asks for a private key or seed phrase. The plan ends after ${PLAN_DAYS} days and does not renew by itself.`,
  };
}

/** The keys of the account, by id and name. For the primary API key only. */
export async function readKeys(options: RequestOptions = {}): Promise<KeysResult> {
  const { accountId, plan, maxActiveKeys, keys } = record(await get("/v1/account/keys", "Key lookup failed.", options));
  if (typeof accountId !== "string" || !(plan === null || typeof plan === "string") || !isCount(maxActiveKeys) || !Array.isArray(keys)) throw malformed("key list");
  return { accountId, plan, maxActiveKeys, keys: keys.map((key) => parseKey(key, "key list")) };
}

/** The `billing` field of a check response, or nothing. A bad one is dropped: it must never cost the caller the verdict. */
export function checkBilling(value: unknown): { billing?: CheckBilling } {
  const body = record(value);
  if (body.source !== "plan" && body.source !== "free" && body.source !== "prepaid" && body.source !== "unmetered") return {};
  const billing: CheckBilling = { source: body.source, ...(body.internal === true ? { internal: true } : {}) };
  for (const key of ["planChecksRemaining", "freeMonthlyRemaining", "prepaidChecks", "totalChecksRemaining"] as const) {
    const count = body[key];
    if (isCount(count)) billing[key] = count;
  }
  const reminder = parseReminder(body.balanceReminder);
  if (reminder) billing.balanceReminder = reminder;
  return { billing };
}

const malformed = (name: "balance" | "plan list" | "key list"): Error => new Error(`The ${name} response was not in the expected shape.`);

function parsePlan(value: unknown): PlanInfo {
  const { id, name, description, priceUsd, amountAtomic, periodDays, checks, maxActiveKeys, rateLimit } = record(value);
  const { checksPerMinute, per } = record(rateLimit);
  if (
    typeof id !== "string" || typeof name !== "string" || typeof description !== "string" || typeof priceUsd !== "string" || typeof amountAtomic !== "string" ||
    !isCount(periodDays) || !isCount(checks) || !isCount(maxActiveKeys) || !isCount(checksPerMinute) || typeof per !== "string"
  ) {
    throw malformed("plan list");
  }
  return { id, name, description, priceUsd, amountAtomic, periodDays, checks, maxActiveKeys, rateLimit: { checksPerMinute, per } };
}

/** Picks the known fields, so an answer that held a key by mistake would not pass it on. `from` is the response it is in. */
function parseKey(value: unknown, from: "balance" | "key list"): ApiKeyInfo {
  const { id, name, primary, status, createdAt } = record(value);
  if (typeof id !== "string" || typeof name !== "string" || typeof primary !== "boolean" || typeof status !== "string" || !isTime(createdAt)) throw malformed(from);
  return { id, name, primary, status, createdAt };
}

/** The plan fields of a balance. An API without plans has none of them. */
function parsePlanState(body: Record<string, unknown>): Pick<BalanceResult, "plan" | "planChecksRemaining" | "maxActiveKeys" | "apiKeys"> {
  if (body.plan === undefined) return {};
  const { planChecksRemaining, maxActiveKeys, apiKeys } = body;
  const { id, checksRemaining, expiresAt } = record(body.plan);
  const active = typeof id === "string" && isCount(checksRemaining) && typeof expiresAt === "string" ? { id, checksRemaining, expiresAt } : null;
  if ((body.plan !== null && !active) || !isCount(planChecksRemaining) || !isCount(maxActiveKeys) || !(apiKeys === undefined || Array.isArray(apiKeys))) throw malformed("balance");
  return { plan: active, planChecksRemaining, maxActiveKeys, ...(apiKeys ? { apiKeys: apiKeys.map((key) => parseKey(key, "balance")) } : {}) };
}

function parseBalance(value: unknown): BalanceResult {
  const body = record(value);
  const { accountId, freeMonthlyRemaining, freeMonthlyLimit, freeResetsAt, prepaidChecks, prepaidUsd, totalChecksRemaining, pricePerCheckUsd, lastCheckAt, lastReminderAt } = body;
  if (
    typeof accountId !== "string" || !/^acct_[0-9a-f]{24}$/.test(accountId) || !isCount(freeMonthlyRemaining) || !isCount(freeMonthlyLimit) ||
    typeof freeResetsAt !== "string" || !isCount(prepaidChecks) || typeof prepaidUsd !== "string" || !isCount(totalChecksRemaining) ||
    typeof pricePerCheckUsd !== "string" || !isTime(lastCheckAt) || !isTime(lastReminderAt)
  ) {
    throw malformed("balance");
  }
  const open = parseOpenDeposit(body.openDeposit);
  const reminder = parseReminder(body.balanceReminder);
  return {
    accountId, freeMonthlyRemaining, freeMonthlyLimit, freeResetsAt, prepaidChecks, prepaidUsd, totalChecksRemaining, pricePerCheckUsd, lastCheckAt, lastReminderAt,
    ...(body.internal === true ? { internal: true } : {}),
    ...parsePlanState(body),
    ...(open ? { openDeposit: open } : {}),
    ...(reminder ? { balanceReminder: reminder } : {}),
  };
}

/** Unlike a bad reminder, a bad open deposit is an error: dropping it could cost the user a second payment. */
function parseOpenDeposit(value: unknown): OpenDeposit | undefined {
  if (value === undefined) return undefined;
  const { depositId, amountUsd, plan, status, createdAt, message } = record(value);
  if (typeof depositId !== "string" || typeof amountUsd !== "string" || typeof status !== "string" || typeof createdAt !== "string" || typeof message !== "string") {
    throw new Error("The balance response was not in the expected shape. Do not sign a deposit.");
  }
  return { depositId, amountUsd, ...(typeof plan === "string" ? { plan } : {}), status, createdAt, message };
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
  if (response.status === 404) return "This Custos API has no accounts, deposits or plans yet. Checks are free and need no key.";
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
