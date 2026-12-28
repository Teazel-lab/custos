/**
 * Landing-page FAQ. The visible <details> list and the FAQPage JSON-LD are both built from FAQ, so their text
 * always matches. Every answer restates copy that already exists on the site (pages.ts, legal.ts) or in the READMEs.
 */

export interface FaqEntry {
  question: string
  answer: string
}

export const FAQ: readonly FaqEntry[] = [
  {
    question: 'What is Custos?',
    answer: 'Custos is a pre-sign security check for AI agents. Before your agent signs a transaction on BNB Chain, Base, Ethereum, Arbitrum, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR or Stellar, Custos simulates it (NEAR has no simulation, and Stellar only one for contract calls, so there it reads what the transaction asks for) and flags drainers, unlimited approvals and scam addresses. The verdict is safe, warn, or danger, with reasons.',
  },
  {
    question: 'How does my agent use Custos?',
    answer: 'Every check needs a Custos account. Add the Custos skill to your agent, connect an MCP client, or call POST /check yourself with chainId, from, to, data, and value, and your API key in the Authorization header. The hosted MCP connector takes the same key, or you sign in with email or a key when your client supports MCP sign in (OAuth): without either, its check tools return an error and nothing is checked. If your client can do neither, run the local custosprotocol-mcp server with CUSTOS_API_KEY, which also works in Cursor and any local MCP client. The agent then gets a safe, warn, or danger verdict before it signs.',
  },
  {
    question: 'Does Custos sign or send transactions?',
    answer: 'No. Custos never asks for your private key or seed phrase, never signs for you, and never broadcasts a transaction. The API simulates the transaction, or on NEAR and Stellar reads what it asks for, and returns a verdict. The signature still happens in your own wallet.',
  },
  {
    question: 'Which chains does Custos support?',
    answer: 'BNB Smart Chain (56), BSC testnet (97), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), and peaq (3338), plus Solana mainnet (API and MCP only: send chain "solana", a base64 transaction and the signer key), Starknet mainnet (API and MCP only: send chain "starknet", the account and its calls), Sui mainnet (API and MCP only: send chain "sui", the base64 transaction bytes and the sender), Tron mainnet (API and MCP only: send chain "tron" and the unsigned transaction), TON mainnet (API and MCP only: send chain "ton", the TON Connect request or a message, and the wallet), NEAR mainnet (API and MCP only: send chain "near" and the transaction or message the wallet is asked to sign) and Stellar mainnet (API and MCP only: send chain "stellar", the transaction in base64 XDR and the account that signs it). The Custos contracts and the community registry are live on BNB Chain and BSC testnet. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq have no Custos contracts and no registry. On Arc and World Chain, GoPlus checks token risk, but GoPlus address security and Honeypot.is do not cover them yet, so a check there that involves a spender or contract is marked incomplete, never safe on missing data. On Robinhood Chain, Avalanche and Optimism, GoPlus checks token and spender risk; Honeypot.is does not cover them. On Elysium, HyperEVM and peaq, GoPlus and Honeypot.is do not cover the chain, so a check there that involves a token, spender or contract is marked incomplete, never safe on missing data. On Solana, Custos simulates the transaction and uses GoPlus token and address security only: ScamSniffer, Honeypot.is and the registry do not cover Solana, and a token or address GoPlus cannot answer for makes the check incomplete. On Starknet, Custos simulates the calls and decodes approvals, transfers and account changes, but GoPlus, Honeypot.is, ScamSniffer and the registry do not cover it, so a check with an unknown token, spender, recipient or contract is marked incomplete, never safe on missing data. On Sui, Custos reads the commands in the transaction, simulates them and uses GoPlus to check coins. No source covers Sui addresses or packages, so a check that sends something to another address or calls an app is marked incomplete, never safe on missing data. On Tron, Custos decodes the bytes that would be signed, simulates contract calls and uses GoPlus to check TRC-20 tokens and addresses. It flags permission updates that would let another address control the wallet. Honeypot.is, ScamSniffer and the registry do not cover Tron, and a TRC-10 token or an unknown contract call makes the check incomplete. On TON, Custos reads every message in the request, confirms jetton wallets with their jetton master and simulates it. It flags requests that hand over the wallet, replace its code or send its whole balance. No reputation source covers TON, so a check that sends something to another address is marked incomplete, never safe on missing data. On NEAR, Custos reads every action, also inside delegate actions, and looks at the accounts, access keys and token balances. It flags full access keys, account deletion, new contract code and drains. NEAR has no simulation and no source covers its accounts, so a check that calls a contract or involves another account is marked incomplete, never safe on missing data. On Stellar, Custos reads every operation and every contract authorization, looks at the accounts, signers and balances, and simulates contract calls. It flags account merges, added signers, unlimited approvals and drains. No source covers accounts or assets on Stellar, so a check that involves another account, an unknown asset or an app contract is marked incomplete, never safe on missing data.',
  },
  {
    question: 'How much does Custos cost?',
    answer: 'Each Custos API account gets 25 free checks per UTC calendar month. After that, a check costs $0.005 from a prepaid balance, which you fund with USDC on Base through x402. The minimum deposit is $1, which buys 200 checks, and prepaid checks never expire. There are also monthly plans, paid once for 30 days with no automatic renewal: Starter is $29 for 6,000 checks, Team is $109 for 23,000 checks and Company is $229 for 47,000 checks. Every transaction and signature check needs the API key of an account, and one without a key is refused. The transaction check on the scanner page does not send a key, so use the API, the skill or the custosprotocol-mcp server with your key instead. Token scans, approval lists and stats are free and need no key. On-chain actions, such as activating protection or recording a check with logCheck, are transactions from your own wallet and cost the normal network gas, which you pay.',
  },
]

/** schema.org FAQPage for FAQ. */
export function faqJsonLd(entries: readonly FaqEntry[] = FAQ): string {
  return JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: entries.map((entry) => ({
      '@type': 'Question',
      name: entry.question,
      acceptedAnswer: { '@type': 'Answer', text: entry.answer },
    })),
  }).replace(/</g, '\\u003c')
}
