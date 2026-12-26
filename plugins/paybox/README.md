# Custos × PayBox

`custos-paybox-guard` is a skill that runs a [Custos](https://custosprotocol.com) pre-sign check before the PayBox
plugin ([moonpay/paybox-plugin](https://github.com/moonpay/paybox-plugin)) swaps, transfers, or pays on BNB Smart
Chain, BSC testnet, or Base. It uses the same skill format as the PayBox plugin skills: `SKILL.md` with frontmatter
`name`, `description`, and `license: MIT`.

Custos Terms of Use: https://custosprotocol.com/terms. Using Custos means accepting them.

## About PayBox

PayBox's own README describes it as a non-custodial wallet for agents: keys are held in its signing window and
never by the agent, and each granted credential has an approval mode — `autonomous` (signs without asking),
`iframe` (in-window confirm), or `always_approve` (passkey every time). Spend limits and approval modes are enforced
by PayBox on its server. (The project brief called PayBox custodial; this README follows PayBox's own description.)

Because an `autonomous` credential signs without asking, the skill asks the user in the chat before calling a PayBox
tool after a Custos WARN. It never changes, bypasses, or pre-answers a PayBox approval mode or signing window.

## Install

1. Install the PayBox plugin in your host as PayBox describes (currently packaged for Grok).
2. Copy the folder `custos-paybox-guard/` into the host's skills folder, next to the PayBox plugin skills
   (`paybox-get-started`, `paybox-pay-and-swap`, `paybox-x402-services`).
3. Optional: also connect the Custos MCP server (`npx -y custosprotocol-mcp`, or the hosted connector
   `https://api.custosprotocol.com/mcp`) so the agent can call `custos_check` directly. Without it, the skill uses
   `scripts/custos-guard.mjs` (Node 18+) or curl.

Custos never needs a wallet key. The Custos API refuses transaction checks without the API key of a Custos account.
The local MCP server takes the key from `CUSTOS_API_KEY`. The hosted connector needs it in the `Authorization` header, so
its URL alone is not enough for checks. `scripts/custos-guard.mjs` does not send a key yet, so its transaction checks
come back as unchecked. Token scans need no key.

## Coverage

| PayBox tool | Custos check | Coverage |
| --- | --- | --- |
| `request_transfer` | The exact transfer (`POST /check`) | Full |
| `request_swap` | Token scans (`GET /token`) on each covered side, plus the recipient if it is someone else | Partial: route and calldata are built by PayBox and not visible |
| `pay_x402` | `transfer(payTo, amount)` on the asset (`POST /check`) plus an asset scan (`GET /token`), for each `accepts[]` entry on a covered network | Partial: the signed authorization is not inspected |
| `use_service` | As `pay_x402` when the payment requirements are visible before paying; otherwise unchecked | Partial or unchecked |
| `request_wallet_sign` | The exact EVM transaction on a covered chain | Full for transactions; message signatures are not covered |
| `request_payment` (virtual card) | — | Not on-chain; not covered |

| Chain | Covered |
| --- | --- |
| BNB Smart Chain `eip155:56` | Yes |
| BSC testnet `eip155:97` | Yes (no token reputation data on testnet) |
| Base `eip155:8453` | Yes |
| Solana, Ethereum mainnet, Hyperliquid (`eip155:999`), opBNB, Arbitrum, Optimism, Polygon, Base Sepolia, every other EVM or non-EVM chain | **No.** The agent tells the user the action is unchecked by Custos. It does not block silently and never calls it safe. |

Results: `danger` → BLOCK (the PayBox tool is not called), `warn`, `complete: false`, or partial coverage → WARN
(explicit yes in the chat first), `safe` with `complete: true` and full coverage → ALLOW (normal PayBox flow), failed
check → unchecked.

## Tests

```bash
cd custos-paybox-guard
node --test scripts/*.test.mjs
```

The tests use a local fake API. `scripts/custos-guard.mjs` is an identical copy of the helper in
`plugins/binance-agentic-wallet/`.

## Verification notes

- The skill format, approval modes, the "amounts are in smallest units" rule, and "omit `token` for the native asset"
  come from the `moonpay/paybox-plugin` repository at commit `7c532e2` (README, `skills/*/SKILL.md`, `.mcp.json`).
- The PayBox MCP tool parameters (`credential_id`, CAIP-2 `src_chain` / `dst_chain` / `chain`, `src_token` /
  `dst_token`, `amount`, `recipient`, `to`, `token`, `accepts[]`, `resource_url`) come from earlier research of the
  PayBox MCP server at `https://api.paybox.sh/mcp`. They are not in the plugin repository and were not re-checked
  here. The parameters of `use_service` and `request_wallet_sign` were not verified, so the skill describes those
  steps by what they do, not by parameter name.
- The x402 field names (`network`, `payTo`, `asset`, `amount` in v2, `maxAmountRequired` in v1) match the x402
  example in the Binance Agentic Wallet skill. The v1 network names `base` and `bsc` / `bsc-testnet` are accepted as
  aliases; whether a given server uses `bsc` was not verified.
- PayBox was not installed, no account was created, and nothing was signed or sent.
