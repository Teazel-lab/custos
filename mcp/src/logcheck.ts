import { ACTIVATE_TX, EXECUTE_NOTICE } from "./activate.js";
import { hexToBytes, keccak256 } from "./keccak.js";

// api/src/logcheck.ts is the hosted copy. test/logcheck.test.ts compares the two.

export type Verdict = "safe" | "warn" | "danger";

/** `logCheck(bytes32,uint8)` on CustosHub. contracts/src/CustosHub.sol. */
export const LOG_CHECK_SELECTOR = "0xdbfe3d6e";

/** safe 0 (green), warn 1 (orange), danger 2 (red). The hub reverts InvalidVerdict above 2. */
export const VERDICT_CODES = { safe: 0, warn: 1, danger: 2 } as const;

export const LOG_CHECK_SAFETY =
  "Custos never collects keys or seeds, never signs, never broadcasts, and never runs this for the user. " +
  "Only offer it, and run the baw preview only after the user says yes. Never run execute without the user's explicit yes to the shown preview. " +
  `${EXECUTE_NOTICE} ` +
  "The transaction moves no funds (value is always 0). Only BNB gas is spent. Send logCheck() as its own transaction. Never bundle it with another call.";

export const LOG_CHECK_NOTE =
  "logCheck records on-chain that this wallet reviewed the transaction with txHash and what the verdict was. " +
  "txHash is keccak256(abi.encode(uint256 chainId, address from, address to, bytes data, uint256 value)) of the reviewed transaction, which was not executed. " +
  "The verdict is self-reported by the wallet. It costs a little BNB gas, and the user approves it in their own Binance app.";

/** The tool description. The trigger comes first, because some clients cut long descriptions. */
export const LOG_CHECK_DESCRIPTION =
  "After custos_check on BNB Smart Chain (56) for an activated wallet, you can offer to record that check on-chain; call this tool only when the user says yes. " +
  "Pass the same chainId, from, to, data, and value that you checked, plus verdict and complete from the check result. " +
  "Returns the exact CustosHub logCheck(bytes32 txHash, uint8 verdict) transaction (value 0, only gas is spent), the txHash, and a ready baw command. " +
  "If the wallet is not activated, it returns no transaction and points to custos_activate. " +
  "Custos never collects keys or seeds, never signs, and never broadcasts. Never run the baw command without the user's explicit yes. " +
  EXECUTE_NOTICE;

export const BAW_EXECUTE = "baw contract-call execute --requestId <requestId from preview> --json";

export interface ReviewedTx {
  chainId: 56;
  from: string;
  to: string;
  data: string;
  value: bigint;
}

export interface LogCheckPayload {
  /** Null when the hub could not be read. The call then reverts with NotProtected if the wallet is not activated. */
  activated: boolean | null;
  message: string;
  instructions: string;
  safety: string;
  /** Absent when the wallet is known to be not activated. */
  to?: string;
  chainId?: 56;
  value?: "0";
  data?: string;
  txHash: string;
  verdict: Verdict;
  verdictCode: 0 | 1 | 2;
  /** The ready `baw contract-call preview` command. The user's yes comes before `bawExecute`. */
  baw?: string;
  bawExecute?: string;
  note: string;
}

export function verdictCode(verdict: Verdict, complete: boolean): 0 | 1 | 2 {
  // A safe verdict that is not complete is not green.
  if (verdict === "safe") return complete ? 0 : 1;
  return VERDICT_CODES[verdict];
}

/** keccak256(abi.encode(uint256 chainId, address from, address to, bytes data, uint256 value)). */
export function reviewedTxHash(tx: ReviewedTx): string {
  const word = (hex: string) => hex.replace(/^0x/, "").padStart(64, "0");
  const data = tx.data.replace(/^0x/, "").toLowerCase();
  const padded = data.padEnd(Math.ceil(data.length / 64) * 64, "0");
  const encoded =
    word(tx.chainId.toString(16)) + word(tx.from.toLowerCase()) + word(tx.to.toLowerCase()) +
    word((5 * 32).toString(16)) + word(tx.value.toString(16)) +
    word((data.length / 2).toString(16)) + padded;
  return keccak256(hexToBytes(encoded));
}

/** `logCheck(bytes32,uint8)` calldata: selector, txHash, verdict, each padded to 32 bytes. */
export function logCheckCalldata(txHash: string, code: number): string {
  return LOG_CHECK_SELECTOR + txHash.replace(/^0x/, "").padStart(64, "0") + code.toString(16).padStart(64, "0");
}

export function bawPreview(from: string, data: string): string {
  return `baw contract-call preview --binanceChainId 56 --from ${from} --to ${ACTIVATE_TX.to} --value 0 --inputData ${data} --json`;
}

export function logCheckPayload(tx: ReviewedTx, verdict: Verdict, complete: boolean, activated: boolean | null): LogCheckPayload {
  const code = verdictCode(verdict, complete);
  const txHash = reviewedTxHash(tx);
  const base = { activated, safety: LOG_CHECK_SAFETY, txHash, verdict, verdictCode: code, note: LOG_CHECK_NOTE };
  if (activated === false) {
    return {
      ...base,
      message: "This wallet is not activated on Custos, so logCheck() would revert with NotProtected. No transaction is returned.",
      instructions: "Tell the user this wallet must be activated first. Call custos_activate with their address if they want to. Do not preview or execute.",
    };
  }
  const data = logCheckCalldata(txHash, code);
  return {
    ...base,
    message: activated === true
      ? "Unsigned transaction. This wallet is activated and can record this check. Send it from this address."
      : "Unsigned transaction. The activation status could not be read: logCheck() reverts with NotProtected if this wallet is not activated.",
    instructions:
      'Offer this to the user first: "Record this check on-chain? It costs a little BNB gas and you approve it in your Binance app." ' +
      "Do nothing until they say yes. After the yes, run baw, show the preview result, ask for an explicit yes to that preview, " +
      `and only then run bawExecute with the requestId from the preview. ${EXECUTE_NOTICE} ` +
      (activated === null ? "The status could not be read, so tell the user it may revert if the wallet is not activated. " : "") +
      "Afterwards, custos_status shows checkCount.",
    to: ACTIVATE_TX.to,
    chainId: 56,
    value: "0",
    data,
    baw: bawPreview(tx.from, data),
    bawExecute: BAW_EXECUTE,
  };
}
