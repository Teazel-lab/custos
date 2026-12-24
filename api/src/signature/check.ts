import { addressDataMissing, tokenDataMissing } from '../chains'
import {
  ADDRESS_CAP, applyReputationCap, dedupe, failedTokens, judge, scanTokens, TOKEN_CAP,
  tokenDataUnavailableReason, unsupportedTestnet, worse,
} from '../check'
import { delegationReasons, readDelegates } from '../delegation'
import { findLookalikes, type Role } from '../lookalike'
import { approvalToEoa, eoaDelegated, providerReason } from '../messages'
import { readPolicy } from '../policy'
import { failedRegistry, registrySignal } from '../registry'
import { checkAddresses, checkTokens, failedAddresses } from '../reputation'
import { codeKind, getCode, type CodeKind } from '../rpc'
import { supplyApprovals } from '../supply'
import type { AppEnv, ChainId, Lookalike, Providers, Reason, TokenReportSummary, Verdict } from '../types'
import { analyzeAuthorization } from './authorization'
import { analyzeLegacyTypedData, analyzeMessage } from './message'
import type { SignatureRequest } from './parse'
import { explainAll, permissionText, signatureExplanation, summarizeSignature, unlimitedReason, type ExplainedReason } from './plain'
import { analyzeTypedData } from './typed'
import type { Analysis, SignatureDetails } from './types'

const DEADLINE_MS = 10_000
/** Token scans are capped like the ones in a transaction check. */
const SCAN_CAP = 2

/** The /check response for a signature request. `signature` replaces `simulation`: nothing is executed on chain. */
export interface SignatureCheckResponse {
  chainId: ChainId
  verdict: Verdict
  score: number
  complete: boolean
  providers: Providers
  reasons: ExplainedReason[]
  signature: SignatureDetails
  explanation: string
  summary: string
  checkedAt: string
  policy?: { applied: boolean; hash?: string }
  tokenReports?: TokenReportSummary[]
  /** Present only when the caller sent known addresses and an address in the request looks like one of them. */
  lookalikes?: Lookalike[]
}

export function analyzeSignature(request: SignatureRequest, now: number): Analysis {
  if (request.authorization) return analyzeAuthorization(request, request.authorization, false)
  if (request.typedData) return analyzeTypedData(request, request.typedData, now)
  if (request.legacy || request.message === null) return analyzeLegacyTypedData(request)
  return analyzeMessage(request, request.message, now)
}

/**
 * Checks an off-chain signature request: decodes it, then looks up its tokens, spenders and contracts the way
 * POST /check does for an on-chain approval. The result is not cached and nothing from the request is stored. The
 * provider lookups keep their own caches, which hold public addresses only.
 */
export async function runSignatureCheck(env: AppEnv, request: SignatureRequest, parent?: AbortSignal): Promise<SignatureCheckResponse> {
  const analysis = analyzeSignature(request, Math.floor(Date.now() / 1000))
  const signal = parent ?? AbortSignal.timeout(DEADLINE_MS)
  const [found, { supply, policy }, delegates] = await Promise.all([
    lookups(env, analysis, signal),
    // The policy comes second, so that it sees an amount of the whole supply as unlimited too.
    supplyFindings(env, analysis, signal).then(async (supply) => ({ supply, policy: await policyFindings(env, analysis) })),
    readDelegates(env, analysis.chainId, analysis.authorization ? [analysis.authorization] : [], signal),
  ])
  const lookalike = findLookalikes(request.known, targetsOf(analysis))
  // Supply first: its reason names every unlimited token, and dedupe keeps the first of a code.
  const reasons = explainAll(analysis, dedupe([...supply, ...lookalike.reasons, ...delegationReasons(analysis.chainId, delegates, found.reasons), ...analysis.reasons, ...found.reasons, ...policy.reasons]))
  const { verdict, score, complete } = applyReputationCap(judge(reasons), found.providers, analysis.gap || found.gap)
  const result: SignatureCheckResponse = {
    chainId: request.chainId,
    verdict,
    score,
    complete,
    providers: found.providers,
    reasons,
    signature: analysis.details,
    explanation: signatureExplanation(verdict, complete, reasons),
    summary: summarizeSignature(analysis.action, verdict, complete, reasons),
    checkedAt: new Date().toISOString(),
  }
  if (policy.info) result.policy = policy.info
  if (found.reports.length > 0) result.tokenReports = found.reports
  if (lookalike.lookalikes.length > 0) result.lookalikes = lookalike.lookalikes
  return result
}

/** Every address the request names, except the wallet that signs. */
function targetsOf(analysis: Analysis): Map<string, Role> {
  const role = analysis.details.kind === 'erc3009_transfer' ? 'recipient' : 'spender'
  const targets = new Map<string, Role>(analysis.spenders.map((address) => [address, role]))
  for (const address of analysis.addresses) if (!targets.has(address)) targets.set(address, 'contract')
  if (analysis.owner) targets.delete(analysis.owner)
  return targets
}

interface Lookups {
  reasons: Reason[]
  providers: Providers
  reports: TokenReportSummary[]
  gap: boolean
}

const SKIPPED: Providers = { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' }

async function lookups(env: AppEnv, analysis: Analysis, signal: AbortSignal): Promise<Lookups> {
  const { chainId } = analysis
  const allAddresses = [...new Set(analysis.addresses)]
  if (allAddresses.length === 0 && analysis.tokens.length === 0) return { reasons: [], providers: { ...SKIPPED }, reports: [], gap: false }
  const tokens = analysis.tokens.slice(0, TOKEN_CAP)
  const addresses = allAddresses.slice(0, ADDRESS_CAP)
  // The scan reuses the GoPlus token record that checkTokens caches, so it starts after it.
  const tokenRepP = checkTokens(env, chainId, tokens, signal, tokens[0]).catch(() => failedTokens(tokens))
  const [tokenRep, addressRep, registry, scan, code] = await Promise.all([
    tokenRepP,
    checkAddresses(env, chainId, addresses, signal).catch(() => failedAddresses(addresses)),
    registrySignal(env, chainId, addresses, signal).catch(failedRegistry),
    tokenRepP.then(() => scanTokens(env, chainId, tokens.slice(0, SCAN_CAP), false, signal)).catch(() => ({ reasons: [], reports: [] })),
    analysis.checkCode ? spenderCode(env, chainId, analysis.spenders, signal) : { reasons: [], gap: false },
  ])
  return {
    reasons: [
      ...code.reasons, ...registry.reasons, ...addressRep.reasons, ...tokenRep.reasons, ...scan.reasons,
      ...(chainId === 97 ? [unsupportedTestnet()] : []),
      ...(tokenDataMissing(chainId) || addressDataMissing(chainId) ? [tokenDataUnavailableReason(chainId)] : []),
    ],
    providers: { goplus: worse(tokenRep.goplus, addressRep.goplus), honeypot: tokenRep.honeypot, scamSniffer: addressRep.scamSniffer, registry: registry.state },
    reports: scan.reports,
    gap: code.gap || tokenRep.uncovered.length > 0 || addressRep.goplusFailed.length > 0 ||
      analysis.tokens.length > tokens.length || allAddresses.length > addresses.length,
  }
}

/**
 * A permission for at least the whole supply of a token is unlimited, as in an on-chain approval (supply.ts). Marks it
 * and says so in the summary. A signed payment is not an allowance, so it is left out. A failed read changes nothing.
 */
async function supplyFindings(env: AppEnv, analysis: Analysis, signal: AbortSignal): Promise<Reason[]> {
  const { chainId, details } = analysis
  if (details.kind === 'erc3009_transfer') return []
  const wallet = analysis.owner ?? '0x' + '0'.repeat(40)
  const approvals = details.permissions.map((item) => ({ ...item, owner: wallet }))
  const tx = { chainId, from: wallet, to: wallet, data: '0x', value: 0n }
  const found = await supplyApprovals(env, tx, approvals, signal).catch(() => [] as Reason[])
  if (found.length === 0) return []
  details.permissions.forEach((item, i) => { item.unlimited = approvals[i]!.unlimited })
  analysis.action = permissionText(chainId, details.kind, details.permissions, true)
  return [unlimitedReason(chainId, details.kind, details.permissions)]
}

/** A spender that is a plain wallet is the usual drainer setup, as in an on-chain approval. Unknown code is a gap. */
async function spenderCode(env: AppEnv, chainId: ChainId, spenders: string[], signal: AbortSignal): Promise<{ reasons: Reason[]; gap: boolean }> {
  const reasons: Reason[] = []
  let gap = false
  await Promise.all(spenders.map(async (spender) => {
    const kind: CodeKind = await getCode(env, chainId, spender, signal).then(codeKind, () => 'unknown' as const)
    if (kind === 'delegated') reasons.push(eoaDelegated(spender))
    if (kind === 'eoa' || kind === 'delegated') reasons.push(approvalToEoa(spender))
    if (kind === 'unknown') gap = true
  }))
  if (gap) {
    reasons.push({ ...providerReason('Code lookup'), explanation: 'Custos could not see whether the address getting access is an app contract or a plain wallet.' })
  }
  return { reasons, gap }
}

/**
 * The owner's spending policy, so a signature cannot do what the policy denies to a transaction. Only the address
 * lists and the unlimited approval rule apply: the native value limits have nothing to act on here.
 */
async function policyFindings(env: AppEnv, analysis: Analysis): Promise<{ reasons: Reason[]; info?: { applied: boolean; hash?: string } }> {
  const { details } = analysis
  if (!analysis.owner) return { reasons: [] }
  let stored
  try {
    stored = await readPolicy(env.CACHE, analysis.chainId, analysis.owner)
  } catch {
    return {
      reasons: [{ code: 'POLICY_UNAVAILABLE', severity: 'warn', message: 'The spending policy could not be read, so it was not enforced.' }],
      info: { applied: false },
    }
  }
  const policy = stored?.policy
  if (!stored || !policy || !stored.hash) return { reasons: [] }
  const reasons: Reason[] = []
  const touched = [...new Set([...analysis.addresses, ...analysis.tokens])]
  const names = (list: string[]) => list.join(', ')
  const blocked = touched.filter((address) => policy.blocklist.includes(address))
  if (blocked.length > 0) {
    reasons.push({ code: 'POLICY_BLOCKLISTED', severity: 'danger', message: `On your policy blocklist: ${names(blocked)}.`, explanation: 'This request touches an address on your policy blocklist.' })
  }
  const outside = policy.allowlist.length > 0 ? touched.filter((address) => !policy.allowlist.includes(address)) : []
  if (outside.length > 0) {
    reasons.push({ code: 'POLICY_NOT_ALLOWLISTED', severity: 'danger', message: `Not on your allowlist: ${names(outside)}.` })
  }
  if (policy.allowlist.length > 0 && !details.recognized) {
    reasons.push({
      code: 'POLICY_UNVERIFIED_SIGNATURE', severity: 'danger', message: 'Your policy has an allowlist, but this signature request cannot be decoded, so it cannot be checked against it.',
      explanation: 'Your policy only allows listed addresses, but Custos cannot decode this request to see which addresses it involves.',
    })
  }
  if (policy.denyUnlimitedApprovals && details.permissions.some((item) => item.unlimited)) {
    reasons.push({ code: 'POLICY_UNLIMITED_APPROVAL', severity: 'danger', message: 'Your policy denies unlimited approvals.', explanation: 'Your policy does not allow unlimited approvals, and this signature grants one.' })
  }
  return { reasons, info: { applied: true, hash: stored.hash } }
}

/** One log line per check. Codes only: no message, typed data, token, spender or wallet. */
export function logSignatureCheck(route: 'check-signature' | 'mcp', plan: string, request: SignatureRequest, result: SignatureCheckResponse): void {
  console.log(JSON.stringify({
    route,
    plan,
    chainId: request.chainId,
    method: request.method,
    kind: result.signature.kind,
    verdict: result.verdict,
    score: result.score,
    complete: result.complete,
    reasons: result.reasons.map((reason) => reason.code),
  }))
}
