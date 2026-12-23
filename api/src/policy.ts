import { secp256k1 } from '@noble/curves/secp256k1.js'
import { isAddress, MAX_UINT } from './abi'
import { secretField } from './auth'
import { cachePut } from './cache'
import { decodeCalldata, isKnownCalldata, permitBatchUnreadable } from './calldata'
import { HttpError } from './http'
import { hexToBytes, keccak256 } from './keccak'
import { WALLET_SENTENCE } from './messages'
import { CHAIN_ERROR, isChainId } from './chains'
import type { AppEnv, ChainId, CheckResponse, KvStore, Reason, Tx } from './types'

/** Owner-set spending policy for one agent wallet on one chain. Enforced by POST /check. */

export const POLICY_DOMAIN = 'custosprotocol.com'
export const MAX_LIST = 100
/** A signed request is valid for at most this long after it is made. */
export const MAX_EXPIRY_SECONDS = 3600
export const DAY_SECONDS = 86_400
/** Hour buckets kept per agent and chain: the current hour plus 24 before it, so a spend is never forgotten before it is 24 hours old. */
const BUCKETS = 25
/** The same request is counted once inside this window, then again. Matches the 60 second check cache. */
export const DEDUPE_SECONDS = 60
const MAX_RECENT_IDS = 100
export const SPEND_AUTH_HEADER = 'X-Custos-Agent-Auth'
const ZERO = '0x' + '0'.repeat(40)

export interface Policy {
  maxValuePerTx: string | null
  dailyCap: string | null
  allowlist: string[]
  blocklist: string[]
  denyUnlimitedApprovals: boolean
}

export interface StoredPolicy {
  /** Null once the owner deleted it. The nonce stays so an old signature cannot be replayed. */
  policy: Policy | null
  hash: string | null
  /** Once set, only this address can change or delete the policy. */
  owner?: string | null
  nonce: number
  updatedAt: string
}

export type PolicyAction = 'set' | 'delete'

export interface SignedPolicyRequest {
  action: PolicyAction
  agent: string
  chainId: ChainId
  policy: Policy | null
  owner: string | null
  nonce: number
  expiry: number
  signature: string
}

const POLICY_KEYS = new Set(['maxValuePerTx', 'dailyCap', 'allowlist', 'blocklist', 'denyUnlimitedApprovals'])

export function policyKey(chainId: number, agent: string): string {
  return `policy:${chainId}:${agent}`
}

function spendKey(chainId: number, agent: string): string {
  return `policy-spend:${chainId}:${agent}`
}

export function parseChainId(value: unknown): ChainId {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!isChainId(n)) throw new HttpError(400, CHAIN_ERROR)
  return n
}

export function parseAgent(value: unknown): string {
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, 'agent must be a 20-byte hex address.')
  const address = value.toLowerCase()
  if (address === ZERO) throw new HttpError(400, 'agent is the zero address.')
  return address
}

/** Validates and normalizes. Addresses are lowercased, deduplicated and sorted so the hash is stable. */
export function normalizePolicy(input: unknown): Policy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'policy must be a JSON object.')
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!POLICY_KEYS.has(key)) throw new HttpError(400, `Unknown policy field ${key}.`)
  }
  const deny = record.denyUnlimitedApprovals ?? false
  if (typeof deny !== 'boolean') throw new HttpError(400, 'denyUnlimitedApprovals must be a boolean.')
  return {
    maxValuePerTx: weiField(record.maxValuePerTx, 'maxValuePerTx'),
    dailyCap: weiField(record.dailyCap, 'dailyCap'),
    allowlist: addressList(record.allowlist, 'allowlist'),
    blocklist: addressList(record.blocklist, 'blocklist'),
    denyUnlimitedApprovals: deny,
  }
}

function weiField(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) throw new HttpError(400, `${name} must be a decimal wei string.`)
  const parsed = BigInt(value)
  if (parsed > MAX_UINT) throw new HttpError(400, `${name} is out of range.`)
  return parsed.toString()
}

function addressList(value: unknown, name: string): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HttpError(400, `${name} must be an array of addresses.`)
  if (value.length > MAX_LIST) throw new HttpError(400, `${name} holds at most ${MAX_LIST} addresses.`)
  const out = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || !isAddress(entry)) throw new HttpError(400, `${name} must hold 20-byte hex addresses.`)
    out.add(entry.toLowerCase())
  }
  return [...out].sort()
}

/** Fixed key order, no whitespace. This string is what the policy hash covers. */
export function canonicalPolicy(policy: Policy): string {
  return JSON.stringify({
    allowlist: policy.allowlist,
    blocklist: policy.blocklist,
    dailyCap: policy.dailyCap,
    denyUnlimitedApprovals: policy.denyUnlimitedApprovals,
    maxValuePerTx: policy.maxValuePerTx,
  })
}

export function keccakText(text: string): string {
  return keccak256(new TextEncoder().encode(text))
}

export function policyHash(policy: Policy): string {
  return keccakText(canonicalPolicy(policy))
}

/** The hash a delete message carries: keccak256("delete"), so a delete cannot be mistaken for a set. */
export const DELETE_HASH = keccakText('delete')

export interface MessageFields {
  action: PolicyAction
  agent: string
  chainId: number
  hash: string
  owner?: string | null
  nonce: number
  expiry: number
}

/** The exact text the owner signs with personal_sign. The server rebuilds it, never parses it. */
export function policyMessage(f: MessageFields): string {
  return [
    'Custos spending policy',
    `Domain: ${POLICY_DOMAIN}`,
    `Action: ${f.action}`,
    `Agent: ${f.agent}`,
    `Owner: ${f.owner ?? 'none'}`,
    `Chain: ${f.chainId}`,
    `Policy hash: ${f.hash}`,
    `Nonce: ${f.nonce}`,
    `Expires: ${f.expiry}`,
  ].join('\n')
}

/** EIP-191 personal_sign digest: keccak256("\x19Ethereum Signed Message:\n" + len + message). */
export function personalDigest(message: string): Uint8Array {
  const body = new TextEncoder().encode(message)
  const prefix = new TextEncoder().encode(`\x19Ethereum Signed Message:\n${body.length}`)
  const all = new Uint8Array(prefix.length + body.length)
  all.set(prefix)
  all.set(body, prefix.length)
  return hexToBytes(keccak256(all))
}

/** Address that signed `message`, lowercase, or null when the signature is malformed. */
export function recoverSigner(message: string, signature: string): string | null {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) return null
  const bytes = hexToBytes(signature)
  let v = bytes[64]!
  if (v >= 27) v -= 27
  if (v !== 0 && v !== 1) return null
  try {
    // noble's recovered format is [recovery, r, s].
    const sig = new Uint8Array(65)
    sig[0] = v
    sig.set(bytes.subarray(0, 64), 1)
    const pub = secp256k1.recoverPublicKey(sig, personalDigest(message), { prehash: false })
    const uncompressed = secp256k1.Point.fromBytes(pub).toBytes(false)
    return '0x' + keccak256(uncompressed.subarray(1)).slice(26)
  } catch {
    return null
  }
}

function messageFor(req: Pick<SignedPolicyRequest, 'action' | 'agent' | 'chainId' | 'policy' | 'owner' | 'nonce' | 'expiry'>): string {
  return policyMessage({
    action: req.action,
    agent: req.agent,
    owner: req.owner,
    chainId: req.chainId,
    hash: req.action === 'delete' || !req.policy ? DELETE_HASH : policyHash(req.policy),
    nonce: req.nonce,
    expiry: req.expiry,
  })
}

/** Shared by the message preview and the signed write. Nothing here needs a signature. */
export function parseUnsigned(body: unknown, now: number): Omit<SignedPolicyRequest, 'signature'> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  if (secretField(body)) throw new HttpError(400, `This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
  const record = body as Record<string, unknown>
  const action = record.action ?? 'set'
  if (action !== 'set' && action !== 'delete') throw new HttpError(400, 'action must be set or delete.')
  const nonce = record.nonce
  if (typeof nonce !== 'number' || !Number.isSafeInteger(nonce) || nonce < 1) throw new HttpError(400, 'nonce must be a positive integer.')
  const expiry = record.expiry
  if (typeof expiry !== 'number' || !Number.isSafeInteger(expiry)) throw new HttpError(400, 'expiry must be unix seconds.')
  if (expiry <= now) throw new HttpError(400, 'The signed request has expired.')
  if (expiry > now + MAX_EXPIRY_SECONDS) throw new HttpError(400, 'expiry is more than one hour ahead.')
  return {
    action,
    agent: parseAgent(record.agent),
    owner: record.owner === undefined || record.owner === null ? null : parseAgent(record.owner),
    chainId: parseChainId(record.chainId),
    policy: action === 'set' ? normalizePolicy(record.policy) : null,
    nonce,
    expiry,
  }
}

export function previewPolicyMessage(body: unknown, now = Math.floor(Date.now() / 1000)) {
  const req = parseUnsigned(body, now)
  return {
    message: messageFor(req),
    hash: req.policy ? policyHash(req.policy) : DELETE_HASH,
    policy: req.policy,
  }
}

export async function readPolicy(kv: KvStore, chainId: number, agent: string): Promise<StoredPolicy | null> {
  const raw = await kv.get(policyKey(chainId, agent))
  if (raw === null) return null
  let parsed: StoredPolicy
  try {
    parsed = JSON.parse(raw) as StoredPolicy
  } catch {
    throw new CorruptPolicy()
  }
  if (!parsed || typeof parsed !== 'object' || typeof parsed.nonce !== 'number') throw new CorruptPolicy()
  return parsed
}

class CorruptPolicy extends Error {}

/** Verifies the owner's signature and stores the policy. A KV failure is a 502, never a silent success. */
export async function writePolicy(env: AppEnv, body: unknown, now = Math.floor(Date.now() / 1000)): Promise<StoredPolicy> {
  const unsigned = parseUnsigned(body, now)
  const signature = (body as Record<string, unknown>).signature
  if (typeof signature !== 'string') throw new HttpError(400, 'signature is required.')
  const signer = recoverSigner(messageFor(unsigned), signature)
  if (signer === null) throw new HttpError(400, 'signature is malformed.')
  let current: StoredPolicy | null
  try {
    current = await readPolicy(env.CACHE, unsigned.chainId, unsigned.agent)
  } catch (err) {
    // An unreadable record counts as nonce 0 so a signed write can replace it. A failed read is still a 502.
    if (!(err instanceof CorruptPolicy)) throw new HttpError(502, 'Policy store is unavailable.')
    current = null
  }
  // Once an owner is stored only that address may change anything. While none is stored (no policy, an ownerless
  // policy, or a corrupt record) only the agent itself may write, so nobody can name themselves owner of someone else's wallet.
  const owner = current?.owner ?? null
  if (owner) {
    if (signer !== owner) throw new HttpError(401, 'The signature is not from the policy owner.')
  } else if (signer !== unsigned.agent) {
    throw new HttpError(401, 'Until an owner is set, the policy must be signed by the agent wallet.')
  }
  if (current && unsigned.nonce <= current.nonce) throw new HttpError(409, 'nonce must be greater than the last used nonce.')
  const stored: StoredPolicy = {
    policy: unsigned.policy,
    hash: unsigned.policy ? policyHash(unsigned.policy) : null,
    owner: unsigned.owner ?? owner,
    nonce: unsigned.nonce,
    updatedAt: new Date(now * 1000).toISOString(),
  }
  if (!(await cachePut(env.CACHE, policyKey(unsigned.chainId, unsigned.agent), JSON.stringify(stored)))) {
    throw new HttpError(502, 'Policy store is unavailable.')
  }
  return stored
}

/** Public view of a stored policy. Never throws for a missing one. */
export function publicPolicy(chainId: number, agent: string, stored: StoredPolicy | null) {
  return {
    agent,
    chainId,
    policy: stored?.policy ?? null,
    hash: stored?.hash ?? null,
    owner: stored?.owner ?? null,
    nonce: stored?.nonce ?? 0,
    updatedAt: stored?.updatedAt ?? null,
  }
}

/** Running spend per hour bucket (wei, keyed by hour index) plus the recent request ids that dedupe a repeat check. Fixed size. */
interface Spend {
  buckets: Record<string, string>
  recent: Array<[number, string]>
}

async function readSpend(kv: KvStore, chainId: number, agent: string, now: number): Promise<Spend> {
  const empty: Spend = { buckets: {}, recent: [] }
  const raw = await kv.get(spendKey(chainId, agent))
  if (raw === null) return empty
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return empty
  }
  const record = parsed as Partial<Spend> | null
  if (!record || typeof record !== 'object' || Array.isArray(record)) return empty
  const oldest = Math.floor(now / 3600) - (BUCKETS - 1)
  const buckets: Record<string, string> = {}
  for (const [hour, wei] of Object.entries(record.buckets && typeof record.buckets === 'object' ? record.buckets : {})) {
    if (/^\d+$/.test(hour) && Number(hour) >= oldest && typeof wei === 'string' && /^\d{1,78}$/.test(wei)) buckets[hour] = wei
  }
  const recent = Array.isArray(record.recent)
    ? record.recent.filter((row): row is [number, string] => Array.isArray(row) && typeof row[0] === 'number' && typeof row[1] === 'string' && row[0] > now - DEDUPE_SECONDS)
    : []
  return { buckets, recent }
}

function spentTotal(spend: Spend): bigint {
  return Object.values(spend.buckets).reduce((sum, wei) => sum + BigInt(wei), 0n)
}

/** The message the agent signs to authorize a check. Bound to the full request hash and a short expiry. */
export function spendAuthMessage(requestHashFull: string, expiry: number): string {
  return ['Custos check authorization', `Domain: ${POLICY_DOMAIN}`, `Request: ${requestHashFull}`, `Expires: ${expiry}`].join('\n')
}

/** True when the header is `<expiry>.<signature>` signed by `from` over this exact request, expiring within 60 seconds. */
export function spendAuthorized(header: string | null | undefined, from: string, requestHashFull: string, now: number): boolean {
  if (!header) return false
  const match = /^(\d{1,12})\.(0x[0-9a-fA-F]{130})$/.exec(header.trim())
  if (!match) return false
  const expiry = Number(match[1])
  if (expiry <= now || expiry > now + DEDUPE_SECONDS) return false
  return recoverSigner(spendAuthMessage(requestHashFull, expiry), match[2]!) === from.toLowerCase()
}

const policyReason = (code: string, severity: 'warn' | 'danger', message: string): Reason => ({ code, severity, message })

/**
 * Adds the owner's policy violations to a finished check. The verdict only moves up.
 * A policy that cannot be read adds a warning and never fails the check.
 * Returns the same object when the agent has no policy.
 */
export async function applyPolicy(env: AppEnv, tx: Tx, result: CheckResponse, requestHashFull: string, spendAuth?: string | null): Promise<CheckResponse> {
  const requestId = requestHashFull.slice(0, 16)
  let stored: StoredPolicy | null
  try {
    stored = await readPolicy(env.CACHE, tx.chainId, tx.from)
  } catch {
    return upgrade(result, [policyReason('POLICY_UNAVAILABLE', 'warn', 'The spending policy could not be read, so it was not enforced.')], { applied: false })
  }
  const policy = stored?.policy
  if (!stored || !policy || !stored.hash) return result

  const now = Math.floor(Date.now() / 1000)
  const reasons: Reason[] = []
  const decoded = decodeCalldata(tx)
  const targets = unique([tx.to, ...decoded.spenders, ...result.simulation.approvals.map((a) => a.spender)])
  const tokens = unique([...decoded.tokens, ...result.simulation.approvals.map((a) => a.token)])
  const touched = unique([...targets, ...tokens])

  const blocked = touched.filter((address) => policy.blocklist.includes(address))
  if (blocked.length) reasons.push(policyReason('POLICY_BLOCKLISTED', 'danger', `Blocked by your policy: ${blocked.join(', ')}.`))
  if (policy.allowlist.length) {
    const outside = touched.filter((address) => !policy.allowlist.includes(address))
    if (outside.length) reasons.push(policyReason('POLICY_NOT_ALLOWLISTED', 'danger', `Not on your allowlist: ${outside.join(', ')}.`))
  }
  // A batch of allowances that was not fully read can hide a blocked spender, a blocked token, or an unlimited amount.
  const hidden = permitBatchUnreadable(tx.data)
  if (policy.blocklist.length && hidden) {
    reasons.push(policyReason('POLICY_UNVERIFIED_CALLDATA', 'danger', 'Your policy has a blocklist, but not every allowance in this call data could be read, so its addresses cannot be checked against it.'))
  }
  if (policy.allowlist.length && !isKnownCalldata(tx.data)) {
    reasons.push(policyReason('POLICY_UNVERIFIED_CALLDATA', 'danger', 'Your policy has an allowlist, but this call data cannot be decoded, so its recipients cannot be checked against it.'))
  }
  if (policy.maxValuePerTx !== null && tx.value > BigInt(policy.maxValuePerTx)) {
    reasons.push(policyReason('POLICY_MAX_VALUE', 'danger', `Value ${tx.value} wei is above your per-transaction limit of ${policy.maxValuePerTx} wei.`))
  }
  if (policy.denyUnlimitedApprovals && [...decoded.approvals, ...result.simulation.approvals].some((a) => a.unlimited)) {
    reasons.push(policyReason('POLICY_UNLIMITED_APPROVAL', 'danger', 'Your policy denies unlimited approvals.'))
  } else if (policy.denyUnlimitedApprovals && hidden) {
    reasons.push(policyReason('POLICY_UNLIMITED_APPROVAL', 'danger', 'Your policy denies unlimited approvals, and not every allowance in this call data could be read.'))
  }

  let spend: Spend = { buckets: {}, recent: [] }
  let spendOk = true
  if (policy.dailyCap !== null) {
    try {
      spend = await readSpend(env.CACHE, tx.chainId, tx.from, now)
    } catch {
      spendOk = false
    }
    if (!spendOk) {
      reasons.push(policyReason('POLICY_UNAVAILABLE', 'warn', 'The daily spend total could not be read, so the daily cap was not enforced.'))
    } else {
      // A repeat of the same request inside the dedupe window is the same payment, so it is not added twice.
      const repeat = spend.recent.some((row) => row[1] === requestId)
      const prior = spentTotal(spend) - (repeat ? tx.value : 0n)
      if (prior + tx.value > BigInt(policy.dailyCap)) {
        reasons.push(policyReason('POLICY_DAILY_CAP', 'danger', `This would bring the last 24 hours to ${prior + tx.value} wei, above your daily cap of ${policy.dailyCap} wei.`))
      }
    }
  }

  const final = upgrade(result, reasons, { applied: true, hash: stored.hash })
  let recorded = false
  // Only a check signed by the agent itself adds to the cap, so a third party naming this wallet as `from` cannot use it up.
  if (
    policy.dailyCap !== null && spendOk && final.verdict !== 'danger' && tx.value > 0n &&
    !spend.recent.some((row) => row[1] === requestId) && spendAuthorized(spendAuth, tx.from, requestHashFull, now)
  ) {
    const hour = String(Math.floor(now / 3600))
    spend.buckets[hour] = (BigInt(spend.buckets[hour] ?? '0') + tx.value).toString()
    spend.recent = [...spend.recent, [now, requestId] as [number, string]].slice(-MAX_RECENT_IDS)
    recorded = await cachePut(env.CACHE, spendKey(tx.chainId, tx.from), JSON.stringify(spend), DAY_SECONDS + 3600)
  }
  return policy.dailyCap !== null ? { ...final, policy: { ...final.policy!, spendRecorded: recorded } } : final
}

function upgrade(result: CheckResponse, added: Reason[], info: { applied: boolean; hash?: string }): CheckResponse {
  let verdict = result.verdict
  let score = result.score
  for (const reason of added) {
    if (reason.severity === 'danger') {
      verdict = 'danger'
      score = Math.min(30, Math.max(0, score - 40))
    } else if (verdict === 'safe') {
      verdict = 'warn'
      score = Math.min(85, score)
    }
  }
  const messages = added.map((reason) => reason.message).join(' ')
  return {
    ...result,
    verdict,
    score,
    reasons: [...result.reasons, ...added],
    explanation: messages ? `${result.explanation} ${messages}`.trim() : result.explanation,
    policy: info,
  }
}

function unique(values: string[]): string[] {
  const out = new Set<string>()
  for (const value of values) {
    const address = value.toLowerCase()
    if (isAddress(address) && address !== ZERO) out.add(address)
  }
  return [...out]
}
