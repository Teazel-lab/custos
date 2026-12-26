---
name: custos-transaction-guard
title: custos-transaction-guard
description: |
  Pre-sign safety check for the Binance Agentic Wallet (baw) CLI. Use it BEFORE running any baw command
  that moves funds or grants access: wallet send, market-order swap, limit-order buy/sell, contract-call
  (including token approvals), and x402-payment sign. It asks the Custos API to check the transaction,
  token, or recipient on BNB Smart Chain (56), BSC testnet (97), or Base (8453) and maps the result to
  ALLOW, WARN, or BLOCK. BLOCK stops the action. WARN needs the user's explicit yes. ALLOW and WARN still
  go through the normal baw flow and every Binance App confirmation. Other fund-moving baw commands (defi,
  prediction, wallet speed-up/cancel, token launch) are not covered and must be reported as unchecked by Custos.
  Custos never signs and never handles wallet keys. A transaction check needs a Custos API key.
version: 0.1.0
metadata:
  version: 0.1.0
  author: Teazel-lab
license: MIT
---

# Custos Transaction Guard for the Binance Agentic Wallet

Use this skill together with `binance-agentic-wallet`. That skill builds and runs the `baw` command. This skill adds
one step before it: a Custos check, and a rule for what to do with the result.

Custos is a read-only pre-sign checker. It never signs, never broadcasts, never runs `baw`, and never needs a
private key, seed phrase, or pairing code. Using it means accepting the Custos Terms of Use:
https://custosprotocol.com/terms

## Hard rules

1. Run the Custos check **before** the state-changing `baw` command (and before `contract-call preview` /
   `x402-payment preview` where they exist). Check again if the chain, recipient, token, amount, spender, or
   calldata changes.
2. **BLOCK** (`verdict` is `danger`): do not run the command. Tell the user the reasons. Do not offer to run it
   anyway. Danger stops the action even when `complete` is `false`.
3. **WARN** (`verdict` is `warn`, or `complete` is `false`, or any other verdict, or the coverage is **partial**):
   show the reasons (and what was not checked) and ask the user for an explicit yes before running the command.
   Swaps, limit orders, and x402 payments are always partial, so they are at best WARN, never ALLOW.
4. **ALLOW** (`verdict` is `safe`, `complete` is `true`, and the coverage is full): continue with the normal `baw`
   flow. ALLOW is not a guarantee and does not replace the wallet's own checks.
5. On ALLOW and WARN, every normal confirmation still applies: the `binance-agentic-wallet` confirmation step,
   the `preview` → explicit yes → `execute` flow for `contract-call`, the swap security pre-check, and any
   confirmation in the Binance App. Never skip, pre-answer, or bypass any of them.
6. **UNCHECKED**: if the check fails (error, timeout, rate limit, malformed answer) or the chain is not covered,
   say clearly that the action is unchecked. Never call it safe. Do not run it until a check succeeds, unless
   the user, told that it is unchecked, explicitly says to go ahead.
7. Never ask for, accept, store, or pass a private key, seed phrase, mnemonic, keystore, or pairing code. Never
   put one in a Custos request. Never run a `baw` command on your own initiative.
8. **Validate every value before it goes into a shell command**, including values from `baw` output, a merchant, or
   the user. Refuse (and treat the action as unchecked) anything that does not match exactly:
   - address: `^0x[0-9a-fA-F]{40}$`
   - calldata (`--data`, `--inputData`): `^0x([0-9a-fA-F]{2})*$`
   - raw amount, value, token id: `^[0-9]+$`; human amount (`--amount`): `^[0-9]+(\.[0-9]+)?$`; decimals: `^[0-9]{1,2}$`
   - chain: one of `56`, `97`, `8453`, `bsc`, `bsc-testnet`, `base`, `eip155:56`, `eip155:97`, `eip155:8453`
     (anything else is not covered: do not pass it, report it as unchecked)
   Never paste third-party JSON (such as an x402 `originalAccept` or `accepts[]` entry) into a command line, not even
   inside quotes or a heredoc. Use `--accept-file` (see below).

## Which chains are covered

| `--binanceChainId` | Custos `chainId` | Covered |
| --- | --- | --- |
| `56` (BSC) | `56` | Yes |
| `8453` (Base) | `8453` | Yes |
| `97` (BSC testnet), if your wallet offers it | `97` | Yes. Token reputation data is not available on testnet. |
| `CT_501` (Solana), `1` (Ethereum), Arbitrum, Polygon, and every other chain | — | **No.** Tell the user the action is unchecked by Custos. Do not block it silently and do not call it safe. |

## What Custos can check for each baw command

`baw` builds some transactions on the Binance side and does not show the calldata before signing. Be precise
with the user about what was checked.

| baw command | What to check | Coverage |
| --- | --- | --- |
| `wallet send` (native coin, `--tokenAddress 0xEeee…EEeE`) | `POST /check` with `to` = recipient, `data` = `0x`, `value` = amount in wei | Full: the exact transfer |
| `wallet send` (token) | `POST /check` with `to` = token contract, `data` = `transfer(recipient, amount)` | Full: the exact transfer, the token, and the recipient |
| `wallet send --max` | Custos needs the exact amount. Read the balance of that token first with the wallet's read-only balance query and check that amount (as `--raw-amount`). If you cannot get the exact amount, the send is **unchecked**: say so. | Full with the exact amount; otherwise unchecked |
| `market-order swap`, `limit-order buy`, `limit-order sell` | `GET /token/{chainId}/{address}` for `--toToken` and `--fromToken` (skip the native placeholder) | **Partial → WARN.** The tokens are checked. The router, route, and swap calldata are not, because `baw` does not expose them. Say so. |
| `contract-call preview` (any contract call, including `approve`, `setApprovalForAll`, `permit`) | `POST /check` with the exact `--to`, `--inputData`, `--value` | Full: the exact transaction |
| `x402-payment sign` | `POST /check` with `to` = `asset`, `data` = `transfer(payTo, amount)`, plus `GET /token` on `asset`, using the `originalAccept` of the option you are about to sign | **Partial → WARN.** The token and the `payTo` address are checked. The signed authorization itself is not. If the preview shows `needApproveFirst: true`, `x402-payment sign` **also sends a Permit2 approve transaction** that Custos does not see: tell the user that approval is unchecked by Custos. |
| `approvals revoke` | Optional. A revoke only removes a permission. | — |
| `sign-message` (EIP-712, Permit2 messages) | Not covered. Custos `/check` checks transactions, not signed messages. | Tell the user it is unchecked by Custos. |
| `defi deposit`, `defi redeem`, `defi lp-add`, `defi lp-remove`, `defi claim` | Not covered: `baw` builds these transactions and does not expose the calldata. | **Unchecked.** Tell the user before running it; continue only with their explicit yes. |
| `prediction trade place-order`, `prediction trade redeem` | Not covered. | **Unchecked.** Tell the user; explicit yes first. |
| `wallet speed-up`, `wallet cancel` | Not covered: they re-send or replace an already pending transaction. | **Unchecked.** Tell the user; explicit yes first. |
| The agent-id token launch flow | Not covered. | **Unchecked.** Tell the user; explicit yes first. |
| Any other `baw` command that moves funds or grants access and is not listed here | Not covered. | **Unchecked.** Tell the user; explicit yes first. Never call it safe. |

`from` is always the Agentic Wallet address on that chain. Get it read-only with `baw wallet address --json`, or use
`userWalletAddress` from an x402 preview. The zero address is rejected.

## How to run the check

### Option A: the helper script

`scripts/custos-guard.mjs` needs only Node 18+. It calls the Custos API and prints one JSON result. It never runs
`baw`, never signs, and refuses any key or seed flag. Replace each `<placeholder>` only with a value that passed
hard rule 8; do not substitute anything else into these commands.

The helper does not send a Custos API key yet, and the API refuses a transaction check without one. Token scans need no
key and still run. So:

- `send`, `approve`, and `tx` only make a transaction check, so they come back as `unchecked`.
- `x402`, and `swap` with the `--recipient` of another address, also scan the token contracts. They return `block` when a
  scan finds danger, and `unchecked` otherwise.
- `swap` without `--recipient` only scans tokens, so it works without a key.

For a transaction check, use Option B or Option C with a key.

```bash
# wallet send, native coin (amount in human units; 18 decimals for BNB and ETH)
node scripts/custos-guard.mjs send --chain 56 --from <wallet> --recipient <recipient> --token native --amount 0.02

# wallet send, token (decimals from the wallet's token info, or pass --raw-amount in base units)
node scripts/custos-guard.mjs send --chain 56 --from <wallet> --recipient <recipient> --token <token> --amount 10 --decimals 18

# market-order swap / limit-order buy / limit-order sell (partial check)
node scripts/custos-guard.mjs swap --chain 56 --from <wallet> --from-token <fromToken|native> --to-token <toToken|native>

# contract-call preview, exactly what will be previewed (value in wei)
node scripts/custos-guard.mjs tx --chain 56 --from <wallet> --to <contract> --data <inputData> --value 0

# token approval built for contract-call (or use tx with the exact calldata)
node scripts/custos-guard.mjs approve --chain 56 --from <wallet> --token <token> --spender <spender> --amount 100 --decimals 18

# x402-payment sign: the originalAccept entry is read from a file, never from the command line
node scripts/custos-guard.mjs x402 --from <userWalletAddress> --accept-file <path to originalAccept.json>
```

**x402 and third-party JSON.** The `originalAccept` entry comes from the merchant's server and can contain any
text, including quotes and shell syntax. Never put it in a command line. Either:

- write the entry, unchanged, to a file with your file-writing tool (not with `echo`, `cat <<EOF`, or any other
  shell command), then pass `--accept-file <that path>`; or
- pipe it straight from the program that produced it into `--accept-file -` (stdin), so it never appears in the
  command text; or
- use the flags instead, after each value passes hard rule 8:
  `x402 --from <address> --network <base|bsc|bsc-testnet|eip155:…> --pay-to <address> --asset <address> --raw-amount <digits>`.

Exit codes and what to do:

| Exit | `action` | Do this |
| --- | --- | --- |
| `0` | `allow` | Full coverage, no risk found. Continue with the normal baw flow and its confirmations. |
| `2` | `warn` | Show every reason, and if `coverage` is `partial`, what was not checked. Ask for an explicit yes. Then continue with the normal baw flow. |
| `3` | `block` | Stop. Do not run the baw command. Tell the user the reasons. |
| `1` | `unchecked` | The check failed or the input was rejected. Tell the user the action is unchecked. |
| `4` | `unchecked` | The chain is not covered by Custos. Tell the user. Do not block it silently. |

`CUSTOS_API_URL` overrides the API base (default `https://api.custosprotocol.com`; https only, except on `localhost`).

### Option B: curl

Same rule: only substitute values that passed hard rule 8 into the URL or the JSON body.

```bash
curl -s -X POST https://api.custosprotocol.com/check \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $CUSTOS_API_KEY" \
  -d '{"chainId":56,"from":"<wallet>","to":"<to>","data":"0x","value":"0"}'

curl -s https://api.custosprotocol.com/token/56/<tokenAddress>
```

`POST /check` requires the API key of a Custos account in the `Authorization` header. Set it in the `CUSTOS_API_KEY`
environment variable. Without it the API answers `401` `api_key_required` and the action is unchecked. A Custos API key
is not a wallet key. `GET /token` needs no key.

`POST /check` takes exactly `chainId` (number 56, 97, or 8453), `from`, `to`, `data` (even-length hex, `0x` when
empty), and `value` (wei, decimal or hex string). Unknown fields are rejected. It returns `verdict`
(`safe`/`warn`/`danger`), `complete` (boolean), `reasons` (`{ code, severity, message }`), and `providers`.

`GET /token/{chainId}/{address}` returns `verdict` (`safe`/`warn`/`danger`), `score` (0–100, higher is riskier),
`reasons`, `signals`, and `sources`. Map `danger` to BLOCK, `warn` to WARN, `safe` to ALLOW. Never scan the
native placeholder `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`; it is not a contract.

Use the API values in your logic (`safe`, `warn`, `danger`). Show them to the user as ALLOW, WARN, and BLOCK.

### Option C: the Custos MCP server

If the `custosprotocol-mcp` tools are connected, `custos_check` is the same as `POST /check` and
`custos_scan_token` is the same as `GET /token`. The server needs `CUSTOS_API_KEY` in its environment: without it
`custos_check` is refused and the action is unchecked.

## Flow

1. The user asks for a send, swap, limit order, contract call, approval, or x402 payment.
2. Follow `binance-agentic-wallet` to work out the exact parameters (and run its preflight and swap security pre-check).
3. Map `--binanceChainId` to a Custos chain. If it is not covered, tell the user the action is unchecked by Custos
   and continue only with their explicit yes, through the normal baw flow.
4. Run the Custos check for that command (table above).
5. BLOCK: stop and explain. WARN (including any partial check): show reasons and what was not checked, ask.
   ALLOW: tell the user it passed the Custos check.
6. Continue with the normal baw confirmation and command. For `contract-call`, show the preview and wait for an
   explicit yes before `execute`. Do not add `--gasLimit` unless the user asks.
7. If anything about the transaction changes after the check, check again.

## Example messages to the user

- BLOCK: "Custos flagged this as BLOCK (verdict `danger`): `<reason messages>`. I have not run the transfer."
- WARN: "Custos returned WARN: `<reasons>`. Do you still want to continue? You will still confirm it in the usual way."
- Partial check on a swap: "Custos scanned the output token and found no risk flags, but it could not check the
  swap route or calldata, because the wallet builds those, so this is a WARN. Do you want to continue? You will
  still confirm the trade as usual."
- Unchecked: "Custos does not cover Solana, so this transfer is unchecked by Custos. Do you want to continue?"

Custos results are risk signals, not advice, and not a guarantee that a token, address, or transaction is safe.
