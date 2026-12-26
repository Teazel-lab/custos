# DRAFT — not submitted

> This is a draft pull request for `binance/binance-skills-hub`. It has **not** been submitted, and no fork or
> branch has been created. The maintainers decide whether and when to open it.
>
> Proposed location in the hub: `skills/custos/custos-transaction-guard/` (copy of
> `plugins/binance-agentic-wallet/custos-transaction-guard/`). The maintainers may prefer another folder.
>
> Proposed title: **Add custos-transaction-guard: pre-sign safety check for the Binance Agentic Wallet**

---

# Summary

`custos-transaction-guard` adds a pre-sign safety check in front of the `binance-agentic-wallet` skill. Before the
agent runs a `baw` command that moves funds or grants access (`wallet send`, `market-order swap`, `limit-order
buy/sell`, `contract-call`, `x402-payment sign`), it asks the Custos API to check the transaction, token, or
recipient on BNB Smart Chain (56), BSC testnet (97), or Base (8453), and maps the result to ALLOW, WARN, or BLOCK.
BLOCK stops the action. WARN needs the user's explicit yes. ALLOW and WARN still go through the normal `baw` flow
and every Binance App confirmation. Custos never signs, never runs `baw`, and never handles keys, seed phrases, or
pairing codes. A failed check or an uncovered chain (for example Solana) is reported to the user as unchecked, never as safe.

Custos Terms of Use: https://custosprotocol.com/terms

# APIs Used

HTTP Info | Description | Required Parameters | Optional Parameters | Authentication
--------- | ----------- | ------------------- | ------------------- | -------------
POST https://api.custosprotocol.com/check | Checks one EVM transaction before signing. Returns `verdict` (`safe`/`warn`/`danger`), `complete`, `reasons`, `providers`. | JSON body `chainId` (56, 97, 8453), `from`, `to`, `data`, `value` | None (unknown fields are rejected) | Yes: the API key of a Custos account is required, as `Authorization: Bearer <Custos API key>`
GET https://api.custosprotocol.com/token/{chainId}/{address} | Read-only token risk scan. Returns `verdict`, `score` (0–100, higher is riskier), `reasons`, `signals`, `sources`. Used for swap tokens and x402 assets. | `chainId`, `address` in the path | None | No

# Binaries Used

- `node` (18+): runs the optional zero-dependency helper `scripts/custos-guard.mjs` and its `node:test` tests.
- `curl`: alternative to the helper for calling the two endpoints above. It sends the Custos API key from
  `CUSTOS_API_KEY` with `POST /check`.
- `baw`: not called by this skill. The `binance-agentic-wallet` skill runs it, after the Custos check.

# How it works

1. The user asks for a send, swap, limit order, contract call, approval, or x402 payment.
2. The agent works out the exact `baw` parameters with the `binance-agentic-wallet` skill.
3. It maps `--binanceChainId` to a Custos chain (`56`, `8453`, and `97` if the wallet offers it). Other chains are
   not covered: the agent tells the user the action is unchecked by Custos and does not block it silently.
4. It runs the Custos check for that command:
   - `wallet send`: `POST /check` on the exact transfer (native value, or ERC-20 `transfer` calldata). Full coverage.
   - `contract-call` (including approvals): `POST /check` on the exact `--to`, `--inputData`, `--value`. Full coverage.
   - swaps and limit orders: `GET /token` on `--toToken` and `--fromToken`. Partial coverage: `baw` builds the swap
     calldata on the Binance side and does not expose it before signing, so the route is not checked, and the
     agent says so.
   - `x402-payment sign`: `POST /check` on `transfer(payTo, amount)` on the `asset`, plus `GET /token` on the asset,
     from the option's `originalAccept`. Partial: the signed authorization itself is not inspected, nor the Permit2
     approve sent when `needApproveFirst` is true. The helper reads the entry from a file or stdin
     (`--accept-file`), never from the command line, and every value is validated before it reaches a shell.
   - `defi`, `prediction`, `wallet speed-up/cancel`, and the token launch flow are not covered: the agent reports
     them as unchecked and asks for an explicit yes.
5. `danger` → BLOCK (stop, explain). `warn`, `complete: false`, or partial coverage → WARN (show reasons and what
   was not checked, ask). `safe` with `complete: true` and full coverage → ALLOW. Error, timeout, or rate limit →
   unchecked.
6. On ALLOW or WARN-with-yes, the agent continues with the normal `baw` flow. It never skips the
   `binance-agentic-wallet` confirmation, the `contract-call` preview → yes → execute flow, or confirmations in the
   Binance App.

Data sent to Custos: chain id, the wallet's public address, the target address, calldata, and value (or a token
address), and with `POST /check` the Custos API key. Never wallet keys or seeds. The helper refuses any key-like flag
before it makes a request.

The helper `scripts/custos-guard.mjs` is optional. It has no dependencies, needs no root access, and is covered by
`node --test scripts/*.test.mjs` (the tests use a local fake API, not the live one). Exit codes: `0` allow (full
coverage only), `2` warn (including partial coverage), `3` block, `1` unchecked (failed check), `4` unchecked (chain
not covered). It does not send a Custos API key yet, so its transaction checks come back as unchecked. Its token scans
need no key.

**Frontmatter note for reviewers.** To satisfy all three documented formats, `SKILL.md` carries both `name` and
`title`, and the version both at the top level and as `metadata.version`. If the hub's validator is strict and
rejects unknown or duplicate keys, the maintainers may need us to drop the extra keys; we are happy to adjust.

# Use Cases

- An agent is asked to send tokens to an address that Custos flags as a known scam recipient: BLOCK, nothing is sent.
- An agent prepares a `contract-call` that sets an unlimited token approval: WARN with the
  reasons, and the user decides before the preview is executed.
- An agent is asked to swap into a newly launched token that scans as a honeypot: BLOCK before `market-order swap`.
- An agent receives an HTTP 402 and is about to sign an x402 payment on Base: the `payTo` address and the asset are
  checked before `x402-payment sign`.
- A Solana transfer: the agent tells the user that Custos does not cover Solana and the transfer is unchecked.
