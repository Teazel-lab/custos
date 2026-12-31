import { GITHUB_URL } from './config'
import { el, externalLink } from './dom'
import { routeLink } from './router'

export const LEGAL_UPDATED = '16 December 2026'
export const ISSUES_URL = `${GITHUB_URL}/issues`

/** A block is a paragraph (string) or a bulleted list (string[]). */
export type LegalBlock = string | string[]
export type LegalSection = { title: string; blocks: LegalBlock[] }

export const TERMS: LegalSection[] = [
  {
    title: 'Who we are',
    blocks: [
      'Custos Protocol ("Custos", "we") is run by Harold, known as Teazel. These terms cover the website, the API at api.custosprotocol.com, the hosted MCP server, the npm package custosprotocol-mcp, and the Custos smart contracts (together, "the service"). By using the service you agree to these terms.',
    ],
  },
  {
    title: 'What Custos does',
    blocks: [
      'Custos gives automated, best-effort risk verdicts (safe, warn or danger) for transactions before they are signed on BNB Chain (56), BSC testnet (97), Base (8453), Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), peaq (3338), Solana mainnet, Starknet mainnet, Sui mainnet, Tron mainnet, TON mainnet, NEAR mainnet and Stellar mainnet, and risk scores for tokens. To do this it uses transaction simulation, GoPlus, Honeypot.is, the public ScamSniffer scam-address list hosted on GitHub, public RPC nodes, and reports filed in the CustosRegistry contract.',
    ],
  },
  {
    title: 'No guarantees and no advice',
    blocks: [
      [
        'Verdicts and scores are not guarantees. A "safe" result does not mean a transaction or token is safe.',
        'They are not financial, legal or investment advice.',
        'Any reputation scores Custos provides are automated estimates, not guarantees.',
        'They may be wrong, incomplete or unavailable. Outside providers can fail or time out; when a check could not finish, the result is marked as incomplete.',
      ],
      'Use Custos as one signal among others, and use your own judgement.',
    ],
  },
  {
    title: 'You stay in control',
    blocks: [
      'You and your agent decide on and sign every transaction yourselves. Custos never signs for you, never holds your funds, never takes custody of anything, and never asks for your private key or seed phrase. If anyone claiming to be Custos asks for them, it is not us.',
    ],
  },
  {
    title: 'Acceptance of these terms',
    blocks: [
      'Using the website, the API, the hosted MCP server or the npm package constitutes acceptance of these terms and of the Privacy Policy.',
      'Visitors must accept the terms on their first visit to the website, and wallet actions on the site (connecting a wallet, activating, reporting, signing a policy, revoking approvals) require that acceptance. If the terms change materially, the site may ask for your acceptance again.',
    ],
  },
  {
    title: 'Accounts, checks and payments',
    blocks: [
      'You can create a Custos API account and get an API key. The API key identifies your account. It is not a wallet key: it cannot sign a transaction or move funds. It is shown once and we cannot recover it. Keep it secret, because anyone who has it can use the checks of your account.',
      'Every transaction check and signature check needs an API key. Checks are counted like this:',
      [
        'Free checks: each account gets 25 free checks per UTC calendar month. Unused free checks do not carry over.',
        'Prepaid checks: after the free checks, a check costs $0.005 from the prepaid balance of the account. The minimum deposit is $1, which buys 200 checks. Prepaid checks never expire.',
        'Plans: a plan lasts 30 days. You pay for it once and it does not renew automatically. Starter is $29 for 6,000 checks with 1 API key. Team is $109 for 23,000 checks with up to 10 API keys and higher rate limits. Company is $229 for 47,000 checks with up to 50 API keys and the highest rate limits. Checks that are left when a plan ends are gone.',
        'Order: while a plan is active, its checks are used first. When they run out, checks use the free checks and then the prepaid balance. When nothing is left, a check with an API key is refused and the transaction is unchecked.',
      ],
      'A transaction or signature check without an API key is refused, and the transaction or signature is unchecked. Token scans, approval lists, spending policies, registry lookups and stats need no API key and do not use up checks.',
      'Deposits and plans are paid in USDC on Base mainnet, through the x402 protocol or with a normal USDC transfer from your own wallet. Payments go only to 0x46812349266F3D638871080CdF10e8502DC57d03. Pay only through the deposit and plan requests of the API or through the billing page: a transfer to that address is credited to an account only when the wallet that sent it claims it there within 7 days.',
      'With x402 you sign the USDC transfer with your own wallet, and a payment facilitator, Coinbase CDP (Coinbase Developer Platform), verifies it and settles it on Base. With a normal transfer you send the transaction yourself, pay its network fee, and sign a message that proves the wallet is yours. Custos never holds your wallet keys.',
      'A prepaid balance is credit for checks. Settled on-chain USDC payments, unused prepaid balances and unused plan checks are not refundable, except where the law requires it.',
    ],
  },
  {
    title: 'Spending policies',
    blocks: [
      'Owner-signed spending policies are a convenience, not a guarantee.',
      [
        'If the policy store is unavailable, policies are not enforced, and the check result says so.',
        'Daily caps only count checks that carry the agent\'s signed auth header. Transactions sent without a Custos check, or checked without that header, are not counted.',
      ],
    ],
  },
  {
    title: 'Revoking approvals',
    blocks: [
      'The /revoke page only builds unsigned transactions that you sign and confirm yourself in your own wallet.',
    ],
  },
  {
    title: 'Smart contracts and on-chain actions',
    blocks: [
      'The CustosHub (0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945) and CustosRegistry (0x062D0452187094C1B2dd546B6a793A50eBDBfd06) contracts on BNB Chain have no owner or admin powers and are not upgradeable proxies, so we cannot change how they work.',
      'Anything you do on-chain, such as activating a wallet, filing a report or logging a check, is public and cannot be undone. Reports must be truthful. Do not file false, abusive or retaliatory reports.',
    ],
  },
  {
    title: 'Fair use',
    blocks: [
      'The API, the hosted MCP server and the npm package are rate limited. When you use them, do not:',
      [
        'abuse the service or try to get around its rate limits;',
        'scrape the service or its data in order to resell it;',
        'attack, overload, probe or otherwise interfere with the service or the people using it.',
      ],
      'We may block access that breaks these rules.',
    ],
  },
  {
    title: 'No warranty and limits of liability',
    blocks: [
      'The service is provided "as is" and "as available", without warranties of any kind. To the extent permitted by law, Custos Protocol and the people who run it are not liable for any loss or damage arising from your use of the service or from relying on its verdicts, scores or policies, including lost funds.',
    ],
  },
  {
    title: 'Changes to these terms',
    blocks: [
      'We may update these terms. The date at the top of this page shows when they last changed. If you keep using the service after a change, you accept the updated terms.',
    ],
  },
]

export const PRIVACY: LegalSection[] = [
  {
    title: 'Summary',
    blocks: [
      'Custos needs the transactions and addresses you ask it to check, and little else. If you create an API account, it also needs the account and payment records described below, and your email address if you sign in with one. It never collects private keys, seed phrases, pairing codes or your login sessions on other services. This page explains what is processed, why, and who else sees it. Custos Protocol is run by Harold, known as Teazel.',
    ],
  },
  {
    title: 'What we process',
    blocks: [
      [
        'Transactions you check: the wallet addresses and transaction data (chain, from, to, calldata, value) sent to /check or through the MCP server, and the tokens you look up.',
        'Check results: cached for about 60 seconds under a hash of the request, so repeated identical checks are fast.',
        'Spending policies: the policy settings, the owner address, nonces and the signatures that authorize changes. The stored policy record keeps the settings, their hash, the owner, the nonce and the time of the last update.',
        'Daily caps: hourly spend totals per agent, used to enforce daily caps.',
        'Aggregate stats: total checks, counts per verdict and per chain, and truncated hashes of the "from" address with a count per wallet.',
        'Client names: the name a client reports about itself (for example, an MCP client) with usage counts. No addresses or IP addresses are stored with these.',
      ],
    ],
  },
  {
    title: 'Accounts and payments',
    blocks: [
      'If you create a Custos API account, Custos stores these records in its billing database (Cloudflare D1):',
      [
        'The account id, the time it was created, and SHA-256 hashes of its API keys. The keys themselves are never stored.',
        'The names you give to extra API keys, and when those keys were added or revoked. Do not put personal information in a key name.',
        'The free checks used in the month, the prepaid balance, and the plan with its remaining checks and end date.',
        'A record of each deposit and plan payment: the payer wallet address, the payment nonce, the amount, the status, the transaction hash and the times.',
        'The time of the last check and of the last balance reminder. An account with prepaid checks and no check for more than 30 days gets a reminder in its next balance or check answer.',
        'If you sign in with email: your email address, and SHA-256 hashes of the codes we email you and of your sign ins on the website, with their times. The codes and sign ins themselves are never stored.',
        'If you connect an app to your account: the name and return addresses that the app registered, and SHA-256 hashes of the access it got, with their times.',
      ],
      'You can use an account without an email address. If you give one, Custos uses it to find your account and to send you codes: to sign in, to change or remove an email address, and to confirm a new primary API key, a sign out everywhere or a recovery of the account. Resend, an email delivery service, receives the address and the email with the code each time. When you change your address, that includes the new one. The billing records do not include the transactions you check. Checks sent without an API key are refused and create no billing records.',
      'When you pay with x402, the Coinbase CDP facilitator receives the signed payment data (payer wallet address, recipient, amount, validity times, nonce and signature) and a short description of what is bought, to verify the payment and settle it. When you pay with a normal USDC transfer, Custos checks the message that your wallet signed, does not store it, and reads the transaction from a Base RPC provider. Payments are public on the Base blockchain.',
    ],
  },
  {
    title: 'Wallets activated on CustosHub',
    blocks: [
      'If you activate a wallet on CustosHub, Custos keeps an audit trail for that wallet: the time, chain, target, verdict, score and reasons of each check. It does not include calldata, value or IP address. It keeps up to the newest 100 checks per wallet, and it is shown publicly on the wallet audit page and through the API.',
      'For activated wallets, Custos also records the targets that got a warn or danger verdict, to track verdicts and build the leaderboard. These targets are also public, through the wallet verdicts API and the leaderboard.',
    ],
  },
  {
    title: 'IP addresses and logs',
    blocks: [
      'Custos uses your IP address for rate limiting (for IPv6, the /64 prefix). Custos does not store IP addresses in its own check records. Cloudflare, which hosts the service, processes request data as part of running it.',
      'For each check that is not served from the cache, the API writes its own log line to Cloudflare with the route, chain, verdict, score and reason codes. That log line does not include addresses or calldata.',
      'Separately, Cloudflare\'s request logs for the API may include the request URL, along with request metadata such as your IP address. For lookups like /token/:chainId/:address and /v1/wallets/:address, the URL contains the token or wallet address.',
    ],
  },
  {
    title: 'Plain-English explanations',
    blocks: [
      'When this feature is turned on, the verdict and its reason findings are sent to an AI language-model provider (the OpenAI API) to rewrite the explanation in plain English. The findings can include the recipient, spender or token addresses named in the transaction.',
    ],
  },
  {
    title: 'Who else sees data',
    blocks: [
      [
        'Cloudflare hosts the website and the API, including the billing database, and provides Cloudflare Web Analytics.',
        'GoPlus, Honeypot.is and public RPC providers receive the addresses, tokens and transactions being checked. The ScamSniffer list is downloaded from GitHub.',
        'The AI provider described above, when that feature is on.',
        'SPACE ID\'s Agent ID service (agentid.prd.space.id) receives activated wallet addresses when Custos looks up their Agent ID names.',
        'Coinbase, through its CDP payment facilitator, receives the signed payment data when you pay for prepaid checks or a plan with x402.',
        'Resend receives your email address and the email with the code, when you sign in with email, when you change or remove an email address (for a change, the new address too), and when you confirm a new primary API key, a sign out everywhere or a recovery of the account.',
        'An app that you connect to your account can run checks with it and read its usage, until you disconnect the app.',
      ],
      'Activations, reports, logged checks and USDC payments on-chain are public and permanent, and anyone can read them.',
    ],
  },
  {
    title: 'The website',
    blocks: [
      'The site\'s own code sets no cookies and uses no sessionStorage. The only thing it stores in your browser is a record that you accepted the terms (the accepted terms version and the time you accepted), kept in localStorage. It stays in your browser and is never sent to Custos.',
      'The site uses Cloudflare Web Analytics to measure page visits in aggregate: which pages are viewed, the referring site, browser, device type, country, and page load times. It is cookie-free: it sets no cookies and stores nothing in your browser, and Cloudflare states that it does not fingerprint visitors or track them across sites. The beacon script loads from Cloudflare and reports to Cloudflare, so Cloudflare sees your IP address, like any web request. Custos only sees the aggregate counts.',
      'When you connect a wallet, that happens in your browser with your own wallet extension. The site asks your wallet to sign and never sees your keys.',
      'The site in your browser talks directly to public RPC providers (for BNB Chain and Base) and to the Custos API, so they see your IP address, like any web request.',
    ],
  },
  {
    title: 'How long data is kept',
    blocks: [
      'Cached check results expire within about a minute, and cached token scans within about 10 minutes. Stats, audit trails and policies are kept while the service runs, or until they are replaced or trimmed (audit trails keep up to the newest 100 checks per wallet). Account and payment records, including the hashes of revoked API keys and an email address linked to the account, are also kept while the service runs. The records of emailed codes, with the address they were sent to, are deleted after about a day. Records of website sign ins are deleted after about 7 days, and records of the access of an app about 30 days after it was last renewed. There is no fixed deletion schedule, but you can ask us about the off-chain data we hold or request that it be removed. On-chain data cannot be removed by anyone.',
    ],
  },
  {
    title: 'Changes to this policy',
    blocks: [
      'We may update this policy. The date at the top of this page shows when it last changed.',
    ],
  },
]

export function renderTerms(root: HTMLElement): () => void {
  root.append(legalPage('Terms of Use', 'The rules for using Custos, in plain English.', TERMS, 'Questions about these terms?'))
  return () => {}
}

export function renderPrivacy(root: HTMLElement): () => void {
  root.append(legalPage('Privacy Policy', 'What Custos processes, why, and who else sees it.', PRIVACY, 'Privacy questions or requests?'))
  return () => {}
}

function legalPage(title: string, lede: string, sections: LegalSection[], contactPrompt: string): HTMLElement {
  return el('div', {
    class: 'legal',
    children: [
      el('header', {
        class: 'page-head',
        children: [
          el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Legal' })] }),
          el('h1', { text: title }),
          el('p', { text: lede }),
          el('p', { class: 'meta', text: `Last updated: ${LEGAL_UPDATED}` }),
        ],
      }),
      el('article', {
        class: 'panel legal-body',
        children: [
          ...sections.map(section),
          el('section', {
            children: [
              el('h2', { text: 'Contact' }),
              el('p', {
                children: [
                  `${contactPrompt} Open an issue on the Custos GitHub repository: `,
                  externalLink(ISSUES_URL, 'github.com/Teazel-lab/custos/issues'),
                  '. GitHub issues are public, so please don\'t post personal information there.',
                ],
              }),
            ],
          }),
          el('p', {
            class: 'meta legal-related',
            children: title === 'Terms of Use'
              ? ['See also the ', routeLink('/privacy', 'Privacy Policy'), '.']
              : ['See also the ', routeLink('/terms', 'Terms of Use'), '.'],
          }),
        ],
      }),
    ],
  })
}

function section({ title, blocks }: LegalSection): HTMLElement {
  return el('section', {
    children: [
      el('h2', { text: title }),
      ...blocks.map((block) => typeof block === 'string'
        ? el('p', { text: block })
        : el('ul', { children: block.map((item) => el('li', { text: item })) })),
    ],
  })
}
