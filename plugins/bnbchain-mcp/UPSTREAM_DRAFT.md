# DRAFT — not submitted

> Draft issue text for `bnb-chain/bnbchain-mcp`. It has **not** been submitted, and no fork, branch, issue, or
> pull request has been opened. The maintainers decide whether and when to post it.
>
> Proposed title: **Docs: optional pre-sign check with Custos before transfer, approve, and write tools**

---

Hi BNB Chain team,

We maintain [Custos](https://custosprotocol.com), a read-only pre-sign checker for agents on BNB Smart Chain (56),
BSC testnet (97), and Base (8453). It is published as an MCP server, `custosprotocol-mcp` on npm. It never signs,
never sends, and needs no private key.

We wrote a short guide for running it next to `@bnb-chain/mcp`, and wanted to offer it upstream if it is useful:

- Both servers in one `mcpServers` config. Custos needs no wallet key, only a Custos API key in
  `CUSTOS_API_KEY` (free account, 25 checks a month).
- Agent instructions: call `custos_check` before `transfer_native_token`, `transfer_erc20`,
  `approve_token_spending`, `transfer_nft`, `transfer_erc1155`, and `write_contract`, and re-check before
  `confirm_transfer` if the preview changed.
- A mapping from each tool's parameters (`toAddress`, `tokenAddress`, `spenderAddress`, `tokenId`, `amount`,
  `network`) to the `{ chainId, from, to, data, value }` that `custos_check` takes, including the `transferFrom` /
  `safeTransferFrom` calls that `bnbchain-mcp` actually sends for NFTs.
- A `danger` verdict stops the action. A `warn` verdict needs the user's explicit yes. A `safe` verdict still goes
  through your preview → `confirm_transfer` flow; nothing in the guide skips it.
- It recommends keeping `BNBCHAIN_MCP_SKIP_TRANSFER_CONFIRMATION=false`.
- Networks Custos does not cover (opBNB, Ethereum, other EVM chains, Greenfield) are reported to the user as
  unchecked, not blocked and not called safe.

This is docs-only and changes no code. Possible forms:

1. A short "Pre-sign checks (optional)" section in the README linking to the guide, or
2. An example config under an `examples/` folder, if you have or want one.

Happy to open a PR in whichever form you prefer, or to drop it if it does not fit the project.

Custos Terms of Use: https://custosprotocol.com/terms
