import { el } from './dom'
import { routeLink } from './router'
import { fetchStats, type StatsResponse } from './stats'

export const STATS_REFRESH_MS = 60_000

type Usage = NonNullable<StatsResponse['usage']>

/** Display names by chain ID. A chain the API adds later shows as "Chain <id>" until it gets a name here. */
export const CHAIN_NAMES: Readonly<Record<string, string>> = {
  '56': 'BNB Smart Chain',
  '97': 'BNB testnet',
  '8453': 'Base',
  '1': 'Ethereum',
  '42161': 'Arbitrum One',
  '137': 'Polygon',
  '5042': 'Arc',
  '99901': 'Elysium',
  '4663': 'Robinhood Chain',
  solana: 'Solana',
  starknet: 'Starknet',
  sui: 'Sui',
  tron: 'Tron',
  ton: 'TON',
  near: 'NEAR',
  stellar: 'Stellar',
  '999': 'HyperEVM',
  '43114': 'Avalanche',
  '10': 'Optimism',
  '480': 'World Chain',
  '3338': 'peaq',
}

export function chainName(id: string): string {
  return CHAIN_NAMES[id] ?? `Chain ${id}`
}

export interface CatchRates {
  /** Checks that got a verdict: safe + warn + danger. */
  total: number
  flaggedCount: number
  /** danger / total, from 0 to 1. Null when there are no checks to divide by. */
  danger: number | null
  /** (warn + danger) / total, from 0 to 1. Null when there are no checks to divide by. */
  flagged: number | null
}

/** Only real counts go in, and a total of 0 gives null rates, never a division by zero. */
export function catchRates(usage: Usage): CatchRates {
  const { safe, warn, danger } = usage.verdicts
  const total = safe + warn + danger
  const flaggedCount = warn + danger
  return {
    total,
    flaggedCount,
    danger: total > 0 ? danger / total : null,
    flagged: total > 0 ? flaggedCount / total : null,
  }
}

/** One decimal place. A share above zero that would round to 0.0% shows as "under 0.1%". */
export function percent(rate: number | null): string {
  if (rate === null) return '—'
  if (rate > 0 && rate < 0.0005) return 'under 0.1%'
  return `${(rate * 100).toFixed(1)}%`
}

/** Read-only. It calls GET /stats and never touches the wallet. */
export function renderStatsPage(root: HTMLElement, load: () => Promise<StatsResponse> = fetchStats): () => void {
  const notice = el('div', { attrs: { role: 'status' } })
  const body = el('div', { class: 'stack' })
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
      notice.replaceChildren(...(next.degraded ? [degradedNote()] : []))
      body.replaceChildren(...statsPageView(next))
    } catch (err) {
      if (stopped) return
      const message = err instanceof Error && err.name === 'Error' ? err.message : 'The stats API did not answer.'
      notice.replaceChildren(errorView(message, last !== null, () => { void refresh() }))
      if (!last) body.replaceChildren(el('p', { class: 'muted', text: 'The numbers could not be loaded.' }))
    } finally {
      loading = false
    }
  }

  root.append(
    el('header', {
      class: 'page-head',
      children: [
        el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Live numbers' })] }),
        el('h1', { text: 'Stats' }),
        el('p', { text: 'How many transactions AI agents checked with Custos before signing, and how many Custos flagged. This page is read-only and does not connect a wallet.' }),
      ],
    }),
    notice,
    body,
  )
  body.append(el('p', { class: 'muted', attrs: { 'aria-busy': 'true' }, text: 'Loading the numbers…' }))
  void refresh()
  const timer = setInterval(() => {
    if (document.visibilityState !== 'hidden') void refresh()
  }, STATS_REFRESH_MS)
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
      el('p', { class: 'error', text: `Could not load the stats. ${message}` }),
      ...(stale ? [el('p', { class: 'muted', text: 'The numbers below are from the last successful load.' })] : []),
      el('div', { class: 'row', children: [button] }),
    ],
  })
}

function degradedNote(): HTMLElement {
  return el('div', {
    class: 'callout warn',
    children: [el('p', { text: 'Some data is missing or behind. This page shows the last known numbers, and a dash where there are none.' })],
  })
}

export function statsPageView(stats: StatsResponse): HTMLElement[] {
  const usage = stats.usage
  return [
    el('section', {
      class: 'stat-grid',
      attrs: { 'aria-label': 'Summary' },
      children: usage ? usageTiles(usage) : unavailableTiles(),
    }),
    chainsView(usage),
    meaning(),
    el('p', { class: 'meta', text: 'Read live from the Custos API. This page refreshes every minute.' }),
    el('p', { class: 'row', children: [routeLink('/dashboard', 'See the dashboard'), routeLink('/scanner', 'Scan a token for free')] }),
  ]
}

function usageTiles(usage: Usage): HTMLElement[] {
  const rates = catchRates(usage)
  const none = rates.total === 0
  const noRate = 'No checks counted yet, so there is no rate.'
  return [
    tile('Total Pre-Sign Checks', number(usage.totalChecks), [
      el('p', { class: 'muted', text: 'Checks run through the Custos API and hosted MCP, all chains.' }),
      ...(usage.totalChecks === 0 ? [el('p', { class: 'muted', text: 'No checks counted yet. Counts are approximate and can be low.' })] : []),
    ]),
    tile('Danger Catch Rate', percent(rates.danger), [
      el('p', { class: 'muted', text: none ? noRate : `${number(usage.verdicts.danger)} of ${number(rates.total)} checks came back danger: Custos told the agent to stop and not sign.` }),
    ]),
    tile('Flagged Rate', percent(rates.flagged), [
      el('p', { class: 'muted', text: none ? noRate : `${number(rates.flaggedCount)} of ${number(rates.total)} checks came back warn or danger: Custos asked for a closer look, or said stop.` }),
    ]),
    tile('Verdict Breakdown', null, [verdictList(usage, rates.total)]),
  ]
}

function unavailableTiles(): HTMLElement[] {
  const note = () => el('p', { class: 'muted', text: 'Not available right now.' })
  return [
    tile('Total Pre-Sign Checks', '—', [note()]),
    tile('Danger Catch Rate', '—', [note()]),
    tile('Flagged Rate', '—', [note()]),
    tile('Verdict Breakdown', '—', [note()]),
  ]
}

function tile(title: string, value: string | null, children: HTMLElement[]): HTMLElement {
  return el('article', {
    class: 'panel stat-tile',
    children: [el('h2', { text: title }), ...(value === null ? [] : [el('p', { class: 'stat-value', text: value })]), ...children],
  })
}

function verdictList(usage: Usage, total: number): HTMLElement {
  const labels = { safe: 'Safe', warn: 'Warn', danger: 'Flagged danger' } as const
  const rows = (['safe', 'warn', 'danger'] as const).map((verdict) => {
    const value = usage.verdicts[verdict]
    const share = total > 0 ? ` (${percent(value / total)})` : ''
    return el('li', {
      children: [
        el('span', { class: `verdict-dot verdict-dot-${verdict}`, attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: labels[verdict] }),
        el('strong', { text: `${number(value)}${share}` }),
      ],
    })
  })
  return el('ul', { class: 'verdict-list', children: rows })
}

function chainsView(usage: StatsResponse['usage']): HTMLElement {
  const section = (children: HTMLElement[]) => el('section', {
    class: 'panel',
    attrs: { 'aria-label': 'Checks by chain' },
    children: [el('h2', { text: 'Checks by chain' }), ...children],
  })
  const chains = usage?.chains
  if (!usage || !chains) return section([el('p', { class: 'muted', text: 'The chain breakdown is not available right now.' })])
  const known = Object.keys(CHAIN_NAMES)
  const ids = Object.keys(chains).sort((a, b) => {
    const ai = known.indexOf(a)
    const bi = known.indexOf(b)
    return (ai < 0 ? known.length : ai) - (bi < 0 ? known.length : bi) || Number(a) - Number(b)
  })
  if (ids.length === 0) return section([el('p', { class: 'muted', text: 'No checks counted on any chain yet.' })])
  const sum = ids.reduce((acc, id) => acc + chains[id]!, 0)
  const rows = ids.map((id) => el('tr', {
    children: [
      el('td', { children: [el('strong', { text: chainName(id) })] }),
      el('td', { text: number(chains[id]!) }),
      el('td', { text: sum > 0 ? percent(chains[id]! / sum) : '—' }),
    ],
  }))
  return section([
    el('div', {
      class: 'table-scroll',
      attrs: { tabindex: '0', role: 'region', 'aria-label': 'Checks by chain table' },
      children: [
        el('table', {
          class: 'dash-table',
          children: [
            el('caption', { text: 'Pre-sign checks per chain' }),
            el('thead', { children: [el('tr', { children: ['Chain', 'Checks', 'Share'].map((text) => el('th', { text, attrs: { scope: 'col' } })) })] }),
            el('tbody', { children: rows }),
          ],
        }),
      ],
    }),
  ])
}

/** Plain-English definitions. prerender.ts quotes these lines verbatim (test/prerender.test.ts checks it). */
export const STATS_MEANING: readonly string[] = [
  'Safe: the checks finished and nothing risky was found.',
  'Warn: something needs a look before signing, or a check did not finish.',
  'Flagged danger: a strong risk signal, such as a honeypot, an unlimited allowance, or a flagged address. The agent should not sign.',
  'Danger catch rate: the danger checks divided by all checks that got a verdict.',
  'Flagged rate: the warn and danger checks together, divided by all checks that got a verdict.',
  'A danger verdict means Custos flagged the transaction as risky. It is not proof of a scam, and a safe verdict is not a guarantee.',
  'Counts are approximate and can be a little low: when many checks arrive at the same moment, a few are not counted. They are never inflated.',
  'There is no trend over time yet. Custos keeps running totals, not daily counts.',
]

function meaning(): HTMLElement {
  return el('section', {
    class: 'panel',
    attrs: { 'aria-label': 'What these numbers mean' },
    children: [
      el('h2', { text: 'What these numbers mean' }),
      el('ul', { children: STATS_MEANING.map((text) => el('li', { text })) }),
    ],
  })
}

function number(value: number): string {
  return value.toLocaleString('en-US')
}
