import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildChainRevokes, listChainApprovals } from '../../api/src/chainapprovals'
import { envWith, install, Kv, restore, setNodes } from '../../api/test/chain-harness'
import { resetChainWalletsForTests } from '../src/chainwallets'
import { renderRevoke, runRevokes } from '../src/revoke'
import { acceptTerms, resetTermsForTests } from '../src/terms'
import { fakeDocument, Node } from './fakedom'

/** The revoke page with what the real API makes of the mock NEAR node, and injected wallets that wait for an answer. */
const KEYS = ['11111111111111111111111111111112', '11111111111111111111111111111113', '11111111111111111111111111111114'].map((key) => `ed25519:${key}`)
const EVM = `0x${'a1'.repeat(20)}`
class Page extends EventTarget {
  ethereum?: object
  location = { origin: 'https://custosprotocol.com' }
  confirm = () => true
  postMessage(): void {}
}
/** Every prompt of the wallet, and how the user answers it. */
let prompts: { answer: () => void; refuse: (err: unknown) => void }[]
let page: Page
let root: Node
let close: () => void

beforeEach(async () => {
  resetTermsForTests()
  resetChainWalletsForTests()
  prompts = []
  root = new Node('main')
  page = new Page()
  vi.stubGlobal('window', page)
  vi.stubGlobal('document', fakeDocument)
  const kv = new Kv()
  install()
  setNodes({ near: KEYS.map((public_key) => ({ public_key, access_key: { nonce: 1, permission: { FunctionCall: { allowance: '5', method_names: [], receiver_id: 'app.near' } } } })) })
  const nodes = globalThis.fetch
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.endsWith('/approvals/revoke')) return Response.json(await buildChainRevokes(envWith(kv), 'near', 'alice.near', (JSON.parse(String(init?.body)) as { items: string[] }).items))
    if (url.includes('/approvals/near/')) return Response.json(await listChainApprovals(envWith(kv), 'near', 'alice.near'))
    if (url.includes('/approvals/56/')) return Response.json(evmList)
    return nodes(input, init)
  }) as typeof fetch
  acceptTerms()
})
const evmRow = (n: string) => ({ kind: 'erc20', token: `0x${n.repeat(40)}`, spender: `0x${'c'.repeat(40)}`, allowance: '5', unlimited: false, risk: 'high', reasons: [] })
const evmList = { owner: EVM, chainId: 56, approvals: ['1', '2', '3'].map(evmRow), summary: { total: 3, risky: 3 }, sources: { goplus: 'ok', rpc: 'ok', registry: 'ok' }, partial: false, notes: [], updatedAt: 'x', killSwitch: { count: 3, items: [] } }

/** Opens the page, connects, lists three permissions and starts to revoke all of them. */
async function startNear(): Promise<void> {
  close = renderRevoke(root as unknown as HTMLElement)
  click('NEAR')
  page.dispatchEvent(Object.assign(new Event('near-wallet-injected'), {
    detail: {
      manifest: { id: 'x', name: 'Test wallet' }, signIn: async () => [{ accountId: 'alice.near' }], signMessage: async () => ({}),
      signAndSendTransaction: () => new Promise((resolve, reject) => prompts.push({ answer: () => resolve({ transaction: { hash: `hash${prompts.length}` } }), refuse: reject })),
    },
  }))
  click('Connect Test wallet')
  await vi.waitFor(() => expect(root.textContent).toContain('Connected:'))
  click('List permissions')
  await vi.waitFor(() => expect(button('Revoke all (3)')).toBeDefined())
  click('Revoke all (3)')
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
}
afterEach(() => {
  close()
  restore()
  vi.unstubAllGlobals()
})

const button = (text: string) => root.all().find((node) => node.tag === 'button' && node.textContent === text)
const click = (text: string) => {
  const found = button(text)
  if (!found) throw new Error(`no button ${text}: ${root.all().filter((node) => node.tag === 'button').map((node) => node.textContent).join(', ')}`)
  found.dispatchEvent(new Event('click'))
}
/** Long enough for a next prompt to open, if there is one. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50))

describe('a bulk run on the page', () => {
  beforeEach(startNear)

  it('asks for one after the other while the page stays', async () => {
    for (const count of [1, 2, 3]) {
      await vi.waitFor(() => expect(prompts).toHaveLength(count))
      prompts[count - 1]!.answer()
    }
    await vi.waitFor(() => expect(root.textContent.match(/Sent by your wallet/g)).toHaveLength(3))
  })

  it.each([['another chain is picked', () => click('Sui')], ['an EVM chain is picked', () => click('Base')], ['the page is left', () => close()]])('opens no more prompts once %s', async (_name, leave) => {
    leave()
    prompts[0]!.answer()
    await settle()
    expect(prompts).toHaveLength(1)
  })

  it('also not after a prompt that failed for another reason', async () => {
    click('Sui')
    prompts[0]!.refuse(new Error('Transaction failed'))
    await settle()
    expect(prompts).toHaveLength(1)
  })

  it.each(['Reject request', 'User disapproved requested methods'])('stops when the wallet only says: %s', async (text) => {
    prompts[0]!.refuse(new Error(text))
    await vi.waitFor(() => expect(root.textContent).toContain('Skipped'))
    await settle()
    expect(prompts).toHaveLength(1)
    expect(root.textContent).toContain('Rejected in wallet. Nothing was sent.')
  })

  it('stops when the wallet only says that the approval was denied, and goes on after a failure of the chain', async () => {
    prompts[0]!.refuse(new Error('Transaction rejected: nonce too low'))
    await vi.waitFor(() => expect(prompts).toHaveLength(2))
    prompts[1]!.refuse(new Error('Approval Denied'))
    await vi.waitFor(() => expect(root.textContent).toContain('Skipped'))
    await settle()
    expect(prompts).toHaveLength(2)
    expect(root.textContent).toContain('Rejected in wallet. Nothing was sent.')
  })
})

it('stops on an EVM chain too once another chain is picked', async () => {
  page.ethereum = {
    request: async ({ method }: { method: string }) => {
      if (method === 'eth_chainId') return '0x38'
      if (method !== 'eth_sendTransaction') return [EVM]
      return new Promise((_, reject) => prompts.push({ answer: () => undefined, refuse: reject }))
    },
  }
  close = renderRevoke(root as unknown as HTMLElement)
  click('Connect Browser wallet')
  await vi.waitFor(() => expect(root.all().some((node) => node.value.toLowerCase() === EVM)).toBe(true))
  click('List approvals')
  await vi.waitFor(() => expect(root.all().some((node) => node.textContent.startsWith('Revoke all'))).toBe(true))
  const all = root.all().find((node) => node.tag === 'button' && /^Revoke all(?! risky)/.test(node.textContent))!
  all.dispatchEvent(new Event('click'))
  await vi.waitFor(() => expect(prompts).toHaveLength(1))
  // A failure alone lets it go on.
  prompts[0]!.refuse(new Error('insufficient funds'))
  await vi.waitFor(() => expect(prompts).toHaveLength(2))
  click('Sui')
  prompts[1]!.refuse(new Error('insufficient funds'))
  await settle()
  expect(prompts).toHaveLength(2)
})

it('a run that is over sends nothing more and marks the rest as skipped', async () => {
  const [sent, states]: [number[], string[][]] = [[], [[], [], []]]
  const { stopped } = await runRevokes([1, 2, 3], async (item) => { sent.push(item); return 'x' }, async () => 'confirmed', (index, state) => { states[index]!.push(state.status) }, () => sent.length === 1)
  expect({ stopped, sent, states }).toEqual({ stopped: true, sent: [1], states: [['waiting', 'sent', 'confirmed'], ['skipped'], ['skipped']] })
})
