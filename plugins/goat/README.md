# custosprotocol-goat-plugin

[GOAT SDK](https://github.com/goat-sdk/goat) plugin for [Custos](https://custosprotocol.com): pre-sign transaction check for onchain AI agents.

By using this package you agree to the Custos [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy).

- `custos_check_transaction` tool: checks a transaction (`chainId`, `from`, `to`, `data`, `value`) with `POST /check` and returns `status` (`allow`, `warn`, `block`, `unchecked`), the API `verdict` (`safe`, `warn`, `danger`), the plain-English `summary`, every reason with its `explanation`, and a ready-to-show `text`. `chainId` and `from` default to the wallet's chain and address.
- `custos_scan_token` tool: read-only token risk scan with `GET /token/{chainId}/{address}`.
- `custos_check_signature` tool: checks EIP-712 typed data or a message with `POST /check-signature` before it is signed, and also returns the decoded token, amount, spender, and deadline.
- Optional guard mode: `withCustosGuard(wallet)` checks calls to the EVM wallet's `sendTransaction` (and `sendBatchOfTransactions` on smart wallet clients), `signTypedData`, and `signMessage`. Plugins that send or sign another way are not checked: see below.

Custos never signs, sends, or broadcasts anything, and needs no wallet key. This package has no runtime dependencies of its own and only calls the Custos API. The Custos API refuses transaction and signature checks without a Custos API key, and this package does not send one yet, so those checks come back as UNCHECKED on the hosted API. Token scans need no key.

## Supported versions

| | Versions |
| --- | --- |
| `@goat-sdk/core` | `^0.5.0` (tested with 0.5.0) |
| `@goat-sdk/wallet-evm` / `wallet-viem` | tested with 0.3.0, for guard mode |
| `zod` | `^3.22.0` (GOAT uses zod 3) |
| `viem` | `^2.0.0`, optional; only guard mode loads it, to encode `abi` + `functionName` calls |
| Node | 18 or newer |
| Chains | BNB Smart Chain (56), BSC testnet (97), and Base (8453) today. Any other chain is reported as UNCHECKED. |

## Install

```bash
npm install custosprotocol-goat-plugin
```

## Usage

```ts
import { getOnChainTools } from "@goat-sdk/adapter-vercel-ai";
import { viem } from "@goat-sdk/wallet-viem";
import { custos } from "custosprotocol-goat-plugin";

const tools = await getOnChainTools({
  wallet: viem(walletClient),
  plugins: [custos({ timeoutMs: 15_000 }), /* your other plugins */],
});
```

A `custos_check_transaction` result looks like this (shortened):

```json
{
  "kind": "transaction",
  "status": "warn",
  "verdict": "warn",
  "complete": true,
  "summary": "Be careful: this approves an unlimited amount.",
  "reasons": [{ "code": "UNLIMITED_APPROVAL", "severity": "warn", "message": "Unlimited approval.", "explanation": "The spender could move all of this token from your wallet." }],
  "text": "Custos: WARN (verdict warn)\n…\nShow these reasons to the user and wait for their explicit yes before going on. Do not proceed on your own.",
  "terms": "https://custosprotocol.com/terms"
}
```

The tool schemas are strict: only the listed fields are accepted. You can also call the client directly with `createClient().check({ chainId, from, to, data, value })` or `createClient().checkSignature({ chainId, from, typedData })`.

## Guard mode

```ts
import { viem } from "@goat-sdk/wallet-viem";
import { custos, withCustosGuard } from "custosprotocol-goat-plugin";

const wallet = withCustosGuard(viem(walletClient), {
  // Optional. Must ask a human, e.g. through your UI. Resolve to true only on their explicit yes.
  confirm: async ({ message }) => askTheUserInMyApp(message),
});

const tools = await getOnChainTools({ wallet, plugins: [custos(), erc20({ tokens: [USDC] })] });
```

`withCustosGuard` wraps `sendTransaction` (and `sendBatchOfTransactions` on smart wallet clients) on that wallet instance. Every GOAT EVM tool that sends through the wallet goes through it, including the wallet's own `sendToken` and `approve`. The check uses the wallet's chain and address, `to`, `value`, and `data`, or the calldata encoded from `abi` + `functionName` + `args`.

| Result | What the guard does |
| --- | --- |
| BLOCK (`danger`, even when `complete` is false) | Throws `CustosGuardError` (`status: "block"`). Nothing is sent. `confirm` is never asked. |
| WARN (`warn`, `complete: false`, or an unknown verdict) | Sends only if `confirm` resolves to exactly `true`. Otherwise throws `CustosGuardError` (`status: "needs_confirmation"`). |
| UNCHECKED | Same as WARN, and the message says UNCHECKED, never safe. |
| ALLOW (`safe` and `complete`) | Calls the original `sendTransaction`. The wallet behaves as before. |

The error message carries the summary and reasons, so the agent can tell the user. In a batch, one BLOCK or one unconfirmed WARN/UNCHECKED stops the whole batch.

UNCHECKED covers: network error, timeout (`timeoutMs`, default 20 s), HTTP 429 rate limit, any other HTTP error, a response that is not JSON or not in the expected shape, a chain other than 56, 97, or 8453, a non-EVM wallet, a call whose calldata cannot be encoded (or `viem` is missing), and input that is invalid or looks like a secret. It is never treated as safe and never blocked silently.

What guard mode intercepts, and what it does not:

- It patches the one wallet instance you pass, in place, and returns it. GOAT's viem wallet keeps its client in private fields, so a Proxy would break it. Other wallet instances, and the underlying viem `walletClient` used directly, are not guarded.
- `signTypedData` and `signMessage` are checked with `POST /check-signature` before the wallet signs, with the same table and the same `confirm` function (`outcome.kind` is `"signature"`). Permits, Permit2 allowances, and x402 payment authorizations are never better than WARN, so without a `confirm` function they are held. A message of exactly 32 bytes is not sent to Custos, because it is the size of a private key: it is UNCHECKED.
- A plugin that signs with its own client or calls a third-party API that executes a trade server-side is not seen.
- It never answers a confirmation itself, never turns a wallet confirmation off, never signs, and never sends anything on its own: it only decides whether the original `sendTransaction` is called.

## Configuration

| Setting | Default |
| --- | --- |
| `CUSTOS_API_URL` env, or `apiUrl` option | `https://api.custosprotocol.com` |
| `timeoutMs` option | `20000` |

`CUSTOS_API_URL` must be a trusted HTTPS endpoint (http is accepted only on `localhost`; anything else gives UNCHECKED and sends nothing). Its answers decide what is stopped or allowed, and its error text is shown to the agent (shortened, on one line, with control characters removed).

Requests send `User-Agent: custosprotocol-goat-plugin/<version>` and `X-Custos-Client: custosprotocol-goat-plugin`. No address or user text is put in a header.

## Safety rules

1. Custos never signs, sends, or broadcasts, and needs no wallet key.
2. BLOCK stops. `danger` means nothing is sent, even when `complete` is false.
3. WARN asks. `warn`, `complete: false`, or an unknown verdict needs the user's explicit yes.
4. ALLOW still goes through the wallet's own confirmation. Nothing here bypasses or turns off a confirmation.
5. No keys, ever. Any input with a field that looks like a private key, seed phrase, mnemonic, passphrase, keystore, or pairing code, a string that looks like a seed phrase, or a bare 32-byte hex value as `data` or `value`, is refused before any request, and never echoed. This means real calldata of exactly 32 bytes is also refused and reported as UNCHECKED: it fails closed.
6. Unchecked is not safe.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test   # mocked fetch and a mocked JSON-RPC transport, no network, no keys
```

`src/custos.ts` is shared with `custosprotocol-elizaos-plugin` and `custosprotocol-agentkit`; `node --test ../agent-core.sync.test.mjs` checks the copies match.

## License

MIT
