# MCP directory listings

Prepared listing materials for Custos. Status was researched on 16 Dec 2026.

**Already live:** the Official MCP Registry lists `io.github.Teazel-lab/custos` **0.4.0**, published 16 Dec 2026, with the remote endpoint `https://api.custosprotocol.com/mcp` only (no npm package); 0.4.1, 0.5.0 and 0.6.0 also have the npm package, and **0.6.0** is the latest (checked 26 Dec 2026). **Nothing else here has been submitted.**

| Directory | Method | Status | What Harold must do |
| --- | --- | --- | --- |
| [Official MCP Registry](https://registry.modelcontextprotocol.io) | `mcp-publisher` CLI with `server.json`, GitHub login for the `io.github.Teazel-lab` namespace | Listed: 0.4.0, remote endpoint only (published 16 Dec 2026); 0.4.1, 0.5.0 and 0.6.0 have since been published and 0.6.0 is the latest (checked 26 Dec 2026). The next entry (npm package + remote) is 0.7.0, ready to publish once 0.7.0 is on npm; `mcpName` is already in `mcp/package.json`. | Publish `custosprotocol-mcp` 0.7.0, then run `mcp-publisher login github` and `mcp-publisher publish`. See [official-registry.md](official-registry.md). |
| [punkpeye/awesome-mcp-servers](https://github.com/punkpeye/awesome-mcp-servers) | Pull request adding one README line | Blocked on Glama: the PR must link to the Glama listing. | List on Glama first, then open the PR. See [awesome-mcp-servers.md](awesome-mcp-servers.md). |
| [Glama](https://glama.ai/mcp/servers) | "Add MCP Server" form with the repo URL; optional `glama.json` to claim it | Ready | Submit the form; optionally add `glama.json` (contents in [glama.md](glama.md)) and submit the hosted connector. |
| [Smithery](https://smithery.ai) | None found | Accounts and CLI shut down 31 Oct 2026; now a curated directory run by Arcade, no self-serve submission found | Nothing now. Fields are prepared in [smithery.md](smithery.md). |
| [mcp.so](https://mcp.so) | `mcp.so/submit` | Submit page shows a paid listing ($69 one-time); a free option was not shown | Decide whether to pay, or skip. Fields are in [mcp-so.md](mcp-so.md). |
| [PulseMCP](https://www.pulsemcp.com) | Submissions paused | Says it will pick up servers from the Official MCP Registry when it reopens | Publish to the Official MCP Registry; check back later. See [pulsemcp.md](pulsemcp.md). |

Suggested order: npm 0.7.0 → Official MCP Registry 0.7.0 → Glama → awesome-mcp-servers PR → mcp.so (only if Harold wants to pay).

## Shared fields

- **Name:** Custos
- **npm package:** `custosprotocol-mcp` (stdio, `npx -y custosprotocol-mcp`)
- **Hosted connector:** `https://api.custosprotocol.com/mcp` (Streamable HTTP; the check tools need a Custos API key as `Authorization: Bearer custos_...`, the lookup tools need none)
- **Repository:** https://github.com/Teazel-lab/custos (MCP server in `mcp/`)
- **Website:** https://custosprotocol.com
- **Short description (96 chars):** Pre-sign transaction checks for AI agents: EVM, Solana, Starknet, Sui, Tron, TON, NEAR, Stellar.
- **Long description:** Custos checks a transaction before an AI agent signs it, on BNB Smart Chain (56), BSC testnet (97), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), peaq (3338), Solana mainnet, Starknet mainnet, Sui mainnet, Tron mainnet, TON mainnet, NEAR mainnet, and Stellar mainnet, and returns a safe, warn, or danger verdict with reasons. It also checks signature requests before signing (EVM chains only), scans tokens, lists approvals with unsigned revoke transactions, reads owner-signed spending policies, and scores agent reputation. Custos never signs, never broadcasts, and never accepts private keys or seed phrases. Using it means accepting the Terms of Use (https://custosprotocol.com/terms).
- **Icon:** https://custosprotocol.com/icon-512.png (512×512 PNG)
- **License:** MIT
