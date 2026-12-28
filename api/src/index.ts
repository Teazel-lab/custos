import { listApprovals } from './approvals'
import { buildChainRevokes, listChainApprovals } from './chainapprovals'
import { reputationRoute } from './agentrep'
import { trackAudit, walletChecks } from './audit'
import { authorize, secretField } from './auth'
import { authRoute, authCleanupScheduled } from './billing/authroutes'
import { billingEnabled } from './billing/config'
import { allowCheck } from './billing/limits'
import { meteredResponse } from './billing/meter'
import { remindersScheduled } from './billing/reminders'
import { billingErrors, billingRoute } from './billing/routes'
import { trackClient } from './clients'
import { cachedCheck, logCheck, parseTx, requestHash } from './check'
import { withCors } from './cors'
import { bulkGoPlus } from './goplus'
import { HttpError, json, readLimitedBody } from './http'
import { logCheckPayload, parseLogCheck } from './logcheck'
import { WALLET_SENTENCE } from './messages'
import { applyChainPolicy, applyPolicy, bodyChain, SPEND_AUTH_HEADER, parsePolicyChain, parseWallet, previewPolicyMessage, publicPolicy, readPolicy, requestTextOf, writePolicy } from './policy'
import { isNonEvm, NON_EVM_CHAINS, type NonEvmChain } from './policychain'
import { nearFacts, solanaFacts, starknetFacts, stellarFacts, suiFacts, tonFacts, tronFacts, type PolicyFacts } from './policyfacts'
import { withPlainEnglish, withTokenPlainEnglish } from './plain'
import { allowRequest } from './ratelimit'
import { handleMcp } from './mcp'
import { reportFor } from './registry'
import { allRevokes, buildRevokeTx, killSwitch, parseRevokeItems } from './revoke'
import { refreshStatsScheduled, statsBody } from './stats'
import { statusAddress, statusFor } from './status'
import { scanToken } from './token'
import { trackCheck, trackSignatureCheck, trackSolanaCheck, trackStarknetCheck, trackSuiCheck, trackTronCheck, trackTonCheck, trackNearCheck, trackStellarCheck, type Background } from './telemetry'
import { logSignatureCheck, runSignatureCheck } from './signature/check'
import { parseSignatureRequest } from './signature/parse'
import { cachedSolanaCheck, isSolanaBody, logSolanaCheck, parseSolanaTx } from './solana/check'
import { CHAIN_ERROR, CHAIN_LIST, chainFromString, isChainId } from './chains'
import type { AppEnv, ChainId, CheckResponse } from './types'
import { cachedStarknetCheck, logStarknetCheck } from './starknet/check'
import { isStarknetBody, parseStarknetTx } from './starknet/parse'
import { rejectStarknetBody, starknetPath, STARKNET_UNSUPPORTED } from './starknet/unsupported'
import { cachedSuiCheck, logSuiCheck } from './sui/check'
import { isSuiBody, parseSuiTx } from './sui/parse'
import { rejectSuiBody, suiPath, SUI_UNSUPPORTED } from './sui/unsupported'
import { cachedTronCheck, logTronCheck } from './tron/check'
import { isTronBody, parseTronTx } from './tron/parse'
import { rejectTronBody, tronPath, TRON_UNSUPPORTED } from './tron/unsupported'
import { cachedTonCheck, logTonCheck } from './ton/check'
import { isTonBody, parseTonTx } from './ton/parse'
import { rejectTonBody, tonPath, TON_UNSUPPORTED } from './ton/unsupported'
import { cachedNearCheck, logNearCheck } from './near/check'
import { isNearBody, parseNearTx } from './near/parse'
import { nearPath, NEAR_UNSUPPORTED, rejectNearBody } from './near/unsupported'
import { cachedStellarCheck, logStellarCheck } from './stellar/check'
import { isStellarBody, parseStellarTx } from './stellar/parse'
import { rejectStellarBody, stellarPath, STELLAR_UNSUPPORTED } from './stellar/unsupported'
import { leaderboard, LEADERBOARD_MAX, trackVerdict, walletVerdicts } from './verdicts'

export async function handle(request: Request, env: AppEnv, ctx?: Background): Promise<Response> {
  const allowDev = env.ALLOW_DEV_ORIGINS === '1'
  const mcp = new URL(request.url).pathname === '/mcp'
  try {
    return withCors(request, await route(request, env, ctx), allowDev, mcp)
  } catch (err) {
    if (err instanceof HttpError) return withCors(request, json({ error: err.message }, err.status), allowDev, mcp)
    console.error(JSON.stringify({ error: 'unhandled' }))
    return withCors(request, json({ error: 'Check failed.' }, 500), allowDev, mcp)
  }
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handle(request, env, ctx)
  },
  scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): void {
    ctx.waitUntil(refreshStatsScheduled(env))
    if (billingEnabled(env)) {
      ctx.waitUntil(remindersScheduled(env, controller.scheduledTime))
      ctx.waitUntil(authCleanupScheduled(env, controller.scheduledTime))
    }
  },
} satisfies ExportedHandler<Env>

async function route(request: Request, env: AppEnv, ctx?: Background): Promise<Response> {
  const url = new URL(request.url)
  if (request.method === 'OPTIONS') return new Response(null, { status: 204 })
  if (request.method === 'GET' && url.pathname === '/health') return json({ ok: true })
  // Starknet has POST /check (and custos_check) only. Every chain-keyed EVM route refuses it by name.
  if (starknetPath(url)) return json({ error: STARKNET_UNSUPPORTED }, 400)
  // So do Sui and Tron.
  if (suiPath(url)) return json({ error: SUI_UNSUPPORTED }, 400)
  if (tronPath(url)) return json({ error: TRON_UNSUPPORTED }, 400)
  // And TON, NEAR and Stellar.
  if (tonPath(url)) return json({ error: TON_UNSUPPORTED }, 400)
  if (nearPath(url)) return json({ error: NEAR_UNSUPPORTED }, 400)
  if (stellarPath(url)) return json({ error: STELLAR_UNSUPPORTED }, 400)
  if (url.pathname.startsWith('/report/')) return report(request, env, url)
  if (url.pathname.startsWith('/status/')) return status(request, env, url)
  if (url.pathname.startsWith('/token/')) return tokenScan(request, env, url)
  if (url.pathname.startsWith('/approvals/')) return approvals(request, env, url)
  if (url.pathname.startsWith('/reputation/')) return reputationRoute(request, env, url)
  if (request.method === 'GET' && url.pathname === '/stats') return stats(request, env, ctx)
  const wallet = /^\/v1\/wallets\/([^/]*)\/verdicts$/.exec(url.pathname)
  if (request.method === 'GET' && wallet) return verdicts(request, env, wallet[1] ?? '')
  const trail = /^\/v1\/wallets\/([^/]*)\/checks$/.exec(url.pathname)
  if (request.method === 'GET' && trail) return checks(request, env, trail[1] ?? '')
  if (request.method === 'GET' && url.pathname === '/v1/leaderboard') return board(request, env, url)
  if (request.method === 'POST' && url.pathname === '/check') return check(request, env, ctx)
  if (request.method === 'POST' && url.pathname === '/check-signature') return signatureCheck(request, env, ctx)
  if (request.method === 'POST' && url.pathname === '/log-check') return logCheckRoute(request, env)
  if (url.pathname === '/policy' && ['PUT', 'POST', 'DELETE'].includes(request.method)) return policyWrite(request, env)
  if (request.method === 'POST' && url.pathname === '/policy/message') return policyMessageRoute(request, env)
  const policy = /^\/policy\/([^/]*)\/([^/]*)$/.exec(url.pathname)
  if (request.method === 'GET' && policy) return policyRead(request, env, policy[1] ?? '', policy[2] ?? '')
  if (url.pathname === '/mcp') return handleMcp(request, env, ctx)
  return (await billingRoute(request, env, url, ctx)) ?? (await authRoute(request, env, url)) ?? json({ error: 'Not found.' }, 404)
}

async function stats(request: Request, env: AppEnv, ctx?: Background): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  return new Response(await statsBody(env, ctx), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'public, max-age=30' },
  })
}

/**
 * Builds the unsigned logCheck() transaction. Read-only, so it uses the read limit. It writes no KV
 * (no counters, no cache, no client tracking), because the Workers Free plan allows 1000 KV writes a day.
 */
async function logCheckRoute(request: Request, env: AppEnv): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const response = json(await logCheckPayload(env, parseLogCheck(await readJsonBody(request))))
  response.headers.set('cache-control', 'no-store')
  return response
}

/** `anyChain` is for the routes that also cover the chains next to the EVM ones: policies and revoke. */
async function readJsonBody(request: Request, anyChain = false): Promise<unknown> {
  const contentType = request.headers.get('Content-Type')
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json.')
  }
  let body: unknown
  try {
    const text = await readLimitedBody(request)
    body = text ? JSON.parse(text) : null
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'Body must be JSON.')
  }
  if (anyChain) return body
  // Signature checks and log-check are EVM-only.
  rejectStarknetBody(body)
  rejectSuiBody(body)
  rejectTronBody(body)
  rejectTonBody(body)
  rejectNearBody(body)
  rejectStellarBody(body)
  return body
}

/** Writes use the check limit. The owner's signature, not the caller, is the credential. */
async function policyWrite(request: Request, env: AppEnv): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  let body = await readJsonBody(request, true)
  if (request.method === 'DELETE' && body && typeof body === 'object' && !Array.isArray(body)) {
    body = { ...(body as Record<string, unknown>), action: 'delete' }
  }
  const stored = await writePolicy(env, body)
  const record = body as Record<string, unknown>
  const chain = bodyChain(record)
  const response = json(publicPolicy(chain, parseWallet(chain, record.agent), stored))
  response.headers.set('cache-control', 'no-store')
  return response
}

/** Builds the exact message to sign. No signature, no KV write. */
async function policyMessageRoute(request: Request, env: AppEnv): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const response = json(previewPolicyMessage(await readJsonBody(request, true)))
  response.headers.set('cache-control', 'no-store')
  return response
}

/** An address can hold characters that a client escapes, such as the colon of a raw TON address. */
function pathPart(raw: string): string {
  try {
    return decodeURIComponent(raw)
  } catch {
    throw new HttpError(400, 'The path is not valid.')
  }
}

async function policyRead(request: Request, env: AppEnv, rawChain: string, rawAgent: string): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const chainId = parsePolicyChain(pathPart(rawChain))
  const agent = parseWallet(chainId, pathPart(rawAgent))
  let stored
  try {
    stored = await readPolicy(env.CACHE, chainId, agent)
  } catch {
    return json({ error: 'Policy read failed.' }, 502)
  }
  const response = json(publicPolicy(chainId, agent, stored))
  response.headers.set('cache-control', 'no-store')
  return response
}

async function check(request: Request, env: AppEnv, ctx?: Background): Promise<Response> {
  const access = authorize(request)
  if (!(await allowCheck(env.CHECK_LIMIT, request, env))) return json({ error: 'Rate limit exceeded.' }, 429)
  // Billing only wraps the check: with BILLING_ENABLED unset it calls through and changes nothing.
  return billingErrors(request, () => meteredResponse(request, env, ctx, () => answerCheck(request, env, access.plan, ctx)))
}

async function answerCheck(request: Request, env: AppEnv, plan: string, ctx?: Background): Promise<Response> {
  const contentType = request.headers.get('Content-Type')
  if (contentType && !contentType.toLowerCase().includes('application/json')) {
    throw new HttpError(415, 'Content-Type must be application/json.')
  }
  let body: unknown
  try {
    const text = await readLimitedBody(request)
    body = text ? JSON.parse(text) : null
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw new HttpError(400, 'Body must be JSON.')
  }
  if (secretField(body)) {
    throw new HttpError(400, `This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
  }
  if (isStarknetBody(body)) return starknetCheck(env, ctx, plan, request, body)
  if (isSuiBody(body)) return suiCheck(env, ctx, plan, request, body)
  if (isTronBody(body)) return tronCheck(env, ctx, plan, request, body)
  if (isTonBody(body)) return tonCheck(env, ctx, plan, request, body)
  if (isNearBody(body)) return nearCheck(env, ctx, plan, request, body)
  if (isStellarBody(body)) return stellarCheck(env, ctx, plan, request, body)
  if (isSolanaBody(body)) return solanaCheck(env, ctx, plan, request, body)
  const tx = parseTx(body)
  const cached = await cachedCheck(env, tx)
  // The cache holds the threat check only. The owner's policy is read fresh, so a change applies at once.
  const result = await applyPolicy(env, tx, cached.result, await requestHash(tx), request.headers.get(SPEND_AUTH_HEADER), cached.policyView)
  // Plain-English text is added after the policy, so policy reasons get it too. It never changes the verdict.
  const encoded = JSON.stringify(withPlainEnglish(tx, result))
  if (!cached.hit) logCheck('check', plan, tx, result)
  trackCheck(ctx, env.CACHE, tx, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  trackVerdict(ctx, env, tx, result.verdict)
  trackAudit(ctx, env, tx, result, 'api')
  return new Response(encoded, { headers: { 'content-type': 'application/json; charset=utf-8' } })
}

/** Adds the owner's policy to a finished check on a chain that is not an EVM one, read fresh each time as for EVM chains. */
function withPolicy<T extends CheckResponse>(env: AppEnv, chain: NonEvmChain, agent: string | null, facts: () => PolicyFacts, result: T, request: Request, body: unknown, isClaimed = false): Promise<T> {
  return applyChainPolicy(env, chain, agent, facts, result, requestTextOf(body), request.headers.get(SPEND_AUTH_HEADER), isClaimed)
}

const checkBody = (result: CheckResponse): Response => new Response(JSON.stringify(result), { headers: { 'content-type': 'application/json; charset=utf-8' } })

/** POST /check with { chain: 'solana', transaction, signer }. No audit trail or on-chain verdict store: those are EVM only. */
async function solanaCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseSolanaTx(body)
  const cached = await cachedSolanaCheck(env, input)
  if (!cached.hit) logSolanaCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'solana', input.request.signer, () => solanaFacts(cached.policyView), cached.result, request, body)
  trackSolanaCheck(ctx, env.CACHE, input.request.signer, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/**
 * POST /check with chain "starknet". Counted in /stats under "starknet". The owner's policy applies. No verdict or
 * audit trail (those follow activated BSC wallets).
 */
async function starknetCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const tx = parseStarknetTx(body)
  const cached = await cachedStarknetCheck(env, tx)
  if (!cached.hit) logStarknetCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'starknet', tx.account, () => starknetFacts(tx, cached.result, cached.policyView), cached.result, request, body)
  trackStarknetCheck(ctx, env.CACHE, tx.account, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/**
 * POST /check-signature: EIP-712 typed data, permits and message signing, before anything is signed. EVM chains only.
 * Same limit and /stats counters as /check. No verdict or audit trail (those are keyed to transactions), and the
 * request is never stored or logged.
 */
async function signatureCheck(request: Request, env: AppEnv, ctx?: Background): Promise<Response> {
  const access = authorize(request)
  if (!(await allowCheck(env.CHECK_LIMIT, request, env))) return json({ error: 'Rate limit exceeded.' }, 429)
  // Metered like POST /check, and like it unchanged while BILLING_ENABLED is unset.
  return billingErrors(request, () => meteredResponse(request, env, ctx, () => answerSignatureCheck(request, env, access.plan, ctx)))
}

async function answerSignatureCheck(request: Request, env: AppEnv, plan: string, ctx?: Background): Promise<Response> {
  const input = parseSignatureRequest(await readJsonBody(request))
  const result = await runSignatureCheck(env, input)
  logSignatureCheck('check-signature', plan, input, result)
  trackSignatureCheck(ctx, env.CACHE, input.chainId, input.from, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  const response = json(result)
  response.headers.set('cache-control', 'no-store')
  return response
}

/** POST /check with chain "sui". Counted in /stats under "sui". The owner's policy applies. No verdict store or audit trail, as for Solana and Starknet. */
async function suiCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseSuiTx(body)
  const cached = await cachedSuiCheck(env, input)
  if (!cached.hit) logSuiCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'sui', input.request.sender, () => suiFacts(input, cached.result, cached.policyView), cached.result, request, body)
  trackSuiCheck(ctx, env.CACHE, input.request.sender, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/** POST /check with chain "tron". Counted in /stats under "tron". The owner's policy applies. No verdict store or audit trail, as for the other non-EVM chains. */
async function tronCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseTronTx(body)
  const cached = await cachedTronCheck(env, input)
  if (!cached.hit) logTronCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'tron', cached.result.owner, () => tronFacts(input, cached.result, cached.policyView), cached.result, request, body)
  trackTronCheck(ctx, env.CACHE, cached.result.owner, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/** POST /check with chain "ton". Counted in /stats under "ton". The owner's policy applies. No verdict store or audit trail, as for the other non-EVM chains. */
async function tonCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseTonTx(body)
  const cached = await cachedTonCheck(env, input)
  if (!cached.hit) logTonCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'ton', input.sender, () => tonFacts(input, cached.result, cached.policyView), cached.result, request, body)
  trackTonCheck(ctx, env.CACHE, input.sender, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/** POST /check with chain "near". Counted in /stats under "near". The owner's policy applies. No verdict store or audit trail, as for the other non-EVM chains. */
async function nearCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseNearTx(body)
  const cached = await cachedNearCheck(env, input)
  if (!cached.hit) logNearCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'near', input.signer, () => nearFacts(input, cached.result), cached.result, request, body, input.isClaimed)
  trackNearCheck(ctx, env.CACHE, input.signer, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

/** POST /check with chain "stellar". Counted in /stats under "stellar". The owner's policy applies. No verdict store or audit trail, as for the other non-EVM chains. */
async function stellarCheck(env: AppEnv, ctx: Background | undefined, plan: string, request: Request, body: unknown): Promise<Response> {
  const input = parseStellarTx(body)
  const cached = await cachedStellarCheck(env, input)
  if (!cached.hit) logStellarCheck('check', plan, cached.result)
  const result = await withPolicy(env, 'stellar', input.signer ?? cached.result.source, () => stellarFacts(input, cached.result, cached.policyView), cached.result, request, body, input.signer === null && cached.policyView?.isSignerOpen !== false)
  trackStellarCheck(ctx, env.CACHE, input.signer ?? cached.result.source, result.verdict)
  trackClient(ctx, env.CACHE, request, 'api', 'use')
  return checkBody(result)
}

async function report(request: Request, env: AppEnv, url: URL): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Not found.' }, 404)
  authorize(request)
  if (!(await allowRequest(env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const match = /^\/report\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname)
  if (!match?.[1]) return json({ error: 'Address must be a 20-byte hex string.' }, 400)
  try {
    return json(await reportFor(env, chainParam(url), match[1].toLowerCase()))
  } catch {
    return json({ error: 'Registry read failed.' }, 502)
  }
}

/** GET /token/:chainId/:address. Read-only, but a new address costs a GoPlus call, so it has its own smaller limit. The report is cached in KV for 10 minutes. */
async function tokenScan(request: Request, env: AppEnv, url: URL): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Not found.' }, 404)
  authorize(request)
  const match = /^\/token\/(\d+)\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname)
  const chainId = chainFromString(match?.[1])
  if (!match?.[2] || chainId === null) {
    return json({ error: `Use /token/{chainId}/{address} with chainId ${CHAIN_LIST} and a 20-byte hex address.` }, 400)
  }
  if (!(await allowRequest(env.TOKEN_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const response = json(withTokenPlainEnglish(await scanToken(bulkGoPlus(env), chainId, match[2].toLowerCase())))
  response.headers.set('cache-control', 'public, max-age=60')
  return response
}

/** Uses the read-only limit, so a status lookup does not use up a caller's checks. */
async function status(request: Request, env: AppEnv, url: URL): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'Not found.' }, 404)
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const response = json(await statusFor(env, statusAddress(url.pathname.slice('/status/'.length))))
  response.headers.set('cache-control', 'no-store')
  return response
}

async function verdicts(request: Request, env: AppEnv, raw: string): Promise<Response> {
  return readVerdictStore(request, env, () => {
    // Not statusAddress: the zero address is a valid address with no verdicts.
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new HttpError(400, 'Address must be a 20-byte hex string.')
    return walletVerdicts(env, raw.toLowerCase())
  })
}

/** The audit trail of one wallet. One KV read, no writes, no RPC. Same limit and 502 rule as verdicts. */
async function checks(request: Request, env: AppEnv, raw: string): Promise<Response> {
  return readVerdictStore(request, env, () => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(raw)) throw new HttpError(400, 'Address must be a 20-byte hex string.')
    return walletChecks(env, raw.toLowerCase())
  })
}

async function board(request: Request, env: AppEnv, url: URL): Promise<Response> {
  return readVerdictStore(request, env, () => {
    const raw = url.searchParams.get('limit') ?? String(LEADERBOARD_MAX)
    const limit = /^\d{1,2}$/.test(raw) ? Number(raw) : 0
    if (limit < 1 || limit > LEADERBOARD_MAX) throw new HttpError(400, `limit must be 1 to ${LEADERBOARD_MAX}.`)
    return leaderboard(env, limit)
  })
}

/** Uses the read-only limit. An unreadable store is a 502, never an empty list that a grader would score as 0. */
async function readVerdictStore(request: Request, env: AppEnv, read: () => Promise<unknown>): Promise<Response> {
  authorize(request)
  if (!(await allowRequest(env.STATS_LIMIT ?? env.CHECK_LIMIT, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  try {
    const response = json(await read())
    // KV can already be about a minute behind. A second cache on top would make grading later still.
    response.headers.set('cache-control', 'no-store')
    return response
  } catch (err) {
    if (err instanceof HttpError) throw err
    return json({ error: 'Verdict read failed.' }, 502)
  }
}

function chainParam(url: URL): ChainId {
  const raw = url.searchParams.get('chainId')
  if (raw === null) return 97
  const chainId = chainFromString(raw)
  if (chainId === null) throw new HttpError(400, CHAIN_ERROR)
  return chainId
}

const APPROVALS_USAGE = `Use /approvals/{chainId}/{owner} with chainId ${CHAIN_LIST} and a 20-byte hex owner address, or /approvals/{chain}/{owner} with ${NON_EVM_CHAINS.slice(0, -1).join(', ')} or ${NON_EVM_CHAINS.at(-1)}.`

/**
 * GET /approvals/:chainId/:owner lists approvals with an unsigned revoke tx each, plus the kill switch.
 * POST /approvals/revoke builds unsigned revoke txs. Neither signs or sends anything. Own limit
 * (APPROVALS_LIMIT): a new owner costs three GoPlus calls and a few batched RPC calls. Cached in KV for 3 minutes.
 * With the name of another chain in place of the number, both work on what that chain has (chainapprovals.ts).
 */
async function approvals(request: Request, env: AppEnv, url: URL): Promise<Response> {
  authorize(request)
  const revoke = url.pathname === '/approvals/revoke'
  if (request.method !== (revoke ? 'POST' : 'GET')) return json({ error: 'Not found.' }, 404)
  const limiter = env.APPROVALS_LIMIT ?? env.CHECK_LIMIT
  if (revoke) {
    if (!(await allowRequest(limiter, request))) return json({ error: 'Rate limit exceeded.' }, 429)
    return revokeRoute(env, await readJsonBody(request, true))
  }
  const [named, address] = [/^\/approvals\/([^/]+)\/([^/]+)$/.exec(url.pathname)?.[1]?.toLowerCase(), url.pathname.split('/')[3]]
  if (isNonEvm(named)) {
    const owner = parseWallet(named, pathPart(address ?? ''), 'owner')
    if (!(await allowRequest(limiter, request))) return json({ error: 'Rate limit exceeded.' }, 429)
    const response = json(await listChainApprovals(env, named, owner, { fresh: url.searchParams.get('fresh') === '1' }))
    response.headers.set('cache-control', 'no-store')
    return response
  }
  const match = /^\/approvals\/(\d+)\/(0x[0-9a-fA-F]{40})$/.exec(url.pathname)
  const chainId = chainFromString(match?.[1])
  if (!match?.[2] || chainId === null || /^0x0{40}$/.test(match[2])) {
    return json({ error: APPROVALS_USAGE }, 400)
  }
  if (!(await allowRequest(limiter, request))) return json({ error: 'Rate limit exceeded.' }, 429)
  const report = await listApprovals(env, chainId, match[2], { fresh: url.searchParams.get('fresh') === '1' })
  const response = json({ ...report, killSwitch: killSwitch(chainId, report.approvals), allTxs: allRevokes(chainId, report.approvals) })
  response.headers.set('cache-control', 'no-store')
  return response
}

async function revokeRoute(env: AppEnv, body: unknown): Promise<Response> {
  if (secretField(body)) throw new HttpError(400, `This API does not accept keys or seeds. ${WALLET_SENTENCE}`)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const { chain, chainId, owner, items } = body as Record<string, unknown>
  if (chain !== undefined) {
    const name = bodyChain(body as Record<string, unknown>)
    if (!isNonEvm(name)) throw new HttpError(400, CHAIN_ERROR)
    const response = json(await buildChainRevokes(env, name, parseWallet(name, owner, 'owner'), items))
    response.headers.set('cache-control', 'no-store')
    return response
  }
  if (!isChainId(chainId)) throw new HttpError(400, CHAIN_ERROR)
  if (typeof owner !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(owner) || /^0x0{40}$/.test(owner)) {
    throw new HttpError(400, 'owner must be a 20-byte hex address.')
  }
  let txs
  let list
  if (items === 'all-risky' || items === 'all') {
    // Fresh, so a revoke sent a moment ago is not offered again. "all" includes low-risk approvals.
    const report = await listApprovals(env, chainId, owner, { fresh: true })
    const chosen = items === 'all' ? report.approvals : report.approvals.filter((item) => item.risk !== 'low')
    list = chosen
      .map(({ kind, token, spender, tokenId }) => (tokenId === undefined ? { kind, token, spender } : { kind, token, spender, tokenId }))
    txs = allRevokes(chainId, chosen).txs
  } else {
    list = parseRevokeItems(items)
    txs = list.map((item) => buildRevokeTx(chainId, item))
  }
  const response = json({
    chainId,
    owner: owner.toLowerCase(),
    items: list,
    txs,
    note: 'Unsigned transactions. Custos never signs or sends. The owner must review and sign each one in their own wallet.',
  })
  response.headers.set('cache-control', 'no-store')
  return response
}
