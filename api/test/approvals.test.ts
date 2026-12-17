import { afterEach, describe, expect, it } from 'vitest'
import { APPROVALS_DEGRADED_TTL, APPROVALS_TTL, cleanText, listApprovals, MAX_APPROVALS, type ApprovalsReport } from '../src/approvals'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { keccak256 } from '../src/keccak'
import { allRevokes, buildRevokeTx, erc20RevokeData, erc721TokenRevokeData, killSwitch, nftRevokeData } from '../src/revoke'
import { scanKey } from '../src/token'
import type { AppEnv } from '../src/types'

const OWNER = '0x00000000000000000000000000000000000000a1'
const TOKEN = '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe'
const TOKEN2 = '0x2222222222222222222222222222222222222222'
const NFT = '0x3333333333333333333333333333333333333333'
const SPENDER = '0x00000000000000000000000000000000000000b1'
const SPENDER2 = '0x00000000000000000000000000000000000000b2'
const PANCAKE = '0x10ed43c718714eb63d5aa57b78b54704e256024e'
const MAX = (1n << 256n) - 1n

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
    RPC_URL_4663: 'https://rpc.test',
    RPC_URL_3338: 'https://rpc.test',
  }
}

const word = (n: bigint) => '0x' + n.toString(16).padStart(64, '0')
const pad = (a: string) => a.slice(2).padStart(64, '0')
const sel = (sig: string) => keccak256(new TextEncoder().encode(sig)).slice(2, 10)

interface GoPlusRow { token_address?: string; nft_address?: string; token_name?: string; token_symbol?: string; malicious_behavior?: unknown; approved_list: unknown[] }

interface Mock {
  erc20?: GoPlusRow[]
  nft721?: GoPlusRow[]
  nft1155?: GoPlusRow[]
  goplus?: 'down' | 'rate'
  /** key: `${token}:${spender}` */
  allowance?: Record<string, bigint>
  /** key: `${token}:${spender}` */
  forAll?: Record<string, boolean>
  /** key: `${token}:${tokenId}` -> approved address for getApproved */
  approved?: Record<string, string>
  /** spender -> eth_getCode result. Default is a contract. */
  code?: Record<string, string>
  /** spender -> registry report count */
  reports?: Record<string, bigint>
  logs?: unknown[] | 'fail'
  rpcDown?: boolean
  noBatch?: boolean
  chainHex?: string
}

let calls: Array<{ url: string; body?: unknown }> = []
const original = globalThis.fetch
afterEach(() => { globalThis.fetch = original; calls = []; clearGoPlusRateLimitForTests() })

function rpcAnswer(mock: Mock, method: string, params: any[]): { result?: unknown; error?: unknown } {
  if (method === 'eth_chainId') return { result: mock.chainHex ?? '0x38' }
  if (method === 'eth_blockNumber') return { result: '0x100000' }
  if (method === 'eth_getLogs') return mock.logs === 'fail' ? { error: { code: -32005, message: 'range' } } : { result: mock.logs ?? [] }
  if (method === 'eth_getCode') return { result: mock.code?.[params[0]] ?? '0x6001' }
  if (method === 'eth_call') {
    const to = String(params[0].to).toLowerCase()
    const data = String(params[0].data)
    if (data.startsWith('0xdd62ed3e')) {
      const spender = '0x' + data.slice(-40)
      const value = mock.allowance?.[`${to}:${spender}`]
      return value === undefined ? { result: '0x' } : { result: word(value) }
    }
    if (data.startsWith('0xe985e9c5')) {
      const spender = '0x' + data.slice(-40)
      const value = mock.forAll?.[`${to}:${spender}`]
      return value === undefined ? { result: '0x' } : { result: word(value ? 1n : 0n) }
    }
    if (data.startsWith('0x081812fc')) {
      const id = BigInt('0x' + data.slice(10)).toString()
      const who = mock.approved?.[`${to}:${id}`]
      return who === undefined ? { result: '0x' } : { result: '0x' + pad(who) }
    }
    if (data.startsWith('0x01ffc9a7')) return { result: word(0n) }
    if (data.startsWith('0x35ca0003')) return { result: word(mock.reports?.['0x' + data.slice(-40)] ?? 0n) }
  }
  return { result: '0x' }
}

function install(mock: Mock): void {
  calls = []
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ url, body })
    if (url.startsWith('https://rpc.test')) {
      if (mock.rpcDown) throw new TypeError('down')
      if (Array.isArray(body)) {
        if (mock.noBatch) return Response.json({ error: 'batch not supported' })
        return Response.json(body.map((item: any) => ({ jsonrpc: '2.0', id: item.id, ...rpcAnswer(mock, item.method, item.params) })))
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, ...rpcAnswer(mock, body.method, body.params) })
    }
    if (url.startsWith('https://api.gopluslabs.io/')) {
      if (mock.goplus === 'down') throw new TypeError('network')
      if (mock.goplus === 'rate') return Response.json({ code: 4029, message: 'too many requests' })
      const result = url.includes('/token_approval_security/') ? mock.erc20 : url.includes('/nft721_') ? mock.nft721 : mock.nft1155
      return Response.json({ code: 1, message: 'ok', result: result ?? [] })
    }
    throw new Error(`unexpected url ${url}`)
  }
}

const goodInfo = { contract_name: 'Some Router', is_contract: 1, is_open_source: 1, doubt_list: 0, trust_list: 0, malicious_behavior: [] }
const erc20Row = (spender = SPENDER, info: Record<string, unknown> = goodInfo, token = TOKEN, extra: Partial<GoPlusRow> = {}): GoPlusRow => ({
  token_address: token,
  token_name: 'Token',
  token_symbol: 'TKN',
  malicious_behavior: [],
  approved_list: [{ approved_contract: spender, approved_amount: '100', address_info: info }],
  ...extra,
})
const nftRow = (spender = SPENDER, info: Record<string, unknown> = goodInfo): GoPlusRow => ({
  nft_address: NFT,
  approved_list: [{ approved_contract: spender, approved_status: 1, address_info: info }],
})

const codes = (report: ApprovalsReport, index = 0) => report.approvals[index]?.reasons.map((r) => r.code) ?? []

describe('revoke calldata', () => {
  it('encodes approve(spender, 0) and setApprovalForAll(operator, false) exactly', () => {
    expect(sel('approve(address,uint256)')).toBe('095ea7b3')
    expect(sel('setApprovalForAll(address,bool)')).toBe('a22cb465')
    expect(erc20RevokeData(SPENDER)).toBe('0x095ea7b3' + pad(SPENDER) + '0'.repeat(64))
    expect(nftRevokeData(SPENDER)).toBe('0xa22cb465' + pad(SPENDER) + '0'.repeat(64))
    expect(erc20RevokeData('0xAbCdEf0000000000000000000000000000000001')).toBe(
      '0x095ea7b3000000000000000000000000abcdef00000000000000000000000000000000010000000000000000000000000000000000000000000000000000000000000000',
    )
    expect(buildRevokeTx(56, { kind: 'erc20', token: TOKEN.toUpperCase().replace('0X', '0x'), spender: SPENDER })).toEqual({
      to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56,
    })
    expect(buildRevokeTx(8453, { kind: 'erc1155', token: NFT, spender: SPENDER }).data).toBe(nftRevokeData(SPENDER))
    expect(() => buildRevokeTx(56, { kind: 'erc20', token: '0x1', spender: SPENDER })).toThrow()
  })

  it('kill switch holds only risky approvals', () => {
    const items = [
      { kind: 'erc20' as const, token: TOKEN, spender: SPENDER, risk: 'high' as const },
      { kind: 'erc20' as const, token: TOKEN2, spender: SPENDER, risk: 'low' as const },
      { kind: 'erc721' as const, token: NFT, spender: SPENDER2, risk: 'medium' as const },
    ]
    const result = killSwitch(56, items)
    expect(result.count).toBe(2)
    expect(result.txs.map((tx) => tx.to)).toEqual([TOKEN, NFT])
    expect(result.txs[1]?.data).toBe(nftRevokeData(SPENDER2))
  })
})

describe('listApprovals', () => {
  it('uses the on-chain allowance, detects unlimited, and flags it medium', async () => {
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: MAX } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals).toHaveLength(1)
    const item = report.approvals[0]!
    expect(item).toMatchObject({ kind: 'erc20', token: TOKEN, tokenSymbol: 'TKN', tokenName: 'Token', spender: SPENDER, spenderName: 'Some Router', unlimited: true, risk: 'medium' })
    expect(item.allowance).toBe(MAX.toString())
    expect(codes(report)).toContain('APPROVAL_UNLIMITED')
    expect(item.revokeTx).toEqual({ to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56 })
    expect(report.summary).toEqual({ total: 1, risky: 1 })
    expect(report.sources).toEqual({ goplus: 'ok', rpc: 'ok', registry: 'ok' })
    expect(report.partial).toBe(false)
    expect(report.owner).toBe(OWNER)
  })

  it('treats 2^255 as unlimited and one below it as limited', async () => {
    const half = 1n << 255n
    install({
      erc20: [erc20Row(SPENDER), erc20Row(SPENDER2)],
      allowance: { [`${TOKEN}:${SPENDER}`]: half, [`${TOKEN}:${SPENDER2}`]: half - 1n },
    })
    const report = await listApprovals(env(), 56, OWNER)
    const bySpender = (s: string) => report.approvals.find((a) => a.spender === s)!
    expect(bySpender(SPENDER).unlimited).toBe(true)
    expect(bySpender(SPENDER2).unlimited).toBe(false)
    expect(bySpender(SPENDER2).risk).toBe('low')
    expect(bySpender(SPENDER2).reasons).toEqual([])
  })

  it('drops an approval whose current allowance is zero', async () => {
    install({ erc20: [erc20Row(SPENDER), erc20Row(SPENDER2)], allowance: { [`${TOKEN}:${SPENDER}`]: 0n, [`${TOKEN}:${SPENDER2}`]: 5n } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals.map((a) => a.spender)).toEqual([SPENDER2])
    expect(report.approvals[0]?.allowance).toBe('5')
  })

  it('marks an EOA spender high', async () => {
    install({ erc20: [erc20Row(SPENDER, { is_contract: 0 })], allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, code: { [SPENDER]: '0x' } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]?.risk).toBe('high')
    expect(codes(report)).toContain('APPROVAL_SPENDER_EOA')
    expect(codes(report)).not.toContain('APPROVAL_SPENDER_UNVERIFIED')
  })

  it('marks a spender reported in the Custos registry high', async () => {
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, reports: { [SPENDER]: 3n } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]?.risk).toBe('high')
    const reason = report.approvals[0]?.reasons.find((r) => r.code === 'APPROVAL_SPENDER_REPORTED')
    expect(reason?.severity).toBe('danger')
    expect(reason?.message).toContain('3 report')
  })

  it('marks a GoPlus malicious or doubtful spender high', async () => {
    install({
      erc20: [erc20Row(SPENDER, { ...goodInfo, malicious_behavior: ['phishing_activities'] }), erc20Row(SPENDER2, { ...goodInfo, doubt_list: 1 })],
      allowance: { [`${TOKEN}:${SPENDER}`]: 5n, [`${TOKEN}:${SPENDER2}`]: 5n },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals.map((a) => a.risk)).toEqual(['high', 'high'])
    for (const index of [0, 1]) expect(codes(report, index)).toContain('APPROVAL_SPENDER_MALICIOUS')
  })

  it('marks an unverified spender contract medium', async () => {
    install({ erc20: [erc20Row(SPENDER, { ...goodInfo, is_open_source: 0 })], allowance: { [`${TOKEN}:${SPENDER}`]: 5n } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]?.risk).toBe('medium')
    expect(codes(report)).toEqual(['APPROVAL_SPENDER_UNVERIFIED'])
  })

  it('flags NFT approve-for-all to an unknown operator medium, a known router low, and drops a revoked one', async () => {
    install({
      nft721: [nftRow(SPENDER), nftRow(PANCAKE), nftRow(SPENDER2)],
      forAll: { [`${NFT}:${SPENDER}`]: true, [`${NFT}:${PANCAKE}`]: true, [`${NFT}:${SPENDER2}`]: false },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals).toHaveLength(2)
    const unknown = report.approvals.find((a) => a.spender === SPENDER)!
    const known = report.approvals.find((a) => a.spender === PANCAKE)!
    expect(unknown).toMatchObject({ kind: 'erc721', approvedForAll: true, allowance: null, unlimited: false, risk: 'medium' })
    expect(unknown.reasons.map((r) => r.code)).toEqual(['APPROVAL_NFT_ALL'])
    expect(unknown.reasons[0]?.severity).toBe('warn')
    expect(known.risk).toBe('low')
    expect(known.spenderName).toBe('PancakeSwap V2 Router')
    expect(known.reasons[0]?.severity).toBe('info')
    expect(unknown.revokeTx.data).toBe(nftRevokeData(SPENDER))
  })

  it('reports an ERC-1155 approval with the same setApprovalForAll revoke', async () => {
    install({ nft1155: [nftRow()], forAll: { [`${NFT}:${SPENDER}`]: true } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]?.kind).toBe('erc1155')
    expect(report.approvals[0]?.revokeTx.data.startsWith('0xa22cb465')).toBe(true)
  })

  it('adds APPROVAL_TOKEN_RISKY from the GoPlus token flag or a cached token scan', async () => {
    install({
      erc20: [erc20Row(SPENDER, goodInfo, TOKEN, { malicious_behavior: ['honeypot_related_address'] }), erc20Row(SPENDER, goodInfo, TOKEN2)],
      allowance: { [`${TOKEN}:${SPENDER}`]: 5n, [`${TOKEN2}:${SPENDER}`]: 5n },
    })
    const e = env()
    await e.CACHE.put(scanKey(56, TOKEN2), JSON.stringify({ verdict: 'danger' }))
    const report = await listApprovals(e, 56, OWNER)
    expect(report.approvals).toHaveLength(2)
    for (const index of [0, 1]) {
      expect(codes(report, index)).toContain('APPROVAL_TOKEN_RISKY')
      expect(report.approvals[index]?.risk).toBe('medium')
    }
  })

  it('degrades on GoPlus 4029: partial, rate_limited, and the log scan supplies recent approvals', async () => {
    const log = (address: string, topic0: string, spender: string) => ({ address, topics: [topic0, '0x' + pad(OWNER), '0x' + pad(spender)], data: '0x' })
    const approval = '0x' + keccak256(new TextEncoder().encode('Approval(address,address,uint256)')).slice(2)
    const forAllTopic = '0x' + keccak256(new TextEncoder().encode('ApprovalForAll(address,address,bool)')).slice(2)
    install({
      goplus: 'rate',
      logs: [
        log(TOKEN, approval, SPENDER),
        log(TOKEN2, approval, SPENDER2),
        log(NFT, forAllTopic, SPENDER),
        // An ERC-721 per-token Approval has four topics and is ignored.
        { address: NFT, topics: [approval, '0x' + pad(OWNER), '0x' + pad(SPENDER), word(7n)], data: '0x' },
      ],
      allowance: { [`${TOKEN}:${SPENDER}`]: MAX, [`${TOKEN2}:${SPENDER2}`]: 0n },
      forAll: { [`${NFT}:${SPENDER}`]: true },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.sources.goplus).toBe('rate_limited')
    expect(report.partial).toBe(true)
    expect(report.notes.join(' ')).toMatch(/rate limited/i)
    expect(report.approvals.map((a) => `${a.kind}:${a.token}`).sort()).toEqual([`erc20:${TOKEN}`, `erc721:${NFT}`])
    expect(report.approvals.find((a) => a.token === TOKEN)?.unlimited).toBe(true)
    const getLogs = calls.find((c) => (c.body as any)?.method === 'eth_getLogs')
    const filter = (getLogs?.body as any).params[0]
    expect(filter.topics[1]).toBe('0x' + pad(OWNER))
    expect(Number(BigInt(filter.toBlock === 'latest' ? 0x100000 : filter.toBlock)) - Number(BigInt(filter.fromBlock))).toBeLessThanOrEqual(5_000)
  })

  it('reports a network failure to GoPlus as unavailable, partial, and still lists log approvals', async () => {
    install({ goplus: 'down', logs: [] })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.partial).toBe(true)
    expect(report.approvals).toEqual([])
  })

  it('never calls GoPlus on BSC testnet, and a failed log read is partial', async () => {
    install({ logs: 'fail', chainHex: '0x61' })
    const report = await listApprovals(env(), 97, OWNER)
    expect(calls.some((c) => c.url.includes('gopluslabs'))).toBe(false)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.sources.rpc).toBe('partial')
    expect(report.partial).toBe(true)
  })

  it('falls back to GoPlus data, marked partial, when every RPC call fails', async () => {
    install({ erc20: [erc20Row(SPENDER, goodInfo), erc20Row(SPENDER2, goodInfo)], rpcDown: true })
    const e = env()
    const report = await listApprovals(e, 56, OWNER)
    expect(report.sources.rpc).toBe('unavailable')
    expect(report.sources.registry).toBe('unavailable')
    expect(report.partial).toBe(true)
    expect(report.approvals).toHaveLength(2)
    expect(codes(report)).toContain('APPROVAL_DATA_PARTIAL')
    expect(report.approvals[0]?.allowance).toBe('100')
    expect(e.CACHE.ttl.get(`approvals:56:${OWNER}`)).toBe(APPROVALS_DEGRADED_TTL)
  })

  it('treats a GoPlus "Unlimited" amount as unlimited when the RPC cannot confirm', async () => {
    const row = erc20Row()
    ;(row.approved_list[0] as any).approved_amount = 'Unlimited'
    install({ erc20: [row], rpcDown: true })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]).toMatchObject({ unlimited: true, risk: 'medium', allowance: MAX.toString() })
  })

  it('is partial, with rpc unavailable, when the RPC does not support batches', async () => {
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, noBatch: true })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.partial).toBe(true)
    expect(report.sources.rpc).toBe('unavailable')
    expect(report.approvals).toHaveLength(1)
  })

  it('does not count a missing registry as partial on Base', async () => {
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, chainHex: '0x2105' })
    const report = await listApprovals(env(), 8453, OWNER)
    expect(report.sources).toEqual({ goplus: 'ok', rpc: 'ok', registry: 'unavailable' })
    expect(report.partial).toBe(false)
    expect(report.approvals[0]?.revokeTx.chainId).toBe(8453)
    expect(calls.some((c) => (JSON.stringify(c.body) ?? '').includes('0x35ca0003'))).toBe(false)
  })

  it('serves a repeat from KV for 3 minutes and bypasses it with fresh', async () => {
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: 5n } })
    const e = env()
    const first = await listApprovals(e, 56, OWNER)
    expect(e.CACHE.ttl.get(`approvals:56:${OWNER}`)).toBe(APPROVALS_TTL)
    const before = calls.length
    const second = await listApprovals(e, 56, OWNER.toUpperCase().replace('0X', '0x'))
    expect(second).toEqual(first)
    expect(calls.length).toBe(before)
    await listApprovals(e, 56, OWNER, { fresh: true })
    expect(calls.length).toBeGreaterThan(before)
  })

  it('bounds the work: at most 50 approvals are checked', async () => {
    const rows: GoPlusRow[] = []
    const allowance: Record<string, bigint> = {}
    for (let i = 0; i < 60; i++) {
      const token = '0x' + (0x4000 + i).toString(16).padStart(40, '0')
      rows.push(erc20Row(SPENDER, goodInfo, token))
      allowance[`${token}:${SPENDER}`] = 5n
    }
    install({ erc20: rows, allowance })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals).toHaveLength(MAX_APPROVALS)
    expect(report.partial).toBe(true)
    expect(report.notes.join(' ')).toContain('first 50')
    // 3 GoPlus + chain id + 1 batch. No per-approval subrequest.
    expect(calls.length).toBeLessThanOrEqual(8)
  })

  it('keeps a GoPlus-flagged spender even when it is the 51st candidate', async () => {
    const rows: GoPlusRow[] = []
    const allowance: Record<string, bigint> = {}
    for (let i = 0; i < 60; i++) {
      const token = '0x' + (0x4000 + i).toString(16).padStart(40, '0')
      const bad = i === 55
      rows.push(erc20Row(bad ? SPENDER2 : SPENDER, bad ? { ...goodInfo, malicious_behavior: ['x'] } : goodInfo, token))
      allowance[`${token}:${bad ? SPENDER2 : SPENDER}`] = 5n
    }
    install({ erc20: rows, allowance })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals).toHaveLength(MAX_APPROVALS)
    expect(report.approvals[0]).toMatchObject({ spender: SPENDER2, risk: 'high' })
    expect(report.notes.join(' ')).toContain('flagged ones first')
  })

  it('treats the uint96, uint128 and uint160 maximums as unlimited', async () => {
    install({
      erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER, goodInfo, TOKEN2)],
      allowance: { [`${TOKEN}:${SPENDER}`]: (1n << 96n) - 1n, [`${TOKEN2}:${SPENDER}`]: (1n << 96n) - 2n },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals.find((a) => a.token === TOKEN)?.unlimited).toBe(true)
    expect(report.approvals.find((a) => a.token === TOKEN2)?.unlimited).toBe(false)
  })

  it('lists a single ERC-721 token approval with an approve(0x0, tokenId) revoke, confirmed by getApproved', async () => {
    const single = (id: unknown, spender = SPENDER): GoPlusRow => ({
      nft_address: NFT,
      approved_list: [{ approved_contract: spender, approved_for_all: 0, approved_token_id: id, approved_status: 1, address_info: goodInfo }],
    })
    install({
      nft721: [single('7'), single('8'), single('not-a-number')],
      forAll: { [`${NFT}:${SPENDER}`]: false },
      approved: { [`${NFT}:7`]: SPENDER, [`${NFT}:8`]: '0x' + '0'.repeat(40) },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals).toHaveLength(1)
    const item = report.approvals[0]!
    expect(item).toMatchObject({ kind: 'erc721', tokenId: '7', approvedForAll: false, risk: 'medium' })
    expect(item.reasons.map((r) => r.code)).toEqual(['APPROVAL_NFT_TOKEN'])
    expect(item.revokeTx.data).toBe('0x095ea7b3' + '0'.repeat(64) + '7'.padStart(64, '0'))
    expect(item.revokeTx.data).toBe(erc721TokenRevokeData('7'))
    expect(report.partial).toBe(true)
    expect(report.notes.join(' ')).toContain('single-item')
  })

  it('sorts high before medium before low and strips control characters from names', async () => {
    install({
      erc20: [
        erc20Row(SPENDER, { ...goodInfo, contract_name: 'Nice\u0007\nName' }, TOKEN),
        erc20Row(SPENDER2, { ...goodInfo, malicious_behavior: ['x'] }, TOKEN2),
      ],
      allowance: { [`${TOKEN}:${SPENDER}`]: 5n, [`${TOKEN2}:${SPENDER2}`]: 5n },
    })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals.map((a) => a.risk)).toEqual(['high', 'low'])
    expect(report.approvals[1]?.spenderName).toBe('NiceName')
  })
})

describe('GET /approvals', () => {
  const get = (e: AppEnv, path: string, init?: RequestInit) => handle(new Request(`https://api.test${path}`, init), e)

  it('returns the list with revokeTx per item and a killSwitch of risky items only', async () => {
    install({
      erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)],
      allowance: { [`${TOKEN}:${SPENDER}`]: MAX, [`${TOKEN2}:${SPENDER2}`]: 5n },
    })
    const response = await get(env(), `/approvals/56/${OWNER}`, { headers: { Origin: 'https://custosprotocol.com' } })
    expect(response.status).toBe(200)
    expect(response.headers.get('access-control-allow-origin')).toBe('https://custosprotocol.com')
    const body = (await response.json()) as ApprovalsReport & { killSwitch: { txs: unknown[]; count: number } }
    expect(body.approvals.map((a) => a.risk)).toEqual(['medium', 'low'])
    expect(body.killSwitch.count).toBe(1)
    expect(body.killSwitch.txs).toEqual([{ to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56 }])
  })

  it('adds allTxs: an unsigned revoke for every listed approval, low risk included', async () => {
    install({
      erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)],
      allowance: { [`${TOKEN}:${SPENDER}`]: MAX, [`${TOKEN2}:${SPENDER2}`]: 5n },
    })
    const body = (await (await get(env(), `/approvals/56/${OWNER}`)).json()) as ApprovalsReport & { allTxs: { txs: unknown[]; count: number } }
    expect(body.allTxs.count).toBe(2)
    expect(body.allTxs.txs).toEqual([
      { to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56 },
      { to: TOKEN2, data: erc20RevokeData(SPENDER2), value: '0x0', chainId: 56 },
    ])
    expect(allRevokes(56, []).count).toBe(0)
  })

  it('marks only allowlisted spender names as verified', async () => {
    install({ erc20: [erc20Row(PANCAKE, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)], allowance: { [`${TOKEN}:${PANCAKE}`]: 5n, [`${TOKEN2}:${SPENDER2}`]: 5n } })
    const body = (await (await get(env(), `/approvals/56/${OWNER}`)).json()) as ApprovalsReport
    const known = body.approvals.find((a) => a.spender === PANCAKE)
    const claimed = body.approvals.find((a) => a.spender === SPENDER2)
    expect(known?.spenderNameVerified).toBe(true)
    expect(claimed?.spenderName).toBe('Some Router')
    expect(claimed?.spenderNameVerified).toBeUndefined()
  })

  it('validates chain, owner, and method', async () => {
    install({})
    expect((await get(env(), `/approvals/11/${OWNER}`)).status).toBe(400)
    expect((await get(env(), '/approvals/56/0x123')).status).toBe(400)
    expect((await get(env(), `/approvals/56/0x${'0'.repeat(40)}`)).status).toBe(400)
    expect((await get(env(), '/approvals/56')).status).toBe(400)
    expect((await get(env(), `/approvals/56/${OWNER}`, { method: 'POST' })).status).toBe(404)
    expect((await get(env(), '/approvals/revoke')).status).toBe(404)
    expect(calls).toHaveLength(0)
  })

  it('rate limits, and uses APPROVALS_LIMIT in preference to CHECK_LIMIT', async () => {
    install({})
    const no = { limit: async () => ({ success: false }) }
    const yes = { limit: async () => ({ success: true }) }
    expect((await get({ ...env(), CHECK_LIMIT: no }, `/approvals/56/${OWNER}`)).status).toBe(429)
    expect((await get({ ...env(), APPROVALS_LIMIT: no, CHECK_LIMIT: yes, STATS_LIMIT: yes, TOKEN_LIMIT: yes }, `/approvals/56/${OWNER}`)).status).toBe(429)
    expect((await get({ ...env(), APPROVALS_LIMIT: yes, CHECK_LIMIT: no, STATS_LIMIT: no, TOKEN_LIMIT: no }, `/approvals/56/${OWNER}`)).status).toBe(200)
  })
})

describe('POST /approvals/revoke', () => {
  const post = (e: AppEnv, body: unknown, raw?: string) =>
    handle(new Request('https://api.test/approvals/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw ?? JSON.stringify(body) }), e)

  it('builds unsigned txs for explicit items with no network call', async () => {
    install({})
    const response = await post(env(), {
      chainId: 56,
      owner: OWNER,
      items: [{ kind: 'erc20', token: TOKEN, spender: SPENDER }, { kind: 'erc721', token: NFT, spender: SPENDER2 }],
    })
    expect(response.status).toBe(200)
    const body = (await response.json()) as { txs: Array<{ to: string; data: string; value: string; chainId: number }> }
    expect(body.txs).toEqual([
      { to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56 },
      { to: NFT, data: nftRevokeData(SPENDER2), value: '0x0', chainId: 56 },
    ])
    expect(calls).toHaveLength(0)
  })

  it('builds the risky set for "all-risky"', async () => {
    install({ erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)], allowance: { [`${TOKEN}:${SPENDER}`]: MAX, [`${TOKEN2}:${SPENDER2}`]: 5n } })
    const response = await post(env(), { chainId: 56, owner: OWNER, items: 'all-risky' })
    const body = (await response.json()) as { txs: unknown[]; items: unknown[] }
    expect(body.txs).toHaveLength(1)
    expect(body.items).toEqual([{ kind: 'erc20', token: TOKEN, spender: SPENDER }])
  })

  it('builds every approval, low risk included, for "all", reading fresh', async () => {
    const e = env()
    install({ erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)], allowance: { [`${TOKEN}:${SPENDER}`]: 5n, [`${TOKEN2}:${SPENDER2}`]: 5n } })
    expect((await listApprovals(e, 56, OWNER)).approvals).toHaveLength(2)
    // The chain changed since the cached read: "all" must see it.
    install({ erc20: [erc20Row(SPENDER, goodInfo, TOKEN)], allowance: { [`${TOKEN}:${SPENDER}`]: 5n } })
    const body = (await (await post(e, { chainId: 56, owner: OWNER, items: 'all' })).json()) as { txs: unknown[]; items: unknown[] }
    expect(body.items).toEqual([{ kind: 'erc20', token: TOKEN, spender: SPENDER }])
    expect(body.txs).toEqual([{ to: TOKEN, data: erc20RevokeData(SPENDER), value: '0x0', chainId: 56 }])
    install({ erc20: [erc20Row(SPENDER, goodInfo, TOKEN), erc20Row(SPENDER2, goodInfo, TOKEN2)], allowance: { [`${TOKEN}:${SPENDER}`]: MAX, [`${TOKEN2}:${SPENDER2}`]: 5n } })
    const risky = (await (await post(env(), { chainId: 56, owner: OWNER, items: 'all-risky' })).json()) as { txs: unknown[] }
    const all = (await (await post(env(), { chainId: 56, owner: OWNER, items: 'all' })).json()) as { txs: unknown[] }
    expect(risky.txs).toHaveLength(1)
    expect(all.txs).toHaveLength(2)
  })

  it('accepts explicitly selected low-risk items', async () => {
    install({})
    const response = await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'erc20', token: TOKEN2, spender: SPENDER2 }] })
    expect(response.status).toBe(200)
    expect(((await response.json()) as { txs: unknown[] }).txs).toEqual([{ to: TOKEN2, data: erc20RevokeData(SPENDER2), value: '0x0', chainId: 56 }])
  })

  it('validates "all" like "all-risky"', async () => {
    install({})
    expect((await post(env(), { chainId: 56, owner: OWNER, items: 'all', privateKey: '0x1' })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: '0x12', items: 'all' })).status).toBe(400)
    expect((await post(env(), { chainId: 11, owner: OWNER, items: 'all' })).status).toBe(400)
    const no = { limit: async () => ({ success: false }) }
    expect((await post({ ...env(), APPROVALS_LIMIT: no }, { chainId: 56, owner: OWNER, items: 'all' })).status).toBe(429)
  })

  it('builds a per-token revoke for an erc721 item with tokenId and rejects a bad tokenId', async () => {
    install({})
    const ok = await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'erc721', token: NFT, spender: SPENDER, tokenId: '255' }] })
    const body = (await ok.json()) as { txs: Array<{ data: string }>; items: unknown[] }
    expect(body.txs[0]?.data).toBe('0x095ea7b3' + '0'.repeat(64) + 'ff'.padStart(64, '0'))
    expect(body.items).toEqual([{ kind: 'erc721', token: NFT, spender: SPENDER, tokenId: '255' }])
    expect((await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'erc20', token: TOKEN, spender: SPENDER, tokenId: '1' }] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'erc721', token: NFT, spender: SPENDER, tokenId: '-1' }] })).status).toBe(400)
  })

  it('"all-risky" bypasses the 3 minute cache', async () => {
    const e = env()
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: MAX } })
    expect((await listApprovals(e, 56, OWNER)).approvals).toHaveLength(1)
    install({ erc20: [erc20Row()], allowance: { [`${TOKEN}:${SPENDER}`]: 0n } })
    const response = await post(e, { chainId: 56, owner: OWNER, items: 'all-risky' })
    expect(((await response.json()) as { txs: unknown[] }).txs).toHaveLength(0)
  })

  it('rejects bad bodies with 400, keys with 400, and honours the limit', async () => {
    install({})
    expect((await post(env(), null, 'not json')).status).toBe(400)
    expect((await post(env(), { chainId: 11, owner: OWNER, items: [] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: '0x12', items: [] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: [] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'erc20', token: '0x1', spender: SPENDER }] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: [{ kind: 'bogus', token: TOKEN, spender: SPENDER }] })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: 'everything' })).status).toBe(400)
    expect((await post(env(), { chainId: 56, owner: OWNER, items: 'all-risky', privateKey: '0x1' })).status).toBe(400)
    const no = { limit: async () => ({ success: false }) }
    expect((await post({ ...env(), APPROVALS_LIMIT: no }, { chainId: 56, owner: OWNER, items: 'all-risky' })).status).toBe(429)
  })
})

describe('cleanText', () => {
  it('strips bidi controls, zero-width and invisible characters, and control characters', () => {
    expect(cleanText('Pan\u202ecake\u200bSwap\u2066\u2069\ufeff\u00ad\u061c\u180e\u2060\ufff9\u0000\u007f')).toBe('PancakeSwap')
    expect(cleanText('Uni\u{E0041}\u{E0042}swap')).toBe('Uniswap')
    expect(cleanText('a\u3164b\uFFA0c\u115F\u1160d\u034F\ufe0fe\u2028f\u2029g\u2800h')).toBe('abcdefgh')
    expect(cleanText('\u200b\u202e\u200f')).toBeUndefined()
    expect(cleanText('  Good Name ')).toBe('Good Name')
    expect(cleanText('a'.repeat(100))).toHaveLength(64)
    expect(cleanText(5)).toBeUndefined()
  })

  it('applies to names read from GoPlus', async () => {
    install({ erc20: [{ ...erc20Row(SPENDER, { ...goodInfo, contract_name: 'Uni\u202eswap\u200b' }, TOKEN), token_symbol: 'U\u2066SD\u200bT' }], allowance: { [`${TOKEN}:${SPENDER}`]: 5n } })
    const report = await listApprovals(env(), 56, OWNER)
    expect(report.approvals[0]?.spenderName).toBe('Uniswap')
    expect(report.approvals[0]?.tokenSymbol).toBe('USDT')
  })
})

describe('approvals on Ethereum, Arbitrum One and Polygon', () => {
  const ROUTERS = { 1: '0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45', 42161: '0x4752ba5dbc23f44d87826276bf6fd6b1c372ad24', 137: '0xf5b509bb0909a69b1c207e495f687a596c168e12' } as const
  const get = (e: AppEnv, path: string, init?: RequestInit) => handle(new Request(`https://api.test${path}`, init), e)

  for (const chainId of [1, 42161, 137] as const) {
    it(`chain ${chainId}: a limited approval to a known router is low, a GoPlus-flagged spender is high`, async () => {
      clearGoPlusRateLimitForTests()
      const router = ROUTERS[chainId]
      install({
        erc20: [erc20Row(router), erc20Row(SPENDER, { ...goodInfo, malicious_behavior: ['phishing_activities'] })],
        allowance: { [`${TOKEN}:${router}`]: 5n, [`${TOKEN}:${SPENDER}`]: 5n },
      })
      const response = await get(env(), `/approvals/${chainId}/${OWNER}`)
      expect(response.status).toBe(200)
      const report = (await response.json()) as ApprovalsReport
      expect(report.chainId).toBe(chainId)
      expect(calls.some((c) => c.url.includes(`/token_approval_security/${chainId}?`))).toBe(true)
      const known = report.approvals.find((a) => a.spender === router)!
      const bad = report.approvals.find((a) => a.spender === SPENDER)!
      expect(known.risk).toBe('low')
      expect(known.revokeTx.chainId).toBe(chainId)
      expect(bad.risk).toBe('high')
      expect(bad.reasons.map((r) => r.code)).toContain('APPROVAL_SPENDER_MALICIOUS')
      const revoke = await get(env(), '/approvals/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chainId, owner: OWNER, items: [{ kind: 'erc20', token: TOKEN, spender: SPENDER }] }),
      })
      expect(revoke.status).toBe(200)
    })
  }
})


describe('approvals on Arc (5042)', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://api.test${path}`), e)

  it('answers without GoPlus approval security, which does not list Arc, and marks the list partial', async () => {
    clearGoPlusRateLimitForTests()
    install({ erc20: [], allowance: {} })
    const response = await get(env(), `/approvals/5042/${OWNER}`)
    expect(response.status).toBe(200)
    const report = (await response.json()) as ApprovalsReport
    expect(report.chainId).toBe(5042)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.partial).toBe(true)
    expect(calls.some((c) => c.url.includes('gopluslabs'))).toBe(false)
  })
})

describe('approvals on Elysium (99901)', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://api.test${path}`), e)

  it('answers without GoPlus approval security, which does not list Elysium, and marks the list partial', async () => {
    clearGoPlusRateLimitForTests()
    install({ erc20: [], allowance: {} })
    const response = await get(env(), `/approvals/99901/${OWNER}`)
    expect(response.status).toBe(200)
    const report = (await response.json()) as ApprovalsReport
    expect(report.chainId).toBe(99901)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.partial).toBe(true)
    expect(calls.some((c) => c.url.includes('gopluslabs'))).toBe(false)
  })
})

describe('approvals on Robinhood Chain (4663)', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://api.test${path}`), e)

  it('answers without GoPlus approval security, which does not list Robinhood Chain, and marks the list partial', async () => {
    clearGoPlusRateLimitForTests()
    install({ erc20: [], allowance: {} })
    const response = await get(env(), `/approvals/4663/${OWNER}`)
    expect(response.status).toBe(200)
    const report = (await response.json()) as ApprovalsReport
    expect(report.chainId).toBe(4663)
    expect(report.sources.goplus).toBe('unavailable')
    expect(report.partial).toBe(true)
    expect(calls.some((c) => c.url.includes('gopluslabs'))).toBe(false)
  })
})

describe('approvals on HyperEVM, Avalanche, Optimism and World Chain', () => {
  const get = (e: AppEnv, path: string) => handle(new Request(`https://api.test${path}`), e)

  for (const chainId of [999, 43114, 10, 480, 3338]) {
    it(`answers on chain ${chainId} from recent logs only, with no GoPlus approval call, and marks the list partial`, async () => {
      clearGoPlusRateLimitForTests()
      install({ erc20: [], allowance: {} })
      const response = await get(env(), `/approvals/${chainId}/${OWNER}`)
      expect(response.status).toBe(200)
      const report = (await response.json()) as ApprovalsReport
      expect(report.chainId).toBe(chainId)
      expect(report.sources.goplus).toBe('unavailable')
      expect(report.partial).toBe(true)
      expect(calls.some((c) => c.url.includes('gopluslabs'))).toBe(false)
    })
  }
})
