import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { base58Decode, base58Encode, writeCompactU16 } from '../src/solana/bytes'
import { JUPITER_V6_PROGRAM, SYSTEM_PROGRAM } from '../src/solana/programs'
import { selectorFromName } from '../src/starknet/felt'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { resetTonRpcCache } from '../src/ton/rpc'
import { USDT } from '../src/ton/tokens'
import { resetTronRpcCache } from '../src/tron/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import * as C from './chain-harness'
import * as N from './near-harness'
import * as S from './stellar-harness'
import * as G from './ton-harness'
import * as T from './tron-harness'

/**
 * An address on a blocklist that Custos has in hand must not pass only because the call around it is not decoded: ERC-1155
 * events, rights, payouts through an app, and addresses in call data. Every request goes through POST /check and through the
 * hosted MCP tool, on the mock nodes of each chain. Each case has a twin with a harmless address, which must not get stricter.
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
const [LISTED, CALLDATA, VALUE, MAX_VALUE, CAP, OUTSIDE, UNLIMITED] = ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNVERIFIED_VALUE', 'POLICY_MAX_VALUE', 'POLICY_DAILY_CAP', 'POLICY_NOT_ALLOWLISTED', 'POLICY_UNLIMITED_APPROVAL']

// ---- EVM

type Log = { address: string; topics: string[]; data: string }
type State = 'reverted' | 'missing' | Log[]
const WALLET = '0x5555555555555555555555555555555555550001'
const EVIL = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const APP = '0xcccccccccccccccccccccccccccccccccccc0003'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const FRIEND = '0xffffffffffffffffffffffffffffffffffff0005'
const NATIVE_LOG = `0x${'e'.repeat(40)}`
const hex = (value: bigint | string | number) => BigInt(value).toString(16).padStart(64, '0')
const topic = (value: bigint | string) => `0x${hex(value)}`
const list = (...items: (bigint | number)[]) => [items.length, ...items].map(hex).join('')
const TOPIC = {
  transfer: '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', single: '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62',
  batch: '0x4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb', multi: '0x1b3d7edb2e9c0b0e7c525b20aaaef0f5940d2ed71663c7d39266ecafac728859',
}
const moved = (from: string, to: string, token = TOKEN, amount = 5n): Log => ({ address: token, topics: [TOPIC.transfer, topic(from), topic(to)], data: topic(amount) })
const nft = (from: string, to: string): Log => ({ address: TOKEN, topics: [TOPIC.transfer, topic(from), topic(to), topic(7n)], data: '0x' })
const single = (from: string, to: string): Log => ({ address: TOKEN, topics: [TOPIC.single, topic(WALLET), topic(from), topic(to)], data: `0x${hex(7)}${hex(2)}` })
const batch = (from: string, to: string, data = `0x${hex(64)}${hex(160)}${list(7, 8)}${list(2, 3)}`): Log => ({ address: TOKEN, topics: [TOPIC.batch, topic(WALLET), topic(from), topic(to)], data })
/** ERC-6909. The caller is not indexed. */
const multi = (from: string, to: string): Log => ({ address: TOKEN, topics: [TOPIC.multi, topic(from), topic(to), topic(7n)], data: `0x${hex(WALLET)}${hex(2)}` })
const batchCall = (to: string) => `0x2eb2c2d6${hex(WALLET)}${hex(to)}${hex(160)}${hex(256)}${hex(352)}${list(7, 8)}${list(2, 3)}${hex(0)}`
const singleCall = (to: string) => `0xf242432a${hex(WALLET)}${hex(to)}${hex(7)}${hex(2)}${hex(160)}${hex(0)}`

function installEvm(state: State, trace?: object): void {
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : null
    if (!sent?.jsonrpc && !Array.isArray(sent)) return new Response('no', { status: 503 })
    const one = ({ id, method }: { id: number; method: string }) => {
      if (method === 'debug_traceCall' && trace && String(input).includes('trace')) return { jsonrpc: '2.0', id, result: trace }
      if (method === 'eth_simulateV1' && state !== 'missing') return { jsonrpc: '2.0', id, result: [{ calls: [state === 'reverted' ? { status: '0x0', error: { message: 'execution reverted' } } : { status: '0x1', returnData: '0x', logs: state }] }] }
      const result = { eth_chainId: '0x2105', eth_getCode: '0x6001', eth_call: '0x', eth_estimateGas: '0x5208' }[method]
      return result === undefined ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } } : { jsonrpc: '2.0', id, result }
    }
    return Response.json(Array.isArray(sent) ? sent.map(one) : one(sent))
  }) as typeof fetch
}
const evmEnv = (policy: Policy | null, extra: Partial<AppEnv> = {}): AppEnv => {
  const kv = new C.Kv()
  if (policy) kv.store.set(...stored(8453, WALLET, policy))
  return { ...C.envWith(kv), ...extra }
}
interface EvmTx { to?: string; data?: string; value?: string; authorizationList?: object[] }
const evmBody = (tx: EvmTx) => ({ chainId: 8453, from: WALLET, to: APP, data: '0xdeadbeef', value: '0', ...tx })

describe.each(WAYS)('EVM: %s', (_name, ask) => {
  const check = (state: State, policy: Policy, tx: EvmTx = {}) => {
    installEvm(state)
    return judged(ask, evmEnv(policy), evmBody(tx))
  }
  const listed = { blocklist: [EVIL] }

  it.each([
    ['one ERC-1155 item', singleCall, single], ['an ERC-1155 batch', batchCall, batch],
    ['an ERC-721', (to: string) => `0x42842e0e${hex(WALLET)}${hex(to)}${hex(7)}`, nft],
  ] as const)('finds a listed receiver of %s, with and without a simulation', async (_what, call, event) => {
    for (const state of [[event(WALLET, EVIL)], [], 'reverted', 'missing'] as State[]) expect(await check(state, listed, { to: TOKEN, data: call(EVIL) })).toEqual([LISTED])
    for (const state of [[event(WALLET, FRIEND)], 'reverted', 'missing'] as State[]) {
      expect(await check(state, { ...listed, denyUnlimitedApprovals: true }, { to: TOKEN, data: call(FRIEND) })).toEqual([])
      expect(await check(state, { blocklist: [TOKEN] }, { to: TOKEN, data: call(FRIEND) })).toEqual([LISTED])
    }
  })

  it.each([['one item', single], ['a batch', batch], ['an ERC-721', nft], ['an ERC-6909 item', multi]] as const)('finds a listed token or receiver when an unknown app moves %s', async (_what, event) => {
    expect(await check([event(WALLET, EVIL)], listed)).toEqual([LISTED])
    expect(await check([event(WALLET, FRIEND)], { blocklist: [TOKEN] })).toEqual([LISTED])
    expect(await check([event(WALLET, FRIEND)], { ...listed, denyUnlimitedApprovals: true })).toEqual([])
    // What comes in is no reason of its own, and neither is the wallet itself.
    expect(await check([event(FRIEND, WALLET)], { blocklist: [EVIL, TOKEN, WALLET] })).toEqual([])
  })

  it('names the receiver of a batch whose lists do not parse, and does not take such a call for one it decodes', async () => {
    expect(await check([batch(WALLET, EVIL, '0x')], listed)).toEqual([LISTED])
    expect(await check([batch(WALLET, EVIL, `0x${hex(64)}${'f'.repeat(64)}`)], listed)).toEqual([LISTED])
    // The lists have different lengths, so nobody knows what the contract makes of it.
    const odd = batchCall(FRIEND).replace(list(2, 3), list(2) + hex(0))
    expect(await check('reverted', listed, { to: TOKEN, data: odd })).toEqual([CALLDATA])
    expect(await check('reverted', listed, { to: TOKEN, data: odd.replaceAll(FRIEND.slice(2), EVIL.slice(2)) })).toEqual([LISTED, CALLDATA])
  })

  it('finds a listed address in call data that it does not decode, at any byte', async () => {
    const bare = EVIL.slice(2)
    for (const data of [`0xdeadbeef${hex(EVIL)}`, `0xdeadbeef${hex(32)}${hex(68)}a9059cbb${hex(EVIL)}${hex(5)}`, `0xdeadbeef${TOKEN.slice(2)}000bb8${bare.toUpperCase()}`]) {
      expect(await check([moved(WALLET, FRIEND)], listed, { data }), data).toEqual([LISTED])
      expect(await check([moved(WALLET, FRIEND)], { blocklist: [FRIEND.replace('5', '6')] }, { data }), data).toEqual([])
    }
    // Not at half a byte, and not when the address could as well be an amount.
    expect(await check([moved(WALLET, FRIEND)], listed, { data: `0xdeadbeef0${bare}0` })).toEqual([])
    expect(await check([moved(WALLET, FRIEND)], { blocklist: [`0x${'dead'.padStart(40, '0')}`] }, { data: `0xdeadbeef${hex(0xdead)}` })).toEqual([])
  })

  it('lets a wallet lower what a listed spender may take', async () => {
    for (const data of [`0xa457c2d7${hex(EVIL)}${hex(5)}`, `0x66188463${hex(EVIL)}${hex(5)}`, `0xcc53287f${hex(32)}${hex(1)}${hex(TOKEN)}${hex(EVIL)}`]) {
      expect(await check([], listed, { to: APP, data })).toEqual([])
    }
  })

  it('finds a listed receiver that an app pays on the way', async () => {
    expect(await check([moved(WALLET, APP), moved(APP, EVIL)], listed)).toEqual([LISTED])
    expect(await check([moved(WALLET, APP), moved(APP, EVIL, NATIVE_LOG)], listed)).toEqual([LISTED])
    expect(await check([moved(WALLET, APP), moved(APP, FRIEND)], listed)).toEqual([])
    // An allowlist still goes by what the transaction names, so a fee that a token takes is no reason.
    const transfer = { to: TOKEN, data: `0xa9059cbb${hex(FRIEND)}${hex(5)}` }
    expect(await check([moved(WALLET, FRIEND), moved(TOKEN, EVIL)], { allowlist: [TOKEN, FRIEND] }, transfer)).toEqual([])
  })

  it('counts the native coin that a smart account batch sends', async () => {
    const ETH = 10n ** 18n
    const own = { to: WALLET, data: '0x34fcd5be' }
    const sends = [moved(WALLET, FRIEND, NATIVE_LOG, 600n * ETH), moved(WALLET, APP, NATIVE_LOG, 400n * ETH), moved(APP, WALLET, NATIVE_LOG, ETH), moved(WALLET, WALLET, NATIVE_LOG, ETH)]
    expect(await check(sends, { maxValuePerTx: '1' }, own)).toEqual([MAX_VALUE])
    expect(await check(sends, { dailyCap: '1' }, own)).toEqual([CAP])
    expect(await check(sends, { maxValuePerTx: String(1000n * ETH - 1n) }, own)).toEqual([MAX_VALUE])
    expect(await check(sends, { maxValuePerTx: String(1000n * ETH), dailyCap: String(1000n * ETH) }, own)).toEqual([])
    // The simulation lists the value of the transaction as well, and it counts once.
    const paid = { value: String(ETH) }
    expect(await check([moved(WALLET, APP, NATIVE_LOG, ETH)], { maxValuePerTx: String(ETH), dailyCap: String(ETH) }, paid)).toEqual([])
    // Never less than the transaction says.
    expect(await check([], { maxValuePerTx: String(ETH - 1n) }, paid)).toEqual([MAX_VALUE])
  })

  it('says so when nothing shows how much a batch sends', async () => {
    const own = { to: WALLET, data: '0x34fcd5be' }
    for (const state of ['reverted', 'missing', []] as State[]) expect(await check(state, { maxValuePerTx: '1' }, own)).toEqual([VALUE])
    expect(await check([moved(WALLET, FRIEND)], { dailyCap: '1' }, { ...own, authorizationList: [{ address: APP, chainId: 8453, nonce: 0 }] })).toEqual([VALUE])
    // Any other call sends its value and no more, and a payment to oneself runs nothing.
    for (const state of ['reverted', 'missing', []] as State[]) {
      expect(await check(state, { maxValuePerTx: '1' })).toEqual([])
      expect(await check(state, { maxValuePerTx: '1' }, { to: WALLET, data: '0x' })).toEqual([])
    }
  })

  it('adds up a trace without what is repeated or was rolled back', async () => {
    const eth = (n: number) => `0x${(BigInt(n) * 10n ** 18n).toString(16)}`
    const trace = {
      type: 'CALL', from: WALLET, to: WALLET, value: eth(3), calls: [{
        type: 'DELEGATECALL', from: WALLET, to: APP, value: eth(3), calls: [
          { type: 'CALL', from: WALLET, to: FRIEND, value: eth(2) },
          { type: 'CALL', from: WALLET, to: APP, value: eth(9), error: 'execution reverted', calls: [{ type: 'CALL', from: WALLET, to: FRIEND, value: eth(9) }] },
        ],
      }],
    }
    const run = (limit: number) => {
      installEvm('missing', trace)
      return judged(ask, evmEnv({ maxValuePerTx: String(BigInt(limit) * 10n ** 18n) }, { TRACE_RPC_URL_8453: 'https://trace.test' }), evmBody({ to: WALLET, data: '0x34fcd5be', value: eth(1) }))
    }
    expect(await run(2)).toEqual([])
    expect(await run(1)).toEqual([MAX_VALUE])
  })
})

it('EVM: a batch gets the verdict that one item gets, and without a policy nothing else changed', async () => {
  for (const [one, many] of [[[single(WALLET, FRIEND)], [batch(WALLET, FRIEND)]], ['missing', 'missing'], ['reverted', 'reverted']] as [State, State][]) {
    installEvm(one)
    const first = await viaApi(evmEnv(null), evmBody({ to: TOKEN, data: singleCall(FRIEND) }))
    installEvm(many)
    const second = await viaApi(evmEnv(null), evmBody({ to: TOKEN, data: batchCall(FRIEND) }))
    expect({ verdict: second.verdict, complete: second.complete, codes: second.reasons.map((item) => item.code) }).toEqual({ verdict: first.verdict, complete: first.complete, codes: first.reasons.map((item) => item.code) })
    expect(second.verdict).toBe('warn')
  }
  installEvm([batch(WALLET, FRIEND)])
  const out = await viaApi(evmEnv(null), evmBody({}))
  expect(out.simulation.assetChanges).toEqual([{ asset: TOKEN, from: WALLET, to: FRIEND, amount: '5' }])
  expect(out.reasons.map((item) => item.code)).toContain('unknown_calldata')
})

// ---- Starknet

describe.each(WAYS)('Starknet: %s', (_name, ask) => {
  const OWN = `0x${C.V.starknet.account.slice(2).padStart(64, '0')}`
  const id = (n: number) => `0x${`${n.toString(16)}${'5'.repeat(40)}`.padStart(64, '0')}`
  const [BAD, PAL, SHOP, ART] = [id(0xbad), id(0xf1), id(0xc0de), id(0xa47)]
  const event = (name: string, keys: string[], data: string[]) => ({ keys: [selectorFromName(name), ...keys], data })
  const one = (from: string, to: string) => event('TransferSingle', [OWN, from, to], ['0x7', '0x0', '0x2', '0x0'])
  const many = (from: string, to: string) => event('TransferBatch', [OWN, from, to], ['0x2', '0x7', '0x0', '0x8', '0x0', '0x2', '0x2', '0x0', '0x3', '0x0'])
  const run = (events: object[] | null, policy: Policy, entrypoint: string, calldata: string[], contract = ART) => {
    C.install()
    if (events) C.setNodes({ starknetTrace: { contract_address: OWN, entry_point_selector: '0x1', caller_address: '0x0', calldata: [], events: [], is_reverted: false, calls: [{ contract_address: ART, entry_point_selector: '0x2', caller_address: OWN, calldata: [], events, calls: [], is_reverted: false }] } })
    const kv = new C.Kv()
    kv.store.set(...stored('starknet', OWN, policy))
    return judged(ask, C.envWith(kv), { chain: 'starknet', account: OWN, calls: [{ contract_address: contract, entrypoint, calldata }] })
  }
  const sendOne = (to: string) => [OWN, to, '7', '0', '2', '0', '0']
  const sendMany = (to: string) => [OWN, to, '2', '7', '0', '8', '0', '2', '2', '0', '3', '0', '0']

  it.each([
    ['safe_transfer_from', sendOne, one], ['safe_batch_transfer_from', sendMany, many], ['safeBatchTransferFrom', sendMany, many],
  ] as const)('finds a listed receiver of %s', async (name, calldata, happened) => {
    expect(await run([happened(OWN, BAD)], { blocklist: [BAD] }, name, calldata(BAD))).toEqual([LISTED])
    // The call names the receiver also when the token says nothing.
    expect(await run([], { blocklist: [BAD] }, name, calldata(BAD))).toEqual([LISTED])
    expect(await run([happened(OWN, PAL)], { blocklist: [ART] }, name, calldata(PAL))).toEqual([LISTED])
    expect(await run([happened(OWN, PAL)], { blocklist: [BAD], denyUnlimitedApprovals: true, maxValuePerTx: '0' }, name, calldata(PAL))).toEqual([])
    expect(await run(null, { blocklist: [BAD] }, name, calldata(BAD))).toEqual([LISTED, CALLDATA])
  })

  it('finds them in the events of an unknown app, in every layout', async () => {
    const old = (from: string, to: string) => ({ keys: [selectorFromName('TransferSingle')], data: [OWN, from, to, '0x7', '0x0', '0x2', '0x0'] })
    const inComponent = (from: string, to: string) => ({ ...many(from, to), keys: [selectorFromName('ERC1155Event'), ...many(from, to).keys] })
    const broken = (from: string, to: string) => event('TransferBatch', [OWN, from, to], ['0x9'])
    const short = (from: string, to: string) => event('Transfer', [from, to], ['0x5'])
    for (const happened of [one, many, old, inComponent, broken, short]) {
      expect(await run([happened(OWN, BAD)], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([LISTED])
      expect(await run([happened(OWN, PAL)], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([])
    }
    for (const happened of [one, many, old, inComponent, broken]) expect(await run([happened(OWN, PAL)], { blocklist: [ART] }, 'play', ['1'], SHOP)).toEqual([LISTED])
  })

  it('still finds the receiver of an ERC-721 and of a token', async () => {
    const nft = (to: string) => event('Transfer', [OWN, to, '0x7', '0x0'], [])
    expect(await run([nft(BAD)], { blocklist: [BAD] }, 'transfer_from', [OWN, BAD, '7', '0'])).toEqual([LISTED])
    expect(await run([nft(PAL)], { blocklist: [BAD] }, 'transfer_from', [OWN, PAL, '7', '0'])).toEqual([])
    expect(await run([event('Transfer', [OWN, BAD], ['0x5', '0x0'])], { blocklist: [BAD] }, 'transfer', [BAD, '5', '0'])).toEqual([LISTED])
  })

  it('finds whoever gets a contract or a role of the account', async () => {
    expect(await run([event('OwnershipTransferred', [OWN, BAD], [])], { blocklist: [BAD] }, 'transfer_ownership', [BAD])).toEqual([LISTED])
    for (const given of [event('OwnershipTransferred', [OWN, BAD], []), event('OwnershipTransferStarted', [OWN, BAD], []), event('RoleGranted', [], ['0x0', BAD, OWN])]) {
      expect(await run([given], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([LISTED])
      expect(await run([given], { blocklist: [PAL] }, 'play', ['1'], SHOP)).toEqual([])
    }
    // Somebody else's contract is not a right of this account.
    expect(await run([event('OwnershipTransferred', [PAL, BAD], [])], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([])
  })

  it('finds a listed receiver that an app pays on the way, and one in the calldata', async () => {
    const pays = (from: string, to: string) => event('Transfer', [from, to], ['0x5', '0x0'])
    expect(await run([pays(OWN, SHOP), pays(SHOP, BAD)], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([LISTED])
    expect(await run([pays(OWN, SHOP), pays(SHOP, PAL)], { blocklist: [BAD] }, 'play', ['1'], SHOP)).toEqual([])
    expect(await run([], { blocklist: [BAD] }, 'play', ['1', BAD], SHOP)).toEqual([LISTED])
    // A small number is an amount.
    expect(await run([], { blocklist: [`0x${'dead'.padStart(64, '0')}`] }, 'play', ['0xdead'], SHOP)).toEqual([])
  })
})

// ---- Tron

describe.each(WAYS)('Tron: %s', (_name, ask) => {
  const check = (logs: unknown[], policy: Policy, transaction: unknown, more: object = {}) => {
    T.install({ logs, ...more })
    const kv = new T.Kv()
    kv.store.set(...stored('tron', T.WALLET, policy))
    return judged(ask, T.env(kv), T.body(transaction))
  }
  const log = (kind: string, topics: (string | bigint)[], data = '') => ({ address: T.event(T.TOKEN, T.WALLET, T.FRIEND, 1n).address, topics: [kind, ...topics.map(T.word)], data })
  const unknown = T.trigger(T.APP, 'deadbeef')
  const listed = { blocklist: [T.STRANGER] }

  it.each([
    ['RoleGranted', (to: string) => log('2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d', [5n, to, T.WALLET])],
    ['AdminChanged', (to: string) => log('7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f', [], T.word(T.WALLET) + T.word(to))],
    ['DelegateChanged', (to: string) => log('3134e8a2e6d97e929a7e54011ea5485d7d196dd5f0ba4d4ef95803e8e3fc257f', [T.WALLET, T.APP, to])],
    ['SetAuthorization', (to: string) => log('d5e969f01efe921d3f766bdebad25f0a05e3f237311f56482bf132d0326309c0', [T.APP, T.WALLET, to], T.word(1n))],
    ['OperatorSet', (to: string) => log('ceb576d9f15e4e200fdb5096d64d5dfd667e16def20c1eefd14256d8e3faa267', [T.WALLET, to], T.word(1n))],
  ] as const)('finds whoever gets a right in a %s event', async (_what, event) => {
    expect(await check([event(T.STRANGER)], listed, unknown)).toEqual([LISTED])
    expect(await check([event(T.FRIEND)], listed, unknown)).toEqual([])
  })

  it('reads an ERC-1155 batch as a call and as an event', async () => {
    const BATCH = '4a39dc06d4c0dbc64b70af90fd698a233a518aa5d07e595d983b8c0526c8f7fb'
    const words = [64n, 160n, 2n, 7n, 8n, 2n, 2n, 3n].map(T.word).join('')
    const send = (to: string) => T.trigger(T.TOKEN, T.calldata('2eb2c2d6', T.WALLET, to, 160n, 256n, 352n, 2n, 7n, 8n, 2n, 2n, 3n, 0n))
    const event = (to: string) => log(BATCH, [T.WALLET, T.WALLET, to], words)
    expect(await check([event(T.STRANGER)], listed, send(T.STRANGER))).toEqual([LISTED])
    expect(await check([event(T.STRANGER)], listed, unknown)).toEqual([LISTED])
    expect(await check([event(T.FRIEND)], { ...listed, allowlist: [T.TOKEN, T.FRIEND] }, send(T.FRIEND))).toEqual([])
    // A token that leaves its own event out has not shown what it does.
    expect(await check([], listed, send(T.FRIEND))).toEqual([CALLDATA])
  })

  it('finds a listed receiver that an app pays on the way, and one in the call data', async () => {
    expect(await check([T.event(T.USDT, T.WALLET, T.APP, 5n), T.event(T.USDT, T.APP, T.STRANGER, 5n)], listed, unknown)).toEqual([LISTED])
    expect(await check([], listed, unknown, { internal: [T.paid(T.APP, T.STRANGER, 5)] })).toEqual([LISTED])
    expect(await check([T.event(T.USDT, T.WALLET, T.APP, 5n), T.event(T.USDT, T.APP, T.FRIEND, 5n)], listed, unknown, { internal: [T.paid(T.APP, T.FRIEND, 5)] })).toEqual([])
    expect(await check([], listed, T.trigger(T.APP, T.calldata('deadbeef', T.STRANGER)))).toEqual([LISTED])
    expect(await check([], listed, T.trigger(T.APP, T.calldata('deadbeef', T.FRIEND)))).toEqual([])
    expect(await check([], listed, T.trigger(T.USDT, T.calldata('66188463', T.STRANGER, 5n)))).toEqual([])
  })
})

// ---- Solana

describe.each(WAYS)('Solana: %s', (_name, ask) => {
  const { address: OWN } = C.V.solana
  const key = (n: number) => base58Encode(new Uint8Array(32).fill(n))
  const [BAD, PAL, SHOP] = [key(23), key(24), key(25)]
  const run = (policy: Policy, program: string, accounts: string[], data: number[]) => {
    const keys = [...new Set([OWN, ...accounts, SYSTEM_PROGRAM, program])]
    const ix = [keys.indexOf(program), accounts.length, ...accounts.map((item) => keys.indexOf(item)), data.length, ...data]
    const transaction = C.b64(Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 1, ...writeCompactU16(keys.length), ...keys.flatMap((item) => [...base58Decode(item)!]), ...new Array<number>(32).fill(9), 1, ...ix]))
    const balances = keys.map((_, i) => (i === 0 ? 10 ** 10 : 1))
    C.install()
    C.setNodes({ solanaSim: { preBalances: balances, postBalances: balances, preTokenBalances: [], postTokenBalances: [] } })
    const kv = new C.Kv()
    kv.store.set(...stored('solana', OWN, policy))
    return judged(ask, C.envWith(kv), { chain: 'solana', signer: OWN, transaction })
  }

  it('finds a listed address among the accounts or in the data of an unknown program', async () => {
    expect(await run({ blocklist: [BAD] }, SHOP, [OWN, BAD], [1])).toEqual([LISTED])
    expect(await run({ blocklist: [BAD] }, SHOP, [OWN, PAL], [1, ...base58Decode(BAD)!])).toEqual([LISTED])
    expect(await run({ blocklist: [BAD] }, SHOP, [OWN, PAL], [1])).toEqual([])
    // An allowlist names the program, and refuses what it cannot decode as before.
    expect(await run({ allowlist: [SHOP] }, SHOP, [OWN, PAL], [1])).toEqual([CALLDATA])
  })

  it('does not hold the pools and mints of a Jupiter route against it', async () => {
    expect(await run({ blocklist: [BAD] }, JUPITER_V6_PROGRAM, [OWN, BAD], [1, 2, 3, 4, 5, 6, 7, 8])).toEqual([])
  })
})

// ---- NEAR

describe.each(WAYS)('NEAR: %s', (_name, ask) => {
  const check = (policy: Policy, receiverId: string, methodName: string, args: unknown, deposit = '1') => {
    N.install({})
    const kv = new N.Kv()
    kv.store.set(...stored('near', N.WALLET, policy))
    return judged(ask, N.env(kv), N.body({ signerId: N.WALLET, receiverId, actions: [{ type: 'FunctionCall', params: { methodName, args, gas: '30000000000000', deposit } }] }, { signerId: N.WALLET }))
  }
  const listed = { blocklist: [N.STRANGER] }

  it('finds whoever storage is paid for', async () => {
    const paid = '1250000000000000000000'
    expect(await check(listed, N.USDT, 'storage_deposit', { account_id: N.STRANGER, registration_only: true }, paid)).toEqual([LISTED])
    expect(await check(listed, N.USDT, 'storage_deposit', { account_id: N.FRIEND }, paid)).toEqual([])
    expect(await check(listed, N.USDT, 'storage_deposit', {}, paid)).toEqual([])
    expect(await check({ allowlist: [N.USDT, N.FRIEND] }, N.USDT, 'storage_deposit', { account_id: N.FRIEND }, paid)).toEqual([])
    expect(await check({ allowlist: [N.USDT] }, N.USDT, 'storage_deposit', { account_id: N.FRIEND }, paid)).toEqual([OUTSIDE])
  })

  it('finds a listed account in the arguments of a method it does not decode', async () => {
    const withdraw = (receiver_id: string) => ({ token: N.USDT, receiver_id, amount: '5' })
    expect(await check(listed, 'intents.near', 'ft_withdraw', withdraw(N.STRANGER))).toEqual([LISTED])
    expect(await check(listed, 'intents.near', 'ft_withdraw', withdraw(N.FRIEND))).toEqual([])
    // In a text, in JSON inside JSON, in base64, as a name, and as a part of a swap.
    for (const args of [
      { note: `to:${N.STRANGER},5` }, { msg: JSON.stringify({ to: N.STRANGER }) }, { [N.STRANGER]: '5' }, { routes: [[{ to: N.STRANGER }]] },
      { kind: { FunctionCall: { actions: [{ args: Buffer.from(JSON.stringify({ receiver_id: N.STRANGER })).toString('base64') }] } } },
    ]) expect(await check(listed, N.APP, 'do_it', args), JSON.stringify(args)).toEqual([LISTED])
    expect(await check(listed, N.USDT, 'ft_transfer_call', { receiver_id: N.APP, amount: '5', msg: JSON.stringify({ to: N.STRANGER }) })).toEqual([LISTED])
    // Escaped letters are the same letters to the contract.
    expect(await check(listed, N.APP, 'do_it', Buffer.from(`{"to":"${N.STRANGER.replace('e', '\\u0065')}"}`).toString('base64'))).toEqual([LISTED])
  })

  it('does not take a part of a longer name, or an ordinary word, for the account', async () => {
    for (const text of [`not-${N.STRANGER}`, `${N.STRANGER}.example`, `x.${N.STRANGER}`]) expect(await check(listed, N.APP, 'do_it', { to: text })).toEqual([])
    expect(await check({ blocklist: ['amount'] }, N.APP, 'do_it', { amount: '5', note: 'the amount is five' })).toEqual([])
    expect(await check({ blocklist: ['amount'] }, N.APP, 'do_it', { to: 'amount' })).toEqual([LISTED])
    // Decoded calls name everybody, so a memo is only a memo.
    expect(await check(listed, N.USDT, 'ft_transfer', { receiver_id: N.FRIEND, amount: '5', memo: N.STRANGER })).toEqual([])
    expect(await check(listed, N.NFT, 'nft_revoke', { token_id: '1', account_id: N.STRANGER })).toEqual([])
  })
})

// ---- Stellar

describe.each(WAYS)('Stellar: %s', (_name, ask) => {
  const on = (policy: Policy, wallet = S.WALLET) => { const kv = new S.Kv(); kv.store.set(...stored('stellar', wallet, policy)); return S.env(kv) }
  const run = (values: number[][]) => S.body(S.b64(S.envelope(S.tx([S.op.host(S.invoke(S.APP, 'run', values))], { resources: S.sorobanData() }))))
  const listed = { blocklist: [S.STRANGER] }

  it('finds a listed address in the arguments of a call it does not decode, and one that an app pays', async () => {
    S.install({ simulation: { events: [] } })
    for (const value of [S.val.address(S.STRANGER), S.val.vec([S.val.map([[S.val.symbol('to'), S.val.address(S.STRANGER)]])]), S.val.string(S.STRANGER), S.val.bytes([1, 2, ...S.raw(S.STRANGER)])]) {
      expect(await judged(ask, on(listed), run([value]))).toEqual([LISTED])
      expect(await judged(ask, on({ blocklist: [S.SPONSOR] }), run([value]))).toEqual([])
    }
    const paid = (to: string) => S.install({ simulation: { events: [S.moved(S.USDC_CONTRACT, S.WALLET, S.APP, 5n, S.USDC), S.moved(S.USDC_CONTRACT, S.APP, to, 5n, S.USDC)] } })
    paid(S.STRANGER)
    expect(await judged(ask, on(listed), run([]))).toEqual([LISTED])
    paid(S.FRIEND)
    expect(await judged(ask, on(listed), run([]))).toEqual([])
  })

  /** A payment of the wallet inside a transaction of somebody else. */
  const inside = S.b64(S.envelope(S.tx([S.by(S.WALLET, S.op.pay(S.STRANGER, 5n * S.ONE))], { source: S.FRIEND })))
  const plain = S.b64(S.envelope(S.tx([S.op.pay(S.STRANGER, 5n * S.ONE)])))
  const UNKNOWN = 'POLICY_WALLET_UNKNOWN'

  it('says so when the caller does not say who signs, and another wallet can be the one', async () => {
    S.install({})
    const policy = { ...listed, maxValuePerTx: '1' }
    expect(await judged(ask, on(policy), S.body(inside))).toEqual([LISTED, MAX_VALUE])
    const open = await ask(on(policy), { chain: 'stellar', transaction: inside })
    expect(policyCodes(open)).toEqual([UNKNOWN])
    expect(open).toMatchObject({ verdict: 'warn', policy: { applied: false } })
    const text = open.reasons.find((item) => item.code === UNKNOWN)!
    expect(text.severity).toBe('warn')
    expect(text.message).toContain(S.FRIEND)
    expect(text.message).toContain('Send signer with the check.')
    // The policy of the source holds all the same, so nothing gets weaker.
    const held = await ask(on(policy, S.FRIEND), { chain: 'stellar', transaction: inside })
    expect(held).toMatchObject({ verdict: 'danger', policy: { applied: true } })
    expect(policyCodes(held)).toEqual([UNKNOWN, LISTED, MAX_VALUE])
  })

  it('also when somebody else has a key for the source, when its keys were not read, and when only the request names the signer', async () => {
    const unnamed = { chain: 'stellar', transaction: plain }
    S.install({ accounts: { [S.WALLET]: { signers: [[S.WALLET, 1], [S.FRIEND, 1]] } } })
    expect(policyCodes(await ask(on(listed), unnamed))).toEqual([UNKNOWN, LISTED])
    S.install({ down: ['accounts/'] })
    expect(policyCodes(await ask(on(listed), unnamed))).toEqual([UNKNOWN, LISTED])
    S.install({})
    expect(policyCodes(await ask(on(listed), { chain: 'stellar', transaction: `web+stellar:tx?xdr=${encodeURIComponent(plain)}&pubkey=${S.WALLET}` }))).toEqual([UNKNOWN, LISTED])
  })

  it('does not when the transaction is one account only, which is then the wallet', async () => {
    S.install({})
    expect(await judged(ask, on(listed), { chain: 'stellar', transaction: plain })).toEqual([LISTED])
    expect(await judged(ask, on({ blocklist: [S.SPONSOR] }), { chain: 'stellar', transaction: plain })).toEqual([])
  })
})

// ---- TON

describe.each(WAYS)('TON: %s', (_name, ask) => {
  const check = (policy: Policy, transaction: unknown) => { const kv = new G.Kv(); kv.store.set(...stored('ton', G.WALLET, policy)); return judged(ask, G.env(kv), G.request(transaction, { wallet: G.WALLET })) }
  const listed = { blocklist: [G.STRANGER] }
  /** An operation no token has, with an address that starts in the middle of a byte. */
  const order = (to: string) => G.opBody(0x25938561, (b) => b.address(to))

  it('finds a listed address in a message, or in the payload of a jetton transfer, that it does not decode', async () => {
    G.install({ jettons: G.usdt() })
    const app = G.person(0xc0de)
    expect(await check(listed, G.connect([G.msg(G.eq(app), G.ONE, order(G.STRANGER))]))).toEqual([LISTED])
    expect(await check(listed, G.connect([G.msg(G.eq(app), G.ONE, order(G.FRIEND))]))).toEqual([])
    const swap = (to: string) => G.connect([G.jettonMsg(USDT, app, 5n, { forward: order(to) })])
    expect(await check(listed, swap(G.STRANGER))).toEqual([LISTED])
    expect(await check(listed, swap(G.FRIEND))).toEqual([])
  })

  it('finds a listed receiver that an app pays in the simulation', async () => {
    const app = G.person(0xc0de)
    const pays = (message: G.Json) => G.install({ trace: (list) => [...list, G.transaction(app, G.message(G.WALLET, app, G.ONE), [message])] })
    const request = G.connect([G.msg(G.eq(app), G.ONE)])
    pays(G.message(app, G.STRANGER, 5n))
    expect(await check(listed, request)).toEqual([LISTED])
    pays(G.message(app, G.jettonWallet(USDT), 5n, G.jettonBody(G.STRANGER, 5n)))
    expect(await check(listed, request)).toEqual([LISTED])
    pays(G.message(app, G.FRIEND, 5n))
    expect(await check(listed, request)).toEqual([])
  })
})

it('no policy means no new reason: a mention alone changes nothing', async () => {
  installEvm([moved(WALLET, APP), moved(APP, EVIL)])
  expect(policyCodes(await viaApi(evmEnv(null), evmBody({ data: `0xdeadbeef${hex(EVIL)}` })))).toEqual([])
  installEvm([])
  expect(policyCodes(await viaApi(evmEnv({ denyUnlimitedApprovals: true }), evmBody({ data: `0xdeadbeef${hex(EVIL)}` })))).toEqual([])
  installEvm('missing')
  expect(policyCodes(await viaApi(evmEnv({ denyUnlimitedApprovals: true }), evmBody({})))).toEqual([UNLIMITED])
})
