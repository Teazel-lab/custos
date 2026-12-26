# punkpeye/awesome-mcp-servers

Repository: https://github.com/punkpeye/awesome-mcp-servers

**Prerequisite:** the list's CONTRIBUTING rules require a PR to include a backlink to the server's Glama listing. List Custos on Glama first (see [glama.md](glama.md)). The score badge below only resolves after Glama has listed `Teazel-lab/custos`.

## Category

**🔒 Security** (alternative: 💰 Finance & Fintech). Add the line in alphabetical order within the section: in 🔒 Security it goes after `RafaCoelho33/web3-systemic-agent` and before `tunahanaliozturk/derbent`.

## README line

```markdown
- [Teazel-lab/custos](https://github.com/Teazel-lab/custos) [![Teazel-lab/custos MCP server](https://glama.ai/mcp/servers/Teazel-lab/custos/badges/score.svg)](https://glama.ai/mcp/servers/Teazel-lab/custos) 📇 ☁️ 🍎 🪟 🐧 - Pre-sign transaction check for AI agents on EVM chains, Solana, Starknet, Sui, Tron, TON, NEAR, and Stellar: safe/warn/danger verdicts, token scanner, approval revoke list, spending policies, and agent reputation. Never signs or takes keys.
```

Legend: 📇 TypeScript, ☁️ cloud service (the hosted connector and API), 🍎 🪟 🐧 macOS, Windows, Linux (the stdio server runs anywhere with Node 18+).

## PR title

```text
Add Custos: pre-sign transaction check for AI agents (EVM chains, Solana, Starknet, Sui, Tron, TON, NEAR, Stellar)
```

## PR description

```markdown
Adds [Custos](https://github.com/Teazel-lab/custos) to the Security section.

Custos is an MCP server that checks a transaction before an AI agent signs it, on BNB Smart Chain (56), BSC testnet (97), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), peaq (3338), Solana mainnet, Starknet mainnet, Sui mainnet, Tron mainnet, TON mainnet, NEAR mainnet, and Stellar mainnet, and returns a safe, warn, or danger verdict with reasons. Other tools check signature requests before signing (EVM chains only), scan tokens, list approvals with unsigned revoke transactions, read owner-signed spending policies, and score agent reputation. Custos never signs, never broadcasts, and never accepts private keys or seed phrases.

- npm: `custosprotocol-mcp` (stdio, `npx -y custosprotocol-mcp`; checks need a Custos API key in `CUSTOS_API_KEY`)
- Hosted Streamable HTTP connector: https://api.custosprotocol.com/mcp (checks need the key as `Authorization: Bearer custos_...`)
- Glama listing: https://glama.ai/mcp/servers/Teazel-lab/custos
- License: MIT
```
