import { API_BASE, GITHUB_URL } from './config'

const FROM = '0x0000000000000000000000000000000000000001'
const TO = '0x0000000000000000000000000000000000000002'

export const CHECK_CURL = `curl -s -X POST ${API_BASE}/check \\
  -H 'content-type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chainId":97,"from":"${FROM}","to":"${TO}","data":"0x","value":"0"}'`

/** Approves 1 STRK to the official StarkGate STRK bridge. The amount is a u256: low half, then high half. */
export const CHECK_STARKNET = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"starknet","account":"0xYOUR_ACCOUNT","calls":[{"contract_address":"0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d","entrypoint":"approve","calldata":["0x0594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d","0xde0b6b3a7640000","0x0"]}]}'`

/** The bytes come from tx.build() in @mysten/sui, base64 encoded. No signature and no intent prefix. */
export const CHECK_SUI = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"sui","transaction":"BASE64_TRANSACTION_DATA","sender":"0xYOUR_ADDRESS"}'`

/** raw_data_hex of the unsigned transaction from TronWeb. The whole transaction object works too. */
export const CHECK_TRON = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"tron","transaction":"RAW_DATA_HEX","owner":"TYOUR_ADDRESS"}'`

/** A TON Connect sendTransaction request. The amount is in nanograms, so this sends 1 GRAM. */
export const CHECK_TON = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"ton","transaction":{"network":"-239","messages":[{"address":"RECIPIENT_ADDRESS","amount":"1000000000"}]},"wallet":"UQ_YOUR_ADDRESS"}'`

/** What an app hands to a NEAR wallet. The deposit is in yoctoNEAR, so this sends 1 NEAR. The outer signerId is the connected account. */
export const CHECK_NEAR = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"near","transaction":{"signerId":"YOUR_ACCOUNT.near","receiverId":"RECIPIENT.near","actions":[{"type":"Transfer","params":{"deposit":"1000000000000000000000000"}}]},"signerId":"YOUR_ACCOUNT.near"}'`

/** The base64 XDR a wallet is asked to sign. The signer is the connected account, taken from the wallet. */
export const CHECK_STELLAR = `curl -s -X POST ${API_BASE}/check \\
  -H 'Content-Type: application/json' \\
  -H "Authorization: Bearer $CUSTOS_API_KEY" \\
  -d '{"chain":"stellar","transaction":"TRANSACTION_ENVELOPE_XDR","signer":"G_YOUR_ACCOUNT"}'`

export const CHECK_FETCH = `const response = await fetch("${API_BASE}/check", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: \`Bearer \${process.env.CUSTOS_API_KEY}\` },
  body: JSON.stringify({
    chainId: 56,
    from: "${FROM}",
    to: "${TO}",
    data: "0x",
    value: "0",
  }),
});
const result = await response.json();
if (!response.ok || typeof result.verdict !== "string" || typeof result.complete !== "boolean") {
  throw new Error("Custos check did not finish.");
}
const action = result.verdict === "danger"
  ? "block"
  : result.verdict === "warn" || result.complete === false
    ? "warn"
    : result.verdict === "safe" && result.complete === true
      ? "allow"
      : "warn";`

export const CHECK_CARD = `await fetch("${API_BASE}/check", {
  method: "POST",
  headers: { "content-type": "application/json", authorization: \`Bearer \${process.env.CUSTOS_API_KEY}\` },
  body: JSON.stringify({ chainId, from, to, data, value }),
})`

/** For Claude Code, from the folder of the project. The other clients are in SKILL_INSTALL. */
export const SKILL_CARD = `git clone ${GITHUB_URL}
mkdir -p .claude/skills
cp -r custos/skill/custos .claude/skills/`

export const MCP_CARD = `export CUSTOS_API_KEY=custos_...
npx -y custosprotocol-mcp`

export const SKILL_INSTALL = `Copy the skill/custos folder into the agent's skills directory.

Cursor (project): .cursor/skills/custos
Cursor (home): ~/.cursor/skills/custos
Claude Code: .claude/skills/custos

The folder contains SKILL.md. From that folder:

node scripts/check.mjs --chain 56 --from ${FROM} --to ${TO} --data 0x --value 0

The script prints action allow, warn, or block. Set CUSTOS_API_KEY to the API key of your Custos account: without it the check is refused. The script never takes a wallet key, and it does not sign.`

const MCP_SERVER = `{
  "mcpServers": {
    "custos": {
      "command": "npx",
      "args": ["-y", "custosprotocol-mcp"],
      "env": {
        "CUSTOS_API_KEY": "<your Custos API key>"
      }
    }
  }
}`

export const MCP_CLAUDE_DESKTOP = MCP_SERVER
export const MCP_CLAUDE_CODE = MCP_SERVER
export const MCP_CURSOR = MCP_SERVER

export const MCP_REMOTE_URL = `${API_BASE}/mcp`

export const MCP_INIT_CURL = `curl -s -X POST ${API_BASE}/mcp \\
  -H 'content-type: application/json' \\
  -H 'accept: application/json, text/event-stream' \\
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'`

export const MCP_GENERIC = `{
  "mcpServers": {
    "custos": {
      "command": "npx",
      "args": ["-y", "custosprotocol-mcp"],
      "env": {
        "CUSTOS_API_KEY": "<your Custos API key>",
        "CUSTOS_API_URL": "${API_BASE}"
      }
    }
  }
}`

export const HOOK_SETTINGS = `{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          {
            "type": "command",
            "command": "node /absolute/path/to/custos/hooks/custos-pre-sign.mjs",
            "timeout": 15
          }
        ]
      }
    ]
  }
}`

export const VERDICT_RULES = [
  {
    id: 'block',
    title: 'Block',
    text: 'verdict danger. Do not sign, even when complete is false. Tell the owner the reasons. Do not ask them to sign it anyway.',
  },
  {
    id: 'warn',
    title: 'Warn',
    text: 'verdict warn, or complete false, unless the verdict is danger. Stop and ask the owner to confirm before anything is signed.',
  },
  {
    id: 'allow',
    title: 'Allow',
    text: 'verdict safe and complete true. Hand the transaction to the owner\'s wallet. The wallet still confirms it. Custos does not sign or broadcast.',
  },
] as const
