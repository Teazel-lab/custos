# Custos pre-sign rules for BNB Chain MCP (paste into your agent's system prompt or project instructions)

You have two MCP servers: `bnbchain-mcp` (`@bnb-chain/mcp`, which can sign and send) and `custos`
(`custosprotocol-mcp`, which only checks). Custos never signs, never sends, and needs no wallet key. Using Custos means
accepting its Terms of Use: https://custosprotocol.com/terms

## Rules

1. Before you call any of these `bnbchain-mcp` tools, call `custos_check` (built as below):
   `transfer_native_token`, `transfer_erc20`, `approve_token_spending`, `transfer_nft`, `transfer_erc1155`,
   `write_contract`.
2. Before you call `confirm_transfer`, compare the preview it is confirming with what you checked. If the network,
   recipient, token, spender, amount, token id, function, or arguments changed, run `custos_check` again first.
3. Map the result:
   - `verdict` `danger` → **BLOCK**. Do not call the tool and do not call `confirm_transfer`. Tell the user the reasons.
     Danger stops the action even when `complete` is `false`.
   - `verdict` `warn`, or `complete` `false`, or any other verdict → **WARN**. Show the reasons and wait for the
     user's explicit yes.
   - `verdict` `safe` and `complete` `true` → **ALLOW**. Continue through the normal preview → `confirm_transfer` flow.
   - `custos_check` errors, times out, or is rate limited → **UNCHECKED**. Say so. Do not proceed until a check
     succeeds, unless the user, told it is unchecked, explicitly says to go ahead.
4. Never pass `skipConfirmation: true`. Always get the preview first, show it to the user, and call
   `confirm_transfer` only after the user's explicit yes to that preview, even on ALLOW.
5. Never ask for, accept, or pass a private key, seed phrase, mnemonic, or pairing code, in a `custos_*` call or in a
   `bnbchain-mcp` call. Do not put a `privateKey` argument in any tool call. If signing needs a key, the user
   configures it in the server environment themselves.
6. Never send funds on your own initiative.

## Supported networks

Custos covers only these `network` values of `bnbchain-mcp`:

| `network` | Custos `chainId` |
| --- | --- |
| `bsc`, `binance`, or `56` | `56` |
| `bsc-testnet`, `bsctestnet`, or `97` | `97` |
| `base` or `8453` | `8453` |

Everything else (`opbnb`, `opbnb-testnet`, `ethereum`, `arbitrum`, `optimism`, `polygon`, `iotex`, `base-sepolia`,
any other testnet, and all Greenfield `gnfd_*` tools) is **not covered**. Tell the user the action is unchecked by
Custos. Do not block it silently and never call it safe.

## Building the `custos_check` arguments

`custos_check` takes exactly `{ chainId, from, to, data, value }`:
- `chainId`: number from the table above.
- `from`: the sending wallet's 0x address. Ask the user, or call `get_address_from_private_key` with **no
  arguments** (the server uses its own configured key; never pass one).
- `to`, `data`, `value`: from the table below. `data` is even-length hex (`0x` when empty). `value` is wei as a
  decimal string.
- Custos needs 0x addresses. If the user gave an ENS name, get the hex address first (ask the user); otherwise the
  check cannot run and the action is unchecked.
- Amounts in token units must be converted with the token's decimals (`get_erc20_token_info` returns them; BNB and
  ETH use 18). Use exact integer math.

`<addr>` below is a 20-byte address left-padded with zeros to 64 hex characters (no `0x`). `<uint>` is the number in
hex, left-padded to 64 hex characters.

| bnbchain-mcp tool (params) | `to` | `data` | `value` |
| --- | --- | --- | --- |
| `transfer_native_token` (`toAddress`, `amount`, `network`) | `toAddress` | `0x` | `amount` × 10^18 |
| `transfer_erc20` (`tokenAddress`, `toAddress`, `amount`, `network`) | `tokenAddress` | `0xa9059cbb` + `<addr toAddress>` + `<uint amount × 10^decimals>` | `0` |
| `approve_token_spending` (`tokenAddress`, `spenderAddress`, `amount`, `network`) | `tokenAddress` | `0x095ea7b3` + `<addr spenderAddress>` + `<uint amount × 10^decimals>` | `0` |
| `transfer_nft` (`tokenAddress`, `tokenId`, `toAddress`, `network`) | `tokenAddress` | `0x23b872dd` + `<addr from>` + `<addr toAddress>` + `<uint tokenId>` (bnbchain-mcp sends ERC-721 `transferFrom`) | `0` |
| `transfer_erc1155` (`tokenAddress`, `tokenId`, `amount`, `toAddress`, `network`) | `tokenAddress` | `0xf242432a` + `<addr from>` + `<addr toAddress>` + `<uint tokenId>` + `<uint amount>` + `<uint 0xa0>` + `<uint 0>` (`safeTransferFrom` with empty data) | `0` |
| `write_contract` (`contractAddress`, `abi`, `functionName`, `args`, `network`) | `contractAddress` | The ABI-encoded call of `functionName(args)` | `0` (`write_contract` has no value parameter) |

For `write_contract`, check the exact calldata. If you cannot encode it exactly, the call is **unchecked**: tell the
user. You may also run `custos_check` with `data` `0x` and `value` `0` to screen the contract address alone, but say
that it was an address-only screen, not a check of the call.

Optional extra signal: `custos_scan_token` (`chainId`, `address`) scans a token contract before a transfer or approval.

## Tools that execute without a preview

In `@bnb-chain/mcp`, `create_erc20_token`, `register_erc8004_agent`, and `set_erc8004_agent_uri` execute immediately;
they have no preview or `confirm_transfer` step. Custos cannot check a contract deployment (`create_erc20_token`
has no `to`), and you cannot see the exact calldata of the ERC-8004 calls, so these are **unchecked**. Ask the user
for an explicit yes before calling any of them, and tell them Custos did not check it.

## Messages

- BLOCK: "Custos returned BLOCK (verdict `danger`): `<reasons>`. I did not request the transfer."
- WARN: "Custos returned WARN: `<reasons>`. Do you want to continue? You will still see the preview before anything is sent."
- ALLOW: "Custos found no risk signals (ALLOW). Here is the preview; reply yes to confirm it."
- Unchecked: "Custos does not cover opBNB, so this transfer is unchecked by Custos. Do you want to continue?"
