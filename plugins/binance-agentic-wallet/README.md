# Custos × Binance Agentic Wallet

`custos-transaction-guard` is an agent skill that runs a [Custos](https://custosprotocol.com) pre-sign check before
the Binance Agentic Wallet CLI (`baw`) sends, swaps, approves, calls a contract, or signs an x402 payment.

Custos Terms of Use: https://custosprotocol.com/terms. Using the skill or the helper means accepting them.

## What it does

| Result | API values | The agent |
| --- | --- | --- |
| **BLOCK** | `verdict: "danger"` (even with `complete: false`) | Does not run the `baw` command. Tells the user why. |
| **WARN** | `verdict: "warn"`, or `complete: false`, or any other verdict, or partial coverage (swaps, x402) | Shows the reasons and what was not checked, and asks for an explicit yes. |
| **ALLOW** | `verdict: "safe"` and `complete: true`, with full coverage | Continues with the normal `baw` flow. |
| **Unchecked** | Error, timeout, rate limit, bad answer, or a chain Custos does not cover | Says it is unchecked. Never calls it safe. |

On ALLOW and WARN, every normal confirmation stays in place: the `binance-agentic-wallet` skill's confirmation step,
`contract-call preview` → explicit yes → `execute`, and confirmations in the Binance App. Custos never signs, never
runs `baw`, and never asks for keys, seed phrases, or pairing codes.

The Custos API refuses transaction checks without the API key of a Custos account. `scripts/custos-guard.mjs` does not
send one yet, so its transaction checks come back as unchecked. Token scans need no key.

### Coverage by command

| baw command | Custos check | Coverage |
| --- | --- | --- |
| `wallet send` | `POST /check` on the exact transfer (native or `transfer()` calldata) | Full |
| `market-order swap`, `limit-order buy/sell` | `GET /token` on `--toToken` and `--fromToken` | Partial: `baw` does not expose the swap calldata or router before signing, so only the tokens are checked |
| `contract-call` (including approvals) | `POST /check` on `--to`, `--inputData`, `--value` | Full |
| `x402-payment sign` | `POST /check` on `transfer(payTo, amount)` on the `asset`, plus `GET /token` on the `asset` | Partial: the signed authorization itself is not inspected, nor the Permit2 approve sent when `needApproveFirst` is true |
| `wallet send --max` | `POST /check` with the exact balance read first | Full if the exact amount is known; otherwise unchecked |
| `sign-message` | — | Not covered |
| `defi deposit/redeem/lp-add/lp-remove/claim`, `prediction trade place-order/redeem`, `wallet speed-up/cancel`, the agent-id token launch flow | — | Not covered: reported as unchecked, explicit yes first |

Chains: BNB Smart Chain (56), BSC testnet (97), and Base (8453). Solana (`CT_501`), Ethereum, Arbitrum, Polygon, and
every other chain are not covered: the skill tells the user the action is unchecked and does not block it silently.

## Install

Install it next to the official `binance-agentic-wallet` skill, which does the actual wallet work.

- **Copy the folder** `custos-transaction-guard/` into your agent's skills directory, next to
  `binance-agentic-wallet/` (for example `~/.agents/skills/custos-transaction-guard/`).
- **From the Binance Skills Hub**, only once the skill has been accepted there (it has not been submitted yet):
  `npx skills add https://github.com/binance/binance-skills-hub`

Optional: the Custos MCP server (`npx -y custosprotocol-mcp`) provides `custos_check` and `custos_scan_token`, which
the skill can use instead of the helper or curl. `custos_check` needs `CUSTOS_API_KEY` in the server's environment.

## Tests

```bash
cd custos-transaction-guard
node --test scripts/*.test.mjs
```

The tests use a local fake API. They make no request to the live Custos API and never run `baw`.

## Format notes

The Binance Skills Hub documents the frontmatter in three different ways:

- The hub `README.md` "Contribution" section: `title`, `description`, `metadata.version`, `metadata.author`, `license: MIT`.
- `CONTRIBUTING.md`: required `name`, `description`, `version`, `license` (example `name: example-skill`, `version: 0.1.0`).
- The shipped skills (for example `skills/binance-web3/binance-agentic-wallet`): `name`, `description`, and
  `metadata: { author, version, ... }`.

`SKILL.md` includes all of them so it validates against any of the three: `name` and `title` (both
`custos-transaction-guard`, lowercase with hyphens, matching the folder name), `description`, a top-level `version`
(for `CONTRIBUTING.md`), `metadata.version` and `metadata.author: Teazel-lab` (for the README format and the shipped
skills), and `license: MIT`. Following `CONTRIBUTING.md`, the skill folder also has its own `README.md` that explains
the helper script.

The hub's trading rules ask skills not to include valid wallet addresses or promote assets. The skill uses
placeholders such as `<wallet>` and only names the `baw` native-coin placeholder address, and it states that a
Custos ALLOW is a risk signal, not a guarantee.

## Verification notes

- `baw` commands and flags were taken from the locally installed `binance-agentic-wallet` skill (skill 1.15.0,
  `requiredCliVersion` 1.12.0; `baw --version` 1.12.0): `references/send.md`, `market-order.md`, `limit-order.md`,
  `approvals.md`, `external-sign.md`, `x402-payment.md`, and `security.md`. Only `--help` / `--version` were run.
- `baw` has no stand-alone `approve` command. Approvals are made through `contract-call` (or by the wallet as part of
  a swap or an x402 Permit2 payment, which `baw` does not expose). The skill checks approvals at `contract-call`.
- Base (`8453`) appears in the wallet skill's token tables and as `binanceChainId: "8453"` in the x402 example. BSC
  testnet (`97`) in `baw` was not verified; the skill maps it only if the wallet offers it.
- Custos request and response shapes were checked against the Custos API source (`api/src/check.ts`,
  `api/src/index.ts`, `api/src/token.ts`) in this repository.
- Nothing was run against a live wallet. No transaction was sent and nothing was signed.

`HUB_PR_DRAFT.md` holds a draft pull request for the Binance Skills Hub. It is a draft only and has not been submitted.
