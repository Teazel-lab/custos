import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { searchIn } from '../src/mentions'
import { namesAccount, textsIn } from '../src/near/methods'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { base58Decode, base58Encode, writeCompactU16 } from '../src/solana/bytes'
import { SYSTEM_PROGRAM } from '../src/solana/programs'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { OP } from '../src/ton/body'
import { Builder } from '../src/ton/cell'
import { resetTonRpcCache, TONCENTER } from '../src/ton/rpc'
import { USDT } from '../src/ton/tokens'
import { resetTronRpcCache } from '../src/tron/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import * as C from './chain-harness'
import * as N from './near-harness'
import * as S from './stellar-harness'
import * as G from './ton-harness'
import * as T from './tron-harness'

/**
 * What a transfer hands on, addresses that are written as text, code that a simulation skipped, and the proxy of an upgrade. Every
 * request goes through POST /check and through the hosted MCP tool, on the mock nodes of each chain. Each case has a twin with a
 * harmless address, or an ordinary request, that must not get stricter.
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
const [LISTED, CALLDATA, OUTSIDE] = ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_NOT_ALLOWLISTED']

// ---- TON

describe.each(WAYS)('TON: %s', (_name, ask) => {
  const { APP, FRIEND, ONE, STRANGER, WALLET } = G
  const HELPER = G.person(0x4e1)
  const check = (policy: Policy, transaction: unknown) => { const kv = new G.Kv(); kv.store.set(...stored('ton', WALLET, policy)); return judged(ask, G.env(kv), G.request(transaction, { wallet: WALLET })) }
  const listed = { blocklist: [STRANGER] }
  const allowed = { allowlist: [USDT, APP] }
  const pays = (to: string) => (list: G.Json[]) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, to, 5n)])]

  /** Payloads in the shape of a token operation, and one that no token has. */
  const PAYLOADS: [string, (to: string) => ReturnType<typeof G.opBody>][] = [
    ['an owner change', (to) => G.opBody(3, (b) => b.address(to))],
    ['an admin change', (to) => G.opBody(OP.changeAdmin, (b) => b.address(to))],
    ['a jetton transfer', (to) => G.jettonBody(to, 5n)],
    ['a jetton transfer that sends the rest there', (to) => G.jettonBody(APP, 5n, { response: to })],
    ['an NFT transfer', (to) => G.nftBody(to)],
    ['a jetton burn', (to) => G.opBody(OP.jettonBurn, (b) => b.coins(5n).address(to).bit(0))],
    ['a returned excess', (to) => G.opBody(OP.excesses, (b) => b.address(to))],
    ['a token notice', (to) => G.opBody(OP.jettonNotification, (b) => b.coins(5n).address(to))],
    ['a highload batch', (to) => G.batch([{ to }])],
    ['an encrypted comment', (to) => G.opBody(OP.encrypted, (b) => b.address(to))],
    ['an unknown operation', (to) => G.opBody(0x25938561, (b) => b.address(to))],
  ]

  it.each(PAYLOADS)('compares %s in the payload of a token transfer', async (_what, payload) => {
    const jettons = G.usdt()
    const sends = (to: string) => [G.jettonMsg(USDT, APP, 5n, { forward: payload(to) }), G.msg(G.eq(APP), ONE, G.nftBody(APP, { forward: payload(to) }))]
    for (const trace of [pays(STRANGER), undefined]) {
      G.install({ jettons, ...(trace ? { trace } : {}) })
      for (const send of sends(STRANGER)) {
        expect(await check(listed, G.connect([send]))).toEqual([LISTED])
        expect(await check(allowed, G.connect([send]))).toContain(CALLDATA)
      }
    }
    // Somebody else in there is no reason for a blocklist, and an allowlist cannot vouch for it.
    G.install({ jettons, trace: pays(FRIEND) })
    for (const send of sends(FRIEND)) {
      expect(await check({ ...listed, denyUnlimitedApprovals: true }, G.connect([send]))).toEqual([])
      expect(await check(allowed, G.connect([send]))).toContain(CALLDATA)
    }
    for (const world of [{ trace: null }, { incomplete: true }]) {
      G.install({ jettons, ...world })
      expect(await check(listed, G.connect([sends(STRANGER)[0]]))).toEqual([LISTED, CALLDATA])
      expect(await check(listed, G.connect([sends(FRIEND)[0]]))).toEqual([CALLDATA])
    }
  })

  it('names whoever stands in such a payload when an allowlist does not have them', async () => {
    G.install({ jettons: G.usdt() })
    const send = (to: string) => G.connect([G.jettonMsg(USDT, APP, 5n, { forward: G.opBody(3, (b) => b.address(to)) })])
    expect(await check(allowed, send(STRANGER))).toEqual([OUTSIDE, CALLDATA])
    expect(await check({ allowlist: [USDT, APP, FRIEND] }, send(FRIEND))).toEqual([CALLDATA])
  })

  it.each(PAYLOADS.filter(([what]) => /excess|notice|batch|encrypted/.test(what)))('compares %s that goes straight to an app', async (_what, payload) => {
    G.install()
    expect(await check(listed, G.connect([G.msg(G.eq(APP), ONE, payload(STRANGER))]))).toEqual([LISTED])
    expect(await check(listed, G.connect([G.msg(G.eq(APP), ONE, payload(FRIEND))]))).toEqual([])
    expect(await check({ allowlist: [APP] }, G.connect([G.msg(G.eq(APP), ONE, payload(FRIEND))]))).toEqual([CALLDATA])
  })

  it('does not get stricter for ordinary transfers and for a batch of the own wallet', async () => {
    const jettons = { ...G.usdt(), [G.jettonWallet(G.MOON)]: { master: G.MOON } }
    const [text, secret] = [G.comment('thanks'), G.opBody(OP.encrypted)]
    const sends = [undefined, text, secret].flatMap((forward) => [G.jettonMsg(USDT, FRIEND, 5n, forward ? { forward } : {}), G.jettonMsg(G.MOON, FRIEND, 5n, forward ? { forward } : {}), G.msg(G.uq(FRIEND), ONE, forward)])
    const toApp = [undefined, text].flatMap((forward) => [G.jettonMsg(USDT, APP, 5n, forward ? { forward } : {}), G.msg(G.eq(APP), ONE, forward)])
    G.install({ jettons })
    for (const send of [...sends, ...toApp]) {
      expect(await check(listed, G.connect([send]))).toEqual([])
      expect(await check({ allowlist: [USDT, G.MOON, FRIEND, APP] }, G.connect([send]))).toEqual([])
    }
    const batch = (to: string) => G.b64(G.external(G.highload3({ to: WALLET, body: G.batch([{ to }]) })))
    G.install({ accounts: { [WALLET]: { code: G.code('highload v3') } } })
    expect(await check({ allowlist: [FRIEND] }, batch(FRIEND))).toEqual([])
    expect(await check(listed, batch(FRIEND))).toEqual([])
    expect(await check(listed, batch(STRANGER))).toEqual([LISTED])
  })

  /** The payload of a burn on the official TON bridge is the 20 bytes of an address on another network. */
  const BRIDGED = new Builder().uint(0xbad1n, 160).end()
  const named = (to: string) => new Builder().address(to).end()
  const burned = (body: ReturnType<typeof G.opBody>, master = USDT) => G.msg(G.eq(G.jettonWallet(master)), ONE / 20n, body)
  /** As a wallet request, and as a finished message. */
  const forms = (send: G.Json, body: ReturnType<typeof G.opBody>, master = USDT) => [G.connect([send]), G.b64(G.external(G.v4([{ to: G.jettonWallet(master), value: ONE / 20n, body }])))]
  const verdictOf = async (policy: Policy, transaction: unknown) => {
    const kv = new G.Kv()
    kv.store.set(...stored('ton', WALLET, policy))
    return (await ask(G.env(kv), G.request(transaction, { wallet: WALLET }))).verdict
  }

  it('does not pass a jetton burn with a custom payload under an allowlist', async () => {
    const jettons = { ...G.usdt(), [G.jettonWallet(G.MOON)]: { master: G.MOON } }
    for (const master of [USDT, G.MOON]) {
      for (const custom of [BRIDGED, named(STRANGER), named(FRIEND)]) {
        const body = G.burnBody(5n, custom)
        for (const world of [{}, { trace: null }]) {
          G.install({ jettons, ...world })
          for (const transaction of forms(burned(body, master), body, master)) {
            expect(await check({ allowlist: [master] }, transaction)).toEqual([CALLDATA])
            // Nobody can vouch for what is in there, also not a list with the address in it, and other limits change nothing.
            expect(await check({ allowlist: [master, FRIEND, STRANGER], denyUnlimitedApprovals: true, maxValuePerTx: String(ONE) }, transaction)).toEqual([CALLDATA])
          }
        }
      }
    }
    // One such burn is enough, wherever it stands in the request.
    G.install({ jettons })
    expect(await check({ allowlist: [USDT] }, G.connect([burned(G.burnBody(5n)), burned(G.burnBody(5n, BRIDGED))]))).toEqual([CALLDATA])
  })

  it('compares the custom payload of a jetton burn with a blocklist', async () => {
    G.install({ jettons: G.usdt() })
    const [bad, good, bridged] = [named(STRANGER), named(FRIEND), BRIDGED].map((custom) => G.burnBody(5n, custom))
    for (const transaction of forms(burned(bad!), bad!)) expect(await check(listed, transaction)).toEqual([LISTED])
    // Somebody else in there is no reason for a blocklist when the simulation shows what happens.
    for (const body of [good!, bridged!]) {
      for (const transaction of forms(burned(body), body)) {
        expect(await check(listed, transaction)).toEqual([])
        expect(await verdictOf(listed, transaction)).toBe('warn')
      }
    }
    G.install({ jettons: G.usdt(), trace: null })
    expect(await check(listed, G.connect([burned(bad!)]))).toEqual([LISTED, CALLDATA])
    expect(await check(listed, G.connect([burned(good!)]))).toEqual([CALLDATA])
  })

  it('does not get stricter for a jetton burn without a custom payload', async () => {
    // Some jettons leave the bit for the payload out.
    const short = G.opBody(OP.jettonBurn, (b) => b.coins(5n).address(WALLET))
    const jettons = { ...G.usdt(), [G.jettonWallet(G.MOON)]: { master: G.MOON } }
    for (const body of [G.burnBody(5n), short]) {
      G.install({ jettons })
      for (const master of [USDT, G.MOON]) {
        for (const transaction of forms(burned(body, master), body, master)) {
          for (const policy of [{ allowlist: [master] }, listed]) {
            expect(await check(policy, transaction)).toEqual([])
            // The general warning about a burn, and nothing on top.
            expect(await verdictOf(policy, transaction)).toBe('warn')
          }
          expect(await check({ allowlist: [APP] }, transaction)).toEqual([OUTSIDE])
          expect(await check({ blocklist: [master] }, transaction)).toEqual([LISTED])
        }
      }
      // Nobody but the wallet can get anything from a burn of USDT, so it needs no simulation.
      G.install({ jettons, trace: null })
      for (const policy of [{ allowlist: [USDT] }, listed]) expect(await check(policy, G.connect([burned(body)]))).toEqual([])
    }
  })

  const skipped = (reason?: string) => ({ type: 'ord', aborted: true, destroyed: false, compute_ph: { skipped: true, ...(reason ? { reason } : {}) }, action: null })
  const request = G.connect([G.msg(G.eq(APP), ONE)])
  /** The same request as a finished message, which the other API takes too. */
  const signed = G.b64(G.external(G.v4([{ to: APP }])))
  const both = async (world: G.World, policy: Policy) => {
    G.install({ ...world, down: [TONCENTER] })
    const viaOther = await check(policy, signed)
    G.install(world)
    expect(await check(policy, signed)).toEqual(viaOther)
    expect(await check(policy, request)).toEqual(viaOther)
    return viaOther
  }

  it('does not go by a simulation in which the app did not run', async () => {
    const isLeftOut: G.World = { gaps: true, trace: ([first]) => [first!] }
    const isSkipped = (extra: G.Json): G.World => ({ trace: ([first, app]) => [first!, { ...app, ...extra }] })
    for (const world of [
      isLeftOut, isSkipped({ description: skipped('no_gas'), orig_status: 'active' }), isSkipped({ description: skipped('no_state'), orig_status: 'active' }),
      // Nothing says what was there.
      isSkipped({ description: skipped('no_gas') }), isSkipped({ description: skipped() }),
    ]) {
      expect(await both(world, listed)).toEqual([CALLDATA])
      expect(await both(world, { allowlist: [APP] })).toEqual([CALLDATA])
      // Only the wallet gives a right, and the amount is in the request.
      expect(await both(world, { denyUnlimitedApprovals: true, maxValuePerTx: String(ONE) })).toEqual([])
    }
  })

  it('counts a later step that did not run, and one of two equal messages', async () => {
    const later = (extra: G.Json) => (list: G.Json[]) => [...pays(HELPER)(list), G.transaction(HELPER, G.message(APP, HELPER, 5n), [], extra)]
    expect(await both({ trace: later({ description: skipped('no_gas'), orig_status: 'active' }) }, listed)).toEqual([CALLDATA])
    expect(await both({ gaps: true, trace: pays(HELPER) }, listed)).toEqual([CALLDATA])
    expect(await both({ gaps: true, trace: later({}) }, listed)).toEqual([])
    const twice = (list: G.Json[]) => [...list, G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, HELPER, 5n), G.message(APP, HELPER, 5n)]), G.transaction(HELPER, G.message(APP, HELPER, 5n))]
    expect(await both({ gaps: true, trace: twice }, listed)).toEqual([CALLDATA])
    expect(await both({ trace: twice }, listed)).toEqual([])
  })

  it('does not get stricter when there is no code to run, or only a wallet to tell', async () => {
    const at = (extra: G.Json, value = 5n, body?: ReturnType<typeof G.opBody>): G.World => ({ trace: (list) => [...pays(HELPER)(list).slice(0, -1), G.transaction(APP, G.message(WALLET, APP, ONE), [G.message(APP, HELPER, value, body)]), G.transaction(HELPER, G.message(APP, HELPER, value, body), [], extra)] })
    for (const origin of ['uninit', 'nonexist', 'frozen', undefined]) {
      for (const reason of ['no_state', 'bad_state', 'suspended']) expect(await both(at({ description: skipped(reason), orig_status: origin }), listed)).toEqual([])
    }
    expect(await both(at({ description: skipped('no_gas'), orig_status: 'uninit' }), listed)).toEqual([])
    const wallet = { description: skipped('no_gas'), orig_status: 'active', interfaces: ['wallet_v4r2'], account_state_before: { balance: '1', code_hash: G.b64Hash(G.code('v4r2')) } }
    expect(await both(at(wallet), listed)).toEqual([])
    // A token tells its new owner with 1 nanogram, which starts nothing. With more it would, and then the code has to run.
    const contract = { description: skipped('no_gas'), orig_status: 'active' }
    const note = G.opBody(OP.jettonNotification, (b) => b.coins(5n).address(WALLET).bit(0))
    expect(await both(at(contract, 1n, note), listed)).toEqual([])
    expect(await both(at(contract, 39_999n, note), { allowlist: [APP] })).toEqual([])
    expect(await both(at(contract, 40_000n, note), listed)).toEqual([CALLDATA])
    expect(await both(at(contract, 1n), listed)).toEqual([CALLDATA])
    // A payment to an address without code is an ordinary one, and so is one to a wallet that gets too little to run.
    G.install({ trace: ([first, friend]) => [first!, { ...friend, description: skipped('no_state'), orig_status: 'uninit' }], accounts: { [FRIEND]: { status: 'uninit', code: null, data: null } } })
    expect(await check(listed, G.connect([G.msg(G.uq(FRIEND))]))).toEqual([])
    G.install({ trace: ([first, friend]) => [first!, { ...friend, ...wallet }] })
    expect(await check({ ...listed, allowlist: [FRIEND] }, G.connect([G.msg(G.uq(FRIEND), 1n)]))).toEqual([])
  })
})

// ---- EVM

const WALLET = '0x5555555555555555555555555555555555550001'
const EVIL = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const APP = '0xcccccccccccccccccccccccccccccccccccc0003'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const FRIEND = '0xffffffffffffffffffffffffffffffffffff0005'
const hex = (value: bigint | string | number) => BigInt(value).toString(16).padStart(64, '0')
const utf8 = (text: string) => Buffer.from(text).toString('hex')
/** ABI `bytes` and `string`: the length, and the content in whole words. */
const bytes = (content: string) => hex(content.length / 2) + content.padEnd(Math.ceil(content.length / 64) * 64, '0')
/** A call whose arguments are all texts, with one number at the end. */
const texts = (selector: string, items: string[]) => {
  const parts = items.map((item) => bytes(utf8(item)))
  const at = parts.map((_, i) => 32 * (items.length + 1) + parts.slice(0, i).join('').length / 2)
  return `${selector}${at.map(hex).join('')}${hex(5)}${parts.join('')}`
}

function installEvm(isDown = false): void {
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const sent = init?.body ? JSON.parse(String(init.body)) : null
    if (!sent?.jsonrpc && !Array.isArray(sent)) return new Response('no', { status: 503 })
    const one = ({ id, method }: { id: number; method: string }) => {
      if (method === 'eth_simulateV1' && !isDown) return { jsonrpc: '2.0', id, result: [{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }] }
      const result = { eth_chainId: '0x2105', eth_getCode: '0x6001', eth_call: '0x', eth_estimateGas: '0x5208' }[method]
      return result === undefined ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } } : { jsonrpc: '2.0', id, result }
    }
    return Response.json(Array.isArray(sent) ? sent.map(one) : one(sent))
  }) as typeof fetch
}

describe.each(WAYS)('EVM: %s', (_name, ask) => {
  const check = (policy: Policy, data: string, isDown = false) => {
    installEvm(isDown)
    const kv = new C.Kv()
    kv.store.set(...stored(8453, WALLET, policy))
    return judged(ask, C.envWith(kv), { chainId: 8453, from: WALLET, to: APP, data: `0x${data}`, value: '0' })
  }
  const listed = { blocklist: [EVIL] }
  const nft = (content: string) => `b88d4fde${hex(WALLET)}${hex(TOKEN)}${hex(7)}${hex(128)}${bytes(content)}`

  it.each([
    // sendToken(string destinationChain, string destinationAddress, string symbol, uint256 amount) of the Axelar gateway. It has the number last.
    ['the receiver of the Axelar gateway', (to: string) => texts('26ef699d', ['Avalanche', to, 'axlUSDC'])],
    ['the bytes of an NFT transfer', (to: string) => nft(utf8(to))],
    ['JSON in those bytes', (to: string) => nft(utf8(`{"to":"${to}","n":1}`))],
    ['a text in a call inside a call', (to: string) => `ac9650d8${hex(32)}${hex(1)}${hex(32)}${bytes(texts('26ef699d', ['x', to]))}`],
  ])('finds a listed address that is written as text in %s', async (_what, build) => {
    for (const write of [(to: string) => to, (to: string) => `0x${to.slice(2).toUpperCase()}`, (to: string) => to.slice(2), (to: string) => to.replace(/a/, 'A')]) {
      expect(await check(listed, build(write(EVIL)))).toEqual([LISTED])
      expect(await check(listed, build(write(FRIEND)))).toEqual([])
    }
    expect(await check(listed, build(EVIL), true)).toEqual([LISTED, CALLDATA])
    // A part of an address is not the address.
    expect(await check(listed, build(EVIL.slice(0, -1)))).toEqual([])
  })

  it.each([
    ['upgrade', (proxy: string, code: string) => `99a88ec4${hex(proxy)}${hex(code)}`],
    ['upgradeAndCall', (proxy: string, code: string) => `9623609d${hex(proxy)}${hex(code)}${hex(96)}${hex(0)}`],
    ['changeProxyAdmin', (proxy: string, code: string) => `7eff275e${hex(proxy)}${hex(code)}`],
  ])('compares the proxy of %s', async (_what, build) => {
    for (const isDown of [false, true]) {
      expect(await check(listed, build(EVIL, TOKEN), isDown)).toEqual([LISTED])
      expect(await check(listed, build(TOKEN, EVIL), isDown)).toEqual([LISTED])
      expect(await check({ ...listed, denyUnlimitedApprovals: true }, build(TOKEN, FRIEND), isDown)).toEqual([])
      expect(await check(listed, build(EVIL, WALLET), isDown)).toEqual([LISTED])
    }
    expect(await check({ allowlist: [APP, FRIEND] }, build(TOKEN, FRIEND))).toEqual([OUTSIDE, CALLDATA])
    expect(await check({ allowlist: [APP, FRIEND, TOKEN] }, build(TOKEN, FRIEND))).toEqual([CALLDATA])
  })
})

it('EVM: the proxy changes nothing in a check without a policy', async () => {
  const run = async (proxy: string) => {
    installEvm()
    const out = await viaApi(C.envWith(new C.Kv()), { chainId: 8453, from: WALLET, to: APP, data: `0x99a88ec4${hex(proxy)}${hex(FRIEND)}`, value: '0' })
    return { verdict: out.verdict, score: out.score, codes: out.reasons.map((item) => item.code) }
  }
  expect(await run(TOKEN)).toEqual(await run(APP))
})

// ---- Tron

describe.each(WAYS)('Tron: %s', (_name, ask) => {
  const check = (policy: Policy, data: string) => {
    T.install({ logs: [] })
    const kv = new T.Kv()
    kv.store.set(...stored('tron', T.WALLET, policy))
    return judged(ask, T.env(kv), T.body(T.trigger(T.APP, data)))
  }
  const listed = { blocklist: [T.STRANGER] }

  it('finds a listed address that is written as text', async () => {
    const evm = (address: string) => T.word(address).slice(-40)
    for (const write of [(to: string) => to, (to: string) => `memo:${to};`, (to: string) => `41${evm(to)}`, (to: string) => `0x${evm(to).toUpperCase()}`]) {
      expect(await check(listed, texts('26ef699d', ['x', write(T.STRANGER)]))).toEqual([LISTED])
      expect(await check(listed, texts('26ef699d', ['x', write(T.FRIEND)]))).toEqual([])
    }
    // Letters of another size are another address in base58.
    expect(await check(listed, texts('26ef699d', ['x', T.STRANGER.toLowerCase()]))).toEqual([])
  })

  it('compares the proxy of an upgrade', async () => {
    const upgrade = (proxy: string, code: string) => T.calldata('99a88ec4', proxy, code)
    expect(await check(listed, upgrade(T.STRANGER, T.TOKEN))).toEqual([LISTED])
    expect(await check(listed, upgrade(T.TOKEN, T.STRANGER))).toEqual([LISTED])
    expect(await check(listed, upgrade(T.TOKEN, T.FRIEND))).toEqual([])
    expect(await check({ allowlist: [T.APP, T.FRIEND] }, upgrade(T.TOKEN, T.FRIEND))).toEqual([OUTSIDE])
    expect(await check({ allowlist: [T.APP, T.FRIEND, T.TOKEN] }, upgrade(T.TOKEN, T.FRIEND))).toEqual([])
  })
})

// ---- Solana

describe.each(WAYS)('Solana: %s', (_name, ask) => {
  const { address: OWN } = C.V.solana
  const key = (n: number) => base58Encode(new Uint8Array(32).fill(n))
  const [BAD, PAL, SHOP] = [key(23), key(24), key(25)]

  it('finds a listed address that is written as text in the data of an unknown program', async () => {
    const run = (data: number[]) => {
      const keys = [OWN, SYSTEM_PROGRAM, SHOP]
      const transaction = C.b64(Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 1, ...writeCompactU16(keys.length), ...keys.flatMap((item) => [...base58Decode(item)!]), ...new Array<number>(32).fill(9), 1, 2, 1, 0, data.length, ...data]))
      C.install()
      C.setNodes({ solanaSim: { preBalances: [10 ** 10, 1, 1], postBalances: [10 ** 10, 1, 1], preTokenBalances: [], postTokenBalances: [] } })
      const kv = new C.Kv()
      kv.store.set(...stored('solana', OWN, { blocklist: [BAD] }))
      return judged(ask, C.envWith(kv), { chain: 'solana', signer: OWN, transaction })
    }
    expect(await run([1, 2, ...Buffer.from(`to ${BAD}!`)])).toEqual([LISTED])
    expect(await run([1, 2, ...Buffer.from(`to ${PAL}!`)])).toEqual([])
  })
})

// ---- Stellar

describe.each(WAYS)('Stellar: %s', (_name, ask) => {
  const check = (operation: number[], address: string) => {
    const kv = new S.Kv()
    kv.store.set(...stored('stellar', S.WALLET, { blocklist: [address] }))
    return judged(ask, S.env(kv), S.body(S.b64(S.envelope(S.tx([operation], { resources: S.sorobanData() })))))
  }
  const ascii = (text: string) => [...Buffer.from(text)]

  it.each([
    ['a longer text', (to: string) => S.val.string(`swap to ${to}, now`)],
    ['a text with an id in the address', (to: string) => S.val.string(`to:${S.muxed(to, 7n)}`)],
    ['bytes', (to: string) => S.val.bytes(ascii(to))],
    ['JSON in bytes in a list', (to: string) => S.val.vec([S.val.bytes(ascii(`{"to":"${to}"}`))])],
    ['a text that holds the key itself', (to: string) => [...S.val.string('').slice(0, 4), ...S.opaque([1, ...S.raw(to)])]],
  ])('finds a listed address in %s', async (_what, value) => {
    S.install({ simulation: { events: [] } })
    for (const operation of [S.op.host(S.invoke(S.APP, 'run', [value(S.STRANGER)])), S.op.host(S.createContractV2(S.fromAddress(S.WALLET), S.wasm(), [value(S.STRANGER)]))]) {
      expect(await check(operation, S.STRANGER)).toEqual([LISTED])
      expect(await check(operation, S.SPONSOR)).toEqual([])
    }
  })
})

// ---- NEAR

const LONG = `${'x'.repeat(43)}.near`
const borsh = (...items: string[]) => items.flatMap(N.str)

describe.each(WAYS)('NEAR: %s', (_name, ask) => {
  const check = (listed: string, args: unknown) => {
    N.install({})
    const kv = new N.Kv()
    kv.store.set(...stored('near', N.WALLET, { blocklist: [listed] }))
    return judged(ask, N.env(kv), N.body({ signerId: N.WALLET, receiverId: N.APP, actions: [{ type: 'FunctionCall', params: { methodName: 'do_it', args, gas: '30000000000000', deposit: '1' } }] }, { signerId: N.WALLET }))
  }

  it('finds a listed account in Borsh, whatever comes after it', async () => {
    // The length of the next text reads as a character: 48 is 0, 46 is a dot, 97 is a.
    for (const next of ['0'.repeat(48), '-'.repeat(46), 'a'.repeat(97), '']) {
      for (const name of [N.STRANGER, LONG, 'evil']) {
        expect(await check(name, N.b64([1, ...borsh('memo', name, next)])), `${name} ${next.length}`).toEqual([LISTED])
        expect(await check(name, { msg: N.b64([1, ...borsh('memo', name, next)]) })).toEqual([LISTED])
        expect(await check(name, N.b64([1, ...borsh('memo', N.FRIEND, next)]))).toEqual([])
      }
    }
  })
})

describe('NEAR: the length in front of a name', () => {
  const finds = (args: number[], name: string) => namesAccount(textsIn(Uint8Array.from(args)).list, name)
  const text = (value: string) => [...Buffer.from(value)]

  it('counts in any width', () => {
    for (const before of [[17], [0, 17], [17, 0], [0, 0, 0, 17], [17, 0, 0, 0, 0, 0, 0, 0]]) expect(finds([1, ...before, ...text(`${N.STRANGER}x`)], N.STRANGER)).toBe(true)
    expect(finds([1, 18, ...text(`${N.STRANGER}x`)], N.STRANGER)).toBe(false)
  })

  it('does not take a longer name, a word in a text, or JSON for it', () => {
    expect(finds(borsh(`${N.STRANGER}.example`, '0'.repeat(48)), N.STRANGER)).toBe(false)
    expect(finds(borsh(`x.${N.STRANGER}`), N.STRANGER)).toBe(false)
    expect(finds(borsh('an evil plan'), 'evil')).toBe(false)
    // 48 is the length of the name and the character in front of it.
    expect(finds(text(JSON.stringify({ to: `0${LONG}` })), LONG)).toBe(false)
  })
})

// ---- The search itself

describe('searchIn', () => {
  it('finds a Sui address in any spelling, and no number', () => {
    const address = `0x${'5a'.repeat(32)}`
    for (const part of [address, `00${address.slice(2)}`, utf8(address), utf8(address.toUpperCase()), utf8(`x${address.slice(2)}`)]) expect(searchIn([part])(address)).toBe(true)
    expect(searchIn([`0${address.slice(2)}0`])(address)).toBe(false)
    const small = `0x${'5'.padStart(64, '0')}`
    for (const part of [small, utf8(small)]) expect(searchIn([part])(small)).toBe(false)
    // As the chain writes it, it is no number.
    expect(searchIn([utf8('to T9yD, 5')])(small, 'T9yD')).toBe(true)
    expect(searchIn([])(address)).toBe(false)
    expect(searchIn([''])(address)).toBe(false)
  })

  it('takes little time for a full list and the largest request', () => {
    const start = Date.now()
    for (const content of ['aa', '61', '30']) {
      const find = searchIn([content.repeat(32_000)])
      for (let i = 0; i < 100; i++) expect(find(`0x${'a'.repeat(38)}${(i + 11).toString(16).padStart(2, '0')}`, `${'a'.repeat(50)}${i}`)).toBe(false)
    }
    expect(Date.now() - start).toBeLessThan(2000)
  })
})
