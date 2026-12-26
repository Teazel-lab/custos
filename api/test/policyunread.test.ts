import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { base58Decode, base58Encode, writeCompactU16 } from '../src/solana/bytes'
import { ATA_PROGRAM, NATIVE_MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM } from '../src/solana/programs'
import { resetTronRpcCache } from '../src/tron/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import * as C from './chain-harness'
import * as N from './near-harness'
import { USDT } from '../src/ton/tokens'
import { OP } from '../src/ton/body'
import { resetTonRpcCache } from '../src/ton/rpc'
import * as S from './stellar-harness'
import * as G from './ton-harness'
import * as T from './tron-harness'

/**
 * Whatever a cap, a failed lookup or a missing simulation keeps from Custos must reach an owner's policy as not read. Every
 * request goes through POST /check and through the hosted MCP tool, on the mock nodes of each chain.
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
      // The simulation can still show a burn reaching the jetton master. A transfer never names it.
      expect(await check({ blocklist: [G.MOON] }, G.connect([body]))).toEqual([...(body === send || world.down ? [] : [LISTED]), CALLDATA])
      expect(await check({ blocklist: [G.STRANGER] }, G.connect([body]))).toEqual([CALLDATA])
      expect(await check({ allowlist: [G.MOON, G.FRIEND, G.jettonWallet(G.MOON)] }, G.connect([body]))).toEqual([CALLDATA])
    }
    // The GRAM that goes with it is known all the same.
    expect(await check({ maxValuePerTx: String(G.ONE) }, G.connect([send]))).toEqual([])
    expect(await check({ maxValuePerTx: '5' }, G.connect([send]))).toEqual(['POLICY_MAX_VALUE'])
    // An item names its jetton, and a plain payment names everybody.
    const items = { valid_until: G.SOON, from: G.WALLET, items: [{ type: 'jetton', master: G.eq(G.MOON), destination: G.uq(G.FRIEND), amount: '5' }] }
    // Without the jetton wallet it cannot be simulated, and nobody knows what an unknown jetton does with a transfer.
    const unseen = world.jettons?.[G.jettonWallet(G.MOON)]?.names ? [] : [CALLDATA]
    expect(await check({ blocklist: [G.MOON] }, items)).toEqual([LISTED, ...unseen])
    expect(await check({ blocklist: [G.STRANGER] }, items)).toEqual(unseen)
    // With no answer at all, nobody knows either whether the receiver is a wallet or an app that pays somebody else.
    expect(await check({ blocklist: [G.STRANGER], maxValuePerTx: String(G.ONE) }, G.connect([G.msg(G.FRIEND)]))).toEqual(world.down ? [CALLDATA] : [])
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
    ]) expect(await check({ blocklist: [G.person(0x999)] }, request)).toEqual([CALLDATA])
    // An address in such a body is found all the same.
    expect(await check({ blocklist: [G.STRANGER] }, G.connect([G.msg(at, G.ONE / 20n, G.opBody(0x642b7d07, (b) => b.address(G.STRANGER)))]))).toEqual([LISTED, CALLDATA])
  })

  it('finds whoever gets a message that only the simulation shows', async () => {
    G.install({ trace: (list) => list.map((tx, i) => (i === 0 ? { ...tx, out_msgs: [...(tx.out_msgs as G.Json[]), G.message(G.WALLET, G.STRANGER, 5n * G.ONE)] } : tx)) })
    const request = G.b64(G.external(G.v4([{ to: G.FRIEND }])))
    expect(await check({ blocklist: [G.STRANGER] }, request)).toEqual([LISTED, CALLDATA])
    expect(await check({ maxValuePerTx: String(2n * G.ONE) }, request)).toEqual([VALUE])
  })
})

describe.each(WAYS)('Solana: %s', (_name, ask) => {
  const { address: WALLET } = C.V.solana
  const SOL = 10n ** 9n
  const key = (n: number) => base58Encode(new Uint8Array(32).fill(n))
  const [OWN, THEIRS, EVIL, MINT, APP] = [key(21), key(22), key(23), key(24), key(25)]
  const KEYS = [WALLET, OWN, THEIRS, EVIL, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, NATIVE_MINT, MINT, APP, C.V.solanaTx.friend]
  const u64 = (value: bigint) => Array.from({ length: 8 }, (_, i) => Number((value >> BigInt(8 * i)) & 255n))
  const ix = (program: string, accounts: string[], data: number[]) => [KEYS.indexOf(program), accounts.length, ...accounts.map((item) => KEYS.indexOf(item)), data.length, ...data]
  const open = (account: string, wallet: string, mint: string) => ix(ATA_PROGRAM, [WALLET, account, wallet, mint, SYSTEM_PROGRAM, TOKEN_PROGRAM], [1])
  const pay = (to: string, lamports: bigint) => ix(SYSTEM_PROGRAM, [WALLET, to], [2, 0, 0, 0, ...u64(lamports)])
  const send = ix(TOKEN_PROGRAM, [OWN, THEIRS, WALLET], [3, ...u64(5n)])
  const sendChecked = ix(TOKEN_PROGRAM, [OWN, MINT, THEIRS, WALLET], [12, ...u64(5n), 9])
  const approve = ix(TOKEN_PROGRAM, [OWN, EVIL, WALLET], [4, ...u64(5n)])
  const app = ix(APP, [WALLET, OWN], [1])
  const freeze = ix(TOKEN_PROGRAM, [THEIRS, MINT, WALLET], [10])
  const tx = (...ixs: number[][]) => ({
    chain: 'solana', signer: WALLET,
    transaction: C.b64(Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 7, ...writeCompactU16(KEYS.length), ...KEYS.flatMap((item) => [...base58Decode(item)!]), ...new Array<number>(32).fill(9), ixs.length, ...ixs.flat()])),
  })
  const check = (nodes: C.Nodes, policy: Policy, body: object) => {
    C.install()
    C.setNodes(nodes)
    const kv = new C.Kv()
    kv.store.set(...stored('solana', WALLET, policy))
    return judged(ask, C.envWith(kv), body)
  }
  const balances = (value = 1) => KEYS.map((_, i) => (i === 0 ? 10 ** 10 : value))
  const token = (account: string, owner: string, amount: string) => ({ accountIndex: KEYS.indexOf(account), mint: MINT, owner, programId: TOKEN_PROGRAM, uiTokenAmount: { amount, decimals: 6 } })
  const ran = (more: object = {}): C.Nodes => ({ solanaSim: { preBalances: balances(), postBalances: balances(), preTokenBalances: [token(OWN, WALLET, '100'), token(THEIRS, C.V.solanaTx.friend, '0')], postTokenBalances: [token(OWN, WALLET, '95'), token(THEIRS, C.V.solanaTx.friend, '5')], ...more } })
  const FAILED: [string, C.Nodes][] = [['returns err', { solanaSim: { err: { InstructionError: [0, { Custom: 1 }] } } }], ['is missing', { down: true }]]

  it.each(FAILED)('does not pass an unknown program when the simulation %s', async (_state, nodes) => {
    expect(await check(nodes, { blocklist: [EVIL] }, tx(app))).toEqual([CALLDATA])
    expect(await check(nodes, { denyUnlimitedApprovals: true }, tx(app))).toEqual([UNLIMITED])
  })

  it.each(FAILED)('does not take a mint that nobody named for one that was read when the simulation %s', async (_state, nodes) => {
    // The owner of the receiving account is named in the transaction. The mint of a plain Transfer or Approve is not.
    expect(await check(nodes, { blocklist: [EVIL] }, tx(open(THEIRS, C.V.solanaTx.friend, MINT), send))).toEqual([])
    expect(await check(nodes, { blocklist: [MINT] }, tx(open(THEIRS, C.V.solanaTx.friend, MINT), send))).toEqual([LISTED])
    expect(await check(nodes, { blocklist: [MINT] }, tx(send))).toEqual([CALLDATA])
    expect(await check(nodes, { blocklist: [MINT] }, tx(approve))).toEqual([CALLDATA])
    expect(await check(nodes, { blocklist: [EVIL] }, tx(open(THEIRS, C.V.solanaTx.friend, MINT), sendChecked))).toEqual([])
    expect(await check(nodes, { blocklist: [MINT] }, tx(sendChecked))).toEqual([LISTED, CALLDATA])
  })

  it('reads SOL that is sent once the state of the receiver was read', async () => {
    expect(await check(FAILED[0]![1], { blocklist: [THEIRS], maxValuePerTx: String(SOL) }, tx(pay(EVIL, SOL)))).toEqual([])
    expect(await check(FAILED[0]![1], { blocklist: [EVIL] }, tx(pay(EVIL, SOL)))).toEqual([LISTED])
    // It can be the token account of somebody on the list, and no node said whose it is.
    expect(await check({ down: true }, { blocklist: [THEIRS], maxValuePerTx: String(SOL) }, tx(pay(EVIL, SOL)))).toEqual([CALLDATA])
  })

  it('goes by a simulation that shows everything', async () => {
    expect(await check(ran(), { blocklist: [EVIL], denyUnlimitedApprovals: true, maxValuePerTx: String(SOL) }, tx(app, send))).toEqual([])
    expect(await check(ran(), { blocklist: [MINT] }, tx(app, send))).toEqual([LISTED])
    expect(await check(ran(), { blocklist: [C.V.solanaTx.friend] }, tx(app, send))).toEqual([LISTED])
  })

  it('does not go by one that leaves something out', async () => {
    expect(await check(ran({ innerInstructions: null }), { blocklist: [EVIL] }, tx(app))).toEqual([CALLDATA])
    // Without the owners of the token accounts, nothing says whose tokens an inner transfer takes.
    const inner = { innerInstructions: [{ index: 0, instructions: [{ programId: TOKEN_PROGRAM, accounts: [OWN, THEIRS, APP], data: base58Encode(Uint8Array.from([3, ...u64(5n)])) }] }] }
    expect(await check(ran(inner), { blocklist: [EVIL] }, tx(app))).toEqual([])
    expect(await check(ran({ ...inner, preTokenBalances: null, postTokenBalances: null }), { blocklist: [EVIL] }, tx(app))).toEqual([CALLDATA])
  })

  it('does not vouch for an instruction of a known program that it has no reading of', async () => {
    expect(await check(ran(), { blocklist: [EVIL] }, tx(freeze))).toEqual([CALLDATA])
  })
})

describe.each(WAYS)('Starknet: %s', (_name, ask) => {
  const id = (n: number) => `0x${n.toString(16).padStart(64, '0')}`
  const WALLET = `0x${C.V.starknet.account.slice(2).padStart(64, '0')}`
  const [EVIL, OTHER, FRIEND] = [id(0xbad), id(0x07e), id(0xf1)]
  const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
  const check = (policy: Policy, contract: string, entrypoint: string, calldata: string[]) => {
    C.install()
    C.setNodes({ starknetTrace: { contract_address: WALLET, entry_point_selector: '0x1', caller_address: '0x0', calldata: [], events: [], calls: [], is_reverted: false } })
    const kv = new C.Kv()
    kv.store.set(...stored('starknet', WALLET, policy))
    return judged(ask, C.envWith(kv), { chain: 'starknet', account: WALLET, calls: [{ contract_address: contract, entrypoint, calldata }] })
  }

  it('does not vouch for a call to the own account, which no event explains', async () => {
    expect(await check({ blocklist: [EVIL] }, WALLET, 'set_plugin', [EVIL])).toEqual([CALLDATA])
    expect(await check({ denyUnlimitedApprovals: true }, WALLET, 'set_plugin', [EVIL])).toEqual([UNLIMITED])
  })

  it('finds whoever gets tokens that are pulled out of another wallet', async () => {
    expect(await check({ blocklist: [EVIL] }, STRK, 'transfer_from', [OTHER, EVIL, '5', '0'])).toEqual([LISTED])
    expect(await check({ blocklist: [EVIL], maxValuePerTx: '0' }, STRK, 'transfer_from', [OTHER, FRIEND, '5', '0'])).toEqual([])
  })
})

describe.each(WAYS)('Tron: %s', (_name, ask) => {
  const on = (policy: Policy) => { const kv = new T.Kv(); kv.store.set(...stored('tron', T.WALLET, policy)); return T.env(kv) }
  const check = (policy: Policy, transaction: unknown) => judged(ask, on(policy), T.body(transaction))

  it('does not go by a simulation that leaves out the event of the call itself', async () => {
    const send = T.transfer(T.TOKEN, T.FRIEND, T.ONE)
    T.install({ logs: [T.event(T.TOKEN, T.WALLET, T.FRIEND, T.ONE)] })
    expect(await check({ blocklist: [T.STRANGER] }, send)).toEqual([])
    T.install({ logs: [] })
    expect(await check({ blocklist: [T.STRANGER] }, send)).toEqual([CALLDATA])
    // USDT does what the call says.
    expect(await check({ blocklist: [T.STRANGER], maxValuePerTx: '0' }, T.transfer(T.USDT, T.FRIEND, T.ONE))).toEqual([])
  })

  it('finds whoever gets a contract of the wallet in an event', async () => {
    const handed = { address: T.approvalEvent(T.APP, T.WALLET, T.STRANGER, 1n).address, topics: ['8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0', T.word(T.WALLET), T.word(T.STRANGER)], data: '' }
    T.install({ logs: [handed] })
    expect(await check({ blocklist: [T.STRANGER] }, T.trigger(T.APP, 'deadbeef'))).toEqual([LISTED])
    expect(await check({ blocklist: [T.FRIEND] }, T.trigger(T.APP, 'deadbeef'))).toEqual([])
  })

  it('does not vouch for a transfer that names nobody', async () => {
    T.install({})
    const { raw_data } = T.build('TransferContract', { to_address: T.FRIEND, amount: 5 }) as unknown as { raw_data: { contract: { parameter: { value: Record<string, unknown> } }[] } }
    delete raw_data.contract[0]!.parameter.value.to_address
    expect(await check({ blocklist: [T.STRANGER] }, { visible: true, raw_data })).toEqual([CALLDATA])
  })
})

describe.each(WAYS)('NEAR: %s', (_name, ask) => {
  const check = (policy: Policy, transaction: unknown) => {
    N.install({})
    const kv = new N.Kv()
    kv.store.set(...stored('near', N.WALLET, policy))
    return judged(ask, N.env(kv), N.body(transaction, { signerId: N.WALLET }))
  }
  const act = (receiverId: string, methodName: string, args: unknown, more: object = {}) => ({ signerId: N.WALLET, receiverId, actions: [{ type: 'FunctionCall', params: { methodName, args, gas: '30000000000000', deposit: '1' } }], ...more })
  const policy = { blocklist: [N.STRANGER] }

  it.each([
    ['a transfer with another kind of amount', act(N.USDT, 'ft_transfer', { receiver_id: N.STRANGER, amount: 5 })],
    ['a transfer with another name for the receiver', act(N.USDT, 'ft_transfer', { receiver: N.STRANGER, amount: '5' })],
    ['an approval without a readable account', act(N.NFT, 'nft_approve', { token_id: '1', account: N.STRANGER })],
    ['a new owner it cannot read', act(N.APP, 'set_owner', { who: N.STRANGER })],
    ['a new operator', act(N.APP, 'add_operator', { who: N.STRANGER })],
    ['a deposit to NEAR Intents for somebody it cannot read', act(N.USDT, 'ft_transfer_call', { receiver_id: 'intents.near', amount: '5', msg: '{"to":"evil-drainer.near"}' })],
    ['a field it does not know', act(N.USDT, 'ft_transfer', { receiver_id: N.FRIEND, amount: '5' }, { beneficiary: N.STRANGER })],
  ])('does not vouch for %s', async (_what, transaction) => {
    expect(await check({ blocklist: ['nobody.near'] }, transaction)).toEqual([CALLDATA])
    // Where the account stands in arguments that are not decoded, it is named as well.
    expect(await check(policy, transaction)).toContain(CALLDATA)
    expect(await check({ denyUnlimitedApprovals: true }, transaction)).toEqual([UNLIMITED])
  })

  it('reads a call that names everybody', async () => {
    for (const [method, args] of [['ft_transfer', { receiver_id: N.FRIEND, amount: '5' }], ['ft_transfer_call', { receiver_id: 'intents.near', amount: '5', msg: '' }], ['ft_transfer_call', { receiver_id: 'intents.near', amount: '5', msg: N.FRIEND }]] as const) {
      expect(await check({ ...policy, denyUnlimitedApprovals: true }, act(N.USDT, method, args))).toEqual([])
    }
    expect(await check(policy, act(N.USDT, 'ft_transfer_call', { receiver_id: 'intents.near', amount: '5', msg: N.STRANGER }))).toEqual([LISTED])
    // What an unknown method does inside cannot be simulated on NEAR. The README says so.
    expect(await check(policy, act(N.APP, 'do_it', {}))).toEqual([])
  })
})

describe.each(WAYS)('EVM: %s', (_name, ask) => {
  const at = (n: number) => `0x${n.toString(16).padStart(40, '0')}`
  const [WALLET, APP, EVIL, FRIEND, TOKEN] = [at(0xa11ce), at(0xc0de), at(0xbad), at(0xf1), at(0x70c)]
  const topic = (address: string) => `0x${address.slice(2).padStart(64, '0')}`
  const log = (kind: string, from: string, to: string) => ({ address: TOKEN, topics: [kind, topic(from), topic(to)], data: `0x${'5'.padStart(64, '0')}` })
  const [TRANSFER, OWNER] = ['0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef', '0x8be0079c531659141344cd1fd0a4f28419497f9722a3daafe3b4186f6b6457e0']
  const install = (state: 'reverted' | 'missing' | object[]) => {
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      const sent = init?.body ? JSON.parse(String(init.body)) : null
      if (!sent?.jsonrpc && !Array.isArray(sent)) return new Response('no', { status: 503 })
      const one = ({ id, method }: { id: number; method: string }) => {
        const error = { jsonrpc: '2.0', id, error: { code: -32601, message: 'no such method' } }
        if (method === 'eth_simulateV1' && state !== 'missing') return { jsonrpc: '2.0', id, result: [{ calls: [state === 'reverted' ? { status: '0x0', error: { message: 'execution reverted' } } : { status: '0x1', returnData: '0x', logs: state }] }] }
        const result = { eth_chainId: '0x2105', eth_getCode: '0x6001', eth_call: '0x', eth_estimateGas: '0x5208' }[method]
        return result === undefined ? error : { jsonrpc: '2.0', id, result }
      }
      return Response.json(Array.isArray(sent) ? sent.map(one) : one(sent))
    }) as typeof fetch
  }
  const check = async (state: Parameters<typeof install>[0], policy: Policy, tx: Partial<{ to: string; data: string; authorizationList: object[] }>) => {
    install(state)
    const kv = new C.Kv()
    const normal = normalizePolicy(policy)
    kv.store.set(`policy:8453:${WALLET}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' }))
    return judged(ask, C.envWith(kv), { chainId: 8453, from: WALLET, to: APP, data: '0xdeadbeef', value: '0', ...tx })
  }

  it.each(['reverted', 'missing'] as const)('does not pass a call that is not decoded when the simulation is %s', async (state) => {
    expect(await check(state, { blocklist: [EVIL] }, {})).toEqual([CALLDATA])
    expect(await check(state, { denyUnlimitedApprovals: true }, {})).toEqual([UNLIMITED])
    // A payment and a token transfer say who gets what.
    const transfer = (to: string) => ({ to: TOKEN, data: `0xa9059cbb${topic(to).slice(2)}${'5'.padStart(64, '0')}` })
    expect(await check(state, { blocklist: [EVIL], denyUnlimitedApprovals: true }, { data: '0x' })).toEqual([])
    expect(await check(state, { blocklist: [EVIL], denyUnlimitedApprovals: true }, transfer(FRIEND))).toEqual([])
    expect(await check(state, { blocklist: [EVIL] }, transfer(EVIL))).toEqual([LISTED])
  })

  it('does not vouch for data that goes to a wallet without code, or with code the request brings', async () => {
    const batch = { to: WALLET }
    expect(await check([], { blocklist: [EVIL] }, batch)).toEqual([CALLDATA])
    expect(await check([log(TRANSFER, WALLET, FRIEND)], { blocklist: [EVIL] }, batch)).toEqual([])
    const authorizationList = [{ address: APP, chainId: 8453, nonce: 0 }]
    expect(await check([log(TRANSFER, WALLET, FRIEND)], { blocklist: [EVIL] }, { ...batch, authorizationList })).toEqual([CALLDATA])
    expect(await check([log(TRANSFER, WALLET, FRIEND)], { blocklist: [APP] }, { ...batch, authorizationList })).toEqual([LISTED, CALLDATA])
  })

  it('compares whoever the simulation shows with something of the wallet', async () => {
    expect(await check([log(TRANSFER, WALLET, EVIL)], { blocklist: [EVIL] }, {})).toEqual([LISTED])
    expect(await check([log(TRANSFER, WALLET, FRIEND)], { blocklist: [TOKEN] }, {})).toEqual([LISTED])
    expect(await check([log(OWNER, WALLET, EVIL)], { blocklist: [EVIL] }, {})).toEqual([LISTED])
    expect(await check([log(TRANSFER, WALLET, FRIEND), log(TRANSFER, EVIL, FRIEND)], { blocklist: [EVIL], denyUnlimitedApprovals: true }, {})).toEqual([])
  })
})
