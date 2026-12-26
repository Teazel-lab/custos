import { formatUnits, isAddress, keccak256, stringToBytes } from 'viem'
import { isNonEvm, NON_EVM, normalizeChainAddress, type NonEvmChain } from '../../api/src/policychain'
import { signingRequest } from '../../api/src/signing'
import { friendly } from '../../api/src/ton/address'
import { fetchPolicy, previewPolicy, submitPolicy, type PolicyRequest, type PolicyView, type SpendingPolicy } from './api'
import { chainWallets, startChainDiscovery, subscribeChainWallets, type ChainWallet } from './chainwallets'
import { CHAINS, type AnyChain } from './config'
import { el, field, input, shortAddress } from './dom'
import { createGateScope, hasAcceptedTerms, setButtonBusy } from './terms'
import { allChainButtons, connectButton } from './pages'
import {
  browserWallet, discoveredProviders, signPersonalMessage, subscribeDiscovery, subscribeWallet, walletError, walletState,
} from './wallet'

/** A signed request is valid for ten minutes. The API allows at most one hour. */
const EXPIRY_SECONDS = 600

/** The native coin of a chain and the unit its limits are in. */
export function nativeUnit(chain: AnyChain): { symbol: string; unit: string; decimals: number } {
  return isNonEvm(chain) ? NON_EVM[chain] : { symbol: CHAINS[chain].native.symbol, unit: 'wei', decimals: 18 }
}

/** "0.5 SOL" for a whole number of the smallest unit. Null for anything else. */
export function amountHint(chain: AnyChain, raw: string): string | null {
  const text = raw.trim()
  if (!/^\d{1,78}$/.test(text)) return null
  const { symbol, decimals } = nativeUnit(chain)
  return `${formatUnits(BigInt(text), decimals)} ${symbol}`
}

/** Pure: the fields as the API takes them. Throws a readable message. */
export function policyFromForm(f: {
  maxValuePerTx: string
  dailyCap: string
  allowlist: string
  blocklist: string
  deny: boolean
}, chain: AnyChain = 56): Partial<SpendingPolicy> {
  return {
    maxValuePerTx: units(f.maxValuePerTx, 'Max value per transaction', chain),
    dailyCap: units(f.dailyCap, 'Daily cap', chain),
    allowlist: addresses(f.allowlist, 'Allowlist', chain),
    blocklist: addresses(f.blocklist, 'Blocklist', chain),
    denyUnlimitedApprovals: f.deny,
  }
}

function units(raw: string, name: string, chain: AnyChain): string | null {
  const text = raw.trim()
  if (!text) return null
  if (!/^\d{1,78}$/.test(text)) throw new Error(`${name} must be a whole number of ${nativeUnit(chain).unit}.`)
  return text
}

/** The form an address is stored and signed in, or an error that names what was expected. */
export function walletAddress(chain: AnyChain, raw: string, name: string): string {
  const text = raw.trim()
  if (!isNonEvm(chain)) {
    if (!isAddress(text)) throw new Error(`${name} must be a 20-byte hex address.`)
    return text.toLowerCase()
  }
  return normalizeChainAddress(chain, text) ?? fail(`${name} must be ${NON_EVM[chain].shape}.`)
}

const fail = (message: string): never => {
  throw new Error(message)
}

function addresses(raw: string, name: string, chain: AnyChain): string[] {
  const list = raw.split(/[\s,]+/).filter(Boolean)
  if (list.length > 100) throw new Error(`${name} holds at most 100 addresses.`)
  return list.map((item) => {
    if (isNonEvm(chain)) return normalizeChainAddress(chain, item) ?? fail(`${name}: ${item} is not ${NON_EVM[chain].shape}.`)
    if (!isAddress(item)) throw new Error(`${name}: ${item} is not a 20-byte hex address.`)
    return item.toLowerCase()
  })
}

/**
 * The exact text to sign, built here from what the user typed. Must match policyMessage in api/src/policy.ts, which
 * rebuilds it to check the signature. The same fixed example is tested here and in api/test/policy.test.ts.
 */
export function policyMessage(request: PolicyRequest): string {
  const { chain } = request
  const own = (item: string) => (chain ? walletAddress(chain, item, 'Address') : item.toLowerCase())
  const list = (items: string[] | undefined) => [...new Set((items ?? []).map(own))].sort()
  const amount = (value: string | null | undefined) => (value === null || value === undefined ? null : BigInt(value).toString())
  const policy = request.policy ?? {}
  const content = request.action === 'delete'
    ? 'delete'
    : JSON.stringify({
        allowlist: list(policy.allowlist),
        blocklist: list(policy.blocklist),
        dailyCap: amount(policy.dailyCap),
        denyUnlimitedApprovals: policy.denyUnlimitedApprovals ?? false,
        maxValuePerTx: amount(policy.maxValuePerTx),
      })
  return [
    'Custos spending policy',
    'Domain: custosprotocol.com',
    `Action: ${request.action}`,
    `Agent: ${own(request.agent)}`,
    `Owner: ${request.owner ? own(request.owner) : 'none'}`,
    `Chain: ${chain ?? request.chainId}`,
    `Policy hash: ${keccak256(stringToBytes(content))}`,
    `Nonce: ${request.nonce}`,
    `Expires: ${request.expiry}`,
  ].join('\n')
}

/** The local text, once the API agrees with it. A different answer is never shown or signed. */
export function agreedMessage(request: PolicyRequest, fromApi: string): string {
  const local = policyMessage(request)
  if (fromApi !== local) throw new Error('The Custos API returned a different message than the policy you entered. Nothing was signed. Reload the page and try again.')
  return local
}

/** The form wallets show. Only TON has one that differs from the stored one. */
export const shownAddress = (chain: AnyChain, address: string): string => (chain === 'ton' ? friendly(address, false) : address)

/** What a user of a command line tool pastes back: an object or a list as JSON, or the signature alone. */
export function pastedSignature(raw: string): unknown {
  const text = raw.trim()
  if (!text) throw new Error('Paste the signature first.')
  if (/(?:\s+[a-z]+){11,}/i.test(text) || /private|secret|mnemonic|seed/i.test(text)) throw new Error('That does not look like a signature. Never paste a key or a seed phrase here.')
  if (!/^[[{]/.test(text)) return text
  try {
    return JSON.parse(text) as unknown
  } catch {
    throw new Error('The signature is not valid JSON.')
  }
}

const WITHOUT_WALLET: Readonly<Record<NonEvmChain, string>> = {
  solana: 'Sign the text as raw UTF-8 bytes with the Ed25519 key of the wallet, and paste the signature in base64 or base58.',
  sui: 'Sign the text as a personal message, and paste the serialized signature in base64. zkLogin, multisig and passkey signatures work too.',
  tron: 'Sign the text with signMessageV2 (TIP-191), and paste the 65-byte signature in hex.',
  stellar: 'Sign the text as SEP-53 describes, and paste the signature in base64.',
  near: 'Sign the request below as NEP-413 describes with a full access key, and paste { "publicKey": "ed25519:...", "signature": "<base64>" }.',
  ton: 'Sign the request below with TON Connect signData, and paste { "signature": "<base64>", "timestamp": <seconds>, "domain": "custosprotocol.com" }. Add "stateInit" when the wallet was never used.',
  starknet: 'Sign the typed data below (SNIP-12) with the account, and paste the list of felts, like ["0x...", "0x..."].',
}

const WALLETS_FOR: Readonly<Record<NonEvmChain, string>> = {
  solana: 'Phantom, Solflare or Backpack', sui: 'Slush or Suiet', tron: 'TronLink', stellar: 'Freighter', near: 'a NEAR wallet extension', ton: 'a TON Connect wallet extension', starknet: 'Ready or Braavos',
}

export const noWalletText = (chain: NonEvmChain): string => `No ${NON_EVM[chain].name} wallet was found in this browser. Install ${WALLETS_FOR[chain]}, then reload.`

/** A wallet button for a chain that is not an EVM one. */
export function chainConnectButton(wallet: ChainWallet, error: HTMLElement, after: (address: string, wallet: ChainWallet) => void, gates: ReturnType<typeof createGateScope>): HTMLButtonElement {
  const button = el('button', { class: 'button', text: `Connect ${wallet.name}`, attrs: { type: 'button' } })
  gates.gate(button)
  button.addEventListener('click', () => {
    if (!hasAcceptedTerms()) return
    setButtonBusy(button, true)
    error.textContent = ''
    void wallet.connect()
      .then((address) => after(address, wallet))
      .catch((err: unknown) => { error.textContent = walletError(typeof err === 'string' ? new Error(err) : err) })
      .finally(() => setButtonBusy(button, false))
  })
  return button
}

export function renderPolicies(root: HTMLElement): () => void {
  let chain: AnyChain = 56
  let prepared: { request: PolicyRequest; message: string } | null = null
  /** The connected wallet of a chain that is not an EVM one. */
  let session: { chain: NonEvmChain; address: string; wallet: ChainWallet } | null = null
  /** Grows with each lookup, so that a slow answer for another chain or wallet is not shown. */
  let lookup = 0
  const connectSlot = el('div', { class: 'row' })
  const connectError = el('p', { class: 'error' })
  const agentBox = input({ placeholder: '0x… agent wallet' })
  const ownerBox = input({ placeholder: '0x… optional owner wallet (recommended)' })
  const max = input({ placeholder: 'wei, e.g. 100000000000000000' })
  const cap = input({ placeholder: 'wei, rolling 24 hours' })
  const maxLabel = el('span')
  const capLabel = el('span')
  const maxHint = el('small', { attrs: { 'aria-live': 'polite' } })
  const capHint = el('small', { attrs: { 'aria-live': 'polite' } })
  const allow = el('textarea', { attrs: { rows: '3', placeholder: 'One address per line. Empty means no allowlist.', spellcheck: 'false' } })
  const block = el('textarea', { attrs: { rows: '3', placeholder: 'One address per line.', spellcheck: 'false' } })
  const deny = el('input', { attrs: { type: 'checkbox' } })
  const chainNote = el('p', { class: 'muted' })
  const message = el('pre')
  const out = el('div', { class: 'stack' })
  const current = el('div', { class: 'stack', attrs: { 'aria-live': 'polite' } })
  const preview = el('button', { class: 'button ghost', text: 'Show message to sign', attrs: { type: 'button' } })
  const sign = el('button', { class: 'button', text: 'Sign in wallet and save', attrs: { type: 'button' } })
  const remove = el('button', { class: 'button ghost', text: 'Delete policy (signed)', attrs: { type: 'button' } })
  const pasteText = el('p', { class: 'muted' })
  const pasteRequest = el('pre')
  const pasteBox = el('textarea', { attrs: { rows: '3', placeholder: 'The signature, or the JSON described above. Never a key or a seed phrase.', spellcheck: 'false', autocomplete: 'off' } })
  const pasteButton = el('button', { class: 'button ghost', text: 'Save with this signature', attrs: { type: 'button' } })
  const paste = el('details', { class: 'stack', children: [el('summary', { text: 'Sign without a browser wallet' }), pasteText, pasteRequest, field('Signature', pasteBox), pasteButton] })
  sign.disabled = true
  let signing = false
  const pageGates = createGateScope()
  const connectGates = createGateScope()
  const canSign = () => prepared !== null && !signing && hasAcceptedTerms() && (!isNonEvm(chain) || session?.chain === chain)
  const paintButtons = () => {
    sign.disabled = !canSign()
    pasteButton.disabled = prepared === null || signing || !hasAcceptedTerms()
  }
  pageGates.gate(sign, paintButtons)
  pageGates.gate(pasteButton, paintButtons)
  pageGates.gate(remove)

  const say = (text: string, error = false) => out.replaceChildren(el('p', { class: error ? 'error' : 'muted', text }))
  const reset = () => {
    prepared = null
    message.textContent = ''
    pasteRequest.textContent = ''
    pasteBox.value = ''
    paintButtons()
  }

  const paintHints = () => {
    maxHint.textContent = `Native coin. Above this the check is danger.${amountHint(chain, max.value) ? ` This is ${amountHint(chain, max.value)}.` : ''}`
    capHint.textContent = `Rolling 24 hours of non-danger checks signed by the agent itself (X-Custos-Agent-Auth). Unsigned checks are compared to it but never added.${amountHint(chain, cap.value) ? ` This is ${amountHint(chain, cap.value)}.` : ''}`
  }

  const paintChain = () => {
    const { symbol, unit, decimals } = nativeUnit(chain)
    const example = `1${'0'.repeat(decimals)}`
    maxLabel.textContent = `Max value per transaction (${unit})`
    capLabel.textContent = `Daily cap (${unit})`
    max.placeholder = `${unit}, e.g. ${example} for 1 ${symbol}`
    cap.placeholder = `${unit}, rolling 24 hours`
    const sample = isNonEvm(chain) ? NON_EVM[chain].shape.replace(/^an? /, '') : '0x…'
    agentBox.placeholder = isNonEvm(chain) ? `Agent wallet: ${sample}` : '0x… agent wallet'
    ownerBox.placeholder = isNonEvm(chain) ? `Optional owner wallet (recommended): ${sample}` : '0x… optional owner wallet (recommended)'
    paste.hidden = !isNonEvm(chain)
    chainNote.textContent = isNonEvm(chain)
      ? `Limits count the ${symbol} that leaves the wallet. A transaction that Custos cannot fully read is danger as soon as a limit or a list depends on what it could not read.`
      : ''
    if (isNonEvm(chain)) pasteText.textContent = `Press "Show message to sign" first. ${WITHOUT_WALLET[chain]}`
    paintHints()
  }

  const fillAgent = (address: string) => {
    if (!agentBox.value.trim()) {
      agentBox.value = shownAddress(chain, address)
      void showCurrent()
    }
  }

  const drawConnect = () => {
    connectGates.release()
    connectSlot.replaceChildren()
    if (isNonEvm(chain)) {
      const on = chain
      const found = chainWallets(on)
      if (found.length === 0) {
        connectSlot.append(el('p', { text: `${noWalletText(on)} You can also sign without a browser wallet below. Custos does not ask for a seed phrase.` }))
        return
      }
      for (const wallet of found) {
        connectSlot.append(chainConnectButton(wallet, connectError, (address, used) => {
          if (chain !== on) return
          session = { chain: on, address, wallet: used }
          fillAgent(address)
          drawConnect()
          paintButtons()
        }, connectGates))
      }
      if (session?.chain === on) connectSlot.append(el('p', { class: 'muted', text: `Connected: ${shortAddress(shownAddress(on, session.address))} (${session.wallet.name})` }))
      return
    }
    const found = discoveredProviders()
    const injected = browserWallet()
    const paint = () => {
      const account = walletState().account
      if (account && !agentBox.value) agentBox.value = account.toLowerCase()
    }
    if (found.length === 0 && !injected) {
      connectSlot.append(el('p', { text: 'No injected wallet was found. Install MetaMask or Binance Wallet in this browser, then reload. Custos does not show a QR code and does not ask for a seed phrase.' }))
      return
    }
    for (const item of found) connectSlot.append(connectButton(item.info.name, item.provider, connectError, paint, connectGates))
    if (found.length === 0 && injected) connectSlot.append(connectButton('Browser wallet', injected, connectError, paint, connectGates))
  }

  const showCurrent = async () => {
    const mine = ++lookup
    current.replaceChildren()
    let agent: string
    try {
      agent = walletAddress(chain, agentBox.value, 'Agent wallet')
    } catch {
      return
    }
    current.append(el('p', { class: 'muted', text: 'Reading…' }))
    try {
      const view = await fetchPolicy(agent, chain)
      if (mine === lookup) current.replaceChildren(renderView(view))
    } catch (err) {
      if (mine === lookup) current.replaceChildren(el('p', { class: 'error', text: err instanceof Error ? err.message : 'Policy lookup failed.' }))
    }
  }

  const build = (action: 'set' | 'delete'): PolicyRequest => {
    const agent = walletAddress(chain, agentBox.value, 'Agent wallet')
    const owner = ownerBox.value.trim() ? walletAddress(chain, ownerBox.value, 'Owner') : ''
    // The server decides who may write. This only stops a signature that can never be accepted.
    const signer = isNonEvm(chain) ? (session?.chain === chain ? session.address : null) : walletState().account?.toLowerCase() ?? null
    if (!signer && !isNonEvm(chain)) throw new Error('Connect your wallet first. The connected wallet signs the policy.')
    if (signer && signer !== agent && signer !== owner) {
      throw new Error('Connect the agent wallet. The first write, and setting an owner, must be signed from the agent wallet. Once an owner is set, only the owner can sign changes.')
    }
    const base = {
      action,
      agent,
      ...(owner ? { owner } : {}),
      ...(isNonEvm(chain) ? { chain } : { chainId: chain }),
      nonce: Date.now(),
      expiry: Math.floor(Date.now() / 1000) + EXPIRY_SECONDS,
    }
    return action === 'delete'
      ? base
      : { ...base, policy: policyFromForm({ maxValuePerTx: max.value, dailyCap: cap.value, allowlist: allow.value, blocklist: block.value, deny: deny.checked }, chain) }
  }

  const prepare = async (action: 'set' | 'delete') => {
    reset()
    const on = chain
    try {
      const request = build(action)
      const text = agreedMessage(request, (await previewPolicy(request)).message)
      if (on !== chain) return
      prepared = { request, message: text }
      message.textContent = text
      if (isNonEvm(on)) {
        const signer = session?.chain === on ? session.address : request.owner ?? request.agent
        pasteRequest.textContent = JSON.stringify(signingRequest(on, signer, text), null, 2)
      }
      sign.textContent = action === 'delete' ? 'Sign in wallet and delete' : 'Sign in wallet and save'
      say('This is the exact text your wallet will ask you to sign. It is valid for ten minutes.')
    } catch (err) {
      say(err instanceof Error ? err.message : 'Could not build the message.', true)
    }
    paintButtons()
  }

  const submit = (request: PolicyRequest, signature: Promise<unknown>) => {
    signing = true
    paintButtons()
    void signature
      .then((proof) => submitPolicy(request, proof))
      .then((view) => {
        reset()
        say(request.action === 'delete' ? 'Policy deleted.' : 'Policy saved.')
        current.replaceChildren(renderView(view))
      })
      .catch((err: unknown) => say(walletError(typeof err === 'string' ? new Error(err) : err), true))
      .finally(() => {
        signing = false
        paintButtons()
      })
  }

  preview.addEventListener('click', () => void prepare('set'))
  remove.addEventListener('click', () => { if (hasAcceptedTerms()) void prepare('delete') })
  sign.addEventListener('click', () => {
    const ready = prepared
    if (!ready || !canSign()) return
    const { request, message: text } = ready
    if (request.chain) {
      if (!session || session.chain !== request.chain) return
      say('Confirm the signature in your wallet. Nothing is sent on-chain.')
      submit(request, session.wallet.sign(session.address, text))
      return
    }
    const wallet = walletState()
    if (!wallet.provider || !wallet.account) return
    say('Confirm the signature in your wallet. Nothing is sent on-chain.')
    submit(request, signPersonalMessage(wallet.provider, wallet.account, text))
  })
  pasteButton.addEventListener('click', () => {
    const ready = prepared
    if (!ready || signing || !hasAcceptedTerms()) return
    submit(ready.request, new Promise((resolve) => resolve(pastedSignature(pasteBox.value))))
  })
  agentBox.addEventListener('change', () => void showCurrent())
  max.addEventListener('input', paintHints)
  cap.addEventListener('input', paintHints)

  const unitField = (label: HTMLElement, control: HTMLElement, hint: HTMLElement) => el('label', { class: 'field', children: [label, control, hint] })

  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: 'Policies' }),
        el('p', { text: POLICIES_INTRO }),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Wallet' }),
        allChainButtons(chain, (next) => {
          // The same number is another amount in another unit: 0.1 BNB in wei would be 100,000,000 SOL in lamports.
          if (nativeUnit(next).unit !== nativeUnit(chain).unit) max.value = cap.value = ''
          chain = next
          // An address of one chain says nothing on another, except between EVM chains.
          if (isNonEvm(next) || !isAddress(agentBox.value.trim())) for (const box of [agentBox, ownerBox, allow, block]) box.value = ''
          connectError.textContent = ''
          out.replaceChildren()
          reset()
          paintChain()
          drawConnect()
          if (isNonEvm(next) && session?.chain === next) fillAgent(session.address)
          else if (!isNonEvm(next) && walletState().account && !agentBox.value) agentBox.value = walletState().account!.toLowerCase()
          void showCurrent()
        }),
        connectSlot,
        connectError,
        field('Agent wallet', agentBox, 'Any address can be read. The first write, and setting an owner, must be signed from this agent wallet. After that only the owner can sign.'),
        field('Owner wallet (optional)', ownerBox, 'Set this to a separate wallet you control. Sign the first write from the agent wallet; after that, connect the owner wallet to sign. Once set, only the owner can change or delete the policy, so an agent that holds its own key cannot loosen its limits. On EVM chains, smart-contract wallets (EIP-1271) cannot sign.'),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Policy' }),
        chainNote,
        unitField(maxLabel, max, maxHint),
        unitField(capLabel, cap, capHint),
        field('Allowlist', allow, 'If set, the target, spenders and tokens must all be listed, and calls with undecodable call data are danger.'),
        field('Blocklist', block),
        el('label', { class: 'field', children: [el('span', { text: 'Deny unlimited approvals' }), deny] }),
        el('div', { class: 'row', children: [preview, remove] }),
        message,
        sign,
        paste,
        out,
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Current policy' }),
        (() => {
          const load = el('button', { class: 'button ghost', text: 'Read policy', attrs: { type: 'button' } })
          load.addEventListener('click', () => void showCurrent())
          return load
        })(),
        current,
      ],
    }),
  )
  startChainDiscovery()
  paintChain()
  drawConnect()
  paintButtons()
  const stops = [subscribeDiscovery(drawConnect), subscribeChainWallets(drawConnect), subscribeWallet(() => {
    const account = walletState().account
    if (account && !agentBox.value && !isNonEvm(chain)) agentBox.value = account.toLowerCase()
  })]
  return () => {
    for (const stop of stops) stop()
    pageGates.dispose()
    connectGates.dispose()
  }
}

/** Also in prerender.ts, for readers without JavaScript. */
export const POLICIES_INTRO =
  'Set spending limits for an agent wallet. It works on every EVM chain Custos covers and on Solana, Starknet, Sui, Tron, TON, NEAR and Stellar. POST /check enforces them on top of the threat check, and only ever makes a verdict stricter. You sign the policy as a message in your own wallet (personal_sign on EVM chains). Custos never asks for a wallet key, a seed phrase, or a pairing code, and signing sends nothing on-chain.'

function renderView(view: PolicyView): HTMLElement {
  const chain = view.chain ?? view.chainId!
  const name = isNonEvm(chain) ? NON_EVM[chain].name : CHAINS[chain].name
  if (!view.policy) {
    return el('p', { text: `No policy on ${name} for ${shortAddress(shownAddress(chain, view.agent))}.` })
  }
  const p = view.policy
  const { unit } = nativeUnit(chain)
  const amount = (raw: string | null) => (raw ? `${raw} ${unit} (${amountHint(chain, raw)})` : 'none')
  const rows: Array<[string, string]> = [
    ['Chain', name],
    ['Max value per tx', amount(p.maxValuePerTx)],
    ['Daily cap', amount(p.dailyCap)],
    ['Allowlist', p.allowlist.length ? p.allowlist.join('\n') : 'none'],
    ['Blocklist', p.blocklist.length ? p.blocklist.join('\n') : 'none'],
    ['Deny unlimited approvals', p.denyUnlimitedApprovals ? 'yes' : 'no'],
    ['Owner', view.owner ?? 'none (the agent wallet can change this policy)'],
    ['Policy hash', view.hash ?? ''],
  ]
  return el('dl', {
    children: rows.flatMap(([k, v]) => [el('dt', { text: k }), el('dd', { class: 'policy-value', text: v })]),
  })
}
