import { bscscanAddress, bscscanTx } from './config'
import { el, externalLink, shortAddress } from './dom'
import { routeLink } from './router'
import { fetchStats, type StatsResponse, type VerifiedUser } from './stats'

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
      if (!last) body.replaceChildren()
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
        el('p', { text: 'Agent ID wallets that activated on CustosHub, and the checks agents ran before signing. This page is read-only and does not connect a wallet.' }),
      ],
    }),
    notice,
    body,
  )
  body.append(el('section', { class: 'panel', attrs: { 'aria-busy': 'true' }, children: [el('p', { class: 'muted', text: 'Loading activity…' })] }))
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
  if (stats.verified.indexing && stats.verified.count !== null) {
    items.push(el('div', {
      class: 'callout',
      children: [el('p', { text: 'Still reading activations from BNB Smart Chain. The list may be shorter than the count until that finishes.' })],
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
        tile('Verified Agent ID Users', verified.count === null ? `— / ${verified.goal}` : `${number(verified.count)} / ${verified.goal}`, [
          progress(verified.count, verified.goal),
          el('p', { class: 'muted', text: goalText(verified.count, verified.goal) }),
        ]),
        tile('Submitted sender addresses (unverified)', usage ? `${number(usage.uniqueAgents)}${usage.uniqueAgentsCapped ? '+' : ''}` : '—', [
          el('p', { class: 'muted', text: 'Different “from” addresses sent to a check. Anyone can submit any address. Approximate.' }),
        ]),
        tile('Total Pre-Sign Checks', usage ? number(usage.totalChecks) : '—', [
          el('p', { class: 'muted', text: 'API and hosted MCP, all chains. Approximate.' }),
        ]),
        tile('Verdict Breakdown', null, [verdictList(usage)]),
      ],
    }),
    el('section', {
      class: 'panel',
      children: [
        el('h2', { text: 'Verified Agent IDs' }),
        usersView(stats),
        el('div', { class: 'row dash-cta', children: [routeLink('/activate', 'Activate your agent', 'button')] }),
      ],
    }),
    el('p', { class: 'meta', text: `${updated} This page refreshes every minute.` }),
  ]
}

function tile(title: string, value: string | null, children: HTMLElement[]): HTMLElement {
  return el('article', {
    class: 'panel stat-tile',
    children: [el('h2', { text: title }), ...(value === null ? [] : [el('p', { class: 'stat-value', text: value })]), ...children],
  })
}

/** A native progress element. The site CSP does not allow inline styles. No value means unknown, not zero. */
function progress(value: number | null, goal: number): HTMLElement {
  return el('progress', {
    class: 'goal-bar',
    attrs: {
      max: String(goal),
      ...(value === null ? {} : { value: String(Math.min(value, goal)) }),
      'aria-label': `Verified users toward the goal of ${goal}`,
    },
  })
}

function goalText(value: number | null, goal: number): string {
  if (value === null) return `Goal ${goal}. The count is not available right now.`
  return value >= goal ? `Goal of ${goal} reached.` : `${goal - value} to go.`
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
  return el('div', {
    class: 'table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': 'Verified Agent IDs' },
    children: [
      el('table', {
        class: 'dash-table',
        children: [
          el('thead', {
            children: [el('tr', { children: ['Agent ID', 'Wallet', 'Activated', 'Block', 'Transaction'].map((text) => el('th', { text, attrs: { scope: 'col' } })) })],
          }),
          el('tbody', { children: [...users].sort((a, b) => b.block - a.block).map(userRow) }),
        ],
      }),
    ],
  })
}

function userRow(user: VerifiedUser): HTMLElement {
  return el('tr', {
    children: [
      el('td', { children: [el('strong', { text: user.handle ?? shortAddress(user.address) })] }),
      el('td', { children: [externalLink(bscscanAddress(56, user.address), shortAddress(user.address))] }),
      el('td', { text: user.timestamp === null ? '—' : dateTime(user.timestamp * 1_000) }),
      el('td', { text: String(user.block) }),
      el('td', { children: [externalLink(bscscanTx(56, user.txHash), shortAddress(user.txHash))] }),
    ],
  })
}

function number(value: number): string {
  return value.toLocaleString('en-US')
}

function dateTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`
}
