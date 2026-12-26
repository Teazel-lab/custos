# Custos plugins

Integrations that put a [Custos](https://custosprotocol.com) pre-sign check in front of third-party agent wallets.
Custos checks a transaction on BNB Smart Chain (56), BSC testnet (97), or Base (8453) before anyone signs it, through
`POST https://api.custosprotocol.com/check`, `GET /token/{chainId}/{address}`, or the `custosprotocol-mcp` server.

Custos Terms of Use: https://custosprotocol.com/terms. Using any of these integrations means accepting them.

| Integration | Wallet | What is in the folder | Status |
| --- | --- | --- | --- |
| [`binance-agentic-wallet/`](binance-agentic-wallet/) | Binance Agentic Wallet CLI (`baw`) | Hub-format skill `custos-transaction-guard`, helper script and tests, draft hub PR | Draft PR not submitted |
| [`bnbchain-mcp/`](bnbchain-mcp/) | BNB Chain MCP (`@bnb-chain/mcp`) | Two-server MCP config, agent instructions, helper script and tests, draft upstream issue | Draft issue not submitted |
| [`paybox/`](paybox/) | PayBox plugin (MoonPay) | PayBox-format skill `custos-paybox-guard`, helper script and tests | — |
| [`elizaos/`](elizaos/) | ElizaOS agents (`@elizaos/core` 1.7.x and 2.0.x) | npm package `custosprotocol-elizaos-plugin`: `CUSTOS_CHECK`, `CUSTOS_CHECK_SIGNATURE` and `CUSTOS_SCAN_TOKEN` actions, safety provider, optional guard for the actions you wrap, tests | Published on npm (0.1.0) |
| [`goat/`](goat/) | GOAT SDK (`@goat-sdk/core` 0.5.x) | npm package `custosprotocol-goat-plugin`: transaction check, signature check and token scan tools, optional EVM wallet guard (on `sendTransaction`, smart-wallet batches, `signTypedData` and `signMessage` only; see its README for what it does not cover), tests | Published on npm (0.1.0) |
| [`agentkit/`](agentkit/) | Coinbase AgentKit (`@coinbase/agentkit` 0.10.x) | npm package `custosprotocol-agentkit`: action provider with transaction check, signature check and token scan, optional wallet provider guard (on `sendTransaction`, `signTransaction`, `nativeTransfer`, `signTypedData` and `signMessage` only; some built-in AgentKit actions bypass it, see its README), tests | Published on npm (0.1.0) |

## API keys

The Custos API refuses a transaction or signature check without the API key of a Custos account (`401`
`api_key_required`). The helper script and the ElizaOS, GOAT and AgentKit packages do not send one yet, so with the
hosted API their checks come back as unchecked. Token scans need no key and still work. The `custosprotocol-mcp` server
sends the key in `CUSTOS_API_KEY`. A Custos API key is not a wallet key.

## Shared safety rules

Every integration follows the same rules:

1. **Custos never signs.** It never sends, broadcasts, or runs a wallet command, and it needs no wallet key.
2. **BLOCK stops.** `verdict: "danger"` (even with `complete: false`) means the wallet action is not started.
   The agent tells the user the reasons.
3. **WARN asks.** `verdict: "warn"`, `complete: false`, or any other verdict means the agent shows the reasons and
   waits for the user's explicit yes.
4. **ALLOW and WARN still go through the wallet's own confirmation.** `verdict: "safe"` with `complete: true` lets the
   agent continue, but every wallet preview, confirmation, approval mode, and signing window stays in place. Never
   bypass a confirmation, never auto-sign, never turn confirmation off.
5. **No keys, ever.** Never ask for, accept, store, or pass a private key, seed phrase, mnemonic, keystore,
   passphrase, or pairing code. The helper scripts refuse such flags before making any request.
6. **Unchecked is not safe.** A failed check (error, timeout, rate limit, malformed answer) or a chain Custos does not
   cover is reported to the user as unchecked. The agent never calls it safe and never blocks it silently.
7. **Be honest about coverage.** Where a wallet builds the calldata itself (swaps, x402 authorizations), Custos checks
   only the tokens and addresses involved, and the agent says so. A partial check is at best WARN, never ALLOW.
8. **Validate before the shell.** Every value that goes into a command is checked first (address, hex, digits, a
   known chain). Third-party JSON is never pasted into a command line.

The API values are `safe`, `warn`, and `danger`. The skills show them to users as ALLOW, WARN, and BLOCK, and use the
real values in their logic.

## Helper script

Each integration ships the same zero-dependency Node 18+ helper, `custos-guard.mjs`, so that each folder can be
copied on its own. The copies must stay identical; `node --test sync.test.mjs` in this folder checks that.

```bash
node --test sync.test.mjs
node --test binance-agentic-wallet/custos-transaction-guard/scripts/*.test.mjs
node --test bnbchain-mcp/scripts/*.test.mjs
node --test paybox/custos-paybox-guard/scripts/*.test.mjs
```

Exit codes: `0` allow (full coverage only), `2` warn (including partial coverage, such as swaps and x402), `3` block
(any `danger`), `1` unchecked (check failed or input rejected), `4` unchecked (chain not covered).

The x402 command reads the third-party `accepts[]` entry from a file or stdin (`--accept-file <path>|-`), never from
a command-line argument, so merchant-controlled text never reaches a shell.
