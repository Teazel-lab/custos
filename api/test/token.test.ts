import { afterEach, describe, expect, it } from 'vitest'
import { runCheck } from '../src/check'
import { clearGoPlusRateLimitForTests, GOPLUS_RATE_LIMIT_KEY } from '../src/goplus'
import { handle } from '../src/index'
import { keccak256 } from '../src/keccak'
import { scanTargets, scanToken, TOKEN_DEGRADED_TTL, TOKEN_TTL, type TokenReport } from '../src/token'
import type { AppEnv } from '../src/types'

const TOKEN = '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe'
const SPENDER = '0x0000000000000000000000000000000000000002'
const USER = '0x0000000000000000000000000000000000000001'
const ZERO_WORD = '0x' + '0'.repeat(64)
const IMPL = '0x00000000000000000000000000000000000000aa'

class MemoryCache {
  store = new Map<string, string>()
  ttl = new Map<string, number | undefined>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.store.set(key, value)
    this.ttl.set(key, options?.expirationTtl)
  }
  async delete(key: string) { this.store.delete(key) }
}

function env(): AppEnv & { CACHE: MemoryCache } {
  return {
    CACHE: new MemoryCache(),
    CHECK_LIMIT: { limit: async () => ({ success: true }) },
    LLM_BASE_URL: 'https://llm.test',
    LLM_MODEL: 'm',
    RPC_URL_56: 'https://rpc.test',
    RPC_URL_97: 'https://rpc.test',
    RPC_URL_8453: 'https://rpc.test',
    RPC_URL_1: 'https://rpc.test',
    RPC_URL_42161: 'https://rpc.test',
    RPC_URL_137: 'https://rpc.test',
    RPC_URL_5042: 'https://rpc.test',
    RPC_URL_99901: 'https://rpc.test',
    RPC_URL_999: 'https://rpc.test',
    RPC_URL_43114: 'https://rpc.test',
    RPC_URL_10: 'https://rpc.test',
    RPC_URL_480: 'https://rpc.test',
    RPC_URL_3338: 'https://rpc.test',
  }
}

const sel = (sig: string) => keccak256(new TextEncoder().encode(sig)).slice(2, 10)
/** Fake runtime code whose dispatcher loads these selectors with PUSH4. */
const codeWith = (...sigs: string[]) => '0x6080' + sigs.map((sig) => '63' + sel(sig)).join('14') + '00'

interface Mock {
  code?: string
  codes?: Record<string, string>
  impl?: string
  owner?: string | 'revert' | 'limit'
  nft?: boolean
  registry?: [bigint, bigint[]]
  goplus?: Record<string, unknown> | 'down'
  rpcDown?: boolean
  goplusRaw?: unknown
  chainHex?: string
}

let calls: string[] = []
const original = globalThis.fetch
afterEach(() => { globalThis.fetch = original; calls = []; clearGoPlusRateLimitForTests() })

const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')

function install(mock: Mock): void {
  calls = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url.startsWith('https://rpc.test')) {
      if (mock.rpcDown) throw new TypeError('down')
      const body = JSON.parse(String(init?.body)) as { method: string; params: any[] }
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
      if (body.method === 'eth_chainId') return ok(mock.chainHex ?? '0x38')
      if (body.method === 'eth_getCode') return ok(mock.codes?.[body.params[0]] ?? mock.code ?? '0x6001')
      if (body.method === 'eth_getStorageAt') {
        if (body.params[1].startsWith('0x360894') && mock.impl) return ok('0x' + mock.impl.slice(2).padStart(64, '0'))
        return ok(ZERO_WORD)
      }
      if (body.method === 'eth_call') {
        const data = String(body.params[0].data)
        if (data.startsWith('0x8da5cb5b')) {
          if (mock.owner === 'limit') return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'limit exceeded' } })
          if (mock.owner === 'revert') return Response.json({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } })
          return ok('0x' + (mock.owner ?? '0x00000000000000000000000000000000000000bb').slice(2).padStart(64, '0'))
        }
        if (data.startsWith('0x01ffc9a7')) return ok(mock.nft ? word(1n) : word(0n))
        if (data.startsWith('0x35ca0003')) return ok(word(mock.registry?.[0] ?? 0n))
        if (data.startsWith('0xb3df5a4a')) return ok('0x' + (mock.registry?.[1] ?? [0n, 0n, 0n, 0n, 0n]).map((n) => n.toString(16).padStart(64, '0')).join(''))
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result: '0x' })
    }
    if (url.startsWith('https://api.gopluslabs.io/')) {
      if (mock.goplus === 'down') throw new TypeError('network')
      if (mock.goplusRaw !== undefined) return Response.json(mock.goplusRaw)
      return Response.json({ code: 1, result: mock.goplus ? { [TOKEN]: mock.goplus } : {} })
    }
    if (url.startsWith('https://api.honeypot.is/')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0 } })
    if (url.startsWith('https://raw.githubusercontent.com/')) return Response.json([])
    if (url.startsWith('https://llm.test')) return Response.json({ choices: [{ message: { content: 'ok' } }] })
    throw new Error(`unexpected url ${url}`)
  }
}

const clean = { is_honeypot: '0', cannot_sell_all: '0', buy_tax: '0', sell_tax: '0', is_proxy: '0', owner_address: '' }
const codes = (r: TokenReport) => r.reasons.map((reason) => reason.code)

describe('scanToken', () => {
  it('scores a clean renounced token as safe with all sources ok', async () => {
    install({ goplus: clean, owner: '0x000000000000000000000000000000000000dead' })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.verdict).toBe('safe')
    expect(report.score).toBe(0)
    expect(report.sources).toEqual({ goplus: 'ok', rpc: 'ok', registry: 'ok' })
    expect(report.signals.ownerRenounced).toBe(true)
    expect(codes(report)).toEqual([])
  })

  it('marks a GoPlus honeypot as danger', async () => {
    install({ goplus: { ...clean, is_honeypot: '1' } })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.verdict).toBe('danger')
    expect(report.score).toBe(100)
    expect(codes(report)).toContain('TOKEN_HONEYPOT')
  })

  it('treats a sell tax of 50% or more as danger and 25% as a warn-level reason', async () => {
    install({ goplus: { ...clean, sell_tax: '0.6' } })
    const high = await scanToken(env(), 56, TOKEN)
    expect(high.verdict).toBe('danger')
    expect(high.signals.sellTaxPct).toBe(60)
    expect(codes(high)).toContain('TOKEN_HIGH_SELL_TAX')
    install({ goplus: { ...clean, sell_tax: '0.25', buy_tax: '0.12' } })
    const mid = await scanToken(env(), 56, TOKEN)
    expect(mid.verdict).toBe('warn')
    expect(mid.score).toBe(40 + 15 + 5)
    expect(codes(mid)).toEqual(expect.arrayContaining(['TOKEN_HIGH_SELL_TAX', 'TOKEN_HIGH_BUY_TAX']))
  })

  it('flags owner privileges from GoPlus flags and bytecode selectors', async () => {
    install({
      code: codeWith('mint(address,uint256)', 'pause()', 'addToBlacklist(address)', 'setTaxFee(uint256)', 'excludeFromFee(address)'),
      goplus: { ...clean, hidden_owner: '1', can_take_back_ownership: '1', owner_change_balance: '1' },
    })
    const report = await scanToken(env(), 56, TOKEN)
    expect(codes(report)).toEqual(
      expect.arrayContaining(['TOKEN_MINTABLE', 'TOKEN_PAUSABLE', 'TOKEN_BLACKLIST', 'TOKEN_FEE_SETTER', 'TOKEN_HIDDEN_OWNER', 'TOKEN_OWNER_NOT_RENOUNCED']),
    )
    expect(report.signals.selectors).toEqual(['addToBlacklist', 'excludeFromFee', 'mint', 'pause', 'setTaxFee'])
    expect(report.verdict).toBe('danger')
  })

  it('halves owner-privilege points once ownership is renounced', async () => {
    const mint = codeWith('mint(address,uint256)')
    install({ code: mint, goplus: clean, owner: '0x' + '0'.repeat(40) })
    const renounced = await scanToken(env(), 56, TOKEN)
    install({ code: mint, goplus: clean })
    const owned = await scanToken(env(), 56, TOKEN)
    expect(renounced.score).toBe(10)
    expect(owned.score).toBe(25)
    expect(codes(owned)).toContain('TOKEN_OWNER_NOT_RENOUNCED')
    expect(codes(renounced)).not.toContain('TOKEN_OWNER_NOT_RENOUNCED')
  })

  it('does not penalise privileges of the canonical stablecoins', async () => {
    const usdt = '0x55d398326f99059ff775485246999027b3197955'
    install({ code: codeWith('mint(address,uint256)', 'pause()'), goplus: undefined })
    globalThis.fetch = ((f) => async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.startsWith('https://api.gopluslabs.io/')) return Response.json({ code: 1, result: { [usdt]: { ...clean, is_mintable: '1' } } })
      return f(input, init)
    })(globalThis.fetch)
    const report = await scanToken(env(), 56, usdt)
    expect(report.score).toBe(0)
    expect(report.verdict).toBe('safe')
  })

  it('detects an EIP-1967 proxy and scans the implementation bytecode', async () => {
    install({ impl: IMPL, codes: { [IMPL]: codeWith('mint(address,uint256)') }, goplus: clean, owner: 'revert' })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.signals.proxy).toBe(true)
    expect(report.signals.implementation).toBe(IMPL)
    expect(codes(report)).toEqual(expect.arrayContaining(['TOKEN_UPGRADEABLE', 'TOKEN_MINTABLE']))
    expect(report.signals.owner).toBeNull()
  })

  it('returns danger NOT_A_CONTRACT for an address with no code', async () => {
    install({ code: '0x', goplus: clean })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.verdict).toBe('danger')
    expect(report.signals.isContract).toBe(false)
    expect(codes(report)).toContain('NOT_A_CONTRACT')
  })

  it('scores low liquidity, unlocked LP and holder concentration, and leaves absent data unknown', async () => {
    install({
      goplus: {
        ...clean,
        dex: [{ name: 'PancakeV2', liquidity: '500', pair: '0xpair' }],
        lp_holders: [{ address: '0xabc', percent: '1', is_locked: 0 }],
        holders: [{ address: '0xpair', percent: '0.9' }, { address: '0xwhale', percent: '0.85' }],
      },
    })
    const report = await scanToken(env(), 56, TOKEN)
    expect(codes(report)).toEqual(expect.arrayContaining(['TOKEN_LOW_LIQUIDITY', 'TOKEN_LP_UNLOCKED', 'TOKEN_HOLDER_CONCENTRATION']))
    expect(report.signals.top10HolderPct).toBe(85)
    expect(report.signals.lpLockedPct).toBe(0)
    install({ goplus: clean, owner: 'revert' })
    const unknown = await scanToken(env(), 56, TOKEN)
    expect(unknown.signals.liquidityUsd).toBeNull()
    expect(unknown.signals.lpLockedPct).toBeNull()
    expect(unknown.signals.top10HolderPct).toBeNull()
    expect(codes(unknown)).toEqual([])
  })

  it('counts a locked LP as safe', async () => {
    install({ goplus: { ...clean, lp_holders: [{ address: '0xabc', percent: '0.95', is_locked: 1 }] } })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.signals.lpLockedPct).toBe(95)
    expect(codes(report)).not.toContain('TOKEN_LP_UNLOCKED')
  })

  it('reads Custos registry reports: honeypot is danger, others warn', async () => {
    install({ goplus: clean, registry: [2n, [0n, 2n, 0n, 0n, 0n]] })
    const honeypot = await scanToken(env(), 56, TOKEN)
    expect(honeypot.verdict).toBe('danger')
    expect(codes(honeypot)).toContain('TOKEN_REGISTRY_REPORTED')
    expect(honeypot.signals.registry).toEqual({ reportCount: 2, honeypot: 2, mintOrRug: 0 })
    install({ goplus: clean, owner: 'revert', registry: [1n, [0n, 0n, 0n, 1n, 0n]] })
    const rug = await scanToken(env(), 56, TOKEN)
    expect(rug.verdict).toBe('warn')
    expect(rug.score).toBe(40)
  })

  it('degrades on GoPlus code 4029: keeps RPC and registry, warns with TOKEN_DATA_PARTIAL, caches 60s', async () => {
    install({ goplusRaw: { code: 4029, message: 'rate limit' }, code: codeWith('pause()') })
    const e = env()
    const report = await scanToken(e, 56, TOKEN)
    expect(report.sources.goplus).toBe('rate_limited')
    expect(report.sources.rpc).toBe('ok')
    expect(report.signals.pausable).toBe(true)
    expect(report.verdict).toBe('warn')
    expect(codes(report)).toContain('TOKEN_DATA_PARTIAL')
    expect(e.CACHE.ttl.get(`token:56:${TOKEN}`)).toBe(TOKEN_DEGRADED_TTL)
  })

  it('reports goplus unavailable on a network error, and still returns danger from other sources', async () => {
    install({ goplus: 'down', code: '0x' })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.verdict).toBe('danger')
    expect(codes(report)).toContain('NOT_A_CONTRACT')
    expect(codes(report)).not.toContain('TOKEN_DATA_PARTIAL')
  })

  it('marks the rpc source partial when reads fail', async () => {
    install({ rpcDown: true, goplus: { ...clean, is_honeypot: '1' } })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.sources.rpc).toBe('partial')
    expect(report.verdict).toBe('danger')
    expect(report.signals.isContract).toBeNull()
  })

  it('serves a repeat scan from the cache without outbound calls, caching complete reports 10 minutes', async () => {
    install({ goplus: clean })
    const e = env()
    const first = await scanToken(e, 56, TOKEN)
    expect(e.CACHE.ttl.get(`token:56:${TOKEN}`)).toBe(TOKEN_TTL)
    const before = calls.length
    const second = await scanToken(e, 56, TOKEN)
    expect(calls.length).toBe(before)
    expect(second).toEqual(first)
  })

  it('scans Base without a registry and does not count that as a gap', async () => {
    install({ goplus: clean, owner: 'revert', chainHex: '0x2105' })
    const e = env()
    const report = await scanToken(e, 8453, TOKEN)
    expect(report.sources.registry).toBe('unavailable')
    expect(report.verdict).toBe('safe')
    expect(e.CACHE.ttl.get(`token:8453:${TOKEN}`)).toBe(TOKEN_TTL)
  })

  it('treats an incomplete GoPlus record as no data: honeypot unknown, goplus unavailable, warn', async () => {
    install({ goplus: { ...clean, is_honeypot: '' } })
    const e = env()
    const report = await scanToken(e, 56, TOKEN)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.signals.honeypot).toBeNull()
    expect(report.verdict).toBe('warn')
    expect(codes(report)).toContain('TOKEN_DATA_PARTIAL')
    expect(e.CACHE.ttl.get(`token:56:${TOKEN}`)).toBe(TOKEN_DEGRADED_TTL)
  })

  it('keeps a positive honeypot flag from an otherwise incomplete record', async () => {
    install({ goplus: { ...clean, is_honeypot: '1', cannot_sell_all: '' } })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.signals.honeypot).toBe(true)
    expect(report.verdict).toBe('danger')
  })

  it('does not cache a scan whose caller signal aborted', async () => {
    install({ goplus: clean })
    const e = env()
    const controller = new AbortController()
    controller.abort()
    await scanToken(e, 56, TOKEN, controller.signal)
    expect(e.CACHE.store.has(`token:56:${TOKEN}`)).toBe(false)
  })

  it('does not call GoPlus while its rate-limit breaker is open', async () => {
    install({ goplus: clean })
    const e = env()
    await e.CACHE.put(GOPLUS_RATE_LIMIT_KEY, String(Date.now() + 30_000))
    const report = await scanToken(e, 56, TOKEN)
    expect(calls.some((url) => url.includes('gopluslabs'))).toBe(false)
    expect(report.sources.goplus).toBe('rate_limited')
  })

  it('marks the scan partial when owner() fails for a reason other than a revert', async () => {
    install({ goplus: clean, owner: 'limit' })
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.sources.rpc).toBe('partial')
    install({ goplus: clean, owner: 'revert' })
    expect((await scanToken(env(), 56, TOKEN)).sources.rpc).toBe('ok')
  })

  it('raises a would-be safe verdict to warn when only the registry is down', async () => {
    install({ goplus: clean })
    const base = globalThis.fetch
    globalThis.fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (body.includes('0x35ca0003') || body.includes('0xb3df5a4a')) throw new TypeError('registry down')
      return base(input, init)
    }
    const report = await scanToken(env(), 56, TOKEN)
    expect(report.sources.registry).toBe('unavailable')
    expect(report.verdict).toBe('warn')
    expect(codes(report)).toContain('TOKEN_DATA_PARTIAL')
  })

  it('skips GoPlus on testnet', async () => {
    install({ chainHex: '0x61', owner: 'revert' })
    const report = await scanToken(env(), 97, TOKEN)
    expect(calls.some((url) => url.includes('gopluslabs'))).toBe(false)
    expect(report.verdict).toBe('safe')
  })
})

describe('GET /token/:chainId/:address', () => {
  const get = (e: AppEnv, path: string, init?: RequestInit) => handle(new Request(`https://custos.test${path}`, init), e)

  it('returns the report with the documented fields and CORS', async () => {
    install({ goplus: clean })
    const res = await get(env(), `/token/56/${TOKEN.toUpperCase().replace('0X', '0x')}`, { headers: { Origin: 'https://custosprotocol.com' } })
    expect(res.status).toBe(200)
    expect(res.headers.get('access-control-allow-origin')).toBe('https://custosprotocol.com')
    const body = (await res.json()) as TokenReport
    expect(Object.keys(body).sort()).toEqual(['address', 'chainId', 'reasons', 'score', 'signals', 'sources', 'summary', 'updatedAt', 'verdict'])
    expect(body.address).toBe(TOKEN)
    const plain = body as TokenReport & { summary: string; reasons: { explanation?: string }[] }
    expect(typeof plain.summary).toBe('string')
    expect(plain.summary.length).toBeGreaterThan(0)
    for (const reason of plain.reasons) expect(typeof reason.explanation).toBe('string')
  })

  it('rejects a bad chain or address and a non-GET method, and honours the rate limit', async () => {
    install({ goplus: clean })
    expect((await get(env(), `/token/11/${TOKEN}`)).status).toBe(400)
    for (const chainId of [1, 42161, 137]) {
      const ok = await get(env(), `/token/${chainId}/${TOKEN}`)
      expect(ok.status, String(chainId)).toBe(200)
      expect(((await ok.json()) as { chainId: number }).chainId).toBe(chainId)
    }
    expect((await get(env(), '/token/56/0x123')).status).toBe(400)
    expect((await get(env(), `/token/56/${TOKEN}`, { method: 'POST' })).status).toBe(404)
    const limited = { ...env(), CHECK_LIMIT: { limit: async () => ({ success: false }) } }
    expect((await get(limited, `/token/56/${TOKEN}`)).status).toBe(429)
  })

  it('uses its own TOKEN_LIMIT, not STATS_LIMIT or CHECK_LIMIT, when bound', async () => {
    install({ goplus: clean })
    const no = { limit: async () => ({ success: false }) }
    const yes = { limit: async () => ({ success: true }) }
    expect((await get({ ...env(), TOKEN_LIMIT: no, STATS_LIMIT: yes }, `/token/56/${TOKEN}`)).status).toBe(429)
    expect((await get({ ...env(), TOKEN_LIMIT: yes, STATS_LIMIT: no, CHECK_LIMIT: no }, `/token/56/${TOKEN}`)).status).toBe(200)
  })
})

describe('scanTargets', () => {
  const pad = (a: string) => a.slice(2).padStart(64, '0')
  const tx = (data: string, to = TOKEN) => ({ chainId: 56 as const, from: USER, to, data, value: 0n })

  it('returns the token for approve, transfer and permit calls', () => {
    expect(scanTargets(tx('0x095ea7b3' + pad(SPENDER) + 'f'.repeat(64)))).toEqual([TOKEN])
    expect(scanTargets(tx('0xa9059cbb' + pad(SPENDER) + '1'.padStart(64, '0')))).toEqual([TOKEN])
    expect(scanTargets(tx('0x'))).toEqual([])
  })

  it('decodes the V2 swap path: output token first, capped at two', () => {
    const wbnb = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'
    const mid = '0x00000000000000000000000000000000000000cc'
    const data = '0x38ed1739' + [
      '1'.padStart(64, '0'), '0'.padStart(64, '0'), (0xa0).toString(16).padStart(64, '0'), pad(USER), '1'.padStart(64, '0'),
      '3'.padStart(64, '0'), pad(wbnb), pad(mid), pad(TOKEN),
    ].join('')
    expect(scanTargets(tx(data, '0x10ed43c718714eb63d5aa57b78b54704e256024e'))).toEqual([TOKEN, wbnb])
  })
})

describe('POST /check token scan', () => {
  const approve = '0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + '1'.padStart(64, '0')
  const post = (e: AppEnv, to = TOKEN) =>
    handle(new Request('https://custos.test/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chainId: 56, from: USER, to, data: approve, value: '0' }),
    }), e)

  it('keeps danger for an approve of the known honeypot and attaches the token report', async () => {
    install({ goplus: { ...clean, is_honeypot: '1' } })
    const body = (await (await post(env())).json()) as any
    expect(body.verdict).toBe('danger')
    expect(body.reasons.map((r: any) => r.code)).toContain('TOKEN_HONEYPOT')
    expect(body.tokenReports[0]).toMatchObject({ address: TOKEN, verdict: 'danger' })
  })

  it('upgrades a finite approve of a flagged token to danger even when other sources are clean', async () => {
    install({ goplus: { ...clean, sell_tax: '0.7' } })
    const body = (await (await post(env())).json()) as any
    expect(body.verdict).toBe('danger')
    expect(body.reasons.map((r: any) => r.code)).toContain('TOKEN_HIGH_SELL_TAX')
  })

  it('leaves a clean token without token reasons and never lowers a verdict', async () => {
    install({ goplus: clean })
    const body = (await (await post(env())).json()) as any
    expect(body.reasons.map((r: any) => r.code).filter((c: string) => c.startsWith('TOKEN_') || c === 'NOT_A_CONTRACT')).toEqual([])
    expect(body.verdict).toBe('warn') // the plain approval warning is unchanged
    expect(body.tokenReports[0]).toMatchObject({ address: TOKEN, verdict: 'safe' })
  })

  it('does not fail the check when the scan fails', async () => {
    install({ rpcDown: true, goplus: 'down' })
    const res = await post(env())
    expect(res.status).toBe(200)
  })

  const seed = (e: ReturnType<typeof env>, verdict: 'safe' | 'warn', reasons: Array<{ code: string; severity: string; message: string }>, partial = false) =>
    e.CACHE.put(`token:56:${TOKEN}`, JSON.stringify({
      chainId: 56, address: TOKEN, score: verdict === 'warn' ? 35 : 0, verdict, reasons, signals: {},
      sources: { goplus: partial ? 'unavailable' : 'ok', rpc: partial ? 'partial' : 'ok', registry: 'ok' }, updatedAt: 'x',
    }))
  const verdictOf = async (e: ReturnType<typeof env>) => (await (await post(e)).json()) as any

  it('a degraded scan leaves verdict and completeness identical to a clean scan, and TOKEN_DATA_PARTIAL never reaches reasons', async () => {
    install({ goplus: clean })
    const a = env()
    await seed(a, 'safe', [])
    const b = env()
    await seed(b, 'warn', [{ code: 'TOKEN_DATA_PARTIAL', severity: 'warn', message: 'Scan is incomplete.' }], true)
    const [safe, partial] = [await verdictOf(a), await verdictOf(b)]
    expect(partial.verdict).toBe(safe.verdict)
    expect(partial.complete).toBe(safe.complete)
    expect(partial.reasons.map((r: any) => r.code)).not.toContain('TOKEN_DATA_PARTIAL')
  })

  it('a warn scan raises an otherwise safe transaction to warn', async () => {
    install({ goplus: clean })
    const e = env()
    await seed(e, 'warn', [{ code: 'TOKEN_MINTABLE', severity: 'warn', message: 'New supply can be minted.' }])
    const transfer = '0xa9059cbb' + SPENDER.slice(2).padStart(64, '0') + '1'.padStart(64, '0')
    const send = (e2: ReturnType<typeof env>) => handle(new Request('https://custos.test/check', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ chainId: 56, from: USER, to: TOKEN, data: transfer, value: '0' }),
    }), e2).then((r) => r.json() as Promise<any>)
    const baseline = env()
    await seed(baseline, 'safe', [])
    const [base, raised] = [await send(baseline), await send(e)]
    expect(raised.reasons.map((r: any) => r.code)).toContain('TOKEN_MINTABLE')
    const rank = { safe: 0, warn: 1, danger: 2 } as Record<string, number>
    expect(rank[raised.verdict]).toBeGreaterThanOrEqual(Math.max(rank[base.verdict] ?? 0, 1))
  })

  it('does not merge bytecode scan reasons for an ERC-721 approve with no GoPlus record', async () => {
    install({ code: codeWith('mint(address,uint256)', 'pause()'), nft: true })
    const body = await verdictOf(env())
    expect(body.reasons.map((r: any) => r.code)).not.toContain('TOKEN_MINTABLE')
    expect(body.reasons.map((r: any) => r.code)).not.toContain('TOKEN_PAUSABLE')
  })

  it('keeps danger and GoPlus-derived reasons for a 721-looking approve with an incomplete GoPlus record', async () => {
    install({ code: codeWith('mint(address,uint256)'), nft: true, goplus: { is_honeypot: '', sell_tax: '0.6' } })
    const body = await verdictOf(env())
    const codes = body.reasons.map((r: any) => r.code)
    expect(body.verdict).toBe('danger')
    expect(codes).toContain('TOKEN_HIGH_SELL_TAX')
    expect(codes).not.toContain('TOKEN_MINTABLE')
  })

  it('still merges them for an approve of a non-721 contract with no GoPlus record', async () => {
    install({ code: codeWith('mint(address,uint256)', 'pause()'), nft: false })
    const body = await verdictOf(env())
    expect(body.reasons.map((r: any) => r.code)).toContain('TOKEN_MINTABLE')
  })

  it('merges scan reasons when GoPlus returned a complete record, without a 721 check', async () => {
    install({ goplus: clean, code: codeWith('mint(address,uint256)', 'pause()'), nft: true })
    const body = await verdictOf(env())
    expect(body.reasons.map((r: any) => r.code)).toContain('TOKEN_MINTABLE')
  })

  it('exposes runCheck without tokenReports for a plain native transfer', async () => {
    install({})
    const result = await runCheck(env(), { chainId: 56, from: USER, to: SPENDER, data: '0x', value: 0n })
    expect(result.tokenReports).toBeUndefined()
  })
})

describe('token scan on Arc (5042)', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://custos.test${path}`), e)

  it('uses GoPlus token security on Arc and never calls Honeypot.is', async () => {
    install({ goplus: clean, chainHex: '0x13b2' })
    const res = await get(env(), `/token/5042/${TOKEN}`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as TokenReport
    expect(body.chainId).toBe(5042)
    expect(body.sources.goplus).toBe('ok')
    expect(body.reasons.map((r) => r.code)).not.toContain('TOKEN_DATA_PARTIAL')
    expect(calls.some((url) => url.includes('/token_security/5042?'))).toBe(true)
    expect(calls.some((url) => url.includes('honeypot.is') || url.includes('address_security'))).toBe(false)
  })

  it('marks a token GoPlus flags as a honeypot on Arc as danger', async () => {
    install({ goplus: { ...clean, is_honeypot: '1' }, chainHex: '0x13b2' })
    const report = await scanToken(env(), 5042, TOKEN)
    expect(report.verdict).toBe('danger')
    expect(report.reasons.map((r) => r.code)).toContain('TOKEN_HONEYPOT')
  })

  it('is never safe on Arc when GoPlus is down', async () => {
    install({ goplus: 'down', chainHex: '0x13b2' })
    const report = await scanToken(env(), 5042, TOKEN)
    expect(report.verdict).not.toBe('safe')
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.reasons.find((r) => r.code === 'TOKEN_DATA_PARTIAL')?.message).toContain('GoPlus has no data')
  })
})

describe('token scan on Elysium (99901)', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://custos.test${path}`), e)

  it('never calls GoPlus or Honeypot.is and never returns safe on missing token data, even for USDC', async () => {
    install({ goplus: clean, chainHex: '0x1863d' })
    const res = await get(env(), '/token/99901/0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65')
    expect(res.status).toBe(200)
    const body = (await res.json()) as TokenReport
    expect(body.chainId).toBe(99901)
    expect(body.verdict).not.toBe('safe')
    expect(body.sources.goplus).toBe('unavailable')
    expect(body.reasons.find((r) => r.code === 'TOKEN_DATA_PARTIAL')?.message).toContain('do not cover Elysium')
    expect(calls.some((url) => url.includes('gopluslabs') || url.includes('honeypot.is'))).toBe(false)
  })

  it('is never safe for an unknown token on Elysium', async () => {
    install({ goplus: clean, chainHex: '0x1863d' })
    const report = await scanToken(env(), 99901, TOKEN)
    expect(report.verdict).not.toBe('safe')
    expect(report.reasons.map((r) => r.code)).toContain('TOKEN_DATA_PARTIAL')
  })
})

describe('token scan on HyperEVM, Avalanche, Optimism and World Chain', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://custos.test${path}`), e)
  const hex = { 999: '0x3e7', 43114: '0xa86a', 10: '0xa', 480: '0x1e0' } as const

  for (const chainId of [43114, 10, 480] as const) {
    it(`uses GoPlus token security on ${chainId}, never calls Honeypot.is, and flags a honeypot`, async () => {
      install({ goplus: clean, chainHex: hex[chainId] })
      const res = await get(env(), `/token/${chainId}/${TOKEN}`)
      expect(res.status).toBe(200)
      const body = (await res.json()) as TokenReport
      expect(body.chainId).toBe(chainId)
      expect(body.sources.goplus).toBe('ok')
      expect(body.reasons.map((r) => r.code)).not.toContain('TOKEN_DATA_PARTIAL')
      expect(calls.some((url) => url.includes(`/token_security/${chainId}?`))).toBe(true)
      expect(calls.some((url) => url.includes('honeypot.is') || url.includes('address_security'))).toBe(false)
      install({ goplus: { ...clean, is_honeypot: '1' }, chainHex: hex[chainId] })
      const flagged = await scanToken(env(), chainId, TOKEN)
      expect(flagged.verdict).toBe('danger')
      expect(flagged.reasons.map((r) => r.code)).toContain('TOKEN_HONEYPOT')
    })

    it(`is never safe on ${chainId} when GoPlus is down`, async () => {
      install({ goplus: 'down', chainHex: hex[chainId] })
      const report = await scanToken(env(), chainId, TOKEN)
      expect(report.verdict).not.toBe('safe')
      expect(report.sources.goplus).toBe('unavailable')
    })
  }

  it('never calls GoPlus or Honeypot.is on HyperEVM and never returns safe, even for USDC', async () => {
    install({ goplus: clean, chainHex: hex[999] })
    const res = await get(env(), '/token/999/0xb88339CB7199b77E23DB6E890353E22632Ba630f')
    expect(res.status).toBe(200)
    const body = (await res.json()) as TokenReport
    expect(body.chainId).toBe(999)
    expect(body.verdict).not.toBe('safe')
    expect(body.sources.goplus).toBe('unavailable')
    expect(body.reasons.find((r) => r.code === 'TOKEN_DATA_PARTIAL')?.message).toContain('do not cover HyperEVM')
    expect(calls.some((url) => url.includes('gopluslabs') || url.includes('honeypot.is'))).toBe(false)
  })
})
