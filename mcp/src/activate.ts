import type { StatusResult } from "./api.js";

// api/src/activate.ts is the hosted copy. test/activate.test.ts compares the two.

/** The unsigned `activate()` call on CustosHub. */
export const ACTIVATE_TX = {
  chainId: 56,
  to: "0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945",
  data: "0x0f15f4c0",
  value: "0x0",
} as const;

export const ACTIVATE_OPTIONS = {
  agenticWallet: {
    preview: "baw contract-call preview",
    execute: "baw contract-call execute",
    instructions:
      "Binance Agentic Wallet CLI. Developer mode must be enabled in the Binance app. " +
      "Run baw contract-call --help for the flags, and pass chainId, to, data, and value exactly as in transaction. " +
      "Preview first and show the owner the result. Execute only after the owner agrees. The owner confirms in the Binance app.",
  },
  browser: {
    url: "https://custosprotocol.com/activate",
    instructions: "MetaMask or another Web3 wallet in the browser. The owner connects, presses the button, and confirms in the wallet.",
  },
};

export const ACTIVATE_SAFETY =
  "Custos never collects keys or seeds and never signs. The owner must confirm this transaction in their own wallet. " +
  "Send activate() as its own transaction. Never bundle it with another call.";

export const ACTIVATION_HINT =
  "This wallet holds a Binance Agent ID but is not activated on Custos. Call custos_activate for the unsigned transaction. " +
  "This is optional and does not change the verdict.";

export interface Activation {
  /** Null when no address was given, or when the hub could not be read. */
  activated: boolean | null;
  message: string;
  safety: string;
  status?: StatusResult;
  transaction?: typeof ACTIVATE_TX;
  options?: typeof ACTIVATE_OPTIONS;
}

export function activation(status?: StatusResult): Activation {
  if (status?.isProtected === true) {
    return { activated: true, message: "Already activated. No transaction is needed.", safety: ACTIVATE_SAFETY, status };
  }
  return {
    activated: status?.isProtected ?? null,
    message: payloadMessage(status),
    safety: ACTIVATE_SAFETY,
    ...(status ? { status } : {}),
    transaction: ACTIVATE_TX,
    options: ACTIVATE_OPTIONS,
  };
}

function payloadMessage(status?: StatusResult): string {
  if (!status) return "Unsigned transaction. No address was given, so nothing was checked. The wallet that sends it must hold a Binance Agent ID.";
  if (status.isProtected === null || status.hasAgentId === null) {
    return "Unsigned transaction. An on-chain read failed, so it is not known whether this wallet can activate. Call custos_status again before sending it.";
  }
  if (!status.hasAgentId) return "Do not send this yet. The wallet has no Binance Agent ID, so the transaction would revert.";
  return "Unsigned transaction. This wallet can activate. Send it from this address.";
}
