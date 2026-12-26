# Glama

Directory: https://glama.ai/mcp/servers

Glama has to list Custos before the awesome-mcp-servers PR (see [awesome-mcp-servers.md](awesome-mcp-servers.md)).

## Submit the server

On https://glama.ai/mcp/servers, choose **Add MCP Server** and enter:

- **Repository URL:** https://github.com/Teazel-lab/custos
- **Display name:** Custos
- **Short description:** Pre-sign transaction checks for AI agents: EVM, Solana, Starknet, Sui, Tron, TON, NEAR, Stellar.

The MCP server is in the `mcp/` subfolder (npm `custosprotocol-mcp`, start command `npx -y custosprotocol-mcp`). If the form or Glama's build asks for it, give that folder and command.

## Claim it with glama.json (optional)

Glama reads a `glama.json` at the repository root to confirm maintainers. **It is not added to this repo yet.** When you want to claim the listing, commit this as `glama.json` at the root:

```json
{
  "$schema": "https://glama.ai/mcp/schemas/server.json",
  "maintainers": ["Teazel-lab"]
}
```

## Hosted connector (optional)

Glama also lists remote connectors. If you submit one, use:

- **Name:** Custos
- **URL:** https://api.custosprotocol.com/mcp
- **Transport:** Streamable HTTP. Connecting needs no authentication, and the check tools need a Custos API key as `Authorization: Bearer custos_...`
- **Description:** Pre-sign transaction checks for AI agents: EVM, Solana, Starknet, Sui, Tron, TON, NEAR, Stellar.
