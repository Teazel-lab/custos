import { PluginBase, createTool, type Chain, type ToolBase, type WalletClientBase } from "@goat-sdk/core";
import { z } from "zod";
import {
  carriesAuthorization,
  CustosClient,
  formatOutcome,
  guardSignature,
  guardTransaction,
  SIGN_METHODS,
  typedDataFields,
  type CheckOutcome,
  type ConfirmFn,
  type CustosClientOptions,
  type Outcome,
} from "./custos.js";
import { PACKAGE_NAME, PACKAGE_VERSION } from "./version.js";

export * from "./custos.js";
export { PACKAGE_NAME, PACKAGE_VERSION } from "./version.js";

export const CHECK_TOOL = "custos_check_transaction";
export const SCAN_TOKEN_TOOL = "custos_scan_token";
export const CHECK_SIGNATURE_TOOL = "custos_check_signature";

export type CustosPluginOptions = CustosClientOptions;

export function createClient(options: CustosClientOptions = {}): CustosClient {
  return new CustosClient({ name: PACKAGE_NAME, version: PACKAGE_VERSION }, options);
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 20-byte 0x address");

/** Exactly the POST /check fields. `.strict()` rejects any other field, so nothing else (and no key) can be passed. */
export const checkParameters = z
  .object({
    chainId: z.number().int().positive().optional().describe("Chain id: 56 (BNB Smart Chain), 97 (BSC testnet), or 8453 (Base). Defaults to the wallet's chain."),
    from: address.optional().describe("Sender address. Defaults to the wallet's address."),
    to: address.describe("Recipient or contract address."),
    data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "even-length 0x hex").optional().describe("Calldata as 0x hex. 0x for a plain transfer."),
    value: z.string().regex(/^[0-9]+$/, "a decimal integer").optional().describe("Native amount in wei, as a decimal string. Default 0."),
  })
  .strict();

/** The POST /check-signature fields. Give typedData or message. No signature and no key can be passed. */
export const checkSignatureParameters = z
  .object({
    chainId: z.number().int().positive().optional().describe("Chain id: 56 (BNB Smart Chain), 97 (BSC testnet), or 8453 (Base). Defaults to the wallet's chain."),
    from: address.optional().describe("The wallet that would sign. Defaults to the wallet's address."),
    method: z.enum(SIGN_METHODS).optional().describe("Default: eth_signTypedData_v4 for typedData, personal_sign for message."),
    typedData: z.union([z.string(), z.record(z.unknown())]).optional().describe("EIP-712 typed data { types, domain, primaryType, message }, or the same as a JSON string."),
    message: z.string().optional().describe("The message for personal_sign or eth_sign: plain text or 0x hex."),
  })
  .strict();

export const scanTokenParameters = z
  .object({
    chainId: z.number().int().positive().describe("Chain id: 56, 97, or 8453."),
    address: address.describe("Token contract address."),
  })
  .strict();

/** What the tools return to the model: the outcome plus ready-to-show text. */
export type ToolOutput = Outcome & { text: string };

const withText = (outcome: Outcome): ToolOutput => ({ ...outcome, text: formatOutcome(outcome) });

function walletDefaults(wallet: WalletClientBase | undefined): { chainId?: number; from?: string } {
  if (!wallet) return {};
  const out: { chainId?: number; from?: string } = {};
  try {
    const chain = wallet.getChain();
    if (chain.type === "evm") out.chainId = chain.id;
  } catch {
    // No chain: the model must pass chainId.
  }
  try {
    const from = wallet.getAddress();
    if (/^0x[0-9a-fA-F]{40}$/.test(from)) out.from = from;
  } catch {
    // No address: the model must pass from.
  }
  return out;
}

const CHECK_DESCRIPTION =
  "Pre-sign transaction check for onchain AI agents, by Custos. Call it before preparing, signing, or sending any transaction, token approval, or swap, with that exact transaction. " +
  "Returns status allow, warn, block, or unchecked, the API verdict (safe, warn, danger), a plain-English summary, and reasons with explanations. " +
  "block: do not send. warn or unchecked: show the reasons and wait for the user's explicit yes. allow: the wallet's own confirmation still applies. " +
  "It never signs or sends anything and never takes a key. Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.";

const SIGNATURE_DESCRIPTION =
  "Pre-sign check for a message or EIP-712 typed data, by Custos: ERC-20 Permit, Uniswap Permit2, x402 payment authorizations, marketplace orders, logins, and other messages. A signature can move tokens without a transaction, so call it before signing any of these, with the exact request, and never with a signature. " +
  "Returns status allow, warn, block, or unchecked, the API verdict (safe, warn, danger), a plain-English summary, reasons, and the decoded token, amount, spender, and deadline. " +
  "block: do not sign. warn or unchecked: show the reasons and wait for the user's explicit yes. allow: the wallet's own confirmation still applies. " +
  "It never signs anything and never takes a key. Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.";

/** Build the Custos tools. Exported for use without the plugin class. */
export function custosTools(client: CustosClient, wallet?: WalletClientBase): ToolBase[] {
  return [
    createTool({ name: CHECK_TOOL, description: CHECK_DESCRIPTION, parameters: checkParameters }, async (params) => {
      const defaults = walletDefaults(wallet);
      return withText(await client.check({ ...params, chainId: params.chainId ?? defaults.chainId, from: params.from ?? defaults.from }));
    }),
    createTool(
      {
        name: SCAN_TOKEN_TOOL,
        description:
          "Read-only token risk scan by Custos (honeypot, mint, tax, and registry signals) with a plain-English summary and a 0 to 100 risk score (higher is riskier). It never signs or sends. BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.",
        parameters: scanTokenParameters,
      },
      async (params) => withText(await client.scanToken(params.chainId, params.address)),
    ),
    createTool({ name: CHECK_SIGNATURE_TOOL, description: SIGNATURE_DESCRIPTION, parameters: checkSignatureParameters }, async (params) => {
      const defaults = walletDefaults(wallet);
      return withText(await client.checkSignature({ ...params, chainId: params.chainId ?? defaults.chainId, from: params.from ?? defaults.from }));
    }),
  ];
}

/** GOAT plugin with the Custos check and token scan tools. Works with any wallet; the tools take chainId explicitly. */
export class CustosPlugin extends PluginBase<WalletClientBase> {
  readonly client: CustosClient;

  constructor(options: CustosPluginOptions = {}) {
    super("custos", []);
    this.client = createClient(options);
  }

  // The tools take chainId as a parameter, so they are offered whatever chain the wallet is on.
  supportsChain(_chain: Chain): boolean {
    return true;
  }

  override getTools(walletClient: WalletClientBase): ToolBase[] {
    return custosTools(this.client, walletClient);
  }
}

/** `getOnChainTools({ wallet, plugins: [custos()] })` */
export function custos(options: CustosPluginOptions = {}): CustosPlugin {
  return new CustosPlugin(options);
}

// ---------------------------------------------------------------- guard mode

/** The parts of @goat-sdk/wallet-evm's EVMTransaction the guard reads. */
export interface EVMTransactionLike {
  to: string;
  data?: `0x${string}`;
  value?: bigint;
  functionName?: string;
  args?: unknown[];
  abi?: unknown;
  options?: unknown;
  /** EIP-7702. A transaction that has one is never sent on a Custos ALLOW: it is held as UNCHECKED. */
  authorizationList?: unknown;
  type?: unknown;
}

/** Structural type of an EVM wallet client (EVMWalletClient, ViemEVMWalletClient, smart wallet clients). */
export interface GuardableEVMWallet {
  getAddress(): string;
  getChain(): { type: string; id?: number };
  sendTransaction(transaction: never): Promise<{ hash: string }>;
  signMessage?(message: never): Promise<{ signature: string }>;
  signTypedData?(data: never): Promise<{ signature: string }>;
}

export interface WalletGuardOptions extends CustosClientOptions {
  /** Must ask a human. Without it, WARN and UNCHECKED are held: nothing is signed or sent. `outcome.kind` is "transaction" or "signature". */
  confirm?: ConfirmFn;
  onOutcome?: (outcome: CheckOutcome) => void;
}

const GUARDED = Symbol.for("custosprotocol.goat.guarded");

async function calldata(tx: EVMTransactionLike): Promise<string | null> {
  if (tx.abi === undefined && tx.functionName === undefined) return tx.data ?? "0x";
  if (!tx.abi || !tx.functionName) return null;
  try {
    // viem is already installed with every GOAT EVM wallet. It is only loaded here.
    const viem = (await import("viem")) as { encodeFunctionData: (p: { abi: unknown; functionName: string; args?: unknown[] }) => string };
    return viem.encodeFunctionData({ abi: tx.abi, functionName: tx.functionName, args: tx.args ?? [] });
  } catch {
    return null;
  }
}

async function toCheckInput(wallet: GuardableEVMWallet, tx: EVMTransactionLike): Promise<unknown> {
  let chainId: number | undefined;
  let from: string | undefined;
  try {
    const chain = wallet.getChain();
    chainId = chain.type === "evm" ? chain.id : undefined;
    from = wallet.getAddress();
  } catch {
    return { unreadable: true };
  }
  const data = await calldata(tx);
  if (data === null || chainId === undefined) return { unreadable: true };
  // Some wallets take extra viem fields at the top level and some under `options`.
  const delegated = carriesAuthorization(tx) || carriesAuthorization(tx.options);
  return { chainId, from, to: tx.to, data, value: tx.value ?? 0n, ...(delegated && { authorizationList: "present" }) };
}

async function guardSign(client: CustosClient, wallet: GuardableEVMWallet, request: { typedData: unknown } | { message: unknown }, options: WalletGuardOptions): Promise<CheckOutcome> {
  let input: unknown = { unreadable: true };
  try {
    const chain = wallet.getChain();
    if (chain.type === "evm" && chain.id !== undefined) input = { chainId: chain.id, from: wallet.getAddress(), ...request };
  } catch {
    // No chain or address: unreadable, so UNCHECKED.
  }
  return guardSignature(client, input, { confirm: options.confirm, onOutcome: options.onOutcome });
}

async function guardOne(client: CustosClient, wallet: GuardableEVMWallet, tx: EVMTransactionLike, options: WalletGuardOptions): Promise<CheckOutcome> {
  return guardTransaction(client, await toCheckInput(wallet, tx), { confirm: options.confirm, onOutcome: options.onOutcome });
}

/**
 * Guard mode: every `sendTransaction` (and `sendBatchOfTransactions` on smart wallets), `signTypedData`, and
 * `signMessage` on this wallet instance is checked by Custos first. BLOCK throws CustosGuardError and nothing is signed
 * or sent. WARN and UNCHECKED throw unless `confirm` resolves to exactly true. ALLOW calls the original method, so the
 * wallet behaves as before. Permits, Permit2, and x402 authorizations are never better than WARN, so without `confirm`
 * they are held.
 *
 * It patches the instance in place (the GOAT viem wallet keeps its client in #private fields, so a Proxy would break
 * it) and returns the same object. It does not see anything signed outside this wallet instance.
 */
export function withCustosGuard<W extends GuardableEVMWallet>(wallet: W, options: WalletGuardOptions = {}): W {
  const target = wallet as W & { [GUARDED]?: true; sendBatchOfTransactions?: (txs: never[]) => Promise<{ hash: string }> };
  if (target[GUARDED]) return wallet;
  const client = createClient(options);
  const send = target.sendTransaction.bind(target) as (tx: EVMTransactionLike) => Promise<{ hash: string }>;
  Object.defineProperty(target, "sendTransaction", {
    configurable: true,
    writable: true,
    value: async (tx: EVMTransactionLike) => {
      await guardOne(client, target, tx, options);
      return send(tx);
    },
  });
  if (typeof target.sendBatchOfTransactions === "function") {
    const batch = target.sendBatchOfTransactions.bind(target) as (txs: EVMTransactionLike[]) => Promise<{ hash: string }>;
    Object.defineProperty(target, "sendBatchOfTransactions", {
      configurable: true,
      writable: true,
      value: async (txs: EVMTransactionLike[]) => {
        // Check every call first: one BLOCK, or one unconfirmed WARN/UNCHECKED, stops the whole batch.
        for (const tx of txs) await guardOne(client, target, tx, options);
        return batch(txs);
      },
    });
  }
  const patchSign = (name: "signTypedData" | "signMessage", request: (arg: unknown) => { typedData: unknown } | { message: unknown }) => {
    const method = target[name];
    if (typeof method !== "function") return;
    const original = method.bind(target) as (arg: unknown) => Promise<{ signature: string }>;
    Object.defineProperty(target, name, {
      configurable: true,
      writable: true,
      value: async (arg: unknown) => {
        await guardSign(client, target, request(arg), options);
        return original(arg);
      },
    });
  };
  patchSign("signTypedData", (typedData) => ({ typedData: typedDataFields(typedData) }));
  patchSign("signMessage", (message) => ({ message }));
  Object.defineProperty(target, GUARDED, { value: true });
  return wallet;
}

