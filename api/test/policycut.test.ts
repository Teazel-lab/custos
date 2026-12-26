import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { handle } from '../src/index'
import { normalizePolicy, policyHash } from '../src/policy'
import type { NonEvmChain } from '../src/policychain'
import { resetStellarRpcCache } from '../src/stellar/rpc'
import { resetTronRpcCache } from '../src/tron/rpc'
import type { AppEnv, CheckResponse } from '../src/types'
import * as S from './stellar-harness'
import * as T from './tron-harness'

/**
 * A contract chooses how many events it writes and whether it fails, so whatever it can keep out of a simulation has to count
 * against it. Every request goes through POST /check and through the hosted MCP tool, on the mock nodes of each chain.
 */
const original = globalThis.fetch
beforeEach(() => {
  resetTronRpcCache()
  resetStellarRpcCache()
})
afterEach(() => {
  globalThis.fetch = original
})

type Answer = CheckResponse & { coverage: { simulation: string } }
interface Case {
  /** The same call, with these events in front of the drain, or with a simulation that does not run. */
  install(padding: number | 'reverted' | 'down', drain?: 'transfer' | 'approval' | 'none'): void
  wallet: string
  thief: string
  app: string
  /** Everything the call names. */
  named: string[]
  env(policy: Record<string, unknown>): AppEnv
  body: object
  /** What a failed simulation is called on this chain. */
  reverted: string
}
const stored = (chain: NonEvmChain, wallet: string, policy: Record<string, unknown>): [string, string] => {
  const normal = normalizePolicy(policy, chain)
  return [`policy:${chain}:${wallet}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' })]
}

const moon = S.event(S.TOKEN, [S.val.symbol('approve'), S.val.address(S.WALLET), S.val.address(S.STRANGER)], S.val.vec([S.val.i128(2n ** 126n), S.val.u32(S.LEDGER + 5)]))
const noise = S.event(S.APP, [S.val.symbol('noise')], S.val.void())
const CASES: Record<'tron' | 'stellar', Case> = {
  tron: {
    install(padding, drain = 'transfer') {
      const effect = { transfer: [T.event(T.USDT, T.WALLET, T.STRANGER, 5n * T.ONE)], approval: [T.approvalEvent(T.USDT, T.WALLET, T.STRANGER, T.MAX)], none: [] }[drain]
      if (padding === 'down') T.install({ simulationDown: true })
      else if (padding === 'reverted') T.install({ simulation: { result: { result: true, message: '5245564552' }, constant_result: [''], transaction: { ret: [{ ret: 'FAILED' }] } } })
      else T.install({ logs: [...new Array<unknown>(padding).fill({ address: '12'.repeat(20), topics: ['ab'.repeat(32)], data: '' }), ...effect] })
    },
    wallet: T.WALLET, thief: T.STRANGER, app: T.APP, named: [T.APP], reverted: 'reverted',
    env: (policy) => { const kv = new T.Kv(); kv.store.set(...stored('tron', T.WALLET, policy)); return T.env(kv) },
    body: T.body(T.trigger(T.APP, 'deadbeef')),
  },
  stellar: {
    install(padding, drain = 'transfer') {
      const effect = { transfer: [S.moved(S.USDC_CONTRACT, S.WALLET, S.STRANGER, 5n * S.ONE, S.USDC)], approval: [moon], none: [] }[drain]
      if (padding === 'down') S.install({ down: ['simulateTransaction'] })
      else if (padding === 'reverted') S.install({ simulation: { error: 'HostError: Error(Contract, #1)' } })
      else S.install({ simulation: { events: [...new Array<string>(padding).fill(noise), ...effect] } })
    },
    wallet: S.WALLET, thief: S.STRANGER, app: S.APP, named: [S.APP], reverted: 'failed',
    env: (policy) => { const kv = new S.Kv(); kv.store.set(...stored('stellar', S.WALLET, policy)); return S.env(kv) },
    body: S.body(S.b64(S.envelope(S.tx([S.op.host(S.invoke(S.APP, 'run', []))], { resources: S.sorobanData() })))),
  },
}

const post = (path: string, body: unknown) => new Request(`https://api.test${path}`, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify(body) })
const viaApi = async (env: AppEnv, body: object): Promise<Answer> => {
  const response = await handle(post('/check', body), env)
  expect(response.status, await response.clone().text()).toBe(200)
  return (await response.json()) as Answer
}
const viaMcp = async (env: AppEnv, body: object): Promise<Answer> =>
  ((await (await handle(post('/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: body } }), env)).json()) as { result: { structuredContent: Answer } }).result.structuredContent
const WAYS = [['POST /check', viaApi], ['hosted custos_check', viaMcp]] as const
const policyCodes = (out: CheckResponse) => out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))

describe.each(Object.keys(CASES) as (keyof typeof CASES)[])('a call to an unknown contract on %s', (chain) => {
  const { install, wallet, thief, named, env, body, reverted } = CASES[chain]

  it.each(WAYS)('with a simulation that was read in full, names the recipient: %s', async (_name, ask) => {
    install(5)
    expect(policyCodes(await ask(env({ blocklist: [thief] }), body))).toEqual(['POLICY_BLOCKLISTED'])
    install(5, 'approval')
    expect(policyCodes(await ask(env({ denyUnlimitedApprovals: true }), body))).toEqual(['POLICY_UNLIMITED_APPROVAL'])
    // Nothing is held against a call that shows everything.
    install(5, 'none')
    expect(policyCodes(await ask(env({ blocklist: [thief], maxValuePerTx: '1', dailyCap: '1', denyUnlimitedApprovals: true }), body))).toEqual([])
  })

  it.each(WAYS)('with 600 padding events in front of the drain, is danger for every rule: %s', async (_name, ask) => {
    for (const [policy, expected] of [
      [{ blocklist: [thief] }, ['POLICY_UNVERIFIED_CALLDATA']],
      [{ allowlist: named }, ['POLICY_UNVERIFIED_CALLDATA']],
      [{ maxValuePerTx: '1000000000' }, ['POLICY_UNVERIFIED_VALUE']],
      [{ dailyCap: '1000000000' }, ['POLICY_UNVERIFIED_VALUE']],
      [{ denyUnlimitedApprovals: true }, ['POLICY_UNLIMITED_APPROVAL']],
    ] as [Record<string, unknown>, string[]][]) {
      for (const drain of ['transfer', 'approval'] as const) {
        install(600, drain)
        const out = await ask(env(policy), body)
        expect({ verdict: out.verdict, complete: out.complete, applied: out.policy?.applied, codes: policyCodes(out) }, JSON.stringify(policy)).toEqual({ verdict: 'danger', complete: false, applied: true, codes: expected })
      }
    }
  })

  it('says in the coverage that the simulation was cut, and reads what comes before the cut', async () => {
    install(499)
    const whole = await viaApi(env({ blocklist: [wallet] }), body)
    expect(whole.coverage.simulation).toBe('ok')
    expect(whole.simulation.assetChanges).toContainEqual(expect.objectContaining({ from: wallet, to: thief }))
    install(500)
    const cut = await viaApi(env({ blocklist: [wallet] }), body)
    expect(cut).toMatchObject({ complete: false, coverage: { simulation: 'partial' } })
    expect(cut.verdict).not.toBe('safe')
    expect(cut.reasons.map((item) => item.code)).toContain('token_data_unavailable')
    expect(cut.simulation.assetChanges).toEqual([])
  })

  it.each([['fails', 'reverted'], ['is missing', 'down']] as const)('with a simulation that %s, does not pass a blocklist alone', async (_name, state) => {
    for (const [policy, expected] of [[{ blocklist: [thief] }, ['POLICY_UNVERIFIED_CALLDATA']], [{ denyUnlimitedApprovals: true }, ['POLICY_UNLIMITED_APPROVAL']]] as [Record<string, unknown>, string[]][]) {
      install(state)
      const out = await viaApi(env(policy), body)
      expect(out.coverage.simulation).toBe(state === 'down' ? 'unavailable' : reverted)
      expect({ verdict: out.verdict, codes: policyCodes(out) }).toEqual({ verdict: 'danger', codes: expected })
    }
  })
})

describe('a call that does what it says needs no simulation for a blocklist', () => {
  it('Tron: a transfer of USDT, but not one of a token nobody knows', async () => {
    const { env, install } = CASES.tron
    for (const state of ['reverted', 'down'] as const) {
      install(state)
      expect(policyCodes(await viaApi(env({ blocklist: [T.STRANGER], maxValuePerTx: '1' }), T.body(T.transfer(T.USDT, T.FRIEND, T.ONE))))).toEqual([])
      expect(policyCodes(await viaApi(env({ blocklist: [T.FRIEND] }), T.body(T.transfer(T.USDT, T.FRIEND, T.ONE))))).toEqual(['POLICY_BLOCKLISTED'])
      expect(policyCodes(await viaApi(env({ blocklist: [T.STRANGER] }), T.body(T.transfer(T.TOKEN, T.FRIEND, T.ONE))))).toEqual(['POLICY_UNVERIFIED_CALLDATA'])
    }
  })

  it('Stellar: a transfer of USDC, but not one of a token nobody knows', async () => {
    const { env, install } = CASES.stellar
    const send = (contract: string) => S.body(S.b64(S.envelope(S.tx([S.op.host(S.invoke(contract, 'transfer', [S.val.address(S.WALLET), S.val.address(S.FRIEND), S.val.i128(S.ONE)]))], { resources: S.sorobanData() }))))
    for (const state of ['reverted', 'down'] as const) {
      install(state)
      expect(policyCodes(await viaApi(env({ blocklist: [S.STRANGER], maxValuePerTx: '1' }), send(S.USDC_CONTRACT)))).toEqual([])
      expect(policyCodes(await viaApi(env({ blocklist: [S.FRIEND] }), send(S.USDC_CONTRACT)))).toEqual(['POLICY_BLOCKLISTED'])
      expect(policyCodes(await viaApi(env({ blocklist: [S.STRANGER], maxValuePerTx: '1' }), send(S.TOKEN)))).toEqual(['POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNVERIFIED_VALUE'])
    }
  })
})

it('Stellar: what comes in before the cut makes up for nothing', async () => {
  const given = S.moved(S.XLM_CONTRACT, S.WALLET, S.APP, 90n * S.ONE)
  const back = S.moved(S.XLM_CONTRACT, S.APP, S.WALLET, 90n * S.ONE)
  const run = async (padding: number) => {
    S.install({ simulation: { events: [given, back, ...new Array<string>(padding).fill(noise)] } })
    return viaApi(S.env(), CASES.stellar.body)
  }
  expect((await run(5)).simulation.assetChanges.filter((item) => item.from === S.WALLET)).toEqual([])
  const cut = await run(600)
  expect(cut.simulation.assetChanges).toContainEqual(expect.objectContaining({ from: S.WALLET, amount: String(90n * S.ONE) }))
  expect(cut.verdict).toBe('danger')
})
