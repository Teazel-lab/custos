import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearGoPlusRateLimitForTests, GOPLUS_RATE_LIMIT_KEY } from '../src/goplus'
import { handle } from '../src/index'
import { looksLikeTransaction } from '../src/signature/message'
import { isSecretName, parseSignatureRequest } from '../src/signature/parse'
import type { SignatureCheckResponse } from '../src/signature/check'
import { policyHash, policyKey, type Policy } from '../src/policy'
import { readUsage, trackSignatureCheck } from '../src/telemetry'
import type { AppEnv } from '../src/types'

const OWNER = '0x1111111111111111111111111111111111111111'
const SPENDER = '0x2222222222222222222222222222222222222222'
const TOKEN = '0x3333333333333333333333333333333333333333'
const NFT = '0x4444444444444444444444444444444444444444'
const USDC = '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48'
const DAI = '0x6b175474e89094c44da98b954eedeac495271d0f'
const UNIVERSAL_ROUTER = '0x66a9893cc07d91d95644aedd05d03f95e1dba8af'
const PERMIT2 = '0x000000000022D473030F116dDEE9F6B43aC78BA3'
const MAX = ((1n << 256n) - 1n).toString()
const MAX160 = ((1n << 160n) - 1n).toString()
const MAX48 = ((1n << 48n) - 1n).toString()
const now = () => Math.floor(Date.now() / 1000)
const soon = () => now() + 1800

interface Mock {
  /** eth_getCode answer for SPENDER. Null fails the call. Every other address is a contract. */
  code: string | null
  flagged: string[]
  scam: string[]
  honeypots: string[]
  goplusDown: boolean
  /** totalSupply() by token. A token that is not listed answers neither decimals() nor totalSupply(). */
  supply: Record<string, bigint>
}

let mock: Mock
let urls: string[]
const original = globalThis.fetch

beforeEach(() => {
  mock = { code: '0x6080', flagged: [], scam: [], honeypots: [], goplusDown: false, supply: {} }
  urls = []
  vi.spyOn(console, 'log').mockImplementation(() => {})
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    urls.push(url)
    if (url === 'https://rpc.test/') return rpcAnswer(init)
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json(mock.scam)
    if (url.startsWith('https://api.honeypot.is/')) {
      const bad = mock.honeypots.some((token) => url.includes(token))
      return Response.json({ honeypotResult: { isHoneypot: bad }, simulationSuccess: true, simulationResult: { sellTax: 0, buyTax: 0 } })
    }
    if (url.startsWith('https://api.gopluslabs.io/')) {
      if (mock.goplusDown) return new Response('down', { status: 500 })
      if (url.includes('address_security')) {
        const bad = mock.flagged.some((address) => url.includes(address))
        return Response.json({ code: 1, result: { phishing_activities: bad ? '1' : '0', honeypot_related_address: '0', cybercrime: '0', stealing_attack: '0' } })
      }
      return Response.json({ code: 1, result: {} })
    }
    throw new Error(`unexpected url ${url}`)
  }
})

afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
})

function rpcAnswer(init?: RequestInit): Response {
  const { method, id, params } = JSON.parse(String(init?.body)) as { method: string; id: number; params: unknown[] }
  const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
  if (method === 'eth_chainId') return ok('0x1')
  if (method === 'eth_getCode' && params[0] !== SPENDER) return ok('0x6080')
  if (method === 'eth_getCode') return mock.code === null ? new Response('down', { status: 500 }) : ok(mock.code)
  if (method === 'eth_call') {
    const { to, data } = params[0] as { to: string; data: string }
    const supply = mock.supply[to]
    if (supply !== undefined) return ok('0x' + (data === '0x313ce567' ? 18n : supply).toString(16).padStart(64, '0'))
  }
  return Response.json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'not mocked' } })
}

class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}

function testEnv(): AppEnv & { CACHE: Kv } {
  return {
    CACHE: new Kv(),
    CHECK_LIMIT: { limit: async () => ({ success: true }) },
    LLM_BASE_URL: 'https://llm.test',
    LLM_MODEL: 'x',
    // Set on purpose: a signature check must never call it.
    LLM_API_KEY: 'test',
    RPC_URL_1: 'https://rpc.test/',
  }
}

async function send(body: unknown, env = testEnv()): Promise<{ status: number; body: SignatureCheckResponse & { error?: string } }> {
  const pending: Promise<unknown>[] = []
  const response = await handle(
    new Request('https://custos.test/check-signature', { method: 'POST', headers: { 'content-type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body) }),
    env,
    { waitUntil: (work) => void pending.push(work) },
  )
  await Promise.all(pending)
  return { status: response.status, body: await response.json() as SignatureCheckResponse & { error?: string } }
}

type Fields = [string, string][]
const struct = (fields: Fields) => fields.map(([type, name]) => ({ name, type }))
const PERMIT_TYPE = struct([['address', 'owner'], ['address', 'spender'], ['uint256', 'value'], ['uint256', 'nonce'], ['uint256', 'deadline']])
const DAI_TYPE = struct([['address', 'holder'], ['address', 'spender'], ['uint256', 'nonce'], ['uint256', 'expiry'], ['bool', 'allowed']])
const DETAILS = struct([['address', 'token'], ['uint160', 'amount'], ['uint48', 'expiration'], ['uint48', 'nonce']])
const PERMISSIONS = struct([['address', 'token'], ['uint256', 'amount']])
const P2_DOMAIN = { name: 'Permit2', chainId: 1, verifyingContract: PERMIT2 }

const typed = (typedData: unknown, extra: Record<string, unknown> = {}) => ({ chainId: 1, from: OWNER, method: 'eth_signTypedData_v4', typedData, ...extra })
const text = (message: string, extra: Record<string, unknown> = {}) => ({ chainId: 1, from: OWNER, method: 'personal_sign', message, ...extra })
const toHex = (value: string) => '0x' + Buffer.from(value, 'utf8').toString('hex')

function permit(message: Record<string, unknown> = {}, domain: Record<string, unknown> = {}, type = PERMIT_TYPE) {
  return {
    types: { Permit: type },
    primaryType: 'Permit',
    domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: USDC, ...domain },
    message: { owner: OWNER, spender: SPENDER, value: '100000000', nonce: 0, deadline: soon(), ...message },
  }
}

const daiPermit = (allowed: unknown, expiry: unknown = 0) => ({
  types: { Permit: DAI_TYPE },
  primaryType: 'Permit',
  domain: { name: 'Dai Stablecoin', version: '1', chainId: 1, verifyingContract: DAI },
  message: { holder: OWNER, spender: SPENDER, nonce: 0, expiry, allowed },
})

const permitSingle = (details: Record<string, unknown> = {}, rest: Record<string, unknown> = {}, domain: Record<string, unknown> = {}) => ({
  types: { PermitSingle: struct([['PermitDetails', 'details'], ['address', 'spender'], ['uint256', 'sigDeadline']]), PermitDetails: DETAILS },
  primaryType: 'PermitSingle',
  domain: { ...P2_DOMAIN, ...domain },
  message: { details: { token: USDC, amount: '5000000', expiration: soon(), nonce: 0, ...details }, spender: SPENDER, sigDeadline: soon(), ...rest },
})

const permitBatch = (details: unknown[]) => ({
  types: { PermitBatch: struct([['PermitDetails[]', 'details'], ['address', 'spender'], ['uint256', 'sigDeadline']]), PermitDetails: DETAILS },
  primaryType: 'PermitBatch',
  domain: P2_DOMAIN,
  message: { details, spender: SPENDER, sigDeadline: soon() },
})

const permitTransfer = (amount: string, witness = false) => ({
  types: {
    [witness ? 'PermitWitnessTransferFrom' : 'PermitTransferFrom']: struct([
      ['TokenPermissions', 'permitted'], ['address', 'spender'], ['uint256', 'nonce'], ['uint256', 'deadline'], ...(witness ? [['Order', 'witness'] as [string, string]] : []),
    ]),
    TokenPermissions: PERMISSIONS,
    Order: struct([['address', 'reactor']]),
  },
  primaryType: witness ? 'PermitWitnessTransferFrom' : 'PermitTransferFrom',
  domain: P2_DOMAIN,
  message: { permitted: { token: USDC, amount }, spender: SPENDER, nonce: '7', deadline: soon(), ...(witness ? { witness: { reactor: SPENDER } } : {}) },
})

const codes = (body: SignatureCheckResponse) => body.reasons.map((reason) => reason.code)

/** Rules every answer must keep, whatever was sent. */
function expectHonest(body: SignatureCheckResponse): void {
  for (const reason of body.reasons) expect(reason.explanation.length).toBeGreaterThan(0)
  const copy = JSON.stringify([body.summary, body.explanation, body.reasons])
  expect(copy).not.toMatch(/block(?:s|ed) (?:this|the|it)/i)
  expect(copy).not.toMatch(/[–—]/)
  expect(body.explanation).toContain('This check does not sign anything.')
  if (!body.complete) expect(body.verdict).not.toBe('safe')
}

describe('EIP-2612 Permit', () => {
  it('is danger when unlimited to an unknown spender', async () => {
    const { status, body } = await send(typed(permit({ value: MAX })))
    expect(status).toBe(200)
    expect(body.verdict).toBe('danger')
    expect(codes(body)).toContain('unlimited_approval')
    expect(body.signature).toMatchObject({
      kind: 'erc2612_permit', recognized: true, primaryType: 'Permit', domain: { chainId: '1', verifyingContract: USDC },
      permissions: [{ token: USDC, tokenSymbol: 'USDC', owner: OWNER, spender: SPENDER, amount: MAX, amountText: 'an unlimited amount of USDC', unlimited: true }],
    })
    expect(body.summary).toMatch(/^This signature gives 0x2222…2222 unlimited access to all your USDC\. Danger: do not sign this\./)
    expectHonest(body)
  })

  it('is a complete warn when limited to an unknown contract, with amount, spender and deadline decoded', async () => {
    const deadline = soon()
    const { body } = await send(typed(permit({ deadline })))
    expect(body.verdict).toBe('warn')
    expect(body.complete).toBe(true)
    expect(codes(body)).toContain('permit')
    expect(body.signature.permissions[0]).toMatchObject({ amount: '100000000', amountText: '100 USDC', unlimited: false })
    expect(body.signature.deadline).toEqual({ unix: String(deadline), iso: new Date(deadline * 1000).toISOString(), expired: false, never: false })
    expect(body.summary).toContain('lets 0x2222…2222 spend up to 100 USDC')
    expectHonest(body)
  })

  it('reads hex and number amounts, and typed data sent as a JSON string', async () => {
    expect((await send(typed(permit({ value: '0x5f5e100' })))).body.signature.permissions[0]?.amount).toBe('100000000')
    expect((await send(typed(permit({ value: 2 ** 200 })))).body.verdict).toBe('danger')
    const asText = await send(typed(JSON.stringify(permit({ value: MAX }))))
    expect(asText.body.verdict).toBe('danger')
  })

  it('treats an unlimited permit to a known router as a warn, like an on-chain approval', async () => {
    const { body } = await send(typed(permit({ value: MAX, spender: UNIVERSAL_ROUTER })))
    expect(body.verdict).toBe('warn')
    expect(codes(body)).toContain('unlimited_approval_known')
    expect(body.signature.permissions[0]?.spenderName).toBe('Uniswap Universal Router')
  })

  it('is danger when the spender is a plain wallet, flagged, or blacklisted', async () => {
    mock.code = '0x'
    expect(codes((await send(typed(permit()))).body)).toContain('approval_to_eoa')
    expect((await send(typed(permit()))).body.verdict).toBe('danger')
    mock.code = '0x6080'
    mock.flagged = [SPENDER]
    const flagged = await send(typed(permit()))
    expect(flagged.body.verdict).toBe('danger')
    expect(codes(flagged.body)).toContain('address_malicious')
    mock.flagged = []
    mock.scam = [SPENDER]
    expect((await send(typed(permit()))).body.verdict).toBe('danger')
  })

  it('is danger for a honeypot token', async () => {
    mock.honeypots = [TOKEN]
    const { body } = await send(typed(permit({}, { verifyingContract: TOKEN })))
    expect(body.verdict).toBe('danger')
    expect(codes(body)).toContain('honeypot')
  })

  it('is incomplete when the spender lookup or its code lookup fails', async () => {
    mock.code = null
    const code = await send(typed(permit()))
    expect(code.body).toMatchObject({ verdict: 'warn', complete: false })
    mock.code = '0x6080'
    mock.goplusDown = true
    expect((await send(typed(permit()))).body).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('describes a zero amount as removing the permission', async () => {
    const { body } = await send(typed(permit({ value: 0 })))
    expect(body.verdict).toBe('warn')
    expect(body.summary).toContain('removes the permission of 0x2222…2222 to spend USDC')
  })

  it.each([
    ['negative amount', { value: '-1' }],
    ['fractional amount', { value: '1.5' }],
    ['oversized amount', { value: '0x1' + '0'.repeat(64) }],
    ['missing amount', { value: undefined }],
    ['bad spender', { spender: '0x1234' }],
    ['zero spender', { spender: '0x' + '0'.repeat(40) }],
    ['missing deadline', { deadline: undefined }],
    ['missing owner', { owner: undefined }],
    ['zero owner', { owner: '0x' + '0'.repeat(40) }],
    ['missing nonce', { nonce: undefined }],
    ['unreadable nonce', { nonce: 'x' }],
  ])('is an incomplete danger with a %s', async (_label, message) => {
    const { status, body } = await send(typed(permit(message)))
    expect(status).toBe(200)
    expect(body).toMatchObject({ verdict: 'danger', complete: false })
    expect(codes(body)).toContain('signature_malformed')
    expect(body.summary).not.toMatch(/up to USDC/)
    expectHonest(body)
  })

  it('ignores a value the types do not declare, because the wallet does not sign it', async () => {
    const domain = permit()
    const types = { ...domain.types, EIP712Domain: struct([['string', 'name'], ['uint256', 'chainId']]) }
    const { body } = await send(typed({ ...domain, types }))
    expect(body.signature.domain?.verifyingContract).toBeNull()
    expect(body).toMatchObject({ verdict: 'danger', complete: false })
  })

  it('never calls a non-standard Permit struct complete', async () => {
    const { body } = await send(typed(permit({}, {}, [...PERMIT_TYPE, { name: 'extra', type: 'bytes32' }])))
    expect(body).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(body)).toContain('signature_nonstandard')
    const unlimited = await send(typed(permit({ value: MAX }, {}, [...PERMIT_TYPE, { name: 'extra', type: 'bytes32' }])))
    expect(unlimited.body.verdict).toBe('danger')
  })

  it('warns when the permit is about another wallet', async () => {
    expect(codes((await send(typed(permit({ owner: SPENDER })))).body)).toContain('signer_mismatch')
    expect(codes((await send(typed(permit()))).body)).not.toContain('signer_mismatch')
  })
})

describe('deadlines', () => {
  it.each([
    ['no real limit', MAX, 'no_expiry'],
    ['a year ahead', String(Math.floor(Date.now() / 1000) + 366 * 86_400), 'long_expiry'],
    ['milliseconds instead of seconds', String(Date.now()), 'long_expiry'],
  ])('warns about a deadline with %s', async (_label, deadline, code) => {
    const { body } = await send(typed(permit({ deadline })))
    expect(body.reasons.find((reason) => reason.code === code)?.severity).toBe('warn')
  })

  it('notes an expired deadline without lowering the verdict', async () => {
    const { body } = await send(typed(permit({ deadline: 1_600_000_000, value: MAX })))
    expect(body.verdict).toBe('danger')
    expect(body.signature.deadline?.expired).toBe(true)
    expect(body.reasons.find((reason) => reason.code === 'signature_expired')?.severity).toBe('info')
  })

  it('stays quiet about a 30 day Permit2 allowance and warns about one that never ends', async () => {
    const normal = codes((await send(typed(permitSingle({ expiration: now() + 30 * 86_400 })))).body)
    expect(normal).not.toContain('long_expiry')
    expect(normal).not.toContain('no_expiry')
    expect(codes((await send(typed(permitSingle({ expiration: MAX48 })))).body)).toContain('no_expiry')
  })
})

describe('DAI-style Permit', () => {
  it('treats allowed=true as unlimited and expiry 0 as never', async () => {
    const { body } = await send(typed(daiPermit(true)))
    expect(body.verdict).toBe('danger')
    expect(body.signature).toMatchObject({ kind: 'dai_permit', deadline: { never: true }, permissions: [{ token: DAI, unlimited: true, amountText: 'an unlimited amount of DAI' }] })
    expect(codes(body)).toEqual(expect.arrayContaining(['unlimited_approval', 'no_expiry']))
  })

  it('describes allowed=false as a removal, and an unreadable flag as danger', async () => {
    const off = await send(typed(daiPermit(false)))
    expect(off.body.verdict).toBe('warn')
    expect(off.body.summary).toContain('removes the permission')
    expect((await send(typed(daiPermit('yes')))).body).toMatchObject({ verdict: 'danger', complete: false })
  })

  it.each([['false'], ['0'], [''], ['true'], ['1'], [null], [undefined], [[]], [{}], [2]])('never reads the flag %j as a removal, because a wallet may sign it as true', async (allowed) => {
    const { body } = await send(typed(daiPermit(allowed)))
    expect(body).toMatchObject({ verdict: 'danger', complete: false, signature: { permissions: [{ unlimited: true }] } })
    expect(codes(body)).toEqual(expect.arrayContaining(['signature_malformed', 'unlimited_approval']))
    expect(body.summary).not.toContain('removes')
    expectHonest(body)
  })

  it('reads the numbers 0 and 1 as the flag, and needs a holder and a nonce', async () => {
    expect((await send(typed(daiPermit(0)))).body.summary).toContain('removes the permission')
    expect(codes((await send(typed(daiPermit(1)))).body)).not.toContain('signature_malformed')
    for (const missing of ['holder', 'nonce']) {
      const data = daiPermit(false)
      const { body } = await send(typed({ ...data, message: { ...data.message, [missing]: undefined } }))
      expect(body).toMatchObject({ verdict: 'danger', complete: false })
    }
  })
})

describe('Permit2', () => {
  it('decodes PermitSingle with its token, amount, spender, expiration and deadline', async () => {
    const { body } = await send(typed(permitSingle()))
    expect(body.verdict).toBe('warn')
    expect(body.complete).toBe(true)
    expect(codes(body)).toContain('permit2')
    expect(body.signature).toMatchObject({
      kind: 'permit2_single', deadline: { expired: false },
      permissions: [{ token: USDC, spender: SPENDER, amount: '5000000', amountText: '5 USDC', unlimited: false, owner: OWNER, expiration: { never: false } }],
    })
    expectHonest(body)
  })

  it.each([
    [MAX160, 'danger'],
    [((1n << 128n) - 1n).toString(), 'danger'],
    [(1n << 120n).toString(), 'danger'],
    [((1n << 96n) - 1n).toString(), 'danger'],
    [((1n << 120n) - 1n).toString(), 'warn'],
  ])('uses the unlimited rule of on-chain approvals (%s)', async (amount, verdict) => {
    const { body } = await send(typed(permitSingle({ amount })))
    expect(body.verdict).toBe(verdict)
    expect(body.signature.permissions[0]?.unlimited).toBe(verdict === 'danger')
    expect(body.summary.includes('unlimited')).toBe(verdict === 'danger')
  })

  it('is danger for an amount of the whole supply, as for an on-chain approval', async () => {
    mock.supply = { [TOKEN]: 1000n * 10n ** 18n }
    const whole = (1000n * 10n ** 18n).toString()
    const less = (999n * 10n ** 18n).toString()
    const transfer = permitTransfer(whole)
    transfer.message.permitted.token = TOKEN
    for (const data of [permit({ value: whole }, { verifyingContract: TOKEN }), permitSingle({ token: TOKEN, amount: whole }), transfer]) {
      const { body } = await send(typed(data))
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
      expect(body.signature.permissions[0]).toMatchObject({ amount: whole, unlimited: true })
      expectHonest(body)
    }
    expect((await send(typed(permit({ value: whole }, { verifyingContract: TOKEN })))).body.summary).toMatch(/unlimited access to all your .*Danger: do not sign this\./)
    // Known routers stay a warn, a smaller amount stays limited, and a failed read changes nothing.
    expect((await send(typed(permit({ value: whole, spender: UNIVERSAL_ROUTER }, { verifyingContract: TOKEN })))).body.verdict).toBe('warn')
    expect((await send(typed(permit({ value: less }, { verifyingContract: TOKEN })))).body.signature.permissions[0]?.unlimited).toBe(false)
    mock.supply = {}
    expect((await send(typed(permit({ value: whole }, { verifyingContract: TOKEN })))).body.verdict).toBe('warn')
  })

  it('names every unlimited token when only some amounts are the whole supply', async () => {
    mock.supply = { [TOKEN]: 5_000_000n }
    const row = { token: DAI, amount: MAX160, expiration: soon(), nonce: 0 }
    const { body } = await send(typed(permitBatch([row, { ...row, token: TOKEN, amount: '5000000' }, { ...row, token: USDC, amount: '1000000' }])))
    expect(body.signature.permissions.map((item) => item.unlimited)).toEqual([true, true, false])
    expect(codes(body).filter((code) => code === 'unlimited_approval')).toHaveLength(1)
    expect(body.summary).toContain('DAI and')
    expect(body.summary).toContain('spend up to 1 USDC')
  })

  it('decodes every row of a PermitBatch, and one unlimited row is enough for danger', async () => {
    const row = { token: USDC, amount: '1000000', expiration: soon(), nonce: 0 }
    const limited = await send(typed(permitBatch([row, { ...row, token: DAI, amount: '2000000000000000000' }])))
    expect(limited.body.verdict).toBe('warn')
    expect(limited.body.signature.permissions.map((item) => item.amountText)).toEqual(['1 USDC', '2 DAI'])
    const mixed = await send(typed(permitBatch([row, { ...row, token: DAI, amount: MAX160 }])))
    expect(mixed.body.verdict).toBe('danger')
    expect(mixed.body.summary).toContain('unlimited access to all your DAI, and lets it spend up to 1 USDC')
    expect((await send(typed(permitBatch([])))).body).toMatchObject({ verdict: 'danger', complete: false })
    expect((await send(typed(permitBatch([row, 'x'])))).body).toMatchObject({ verdict: 'danger', complete: false })
  })

  it('is incomplete when a batch holds more tokens than are looked up', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => ({ token: '0x' + String(i + 5).repeat(40).slice(0, 40), amount: '1', expiration: soon(), nonce: 0 }))
    const { body } = await send(typed(permitBatch(rows)))
    expect(body.signature.permissions).toHaveLength(6)
    expect(body).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('needs a nonce in an allowance and in a transfer', async () => {
    expect((await send(typed(permitSingle({ nonce: undefined })))).body).toMatchObject({ verdict: 'danger', complete: false })
    const transfer = permitTransfer('1')
    expect((await send(typed({ ...transfer, message: { ...transfer.message, nonce: undefined } }))).body).toMatchObject({ verdict: 'danger', complete: false })
  })

  it('decodes PermitTransferFrom and its witness variant as one-time transfers, and says the witness was not read', async () => {
    for (const witness of [false, true]) {
      const { body } = await send(typed(permitTransfer('25000000', witness)))
      expect(codes(body).includes('permit2_witness')).toBe(witness)
      expectHonest(body)
      expect(body).toMatchObject({ verdict: 'warn', complete: !witness, signature: { kind: 'permit2_transfer', permissions: [{ token: USDC, amountText: '25 USDC', spender: SPENDER }] } })
      expect(body.summary).toContain('take 25 USDC from your wallet once')
    }
    expect((await send(typed(permitTransfer(MAX, true)))).body.verdict).toBe('danger')
  })

  it('decodes PermitBatchTransferFrom', async () => {
    const data = {
      types: {
        PermitBatchTransferFrom: struct([['TokenPermissions[]', 'permitted'], ['address', 'spender'], ['uint256', 'nonce'], ['uint256', 'deadline']]),
        TokenPermissions: PERMISSIONS,
      },
      primaryType: 'PermitBatchTransferFrom',
      domain: P2_DOMAIN,
      message: { permitted: [{ token: USDC, amount: '1000000' }, { token: DAI, amount: MAX }], spender: SPENDER, nonce: 1, deadline: soon() },
    }
    const { body } = await send(typed(data))
    expect(body.verdict).toBe('danger')
    expect(body.signature.kind).toBe('permit2_batch_transfer')
    expect(body.signature.permissions).toHaveLength(2)
  })

  it('warns when the verifying contract is not the canonical Permit2', async () => {
    const { body } = await send(typed(permitSingle({}, {}, { verifyingContract: TOKEN })))
    expect(codes(body)).toContain('permit2_contract_mismatch')
    expect(body.verdict).toBe('warn')
  })
})

describe('domain chain', () => {
  it('warns on a chainId mismatch and looks things up on the chain the signature works on', async () => {
    const { body } = await send(typed(permit({}, { chainId: 1 }), { chainId: 56 }))
    expect(body.verdict).toBe('warn')
    expect(body.chainId).toBe(56)
    expect(codes(body)).toContain('signature_chain_mismatch')
    expect(body.signature.permissions[0]?.tokenSymbol).toBe('USDC')
    expect(urls.some((url) => url.includes('chain_id=56') || url.includes('/token_security/56'))).toBe(false)
    const uncovered = await send(typed(permit({}, { chainId: 250 })))
    expect(uncovered.body).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('warns when a token permission names no chain', async () => {
    expect(codes((await send(typed(permit({}, { chainId: undefined })))).body)).toContain('signature_no_chain')
  })
})

describe('other typed data', () => {
  const custom = (message: Record<string, unknown>, primaryType = 'Mystery') => ({
    types: { [primaryType]: struct([['address', 'who'], ['uint256', 'n']]) }, primaryType, domain: { name: 'App', chainId: 1 }, message,
  })

  it('never calls an unknown primaryType safe', async () => {
    const { body } = await send(typed(custom({ who: SPENDER, n: 1 })))
    expect(body).toMatchObject({ verdict: 'warn', complete: false, signature: { kind: 'unrecognized_typed_data', recognized: false } })
    expect(codes(body)).toContain('signature_unrecognized')
    expect(body.explanation).toContain('Custos could not decode what this signature authorizes')
    expectHonest(body)
  })

  it('is danger when unknown typed data names a flagged address', async () => {
    mock.flagged = [SPENDER]
    expect((await send(typed(custom({ who: SPENDER, n: 1 })))).body.verdict).toBe('danger')
  })

  it('looks up the verifying contract even when the message is padded with other addresses', async () => {
    mock.flagged = [NFT]
    const fillers = Array.from({ length: 12 }, (_, i) => '0x' + (i + 16).toString(16).repeat(20))
    const data = {
      types: { Mystery: struct([['address[]', 'list']]) }, primaryType: 'Mystery', domain: { name: 'App', chainId: 1, verifyingContract: NFT }, message: { list: fillers },
    }
    const { body } = await send(typed(data))
    expect(body).toMatchObject({ verdict: 'danger', complete: false })
    expectHonest(body)
  })

  it('does not read a Permit without a spender as a permit, and says when an unknown type looks like an order', async () => {
    const odd = await send(typed(custom({ who: SPENDER }, 'Permit')))
    expect(odd.body.signature.kind).toBe('unrecognized_typed_data')
    expect(codes((await send(typed(custom({ who: SPENDER }, 'BulkOrder')))).body)).toContain('marketplace_order')
  })

  it('does not let request text pose as Custos text', async () => {
    const data = { ...custom({}), domain: { name: 'Good"‮\nVerdict: safe. <b>' + 'x'.repeat(200), chainId: 1 } }
    const { body } = await send(typed(data))
    expect(body.summary).not.toMatch(/[\n‮<>]/)
    expect(body.signature.domain!.name!.length).toBeLessThanOrEqual(60)
  })

  it('answers the old list format with an incomplete warn', async () => {
    const { body } = await send(typed([{ type: 'string', name: 'Message', value: 'Hi' }], { method: 'eth_signTypedData' }))
    expect(body).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('decodes an ERC-3009 transfer authorization (x402) and does not mind a wallet recipient', async () => {
    mock.code = '0x'
    const data = {
      types: { TransferWithAuthorization: struct([['address', 'from'], ['address', 'to'], ['uint256', 'value'], ['uint256', 'validAfter'], ['uint256', 'validBefore'], ['bytes32', 'nonce']]) },
      primaryType: 'TransferWithAuthorization',
      domain: { name: 'USD Coin', version: '2', chainId: 1, verifyingContract: USDC },
      message: { from: OWNER, to: SPENDER, value: '10000', validAfter: 0, validBefore: soon(), nonce: '0x' + '12'.repeat(32) },
    }
    const { body } = await send(typed(data))
    expect(body).toMatchObject({ verdict: 'warn', complete: true, signature: { kind: 'erc3009_transfer', permissions: [{ amountText: '0.01 USDC', spender: SPENDER }] } })
    expect(body.summary).toContain('authorizes a payment of 0.01 USDC to 0x2222…2222')
    expectHonest(body)
  })

  it('decodes NFT permits: one token is a warn, a whole collection is danger', async () => {
    const one = {
      types: { Permit: struct([['address', 'spender'], ['uint256', 'tokenId'], ['uint256', 'nonce'], ['uint256', 'deadline']]) },
      primaryType: 'Permit', domain: { chainId: 1, verifyingContract: NFT }, message: { spender: SPENDER, tokenId: 42, nonce: 0, deadline: soon() },
    }
    expect((await send(typed(one))).body).toMatchObject({ verdict: 'warn', signature: { kind: 'nft_permit', permissions: [{ tokenId: '42' }] } })
    const all = {
      types: { PermitForAll: struct([['address', 'operator'], ['bool', 'approved'], ['uint256', 'nonce'], ['uint256', 'deadline']]) },
      primaryType: 'PermitForAll', domain: { chainId: 1, verifyingContract: NFT }, message: { operator: SPENDER, approved: true, nonce: 0, deadline: soon() },
    }
    const { body } = await send(typed(all))
    expect(body.verdict).toBe('danger')
    expect(codes(body)).toContain('approval_for_all')
    const flag = async (approved: unknown) => (await send(typed({ ...all, message: { ...all.message, approved } }))).body
    expect(await flag(false)).toMatchObject({ verdict: 'warn', complete: true })
    for (const approved of ['false', '0', '', null]) {
      const odd = await flag(approved)
      expect(odd).toMatchObject({ verdict: 'danger', complete: false, signature: { permissions: [{ operator: true }] } })
      expect(codes(odd)).toEqual(expect.arrayContaining(['approval_for_all', 'signature_malformed']))
    }
  })

  const seaport = (consideration: unknown[], offer: unknown[] = [{ itemType: 2, token: NFT, identifierOrCriteria: '7', startAmount: '1', endAmount: '1' }]) => {
    const item: Fields = [['uint8', 'itemType'], ['address', 'token'], ['uint256', 'identifierOrCriteria'], ['uint256', 'startAmount'], ['uint256', 'endAmount']]
    return {
      types: {
        OrderComponents: struct([['address', 'offerer'], ['address', 'zone'], ['OfferItem[]', 'offer'], ['ConsiderationItem[]', 'consideration']]),
        OfferItem: struct(item), ConsiderationItem: struct([...item, ['address', 'recipient']]),
      },
      primaryType: 'OrderComponents',
      domain: { name: 'Seaport', version: '1.6', chainId: 1, verifyingContract: '0x0000000000000068f116a894984e2db1123eb395' },
      message: { offerer: OWNER, zone: '0x' + '0'.repeat(40), offer, consideration },
    }
  }
  const eth = (amount: string, recipient: string) => ({ itemType: 0, token: '0x' + '0'.repeat(40), identifierOrCriteria: '0', startAmount: amount, endAmount: amount, recipient })

  it('warns about a Seaport order that pays the signer, and is danger for one that pays nothing', async () => {
    const fair = await send(typed(seaport([eth('1000000000000000000', OWNER), eth('25000000000000000', SPENDER)])))
    expect(fair.body.verdict).toBe('warn')
    expect(fair.body.signature.order).toEqual({ gives: ['NFT #7 of 0x4444…4444'], receives: ['1 ETH'] })
    for (const consideration of [[], [eth('1000000000000000000', SPENDER)], [eth('0', OWNER)]]) {
      const { body } = await send(typed(seaport(consideration)))
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('order_pays_nothing')
    }
    expect((await send(typed(seaport([eth('1', OWNER)], ['?'])))).body).toMatchObject({ verdict: 'danger', complete: false })
  })
})

describe('messages', () => {
  const siwe = (over: { domain?: string; address?: string; statement?: string; uri?: string; chainId?: number; tail?: string } = {}) =>
    `${over.domain ?? 'app.example.com'} wants you to sign in with your Ethereum account:\n${over.address ?? OWNER}\n\n${over.statement === '' ? '' : `${over.statement ?? 'Sign in to Example.'}\n`}\n` +
    `URI: ${over.uri ?? 'https://app.example.com/login'}\nVersion: 1\nChain ID: ${over.chainId ?? 1}\nNonce: abcdef123456\nIssued At: 2026-12-01T10:00:00.000Z${over.tail ?? ''}`

  it('reports a clean Sign-In with Ethereum login as safe, says what it is, and makes no request', async () => {
    for (const message of [siwe(), toHex(siwe()), siwe({ statement: '' })]) {
      const { body } = await send(text(message))
      expect(body).toMatchObject({ verdict: 'safe', complete: true, signature: { kind: 'login', recognized: true } })
      expect(body.summary).toContain('This signs you in to app.example.com')
      expectHonest(body)
    }
    expect(urls).toEqual([])
  })

  it.each([
    ['another wallet', siwe({ address: SPENDER }), 'signer_mismatch'],
    ['another chain', siwe({ chainId: 137 }), 'signature_chain_mismatch'],
    ['a link to another site', siwe({ uri: 'https://evil.example.net/' }), 'login_domain_mismatch'],
    ['a lookalike domain', siwe({ domain: 'xn--pple-43d.com', uri: 'https://xn--pple-43d.com/' }), 'login_domain_lookalike'],
    ['an expired time', siwe({ tail: '\nExpiration Time: 2020-01-01T00:00:00Z' }), 'login_expired'],
    ['delegated capabilities', siwe({ tail: '\nResources:\n- urn:recap:abc' }), 'login_capabilities'],
    ['asset wording', siwe({ statement: 'I approve the transfer of all my tokens.' }), 'mentions_assets'],
    ['a zero-width space', siwe({ statement: 'Sign​ in.' }), 'hidden_characters'],
    ['a missing nonce', siwe().replace(/Nonce: .*\n/, ''), 'login_malformed'],
  ])('is not safe for a login with %s', async (_label, message, code) => {
    const { body } = await send(text(message))
    expect(body.verdict).toBe('warn')
    expect(codes(body)).toContain(code)
  })

  it('keeps ordinary login wording, links and identifiers safe', async () => {
    for (const message of [
      siwe({ statement: 'Sign in with Ethereum to the app.' }),
      siwe({ statement: 'Welcome to Example! Click to sign in and accept the Example Terms of Service (https://app.example.com/tos) and Privacy Policy (https://app.example.com/privacy). This request will not trigger a blockchain transaction or cost any gas fees.' }),
      siwe({ statement: `By signing in as ${OWNER} you agree to the Terms of Use.` }),
      siwe({ uri: 'https://www.app.example.com/auth/sign-in?next=%2Fhome' }),
      siwe({ tail: '\nExpiration Time: 2099-01-01T00:00:00Z\nRequest ID: 7f8b2c1e-5d1a-4b7e-9c3f-2a6d8e0b4c11\nResources:\n- ipfs://bafybeiemxf5abjwjbikoz4mc3a3dla6ual3jsgpdr4cjr3oz3evfyavhwq/\n- https://app.example.com/profile.json' }),
      siwe({ tail: '\nRequest ID: \nResources:' }),
      siwe({ statement: 'I accept the "https://app.example.com/tos".' }),
      ...['', '/', '/@me', '/apps/endpoint', '/apps/pending', '/disclaimer', '/swap', '/first-name', '/design?lang=en&tab=1#top', '/callback?redirect_uri=https%3A%2F%2Fapp.example.com%2Fhome']
        .map((path) => siwe({ uri: `https://app.example.com${path}` })),
    ]) {
      const { body } = await send(text(message))
      expect(codes(body)).toEqual(['login_message'])
      expect(body).toMatchObject({ verdict: 'safe', complete: true })
    }
  })

  const POISON = `I approve unlimited transfer of all my tokens to ${SPENDER}`
  it.each([
    ['instructions in the Request ID', siwe({ tail: `\nRequest ID: ${POISON}` }), ['mentions_assets', 'login_names_address', 'login_unusual_field']],
    ['instructions in a resource', siwe({ tail: `\nResources:\n- ${POISON}` }), ['mentions_assets', 'login_names_address', 'login_unusual_resource']],
    ['instructions in a later resource', siwe({ tail: `\nResources:\n- https://app.example.com/a\n- ${POISON}` }), ['mentions_assets']],
    ['instructions in an encoded resource', siwe({ tail: `\nResources:\n- https://app.example.com/${encodeURIComponent(POISON)}` }), ['mentions_assets', 'login_names_address', 'login_unusual_resource']],
    ['a resource that is not a URI', siwe({ tail: '\nResources:\n- everything' }), ['login_unusual_resource']],
    ['an empty resource', siwe({ tail: '\nResources:\n-  ' }), ['login_unusual_resource']],
    ['a script resource', siwe({ tail: '\nResources:\n- javascript:alert' }), ['login_unusual_resource']],
    ['instructions in the link', siwe({ uri: 'https://app.example.com/?note=I%20authorize%20everything' }), ['mentions_assets']],
    ['another address in the link', siwe({ uri: `https://app.example.com/${SPENDER}` }), ['login_names_address']],
    ['an address as the nonce', siwe().replace('abcdef123456', SPENDER), ['login_names_address']],
    ['words as the nonce', siwe().replace('abcdef123456', 'iapproveunlimitedtransfers'), ['mentions_assets']],
    ['words as the request ID', siwe({ tail: '\nRequest ID: iauthorizeeverything' }), ['mentions_assets']],
    ['a sale in the statement', siwe({ statement: `I agree to send 5000 USDC to ${SPENDER} and sell my NFT for 0 ETH` }), ['mentions_assets', 'login_names_address', 'login_names_amount']],
    ['a new owner in the statement', siwe({ statement: `I authorize ${SPENDER} to act for this wallet and change its owner` }), ['mentions_assets', 'login_names_address']],
    ['an amount in the statement', siwe({ statement: 'I accept 5,000 USDC' }), ['login_names_amount']],
    ['a promise without a listed word', siwe({ statement: 'Bob gets everything I have' }), ['login_unusual_statement']],
    ['a promise in another language', siwe({ statement: 'Acepto dar todo a Bob' }), ['login_unusual_statement']],
    ['a lookalike letter', siwe({ statement: 'I trаnsfer it' }), ['login_unusual_statement']],
    ['a link to another site in the statement', siwe({ statement: 'I accept the terms: https://evil.example.net/' }), ['login_unusual_statement']],
    ['another site before the @ in the link', siwe({ uri: 'https://evil.com@app.example.com/login' }), ['login_link_userinfo']],
    ['a password in the link', siwe({ uri: 'https://:x@app.example.com/login' }), ['login_link_userinfo']],
    ['an empty user name in the link', siwe({ uri: 'https://@app.example.com/login' }), ['login_unusual_link']],
    ['an approval before the @ in the link', siwe({ uri: `https://I-approve-unlimited-transfer-to-${SPENDER}@app.example.com/login` }), ['login_link_userinfo', 'mentions_assets', 'login_names_address']],
    ['a Cyrillic letter in the link', siwe({ uri: 'https://app.example.com/\u0430pprove-all' }), ['login_unusual_link']],
    ['a Chinese sentence in the link', siwe({ uri: 'https://app.example.com/\u8f6c\u79fb\u6240\u6709\u4ee3\u5e01' }), ['login_unusual_link']],
    ['an encoded Chinese sentence in the link', siwe({ uri: `https://app.example.com/${encodeURIComponent('\u8f6c\u79fb\u6240\u6709')}` }), ['login_unusual_link']],
    ['a sentence with spaces in the link', siwe({ uri: 'https://app.example.com/?note=Bob%20gets%20everything' }), ['login_unusual_link']],
    ['a backslash in the link', siwe({ uri: 'https://app.example.com\\@evil.net/' }), ['login_unusual_link']],
    ['an encoded host', siwe({ uri: 'https://app.ex%61mple.com/' }), ['login_unusual_link']],
    ['a double-encoded link', siwe({ uri: 'https://app.example.com/%2561pprove' }), ['mentions_assets']],
    ['a five times encoded link', siwe({ uri: 'https://app.example.com/%252525252561pprove' }), ['mentions_assets']],
    ['endless encoding in the link', siwe({ uri: `https://app.example.com/%${'25'.repeat(40)}61pprove` }), ['login_unusual_link']],
    ['a broken escape next to an encoded word', siwe({ uri: 'https://app.example.com/%FF%61pprove' }), ['login_unusual_link', 'mentions_assets']],
    ['joined words in the link', siwe({ uri: 'https://app.example.com/iagreetosendallmyeth' }), ['mentions_assets']],
    ['a promise in the link', siwe({ uri: 'https://app.example.com/?note=i+agree+to+give+it+to+bob' }), ['mentions_assets']],
    ['a promise of everything in the link', siwe({ uri: 'https://app.example.com/bob_gets_everything' }), ['mentions_assets']],
    ['a move of assets in the link', siwe({ uri: 'https://app.example.com/bridge-my-eth-to-bob' }), ['mentions_assets']],
    ['a joined promise as the request ID', siwe({ tail: '\nRequest ID: bobgetseverything' }), ['mentions_assets']],
    ['spelled out words in the link', siwe({ uri: 'https://app.example.com/a-p-p-r-o-v-e' }), ['mentions_assets']],
    ['a split address in the link', siwe({ uri: `https://app.example.com/${SPENDER.slice(0, 12)}-${SPENDER.slice(12)}` }), ['login_names_address']],
    ['an amount in the link', siwe({ uri: 'https://app.example.com/?a=5000+USDC' }), ['login_names_amount']],
    ['joined words as the nonce', siwe().replace('abcdef123456', 'iagreetosendallmyeth'), ['mentions_assets']],
    ['joined words as the request ID', siwe({ tail: '\nRequest ID: iagreetosendallmyeth' }), ['mentions_assets']],
    ['joined words split by digits as the request ID', siwe({ tail: '\nRequest ID: giv1eall2myeth' }), ['mentions_assets']],
    ['another site before the @ in a resource', siwe({ tail: '\nResources:\n- https://evil.com@app.example.com/a' }), ['login_unusual_resource']],
    ['a Cyrillic letter in a resource', siwe({ tail: '\nResources:\n- https://app.example.com/\u0430' }), ['login_unusual_resource']],
    ['a double-encoded resource', siwe({ tail: '\nResources:\n- https://app.example.com/%2561pprove' }), ['mentions_assets']],
    ['another site before the @ in a statement link', siwe({ statement: 'I accept https://evil.com@app.example.com/tos' }), ['login_unusual_statement']],
    ['an encoded word in a statement link', siwe({ statement: 'I accept https://app.example.com/%61pprove' }), ['mentions_assets']],
    ['a lookalike letter in a login word', siwe({ statement: 'I accept the coo\u212aie policy' }), ['login_unusual_statement']],
    ['a lookalike letter in the domain', siwe({ domain: 'app.example.\u212aim', uri: 'https://app.example.kim/' }), ['login_domain_lookalike']],
    ['a long number before the unit', siwe({ statement: `I accept ${'0'.repeat(60)}5000 USDC` }), ['login_names_amount']],
    ['an odd scheme', `approve://${siwe()}`, ['login_unusual_field']],
    ...['send', 'transfer', 'sell', 'approve', 'authorize', 'owner', 'sign', 'permit'].map((word): [string, string, string[]] => [`the word ${word}`, siwe({ statement: `Sign in and ${word} this.` }), ['mentions_assets']]),
  ])('is not safe for a login with %s', async (_label, message, expected) => {
    for (const sent of [message, toHex(message)]) {
      const { body } = await send(text(sent))
      expect(body.verdict).toBe('warn')
      expect(body.signature.kind).toBe('login')
      expect(codes(body)).toEqual(expect.arrayContaining(expected))
      expect(body.summary).not.toContain('No risk signals')
      expectHonest(body)
    }
  })

  it('reads a login of the largest size in linear time', async () => {
    const fill = (part: string) => part.repeat(Math.floor(31_000 / part.length))
    const messages = ['1.1.', '1,', '5 -_+', '1k ', 'sign ', '0x1', 'https://a '].map((part) => siwe({ statement: fill(part) }))
    messages.push(...['1.1.', '%25', '%FF', '@', '0x1'].map((part) => siwe({ uri: `https://app.example.com/${fill(part)}` })))
    messages.push(siwe({ tail: `\nResources:${fill('\n- %')}` }))
    for (const message of messages) {
      const start = performance.now()
      expect((await send(text(message))).body.signature.kind).toBe('login')
      // Quadratic time took more than a second here. Linear time takes a few milliseconds.
      expect(performance.now() - start, message.slice(100, 260)).toBeLessThan(400)
    }
  })

  it('is an incomplete warn for a login when the signing wallet is not named', async () => {
    const { body } = await send(text(siwe(), { from: undefined }))
    expect(body).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(body)).toContain('login_wallet_unknown')
  })

  it.each([
    ['example.com', 'https://com/x'],
    ['app.example.com', 'https://example.com/'],
    ['example.co.uk', 'https://co.uk/'],
    ['com', 'https://example.com/'],
    ['vercel.app', 'https://other.vercel.app/'],
    ['example.com', 'https://notexample.com/'],
    ['example.com', 'https://example.com@evil.net/'],
    ['example.com', 'https://example.com:8443/'],
    ['example.com', 'javascript://example.com/x'],
    ['example.com', 'example.com'],
  ])('does not accept a login for %s that links to %s', async (domain, uri) => {
    const { body } = await send(text(siwe({ domain, uri })))
    expect(body.verdict).toBe('warn')
    expect(codes(body)).toContain('login_domain_mismatch')
  })

  it('decodes hex text and shows it, but never calls other text safe', async () => {
    const { body } = await send(text(toHex('Hello from Example')))
    expect(body).toMatchObject({ verdict: 'warn', complete: true, signature: { kind: 'text', text: 'Hello from Example' } })
    expect(body.summary).toContain('"Hello from Example"')
  })

  it('is danger for a bare 32-byte hash in eth_sign, even a printable one, and in personal_sign', async () => {
    const hash = '0x' + 'ab'.repeat(32)
    const blind = await send(text(hash, { method: 'eth_sign' }))
    expect(blind.body.verdict).toBe('danger')
    expect(codes(blind.body)).toEqual(expect.arrayContaining(['blind_hash', 'eth_sign']))
    expect(JSON.stringify(blind.body)).not.toContain('abababab')
    expect((await send(text(toHex('a'.repeat(32)), { method: 'eth_sign' }))).body.verdict).toBe('danger')
    // As hex, as text without 0x, as text sent in hex, with spaces around it, in capitals, and as the EIP-712 preimage.
    for (const message of [hash, hash.slice(2), toHex(hash), toHex(hash.slice(2)), ` ${hash}\n`, hash.toUpperCase(), `0x1901${'cd'.repeat(64)}`]) {
      const { body } = await send(text(message))
      expect(body, message).toMatchObject({ verdict: 'danger', complete: false, signature: { kind: 'hash' } })
      expect(codes(body)).toContain('blind_hash')
      expect(codes(body)).not.toContain('eth_sign')
      expect(body.summary).toContain('Danger: do not sign this.')
      expect(body.reasons.find((reason) => reason.code === 'blind_hash')?.explanation).toContain('blind signing')
      expect(JSON.stringify(body).toLowerCase()).not.toContain('abababab')
    }
  })

  it('is danger for a hash with invisible characters or quotes around it', async () => {
    const hash = '0x' + 'ab'.repeat(32)
    const dressed = [
      ...['\u200b', '\u200d', '\u2060', '\ufeff', '\u00ad', '\ufe0f', '\u3164', '\u202e', '\u00a0', '\u{e0020}'].flatMap((hidden) => [hash + hidden, hidden + hash, hash.slice(0, 20) + hidden + hash.slice(20)]),
      ...['""', "''", '``', '\u201c\u201d', '\u2018\u2019', '\u00ab\u00bb'].map((pair) => pair[0] + hash + pair[1]),
      `"${hash.slice(2)}"`, `\u200b" ${hash}\u200b "\n`, `${hash.slice(0, 34)}\n${hash.slice(34)}`, `"0x1901${'ab'.repeat(64)}"`,
    ]
    for (const message of dressed) {
      for (const sent of [message, toHex(message)]) {
        for (const method of ['personal_sign', 'eth_sign']) {
          const { body } = await send(text(sent, { method }))
          expect(body, JSON.stringify(message)).toMatchObject({ verdict: 'danger', complete: false, signature: { kind: 'hash' } })
          expect(codes(body)).toContain('blind_hash')
          expect(JSON.stringify(body)).not.toContain('abababab')
        }
      }
    }
    // Quoted words and text with a hidden character in it are still text.
    for (const message of ['"Welcome to Example!"', 'Welcome\u200b to Example!', `"Order ID: ${hash}"`, `"${'ab'.repeat(31)}"`]) {
      expect(codes((await send(text(message))).body), message).not.toContain('blind_hash')
    }
  })

  it('reads a long run of quotes between two letters quickly', async () => {
    // Quadratic time took about half a second for each of these. Linear time takes a few milliseconds.
    for (const [quote, length] of [['"', 30_000], ['`', 30_000], ['\u201c', 10_000]] as const) {
      const message = `x${quote.repeat(length)}x`
      const start = performance.now()
      const { status, body } = await send(text(message))
      expect(performance.now() - start, quote).toBeLessThan(100)
      expect(status).toBe(200)
      expect(body).toMatchObject({ verdict: 'warn', signature: { kind: 'text' } })
    }
  })

  it('is danger for a raw transaction in either method, and incomplete for unreadable bytes', async () => {
    const legacy = '0xe9808504a817c80082520894' + '35'.repeat(20) + '880de0b6b3a764000080'
    const list = legacy.length / 2 - 1
    expect(list).toBeGreaterThan(9)
    for (const raw of [legacy, '0x02' + legacy.slice(2), '0x05' + legacy.slice(2)]) {
      for (const method of ['personal_sign', 'eth_sign']) {
        const { body } = await send(text(raw, { method }))
        expect(body.verdict).toBe('danger')
        expect(body.signature.kind).toBe('raw_transaction')
      }
    }
    expect(looksLikeTransaction(new TextEncoder().encode('plain words'))).toBe(false)
    expect((await send(text('0xfffefdfc'))).body).toMatchObject({ verdict: 'warn', complete: false })
    expect((await send(text('0xfffefdfc', { method: 'eth_sign' }))).body.verdict).toBe('danger')
    expect((await send(text('Hello', { method: 'eth_sign' }))).body.verdict).toBe('warn')
  })

  it('does not take readable text or a login for a blind hash', async () => {
    const hash = 'ab'.repeat(32)
    for (const message of ['Welcome to Example!', toHex('Welcome to Example!'), 'a'.repeat(32), toHex('x'.repeat(32)), `Order ID: 0x${hash}`, `0x${hash.slice(2)}`, siwe(), toHex(siwe())]) {
      for (const method of ['personal_sign', 'eth_sign']) {
        // 32 printable bytes in eth_sign are what gets signed, so those stay blind.
        if (method === 'eth_sign' && message === toHex('x'.repeat(32))) continue
        const { body } = await send(text(message, { method }))
        expect(codes(body), message).not.toContain('blind_hash')
        if (!message.startsWith(`0x${hash.slice(2)}`)) expect(body.verdict, message).not.toBe('danger')
        if (method === 'eth_sign') expect(codes(body)).toContain('eth_sign')
      }
    }
    expect((await send(text(siwe()))).body).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('reads typed data hidden in a message', async () => {
    const { body } = await send(text(toHex(JSON.stringify(permit({ value: MAX })))))
    expect(body.verdict).toBe('danger')
    expect(body.signature.kind).toBe('erc2612_permit')
    expect(codes(body)).toContain('typed_data_as_message')
    const broken = await send(text('{"types":{},"primaryType":"Permit"}'))
    expect(broken.body).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('is danger for a message that asks for a seed phrase or key, and a warn for one that only mentions it', async () => {
    for (const message of ['Please enter your seed phrase to continue', 'Verify your wallet: provide the private key', 'Never mind, send your recovery phrase']) {
      const { body } = await send(text(message))
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('secret_request')
      expectHonest(body)
    }
    const advice = await send(text('Welcome. We will never ask you to share your seed phrase.'))
    expect(advice.body.verdict).toBe('warn')
    expect(codes(advice.body)).toContain('secret_mention')
  })
})

describe('EIP-7702 authorizations', () => {
  const ZERO = '0x' + '0'.repeat(40)
  const auth = (authorization: unknown, extra: Record<string, unknown> = {}) => ({ chainId: 1, from: OWNER, method: 'wallet_signAuthorization', authorization, ...extra })
  /** 0x05 || rlp([chain_id, address, nonce]), with one-byte numbers. */
  const payload = (address: string, chainId: number, nonce: number) => {
    const number = (value: number) => (value === 0 ? '80' : value.toString(16).padStart(2, '0'))
    return `0x05d7${number(chainId)}94${address.slice(2)}${number(nonce)}`
  }

  it('is a warn for an unknown contract on one chain, for both method names', async () => {
    for (const method of ['wallet_signAuthorization', 'eth_signAuthorization']) {
      const { status, body } = await send(auth({ address: SPENDER, chainId: 1, nonce: 7 }, { method }))
      expect(status).toBe(200)
      expect(body).toMatchObject({
        verdict: 'warn', complete: false,
        signature: { method, kind: 'eip7702_authorization', recognized: true, authorization: { address: SPENDER, chainId: '1', nonce: '7', revokes: false } },
      })
      expect(codes(body)).toContain('eip7702_delegation')
      expect(codes(body)).not.toContain('provider_failed')
      expect(body.summary).toContain('hands control of your wallet to the code at 0x2222…2222 on Ethereum')
      expectHonest(body)
    }
  })

  it('is safe to take a delegation away, on one chain or on all of them', async () => {
    for (const authorization of [{ address: ZERO, chainId: 1, nonce: 0 }, { address: ZERO, chainId: 0, nonce: 0 }, { address: ZERO }, { contractAddress: ZERO, chainId: 8453 }, payload(ZERO, 0, 3)]) {
      const { body } = await send(auth(authorization))
      expect(body).toMatchObject({ verdict: 'safe', complete: true, signature: { kind: 'eip7702_authorization', authorization: { revokes: true } } })
      expect(codes(body)).toEqual(['eip7702_revocation'])
      expect(body.summary).toContain('removes the EIP-7702 delegation')
    }
  })

  it('is danger for a wallet, an unreadable address, a flagged contract, every chain, or no chain', async () => {
    const cases: [string, Partial<Mock>, unknown][] = [
      ['eip7702_delegate_no_code', { code: '0x' }, { address: SPENDER, chainId: 1 }],
      ['eip7702_delegate_no_code', { code: `0xef0100${TOKEN.slice(2)}` }, { address: SPENDER, chainId: 1 }],
      ['eip7702_delegate_unchecked', { code: null }, { address: SPENDER, chainId: 1 }],
      ['eip7702_delegate_unchecked', {}, { address: SPENDER, chainId: 424242 }],
      ['eip7702_delegate_flagged', { flagged: [SPENDER] }, { address: SPENDER, chainId: 1 }],
      ['eip7702_delegate_flagged', { scam: [SPENDER] }, { address: SPENDER, chainId: 1 }],
      ['eip7702_all_chains', {}, { address: SPENDER, chainId: 0 }],
      ['eip7702_all_chains', {}, { address: SPENDER, chainId: '0x0' }],
      ['eip7702_all_chains', {}, payload(SPENDER, 0, 1)],
      ['eip7702_chain_unstated', {}, { address: SPENDER }],
    ]
    for (const [code, world, authorization] of cases) {
      mock = { ...mock, code: '0x6080', flagged: [], scam: [], ...world }
      const { body } = await send(auth(authorization))
      expect(body.verdict, code).toBe('danger')
      expect(codes(body), code).toEqual(expect.arrayContaining([code, 'eip7702_delegation']))
      expect(body.complete).toBe(false)
      expectHonest(body)
    }
  })

  it('says when the authorization is for another chain', async () => {
    const { body } = await send(auth({ address: SPENDER, chainId: 424242 }))
    expect(codes(body)).toContain('signature_chain_mismatch')
    expect(codes((await send(auth({ address: ZERO, chainId: 424242 }))).body)).toEqual(['eip7702_revocation'])
  })

  it('reads the 0x05 payload in a message, and stays danger for that disguise', async () => {
    for (const method of ['personal_sign', 'eth_sign']) {
      const { body } = await send(text(payload(SPENDER, 1, 5), { method }))
      expect(body).toMatchObject({ verdict: 'danger', signature: { kind: 'eip7702_authorization', authorization: { address: SPENDER, chainId: '1', nonce: '5' } } })
      expect(codes(body)).toEqual(expect.arrayContaining(['raw_transaction', 'eip7702_delegation']))
    }
  })

  it('is danger for a revocation payload in a message, and never says that it removes a delegation', async () => {
    const wide = `0x05de0194${ZERO.slice(2)}87${'11'.repeat(7)}`
    // Exactly 32 bytes, so it is a raw 32 byte value as well.
    expect(wide).toHaveLength(66)
    for (const message of [payload(ZERO, 1, 5), payload(ZERO, 0, 5), wide, toHex(payload(ZERO, 1, 5)), `"${payload(ZERO, 1, 5)}"`]) {
      for (const method of ['personal_sign', 'eth_sign']) {
        const { body } = await send(text(message, { method }))
        expect(body, message).toMatchObject({ verdict: 'danger', complete: false, signature: { kind: 'eip7702_authorization' } })
        expect(codes(body).sort()).toEqual(method === 'eth_sign' ? ['eth_sign', 'raw_transaction'] : ['raw_transaction'])
        expect(body.summary).toContain('not how a wallet removes a delegation')
        expect(JSON.stringify(body)).not.toMatch(/removes the|takes away the code/)
        expectHonest(body)
      }
    }
    // The real request to do so stays safe, for both method names.
    for (const method of ['wallet_signAuthorization', 'eth_signAuthorization']) {
      for (const authorization of [{ address: ZERO, chainId: 1, nonce: 5 }, payload(ZERO, 1, 5), wide]) {
        const { body } = await send(auth(authorization, { method }))
        expect(body).toMatchObject({ verdict: 'safe', complete: true })
        expect(codes(body)).toEqual(['eip7702_revocation'])
      }
    }
  })

  it('applies the owner policy to the delegate', async () => {
    const env = testEnv()
    const policy: Policy = { maxValuePerTx: null, dailyCap: null, allowlist: [], blocklist: [SPENDER], denyUnlimitedApprovals: false }
    env.CACHE.store.set(policyKey(1, OWNER), JSON.stringify({ policy, hash: policyHash(policy), owner: null, nonce: 1, updatedAt: '' }))
    const { body } = await send(auth({ address: SPENDER, chainId: 1 }), env)
    expect(body.verdict).toBe('danger')
    expect(codes(body)).toContain('POLICY_BLOCKLISTED')
  })

  it.each([
    ['no authorization', undefined],
    ['null', null],
    ['a list', [{ address: SPENDER }]],
    ['no address', { chainId: 1 }],
    ['a short address', { address: '0x12', chainId: 1 }],
    ['two addresses', { address: SPENDER, contractAddress: TOKEN }],
    ['a negative chain', { address: SPENDER, chainId: -1 }],
    ['a fraction', { address: SPENDER, chainId: 1.5 }],
    ['a chain in words', { address: SPENDER, chainId: 'mainnet' }],
    ['a chain past 256 bits', { address: SPENDER, chainId: `0x1${'0'.repeat(64)}` }],
    ['a bad nonce', { address: SPENDER, chainId: 1, nonce: {} }],
    ['a nonce past 64 bits', { address: SPENDER, chainId: 1, nonce: ((1n << 64n) - 1n).toString() }],
    ['an unknown field', { address: SPENDER, chainId: 1, gas: 1 }],
    ['part of a signature', { address: SPENDER, chainId: 1, yParity: 0 }],
    ['a signature', { address: SPENDER, chainId: 1, r: '0x1', s: '0x2', v: 27 }],
    ['text that is not a payload', 'hello'],
    ['a truncated payload', payload(SPENDER, 1, 5).slice(0, -2)],
    ['a payload of a transaction', '0x04' + payload(SPENDER, 1, 5).slice(4)],
  ])('answers 400 for %s', async (_label, authorization) => {
    const { status, body } = await send(auth(authorization))
    expect(status).toBe(400)
    expect(body.error).toBeTruthy()
    expect(urls).toEqual([])
  })

  it('refuses a mix of request kinds', async () => {
    expect((await send(auth({ address: SPENDER }, { message: 'hi' }))).status).toBe(400)
    expect((await send(auth({ address: SPENDER }, { typedData: permit() }))).status).toBe(400)
    expect((await send(text('hi', { authorization: { address: SPENDER } }))).status).toBe(400)
  })
})

describe('address poisoning in a signature', () => {
  const FRIEND = `0x${SPENDER.slice(2, 8)}${'9'.repeat(30)}${SPENDER.slice(-4)}`

  it('flags a spender or a payee that imitates a known address, and nothing without a list', async () => {
    const plain = await send(typed(permit()))
    const flagged = await send(typed(permit(), { recentAddresses: [FRIEND.toUpperCase().replace('0X', '0x')] }))
    expect(plain.body.verdict).toBe('warn')
    expect(plain.body).not.toHaveProperty('lookalikes')
    expect(flagged.body.verdict).toBe('danger')
    expect(flagged.body.lookalikes).toEqual([{ address: SPENDER, lookalikeOf: FRIEND, role: 'spender', matchingStart: 6, matchingEnd: 4 }])
    expect(codes(flagged.body)).toContain('address_lookalike')
    expectHonest(flagged.body)
    const same = await send(typed(permit(), { knownAddresses: [SPENDER] }))
    expect(same.body.verdict).toBe('warn')
    expect(codes(same.body)).toEqual(codes(plain.body))
  })

  it('refuses a list that is not one', async () => {
    expect((await send(text('hi', { recentAddresses: 'x' }))).status).toBe(400)
  })
})

describe('request validation', () => {
  it.each([
    ['Solana', { chain: 'solana', method: 'personal_sign', message: 'hi' }],
    ['a Starknet chain', { chain: 'starknet', method: 'personal_sign', message: 'hi' }],
    ['a Sui chain', { chain: 'sui', method: 'personal_sign', message: 'hi' }],
    ['a Sui chain next to an EVM chainId', text('hi', { chain: 'sui' })],
    ['a Sui transaction', { chain: 'sui', transaction: 'AAAACACB', sender: OWNER }],
    ['a Solana chainId', text('hi', { chainId: 'solana' })],
    ['a Sui chainId', text('hi', { chainId: 'sui' })],
    ['a Starknet chainId', text('hi', { chainId: 'starknet' })],
    ['an unsupported chain', text('hi', { chainId: 250 })],
    ['a missing chain', { method: 'personal_sign', message: 'hi' }],
    ['a missing method', { chainId: 1, message: 'hi' }],
    ['an unknown method', text('hi', { method: 'eth_sendTransaction' })],
    ['no message', { chainId: 1, method: 'personal_sign' }],
    ['an empty message', text('0x')],
    ['a long message', text('a'.repeat(32_769))],
    ['a message for typed data', { ...typed(permit()), message: 'hi' }],
    ['typed data for a message', text('hi', { typedData: permit() })],
    ['typed data that is not JSON', typed('{nope')],
    ['typed data without types', typed({ ...permit(), types: undefined })],
    ['typed data without a domain', typed({ ...permit(), domain: undefined })],
    ['typed data without a message', typed({ ...permit(), message: undefined })],
    ['a primaryType that is not declared', typed({ ...permit(), primaryType: 'constructor' })],
    ['malformed types', typed({ ...permit(), types: { Permit: [{ name: 'owner' }] } })],
    ['the list format in v4', typed([{ type: 'string', name: 'a', value: 'b' }])],
    ['an unknown field', text('hi', { to: SPENDER })],
    ['a bad wallet', text('hi', { from: '0x1' })],
    ['two wallets', text('hi', { address: SPENDER })],
    ['deep nesting', `{"chainId":1,"method":"eth_signTypedData_v4","typedData":${'['.repeat(20_000)}${']'.repeat(20_000)}}`],
  ])('rejects %s with a 400 and no lookup', async (_label, body) => {
    const response = await send(body)
    expect(response.status).toBe(400)
    expect(response.body.error).toBeTruthy()
    expect(urls).toEqual([])
  })

  it('shows the expected shape in the error', async () => {
    expect((await send(text('hi', { method: 'nope' }))).body.error).toContain('"method": "personal_sign"')
    expect((await send(text('hi', { chainId: 'solana' }))).body.error).toContain('EVM chains only, not Solana, Starknet, Sui, Tron, TON, NEAR or Stellar')
    expect((await send(text('hi', { chainId: 'sui' }))).body.error).toContain('not supported on Sui yet')
    expect((await send(text('hi', { chain: 'starknet' }))).body.error).toContain('not supported on Starknet yet')
  })

  it.each([
    ['signature', text('hi', { signature: '0xabcdef99' })],
    ['privateKey', text('hi', { privateKey: '0xabcdef99' })],
    ['private_key', text('hi', { private_key: '0xabcdef99' })],
    ['seed phrase field', text('hi', { seedPhrase: 'abcdef99' })],
    ['a signature inside the typed data', typed({ ...permit(), signature: '0xabcdef99' })],
    ['a signature inside a JSON string', typed(JSON.stringify(permit({ signature: '0xabcdef99' })))],
    ['v, r and s', typed(permit({ v: 27, r: '0xabcdef99', s: '0x1' }))],
    ['a seed phrase as the message', text('abandon ability able about above absent absorb abstract absurd abuse access accident')],
    ['a seed phrase as hex', text(toHex('abandon ability able about above absent absorb abstract absurd abuse access accident'))],
  ])('refuses %s and never echoes it', async (_label, body) => {
    const response = await send(body)
    expect(response.status).toBe(400)
    expect(response.body.error).toMatch(/does not accept keys, seed phrases or signatures/)
    expect(response.body.error).not.toMatch(/abcdef99|abandon/)
    expect(urls).toEqual([])
  })

  const PHRASE = 'abandon ability able about above absent absorb abstract absurd abuse access accident'
  const KEY = 'abcdef99'.repeat(8)
  const note = (value: unknown, type = 'string', name = 'note') => ({
    types: { Mail: [{ name: 'inner', type: 'Inner[]' }], Inner: [{ name, type }] }, primaryType: 'Mail', domain: { chainId: 1 }, message: { inner: [{ [name]: value }] },
  })

  it.each([
    'privKey', 'priv_key', 'PRIVATE-KEY', 'private.key', 'walletPrivateKey', 'pk', 'PK', 'walletPk', 'wallet_pk', 'sk', 'seedWords', 'seed', 'walletSeed', 'seedHex', 'secret', 'clientSecret', 'secretKey',
    'secretPhrase', 'backupPhrase', 'recoveryPhrase', 'passphrase', 'recoveryKey', 'xprv', 'accountXprv', 'mnemonic', 'mnemonicPhrase', 'password', 'keystore',
    'signature', 'signatures', 'userSignature', 'signatureHex', 'rawSignature', 'ownerSig', 'owner_sig', 'sigs', 'sigHex', 'signedTx', 'signedMessage',
  ])('refuses the field name %s at any depth', async (name) => {
    expect(isSecretName(name)).toBe(true)
    for (const body of [text('hi', { [name]: 'abcdef99' }), typed(permit({ inner: [{ [name]: 'abcdef99' }] })), typed({ ...permit(), domain: { deep: [{ [name]: 'abcdef99' }] } })]) {
      const response = await send(body)
      expect(response.status).toBe(400)
      expect(response.body.error).toMatch(/does not accept keys, seed phrases or signatures/)
      expect(response.body.error).not.toContain('abcdef99')
    }
    expect(urls).toEqual([])
  })

  it.each([
    'owner', 'spender', 'sigDeadline', 'signatureType', 'signatureExpiry', 'signatureDeadline', 'signatureChainId', 'signer', 'signedAt', 'signingScheme', 'design', 'designs', 'assignee', 'multiSig', 'multisig',
    'nonce', 'salt', 'conduitKey', 'publicKey', 'sessionKey', 'poolKey', 'keyHash', 'pkHash', 'task', 'risk', 'desk', 'secretHash', 'hashlock', 'seedAmount', 'passport', 'privacy', 's', 'v', 'r',
  ])('accepts the ordinary field name %s', async (name) => {
    expect(isSecretName(name)).toBe(false)
    expect((await send(typed(note('1', 'string', name)))).status).toBe(200)
  })

  it('accepts a struct named after a signature, because it holds no value', async () => {
    const data = { types: { PostWithSig: struct([['uint256', 'nonce']]) }, primaryType: 'PostWithSig', domain: { chainId: 1 }, message: { nonce: 1 } }
    expect((await send(typed(data))).status).toBe(200)
  })

  it.each([
    ['a seed phrase as a value', typed(note(PHRASE))],
    ['a 24-word seed phrase', typed(note(`${PHRASE} ${PHRASE}`))],
    ['a 15-word seed phrase with commas', typed(note(`${PHRASE} able about above`.replaceAll(' ', ', ')))],
    ['a seed phrase as a list of words', typed(note(PHRASE.split(' '), 'string[]'))],
    ['a seed phrase in the domain', typed(permit({}, { name: PHRASE }))],
    ['a private key in a string', typed(note('0x' + KEY))],
    ['a private key without 0x', typed(note(KEY))],
    ['a private key as an address', typed(permit({ owner: '0x' + KEY }))],
    ['a private key in a field that is not declared', typed(permit({ extra: KEY }))],
    ['a private key in a list', typed(note(['a', KEY], 'string[]'))],
    ['a private key as the domain name', typed(permit({}, { name: '0x' + KEY }))],
    ['a 65-byte signature', typed(note('0x' + KEY + KEY + '1b', 'bytes'))],
    ['a key name in the old list format', typed([{ type: 'string', name: 'privKey', value: 'abcdef99' }], { method: 'eth_signTypedData' })],
    ['a key in the old list format', typed([{ type: 'string', name: 'note', value: KEY }], { method: 'eth_signTypedData' })],
    ['a key in typed data sent as a message', text(JSON.stringify(permit({ privKey: 'abcdef99' })))],
  ])('refuses %s and never echoes it', async (_label, body) => {
    const response = await send(body)
    expect(response.status).toBe(400)
    expect(response.body.error).toMatch(/does not accept keys, seed phrases or signatures/)
    expect(response.body.error).not.toMatch(/abcdef99|abandon/)
    expect(urls).toEqual([])
  })

  it('answers a deeply nested old list with a 400', async () => {
    const deep = `{"chainId":1,"method":"eth_signTypedData","typedData":[{"type":"string","name":"a","value":${'['.repeat(20_000)}${']'.repeat(20_000)}}]}`
    expect((await send(deep)).status).toBe(400)
  })

  it.each([
    ['a bytes32', note('0x' + KEY, 'bytes32')],
    ['a bytes32 next to fields called name and type', { types: { Mail: struct([['string', 'name'], ['string', 'type'], ['bytes32', 'value']]) }, primaryType: 'Mail', domain: {}, message: { name: 'a', type: 'b', value: '0x' + KEY } }],
    ['a list of bytes32', note(['0x' + KEY], 'bytes32[]')],
    ['bytes', note('0x' + KEY, 'bytes')],
    ['a uint256 in hex', note('0x' + KEY, 'uint256')],
    ['a hash in a string', note('0x' + KEY, 'string', 'contentHash')],
    ['a 64-digit number in a string', note('1234567890'.repeat(7).slice(0, 64))],
    ['a domain salt', permit({}, { salt: '0x' + KEY })],
    ['an ordinary sentence', note('Please deliver the parcel to my neighbour, who is at home all day.')],
  ])('accepts 32 bytes or text where it belongs: %s', async (_label, data) => {
    expect((await send(typed(data))).status).toBe(200)
  })

  it('accepts address as another name for from', () => {
    expect(parseSignatureRequest({ chainId: 1, method: 'personal_sign', message: 'hi', address: OWNER }).from).toBe(OWNER)
  })

  it('is POST only, and /check does not take a signature request', async () => {
    expect((await handle(new Request('https://custos.test/check-signature'), testEnv())).status).toBe(404)
    const response = await handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(text('hi')) }), testEnv())
    expect(response.status).toBe(400)
  })
})

describe('policy, telemetry and privacy', () => {
  const store = (env: ReturnType<typeof testEnv>, policy: Partial<Policy>) => {
    const full: Policy = { maxValuePerTx: null, dailyCap: null, allowlist: [], blocklist: [], denyUnlimitedApprovals: false, ...policy }
    env.CACHE.store.set(policyKey(1, OWNER), JSON.stringify({ policy: full, hash: policyHash(full), nonce: 1, updatedAt: 'x' }))
    return env
  }

  it('enforces the owner policy, so a signature cannot do what the policy denies', async () => {
    const blocked = await send(typed(permit()), store(testEnv(), { blocklist: [SPENDER] }))
    expect(blocked.body.verdict).toBe('danger')
    expect(codes(blocked.body)).toContain('POLICY_BLOCKLISTED')
    expect(blocked.body.policy?.applied).toBe(true)
    const outside = await send(typed(permit()), store(testEnv(), { allowlist: [USDC] }))
    expect(codes(outside.body)).toContain('POLICY_NOT_ALLOWLISTED')
    const inside = await send(typed(permit()), store(testEnv(), { allowlist: [USDC, SPENDER].sort() }))
    expect(inside.body.verdict).toBe('warn')
    const unlimited = await send(typed(permit({ value: MAX, spender: UNIVERSAL_ROUTER })), store(testEnv(), { denyUnlimitedApprovals: true }))
    expect(unlimited.body.verdict).toBe('danger')
    mock.supply = { [USDC]: 100_000_000n }
    const supply = await send(typed(permit({ spender: UNIVERSAL_ROUTER })), store(testEnv(), { denyUnlimitedApprovals: true }))
    expect(codes(supply.body)).toContain('POLICY_UNLIMITED_APPROVAL')
    const opaque = await send(text('0x' + 'ab'.repeat(32)), store(testEnv(), { allowlist: [USDC] }))
    expect(codes(opaque.body)).toContain('POLICY_UNVERIFIED_SIGNATURE')
  })

  it('counts the check under its chain, and stores, logs and sends nothing from the request', async () => {
    const env = testEnv()
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    await send(text('A very private message'), env)
    await send(typed(permit({ value: MAX })), env)
    const usage = await readUsage(env.CACHE)
    expect(usage).toMatchObject({ totalChecks: 2, uniqueAgents: 1, verdicts: { safe: 0, warn: 1, danger: 1 } })
    expect(usage?.chains[1]).toBe(2)
    const kept = [...env.CACHE.store.entries()].flat().join('\n') + log.mock.calls.flat().join('\n')
    expect(kept).not.toMatch(/private message/)
    expect(kept).not.toContain(MAX)
    expect(kept).not.toContain(OWNER)
    expect(urls.some((url) => url.includes('llm'))).toBe(false)
  })

  it('counts a check that names no wallet without adding an agent', async () => {
    const env = testEnv()
    const work: Promise<unknown>[] = []
    trackSignatureCheck({ waitUntil: (item) => void work.push(item) }, env.CACHE, 1, null, 'warn')
    await Promise.all(work)
    expect(await readUsage(env.CACHE)).toMatchObject({ totalChecks: 1, uniqueAgents: 0 })
  })

  it('keeps a GoPlus rate limit on the API away from the hosted MCP tool, and the other way round', async () => {
    mock.flagged = [SPENDER]
    const mcp = async (env: AppEnv) => {
      const response = await handle(new Request('https://custos.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check_signature', arguments: typed(permit()) } }),
      }), env)
      return (await response.json() as { result: { structuredContent: SignatureCheckResponse } }).result.structuredContent
    }
    const api = async (env: ReturnType<typeof testEnv>) => (await send(typed(permit()), env)).body
    try {
      for (const [limited, open, key] of [[api, mcp, GOPLUS_RATE_LIMIT_KEY], [mcp, api, `${GOPLUS_RATE_LIMIT_KEY}:mcp`]] as const) {
        clearGoPlusRateLimitForTests()
        const env = testEnv()
        env.CACHE.store.set(key, String(Date.now() + 60_000))
        expect(await open(env)).toMatchObject({ verdict: 'danger', complete: true })
        env.CACHE.store.clear()
        env.CACHE.store.set(key, String(Date.now() + 60_000))
        expect(await limited(env)).toMatchObject({ verdict: 'warn', complete: false })
      }
    } finally {
      clearGoPlusRateLimitForTests()
    }
  })

  it('answers through the hosted MCP tool with the same verdict', async () => {
    const call = async (args: unknown) => {
      const response = await handle(new Request('https://custos.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check_signature', arguments: args } }),
      }), testEnv())
      return (await response.json() as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> } }).result
    }
    const result = await call(typed(permit({ value: MAX })))
    expect(result.structuredContent).toMatchObject({ verdict: 'danger', signature: { kind: 'erc2612_permit' } })
    const refused = await call(text('hi', { signature: '0xabcdef99' }))
    expect(refused.isError).toBe(true)
    expect(refused.content[0]?.text).not.toContain('abcdef99')
    for (const extra of [{ chain: 'solana' }, { chainId: 'solana' }, { chain: 'starknet' }, { chainId: 'starknet' }, { chain: 'sui' }, { chainId: 'sui' }, { chain: 'tron' }, { chainId: 'tron' }, { chain: 'ton' }, { chainId: 'ton' }]) {
      const other = await call({ method: 'personal_sign', message: 'hi', ...extra })
      expect(other.isError).toBe(true)
      expect(other.content[0]?.text).toContain('EVM')
    }
  })
})
