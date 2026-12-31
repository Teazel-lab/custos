/**
 * Build-time HTML for readers that do not run JavaScript (crawlers, AI agents, curl). The Vite plugin in
 * ../vite.config.ts writes one file per public route: index.html with that route's head (title, description,
 * canonical, Open Graph, Twitter) and a <noscript> block in <body> holding the route's main content.
 *
 * Not part of the browser bundle. Every string below is quoted verbatim from the copy the client renders (pages.ts,
 * dashboard.ts, statspage.ts, policies.ts, revoke.ts, billing.ts, connect.ts, signin.ts, main.ts) or comes from the shared data (faq.ts, legal.ts, snippets.ts,
 * routes.ts); test/prerender.test.ts checks that against the sources, so nothing here is new copy. The block has no
 * scripts, no inline styles and no event handlers, so it needs nothing from the CSP.
 */
import { MODELS, NON_EVM_CHAINS } from '../../api/src/policychain'
import {
  ACCOUNT_API_NOTES, APPS_INTRO, BILLING_INTRO, DEPOSIT_INTRO, EMAILS_INTRO, KEY_MEMORY_NOTE, LEAK_NOTE, NO_GAS_NOTE, NO_KEYS_NOTE, PLANS_INTRO, RECOVER_INTRO, ROTATE_NOTE, SIGN_OUT_ALL_INTRO, TERMS_CHECK_NOTE, TRANSFER_NOTE,
} from './billing'
import { GITHUB_URL } from './config'
import { CONNECT_ALLOWS, CONNECT_EMPTY, CONNECT_ENDS, CONNECT_INTRO, CONNECT_MEMORY, CONNECT_NEVER } from './connect'
import { FAQ, faqJsonLd } from './faq'
import { escapeHtml, replaceOnce, rewriteHead } from './headhtml'
import { ISSUES_URL, LEGAL_UPDATED, PRIVACY, TERMS, type LegalSection } from './legal'
import { metaForPath, PUBLIC_ROUTES } from './routes'
import { EMAIL_INTRO } from './signin'
import { CHECK_CURL, CHECK_FETCH, CHECK_STARKNET, CHECK_SUI, CHECK_TRON, CHECK_TON, CHECK_NEAR, CHECK_STELLAR, MCP_REMOTE_URL, SKILL_INSTALL, VERDICT_RULES } from './snippets'

/** Where the noscript block goes in index.html. */
export const NOSCRIPT_PLACEHOLDER = '<!-- prerender:noscript -->'
export const NOSCRIPT_ID = 'custos-noscript'

export type Inline = string | { href: string; text: string }
export type Block =
  | { h1: string }
  | { h2: string }
  | { h3: string }
  | { p: Inline[] }
  | { ul: Inline[][] }
  | { pre: string }

const h1 = (text: string): Block => ({ h1: text })
const h2 = (text: string): Block => ({ h2: text })
const h3 = (text: string): Block => ({ h3: text })
const p = (...parts: Inline[]): Block => ({ p: parts })
const pre = (text: string): Block => ({ pre: text })
const a = (href: string, text: string): Inline => ({ href, text })

/** Primary and legal navigation, with the labels main.ts uses. */
export const SITE_LINKS: ReadonlyArray<[string, string]> = [
  ['/', 'Home'],
  ['/#how', 'How it works'],
  ['/scanner', 'Check'],
  ['/activate', 'Agents'],
  ['/dashboard', 'Dashboard'],
  ['/stats', 'Stats'],
  ['/policies', 'Policies'],
  ['/revoke', 'Revoke'],
  ['/billing', 'Billing'],
  ['/docs', 'Docs'],
  ['/report', 'File a report'],
  ['/terms', 'Terms of Use'],
  ['/privacy', 'Privacy Policy'],
]

const FOOTER = 'Custos never asks for a private key or a seed phrase, and it never sends a transaction unless you press the button and confirm it in your wallet.'

/** Short site summary for every page other than the landing page, which says all of it in its own content. */
const SUMMARY: Block[] = [p('Pre-sign security for AI agents'), p("When money is involved, trust isn't optional."), p(FAQ[0].answer)]

const WALLET_NOTE = p('Injected provider only, discovered with EIP-6963. No WalletConnect QR. No seed phrase.')

const REGISTRY = 'Agent ID holders can file a report against an address. Reason codes are 1 drainer, 2 honeypot, 3 phishing approval or permit, 4 owner can mint or rug, and 5 other. A report is a statement by a holder. It is not proof that a contract is safe or unsafe.'

const USE_CASES: Array<[string, string, string, string]> = [
  ['Add the skill', 'Put the Custos skill on your agent. Before it signs on BNB Chain, BSC testnet, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR, or Stellar, it POSTs the transaction and follows the verdict.', '/docs#skill', 'Skill install'],
  ['Plug in the MCP server', 'Add the hosted connector to a client that can send your Custos API key in the Authorization header, or run custosprotocol-mcp with CUSTOS_API_KEY in Cursor or any local MCP client. The agent can then call custos_check before it signs. Without a key, checks are refused.', '/docs#mcp', 'MCP config'],
  ['Call the API', 'POST /check yourself in the line before a signature. Send chain, sender, target, calldata, and value, with your API key in the Authorization header.', '/docs#api', 'curl and fetch'],
  ['Protect a .ai wallet', 'Agent ID owners activate protection for that wallet. The first activate checks the .ai token. Custos never asks for a wallet key.', '/activate', 'Activate'],
  ['Check it by hand', 'Scan a token in the scanner and read the verdict and the reasons. Token scans are free and need no API key. A transaction check needs the API key of a Custos account, and the scanner page does not send one. Nothing is signed.', '/scanner', 'Open the scanner'],
  ['Stop a bad swap', 'Trading and DeFi bots refuse honeypots and malicious approvals. Danger means do not sign, even when the check is incomplete. Warn, or an incomplete check that is not danger, stops for the owner.', '/docs#verdicts', 'Verdict rules'],
]

function legal(title: string, lede: string, sections: LegalSection[], contactPrompt: string, related: [string, string]): Block[] {
  return [
    p('Legal'),
    h1(title),
    p(lede),
    p('Last updated: ', LEGAL_UPDATED),
    ...sections.flatMap(({ title: heading, blocks }) => [
      h2(heading),
      ...blocks.map((block): Block => (typeof block === 'string' ? p(block) : { ul: block.map((item) => [item]) })),
    ]),
    h2('Contact'),
    p(contactPrompt, ' Open an issue on the Custos GitHub repository: ', a(ISSUES_URL, 'github.com/Teazel-lab/custos/issues'), ". GitHub issues are public, so please don't post personal information there."),
    p('See also the ', a(related[0], related[1]), '.'),
  ]
}

/** Main content per public route. */
export const ROUTE_CONTENT: Readonly<Record<string, Block[]>> = {
  '/': [
    p('Pre-sign security for AI agents'),
    h1('Check before Your Agent Signs'),
    p("When money is involved, trust isn't optional."),
    p('Custos simulates every transaction your AI agent is about to sign on BNB Chain, Base, Ethereum, Arbitrum, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron or TON, reads every one on NEAR, which has no simulation, and on Stellar, where it simulates contract calls, and flags drainers, unlimited approvals and scam addresses before any funds move.'),
    p(a('/scanner', 'Scan a token for free'), ' · ', a('/docs', 'Read the docs'), ' · ', a('/report', 'File a report')),
    h2('Safe'),
    p('Reputation checks finished and no warn or danger signal fired. If ScamSniffer fails, or neither GoPlus nor Honeypot.is covers a token, complete is false and the verdict is warn.'),
    h2('Warn'),
    p('Something needs a look: an allowance, value leaving the sender, a community report, or a reputation check that did not finish.'),
    h2('Danger'),
    p('A stronger signal, such as a honeypot, an unlimited allowance, or a flagged address.'),
    h2('How it works'),
    {
      ul: [
        ['The agent builds the transaction.', ' Chain, sender, target, value, and calldata. Custos never receives a key or a seed phrase.'],
        ['The agent POSTs it to /check.', ' The API simulates the call and reads reputation and the community registry. It does not sign or broadcast.'],
        ['The person confirms in their wallet.', ' The verdict is safe, warn, or danger, with reasons. The signature still happens in MetaMask or Binance Wallet.'],
      ],
    },
    h2('Use cases'),
    p('Six ways in. The agent, the MCP client, a direct call, an Agent ID wallet, the scanner, or a bot. Every transaction check needs the API key of a Custos account.'),
    ...USE_CASES.flatMap(([title, body, href, link]) => [h3(title), p(body), p(a(href, link))]),
    h2('Community registry'),
    p(REGISTRY),
    p(a('/report', 'File a report')),
    h2('Docs'),
    p('POST /check with chainId 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, plus from, to, data, and value. For Solana mainnet, POST /check with chain "solana", transaction (the base64 serialized transaction) and signer (the base58 public key) instead of the EVM fields. On Solana the transaction is simulated and GoPlus is the only reputation source (ScamSniffer, Honeypot.is and the Custos registry do not cover it), so a token or address GoPlus cannot answer for makes the check incomplete. For Starknet mainnet, POST /check with chain "starknet", account (the 0x address of the account contract) and calls (each with contract_address, entrypoint and calldata). On Starknet the calls are simulated and decoded, but no reputation source covers it, so a check with an unknown token, spender, recipient or contract is incomplete. For Sui mainnet, POST /check with chain "sui", transaction (the base64 BCS TransactionData, the unsigned bytes from tx.build()) and sender (the 0x address that sends it). On Sui the commands are read and simulated and GoPlus checks the coins, but no source covers addresses or packages, so a check with a recipient or an app package is incomplete. For Tron mainnet, POST /check with chain "tron", transaction (the unsigned transaction from TronWeb, or its raw_data_hex) and optionally owner (the T... address of the wallet). On Tron the bytes are decoded, contract calls are simulated, and GoPlus checks TRC-20 tokens and addresses. A permission update that lets another address control the wallet is danger. For TON mainnet, POST /check with chain "ton", transaction (the TON Connect sendTransaction request, or a message BOC in base64 or hex) and wallet (the UQ... or EQ... address that signs). On TON every message is read, jetton wallets are confirmed with their jetton master and the request is simulated, but no source covers addresses, so a check with a recipient is incomplete. A request that hands over the wallet or sends its whole balance is danger. For NEAR mainnet, POST /check with chain "near", transaction (a transaction in base64, the { signerId, receiverId, actions } an app hands to a wallet, a list of them, or a signMessage request) and signerId (the connected account that signs). Always send signerId with JSON, because a signerId inside the JSON is only what the app claims, and without yours the check is never safe. On NEAR every action is read, also inside delegate actions, and accounts, keys and token balances are looked up, but NEAR has no simulation and no source covers its accounts, so a check with a function call or a recipient is incomplete. A full access key for somebody else, a deleted account or new contract code is danger. For Stellar mainnet, POST /check with chain "stellar", transaction (the transaction envelope in base64 XDR, also a fee bump, a web+stellar:tx link, or { xdr, networkPassphrase }) and signer (the G... address of the connected account). Always send signer, because a transaction only names the accounts it acts for, and that can be somebody else. On Stellar every operation and every contract authorization is read, accounts, signers and balances are looked up, and contract calls are simulated, but no source covers its accounts or assets, so a check with a recipient or an app contract is incomplete. An account merge, an added signer that can act alone, an unlimited approval or a drain is danger. GET /health returns { "ok": true }. GET /report/<address>?chainId= returns registry counts. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no registry. On Arc and World Chain (480), GoPlus covers token risk only (no address security, no Honeypot.is), so a check there with a spender or contract is incomplete. On Elysium (99901), HyperEVM (999) and peaq (3338), neither GoPlus nor Honeypot.is covers the chain, so a check there with a token, spender or contract is incomplete. On Robinhood Chain (4663), Avalanche (43114) and Optimism (10), GoPlus covers token and spender risk, Honeypot.is does not cover the chain, and approvals come from recent logs only. The docs page has the skill, the MCP config, and the verdict rules.'),
    pre(CHECK_CURL),
    p(a('/docs', 'Open the docs'), ' · ', a(GITHUB_URL, 'GitHub')),
    h2('Contracts'),
    p('BNB Chain and BSC testnet are live. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no Custos contracts. The same deployer nonce put the mainnet hub at the testnet mock address and the mainnet registry at the testnet hub address.'),
    h2('Frequently asked questions'),
    ...FAQ.flatMap((entry) => [h3(entry.question), p(entry.answer)]),
  ],
  '/activate': [
    h1('Agents'),
    p('Connect the wallet you already use in this browser. Custos reads your Agent ID, shows whether the hub marks the wallet protected, and sends activate only when you press the button.'),
    h2('Wallet'),
    WALLET_NOTE,
    p('You need an Agent ID before the first activate or report.'),
  ],
  '/scanner': [
    h1('Check'),
    p('Token scans are free and need no API key. A transaction check needs the API key of a Custos account, and this page does not send one, so the API refuses it and the transaction is unchecked. To check a transaction, use the API, the skill or the custosprotocol-mcp server with your key. The transaction form still reads the community registry for the target address. This page does not connect a wallet and does not send a transaction.'),
    h2('Token scan'),
    p('Looks for honeypots, high taxes, owner privileges, upgradeable code, thin or unlocked liquidity, and Custos registry reports. Free data only; a source that is down is shown, not guessed.'),
  ],
  '/report': [
    h1('Report'),
    p('Agent ID holders can file one community report. You confirm CustosRegistry.report in your wallet. Custos does not take a wallet key.'),
    h2('Community registry'),
    p(REGISTRY),
    h2('Wallet'),
    WALLET_NOTE,
  ],
  '/dashboard': [
    p('Live activity'),
    h1('Dashboard'),
    p('Agent ID wallets that activated on CustosHub, other agents that use Custos, and the checks they ran before signing. This page is read-only and does not connect a wallet.'),
  ],
  '/stats': [
    p('Live numbers'),
    h1('Stats'),
    p('How many transactions AI agents checked with Custos before signing, and how many Custos flagged. This page is read-only and does not connect a wallet.'),
    p('Read live from the Custos API. This page refreshes every minute.'),
    h2('What these numbers mean'),
    {
      ul: [
        ['Safe: the checks finished and nothing risky was found.'],
        ['Warn: something needs a look before signing, or a check did not finish.'],
        ['Flagged danger: a strong risk signal, such as a honeypot, an unlimited allowance, or a flagged address. The agent should not sign.'],
        ['Danger catch rate: the danger checks divided by all checks that got a verdict.'],
        ['Flagged rate: the warn and danger checks together, divided by all checks that got a verdict.'],
        ['A danger verdict means Custos flagged the transaction as risky. It is not proof of a scam, and a safe verdict is not a guarantee.'],
        ['Counts are approximate and can be a little low: when many checks arrive at the same moment, a few are not counted. They are never inflated.'],
        ['There is no trend over time yet. Custos keeps running totals, not daily counts.'],
      ],
    },
  ],
  '/policies': [
    h1('Policies'),
    p('Set spending limits for an agent wallet. It works on every EVM chain Custos covers and on Solana, Starknet, Sui, Tron, TON, NEAR and Stellar. POST /check enforces them on top of the threat check, and only ever makes a verdict stricter. You sign the policy as a message in your own wallet (personal_sign on EVM chains). Custos never asks for a wallet key, a seed phrase, or a pairing code, and signing sends nothing on-chain.'),
  ],
  '/revoke': [
    h1('Revoke approvals'),
    p('See which tokens and collections a wallet has approved, which approvals look risky, and revoke them, on every EVM chain Custos covers and on the other chains that have permissions to take away. Revoking sends an on-chain transaction from your own browser wallet: you confirm each one, and Custos never holds a key, asks for a seed phrase, or sends anything for you. The risk label comes from GoPlus data where there is any, on-chain reads, and the Custos registry, and is a guide, not a guarantee.'),
    { ul: NON_EVM_CHAINS.map((chain) => [MODELS[chain]]) },
  ],
  '/billing': [
    h1('Billing'),
    p(BILLING_INTRO),
    h2('Account'),
    h3('Sign in with email'),
    p(EMAIL_INTRO),
    h3('Or create an account without email'),
    p('A free account has 25 checks each month. It needs no email address and no wallet.'),
    p(KEY_MEMORY_NOTE),
    h2('Prepaid checks'),
    p(DEPOSIT_INTRO),
    h2('30 day plans'),
    p(PLANS_INTRO),
    h2('API keys'),
    p(ROTATE_NOTE),
    p(LEAK_NOTE),
    h2('Email addresses'),
    p(EMAILS_INTRO),
    h2('Connected apps'),
    p(APPS_INTRO),
    h2('Sign out everywhere'),
    p(SIGN_OUT_ALL_INTRO),
    h2('Recover account'),
    p(RECOVER_INTRO),
    h2('Security and gas'),
    p(NO_GAS_NOTE),
    p(TRANSFER_NOTE),
    p(NO_KEYS_NOTE),
    p(TERMS_CHECK_NOTE),
  ],
  '/connect': [
    h1('Connect an app'),
    p(CONNECT_INTRO),
    h2('Start in your app'),
    p(CONNECT_EMPTY),
    pre(MCP_REMOTE_URL),
    h2('What it gets'),
    p('If you approve, the app can:'),
    { ul: CONNECT_ALLOWS.map((item) => [item]) },
    p('It never gets:'),
    { ul: CONNECT_NEVER.map((item) => [item]) },
    p(CONNECT_ENDS),
    h2('Your account'),
    p(EMAIL_INTRO),
    p(CONNECT_MEMORY),
  ],
  '/docs': [
    p('Copy and use'),
    h1('Docs'),
    p('Add the skill, connect to the hosted MCP server, run the stdio server, or call the API yourself. Every path reviews the transaction before a signature. Checks need the API key of a Custos account (POST /v1/accounts, 25 free checks per UTC month): the API and the hosted server read it from the Authorization header, and the stdio server reads it from CUSTOS_API_KEY. Custos never asks for a wallet key and never signs.'),
    h2('Verdicts'),
    p('The API returns verdict safe, warn, or danger, plus complete, reasons, and providers. Map that onto one action. Danger means do not sign, even when complete is false. complete false is warn when the verdict is not danger. A provider_failed reason only means that provider did not answer. The explanation says the check is incomplete only when complete is false.'),
    ...VERDICT_RULES.flatMap((rule) => [h3(rule.title), p(rule.text)]),
    h2('Skill'),
    p('The skill tells an agent to POST the transaction to /check before it signs on chain 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, then obey block, warn, or allow.'),
    pre(SKILL_INSTALL),
    p(a(`${GITHUB_URL}/tree/main/skill/custos`, 'skill/custos on GitHub')),
    h2('Automatic pre-sign protection'),
    p('The MCP server instructions and the skill tell an agent to check every BSC, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR, or Stellar transaction, approval, or swap before it signs, not to sign on danger, and to ask you on warn. Models usually comply, but that is not guaranteed. The local npm server sends the instructions starting with custosprotocol-mcp 0.2.1.'),
    h3('Claude Code hook'),
    p('For enforcement, add the PreToolUse hook to .claude/settings.json. It reads recognized baw and cast commands, stops the command on danger, and asks you on warn. It cannot see other tools or every command, and it lets a command through when the check is unavailable unless CUSTOS_FAIL_CLOSED=1. It does not send a Custos API key, so the hosted API refuses its checks and every command counts as unchecked. It never signs and never reads a wallet key.'),
    p(a(`${GITHUB_URL}/tree/main/hooks`, 'hooks on GitHub')),
    h2('Add to ChatGPT / Claude'),
    p('ChatGPT and Claude can add Custos by URL. The connector is read-only, and it does not sign. custos_check needs a Custos account. A client that supports MCP sign in (OAuth) opens a Custos page where you sign in with a 6 digit email code or an API key and approve it. A client that can send headers can send your API key in the Authorization header instead. With neither, the other tools work, but checks are refused: run custosprotocol-mcp with CUSTOS_API_KEY there. Tools are custos_check, custos_report, custos_status, custos_activate, and custos_log_check. custos_activate and custos_log_check (which records a check on-chain from an activated wallet, BNB Smart Chain only) return an unsigned transaction. Value is always 0, only gas is spent, and nothing may be executed without your explicit yes.'),
    pre(MCP_REMOTE_URL),
    h3('ChatGPT'),
    p('Settings, then Apps & Connectors, then Advanced settings. Turn on developer mode, then Create a connector and paste the URL.'),
    h3('Claude'),
    p('Settings, then Connectors, then Add custom connector, and paste the URL. The first check asks you to sign in to Custos. To use an API key instead, add a request header named Authorization with the value Bearer, a space, and your Custos API key. Claude does not let you change request headers later, so to use another key, remove the connector and add it again. On Team and Enterprise plans, an owner adds custom connectors in Admin settings. The Free plan allows one custom connector.'),
    h2('MCP server'),
    p('custosprotocol-mcp is a stdio server for desktop clients. The same tools are hosted at the connector URL above. npx custosprotocol-mcp starts the local server. Set CUSTOS_API_KEY to the API key of your Custos account: without it checks are refused. Do not send a wallet key or a seed.'),
    h3('Any MCP client'),
    p('Launch the stdio command npx -y custosprotocol-mcp. CUSTOS_API_KEY is needed for checks. CUSTOS_API_URL is optional.'),
    h2('API'),
    p('POST /check with chainId, from, to, data, and value, and send the API key of your account as Authorization: Bearer custos_... A check without it gets a 401 and is unchecked. Unknown fields are rejected, including a wallet key or a seed. GET /health returns { "ok": true }. GET /report/<address>?chainId= returns registry counts. chainId is 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338. For Solana, send chain "solana" with transaction and signer instead. For Starknet, send chain "starknet" with account and calls. For Sui, send chain "sui" with transaction and sender. For Tron, send chain "tron" with transaction and, if you like, owner. For TON, send chain "ton" with transaction and wallet. For NEAR, send chain "near" with transaction and signerId. For Stellar, send chain "stellar" with transaction and signer. The report route defaults to 97. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no registry.'),
    p(a('/billing', 'Create an account, add checks and manage API keys')),
    h3('curl'),
    pre(CHECK_CURL),
    h3('fetch'),
    pre(CHECK_FETCH),
    h3('Starknet'),
    pre(CHECK_STARKNET),
    h3('Sui'),
    pre(CHECK_SUI),
    h3('Tron'),
    pre(CHECK_TRON),
    h3('TON'),
    pre(CHECK_TON),
    h3('NEAR'),
    pre(CHECK_NEAR),
    h3('Stellar'),
    pre(CHECK_STELLAR),
    h2('Account security'),
    p(ROTATE_NOTE),
    ...ACCOUNT_API_NOTES.map((note) => p(note)),
    p(LEAK_NOTE),
    p(a('/billing', 'Manage your account')),
  ],
  '/terms': legal('Terms of Use', 'The rules for using Custos, in plain English.', TERMS, 'Questions about these terms?', ['/privacy', 'Privacy Policy']),
  '/privacy': legal('Privacy Policy', 'What Custos processes, why, and who else sees it.', PRIVACY, 'Privacy questions or requests?', ['/terms', 'Terms of Use']),
}

export { escapeHtml }

function inline(part: Inline): string {
  if (typeof part === 'string') return escapeHtml(part)
  return `<a href="${escapeHtml(part.href)}">${escapeHtml(part.text)}</a>`
}

function block(b: Block): string {
  if ('h1' in b) return `<h1>${escapeHtml(b.h1)}</h1>`
  if ('h2' in b) return `<h2>${escapeHtml(b.h2)}</h2>`
  if ('h3' in b) return `<h3>${escapeHtml(b.h3)}</h3>`
  if ('p' in b) return `<p>${b.p.map(inline).join('')}</p>`
  if ('ul' in b) return `<ul>${b.ul.map((item) => `<li>${item.map(inline).join('')}</li>`).join('')}</ul>`
  return `<pre><code>${escapeHtml(b.pre)}</code></pre>`
}

function nav(label: string, links: ReadonlyArray<[string, string]>): string {
  return `<nav aria-label="${label}"><ul>${links.map(([href, text]) => `<li>${inline(a(href, text))}</li>`).join('')}</ul></nav>`
}

function noscriptBlock(header: Block[], content: Block[]): string {
  const legalAt = SITE_LINKS.findIndex(([href]) => href === '/terms')
  const head = [`<p>${inline(a('/', 'Custos'))}</p>`, ...header.map(block), nav('Primary', SITE_LINKS.slice(0, legalAt))]
  const footer = [block(p(FOOTER)), nav('Legal', SITE_LINKS.slice(legalAt))]
  return [
    `<noscript id="${NOSCRIPT_ID}">`,
    `<header>${head.join('')}</header>`,
    `<main>${content.map(block).join('\n')}</main>`,
    `<footer>${footer.join('')}</footer>`,
    '</noscript>',
  ].join('\n')
}

/** The <noscript> block for a public route: brand, navigation, the route's content, and the footer. */
export function noscriptHtml(path: string): string {
  const content = ROUTE_CONTENT[path]
  if (!Object.hasOwn(PUBLIC_ROUTES, path) || !content) throw new Error(`no prerendered content for ${path}`)
  return noscriptBlock(path === '/' ? [] : SUMMARY, content)
}

/** Main content of the not-found page, as renderMissing in pages.ts shows it. */
export const MISSING_CONTENT: Block[] = [h1('Page not found'), p(a('/', 'Back to the start'))]

/**
 * The <noscript> block of the two non-page shells: "app" (/wallet/0x…, /agent/0x…; the per-address content needs
 * the API, so it only carries the site summary) and "missing" (unknown pages).
 */
export function shellNoscriptHtml(kind: 'app' | 'missing'): string {
  return kind === 'app' ? noscriptBlock([], SUMMARY) : noscriptBlock([], MISSING_CONTENT)
}

export const FAQ_JSONLD_ID = 'faq-jsonld'
const FAQ_JSONLD = new RegExp(`[ \\t]*<script type="application/ld\\+json" id="${FAQ_JSONLD_ID}">[^<]*</script>\\n?`)

function replaceNoscript(html: string, noscript: string): string {
  return replaceOnce(html, new RegExp(`<noscript id="${NOSCRIPT_ID}">[\\s\\S]*?</noscript>`), noscript, 'noscript block')
}

/** Built index.html minus the landing-only FAQ JSON-LD. */
function withoutFaqJsonLd(html: string): string {
  return replaceOnce(html, FAQ_JSONLD, '', 'FAQ JSON-LD block')
}

/**
 * index.html (as built, with the landing noscript block and FAQ JSON-LD) rewritten for a public route: its head
 * (see rewriteHead in headhtml.ts), its noscript block, and no FAQ JSON-LD unless the route is "/".
 */
export function renderRouteHtml(indexHtml: string, path: string): string {
  if (!Object.hasOwn(PUBLIC_ROUTES, path)) throw new Error(`not a public route: ${path}`)
  const html = rewriteHead(path === '/' ? indexHtml : withoutFaqJsonLd(indexHtml), metaForPath(path))
  return replaceNoscript(html, noscriptHtml(path))
}

/**
 * The shell for /wallet/0x… and /agent/0x…: index.html's head (the Worker rewrites it per address) with the
 * neutral noscript block and no FAQ JSON-LD.
 */
export function renderAppShellHtml(indexHtml: string): string {
  return replaceNoscript(withoutFaqJsonLd(indexHtml), shellNoscriptHtml('app'))
}

/** The shell for unknown pages: "Page not found" head and noscript, no canonical or og:url, robots noindex. */
export function renderNotFoundHtml(indexHtml: string): string {
  const html = rewriteHead(withoutFaqJsonLd(indexHtml), metaForPath('/__not-found__'))
  return replaceNoscript(html, shellNoscriptHtml('missing'))
}

/**
 * index.html source as built: the placeholder replaced by the landing page's noscript block, and the FAQPage
 * JSON-LD in <head> so readers without JavaScript see it too. A data block (type application/ld+json) is never
 * executed, so the script-src CSP does not apply; see README.md "Structured data and CSP".
 */
export function injectLandingNoscript(indexHtml: string): string {
  const html = replaceOnce(indexHtml, new RegExp(NOSCRIPT_PLACEHOLDER), noscriptHtml('/'), 'noscript placeholder')
  return replaceOnce(html, /<\/head>/, `  <script type="application/ld+json" id="${FAQ_JSONLD_ID}">${faqJsonLd()}</script>\n  </head>`, '</head>')
}

