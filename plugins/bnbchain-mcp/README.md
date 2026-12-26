# Custos × BNB Chain MCP

Run the Custos MCP server (`custosprotocol-mcp`) next to the BNB Chain MCP server (`@bnb-chain/mcp`, from
[bnb-chain/bnbchain-mcp](https://github.com/bnb-chain/bnbchain-mcp), MIT). The agent calls `custos_check` before every
`bnbchain-mcp` tool that moves funds or grants access, and obeys the result.

Custos Terms of Use: https://custosprotocol.com/terms. Using Custos means accepting them.

## How it fits together

| Server | Role | Needs a key |
| --- | --- | --- |
| `custos` (`npx -y custosprotocol-mcp`) | Checks a transaction before signing. Tools: `custos_check`, `custos_scan_token`, `custos_list_approvals`, `custos_get_reputation`, `custos_status`, `custos_activate`, `custos_log_check`, `custos_report`, `custos_get_policy`. | No wallet key: Custos never signs or sends. `custos_check` needs a Custos API key in `CUSTOS_API_KEY`. |
| `bnbchain-mcp` (`npx -y @bnb-chain/mcp@latest`) | Reads chain data and signs/sends transactions. | Yes, for write tools: `PRIVATE_KEY` in its environment. |

MCP servers cannot call each other, so the agent does the ordering. `instructions.md` holds the rules to paste into
the agent's system prompt or project instructions. The Custos server also sends its own short instructions on
`initialize`; models usually follow them, but that is not guaranteed, which is why `instructions.md` exists.

## Client config

Claude Desktop (`claude_desktop_config.json`), Cursor, and other clients that use the `mcpServers` format:

```json
{
  "mcpServers": {
    "custos": {
      "command": "npx",
      "args": ["-y", "custosprotocol-mcp"],
      "env": {
        "CUSTOS_API_KEY": "<your Custos API key>"
      }
    },
    "bnbchain-mcp": {
      "command": "npx",
      "args": ["-y", "@bnb-chain/mcp@latest"],
      "env": {
        "PRIVATE_KEY": "<set this yourself; never paste it into a chat>",
        "BNBCHAIN_MCP_SKIP_TRANSFER_CONFIRMATION": "false"
      }
    }
  }
}
```

- `custos` needs no wallet key. Set `CUSTOS_API_KEY` to the API key of a Custos account: without it `custos_check` is
  refused and the action is unchecked. (`CUSTOS_API_URL` is optional and only overrides the API base.) The helper script
  `scripts/custos-guard.mjs` does not send an API key yet, so its transaction checks come back as unchecked.
- Keep `BNBCHAIN_MCP_SKIP_TRANSFER_CONFIRMATION` at `"false"` (its default). With `"true"`, every transfer and
  payment tool in `bnbchain-mcp` executes immediately with no preview, so there is no step where the user sees what
  will be signed.
- About `PRIVATE_KEY`: `bnbchain-mcp` signs with the key in its environment. In this config it is stored in plain
  text in the client's config file. Its own README asks you to prefer the environment over tool parameters, because
  tool parameters can end up in conversation or request logs. Consider a dedicated wallet that holds only what the
  agent needs. Never give the key to the agent, and never put it in a Custos call.
- Claude Code: `claude mcp add custos --env CUSTOS_API_KEY=custos_... -- npx -y custosprotocol-mcp` (or the hosted connector
  `https://api.custosprotocol.com/mcp`, which has seven of the nine tools, including `custos_check`; its checks
  need the API key in the `Authorization` header).

## What the agent does

| bnbchain-mcp tool | Custos step | Coverage |
| --- | --- | --- |
| `transfer_native_token` | `custos_check` on the native transfer | Full |
| `transfer_erc20` | `custos_check` on `transfer(to, amount)` | Full |
| `approve_token_spending` | `custos_check` on `approve(spender, amount)` | Full |
| `transfer_nft` | `custos_check` on `transferFrom(from, to, tokenId)` (what `bnbchain-mcp` sends) | Full |
| `transfer_erc1155` | `custos_check` on `safeTransferFrom(from, to, id, amount, "")` | Full (Custos screens the token and addresses; it has no ERC-1155-specific decoding) |
| `write_contract` | `custos_check` on the exact ABI-encoded call | Full if the agent encodes it exactly; otherwise unchecked (an address-only screen is allowed, and must be labelled as such) |
| `confirm_transfer` | Re-check if anything changed since the check | — |
| `create_erc20_token`, `register_erc8004_agent`, `set_erc8004_agent_uri` | Not checkable here; these execute immediately with no preview | Unchecked. The agent asks for an explicit yes first. |
| `gnfd_*` (Greenfield) | Not covered | Unchecked |

- **BLOCK** (`verdict: "danger"`, even with `complete: false`): the agent stops, and never calls `confirm_transfer`.
- **WARN** (`verdict: "warn"` or `complete: false`): the agent shows the reasons and waits for an explicit yes.
- **ALLOW** (`verdict: "safe"` and `complete: true`): the agent continues through the normal preview and
  `confirm_transfer`. The preview and the user's yes are never skipped.
- **Unchecked** (error, timeout, rate limit, or an unsupported network): the agent says so and never calls it safe.

### Networks

Custos covers `network` = `bsc` / `binance` / `56` (chain 56), `bsc-testnet` / `bsctestnet` / `97` (chain 97), and
`base` / `8453` (chain 8453). Everything else that `bnbchain-mcp` supports — opBNB, opBNB testnet, Ethereum,
Arbitrum, Optimism, Polygon, IoTeX, Base Sepolia, other testnets, and Greenfield — is not covered: the agent reports
the action as unchecked.

### Building the check

`instructions.md` has the full table: which `bnbchain-mcp` parameters become `to`, `data`, and `value`, the function
selectors, and how to convert amounts with the token's decimals.

If the agent can run Node, `scripts/custos-guard.mjs` builds the same calldata and runs the check for it (no
dependencies, never signs, refuses key-like flags). It does not send a Custos API key yet, so on the hosted API the
commands below come back as unchecked: use `custos_check` to get a verdict. Before putting a value into one of these
commands, check it: addresses must match `^0x[0-9a-fA-F]{40}$`, calldata `^0x([0-9a-fA-F]{2})*$`, raw amounts and token
ids `^[0-9]+$`, and `--chain` must be one of `bsc`, `bsc-testnet`, `base`, `56`, `97`, `8453`. Refuse anything else;
never paste other text into a shell command.

```bash
node scripts/custos-guard.mjs send    --chain bsc --from <wallet> --recipient <toAddress> --token <tokenAddress> --amount 10 --decimals 18
node scripts/custos-guard.mjs approve --chain bsc --from <wallet> --token <tokenAddress> --spender <spenderAddress> --amount 100 --decimals 18
node scripts/custos-guard.mjs nft     --chain base --from <wallet> --token <tokenAddress> --recipient <toAddress> --token-id 1234
node scripts/custos-guard.mjs erc1155 --chain bsc --from <wallet> --token <tokenAddress> --recipient <toAddress> --token-id 1 --raw-amount 10
node scripts/custos-guard.mjs tx      --chain bsc --from <wallet> --to <contractAddress> --data <calldata> --value 0
```

Exit codes: `0` allow (full coverage only), `2` warn (including partial coverage), `3` block (any `danger`), `1`
unchecked (check failed or input rejected), `4` unchecked (network not covered). This file is an identical copy of the helper in `plugins/binance-agentic-wallet/`.

## Tests

```bash
node --test scripts/*.test.mjs
```

The tests use a local fake API and make no network calls to Custos or any chain.

## Verification notes

- Tool names, parameters, the preview → `confirm_transfer` flow, `BNBCHAIN_MCP_SKIP_TRANSFER_CONFIRMATION`, the
  `network` names, and the ERC-721/ERC-1155 functions were read from the `bnb-chain/bnbchain-mcp` source at commit
  `3bd4560` (main, 2026-11-06): `src/evm/modules/{wallet,nft,contracts,common}`, `src/confirm/tools.ts`,
  `src/evm/chains.ts`, `src/evm/services/transfer.ts`. It has no swap tool.
- The servers were not run together end to end, and no transaction was sent.

`UPSTREAM_DRAFT.md` holds a draft issue for `bnb-chain/bnbchain-mcp`. It is a draft only and has not been submitted.
