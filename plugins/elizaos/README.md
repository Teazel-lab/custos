# custosprotocol-elizaos-plugin

[ElizaOS](https://github.com/elizaOS/eliza) plugin for [Custos](https://custosprotocol.com): pre-sign transaction check for onchain AI agents.

By using this package you agree to the Custos [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy).

- `CUSTOS_CHECK` action: checks a transaction (`chainId`, `from`, `to`, `data`, `value`) with `POST /check` and returns ALLOW, WARN, BLOCK, or UNCHECKED, the plain-English `summary`, and every reason with its `explanation`.
- `CUSTOS_CHECK_SIGNATURE` action: checks EIP-712 typed data or a message (`chainId`, `from`, `method`, and `typedData` or `message`) with `POST /check-signature` before it is signed, and also returns the decoded token, amount, spender, and deadline.
- `CUSTOS_SCAN_TOKEN` action: read-only token risk scan with `GET /token/{chainId}/{address}`.
- `CUSTOS_SAFETY` provider: the pre-sign rules, as static text for the model. It makes no request.
- Optional guard mode: wraps other actions so they run only after a Custos check.

Custos never signs, sends, or broadcasts anything, and needs no wallet key. This package has no runtime dependencies and only calls the Custos API. The Custos API refuses transaction and signature checks without a Custos API key, and this package does not send one yet, so those checks come back as UNCHECKED on the hosted API. Token scans need no key.

## Supported versions

| | Versions |
| --- | --- |
| `@elizaos/core` | `^1.7.0` (tested with 1.7.2) and `^2.0.0` (tested with 2.0.5). The test suite compiles the source and the built types against both. |
| Node | 18 or newer for this package. ElizaOS 2 itself needs Node 24 or newer. |
| Chains | BNB Smart Chain (56), BSC testnet (97), and Base (8453) today. Any other chain is reported as UNCHECKED. |

On ElizaOS 2 the actions declare `parameters`, so the planner passes the transaction fields directly. On ElizaOS 1 the action reads them from `options.transaction`, `message.content.transaction`, `message.content`, or a JSON object in the message text. It never guesses a transaction from free text, because a made-up address would give a meaningless verdict; when it cannot find one it asks for the exact fields.

## Install

```bash
npm install custosprotocol-elizaos-plugin
```

## Usage

In a character file:

```json
{
  "name": "my-agent",
  "plugins": ["@elizaos/plugin-sql", "custosprotocol-elizaos-plugin"]
}
```

Or in code:

```ts
import { createCustosPlugin } from "custosprotocol-elizaos-plugin";

export const character = {
  name: "my-agent",
  plugins: [createCustosPlugin({ timeoutMs: 15_000 })],
};
```

The agent can then answer "check this before I sign: `{"chainId":56,"from":"0x…","to":"0x…","data":"0x095ea7b3…","value":"0"}`" with, for example:

```text
Custos: WARN (verdict warn)
Be careful: this approves an unlimited amount.
- [warn] Unlimited approval. The spender could move all of this token from your wallet.
Show these reasons to the user and wait for their explicit yes before going on. Do not proceed on your own.
Custos Terms: https://custosprotocol.com/terms
```

The action result has `values.custosStatus` (`allow`, `warn`, `block`, `unchecked`), `values.custosVerdict` (the API value `safe`, `warn`, `danger`, or `null`), and the full outcome in `data.outcome`. You can also call the client directly:

```ts
import { createClient } from "custosprotocol-elizaos-plugin";

const outcome = await createClient().check({ chainId: 56, from, to, data, value: "0" });
// outcome.status, outcome.verdict, outcome.summary, outcome.reasons[].explanation
```

## Guard mode

`withCustosGuard(action, options)` returns a copy of a wallet action whose handler first checks the transaction with Custos. `guardPluginActions(plugin, options)` does the same for some or all actions of another plugin. You supply `getTransaction`, which reads the exact transaction the action is about to sign from its parameters or message, because only the wallet plugin knows how it builds it.

```ts
import { guardPluginActions } from "custosprotocol-elizaos-plugin";
import { myWalletPlugin } from "./my-wallet-plugin";

const guardedWallet = guardPluginActions(myWalletPlugin, {
  actions: ["SEND_TOKENS"],
  // Read the exact transaction the action will sign. Field names depend on the wallet plugin.
  getTransaction: ({ options }) => {
    const p = (options as { parameters?: { chainId?: number; from?: string; to?: string; data?: string; value?: string } })?.parameters;
    if (!p?.chainId || !p.from || !p.to) return null; // unknown -> UNCHECKED, held
    return { chainId: p.chainId, from: p.from, to: p.to, data: p.data ?? "0x", value: p.value ?? "0" };
  },
  // Optional. Must ask a human, e.g. through your UI. Resolve to true only on their explicit yes.
  confirm: async ({ message }) => askTheUserInMyApp(message),
});

export const character = { name: "my-agent", plugins: [guardedWallet, "custosprotocol-elizaos-plugin"] };
```

For an action that signs a message or typed data (a permit, Permit2, an x402 payment, a login), supply `getSignature` as well or instead. It returns `{ chainId, from, typedData }` or `{ chainId, from, message }`, and the guard checks it with `POST /check-signature` under the same rules:

```ts
const guardedPermit = withCustosGuard(signPermitAction, {
  getSignature: ({ options }) => readTypedDataFromParameters(options), // null -> UNCHECKED, held
  confirm: async ({ message }) => askTheUserInMyApp(message),
});
```

Permits, Permit2 allowances, and x402 payment authorizations are never better than WARN, so without a `confirm` function they are held. Each extractor you set must account for its part of the action, so adding `getSignature` never loosens what `getTransaction` guards:

| An extractor returns | Meaning |
| --- | --- |
| a request | It is checked. With both extractors, both requests are checked, and each needs its own yes on WARN or UNCHECKED. |
| `null` or `undefined`, or it throws | The request cannot be known. That part is UNCHECKED and held, even when the other extractor returned a request that is safe. |
| `NOTHING_TO_CHECK` | You are sure that this action sends no transaction (from `getTransaction`) or signs no message (from `getSignature`). That part is skipped. |

When nothing is left to check, because every extractor you set returned `NOTHING_TO_CHECK`, the action is UNCHECKED too. Return it only when you know, never as a fallback:

```ts
import { guardPluginActions, NOTHING_TO_CHECK } from "custosprotocol-elizaos-plugin";

const guarded = guardPluginActions(myWalletPlugin, {
  actions: ["SEND_TOKENS", "SIGN_PERMIT"],
  getTransaction: ({ actionName, options }) => (actionName === "SIGN_PERMIT" ? NOTHING_TO_CHECK : readTransaction(options)),
  getSignature: ({ actionName, options }) => (actionName === "SEND_TOKENS" ? NOTHING_TO_CHECK : readTypedData(options)),
});
```

Some wallet actions work out the transaction inside their handler. For example, `EVM_TRANSFER` in `@elizaos/plugin-evm` 1.0.13 asks the model for the recipient and amount after its handler starts, so nothing outside can read them first. For such an action `getTransaction` can only return `null`, and the guard then holds it as UNCHECKED unless your `confirm` gets the user's yes. For full checks, use a wallet action that takes the transaction as parameters, or have the agent call `CUSTOS_CHECK` first (the `CUSTOS_SAFETY` provider tells it to; models usually comply, but that is not enforced).

| Result | What the guard does |
| --- | --- |
| BLOCK (`danger`, even when `complete` is false) | The wrapped handler is not called. The agent gets `success: false` with the reasons. `confirm` is never asked. |
| WARN (`warn`, `complete: false`, or an unknown verdict) | The handler runs only if `confirm` resolves to exactly `true`. Without `confirm`, it is held. |
| UNCHECKED | Same as WARN, and the text says UNCHECKED, never safe. |
| ALLOW (`safe` and `complete`) | The handler runs. The wallet's own confirmation, if any, still applies. |

UNCHECKED covers: network error, timeout (`timeoutMs`, default 20 s), HTTP 429 rate limit, any other HTTP error, a response that is not JSON or not in the expected shape, a chain other than 56, 97, or 8453, input that is invalid or looks like a secret, and a `getTransaction` or `getSignature` that throws or returns `null`, or an action for which nothing is left to check. Each is reported to the user as unchecked. It is never treated as safe and never blocked silently.

What guard mode intercepts, and what it does not:

- It intercepts only the handlers of the actions you wrap, and only checks what `getTransaction` and `getSignature` return. It does not see calldata the wallet plugin builds internally after its handler starts (swaps, bridges, routers). For those, return the closest transaction you know (for example the token approval) and treat the result as partial.
- It does not see other plugins, services, or code that sign directly, message or typed-data signatures (`permit`, x402) that `getSignature` does not return, or anything sent outside ElizaOS actions.
- It never answers a confirmation itself, never turns a wallet confirmation off, never signs, and never sends. A user message such as "yes" in chat is not a confirmation: only your `confirm` function is, and it must ask a human.

## Configuration

| Setting | Default |
| --- | --- |
| `CUSTOS_API_URL` env, or `apiUrl` option | `https://api.custosprotocol.com` |
| `timeoutMs` option | `20000` |

`CUSTOS_API_URL` must be a trusted HTTPS endpoint (http is accepted only on `localhost`; anything else gives UNCHECKED and sends nothing). Its answers decide what is stopped or allowed, and its error text is shown to the agent (shortened, on one line, with control characters removed).

Requests send `User-Agent: custosprotocol-elizaos-plugin/<version>` and `X-Custos-Client: custosprotocol-elizaos-plugin`. No address or user text is put in a header.

## Safety rules

1. Custos never signs, sends, or broadcasts, and needs no wallet key.
2. BLOCK stops. `danger` means the action is not started, even when `complete` is false.
3. WARN asks. `warn`, `complete: false`, or an unknown verdict needs the user's explicit yes.
4. ALLOW still goes through the wallet's own confirmation. Nothing here bypasses or turns off a confirmation.
5. No keys, ever. Any input with a field that looks like a private key, seed phrase, mnemonic, passphrase, keystore, or pairing code, a string that looks like a seed phrase, or a bare 32-byte hex value as `data` or `value`, is refused before any request, and never echoed. This means real calldata of exactly 32 bytes is also refused and reported as UNCHECKED: it fails closed.
6. Unchecked is not safe.

## Development

```bash
npm install
npm run build
npm run typecheck   # ElizaOS 2.0.5 and 1.7.2 types
npm test            # mocked fetch, no network
```

`src/custos.ts` is shared with `custosprotocol-goat-plugin` and `custosprotocol-agentkit`; `node --test ../agent-core.sync.test.mjs` checks the copies match.

## License

MIT
