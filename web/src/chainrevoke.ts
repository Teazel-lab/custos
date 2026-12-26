import type { ChainApproval, ChainApprovalsReport, BuiltRevokes } from '../../api/src/chainapprovals'
import { NON_EVM, normalizeChainAddress, type NonEvmChain } from '../../api/src/policychain'
import { buildChainRevoke, CHAIN_OF, tronFeeLimit, type ChainRevoke, type ChainRevokeTx } from '../../api/src/revokebuild'
import { buildChainRevokes, fetchChainApprovals } from './api'
import { chainWallets, startChainDiscovery, subscribeChainWallets, type ChainWallet } from './chainwallets'
import { el, field, input, shortAddress } from './dom'
import { chainConnectButton, noWalletText, shownAddress } from './policies'
import { nameLine, nameTag, riskTone, runRevokes, type RevokeState } from './revoke'
import { createGateScope, hasAcceptedTerms, subscribeTerms } from './terms'
import { walletError } from './wallet'

/** Pages of public explorers, for the id a wallet returns. */
const EXPLORER: Readonly<Record<NonEvmChain, (id: string) => string>> = {
  solana: (id) => `https://solscan.io/tx/${id}`,
  starknet: (id) => `https://voyager.online/tx/${id}`,
  sui: (id) => `https://suiscan.xyz/mainnet/tx/${id}`,
  tron: (id) => `https://tronscan.org/#/transaction/${id}`,
  ton: (id) => `https://tonviewer.com/transaction/${id}`,
  near: (id) => `https://nearblocks.io/txns/${id}`,
  stellar: (id) => `https://stellar.expert/explorer/public/tx/${id}`,
}

/** The words of a button and of a finished row. Not every permission is an approval. */
const WORDS: Readonly<Record<ChainApproval['kind'], [button: string, label: string]>> = {
  token_delegate: ['Remove delegate', 'Token delegate'],
  allowance: ['Revoke', 'Token allowance'],
  nft_operator: ['Revoke', 'NFT operator'],
  access_key: ['Delete key', 'Function call key'],
  full_access_key: ['', 'Full access key'],
  signer: ['Remove signer', 'Account signer'],
  trustline: ['Remove trustline', 'Empty trustline'],
  plugin: ['Show request', 'Wallet plugin'],
  extension: ['Show request', 'Wallet extension'],
}

export const kindLabel = (kind: ChainApproval['kind']): string => WORDS[kind][1]

/** A wallet should never be asked to sign a fee that is absurd, whatever the API says. Tron has tronFeeLimit(). */
const MAX_STELLAR_FEE = 10_000

/**
 * Whether the action is the one the row describes to the user: the same kind of right, on the same token, for the same holder.
 * SPL `Revoke` only names the token account, which the row shows in its scope, and 0x2::allowance::revoke only the cap and the
 * allowance. Neither can do more than take a right away.
 */
export function isShownAction(row: ChainApproval, revoke: ChainRevoke): boolean {
  const is = (kind: ChainApproval['kind'], token: string | null, spender: string | null) => row.kind === kind && row.token === token && row.spender === spender
  switch (revoke.type) {
    case 'solana_revoke': return row.kind === 'token_delegate' && row.id === `delegate:${revoke.source}` && row.scope.endsWith(` from the token account ${revoke.source}`)
    case 'tron_approve_zero':
    case 'starknet_approve_zero': return is('allowance', revoke.token, revoke.spender)
    // The name of the entry point comes from the API as well, and any other one would be another call.
    case 'starknet_remove_operator': return is('nft_operator', revoke.collection, revoke.operator) && ['setApprovalForAll', 'set_approval_for_all'].includes(revoke.entrypoint)
    case 'near_delete_key': return is('access_key', null, revoke.publicKey)
    case 'stellar_remove_trustline': return is('trustline', revoke.asset, revoke.asset.split(':')[1] ?? null)
    case 'stellar_remove_signer': return is('signer', null, revoke.signer)
    case 'sui_revoke_allowance': return row.kind === 'allowance' && row.id === `allowance:${revoke.cap}` && row.token === (/<(.+)>$/.exec(revoke.fundsType)?.[1] ?? revoke.fundsType)
    case 'ton_remove_plugin':
    case 'ton_remove_extension': return row.kind === (revoke.type === 'ton_remove_plugin' ? 'plugin' : 'extension') && row.token === null && normalizeChainAddress('ton', row.spender) === revoke.helper
    default: return false
  }
}

/**
 * The transaction for one row, built again here. The action has to match what the row shows, and the API only adds what the
 * network knows (a block hash, a sequence number). When its transaction is not the same one, nothing goes to the wallet.
 */
export function agreedRevoke(row: ChainApproval, owner: string, built: BuiltRevokes): ChainRevokeTx {
  const refuse = (): never => {
    throw new Error('The Custos API returned a different transaction than the row you picked. Nothing was sent. Reload the page and try again.')
  }
  const { revoke } = row
  const [only] = built.revokes
  if (!revoke || !only || built.revokes.length !== 1 || only.id !== row.id) return refuse()
  const acts = 'owner' in revoke ? revoke.owner : 'account' in revoke ? revoke.account : 'source' in revoke ? revoke.source : revoke.wallet
  if (acts !== owner || CHAIN_OF[revoke.type] !== built.chain || !isShownAction(row, revoke)) return refuse()
  if ((built.params.feeLimit ?? 0) > (revoke.type === 'tron_approve_zero' ? tronFeeLimit(revoke.token) : 0) || (built.params.fee ?? 0) > MAX_STELLAR_FEE) return refuse()
  const own = buildChainRevoke(revoke, built.params)
  return JSON.stringify(own) === JSON.stringify(only.tx) ? own : refuse()
}

export function bulkMessage(count: number): string {
  return `Take away ${count} permission${count === 1 ? '' : 's'}? This is ${count} separate transaction${count === 1 ? '' : 's'}, one wallet confirmation each, and each costs a network fee. Low-risk entries are included, not only risky ones. Closing a wallet prompt stops the run.`
}

/** The part of the revoke page for one chain that is not an EVM one. */
export function mountChainRevoke(root: HTMLElement, chain: NonEvmChain): () => void {
  const { name, shape } = NON_EVM[chain]
  let view: ChainApprovalsReport | null = null
  let session: { address: string; wallet: ChainWallet } | null = null
  let busy = false
  let requestId = 0
  let closed = false
  const states = new Map<string, RevokeState>()
  /** Requests for a command line tool, by row. */
  const shown = new Map<string, ChainRevokeTx>()
  const connectSlot = el('div', { class: 'row' })
  const connectError = el('p', { class: 'error' })
  const ownerBox = input({ placeholder: `${shape.replace(/^an? /, '')} to inspect (defaults to the connected wallet)` })
  const load = el('button', { class: 'button', text: 'List permissions', attrs: { type: 'button' } })
  const message = el('p', { class: 'muted', attrs: { 'aria-live': 'polite' } })
  const results = el('div', { class: 'stack' })
  const gates = createGateScope()

  const say = (text: string, error = false) => {
    message.className = error ? 'error' : 'muted'
    message.textContent = text
  }
  const isMine = () => session !== null && view !== null && session.address === view.owner

  const drawConnect = () => {
    gates.release()
    connectSlot.replaceChildren()
    const found = chainWallets(chain)
    if (found.length === 0) {
      connectSlot.append(el('p', { text: `${noWalletText(chain)} You can still look up any address below. Custos does not ask for a seed phrase.` }))
      return
    }
    for (const wallet of found) {
      connectSlot.append(chainConnectButton(wallet, connectError, (address, used) => {
        session = { address, wallet: used }
        if (!ownerBox.value.trim()) ownerBox.value = shownAddress(chain, address)
        drawConnect()
        draw()
      }, gates))
    }
    if (session) connectSlot.append(el('p', { class: 'muted', text: `Connected: ${shortAddress(shownAddress(chain, session.address))} (${session.wallet.name})` }))
  }

  const refresh = async (fresh: boolean, keep = false): Promise<boolean> => {
    const owner = normalizeChainAddress(chain, ownerBox.value.trim() || session?.address)
    if (owner === null) {
      say(`Connect a wallet, or enter ${shape}.`, true)
      return false
    }
    load.disabled = true
    say('Reading permissions…')
    const mine = ++requestId
    let ok = false
    try {
      const next = await fetchChainApprovals(owner, chain, fresh)
      if (mine !== requestId || closed) return false
      view = next
      shown.clear()
      if (!keep) states.clear()
      say('')
      ok = true
    } catch (err) {
      if (mine !== requestId || closed) return false
      view = null
      say(err instanceof Error ? err.message : 'Approvals lookup failed.', true)
    } finally {
      if (mine === requestId) load.disabled = false
    }
    draw()
    return ok
  }

  const build = async (row: ChainApproval): Promise<ChainRevokeTx> => agreedRevoke(row, view!.owner, await buildChainRevokes(view!.owner, chain, [row.id]))

  const revoke = async (rows: ChainApproval[]) => {
    const wallet = session?.wallet
    if (!hasAcceptedTerms() || busy || !wallet?.send || !session || !isMine() || rows.length === 0) return
    const { address } = session
    const send = wallet.send.bind(wallet)
    // Another chain was picked, the page was left, or the list is of another wallet now.
    const isOver = () => closed || !isMine() || session?.address !== address
    busy = true
    for (const row of rows) states.delete(row.id)
    draw()
    try {
      // Built right before the wallet is asked, because a block hash or a sequence number is only good for a short time.
      await runRevokes(rows, async (row) => {
        const tx = await build(row)
        if (isOver()) throw new Error('The page moved on before the wallet was asked. Nothing was sent.')
        return send(address, tx)
      }, async () => 'unknown', (index, state) => {
        const row = rows[index]
        if (row) states.set(row.id, state)
        draw()
      }, isOver)
    } catch (err) {
      say(walletError(err), true)
    } finally {
      busy = false
      draw()
    }
  }

  const showRequest = async (row: ChainApproval) => {
    if (!hasAcceptedTerms() || busy || !view) return
    try {
      shown.set(row.id, await build(row))
      say('')
    } catch (err) {
      say(err instanceof Error ? err.message : 'The request could not be built.', true)
    }
    draw()
  }

  const statusOf = (row: ChainApproval): HTMLElement => {
    const state = states.get(row.id)
    if (!state) return el('span', { class: 'revoke-status' })
    switch (state.status) {
      case 'waiting': return el('span', { class: 'revoke-status', text: 'Confirm in your wallet…' })
      case 'rejected': return el('span', { class: 'revoke-status error', text: 'Rejected in wallet. Nothing was sent.' })
      case 'skipped': return el('span', { class: 'revoke-status', text: 'Skipped' })
      case 'failed': return el('span', { class: 'revoke-status error', text: state.message })
      default: return el('span', {
        class: 'revoke-status',
        children: ['Sent by your wallet ', el('a', { text: shortAddress(state.hash), attrs: { href: EXPLORER[chain](encodeURIComponent(state.hash)), target: '_blank', rel: 'noreferrer' } }), '. List again in a moment to see the result.'],
      })
    }
  }

  const action = (row: ChainApproval): Node[] => {
    if (!row.revoke) return row.note ? [el('span', { class: 'muted', text: row.note })] : []
    const isManual = chain === 'ton'
    const nodes: Node[] = []
    if (isManual || (isMine() && session?.wallet.send)) {
      const button = el('button', { class: 'button ghost', text: WORDS[row.kind][0], attrs: { type: 'button' } })
      button.disabled = busy || !hasAcceptedTerms()
      button.addEventListener('click', () => {
        if (!hasAcceptedTerms()) return
        if (isManual) void showRequest(row)
        else if (row.kind !== 'signer' || window.confirm('Remove this signer? If the account is shared with others on purpose, removing the wrong signer can lock it.')) void revoke([row])
      })
      nodes.push(button)
    }
    if (row.note) nodes.push(el('span', { class: 'muted', text: row.note }))
    const request = shown.get(row.id)
    if (request) nodes.push(el('pre', { text: JSON.stringify(request, null, 2) }))
    nodes.push(statusOf(row))
    return nodes
  }

  const draw = () => {
    results.replaceChildren()
    if (!view) return
    const mine = isMine()
    const head: Node[] = [
      el('h2', { text: `Permissions on ${name}` }),
      el('p', { class: 'muted', text: view.model }),
      el('p', { class: 'meta', text: `${view.summary.total} found, ${view.summary.risky} risky. Owner ${shortAddress(shownAddress(chain, view.owner))}. Updated ${view.updatedAt}.` }),
    ]
    if (view.partial) {
      head.push(el('div', { class: 'callout warn', attrs: { role: 'status' }, children: [el('strong', { text: 'Partial data. ' }), el('span', { text: view.notes.join(' ') })] }))
    }
    if (!mine) head.push(el('p', { class: 'muted', text: 'Read-only. Buttons that change something appear only when this is the wallet you connected.' }))
    if (view.approvals.length === 0) {
      if (view.sources.node === 'ok') head.push(el('p', { text: 'Nothing to revoke was found.' }))
      results.append(el('section', { class: 'panel stack', children: head }))
      return
    }
    if (mine && session?.wallet.send && view.all.count > 0) {
      const bulk = (text: string, ids: string[], ask: boolean) => {
        const button = el('button', { class: ask ? 'button ghost' : 'button', text: `${text} (${ids.length})`, attrs: { type: 'button' } })
        button.disabled = busy || ids.length === 0 || !hasAcceptedTerms()
        button.addEventListener('click', () => {
          if (!hasAcceptedTerms() || busy) return
          // What went away since the list was read is not asked for again.
          void refresh(true).then((ok) => {
            if (!ok || !view) return
            const wanted = new Set(ask ? view.all.ids : view.killSwitch.ids)
            // A signer is only ever removed on its own, after its own question.
            const rows = view.approvals.filter((row) => wanted.has(row.id) && row.kind !== 'signer')
            if (rows.length > 0 && (!ask || window.confirm(bulkMessage(rows.length)))) void revoke(rows)
          })
        })
        return button
      }
      head.push(el('div', {
        class: 'revoke-actions',
        children: [
          bulk('Revoke all risky', view.killSwitch.ids, false), bulk('Revoke all', view.all.ids, true),
          el('span', { class: 'muted', text: 'Each one is a separate transaction you confirm in your own wallet, and costs a small network fee.' }),
        ],
      }))
    }
    const label = (text: string | undefined, verified: boolean): Node[] => {
      const [line, tag] = [nameLine(text, verified), nameTag(text, verified)]
      return line && tag ? [el('br'), el(tag, { class: tag === 'span' ? 'muted' : undefined, text: line.text })] : []
    }
    const rows = view.approvals.map((row) => el('tr', {
      children: [
        el('td', { children: [el('span', { text: kindLabel(row.kind) }), ...(row.token ? [el('br'), el('code', { text: shortAddress(row.token), attrs: { title: row.token } })] : []), ...label(row.tokenSymbol, false)] }),
        el('td', { children: [row.spender ? el('code', { text: shortAddress(row.spender), attrs: { title: row.spender } }) : el('span', { text: 'not named' }), ...label(row.spenderName, row.spenderNameVerified === true)] }),
        el('td', { text: row.scope }),
        el('td', {
          class: 'reasons-cell',
          children: [
            el('span', { class: `pill ${riskTone(row.risk)}`, text: row.risk }),
            el('ul', { class: 'reasons', children: row.reasons.map((reason) => el('li', { children: [el('code', { text: reason.code }), el('span', { text: reason.message })] })) }),
          ],
        }),
        el('td', { children: action(row) }),
      ],
    }))
    results.append(el('section', {
      class: 'panel stack',
      children: [...head, el('div', {
        class: 'table-scroll',
        children: [el('table', {
          class: 'dash-table revoke-table',
          children: [
            el('caption', { text: 'Highest risk first. Names are chosen by whoever made the token or the app, so the address is the label to trust.' }),
            el('thead', { children: [el('tr', { children: ['Permission', 'Who has it', 'What it covers', 'Risk', 'Action'].map((text) => el('th', { text, attrs: { scope: 'col' } })) })] }),
            el('tbody', { children: rows }),
          ],
        })],
      })],
    }))
  }

  load.addEventListener('click', () => void refresh(false))
  ownerBox.addEventListener('keydown', (event) => { if (event.key === 'Enter') void refresh(false) })
  root.append(connectSlot, connectError, field('Wallet to inspect', ownerBox, 'Any address can be read. Buttons that change something appear only for the wallet you connected.'), el('div', { class: 'row', children: [load] }), message, results)
  startChainDiscovery()
  drawConnect()
  const stops = [subscribeTerms(draw), subscribeChainWallets(drawConnect)]
  return () => {
    closed = true
    for (const stop of stops) stop()
    gates.dispose()
    root.replaceChildren()
  }
}
