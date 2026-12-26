import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import { USDT } from '../src/ton/tokens'
import { OP } from '../src/ton/body'
import { resetTonRpcCache } from '../src/ton/rpc'
import * as S from './stellar-harness'
import * as G from './ton-harness'

/**
 * Whatever a cap, a failed lookup or a missing simulation keeps from Custos must reach an owner's policy as not read. Every
 * request goes through POST /check and through the hosted MCP tool, on the mock nodes of each chain.
 */
const original = globalThis.fetch
beforeEach(() => {
  resetStellarRpcCache()
  resetTonRpcCache()
})
afterEach(() => {
  globalThis.fetch = original
})

type Policy = Record<string, unknown>
const stored = (chain: NonEvmChain, wallet: string, policy: Policy): [string, string] => {
  const normal = normalizePolicy(policy, chain)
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

/** The verdict and the policy reasons of one request under one policy. A policy that finds something always gives danger. */
async function judged(ask: Ask, env: AppEnv, body: object): Promise<string[]> {
  const out = await ask(env, body)
  const codes = out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))
  expect(JSON.stringify(out)).not.toContain('policyView')
  expect(out.policy?.applied).toBe(true)
  if (codes.length > 0) expect(out.verdict).toBe('danger')
  return codes
}
const [LISTED, CALLDATA, UNLIMITED, VALUE, OUTSIDE] = ['POLICY_BLOCKLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNLIMITED_APPROVAL', 'POLICY_UNVERIFIED_VALUE', 'POLICY_NOT_ALLOWLISTED']

describe.each(WAYS)('Stellar: %s', (_name, ask) => {
  const on = (policy: Policy) => { const kv = new S.Kv(); kv.store.set(...stored('stellar', S.WALLET, policy)); return S.env(kv) }
  const check = (policy: Policy, body: object) => judged(ask, on(policy), body)
  const run = S.body(S.b64(S.envelope(S.tx([S.op.host(S.invoke(S.APP, 'run', []))], { resources: S.sorobanData() }))))
  const contract = (n: number) => S.strkey(2, [...new Array<number>(30).fill(3), n >> 8, n & 255])
  const approval = (token: string, spender: string, amount: bigint) => S.event(token, [S.val.symbol('approve'), S.val.address(S.WALLET), S.val.address(spender)], S.val.vec([S.val.i128(amount), S.val.u32(S.LEDGER + 5)]))
  const harmless = (count: number) => Array.from({ length: count }, (_, i) => approval(S.TOKEN, contract(i), 5n))

  it.each([0, 1, 19, 20, 21, 60])('finds a listed spender after %i harmless approvals', async (count) => {
    S.install({ simulation: { events: [...harmless(count), approval(S.USDC_CONTRACT, S.STRANGER, 5n * S.ONE)] } })
    expect(await check({ blocklist: [S.STRANGER] }, run)).toEqual([LISTED])
    expect(await check({ blocklist: [S.USDC_CONTRACT] }, run)).toEqual([LISTED])
    expect(await check({ blocklist: [S.FRIEND], denyUnlimitedApprovals: true }, run)).toEqual([])
    expect(await check({ allowlist: [S.APP] }, run)).toEqual([OUTSIDE, CALLDATA])
  })

  it.each([19, 20, 21])('finds an unlimited approval after %i harmless ones', async (count) => {
    S.install({ simulation: { events: [...harmless(count), approval(S.TOKEN, S.STRANGER, 2n ** 126n)] } })
    expect(await check({ denyUnlimitedApprovals: true }, run)).toEqual([UNLIMITED])
  })

  it('still shows no more than 20 approvals', async () => {
    S.install({ simulation: { events: harmless(30) } })
    expect((await viaApi(on({ blocklist: [S.STRANGER] }), run)).simulation.approvals).toHaveLength(20)
  })

  it.each([19, 20, 21, 60])('finds a listed recipient, and adds up the XLM, after %i harmless transfers', async (count) => {
    const moves = Array.from({ length: count }, (_, i) => S.moved(contract(i + 500), S.WALLET, contract(i), 1n, 'x'))
    S.install({ simulation: { events: [...moves, S.moved(S.XLM_CONTRACT, S.WALLET, S.STRANGER, 5n * S.ONE)] } })
    expect(await check({ blocklist: [S.STRANGER] }, run)).toEqual([LISTED])
    expect(await check({ blocklist: [S.FRIEND], maxValuePerTx: String(5n * S.ONE) }, run)).toEqual([])
    expect(await check({ maxValuePerTx: String(5n * S.ONE - 1n) }, run)).toEqual(['POLICY_MAX_VALUE'])
  })

  it('finds a recipient whose transfer has no amount, or is made up for by what comes back', async () => {
    // An NFT, moved with a right that was given before, so no authorization names it.
    S.install({ simulation: { events: [S.event(S.TOKEN, [S.val.symbol('transfer'), S.val.address(S.WALLET), S.val.address(S.STRANGER)], S.val.u32(7))] } })
    expect(await check({ blocklist: [S.STRANGER] }, run)).toEqual([LISTED])
    S.install({ simulation: { events: [S.moved(S.USDC_CONTRACT, S.APP, S.WALLET, 9n * S.ONE, S.USDC), S.moved(S.USDC_CONTRACT, S.WALLET, S.STRANGER, 9n * S.ONE, S.USDC)] } })
    expect(await check({ blocklist: [S.STRANGER] }, run)).toEqual([LISTED])
  })

  it('knows that a token contract can be a listed asset when there are too many names to work out', async () => {
    const [code, issuer] = S.MOON.split(':') as [string, string]
    const { contractOf } = await import('../src/stellar/assets')
    const names = (count: number) => Array.from({ length: count }, (_, i) => S.event(S.APP, [S.val.symbol('x'), S.val.string(`${code}${i}:${issuer}`)], S.val.void()))
    // The account cannot be read, so its own assets do not help.
    const world = (count: number) => S.install({ accounts: {}, down: ['accounts/'], simulation: { events: [...names(count), S.moved(contractOf(S.MOON), S.WALLET, S.FRIEND, S.ONE, S.MOON)] } })
    world(5)
    expect(await check({ blocklist: [issuer] }, run)).toEqual([LISTED])
    world(40)
    expect(await check({ blocklist: [S.STRANGER] }, run)).toEqual([CALLDATA])
  })

  it('does not pass a pool or a claimed balance that was not read', async () => {
    const pool = (n: number) => new Array<number>(32).fill(n)
    const deposits = (count: number) => S.body(S.b64(S.envelope(S.tx(Array.from({ length: count }, (_, i) => S.op.deposit(pool(i + 1), S.ONE, S.ONE, S.price(1, 1), S.price(1, 1)))))))
    const pools = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [Buffer.from(pool(i + 1)).toString('hex'), [S.XLM, S.USDC]]))
    S.install({ pools: pools as S.World['pools'] })
    expect(await check({ blocklist: [S.STRANGER], maxValuePerTx: String(100n * S.ONE) }, deposits(4))).toEqual([])
    // Custos reads four pools.
    expect(await check({ blocklist: [S.STRANGER], maxValuePerTx: String(100n * S.ONE) }, deposits(5))).toEqual([CALLDATA, VALUE])
  })

  it('takes a signer that nobody can name for one that was not read, and finds the key in a signed payload', async () => {
    S.install({})
    const options = (signer: number[]) => S.body(S.b64(S.envelope(S.tx([S.op.options({ signer: [signer, 1] })]))))
    expect(await check({ blocklist: [S.STRANGER] }, options(S.signerKey.hash(new Array<number>(32).fill(4))))).toEqual([CALLDATA])
    expect(await check({ blocklist: [S.STRANGER] }, options(S.signerKey.payload(S.STRANGER, [1, 2, 3, 4])))).toEqual([LISTED])
    expect(await check({ blocklist: [S.STRANGER] }, options(S.signerKey.key(S.FRIEND)))).toEqual([])
  })
})

describe.each(WAYS)('TON: %s', (_name, ask) => {
  const on = (policy: Policy) => { const kv = new G.Kv(); kv.store.set(...stored('ton', G.WALLET, policy)); return G.env(kv) }
  const check = (policy: Policy, transaction: unknown) => judged(ask, on(policy), G.request(transaction, { wallet: G.WALLET }))
  const mine = (...masters: string[]) => Object.fromEntries(masters.map((master) => [G.jettonWallet(master), { master }]))
  const send = G.jettonMsg(G.MOON, G.FRIEND, 1000n)
  /** Messages that look like a transfer of nothing to the own wallet, each to another address. */
  const padding = (count: number) => Array.from({ length: count }, (_, i) => G.msg(G.eq(G.person(0x9000 + i)), 1n, G.jettonBody(G.WALLET, 0n)))

  it.each([0, 1, 3, 4, 5, 30])('does not pass a listed jetton after %i padding messages', async (count) => {
    G.install({ jettons: mine(G.MOON) })
    const codes = await check({ blocklist: [G.MOON] }, G.connect([...padding(count), send]))
    // Nobody confirmed what the padding is, so with it a blocklist cannot be compared either.
    expect(codes).toEqual([...(count < 4 ? [LISTED] : []), ...(count > 0 ? [CALLDATA] : [])])
  })

  it('names the jetton behind each of the first four jetton wallets, and no more', async () => {
    const masters = [1, 2, 3, 4, 5].map((n) => G.person(0x500 + n))
    G.install({ jettons: mine(...masters) })
    const sends = (count: number) => G.connect(masters.slice(0, count).map((master) => G.jettonMsg(master, G.FRIEND, 5n)))
    expect(await check({ blocklist: [G.STRANGER], maxValuePerTx: String(G.ONE), denyUnlimitedApprovals: true }, sends(4))).toEqual([])
    expect(await check({ blocklist: [masters[3]!] }, sends(4))).toEqual([LISTED])
    expect(await check({ allowlist: [...masters.slice(0, 4), G.FRIEND] }, sends(4))).toEqual([])
    expect(await check({ blocklist: [masters[4]!] }, sends(5))).toEqual([CALLDATA])
    expect(await check({ allowlist: [...masters, G.FRIEND] }, sends(5))).toEqual([OUTSIDE, CALLDATA])
  })

  it.each([
    ['the get methods fail', { failing: ['runGetMethod', '/methods/'] }],
    ['the node is down', { down: true }],
    ['the master names another wallet', { jettons: { [G.jettonWallet(G.MOON)]: { master: G.MOON, names: G.person(0x777) } } }],
    ['the master does not answer', { jettons: { [G.jettonWallet(G.MOON)]: { master: G.MOON, names: null } } }],
  ] as [string, G.World][])('does not pass a raw transfer or burn when %s', async (_state, world) => {
    G.install({ jettons: mine(G.MOON), ...world })
    for (const body of [send, G.msg(G.eq(G.jettonWallet(G.MOON)), G.ONE / 20n, G.burnBody(5n))]) {
      expect(await check({ blocklist: [G.MOON] }, G.connect([body]))).toEqual([CALLDATA])
      expect(await check({ allowlist: [G.MOON, G.FRIEND, G.jettonWallet(G.MOON)] }, G.connect([body]))).toEqual([CALLDATA])
    }
    // An item names its jetton, and a plain payment names everybody.
    const items = { valid_until: G.SOON, from: G.WALLET, items: [{ type: 'jetton', master: G.eq(G.MOON), destination: G.uq(G.FRIEND), amount: '5' }] }
    expect(await check({ blocklist: [G.MOON] }, items)).toEqual([LISTED])
    expect(await check({ blocklist: [G.STRANGER] }, items)).toEqual([])
    expect(await check({ blocklist: [G.STRANGER], maxValuePerTx: String(G.ONE) }, G.connect([G.msg(G.FRIEND)]))).toEqual([])
  })

  it('finds a confirmed jetton in a transfer and in a burn', async () => {
    G.install({ jettons: G.usdt() })
    for (const body of [G.jettonMsg(USDT, G.FRIEND, 5n), G.msg(G.eq(G.jettonWallet(USDT)), G.ONE / 20n, G.burnBody(5n))]) {
      expect(await check({ blocklist: [USDT] }, G.connect([body]))).toEqual([LISTED])
      expect(await check({ blocklist: [G.STRANGER] }, G.connect([body]))).toEqual([])
    }
  })

  it('does not vouch for a token operation, a field or a message that cannot be read', async () => {
    G.install({ jettons: G.usdt() })
    const at = G.eq(G.jettonWallet(USDT))
    for (const request of [
      G.connect([G.msg(at, G.ONE / 20n, G.opBody(OP.jettonTransfer))]),
      G.connect([G.msg(at, G.ONE / 20n, G.opBody(0x642b7d07, (b) => b.address(G.STRANGER)))]),
      G.connect([G.msg(G.FRIEND)], { extra: { to: G.STRANGER } }),
    ]) expect(await check({ blocklist: [G.STRANGER] }, request)).toEqual([CALLDATA])
  })

  it('finds whoever gets a message that only the simulation shows', async () => {
    G.install({ trace: (list) => list.map((tx, i) => (i === 0 ? { ...tx, out_msgs: [...(tx.out_msgs as G.Json[]), G.message(G.WALLET, G.STRANGER, 5n * G.ONE)] } : tx)) })
    const request = G.b64(G.external(G.v4([{ to: G.FRIEND }])))
    expect(await check({ blocklist: [G.STRANGER] }, request)).toEqual([LISTED, CALLDATA])
    expect(await check({ maxValuePerTx: String(2n * G.ONE) }, request)).toEqual([VALUE])
  })
})
