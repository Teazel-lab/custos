// Compiled by test/package.test.ts against dist/index.d.ts, once with ElizaOS 2 and once with ElizaOS 1 types.
import type { Action, Plugin } from "@elizaos/core";
import custosPlugin, { createCustosPlugin, guardPluginActions, NOTHING_TO_CHECK, withCustosGuard, type CheckOutcome } from "custosprotocol-elizaos-plugin";

const plugin: Plugin = custosPlugin;
const configured: Plugin = createCustosPlugin({ apiUrl: "http://localhost:8787", timeoutMs: 5000 });
const action: Action = configured.actions![0]!;
const guarded: Action = withCustosGuard(action, {
  getTransaction: ({ options }) => (options ? { chainId: 56, from: "0x1", to: "0x2" } : null),
  getSignature: ({ options }) => (options ? NOTHING_TO_CHECK : null),
  confirm: async ({ message }) => message.length < 0,
  onOutcome: (outcome: CheckOutcome) => void outcome.status,
});
const wrapped: Plugin = guardPluginActions(plugin, { getTransaction: () => null, actions: ["SEND_TOKENS"] });
export { guarded, wrapped };
