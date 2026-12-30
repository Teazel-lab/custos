import { getAddress } from 'viem'
import { searchAddress, walletPath } from './audit'
import { API_BASE, CHAINS, type ChainId } from './config'
import { el, shortAddress, terminal } from './dom'
import { routeLink } from './router'

/**
 * Agent reputation at /agent/:address?chain=56. Read-only: it calls GET /reputation/:chainId/:address and shows
 * the badge from the API. It never connects a wallet. Lookup is by 0x address only, never by an Agent ID name.
 */

export const SITE_URL = 'https://custosprotocol.com'
export const REPUTATION_CHAINS: readonly ChainId[] = [56, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338, 97]

export type Tier = 'trusted' | 'ok' | 'risky' | 'unknown'
export type SourceState = 'ok' | 'unavailable' | 'not_applicable'

export interface RepReason {
  code: string
  impact: 'positive' | 'negative' | 'neutral'
  points: number
  message: string
}

export interface RepInput {
  value: unknown
  available: boolean
  source: string
}

export interface AgentReputation {
  chainId: ChainId
  address: string
  score: number | null
  tier: Tier
  reasons: RepReason[]
  inputs: Record<string, RepInput>
  sources: Record<string, SourceState>
  formula: string
  updatedAt: string
  cached: boolean
}

export type ReputationLoader = (address: string, chainId: ChainId) => Promise<AgentReputation>

const AGENT_PATH = /^\/agent\/(0x[0-9a-fA-F]{40})$/

/** The address in an /agent/:address path, lowercase. Null for any other path, a handle included. */
export function agentFromPath(path: string): string | null {
  const match = AGENT_PATH.exec(path)
  return match?.[1] ? searchAddress(match[1]) : null
}

/** `?chain=` from the query string. 56 when missing or not a supported chain. */
export function chainFromSearch(search: string): ChainId {
  const raw = new URLSearchParams(search).get('chain')
  const id = Number(raw)
  return raw !== null && (REPUTATION_CHAINS as readonly number[]).includes(id) ? (id as ChainId) : 56
}

export function agentPath(address: string, chainId: ChainId = 56): string {
  return `/agent/${address.toLowerCase()}${chainId === 56 ? '' : `?chain=${chainId}`}`
}

export function reputationUrl(address: string, chainId: ChainId): string {
  return `${API_BASE}/reputation/${chainId}/${address.toLowerCase()}`
}

export function badgeUrl(address: string, chainId: ChainId): string {
  return `${reputationUrl(address, chainId)}/badge.svg`
}

/** Markdown and HTML that show the badge and link to this page. The address is validated hex, so nothing needs escaping. */
export function embedSnippets(address: string, chainId: ChainId): { markdown: string; html: string } {
  const page = `${SITE_URL}/agent/${address.toLowerCase()}?chain=${chainId}`
  const badge = badgeUrl(address, chainId)
  return {
    markdown: `[![Custos agent reputation](${badge})](${page})`,
    html: `<a href="${page}"><img src="${badge}" alt="Custos agent reputation" height="20"></a>`,
  }
}

export function renderAgentReputation(
  root: HTMLElement,
  address: string,
  initialChain: ChainId = 56,
  load: ReputationLoader = fetchReputation,
): () => void {
  let stopped = false
  let generation = 0
  let chainId = initialChain
  const checksum = getAddress(address)
  const select = el('select', { attrs: { 'aria-label': 'Chain' } }) as HTMLSelectElement
  for (const id of REPUTATION_CHAINS) select.append(el('option', { text: CHAINS[id].name, attrs: { value: String(id) } }))
  select.value = String(chainId)
  const result = el('div')
  root.append(
    el('header', {
      class: 'page-head',
      children: [
        el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Agent reputation' })] }),
        el('h1', { text: shortAddress(checksum) }),
        el('p', { class: 'wallet-address', children: [el('code', { text: checksum })] }),
        el('p', { text: 'A deterministic reputation score for this agent wallet, computed off-chain by the Custos API from public on-chain reads and Custos check records. This page is read-only and does not connect a wallet.' }),
      ],
    }),
    el('div', {
      class: 'row audit-nav',
      children: [
        routeLink(walletPath(address), '← Audit trail', 'button ghost'),
        el('label', { class: 'field rep-chain', children: [el('span', { text: 'Chain' }), select] }),
      ],
    }),
    result,
  )
  const paint = () => {
    const mine = ++generation
    result.setAttribute('aria-busy', 'true')
    result.replaceChildren(el('p', { class: 'muted', text: 'Loading reputation…' }))
    load(address, chainId).then(
      (rep) => {
        if (stopped || mine !== generation) return
        result.removeAttribute('aria-busy')
        result.replaceChildren(...reputationView(rep))
      },
      (err: unknown) => {
        if (stopped || mine !== generation) return
        result.removeAttribute('aria-busy')
        result.replaceChildren(el('div', {
          class: 'callout warn',
          children: [el('p', { class: 'error', text: `${err instanceof Error ? err.message : 'The reputation did not load.'} Nothing is shown rather than a guess.` })],
        }))
      },
    )
  }
  select.addEventListener('change', () => {
    chainId = chainFromSearch(`?chain=${select.value}`)
    if (typeof history !== 'undefined') history.replaceState(null, '', agentPath(address, chainId))
    paint()
  })
  paint()
  return () => {
    stopped = true
  }
}

const TIER_TONE: Record<Tier, string> = { trusted: 'safe', ok: 'info', risky: 'danger', unknown: 'neutral' }
const IMPACT_TONE: Record<RepReason['impact'], string> = { positive: 'safe', negative: 'danger', neutral: 'neutral' }

export function reputationView(rep: AgentReputation): HTMLElement[] {
  const { markdown, html } = embedSnippets(rep.address, rep.chainId)
  const unavailable = Object.entries(rep.sources).filter(([, state]) => state === 'unavailable').map(([name]) => name)
  return [
    ...(unavailable.length > 0
      ? [el('div', { class: 'callout warn', children: [el('p', { text: `Some sources could not be read: ${unavailable.join(', ')}. Their inputs add nothing and are not counted as zero, and the tier is at most ok.` })] })]
      : []),
    el('section', {
      class: 'stat-grid',
      attrs: { 'aria-label': 'Reputation summary' },
      children: [
        el('article', {
          class: 'panel stat-tile',
          children: [
            el('h2', { text: 'Tier' }),
            el('p', { class: 'stat-value', children: [el('span', { class: `pill ${TIER_TONE[rep.tier]} rep-tier`, text: rep.tier })] }),
            el('p', { class: 'muted', text: rep.tier === 'unknown' ? 'Not enough evidence to score. A new agent is not a bad agent.' : `On ${CHAINS[rep.chainId].name}.` }),
          ],
        }),
        el('article', {
          class: 'panel stat-tile',
          children: [
            el('h2', { text: 'Score' }),
            el('p', { class: 'stat-value', text: rep.score === null ? '—' : String(rep.score) }),
            el('p', { class: 'muted', text: `0 to 100, higher is better. Formula ${rep.formula}.` }),
          ],
        }),
        el('article', {
          class: 'panel stat-tile',
          children: [
            el('h2', { text: 'Badge' }),
            el('p', { children: [el('img', { class: 'rep-badge', attrs: { src: badgeUrl(rep.address, rep.chainId), alt: `Custos agent reputation: ${rep.score === null ? 'unknown' : `${rep.tier} ${rep.score}`}`, height: '20' } })] }),
            el('p', { class: 'muted', text: `Computed ${dateTime(rep.updatedAt)}${rep.cached ? ' (cached)' : ''}.` }),
          ],
        }),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { 'aria-label': 'Reasons' },
      children: [
        el('h2', { text: 'Reasons' }),
        el('p', { class: 'muted', text: rep.tier === 'unknown'
          ? 'Each line is a signal that was found. Points are not applied while the tier is unknown.'
          : 'The score is 50 plus the points below, so every point is accounted for.' }),
        rep.reasons.length === 0
          ? el('p', { class: 'muted', text: 'No signals.' })
          : el('ul', {
              class: 'reasons',
              children: rep.reasons.map((reason) => el('li', {
                children: [
                  el('span', { class: `pill ${IMPACT_TONE[reason.impact]}`, text: signed(reason.points) }),
                  el('span', { children: [el('code', { text: reason.code }), ` ${reason.message}`] }),
                ],
              })),
            }),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { 'aria-label': 'Inputs' },
      children: [
        el('h2', { text: 'Inputs used' }),
        el('div', {
          class: 'table-scroll',
          attrs: { tabindex: '0', role: 'region', 'aria-label': 'Inputs table' },
          children: [el('table', {
            class: 'dash-table',
            children: [
              el('caption', { text: 'Every raw input, with its source. A dash means it could not be read or does not apply, not zero.' }),
              el('thead', { children: [el('tr', { children: ['Input', 'Value', 'Source'].map((text) => el('th', { text, attrs: { scope: 'col' } })) })] }),
              el('tbody', {
                children: Object.entries(rep.inputs).map(([name, item]) => el('tr', {
                  children: [
                    el('td', { children: [el('code', { text: name })] }),
                    el('td', { text: item.available ? show(item.value) : '—' }),
                    el('td', { class: 'reasons-cell', text: item.source }),
                  ],
                })),
              }),
            ],
          })],
        }),
        el('p', {
          class: 'muted dash-note',
          text: `Sources: ${Object.entries(rep.sources).map(([name, state]) => `${name} ${state.replace('_', ' ')}`).join(', ')}.`,
        }),
      ],
    }),
    el('section', {
      class: 'panel',
      attrs: { 'aria-label': 'Embed' },
      children: [
        el('h2', { text: 'Embed the badge' }),
        el('p', { class: 'muted', text: 'The badge is a static SVG with no scripts. It links back to this page.' }),
        el('p', { text: 'Markdown' }),
        terminal('README.md', markdown),
        el('p', { text: 'HTML' }),
        terminal('index.html', html),
      ],
    }),
    el('p', {
      class: 'meta',
      text: 'The score is off-chain and deterministic: the same inputs always give the same score, and no model is involved. ' +
        '“from” in a check is not authenticated, so anyone can add checks that name any wallet. Check counts are therefore never evidence and count little: they cannot lift a score to trusted (80+) on their own, and without a registry report the verdict mix and policy violations cannot take a score below 50. ' +
        'Custos does not know whether a wallet signed after a BLOCK, so the score uses the share of BLOCK and WARN verdicts instead. ' +
        'A registry report against the wallet caps the tier. Agent ID, activation, and logCheck are read on BNB Smart Chain for every chain.',
    }),
  ]
}

function signed(points: number): string {
  return points > 0 ? `+${points}` : String(points)
}

function show(value: unknown): string {
  if (value === null || value === undefined) return '—'
  if (typeof value === 'boolean') return value ? 'yes' : 'no'
  if (typeof value === 'number') return value.toLocaleString('en-US')
  if (typeof value === 'string') return value.slice(0, 120)
  if (typeof value === 'object') {
    const counts = value as Record<string, unknown>
    if (['total', 'safe', 'warn', 'danger'].every((key) => typeof counts[key] === 'number')) {
      return `${counts.total} (SAFE ${counts.safe}, WARN ${counts.warn}, BLOCK ${counts.danger})`
    }
  }
  return '—'
}

function dateTime(iso: string): string {
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : 'at an unknown time'
}

export async function fetchReputation(address: string, chainId: ChainId): Promise<AgentReputation> {
  const response = await fetch(reputationUrl(address, chainId), { signal: AbortSignal.timeout(20_000) })
  if (response.status === 429) throw new Error('Rate limit exceeded. Wait a minute and try again.')
  if (!response.ok) throw new Error('The reputation did not load.')
  return parseReputation(await response.json(), { address, chainId })
}

const TIERS: readonly string[] = ['trusted', 'ok', 'risky', 'unknown']
const IMPACTS: readonly string[] = ['positive', 'negative', 'neutral']
const STATES: readonly string[] = ['ok', 'unavailable', 'not_applicable']

/**
 * Malformed reasons, inputs, and sources are dropped: they would become class names. A bad core shape throws, and so
 * does an answer for another address or chain than the one asked for.
 */
export function parseReputation(value: unknown, expected?: { address: string; chainId: ChainId }): AgentReputation {
  const bad = () => new Error('The reputation was not in the expected shape.')
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw bad()
  const body = value as Record<string, unknown>
  const address = typeof body.address === 'string' ? searchAddress(body.address) : null
  const chainId = Number(body.chainId)
  const score = body.score
  if (!address || !(REPUTATION_CHAINS as readonly number[]).includes(chainId) || typeof body.tier !== 'string' || !TIERS.includes(body.tier)) throw bad()
  if (!(score === null || (typeof score === 'number' && Number.isInteger(score) && score >= 0 && score <= 100))) throw bad()
  if ((body.tier === 'unknown') !== (score === null)) throw bad()
  if (expected && (address.toLowerCase() !== expected.address.toLowerCase() || chainId !== expected.chainId)) throw bad()
  const inputs: Record<string, RepInput> = {}
  for (const [name, raw] of Object.entries(isRecord(body.inputs) ? body.inputs : {})) {
    if (!isRecord(raw) || typeof raw.source !== 'string') continue
    inputs[name.slice(0, 40)] = { value: raw.value, available: raw.available === true, source: raw.source.slice(0, 200) }
  }
  const sources: Record<string, SourceState> = {}
  for (const [name, state] of Object.entries(isRecord(body.sources) ? body.sources : {})) {
    if (typeof state === 'string' && STATES.includes(state)) sources[name.slice(0, 40)] = state as SourceState
  }
  return {
    chainId: chainId as ChainId,
    address,
    score: score as number | null,
    tier: body.tier as Tier,
    reasons: (Array.isArray(body.reasons) ? body.reasons : []).flatMap((raw): RepReason[] => {
      if (!isRecord(raw) || typeof raw.code !== 'string' || typeof raw.message !== 'string') return []
      if (typeof raw.impact !== 'string' || !IMPACTS.includes(raw.impact) || typeof raw.points !== 'number' || !Number.isFinite(raw.points)) return []
      return [{ code: raw.code.slice(0, 64), impact: raw.impact as RepReason['impact'], points: raw.points, message: raw.message.slice(0, 300) }]
    }),
    inputs,
    sources,
    formula: typeof body.formula === 'string' ? body.formula.slice(0, 40) : '',
    updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : '',
    cached: body.cached === true,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
