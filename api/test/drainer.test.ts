import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { parseTx, requestHash } from '../src/check'
import { handle } from '../src/index'
import { evmAddress, findLookalikes, KNOWN_CAP, parseKnownAddresses } from '../src/lookalike'
import { REGISTRIES } from '../src/registry'
import type { AppEnv, CheckResponse } from '../src/types'

/** EIP-7702 delegations and address poisoning in POST /check and hosted MCP. Everything runs in memory: no network. */

const USER = '0x5555555555555555555555555555555555550001'
const DELEGATE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa0002'
const OTHER = '0xcccccccccccccccccccccccccccccccccccc0003'
const TOKEN = '0xdddddddddddddddddddddddddddddddddddd0004'
const ZERO = '0x' + '0'.repeat(40)
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const BSC = 'https://bsc.test'
const BASE = 'https://base.test'

/** A checksummed address the user pays, and one made to look like it. */
const FRIEND = '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045'
const POISON = '0xD8dA11111111111111111111111111111111' + '6045'
const friend = FRIEND.toLowerCase()
const poison = POISON.toLowerCase()

interface World {
  /** eth_getCode by address, the same on both chains. Null fails the call. Anything else is a contract. */
  code?: Record<string, string | null>
  flagged?: string[]
  scam?: string[]
  /** Registry report counts. */
  reports?: Record<string, number>
  logs?: { address: string; topics: string[]; data: string }[]
  /** Chain ids whose GoPlus address lookups fail. */
  goplusDown?: number[]
  scamDown?: boolean
  /** The registry calls fail. */
  registryDown?: boolean
}

let requests: { url: string; method: string; address?: string }[] = []
const original = globalThis.fetch
const word = (value: string | bigint): string => BigInt(value).toString(16).padStart(64, '0')

function install(world: World = {}): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url === BSC || url === BASE) {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
      const ok = (result: unknown) => Response.json({ jsonrpc: '2.0', id: 1, result })
      const address = typeof body.params[0] === 'string' ? body.params[0] : undefined
      requests.push({ url, method: body.method, ...(address ? { address } : {}) })
      if (body.method === 'eth_chainId') return ok(url === BSC ? '0x38' : '0x2105')
      if (body.method === 'eth_getCode') {
        const code = world.code?.[address ?? '']
        return code === null ? new Response('down', { status: 500 }) : ok(code ?? '0x6001')
      }
      if (body.method === 'eth_simulateV1') return ok([{ calls: [{ status: '0x1', returnData: '0x', logs: world.logs ?? [] }] }])
      if (body.method === 'eth_call') {
        const { to, data } = body.params[0] as { to: string; data: string }
        if (to === REGISTRIES[56]) {
          requests.push({ url, method: 'registry', address: `0x${data.slice(-40)}` })
          if (world.registryDown) return new Response('down', { status: 500 })
        }
        const reported = Object.entries(world.reports ?? {}).find(([item]) => data.endsWith(item.slice(2)))
        return ok('0x' + word(BigInt(reported?.[1] ?? 0)) + word(BigInt(reported?.[1] ?? 0)) + '0'.repeat(64 * 4))
      }
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no' } })
    }
    requests.push({ url, method: 'GET' })
    if (url.includes('/address_security/') && world.goplusDown?.some((chainId) => url.includes(`chain_id=${chainId}`))) return new Response('down', { status: 500 })
    if (url.includes('scamsniffer') && world.scamDown) return new Response('down', { status: 500 })
    if (url.includes('/address_security/')) return Response.json({ code: 1, result: { phishing_activities: world.flagged?.some((item) => url.includes(item)) ? '1' : '0', honeypot_related_address: '0' } })
    if (url.includes('/token_security/')) return Response.json({ code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' } } })
    if (url.includes('scamsniffer')) return Response.json(world.scam ?? [])
    if (url.includes('honeypot.is')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    throw new Error(`unexpected fetch ${url}`)
  }
}

class Kv {
  store = new Map<string, string>()
  async get(key: string) { return this.store.get(key) ?? null }
  async put(key: string, value: string) { this.store.set(key, value) }
  async delete(key: string) { this.store.delete(key) }
}

function env(kv = new Kv()): AppEnv & { CACHE: Kv } {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, MCP_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'm', RPC_URL_56: BSC, RPC_URL_8453: BASE }
}

type Result = CheckResponse & { error?: string }
const body = { chainId: 56, from: USER, to: USER, data: '0x', value: '0' }
const plainWallet = { [USER]: '0x' }

async function check(extra: Record<string, unknown>, e = env()): Promise<{ status: number; result: Result }> {
  const response = await handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...body, ...extra }) }), e)
  return { status: response.status, result: await response.json() as Result }
}

async function rpc(method: string, params: unknown, e: AppEnv = env()): Promise<Record<string, never>> {
  const response = await handle(new Request('https://custos.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), e)
  return (await response.json() as { result: Record<string, never> }).result
}

const codes = (result: { reasons: { code: string }[] }): string[] => result.reasons.map((reason) => reason.code)
const find = (result: Result, code: string) => result.reasons.find((reason) => reason.code === code)
const send = (to: string, amount = 5n): string => `0xa9059cbb${word(to)}${word(amount)}`
const approve = (to: string, amount = 5n): string => `0x095ea7b3${word(to)}${word(amount)}`

/** User-facing text: no dashes as punctuation, no claim that Custos stops a transaction, and an explanation for every reason. */
function expectCopy(result: Result): void {
  const copy = [result.summary, result.explanation, ...result.reasons.flatMap((reason) => [reason.message, reason.explanation])].join('\n')
  expect(copy).not.toMatch(/[–—]| - /)
  expect(copy).not.toMatch(/custos (?:has )?block(?:s|ed)/i)
  // An explanation that was cut off ends in an ellipsis.
  for (const reason of result.reasons) expect(reason.explanation).toMatch(/\.$/)
}

beforeEach(() => {
  requests = []
  clearGoPlusRateLimitForTests()
  vi.spyOn(console, 'log').mockImplementation(() => {})
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
  clearGoPlusRateLimitForTests()
})

describe('EIP-7702 delegations in POST /check', () => {
  it('leaves a revocation to the zero address safe and complete, on one chain, on every chain, or on none named', async () => {
    for (const code of ['0x', `0xef0100${DELEGATE.slice(2)}`]) {
      install({ code: { [USER]: code } })
      for (const chainId of [56, 0, '0x0', '0x', 8453, undefined]) {
        const { status, result } = await check({ authorizationList: [{ address: ZERO, chainId, nonce: 4 }] })
        expect(status).toBe(200)
        expect(result).toMatchObject({ verdict: 'safe', complete: true })
        expect(result.reasons.every((reason) => reason.severity === 'info')).toBe(true)
        expect(codes(result)).toContain('eip7702_revocation')
        expectCopy(result)
      }
    }
  })

  it('warns about an unknown contract on one named chain, and never calls it complete', async () => {
    install({ code: plainWallet })
    for (const chainId of [56, '56', '0x38']) {
      const { result } = await check({ authorizationList: [{ address: DELEGATE, chainId, nonce: 1 }] })
      expect(result).toMatchObject({ verdict: 'warn', complete: false })
      expect(find(result, 'eip7702_delegation')).toMatchObject({ severity: 'warn' })
      expect(find(result, 'eip7702_delegation')?.message).toContain(DELEGATE)
      expectCopy(result)
    }
  })

  it.each([
    ['a wallet or an empty address', { code: { ...plainWallet, [DELEGATE]: '0x' } }, 56, 'eip7702_delegate_no_code'],
    ['a wallet that is itself delegated', { code: { ...plainWallet, [DELEGATE]: `0xef0100${OTHER.slice(2)}` } }, 56, 'eip7702_delegate_no_code'],
    ['code that cannot be read', { code: { ...plainWallet, [DELEGATE]: null } }, 56, 'eip7702_delegate_unchecked'],
    ['a chain Custos does not cover', { code: plainWallet }, 424242, 'eip7702_delegate_unchecked'],
    ['an address GoPlus flags', { code: plainWallet, flagged: [DELEGATE] }, 56, 'eip7702_delegate_flagged'],
    ['an address ScamSniffer lists', { code: plainWallet, scam: [DELEGATE] }, 56, 'eip7702_delegate_flagged'],
    ['an address with one community report', { code: plainWallet, reports: { [DELEGATE]: 1 } }, 56, 'eip7702_delegate_flagged'],
    ['an unknown contract on every chain', { code: plainWallet }, 0, 'eip7702_all_chains'],
    ['an unknown contract on every chain, in hex', { code: plainWallet }, '0x0', 'eip7702_all_chains'],
    ['an unknown contract on a chain that is not named', { code: plainWallet }, undefined, 'eip7702_chain_unstated'],
  ] as [string, World, unknown, string][])('returns danger for a delegation to %s', async (_name, world, chainId, code) => {
    install(world)
    const { status, result } = await check({ authorizationList: [{ address: DELEGATE, chainId, nonce: 1 }] })
    expect(status).toBe(200)
    expect(result).toMatchObject({ verdict: 'danger', complete: false })
    expect(find(result, code)).toMatchObject({ severity: 'danger' })
    expect(codes(result)).toContain('eip7702_delegation')
    expectCopy(result)
  })

  it('does not claim a chain the request left out', async () => {
    install({ code: plainWallet })
    const { result } = await check({ authorizationList: [{ address: DELEGATE }] })
    expect(find(result, 'eip7702_delegation')?.message).toContain('on a chain the request does not name')
  })

  it('reads the code and the reputation on the chain the authorization names', async () => {
    install({ code: plainWallet })
    const { result } = await check({ authorizationList: [{ address: DELEGATE, chainId: 8453, nonce: 1 }] })
    expect(result.verdict).toBe('warn')
    expect(find(result, 'eip7702_delegation')?.message).toContain('on Base, not on')
    expect(requests.some((item) => item.url === BASE && item.method === 'eth_getCode' && item.address === DELEGATE)).toBe(true)
    expect(requests.some((item) => item.url.includes(DELEGATE) && item.url.includes('chain_id=8453'))).toBe(true)
  })

  describe('an authorization for another chain than the check', () => {
    const elsewhere = { chainId: 8453, authorizationList: [{ address: DELEGATE, chainId: 56, nonce: 1 }] }
    const stored = (e: ReturnType<typeof env>) => [...e.CACHE.store.keys()].filter((key) => key.startsWith('check:'))

    it.each([1, 4, 5, 50])('is danger when the registry of the chain it names has %i report(s) on the delegate', async (count) => {
      install({ code: plainWallet, reports: { [DELEGATE]: count } })
      const { result } = await check(elsewhere)
      expect(result).toMatchObject({ verdict: 'danger', complete: false, providers: { registry: 'answered' } })
      expect(find(result, 'eip7702_delegate_flagged')).toMatchObject({ severity: 'danger' })
      expect(find(result, 'registry_reports')?.message).toContain(`${count} report(s) on ${DELEGATE}`)
      expect(requests.filter((item) => item.method === 'registry').every((item) => item.url === BSC && item.address === DELEGATE)).toBe(true)
      expectCopy(result)
    })

    it.each([['GoPlus', { flagged: [DELEGATE] }], ['ScamSniffer', { scam: [DELEGATE] }]] as [string, World][])('is danger when %s flags the delegate', async (_name, world) => {
      install({ code: plainWallet, ...world })
      expect(codes((await check(elsewhere)).result)).toContain('eip7702_delegate_flagged')
    })

    it('stays a warning without reports, says who answered, and is cached', async () => {
      install({ code: plainWallet })
      const e = env()
      const { result } = await check(elsewhere, e)
      expect(result).toMatchObject({ verdict: 'warn', complete: false, providers: { goplus: 'answered', scamSniffer: 'answered', registry: 'answered' } })
      expect(codes(result)).not.toContain('provider_failed')
      expect(stored(e)).toHaveLength(1)
      // Nothing is read on BNB Chain when the authorization is for the chain of the check.
      requests = []
      await check({ ...elsewhere, authorizationList: [{ address: DELEGATE, chainId: 8453 }] })
      expect(requests.some((item) => item.url === BSC)).toBe(false)
    })

    it.each([
      ['GoPlus', 'goplus', { goplusDown: [56] }, { flagged: [DELEGATE] }],
      ['ScamSniffer', 'scamSniffer', { scamDown: true }, null],
      ['Registry', 'registry', { registryDown: true }, { reports: { [DELEGATE]: 1 } }],
    ] as [string, 'goplus' | 'scamSniffer' | 'registry', World, World | null][])('says so when %s does not answer there, and does not cache the result', async (name, provider, down, flagged) => {
      install({ code: plainWallet, ...down })
      const e = env()
      const { result } = await check(elsewhere, e)
      expect(result).toMatchObject({ verdict: 'warn', complete: false, providers: { [provider]: 'failed' } })
      expect(result.reasons.some((reason) => reason.code === 'provider_failed' && reason.message.startsWith(`${name} did not answer`))).toBe(true)
      expect(stored(e)).toEqual([])
      expectCopy(result)
      if (!flagged) return
      // The retry asks again, and sees what the first one missed.
      install({ code: plainWallet, ...flagged })
      const retry = await check(elsewhere, e)
      expect(retry.result).toMatchObject({ verdict: 'danger', providers: { [provider]: 'answered' } })
      expect(codes(retry.result)).toContain('eip7702_delegate_flagged')
    })
  })

  it('does not cache a result when the code of a delegate could not be read', async () => {
    for (const chainId of [56, 8453]) {
      const e = env()
      const request = { authorizationList: [{ address: DELEGATE, chainId }] }
      install({ code: { ...plainWallet, [DELEGATE]: null } })
      const { result } = await check(request, e)
      expect(result.verdict).toBe('danger')
      expect(codes(result)).toEqual(expect.arrayContaining(['eip7702_delegate_unchecked', 'provider_failed']))
      expect([...e.CACHE.store.keys()].filter((key) => key.startsWith('check:'))).toEqual([])
      expectCopy(result)
      install({ code: plainWallet })
      const retry = await check(request, e)
      expect(retry.result.verdict).toBe('warn')
      expect(codes(retry.result)).not.toContain('eip7702_delegate_unchecked')
    }
    // A chain Custos does not cover has nothing to retry.
    install({ code: plainWallet })
    const uncovered = await check({ authorizationList: [{ address: DELEGATE, chainId: 424242 }] })
    expect(codes(uncovered.result)).not.toContain('provider_failed')
  })

  it('judges every entry of a list, and bounds the lookups', async () => {
    install({ code: { ...plainWallet, [OTHER]: '0x' } })
    const mixed = await check({ authorizationList: [{ address: ZERO, chainId: 56 }, { address: DELEGATE, chainId: 56 }, { address: OTHER, chainId: 56 }] })
    expect(mixed.result.verdict).toBe('danger')
    expect(find(mixed.result, 'eip7702_delegate_no_code')?.message).toContain(OTHER)
    requests = []
    const many = Array.from({ length: 16 }, (_, i) => ({ address: `0x${(i + 1).toString(16).padStart(2, '0').repeat(20)}`, chainId: 56 }))
    const { status, result } = await check({ authorizationList: many })
    expect(status).toBe(200)
    // Nothing is known about the delegates past the cap, so they do not pass as a warning.
    expect(result.verdict).toBe('danger')
    expect(codes(result).filter((code) => code === 'eip7702_delegate_unchecked')).toHaveLength(12)
    expect(requests.filter((item) => item.method === 'eth_getCode' && item.address !== USER)).toHaveLength(4)
  })

  it.each([
    ['text', 'x'], ['a number inside', [1]], ['null inside', [null]], ['an empty entry', [{}]], ['a nested list', [[DELEGATE]]],
    ['a short address', [{ address: '0x12' }]], ['a negative chain', [{ address: DELEGATE, chainId: -1 }]], ['a fraction', [{ address: DELEGATE, chainId: 0.5 }]],
    ['a chain in words', [{ address: DELEGATE, chainId: 'bsc' }]], ['a chain that is an object', [{ address: DELEGATE, chainId: {} }]], ['an empty chain', [{ address: DELEGATE, chainId: '' }]],
    ['a chain past 256 bits', [{ address: DELEGATE, chainId: '9'.repeat(78) }]], ['a bad nonce', [{ address: ZERO, chainId: 56, nonce: 'one' }]], ['too many', new Array(17).fill({ address: ZERO })],
  ])('answers 400 for a list with %s', async (_name, authorizationList) => {
    install()
    const { status, result } = await check({ authorizationList })
    expect(status).toBe(400)
    expect(result.error).toBeTruthy()
    expect(requests).toEqual([])
  })

  it('does not answer one chain from the cache of another, and keeps the hash that agents sign', async () => {
    install({ code: plainWallet })
    const e = env()
    const list = (chainId?: number) => ({ authorizationList: [{ address: DELEGATE, ...(chainId === undefined ? {} : { chainId }) }] })
    expect((await check(list(56), e)).result.verdict).toBe('warn')
    expect((await check(list(0), e)).result.verdict).toBe('danger')
    expect((await check(list(), e)).result.verdict).toBe('danger')
    expect((await check(list(56), e)).result.verdict).toBe('warn')
    expect(await requestHash(parseTx({ ...body, ...list(0) }))).toBe(await requestHash(parseTx({ ...body, ...list() })))
  })
})

describe('address poisoning in POST /check', () => {
  const coin = { to: TOKEN, value: '0' }

  it.each([
    ['a token transfer', { ...coin, data: send(poison) }, 'recipient'],
    ['an approval', { ...coin, data: approve(poison) }, 'spender'],
    ['an NFT operator', { ...coin, data: `0xa22cb465${word(poison)}${word(1n)}` }, 'spender'],
    ['a transferFrom', { ...coin, data: `0x23b872dd${word(USER)}${word(poison)}${word(5n)}` }, 'recipient'],
    ['a native payment', { to: POISON, data: '0x', value: '1000' }, 'recipient'],
    ['a call to a contract', { to: POISON, data: send(OTHER), value: '0' }, 'contract'],
    ['a delegation', { authorizationList: [{ address: POISON, chainId: 56 }] }, 'contract'],
  ])('returns danger for %s to a lookalike of a known address', async (_name, tx, role) => {
    install({ code: plainWallet })
    const { status, result } = await check({ ...tx, recentAddresses: [OTHER, FRIEND] })
    expect(status).toBe(200)
    expect(result.verdict).toBe('danger')
    expect(result.lookalikes).toEqual([{ address: poison, lookalikeOf: friend, role, matchingStart: 4, matchingEnd: 4 }])
    const reason = find(result, 'address_lookalike')
    // Shortened, the two would read the same.
    for (const text of [reason?.message, reason?.explanation]) for (const address of [poison, friend]) expect(text).toContain(address)
    expectCopy(result)
  })

  it('sees a recipient that only the simulation shows', async () => {
    install({ code: plainWallet, logs: [{ address: TOKEN, topics: [TRANSFER, '0x' + word(USER), '0x' + word(poison)], data: '0x' + word(5n) }] })
    const { result } = await check({ to: OTHER, data: '0x34fcd5be' + word(1n), knownAddresses: [FRIEND] })
    expect(result.lookalikes?.[0]).toMatchObject({ address: poison, role: 'recipient' })
  })

  it('ignores case in both directions, and accepts either name of the list', async () => {
    install({ code: plainWallet })
    for (const known of [FRIEND, friend, '0x' + friend.slice(2).toUpperCase()]) {
      for (const field of ['recentAddresses', 'knownAddresses']) {
        expect((await check({ ...coin, data: send(POISON), [field]: [known] })).result.lookalikes).toHaveLength(1)
      }
    }
  })

  it('does not flag the known address itself, an unrelated one, or one that matches at one end only', async () => {
    install({ code: plainWallet })
    const without = await check({ ...coin, data: send(friend) })
    for (const [target, known] of [
      [friend, [FRIEND]],
      [OTHER, [FRIEND]],
      ['0xd8da6b' + '1'.repeat(34), [FRIEND]],
      ['0x' + '1'.repeat(34) + 'a96045', [FRIEND]],
      ['0xd8' + '1'.repeat(34) + '6045', [FRIEND]],
      ['0xd8d' + '1'.repeat(34) + '045', [FRIEND]],
    ] as const) {
      const { result } = await check({ ...coin, data: send(target), recentAddresses: known })
      expect(codes(result), target).not.toContain('address_lookalike')
      expect(result).not.toHaveProperty('lookalikes')
      expect(result.verdict).toBe(without.result.verdict)
    }
    // Three at the start and four at the end are enough.
    expect((await check({ ...coin, data: send('0xd8d' + '1'.repeat(33) + '6045'), recentAddresses: [FRIEND] })).result.verdict).toBe('danger')
  })

  it('warns when the list itself holds two that look alike', async () => {
    install({ code: plainWallet })
    const { result } = await check({ ...coin, data: send(friend), recentAddresses: [FRIEND, POISON] })
    expect(find(result, 'address_lookalike')).toMatchObject({ severity: 'warn' })
    expect(result.verdict).toBe('warn')
  })

  it('never compares the sender with the list', async () => {
    install({ code: plainWallet })
    const twin = `0x5555${'9'.repeat(32)}0001`
    expect((await check({ recentAddresses: [twin] })).result).not.toHaveProperty('lookalikes')
  })

  it('changes nothing for a caller without a list, and nothing in the lookups for one with a list', async () => {
    install({ code: plainWallet })
    const plain = await check({ ...coin, data: send(poison) })
    const before = requests.map((item) => `${item.url} ${item.method} ${item.address}`).sort()
    expect(codes(plain.result)).not.toContain('address_lookalike')
    expect(plain.result).not.toHaveProperty('lookalikes')
    for (const extra of [{ recentAddresses: [] }, { recentAddresses: null }, { knownAddresses: [], recentAddresses: [] }]) {
      const { result } = await check({ ...coin, data: send(poison), ...extra })
      expect({ ...result, checkedAt: '' }).toEqual({ ...plain.result, checkedAt: '' })
    }
    requests = []
    await check({ ...coin, data: send(poison), recentAddresses: [FRIEND] })
    expect(requests.map((item) => `${item.url} ${item.method} ${item.address}`).sort()).toEqual(before)
  })

  it('ignores entries that are not addresses, says so, and never repeats them', async () => {
    install({ code: plainWallet })
    const { status, result } = await check({ ...coin, data: send(poison), recentAddresses: [null, 5, {}, 'vitalik.eth', '0x12', 'ab'.repeat(32), ZERO, FRIEND, FRIEND.toLowerCase()] })
    expect(status).toBe(200)
    expect(result.verdict).toBe('danger')
    expect(find(result, 'known_addresses_partial')?.message).toContain('7 entries')
    expect(JSON.stringify(result)).not.toMatch(/vitalik|abababab/)
    const only = await check({ ...coin, data: send(poison), recentAddresses: ['x'] })
    expect(find(only.result, 'known_addresses_partial')).toMatchObject({ severity: 'info' })
    expect(only.result.verdict).not.toBe('danger')
  })

  it('compares the first entries of a list that is too long', async () => {
    install({ code: plainWallet })
    const filler = Array.from({ length: KNOWN_CAP }, (_, i) => `0x${(i + 1).toString(16).padStart(40, '0')}`)
    const late = await check({ ...coin, data: send(poison), recentAddresses: [...filler, FRIEND] })
    expect(late.status).toBe(200)
    expect(late.result).not.toHaveProperty('lookalikes')
    expect(find(late.result, 'known_addresses_partial')?.message).toContain('1 entry')
    expect((await check({ ...coin, data: send(poison), recentAddresses: [FRIEND, ...filler] })).result.verdict).toBe('danger')
  })

  it.each([['text', FRIEND], ['a number', 5], ['an object', { 0: FRIEND }], ['true', true]])('answers 400 when the list is %s', async (_name, value) => {
    install()
    for (const field of ['recentAddresses', 'knownAddresses']) {
      const { status, result } = await check({ ...coin, data: send(poison), [field]: value })
      expect(status).toBe(400)
      expect(result.error).toBe(`${field} must be an array of addresses.`)
    }
  })

  it('does not answer a check with a list from the cache of one without', async () => {
    install({ code: plainWallet })
    const e = env()
    const tx = { ...coin, data: send(poison) }
    expect((await check(tx, e)).result.verdict).not.toBe('danger')
    expect((await check({ ...tx, recentAddresses: [FRIEND] }, e)).result.verdict).toBe('danger')
    expect((await check({ ...tx, recentAddresses: [OTHER] }, e)).result.verdict).not.toBe('danger')
    expect((await check(tx, e)).result).not.toHaveProperty('lookalikes')
  })

  it('stays an unknown field on chains it does not cover', async () => {
    install()
    for (const chain of [{ chain: 'starknet', account: '0x1', calls: [] }, { chain: 'sui', transaction: 'AAAA', sender: '0x1' }]) {
      const response = await handle(new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...chain, recentAddresses: [FRIEND] }) }), env())
      expect(response.status).toBe(400)
      expect((await response.json() as Result).error).toContain('Unknown field recentAddresses.')
    }
  })

  it('picks the closest known address, and bounds the findings', () => {
    const near = '0xd8da1111' + '2'.repeat(28) + '6045'
    const known = parseKnownAddresses({ recentAddresses: [friend, near] }, evmAddress)
    expect(findLookalikes(known, new Map([[poison, 'recipient']])).lookalikes[0]).toMatchObject({ lookalikeOf: near, matchingStart: 8 })
    const targets = new Map(Array.from({ length: 50 }, (_, i) => [`0xd8da${String(i).padStart(32, '0')}6045`, 'recipient' as const]))
    expect(findLookalikes(known, targets).lookalikes).toHaveLength(5)
  })
})

describe('hosted MCP tools', () => {
  interface Tool { name: string; description: string; inputSchema: { properties: Record<string, { enum?: string[]; items?: { properties?: object } }> }; outputSchema: { properties: object; additionalProperties: boolean } }

  it('declares the new fields', async () => {
    const { tools } = await rpc('tools/list', {}) as unknown as { tools: Tool[] }
    const [transaction, signature] = ['custos_check', 'custos_check_signature'].map((name) => tools.find((tool) => tool.name === name)!) as [Tool, Tool]
    expect(Object.keys(transaction.inputSchema.properties)).toEqual(expect.arrayContaining(['authorizationList', 'recentAddresses', 'knownAddresses']))
    expect(Object.keys(transaction.inputSchema.properties.authorizationList?.items?.properties ?? {})).toEqual(['address', 'chainId', 'nonce'])
    expect(Object.keys(signature.inputSchema.properties)).toEqual(expect.arrayContaining(['authorization', 'recentAddresses', 'knownAddresses']))
    expect(signature.inputSchema.properties.method?.enum).toEqual(expect.arrayContaining(['wallet_signAuthorization', 'eth_signAuthorization']))
    for (const tool of [transaction, signature]) {
      expect(Object.keys(tool.outputSchema.properties)).toContain('lookalikes')
      expect(tool.description).toContain('address poisoning')
      expect(tool.description).not.toMatch(/[–—]/)
    }
  })

  it('takes them in custos_check', async () => {
    install({ code: plainWallet })
    const call = async (extra: object) => (await rpc('tools/call', { name: 'custos_check', arguments: { ...body, ...extra } }) as unknown as { structuredContent: Result }).structuredContent
    expect((await call({ authorizationList: [{ address: ZERO, chainId: 0, nonce: 1 }] })).verdict).toBe('safe')
    expect((await call({ authorizationList: [{ address: DELEGATE, chainId: 0, nonce: 1 }] })).verdict).toBe('danger')
    const poisoned = await call({ to: TOKEN, data: send(poison), recentAddresses: [FRIEND] })
    expect(poisoned.verdict).toBe('danger')
    expect(poisoned.lookalikes).toHaveLength(1)
  })

  it('takes them in custos_check_signature', async () => {
    install()
    const call = async (args: object) => (await rpc('tools/call', { name: 'custos_check_signature', arguments: { chainId: 56, from: USER, ...args } }) as unknown as { structuredContent: Result }).structuredContent
    const authorization = { address: POISON, chainId: 56, nonce: 1 }
    const result = await call({ method: 'wallet_signAuthorization', authorization, knownAddresses: [FRIEND] })
    expect(result.verdict).toBe('danger')
    expect(result.lookalikes).toHaveLength(1)
    expect((await call({ method: 'wallet_signAuthorization', authorization })).verdict).toBe('warn')
    expect((await call({ method: 'wallet_signAuthorization', authorization: { address: ZERO, chainId: 0 } })).verdict).toBe('safe')
    for (const method of ['personal_sign', 'eth_sign']) expect((await call({ method, message: '0x' + 'ab'.repeat(32) })).verdict).toBe('danger')
  })
})
