import { isAddress, MAX_UINT } from './abi'
import { secretField } from './auth'
import { cachePut } from './cache'
import { verifyChainSignature } from './chainsign'
import { carriesData, decodeCalldata, isDecodedCall, isKnownCalldata, permitBatchUnreadable, unreadPart } from './calldata'
import type { EvmPolicyView } from './check'
import { HttpError } from './http'
import { hexToBytes, keccak256 } from './keccak'
import { searchIn } from './mentions'
import { RIGHTS, WALLET_SENTENCE } from './messages'
import { ARC_USDC, CHAIN_ERROR, isChainId } from './chains'
import { formatUnits } from './plain'
import { isNonEvm, isZeroAddress, NON_EVM, NON_EVM_CHAINS, normalizeChainAddress, type NonEvmChain } from './policychain'
import type { PolicyFacts, PolicyTarget } from './policyfacts'
import { recoverAddress } from './secp'
import { signingRequest } from './signing'
import { arcStated } from './simulate'
import type { AppEnv, ChainId, ChainKey, CheckResponse, KvStore, Reason, Tx, Verdict } from './types'

/**
 * Owner-set spending policy for one agent wallet on one chain. Enforced by POST /check.
 *
 * An EVM chain is named by its number (`chainId`), and Solana, Starknet, Sui, Tron, TON, NEAR and Stellar by their name
 * (`chain`). Both share the format, the storage and the rules. The name is part of the KV key and of the signed text, so
 * records of EVM chains from before are read as they are and nothing needed a migration.
 */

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
  chainId: ChainKey
  policy: Policy | null
  owner: string | null
  nonce: number
  expiry: number
  signature: string
}

const POLICY_KEYS = new Set(['maxValuePerTx', 'dailyCap', 'allowlist', 'blocklist', 'denyUnlimitedApprovals'])

export function policyKey(chainId: ChainKey, agent: string): string {
  return `policy:${chainId}:${agent}`
}

function spendKey(chainId: ChainKey, agent: string): string {
  return `policy-spend:${chainId}:${agent}`
}

export function parseChainId(value: unknown): ChainId {
  const n = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (!isChainId(n)) throw new HttpError(400, CHAIN_ERROR)
  return n
}

/** The chain of a policy, from the path or from `chain` and `chainId` in a body. */
export function parsePolicyChain(value: unknown): ChainKey {
  if (typeof value === 'string' && !/^\d+$/.test(value)) {
    const name = value.toLowerCase()
    if (isNonEvm(name)) return name
    throw new HttpError(400, `chain must be ${NON_EVM_CHAINS.slice(0, -1).join(', ')} or ${NON_EVM_CHAINS.at(-1)}. EVM chains are named by chainId.`)
  }
  return parseChainId(value)
}

export function bodyChain(record: Record<string, unknown>): ChainKey {
  if (record.chain === undefined || record.chain === null) return parsePolicyChain(record.chainId)
  if (record.chainId !== undefined && record.chainId !== null) throw new HttpError(400, 'Send chain or chainId, not both.')
  if (typeof record.chain !== 'string') throw new HttpError(400, 'chain must be a string.')
  return parsePolicyChain(record.chain)
}

/** An agent or owner wallet in its stored form. */
export function parseWallet(chain: ChainKey, value: unknown, name = 'agent'): string {
  if (!isNonEvm(chain)) return parseAgent(value)
  const address = normalizeChainAddress(chain, value)
  if (address === null) throw new HttpError(400, `${name} must be ${NON_EVM[chain].shape}.`)
  if (isZeroAddress(chain, address)) throw new HttpError(400, `${name} is the zero address.`)
  if (chain === 'stellar' && !address.startsWith('G')) throw new HttpError(400, `${name} must be a G... account. Contract accounts (C...) are not supported here.`)
  return address
}

export function parseAgent(value: unknown): string {
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, 'agent must be a 20-byte hex address.')
  const address = value.toLowerCase()
  if (address === ZERO) throw new HttpError(400, 'agent is the zero address.')
  return address
}

/** Validates and normalizes. Addresses are lowercased, deduplicated and sorted so the hash is stable. */
export function normalizePolicy(input: unknown, chain: ChainKey = 56): Policy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new HttpError(400, 'policy must be a JSON object.')
  const record = input as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!POLICY_KEYS.has(key)) throw new HttpError(400, `Unknown policy field ${key}.`)
  }
  const deny = record.denyUnlimitedApprovals ?? false
  if (typeof deny !== 'boolean') throw new HttpError(400, 'denyUnlimitedApprovals must be a boolean.')
  return {
    maxValuePerTx: weiField(record.maxValuePerTx, 'maxValuePerTx', chain),
    dailyCap: weiField(record.dailyCap, 'dailyCap', chain),
    allowlist: addressList(record.allowlist, 'allowlist', chain),
    blocklist: addressList(record.blocklist, 'blocklist', chain),
    denyUnlimitedApprovals: deny,
  }
}

const unitOf = (chain: ChainKey): string => (isNonEvm(chain) ? NON_EVM[chain].unit : 'wei')

function weiField(value: unknown, name: string, chain: ChainKey): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value)) throw new HttpError(400, `${name} must be a decimal ${unitOf(chain)} string.`)
  const parsed = BigInt(value)
  if (parsed > MAX_UINT) throw new HttpError(400, `${name} is out of range.`)
  return parsed.toString()
}

function addressList(value: unknown, name: string, chain: ChainKey): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HttpError(400, `${name} must be an array of addresses.`)
  if (value.length > MAX_LIST) throw new HttpError(400, `${name} holds at most ${MAX_LIST} addresses.`)
  const out = new Set<string>()
  for (const entry of value) {
    if (isNonEvm(chain)) {
      const address = normalizeChainAddress(chain, entry)
      if (address === null) throw new HttpError(400, `Every entry of ${name} must be ${NON_EVM[chain].shape}.`)
      out.add(address)
      continue
    }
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
  /** The number of an EVM chain, or the name of another one. */
  chainId: number | NonEvmChain
  hash: string
  owner?: string | null
  nonce: number
  expiry: number
}

/** The exact text the owner signs: with personal_sign on EVM chains, and see signing.ts for the others. The server rebuilds it, never parses it. */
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
  return recoverAddress(personalDigest(message), signature)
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
  const chain = bodyChain(record)
  return {
    action,
    agent: parseWallet(chain, record.agent),
    owner: record.owner === undefined || record.owner === null ? null : parseWallet(chain, record.owner, 'owner'),
    chainId: chain,
    policy: action === 'set' ? normalizePolicy(record.policy, chain) : null,
    nonce,
    expiry,
  }
}

export function previewPolicyMessage(body: unknown, now = Math.floor(Date.now() / 1000)) {
  const req = parseUnsigned(body, now)
  const message = messageFor(req)
  return {
    message,
    hash: req.policy ? policyHash(req.policy) : DELETE_HASH,
    policy: req.policy,
    // On the other chains a wallet or a command line tool also needs to know in what form the text is signed.
    ...(isNonEvm(req.chainId) ? { signing: signingRequest(req.chainId, req.owner ?? req.agent, message) } : {}),
  }
}

export async function readPolicy(kv: KvStore, chainId: ChainKey, agent: string): Promise<StoredPolicy | null> {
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
  const chain = unsigned.chainId
  if (signature === undefined || signature === null || (!isNonEvm(chain) && typeof signature !== 'string')) throw new HttpError(400, 'signature is required.')
  // An EVM signature names its signer. On the other chains the signature is checked against the wallet that has to sign.
  const signer = isNonEvm(chain) ? null : recoverSigner(messageFor(unsigned), signature as string)
  if (!isNonEvm(chain) && signer === null) throw new HttpError(400, 'signature is malformed.')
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
  if (isNonEvm(chain)) {
    // Before the signature, because checking that can cost calls to a node.
    if (current && unsigned.nonce <= current.nonce) throw new HttpError(409, 'nonce must be greater than the last used nonce.')
    if (!(await verifyChainSignature(env, chain, owner ?? unsigned.agent, messageFor(unsigned), signature, now))) {
      throw new HttpError(401, owner ? 'The signature is not from the policy owner.' : 'Until an owner is set, the policy must be signed by the agent wallet.')
    }
  } else if (owner) {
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
export function publicPolicy(chainId: ChainKey, agent: string, stored: StoredPolicy | null) {
  const native = isNonEvm(chainId) ? NON_EVM[chainId] : null
  return {
    agent,
    ...(native ? { chain: chainId, native: { symbol: native.symbol, unit: native.unit, decimals: native.decimals } } : { chainId }),
    policy: stored?.policy ?? null,
    hash: stored?.hash ?? null,
    owner: stored?.owner ?? null,
    nonce: stored?.nonce ?? 0,
    updatedAt: stored?.updatedAt ?? null,
  }
}

/** When a request was counted, its id and how much was counted for it. Rows from before the amount was kept have none. */
type Counted = [at: number, id: string, amount?: string]
/** Running spend per hour bucket (wei, keyed by hour index) plus the recent request ids that dedupe a repeat check. Fixed size. */
interface Spend {
  buckets: Record<string, string>
  recent: Counted[]
}

async function readSpend(kv: KvStore, chainId: ChainKey, agent: string, now: number): Promise<Spend> {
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
    ? record.recent.filter((row): row is Counted => Array.isArray(row) && typeof row[0] === 'number' && typeof row[1] === 'string' && row[0] > now - DEDUPE_SECONDS)
    : []
  return { buckets, recent }
}

/** What was already counted for a request. Nothing when the row does not say, so then the request counts once more. */
function countedFor(spend: Spend, requestId: string): bigint {
  const amount = spend.recent.find((row) => row[1] === requestId)?.[2]
  return typeof amount === 'string' && /^\d{1,78}$/.test(amount) ? BigInt(amount) : 0n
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

/** The same for the other chains. It names the chain as well, because one key can be used on more than one of them. */
export function chainSpendAuthMessage(chain: NonEvmChain, requestHashFull: string, expiry: number): string {
  return ['Custos check authorization', `Domain: ${POLICY_DOMAIN}`, `Chain: ${chain}`, `Request: ${requestHashFull}`, `Expires: ${expiry}`].join('\n')
}

/** `<expiry>.<signature>`. A signature that is an object or a list on this chain is the base64url of its JSON. */
async function chainSpendAuthorized(env: AppEnv, chain: NonEvmChain, header: string | null | undefined, agent: string, requestHashFull: string, now: number): Promise<boolean> {
  const match = /^(\d{1,12})\.([A-Za-z0-9+/=_-]{1,16000})$/.exec(header?.trim() ?? '')
  if (!match) return false
  const expiry = Number(match[1])
  if (expiry <= now || expiry > now + DEDUPE_SECONDS) return false
  let proof: unknown = match[2]!
  if (chain === 'near' || chain === 'ton' || chain === 'starknet') {
    try {
      proof = JSON.parse(atob(match[2]!.replaceAll('-', '+').replaceAll('_', '/')))
    } catch {
      return false
    }
  }
  try {
    return await verifyChainSignature(env, chain, agent, chainSpendAuthMessage(chain, requestHashFull, expiry), proof, now)
  } catch {
    // Malformed, or no node could confirm the key. Either way the spend is not recorded, and the answer says so.
    return false
  }
}

const policyReason = (code: string, severity: 'warn' | 'danger', message: string): Reason => ({ code, severity, message })

/** Data for the own address. A wallet with code runs it, as a smart account does with a batch of calls. */
const isOwnCall = (tx: Tx): boolean => tx.to.toLowerCase() === tx.from.toLowerCase() && tx.data.replace(/^0x/i, '').length > 0

/**
 * A call that is not decoded can do anything, and only a simulation that ran to the end shows what. The called contract can fail in
 * one on purpose. Data for the own address runs whatever code the wallet has or gets, so when the wallet had none, or an
 * authorization in the request gives it other code, the simulation did not show it either. A decoded call with bytes for another
 * contract is no better: whoever that contract pays can stand in them.
 */
function isUnseenCall(tx: Tx, { simulation, reasons }: CheckResponse, stated: number): boolean {
  const isSelf = isOwnCall(tx)
  if (isDecodedCall(tx) && !carriesData(tx.data) && !isSelf) return false
  if (simulation.mode === 'call' || !simulation.success || (tx.authorizations?.length ?? 0) > 0) return true
  const showsNothing = simulation.approvals.length <= stated && simulation.assetChanges.every((change) => change.from === change.to)
  return isSelf && showsNothing && reasons.some((reason) => reason.code === 'unknown_calldata')
}

/**
 * Adds the owner's policy violations to a finished check. The verdict only moves up.
 * A policy that cannot be read adds a warning and never fails the check.
 * Returns the same object when the agent has no policy. Without `view` nobody added up what a simulation shows leaving the wallet.
 */
export async function applyPolicy(env: AppEnv, tx: Tx, result: CheckResponse, requestHashFull: string, spendAuth?: string | null, view?: EvmPolicyView): Promise<CheckResponse> {
  const loaded = await loadPolicy(env, tx.chainId, tx.from, result)
  if ('answer' in loaded) return loaded.answer
  const { policy, hash } = loaded

  const now = Math.floor(Date.now() / 1000)
  const reasons: Reason[] = []
  const decoded = decodeCalldata(tx)
  const targets = unique([tx.to, ...decoded.spenders, ...decoded.proxies, ...result.simulation.approvals.map((a) => a.spender)])
  const tokens = unique([...decoded.tokens, ...result.simulation.approvals.map((a) => a.token)])
  const touched = unique([...targets, ...tokens])

  // Whoever the simulation shows with something of the wallet, or with a right it had, and whoever gets something from anybody
  // else in it, because an app can pass on what it takes. An allowlist refuses a call that is not decoded anyway, and for one
  // that is, a fee that a token takes on its own must not count as another recipient.
  const isInRest = searchIn([unreadPart(tx)])
  const seen = unique([
    ...result.simulation.assetChanges.flatMap((change) => (change.from.toLowerCase() === tx.from.toLowerCase() ? [change.to, change.asset] : [change.to])),
    ...result.reasons.filter((reason) => RIGHTS.has(reason.code)).flatMap((reason) => reason.message.match(/0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g) ?? []),
    // Nothing says what an address in the data of an unknown call is for, or in the bytes that a known one passes on, but it is there.
    ...policy.blocklist.filter((address) => isInRest(address)),
  ]).filter((address) => address !== tx.from.toLowerCase())
  const blocked = unique([...touched, ...seen]).filter((address) => policy.blocklist.includes(address))
  if (blocked.length) reasons.push(policyReason('POLICY_BLOCKLISTED', 'danger', `Blocked by your policy: ${blocked.join(', ')}.`))
  if (policy.allowlist.length) {
    const outside = touched.filter((address) => !policy.allowlist.includes(address))
    if (outside.length) reasons.push(policyReason('POLICY_NOT_ALLOWLISTED', 'danger', `Not on your allowlist: ${outside.join(', ')}.`))
  }
  // A batch of allowances that was not fully read can hide a blocked spender, a blocked token, or an unlimited amount.
  const unseen = isUnseenCall(tx, result, decoded.approvals.length)
  const hidden = permitBatchUnreadable(tx.data) || unseen
  if (policy.blocklist.length && hidden) {
    reasons.push(policyReason('POLICY_UNVERIFIED_CALLDATA', 'danger', 'Your policy has a blocklist, but not everything this call does could be read, so its addresses cannot be checked against it.'))
  }
  if (policy.allowlist.length && (!isKnownCalldata(tx.data) || carriesData(tx.data))) {
    reasons.push(policyReason('POLICY_UNVERIFIED_CALLDATA', 'danger', 'Your policy has an allowlist, but this call data cannot be decoded, so its recipients cannot be checked against it.'))
  }
  // An ordinary wallet sends the value of the transaction and no more. A smart account also sends what its batch says, which only a
  // simulation shows. The value is part of that, so the larger of the two counts and not the sum.
  // On Arc the coin is USDC, and a transfer on its ERC-20 address sends the same coin.
  const [sent, stated] = [BigInt(view?.sent ?? '0'), tx.value + arcStated(tx)]
  const value = sent > stated ? sent : stated
  if (policy.maxValuePerTx !== null && value > BigInt(policy.maxValuePerTx)) {
    reasons.push(policyReason('POLICY_MAX_VALUE', 'danger', value === tx.value
      ? `Value ${value} wei is above your per-transaction limit of ${policy.maxValuePerTx} wei.`
      : value === stated ? `This sends ${value} wei of the native coin through its token address, which is above your per-transaction limit of ${policy.maxValuePerTx} wei.`
      : `The simulation shows ${value} wei leaving the wallet, which is above your per-transaction limit of ${policy.maxValuePerTx} wei.`))
  }
  const hasLimit = policy.maxValuePerTx !== null || policy.dailyCap !== null
  if (hasLimit && tx.chainId === 5042 && tx.to.toLowerCase() === ARC_USDC && !isDecodedCall(tx) && unseen) {
    reasons.push(policyReason('POLICY_UNVERIFIED_VALUE', 'danger', 'Your policy limits spending, but this calls the USDC contract, which moves the native coin of Arc, and nothing shows how much it sends.'))
  }
  if (hasLimit && isOwnCall(tx) && (unseen || view === undefined)) {
    reasons.push(policyReason('POLICY_UNVERIFIED_VALUE', 'danger', 'Your policy limits spending, but this runs calls from your own address and no simulation shows how much they send.'))
  }
  if (policy.denyUnlimitedApprovals && [...decoded.approvals, ...result.simulation.approvals].some((a) => a.unlimited)) {
    reasons.push(policyReason('POLICY_UNLIMITED_APPROVAL', 'danger', 'Your policy denies unlimited approvals.'))
  } else if (policy.denyUnlimitedApprovals && hidden) {
    reasons.push(policyReason('POLICY_UNLIMITED_APPROVAL', 'danger', 'Your policy denies unlimited approvals, and not everything this call does could be read.'))
  }
  return enforceCap(env, { chain: tx.chainId, agent: tx.from, value, policy, hash, requestHashFull, now }, result, reasons, async () => spendAuthorized(spendAuth, tx.from, requestHashFull, now))
}

/** The policy of a wallet, or the answer when there is none to enforce. */
async function loadPolicy(env: AppEnv, chain: ChainKey, agent: string, result: CheckResponse): Promise<{ policy: Policy; hash: string } | { answer: CheckResponse }> {
  let stored: StoredPolicy | null
  try {
    stored = await readPolicy(env.CACHE, chain, agent)
  } catch {
    return { answer: upgrade(result, [policyReason('POLICY_UNAVAILABLE', 'warn', 'The spending policy could not be read, so it was not enforced.')], { applied: false }) }
  }
  return stored?.policy && stored.hash ? { policy: stored.policy, hash: stored.hash } : { answer: result }
}

interface Spending {
  chain: ChainKey
  agent: string
  value: bigint
  policy: Policy
  hash: string
  requestHashFull: string
  now: number
}

/** The daily cap, which every chain shares: compares, then records the spend when the agent itself signed the check. */
async function enforceCap(env: AppEnv, { chain, agent, value, policy, hash, requestHashFull, now }: Spending, result: CheckResponse, reasons: Reason[], isAuthorized: () => Promise<boolean>): Promise<CheckResponse> {
  const requestId = requestHashFull.slice(0, 16)
  const unit = unitOf(chain)
  let spend: Spend = { buckets: {}, recent: [] }
  let spendOk = true
  // A repeat of the same request inside the dedupe window is the same payment, so it is not added twice. What was counted for it is
  // taken off, and not what it comes to now: a simulation can show another amount the second time.
  let counted = 0n
  if (policy.dailyCap !== null) {
    try {
      spend = await readSpend(env.CACHE, chain, agent, now)
      counted = countedFor(spend, requestId)
    } catch {
      spendOk = false
    }
    if (!spendOk) {
      reasons.push(policyReason('POLICY_UNAVAILABLE', 'warn', 'The daily spend total could not be read, so the daily cap was not enforced.'))
    } else {
      const prior = spentTotal(spend) - counted
      if (prior + value > BigInt(policy.dailyCap)) {
        reasons.push(policyReason('POLICY_DAILY_CAP', 'danger', `This would bring the last 24 hours to ${prior + value} ${unit}, above your daily cap of ${policy.dailyCap} ${unit}.`))
      }
    }
  }

  const final = upgrade(result, reasons, { applied: true, hash })
  let recorded = false
  // Only a check signed by the agent itself adds to the cap, so a third party naming this wallet as the sender cannot use it up.
  // A repeat that comes to more than was counted adds the difference, and one that comes to less changes nothing.
  if (policy.dailyCap !== null && spendOk && final.verdict !== 'danger' && value > counted && (await isAuthorized())) {
    const hour = String(Math.floor(now / 3600))
    spend.buckets[hour] = (BigInt(spend.buckets[hour] ?? '0') + value - counted).toString()
    const earlier = spend.recent.find((row) => row[1] === requestId)
    spend.recent = [...spend.recent.filter((row) => row !== earlier), [earlier?.[0] ?? now, requestId, value.toString()] satisfies Counted].slice(-MAX_RECENT_IDS)
    recorded = await cachePut(env.CACHE, spendKey(chain, agent), JSON.stringify(spend), DAY_SECONDS + 3600)
  }
  return policy.dailyCap !== null ? { ...final, policy: { ...final.policy!, spendRecorded: recorded } } : final
}

const NAMED = 5
const named = (targets: PolicyTarget[]): string => `${targets.slice(0, NAMED).map((item) => item.label.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').slice(0, 200)).join(', ')}${targets.length > NAMED ? ` and ${targets.length - NAMED} more` : ''}`

/**
 * The same rules on Solana, Starknet, Sui, Tron, TON, NEAR and Stellar. `facts` comes from policyfacts.ts, and
 * `requestText` is the transaction as the caller sent it. Whatever could not be read counts against the transaction, as
 * call data that cannot be decoded does on EVM chains. `isClaimed`: only the request says who `agent` is, and not the caller, so
 * another wallet may be the one that signs.
 */
export async function applyChainPolicy<T extends CheckResponse>(env: AppEnv, chain: NonEvmChain, agent: string | null, read: () => PolicyFacts, result: T, requestText: string, spendAuth?: string | null, isClaimed = false): Promise<T> {
  if (agent === null) {
    if (movesNothing(safely(read))) return result
    const field = chain === 'near' ? 'signerId' : chain === 'ton' ? 'wallet' : 'signer'
    return withPolicyText(result, upgrade(result, [policyReason('POLICY_WALLET_UNKNOWN', 'warn', `The request does not say which wallet signs this, so no policy could be looked up and none was enforced. Send ${field} with the check.`)], { applied: false }))
  }
  const loaded = await loadPolicy(env, chain, agent, result)
  const facts = safely(read)
  // The policy of the named wallet holds as always. Whoever built the request chose that name, so the policy of the wallet that really
  // signs may be another one, and nobody looked it up.
  const doubt = isClaimed && !movesNothing(facts)
    ? [policyReason('POLICY_WALLET_UNKNOWN', 'warn', chain === 'stellar'
      ? `The caller did not say which account signs this, so Custos looked up the policy of ${agent}, the source of the transaction. The policy of the wallet that really signs may not have been looked up. Send signer with the check.`
      : `Only the request itself says that ${agent} signs this, and a wallet can ignore that. So the policy of the wallet that really signs may not have been looked up. Send signerId with the check.`)]
    : []
  if ('answer' in loaded) return withPolicyText(result, doubt.length > 0 ? upgrade(loaded.answer, doubt, loaded.answer.policy ?? { applied: false }) : loaded.answer)
  const { policy, hash } = loaded
  const { value } = facts
  const { unit, symbol, decimals, name } = NON_EVM[chain]
  const amount = (raw: bigint | string) => `${raw} ${unit} (${formatUnits(BigInt(raw), decimals)} ${symbol})`

  const now = Math.floor(Date.now() / 1000)
  const reasons: Reason[] = [...doubt]
  const add = (code: string, message: string) => reasons.push(policyReason(code, 'danger', message))
  const listed = (target: PolicyTarget, list: string[]) => target.ids.some((id) => list.includes(id))
  const blocked = facts.targets.filter((target) => listed(target, policy.blocklist))
  for (const address of policy.blocklist) {
    if (address !== agent && !blocked.some((target) => target.ids.includes(address)) && facts.mentions(address)) blocked.push({ label: address, ids: [address] })
  }
  if (blocked.length) add('POLICY_BLOCKLISTED', `On your policy blocklist: ${named(blocked)}.`)
  if (policy.allowlist.length) {
    const outside = facts.targets.filter((target) => !target.isBuiltin && !listed(target, policy.allowlist))
    if (outside.length) add('POLICY_NOT_ALLOWLISTED', `Not on your allowlist: ${named(outside)}.`)
    if (facts.opaque || facts.unread || facts.unseen) add('POLICY_UNVERIFIED_CALLDATA', `Your policy has an allowlist, but Custos cannot decode everything in this ${name} transaction, so its recipients cannot be checked against it.`)
  }
  if (policy.blocklist.length && (facts.unread || facts.unseen)) add('POLICY_UNVERIFIED_CALLDATA', `Your policy has a blocklist, but not every address in this ${name} transaction could be read, so it cannot be checked against it.`)
  if (policy.maxValuePerTx !== null || policy.dailyCap !== null) {
    if (value === null) add('POLICY_UNVERIFIED_VALUE', `Your policy limits spending, but Custos could not read how much ${symbol} this transaction moves.`)
    else if (value === 'all') add(policy.maxValuePerTx !== null ? 'POLICY_MAX_VALUE' : 'POLICY_DAILY_CAP', `This sends the whole ${symbol} balance of the wallet, which no spending limit covers.`)
    else if (policy.maxValuePerTx !== null && value > BigInt(policy.maxValuePerTx)) add('POLICY_MAX_VALUE', `Value ${amount(value)} is above your per-transaction limit of ${amount(policy.maxValuePerTx)}.`)
  }
  if (policy.denyUnlimitedApprovals && facts.unlimited) add('POLICY_UNLIMITED_APPROVAL', 'Your policy denies unlimited approvals.')
  else if (policy.denyUnlimitedApprovals && facts.unread) add('POLICY_UNLIMITED_APPROVAL', 'Your policy denies unlimited approvals, and not every permission in this transaction could be read.')

  const requestHashFull = await chainRequestHash(chain, agent, requestText)
  const spent = typeof value === 'bigint' ? value : 0n
  const enforced = await enforceCap(env, { chain, agent, value: spent, policy, hash, requestHashFull, now }, result, reasons, () => chainSpendAuthorized(env, chain, spendAuth, agent, requestHashFull, now))
  return withPolicyText(result, { ...enforced, policy: { ...enforced.policy!, ...(policy.dailyCap !== null ? { requestHash: requestHashFull } : {}) } })
}

/** A text to log in, for example. No policy could say anything about it. */
const movesNothing = ({ value, targets, unlimited, opaque, unread }: PolicyFacts): boolean => value === 0n && targets.length === 0 && !unlimited && !opaque && !unread

/** A transaction the check could read and the policy reader could not is one nobody can vouch for. It never skips the policy. */
function safely(read: () => PolicyFacts): PolicyFacts {
  try {
    return read()
  } catch {
    return { value: null, targets: [], unlimited: false, opaque: true, unread: true, mentions: () => false }
  }
}

/** What an agent signs to have a check counted: the chain, the wallet, and the transaction exactly as it was sent. */
export async function chainRequestHash(chain: NonEvmChain, agent: string, requestText: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${chain}|${agent}|${requestText}`))
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('')
}

/** The part of a check body that chainRequestHash() covers: `transaction` (or `calls` on Starknet), as text or as compact JSON. */
export function requestTextOf(body: unknown): string {
  const { transaction, calls } = (body ?? {}) as Record<string, unknown>
  const content = transaction ?? calls
  return typeof content === 'string' ? content : JSON.stringify(content ?? null)
}

/** Reasons on these chains always carry an explanation, and the summary has to match a verdict that a policy raised. */
function withPolicyText<T extends CheckResponse>(before: T, after: CheckResponse): T {
  const added = after.reasons.slice(before.reasons.length)
  if (added.length === 0) return { ...before, ...after }
  const reasons = [...before.reasons, ...added.map((reason) => ({ ...reason, explanation: reason.message }))]
  const lead = LEAD[after.verdict]
  const summary = `${before.verdict === after.verdict ? before.summary ?? '' : (before.summary ?? '').replace(/ (?:No risk signals were found\.|Check it carefully before signing\.)/, lead)} Your spending policy: ${added.map((reason) => reason.message).join(' ')}`.trim()
  return { ...before, ...after, reasons, summary }
}
const LEAD: Record<Verdict, string> = { danger: ' Danger: do not sign this.', warn: ' Check it carefully before signing.', safe: '' }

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
