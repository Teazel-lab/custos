import { ActionProvider, type Action, type Network, type WalletProvider } from "@coinbase/agentkit";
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

export const CHECK_ACTION = "custos_check_transaction";
export const SCAN_TOKEN_ACTION = "custos_scan_token";
export const CHECK_SIGNATURE_ACTION = "custos_check_signature";

export type CustosActionProviderOptions = CustosClientOptions;

export function createClient(options: CustosClientOptions = {}): CustosClient {
  return new CustosClient({ name: PACKAGE_NAME, version: PACKAGE_VERSION }, options);
}

const address = z.string().regex(/^0x[0-9a-fA-F]{40}$/, "a 20-byte 0x address");

/** Exactly the POST /check fields. `.strict()` rejects any other field, so nothing else (and no key) can be passed. */
export const CheckTransactionSchema = z
  .object({
    chainId: z.number().int().positive().optional().describe("Chain id: 56 (BNB Smart Chain), 97 (BSC testnet), or 8453 (Base). Defaults to the wallet's network."),
    from: address.optional().describe("Sender address. Defaults to the wallet's address."),
    to: address.describe("Recipient or contract address."),
    data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/, "even-length 0x hex").optional().describe("Calldata as 0x hex. 0x for a plain transfer."),
    value: z.string().regex(/^[0-9]+$/, "a decimal integer").optional().describe("Native amount in wei, as a decimal string. Default 0."),
  })
  .strict()
  .describe("The exact transaction to check before it is signed or sent.");

/** The POST /check-signature fields. Give typedData or message. No signature and no key can be passed. */
export const CheckSignatureSchema = z
  .object({
    chainId: z.number().int().positive().optional().describe("Chain id: 56 (BNB Smart Chain), 97 (BSC testnet), or 8453 (Base). Defaults to the wallet's network."),
    from: address.optional().describe("The wallet that would sign. Defaults to the wallet's address."),
    method: z.enum(SIGN_METHODS).optional().describe("Default: eth_signTypedData_v4 for typedData, personal_sign for message."),
    typedData: z.union([z.string(), z.record(z.unknown())]).optional().describe("EIP-712 typed data { types, domain, primaryType, message }, or the same as a JSON string."),
    message: z.string().optional().describe("The message for personal_sign or eth_sign: plain text or 0x hex."),
  })
  .strict()
  .describe("The exact message or typed data to check before it is signed.");

export const ScanTokenSchema = z
  .object({
    chainId: z.number().int().positive().describe("Chain id: 56, 97, or 8453."),
    address: address.describe("Token contract address."),
  })
  .strict()
  .describe("The token contract to scan.");

const CHECK_DESCRIPTION = `Pre-sign transaction check for onchain AI agents, by Custos.
Call it before preparing, signing, or sending any transaction, token approval, or swap, with that exact transaction.
It returns JSON with status (allow, warn, block, unchecked), the API verdict (safe, warn, danger), a plain-English summary, reasons with explanations, and text to show the user.
- block: do not send. Tell the user the reasons.
- warn or unchecked: show the reasons and wait for the user's explicit yes. Never answer for the user.
- allow: the wallet's own confirmation still applies.
It never signs or sends anything and never takes a key. Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`;

const SIGNATURE_DESCRIPTION = `Pre-sign check for a message or EIP-712 typed data, by Custos: ERC-20 Permit, Uniswap Permit2, x402 payment authorizations, marketplace orders, logins, and other messages.
A signature can move tokens without a transaction. Call it before signing any of these, with the exact request, and never with a signature.
It returns JSON with status (allow, warn, block, unchecked), the API verdict (safe, warn, danger), a plain-English summary, reasons, the decoded token, amount, spender, and deadline, and text to show the user.
- block: do not sign. Tell the user the reasons.
- warn or unchecked: show the reasons and wait for the user's explicit yes. Never answer for the user.
- allow: the wallet's own confirmation still applies.
It never signs anything and never takes a key. Custos covers BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`;

const SCAN_DESCRIPTION = `Read-only token risk scan by Custos: honeypot, mint, tax, and registry signals, a 0 to 100 risk score (higher is riskier), a plain-English summary, and reasons.
It never signs or sends anything. BNB Smart Chain (56), BSC testnet (97), and Base (8453) today.`;

const output = (outcome: Outcome): string => JSON.stringify({ ...outcome, text: formatOutcome(outcome) }, null, 2);

function walletDefaults(wallet: WalletProvider | undefined): { chainId?: string; from?: string } {
  if (!wallet) return {};
  const out: { chainId?: string; from?: string } = {};
  try {
    const network = wallet.getNetwork();
    if (network.protocolFamily === "evm" && network.chainId) out.chainId = network.chainId;
    const from = wallet.getAddress();
    if (/^0x[0-9a-fA-F]{40}$/.test(from)) out.from = from;
  } catch {
    // No defaults: the model must pass chainId and from.
  }
  return out;
}

/**
 * AgentKit action provider with the Custos check and token scan. It declares its actions directly in getActions,
 * so it needs no decorators and adds no analytics of its own.
 */
export class CustosActionProvider extends ActionProvider<WalletProvider> {
  readonly client: CustosClient;

  constructor(options: CustosActionProviderOptions = {}) {
    super("custos", []);
    this.client = createClient(options);
  }

  // The actions take chainId as a parameter, so they are offered on every network.
  supportsNetwork(_network: Network): boolean {
    return true;
  }

  override getActions(walletProvider: WalletProvider): Action[] {
    const check: Action = {
      name: CHECK_ACTION,
      description: CHECK_DESCRIPTION,
      schema: CheckTransactionSchema,
      invoke: async (args: z.infer<typeof CheckTransactionSchema>) => {
        const defaults = walletDefaults(walletProvider);
        // args are passed through as given, so the core can refuse any extra or secret-looking field.
        return output(await this.client.check({ ...args, chainId: args.chainId ?? defaults.chainId, from: args.from ?? defaults.from }));
      },
    };
    const scan: Action = {
      name: SCAN_TOKEN_ACTION,
      description: SCAN_DESCRIPTION,
      schema: ScanTokenSchema,
      invoke: async (args: z.infer<typeof ScanTokenSchema>) => output(await this.client.scanToken(args.chainId, args.address)),
    };
    const signature: Action = {
      name: CHECK_SIGNATURE_ACTION,
      description: SIGNATURE_DESCRIPTION,
      schema: CheckSignatureSchema,
      invoke: async (args: z.infer<typeof CheckSignatureSchema>) => {
        const defaults = walletDefaults(walletProvider);
        return output(await this.client.checkSignature({ ...args, chainId: args.chainId ?? defaults.chainId, from: args.from ?? defaults.from }));
      },
    };
    return [check, scan, signature];
  }
}

/** `AgentKit.from({ walletProvider, actionProviders: [custosActionProvider()] })` */
export const custosActionProvider = (options: CustosActionProviderOptions = {}): CustosActionProvider => new CustosActionProvider(options);

// ---------------------------------------------------------------- guard mode

/** The parts of viem's TransactionRequest the guard reads. */
export interface TransactionRequestLike {
  to?: string | null;
  data?: string;
  value?: bigint;
  /** EIP-7702. A transaction that has one is never sent on a Custos ALLOW: it is held as UNCHECKED. */
  authorizationList?: unknown;
  type?: unknown;
}

/** Structural type of an AgentKit EvmWalletProvider (ViemWalletProvider, CdpEvmWalletProvider, CdpSmartWalletProvider, ...). */
export interface GuardableEvmWalletProvider {
  getAddress(): string;
  getNetwork(): Network;
  sendTransaction(transaction: never): Promise<`0x${string}`>;
  signTransaction(transaction: never): Promise<`0x${string}`>;
  nativeTransfer(to: string, value: string): Promise<string>;
  signMessage?(message: never): Promise<`0x${string}`>;
  signTypedData?(typedData: never): Promise<`0x${string}`>;
}

export interface WalletGuardOptions extends CustosClientOptions {
  /** Must ask a human. Without it, WARN and UNCHECKED are held: nothing is signed or sent. `outcome.kind` is "transaction" or "signature". */
  confirm?: ConfirmFn;
  onOutcome?: (outcome: CheckOutcome) => void;
}

const GUARDED = Symbol.for("custosprotocol.agentkit.guarded");

function checkInput(wallet: GuardableEvmWalletProvider, tx: TransactionRequestLike): unknown {
  try {
    const network = wallet.getNetwork();
    if (network.protocolFamily !== "evm" || !network.chainId || !tx.to) return { unreadable: true };
    return { chainId: network.chainId, from: wallet.getAddress(), to: tx.to, data: tx.data ?? "0x", value: tx.value ?? 0n, ...(carriesAuthorization(tx) && { authorizationList: tx.authorizationList ?? "unlisted" }) };
  } catch {
    return { unreadable: true };
  }
}

function signatureInput(wallet: GuardableEvmWalletProvider, request: { typedData: unknown } | { message: unknown }): unknown {
  try {
    const network = wallet.getNetwork();
    if (network.protocolFamily !== "evm" || !network.chainId) return { unreadable: true };
    return { chainId: network.chainId, from: wallet.getAddress(), ...request };
  } catch {
    return { unreadable: true };
  }
}

const fingerprint = (to: string, value: string | bigint) => `${to.toLowerCase()}|${BigInt(value).toString()}`;

/**
 * Guard mode: `sendTransaction`, `signTransaction`, `nativeTransfer`, `signTypedData`, and `signMessage` on this wallet
 * provider instance are checked by Custos first. BLOCK throws CustosGuardError and nothing is signed or sent. WARN and
 * UNCHECKED throw unless `confirm` resolves to exactly true. ALLOW calls the original method, so the provider behaves as
 * before. Permits, Permit2, and x402 authorizations are never better than WARN, so without `confirm` they are held.
 *
 * It patches the instance in place (providers keep their clients in private fields, so a Proxy would break them)
 * and returns the same object. The signer from toSigner() calls these same methods, so what it signs is checked too,
 * except its raw sign(hash). Not intercepted: sign(hash); the legacy CDP createTrade, deployToken, deployContract,
 * deployNFT, or sendUserOperation; and anything an action does through another SDK or API (for example CDP SDK swaps
 * and spend permissions).
 */
export function withCustosGuard<W extends GuardableEvmWalletProvider>(wallet: W, options: WalletGuardOptions = {}): W {
  const target = wallet as W & { [GUARDED]?: true };
  if (target[GUARDED]) return wallet;
  const client = createClient(options);
  const guard = (tx: TransactionRequestLike) => guardTransaction(client, checkInput(target, tx), { confirm: options.confirm, onOutcome: options.onOutcome });
  // The send that a just-checked nativeTransfer makes itself is not asked about twice. The skip is a one-shot token
  // that exists only while the original nativeTransfer runs synchronously (viem and CDP providers call
  // this.sendTransaction before their first await), so no other caller's sendTransaction can use it.
  let transferToken: string | undefined;

  const send = target.sendTransaction.bind(target) as (tx: TransactionRequestLike) => Promise<`0x${string}`>;
  const sign = target.signTransaction.bind(target) as (tx: TransactionRequestLike) => Promise<`0x${string}`>;
  const transfer = target.nativeTransfer.bind(target);

  const patch = (name: string, value: unknown) => Object.defineProperty(target, name, { configurable: true, writable: true, value });

  patch("sendTransaction", async (tx: TransactionRequestLike) => {
    const key = tx.to && !carriesAuthorization(tx) && (tx.data === undefined || tx.data === "0x") ? fingerprint(tx.to, tx.value ?? 0n) : "";
    if (key && transferToken === key) {
      transferToken = undefined;
    } else {
      await guard(tx);
    }
    return send(tx);
  });
  patch("signTransaction", async (tx: TransactionRequestLike) => {
    await guard(tx);
    return sign(tx);
  });
  patch("nativeTransfer", async (to: string, value: string) => {
    let amount: bigint;
    try {
      amount = BigInt(value);
    } catch {
      amount = -1n;
    }
    await guard(amount < 0n ? { to: null } : { to, value: amount });
    let pending: Promise<string>;
    transferToken = fingerprint(to, amount);
    try {
      pending = transfer(to, value);
    } finally {
      // Cleared before anything else can run: a provider that awaits before sending is simply checked again.
      transferToken = undefined;
    }
    return pending;
  });
  const guardSign = (request: { typedData: unknown } | { message: unknown }) =>
    guardSignature(client, signatureInput(target, request), { confirm: options.confirm, onOutcome: options.onOutcome });
  if (typeof target.signTypedData === "function") {
    const signTypedData = target.signTypedData.bind(target) as (typedData: unknown) => Promise<`0x${string}`>;
    patch("signTypedData", async (typedData: unknown) => {
      await guardSign({ typedData: typedDataFields(typedData) });
      return signTypedData(typedData);
    });
  }
  if (typeof target.signMessage === "function") {
    const signMessage = target.signMessage.bind(target) as (message: unknown) => Promise<`0x${string}`>;
    patch("signMessage", async (message: unknown) => {
      await guardSign({ message });
      return signMessage(message);
    });
  }
  Object.defineProperty(target, GUARDED, { value: true });
  return wallet;
}
