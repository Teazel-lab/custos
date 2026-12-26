---
name: custos-paybox-guard
description: Run a Custos pre-sign check before PayBox moves money on BNB Smart Chain (eip155:56), BSC testnet (eip155:97), or Base (eip155:8453). Use before request_swap, request_transfer, pay_x402, use_service, and request_wallet_sign. BLOCK stops the request; WARN needs the user's explicit yes; PayBox's own approval mode and signing window always still apply. Custos never signs and never handles wallet keys. A transaction check needs a Custos API key.
license: MIT
---

# Custos check before PayBox spends

Custos is a read-only pre-sign checker. It never signs, never sends, and never needs a wallet key, seed phrase,
passphrase, or pairing code. PayBox still does all signing, in its own signing window, under the credential's
approval mode. This skill adds one step before a PayBox money request: a Custos check, and a rule for its result.

Using Custos means accepting the Custos Terms of Use: https://custosprotocol.com/terms

## Hard rules

1. Run the Custos check **before** calling `request_swap`, `request_transfer`, `pay_x402`, `use_service` (when it
   will pay), or `request_wallet_sign` for a transaction. Check again if the chain, token, amount, recipient,
   `payTo`, or asset changes.
2. **BLOCK** (`verdict` `danger`, even with `complete` `false`): do not call the PayBox tool. Tell the user the reasons.
3. **WARN** (`verdict` `warn`, `complete` `false`, any other verdict, or **partial coverage**): tell the user the
   reasons and what was not checked, and get their explicit yes **in the chat before** you call the PayBox tool. A
   credential in `autonomous` mode signs without asking, so the PayBox window may never give them a chance to say
   no. `request_swap`, `pay_x402`, and `use_service` are always partial, so they are at best WARN, never ALLOW.
4. **ALLOW** (`verdict` `safe`, `complete` `true`, and full coverage): call the PayBox tool normally. ALLOW is a risk
   signal, not a guarantee.
5. Never bypass, shorten, or pre-answer PayBox's approval mode (`autonomous`, `iframe`, `always_approve`) or its
   signing window. Never suggest changing a credential's approval mode to get past a check. Never claim a payment
   happened before PayBox reports it.
6. **UNCHECKED**: if the check fails (error, timeout, rate limit, malformed answer) or the chain is not covered, tell
   the user the action is unchecked by Custos. Never call it safe. Continue only after the user, told this,
   explicitly says yes.
7. Never ask for, accept, or pass a private key, seed phrase, mnemonic, passphrase, or pairing code, to Custos or
   anywhere else.
8. **Validate every value before it goes into a shell command**, including values from PayBox, a merchant's 402
   response, or the user. Refuse (and treat the action as unchecked) anything that does not match exactly:
   - address: `^0x[0-9a-fA-F]{40}$`
   - calldata (`--data`): `^0x([0-9a-fA-F]{2})*$`
   - raw amount, value: `^[0-9]+$`
   - chain / network: one of `eip155:56`, `eip155:97`, `eip155:8453`, `bsc`, `bsc-testnet`, `base` (anything else
     is not covered: do not pass it, report it as unchecked)
   Never paste third-party JSON (such as an x402 `accepts[]` entry) into a command line, not even inside quotes or
   a heredoc. Use `--accept-file` (see below).

## Chains

| PayBox chain (CAIP-2) | x402 `network` | Custos `chainId` |
| --- | --- | --- |
| `eip155:56` | `eip155:56`, `bsc` | `56` |
| `eip155:97` | `eip155:97`, `bsc-testnet` | `97` (no token reputation data on testnet) |
| `eip155:8453` | `eip155:8453`, `base` | `8453` |

**Not covered by Custos** — tell the user the action is unchecked: Solana (`solana:*`), Ethereum mainnet
(`eip155:1`), Hyperliquid (`eip155:999`), opBNB (`eip155:204`), Arbitrum, Optimism, Polygon, Base Sepolia
(`base-sepolia`, `eip155:84532`), every other EVM chain, and every non-EVM chain. Do not block these silently.

## What to check for each tool

`from` is the user's wallet address on that chain, as PayBox shows it for the credential you are using. Amounts in
PayBox requests are already in smallest units (wei / base units), so pass them as raw amounts. `native` (or an
omitted token) means the chain's native coin; there is no contract to scan for it.

| PayBox tool | Custos step | Coverage |
| --- | --- | --- |
| `request_transfer` (`chain`, `to`, `token`, `amount`) | `POST /check`: native → `to` = recipient, `data` `0x`, `value` = amount; token → `to` = token, `data` = `transfer(to, amount)`, `value` `0` | Full |
| `request_swap` (`src_chain`, `dst_chain`, `src_token`, `dst_token`, `amount`, `recipient`) | `GET /token` on `src_token` (if `src_chain` is covered) and on `dst_token` (if `dst_chain` is covered); `POST /check` on the `recipient` (value 0, data `0x`) when it is not the user's own address and `dst_chain` is covered | **Partial.** PayBox builds the route and calldata, which Custos does not see. If one side is on an uncovered chain, that side is unchecked. Say so. |
| `pay_x402` (`accepts[]`, `resource_url`) | For every `accepts[]` entry on a covered `network`: `POST /check` on `transfer(payTo, amount)` on the `asset`, plus `GET /token` on the `asset`. v2 entries carry `amount`; v1 entries carry `maxAmountRequired`. | **Partial.** The token and `payTo` are checked, not the signed authorization. If any entry is on an uncovered network, PayBox may pay through it, so tell the user that option is unchecked. |
| `use_service` (when it will pay) | If you can see the payment requirements before paying (for example from the 402 response or the service listing), check them as for `pay_x402`. If you cannot, the payment is unchecked by Custos: tell the user before calling. | Partial or unchecked |
| `request_wallet_sign` | An EVM transaction on a covered chain with known `to`, `data`, `value`: `POST /check` on exactly that. A message or typed-data signature: not covered. | Full for transactions; messages unchecked |
| `request_payment` (virtual card, fiat) | Not on-chain. Custos does not cover it. | — |

Combine results: any BLOCK stops the whole request; otherwise any failed check makes it unchecked; otherwise any
WARN or any partial coverage warns; otherwise ALLOW.

## How to run the check

### Helper script

`scripts/custos-guard.mjs` needs only Node 18+, has no dependencies, never signs, and refuses key-like flags. It
accepts `eip155:<id>` and the x402 names directly. Replace each `<placeholder>` only with a value that passed hard
rule 8.

The helper does not send a Custos API key yet, and the API refuses a transaction check without one. Token scans need no
key and still run. So:

- `send`, `approve`, and `tx` only make a transaction check, so they come back as `unchecked`.
- `x402`, and `swap` with the `--recipient` of another address, also scan the token contracts. They return `block` when a
  scan finds danger, and `unchecked` otherwise.
- `swap` without `--recipient` only scans tokens, so it works without a key.

For a transaction check, use curl or the Custos MCP tools with a key.

```bash
# request_transfer, native coin (amount in wei)
node scripts/custos-guard.mjs send --chain eip155:8453 --from <wallet> --recipient <to> --token native --raw-amount <amount>

# request_transfer, token (amount in base units)
node scripts/custos-guard.mjs send --chain eip155:56 --from <wallet> --recipient <to> --token <token> --raw-amount <amount>

# request_swap on one chain (partial)
node scripts/custos-guard.mjs swap --chain eip155:56 --from <wallet> --from-token <src_token|native> --to-token <dst_token|native> --recipient <recipient>

# cross-chain request_swap: one check per covered side (skip a side whose chain is not covered, and say so)
node scripts/custos-guard.mjs swap --chain <src_chain> --from <wallet> --from-token <src_token|native>
node scripts/custos-guard.mjs swap --chain <dst_chain> --from <wallet on dst_chain> --to-token <dst_token|native> --recipient <recipient>

# pay_x402: run once per accepts[] entry; the entry is read from a file, never from the command line
node scripts/custos-guard.mjs x402 --from <wallet> --accept-file <path to entry.json>

# request_wallet_sign of an EVM transaction
node scripts/custos-guard.mjs tx --chain eip155:56 --from <wallet> --to <to> --data <data> --value <wei>
```

**x402 and third-party JSON.** An `accepts[]` entry comes from the merchant's server and can contain any text,
including quotes and shell syntax. Never put it in a command line. Either:

- write the entry, unchanged, to a file with your file-writing tool (not with `echo`, `cat <<EOF`, or any other
  shell command), then pass `--accept-file <that path>`; or
- pipe it straight from the program that produced it into `--accept-file -` (stdin); or
- use the flags instead, after each value passes hard rule 8:
  `x402 --from <address> --network <eip155:…|base|bsc|bsc-testnet> --pay-to <address> --asset <address> --raw-amount <digits>`.

| Exit | `action` | Do this |
| --- | --- | --- |
| `0` | `allow` | Full coverage, no risk found. Call the PayBox tool. |
| `2` | `warn` | Show the reasons, and if `coverage` is `partial`, what was not checked; get an explicit yes in the chat first. |
| `3` | `block` | Do not call the PayBox tool. Explain. |
| `1` | `unchecked` | The check failed or the input was rejected. Tell the user. |
| `4` | `unchecked` | Chain not covered by Custos. Tell the user. |

### curl or the Custos MCP tools

Same rule: only substitute values that passed hard rule 8 into the URL or the JSON body.

```bash
curl -s -X POST https://api.custosprotocol.com/check \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $CUSTOS_API_KEY" \
  -d '{"chainId":8453,"from":"<wallet>","to":"<to>","data":"0x","value":"0"}'
curl -s https://api.custosprotocol.com/token/8453/<tokenAddress>
```

`POST /check` requires the API key of a Custos account in the `Authorization` header. Set it in the `CUSTOS_API_KEY`
environment variable, also for the `custosprotocol-mcp` server. Without it the check is refused (`401`
`api_key_required`) and the action is unchecked. A Custos API key is not a wallet key. `GET /token` needs no key.

`POST /check` takes exactly `chainId`, `from`, `to`, `data`, `value` and returns `verdict` (`safe`/`warn`/`danger`),
`complete`, `reasons`, `providers`. `GET /token/{chainId}/{address}` returns `verdict`, `score`, `reasons`,
`signals`, `sources`. With the `custosprotocol-mcp` server connected, `custos_check` and `custos_scan_token` do the
same. Use the API values in your logic; show them to the user as ALLOW, WARN, and BLOCK.

## Messages

- BLOCK: "Custos returned BLOCK (verdict `danger`) for this transfer: `<reasons>`. I have not sent the request to PayBox."
- WARN: "Custos returned WARN: `<reasons>`. Do you want me to send this to PayBox anyway? You will still approve it the way your PayBox credential requires."
- Unchecked: "This swap goes to Solana, which Custos does not cover, so the Solana side is unchecked by Custos. Continue?"
