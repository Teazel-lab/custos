import { secp256k1 } from '@noble/curves/secp256k1.js'
import { beforeEach, describe, expect, it } from 'vitest'
import { requestHash } from '../src/check'
import { handle } from '../src/index'
import { hexToBytes, keccak256 } from '../src/keccak'
import {
  canonicalPolicy, DELETE_HASH, normalizePolicy, personalDigest, policyHash, policyMessage, recoverSigner,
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
      chainId: Number(fields.chainId),
      hash: fields.action === 'delete' ? DELETE_HASH : policyHash(normalizePolicy(fields.policy)),
      nonce: Number(fields.nonce),
      expiry: Number(fields.expiry),
    }),
  }
  return { ...fields, signature: sign(key, preview.message) }
}

function call(method: string, path: string, body?: unknown): Promise<Response> {
  return handle(new Request(`https://custos.test${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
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
    expect((await call('GET', `/policy/1/${A}`)).status).toBe(400)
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

  async function check(tx: Record<string, unknown>) {
    const parsed = { ...tx, value: BigInt(String(tx.value)) } as Parameters<typeof requestHash>[0]
    await kv.put(`check:${await requestHash(parsed)}`, JSON.stringify(safe))
    const res = await call('POST', '/check', tx)
    return (await res.json()) as CheckResponse
  }
  const setPolicy = async (policy: Record<string, unknown>, nonce = 1) =>
    expect((await call('PUT', '/policy', signedBody({ policy, nonce }))).status).toBe(200)
  const codes = (r: CheckResponse) => r.reasons.map((x) => x.code)

  it('leaves the no-policy path unchanged', async () => {
    const r = await check(PERMIT_ZERO)
    expect(r).toEqual(safe)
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
    expect((await check({ ...PERMIT_ZERO, value: '60' })).verdict).toBe('safe')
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
    kv.store.set(`policy-spend:56:${AGENT}`, JSON.stringify([[now() - 86_500, '90', 'old']]))
    expect((await check({ ...PERMIT_ZERO, value: '90' })).verdict).toBe('safe')
    const rows = JSON.parse(kv.store.get(`policy-spend:56:${AGENT}`)!) as unknown[]
    expect(rows).toHaveLength(1)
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

  it('warns and still answers when the policy store fails', async () => {
    kv.failPrefix = 'policy:'
    const r = await check(PERMIT_ZERO)
    expect(codes(r)).toContain('POLICY_UNAVAILABLE')
    expect(r.verdict).toBe('warn')
    expect(r.policy?.applied).toBe(false)
  })
})
