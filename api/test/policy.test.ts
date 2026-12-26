import { secp256k1 } from '@noble/curves/secp256k1.js'
import { beforeEach, describe, expect, it } from 'vitest'
import { CHAIN_IDS } from '../src/chains'
import { requestHash } from '../src/check'
import { handle } from '../src/index'
import { hexToBytes, keccak256 } from '../src/keccak'
import {
  canonicalPolicy, DELETE_HASH, normalizePolicy, personalDigest, policyHash, policyMessage, recoverSigner, spendAuthMessage, previewPolicyMessage,
} from '../src/policy'
import type { AppEnv, CheckResponse } from '../src/types'

const KEY = hexToBytes('0x' + '11'.repeat(32))
const OTHER_KEY = hexToBytes('0x' + '22'.repeat(32))
const A = '0x00000000000000000000000000000000000000aa'
const B = '0x00000000000000000000000000000000000000bb'
const C = '0x00000000000000000000000000000000000000cc'
const MAX = (1n << 256n) - 1n

function addressOf(key: Uint8Array): string {
  const pub = secp256k1.getPublicKey(key, false)
  return '0x' + keccak256(pub.subarray(1)).slice(26)
}

function sign(key: Uint8Array, message: string): string {
  const sig = secp256k1.sign(personalDigest(message), key, { prehash: false, format: 'recovered' })
  const hex = [...sig].map((b) => b.toString(16).padStart(2, '0')).join('')
  return '0x' + hex.slice(2) + (sig[0]! + 27).toString(16)
}

const AGENT = addressOf(KEY)

class Kv {
  store = new Map<string, string>()
  failPrefix: string | null = null
  puts = 0
  async get(key: string) {
    if (this.failPrefix && key.startsWith(this.failPrefix)) throw new Error('kv down')
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string) {
    if (this.failPrefix && key.startsWith(this.failPrefix)) throw new Error('kv down')
    if (key.startsWith('policy-spend:')) this.puts++
    this.store.set(key, value)
  }
  async delete(key: string) {
    this.store.delete(key)
  }
}

let kv: Kv
const env = (): AppEnv => ({
  CACHE: kv,
  CHECK_LIMIT: { async limit() { return { success: true } } },
  LLM_BASE_URL: 'https://api.openai.com/v1',
  LLM_MODEL: 'gpt-4o-mini',
})

beforeEach(() => {
  kv = new Kv()
})

const now = () => Math.floor(Date.now() / 1000)

function signedBody(over: Record<string, unknown> = {}, key = KEY) {
  const fields = {
    action: 'set',
    agent: AGENT,
    owner: undefined as string | undefined,
    chainId: 56,
    policy: { maxValuePerTx: '1000', allowlist: [B, A] },
    nonce: 1,
    expiry: now() + 600,
    ...over,
  }
  const preview = {
    message: policyMessage({
      action: fields.action as 'set' | 'delete',
      agent: String(fields.agent),
      owner: (fields.owner as string | undefined) ?? null,
      chainId: Number(fields.chainId),
      hash: fields.action === 'delete' ? DELETE_HASH : policyHash(normalizePolicy(fields.policy)),
      nonce: Number(fields.nonce),
      expiry: Number(fields.expiry),
    }),
  }
  return { ...fields, signature: sign(key, preview.message) }
}

function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return handle(new Request(`https://custos.test${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }), env())
}

describe('normalization and hash', () => {
  it('lowercases, dedupes and sorts addresses and nulls absent limits', () => {
    const p = normalizePolicy({ allowlist: [B.toUpperCase().replace('0X', '0x'), A, B], dailyCap: '0005' })
    expect(p).toEqual({ maxValuePerTx: null, dailyCap: '5', allowlist: [A, B], blocklist: [], denyUnlimitedApprovals: false })
    expect(canonicalPolicy(p)).toBe(
      `{"allowlist":["${A}","${B}"],"blocklist":[],"dailyCap":"5","denyUnlimitedApprovals":false,"maxValuePerTx":null}`,
    )
  })

  it('hashes the same for any input order and differs on change', () => {
    const one = policyHash(normalizePolicy({ allowlist: [A, B] }))
    expect(policyHash(normalizePolicy({ allowlist: [B, A] }))).toBe(one)
    expect(policyHash(normalizePolicy({ allowlist: [A] }))).not.toBe(one)
    expect(one).toBe(keccak256(new TextEncoder().encode(canonicalPolicy(normalizePolicy({ allowlist: [A, B] })))))
  })

  it('rejects bad input', () => {
    expect(() => normalizePolicy([])).toThrow()
    expect(() => normalizePolicy({ extra: 1 })).toThrow(/Unknown/)
    expect(() => normalizePolicy({ maxValuePerTx: '-1' })).toThrow()
    expect(() => normalizePolicy({ maxValuePerTx: 5 })).toThrow()
    expect(() => normalizePolicy({ dailyCap: (MAX + 1n).toString() })).toThrow()
    expect(() => normalizePolicy({ allowlist: ['0x12'] })).toThrow()
    expect(() => normalizePolicy({ denyUnlimitedApprovals: 'yes' })).toThrow()
    const many = Array.from({ length: 101 }, (_, i) => '0x' + i.toString(16).padStart(40, '0'))
    expect(() => normalizePolicy({ blocklist: many })).toThrow(/at most 100/)
    expect(normalizePolicy({ blocklist: many.slice(0, 100) }).blocklist).toHaveLength(100)
  })
})

describe('signature recovery', () => {
  it('recovers the signer and rejects a different message or key', () => {
    const msg = 'hello custos'
    expect(recoverSigner(msg, sign(KEY, msg))).toBe(AGENT)
    expect(recoverSigner('other', sign(KEY, msg))).not.toBe(AGENT)
    expect(recoverSigner(msg, sign(OTHER_KEY, msg))).not.toBe(AGENT)
    expect(recoverSigner(msg, '0x1234')).toBeNull()
  })
})

describe('PUT /policy', () => {
  it('stores a signed policy and serves it publicly', async () => {
    const res = await call('PUT', '/policy', signedBody())
    expect(res.status).toBe(200)
    const out = (await res.json()) as { policy: { allowlist: string[] }; hash: string }
    expect(out.policy.allowlist).toEqual([A, B])
    const read = await call('GET', `/policy/56/${AGENT.toUpperCase().replace('0X', '0x')}`)
    expect(((await read.json()) as { hash: string }).hash).toBe(out.hash)
  })

  it('returns an empty policy for an unknown agent', async () => {
    const body = (await (await call('GET', `/policy/8453/${A}`)).json()) as { policy: null; nonce: number }
    expect(body.policy).toBeNull()
    expect(body.nonce).toBe(0)
    expect((await call('GET', `/policy/11/${A}`)).status).toBe(400)
    for (const chainId of [1, 42161, 137]) expect((await call('GET', `/policy/${chainId}/${A}`)).status).toBe(200)
  })

  it('rejects a signature from another wallet', async () => {
    expect((await call('PUT', '/policy', signedBody({}, OTHER_KEY))).status).toBe(401)
  })

  it('rejects a policy changed after signing', async () => {
    const body = signedBody()
    expect((await call('PUT', '/policy', { ...body, policy: { maxValuePerTx: '9999999' } })).status).toBe(401)
  })

  it('rejects expired and too-distant expiry', async () => {
    expect((await call('PUT', '/policy', signedBody({ expiry: now() - 1 }))).status).toBe(400)
    expect((await call('PUT', '/policy', signedBody({ expiry: now() + 7200 }))).status).toBe(400)
  })

  it('rejects a replayed or older nonce', async () => {
    expect((await call('PUT', '/policy', signedBody({ nonce: 5 }))).status).toBe(200)
    expect((await call('PUT', '/policy', signedBody({ nonce: 5 }))).status).toBe(409)
    expect((await call('PUT', '/policy', signedBody({ nonce: 4 }))).status).toBe(409)
    expect((await call('PUT', '/policy', signedBody({ nonce: 6 }))).status).toBe(200)
  })

  it('does not accept the same signature for another chain', async () => {
    const body = signedBody()
    expect((await call('PUT', '/policy', { ...body, chainId: 8453 })).status).toBe(401)
  })

  it('refuses secret fields', async () => {
    expect((await call('PUT', '/policy', { ...signedBody(), privateKey: '0x1' })).status).toBe(400)
  })

  it('deletes with a signed delete and keeps the nonce', async () => {
    await call('PUT', '/policy', signedBody({ nonce: 5 }))
    const del = await call('DELETE', '/policy', signedBody({ action: 'delete', policy: undefined, nonce: 6 }))
    expect(del.status).toBe(200)
    const read = (await (await call('GET', `/policy/56/${AGENT}`)).json()) as { policy: null; nonce: number }
    expect(read.policy).toBeNull()
    expect(read.nonce).toBe(6)
    expect((await call('PUT', '/policy', signedBody({ nonce: 6 }))).status).toBe(409)
  })

  it('previews the exact message without a signature', async () => {
    const body = signedBody()
    const { signature: _s, ...unsigned } = body
    const res = await call('POST', '/policy/message', unsigned)
    const out = (await res.json()) as { message: string; hash: string }
    expect(out.message).toContain('Domain: custosprotocol.com')
    expect(out.message).toContain(`Agent: ${AGENT}`)
    expect(recoverSigner(out.message, body.signature)).toBe(AGENT)
  })
})

describe('POST /check enforcement', () => {
  const PERMIT_ZERO = { chainId: 56, from: AGENT, to: A, data: '0x', value: '0' }

  const safe: CheckResponse = {
    verdict: 'safe', score: 100, complete: true,
    providers: { goplus: 'answered', honeypot: 'skipped', scamSniffer: 'answered', registry: 'skipped' },
    reasons: [],
    simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [], approvals: [] },
    explanation: 'ok', checkedAt: '2026-01-01T00:00:00.000Z',
  }

  async function authFor(tx: Record<string, unknown>, key = KEY, expiry = now() + 30) {
    const parsed = { ...tx, value: BigInt(String(tx.value)) } as Parameters<typeof requestHash>[0]
    return `${expiry}.${sign(key, spendAuthMessage(await requestHash(parsed), expiry))}`
  }

  /** `auth`: true signs as the agent (the default for spend tests), false sends no credential. */
  async function check(tx: Record<string, unknown>, auth: boolean | string = true) {
    const parsed = { ...tx, value: BigInt(String(tx.value)) } as Parameters<typeof requestHash>[0]
    await kv.put(`check:${await requestHash(parsed)}`, JSON.stringify(safe))
    const header = auth === true ? await authFor(tx) : auth
    const res = await call('POST', '/check', tx, header ? { 'x-custos-agent-auth': header } : {})
    return (await res.json()) as CheckResponse
  }
  const setPolicy = async (policy: Record<string, unknown>, nonce = 1) =>
    expect((await call('PUT', '/policy', signedBody({ policy, nonce }))).status).toBe(200)
  const codes = (r: CheckResponse) => r.reasons.map((x) => x.code)

  it('leaves the no-policy path unchanged', async () => {
    const r = await check(PERMIT_ZERO)
    // `summary` is the only addition: plain-English text added on the way out.
    const { summary, ...rest } = r
    expect(rest).toEqual(safe)
    expect(summary).toBe('This sends an empty transaction to 0x0000…00aa. No risk signals were found.')
    expect(r.policy).toBeUndefined()
  })

  it('flags a value above maxValuePerTx', async () => {
    await setPolicy({ maxValuePerTx: '100' })
    const ok = await check({ ...PERMIT_ZERO, value: '100' })
    expect(ok.verdict).toBe('safe')
    expect(ok.policy?.applied).toBe(true)
    const r = await check({ ...PERMIT_ZERO, value: '101' })
    expect(r.verdict).toBe('danger')
    expect(codes(r)).toContain('POLICY_MAX_VALUE')
    expect(r.score).toBeLessThanOrEqual(30)
  })

  it('flags blocklisted targets and recipients', async () => {
    await setPolicy({ blocklist: [C] })
    expect(codes(await check({ ...PERMIT_ZERO, to: C }))).toContain('POLICY_BLOCKLISTED')
    const data = '0xa9059cbb' + C.slice(2).padStart(64, '0') + '1'.padStart(64, '0')
    expect(codes(await check({ ...PERMIT_ZERO, data }))).toContain('POLICY_BLOCKLISTED')
  })

  it('enforces the allowlist on to and spenders', async () => {
    await setPolicy({ allowlist: [A, B] })
    expect((await check(PERMIT_ZERO)).verdict).toBe('safe')
    expect(codes(await check({ ...PERMIT_ZERO, to: C }))).toContain('POLICY_NOT_ALLOWLISTED')
    const approve = '0x095ea7b3' + C.slice(2).padStart(64, '0') + '1'.padStart(64, '0')
    const r = await check({ ...PERMIT_ZERO, data: approve })
    expect(codes(r)).toContain('POLICY_NOT_ALLOWLISTED')
    expect(r.verdict).toBe('danger')
  })

  it('denies unlimited approvals only when the policy says so', async () => {
    const unlimited = '0x095ea7b3' + B.slice(2).padStart(64, '0') + MAX.toString(16)
    const tx = { ...PERMIT_ZERO, data: unlimited }
    await setPolicy({ denyUnlimitedApprovals: false })
    expect(codes(await check(tx))).not.toContain('POLICY_UNLIMITED_APPROVAL')
    await setPolicy({ denyUnlimitedApprovals: true }, 2)
    const r = await check(tx)
    expect(codes(r)).toContain('POLICY_UNLIMITED_APPROVAL')
    expect(r.verdict).toBe('danger')
  })

  it('accumulates the daily cap and ignores danger checks', async () => {
    await setPolicy({ dailyCap: '100' })
    const first = await check({ ...PERMIT_ZERO, value: '60' })
    expect(first.verdict).toBe('safe')
    expect(first.policy?.spendRecorded).toBe(true)
    // Repeating the same request does not count twice.
    expect((await check({ ...PERMIT_ZERO, value: '60' })).verdict).toBe('safe')
    expect(kv.puts).toBe(1)
    const over = await check({ ...PERMIT_ZERO, value: '50' })
    expect(codes(over)).toContain('POLICY_DAILY_CAP')
    expect(over.verdict).toBe('danger')
    // The danger check was not recorded, so 40 still fits.
    expect((await check({ ...PERMIT_ZERO, value: '40' })).verdict).toBe('safe')
    expect((await check({ ...PERMIT_ZERO, value: '1' })).verdict).toBe('danger')
  })

  it('forgets spend older than 24 hours', async () => {
    await setPolicy({ dailyCap: '100' })
    const hour = Math.floor(now() / 3600)
    kv.store.set(`policy-spend:56:${AGENT}`, JSON.stringify({ buckets: { [hour - 30]: '90' }, recent: [] }))
    expect((await check({ ...PERMIT_ZERO, value: '90' })).verdict).toBe('safe')
    const stored = JSON.parse(kv.store.get(`policy-spend:56:${AGENT}`)!) as { buckets: Record<string, string> }
    expect(Object.keys(stored.buckets)).toEqual([String(hour)])
  })

  it('a third party cannot consume the victim daily cap', async () => {
    await setPolicy({ dailyCap: '100' })
    const drain = { ...PERMIT_ZERO, value: '100' }
    // No credential, a credential from another key, and an expired or over-long one all evaluate but never record.
    const unsigned = await check(drain, false)
    expect(unsigned.verdict).toBe('safe')
    expect(unsigned.policy?.spendRecorded).toBe(false)
    expect((await check(drain, await authFor(drain, OTHER_KEY))).verdict).toBe('safe')
    expect((await check(drain, await authFor(drain, KEY, now() - 1))).verdict).toBe('safe')
    expect((await check(drain, await authFor(drain, KEY, now() + 3600))).verdict).toBe('safe')
    expect((await check(drain, 'garbage')).verdict).toBe('safe')
    expect(kv.store.has(`policy-spend:56:${AGENT}`)).toBe(false)
    // The victim's own signed checks are unaffected.
    expect((await check({ ...PERMIT_ZERO, value: '100', to: B })).verdict).toBe('safe')
    // A signature for one request does not authorize another.
    const other = { ...PERMIT_ZERO, value: '1' }
    const stolen = await authFor(drain)
    await check(other, stolen)
    expect(Object.values((JSON.parse(kv.store.get(`policy-spend:56:${AGENT}`)!) as { buckets: Record<string, string> }).buckets)).toEqual(['100'])
  })

  it('still evaluates an unauthenticated check against recorded spend', async () => {
    await setPolicy({ dailyCap: '100' })
    await check({ ...PERMIT_ZERO, value: '90' })
    const r = await check({ ...PERMIT_ZERO, value: '20' }, false)
    expect(codes(r)).toContain('POLICY_DAILY_CAP')
  })

  it('keeps fixed-size hour buckets and never evicts in-window spend', async () => {
    await setPolicy({ dailyCap: '1000' })
    await check({ ...PERMIT_ZERO, value: '500' })
    for (let i = 1; i <= 250; i++) await check({ ...PERMIT_ZERO, to: '0x' + i.toString(16).padStart(40, '0'), value: '1' })
    const stored = JSON.parse(kv.store.get(`policy-spend:56:${AGENT}`)!) as { buckets: Record<string, string>; recent: unknown[] }
    expect(Object.keys(stored.buckets).length).toBeLessThanOrEqual(25)
    expect(stored.recent.length).toBeLessThanOrEqual(100)
    expect(Object.values(stored.buckets).reduce((a, v) => a + BigInt(v), 0n)).toBe(750n)
    // 750 are counted, so 251 more does not fit.
    expect(codes(await check({ ...PERMIT_ZERO, value: '251' }))).toContain('POLICY_DAILY_CAP')
  })

  it('counts a repeated identical payment after the 60 second dedupe window', async () => {
    await setPolicy({ dailyCap: '100' })
    const tx = { ...PERMIT_ZERO, value: '40' }
    await check(tx)
    await check(tx)
    const key = `policy-spend:56:${AGENT}`
    const read = () => JSON.parse(kv.store.get(key)!) as { buckets: Record<string, string>; recent: Array<[number, string]> }
    expect(Object.values(read().buckets)).toEqual(['40'])
    const aged = read()
    aged.recent = aged.recent.map(([t, id]) => [t - 120, id])
    kv.store.set(key, JSON.stringify(aged))
    await check(tx)
    expect(Object.values(read().buckets)).toEqual(['80'])
    // 80 is recorded, so another 40 to a different recipient is over the cap.
    expect(codes(await check({ ...tx, to: B }))).toContain('POLICY_DAILY_CAP')
  })

  it('flags undecodable calldata when an allowlist is set', async () => {
    await setPolicy({ allowlist: [A] })
    const swap = { ...PERMIT_ZERO, data: '0x38ed1739' + '0'.repeat(64) }
    const r = await check(swap)
    expect(codes(r)).toContain('POLICY_UNVERIFIED_CALLDATA')
    expect(r.verdict).toBe('danger')
    await setPolicy({ maxValuePerTx: '5' }, 2)
    expect(codes(await check(swap))).not.toContain('POLICY_UNVERIFIED_CALLDATA')
  })

  it('never lowers a verdict the threat check already set', async () => {
    await setPolicy({ maxValuePerTx: '1000' })
    const dangerous = { ...safe, verdict: 'danger' as const, score: 10, reasons: [{ code: 'x', severity: 'danger' as const, message: 'bad' }] }
    const tx = { ...PERMIT_ZERO, value: '1' }
    await kv.put(`check:${await requestHash({ ...tx, value: 1n } as never)}`, JSON.stringify(dangerous))
    const r = (await (await call('POST', '/check', tx)).json()) as CheckResponse
    expect(r.verdict).toBe('danger')
    expect(r.score).toBe(10)
  })

  describe('with the token scanner', () => {
    const tokenDanger: CheckResponse = {
      ...safe, verdict: 'danger', score: 10,
      reasons: [{ code: 'TOKEN_HONEYPOT', severity: 'danger', message: `Token ${C}: honeypot.` }],
      tokenReports: [{ address: C, score: 0, verdict: 'danger', reasons: ['TOKEN_HONEYPOT'], sources: { goplus: 'ok', rpc: 'ok', registry: 'ok' } }],
    }
    const seed = async (tx: Record<string, unknown>, result: CheckResponse) =>
      kv.put(`check:${await requestHash({ ...tx, value: BigInt(String(tx.value)) } as never)}`, JSON.stringify(result))

    it('merges policy danger and token danger, keeps tokenReports, never lowers the verdict', async () => {
      await setPolicy({ maxValuePerTx: '1' })
      const tx = { ...PERMIT_ZERO, value: '5' }
      await seed(tx, tokenDanger)
      const r = (await (await call('POST', '/check', tx)).json()) as CheckResponse
      expect(r.verdict).toBe('danger')
      expect(codes(r)).toEqual(expect.arrayContaining(['TOKEN_HONEYPOT', 'POLICY_MAX_VALUE']))
      expect(r.tokenReports).toHaveLength(1)
      expect(r.score).toBeLessThanOrEqual(10)
      expect(r.policy?.applied).toBe(true)
    })

    it('does not count a token-danger check toward the daily cap, but still reports the cap', async () => {
      await setPolicy({ dailyCap: '100' })
      const tx = { ...PERMIT_ZERO, value: '60' }
      await seed(tx, tokenDanger)
      const r = (await (await call('POST', '/check', tx, { 'x-custos-agent-auth': await authFor(tx) })).json()) as CheckResponse
      expect(r.verdict).toBe('danger')
      expect(r.policy?.spendRecorded).toBe(false)
      expect(codes(r)).not.toContain('POLICY_DAILY_CAP')
    })

    it('still enforces policy when the token scan added nothing (scan failed)', async () => {
      await setPolicy({ blocklist: [A] })
      const r = await check(PERMIT_ZERO)
      expect(codes(r)).toContain('POLICY_BLOCKLISTED')
      expect(r.verdict).toBe('danger')
    })

    it('keeps the token danger when the policy store fails', async () => {
      kv.failPrefix = 'policy:'
      const tx = { ...PERMIT_ZERO, value: '0' }
      await seed(tx, tokenDanger)
      const r = (await (await call('POST', '/check', tx)).json()) as CheckResponse
      expect(r.verdict).toBe('danger')
      expect(codes(r)).toEqual(expect.arrayContaining(['TOKEN_HONEYPOT', 'POLICY_UNAVAILABLE']))
    })
  })

  it('warns and still answers when the policy store fails', async () => {
    kv.failPrefix = 'policy:'
    const r = await check(PERMIT_ZERO)
    expect(codes(r)).toContain('POLICY_UNAVAILABLE')
    expect(r.verdict).toBe('warn')
    expect(r.policy?.applied).toBe(false)
  })
})

describe('policy owner', () => {
  const OWNER_KEY = hexToBytes('0x' + '33'.repeat(32))
  const OWNER = addressOf(OWNER_KEY)
  const put = (over: Record<string, unknown>, key = KEY) => call('PUT', '/policy', signedBody(over, key))

  it('lets the agent set the first policy with an owner, then only the owner changes it', async () => {
    expect((await put({ owner: OWNER, nonce: 1 })).status).toBe(200)
    const read = (await (await call('GET', `/policy/56/${AGENT}`)).json()) as { owner: string }
    expect(read.owner).toBe(OWNER)
    expect((await put({ nonce: 2, policy: {} })).status).toBe(401)
    expect((await put({ nonce: 2, action: 'delete', policy: undefined })).status).toBe(401)
    expect((await put({ nonce: 2, policy: { maxValuePerTx: '5' } }, OWNER_KEY)).status).toBe(200)
    expect((await put({ nonce: 3, action: 'delete', policy: undefined }, OWNER_KEY)).status).toBe(200)
    const after = (await (await call('GET', `/policy/56/${AGENT}`)).json()) as { owner: string; policy: null }
    expect(after.policy).toBeNull()
    expect(after.owner).toBe(OWNER)
  })

  it('rejects a first write signed by the named owner, and a hijack of an ownerless agent', async () => {
    expect((await put({ owner: OWNER, nonce: 1 }, OWNER_KEY)).status).toBe(401)
    expect((await put({ nonce: 5 }, OWNER_KEY)).status).toBe(401)
    const body = signedBody({ owner: OWNER, nonce: 9 })
    expect((await call('PUT', '/policy', { ...body, owner: addressOf(OTHER_KEY) })).status).toBe(401)
    // An ownerless stored policy cannot be taken over by a third party naming itself owner.
    expect((await put({ nonce: 1 })).status).toBe(200)
    expect((await put({ owner: addressOf(OTHER_KEY), nonce: 2 }, OTHER_KEY)).status).toBe(401)
    // Nor can a corrupt record.
    kv.store.set(`policy:56:${AGENT}`, 'not json{')
    expect((await put({ owner: addressOf(OTHER_KEY), nonce: 3 }, OTHER_KEY)).status).toBe(401)
  })

  it('without an owner the agent can still change its policy', async () => {
    expect((await put({ nonce: 1 })).status).toBe(200)
    expect((await put({ nonce: 2, policy: {} })).status).toBe(200)
  })

  it('an owner can hand ownership to another address', async () => {
    await put({ owner: OWNER, nonce: 1 })
    expect((await put({ owner: addressOf(OTHER_KEY), nonce: 2 }, OWNER_KEY)).status).toBe(200)
    expect((await put({ nonce: 3 }, OWNER_KEY)).status).toBe(401)
    expect((await put({ nonce: 3 }, OTHER_KEY)).status).toBe(200)
  })

  it('lets a signed write replace a corrupt record, but not when the store is down', async () => {
    kv.store.set(`policy:56:${AGENT}`, 'not json{')
    expect((await call('GET', `/policy/56/${AGENT}`)).status).toBe(502)
    expect((await put({ nonce: 1 })).status).toBe(200)
    expect((await call('GET', `/policy/56/${AGENT}`)).status).toBe(200)
    kv.failPrefix = 'policy:'
    expect((await put({ nonce: 2 })).status).toBe(502)
  })
})

describe('the message the website builds itself', () => {
  // The same fixed example as in web/test/policies.test.ts. Changing the text here means changing it there too.
  it('matches', () => {
    const A = '0x00000000000000000000000000000000000000aa'
    const B = '0x00000000000000000000000000000000000000bb'
    const now = 1_800_000_000 - 60
    const base = { agent: A, chainId: 56, nonce: 1_700_000_000_000, expiry: 1_800_000_000 }
    const policy = { maxValuePerTx: '007', dailyCap: null, allowlist: [B, A, A], blocklist: [], denyUnlimitedApprovals: true }
    expect(previewPolicyMessage({ ...base, action: 'set', owner: B, policy }, now).message).toBe([
      'Custos spending policy',
      'Domain: custosprotocol.com',
      'Action: set',
      `Agent: ${A}`,
      `Owner: ${B}`,
      'Chain: 56',
      'Policy hash: 0x2bdd77c0075fe3e31ffa8f58640c09075ac9d682d48fc2e5086cdbdbb375cbdc',
      'Nonce: 1700000000000',
      'Expires: 1800000000',
    ].join('\n'))
    expect(previewPolicyMessage({ ...base, action: 'delete' }, now).hash).toBe('0x9fcba1e1e2be1b4668ce9e58bf81b52190e4098ed5452612e77505295dfbca56')
  })
})

describe('every EVM chain', () => {
  it.each(CHAIN_IDS)('chain %i stores a policy under the key it always had, and POST /check enforces it', async (chainId) => {
    expect((await call('PUT', '/policy', signedBody({ chainId, policy: { maxValuePerTx: '100', blocklist: [C] } }))).status).toBe(200)
    expect(kv.store.has(`policy:${chainId}:${AGENT}`)).toBe(true)
    expect(((await (await call('GET', `/policy/${chainId}/${AGENT}`)).json()) as { chainId: number }).chainId).toBe(chainId)
    const tx = { chainId, from: AGENT, to: C, data: '0x', value: '101' }
    const safe = { verdict: 'safe', score: 100, complete: true, providers: {}, reasons: [], simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [], approvals: [] }, explanation: 'ok', checkedAt: 'x' }
    await kv.put(`check:${await requestHash({ ...tx, value: 101n } as never)}`, JSON.stringify(safe))
    const out = (await (await call('POST', '/check', tx)).json()) as CheckResponse
    expect(out.verdict).toBe('danger')
    expect(out.reasons.map((item) => item.code)).toEqual(['POLICY_BLOCKLISTED', 'POLICY_MAX_VALUE'])
  })
})
