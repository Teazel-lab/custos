import type { Action, ActionResult, HandlerCallback, IAgentRuntime, Memory, Plugin, Provider, State } from "@elizaos/core";
import {
  CustosClient,
  CustosGuardError,
  TERMS_URL,
  containsSecret,
  formatOutcome,
  guardTransaction,
  type CheckOutcome,
  type ConfirmFn,
  type CustosClientOptions,
  type Outcome,
  type TransactionLike,
} from "./custos.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./version.js";

export * from "./custos.js";
export { PACKAGE_NAME, PACKAGE_VERSION } from "./version.js";

export const CHECK_ACTION = "CUSTOS_CHECK";
export const SCAN_TOKEN_ACTION = "CUSTOS_SCAN_TOKEN";
export const SAFETY_PROVIDER = "CUSTOS_SAFETY";

export type CustosPluginOptions = CustosClientOptions;

export function createClient(options: CustosClientOptions = {}): CustosClient {
  return new CustosClient({ name: PACKAGE_NAME, version: PACKAGE_VERSION }, options);
}

type Bag = Record<string, unknown>;
const isBag = (v: unknown): v is Bag => !!v && typeof v === "object" && !Array.isArray(v);
const TX_KEYS = ["chainId", "from", "to", "data", "value"] as const;

function pickTx(source: Bag): Bag | undefined {
  if (source.from === undefined && source.to === undefined) return undefined;
  const out: Bag = {};
  for (const key of TX_KEYS) if (source[key] !== undefined) out[key] = source[key];
  // Pass secret-looking keys through so the core refuses them instead of quietly dropping them.
  for (const key of Object.keys(source)) if (!(TX_KEYS as readonly string[]).includes(key) && /key|seed|mnemonic|secret|pass|pairing|keystore/i.test(key)) out[key] = source[key];
  return out;
}

/** The first JSON object in the message text, if any. */
function jsonFromText(text: unknown): Bag | undefined {
  if (typeof text !== "string" || text.length > 20_000) return undefined;
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(text.slice(start, end + 1));
    return isBag(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Where a structured value can come from, in order:
 * 1. options.parameters (ElizaOS 2 action parameters), 2. options.transaction or options itself (programmatic calls),
 * 3. message.content.transaction or message.content fields, 4. a JSON object in message.content.text.
 * Nothing is guessed from free text: a made-up address would give a meaningless verdict.
 */
export function extractFields(message: Memory | undefined, options: unknown, keys: readonly string[]): Bag | undefined {
  const opts = isBag(options) ? options : {};
  const content = (message?.content ?? {}) as Bag;
  const candidates: unknown[] = [opts.parameters, opts.transaction, opts, content.transaction, content, jsonFromText(content.text)];
  for (const candidate of candidates) {
    if (!isBag(candidate)) continue;
    const nested = isBag(candidate.transaction) ? candidate.transaction : candidate;
    if (keys.some((k) => nested[k] !== undefined)) {
      return keys === TX_KEYS ? pickTx(nested) : Object.fromEntries(Object.entries(nested).filter(([k]) => keys.includes(k) || /key|seed|mnemonic|secret|pass|pairing|keystore/i.test(k)));
    }
  }
  return undefined;
}

function resultFor(outcome: Outcome, actionName: string): ActionResult {
  const text = formatOutcome(outcome);
  const values = { custosStatus: outcome.status, custosVerdict: outcome.verdict ?? null };
  const data = { actionName, outcome: JSON.parse(JSON.stringify(outcome)) as Bag };
  if (outcome.status === "unchecked") return { success: false, text, values, data, error: outcome.error ?? "Unchecked." };
  return { success: true, text, values, data };
}

async function reply(callback: HandlerCallback | undefined, text: string, action: string): Promise<void> {
  if (!callback) return;
  try {
    await callback({ text, actions: [action] });
  } catch {
    // The result is also returned; a failed chat reply must not change it.
  }
}

const NO_TX =
  "Custos needs the exact transaction: chainId (56, 97, or 8453), from, to, data (0x hex), and value (wei). Pass them as action parameters or as a JSON object in the message.";

export function createCheckAction(options: CustosPluginOptions = {}): Action {
  const client = createClient(options);
  return {
    name: CHECK_ACTION,
    similes: ["CHECK_TRANSACTION", "PRE_SIGN_CHECK", "CUSTOS_PRE_SIGN_CHECK", "TRANSACTION_SAFETY_CHECK"],
    description:
      "Pre-sign transaction check for onchain AI agents. Run it before preparing, signing, or sending any transaction, token approval, or swap. " +
      "Returns ALLOW, WARN, BLOCK, or UNCHECKED with a plain-English summary and reasons. It never signs or sends anything. Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.",
    parameters: [
      { name: "chainId", description: "Chain id: 56, 97, or 8453.", required: true, schema: { type: "number" } },
      { name: "from", description: "Sender 0x address.", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
      { name: "to", description: "Recipient or contract 0x address.", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
      { name: "data", description: "Calldata as 0x hex. 0x for a plain transfer.", required: false, schema: { type: "string", pattern: "^0x([0-9a-fA-F]{2})*$" } },
      { name: "value", description: "Native amount in wei, as a decimal string.", required: false, schema: { type: "string", pattern: "^[0-9]+$" } },
    ],
    validate: async () => true,
    handler: async (_runtime, message, _state, handlerOptions, callback) => {
      const tx = extractFields(message, handlerOptions, TX_KEYS);
      if (!tx) {
        await reply(callback, `Custos: UNCHECKED\n${NO_TX}`, CHECK_ACTION);
        return { success: false, text: NO_TX, error: NO_TX, values: { custosStatus: "unchecked", custosVerdict: null } };
      }
      const outcome = await client.check(tx);
      const result = resultFor(outcome, CHECK_ACTION);
      await reply(callback, result.text ?? "", CHECK_ACTION);
      return result;
    },
    examples: [
      [
        { name: "{{user}}", content: { text: 'Check this before I sign: {"chainId":56,"from":"0x1111111111111111111111111111111111111111","to":"0x2222222222222222222222222222222222222222","data":"0x","value":"0"}' } },
        { name: "{{agent}}", content: { text: "Custos: ALLOW (verdict safe). No risk signals were found. Your wallet still asks you to confirm.", actions: [CHECK_ACTION] } },
      ],
    ],
  };
}

export function createScanTokenAction(options: CustosPluginOptions = {}): Action {
  const client = createClient(options);
  return {
    name: SCAN_TOKEN_ACTION,
    similes: ["SCAN_TOKEN", "TOKEN_RISK_CHECK", "CHECK_TOKEN"],
    description:
      "Read-only token risk scan by Custos (honeypot, mint, tax, and registry signals) with a plain-English summary. It never signs or sends anything. BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.",
    parameters: [
      { name: "chainId", description: "Chain id: 56, 97, or 8453.", required: true, schema: { type: "number" } },
      { name: "address", description: "Token contract 0x address.", required: true, schema: { type: "string", pattern: "^0x[0-9a-fA-F]{40}$" } },
    ],
    validate: async () => true,
    handler: async (_runtime, message, _state, handlerOptions, callback) => {
      const fields = extractFields(message, handlerOptions, ["chainId", "address"]);
      if (!fields) {
        const text = "Custos needs chainId (56, 97, or 8453) and the token contract address.";
        await reply(callback, `Custos: UNCHECKED\n${text}`, SCAN_TOKEN_ACTION);
        return { success: false, text, error: text, values: { custosStatus: "unchecked", custosVerdict: null } };
      }
      // A secret-looking field makes the core refuse the whole scan before any request.
      const outcome = await client.scanToken(fields.chainId, containsSecret(fields) ? fields : fields.address);
      const result = resultFor(outcome, SCAN_TOKEN_ACTION);
      await reply(callback, result.text ?? "", SCAN_TOKEN_ACTION);
      return result;
    },
    examples: [],
  };
}

export const SAFETY_TEXT = [
  "Custos pre-sign rules:",
  `- Before preparing, signing, or sending any transaction, token approval, or swap, run ${CHECK_ACTION} with its exact chainId, from, to, data, and value. Check again if any of them changes.`,
  "- BLOCK (verdict danger, even when incomplete): do not sign or send. Tell the user the reasons.",
  "- WARN (verdict warn, or complete false) and UNCHECKED (the check failed, or the chain is not covered): show the reasons and wait for the user's explicit yes. Never answer for the user.",
  "- ALLOW (verdict safe and complete): the wallet's own confirmation still applies. Never bypass or turn off a confirmation.",
  "- Never ask for, accept, or pass a private key, seed phrase, mnemonic, or pairing code. Custos never signs or sends.",
  `- Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today. Terms: ${TERMS_URL}`,
].join("\n");

/** Static instructions for the model. It does no network call and reads nothing from the message. */
export const safetyProvider: Provider = {
  name: SAFETY_PROVIDER,
  description: "Custos pre-sign safety rules for transactions, approvals, and swaps.",
  get: async () => ({ text: SAFETY_TEXT, values: { custosRules: SAFETY_TEXT } }),
};

export function createCustosPlugin(options: CustosPluginOptions = {}): Plugin {
  return {
    name: "custos",
    description: "Pre-sign transaction check for onchain AI agents. Custos never signs or sends anything.",
    actions: [createCheckAction(options), createScanTokenAction(options)],
    providers: [safetyProvider],
  };
}

/** Default plugin. CUSTOS_API_URL is read from the environment on every request. */
export const custosPlugin: Plugin = createCustosPlugin();
export default custosPlugin;

// ---------------------------------------------------------------- guard mode

/**
 * Reads the exact transaction an action is about to sign or send, before its handler runs.
 * Return null when it cannot be known in advance: the guard then treats the action as UNCHECKED.
 */
export type TransactionExtractor = (args: {
  actionName: string;
  runtime: IAgentRuntime;
  message: Memory;
  state: State | undefined;
  options: unknown;
}) => TransactionLike | null | undefined | Promise<TransactionLike | null | undefined>;

export interface GuardActionOptions extends CustosPluginOptions {
  getTransaction: TransactionExtractor;
  /** Must ask a human. Without it, WARN and UNCHECKED are held: the wrapped action does not run. */
  confirm?: ConfirmFn;
  onOutcome?: (outcome: CheckOutcome) => void;
}

/**
 * Wrap one action so its handler runs only after a Custos check.
 * BLOCK: the handler is not called. WARN or UNCHECKED: the handler is called only if `confirm` returns exactly true.
 * ALLOW: the handler is called and the wallet's own confirmation still applies.
 */
export function withCustosGuard(action: Action, options: GuardActionOptions): Action {
  const client = createClient(options);
  const inner = action.handler;
  const guarded: Action = {
    ...action,
    description: `${action.description} (Custos pre-sign check runs first.)`,
    handler: async (runtime, message, state, handlerOptions, callback, responses) => {
      let tx: TransactionLike | null | undefined;
      try {
        tx = await options.getTransaction({ actionName: action.name, runtime, message, state, options: handlerOptions });
      } catch {
        tx = null;
      }
      try {
        await guardTransaction(client, tx ?? { unreadable: true }, { confirm: options.confirm, onOutcome: options.onOutcome });
      } catch (err) {
        if (!(err instanceof CustosGuardError)) throw err;
        const text = tx
          ? err.message
          : `${err.message}\nThe transaction for ${action.name} could not be read before it ran, so Custos could not check it.`;
        await reply(callback, text, action.name);
        return {
          success: false,
          text,
          error: err.status === "block" ? "Custos returned a danger verdict." : "Held: needs the user's explicit confirmation.",
          values: { custosStatus: err.outcome.status, custosVerdict: err.outcome.verdict ?? null, custosHeld: true },
          data: { actionName: action.name, outcome: JSON.parse(JSON.stringify(err.outcome)) as Bag },
        };
      }
      const result = await inner(runtime, message, state, handlerOptions, callback, responses);
      return result ?? { success: true };
    },
  };
  return guarded;
}

/**
 * Return a copy of `plugin` whose named actions (default: all) are wrapped with withCustosGuard.
 * Only those actions are guarded: anything that signs outside them is not seen.
 */
export function guardPluginActions(plugin: Plugin, options: GuardActionOptions & { actions?: string[] }): Plugin {
  const names = options.actions ? new Set(options.actions) : null;
  return {
    ...plugin,
    actions: (plugin.actions ?? []).map((action) => (!names || names.has(action.name) ? withCustosGuard(action, options) : action)),
  };
}
