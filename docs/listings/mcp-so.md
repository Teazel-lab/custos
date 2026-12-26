# mcp.so

**Status (researched 16 Dec 2026):** https://mcp.so/submit shows a paid listing: a one-time $69 fee, published immediately without review, with a verified badge and featured placement. A third-party check on 15 Dec 2026 still described a free reviewed option, but the submit page did not show one on 16 Dec. Not submitted. Decide whether to pay, or skip it.

## Prepared fields

- **Name:** Custos
- **Description:** Pre-sign transaction checks for AI agents: EVM, Solana, Starknet, Sui, Tron, TON, NEAR, Stellar.
- **Category:** Security (alternative: Finance)
- **Repository:** https://github.com/Teazel-lab/custos (server in `mcp/`)
- **npm / stdio:** `custosprotocol-mcp`, `npx -y custosprotocol-mcp`
- **Remote URL:** https://api.custosprotocol.com/mcp (Streamable HTTP; the check tools need a Custos API key as `Authorization: Bearer custos_...`)
- **Website:** https://custosprotocol.com
- **Icon:** https://custosprotocol.com/icon-512.png

Server config, if the form asks for one:

```json
{
  "mcpServers": {
    "custos": {
      "command": "npx",
      "args": ["-y", "custosprotocol-mcp"],
      "env": {
        "CUSTOS_API_KEY": "<your Custos API key>"
      }
    }
  }
}
```
