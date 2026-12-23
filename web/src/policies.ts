import { getAddress, isAddress, keccak256, stringToBytes } from 'viem'
import { fetchPolicy, previewPolicy, submitPolicy, type PolicyRequest, type PolicyView, type SpendingPolicy } from './api'
import { CHAINS, type ChainId } from './config'
import { el, field, input, shortAddress } from './dom'
import { createGateScope, hasAcceptedTerms } from './terms'
import { chainButtons, connectButton } from './pages'
import {
  browserWallet, discoveredProviders, signPersonalMessage, subscribeDiscovery, subscribeWallet, walletError, walletState,
} from './wallet'

/** A signed request is valid for ten minutes. The API allows at most one hour. */
const EXPIRY_SECONDS = 600

/** Pure: the fields as the API takes them. Throws a readable message. */
export function policyFromForm(f: {
  maxValuePerTx: string
  dailyCap: string
  allowlist: string
  blocklist: string
  deny: boolean
}): Partial<SpendingPolicy> {
  return {
    maxValuePerTx: wei(f.maxValuePerTx, 'Max value per transaction'),
    dailyCap: wei(f.dailyCap, 'Daily cap'),
    allowlist: addresses(f.allowlist, 'Allowlist'),
    blocklist: addresses(f.blocklist, 'Blocklist'),
    denyUnlimitedApprovals: f.deny,
  }
}

function wei(raw: string, name: string): string | null {
  const text = raw.trim()
  if (!text) return null
  if (!/^\d{1,78}$/.test(text)) throw new Error(`${name} must be a whole number of wei.`)
  return text
}

function addresses(raw: string, name: string): string[] {
  const list = raw.split(/[\s,]+/).filter(Boolean)
  if (list.length > 100) throw new Error(`${name} holds at most 100 addresses.`)
  return list.map((item) => {
    if (!isAddress(item)) throw new Error(`${name}: ${item} is not a 20-byte hex address.`)
    return item.toLowerCase()
  })
}

/**
 * The exact text to sign, built here from what the user typed. Must match policyMessage in api/src/policy.ts, which
 * rebuilds it to check the signature. The same fixed example is tested here and in api/test/policy.test.ts.
 */
export function policyMessage(request: PolicyRequest): string {
  const list = (items: string[] | undefined) => [...new Set((items ?? []).map((item) => item.toLowerCase()))].sort()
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
    `Agent: ${request.agent.toLowerCase()}`,
    `Owner: ${request.owner?.toLowerCase() ?? 'none'}`,
    `Chain: ${request.chainId}`,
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

export function renderPolicies(root: HTMLElement): () => void {
  let chain: ChainId = 56
  let prepared: { request: PolicyRequest; message: string } | null = null
  const connectSlot = el('div', { class: 'row' })
  const connectError = el('p', { class: 'error' })
  const agentBox = input({ placeholder: '0x… agent wallet' })
  const ownerBox = input({ placeholder: '0x… optional owner wallet (recommended)' })
  const max = input({ placeholder: 'wei, e.g. 100000000000000000' })
  const cap = input({ placeholder: 'wei, rolling 24 hours' })
  const allow = el('textarea', { attrs: { rows: '3', placeholder: 'One address per line. Empty means no allowlist.', spellcheck: 'false' } })
  const block = el('textarea', { attrs: { rows: '3', placeholder: 'One address per line.', spellcheck: 'false' } })
  const deny = el('input', { attrs: { type: 'checkbox' } })
  const message = el('pre')
  const out = el('div', { class: 'stack' })
  const current = el('div', { class: 'stack', attrs: { 'aria-live': 'polite' } })
  const preview = el('button', { class: 'button ghost', text: 'Show message to sign', attrs: { type: 'button' } })
  const sign = el('button', { class: 'button', text: 'Sign in wallet and save', attrs: { type: 'button' } })
  const remove = el('button', { class: 'button ghost', text: 'Delete policy (signed)', attrs: { type: 'button' } })
  sign.disabled = true
  let signing = false
  const pageGates = createGateScope()
  const connectGates = createGateScope()
  pageGates.gate(sign, () => { sign.disabled = signing || prepared === null || !hasAcceptedTerms() })
  pageGates.gate(remove)

  const say = (text: string, error = false) => out.replaceChildren(el('p', { class: error ? 'error' : 'muted', text }))

  const drawConnect = () => {
    connectGates.release()
    connectSlot.replaceChildren()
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
    current.replaceChildren()
    if (!isAddress(agentBox.value.trim())) return
    current.append(el('p', { class: 'muted', text: 'Reading…' }))
    try {
      current.replaceChildren(renderView(await fetchPolicy(agentBox.value.trim(), chain)))
    } catch (err) {
      current.replaceChildren(el('p', { class: 'error', text: err instanceof Error ? err.message : 'Policy lookup failed.' }))
    }
  }

  const build = (action: 'set' | 'delete'): PolicyRequest => {
    const session = walletState()
    if (!session.account) throw new Error('Connect your wallet first. The connected wallet signs the policy.')
    const agent = agentBox.value.trim()
    const ownerText = ownerBox.value.trim()
    if (!isAddress(agent)) throw new Error('Agent wallet must be a 20-byte hex address.')
    if (ownerText && !isAddress(ownerText)) throw new Error('Owner must be a 20-byte hex address.')
    // The server decides who may write. This only stops a signature that can never be accepted.
    const signsAsAgent = getAddress(agent) === session.account
    const signsAsOwner = ownerText !== '' && getAddress(ownerText) === session.account
    if (!signsAsAgent && !signsAsOwner) {
      throw new Error('Connect the agent wallet. The first write, and setting an owner, must be signed from the agent wallet. Once an owner is set, only the owner can sign changes.')
    }
    const base = {
      action,
      agent: agent.toLowerCase(),
      ...(ownerText ? { owner: ownerText.toLowerCase() } : {}),
      chainId: chain,
      nonce: Date.now(),
      expiry: Math.floor(Date.now() / 1000) + EXPIRY_SECONDS,
    }
    return action === 'delete'
      ? base
      : { ...base, policy: policyFromForm({ maxValuePerTx: max.value, dailyCap: cap.value, allowlist: allow.value, blocklist: block.value, deny: deny.checked }) }
  }

  const prepare = async (action: 'set' | 'delete') => {
    prepared = null
    sign.disabled = true
    message.textContent = ''
    try {
      const request = build(action)
      const text = agreedMessage(request, (await previewPolicy(request)).message)
      prepared = { request, message: text }
      message.textContent = text
      sign.textContent = action === 'delete' ? 'Sign in wallet and delete' : 'Sign in wallet and save'
      sign.disabled = signing || !hasAcceptedTerms()
      say('This is the exact text your wallet will ask you to sign. It is valid for ten minutes.')
    } catch (err) {
      say(err instanceof Error ? err.message : 'Could not build the message.', true)
    }
  }

  preview.addEventListener('click', () => void prepare('set'))
  remove.addEventListener('click', () => { if (hasAcceptedTerms()) void prepare('delete') })
  sign.addEventListener('click', () => {
    const session = walletState()
    const ready = prepared
    if (!hasAcceptedTerms() || !ready || !session.provider || !session.account) return
    const { request } = ready
    signing = true
    sign.disabled = true
    say('Confirm the signature in your wallet. Nothing is sent on-chain.')
    void signPersonalMessage(session.provider, session.account, ready.message)
      .then((signature) => submitPolicy(request, signature))
      .then((view) => {
        say(request.action === 'delete' ? 'Policy deleted.' : 'Policy saved.')
        current.replaceChildren(renderView(view))
        prepared = null
      })
      .catch((err: unknown) => {
        say(walletError(err), true)
      })
      .finally(() => {
        signing = false
        sign.disabled = prepared === null || !hasAcceptedTerms()
      })
  })
  agentBox.addEventListener('change', () => void showCurrent())

  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: 'Policies' }),
        el('p', { text: 'Set spending limits for an agent wallet. POST /check enforces them on top of the threat check, and only ever makes a verdict stricter. You sign the policy with personal_sign in your own wallet. Custos never asks for a key, a seed phrase, or a pairing code, and signing sends nothing on-chain.' }),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Wallet' }),
        connectSlot,
        connectError,
        field('Agent wallet', agentBox, 'Any address can be read. The first write, and setting an owner, must be signed from this agent wallet. After that only the owner can sign.'),
        field('Owner wallet (optional)', ownerBox, 'Set this to a separate wallet you control. Sign the first write from the agent wallet; after that, connect the owner wallet to sign. Once set, only the owner can change or delete the policy, so an agent that holds its own key cannot loosen its limits. Smart-contract wallets (EIP-1271) cannot sign.'),
        chainButtons(chain, (next) => { chain = next; prepared = null; sign.disabled = true; void showCurrent() }),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Policy' }),
        field('Max value per transaction (wei)', max, 'Native coin. Above this the check is danger.'),
        field('Daily cap (wei)', cap, 'Rolling 24 hours of non-danger checks signed by the agent itself (X-Custos-Agent-Auth). Unsigned checks are compared to it but never added.'),
        field('Allowlist', allow, 'If set, the target, spenders and tokens must all be listed, and calls with undecodable call data are danger.'),
        field('Blocklist', block),
        el('label', { class: 'field', children: [el('span', { text: 'Deny unlimited approvals' }), deny] }),
        el('div', { class: 'row', children: [preview, remove] }),
        message,
        sign,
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
  drawConnect()
  const stops = [subscribeDiscovery(drawConnect), subscribeWallet(() => {
    const account = walletState().account
    if (account && !agentBox.value) agentBox.value = account.toLowerCase()
  })]
  return () => {
    for (const stop of stops) stop()
    pageGates.dispose()
    connectGates.dispose()
  }
}

function renderView(view: PolicyView): HTMLElement {
  if (!view.policy) {
    return el('p', { text: `No policy on ${CHAINS[view.chainId].name} for ${shortAddress(view.agent)}.` })
  }
  const p = view.policy
  const rows: Array<[string, string]> = [
    ['Max value per tx', p.maxValuePerTx ? `${p.maxValuePerTx} wei` : 'none'],
    ['Daily cap', p.dailyCap ? `${p.dailyCap} wei` : 'none'],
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
