// Compiled by test/package.test.ts against dist/index.d.ts and the real AgentKit types.
import { AgentKit, type ActionProvider, type EvmWalletProvider, ViemWalletProvider, type WalletProvider } from "@coinbase/agentkit";
import { createWalletClient, http } from "viem";
import { base } from "viem/chains";
import { CustosActionProvider, custosActionProvider, withCustosGuard, type CheckOutcome } from "custosprotocol-agentkit";

const provider: ActionProvider<WalletProvider> = custosActionProvider({ apiUrl: "http://localhost:8787", timeoutMs: 5000 });
const cls: ActionProvider = new CustosActionProvider();
const viemProvider = new ViemWalletProvider(createWalletClient({ account: "0x1111111111111111111111111111111111111111", chain: base, transport: http() }));
const guarded: ViemWalletProvider = withCustosGuard(viemProvider, {
  confirm: async ({ message }) => message.length < 0,
  onOutcome: (outcome: CheckOutcome) => void outcome.status,
});
declare const anyEvm: EvmWalletProvider;
const guardedEvm: EvmWalletProvider = withCustosGuard(anyEvm);
const kit: Promise<AgentKit> = AgentKit.from({ walletProvider: guarded, actionProviders: [provider, cls] });
export { guardedEvm, kit };
