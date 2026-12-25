import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { isAccountControl } from '../src/starknet/analyze'
import { FELT_PRIME, feltHex, MAX_U256, parseFelt, selectorFromName, u256 } from '../src/starknet/felt'
import { isStarknetBody, MAX_CALLDATA_PER_CALL, MAX_CALLDATA_TOTAL, MAX_CALLS, parseStarknetTx } from '../src/starknet/parse'
import { executeCalldata, invokeV3, resetStarknetRpcCache, SN_MAIN, STARKNET_PUBLIC_RPCS, starknetRpcs } from '../src/starknet/rpc'
import { SN_ETH, SN_STRK, SN_USDC, STARKGATE_BRIDGES, STARKNET_TOKENS } from '../src/starknet/tokens'
import { counterKey, normalizeChains, readUsage, recordCheck } from '../src/telemetry'
import type { AppEnv } from '../src/types'
import type { StarknetCheckResponse } from '../src/starknet/check'
import { answerPrices, isCoinGecko, NO_PRICES, settled, type CoinGecko } from './coingecko'

const RPC = 'https://starknet-rpc.test'
const [ZAN, PUBLICNODE] = STARKNET_PUBLIC_RPCS as [string, string]
const pad = (hex: string) => feltHex(BigInt(hex))
const ACCOUNT = pad('0xacc0')
const STRANGER = pad('0xbad1')
const TOKEN = pad('0x70ce1')
const CONTRACT = pad('0xc0de')
const STRK_BRIDGE = '0x0594c1582459ea03f77deaf9eb7e3917d6994a03c13405ba42867f83d85f085d'
const ONE = 10n ** 18n
const LOW = (1n << 128n) - 1n

const split = (amount: bigint): string[] => ['0x' + (amount & LOW).toString(16), '0x' + (amount >> 128n).toString(16)]
const call = (contract_address: string, entrypoint: string, calldata: string[] = []) => ({ contract_address, entrypoint, calldata })
const approve = (token: string, spender: string, amount: bigint) => call(token, 'approve', [spender, ...split(amount)])
const transfer = (token: string, to: string, amount: bigint) => call(token, 'transfer', [to, ...split(amount)])
const body = (...calls: unknown[]) => ({ chain: 'starknet', account: ACCOUNT, calls })

/** A FUNCTION_INVOCATION node of a trace. */
const node = (contract: string, events: unknown[] = [], calls: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  contract_address: contract, entry_point_selector: '0x1', caller_address: ACCOUNT, calldata: [], events, calls, is_reverted: false, ...extra,
})
const event = (name: string, a: string, b: string, amount: bigint) => ({ order: 0, keys: [selectorFromName(name), a, b], data: split(amount) })
/** Cairo 0 layout: everything in data. */
const legacyEvent = (name: string, a: string, b: string, amount: bigint) => ({ order: 0, keys: [selectorFromName(name)], data: [a, b, ...split(amount)] })
const nftEvent = (name: string, a: string, b: string, id: bigint) => ({ order: 0, keys: [selectorFromName(name), a, b, ...split(id)], data: [] })

interface Node {
  chainId?: string
  /** Transport failure for every method. */
  down?: boolean
  nonceError?: { code: number; message: string }
  /** Inner calls of the account's execute_invocation. */
  calls?: unknown[]
  revert?: string
  simError?: { code: number; message: string; data?: unknown }
  /** The whole result of simulateTransactions. */
  simResult?: unknown
  /** By token. Absent tokens answer with a contract error. */
  balances?: Record<string, bigint>
  /** decimals() by token. */
  decimals?: Record<string, bigint>
  /** Only balance_of exists. */
  snakeOnly?: boolean
}

/** Prices for the checks of one test. Null: CoinGecko cannot be reached, as in every other test. */
let market: CoinGecko | null = null
let sent: { url: string; method: string; params: unknown[] }[] = []
const original = globalThis.fetch

function install(nodes: Record<string, Node>): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (market && isCoinGecko(url)) return answerPrices(market, url)
    const target = nodes[url]
    if (!target) throw new Error(`unexpected fetch ${url}`)
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
    sent.push({ url, method, params })
    if (target.down) return new Response('down', { status: 503 })
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
    const fail = (error: unknown) => Response.json({ jsonrpc: '2.0', id: 1, error })
    if (method === 'starknet_chainId') return ok(target.chainId ?? SN_MAIN)
    if (method === 'starknet_getNonce') return target.nonceError ? fail(target.nonceError) : ok('0x5')
    if (method === 'starknet_call') {
      const request = params[0] as { contract_address: string; entry_point_selector: string }
      if (pad(request.entry_point_selector) === selectorFromName('decimals')) {
        const decimals = target.decimals?.[pad(request.contract_address)]
        return decimals === undefined ? fail({ code: 40, message: 'Contract error' }) : ok(['0x' + decimals.toString(16)])
      }
      const balance = target.balances?.[pad(request.contract_address)]
      if (balance === undefined) return fail({ code: 40, message: 'Contract error' })
      if (target.snakeOnly && pad(request.entry_point_selector) !== selectorFromName('balance_of')) return fail({ code: 21, message: 'Entrypoint does not exist' })
      return ok(split(balance))
    }
    if (target.simError) return fail(target.simError)
    if (target.simResult !== undefined) return ok(target.simResult)
    const execute_invocation = target.revert !== undefined ? { revert_reason: target.revert } : node(ACCOUNT, [], target.calls ?? [])
    return ok([{ transaction_trace: { type: 'INVOKE', execute_invocation }, fee_estimation: {} }])
  }
}

class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}

function env(kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'x', RPC_URL_STARKNET: RPC, ...extra } as AppEnv
}

const post = (payload: unknown, path = '/check') => new Request(`https://custos.test${path}`, {
  method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
})

async function check(payload: unknown, on: AppEnv = env()): Promise<StarknetCheckResponse> {
  const response = await handle(post(payload), on)
  expect(response.status).toBe(200)
  const result = (await response.json()) as StarknetCheckResponse
  // Holds for every check: missing data is never safe, and no text claims Custos blocked anything.
  if (!result.complete) expect(result.verdict).not.toBe('safe')
  expect(JSON.stringify(result)).not.toMatch(/\bblock(?:s|ed)\b/i)
  expect(JSON.stringify(result)).not.toMatch(/[–—]/)
  return result
}

const codes = (result: StarknetCheckResponse, severity?: string) =>
  result.reasons.filter((reason) => !severity || reason.severity === severity).map((reason) => reason.code)

beforeEach(() => {
  market = null
  sent = []
  resetStarknetRpcCache()
})
afterEach(() => {
  globalThis.fetch = original
})

describe('Starknet felts and selectors', () => {
  it('computes starknet_keccak selectors', () => {
    expect(selectorFromName('approve')).toBe('0x0219209e083275171774dab1df80982e9df2096516f06319c5c6d71ae0a8480c')
    expect(selectorFromName('transfer')).toBe('0x0083afd3f4caedc6eebf44246fe54e38c95e3179a5ec9ea81740eca5b482d12e')
  })

  it('accepts felts below the Stark prime only', () => {
    expect(FELT_PRIME).toBe(2n ** 251n + 17n * 2n ** 192n + 1n)
    expect(parseFelt('0x' + (FELT_PRIME - 1n).toString(16))).toBe(FELT_PRIME - 1n)
    expect(parseFelt('0x' + FELT_PRIME.toString(16))).toBeNull()
    for (const bad of ['', '0x', '12', '0xzz', '0x' + '1'.repeat(65), 5, null]) expect(parseFelt(bad)).toBeNull()
    expect(parseFelt('12', true)).toBe(12n)
  })

  it('reads a u256 low half first', () => {
    expect(u256(1n, 1n)).toBe((1n << 128n) + 1n)
    expect(u256(1n << 128n, 0n)).toBeNull()
    expect(u256(1n, undefined)).toBeNull()
  })

  it('keeps every listed address normalised', () => {
    for (const address of [...STARKNET_TOKENS.map((token) => token.address), ...STARKGATE_BRIDGES.keys()]) expect(address).toBe(pad(address))
    expect(STARKNET_TOKENS.map((token) => token.symbol)).toEqual(['ETH', 'STRK', 'USDC', 'USDC.e', 'USDT', 'WBTC', 'DAI', 'wstETH'])
    expect(STARKGATE_BRIDGES.size).toBe(7)
  })
})

describe('Starknet input', () => {
  it('normalises addresses, names and calldata', () => {
    const tx = parseStarknetTx({ chain: 'starknet', account: '0xACC0', calls: [call('0x4718F5A0FC34CC1AF16A1CDEE98FFB20C31F5CD61D6AB07201858F4287C938D', 'approve', ['0xAB', '10', '0x0'])] })
    expect(tx.account).toBe(ACCOUNT)
    expect(tx.calls[0]).toEqual({ to: SN_STRK, selector: selectorFromName('approve'), entrypoint: 'approve', calldata: [pad('0xab'), pad('0xa'), pad('0x0')] })
  })

  it('accepts entry_point and a bare selector, and names a known selector', () => {
    const tx = parseStarknetTx(body({ contract_address: CONTRACT, entry_point: 'foo', calldata: [] }, { contract_address: CONTRACT, selector: selectorFromName('transfer'), calldata: [] }))
    expect(tx.calls.map((item) => item.entrypoint)).toEqual(['foo', 'transfer'])
  })

  it('rejects bad input with a 400 and no network call', async () => {
    install({})
    const good = approve(SN_STRK, STRANGER, 1n)
    const bad: unknown[] = [
      { chain: 'starknet' },
      { chain: 'starknet', account: ACCOUNT, calls: [] },
      { chain: 'starknet', account: '0x0', calls: [good] },
      { chain: 'starknet', account: '0x' + FELT_PRIME.toString(16), calls: [good] },
      { chain: 'starknet', account: 'not-hex', calls: [good] },
      { ...body(good), from: ACCOUNT },
      { ...body(good), chainId: 1 },
      { ...body(good), chain: 'Starknet' },
      { ...body(good), signer: 'x' },
      body({ ...good, extra: 1 }),
      body({ ...good, contract_address: '0x' + 'f'.repeat(64) }),
      body({ ...good, entrypoint: 'bad name' }),
      body({ ...good, selector: '0x1' }),
      body({ contract_address: CONTRACT, calldata: [] }),
      body({ ...good, calldata: ['0x' + FELT_PRIME.toString(16)] }),
      body({ ...good, calldata: 'x' }),
      body({ ...good, calldata: new Array(MAX_CALLDATA_PER_CALL + 1).fill('0x1') }),
      body(...new Array(MAX_CALLS + 1).fill(good)),
      body(...new Array(5).fill({ ...good, calldata: new Array(Math.ceil((MAX_CALLDATA_TOTAL + 1) / 5)).fill('0x1') })),
      body(null),
    ]
    for (const payload of bad) expect((await handle(post(payload), env())).status, JSON.stringify(payload).slice(0, 120)).toBe(400)
    expect(sent).toEqual([])
  })

  it('refuses a private key field', async () => {
    const response = await handle(post({ ...body(approve(SN_STRK, STRANGER, 1n)), privateKey: '0x1' }), env())
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toContain('does not accept keys')
  })

  it('explains the shape when Starknet is sent as a chainId', async () => {
    const response = await handle(post({ chainId: 'starknet', from: '0x1', to: '0x2', data: '0x', value: '0' }), env())
    expect(response.status).toBe(400)
    expect(((await response.json()) as { error: string }).error).toContain('"chain": "starknet"')
  })

  it('leaves EVM and Solana bodies alone', async () => {
    expect(isStarknetBody({ chain: 'solana' })).toBe(false)
    expect(isStarknetBody({ chain: 'solana', chainId: 'starknet' })).toBe(false)
    expect(isStarknetBody({ chainId: 56 })).toBe(false)
    const response = await handle(post({ chain: 'solana' }), env())
    expect(((await response.json()) as { error: string }).error).toContain('Solana')
  })
})

describe('Starknet RPC', () => {
  it('encodes the Cairo 1 multicall', () => {
    const tx = parseStarknetTx(body(transfer(SN_STRK, STRANGER, 7n), call(CONTRACT, 'foo')))
    const short = (value: string) => '0x' + BigInt(value).toString(16)
    expect(executeCalldata(tx)).toEqual([
      '0x2',
      short(SN_STRK), short(selectorFromName('transfer')), '0x3', '0xbad1', '0x7', '0x0',
      short(CONTRACT), short(selectorFromName('foo')), '0x0',
    ])
  })

  it('sends an unsigned v3 invoke with zero bounds and the two skip flags', async () => {
    install({ [RPC]: {} })
    await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect(sent.map((item) => item.method)).toEqual(['starknet_chainId', 'starknet_getNonce', 'starknet_simulateTransactions'])
    const [block, txs, flags] = sent[2]!.params as [unknown, Record<string, unknown>[], unknown]
    expect(block).toBe('latest')
    expect(flags).toEqual(['SKIP_VALIDATE', 'SKIP_FEE_CHARGE'])
    const zero = { max_amount: '0x0', max_price_per_unit: '0x0' }
    expect(txs).toEqual([invokeV3(parseStarknetTx(body(approve(SN_STRK, STRK_BRIDGE, ONE))), '0x5')])
    expect(txs[0]).toMatchObject({ type: 'INVOKE', version: '0x3', sender_address: '0xacc0', signature: [], nonce: '0x5', tip: '0x0', paymaster_data: [], account_deployment_data: [], nonce_data_availability_mode: 'L1', fee_data_availability_mode: 'L1', resource_bounds: { l1_gas: zero, l2_gas: zero, l1_data_gas: zero } })
  })

  it('tries the configured RPC, then ZAN, then PublicNode', async () => {
    expect(starknetRpcs(env())).toEqual([RPC, 'https://api.zan.top/public/starknet-mainnet', 'https://starknet-rpc.publicnode.com'])
    expect(starknetRpcs(env(undefined, { RPC_URL_STARKNET: '' }))).toEqual([ZAN, PUBLICNODE])
    install({ [RPC]: { down: true }, [ZAN]: { down: true }, [PUBLICNODE]: {} })
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect([...new Set(sent.map((item) => item.url))]).toEqual([RPC, ZAN, PUBLICNODE])
    expect(result).toMatchObject({ verdict: 'safe', complete: true, coverage: { simulation: 'ok' } })
  })

  it('never uses an RPC on another chain', async () => {
    install({ [RPC]: { chainId: '0x534e5f5345504f4c4941' }, [ZAN]: { chainId: '0x1' }, [PUBLICNODE]: { chainId: '0x1' } })
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect(sent.every((item) => item.method === 'starknet_chainId')).toBe(true)
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'wrong_chain' } })
    expect(codes(result)).toContain('starknet_rpc_wrong_chain')
    // The answer is kept for the isolate.
    await check(body(approve(SN_STRK, STRK_BRIDGE, 2n * ONE)))
    expect(sent).toHaveLength(3)
  })

  it('skips a wrong-chain RPC for a good fallback', async () => {
    install({ [RPC]: { chainId: '0x1' }, [ZAN]: {} })
    expect(await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('is incomplete, never safe and not cached when every RPC is down', async () => {
    install({ [RPC]: { down: true }, [ZAN]: { down: true }, [PUBLICNODE]: { down: true } })
    const kv = new Kv()
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)), env(kv))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'unavailable' }, simulation: { success: false, revertReason: 'simulation unavailable' } })
    expect(codes(result)).toEqual(expect.arrayContaining(['provider_failed', 'token_data_unavailable']))
    expect([...kv.store.keys()].filter((key) => key.startsWith('check:'))).toEqual([])
  })

  it('is incomplete when the trace has no execution', async () => {
    install({ [RPC]: { simResult: [{ transaction_trace: { type: 'INVOKE' } }] } })
    expect(await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'unavailable' } })
  })

  it('says when the account is not deployed', async () => {
    install({ [RPC]: { nonceError: { code: 20, message: 'Contract not found' } } })
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'not_deployed' } })
  })

  it('moves on when a node reports a stale nonce', async () => {
    install({ [RPC]: { simError: { code: 41, message: 'Transaction execution error', data: { execution_error: 'Invalid transaction nonce' } } }, [ZAN]: {} })
    expect(await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))).toMatchObject({ verdict: 'safe', coverage: { simulation: 'ok' } })
  })
})

describe('Starknet simulation reverts', () => {
  it('warns with the revert reason', async () => {
    install({ [RPC]: { revert: "0x753235365f737562204f766572666c6f77 ('u256_sub Overflow')" } })
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', simulation: { success: false }, coverage: { simulation: 'reverted' } })
    expect(result.simulation.revertReason).toContain('u256_sub Overflow')
    expect(codes(result, 'warn')).toEqual(['reverted'])
    expect(result.summary).toContain('would fail')
  })

  it('reads a nested execution error from the node', async () => {
    install({ [RPC]: { simError: { code: 41, message: 'Transaction execution error', data: { transaction_index: 0, execution_error: { contract_address: '0x1', error: { error: 'Input too long for arguments' } } } } } })
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', simulation: { success: false, revertReason: 'Input too long for arguments' } })
  })

  it('keeps danger when the simulation reverts', async () => {
    install({ [RPC]: { revert: 'nope' } })
    expect((await check(body(approve(SN_STRK, STRANGER, MAX_U256)))).verdict).toBe('danger')
  })

  it('warns about a caught inner revert and ignores its events', async () => {
    const undone = node(SN_USDC, [event('Transfer', STRANGER, ACCOUNT, 10n ** 9n)], [], { is_reverted: true })
    install({ [RPC]: { balances: { [SN_STRK]: ONE }, calls: [node(SN_STRK, [event('Transfer', ACCOUNT, STRANGER, ONE)]), undone] } })
    const result = await check(body(transfer(SN_STRK, STRANGER, ONE)))
    expect(codes(result)).toEqual(expect.arrayContaining(['nested_revert', 'balance_drain']))
    expect(result.simulation.assetChanges).toHaveLength(1)
  })
})

describe('Starknet approvals', () => {
  beforeEach(() => install({ [RPC]: {} }))

  it('passes a limited approval to a StarkGate bridge as safe and complete', async () => {
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, 5n * ONE)))
    expect(result).toMatchObject({ chain: 'starknet', account: ACCOUNT, verdict: 'safe', complete: true, score: 100, providers: { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' } })
    expect(result.simulation.approvals).toEqual([{ token: SN_STRK, owner: ACCOUNT, spender: STRK_BRIDGE, amount: (5n * ONE).toString(), operator: false, unlimited: false }])
    expect(result.summary).toContain('5 STRK')
    expect(result.summary).toContain('StarkGate STRK bridge')
  })

  it('warns about an unlimited approval to a StarkGate bridge', async () => {
    const result = await check(body(approve(SN_STRK, STRK_BRIDGE, MAX_U256)))
    expect(result.verdict).toBe('warn')
    expect(codes(result, 'warn')).toEqual(['unlimited_approval_known'])
  })

  it('returns danger for an unlimited approval to an unknown spender', async () => {
    // 2^128 - 1 is what many Starknet apps send as "max". A trillion USDC is past any supply.
    for (const amount of [MAX_U256, 1n << 128n, LOW, 10n ** 18n]) {
      const result = await check(body(approve(SN_USDC, STRANGER, amount)))
      expect(result).toMatchObject({ verdict: 'danger', complete: false })
      expect(result.score).toBeLessThanOrEqual(30)
      expect(codes(result, 'danger')).toEqual(['unlimited_approval'])
      expect(result.summary).toContain('do not sign')
    }
  })

  it('treats both allowance increases like an approval', async () => {
    for (const name of ['increaseAllowance', 'increase_allowance']) {
      expect((await check(body(call(SN_USDC, name, [STRANGER, ...split(MAX_U256)])))).verdict).toBe('danger')
    }
  })

  it('finds an approval sent by selector only', async () => {
    const { contract_address, calldata } = approve(SN_USDC, STRANGER, MAX_U256)
    expect((await check(body({ contract_address, calldata, selector: selectorFromName('approve') }))).verdict).toBe('danger')
  })

  it('warns and is incomplete for a limited approval to an unknown spender', async () => {
    const result = await check(body(approve(SN_USDC, STRANGER, 10n ** 6n)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(result, 'warn')).toEqual(['approval'])
    expect(result.coverage).toMatchObject({ tokenReputation: 'unavailable', addressReputation: 'unavailable', unchecked: [STRANGER] })
    const gap = result.reasons.find((reason) => reason.code === 'token_data_unavailable')
    expect(gap?.explanation).toContain('no token or address reputation data on Starknet')
  })

  it('is never safe for an unknown token, even to a bridge', async () => {
    const result = await check(body(approve(TOKEN, STRK_BRIDGE, 5n)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(result.coverage.unchecked).toEqual([TOKEN])
  })

  it('accepts a revoke', async () => {
    expect(await check(body(approve(SN_USDC, STRANGER, 0n)))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('warns when the calldata is not an approval', async () => {
    const result = await check(body(call(SN_USDC, 'approve', [STRANGER, '0x1'])))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(result)).toContain('starknet_malformed_call')
  })

  it('returns danger for an operator approval of an NFT collection, not for its removal', async () => {
    const granted = await check(body(call(TOKEN, 'set_approval_for_all', [STRANGER, '0x1'])))
    expect(granted.verdict).toBe('danger')
    expect(codes(granted, 'danger')).toEqual(['approval_for_all'])
    expect(codes(await check(body(call(TOKEN, 'setApprovalForAll', [STRANGER, '0x0']))), 'danger')).toEqual([])
  })

  it('sees approvals only the trace shows, in both event layouts', async () => {
    for (const make of [event, legacyEvent]) {
      install({ [RPC]: { calls: [node(CONTRACT, [], [node(SN_USDC, [make('Approval', ACCOUNT, STRANGER, MAX_U256)])])] } })
      const result = await check(body(call(CONTRACT, make === event ? 'claim' : 'claim_old')))
      expect(result.verdict).toBe('danger')
      expect(result.simulation.approvals).toMatchObject([{ token: SN_USDC, spender: STRANGER, unlimited: true }])
    }
    install({ [RPC]: { calls: [node(TOKEN, [{ keys: [selectorFromName('ApprovalForAll'), ACCOUNT, STRANGER], data: ['0x1'] }])] } })
    expect(codes(await check(body(call(CONTRACT, 'mint'))), 'danger')).toEqual(['approval_for_all'])
  })

  it('does not let a small decoded approval hide a larger simulated one', async () => {
    install({ [RPC]: { calls: [node(SN_USDC, [event('Approval', ACCOUNT, STRANGER, MAX_U256)])] } })
    expect((await check(body(call(SN_USDC, 'increase_allowance', [STRANGER, '0x1', '0x0'])))).verdict).toBe('danger')
  })

  it("ignores another wallet's approval events", async () => {
    install({ [RPC]: { calls: [node(SN_USDC, [event('Approval', CONTRACT, STRANGER, MAX_U256)])] } })
    expect((await check(body(call(CONTRACT, 'claim')))).simulation.approvals).toEqual([])
  })
})

describe('Starknet transfers and outflows', () => {
  const pay = (token: string, amount: bigint) => node(token, [event('Transfer', ACCOUNT, STRANGER, amount)])

  it('describes a small transfer of a known token, incomplete and not danger', async () => {
    install({ [RPC]: { balances: { [SN_ETH]: 10n * ONE }, calls: [pay(SN_ETH, ONE)] } })
    const result = await check(body(transfer(SN_ETH, STRANGER, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, score: 85 })
    expect(codes(result, 'danger')).toEqual([])
    expect(codes(result, 'warn')).toEqual([])
    expect(result.simulation.assetChanges).toEqual([{ asset: SN_ETH, from: ACCOUNT, to: STRANGER, amount: ONE.toString() }])
    expect(result.summary).toContain('1 ETH')
    expect(result.summary).toContain('incomplete')
  })

  it('reads the balance from the RPC that simulated, with balance_of as a fallback', async () => {
    install({ [RPC]: { snakeOnly: true, balances: { [SN_ETH]: 2n * ONE }, calls: [pay(SN_ETH, ONE)] } })
    const result = await check(body(transfer(SN_ETH, STRANGER, ONE)))
    expect(sent.filter((item) => item.method === 'starknet_call')).toHaveLength(2)
    expect(codes(result, 'warn')).toEqual(['large_outflow'])
    expect(result.summary).toContain('50%')
  })

  it('returns danger when nearly the whole balance leaves for nothing', async () => {
    install({ [RPC]: { balances: { [SN_ETH]: ONE }, calls: [pay(SN_ETH, (ONE * 95n) / 100n)] } })
    const result = await check(body(transfer(SN_ETH, STRANGER, (ONE * 95n) / 100n)))
    expect(result.verdict).toBe('danger')
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
  })

  it('does not call a swap a drain, but does when only dust comes back', async () => {
    const swap = (back: string, amount: bigint) => install({ [RPC]: { balances: { [SN_ETH]: ONE }, calls: [pay(SN_ETH, ONE), node(back, [event('Transfer', STRANGER, ACCOUNT, amount)])] } })
    swap(SN_USDC, 3000n * 10n ** 6n)
    expect(codes(await check(body(call(CONTRACT, 'swap_a'))), 'warn')).toEqual(['large_outflow'])
    swap(TOKEN, 5n)
    expect(codes(await check(body(call(CONTRACT, 'swap_b'))), 'danger')).toEqual([])
    swap(SN_USDC, 1n)
    expect(codes(await check(body(call(CONTRACT, 'swap_c'))), 'danger')).toEqual(['balance_drain'])
  })

  describe('in USD', () => {
    /** ETH for a token that is not on Custos' list, through an app. */
    const swap = async (sold = ONE, decimals: Record<string, bigint> = { [TOKEN]: 6n }, back: [string, bigint] = [TOKEN, 1_000n * 10n ** 6n]) => {
      install({ [RPC]: { balances: { [SN_ETH]: ONE }, decimals, calls: [pay(SN_ETH, sold), node(back[0], [event('Transfer', STRANGER, ACCOUNT, back[1])])] } })
      return check(body(call(CONTRACT, 'swap')))
    }
    const priced = async (usd: Record<string, number>, run = () => swap()) => {
      market = { usd: { ethereum: 3000, ...usd }, urls: [] }
      const result = await run()
      expect(market.urls.length).toBeLessThanOrEqual(2)
      market = null
      return result
    }

    it('keeps a fair swap as it is, and adds what it is worth', async () => {
      const { valueUsd, ...fair } = await priced({ [TOKEN]: 2.99 })
      expect(valueUsd).toMatchObject({ out: 3000, in: 2990, returnedPercent: 99.7, lopsided: false })
      expect(settled(fair)).toEqual(settled(await swap()))
    })

    it('calls a swap of the whole balance for something worth far less a drain, on or off the list of known tokens', async () => {
      for (const [usd, run] of [
        [{ [TOKEN]: 0.001 }, () => swap()],
        [{}, () => swap()],
        [{ [SN_USDC]: 1 }, () => swap(ONE, {}, [SN_USDC, 5n * 10n ** 6n])],
      ] as const) {
        expect((await run()).verdict).toBe('warn')
        const result = await priced(usd, run)
        expect(result).toMatchObject({ verdict: 'danger', valueUsd: { lopsided: true } })
        expect(codes(result, 'danger')).toEqual(['balance_drain'])
        expect(result.summary).toContain('CoinGecko')
      }
    })

    it('warns about a lopsided swap of a small part of the balance', async () => {
      const result = await priced({ [TOKEN]: 0.001 }, () => swap(ONE / 10n))
      expect(result.verdict).toBe('warn')
      expect(codes(result, 'warn')).toContain('value_mismatch')
    })

    it.each(NO_PRICES)('changes nothing on %s', async (_name, world) => {
      const before = await swap()
      for (const usd of [3, 0.0001]) {
        market = { usd: { ethereum: 3000, [TOKEN]: usd }, urls: [], ...world() }
        const result = await swap()
        expect(market.urls.length).toBeGreaterThan(0)
        expect(result).not.toHaveProperty('valueUsd')
        expect(settled(result)).toEqual(settled(before))
        market = null
      }
    })

    it('changes nothing when decimals are missing or absurd, or when a known token is not listed', async () => {
      for (const decimals of [{}, { [TOKEN]: 200n }]) expect(settled(await priced({ [TOKEN]: 0.0001 }, () => swap(ONE, decimals)))).toEqual(settled(await swap(ONE, decimals)))
      const usdt = () => swap(ONE, {}, [STARKNET_TOKENS.find((token) => token.symbol === 'USDT')!.address, 3000n * 10n ** 6n])
      expect(settled(await priced({}, usdt))).toEqual(settled(await usdt()))
    })

    it('never lowers a drain because prices call the return fair, and asks nothing for a plain transfer', async () => {
      // Less than the dust limit of a known token, priced as if it were worth it.
      const dust = () => swap(ONE, {}, [SN_USDC, 1n])
      expect((await dust()).verdict).toBe('danger')
      const result = await priced({ [SN_USDC]: 3_000_000_000 }, dust)
      expect(result).toMatchObject({ verdict: 'danger', valueUsd: { lopsided: false } })
      market = { usd: { ethereum: 3000 }, urls: [] }
      install({ [RPC]: { balances: { [SN_ETH]: ONE }, calls: [pay(SN_ETH, ONE)] } })
      expect(await check(body(transfer(SN_ETH, STRANGER, ONE)))).not.toHaveProperty('valueUsd')
      expect(market.urls).toEqual([])
    })
  })

  it('says so when the balance cannot be read', async () => {
    install({ [RPC]: { calls: [pay(SN_ETH, ONE)] } })
    const result = await check(body(transfer(SN_ETH, STRANGER, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(result.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('balance')
  })

  it('warns about an unknown token and about a pull from another wallet', async () => {
    install({ [RPC]: { balances: { [TOKEN]: 1000n } } })
    expect(codes(await check(body(transfer(TOKEN, STRANGER, 5n))), 'warn')).toEqual(['starknet_unknown_token'])
    for (const name of ['transferFrom', 'transfer_from']) {
      expect(codes(await check(body(call(SN_ETH, name, [CONTRACT, STRANGER, ...split(5n)]))), 'warn')).toEqual(['transfer_from'])
    }
  })

  it('sees an NFT leave through the trace', async () => {
    install({ [RPC]: { calls: [node(TOKEN, [nftEvent('Transfer', ACCOUNT, STRANGER, 7n)])] } })
    const result = await check(body(call(CONTRACT, 'claim')))
    expect(codes(result, 'warn')).toEqual(['starknet_nft_transfer'])
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
  })
})

describe('Starknet account control and unknown contracts', () => {
  beforeEach(() => install({ [RPC]: {} }))

  it('returns danger for every call that changes who controls the account', async () => {
    const names = ['upgrade', 'change_owner', 'change_owners', 'set_public_key', 'setPublicKey', 'change_signer', 'change_guardian', 'change_guardian_backup', 'add_owners', 'remove_owners', 'add_signers', 'remove_signers', 'replace_signer', 'set_threshold', 'escape_owner', 'trigger_escape_guardian', 'escape_anything', 'add_secp256r1_signer', 'transfer_ownership']
    for (const name of names) {
      const result = await check(body(call(ACCOUNT, name, ['0x1'])))
      expect(result.verdict, name).toBe('danger')
      expect(codes(result, 'danger'), name).toEqual(['starknet_account_control'])
      expect(result.reasons.find((reason) => reason.severity === 'danger')?.explanation).toContain('This changes who controls your wallet')
    }
    for (const name of ['get_owner', 'is_valid_signature', 'isValidSigner', 'supports_interface', 'execute']) expect(isAccountControl(name), name).toBe(false)
  })

  it('finds it behind a harmless first call, by selector, and inside a wrapped multicall', async () => {
    expect((await check(body(approve(SN_STRK, STRK_BRIDGE, 1n), call(ACCOUNT, 'change_owner', ['0x1'])))).verdict).toBe('danger')
    expect((await check(body({ contract_address: ACCOUNT, selector: selectorFromName('set_public_key'), calldata: ['0x1'] }))).verdict).toBe('danger')
    const inner = node(ACCOUNT, [], [], { entry_point_selector: selectorFromName('upgrade') })
    install({ [RPC]: { calls: [node(ACCOUNT, [], [inner], { entry_point_selector: selectorFromName('multicall') })] } })
    expect((await check(body(call(ACCOUNT, 'multicall')))).verdict).toBe('danger')
  })

  it('does not reuse a cached answer for a selector sent without its name', async () => {
    const shared = env()
    expect((await check(body({ contract_address: ACCOUNT, selector: selectorFromName('escape_anything'), calldata: [] }), shared)).verdict).toBe('warn')
    expect((await check(body(call(ACCOUNT, 'escape_anything')), shared)).verdict).toBe('danger')
  })

  it('warns about any other call on the own account', async () => {
    const result = await check(body(call(ACCOUNT, 'set_delay', ['0x1'])))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(result, 'warn')).toEqual(['starknet_account_call'])
  })

  it('warns about an upgrade of another contract', async () => {
    const result = await check(body(call(CONTRACT, 'upgrade', ['0x1'])))
    expect(result.verdict).toBe('warn')
    expect(codes(result, 'warn')).toEqual(['starknet_upgrade'])
  })

  it('is incomplete and never safe for an unknown contract', async () => {
    const result = await check(body(call(CONTRACT, 'do_something')))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, score: 85 })
    expect(result.coverage.notes.join(' ')).toContain('GoPlus, Honeypot.is and ScamSniffer do not cover Starknet')
    expect(result.explanation).toContain('This check is incomplete.')
  })

  it('serves an identical check from the cache', async () => {
    const shared = env()
    await check(body(call(CONTRACT, 'do_something')), shared)
    const before = sent.length
    await check(body(call(CONTRACT, 'do_something')), shared)
    expect(sent).toHaveLength(before)
  })

  it('honours the shared rate limit', async () => {
    const limited = env(undefined, { CHECK_LIMIT: { async limit() { return { success: false } } } })
    expect((await handle(post(body(call(CONTRACT, 'x'))), limited)).status).toBe(429)
  })
})

describe('EVM-only endpoints', () => {
  it('refuse Starknet with a plain 400', async () => {
    install({})
    const get = (path: string) => new Request(`https://custos.test${path}`)
    const requests = [
      get(`/token/starknet/${SN_ETH}`),
      get(`/approvals/starknet/${ACCOUNT}`),
      get(`/reputation/starknet/${ACCOUNT}`),
      get(`/policy/starknet/${ACCOUNT}`),
      get(`/report/${ACCOUNT}?chainId=starknet`),
      post({ chainId: 'starknet', owner: ACCOUNT, items: 'all' }, '/approvals/revoke'),
      post({ chain: 'starknet' }, '/log-check'),
      post({ chainId: 'starknet' }, '/policy/message'),
      post({ chainId: 'starknet' }, '/policy'),
    ]
    for (const request of requests) {
      const response = await handle(request, env())
      expect(response.status, request.url).toBe(400)
      expect(((await response.json()) as { error: string }).error, request.url).toContain('not supported on Starknet yet')
    }
  })
})

describe('Starknet telemetry', () => {
  it('counts beside the other chains and loads older counters as zero', async () => {
    const kv = new Kv()
    kv.store.set(counterKey(0), JSON.stringify({ total: 2, verdicts: { safe: 2, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0, solana: 1 } }))
    expect((await readUsage(kv))?.chains).toMatchObject({ 56: 1, solana: 1, starknet: 0 })
    await recordCheck(kv, { chainId: 'starknet', from: `starknet:${ACCOUNT}` }, 'warn')
    expect(await readUsage(kv)).toMatchObject({ totalChecks: 3, uniqueAgents: 1, chains: { starknet: 1, solana: 1 } })
    expect(() => normalizeChains({ 56: 0, 97: 0, 8453: 0, starknet: -1 })).toThrow()
  })

  it('counts a /check call without storing the account', async () => {
    install({ [RPC]: {} })
    const kv = new Kv()
    const jobs: Promise<unknown>[] = []
    await handle(post(body(approve(SN_STRK, STRK_BRIDGE, 1n))), env(kv), { waitUntil: (job) => { jobs.push(job) } })
    await Promise.all(jobs)
    expect((await readUsage(kv))?.chains.starknet).toBe(1)
    for (const [key, value] of kv.store) if (key.startsWith('stats:')) expect(value).not.toContain('acc0')
  })
})

describe('hosted MCP, Starknet', () => {
  async function rpc(method: string, params: unknown) {
    const response = await handle(post({ jsonrpc: '2.0', id: 1, method, params }, '/mcp'), env())
    return ((await response.json()) as { result: any }).result
  }

  it('lists the Starknet shape and names it in the description', async () => {
    const { tools } = await rpc('tools/list', {})
    const tool = tools.find((item: { name: string }) => item.name === 'custos_check')
    expect(tool.inputSchema.properties.chain.enum).toEqual(['solana', 'starknet', 'sui', 'tron', 'ton', 'near', 'stellar'])
    expect(Object.keys(tool.inputSchema.properties)).toEqual(expect.arrayContaining(['chainId', 'transaction', 'signer', 'account', 'calls']))
    expect(tool.inputSchema.properties.calls.items.required).toEqual(['contract_address', 'entrypoint', 'calldata'])
    expect(tool.description).toContain('Starknet')
  })

  it('checks a Starknet transaction and returns only the declared fields', async () => {
    install({ [RPC]: {} })
    const result = await rpc('tools/call', { name: 'custos_check', arguments: body(approve(SN_USDC, STRANGER, MAX_U256)) })
    expect(result.structuredContent).toMatchObject({ verdict: 'danger', complete: false })
    expect(Object.keys(result.structuredContent).sort()).toEqual(['complete', 'explanation', 'providers', 'reasons', 'summary', 'verdict'])
  })

  it('refuses a bad Starknet call and Starknet on the EVM-only tools', async () => {
    install({})
    expect((await rpc('tools/call', { name: 'custos_check', arguments: { ...body(), account: ACCOUNT } })).isError).toBe(true)
    for (const [name, args] of [
      ['custos_report', { address: ACCOUNT, chainId: 'starknet' }],
      ['custos_list_approvals', { owner: ACCOUNT, chainId: 'starknet' }],
      ['custos_get_reputation', { address: ACCOUNT, chainId: 'starknet' }],
      ['custos_log_check', { chain: 'starknet' }],
    ] as const) {
      const result = await rpc('tools/call', { name, arguments: args })
      expect(result.isError, name).toBe(true)
      expect(result.content[0].text, name).toContain('not supported on Starknet yet')
    }
  })
})
