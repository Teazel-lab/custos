import {
  applyAddressPaste,
  buildCheckRequest,
  fetchReport,
  fetchToken,
  postCheck,
  severityClass,
  type CheckResponse,
  type Reason,
  type ReportResponse,
  type ScannerFields,
  type TokenScanResponse,
} from './api'
import { activateWallet, chainError, readAgent, readProtected, reportTarget, type AgentRead } from './chain'
import {
  AGENT_ID_URL,
  bscscanAddress,
  bscscanTx,
  CHAIN_IDS,
  CHAINS,
  contractsReady,
  GITHUB_URL,
  REPORT_REASONS,
  sourcifyUrl,
  type AnyChain,
  type ChainId,
  type ReportReason,
} from './config'
import { el, externalLink, field, input, logoMark, shortAddress, terminal } from './dom'
import { doodle, type DoodleName } from './doodles'
import { FAQ, faqJsonLd } from './faq'
import { reasonLines, summaryLine } from './plain'
import { routeLink } from './router'
import { createGateScope, hasAcceptedTerms, setButtonBusy, type GateScope } from './terms'
import {
  CHECK_CARD,
  CHECK_CURL,
  CHECK_FETCH,
  CHECK_NEAR,
  CHECK_STARKNET,
  CHECK_STELLAR,
  CHECK_SUI,
  CHECK_TON,
  CHECK_TRON,
  HOOK_SETTINGS,
  MCP_CARD,
  MCP_CLAUDE_CODE,
  MCP_CLAUDE_DESKTOP,
  MCP_CURSOR,
  MCP_GENERIC,
  MCP_INIT_CURL,
  MCP_REMOTE_URL,
  SKILL_CARD,
  SKILL_INSTALL,
  VERDICT_RULES,
} from './snippets'
import { isNonEvm, NON_EVM, NON_EVM_CHAINS, type NonEvmChain } from '../../api/src/policychain'
import arbitrumMark from './assets/arbitrum.svg'
import arcMark from './assets/arc.png'
import elysiumMark from './assets/elysium.jpg'
import robinhoodMark from './assets/robinhood.jpg'
import solanaMark from './assets/solana-logomark.svg'
import starknetMark from './assets/starknet-symbol.svg'
import suiMark from './assets/sui-droplet.svg'
import tronMark from './assets/tron.svg'
import tonMark from './assets/ton-symbol.svg'
import nearMark from './assets/near-logomark.svg'
import stellarMark from './assets/stellar-symbol.svg'
import avalancheMark from './assets/avalanche.svg'
import hyperevmMark from './assets/hyperevm.svg'
import optimismMark from './assets/optimism.svg'
import peaqMark from './assets/peaq.png'
import worldchainMark from './assets/worldchain.svg'
import baseMark from './assets/base-square.svg'
import bnbMark from './assets/bnb-chain.svg'
import ethereumMark from './assets/ethereum.svg'
import polygonMark from './assets/polygon.svg'
import owlWhite from './assets/owl-white.webp'
import {
  browserWallet,
  connectWallet,
  discoveredProviders,
  subscribeDiscovery,
  subscribeWallet,
  switchNetwork,
  walletError,
  walletState,
  type Eip1193Provider,
} from './wallet'

export function renderLanding(root: HTMLElement): () => void {
  const contracts = contractList()
  const headline = el('h1')
  headline.append(document.createTextNode('Check before'), el('span', { class: 'headline-line', text: 'Your Agent Signs' }))
  const primary = routeLink('/scanner', 'Scan a token for free', 'button')
  primary.append(arrowIcon())
  const secondary = routeLink('/#how', 'See how it works', 'play-link')
  root.append(
    el('section', {
      class: 'stage',
      attrs: { 'aria-label': 'Introduction' },
      children: [
        el('div', {
          class: 'stage-copy',
          children: [
            el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Pre-sign security for AI agents' })] }),
            headline,
            el('p', { class: 'hero-trust', text: "When money is involved, trust isn't optional." }),
            el('p', {
              class: 'lede',
              text: 'Custos simulates every transaction your AI agent is about to sign on BNB Chain, Base, Ethereum, Arbitrum, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron or TON, reads every one on NEAR, which has no simulation, and on Stellar, where it simulates contract calls, and flags drainers, unlimited approvals and scam addresses before any funds move.',
            }),
            el('div', { class: 'hero-actions', children: [primary, secondary] }),
            featureRow(),
          ],
        }),
        doodle('sparks', 'hero-sparks'),
        heroScene(),
        el('div', { class: 'stage-foot', children: [networksStrip(), comingSoonStrip()] }),
        heroRail(),
      ],
    }),
    el('section', {
      class: 'lights',
      attrs: { 'aria-labelledby': 'lights-title' },
      children: [
        el('div', {
          class: 'lights-inner',
          children: [
            el('h2', { attrs: { id: 'lights-title' }, text: 'Every check ends in one of three lights' }),
            el('div', {
              class: 'grid-3',
              children: [
                verdictCard('safe', 'Safe', 'Reputation checks finished and no warn or danger signal fired. If ScamSniffer fails, or neither GoPlus nor Honeypot.is covers a token, complete is false and the verdict is warn.'),
                verdictCard('warn', 'Warn', 'Something needs a look: an allowance, value leaving the sender, a community report, or a reputation check that did not finish.'),
                verdictCard('danger', 'Danger', 'A stronger signal, such as a honeypot, an unlimited allowance, or a flagged address.'),
              ],
            }),
          ],
        }),
      ],
    }),
    el('div', {
      class: 'sheet',
      children: [
    el('section', {
      class: 'panel',
      attrs: { id: 'how' },
      children: [
        el('h2', { text: 'How it works' }),
        el('ol', {
          class: 'steps',
          children: [
            el('li', { children: [doodle('write'), el('strong', { text: 'The agent builds the transaction.' }), el('span', { text: ' Chain, sender, target, value, and calldata. Custos never receives a key or a seed phrase.' })] }),
            el('li', { children: [doodle('plane'), el('strong', { text: 'The agent POSTs it to /check.' }), el('span', { text: ' The API simulates the call and reads reputation and the community registry. It does not sign or broadcast.' })] }),
            el('li', { children: [doodle('sign'), el('strong', { text: 'The person confirms in their wallet.' }), el('span', { text: ' The verdict is safe, warn, or danger, with reasons. The signature still happens in MetaMask or Binance Wallet.' })] }),
          ],
        }),
      ],
    }),
    useCases(),
    el('section', {
      class: 'split',
      children: [
        el('div', {
          class: 'panel',
          children: [
            el('h2', { text: 'Community registry' }),
            el('p', { text: 'Agent ID holders can file a report against an address. Reason codes are 1 drainer, 2 honeypot, 3 phishing approval or permit, 4 owner can mint or rug, and 5 other. A report is a statement by a holder. It is not proof that a contract is safe or unsafe.' }),
            routeLink('/report', 'File a report', 'button ghost'),
          ],
        }),
        scams(),
      ],
    }),
    el('section', {
      class: 'split',
      attrs: { id: 'docs' },
      children: [
        el('div', {
          class: 'panel',
          children: [
            el('h2', { text: 'Docs' }),
            el('details', {
              class: 'more',
              children: [
                el('summary', { text: 'What to send for each chain' }),
                el('p', { text: 'POST /check with chainId 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, plus from, to, data, and value. For Solana mainnet, POST /check with chain "solana", transaction (the base64 serialized transaction) and signer (the base58 public key) instead of the EVM fields. On Solana the transaction is simulated and GoPlus is the only reputation source (ScamSniffer, Honeypot.is and the Custos registry do not cover it), so a token or address GoPlus cannot answer for makes the check incomplete. For Starknet mainnet, POST /check with chain "starknet", account (the 0x address of the account contract) and calls (each with contract_address, entrypoint and calldata). On Starknet the calls are simulated and decoded, but no reputation source covers it, so a check with an unknown token, spender, recipient or contract is incomplete. For Sui mainnet, POST /check with chain "sui", transaction (the base64 BCS TransactionData, the unsigned bytes from tx.build()) and sender (the 0x address that sends it). On Sui the commands are read and simulated and GoPlus checks the coins, but no source covers addresses or packages, so a check with a recipient or an app package is incomplete. For Tron mainnet, POST /check with chain "tron", transaction (the unsigned transaction from TronWeb, or its raw_data_hex) and optionally owner (the T... address of the wallet). On Tron the bytes are decoded, contract calls are simulated, and GoPlus checks TRC-20 tokens and addresses. A permission update that lets another address control the wallet is danger. For TON mainnet, POST /check with chain "ton", transaction (the TON Connect sendTransaction request, or a message BOC in base64 or hex) and wallet (the UQ... or EQ... address that signs). On TON every message is read, jetton wallets are confirmed with their jetton master and the request is simulated, but no source covers addresses, so a check with a recipient is incomplete. A request that hands over the wallet or sends its whole balance is danger. For NEAR mainnet, POST /check with chain "near", transaction (a transaction in base64, the { signerId, receiverId, actions } an app hands to a wallet, a list of them, or a signMessage request) and signerId (the connected account that signs). Always send signerId with JSON, because a signerId inside the JSON is only what the app claims, and without yours the check is never safe. On NEAR every action is read, also inside delegate actions, and accounts, keys and token balances are looked up, but NEAR has no simulation and no source covers its accounts, so a check with a function call or a recipient is incomplete. A full access key for somebody else, a deleted account or new contract code is danger. For Stellar mainnet, POST /check with chain "stellar", transaction (the transaction envelope in base64 XDR, also a fee bump, a web+stellar:tx link, or { xdr, networkPassphrase }) and signer (the G... address of the connected account). Always send signer, because a transaction only names the accounts it acts for, and that can be somebody else. On Stellar every operation and every contract authorization is read, accounts, signers and balances are looked up, and contract calls are simulated, but no source covers its accounts or assets, so a check with a recipient or an app contract is incomplete. An account merge, an added signer that can act alone, an unlimited approval or a drain is danger. GET /health returns { "ok": true }. GET /report/<address>?chainId= returns registry counts. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no registry. On Arc and World Chain (480), GoPlus covers token risk only (no address security, no Honeypot.is), so a check there with a spender or contract is incomplete. On Elysium (99901), HyperEVM (999) and peaq (3338), neither GoPlus nor Honeypot.is covers the chain, so a check there with a token, spender or contract is incomplete. On Robinhood Chain (4663), Avalanche (43114) and Optimism (10), GoPlus covers token and spender risk, Honeypot.is does not cover the chain, and approvals come from recent logs only. The docs page has the skill, the MCP config, and the verdict rules.' }),
              ],
            }),
            el('div', { class: 'row', children: [routeLink('/docs', 'Open the docs', 'button ghost'), externalLink(GITHUB_URL, 'GitHub', 'button ghost')] }),
          ],
        }),
        terminal('zsh', CHECK_CURL),
      ],
    }),
    el('section', {
      class: 'panel with-doodle',
      children: [
        doodle('links'),
        el('h2', { text: 'Contracts' }),
        el('p', { text: 'BNB Chain and BSC testnet are live. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no Custos contracts. The same deployer nonce put the mainnet hub at the testnet mock address and the mainnet registry at the testnet hub address.' }),
        contracts,
      ],
    }),
    faqSection(),
      ],
    }),
  )
  // FAQPage structured data for this page only. The built index.html already has it (prerender.ts), so it is only
  // added after a client-side navigation from another page, and removed again on the way out. A data block (type
  // application/ld+json) is never executed, so the script-src CSP does not apply to it; see README.md
  // "Structured data and CSP".
  const jsonLd =
    document.getElementById('faq-jsonld') ?? el('script', { attrs: { type: 'application/ld+json', id: 'faq-jsonld' }, text: faqJsonLd() })
  if (!jsonLd.isConnected) document.head.append(jsonLd)
  const stopMotion = landingMotion(root)
  return () => {
    stopMotion()
    jsonLd.remove()
  }
}

/** Lenis and GSAP, fetched only for the landing page and only without prefers-reduced-motion. */
function landingMotion(root: HTMLElement): () => void {
  if (typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return () => {}
  let stopped = false
  let stop = () => {}
  import('./motion')
    .then(({ startLandingMotion }) => {
      if (!stopped) stop = startLandingMotion(root)
    })
    .catch(() => {})
  return () => {
    stopped = true
    stop()
  }
}

/** Reason codes 1 to 4 of the registry, as drawings. Code 5 is anything else. */
function scams(): HTMLElement {
  const items: Array<[DoodleName, string]> = [['drainer', '1 Drainer'], ['honeypot', '2 Honeypot'], ['bait', '3 Phishing'], ['rug', '4 Mint or rug']]
  return el('ul', {
    class: 'scams',
    children: items.map(([name, label]) => el('li', { children: [doodle(name), el('span', { text: label })] })),
  })
}

function faqSection(): HTMLElement {
  return el('section', {
    class: 'panel',
    attrs: { id: 'faq', 'aria-labelledby': 'faq-title' },
    children: [
      el('div', { class: 'faq-head', children: [el('h2', { attrs: { id: 'faq-title' }, text: 'Frequently asked questions' }), doodle('robot-think')] }),
      el('div', {
        class: 'faq-list',
        children: FAQ.map((entry) => el('details', {
          class: 'faq-item',
          children: [el('summary', { text: entry.question }), el('p', { text: entry.answer })],
        })),
      }),
    ],
  })
}

export function renderDocs(root: HTMLElement): () => void {
  root.append(
    el('header', {
      class: 'page-head',
      children: [
        el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Copy and use' })] }),
        el('h1', { text: 'Docs' }),
        el('p', {
          text: 'Add the skill, connect to the hosted MCP server, run the stdio server, or call the API yourself. Every path reviews the transaction before a signature. Checks need the API key of a Custos account (POST /v1/accounts, 25 free checks per UTC month): the API and the hosted server read it from the Authorization header, and the stdio server reads it from CUSTOS_API_KEY. Custos never asks for a wallet key and never signs.',
        }),
        networksStrip(),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'verdicts' },
      children: [
        el('h2', { text: 'Verdicts' }),
        el('p', { text: 'The API returns verdict safe, warn, or danger, plus complete, reasons, and providers. Map that onto one action. Danger means do not sign, even when complete is false. complete false is warn when the verdict is not danger. A provider_failed reason only means that provider did not answer. The explanation says the check is incomplete only when complete is false.' }),
        el('div', {
          class: 'grid-3',
          children: VERDICT_RULES.map((rule) => el('article', {
            class: `panel verdict verdict-${rule.id === 'block' ? 'danger' : rule.id === 'warn' ? 'warn' : 'safe'}`,
            children: [el('h3', { text: rule.title }), el('p', { text: rule.text })],
          })),
        }),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'skill' },
      children: [
        el('h2', { text: 'Skill' }),
        el('p', { text: 'The skill tells an agent to POST the transaction to /check before it signs on chain 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338, then obey block, warn, or allow.' }),
        terminal('skills/custos', SKILL_INSTALL),
        externalLink(`${GITHUB_URL}/tree/main/skill/custos`, 'skill/custos on GitHub', 'button ghost'),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'auto' },
      children: [
        el('h2', { text: 'Automatic pre-sign protection' }),
        el('p', { text: 'The MCP server instructions and the skill tell an agent to check every BSC, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR, or Stellar transaction, approval, or swap before it signs, to stop on block, and to ask you on warn. Models usually comply, but that is not guaranteed. The local npm server sends the instructions starting with custosprotocol-mcp 0.2.1.' }),
        el('h3', { text: 'Claude Code hook' }),
        el('p', { text: 'For enforcement, add the PreToolUse hook to .claude/settings.json. It reads recognized baw and cast commands, stops the command on danger, and asks you on warn. It cannot see other tools or every command, and it lets a command through when the check is unavailable unless CUSTOS_FAIL_CLOSED=1. It does not send a Custos API key, so the hosted API refuses its checks and every command counts as unchecked. It never signs and never reads a wallet key.' }),
        terminal('.claude/settings.json', HOOK_SETTINGS),
        externalLink(`${GITHUB_URL}/tree/main/hooks`, 'hooks on GitHub', 'button ghost'),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'connectors' },
      children: [
        el('h2', { text: 'Add to ChatGPT / Claude' }),
        el('p', { text: 'ChatGPT and Claude can add Custos by URL. The connector is read-only, and it does not sign. custos_check needs a Custos account. A client that supports MCP sign in (OAuth) opens a Custos page where you sign in with a 6 digit email code or an API key and approve it. A client that can send headers can send your API key in the Authorization header instead. With neither, the other tools work, but checks are refused: run custosprotocol-mcp with CUSTOS_API_KEY there. Tools are custos_check, custos_report, custos_status, custos_activate, and custos_log_check. custos_activate and custos_log_check (which records a check on-chain from an activated wallet, BNB Smart Chain only) return an unsigned transaction. Value is always 0, only gas is spent, and nothing may be executed without your explicit yes.' }),
        terminal('Connector URL', MCP_REMOTE_URL),
        el('h3', { text: 'ChatGPT' }),
        el('p', { text: 'Settings, then Apps & Connectors, then Advanced settings. Turn on developer mode, then Create a connector and paste the URL.' }),
        el('h3', { text: 'Claude' }),
        el('p', { text: 'Settings, then Connectors, then Add custom connector, and paste the URL. The first check asks you to sign in to Custos. To use an API key instead, add a request header named Authorization with the value Bearer, a space, and your Custos API key. Claude does not let you change request headers later, so to use another key, remove the connector and add it again. On Team and Enterprise plans, an owner adds custom connectors in Admin settings. The Free plan allows one custom connector.' }),
        el('h3', { text: 'curl' }),
        terminal('zsh', MCP_INIT_CURL),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'mcp' },
      children: [
        el('h2', { text: 'MCP server' }),
        el('p', { text: 'custosprotocol-mcp is a stdio server for desktop clients. The same tools are hosted at the connector URL above. npx custosprotocol-mcp starts the local server. Set CUSTOS_API_KEY to the API key of your Custos account: without it checks are refused. Do not send a wallet key or a seed.' }),
        el('h3', { text: 'Claude Desktop' }),
        el('p', { class: 'muted', text: 'claude_desktop_config.json. macOS: ~/Library/Application Support/Claude/. Linux: ~/.config/Claude/.' }),
        terminal('claude_desktop_config.json', MCP_CLAUDE_DESKTOP),
        el('h3', { text: 'Claude Code' }),
        el('p', { class: 'muted', text: '.mcp.json in the project, or the user MCP config.' }),
        terminal('.mcp.json', MCP_CLAUDE_CODE),
        el('h3', { text: 'Cursor' }),
        el('p', { class: 'muted', text: '.cursor/mcp.json, or Cursor Settings, MCP.' }),
        terminal('.cursor/mcp.json', MCP_CURSOR),
        el('h3', { text: 'Any MCP client' }),
        el('p', { class: 'muted', text: 'Launch the stdio command npx -y custosprotocol-mcp. CUSTOS_API_KEY is needed for checks. CUSTOS_API_URL is optional.' }),
        terminal('MCP config', MCP_GENERIC),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { id: 'api' },
      children: [
        el('h2', { text: 'API' }),
        el('p', { text: 'POST /check with chainId, from, to, data, and value, and send the API key of your account as Authorization: Bearer custos_... A check without it gets a 401 and is unchecked. Unknown fields are rejected, including a wallet key or a seed. GET /health returns { "ok": true }. GET /report/<address>?chainId= returns registry counts. chainId is 56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, or 3338. For Solana, send chain "solana" with transaction and signer instead. For Starknet, send chain "starknet" with account and calls. For Sui, send chain "sui" with transaction and sender. For Tron, send chain "tron" with transaction and, if you like, owner. For TON, send chain "ton" with transaction and wallet. For NEAR, send chain "near" with transaction and signerId. For Stellar, send chain "stellar" with transaction and signer. The report route defaults to 97. Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR and Stellar have no registry.' }),
        el('p', { children: [routeLink('/billing', 'Create an account, add checks and manage API keys')] }),
        el('h3', { text: 'curl' }),
        terminal('zsh', CHECK_CURL),
        el('h3', { text: 'fetch' }),
        terminal('check.js', CHECK_FETCH),
        el('h3', { text: 'Starknet' }),
        terminal('zsh', CHECK_STARKNET),
        el('h3', { text: 'Sui' }),
        terminal('zsh', CHECK_SUI),
        el('h3', { text: 'Tron' }),
        terminal('zsh', CHECK_TRON),
        el('h3', { text: 'TON' }),
        terminal('zsh', CHECK_TON),
        el('h3', { text: 'NEAR' }),
        terminal('zsh', CHECK_NEAR),
        el('h3', { text: 'Stellar' }),
        terminal('zsh', CHECK_STELLAR),
      ],
    }),
  )
  return () => {}
}

export function renderActivate(root: HTMLElement): () => void {
  return renderWalletPage(root, 'activate')
}

export function renderReport(root: HTMLElement): () => void {
  return renderWalletPage(root, 'report')
}

export function renderScanner(root: HTMLElement): () => void {
  const fields: ScannerFields = { chainId: 97, from: '', to: '', data: '0x', value: '0' }
  let selectedChain: ChainId = 97
  const chain = chainPicker(selectedChain, (next) => {
    selectedChain = next
  })
  const from = input({ value: fields.from, placeholder: '0x… simulated sender' })
  const to = input({ value: fields.to, placeholder: '0x… contract or recipient' })
  const value = input({ value: fields.value, placeholder: '0' })
  const data = input({ value: fields.data, placeholder: '0x' })
  const paste = input({ placeholder: 'Paste a contract or token address' })
  const output = el('div', { class: 'stack' })
  const error = el('p', { class: 'error' })
  const button = el('button', { class: 'button', text: 'Check', attrs: { type: 'button' } })

  const sync = () => {
    fields.chainId = selectedChain
    fields.from = from.value
    fields.to = to.value
    fields.value = value.value
    fields.data = data.value
  }

  paste.addEventListener('change', () => {
    sync()
    const next = applyAddressPaste(fields, paste.value)
    if (!next) {
      error.className = 'error'
      error.textContent = 'That paste is not an address. Use the fields below, or paste a 20-byte hex address.'
      return
    }
    from.value = next.from
    to.value = next.to
    data.value = next.data
    value.value = next.value
    if (!fields.from.trim()) {
      error.className = 'muted'
      error.textContent = 'From was empty, so the form now shows a public example sender. It is not your wallet, and nothing is signed.'
    } else {
      error.className = 'error'
      error.textContent = ''
    }
  })

  button.addEventListener('click', () => {
    sync()
    error.textContent = ''
    error.className = 'error'
    output.replaceChildren(el('p', { class: 'muted', text: 'Checking…' }))
    button.disabled = true
    void runScan(fields)
      .then((nodes) => output.replaceChildren(...nodes))
      .catch((err: unknown) => {
        output.replaceChildren()
        error.textContent = err instanceof Error ? err.message : 'Check failed.'
      })
      .finally(() => {
        button.disabled = false
      })
  })

  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: 'Check' }),
        el('p', { text: 'Token scans are free and need no API key. A transaction check needs the API key of a Custos account, and this page does not send one, so the API refuses it and the transaction is unchecked. To check a transaction, use the API, the skill or the custosprotocol-mcp server with your key. The transaction form still reads the community registry for the target address. This page does not connect a wallet and does not send a transaction.' }),
      ],
    }),
    el('form', {
      class: 'panel form',
      attrs: { action: '#' },
      children: [
        el('div', {
          class: 'field',
          children: [el('span', { text: 'Chain' }), chain],
        }),
        field('From', from, 'Simulated sender. Custos does not sign as this address.'),
        field('To', to),
        field('Value', value, 'Decimal wei, or hex.'),
        field('Data', data),
        field('Or paste a contract / token', paste, 'Fills To. If From is empty, the example sender is shown in the form before you check.'),
        el('div', { class: 'row', children: [button] }),
        error,
      ],
    }),
    output,
    tokenScanner(),
  )

  const form = root.querySelector('form')
  form?.addEventListener('submit', (event) => {
    event.preventDefault()
    button.click()
  })
  return () => {}
}

/** Token scan: GET /token/:chainId/:address. Read-only, no wallet. */
function tokenScanner(): HTMLElement {
  let chainId: ChainId = 56
  const address = input({ placeholder: '0x… token contract' })
  const output = el('div', { class: 'stack' })
  const error = el('p', { class: 'error' })
  const button = el('button', { class: 'button', text: 'Scan token', attrs: { type: 'button' } })
  const form = el('form', {
    class: 'panel form',
    attrs: { action: '#' },
    children: [
      el('h2', { text: 'Token scan' }),
      el('p', { class: 'muted', text: 'Looks for honeypots, high taxes, owner privileges, upgradeable code, thin or unlocked liquidity, and Custos registry reports. Free data only; a source that is down is shown, not guessed.' }),
      el('div', { class: 'field', children: [el('span', { text: 'Chain' }), chainPicker(chainId, (next) => { chainId = next })] }),
      field('Token address', address),
      el('div', { class: 'row', children: [button] }),
      error,
    ],
  })
  button.addEventListener('click', () => {
    error.textContent = ''
    output.replaceChildren(el('p', { class: 'muted', text: 'Scanning…' }))
    button.disabled = true
    void fetchToken(address.value, chainId)
      .then((report) => output.replaceChildren(renderTokenScan(report)))
      .catch((err: unknown) => {
        output.replaceChildren()
        error.textContent = err instanceof Error ? err.message : 'Token scan failed.'
      })
      .finally(() => { button.disabled = false })
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    button.click()
  })
  return el('div', { class: 'stack', children: [form, output] })
}

export function renderTokenScan(report: TokenScanResponse): HTMLElement {
  const signals = Object.entries(report.signals)
    .filter(([, value]) => value !== null && !(Array.isArray(value) && value.length === 0))
    .map(([name, value]) => [name, typeof value === 'object' ? JSON.stringify(value) : String(value)] as const)
  return el('article', {
    class: `panel verdict verdict-${report.verdict}`,
    children: [
      el('p', { class: 'eyebrow', text: 'Token scan' }),
      chainName(report.chainId),
      el('h2', { text: report.verdict }),
      el('p', { class: 'meta', text: `Risk score ${report.score}/100 (higher is riskier) · goplus ${report.sources.goplus} · rpc ${report.sources.rpc} · registry ${report.sources.registry}` }),
      el('p', { class: 'muted', text: report.address }),
      ...plainSummary(report),
      report.reasons.length
        ? el('ul', {
            class: 'reasons',
            children: report.reasons.map((reason) => reasonItem(reason, true)),
          })
        : el('p', { text: 'No risk signals were found in the data that was available.' }),
      el('details', {
        children: [
          el('summary', { text: 'Signals' }),
          el('ul', { class: 'reasons', children: signals.map(([name, value]) => el('li', { children: [el('span', { text: `${name}: ${value}` })] })) }),
        ],
      }),
    ],
  })
}

export function renderMissing(root: HTMLElement): () => void {
  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: 'Page not found' }),
        routeLink('/', 'Back to the start', 'button'),
      ],
    }),
  )
  return () => {}
}

function renderWalletPage(root: HTMLElement, mode: 'activate' | 'report'): () => void {
  let selected: ChainId = 97
  const status = el('div', { class: 'stack' })
  const connectSlot = el('div', { class: 'row' })
  const txBox = el('div', { class: 'stack' })
  const connectError = el('p', { class: 'error' })
  let pending = false
  const target = input({ placeholder: '0x… address to report' })
  const reason = el('select') as HTMLSelectElement
  for (const item of REPORT_REASONS) reason.append(option(String(item.code), `${item.code} — ${item.name}`))
  const action = el('button', {
    class: 'button',
    text: mode === 'activate' ? 'Activate' : 'File report',
    attrs: { type: 'button' },
  })
  action.disabled = true
  const pageGates = createGateScope()
  const connectGates = createGateScope()
  const switchGates = createGateScope()
  let unmounted = false
  pageGates.gate(action, () => void paint())

  const drawConnect = () => {
    connectGates.release()
    connectSlot.replaceChildren()
    const found = discoveredProviders()
    const injected = browserWallet()
    if (found.length === 0 && !injected) {
      connectSlot.append(el('p', { text: 'No injected wallet was found. Install MetaMask or Binance Wallet in this browser, then reload. Custos does not show a QR code and does not ask for a seed phrase.' }))
      return
    }
    for (const item of found) {
      connectSlot.append(connectButton(item.info.name, item.provider, connectError, () => void paint(), connectGates))
    }
    if (found.length === 0 && injected) {
      connectSlot.append(connectButton('Browser wallet', injected, connectError, () => void paint(), connectGates))
    }
  }

  let paintGen = 0
  const paint = async () => {
    if (unmounted) return
    const gen = ++paintGen
    switchGates.release()
    status.replaceChildren(el('p', { class: 'muted', text: 'Reading…' }))
    const view = await loadStatus(selected, (message) => {
      if (!pending) txBox.replaceChildren(el('p', { class: 'error', text: message }))
    }, switchGates)
    if (gen !== paintGen || unmounted) return
    status.replaceChildren(...view.nodes)
    const session = walletState()
    const onNetwork = session.chainId === selected
    const mayActivate = view.holder && view.protectedWallet === false
    action.disabled = !hasAcceptedTerms() || pending || !contractsReady(selected) || !session.account || !onNetwork || (mode === 'report' ? !view.holder : !mayActivate)
  }

  action.addEventListener('click', () => {
    const session = walletState()
    if (!hasAcceptedTerms() || pending || !session.provider || !session.account || action.disabled) return
    const chainAtSend = selected
    pending = true
    action.disabled = true
    txBox.replaceChildren(el('p', { class: 'muted', text: 'Confirm the transaction in your wallet.' }))
    const run = mode === 'activate'
      ? activateWallet(session.provider, session.account, chainAtSend)
      : reportTarget(session.provider, session.account, chainAtSend, target.value, Number(reason.value) as ReportReason)
    void run
      .then((hash) => {
        txBox.replaceChildren(
          el('p', { text: 'Transaction submitted. You confirmed it in your wallet.' }),
          externalLink(bscscanTx(chainAtSend, hash), `View ${shortAddress(hash)} on ${CHAINS[chainAtSend].explorerName}`),
        )
      })
      .catch((err: unknown) => {
        txBox.replaceChildren(el('p', { class: 'error', text: chainError(err) }))
      })
      .finally(() => {
        pending = false
        void paint()
      })
  })

  const chainPicker = chainButtons(selected, (next) => {
    selected = next
    void paint()
  })

  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: mode === 'activate' ? 'Agents' : 'Report' }),
        el('p', {
          text: mode === 'activate'
            ? 'Connect the wallet you already use in this browser. Custos reads your Agent ID, shows whether the hub marks the wallet protected, and sends activate only when you press the button.'
            : 'Agent ID holders can file one community report. You confirm CustosRegistry.report in your wallet. Custos does not take a wallet key.',
        }),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Wallet' }),
        el('p', { class: 'muted', text: 'Injected provider only, discovered with EIP-6963. No WalletConnect QR. No seed phrase.' }),
        connectSlot,
        connectError,
        chainPicker,
        status,
        ...(mode === 'report'
          ? [
              field('Address', target, 'The contract or account you are reporting.'),
              field('Reason', reason),
            ]
          : []),
        el('div', { class: 'row', children: [action] }),
        txBox,
      ],
    }),
  )

  drawConnect()
  void paint()
  const stopDiscovery = subscribeDiscovery(drawConnect)
  const stopWallet = subscribeWallet(() => { void paint() })
  return () => {
    unmounted = true
    stopDiscovery()
    stopWallet()
    pageGates.dispose()
    connectGates.dispose()
    switchGates.dispose()
  }
}

interface StatusView {
  nodes: HTMLElement[]
  holder: boolean
  protectedWallet: boolean | null
}

async function loadStatus(chainId: ChainId, onError: (message: string) => void, gates: GateScope): Promise<StatusView> {
  const chain = CHAINS[chainId]
  const session = walletState()
  const nodes: HTMLElement[] = []
  const ready = contractsReady(chainId)
  if (chain.hub === null) {
    nodes.push(el('div', {
      class: 'callout',
      children: [el('p', { text: `Agent ID and the Custos registry are on BNB Chain. A ${chain.name} check does not use them, and activate and report stay on BSC.` })],
    }))
  } else if (!ready) {
    nodes.push(el('div', {
      class: 'callout',
      children: [el('p', { text: 'Hub and registry are not set on this chain, so activate and report stay off.' })],
    }))
  }
  if (!session.account || !session.provider) {
    nodes.push(el('p', { text: 'Connect your wallet to read Agent ID and protection.' }))
    return { nodes, holder: false, protectedWallet: null }
  }
  nodes.push(el('p', { children: [el('span', { class: 'muted', text: 'Account ' }), el('code', { text: session.account })] }))
  const onSelected = session.chainId === chainId
  nodes.push(el('p', {
    text: onSelected
      ? `Wallet network is ${chain.name}.`
      : `Wallet is on chain ${session.chainId ?? 'unknown'}. Switch to ${chain.name} before a transaction.`,
  }))
  if (!onSelected) {
    const button = el('button', { class: 'button ghost', text: `Switch to ${chain.short}`, attrs: { type: 'button' } })
    gates.gate(button)
    button.addEventListener('click', () => {
      const provider = walletState().provider
      if (!provider || !hasAcceptedTerms()) return
      setButtonBusy(button, true)
      void switchNetwork(provider, chainId)
        .catch((err: unknown) => onError(walletError(err)))
        .finally(() => setButtonBusy(button, false))
    })
    nodes.push(button)
  }

  let holder = false
  let agent: AgentRead | null = null
  if (chain.agentId) {
    try {
      agent = await readAgent(chainId, session.account)
      holder = agent.holds
    } catch (err) {
      nodes.push(el('p', { class: 'error', text: `Could not read Agent ID. ${chainError(err)}` }))
    }
    if (agent) nodes.push(agentCallout(chainId, agent))
  }

  let protectedWallet: boolean | null = null
  if (ready) {
    try {
      protectedWallet = await readProtected(chainId, session.account)
      const text = protectedWallet ? 'This wallet is protected. A later activate returns immediately.' : 'This wallet is not protected yet.'
      nodes.push(el('p', { text }))
    } catch (err) {
      nodes.push(el('p', { class: 'error', text: `Could not read isProtected. ${chainError(err)}` }))
    }
  }
  return { nodes, holder, protectedWallet }
}

function agentCallout(chainId: ChainId, agent: AgentRead): HTMLElement {
  const chain = CHAINS[chainId]
  const holder = el('div', { class: agent.holds ? 'callout safe' : 'callout warn' })
  if (!agent.holds) {
    holder.append(
      el('p', { text: 'You need an Agent ID before the first activate or report.' }),
      externalLink(AGENT_ID_URL, 'Get a Binance Agent ID'),
    )
    if (!chain.agentIdHasHandle) {
      holder.append(el('p', { text: 'On testnet the token is MockAgentID. It is not the soulbound .ai name. balanceOf has to be greater than zero, and this site will not mint it for you.' }))
    }
  } else if (agent.handle) {
    holder.append(el('p', { text: `${agent.handle}.ai` }), el('p', { class: 'muted', text: 'Agent ID handle from the mainnet registry.' }))
  } else if (!chain.agentIdHasHandle) {
    holder.append(el('p', { text: `Mock Agent ID balance ${agent.balance.toString()}.` }), el('p', { class: 'muted', text: 'Testnet mock. This is not a .ai handle.' }))
  } else {
    holder.append(el('p', { text: 'This wallet holds Agent ID.' }), el('p', { class: 'muted', text: 'handleOf did not return a name.' }))
  }
  return holder
}

export function connectButton(
  name: string,
  provider: Eip1193Provider,
  error: HTMLElement,
  after: () => void,
  gates: GateScope,
): HTMLButtonElement {
  const button = el('button', { class: 'button', text: `Connect ${name}`, attrs: { type: 'button' } })
  gates.gate(button)
  button.addEventListener('click', () => {
    if (!hasAcceptedTerms()) return
    setButtonBusy(button, true)
    error.textContent = ''
    void connectWallet(provider, name)
      .then(after)
      .catch((err: unknown) => {
        error.textContent = walletError(err)
      })
      .finally(() => setButtonBusy(button, false))
  })
  return button
}

export function chainButtons(initial: ChainId, onPick: (chainId: ChainId) => void): HTMLElement {
  const group = el('div', { class: 'row', attrs: { role: 'group', 'aria-label': 'Network' } })
  const buttons = CHAIN_IDS.map((chainId) => {
    const button = el('button', {
      class: chainId === initial ? 'button chain-choice' : 'button ghost chain-choice',
      attrs: { type: 'button' },
      children: [...chainLogo(chainId), el('span', { text: CHAINS[chainId].short })],
    })
    button.addEventListener('click', () => {
      for (const other of buttons) other.className = 'button ghost chain-choice'
      button.className = 'button chain-choice'
      onPick(chainId)
    })
    return button
  })
  group.append(...buttons)
  return group
}

/** Logos of the chains without a chain id: [src, intrinsic width, intrinsic height]. The same official files as in the networks strip. */
const OTHER_LOGOS: Record<NonEvmChain, [string, number, number]> = {
  solana: [solanaMark, 101, 88], starknet: [starknetMark, 158, 158], sui: [suiMark, 783, 1000], tron: [tronMark, 2094, 2094], ton: [tonMark, 86, 86], near: [nearMark, 16, 16], stellar: [stellarMark, 32, 26],
}

function otherLogo(chain: NonEvmChain): HTMLElement {
  const [src, width, height] = OTHER_LOGOS[chain]
  return el('img', { class: 'chain-logo', attrs: { src, alt: '', width: String(width), height: String(height), 'aria-hidden': 'true' } })
}

/** One button for every chain that policies and revoke cover: the EVM chains, then the others. */
export function allChainButtons(initial: AnyChain, onPick: (chain: AnyChain) => void): HTMLElement {
  const group = el('div', { class: 'row', attrs: { role: 'group', 'aria-label': 'Network' } })
  const paint = (chosen: AnyChain) => {
    for (const [chain, button] of buttons) {
      button.className = chain === chosen ? 'button chain-choice' : 'button ghost chain-choice'
      button.setAttribute('aria-pressed', String(chain === chosen))
    }
  }
  const buttons = [...CHAIN_IDS, ...NON_EVM_CHAINS].map((chain): [AnyChain, HTMLButtonElement] => {
    const [logo, label] = isNonEvm(chain) ? [[otherLogo(chain)], NON_EVM[chain].name] : [chainLogo(chain), CHAINS[chain].short]
    const button = el('button', { attrs: { type: 'button' }, children: [...logo, el('span', { text: label })] })
    button.addEventListener('click', () => {
      paint(chain)
      onPick(chain)
    })
    return [chain, button]
  })
  paint(initial)
  group.append(...buttons.map(([, button]) => button))
  return group
}

async function runScan(fields: ScannerFields): Promise<HTMLElement[]> {
  const body = buildCheckRequest(fields)
  const [checked, reported] = await Promise.allSettled([postCheck(body), fetchReport(body.to, body.chainId)])
  const nodes: HTMLElement[] = []
  if (checked.status === 'fulfilled') nodes.push(renderCheck(checked.value, body.chainId))
  else nodes.push(el('p', { class: 'error', text: checked.reason instanceof Error ? checked.reason.message : 'Check failed.' }))
  if (reported.status === 'fulfilled') nodes.push(renderRegistry(reported.value))
  else nodes.push(el('p', { class: 'error', text: reported.reason instanceof Error ? reported.reason.message : 'Registry lookup failed.' }))
  return nodes
}

function renderCheck(result: CheckResponse, chainId: ChainId): HTMLElement {
  const tone = result.verdict === 'safe' || result.verdict === 'warn' || result.verdict === 'danger' ? result.verdict : 'neutral'
  return el('article', {
    class: `panel verdict verdict-${tone}`,
    children: [
      el('p', { class: 'eyebrow', text: 'Verdict' }),
      chainName(chainId),
      el('h2', { text: result.verdict }),
      el('p', { class: 'meta', text: checkMeta(result) }),
      ...plainSummary(result),
      el('p', { text: result.explanation }),
      result.reasons.length
        ? el('ul', {
            class: 'reasons',
            children: result.reasons.map((reason) => reasonItem(reason, false)),
          })
        : el('p', { text: 'No reasons were returned.' }),
      ...(result.simulation.revertReason ? [el('p', { class: 'muted', text: `Text written by the contract, not by Custos: ${result.simulation.revertReason}` })] : []),
    ],
  })
}

/** The API's one-line plain-English summary, as text. Nothing when an older API sent none. */
function plainSummary(value: { summary?: string }): HTMLElement[] {
  const line = summaryLine(value)
  return line ? [el('p', { class: 'plain-summary', text: line })] : []
}

/** Severity pill, the plain-English sentence, and the rule's own message under it. All text, no HTML. */
function reasonItem(reason: Reason, withCode: boolean): HTMLElement {
  const lines = reasonLines(reason, withCode)
  return el('li', {
    children: [
      el('span', { class: `pill ${severityClass(reason.severity)}`, text: severityClass(reason.severity) }),
      lines.detail
        ? el('span', { class: 'reason-text', children: [el('span', { class: 'plain', text: lines.primary }), el('small', { class: 'muted', text: lines.detail })] })
        : el('span', { text: lines.primary }),
    ],
  })
}

function checkMeta(result: CheckResponse): string {
  const completeness = result.complete === false ? 'incomplete' : result.complete === true ? 'complete' : ''
  const parts = [
    `Score ${result.score}`,
    `mode ${result.simulation.mode}`,
    result.simulation.success ? 'simulation succeeded' : 'simulation failed',
  ]
  if (completeness) parts.push(completeness)
  if (result.providers) {
    parts.push(`honeypot ${result.providers.honeypot}`, `goplus ${result.providers.goplus}`)
  }
  return parts.join(' · ')
}

function renderRegistry(report: ReportResponse): HTMLElement {
  const reasons = report.reasons
  const lines = [
    ['Drainer', reasons.drainer],
    ['Honeypot', reasons.honeypot],
    ['Phishing', reasons.phishing],
    ['Mint or rug', reasons.mintOrRug],
    ['Other', reasons.other],
  ]
  return el('article', {
    class: 'panel',
    children: [
      el('h2', { text: 'Registry' }),
      chainName(report.chainId),
      el('p', { text: report.configured ? `${report.reportCount} active report(s) on ${report.address}.` : (report.message ?? 'Registry is not configured on this chain.') }),
      el('ul', { class: 'reasons', children: lines.map(([name, count]) => el('li', { text: `${name}: ${count}` })) }),
    ],
  })
}

function contractList(): HTMLElement {
  const list = el('ul', { class: 'contracts' })
  const rows: Array<[string, ChainId, string | null]> = [
    ['Agent ID', 56, CHAINS[56].agentId],
    ['CustosHub', 56, CHAINS[56].hub],
    ['CustosRegistry', 56, CHAINS[56].registry],
    ['MockAgentID', 97, CHAINS[97].agentId],
    ['CustosHub', 97, CHAINS[97].hub],
    ['CustosRegistry', 97, CHAINS[97].registry],
  ]
  for (const [name, chainId, address] of rows) {
    const chain = CHAINS[chainId]
    if (!address) {
      list.append(el('li', { children: [el('strong', { text: `${name} · ${chain.short}` }), el('span', { text: 'Coming soon' })] }))
      continue
    }
    list.append(el('li', {
      children: [
        el('strong', { text: `${name} · ${chain.short}` }),
        el('code', { text: address }),
        externalLink(bscscanAddress(chainId, address), 'BscScan'),
        externalLink(sourcifyUrl(address), 'Sourcify'),
      ],
    }))
  }
  return list
}

/**
 * The hero picture: the agent, drawn, is about to sign. The white owl sits on the Mac terminal where Custos returns a
 * danger verdict. The answer is what skill/custos/scripts/check.mjs prints for an unlimited approval, shortened. Its
 * action line stays out: that is advice from the script to the agent, and Custos itself only returns safe, warn or
 * danger. For assistive tech it is one image.
 */
function heroScene(): HTMLElement {
  return el('div', {
    class: 'stage-scene',
    children: [
      el('div', {
        attrs: {
          role: 'img',
          'aria-label': 'A small drawn robot is about to sign a paper, under a coin on a fishing hook. Beside it, a white owl in round glasses sits on a Mac terminal, where Custos returns a danger verdict for a transaction that would give a stranger unlimited access to all USDT in the wallet.',
        },
        children: [
          el('div', {
            class: 'ledge',
            children: [
              doodle('hook', 'hero-hook'),
              doodle('robot-sign', 'hero-robot'),
              el('img', { class: 'owl', attrs: { src: owlWhite, alt: '', width: '840', height: '1025', decoding: 'async', fetchpriority: 'high' } }),
            ],
          }),
          heroTerminal(),
        ],
      }),
      owlCallout(),
    ],
  })
}

function heroTerminal(): HTMLElement {
  const line = (...children: Array<Node | string>) => el('span', { class: 'term-line', children })
  const dim = (text: string) => el('span', { class: 'term-dim', text })
  const typed = (text: string) => el('span', { class: 'term-type', text })
  const inverse = (text: string) => el('span', { class: 'term-inverse', text })
  return el('div', {
    class: 'term term-hero',
    children: [
      el('div', { class: 'term-bar', text: 'agent — zsh' }),
      el('pre', {
        children: [
          line(dim('agent@mac ~ % '), typed('node scripts/check.mjs \\')),
          line(dim('> '), typed('--chain 56 --from 0x5636…2008 \\')),
          line(dim('> '), typed('--to 0x55d3…7955 --data 0x095ea7b3…')),
          line('{'),
          line(dim('  "verdict": '), inverse('"danger"'), dim(',')),
          line(dim('  "reasons": [{')),
          line(dim('    "code": '), '"unlimited_approval"', dim(',')),
          line(dim('    "explanation": '), '"This gives 0x7fd8…202a unlimited access to all your USDT, now and in the future."'),
          line(dim('  }]')),
          line('}'),
          line(dim('agent@mac ~ % '), el('span', { class: 'term-cursor' })),
        ],
      }),
    ],
  })
}

function arrowIcon(): SVGSVGElement {
  return icon([['path', { d: 'M5 12h14M13 6l6 6-6 6' }]])
}

const CHAIN_LABELS: Record<ChainId, string> = {
  97: 'BSC Testnet (97)',
  56: 'BNB Smart Chain (56)',
  8453: 'Base (8453)',
  1: 'Ethereum (1)',
  42161: 'Arbitrum One (42161)',
  137: 'Polygon (137)',
  5042: 'Arc (5042)',
  99901: 'Elysium (99901)',
  4663: 'Robinhood Chain (4663)',
  999: 'HyperEVM (999)',
  43114: 'Avalanche (43114)',
  10: 'Optimism (10)',
  480: 'World Chain (480)',
  3338: 'peaq (3338)',
}

function chainPicker(initial: ChainId, onPick: (chainId: ChainId) => void): HTMLElement {
  const group = el('div', { class: 'chain-picker', attrs: { role: 'radiogroup', 'aria-label': 'Chain' } })
  const buttons = ([97, 56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338] as const).map((chainId) => {
    const selected = chainId === initial
    const button = el('button', {
      class: selected ? 'chain-option is-selected' : 'chain-option',
      attrs: { type: 'button', role: 'radio', 'aria-checked': selected ? 'true' : 'false' },
      children: [...chainLogo(chainId), el('span', { text: CHAIN_LABELS[chainId] })],
    })
    button.addEventListener('click', () => {
      for (const other of buttons) {
        const on = other === button
        other.classList.toggle('is-selected', on)
        other.setAttribute('aria-checked', on ? 'true' : 'false')
      }
      onPick(chainId)
    })
    return button
  })
  group.append(...buttons)
  return group
}

function networksStrip(): HTMLElement {
  return el('div', {
    class: 'networks',
    children: [
      el('span', { class: 'networks-label', text: 'Works on' }),
      chainName(56, 'BNB Chain'),
      chainName(8453, 'Base'),
      chainName(1, 'Ethereum'),
      chainName(42161, 'Arbitrum'),
      chainName(137, 'Polygon'),
      chainName(5042, 'Arc'),
      chainName(99901, 'Elysium'),
      chainName(4663, 'Robinhood Chain'),
      chainName(999, 'HyperEVM'),
      chainName(43114, 'Avalanche'),
      chainName(10, 'Optimism'),
      chainName(480, 'World Chain'),
      chainName(3338, 'peaq'),
      solanaName(),
      starknetName(),
      suiName(),
      tronName(),
      tonName(),
      nearName(),
      stellarName(),
    ],
  })
}

type MarkShape = [string, Record<string, string>]

/** Planned networks, shown as marks only. Not live: no chain ids, no API support. */
const COMING_SOON: Array<[string, MarkShape[]]> = [
  ['Monad', [
    ['path', { d: 'M12 3c-2.6 0-9 6.4-9 9s6.4 9 9 9 9-6.4 9-9-6.4-9-9-9Zm0 4.6c1.3 0 4.4 3.1 4.4 4.4s-3.1 4.4-4.4 4.4-4.4-3.1-4.4-4.4 3.1-4.4 4.4-4.4Z', 'fill-rule': 'evenodd' }],
  ]],
]

function comingSoonStrip(): HTMLElement {
  return el('div', {
    class: 'networks networks-soon',
    children: [
      el('span', { class: 'networks-label', text: 'Coming soon' }),
      ...COMING_SOON.map(([name, shapes]) => el('span', {
        class: 'soon-mark',
        attrs: { role: 'img', 'aria-label': `${name} (coming soon)`, title: `${name} (coming soon)` },
        children: [chainMark(shapes)],
      })),
    ],
  })
}

function chainMark(shapes: MarkShape[]): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('fill', 'currentColor')
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
    svg.append(node)
  }
  return svg
}

/** Solana is API and MCP only, so it is not a ChainId. Official logomark from solana.com/branding, unaltered. */
function solanaName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: solanaMark, alt: '', width: '101', height: '88', 'aria-hidden': 'true' } }),
      el('span', { text: 'Solana' }),
    ],
  })
}

/** Starknet is API and MCP only, so it is not a ChainId. Official flat colour symbol from starknet.io, unaltered. */
function starknetName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: starknetMark, alt: '', width: '158', height: '158', 'aria-hidden': 'true' } }),
      el('span', { text: 'Starknet' }),
    ],
  })
}

/** Sui is API and MCP only, so it is not a ChainId. Official Sui Blue droplet from sui.io/media-kit, unaltered. */
function suiName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: suiMark, alt: '', width: '783', height: '1000', 'aria-hidden': 'true' } }),
      el('span', { text: 'Sui' }),
    ],
  })
}

/** Tron is API and MCP only, so it is not a ChainId. Official red TRON symbol from tron.network, unaltered. */
function tronName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: tronMark, alt: '', width: '2094', height: '2094', 'aria-hidden': 'true' } }),
      el('span', { text: 'Tron' }),
    ],
  })
}

/** TON is API and MCP only, so it is not a ChainId. Official TON symbol from ton.org, unaltered. */
function tonName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: tonMark, alt: '', width: '86', height: '86', 'aria-hidden': 'true' } }),
      el('span', { text: 'TON' }),
    ],
  })
}

/** NEAR is API and MCP only, so it is not a ChainId. Official NEAR logomark from near.org, in white for the dark page. */
function nearName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: nearMark, alt: '', width: '16', height: '16', 'aria-hidden': 'true' } }),
      el('span', { text: 'NEAR' }),
    ],
  })
}

/** Stellar is API and MCP only, so it is not a ChainId. The symbol from the official Stellar logo on stellar.org, in white for the dark page. */
function stellarName(): HTMLElement {
  return el('span', {
    class: 'chain-label',
    children: [
      el('img', { class: 'chain-logo', attrs: { src: stellarMark, alt: '', width: '32', height: '26', 'aria-hidden': 'true' } }),
      el('span', { text: 'Stellar' }),
    ],
  })
}

function chainName(chainId: ChainId, label = CHAINS[chainId].name): HTMLElement {
  return el('span', { class: 'chain-label', children: [...chainLogo(chainId), el('span', { text: label })] })
}

/** Official logo files for live chains: [src, intrinsic width, intrinsic height, extra class]. */
const CHAIN_LOGOS: Record<ChainId, [string, number, number, string?]> = {
  56: [bnbMark, 96, 96],
  97: [bnbMark, 96, 96],
  8453: [baseMark, 1280, 1280],
  1: [ethereumMark, 1920, 1920],
  42161: [arbitrumMark, 1080, 1219],
  137: [polygonMark, 32, 32],
  5042: [arcMark, 256, 256],
  // Square JPEG with dark corners: CSS crops it to the round badge.
  99901: [elysiumMark, 400, 400, 'chain-logo-round'],
  // Official Robinhood feather avatar, shown unchanged (square, no crop).
  4663: [robinhoodMark, 1000, 1000],
  999: [hyperevmMark, 200, 200],
  43114: [avalancheMark, 32, 32],
  // Red rounded square with the white OP symbol, shown unchanged.
  10: [optimismMark, 817, 817],
  // Black logomark with no background: sits on a white disc so it stays visible on the dark theme.
  480: [worldchainMark, 1024, 1024, 'chain-logo-light'],
  // Official peaq icon from the peaq media room: purple mark on a white rounded square, shown unchanged.
  3338: [peaqMark, 256, 256],
}

/** Official logo beside a text label, hidden from assistive tech so the name is not announced twice. */
function chainLogo(chainId: ChainId): Element[] {
  const logo = CHAIN_LOGOS[chainId]
  if (!logo) return []
  const [src, width, height, extra] = logo
  return [el('img', {
    class: extra ? `chain-logo ${extra}` : 'chain-logo',
    attrs: { src, alt: '', width: String(width), height: String(height), 'aria-hidden': 'true' },
  })]
}

function featureRow(): HTMLElement {
  const items: Array<[string, string, Array<[string, Record<string, string>]>]> = [
    ['Tx Simulation', 'Trace before sign', [['path', { d: 'M4 12h3l2.2-5 4.2 10L16 12h4' }]]],
    ['Agent ID', 'Binance .ai holders', [['circle', { cx: '12', cy: '8', r: '3' }], ['path', { d: 'M6.5 19c1.2-2.6 3-3.8 5.5-3.8s4.3 1.2 5.5 3.8' }]]],
    ['Scam Registry', 'On-chain reports', [['path', { d: 'M12 3.5l6.5 2.5v5.2c0 4.2-2.7 7-6.5 8.8-3.8-1.8-6.5-4.6-6.5-8.8V6z' }]]],
  ]
  return el('ul', {
    class: 'feature-row',
    children: items.map(([title, subtitle, shapes]) => el('li', {
      children: [
        el('span', { class: 'chip-icon', children: [icon(shapes)] }),
        el('span', { children: [el('strong', { text: title }), el('small', { text: subtitle })] }),
      ],
    })),
  })
}

function owlCallout(): HTMLElement {
  return el('aside', {
    class: 'owl-note',
    children: [
      logoMark('custos-mark-note'),
      el('span', {
        children: [
          el('strong', { text: 'Watching every tx' }),
          el('small', { text: "Before it's signed" }),
        ],
      }),
    ],
  })
}

function heroRail(): HTMLElement {
  const links: Array<[string, string, Array<[string, Record<string, string>]>]> = [
    ['/scanner', 'Scan a token for free', [['circle', { cx: '11', cy: '11', r: '5.5' }], ['path', { d: 'M15.5 15.5L20 20' }]]],
    ['/docs', 'Read the docs', [['path', { d: 'M6 5.5h8.5A3.5 3.5 0 0 1 18 9v9.5H8.2A2.2 2.2 0 0 0 6 20.7z' }], ['path', { d: 'M6 5.5v15.2' }]]],
    ['/report', 'File a report', [['path', { d: 'M7 4.5h8l2 2V19.5H7z' }], ['path', { d: 'M9.5 11h5M9.5 14.5h5' }]]],
  ]
  return el('nav', {
    class: 'rail',
    attrs: { 'aria-label': 'Shortcuts' },
    children: links.map(([href, label, shapes]) => {
      const link = routeLink(href, '', 'rail-btn')
      link.setAttribute('aria-label', label)
      link.append(icon(shapes))
      return link
    }),
  })
}

function icon(shapes: Array<[string, Record<string, string>]>): SVGSVGElement {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.7')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value)
    svg.append(node)
  }
  return svg
}

function useCases(): HTMLElement {
  const cards: Array<{ title: string; body: string; href: string; link: string; file?: string; code?: string }> = [
    {
      title: 'Add the skill',
      body: 'Put the Custos skill on your agent. Before it signs on BNB Chain, BSC testnet, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq, Solana, Starknet, Sui, Tron, TON, NEAR, or Stellar, it POSTs the transaction and follows the verdict.',
      href: '/docs#skill',
      link: 'Skill install',
      file: 'zsh',
      code: SKILL_CARD,
    },
    {
      title: 'Plug in the MCP server',
      body: 'Add the hosted connector to a client that can send your Custos API key in the Authorization header, or run custosprotocol-mcp with CUSTOS_API_KEY in Cursor or any local MCP client. The agent can then call custos_check before it signs. Without a key, checks are refused.',
      href: '/docs#mcp',
      link: 'MCP config',
      file: 'zsh',
      code: MCP_CARD,
    },
    {
      title: 'Call the API',
      body: 'POST /check yourself in the line before a signature. Send chain, sender, target, calldata, and value, with your API key in the Authorization header.',
      href: '/docs#api',
      link: 'curl and fetch',
      file: 'agent.js',
      code: CHECK_CARD,
    },
    {
      title: 'Protect a .ai wallet',
      body: 'Agent ID owners activate protection for that wallet. The first activate checks the .ai token. Custos never asks for a wallet key.',
      href: '/activate',
      link: 'Activate',
    },
    {
      title: 'Check it by hand',
      body: 'Scan a token in the scanner and read the verdict and the reasons. Token scans are free and need no API key. A transaction check needs the API key of a Custos account, and the scanner page does not send one. Nothing is signed.',
      href: '/scanner',
      link: 'Open the scanner',
    },
    {
      title: 'Stop a bad swap',
      body: 'Trading and DeFi bots refuse honeypots and malicious approvals. Danger means do not sign, even when the check is incomplete. Warn, or an incomplete check that is not danger, stops for the owner.',
      href: '/docs#verdicts',
      link: 'Verdict rules',
    },
  ]
  return el('section', {
    attrs: { id: 'use-cases', 'aria-labelledby': 'use-cases-title' },
    children: [
      el('div', {
        class: 'section-head with-doodle',
        children: [
          doodle('robot-shield'),
          el('h2', { attrs: { id: 'use-cases-title' }, text: 'Use cases' }),
          el('p', { text: 'Six ways in. The agent, the MCP client, a direct call, an Agent ID wallet, the scanner, or a bot. Every transaction check needs the API key of a Custos account.' }),
          networksStrip(),
        ],
      }),
      el('div', {
        class: 'use-grid',
        children: cards.map((card) => el('article', {
          class: 'panel use-card',
          children: [
            el('h3', { text: card.title }),
            el('p', { text: card.body }),
            ...(card.code ? [terminal(card.file ?? 'zsh', card.code)] : []),
            routeLink(card.href, card.link, 'button ghost'),
          ],
        })),
      }),
    ],
  })
}

function verdictCard(tone: string, title: string, body: string): HTMLElement {
  return el('article', { class: `panel verdict verdict-${tone}`, children: [el('h3', { text: title }), el('p', { text: body })] })
}

function option(value: string, text: string): HTMLOptionElement {
  return el('option', { text, attrs: { value } })
}
