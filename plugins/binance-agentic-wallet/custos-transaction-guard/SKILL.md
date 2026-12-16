---
name: custos-transaction-guard
title: custos-transaction-guard
description: |
  Pre-sign safety check for the Binance Agentic Wallet (baw) CLI. Use it BEFORE running any baw command
  that moves funds or grants access: wallet send, market-order swap, limit-order buy/sell, contract-call
  (including token approvals), and x402-payment sign. It asks the Custos API to check the transaction,
  token, or recipient on BNB Smart Chain (56), BSC testnet (97), or Base (8453) and maps the result to
  ALLOW, WARN, or BLOCK. BLOCK stops the action. WARN needs the user's explicit yes. ALLOW and WARN still
  go through the normal baw flow and every Binance App confirmation. Custos never signs and never handles keys.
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
   anyway. Danger blocks even when `complete` is `false`.
3. **WARN** (`verdict` is `warn`, or `complete` is `false`, or any other verdict): show the reasons and ask the user
   for an explicit yes before running the command.
4. **ALLOW** (`verdict` is `safe` and `complete` is `true`): continue with the normal `baw` flow. ALLOW is not a
   guarantee and does not replace the wallet's own checks.
5. On ALLOW and WARN, every normal confirmation still applies: the `binance-agentic-wallet` confirmation step,
   the `preview` → explicit yes → `execute` flow for `contract-call`, the swap security pre-check, and any
   confirmation in the Binance App. Never skip, pre-answer, or bypass any of them.
6. **UNCHECKED**: if the check fails (error, timeout, rate limit, malformed answer) or the chain is not covered,
   say clearly that the action is unchecked. Never call it safe. Do not run it until a check succeeds, unless
   the user, told that it is unchecked, explicitly says to go ahead.
7. Never ask for, accept, store, or pass a private key, seed phrase, mnemonic, keystore, or pairing code. Never
   put one in a Custos request. Never run a `baw` command on your own initiative.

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
| `market-order swap`, `limit-order buy`, `limit-order sell` | `GET /token/{chainId}/{address}` for `--toToken` and `--fromToken` (skip the native placeholder) | **Partial.** The tokens are checked. The router, route, and swap calldata are not, because `baw` does not expose them. Say so. |
| `contract-call preview` (any contract call, including `approve`, `setApprovalForAll`, `permit`) | `POST /check` with the exact `--to`, `--inputData`, `--value` | Full: the exact transaction |
| `x402-payment sign` | `POST /check` with `to` = `asset`, `data` = `transfer(payTo, amount)`, plus `GET /token` on `asset`, using the `originalAccept` of the option you are about to sign | Partial: the token and the `payTo` address are checked. The signed authorization itself is not. |
| `approvals revoke` | Optional. A revoke only removes a permission. | — |
| `sign-message` (EIP-712, Permit2 messages) | Not covered. Custos `/check` checks transactions, not signed messages. | Tell the user it is unchecked by Custos. |

`from` is always the Agentic Wallet address on that chain. Get it read-only with `baw wallet address --json`, or use
`userWalletAddress` from an x402 preview. The zero address is rejected.

## How to run the check

### Option A: the helper script (recommended)

`scripts/custos-guard.mjs` needs only Node 18+. It calls the Custos API and prints one JSON result. It never runs
`baw`, never signs, and refuses any key or seed flag.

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

# x402-payment sign: pass the option's originalAccept entry verbatim
node scripts/custos-guard.mjs x402 --from <userWalletAddress> --accept '<originalAccept JSON>'
```

Exit codes and what to do:

| Exit | `action` | Do this |
| --- | --- | --- |
| `0` | `allow` | Continue with the normal baw flow and its confirmations. If `coverage` is `partial`, tell the user what was not checked. |
| `2` | `warn` | Show every reason. Ask for an explicit yes. Then continue with the normal baw flow. |
| `3` | `block` | Stop. Do not run the baw command. Tell the user the reasons. |
| `1` | `unchecked` | The check failed or the input was rejected. Tell the user the action is unchecked. |
| `4` | `unchecked` | The chain is not covered by Custos. Tell the user. Do not block it silently. |

`CUSTOS_API_URL` overrides the API base (default `https://api.custosprotocol.com`).

### Option B: curl

```bash
curl -s -X POST https://api.custosprotocol.com/check \
  -H 'content-type: application/json' \
  -d '{"chainId":56,"from":"<wallet>","to":"<to>","data":"0x","value":"0"}'

curl -s https://api.custosprotocol.com/token/56/<tokenAddress>
```

`POST /check` takes exactly `chainId` (number 56, 97, or 8453), `from`, `to`, `data` (even-length hex, `0x` when
empty), and `value` (wei, decimal or hex string). Unknown fields are rejected. It returns `verdict`
(`safe`/`warn`/`danger`), `complete` (boolean), `reasons` (`{ code, severity, message }`), and `providers`.

`GET /token/{chainId}/{address}` returns `verdict` (`safe`/`warn`/`danger`), `score` (0–100, higher is riskier),
`reasons`, `signals`, and `sources`. Map `danger` to BLOCK, `warn` to WARN, `safe` to ALLOW. Never scan the
native placeholder `0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE`; it is not a contract.

Use the API values in your logic (`safe`, `warn`, `danger`). Show them to the user as ALLOW, WARN, and BLOCK.

### Option C: the Custos MCP server

If the `custosprotocol-mcp` tools are connected, `custos_check` is the same as `POST /check` and
`custos_scan_token` is the same as `GET /token`.

## Flow

1. The user asks for a send, swap, limit order, contract call, approval, or x402 payment.
2. Follow `binance-agentic-wallet` to work out the exact parameters (and run its preflight and swap security pre-check).
3. Map `--binanceChainId` to a Custos chain. If it is not covered, tell the user the action is unchecked by Custos
   and continue only with their explicit yes, through the normal baw flow.
4. Run the Custos check for that command (table above).
5. BLOCK: stop and explain. WARN: show reasons, ask. ALLOW: tell the user it passed the Custos check (and what was
   not checked, if partial).
6. Continue with the normal baw confirmation and command. For `contract-call`, show the preview and wait for an
   explicit yes before `execute`. Do not add `--gasLimit` unless the user asks.
7. If anything about the transaction changes after the check, check again.

## Example messages to the user

- BLOCK: "Custos flagged this as BLOCK (verdict `danger`): `<reason messages>`. I have not run the transfer."
- WARN: "Custos returned WARN: `<reasons>`. Do you still want to continue? You will still confirm it in the usual way."
- Partial ALLOW on a swap: "Custos scanned the output token and found no risk flags (ALLOW). It could not check the
  swap route or calldata, because the wallet builds those. Confirm the trade as usual."
- Unchecked: "Custos does not cover Solana, so this transfer is unchecked by Custos. Do you want to continue?"

Custos results are risk signals, not advice, and not a guarantee that a token, address, or transaction is safe.
