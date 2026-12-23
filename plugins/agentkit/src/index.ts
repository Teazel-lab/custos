import { ActionProvider, type Action, type Network, type WalletProvider } from "@coinbase/agentkit";
import { z } from "zod";
import {
  carriesAuthorization,
  CustosClient,
  formatOutcome,
  guardTransaction,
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
    return [check, scan];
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
}

export interface WalletGuardOptions extends CustosClientOptions {
  /** Must ask a human. Without it, WARN and UNCHECKED are held: nothing is signed or sent. */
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

const fingerprint = (to: string, value: string | bigint) => `${to.toLowerCase()}|${BigInt(value).toString()}`;

/**
 * Guard mode: `sendTransaction`, `signTransaction`, and `nativeTransfer` on this wallet provider instance are
 * checked by Custos first. BLOCK throws CustosGuardError and nothing is signed or sent. WARN and UNCHECKED throw
 * unless `confirm` resolves to exactly true. ALLOW calls the original method, so the provider behaves as before.
 *
 * It patches the instance in place (providers keep their clients in private fields, so a Proxy would break them)
 * and returns the same object. It does not intercept anything else: not signMessage, signTypedData, or sign(hash);
 * not toSigner(), which can sign and send onchain transactions (Clanker deploys through it); not the legacy CDP
 * createTrade, deployToken, deployContract, deployNFT, or sendUserOperation; and not anything an action does through
 * another SDK or API (for example CDP SDK swaps and spend permissions, or x402 payments).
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
  Object.defineProperty(target, GUARDED, { value: true });
  return wallet;
}
