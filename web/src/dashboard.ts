import { walletPath, walletSearch } from './audit'
import { bscscanAddress, bscscanTx } from './config'
import { el, externalLink, shortAddress } from './dom'
import { routeLink } from './router'
import { fetchStats, GENERIC_CLIENTS, type AgentClient, type StatsResponse, type VerifiedUser } from './stats'

export const REFRESH_MS = 60_000

/** Read-only. It calls GET /stats and never touches the wallet. */
export function renderDashboard(root: HTMLElement, load: () => Promise<StatsResponse> = fetchStats): () => void {
  const notice = el('div', { attrs: { role: 'status' } })
  const body = el('div')
  let last: StatsResponse | null = null
  let stopped = false
  let loading = false

  const refresh = async () => {
    if (loading || stopped) return
    loading = true
    try {
      const next = await load()
      if (stopped) return
      last = next
      notice.replaceChildren(...notices(next))
      body.replaceChildren(...statsView(next))
    } catch (err) {
      if (stopped) return
      const message = err instanceof Error && err.name === 'Error' ? err.message : 'The stats API did not answer.'
      notice.replaceChildren(errorView(message, last !== null, () => { void refresh() }))
      if (!last) body.replaceChildren(placeholder('Could not load this list.'))
    } finally {
      loading = false
    }
  }

  root.append(
    el('header', {
      class: 'page-head',
      children: [
        el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Live activity' })] }),
        el('h1', { text: 'Dashboard' }),
        el('p', { text: 'Agent ID wallets that activated on CustosHub, other agents that use Custos, and the checks they ran before signing. This page is read-only and does not connect a wallet.' }),
      ],
    }),
    notice,
    walletSearch(),
    body,
  )
  body.append(placeholder('Loading activity…', true))
  void refresh()
  const timer = setInterval(() => {
    if (document.visibilityState !== 'hidden') void refresh()
  }, REFRESH_MS)
  return () => {
    stopped = true
    clearInterval(timer)
  }
}

function errorView(message: string, stale: boolean, retry: () => void): HTMLElement {
  const button = el('button', { class: 'button ghost', text: 'Try again', attrs: { type: 'button' } })
  button.addEventListener('click', retry)
  return el('div', {
    class: 'callout warn stack',
    children: [
      el('p', { class: 'error', text: `Could not load activity. ${message}` }),
      ...(stale ? [el('p', { class: 'muted', text: 'The numbers below are from the last successful load.' })] : []),
      el('div', { class: 'row', children: [button] }),
    ],
  })
}

function notices(stats: StatsResponse): HTMLElement[] {
  const items: HTMLElement[] = []
  if (stats.degraded) {
    items.push(el('div', {
      class: 'callout warn',
      children: [el('p', { text: 'Some data is missing or behind. This page shows the last known data, and a dash where there is none.' })],
    }))
  }
  return items
}

export function statsView(stats: StatsResponse): HTMLElement[] {
  const { verified, usage } = stats
  const updated = stats.updatedAt ? `Chain data updated ${dateTime(Date.parse(stats.updatedAt))}.` : 'Chain data has not been read yet.'
  return [
    el('section', {
      class: 'stat-grid',
      attrs: { 'aria-label': 'Summary' },
      children: [
        tile('Verified Agent IDs', verified.count === null ? '—' : number(verified.count), [
          el('p', { class: 'muted', text: verified.count === null ? 'The count is not available right now.' : 'Agent ID wallets activated on CustosHub, read from the chain.' }),
        ]),
        tile('Connected Agents', connectedCount(stats.agents), [
          el('p', { class: 'muted', text: 'Different client names seen over MCP and the API. Self-reported.' }),
          el('p', { class: 'muted', text: walletText(stats.agents) }),
        ]),
        tile('Total Pre-Sign Checks', usage ? number(usage.totalChecks) : '—', [
          el('p', { class: 'muted', text: 'API and hosted MCP, all chains. Approximate.' }),
        ]),
        tile('Verdict Breakdown', null, [verdictList(usage)]),
      ],
    }),
    columns(
      [...verifiedNotes(stats), usersView(stats), el('div', { class: 'row dash-cta', children: [routeLink('/activate', 'Activate your agent', 'button')] })],
      agentsView(stats.agents),
    ),
    el('p', { class: 'meta', text: `${updated} This page refreshes every minute.` }),
  ]
}

function tile(title: string, value: string | null, children: HTMLElement[]): HTMLElement {
  return el('article', {
    class: 'panel stat-tile',
    children: [el('h2', { text: title }), ...(value === null ? [] : [el('p', { class: 'stat-value', text: value })]), ...children],
  })
}

/** Verified Agents on the left and Agents on the right. One column on a small screen. */
function columns(verified: HTMLElement[], agents: HTMLElement[], busy = false): HTMLElement {
  const column = (title: string, subtitle: string, children: HTMLElement[]) => el('section', {
    class: 'panel',
    attrs: { 'aria-label': title, ...(busy ? { 'aria-busy': 'true' } : {}) },
    children: [el('h2', { text: title }), el('p', { class: 'muted', text: subtitle }), ...children],
  })
  return el('div', {
    class: 'dash-columns',
    children: [
      column('Verified Agents', 'Binance Agent ID holders that activated on CustosHub.', verified),
      column('Connected Agents', 'Other AI agents that use Custos over MCP or the API.', agents),
    ],
  })
}

/** Both columns before there is any data: loading, or the first load failed. */
function placeholder(text: string, busy = false): HTMLElement {
  return columns([el('p', { class: 'muted', text })], [el('p', { class: 'muted', text })], busy)
}

function connectedCount(agents: StatsResponse['agents']): string {
  if (!agents) return '—'
  const named = agents.clients.filter((client) => !GENERIC_CLIENTS.includes(client.name)).length
  return `${number(named)}${agents.clientsCapped ? '+' : ''}`
}

function walletText(agents: StatsResponse['agents']): string {
  if (!agents || agents.uniqueWallets === null) return 'Agent wallets checked: —'
  return `Agent wallets checked: ${number(agents.uniqueWallets)}${agents.uniqueWalletsCapped ? '+' : ''}. Different “from” addresses, unverified and approximate.`
}

function verifiedNotes(stats: StatsResponse): HTMLElement[] {
  const notes: string[] = []
  // With both other sources present, the chain is what is missing or behind.
  if (stats.degraded && stats.usage && stats.agents) notes.push('Chain data is missing or behind. This is the last known list.')
  if (stats.verified.indexing && stats.verified.count !== null) {
    notes.push('Still reading activations from BNB Smart Chain. The list may be shorter than the count until that finishes.')
  }
  return notes.map((text) => el('p', { class: 'muted', text }))
}

function agentsView(agents: StatsResponse['agents']): HTMLElement[] {
  if (!agents) return [el('p', { class: 'muted', text: 'The agent list could not be read right now.' })]
  if (agents.clients.length === 0) return [el('p', { class: 'muted', text: 'No agents recorded yet.' })]
  return [
    table('Connected Agents', 'Agents by client name', ['Agent', 'Uses', 'MCP connections', 'Last seen'], agents.clients.map(clientRow)),
    el('p', {
      class: 'muted dash-note',
      text: `Names are self-reported, and counts are a minimum.${agents.clientsCapped ? ' The name list is full, so newer names are under “Other”.' : ''}${agents.updatedAt ? ` Recorded up to ${dateTime(Date.parse(agents.updatedAt))}.` : ''}`,
    }),
  ]
}

function clientRow(client: AgentClient): HTMLElement {
  const generic: Record<string, string> = { mcp: 'MCP, not named', api: 'API, not named', other: 'Other' }
  return el('tr', {
    children: [
      el('td', { children: [el('strong', { text: GENERIC_CLIENTS.includes(client.name) ? generic[client.name] ?? client.name : client.name })] }),
      el('td', { text: number(client.count) }),
      el('td', { text: number(client.connections) }),
      // The API keeps the hour, not the minute.
      el('td', { text: dateTime(Date.parse(client.lastSeen)) }),
    ],
  })
}

function table(label: string, caption: string, heads: string[], rows: HTMLElement[]): HTMLElement {
  return el('div', {
    class: 'table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': `${label} table` },
    children: [
      el('table', {
        class: 'dash-table',
        children: [
          el('caption', { text: caption }),
          el('thead', { children: [el('tr', { children: heads.map((text) => el('th', { text, attrs: { scope: 'col' } })) })] }),
          el('tbody', { children: rows }),
        ],
      }),
    ],
  })
}

function verdictList(usage: StatsResponse['usage']): HTMLElement {
  const rows = (['safe', 'warn', 'danger'] as const).map((verdict) => {
    const value = usage?.verdicts[verdict]
    const total = usage ? usage.verdicts.safe + usage.verdicts.warn + usage.verdicts.danger : 0
    const share = value !== undefined && total > 0 ? ` (${Math.round((value / total) * 100)}%)` : ''
    return el('li', {
      children: [
        el('span', { class: `verdict-dot verdict-dot-${verdict}`, attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: verdict === 'safe' ? 'Safe' : verdict === 'warn' ? 'Warn' : 'Danger' }),
        el('strong', { text: value === undefined ? '—' : `${number(value)}${share}` }),
      ],
    })
  })
  return el('ul', { class: 'verdict-list', children: rows })
}

function usersView(stats: StatsResponse): HTMLElement {
  const { users, count, indexing } = stats.verified
  if (users.length === 0) {
    const text = count === 0 && !indexing
      ? 'No Agent ID wallet has activated yet.'
      : 'The activation list is not available yet.'
    return el('p', { class: 'muted', text })
  }
  return table(
    'Verified Agents',
    'Activated Agent ID wallets, newest first',
    ['Agent ID', 'Wallet', 'Activated', 'Block', 'Transaction', 'Audit trail'],
    [...users].sort((a, b) => b.block - a.block).map(userRow),
  )
}

function userRow(user: VerifiedUser): HTMLElement {
  return el('tr', {
    children: [
      el('td', { children: [el('strong', { text: user.handle ?? shortAddress(user.address) })] }),
      el('td', { children: [externalLink(bscscanAddress(56, user.address), shortAddress(user.address))] }),
      el('td', { text: user.timestamp === null ? '—' : dateTime(user.timestamp * 1_000) }),
      el('td', { text: String(user.block) }),
      el('td', { children: [externalLink(bscscanTx(56, user.txHash), shortAddress(user.txHash))] }),
      // By address. The handle is display text and never a lookup key.
      el('td', { children: [routeLink(walletPath(user.address), 'View checks')] }),
    ],
  })
}

function number(value: number): string {
  return value.toLocaleString('en-US')
}

function dateTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
