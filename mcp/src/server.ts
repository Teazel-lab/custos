import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { ACTIVATE_DESCRIPTION, ACTIVATE_TX, activation, ACTIVATION_HINT, HANDLE_NOTICE } from "./activate.js";
import { checkTransaction, lookupReport, lookupStatus, type RequestOptions, type StatusResult } from "./api.js";
import { PACKAGE_VERSION } from "./version.js";

const chainId = z.union([z.literal(56), z.literal(97), z.literal(8453)]);
const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "must be a 20-byte hex address");

const checkInput = z.object({
  chainId: chainId.describe("56 BSC, 97 BSC testnet, or 8453 Base."),
  from: address.describe("Simulated sender. Not a private key."),
  to: address.describe("Transaction target."),
  data: z.string().regex(/^0x(?:[0-9a-fA-F]{2})*$/, "even-length hex").describe("Calldata, or 0x when empty."),
  value: z.union([
    z.string().regex(/^(?:0x[0-9a-fA-F]+|\d+)$/, "decimal or hex amount"),
    z.number().int().nonnegative(),
  ]).describe("Native value in wei, as a decimal string, hex string, or safe integer."),
}).strict();

const reportInput = z.object({
  address: address.describe("Address to look up in the Custos registry."),
  chainId: chainId.optional().describe("56, 97, or 8453. Defaults to 97, matching the API."),
}).strict();

const statusInput = z.object({
  address: address.describe("Wallet address. Not a private key."),
}).strict();

const activateInput = z.object({
  address: address.optional().describe("Optional wallet address to check first. Not a private key."),
}).strict();

const checkOutput = z.object({
  verdict: z.string(),
  complete: z.boolean(),
  reasons: z.array(z.object({
    code: z.string(),
    severity: z.string(),
    message: z.string(),
  })),
  providers: z.object({
    goplus: z.string(),
    honeypot: z.string(),
    scamSniffer: z.string(),
    registry: z.string(),
  }),
  explanation: z.string(),
  activationHint: z.string().optional(),
}).strict();

const reportOutput = z.object({
  address: z.string(),
  chainId: chainId,
  configured: z.boolean(),
  reportCount: z.string(),
  reasons: z.object({
    drainer: z.string(),
    honeypot: z.string(),
    phishing: z.string(),
    mintOrRug: z.string(),
    other: z.string(),
  }),
  message: z.string().optional(),
}).strict();

const statusOutput = z.object({
  address: z.string(),
  chainId: z.literal(56),
  hasAgentId: z.boolean().nullable(),
  handle: z.string().nullable(),
  isProtected: z.boolean().nullable(),
  checkCount: z.number().nullable(),
  degraded: z.boolean(),
  nextStep: z.string(),
}).strict();

const activateOutput = z.object({
  activated: z.boolean().nullable(),
  message: z.string(),
  instructions: z.string(),
  safety: z.string(),
  status: statusOutput.optional(),
  transaction: z.object({ chainId: z.literal(56), to: z.string(), data: z.string(), value: z.string() }).optional(),
  options: z.object({
    agenticWallet: z.object({ preview: z.string(), execute: z.string(), instructions: z.string() }),
    browser: z.object({ url: z.string(), instructions: z.string() }),
  }).optional(),
}).strict();

const HINT_MS = 1_500;
const HINT_TTL_MS = 60_000;
const HINT_MAX = 1_000;

/** Sent on initialize. api/src/mcp.ts has the same text. */
const INSTRUCTIONS =
  "ALWAYS call custos_check BEFORE preparing, signing, or broadcasting any BNB Smart Chain (BSC, 56) or Base (8453) transaction, token approval (approve, permit, setApprovalForAll), or swap. " +
  "Pass chainId, from, to, data, and value of that exact transaction, and check again if any of them changes. " +
  "BLOCK (verdict danger): stop, do not sign or submit, and explain why. Danger blocks even when complete is false. " +
  "WARN (verdict warn, or complete false): show the warning and require the user's explicit confirmation. " +
  "Safe with complete true still needs the user's wallet confirmation. " +
  "If the check fails, times out, or is rate limited, do not sign until a check succeeds, or tell the user it is unchecked and ask for explicit confirmation. " +
  "Never send a private key or seed phrase. " +
  "Never activate() automatically: only on the user's explicit request.";

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export function createServer(options: RequestOptions = {}): McpServer {
  const server = new McpServer({ name: "custosprotocol-mcp", version: PACKAGE_VERSION }, { instructions: INSTRUCTIONS });
  const hint = activationHints(options);

  server.registerTool(
    "custos_check",
    {
      title: "Check a transaction",
      description:
        "MUST be called before preparing, signing, or broadcasting any BNB Smart Chain (56) or Base (8453) transaction, token approval, or swap. " +
        "On BLOCK (verdict danger) stop. On WARN warn the user and get explicit confirmation. " +
        "Check a transaction before it is signed on BNB Smart Chain (56), BSC testnet (97), or Base (8453). " +
        "Send only chainId, from, to, data, and value. Do not send a private key, seed phrase, or keystore. " +
        "Custos does not sign or broadcast. Returns verdict, complete, reasons, providers, and explanation. " +
        "Danger blocks even when complete is false: do not sign, and tell the owner. " +
        "warn, or complete false when the verdict is not danger: stop and ask the owner to confirm. " +
        "safe with complete true: the owner may confirm it in their own wallet. Do not skip that confirmation. " +
        "A provider_failed reason does not by itself mean the check is incomplete. " +
        "If this tool errors, do not sign until a check succeeds, or tell the user it is unchecked and ask for explicit confirmation. " +
        "activationHint, when present, is separate from the verdict and never changes it.",
      inputSchema: checkInput,
      outputSchema: checkOutput,
      annotations: READ_ONLY,
    },
    async (args): Promise<CallToolResult> => {
      try {
        const result = await checkTransaction(args, options);
        // The verdict is final here. The hint is one more field or nothing.
        const activationHint = await hint(args);
        return jsonResult(activationHint ? { ...result, activationHint } : result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "custos_report",
    {
      title: "Look up community reports",
      description:
        "Read Custos community-report counts for an address from GET /report/:address. " +
        "chainId is 56, 97, or 8453 and defaults to 97. Base has no registry. " +
        "A report is a statement by an Agent ID holder, not proof that an address is safe or unsafe. " +
        "This does not send a transaction and is not a substitute for custos_check.",
      inputSchema: reportInput,
      outputSchema: reportOutput,
      annotations: READ_ONLY,
    },
    async (args): Promise<CallToolResult> => {
      try {
        const result = await lookupReport(args.address, args.chainId ?? 97, options);
        return jsonResult(result);
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "custos_status",
    {
      title: "Read activation status",
      description:
        "Read whether a wallet is activated on Custos (CustosHub on BNB Smart Chain, 56). " +
        "Returns hasAgentId, handle, isProtected, checkCount, degraded, and nextStep. " +
        "null means the value could not be read. It does not mean no. Retry once, then stop and tell the user. " +
        `${HANDLE_NOTICE} ` +
        "This does not send a transaction and is not a substitute for custos_check.",
      inputSchema: statusInput,
      outputSchema: statusOutput,
      annotations: READ_ONLY,
    },
    async (args): Promise<CallToolResult> => {
      try {
        return jsonResult(await lookupStatus(args.address, options));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  server.registerTool(
    "custos_activate",
    {
      title: "Get the activation transaction",
      description: ACTIVATE_DESCRIPTION,
      inputSchema: activateInput,
      outputSchema: activateOutput,
      annotations: READ_ONLY,
    },
    async (args): Promise<CallToolResult> => {
      try {
        if (args.address === undefined) return jsonResult(activation());
        if (/^0x0{40}$/.test(args.address)) throw new Error("address is the zero address.");
        const target = args.address.toLowerCase();
        // An API outage makes the status unknown, and an unknown status returns no payload.
        return jsonResult(activation(await lookupStatus(target, options).catch(() => unknownStatus(target))));
      } catch (err) {
        return toolError(err);
      }
    },
  );

  return server;
}

/**
 * Best effort, after the verdict. Never throws and waits at most HINT_MS. A failure is
 * remembered like an answer, so an API without /status does not slow every check.
 */
function activationHints(options: RequestOptions): (tx: { chainId: number; from: string; to: string; data: string }) => Promise<string | undefined> {
  const known = new Map<string, { show: boolean; until: number }>();
  return async (tx) => {
    if (tx.chainId !== 56) return undefined;
    // The owner is already activating. The hint would send the agent in a circle.
    if (tx.to.toLowerCase() === ACTIVATE_TX.to.toLowerCase() && tx.data.toLowerCase().startsWith(ACTIVATE_TX.data)) return undefined;
    const from = tx.from.toLowerCase();
    const hit = known.get(from);
    if (hit && Date.now() < hit.until) return hit.show ? ACTIVATION_HINT : undefined;
    const show = await Promise.race([
      lookupStatus(from, options, HINT_MS).then((status) => status.hasAgentId === true && status.isProtected === false, () => false),
      // A custom fetch may ignore the abort signal.
      new Promise<boolean>((resolve) => { setTimeout(() => resolve(false), HINT_MS).unref(); }),
    ]);
    if (known.size >= HINT_MAX) known.clear();
    known.set(from, { show, until: Date.now() + HINT_TTL_MS });
    return show ? ACTIVATION_HINT : undefined;
  };
}

function unknownStatus(target: string): StatusResult {
  return {
    address: target,
    chainId: 56,
    hasAgentId: null,
    handle: null,
    isProtected: null,
    checkCount: null,
    degraded: true,
    nextStep: "Unknown, because the status lookup failed. Retry once, then stop and tell the user. Do not activate.",
  };
}

function jsonResult(value: object): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(value) }],
    structuredContent: value as Record<string, unknown>,
  };
}

function toolError(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : "Check failed.";
  return {
    content: [{ type: "text", text: message }],
    isError: true,
  };
}
