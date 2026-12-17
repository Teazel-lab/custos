import { getAddress, isAddress } from 'viem'
import { API_BASE, bscscanAddress, bscscanTx, CHAINS, type ChainId } from './config'
import { el, externalLink, shortAddress } from './dom'
import { navigate, routeLink } from './router'
import { fetchStats, type StatsResponse, type VerifiedUser } from './stats'

/**
 * Per-wallet audit trail at /wallet/:address. Read-only: it calls GET /stats,
 * GET /v1/wallets/:address/verdicts, and GET /v1/wallets/:address/checks, and never touches a wallet.
 * Lookup is by address only. A handle is display text and is never a search key.
 */

export type AuditVerdict = 'SAFE' | 'WARN' | 'BLOCK'

export interface AuditCheck {
  id: string
  timestamp: string
  chainId: ChainId
  target: string
  verdict: AuditVerdict
  score: number
  complete: boolean
  via: 'api' | 'mcp'
  reasons: { code: string; severity: 'info' | 'warn' | 'danger'; message: string }[]
}

export interface WalletChecks {
  wallet: string
  recordingSince: string | null
  updatedAt: string | null
  count: number
  dropped: number
  checks: AuditCheck[]
}

export interface WalletVerdicts {
  wallet: string
  isProtected: boolean | null
  hasAgentId: boolean | null
  handle: string | null
  checkCount: number | null
  uniqueCount: number
  capped: boolean
  verdicts: { target: string; chainId: ChainId; verdict: 'WARN' | 'BLOCK'; timestamp: string }[]
}

export interface AuditLoaders {
  stats: () => Promise<StatsResponse>
  verdicts: (address: string) => Promise<WalletVerdicts>
  checks: (address: string) => Promise<WalletChecks>
}

const ADDRESS_PATH = /^\/wallet\/(0x[0-9a-fA-F]{40})$/

/** The address in a /wallet/:address path, lowercase. Null for any other path, a handle included. */
export function walletFromPath(path: string): string | null {
  const match = ADDRESS_PATH.exec(path)
  return match?.[1] ? match[1].toLowerCase() : null
}

export function walletPath(address: string): string {
  return `/wallet/${address.toLowerCase()}`
}

/** A pasted 0x address, trimmed, or null. Handles, ENS names, and anything else are refused. */
export function searchAddress(value: string): string | null {
  const text = value.trim()
  if (!/^0x[0-9a-fA-F]{40}$/.test(text) || !isAddress(text, { strict: false })) return null
  return text.toLowerCase()
}

/** A form that goes to /wallet/:address for a pasted address and does nothing else. */
export function walletSearch(go: (path: string) => void = navigate): HTMLFormElement {
  const box = el('input', {
    attrs: { type: 'search', name: 'wallet', placeholder: '0x… wallet address', spellcheck: 'false', autocomplete: 'off', 'aria-label': 'Wallet address' },
  })
  const error = el('p', { class: 'error', attrs: { role: 'status' } })
  const button = el('button', { class: 'button', text: 'View audit trail', attrs: { type: 'submit' } })
  const form = el('form', {
    class: 'wallet-search',
    attrs: { role: 'search', 'aria-label': 'Find a wallet' },
    children: [el('div', { class: 'wallet-search-row', children: [box, button] }), error],
  })
  form.addEventListener('submit', (event) => {
    event.preventDefault()
    const address = searchAddress(box.value)
    if (!address) {
      error.textContent = 'Paste a 0x wallet address (40 hex characters). Agent ID handles cannot be searched.'
      return
    }
    error.textContent = ''
    go(walletPath(address))
  })
  return form
}

export function renderWalletAudit(root: HTMLElement, address: string, loaders: AuditLoaders = defaultLoaders): () => void {
  let stopped = false
  const checksum = getAddress(address)
  const head = el('header', {
    class: 'page-head',
    children: [
      el('p', { class: 'eyebrow-line', children: [el('span', { text: 'Wallet audit trail' })] }),
      el('h1', { text: shortAddress(checksum) }),
      el('p', { class: 'wallet-address', children: [el('code', { text: checksum })] }),
      el('p', { text: 'Every pre-sign check this wallet ran through the Custos API or hosted MCP, with the verdict and its reasons. This page is read-only and does not connect a wallet.' }),
    ],
  })
  const summary = el('div', { attrs: { 'aria-busy': 'true' }, children: [el('p', { class: 'muted', text: 'Loading this wallet…' })] })
  root.append(
    head,
    el('div', { class: 'row audit-nav', children: [routeLink('/dashboard', '← Dashboard', 'button ghost'), routeLink(`/agent/${address}`, 'Agent reputation', 'button ghost')] }),
    walletSearch(),
    summary,
  )

  void Promise.allSettled([loaders.stats(), loaders.verdicts(address), loaders.checks(address)]).then(([stats, verdicts, checks]) => {
    if (stopped) return
    const user = stats.status === 'fulfilled'
      ? stats.value.verified.users.find((row) => row.address.toLowerCase() === address) ?? null
      : null
    summary.removeAttribute('aria-busy')
    summary.replaceChildren(...auditView(address, {
      user,
      statsKnown: stats.status === 'fulfilled',
      verdicts: verdicts.status === 'fulfilled' ? verdicts.value : null,
      checks: checks.status === 'fulfilled' ? checks.value : null,
      errors: [stats, verdicts, checks].flatMap((result) => result.status === 'rejected' ? [message(result.reason)] : []),
    }))
  })
  return () => {
    stopped = true
  }
}

interface AuditData {
  user: VerifiedUser | null
  statsKnown: boolean
  verdicts: WalletVerdicts | null
  checks: WalletChecks | null
  errors: string[]
}

export function auditView(address: string, data: AuditData): HTMLElement[] {
  const { user, verdicts, checks } = data
  const handle = user?.handle ?? verdicts?.handle ?? null
  const activated = user !== null || verdicts?.isProtected === true
  const checkCount = verdicts?.checkCount ?? user?.checkCount ?? null
  const items: HTMLElement[] = []
  if (data.errors.length > 0) {
    items.push(el('div', {
      class: 'callout warn',
      children: [el('p', { class: 'error', text: `Some data could not be loaded. ${[...new Set(data.errors)].join(' ')} A dash means unknown, not zero.` })],
    }))
  }
  items.push(el('section', {
    class: 'stat-grid',
    attrs: { 'aria-label': 'Wallet summary' },
    children: [
      tile('Agent ID', handle ?? '—', identityNotes(address, user, verdicts, data.statsKnown)),
      tile('API checks recorded', checks ? number(checks.count) : '—', [
        checks ? verdictCounts(checks.checks) : el('p', { class: 'muted', text: 'The check log could not be read.' }),
      ]),
      tile('API checks counted', user?.apiChecks ? number(user.apiChecks.total) : '—', [
        el('p', { class: 'muted', text: user?.apiChecks
          ? 'Every answered check that named this wallet, since per-wallet counting began. From GET /stats.'
          : 'Counted only for activated wallets listed on the dashboard.' }),
      ]),
      tile('On-chain logCheck', checkCount === null ? '—' : number(checkCount), [
        el('p', { class: 'muted', text: 'checkCount on CustosHub, from the wallet’s own logCheck calls on BNB Smart Chain.' }),
      ]),
    ],
  }))
  items.push(el('section', {
    class: 'panel',
    attrs: { 'aria-label': 'API checks' },
    children: [
      el('h2', { text: 'API checks' }),
      ...checksView(checks, activated),
    ],
  }))
  items.push(el('div', {
    class: 'dash-columns',
    children: [
      el('section', {
        class: 'panel',
        attrs: { 'aria-label': 'Flagged contracts' },
        children: [
          el('h2', { text: 'Flagged contracts' }),
          el('p', { class: 'muted', text: 'Unique contracts that a WARN or BLOCK check on BNB Smart Chain, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain or peaq named, recorded while this wallet was activated. Recorded since verdict tracking began, so this list can include contracts from before the check log.' }),
          ...flaggedView(verdicts),
        ],
      }),
      el('section', {
        class: 'panel',
        attrs: { 'aria-label': 'On-chain logCheck' },
        children: [
          el('h2', { text: 'On-chain logCheck' }),
          el('p', { text: checkCount === null
            ? 'The logCheck count could not be read right now.'
            : `CustosHub counts ${number(checkCount)} logCheck ${checkCount === 1 ? 'call' : 'calls'} from this wallet.` }),
          el('p', { class: 'muted', text: 'Each call also emits a CheckLogged event. Custos does not index those events yet, so this page shows the count only. The calls are the wallet’s own transactions on BscScan.' }),
          el('div', { class: 'row', children: [externalLink(bscscanAddress(56, getAddress(address)), 'Wallet on BscScan', 'button ghost')] }),
        ],
      }),
    ],
  }))
  items.push(el('p', { class: 'meta', text: notes(checks) }))
  return items
}

function identityNotes(address: string, user: VerifiedUser | null, verdicts: WalletVerdicts | null, statsKnown: boolean): HTMLElement[] {
  const lines: HTMLElement[] = []
  if (user) {
    lines.push(el('p', {
      class: 'muted',
      children: [
        `Activated on CustosHub ${user.timestamp === null ? `in block ${user.block}` : dateTime(user.timestamp * 1_000)}. `,
        externalLink(bscscanTx(56, user.txHash), 'Activation transaction'),
      ],
    }))
  } else if (verdicts?.isProtected === true) {
    lines.push(el('p', { class: 'muted', text: 'Activated on CustosHub. The dashboard list has not picked up the activation yet.' }))
  } else if (verdicts?.isProtected === false) {
    lines.push(el('p', { class: 'muted', text: 'Not activated on CustosHub. Custos records the check log only for activated wallets.' }))
  } else {
    lines.push(el('p', { class: 'muted', text: statsKnown ? 'Activation status is unknown right now.' : 'Activation data could not be loaded.' }))
  }
  if (verdicts?.hasAgentId === false) lines.push(el('p', { class: 'muted', text: 'This wallet holds no Binance Agent ID.' }))
  lines.push(el('p', { class: 'muted', text: `The handle is display text from Agent ID. This page is looked up by address: ${shortAddress(address)}.` }))
  return lines
}

function checksView(checks: WalletChecks | null, activated: boolean): HTMLElement[] {
  if (!checks) return [el('p', { class: 'muted', text: 'The check log could not be read right now. That does not mean there are no checks.' })]
  if (checks.checks.length === 0) {
    return [el('p', {
      class: 'muted',
      text: activated
        ? 'No checks recorded for this wallet yet.'
        : 'No checks recorded. Custos keeps this log only for wallets activated on CustosHub.',
    })]
  }
  return [
    table('API checks', 'Checks by this wallet, newest first', ['Time', 'Chain', 'Target', 'Verdict', 'Score', 'Reasons'], checks.checks.map(checkRow), 'audit-table'),
    el('p', { class: 'muted dash-note', text: legend() }),
    ...(checks.dropped > 0
      ? [el('p', { class: 'muted dash-note', text: `${number(checks.dropped)} older ${checks.dropped === 1 ? 'check was' : 'checks were'} recorded and later removed. Custos keeps the newest checks of each wallet.` })]
      : []),
  ]
}

const VERDICT_TONE: Record<AuditVerdict, 'safe' | 'warn' | 'danger'> = { SAFE: 'safe', WARN: 'warn', BLOCK: 'danger' }
const VERDICT_LABEL: Record<AuditVerdict, string> = { SAFE: 'SAFE', WARN: 'WARN', BLOCK: 'BLOCK (danger)' }

function legend(): string {
  return 'SAFE is the API verdict safe, WARN is warn, and BLOCK is danger. Incomplete means a reputation source did not answer, so the verdict is no better than WARN. Via is the API or hosted MCP.'
}

function checkRow(check: AuditCheck): HTMLElement {
  const tone = VERDICT_TONE[check.verdict]
  return el('tr', {
    children: [
      el('td', { text: dateTime(Date.parse(check.timestamp)) }),
      el('td', { text: CHAINS[check.chainId].short }),
      el('td', { children: [externalLink(bscscanAddress(check.chainId, check.target), shortAddress(check.target))] }),
      el('td', {
        children: [
          el('span', { class: `pill ${tone}`, text: VERDICT_LABEL[check.verdict] }),
          ...(check.complete ? [] : [el('span', { class: 'muted', text: ' incomplete' })]),
        ],
      }),
      el('td', { text: String(check.score) }),
      el('td', {
        class: 'reasons-cell',
        children: check.reasons.length === 0
          ? [el('span', { class: 'muted', text: `No reasons. Via ${check.via.toUpperCase()}.` })]
          : [
              el('ul', {
                class: 'reasons',
                children: check.reasons.map((reason) => el('li', {
                  children: [
                    el('span', { class: `pill ${reason.severity}`, text: reason.severity }),
                    el('span', { children: [el('code', { text: reason.code }), ` ${reason.message}`] }),
                  ],
                })),
              }),
              el('span', { class: 'muted', text: `Via ${check.via.toUpperCase()}.` }),
            ],
      }),
    ],
  })
}

function flaggedView(verdicts: WalletVerdicts | null): HTMLElement[] {
  if (!verdicts) return [el('p', { class: 'muted', text: 'The flagged list could not be read right now.' })]
  if (verdicts.verdicts.length === 0) return [el('p', { class: 'muted', text: 'No flagged contracts recorded.' })]
  return [table(
    'Flagged contracts',
    'First WARN or BLOCK per contract, newest first',
    ['First seen', 'Chain', 'Contract', 'Verdict'],
    [...verdicts.verdicts].reverse().map((item) => el('tr', {
      children: [
        el('td', { text: dateTime(Date.parse(item.timestamp)) }),
        el('td', { text: CHAINS[item.chainId].short }),
        el('td', { children: [externalLink(bscscanAddress(item.chainId, item.target), shortAddress(item.target))] }),
        el('td', { children: [el('span', { class: `pill ${VERDICT_TONE[item.verdict]}`, text: VERDICT_LABEL[item.verdict] })] }),
      ],
    })),
  ), ...(verdicts.capped ? [el('p', { class: 'muted dash-note', text: 'The list is full, so later contracts are not recorded.' })] : [])]
}

function verdictCounts(checks: AuditCheck[]): HTMLElement {
  return el('ul', {
    class: 'verdict-list',
    children: (['SAFE', 'WARN', 'BLOCK'] as const).map((verdict) => el('li', {
      children: [
        el('span', { class: `verdict-dot verdict-dot-${VERDICT_TONE[verdict]}`, attrs: { 'aria-hidden': 'true' } }),
        el('span', { text: VERDICT_LABEL[verdict] }),
        el('strong', { text: number(checks.filter((check) => check.verdict === verdict).length) }),
      ],
    })),
  })
}

function notes(checks: WalletChecks | null): string {
  const since = checks?.recordingSince ? ` Recording for this wallet’s group started ${dateTime(Date.parse(checks.recordingSince))}.` : ''
  return 'History starts when the Custos API began recording the check log. Earlier checks were not stored with their details and cannot be backfilled.' +
    `${since} Only wallets activated on CustosHub are recorded. “from” is not authenticated, so an entry means a check named this wallet, not that its owner sent it. The log is a best-effort floor.`
}

function tile(title: string, value: string, children: HTMLElement[]): HTMLElement {
  return el('article', {
    class: 'panel stat-tile',
    children: [el('h2', { text: title }), el('p', { class: 'stat-value', text: value }), ...children],
  })
}

function table(label: string, caption: string, heads: string[], rows: HTMLElement[], extra = ''): HTMLElement {
  return el('div', {
    class: 'table-scroll',
    attrs: { tabindex: '0', role: 'region', 'aria-label': `${label} table` },
    children: [
      el('table', {
        class: `dash-table ${extra}`.trim(),
        children: [
          el('caption', { text: caption }),
          el('thead', { children: [el('tr', { children: heads.map((text) => el('th', { text, attrs: { scope: 'col' } })) })] }),
          el('tbody', { children: rows }),
        ],
      }),
    ],
  })
}

function message(reason: unknown): string {
  return reason instanceof Error && reason.name === 'Error' ? reason.message : 'An API did not answer.'
}

function number(value: number): string {
  return value.toLocaleString('en-US')
}

function dateTime(ms: number): string {
  return Number.isFinite(ms) ? `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC` : '—'
}

const defaultLoaders: AuditLoaders = {
  stats: fetchStats,
  verdicts: async (address) => parseWalletVerdicts(await getJson(`${API_BASE}/v1/wallets/${address}/verdicts`, 'flagged list')),
  checks: async (address) => parseWalletChecks(await getJson(`${API_BASE}/v1/wallets/${address}/checks`, 'check log')),
}

async function getJson(url: string, name: string): Promise<unknown> {
  const response = await fetch(url, { signal: AbortSignal.timeout(20_000) })
  if (response.status === 429) throw new Error('Rate limit exceeded. Wait a minute and try again.')
  if (!response.ok) throw new Error(`The ${name} did not load.`)
  return response.json()
}

const ISO = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{3})?Z$/
const HEX_ADDRESS = /^0x[0-9a-fA-F]{40}$/
const CHAIN_IDS: readonly number[] = [56, 97, 8453, 1, 42161, 137, 5042, 99901, 4663, 999, 43114, 10, 480, 3338]
const SEVERITIES: readonly string[] = ['info', 'warn', 'danger']

/** Rows with a bad address, chain, or verdict are dropped: they would become links and class names. */
export function parseWalletChecks(value: unknown): WalletChecks {
  const body = record(value)
  if (typeof body.wallet !== 'string' || !Array.isArray(body.checks)) throw shape('check log')
  return {
    wallet: body.wallet,
    recordingSince: isoOrNull(body.recordingSince),
    updatedAt: isoOrNull(body.updatedAt),
    count: natural(body.count) ? Number(body.count) : 0,
    dropped: natural(body.dropped) ? Number(body.dropped) : 0,
    checks: body.checks.flatMap((item): AuditCheck[] => {
      if (!item || typeof item !== 'object') return []
      const row = item as Record<string, unknown>
      if (typeof row.timestamp !== 'string' || !ISO.test(row.timestamp)) return []
      if (!CHAIN_IDS.includes(Number(row.chainId)) || typeof row.target !== 'string' || !HEX_ADDRESS.test(row.target)) return []
      if (row.verdict !== 'SAFE' && row.verdict !== 'WARN' && row.verdict !== 'BLOCK') return []
      if (!natural(row.score)) return []
      return [{
        id: typeof row.id === 'string' ? row.id.slice(0, 16) : '',
        timestamp: row.timestamp,
        chainId: Number(row.chainId) as ChainId,
        target: row.target,
        verdict: row.verdict,
        score: Number(row.score),
        complete: row.complete === true,
        via: row.via === 'mcp' ? 'mcp' : 'api',
        reasons: (Array.isArray(row.reasons) ? row.reasons : []).flatMap((raw): AuditCheck['reasons'] => {
          if (!raw || typeof raw !== 'object') return []
          const reason = raw as Record<string, unknown>
          if (typeof reason.code !== 'string' || !SEVERITIES.includes(String(reason.severity))) return []
          return [{
            code: reason.code.slice(0, 64),
            severity: reason.severity as AuditCheck['reasons'][number]['severity'],
            message: typeof reason.message === 'string' ? reason.message.slice(0, 300) : '',
          }]
        }),
      }]
    }),
  }
}

export function parseWalletVerdicts(value: unknown): WalletVerdicts {
  const body = record(value)
  if (typeof body.wallet !== 'string' || !Array.isArray(body.verdicts)) throw shape('flagged list')
  return {
    wallet: body.wallet,
    isProtected: typeof body.isProtected === 'boolean' ? body.isProtected : null,
    hasAgentId: typeof body.hasAgentId === 'boolean' ? body.hasAgentId : null,
    handle: typeof body.handle === 'string' && body.handle.length > 0 ? body.handle.slice(0, 80) : null,
    checkCount: natural(body.checkCount) ? Number(body.checkCount) : null,
    uniqueCount: natural(body.uniqueCount) ? Number(body.uniqueCount) : 0,
    capped: body.capped === true,
    verdicts: body.verdicts.flatMap((item): WalletVerdicts['verdicts'] => {
      if (!item || typeof item !== 'object') return []
      const row = item as Record<string, unknown>
      if (typeof row.target !== 'string' || !HEX_ADDRESS.test(row.target) || !CHAIN_IDS.includes(Number(row.chainId))) return []
      if ((row.verdict !== 'WARN' && row.verdict !== 'BLOCK') || typeof row.timestamp !== 'string' || !ISO.test(row.timestamp)) return []
      return [{ target: row.target, chainId: Number(row.chainId) as ChainId, verdict: row.verdict, timestamp: row.timestamp }]
    }),
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw shape('response')
  return value as Record<string, unknown>
}

function natural(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isoOrNull(value: unknown): string | null {
  return typeof value === 'string' && ISO.test(value) ? value : null
}

function shape(name: string): Error {
  return new Error(`The ${name} was not in the expected shape.`)
}
