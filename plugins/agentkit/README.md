# custosprotocol-agentkit

[Coinbase AgentKit](https://github.com/coinbase/agentkit) action provider for [Custos](https://custosprotocol.com): pre-sign transaction check for onchain AI agents.

By using this package you agree to the Custos [Terms of Use](https://custosprotocol.com/terms) and [Privacy Policy](https://custosprotocol.com/privacy).

- `custos_check_transaction` action: checks a transaction (`chainId`, `from`, `to`, `data`, `value`) with `POST /check` and returns JSON with `status` (`allow`, `warn`, `block`, `unchecked`), the API `verdict` (`safe`, `warn`, `danger`), the plain-English `summary`, every reason with its `explanation`, and a ready-to-show `text`. `chainId` and `from` default to the wallet provider's network and address.
- `custos_scan_token` action: read-only token risk scan with `GET /token/{chainId}/{address}`.
- `custos_check_signature` action: checks EIP-712 typed data or a message with `POST /check-signature` before it is signed, and also returns the decoded token, amount, spender, and deadline.
- Optional guard mode: `withCustosGuard(walletProvider)` checks calls to the EVM wallet provider's `sendTransaction`, `signTransaction`, `nativeTransfer`, `signTypedData`, and `signMessage`. It does not cover every way AgentKit can send a transaction: see [what guard mode does not intercept](#what-guard-mode-does-not-intercept).

Custos never signs, sends, or broadcasts anything, and needs no wallet key. This package has no runtime dependencies of its own, adds no analytics, and only calls the Custos API. The Custos API refuses transaction and signature checks without a Custos API key, and this package does not send one yet, so those checks come back as UNCHECKED on the hosted API. Token scans need no key.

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

The action schemas are strict: only the listed fields are accepted. You can also call the client directly with `createClient().check({ chainId, from, to, data, value })` or `createClient().checkSignature({ chainId, from, typedData })`.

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

`withCustosGuard` wraps `sendTransaction`, `signTransaction`, and `nativeTransfer` on that wallet provider instance. Action providers that send through the wallet provider (for example the wallet and ERC-20 providers) go through it. The check uses the provider's network `chainId` and address, and the transaction's `to`, `data`, and `value`. A `nativeTransfer` that sends through `sendTransaction` (as the viem and CDP providers do) is checked and confirmed once, not twice. Only that transfer's own send skips the second check: any other `sendTransaction`, even an identical one made at the same time, is checked on its own.

| Result | What the guard does |
| --- | --- |
| BLOCK (`danger`, even when `complete` is false) | Throws `CustosGuardError` (`status: "block"`). Nothing is signed or sent. `confirm` is never asked. |
| WARN (`warn`, `complete: false`, or an unknown verdict) | Goes on only if `confirm` resolves to exactly `true`. Otherwise throws `CustosGuardError` (`status: "needs_confirmation"`). |
| UNCHECKED | Same as WARN, and the message says UNCHECKED, never safe. |
| ALLOW (`safe` and `complete`) | Calls the original method. The provider behaves as before. |

AgentKit turns an action's thrown error into a message for the model, so the agent sees the summary and reasons and can tell the user.

UNCHECKED covers: network error, timeout (`timeoutMs`, default 20 s), HTTP 429 rate limit, any other HTTP error, a response that is not JSON or not in the expected shape, a chain other than 56, 97, or 8453, a non-EVM network, a transaction with no `to` (contract deployment), an amount that is not a whole number of wei, and input that is invalid or looks like a secret. Calldata of exactly 32 bytes is also refused as UNCHECKED, because it is the size of a private key; this fails closed for the rare real call of that length. UNCHECKED is never treated as safe and never blocked silently.

### Signatures

`signTypedData` and `signMessage` are checked with `POST /check-signature` before the provider signs, with the same rules as the table above and the same `confirm` function (`outcome.kind` is `"signature"`). Permits, Permit2 allowances, and x402 payment authorizations are never better than WARN, so without a `confirm` function they are held. That includes the x402 action, which signs through the provider. A message of exactly 32 bytes is not sent to Custos, because it is the size of a private key: it is UNCHECKED.

### What guard mode does not intercept

Guard mode wraps exactly five methods on the wallet provider instance you pass: `sendTransaction`, `signTransaction`, `nativeTransfer`, `signTypedData`, and `signMessage`. Action providers that send through those methods (for example the wallet, ERC-20, and WETH providers) are checked. Anything that sends another way is not. In AgentKit 0.10.4 that includes:

- **Legacy CDP wallet trade and deploy actions.** `LegacyCdpWalletProvider.createTrade`, `deployToken`, `deployContract`, and `deployNFT` call the CDP wallet directly. The built-in `trade`, `deploy_token`, `deploy_contract`, and `deploy_nft` actions use them and are **not checked**.
- **Legacy CDP smart wallet user operations.** `LegacyCdpSmartWalletProvider.sendUserOperation` is public and can batch several calls. It is **not checked**. (That provider's `sendTransaction` and `nativeTransfer` are checked.)
- **Swaps and spend permissions executed by the CDP SDK.** The CDP EVM wallet `swap` action sends its Permit2 approval through `sendTransaction` (checked), but the swap itself runs through the CDP SDK's `account.swap` (**not checked**). The CDP smart wallet `swap` runs through `smartAccount.swap` (**not checked**). The `use_spend_permission` actions run through the CDP SDK's `useSpendPermission` (**not checked**).
- **Raw hash signing.** `sign(hash)` is not intercepted, on the provider or on the signer from `toSigner()`. A hash can stand for anything, a transaction included, and nothing in it can be decoded. The other methods of the `toSigner()` signer (`signTransaction`, `signTypedData`, and `signMessage`) call the provider's own guarded methods in AgentKit 0.10.4, so they are checked. That covers action providers that build their own viem client from it, such as Clanker.
- **Other instances and clients.** It patches the one provider instance you pass, in place, and returns it (providers keep their clients in private fields, so a Proxy would break them). Other instances, and the underlying viem or CDP client used directly, are not guarded.

This list is what we found in AgentKit 0.10.4's built-in providers; other versions and third-party action providers can send in other ways too. If your agent uses any of these, call `custos_check_transaction` before them, or leave those action providers out. Guard mode never answers a confirmation itself, never turns a wallet confirmation off, never signs, and never sends anything on its own: it only decides whether the original method is called.

## Configuration

| Setting | Default |
| --- | --- |
| `CUSTOS_API_URL` env, or `apiUrl` option | `https://api.custosprotocol.com` |
| `timeoutMs` option | `20000` |

`CUSTOS_API_URL` must be a trusted HTTPS endpoint (http is accepted only on `localhost`; anything else gives UNCHECKED and sends nothing). Its answers decide what is stopped or allowed, and its error text is shown to the agent (shortened, on one line, with control characters removed).

Requests send `User-Agent: custosprotocol-agentkit/<version>` and `X-Custos-Client: custosprotocol-agentkit`. No address or user text is put in a header.

## Safety rules

1. Custos never signs, sends, or broadcasts, and needs no wallet key. It needs no CDP API key either.
2. BLOCK stops. `danger` means nothing is signed or sent, even when `complete` is false.
3. WARN asks. `warn`, `complete: false`, or an unknown verdict needs the user's explicit yes.
4. ALLOW still goes through the wallet's own confirmation. Nothing here bypasses or turns off a confirmation.
5. No keys, ever. Any input with a field that looks like a private key, seed phrase, mnemonic, passphrase, keystore, or pairing code, a string that looks like a seed phrase, or a bare 32-byte hex value as `data` or `value`, is refused before any request, and never echoed. This means real calldata of exactly 32 bytes is also refused and reported as UNCHECKED: it fails closed.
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
