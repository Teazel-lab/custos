// Compiled by test/package.test.ts against dist/index.d.ts and the real GOAT types.
import { PluginBase, getTools, type ToolBase } from "@goat-sdk/core";
import type { EVMWalletClient } from "@goat-sdk/wallet-evm";
import { ViemEVMWalletClient } from "@goat-sdk/wallet-viem";
import { createWalletClient, http } from "viem";
import { bsc } from "viem/chains";
import { CustosPlugin, custos, withCustosGuard, type CheckOutcome } from "custosprotocol-goat-plugin";

const plugin: PluginBase = custos({ apiUrl: "http://localhost:8787", timeoutMs: 5000 });
const cls: PluginBase = new CustosPlugin();
const viemWallet = new ViemEVMWalletClient(createWalletClient({ account: "0x1111111111111111111111111111111111111111", chain: bsc, transport: http() }));
const guarded: ViemEVMWalletClient = withCustosGuard(viemWallet, {
  confirm: async ({ message }) => message.length < 0,
  onOutcome: (outcome: CheckOutcome) => void outcome.status,
});
declare const anyEvm: EVMWalletClient;
const guardedEvm: EVMWalletClient = withCustosGuard(anyEvm);
const tools: Promise<ToolBase[]> = getTools({ wallet: guarded, plugins: [plugin, cls] });
export { guardedEvm, tools };
