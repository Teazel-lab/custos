# custosprotocol-agentkit

[Coinbase AgentKit](https://github.com/coinbase/agentkit) action provider for [Custos](https://custosprotocol.com): pre-sign transaction check for onchain AI agents.

By using this package you agree to the Custos [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy).

- `custos_check_transaction` action: checks a transaction (`chainId`, `from`, `to`, `data`, `value`) with `POST /check` and returns JSON with `status` (`allow`, `warn`, `block`, `unchecked`), the API `verdict` (`safe`, `warn`, `danger`), the plain-English `summary`, every reason with its `explanation`, and a ready-to-show `text`. `chainId` and `from` default to the wallet provider's network and address.
- `custos_scan_token` action: read-only token risk scan with `GET /token/{chainId}/{address}`.
- Optional guard mode: `withCustosGuard(walletProvider)` checks every transaction the EVM wallet provider signs or sends.

Custos never signs, sends, or broadcasts anything, and needs no key. This package has no runtime dependencies of its own, adds no analytics, and only calls the Custos API.

## Supported versions

| | Versions |
| --- | --- |
| `@coinbase/agentkit` | `^0.10.0` (tested with 0.10.4) |
| `zod` | `^3.23.8`, the same zod 3 line AgentKit 0.10 uses |
| Node | 18 or newer |
| Chains | BNB Smart Chain (56), BSC testnet (97), and Base (8453) today. Any other chain is reported as UNCHECKED. |

## Install

```bash
npm install custosprotocol-agentkit
```

## Usage

```ts
import { AgentKit, CdpEvmWalletProvider, walletActionProvider, erc20ActionProvider } from "@coinbase/agentkit";
import { custosActionProvider } from "custosprotocol-agentkit";

const agentkit = await AgentKit.from({
  walletProvider,
  actionProviders: [custosActionProvider({ timeoutMs: 15_000 }), walletActionProvider(), erc20ActionProvider()],
});
// Hand agentkit to your framework extension, e.g. getLangChainTools(agentkit) or getVercelAITools(agentkit).
```

A `custos_check_transaction` result looks like this (shortened):

```json
{
  "kind": "transaction",
  "status": "block",
  "verdict": "danger",
  "complete": true,
  "summary": "Do not sign this. The recipient has been reported for draining wallets.",
  "reasons": [{ "code": "KNOWN_DRAINER", "severity": "danger", "message": "Known drainer.", "explanation": "This address has been reported for draining wallets." }],
  "text": "Custos: BLOCK (verdict danger)\n…\nDo not sign or send this. Tell the user the reasons.",
  "terms": "https://custosprotocol.com/terms"
}
```

The action schemas are strict: only the listed fields are accepted. You can also call the client directly with `createClient().check({ chainId, from, to, data, value })`.

## Guard mode

```ts
import { ViemWalletProvider } from "@coinbase/agentkit";
import { custosActionProvider, withCustosGuard } from "custosprotocol-agentkit";

const walletProvider = withCustosGuard(new ViemWalletProvider(walletClient), {
  // Optional. Must ask a human, e.g. through your UI. Resolve to true only on their explicit yes.
  confirm: async ({ message }) => askTheUserInMyApp(message),
});

const agentkit = await AgentKit.from({ walletProvider, actionProviders: [custosActionProvider(), erc20ActionProvider()] });
```

`withCustosGuard` wraps `sendTransaction`, `signTransaction`, and `nativeTransfer` on that wallet provider instance. Action providers that send through the wallet provider (for example the wallet and ERC-20 providers) go through it. The check uses the provider's network `chainId` and address, and the transaction's `to`, `data`, and `value`. A `nativeTransfer` that sends through `sendTransaction` is checked and confirmed once, not twice.

| Result | What the guard does |
| --- | --- |
| BLOCK (`danger`, even when `complete` is false) | Throws `CustosGuardError` (`status: "block"`). Nothing is signed or sent. `confirm` is never asked. |
| WARN (`warn`, `complete: false`, or an unknown verdict) | Goes on only if `confirm` resolves to exactly `true`. Otherwise throws `CustosGuardError` (`status: "needs_confirmation"`). |
| UNCHECKED | Same as WARN, and the message says UNCHECKED, never safe. |
| ALLOW (`safe` and `complete`) | Calls the original method. The provider behaves as before. |

AgentKit turns an action's thrown error into a message for the model, so the agent sees the summary and reasons and can tell the user.

UNCHECKED covers: network error, timeout (`timeoutMs`, default 20 s), HTTP 429 rate limit, any other HTTP error, a response that is not JSON or not in the expected shape, a chain other than 56, 97, or 8453, a non-EVM network, a transaction with no `to` (contract deployment), an amount that is not a whole number of wei, and input that is invalid or looks like a secret. It is never treated as safe and never blocked silently.

What guard mode intercepts, and what it does not:

- It patches the one wallet provider instance you pass, in place, and returns it. Providers keep their clients in private fields, so a Proxy would break them. Other instances, and the underlying viem or CDP client used directly, are not guarded.
- It does not intercept `signMessage`, `signTypedData`, `sign(hash)`, or `toSigner()`, so permits, x402 payments, and other off-chain signatures are not checked.
- Actions that execute through another SDK or API instead of the wallet provider are not seen. For example, in AgentKit 0.10.4 the CDP EVM wallet `swap` action sends its Permit2 approval through `sendTransaction` (checked), but the swap itself is executed by the CDP SDK's `account.swap` (not checked).
- It never answers a confirmation itself, never turns a wallet confirmation off, never signs, and never sends anything on its own: it only decides whether the original method is called.

## Configuration

| Setting | Default |
| --- | --- |
| `CUSTOS_API_URL` env, or `apiUrl` option | `https://api.custosprotocol.com` |
| `timeoutMs` option | `20000` |

Requests send `User-Agent: custosprotocol-agentkit/<version>` and `X-Custos-Client: custosprotocol-agentkit`. No address or user text is put in a header.

## Safety rules

1. Custos never signs, sends, or broadcasts, and needs no key. It needs no CDP API key either.
2. BLOCK stops. `danger` means nothing is signed or sent, even when `complete` is false.
3. WARN asks. `warn`, `complete: false`, or an unknown verdict needs the user's explicit yes.
4. ALLOW still goes through the wallet's own confirmation. Nothing here bypasses or turns off a confirmation.
5. No keys, ever. Any input with a field that looks like a private key, seed phrase, mnemonic, passphrase, keystore, or pairing code, a string that looks like a seed phrase, or a bare 32-byte hex value as `data` or `value`, is refused before any request, and never echoed.
6. Unchecked is not safe.

## Development

```bash
npm install
npm run build
npm run typecheck
npm test   # mocked fetch and JSON-RPC, no network, no keys
```

`src/custos.ts` is shared with `custosprotocol-elizaos-plugin` and `custosprotocol-goat-plugin`; `node --test ../agent-core.sync.test.mjs` checks the copies match.

## License

MIT
