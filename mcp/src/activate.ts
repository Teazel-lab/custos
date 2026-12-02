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
    preview: "baw contract-call preview --binanceChainId 56 --from <agentic-wallet-address> --to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 --value 0 --inputData 0x0f15f4c0 --json",
    execute: "baw contract-call execute --requestId <requestId from preview> --json",
    instructions:
      "Binance Agentic Wallet CLI. Developer mode must be enabled in the Binance app. " +
      "--from is the Agentic Wallet address. Do not pass --gasLimit unless the owner asks for it. " +
      "Preview first and show the owner the result. Execute only after the owner gives an explicit yes to that preview. The owner confirms in the Binance app.",
  },
  browser: {
    url: "https://custosprotocol.com/activate",
    instructions: "MetaMask or another Web3 wallet in the browser. The owner connects, presses the button, and confirms in the wallet.",
  },
};

/** The tool description. The trigger phrases come first, because some clients cut long descriptions. */
export const ACTIVATE_DESCRIPTION =
  `When the user types "custos activate", "activate custos", or "/custos activate", call this tool immediately. ` +
  "Do not ask for permission first: the call is read-only. Then follow instructions in the result. " +
  "Returns the unsigned CustosHub activate() transaction for BNB Smart Chain (56), and the two ways the owner can confirm it. " +
  "Pass address, the wallet the user is connected with, to check first whether it is already activated. If you do not know it, call without it. " +
  "Custos never collects keys or seeds, never signs, and never broadcasts. The owner must confirm in their own wallet. " +
  "Never bundle activate() with another transaction.";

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
  /** What the chatbot does next. */
  instructions: string;
  safety: string;
  status?: StatusResult;
  transaction?: typeof ACTIVATE_TX;
  options?: typeof ACTIVATE_OPTIONS;
}

export function activation(status?: StatusResult): Activation {
  if (status?.isProtected === true) {
    return {
      activated: true,
      message: "Already activated. No transaction is needed.",
      instructions: "Tell the user this wallet is already activated. There is nothing to confirm.",
      safety: ACTIVATE_SAFETY,
      status,
    };
  }
  return {
    activated: status?.isProtected ?? null,
    message: payloadMessage(status),
    instructions: walkthrough(status),
    safety: ACTIVATE_SAFETY,
    ...(status ? { status } : {}),
    transaction: ACTIVATE_TX,
    options: ACTIVATE_OPTIONS,
  };
}

function walkthrough(status?: StatusResult): string {
  if (!status) {
    return "Do not stall. Use the wallet address the user is connected with. If you do not know it, ask for it now. " +
      "Then call custos_activate again with address, immediately and without asking permission. The call is read-only.";
  }
  if (status.isProtected === null || status.hasAgentId === null) {
    return "Tell the user the status could not be read, and call custos_activate again with the same address. Do not execute anything until the status is known.";
  }
  if (!status.hasAgentId) {
    return "Tell the user this wallet needs a Binance Agent ID first. If they hold one in another wallet, ask for that address and call custos_activate again. Do not preview or execute.";
  }
  return "Walk the user through it now. Tell them the wallet has an Agent ID and is not activated yet. " +
    "For a Binance Agentic Wallet, present options.agenticWallet.preview with their address as --from, and show the preview result. " +
    "Ask for an explicit yes. Never execute without it. Then use options.agenticWallet.execute with the requestId from the preview, and the user confirms in the Binance app. " +
    "For any other wallet, or if you cannot run commands, give them https://custosprotocol.com/activate. " +
    "Afterwards, call custos_status to confirm.";
}

function payloadMessage(status?: StatusResult): string {
  if (!status) return "Unsigned transaction. No address was given, so nothing was checked. The wallet that sends it must hold a Binance Agent ID.";
  if (status.isProtected === null || status.hasAgentId === null) {
    return "Unsigned transaction. An on-chain read failed, so it is not known whether this wallet can activate. Call custos_status again before sending it.";
  }
  if (!status.hasAgentId) return "Do not send this yet. The wallet has no Binance Agent ID, so the transaction would revert.";
  return "Unsigned transaction. This wallet can activate. Send it from this address.";
}
