import { getAddress, isAddress } from 'viem'
import type { ChainApprovalsReport, BuiltRevokes } from '../../api/src/chainapprovals'
import { isNonEvm, type NonEvmChain } from '../../api/src/policychain'
import { API_BASE, isChainId, type AnyChain, type ChainId } from './config'

/** Simulated sender used only when a pasted address has no from filled in. Shown in the form before submit. */
export const EXAMPLE_SENDER = '0x0000000000000000000000000000000000000001'

export interface CheckRequest {
  chainId: ChainId
  from: string
  to: string
  data: string
  value: string
}

export interface Reason {
  code: string
  severity: 'info' | 'warn' | 'danger' | string
  message: string
  /** One plain-English sentence from the API's templates. Absent on older responses. */
  explanation?: string
}

export interface CheckResponse {
  verdict: 'safe' | 'warn' | 'danger' | string
  score: number
  /** False when token coverage, ScamSniffer, or a required GoPlus address check missed. */
  complete?: boolean
  providers?: {
    goplus: string
    honeypot: string
    scamSniffer: string
    registry: string
  }
  reasons: Reason[]
  simulation: {
    mode: string
    success: boolean
    revertReason: string | null
    assetChanges: { asset: string; from: string; to: string; amount: string }[]
    approvals: { token: string; spender: string; amount: string | null; unlimited: boolean }[]
  }
  explanation: string
  /** One plain-English line for the whole result. Absent on older responses. */
  summary?: string
  checkedAt: string
}

export interface ReportResponse {
  address: string
  chainId: ChainId
  configured: boolean
  reportCount: string
  reasons: {
    drainer: string
    honeypot: string
    phishing: string
    mintOrRug: string
    other: string
  }
  message?: string
}

export interface TokenScanResponse {
  chainId: ChainId
  address: string
  score: number
  verdict: 'safe' | 'warn' | 'danger'
  reasons: Reason[]
  signals: Record<string, unknown>
  sources: { goplus: string; rpc: string; registry: string }
  updatedAt: string
  /** One plain-English line for the whole scan. Absent on older responses. */
  summary?: string
}

export interface ScannerFields {
  chainId: ChainId
  from: string
  to: string
  data: string
  value: string
}

const ZERO = '0x0000000000000000000000000000000000000000'

export function applyAddressPaste(fields: ScannerFields, pasted: string): ScannerFields | null {
  const trimmed = pasted.trim()
  if (!isAddress(trimmed) || getAddress(trimmed) === ZERO) return null
  return {
    chainId: fields.chainId,
    from: fields.from.trim() || EXAMPLE_SENDER,
    to: getAddress(trimmed),
    data: fields.data.trim() || '0x',
    value: fields.value.trim() || '0',
  }
}

export function buildCheckRequest(input: ScannerFields): CheckRequest {
  if (!isChainId(input.chainId)) {
    throw new Error('Chain must be BNB Chain, BSC testnet, Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, or peaq.')
  }
  const from = addressField(input.from, 'From')
  const to = addressField(input.to, 'To')
  const data = (input.data.trim() || '0x').toLowerCase()
  if (!/^0x[0-9a-fA-F]*$/.test(data) || data.length % 2 !== 0) throw new Error('Data must be even-length hex.')
  const value = input.value.trim()
  if (!(/^\d+$/.test(value) || /^0x[0-9a-fA-F]+$/.test(value))) throw new Error('Value must be a decimal or hex amount.')
  return { chainId: input.chainId, from, to, data, value }
}

export function reportUrl(address: string, chainId: ChainId): string {
  return `${API_BASE}/report/${addressField(address, 'Address')}?chainId=${chainId}`
}

export function tokenUrl(address: string, chainId: ChainId): string {
  return `${API_BASE}/token/${chainId}/${addressField(address, 'Token address')}`
}

export async function fetchToken(address: string, chainId: ChainId): Promise<TokenScanResponse> {
  const response = await fetch(tokenUrl(address, chainId))
  return parseTokenResponse(await readJson<unknown>(response, 'Token scan failed.'))
}

export function parseTokenResponse(value: unknown): TokenScanResponse {
  const bad = () => new Error('The token scan response was not in the expected shape.')
  if (!value || typeof value !== 'object') throw bad()
  const body = value as Partial<TokenScanResponse>
  if (!isChainId(body.chainId)) throw bad()
  if (typeof body.address !== 'string' || typeof body.score !== 'number') throw bad()
  if (body.verdict !== 'safe' && body.verdict !== 'warn' && body.verdict !== 'danger') throw bad()
  if (!Array.isArray(body.reasons) || !body.signals || typeof body.signals !== 'object' || !body.sources) throw bad()
  const reasons: Reason[] = []
  for (const item of body.reasons) {
    if (!item || typeof item.code !== 'string' || typeof item.message !== 'string') continue
    reasons.push({ code: item.code, severity: typeof item.severity === 'string' ? item.severity : 'info', message: item.message, ...plainField(item.explanation) })
  }
  return {
    chainId: body.chainId,
    address: body.address,
    score: body.score,
    verdict: body.verdict,
    reasons,
    signals: body.signals,
    sources: { goplus: String(body.sources.goplus), rpc: String(body.sources.rpc), registry: String(body.sources.registry) },
    updatedAt: typeof body.updatedAt === 'string' ? body.updatedAt : '',
    ...plainField(body.summary, 'summary'),
  }
}

/** Optional plain-English text: kept only when it is a non-empty string. Older responses have none. */
function plainField<K extends string = 'explanation'>(value: unknown, key: K = 'explanation' as K): Partial<Record<K, string>> {
  return typeof value === 'string' && value.trim() !== '' ? ({ [key]: value } as Partial<Record<K, string>>) : {}
}

export async function postCheck(body: CheckRequest): Promise<CheckResponse> {
  const response = await fetch(`${API_BASE}/check`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return parseCheckResponse(await readJson<unknown>(response, 'Check failed.'))
}

export async function fetchReport(address: string, chainId: ChainId): Promise<ReportResponse> {
  const response = await fetch(reportUrl(address, chainId))
  return parseReportResponse(await readJson<unknown>(response, 'Registry lookup failed.'))
}

export function severityClass(severity: string): string {
  if (severity === 'info' || severity === 'warn' || severity === 'danger') return severity
  return 'neutral'
}

export function parseCheckResponse(value: unknown): CheckResponse {
  if (!value || typeof value !== 'object') throw new Error('The check response was not in the expected shape.')
  const body = value as Partial<CheckResponse>
  const simulation = body.simulation
  if (typeof body.verdict !== 'string' || typeof body.score !== 'number' || typeof body.explanation !== 'string') {
    throw new Error('The check response was not in the expected shape.')
  }
  if (!simulation || typeof simulation !== 'object' || typeof simulation.mode !== 'string') {
    throw new Error('The check response was not in the expected shape.')
  }
  if (!Array.isArray(body.reasons)) throw new Error('The check response was not in the expected shape.')
  const reasons: Reason[] = []
  for (const item of body.reasons) {
    if (!item || typeof item !== 'object') continue
    if (typeof item.code !== 'string' || typeof item.message !== 'string') continue
    reasons.push({
      code: item.code,
      severity: typeof item.severity === 'string' ? item.severity : 'info',
      message: item.message,
      ...plainField(item.explanation),
    })
  }
  return {
    verdict: body.verdict,
    score: body.score,
    ...(typeof body.complete === 'boolean' ? { complete: body.complete } : {}),
    ...(body.providers && typeof body.providers === 'object' ? { providers: body.providers } : {}),
    reasons,
    simulation: {
      mode: simulation.mode,
      success: simulation.success === true,
      revertReason: typeof simulation.revertReason === 'string' ? simulation.revertReason : null,
      assetChanges: Array.isArray(simulation.assetChanges) ? simulation.assetChanges : [],
      approvals: Array.isArray(simulation.approvals) ? simulation.approvals : [],
    },
    explanation: body.explanation,
    ...plainField(body.summary, 'summary'),
    checkedAt: typeof body.checkedAt === 'string' ? body.checkedAt : '',
  }
}

export function parseReportResponse(value: unknown): ReportResponse {
  if (!value || typeof value !== 'object') throw new Error('The registry response was not in the expected shape.')
  const body = value as Partial<ReportResponse>
  if (typeof body.address !== 'string' || (!isChainId(body.chainId))) {
    throw new Error('The registry response was not in the expected shape.')
  }
  if (typeof body.configured !== 'boolean' || typeof body.reportCount !== 'string' || !body.reasons) {
    throw new Error('The registry response was not in the expected shape.')
  }
  const reasons = body.reasons
  for (const key of ['drainer', 'honeypot', 'phishing', 'mintOrRug', 'other'] as const) {
    if (typeof reasons[key] !== 'string') throw new Error('The registry response was not in the expected shape.')
  }
  return {
    address: body.address,
    chainId: body.chainId,
    configured: body.configured,
    reportCount: body.reportCount,
    reasons: {
      drainer: reasons.drainer,
      honeypot: reasons.honeypot,
      phishing: reasons.phishing,
      mintOrRug: reasons.mintOrRug,
      other: reasons.other,
    },
    ...(typeof body.message === 'string' ? { message: body.message } : {}),
  }
}

function addressField(value: string, name: string): string {
  const trimmed = value.trim()
  if (!isAddress(trimmed)) throw new Error(`${name} must be a 20-byte hex address.`)
  const address = getAddress(trimmed).toLowerCase()
  if (address === ZERO) throw new Error(`${name} cannot be the zero address.`)
  return address
}

async function readJson<T>(response: Response, fallback: string): Promise<T> {
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error(fallback)
  }
  if (!response.ok) {
    const message = payload && typeof payload === 'object' && 'error' in payload ? String((payload as { error: unknown }).error) : fallback
    throw new Error(message)
  }
  return payload as T
}

export interface SpendingPolicy {
  maxValuePerTx: string | null
  dailyCap: string | null
  allowlist: string[]
  blocklist: string[]
  denyUnlimitedApprovals: boolean
}

export interface PolicyView {
  agent: string
  /** One of the two is set. */
  chainId?: ChainId
  chain?: NonEvmChain
  policy: SpendingPolicy | null
  hash: string | null
  owner: string | null
  nonce: number
  updatedAt: string | null
}

export interface PolicyRequest {
  action: 'set' | 'delete'
  agent: string
  /** The number of an EVM chain, or `chain` for any other one. */
  chainId?: ChainId
  chain?: NonEvmChain
  owner?: string
  policy?: Partial<SpendingPolicy>
  nonce: number
  expiry: number
}

export async function fetchPolicy(address: string, chain: AnyChain): Promise<PolicyView> {
  const response = await fetch(`${API_BASE}/policy/${chain}/${isNonEvm(chain) ? encodeURIComponent(address) : addressField(address, 'Address')}`)
  return readJson<PolicyView>(response, 'Policy lookup failed.')
}

/** Asks the API for the exact text to sign. Nothing is stored. */
export async function previewPolicy(body: PolicyRequest): Promise<{ message: string; hash: string }> {
  const response = await fetch(`${API_BASE}/policy/message`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return readJson<{ message: string; hash: string }>(response, 'Could not build the message.')
}

/** Sends the owner's signature. The API stores the policy only if the signer is the agent wallet, or the owner once one is set. */
export async function submitPolicy(body: PolicyRequest, signature: unknown): Promise<PolicyView> {
  const response = await fetch(`${API_BASE}/policy`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...body, signature }),
  })
  return readJson<PolicyView>(response, 'Policy was not saved.')
}

export interface RevokeTxView {
  to: string
  data: string
  value: '0x0'
  chainId: number
}

export interface ApprovalRow {
  kind: 'erc20' | 'erc721' | 'erc1155'
  token: string
  tokenSymbol?: string
  tokenName?: string
  spender: string
  spenderName?: string
  /** True only when the API got the name from the Custos allowlist. Anything else is an unverified claim. */
  spenderNameVerified?: boolean
  /** ERC-721 single-token approval. */
  tokenId?: string
  allowance: string | null
  unlimited: boolean
  approvedForAll: boolean
  risk: 'high' | 'medium' | 'low'
  reasons: Reason[]
  revokeTx: RevokeTxView
}

export interface ApprovalsView {
  chainId: ChainId
  owner: string
  approvals: ApprovalRow[]
  summary: { total: number; risky: number }
  sources: { goplus: string; rpc: string; registry: string }
  partial: boolean
  notes?: string[]
  updatedAt: string
  killSwitch: { txs: RevokeTxView[]; count: number }
  allTxs?: { txs: RevokeTxView[]; count: number }
}

/** GET /approvals/:chainId/:owner. Read-only. `fresh` skips the 3 minute server cache, for the refresh after a revoke. */
export async function fetchApprovals(owner: string, chainId: ChainId, fresh = false): Promise<ApprovalsView> {
  const response = await fetch(`${API_BASE}/approvals/${chainId}/${addressField(owner, 'Address')}${fresh ? '?fresh=1' : ''}`)
  return readJson<ApprovalsView>(response, 'Approvals lookup failed.')
}

/** GET /approvals/:chain/:owner for a chain that is not an EVM one. Read-only. */
export async function fetchChainApprovals(owner: string, chain: NonEvmChain, fresh = false): Promise<ChainApprovalsReport> {
  const response = await fetch(`${API_BASE}/approvals/${chain}/${encodeURIComponent(owner)}${fresh ? '?fresh=1' : ''}`)
  return readJson<ChainApprovalsReport>(response, 'Approvals lookup failed.')
}

/** The unsigned transaction for one row, with the values only the network knows. Nothing is signed or sent. */
export async function buildChainRevokes(owner: string, chain: NonEvmChain, items: string[]): Promise<BuiltRevokes> {
  const response = await fetch(`${API_BASE}/approvals/revoke`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ chain, owner, items }),
  })
  return readJson<BuiltRevokes>(response, 'The revoke could not be built.')
}
