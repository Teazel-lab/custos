import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ARC_USDC, ARC_USDC_SYSTEM } from '../src/chains'
import { handle } from '../src/index'
import { namesAccount, textsIn } from '../src/near/methods'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { OP } from '../src/ton/body'
import { Builder } from '../src/ton/cell'
import { resetTonRpcCache, TONCENTER } from '../src/ton/rpc'
import { USDT } from '../src/ton/tokens'
import { tronAddress } from '../src/tron/address'
import { resetTronRpcCache } from '../src/tron/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import * as C from './chain-harness'
import * as N from './near-harness'
import * as S from './stellar-harness'
import * as G from './ton-harness'
import * as T from './tron-harness'

/**
 * Whoever builds a request, and the app it calls, can hide a payout: behind a simulation that does not run or does not end, in the
 * bytes a decoded call passes on, or in another encoding. Every request goes through POST /check and through the hosted MCP tool, on
 * the mock nodes of each chain. Each case has a twin that must not get stricter.
 */
const original = globalThis.fetch
beforeEach(() => {
  resetStellarRpcCache()
  resetTonRpcCache()
  resetTronRpcCache()
})
afterEach(() => {
  globalThis.fetch = original
  C.restore()
})

type Policy = Record<string, unknown>
const stored = (chain: NonEvmChain | number, wallet: string, policy: Policy): [string, string] => {
  const normal = normalizePolicy(policy, chain as NonEvmChain)
  return [`policy:${chain}:${wallet}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' })]
}
const post = (path: string, body: unknown) => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) })
const viaApi = async (env: AppEnv, body: object): Promise<CheckResponse> => {
  const response = await handle(post('/check', body), env)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as CheckResponse
}
const viaMcp = async (env: AppEnv, body: object): Promise<CheckResponse> =>
  ((await (await handle(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: body } }), env)).json()) as { result: { structuredContent: CheckResponse } }).result.structuredContent
const WAYS = [['POST /check', viaApi], ['hosted custos_check', viaMcp]] as const
type Ask = (typeof WAYS)[number][1]

const policyCodes = (out: CheckResponse) => out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))
/** The policy reasons of one request. The second time the answer comes from the cache, and has to be the same. */
async function judged(ask: Ask, env: AppEnv, body: object): Promise<string[]> {
  const out = await ask(env, body)
  const codes = policyCodes(out)
  expect(JSON.stringify(out)).not.toContain('policyView')
  expect(out.policy?.applied).toBe(true)
  if (codes.some((code) => code !== 'POLICY_WALLET_UNKNOWN')) expect(out.verdict).toBe('danger')
  const again = await ask(env, body)
  expect(JSON.stringify(again)).not.toContain('policyView')
  expect({ verdict: again.verdict, codes: policyCodes(again) }).toEqual({ verdict: out.verdict, codes })
  return codes
}
const [LISTED, CALLDATA, VALUE, MAX_VALUE, CAP, UNLIMITED] = ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNVERIFIED_VALUE', 'POLICY_MAX_VALUE', 'POLICY_DAILY_CAP', 'POLICY_UNLIMITED_APPROVAL']

// ---- TON

describe.each(WAYS)('TON: %s', (_name, ask) => {
  const { APP, FRIEND, ONE, STRANGER, WALLET } = G
  const check = (policy: Policy, transaction: unknown) => { const kv = new G.Kv(); kv.store.set(...stored('ton', WALLET, policy)); return judged(ask, G.env(kv), G.request(transaction, { wallet: WALLET })) }
  const listed = { blocklist: [STRANGER] }
  const order = G.opBody(0x25938561)
  const call = G.msg(G.eq(APP), ONE, order)
  /** `count` transactions in all. The app pays `to` at the end. */
  const long = (count: number, to: string) => (list: G.Json[]) => {
    const inbound = () => G.message(WALLET, APP, 1n)
    return [...list, ...Array.from({ length: count - list.length - 2 }, () => G.transaction(APP, inbound())), G.transaction(APP, inbound(), [G.message(APP, to, ONE)]), G.transaction(to, G.message(APP, to, ONE))]
  }

  it('does not let extra messages turn the comparison off', async () => {
    const tiny = (count: number) => Array.from({ length: count }, () => G.msg(G.uq(WALLET), 1n))
    for (const count of [0, 3, 4, 5]) {
      const isRun = count < 4
      for (const [to, found] of [[STRANGER, [LISTED]], [FRIEND, []]] as const) {
        G.install({ trace: (list) => long(list.length + 2, to)(list) })
        expect(await check(listed, G.connect([...tiny(count), call])), `${count} ${to}`).toEqual(isRun ? found : [CALLDATA])
      }
    }
    G.install()
    // Payments to wallets need no simulation, however many there are. A listed one is still found.
    const people = (count: number) => Array.from({ length: count }, (_, i) => G.msg(G.uq(G.person(0x9000 + i)), 1n, i % 2 ? G.comment('salary') : undefined))
    expect(await check(listed, G.connect(people(12)))).toEqual([])
    expect(await check(listed, G.connect([...people(12), G.msg(G.uq(STRANGER))]))).toEqual([LISTED])
    expect(await check({ allowlist: Array.from({ length: 5 }, (_, i) => G.person(0x9000 + i)) }, G.connect(people(5)))).toEqual([])
    // An address without code does nothing either, and past the accounts that Custos reads nobody knows.
    G.install({ accounts: { [FRIEND]: { status: 'uninit', code: null, data: null } } })
    expect(await check(listed, G.connect([...tiny(4), G.msg(G.uq(FRIEND))]))).toEqual([])
    expect(await check(listed, G.connect(people(30)))).toEqual([CALLDATA])
  })

  it.each([198, 199, 200, 201, 250])('reads %i transactions, or says that it did not', async (count) => {
    const isRead = count <= 200
    // The payment comes one before the end, so it is still read when only the end is missing.
    const found = isRead ? [LISTED] : count === 201 ? [LISTED, CALLDATA] : [CALLDATA]
    G.install({ trace: long(count, STRANGER) })
    expect(await check(listed, G.connect([call]))).toEqual(found)
    G.install({ trace: long(count, FRIEND) })
    expect(await check({ ...listed, denyUnlimitedApprovals: true }, G.connect([call]))).toEqual(isRead ? [] : [CALLDATA, UNLIMITED])
    // The other API, which writes a tree and takes only a finished message.
    G.install({ down: [TONCENTER], trace: long(count, STRANGER) })
    const signed = G.b64(G.external(G.v4([{ to: APP, body: order }])))
    expect(await check(listed, signed)).toEqual(found)
  })

  it.each([
    ['is incomplete', { incomplete: true }],
    ['fails', { trace: null }],
    ['has no API to run on', { down: true }],
    ['runs on the wrong chain', { wrongChain: true }],
    ['ends early, because the app refuses', { trace: (list) => list.map((tx, i) => (i === 0 ? tx : { ...tx, description: G.failedPhase })) }],
    ['shows that the wallet refuses', { trace: ([first]) => [{ ...first, out_msgs: [], description: G.failedPhase }] }],
    ['leaves the message out', { trace: ([first]) => [{ ...first, out_msgs: [] }] }],
    ['has a payment without a body', { trace: (list) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, G.person(0x55), 5n, null, { message_content: null })])] }],
    ['has a payment with a body that is no cell', { trace: (list) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, G.person(0x55), 5n, null, { message_content: { body: 'AAAA' } })])] }],
    ['has a jetton transfer that does not fit', { trace: (list) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, G.person(0x55), 5n, G.opBody(OP.jettonTransfer))])] }],
    ['has an NFT transfer that does not fit', { trace: (list) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, G.person(0x55), 5n, G.opBody(OP.nftTransfer))])] }],
  ] as [string, G.World][])('says so when the simulation %s', async (_what, world) => {
    G.install(world)
    for (const body of [order, undefined, G.comment('swap')]) {
      expect(await check(listed, G.connect([G.msg(G.eq(APP), ONE, body)]))).toEqual([CALLDATA])
      expect(await check({ allowlist: [APP] }, G.connect([G.msg(G.eq(APP), ONE, body)]))).toEqual([CALLDATA])
    }
    // The amount is in the request, so a limit alone does not depend on any of this.
    expect(await check({ maxValuePerTx: String(ONE) }, G.connect([call]))).toEqual([])
    expect(await check({ maxValuePerTx: '1' }, G.connect([call]))).toEqual([MAX_VALUE])
  })

  it('shows a cut simulation in the coverage, and does not touch a check without a policy', async () => {
    for (const [world, state] of [[{}, 'ok'], [{ incomplete: true }, 'partial'], [{ trace: long(201, FRIEND) }, 'partial'], [{ trace: null }, 'unavailable']] as [G.World, string][]) {
      G.install(world)
      const out = await ask(G.env(), G.request(G.connect([call]), { wallet: WALLET })) as CheckResponse & { coverage: { simulation: string } }
      // The hosted tool does not send the coverage.
      if (ask === viaApi) expect(out.coverage.simulation).toBe(state)
      expect(out).toMatchObject({ verdict: 'warn', complete: false })
      expect(policyCodes(out)).toEqual([])
    }
  })

  it('does not get stricter for a simulation that shows everything', async () => {
    const bounced = G.message(APP, WALLET, 5n, null, { bounced: true, message_content: null })
    const log = G.message(APP, null, 0n, null, { message_content: null })
    G.install({ jettons: G.usdt(), trace: (list) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [bounced, log, G.message(APP, G.person(0x55), 5n, G.opBody(0x1234567)), G.message(APP, G.jettonWallet(USDT), 5n, G.jettonBody(FRIEND, 5n, { forward: order }))])] })
    for (const policy of [listed, { ...listed, denyUnlimitedApprovals: true, maxValuePerTx: String(ONE) }]) {
      expect(await check(policy, G.connect([call]))).toEqual([])
      expect(await check(policy, G.connect([G.jettonMsg(USDT, APP, 5n, { forward: order })]))).toEqual([])
    }
  })

  it('knows what a transfer of USDT to a wallet does without a simulation, and nothing of any other token or receiver', async () => {
    G.install({ trace: null, jettons: { ...G.usdt(), [G.jettonWallet(G.MOON)]: { master: G.MOON } } })
    expect(await check(listed, G.connect([G.jettonMsg(USDT, FRIEND, 5n)]))).toEqual([])
    expect(await check(listed, G.connect([G.jettonMsg(USDT, APP, 5n, { forwardAmount: 0n })]))).toEqual([])
    expect(await check(listed, G.connect([G.jettonMsg(USDT, STRANGER, 5n)]))).toEqual([LISTED])
    for (const send of [G.jettonMsg(USDT, APP, 5n), G.jettonMsg(USDT, FRIEND, 5n, { response: APP }), G.jettonMsg(G.MOON, FRIEND, 5n), G.msg(G.eq(APP), ONE, G.nftBody(FRIEND))]) {
      expect(await check(listed, G.connect([send]))).toEqual([CALLDATA])
    }
  })

  it('finds a listed address in the code or data of a new contract', async () => {
    const data = (to: string) => new Builder().uint(5, 3).ref(new Builder().address(to).end()).end()
    G.install()
    for (const [to, codes] of [[STRANGER, [LISTED]], [FRIEND, []]] as const) {
      for (const init of [G.stateInit(G.comment('code'), data(to)), G.stateInit(data(to), null)]) {
        const at = `0:${Buffer.from(init.hash).toString('hex')}`
        expect(await check(listed, G.connect([G.msg(G.eq(at), ONE, undefined, { stateInit: G.b64(init) })]))).toEqual(codes)
        expect(await check(listed, G.b64(G.external(G.v4([{ to: at, init }]))))).toEqual(codes)
      }
    }
  })
})

// ---- EVM

type Log = { address: string; topics: string[]; data: string }
type State = 'reverted' | 'missing' | Log[]
const WALLET = '0x5555555555555555555555555555555555550001'
const EVIL = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const APP = '0xcccccccccccccccccccccccccccccccccccc0003'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const FRIEND = '0xffffffffffffffffffffffffffffffffffff0005'
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const hex = (value: bigint | string | number) => BigInt(value).toString(16).padStart(64, '0')
const topic = (value: bigint | string) => `0x${hex(value)}`
const moved = (token: string, from: string, to: string, amount: bigint): Log => ({ address: token, topics: [TRANSFER, topic(from), topic(to)], data: topic(amount) })

function installEvm(chainId: number, state: State, trace?: object): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : null
    if (!sent?.jsonrpc && !Array.isArray(sent)) return new Response('no', { status: 503 })
    const one = ({ id, method }: { id: number; method: string }) => {
      if (method === 'debug_traceCall' && trace && String(input).includes('trace')) return { jsonrpc: '2.0', id, result: trace }
      if (method === 'eth_simulateV1' && state !== 'missing') return { jsonrpc: '2.0', id, result: [{ calls: [state === 'reverted' ? { status: '0x0', error: { message: 'execution reverted' } } : { status: '0x1', returnData: '0x', logs: state }] }] }
      const result = { eth_chainId: `0x${chainId.toString(16)}`, eth_getCode: '0x6001', eth_call: '0x', eth_estimateGas: '0x5208' }[method]
      return result === undefined ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } } : { jsonrpc: '2.0', id, result }
    }
    return Response.json(Array.isArray(sent) ? sent.map(one) : one(sent))
  }) as typeof fetch
}

/** ABI `bytes`: the length, and the content in whole words. */
const bytes = (content: string) => hex(content.length / 2) + content.padEnd(Math.ceil(content.length / 64) * 64, '0')
const twoLists = [2, 7, 8, 2, 2, 3].map(hex).join('')
type Build = (from: string, to: string, content: string) => string
/** Every decoded call with bytes in it that another contract gets. */
const CARRIERS: [string, Build][] = [
  ['an ERC-1155 batch', (from, to, content) => `2eb2c2d6${hex(from)}${hex(to)}${hex(160)}${hex(256)}${hex(352)}${twoLists}${bytes(content)}`],
  ['one ERC-1155 item', (from, to, content) => `f242432a${hex(from)}${hex(to)}${hex(7)}${hex(2)}${hex(160)}${bytes(content)}`],
  ['an ERC-721', (from, to, content) => `b88d4fde${hex(from)}${hex(to)}${hex(7)}${hex(128)}${bytes(content)}`],
]
const UPGRADES: [string, Build][] = [
  ['upgradeToAndCall', (_from, to, content) => `4f1ef286${hex(to)}${hex(64)}${bytes(content)}`],
  ['upgradeAndCall', (_from, to, content) => `9623609d${hex(TOKEN)}${hex(to)}${hex(96)}${bytes(content)}`],
]

describe.each(WAYS)('EVM: %s', (_name, ask) => {
  const check = (state: State, policy: Policy, data: string) => {
    installEvm(8453, state)
    const kv = new C.Kv()
    kv.store.set(...stored(8453, WALLET, policy))
    return judged(ask, C.envWith(kv), { chainId: 8453, from: WALLET, to: TOKEN, data: `0x${data}`, value: '0' })
  }
  const listed = { blocklist: [EVIL] }

  it.each([...CARRIERS, ...UPGRADES])('reads the bytes that %s passes on, and does not vouch for them', async (_what, build) => {
    for (const content of [hex(EVIL), `ff${EVIL.slice(2)}`]) {
      expect(await check([], listed, build(WALLET, APP, content))).toEqual([LISTED])
      for (const state of ['reverted', 'missing'] as State[]) expect(await check(state, listed, build(WALLET, APP, content))).toEqual([LISTED, CALLDATA])
    }
    // Somebody else in there, or only a flag. Without a simulation nobody knows what the receiver makes of it.
    for (const content of [hex(FRIEND), '01']) {
      expect(await check([], { ...listed, denyUnlimitedApprovals: true }, build(WALLET, APP, content))).toEqual([])
      for (const state of ['reverted', 'missing'] as State[]) expect(await check(state, { ...listed, denyUnlimitedApprovals: true }, build(WALLET, APP, content))).toEqual([CALLDATA, UNLIMITED])
    }
    // Without bytes it is what it was: a call that names everybody.
    for (const state of [[], 'reverted', 'missing'] as State[]) {
      expect(await check(state, { ...listed, denyUnlimitedApprovals: true }, build(WALLET, APP, ''))).toEqual([])
      expect(await check(state, listed, build(WALLET, EVIL, ''))).toEqual([LISTED])
    }
  })

  it('refuses an NFT with bytes under an allowlist, and takes one without them', async () => {
    const [, build] = CARRIERS[2]!
    expect(await check([], { allowlist: [TOKEN, APP] }, build(WALLET, APP, hex(FRIEND)))).toEqual([CALLDATA])
    expect(await check([], { allowlist: [TOKEN, APP] }, build(WALLET, APP, ''))).toEqual([])
  })

  it('takes bytes that are not where they should be for bytes it did not read', async () => {
    const head = `b88d4fde${hex(WALLET)}${hex(APP)}${hex(7)}`
    for (const data of [head, `${head}${hex(4096)}`, `${head}${'f'.repeat(64)}`]) expect(await check('missing', listed, data)).toEqual([CALLDATA])
  })

  it('finds a listed address behind the arguments of any decoded call, and not where it only loses something', async () => {
    const transfer = `a9059cbb${hex(FRIEND)}${hex(5)}`
    expect(await check([], listed, `${transfer}${EVIL.slice(2)}`)).toEqual([LISTED])
    expect(await check([], listed, transfer)).toEqual([])
    // Taking something from a listed address gives it nothing.
    expect(await check([], listed, `23b872dd${hex(EVIL)}${hex(WALLET)}${hex(5)}`)).toEqual([])
    // Call data without a function selector is still searched from its first byte.
    expect(await check([], listed, `${EVIL.slice(2)}${hex(5)}`)).toEqual([LISTED])
  })
})

describe.each(WAYS)('Arc: %s', (_name, ask) => {
  const USDC = 10n ** 18n
  const NATIVE_LOG = `0x${'e'.repeat(40)}`
  const check = (state: State, policy: Policy, tx: { to?: string; data?: string; value?: string }, trace?: object) => {
    installEvm(5042, state, trace)
    const kv = new C.Kv()
    kv.store.set(...stored(5042, WALLET, policy))
    return judged(ask, { ...C.envWith(kv), ...(trace ? { TRACE_RPC_URL_5042: 'https://trace.test' } : {}) }, { chainId: 5042, from: WALLET, to: ARC_USDC, data: '0x', value: '0', ...tx })
  }
  const send = (amount: bigint, to = FRIEND) => `0xa9059cbb${hex(to)}${hex(amount)}`
  const [token, system, native] = [
    (amount: bigint, to = FRIEND) => moved(ARC_USDC, WALLET, to, amount * 10n ** 6n), (amount: bigint, to = FRIEND) => moved(ARC_USDC_SYSTEM, WALLET, to, amount * USDC), (amount: bigint, to = FRIEND) => moved(NATIVE_LOG, WALLET, to, amount * USDC),
  ]
  const exactly = (amount: bigint) => ({ maxValuePerTx: String(amount), dailyCap: String(amount) })

  it('counts a transfer on the ERC-20 address, with and without a simulation, and once', async () => {
    const tx = { data: send(5n * 10n ** 6n) }
    for (const state of [[system(5n), token(5n)], [token(5n)], [system(5n)], [native(5n), system(5n)], [], 'reverted', 'missing'] as State[]) {
      expect(await check(state, exactly(5n * USDC), tx)).toEqual([])
      expect(await check(state, { maxValuePerTx: String(5n * USDC - 1n) }, tx)).toEqual([MAX_VALUE])
      expect(await check(state, { dailyCap: String(5n * USDC - 1n) }, tx)).toEqual([CAP])
    }
    const pull = (from: string) => ({ data: `0x23b872dd${hex(from)}${hex(from === WALLET ? FRIEND : WALLET)}${hex(5n * 10n ** 6n)}` })
    expect(await check('missing', { maxValuePerTx: '1' }, pull(WALLET))).toEqual([MAX_VALUE])
    expect(await check('missing', { maxValuePerTx: '1' }, pull(FRIEND))).toEqual([])
    expect(await check('missing', { maxValuePerTx: '1' }, { data: send(5n, WALLET) })).toEqual([])
  })

  it('counts a plain payment once, although the chain logs it too', async () => {
    const tx = { to: FRIEND, value: String(5n * USDC) }
    for (const state of [[system(5n)], [native(5n), system(5n)], [native(5n)], [], 'missing'] as State[]) {
      expect(await check(state, exactly(5n * USDC), tx)).toEqual([])
      expect(await check(state, { maxValuePerTx: String(5n * USDC - 1n) }, tx)).toEqual([MAX_VALUE])
    }
  })

  it('adds up both ways of paying in one batch, and what an app takes', async () => {
    const own = { to: WALLET, data: '0x34fcd5be' }
    for (const state of [[system(3n), native(3n), system(2n), token(2n)], [system(3n), system(2n), token(2n)], [native(3n), token(2n)]]) {
      expect(await check(state, exactly(5n * USDC), own)).toEqual([])
      expect(await check(state, { maxValuePerTx: String(5n * USDC - 1n) }, own)).toEqual([MAX_VALUE])
    }
    expect(await check([system(5n, APP), token(5n, APP)], { maxValuePerTx: String(USDC) }, { to: APP, data: '0xdeadbeef' })).toEqual([MAX_VALUE])
    // The same in a trace, where a payment is a call with a value.
    const trace = { type: 'CALL', from: WALLET, to: WALLET, value: '0x0', logs: [system(3n), system(2n), token(2n)], calls: [{ type: 'CALL', from: WALLET, to: FRIEND, value: `0x${(3n * USDC).toString(16)}` }] }
    expect(await check('missing', exactly(5n * USDC), own, trace)).toEqual([])
    expect(await check('missing', { maxValuePerTx: String(5n * USDC - 1n) }, own, trace)).toEqual([MAX_VALUE])
  })

  it('does not know what an unread call to that address sends', async () => {
    for (const state of ['reverted', 'missing'] as State[]) expect(await check(state, { maxValuePerTx: '1' }, { data: '0xe3ee160e' })).toEqual([VALUE])
    expect(await check([system(5n), token(5n)], { maxValuePerTx: '1' }, { data: '0xe3ee160e' })).toEqual([MAX_VALUE])
    expect(await check([], { maxValuePerTx: '1' }, { data: '0xe3ee160e' })).toEqual([])
    // An allowance spends nothing yet.
    expect(await check([], { maxValuePerTx: '1' }, { data: `0x095ea7b3${hex(APP)}${hex(5)}` })).toEqual([])
  })

  it('leaves every other token and chain alone', async () => {
    expect(await check([moved(TOKEN, WALLET, FRIEND, 5n * USDC)], { maxValuePerTx: '1' }, { to: TOKEN, data: send(5n * USDC) })).toEqual([])
    installEvm(8453, [token(5n), system(5n)])
    const kv = new C.Kv()
    kv.store.set(...stored(8453, WALLET, { maxValuePerTx: '1' }))
    expect(await judged(ask, C.envWith(kv), { chainId: 8453, from: WALLET, to: ARC_USDC, data: send(5n), value: '0' })).toEqual([])
  })
})

// ---- Tron

describe.each(WAYS)('Tron: %s', (_name, ask) => {
  const check = (logs: unknown[], policy: Policy, data: string, more: object = {}) => {
    T.install({ logs, ...more })
    const kv = new T.Kv()
    kv.store.set(...stored('tron', T.WALLET, policy))
    return judged(ask, T.env(kv), T.body(T.trigger(T.TOKEN, data)))
  }
  const evm = (address: string) => `0x${T.word(address).slice(-40)}`
  const [own, app, evil, friend] = [T.WALLET, T.APP, T.STRANGER, T.FRIEND].map(evm) as [string, string, string, string]
  const at = T.event(T.TOKEN, T.WALLET, T.FRIEND, 1n).address
  const word = (value: string) => T.word(value)
  /** The event that belongs to each call. */
  const events = [
    { address: at, topics: ['4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb', ...[T.WALLET, T.WALLET, T.APP].map(word)], data: [64, 160, 2, 7, 8, 2, 2, 3].map(hex).join('') },
    { address: at, topics: ['c3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62', ...[T.WALLET, T.WALLET, T.APP].map(word)], data: [7, 2].map(hex).join('') },
    { address: at, topics: [TRANSFER.slice(2), ...[T.WALLET, T.APP].map(word), hex(7)], data: '' },
  ]

  it.each(CARRIERS.map(([what, build], i) => [what, build, events[i]!] as const))('reads the bytes that %s passes on, and an allowlist does not vouch for them', async (_what, build, event) => {
    const allowlist = [T.TOKEN, T.APP]
    expect(await check([event], { allowlist }, build(own, app, hex(evil)))).toEqual([CALLDATA])
    expect(await check([event], { allowlist }, build(own, app, hex(friend)))).toEqual([CALLDATA])
    expect(await check([event], { allowlist }, build(own, app, ''))).toEqual([])
    expect(await check([event], { blocklist: [T.STRANGER] }, build(own, app, hex(evil)))).toEqual([LISTED])
    expect(await check([event], { blocklist: [T.STRANGER] }, build(own, app, hex(friend)))).toEqual([])
    expect(await check([event], { blocklist: [T.STRANGER] }, build(own, app, ''))).toEqual([])
    expect(await check([], { blocklist: [T.STRANGER] }, build(own, app, hex(evil)), { down: true })).toEqual([LISTED, CALLDATA])
  })

  it.each(UPGRADES)('does the same for %s', async (_what, build) => {
    // One of them names the proxy as well.
    const allowlist = [T.TOKEN, T.APP, tronAddress(TOKEN)]
    expect(await check([], { blocklist: [T.STRANGER] }, build(own, app, hex(evil)))).toEqual([LISTED])
    expect(await check([], { blocklist: [T.STRANGER] }, build(own, app, hex(friend)))).toEqual([])
    expect(await check([], { allowlist }, build(own, app, hex(friend)))).toEqual([CALLDATA])
    expect(await check([], { allowlist }, build(own, app, ''))).toEqual([])
  })
})

// ---- NEAR

const encoded = (content: unknown) => Buffer.from(typeof content === 'string' ? content : JSON.stringify(content))
/** JSON in base64 in JSON in base64, and so on. */
const nested = (to: string, depth: number): unknown => (depth === 0 ? { to } : { args: encoded(nested(to, depth - 1)).toString('base64') })

describe.each(WAYS)('NEAR: %s', (_name, ask) => {
  const check = (policy: Policy, args: unknown) => {
    N.install({})
    const kv = new N.Kv()
    kv.store.set(...stored('near', N.WALLET, policy))
    return judged(ask, N.env(kv), N.body({ signerId: N.WALLET, receiverId: N.APP, actions: [{ type: 'FunctionCall', params: { methodName: 'do_it', args, gas: '30000000000000', deposit: '1' } }] }, { signerId: N.WALLET }))
  }

  it.each([
    // The characters before the name make sure that the two alphabets of base64 differ.
    ['base64url', (to: string) => ({ msg: encoded({ '???>>>~~~': 1, to }).toString('base64url') })],
    ['base64 without padding', (to: string) => ({ msg: encoded({ to }).toString('base64').replace(/=+$/, '') })],
    ['base64 of bytes that are no JSON', (to: string) => ({ msg: Buffer.concat([Buffer.from([1, 14, 0, 0, 0]), Buffer.from(to), Buffer.from([0])]).toString('base64') })],
    ['a list of numbers', (to: string) => ({ msg: [...encoded({ to })] })],
    ['a list of numbers that are no JSON', (to: string) => ({ msg: [...encoded(to)] })],
    ['hex', (to: string) => ({ msg: `0x${encoded({ to }).toString('hex')}` })],
    ['a text with JSON of a text', (to: string) => ({ msg: JSON.stringify(JSON.stringify({ to: encoded(to).toString('base64') })) })],
    ['12 layers of base64', (to: string) => nested(to, 12)],
  ] as const)('finds a listed account in %s', async (_what, args) => {
    expect(await check({ blocklist: [N.STRANGER] }, args(N.STRANGER))).toEqual([LISTED])
    expect(await check({ blocklist: [N.STRANGER] }, args(N.FRIEND))).toEqual([])
  })
})

it('NEAR: reads arguments of any depth in bounded time, and says when there is more than it reads', () => {
  const deep = textsIn(new Uint8Array(encoded(`${'['.repeat(5000)}"${encoded(N.STRANGER).toString('base64')}"${']'.repeat(5000)}`)))
  expect(deep.isCut).toBe(false)
  expect(namesAccount(deep.list, N.STRANGER)).toBe(true)
  const start = Date.now()
  // A request has at most 64 KB. This one decodes in as many ways as there are, on every layer.
  let text = 'ab'.repeat(16)
  while (text.length < 24_000) text = encoded(text).toString('hex')
  const wide = textsIn(new Uint8Array(encoded([text, text])))
  expect(wide.isCut).toBe(false)
  for (let i = 0; i < 100; i++) namesAccount(wide.list, `a${i}.${N.STRANGER}`)
  expect(Date.now() - start).toBeLessThan(2000)
  expect(textsIn(new Uint8Array((1 << 20) + 1)).isCut).toBe(true)
})

// ---- Stellar

describe.each(WAYS)('Stellar: %s', (_name, ask) => {
  const check = (operation: number[], blocklist: string[]) => {
    const kv = new S.Kv()
    kv.store.set(...stored('stellar', S.WALLET, { blocklist }))
    return judged(ask, S.env(kv), S.body(S.b64(S.envelope(S.tx([operation], { resources: S.sorobanData() })))))
  }

  it('finds a listed address in the arguments of a constructor', async () => {
    S.install({ simulation: { events: [] } })
    const made = (value: number[]) => S.createContractV2(S.fromAddress(S.WALLET), S.wasm(), [S.val.i128(5n), value])
    for (const value of [S.val.address(S.STRANGER), S.val.vec([S.val.map([[S.val.symbol('to'), S.val.address(S.STRANGER)]])]), S.val.string(S.STRANGER), S.val.bytes([1, 2, ...S.raw(S.STRANGER)])]) {
      expect(await check(S.op.host(made(value)), [S.STRANGER])).toEqual([LISTED])
      expect(await check(S.op.host(made(value)), [S.SPONSOR])).toEqual([])
    }
  })
})
