import { encodeFunctionData, getAddress, isAddress, parseAbi, type Address } from 'viem'
import { isNonEvm } from '../../api/src/policychain'
import { fetchApprovals, type ApprovalRow, type ApprovalsView } from './api'
import { mountChainRevoke } from './chainrevoke'
import { CHAINS, type ChainId } from './config'
import { el, field, input, shortAddress } from './dom'
import { createGateScope, hasAcceptedTerms, subscribeTerms } from './terms'
import { allChainButtons, connectButton } from './pages'
import {
  browserWallet, discoveredProviders, isUserRejection, sendTransaction, subscribeDiscovery, subscribeWallet, switchNetwork,
  walletError, walletState, type Eip1193Provider,
} from './wallet'

const abi = parseAbi(['function approve(address spender, uint256 amount)', 'function setApprovalForAll(address operator, bool approved)'])
const ZERO_ADDRESS: Address = '0x0000000000000000000000000000000000000000'
const RECEIPT_POLL_MS = 2_500
const RECEIPT_POLL_TRIES = 24

export type RevokeState =
  | { status: 'waiting' }
  | { status: 'sent'; hash: string }
  | { status: 'confirmed'; hash: string }
  | { status: 'reverted'; hash: string }
  | { status: 'rejected' }
  | { status: 'failed'; message: string }
  | { status: 'skipped' }

/**
 * The calldata for one revoke, built here from the row's token and spender, never taken on trust from the API:
 * approve(spender, 0) for ERC-20, approve(0x0, tokenId) for a single ERC-721 token, and
 * setApprovalForAll(operator, false) for collection-wide ERC-721 and ERC-1155 approvals.
 */
export function revokeCalldata(item: Pick<ApprovalRow, 'kind' | 'spender'> & { tokenId?: string }): string {
  const spender = getAddress(item.spender)
  if (item.kind === 'erc721' && item.tokenId !== undefined) {
    if (!/^\d{1,78}$/.test(item.tokenId)) throw new Error('Invalid token id.')
    return encodeFunctionData({ abi, functionName: 'approve', args: [ZERO_ADDRESS, BigInt(item.tokenId)] })
  }
  return item.kind === 'erc20'
    ? encodeFunctionData({ abi, functionName: 'approve', args: [spender, 0n] })
    : encodeFunctionData({ abi, functionName: 'setApprovalForAll', args: [spender, false] })
}

export function riskyRows(view: ApprovalsView): ApprovalRow[] {
  return view.approvals.filter((item) => item.risk !== 'low')
}

/** Every listed approval, whatever its risk. Low-risk rows are never excluded. */
export function allRows(view: ApprovalsView): ApprovalRow[] {
  return [...view.approvals]
}

/** The confirm prompt before "Revoke all". Says how many transactions it is and that low-risk ones are included. */
export function revokeAllMessage(count: number): string {
  return `Revoke all ${count} approval${count === 1 ? '' : 's'}? This sends ${count} separate transaction${count === 1 ? '' : 's'}, one wallet confirmation each, and each costs a network fee. Low-risk approvals are included, not only risky ones. Closing a wallet prompt stops the run.`
}

/**
 * How a name is shown. The address is always the primary label. A name from GoPlus or a token contract is the
 * contract's own claim, so it is a muted "claims to be" line. Only a verified name (the Custos allowlist) is trusted.
 */
export function nameLine(name: string | undefined, verified: boolean): { text: string; trusted: boolean } | null {
  if (!name) return null
  return verified ? { text: name, trusted: true } : { text: `claims to be: ${name} (unverified)`, trusted: false }
}

export function allowanceLabel(item: ApprovalRow): string {
  if (item.kind !== 'erc20') return item.tokenId === undefined ? 'All items in the collection' : `One item (token id ${item.tokenId})`
  if (item.unlimited) return 'Unlimited'
  return item.allowance === null ? 'Unknown' : `Limited (${item.allowance} raw units)`
}

export function riskTone(risk: ApprovalRow['risk']): string {
  return risk === 'high' ? 'high' : risk === 'medium' ? 'medium' : 'low'
}

/**
 * Sends the revokes one at a time. `send` asks the wallet, so the user confirms each in their own wallet.
 * A rejection in the wallet stops the run and skips the rest. Any other failure is shown and the run goes on.
 * `isOver` is asked before each one: once the page moved on, nobody can see what the next prompt is for.
 */
export async function runRevokes<T>(
  items: T[],
  send: (item: T) => Promise<string>,
  wait: (hash: string) => Promise<'confirmed' | 'reverted' | 'unknown'>,
  onState: (index: number, state: RevokeState) => void,
  isOver: () => boolean = () => false,
): Promise<{ stopped: boolean }> {
  const skipFrom = (first: number) => {
    for (let rest = first; rest < items.length; rest++) onState(rest, { status: 'skipped' })
    return { stopped: true }
  }
  for (let index = 0; index < items.length; index++) {
    if (isOver()) return skipFrom(index)
    const item = items[index] as T
    onState(index, { status: 'waiting' })
    let hash: string
    try {
      hash = await send(item)
    } catch (err) {
      if (isUserRejection(err)) {
        onState(index, { status: 'rejected' })
        return skipFrom(index + 1)
      }
      onState(index, { status: 'failed', message: walletError(err) })
      continue
    }
    onState(index, { status: 'sent', hash })
    const outcome = await wait(hash).catch(() => 'unknown' as const)
    if (outcome === 'confirmed') onState(index, { status: 'confirmed', hash })
    else if (outcome === 'reverted') onState(index, { status: 'reverted', hash })
  }
  return { stopped: false }
}

/** Polls for the receipt for about a minute. 'unknown' means it is still pending or the wallet node would not say. */
export async function waitForReceipt(provider: Eip1193Provider, hash: string): Promise<'confirmed' | 'reverted' | 'unknown'> {
  for (let attempt = 0; attempt < RECEIPT_POLL_TRIES; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, RECEIPT_POLL_MS))
    const receipt = await provider.request({ method: 'eth_getTransactionReceipt', params: [hash] })
    if (receipt && typeof receipt === 'object' && 'status' in receipt) {
      return (receipt as { status: unknown }).status === '0x1' ? 'confirmed' : 'reverted'
    }
  }
  return 'unknown'
}

/** Which element shows a name: bold only for a verified name, a muted span for any claim, nothing without a name. */
export function nameTag(name: string | undefined, verified: boolean): 'strong' | 'span' | null {
  const line = nameLine(name, verified)
  if (!line) return null
  return line.trusted ? 'strong' : 'span'
}

/** Asks first and runs only on a yes. Returns whether it ran. */
export async function confirmThenRun<T>(items: T[], confirm: () => boolean, run: (items: T[]) => Promise<void>): Promise<boolean> {
  if (items.length === 0 || !confirm()) return false
  await run(items)
  return true
}

function nameNodes(name: string | undefined, verified: boolean): Node[] {
  const line = nameLine(name, verified)
  const tag = nameTag(name, verified)
  if (!line || !tag) return []
  return [el('br'), el(tag, { class: tag === 'span' ? 'muted' : undefined, text: line.text })]
}

export function renderRevoke(root: HTMLElement): () => void {
  let chain: ChainId = 56
  let view: ApprovalsView | null = null
  let busy = false
  let requestId = 0
  /** Goes up when another chain is picked and when the page is left, so a run that belongs to an earlier one can stop. */
  let viewId = 0
  const connectSlot = el('div', { class: 'row' })
  const connectError = el('p', { class: 'error' })
  const ownerBox = input({ placeholder: '0x… wallet to inspect (defaults to the connected wallet)' })
  const load = el('button', { class: 'button', text: 'List approvals', attrs: { type: 'button' } })
  const message = el('p', { class: 'muted', attrs: { 'aria-live': 'polite' } })
  const results = el('div', { class: 'stack' })
  const states = new Map<string, RevokeState>()

  const say = (text: string, error = false) => {
    message.className = error ? 'error' : 'muted'
    message.textContent = text
  }
  const rowKey = (item: ApprovalRow) => `${item.kind}:${item.token}:${item.spender}:${item.tokenId ?? ''}`
  const connectedIsOwner = () => {
    const account = walletState().account
    return !!account && !!view && account.toLowerCase() === view.owner
  }

  const connectGates = createGateScope()
  const drawConnect = () => {
    connectGates.release()
    connectSlot.replaceChildren()
    const found = discoveredProviders()
    const injected = browserWallet()
    const paint = () => {
      const account = walletState().account
      if (account && !ownerBox.value) ownerBox.value = account.toLowerCase()
      draw()
    }
    if (found.length === 0 && !injected) {
      connectSlot.append(el('p', { text: 'No injected wallet was found. Install MetaMask or Binance Wallet in this browser, then reload. You can still look up any address below. Custos does not show a QR code and does not ask for a seed phrase.' }))
      return
    }
    for (const item of found) connectSlot.append(connectButton(item.info.name, item.provider, connectError, paint, connectGates))
    if (found.length === 0 && injected) connectSlot.append(connectButton('Browser wallet', injected, connectError, paint, connectGates))
  }

  const refresh = async (fresh: boolean): Promise<boolean> => {
    const owner = ownerBox.value.trim() || walletState().account || ''
    if (!isAddress(owner)) {
      say('Connect a wallet, or enter a 20-byte hex address.', true)
      return false
    }
    ownerBox.value = owner.toLowerCase()
    load.disabled = true
    say('Reading approvals…')
    const mine = ++requestId
    const asked = chain
    let ok = false
    try {
      const next = await fetchApprovals(owner, asked, fresh)
      if (mine !== requestId || asked !== chain) return false
      view = next
      states.clear()
      say('')
      ok = true
    } catch (err) {
      if (mine !== requestId || asked !== chain) return false
      view = null
      say(err instanceof Error ? err.message : 'Approvals lookup failed.', true)
    } finally {
      if (mine === requestId) load.disabled = false
    }
    draw()
    return ok
  }

  /** Reads the chain fresh, then revokes the refreshed list so approvals already revoked elsewhere are not resent. */
  const revokeFresh = async (pick: (fresh: ApprovalsView) => ApprovalRow[], confirmFirst: boolean) => {
    if (busy) return
    if (!(await refresh(true)) || !view) return
    const items = pick(view)
    if (confirmFirst) await confirmThenRun(items, () => window.confirm(revokeAllMessage(items.length)), revoke)
    else if (items.length > 0) await revoke(items)
  }

  const ensureChain = async (provider: Eip1193Provider, target: ChainId) => {
    if (walletState().chainId !== target) await switchNetwork(provider, target)
  }

  const revoke = async (items: ApprovalRow[]) => {
    const session = walletState()
    if (!hasAcceptedTerms() || busy || !view || !session.provider || !session.account || !connectedIsOwner()) return
    const { provider, account } = session
    const started = viewId
    const isOver = () => started !== viewId
    busy = true
    for (const item of items) states.delete(rowKey(item))
    draw()
    try {
      const activeChain = view.chainId
      await ensureChain(provider, activeChain)
      await runRevokes(
        items,
        (item) => sendTransaction(provider, account, getAddress(item.token) as Address, revokeCalldata(item), activeChain),
        (hash) => waitForReceipt(provider, hash),
        (index, state) => {
          const item = items[index]
          if (!item || isOver()) return
          states.set(rowKey(item), state)
          draw()
        },
        isOver,
      )
    } catch (err) {
      if (!isOver()) say(walletError(err), true)
    } finally {
      busy = false
      draw()
    }
    if (isOver()) return
    // The server cache is bypassed so the list shows the chain as it is now.
    await refreshKeepingStates()
  }

  const refreshKeepingStates = async () => {
    const kept = new Map(states)
    await refresh(true)
    // Rows that are gone were revoked. Keep the status of rows that remain so a failure stays visible.
    for (const [key, state] of kept) if (view?.approvals.some((item) => rowKey(item) === key)) states.set(key, state)
    draw()
  }

  const statusCell = (item: ApprovalRow): HTMLElement => {
    const state = states.get(rowKey(item))
    if (!state) return el('span', { class: 'revoke-status' })
    const explorer = CHAINS[view?.chainId ?? chain].explorer
    const link = (hash: string, text: string) => el('span', {
      class: 'revoke-status',
      children: [`${text} `, el('a', { text: shortAddress(hash), attrs: { href: `${explorer}/tx/${hash}`, target: '_blank', rel: 'noreferrer' } })],
    })
    switch (state.status) {
      case 'waiting': return el('span', { class: 'revoke-status', text: 'Confirm in your wallet…' })
      case 'sent': return link(state.hash, 'Sent, waiting for confirmation')
      case 'confirmed': return link(state.hash, 'Revoked')
      case 'reverted': return link(state.hash, 'Reverted on-chain')
      case 'rejected': return el('span', { class: 'revoke-status error', text: 'Rejected in wallet. Nothing was sent.' })
      case 'skipped': return el('span', { class: 'revoke-status', text: 'Skipped' })
      case 'failed': return el('span', { class: 'revoke-status error', text: state.message })
    }
  }

  const draw = () => {
    results.replaceChildren()
    if (!view) return
    const mine = connectedIsOwner()
    const risky = riskyRows(view)
    const everything = allRows(view)
    const head: Array<Node | string> = [
      el('h2', { text: `Approvals on ${CHAINS[view.chainId].name}` }),
      el('p', { class: 'meta', text: `${view.summary.total} approval(s), ${view.summary.risky} risky. Owner ${shortAddress(view.owner)}. Updated ${view.updatedAt}.` }),
    ]
    if (view.partial) {
      head.push(el('div', {
        class: 'callout warn',
        attrs: { role: 'status' },
        children: [
          el('strong', { text: 'Partial data. ' }),
          el('span', { text: `This list may be incomplete or understate risk (GoPlus: ${view.sources.goplus}, RPC: ${view.sources.rpc}, registry: ${view.sources.registry}). ${(view.notes ?? []).join(' ')}` }),
        ],
      }))
    }
    if (!mine) {
      head.push(el('p', { class: 'muted', text: 'Read-only. Revoke buttons appear only when this is the wallet you connected.' }))
    }
    if (view.approvals.length === 0) {
      head.push(el('p', { text: 'No active approvals found.' }))
      results.append(el('section', { class: 'panel stack', children: head }))
      return
    }
    const killer = el('button', {
      class: 'button',
      text: `Revoke all risky (${risky.length})`,
      attrs: { type: 'button' },
    })
    killer.disabled = busy || risky.length === 0 || !hasAcceptedTerms()
    killer.addEventListener('click', () => { if (hasAcceptedTerms()) void revokeFresh(riskyRows, false) })
    const killAll = el('button', {
      class: 'button ghost',
      text: `Revoke all (${everything.length})`,
      attrs: { type: 'button' },
    })
    killAll.disabled = busy || everything.length === 0 || !hasAcceptedTerms()
    killAll.addEventListener('click', () => { if (hasAcceptedTerms()) void revokeFresh(allRows, true) })
    if (mine) {
      head.push(el('div', {
        class: 'revoke-actions',
        children: [
          killer,
          killAll,
          el('span', { class: 'muted', text: 'Each revoke is a separate transaction you confirm in your own wallet. Revoking costs a small network fee. Closing the wallet prompt stops the run.' }),
        ],
      }))
    }
    const rows = view.approvals.map((item) => {
      const button = el('button', { class: 'button ghost', text: 'Revoke', attrs: { type: 'button' } })
      button.disabled = busy || !hasAcceptedTerms()
      button.addEventListener('click', () => { if (hasAcceptedTerms()) void revoke([item]) })
      return el('tr', {
        children: [
          el('td', {
            children: [
              el('code', { text: shortAddress(item.token) }),
              ...nameNodes(item.tokenSymbol && item.tokenName ? `${item.tokenSymbol} (${item.tokenName})` : item.tokenSymbol ?? item.tokenName, false),
              el('br'),
              el('span', { class: 'muted', text: item.kind.toUpperCase() }),
            ],
          }),
          el('td', {
            children: [
              el('code', { text: shortAddress(item.spender) }),
              ...nameNodes(item.spenderName, item.spenderNameVerified === true),
            ],
          }),
          el('td', { text: allowanceLabel(item) }),
          el('td', {
            class: 'reasons-cell',
            children: [
              el('span', { class: `pill ${riskTone(item.risk)}`, text: item.risk }),
              el('ul', {
                class: 'reasons',
                children: item.reasons.map((reason) => el('li', {
                  children: [el('code', { text: reason.code }), el('span', { text: reason.message })],
                })),
              }),
            ],
          }),
          el('td', { children: [...(mine ? [button] : []), statusCell(item)] }),
        ],
      })
    })
    const table = el('table', {
      class: 'dash-table revoke-table',
      children: [
        el('caption', { text: 'Highest risk first. Names come from GoPlus or the contract itself and are unverified claims, so the address is the label to trust.' }),
        el('thead', {
          children: [el('tr', { children: ['Token', 'Spender', 'Allowance', 'Risk', 'Action'].map((text) => el('th', { text, attrs: { scope: 'col' } })) })],
        }),
        el('tbody', { children: rows }),
      ],
    })
    results.append(el('section', { class: 'panel stack', children: [...head, el('div', { class: 'table-scroll', children: [table] })] }))
  }

  const evm = el('div', { class: 'stack', children: [connectSlot, connectError, field('Wallet to inspect', ownerBox, 'Any address can be read. Revoke buttons appear only for the wallet you connected.'), el('div', { class: 'row', children: [load] }), message] })
  const other = el('div', { class: 'stack' })
  let closeOther: () => void = () => undefined
  load.addEventListener('click', () => void refresh(false))
  ownerBox.addEventListener('keydown', (event) => { if (event.key === 'Enter') void refresh(false) })

  root.append(
    el('section', {
      class: 'page-head',
      children: [
        el('h1', { text: 'Revoke approvals' }),
        el('p', { text: REVOKE_INTRO }),
      ],
    }),
    el('section', {
      class: 'panel stack',
      children: [
        el('h2', { text: 'Wallet' }),
        allChainButtons(chain, (next) => {
          requestId += 1
          viewId += 1
          load.disabled = false
          say('')
          view = null
          states.clear()
          results.replaceChildren()
          closeOther()
          closeOther = () => undefined
          evm.hidden = isNonEvm(next)
          // Wallets, addresses and permissions work in another way there, so those chains have a part of their own.
          if (isNonEvm(next)) closeOther = mountChainRevoke(other, next)
          else chain = next
        }),
        evm,
        other,
      ],
    }),
    results,
  )
  drawConnect()
  const stops = [subscribeTerms(draw), subscribeDiscovery(drawConnect), subscribeWallet(() => {
    const account = walletState().account
    if (account && !ownerBox.value) ownerBox.value = account.toLowerCase()
    draw()
  })]
  return () => {
    viewId += 1
    for (const stop of stops) stop()
    connectGates.dispose()
    closeOther()
  }
}

/** Also in prerender.ts, for readers without JavaScript. */
export const REVOKE_INTRO =
  'See which tokens and collections a wallet has approved, which approvals look risky, and revoke them, on every EVM chain Custos covers and on the other chains that have permissions to take away. Revoking sends an on-chain transaction from your own browser wallet: you confirm each one, and Custos never holds a key, asks for a seed phrase, or sends anything for you. The risk label comes from GoPlus data where there is any, on-chain reads, and the Custos registry, and is a guide, not a guarantee.'
