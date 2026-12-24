import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { decodeCalldata, isDecodedCall, isKnownCalldata } from '../src/calldata'
import { cachedCheck, parseTx, requestHash } from '../src/check'
import { bulkGoPlus, clearGoPlusRateLimitForTests, fetchGoPlus, GOPLUS_RATE_LIMIT_KEY } from '../src/goplus'
import { HUB_56 } from '../src/hub'
import { handle } from '../src/index'
import { applyPolicy, policyHash, policyKey, type Policy } from '../src/policy'
import { PERMIT2_ADDRESS } from '../src/spenders'
import type { AppEnv, CheckResponse, Tx } from '../src/types'

/** Regression tests for the security review of 711f263. Everything runs in memory: no network, no live service. */

const USER = '0x5555555555555555555555555555555555550001'
const ATTACKER = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const TARGET = '0xcccccccccccccccccccccccccccccccccccc0003'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'
/** PancakeSwap Smart Router. */
const ROUTER = '0x13f4ea83d0bd40e75c8222255bc855a974568dd4'
const MAX = (1n << 256n) - 1n
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const PERMIT2_APPROVAL = '0xda9fa7c1b00402c17d0161b249b1ab8bbec047c5a52207b9c112deffd817036b'
const PERMIT2_PERMIT = '0xc6a377bfc4eb120024a8ac08eef205be16b817020812c73223e81d1bdb9708ec'
const OWNERSHIP = '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0'
const ADMIN_CHANGED = '0x7e644d79422f17c01e4894b5f4f588d331ebfa28653d42ae832dc59e38c9798f'
const ROLE_GRANTED = '0x2f8788117e7eff1d82e926ec794901d17c78024a50270940304540a733656f0d'
const SET_AUTHORIZATION = '0xd5e969f01efe921d3f766bdebad25f0a05e3f237311f56482bf132d0326309c0'
const APPROVAL_FOR_ALL = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const TRANSFER_SINGLE = '0xc3d58168c5ae7397731d063d5bbf3d657854427343f4c083240f7aacaa2d0f62'
const WITHDRAWAL = '0x7fcf532c15f0a6db0bd6d0e038bea71d30d808c7d98cb3bf7268a95bf5081b65'
const NATIVE_LOG = '0x' + 'e'.repeat(40)
/** A smart account's execute(bytes): the sender runs a batch, and only the events say what happened. */
const BATCH = '0x34fcd5be' + '0'.repeat(64)

const hex = (value: bigint | string): string => BigInt(value).toString(16).padStart(64, '0')
const word = (value: bigint | string): string => '0x' + hex(value)
const call = (selector: string, ...args: (bigint | string)[]): string => '0x' + selector + args.map(hex).join('')

interface Log { address: string; topics: string[]; data: string }
interface World {
  logs?: Log[]
  /** Addresses with no code. */
  eoas?: string[]
  flagged?: string[]
  scam?: string[]
  /** Address lookups GoPlus rejects with 4029. */
  addressLimited?: boolean
  honeypots?: string[]
  decimals?: bigint
  supply?: bigint
  callMode?: boolean
  /** The call reverts, with no events. */
  reverts?: boolean
}

class Kv {
  store = new Map<string, string>()
  ttl = new Map<string, number | undefined>()
  /** Keys whose reads fail. */
  broken = /^$/
  async get(key: string) {
    if (this.broken.test(key)) throw new Error('kv down')
    return this.store.get(key) ?? null
  }
  async put(key: string, value: string, options?: { expirationTtl?: number }) {
    this.store.set(key, value)
    this.ttl.set(key, options?.expirationTtl)
  }
  async delete(key: string) { this.store.delete(key) }
}

const original = globalThis.fetch
let goplusCalls = 0

function install(world: World = {}): void {
  goplusCalls = 0
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
    if (url === 'https://rpc.test') {
      const body = JSON.parse(String(init?.body)) as { method: string; params: [{ data?: string }] & unknown[] }
      if (body.method === 'eth_chainId') return ok('0x38')
      if (body.method === 'eth_getCode') return ok(world.eoas?.includes(String(body.params[0])) ? '0x' : '0x6001')
      if (body.method === 'eth_simulateV1' && !world.callMode) return ok([{ calls: [{ status: world.reverts ? '0x0' : '0x1', returnData: '0x', logs: world.reverts ? [] : world.logs ?? [] }] }])
      if (body.method === 'eth_estimateGas') return ok('0x5208')
      if (body.method === 'eth_call') {
        const data = body.params[0].data ?? ''
        if (data === '0x313ce567') return world.decimals === undefined ? ok('0x') : ok(word(world.decimals))
        if (data === '0x18160ddd') return world.supply === undefined ? ok('0x') : ok(word(world.supply))
        return ok('0x' + '0'.repeat(64 * 6))
      }
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no' } })
    }
    if (url.includes('/address_security/')) {
      goplusCalls += 1
      if (world.addressLimited) return Response.json({ code: 4029, message: 'too many requests' })
      const bad = world.flagged?.some((address) => url.includes(address)) ? '1' : '0'
      return Response.json({ code: 1, result: { phishing_activities: bad, honeypot_related_address: '0' } })
    }
    if (url.includes('/token_security/')) {
      goplusCalls += 1
      const asked = (new URL(url).searchParams.get('contract_addresses') ?? '').split(',')
      return Response.json({ code: 1, result: Object.fromEntries(asked.map((token) => [token, { is_honeypot: world.honeypots?.includes(token) ? '1' : '0', cannot_sell_all: '0' }])) })
    }
    if (url.includes('_approval_security')) return Response.json({ code: 4029, message: 'too many requests' })
    if (url.includes('scamsniffer')) return Response.json(world.scam ?? [])
    if (url.includes('honeypot.is')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    throw new Error(`unexpected fetch ${url}`)
  }
}

function env(kv = new Kv()): AppEnv & { CACHE: Kv } {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, MCP_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'm', RPC_URL_56: 'https://rpc.test' }
}

const tx = (data: string, extra: Partial<Tx> = {}): Tx => ({ chainId: 56, from: USER, to: TARGET, data, value: 0n, ...extra })
const check = async (input: Tx, e = env()): Promise<CheckResponse> => (await cachedCheck(e, input)).result
const codes = (result: { reasons: { code: string }[] }): string[] => result.reasons.map((reason) => reason.code)

beforeEach(() => clearGoPlusRateLimitForTests())
afterEach(() => {
  globalThis.fetch = original
  clearGoPlusRateLimitForTests()
})

describe('calls that move nothing but hand over control', () => {
  it.each([
    ['transferOwnership', call('f2fde38b', ATTACKER), 'ownership_transfer'],
    ['changeAdmin', call('8f283970', ATTACKER), 'ownership_transfer'],
    ['changeProxyAdmin', call('7eff275e', TOKEN, ATTACKER), 'ownership_transfer'],
    ['Morpho setAuthorization', call('eecea000', ATTACKER, 1n), 'operator_authorized'],
    ['ERC-6909 setOperator', call('558a7297', ATTACKER, 1n), 'operator_authorized'],
    ['ERC-777 authorizeOperator', call('959b8c3f', ATTACKER), 'operator_authorized'],
    ['grantRole admin', call('2f2ff15d', 0n, ATTACKER), 'role_granted'],
    ['unlimited credit delegation', call('c04a8a10', ATTACKER, MAX), 'credit_delegation'],
  ])('returns danger for %s to another address', async (_name, data, code) => {
    install()
    const result = await check(tx(data))
    expect(result.verdict).toBe('danger')
    expect(result.reasons.find((reason) => reason.code === code)?.message).toContain(ATTACKER)
  })

  it.each([
    ['another role', call('2f2ff15d', 7n, ATTACKER), 'role_granted', true],
    ['renounceOwnership', '0x715018a6', 'ownership_renounced', true],
    ['vote delegation', call('5c19a95c', ATTACKER), 'vote_delegation', true],
    ['a proxy upgrade', call('3659cfe6', ATTACKER), 'contract_upgrade', false],
    ['an unknown selector', call('deadbeef', ATTACKER), 'unknown_calldata', false],
    ['transferOwnership with no argument', '0xf2fde38b', 'unknown_calldata', false],
  ])('warns for %s', async (_name, data, code, complete) => {
    install()
    const result = await check(tx(data))
    expect(result.verdict).toBe('warn')
    expect(result.complete).toBe(complete)
    expect(codes(result)).toContain(code)
  })

  it('checks the reputation of whoever gets the right', async () => {
    install({ scam: [ATTACKER] })
    expect(codes(await check(tx(call('2f2ff15d', 7n, ATTACKER))))).toContain('scam_blacklist')
  })

  it('does not flag taking control, revoking an operator, or data sent to a plain wallet', async () => {
    install()
    for (const data of [call('f2fde38b', USER), call('eecea000', ATTACKER, 0n)]) expect((await check(tx(data))).verdict).toBe('safe')
    install({ eoas: [TARGET] })
    expect((await check(tx('0xdeadbeef'))).verdict).toBe('safe')
  })

  it('knows CustosHub activate() and logCheck(), and only on CustosHub', async () => {
    install()
    expect((await check(tx('0x0f15f4c0', { to: HUB_56 }))).verdict).toBe('safe')
    expect(isDecodedCall(tx(call('dbfe3d6e', 1n, 0n), { to: HUB_56 }))).toBe(true)
    expect(codes(await check(tx('0x0f15f4c0')))).toContain('unknown_calldata')
  })

  it('never takes an event as the explanation of an unknown call', async () => {
    const arrives = { address: TOKEN, topics: [TRANSFER, word(TARGET), word(USER)], data: word(5n) }
    const unread = { address: TARGET, topics: [word(123n), word(USER), word(ATTACKER)], data: '0x' }
    for (const logs of [[arrives], [arrives, unread], [unread], []]) {
      install({ logs })
      const claim = await check(tx('0x4e71d92d'))
      expect(claim.verdict).toBe('warn')
      expect(claim.complete).toBe(false)
      expect(codes(claim)).toContain('unknown_calldata')
    }
  })

  it('reads WBNB withdraw as unwrapping', async () => {
    install({ logs: [
      { address: WBNB, topics: [WITHDRAWAL, word(USER)], data: word(5n) },
      { address: NATIVE_LOG, topics: [TRANSFER, word(WBNB), word(USER)], data: word(5n) },
    ] })
    expect((await check(tx(call('2e1a7d4d', 5n), { to: WBNB }))).verdict).toBe('safe')
  })

  it('marks an unknown call as incomplete when only eth_call works', async () => {
    install({ callMode: true })
    const result = await check(tx('0xdeadbeef'))
    expect(result.verdict).toBe('warn')
    expect(result.complete).toBe(false)
  })
})

describe('unknown calls that showed nothing', () => {
  it('warns and is incomplete for unknown calldata to the sender itself, with or without code there', async () => {
    for (const eoas of [[USER], []]) {
      install({ eoas })
      for (const data of [BATCH, '0xe9ae5c53', '0x12']) {
        const result = await check(tx(data, { to: USER }))
        expect(result.verdict).toBe('warn')
        expect(result.complete).toBe(false)
        expect(result.reasons.find((reason) => reason.code === 'unknown_calldata')?.message).toContain('EIP-7702')
      }
      // Cancelling a pending transaction sends nothing to yourself.
      const cancel = await check(tx('0x', { to: USER }))
      expect(cancel.verdict).toBe('safe')
      expect(cancel.complete).toBe(true)
    }
    install({ eoas: [USER] })
    const post = await handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ chainId: 56, from: USER, to: '0x' + USER.slice(2).toUpperCase(), data: BATCH, value: '0' }) }), env())
    expect(await post.json()).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('warns and is incomplete for a selector it knows sent to the sender itself, when no code is seen there', async () => {
    const calls = [
      call('f242432a', USER, ATTACKER, 1n, 1n, 160n, 0n), // ERC-1155 safeTransferFrom
      call('f242432a', USER, USER, 1n, 1n, 160n, 0n),
      call('42842e0e', USER, ATTACKER, 1n),
      call('f2fde38b', USER),
    ]
    for (const callMode of [false, true]) {
      for (const data of calls) {
        install({ eoas: [USER, ATTACKER], callMode })
        const result = await check(tx(data, { to: USER }))
        expect(result.verdict, data).toBe('warn')
        expect(result.complete, data).toBe(false)
        expect(result.reasons.find((reason) => reason.code === 'unknown_calldata')?.message, data).toContain('no code there')
      }
    }
    // Nor when the RPC gives no answer at all.
    install({ eoas: [USER, ATTACKER] })
    const mock = globalThis.fetch
    globalThis.fetch = async (input, init) => (String(input) === 'https://rpc.test' ? new Response('down', { status: 503 }) : mock(input, init))
    const down = await check(tx(calls[0] as string, { to: USER }))
    expect(down.verdict).toBe('warn')
    expect(down.complete).toBe(false)
    // Danger stays danger.
    install({ eoas: [USER, ATTACKER] })
    expect((await check(tx(call('a22cb465', ATTACKER, 1n), { to: USER }))).verdict).toBe('danger')
  })

  it('leaves a decoded self-call to an address with code alone, and the same call to a token', async () => {
    install({ eoas: [ATTACKER] })
    for (const to of [USER, TOKEN]) {
      const result = await check(tx(call('f242432a', USER, ATTACKER, 1n, 1n, 160n, 0n), { to }))
      expect(codes(result)).not.toContain('unknown_calldata')
      expect(result.complete).toBe(true)
    }
  })

  it('is incomplete when an unknown call reverts, also at a router, but not when a known call does', async () => {
    install({ reverts: true })
    for (const input of [tx('0xdeadbeef'), tx(call('3593564c', 1n), { to: ROUTER })]) {
      const result = await check(input)
      expect(result.verdict).toBe('warn')
      expect(result.complete).toBe(false)
      expect(codes(result)).toEqual(expect.arrayContaining(['reverted', 'unknown_calldata']))
    }
    const known = await check(tx(call('f2fde38b', USER)))
    expect(known.verdict).toBe('warn')
    expect(known.complete).toBe(true)
  })
})

describe('events inside a batch', () => {
  it.each([
    ['OwnershipTransferred', { address: TARGET, topics: [OWNERSHIP, word(USER), word(ATTACKER)], data: '0x' }, 'ownership_transfer'],
    ['AdminChanged', { address: TARGET, topics: [ADMIN_CHANGED], data: '0x' + hex(USER) + hex(ATTACKER) }, 'ownership_transfer'],
    ['RoleGranted', { address: TARGET, topics: [ROLE_GRANTED, word(0n), word(ATTACKER), word(USER)], data: '0x' }, 'role_granted'],
    ['SetAuthorization', { address: TARGET, topics: [SET_AUTHORIZATION, word(USER), word(USER), word(ATTACKER)], data: word(1n) }, 'operator_authorized'],
    ['Permit2 Approval', { address: PERMIT2_ADDRESS, topics: [PERMIT2_APPROVAL, word(USER), word(TOKEN), word(ATTACKER)], data: '0x' + hex((1n << 160n) - 1n) + hex(1n) }, 'unlimited_approval'],
    ['Permit2 Permit', { address: PERMIT2_ADDRESS, topics: [PERMIT2_PERMIT, word(USER), word(TOKEN), word(ATTACKER)], data: '0x' + hex((1n << 160n) - 1n) + hex(1n) + hex(0n) }, 'unlimited_approval'],
  ])('returns danger for %s to an attacker', async (_name, log, code) => {
    install({ logs: [log] })
    const result = await check(tx(BATCH, { to: USER }))
    expect(result.verdict).toBe('danger')
    expect(codes(result)).toContain(code)
  })

  it('records a Permit2 approval with its token and spender', async () => {
    install({ logs: [{ address: PERMIT2_ADDRESS, topics: [PERMIT2_APPROVAL, word(USER), word(TOKEN), word(ATTACKER)], data: '0x' + hex(5n) + hex(1n) }] })
    const result = await check(tx(BATCH, { to: USER }))
    expect(result.verdict).toBe('warn')
    expect(result.simulation.approvals).toContainEqual({ token: TOKEN, owner: USER, spender: ATTACKER, amount: '5', operator: false, unlimited: false })
  })

  it('sees an ERC-721 approval: danger for a plain wallet, a warning for a contract, nothing for a clear', async () => {
    const nft = (spender: string) => ({ address: TOKEN, topics: [APPROVAL, word(USER), word(spender), word(42n)], data: '0x' })
    install({ logs: [nft(ATTACKER)], eoas: [ATTACKER] })
    const wallet = await check(tx(BATCH, { to: USER }))
    expect(wallet.verdict).toBe('danger')
    expect(codes(wallet)).toEqual(expect.arrayContaining(['approval', 'approval_to_eoa']))
    install({ logs: [nft(ATTACKER)] })
    const contract = await check(tx(BATCH, { to: USER }))
    expect(contract.verdict).toBe('warn')
    expect(contract.simulation.approvals[0]).toMatchObject({ token: TOKEN, spender: ATTACKER })
    install({ logs: [nft('0x' + '0'.repeat(40))] })
    expect((await check(tx(BATCH, { to: USER }))).simulation.approvals).toEqual([])
  })

  describe('a junk event does not explain an unknown batch', () => {
    /** An event Custos has no reading of. It names only the attacker, as a "manager changed" event would. */
    const managerChanged = { address: TARGET, topics: [word(123n), word(ATTACKER)], data: '0x' }
    const JUNK = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee0005'
    it.each([
      ['no other event', []],
      ['a zero-value Transfer to the user', [{ address: JUNK, topics: [TRANSFER, word(ATTACKER), word(USER)], data: word(0n) }]],
      ['a Transfer of a worthless token to the user', [{ address: JUNK, topics: [TRANSFER, word(ATTACKER), word(USER)], data: word(10n ** 30n) }]],
      ['a zero Approval by the user', [{ address: JUNK, topics: [APPROVAL, word(USER), word(ATTACKER)], data: word(0n) }]],
      ['a cleared operator approval', [{ address: JUNK, topics: [APPROVAL_FOR_ALL, word(USER), word(ATTACKER)], data: word(0n) }]],
      ['a junk NFT', [{ address: JUNK, topics: [TRANSFER, word(ATTACKER), word(USER), word(1n)], data: '0x' }]],
      ['a junk ERC-1155', [{ address: JUNK, topics: [TRANSFER_SINGLE, word(ATTACKER), word(ATTACKER), word(USER)], data: '0x' + hex(1n) + hex(0n) }]],
      ['a fake OwnershipTransferred to the user', [{ address: JUNK, topics: [OWNERSHIP, word(ATTACKER), word(USER)], data: '0x' }]],
      ['a fake AdminChanged to the user', [{ address: JUNK, topics: [ADMIN_CHANGED], data: '0x' + hex(ATTACKER) + hex(USER) }]],
      ['a zero Permit2 Approval', [{ address: JUNK, topics: [PERMIT2_APPROVAL, word(USER), word(TOKEN), word(ATTACKER)], data: '0x' + hex(0n) + hex(1n) }]],
      ['one wei of the native coin', [{ address: NATIVE_LOG, topics: [TRANSFER, word(ATTACKER), word(USER)], data: word(1n) }]],
    ])('%s', async (_name, decoys) => {
      for (const input of [tx(BATCH, { to: USER }), tx(BATCH)]) {
        install({ logs: [managerChanged, ...decoys] })
        const result = await check(input)
        expect(result.verdict).toBe('warn')
        expect(result.complete).toBe(false)
        expect(codes(result)).toContain('unknown_calldata')
      }
    })
  })

  it('stays incomplete when an unknown call also sends value, or already has another warning', async () => {
    const sent = { address: NATIVE_LOG, topics: [TRANSFER, word(USER), word(TARGET)], data: word(1n) }
    for (const logs of [[sent], [{ address: TOKEN, topics: [APPROVAL, word(USER), word(TARGET)], data: word(5n) }]]) {
      install({ logs })
      const result = await check(tx(BATCH, { value: 1n }))
      expect(result.verdict).toBe('warn')
      expect(result.complete).toBe(false)
      expect(codes(result)).toContain('unknown_calldata')
    }
    // Danger stays danger, and says that not everything was read.
    install({ logs: [sent, { address: TARGET, topics: [OWNERSHIP, word(USER), word(ATTACKER)], data: '0x' }] })
    const danger = await check(tx(BATCH, { value: 1n }))
    expect(danger.verdict).toBe('danger')
    expect(danger.complete).toBe(false)
  })

  it('keeps a swap through a router Custos knows at a complete warning, but not a call to Permit2', async () => {
    const logs = [
      { address: NATIVE_LOG, topics: [TRANSFER, word(USER), word(ROUTER)], data: word(5n) },
      { address: TOKEN, topics: [TRANSFER, word(ROUTER), word(USER)], data: word(5n) },
    ]
    install({ logs })
    const swap = await check(tx(call('3593564c', 1n), { to: ROUTER, value: 5n }))
    expect(swap.verdict).toBe('warn')
    expect(swap.complete).toBe(true)
    // With nothing to show for it, the same call is not explained.
    install()
    expect((await check(tx(call('3593564c', 1n), { to: ROUTER }))).complete).toBe(false)
    install({ logs: [{ address: TOKEN, topics: [TRANSFER, word(USER), word(TARGET)], data: word(5n) }] })
    expect((await check(tx('0xdeadbeef', { to: PERMIT2_ADDRESS }))).complete).toBe(false)
  })

  it('ignores the same events about somebody else', async () => {
    install({ logs: [
      { address: TARGET, topics: [OWNERSHIP, word(TOKEN), word(ATTACKER)], data: '0x' },
      { address: PERMIT2_ADDRESS, topics: [PERMIT2_APPROVAL, word(TARGET), word(TOKEN), word(ATTACKER)], data: '0x' + hex(MAX) + hex(1n) },
    ] })
    const result = await check(tx('0x'))
    expect(codes(result)).not.toContain('ownership_transfer')
    expect(codes(result)).not.toContain('unlimited_approval')
    expect(result.verdict).not.toBe('danger')
  })
})

describe('EIP-7702 authorizationList', () => {
  const body = { chainId: 56, from: USER, to: USER, data: '0x', value: '0' }
  const post = (payload: unknown) => handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) }), env())

  it('is never safe or complete for a delegation, and danger when the chain is not named', async () => {
    install()
    const response = await post({ ...body, authorizationList: [{ address: ATTACKER, chainId: 56, nonce: 1, r: '0x1', s: '0x2', yParity: 0 }] })
    const result = await response.json() as CheckResponse
    expect(response.status).toBe(200)
    // A contract on one named chain is a warning. drainer.test.ts has the cases that are danger.
    expect(result.verdict).toBe('warn')
    expect((await (await post({ ...body, authorizationList: [{ address: ATTACKER }] })).json() as CheckResponse).verdict).toBe('danger')
    expect(result.complete).toBe(false)
    expect(result.reasons.find((reason) => reason.code === 'eip7702_delegation')?.message).toContain(ATTACKER)
  })

  it('does not flag an empty list or a removed delegation', async () => {
    install()
    for (const authorizationList of [[], [{ address: '0x' + '0'.repeat(40) }]]) {
      expect(codes(await (await post({ ...body, authorizationList })).json() as CheckResponse)).not.toContain('eip7702_delegation')
    }
  })

  it('rejects a list it cannot read, without repeating the field name', async () => {
    install()
    for (const authorizationList of ['x', [1], [{}], [{ address: ATTACKER, privateKey: 'x' }], new Array(17).fill({ address: ATTACKER })]) {
      const response = await post({ ...body, authorizationList })
      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain('privateKey')
    }
  })

  it('rejects an entry whose address and contractAddress differ', async () => {
    install()
    const zero = '0x' + '0'.repeat(40)
    for (const entry of [
      { address: zero, contractAddress: ATTACKER },
      { address: ATTACKER, contractAddress: zero },
      { address: TARGET, contractAddress: ATTACKER },
      { address: ATTACKER, contractAddress: 'x' },
      { address: 5, contractAddress: ATTACKER },
      { address: '', contractAddress: ATTACKER },
      { address: null, contractAddress: null },
    ]) {
      const response = await post({ ...body, authorizationList: [entry] })
      expect(response.status).toBe(400)
    }
  })

  it('reads either spelling of the address, or both when they agree', async () => {
    install()
    const upper = '0x' + ATTACKER.slice(2).toUpperCase()
    for (const entry of [{ contractAddress: ATTACKER }, { address: null, contractAddress: ATTACKER }, { address: ATTACKER, contractAddress: null }, { address: upper, contractAddress: ATTACKER }]) {
      const result = await (await post({ ...body, authorizationList: [entry] })).json() as CheckResponse
      expect(result.verdict).toBe('danger')
      expect(result.reasons.find((reason) => reason.code === 'eip7702_delegation')?.message).toContain(ATTACKER)
    }
  })

  it('has its own cache key, and leaves the hash of other requests alone', async () => {
    const plain = parseTx(body)
    const delegated = parseTx({ ...body, authorizationList: [{ address: ATTACKER }] })
    expect(await requestHash(delegated)).not.toBe(await requestHash(plain))
    expect(await requestHash(parseTx({ ...body, authorizationList: [] }))).toBe(await requestHash(plain))
  })
})

describe('approvals close to the maximum', () => {
  it('treats every type(uintN).max, and anything from 2^120, as unlimited', () => {
    for (const amount of [(1n << 96n) - 1n, (1n << 128n) - 1n, (1n << 160n) - 1n, MAX, 1n << 120n, (1n << 128n) - 2n]) {
      expect(codes(decodeCalldata(tx(call('095ea7b3', ATTACKER, amount))))).toContain('unlimited_approval')
      expect(decodeCalldata(tx(call('87517c45', TOKEN, ATTACKER, amount, 1n), { to: PERMIT2_ADDRESS })).approvals[0]?.unlimited).toBe(true)
    }
    expect(codes(decodeCalldata(tx(call('095ea7b3', ATTACKER, 10n ** 24n))))).toEqual(['approval'])
  })

  it('blocks an approval of at least the whole supply, and the owner policy sees it', async () => {
    install({ decimals: 18n, supply: 10n ** 27n })
    const e = env()
    const input = tx(call('095ea7b3', ATTACKER, 10n ** 27n), { to: TOKEN })
    const result = await check(input, e)
    expect(result.verdict).toBe('danger')
    expect(codes(result)).toContain('unlimited_approval')
    expect(result.simulation.approvals[0]?.unlimited).toBe(true)
    await setPolicy(e, { denyUnlimitedApprovals: true })
    expect(codes(await applyPolicy(e, input, result, await requestHash(input)))).toContain('POLICY_UNLIMITED_APPROVAL')
  })

  it('keeps a smaller approval, or an NFT with no decimals, at a warning', async () => {
    install({ decimals: 18n, supply: 10n ** 27n })
    expect((await check(tx(call('095ea7b3', ATTACKER, 10n ** 20n), { to: TOKEN }))).verdict).toBe('warn')
    install({ supply: 10_000n })
    expect((await check(tx(call('095ea7b3', ATTACKER, 9_999_999n), { to: TOKEN }))).verdict).toBe('warn')
  })

  it('reads any non-zero DAI permit flag as allowed', () => {
    const permit = (allowed: bigint) => decodeCalldata(tx(call('8fcbaf0c', USER, ATTACKER, 0n, 1n, allowed, 27n, 1n, 1n)))
    expect(codes(permit(2n))).toContain('unlimited_approval')
    expect(codes(permit(1n))).toContain('unlimited_approval')
    expect(codes(permit(0n))).toEqual(['permit'])
  })
})

async function setPolicy(e: AppEnv, extra: Partial<Policy>): Promise<void> {
  const policy: Policy = { maxValuePerTx: null, dailyCap: null, allowlist: [], blocklist: [], denyUnlimitedApprovals: false, ...extra }
  await e.CACHE.put(policyKey(56, USER), JSON.stringify({ policy, hash: policyHash(policy), nonce: 1, updatedAt: '' }))
}

describe('large Permit2 batches', () => {
  /** permit(owner, PermitBatch, signature) with `rows` one-unit allowances to ATTACKER. */
  const batch = (rows: number): string => call('2a2d80d1', USER, 0x60n, 0n,
    0x60n, ATTACKER, 1n, BigInt(rows), ...Array.from({ length: rows }, () => [BigInt(TOKEN), 1n, 1n, 1n]).flat())
  const input = (data: string) => tx(data, { to: PERMIT2_ADDRESS })

  it('is danger past 16 rows or when malformed, and still a warning at 16', async () => {
    install()
    expect((await check(input(batch(16)))).verdict).toBe('warn')
    for (const data of [batch(17), batch(16).slice(0, -64 * 4), '0x2a2d80d1']) {
      const result = await check(input(data))
      expect(result.verdict).toBe('danger')
      expect(codes(result)).toContain('permit_batch_unreadable')
      expect(isKnownCalldata(data)).toBe(false)
    }
  })

  it.each([
    ['blocklist', { blocklist: [ATTACKER] }, ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA']],
    ['allowlist', { allowlist: [PERMIT2_ADDRESS] }, ['POLICY_NOT_ALLOWLISTED', 'POLICY_UNVERIFIED_CALLDATA']],
    ['unlimited rule', { denyUnlimitedApprovals: true }, ['POLICY_UNLIMITED_APPROVAL']],
  ] as const)('does not slip past the owner %s', async (_name, policy, expected) => {
    install()
    const e = env()
    await setPolicy(e, policy as Partial<Policy>)
    const result = await check(input(batch(17)), e)
    expect(codes(await applyPolicy(e, input(batch(17)), result, 'x'))).toEqual(expect.arrayContaining([...expected]))
  })
})

describe('missing reputation data', () => {
  const transfer = tx(call('a9059cbb', ATTACKER, 1n), { to: TOKEN })

  it('is incomplete when GoPlus gives no answer for a transfer recipient', async () => {
    install({ eoas: [ATTACKER], flagged: [ATTACKER] })
    expect((await check(transfer)).verdict).toBe('danger')
    install({ eoas: [ATTACKER], flagged: [ATTACKER], addressLimited: true })
    const limited = await check(transfer)
    expect(limited.verdict).toBe('warn')
    expect(limited.complete).toBe(false)
  })

  it('keeps a rate limit on GET /approvals away from checks, but not the other way round', async () => {
    install({ eoas: [ATTACKER], flagged: [ATTACKER] })
    const e = env()
    await handle(new Request(`https://custos.test/approvals/56/${USER}?fresh=1`), e)
    expect(e.CACHE.store.has(`${GOPLUS_RATE_LIMIT_KEY}:bulk`)).toBe(true)
    expect(e.CACHE.store.has(GOPLUS_RATE_LIMIT_KEY)).toBe(false)
    await expect(fetchGoPlus(bulkGoPlus(e), 'https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=x')).rejects.toThrow('rate limited')
    const result = await check(transfer, e)
    expect(result.verdict).toBe('danger')
    expect(codes(result)).toContain('address_malicious')

    clearGoPlusRateLimitForTests()
    install({ addressLimited: true })
    const other = env()
    await check(transfer, other)
    const before = goplusCalls
    await expect(fetchGoPlus(bulkGoPlus(other), 'https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=x')).rejects.toThrow('rate limited')
    expect(goplusCalls).toBe(before)
  })

  it('keeps a rate limit on POST /check away from hosted MCP checks, and the other way round', async () => {
    const url = 'https://api.gopluslabs.io/api/v1/token_security/56?contract_addresses=x'
    const post = (e: AppEnv) => handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...transfer, value: '0' }) }), e)
    const mcp = (e: AppEnv) => handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: { ...transfer, value: '0' } } }),
    }), e)
    for (const [flooded, other, key, open] of [[post, mcp, GOPLUS_RATE_LIMIT_KEY, `${GOPLUS_RATE_LIMIT_KEY}:mcp`], [mcp, post, `${GOPLUS_RATE_LIMIT_KEY}:mcp`, GOPLUS_RATE_LIMIT_KEY]] as const) {
      clearGoPlusRateLimitForTests()
      const e = env()
      install({ eoas: [ATTACKER], flagged: [ATTACKER], addressLimited: true })
      expect(await (await flooded(e)).text()).toMatch(/complete[\\"]*:false/)
      expect(e.CACHE.store.has(key)).toBe(true)
      expect(e.CACHE.store.has(open)).toBe(false)
      // Lookups that are not a check stop whichever route was limited.
      await expect(fetchGoPlus(bulkGoPlus(e), url)).rejects.toThrow('rate limited')
      install({ eoas: [ATTACKER], flagged: [ATTACKER] })
      const result = await (await other(e)).text()
      expect(result).toContain('address_malicious')
      expect(result).toMatch(/verdict[\\"]*:[\\"]*danger/)
    }
  })

  it('writes every ScamSniffer shard, longer than the ready marker', async () => {
    install({ scam: [ATTACKER] })
    const e = env()
    await check(transfer, e)
    const shards = [...e.CACHE.store.keys()].filter((key) => /^scam:[0-9a-f]{2}$/.test(key))
    expect(shards).toHaveLength(256)
    expect(e.CACHE.store.get('scam:00')).toBe('[]')
    expect(e.CACHE.ttl.get('scam:aa')).toBeGreaterThan(e.CACHE.ttl.get('scam:ready:2') ?? Infinity)
  })

  it.each(['missing', 'corrupt', 'unreadable'] as const)('treats a %s ScamSniffer shard as a failed source, not as "not listed"', async (how) => {
    install({ scam: [ATTACKER] })
    const e = env()
    await check(tx('0x'), e)
    if (how === 'missing') e.CACHE.store.delete('scam:aa')
    else if (how === 'corrupt') e.CACHE.store.set('scam:aa', '{')
    else e.CACHE.broken = /^scam:aa$/
    const result = await check(tx(call('f2fde38b', USER), { to: ATTACKER }), e)
    expect(result.providers.scamSniffer).toBe('failed')
    expect(result.complete).toBe(false)
    expect(result.verdict).toBe('warn')
  })

  it('checks a token that arrives through a route it does not decode', async () => {
    const logs = [
      { address: NATIVE_LOG, topics: [TRANSFER, word(USER), word(TARGET)], data: word(5n) },
      { address: TOKEN, topics: [TRANSFER, word(TARGET), word(USER)], data: word(5n) },
    ]
    install({ logs, honeypots: [TOKEN] })
    const result = await check(tx(call('3593564c', 1n), { value: 5n }))
    expect(result.verdict).toBe('danger')
    expect(codes(result)).toContain('honeypot')
  })
})

describe('hosted MCP output', () => {
  const rpc = async (method: string, params: unknown, e: AppEnv) => {
    const response = await handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }), e)
    return (await response.json() as { result: Record<string, never> }).result
  }

  it('declares every field custos_check returns for a wallet with a policy', async () => {
    install()
    const e = env()
    await setPolicy(e, { dailyCap: '5' })
    const { tools } = await rpc('tools/list', {}, e) as unknown as { tools: { name: string; inputSchema: { properties: object }; outputSchema: { properties: Record<string, { properties?: object }>; additionalProperties: boolean } }[] }
    const tool = tools.find((item) => item.name === 'custos_check')
    const { structuredContent } = await rpc('tools/call', { name: 'custos_check', arguments: { chainId: 56, from: USER, to: TARGET, data: '0x', value: '0' } }, e) as unknown as { structuredContent: Record<string, object> }
    expect(structuredContent.policy).toMatchObject({ applied: true })
    expect(tool?.outputSchema.additionalProperties).toBe(false)
    for (const key of Object.keys(structuredContent)) expect(Object.keys(tool?.outputSchema.properties ?? {})).toContain(key)
    for (const key of Object.keys(structuredContent.policy ?? {})) expect(Object.keys(tool?.outputSchema.properties.policy?.properties ?? {})).toContain(key)
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain('authorizationList')
  })
})
