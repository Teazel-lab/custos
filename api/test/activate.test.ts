import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ACTIVATE_DESCRIPTION, ACTIVATE_OPTIONS, ACTIVATE_SAFETY, ACTIVATE_TX, ACTIVATION_HINT, activation, HINT_MS, resetHints } from '../src/activate'
import { CHECK_COUNT, HUB_56, IS_PROTECTED } from '../src/hub'
import { handle } from '../src/index'
import { AGENT_ID_56, BALANCE_OF, NEXT_STEP } from '../src/status'
import type { AppEnv } from '../src/types'

const WALLET = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const TO = '0x0000000000000000000000000000000000000002'
const ADDRESS_ERROR = 'Address must be a 20-byte hex string.'

type Read = bigint | 'short' | 'http' | 'hang'

interface Chain {
  chainId: string
  balance: Read
  latch: Read
  checks: Read
  handle: () => Response | Promise<Response>
  /** Selectors read on the hub or on Agent ID. */
  reads: string[]
}

const original = globalThis.fetch
let node: Chain
let puts: string[]

beforeEach(() => {
  resetHints()
  puts = []
  node = { chainId: '0x38', balance: 1n, latch: 0n, checks: 0n, handle: () => Response.json({ handle: 'teazel' }), reads: [] }
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url.startsWith('https://agentid.prd.space.id/v1/addresses/')) return node.handle()
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url.startsWith('https://api.gopluslabs.io/')) return Response.json({ code: 1, result: {} })
    if (url.startsWith('https://api.honeypot.is/')) {
      return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    }
    if (!/^https:\/\/rpc(56|97|8453)\.test$/.test(url)) throw new Error(`unexpected url ${url}`)
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: never[] }
    if (method === 'eth_chainId') return ok(url.includes('rpc56') ? node.chainId : url.includes('rpc97') ? '0x61' : '0x2105')
    if (method === 'eth_getCode') return ok('0x')
    if (method === 'eth_estimateGas') return ok('0x5208')
    if (method === 'eth_simulateV1') return ok([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
    const { to, data } = params[0] as { to: string; data: string }
    const read = to === AGENT_ID_56 && data.startsWith(BALANCE_OF) ? node.balance
      : to === HUB_56 && data.startsWith(IS_PROTECTED) ? node.latch
      : to === HUB_56 && data.startsWith(CHECK_COUNT) ? node.checks
      : undefined
    if (read === undefined) return ok('0x' + '0'.repeat(64 * 5))
    expect(url).toBe('https://rpc56.test')
    expect(data.slice(10)).toBe(WALLET.slice(2).padStart(64, '0'))
    node.reads.push(data.slice(0, 10))
    if (read === 'short') return ok('0x')
    if (read === 'http') return new Response('secret upstream detail', { status: 503 })
    if (read === 'hang') return new Promise<Response>(() => {})
    return ok('0x' + read.toString(16).padStart(64, '0'))
  }
})

afterEach(() => {
  globalThis.fetch = original
  vi.useRealTimers()
})

function ok(result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id: 1, result })
}

function testEnv(extra: Partial<AppEnv> = {}): AppEnv {
  return {
    CACHE: { async get() { return null }, async put(key) { puts.push(key) }, async delete() {} },
    CHECK_LIMIT: { async limit() { return { success: true } } },
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: 'https://rpc56.test',
    RPC_URL_97: 'https://rpc97.test',
    RPC_URL_8453: 'https://rpc8453.test',
    ...extra,
  }
}

function status(address: string, env = testEnv(), init?: RequestInit): Promise<Response> {
  return handle(new Request(`https://custos.test/status/${address}`, init), env)
}

interface ToolResult { isError?: boolean; content: { text: string }[]; structuredContent: Record<string, any> }

async function call(name: string, args: unknown, env = testEnv()): Promise<ToolResult> {
  const response = await handle(new Request('https://custos.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  }), env)
  return (await response.json() as { result: ToolResult }).result
}

describe('GET /status/:address', () => {
  it('reads Agent ID, the hub, and the handle', async () => {
    node.checks = 4n
    const response = await status(WALLET.toUpperCase().replace('0X', '0x'))
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.json()).toEqual({
      address: WALLET,
      chainId: 56,
      hasAgentId: true,
      handle: 'teazel.ai',
      isProtected: false,
      checkCount: 4,
      degraded: false,
      nextStep: NEXT_STEP.ready,
    })
    expect(puts.every((key) => key.startsWith('rpc-chain:'))).toBe(true)
  })

  it('picks the next step, and protection outlives the token', async () => {
    const step = async (change: Partial<Chain>) => {
      Object.assign(node, change)
      return (await (await status(WALLET)).json() as { nextStep: string }).nextStep
    }
    expect(await step({ latch: 1n })).toBe(NEXT_STEP.protected)
    expect(await step({ balance: 0n })).toBe(NEXT_STEP.protected)
    expect(await step({ latch: 0n })).toBe(NEXT_STEP.needsAgentId)
    expect(await step({ latch: 'short' })).toBe(NEXT_STEP.unknown)
    expect(await step({ latch: 0n, balance: 'http' })).toBe(NEXT_STEP.unknown)
    expect(await step({ latch: 1n })).toBe(NEXT_STEP.protected)
  })

  it('reports a failed read as null and degraded, one value at a time', async () => {
    for (const [key, field] of [['balance', 'hasAgentId'], ['latch', 'isProtected'], ['checks', 'checkCount']] as const) {
      for (const failure of ['short', 'http'] as const) {
        const before = node[key]
        node[key] = failure
        const text = await (await status(WALLET)).text()
        const body = JSON.parse(text) as Record<string, unknown>
        expect(body[field]).toBeNull()
        expect(body.degraded).toBe(true)
        expect(['hasAgentId', 'isProtected', 'checkCount'].filter((name) => body[name] === null)).toEqual([field])
        expect(text).not.toContain('secret')
        node[key] = before
      }
    }
    node.latch = 2n
    expect(await (await status(WALLET)).json()).toMatchObject({ isProtected: null, degraded: true })
  })

  it('does not trust an RPC that answers for another chain', async () => {
    node.chainId = '0x61'
    expect(await (await status(WALLET)).json()).toMatchObject({
      hasAgentId: null, isProtected: null, checkCount: null, degraded: true, nextStep: NEXT_STEP.unknown,
    })
    expect(node.reads).toEqual([])
  })

  it('answers when an RPC read never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    node.latch = 'hang'
    const pending = status(WALLET)
    // The URL hash before the reads is real async work that fake time does not wait for.
    while (node.reads.length < 3) await new Promise((resolve) => setImmediate(resolve))
    await vi.advanceTimersByTimeAsync(5_000)
    expect(await (await pending).json()).toMatchObject({ hasAgentId: true, isProtected: null, degraded: true })
  })

  it('keeps a missing handle out of degraded', async () => {
    for (const fail of [() => new Response('', { status: 500 }), () => { throw new Error('down') }]) {
      node.handle = fail
      expect(await (await status(WALLET)).json()).toMatchObject({ handle: null, degraded: false })
    }
  })

  it('rejects a bad address with 400 and other methods with 404', async () => {
    for (const bad of ['', '0x1', WALLET.slice(2), `${WALLET}0`, `${WALLET}/x`, WALLET.replace('0x', '0X'), '0x' + 'g'.repeat(40)]) {
      const response = await status(bad)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({ error: ADDRESS_ERROR })
    }
    expect((await status('0x' + '0'.repeat(40))).status).toBe(400)
    expect((await status(WALLET, testEnv(), { method: 'POST' })).status).toBe(404)
    expect(node.reads).toEqual([])
  })

  it('uses the read-only limit and the site CORS rules', async () => {
    const deny = { async limit() { return { success: false } } }
    const limited = await status(WALLET, testEnv({ STATS_LIMIT: deny }))
    expect(limited.status).toBe(429)
    expect(await limited.json()).toEqual({ error: 'Rate limit exceeded.' })
    expect((await status(WALLET, testEnv({ CHECK_LIMIT: deny }))).status).toBe(429)
    expect(node.reads).toEqual([])
    const origin = async (value: string) =>
      (await status(WALLET, testEnv(), { headers: { Origin: value } })).headers.get('Access-Control-Allow-Origin')
    expect(await origin('https://custosprotocol.com')).toBe('https://custosprotocol.com')
    expect(await origin('https://evil.example')).toBeNull()
  })
})

describe('custos_status', () => {
  it('returns the same body as GET /status', async () => {
    const result = await call('custos_status', { address: WALLET })
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toEqual(await (await status(WALLET)).json())
    expect(JSON.parse(result.content[0]!.text)).toEqual(result.structuredContent)
  })

  it('rejects a missing or bad address, an extra field, and a key', async () => {
    for (const args of [{}, { address: '0x1' }, { address: 7 }]) {
      expect(await call('custos_status', args)).toMatchObject({ isError: true, content: [{ text: ADDRESS_ERROR }] })
    }
    expect((await call('custos_status', { address: WALLET, chainId: 56 })).content[0]?.text).toBe('Unknown field chainId.')
    expect((await call('custos_status', { address: WALLET, seed: 'x' })).content[0]?.text).toContain('does not accept keys')
    expect(node.reads).toEqual([])
  })
})

describe('custos_activate', () => {
  it('asks for the address and returns no payload without one', async () => {
    const { structuredContent: body } = await call('custos_activate', {})
    expect(Object.keys(body).sort()).toEqual(['activated', 'instructions', 'message', 'safety'])
    expect(body.activated).toBeNull()
    expect(body.instructions).toMatch(/Do not stall.*connected with.*ask for it now.*call custos_activate once more/)
    expect(node.reads).toEqual([])
  })

  it('returns the exact payload and both paths for a wallet that can activate', async () => {
    const { structuredContent: body } = await call('custos_activate', { address: WALLET })
    expect(body.transaction).toEqual({
      chainId: 56,
      to: '0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945',
      data: '0x0f15f4c0',
      value: '0x0',
    })
    expect(ACTIVATE_TX.to.toLowerCase()).toBe(HUB_56)
    expect(body.options.agenticWallet.preview).toBe(
      'baw contract-call preview --binanceChainId 56 --from <agentic-wallet-address> --to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 --value 0 --inputData 0x0f15f4c0 --json',
    )
    expect(body.options.agenticWallet.execute).toBe('baw contract-call execute --requestId <requestId from preview> --json')
    expect(body.options.agenticWallet.instructions).toContain('Developer mode must be enabled in the Binance app')
    expect(body.options.agenticWallet.instructions).toContain('--from is the Agentic Wallet address')
    expect(body.options.agenticWallet.instructions).toContain('explicit yes')
    expect(body.options.browser.url).toBe('https://custosprotocol.com/activate')
    expect(body.safety).toBe(ACTIVATE_SAFETY)
    expect(body.safety).toMatch(/never collects keys or seeds and never signs.*explicit yes.*Never bundle/)
  })

  it('says execute may submit at once, and never that the Binance app will confirm', async () => {
    const { structuredContent: body } = await call('custos_activate', { address: WALLET })
    const texts = [ACTIVATE_DESCRIPTION, ACTIVATE_SAFETY, ACTIVATE_OPTIONS.agenticWallet.instructions, body.instructions as string]
    for (const text of texts) {
      expect(text).toContain(
        "`execute` may submit the transaction immediately — the user's explicit yes to the preview is the final approval; the Binance app may also ask them to confirm.",
      )
      expect(text).toMatch(/Never run execute without/)
      expect(text).not.toMatch(/confirms? in the Binance app|must confirm|own wallet/)
    }
    for (const text of [ACTIVATE_DESCRIPTION, activation().instructions]) {
      expect(text).toContain("This call is read-only; follow the client's normal approval rules.")
      expect(text).not.toMatch(/ask(ing)? (for )?permission/)
    }
  })

  it('checks the activate() transaction before the preview', async () => {
    const { structuredContent: body } = await call('custos_activate', { address: WALLET })
    expect(body.instructions).toMatch(
      /custos_check on the activate\(\) transaction: chainId 56, from their address, to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945, data 0x0f15f4c0, value 0x0\..*options\.agenticWallet\.preview.*explicit yes.*options\.agenticWallet\.execute/,
    )
    node.reads = []
    const check = await call('custos_check', { ...body.transaction, from: WALLET })
    expect(check.isError).toBeUndefined()
    expect(check.structuredContent.verdict).toBeTypeOf('string')
    expect(check.structuredContent).not.toHaveProperty('activationHint')
    expect(node.reads).toEqual([])
  })

  it('reports an activated wallet without a payload', async () => {
    node.latch = 1n
    node.checks = 3n
    const { structuredContent: body } = await call('custos_activate', { address: WALLET })
    expect(body).toMatchObject({ activated: true, status: { handle: 'teazel.ai', checkCount: 3 } })
    expect(body.instructions).toContain('already activated')
    expect(body).not.toHaveProperty('transaction')
    expect(body).not.toHaveProperty('options')
  })

  it('says whether the wallet can send it', async () => {
    const run = async () => (await call('custos_activate', { address: WALLET })).structuredContent
    const ready = await run()
    expect(ready).toMatchObject({ activated: false, transaction: ACTIVATE_TX, message: expect.stringContaining('can activate') })
    expect(ready.instructions).toMatch(/preview.*explicit yes to that preview\. Never run execute without it.*custosprotocol\.com\/activate/)
    node.balance = 0n
    const none = await run()
    expect(none).toMatchObject({
      activated: false,
      message: expect.stringContaining('no Binance Agent ID'),
      instructions: expect.stringContaining('Do not preview or execute'),
    })
    expect(none).not.toHaveProperty('transaction')
    expect(none).not.toHaveProperty('options')
    for (const change of [{ balance: 1n, latch: 'http' }, { balance: 'http', latch: 0n }, { balance: 0n, latch: 'http' }] as const) {
      Object.assign(node, change)
      const unknown = await run()
      expect(unknown).toMatchObject({ status: { degraded: true }, message: expect.stringContaining('not known') })
      expect(unknown.instructions).toMatch(/Retry custos_activate once.*stop and tell the user/)
      expect(unknown).not.toHaveProperty('transaction')
      expect(unknown).not.toHaveProperty('options')
    }
  })

  it('does not accept a key or a seed', async () => {
    for (const field of ['privateKey', 'private_key', 'seed', 'mnemonic', 'secret', 'seedPhrase', 'keystore', 'password']) {
      const result = await call('custos_activate', { address: WALLET, [field]: 'hunter2 words' })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(JSON.stringify(result)).not.toContain('hunter2')
    }
    const key = '0x' + 'ab'.repeat(32)
    const result = await call('custos_activate', { address: key })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain(key)
    expect(node.reads).toEqual([])
  })

  it('rejects a bad address and an extra field', async () => {
    for (const address of ['0x1', null, '0x' + '0'.repeat(40)]) {
      const result = await call('custos_activate', { address })
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
    }
    expect((await call('custos_activate', { to: TO })).content[0]?.text).toBe('Unknown field to.')
  })
})

describe('MCP_LIMIT', () => {
  it('denies custos_status and custos_activate with a message of their own', async () => {
    let calls = 0
    const env = testEnv({ MCP_LIMIT: { async limit() { calls += 1; return { success: false } } } })
    for (const name of ['custos_status', 'custos_activate']) {
      const result = await call(name, { address: WALLET }, env)
      expect(result.isError).toBe(true)
      expect(result.structuredContent).toBeUndefined()
      expect(result.content[0]?.text).toMatch(new RegExp(`^Rate limit exceeded\\..*retry ${name} once, then stop and tell the user`))
      expect(result.content[0]?.text).not.toContain('custos_check')
    }
    expect(calls).toBe(2)
    expect(node.reads).toEqual([])
  })
})

describe('custos_check activation hint', () => {
  const tx = { chainId: 56, from: WALLET, to: TO, data: '0x', value: '0' }

  it('adds one field and leaves the verdict alone', async () => {
    const hinted = (await call('custos_check', tx)).structuredContent
    expect(hinted.activationHint).toBe(ACTIVATION_HINT)
    expect(ACTIVATION_HINT).toContain('custos_activate')
    resetHints()
    node.latch = 1n
    const plain = (await call('custos_check', tx)).structuredContent
    expect(plain).not.toHaveProperty('activationHint')
    const { activationHint, ...rest } = hinted
    expect(rest).toEqual(plain)
  })

  it('needs both reads to answer', async () => {
    const cases: Array<[Read, Read]> = [[0n, 0n], [1n, 1n], ['short', 0n], [1n, 'short'], ['http', 'http'], [1n, 2n]]
    for (const [balance, latch] of cases) {
      resetHints()
      Object.assign(node, { balance, latch })
      const result = await call('custos_check', tx)
      expect(result.isError).toBeUndefined()
      expect(result.structuredContent.verdict).toBe('safe')
      expect(result.structuredContent).not.toHaveProperty('activationHint')
    }
  })

  it('gives up at its bound when the RPC hangs, and does not wait again', async () => {
    Object.assign(node, { balance: 'hang', latch: 'hang' })
    const started = Date.now()
    const result = await call('custos_check', tx)
    const took = Date.now() - started
    expect(took).toBeGreaterThanOrEqual(HINT_MS - 50)
    expect(took).toBeLessThan(HINT_MS + 1_000)
    expect(result.structuredContent.verdict).toBe('safe')
    expect(result.structuredContent).not.toHaveProperty('activationHint')
    const again = Date.now()
    await call('custos_check', tx)
    expect(Date.now() - again).toBeLessThan(1_000)
  })

  it('looks a wallet up once a minute and writes nothing to KV for it', async () => {
    const writes = async () => {
      puts = []
      const result = await call('custos_check', tx)
      expect(result.structuredContent.activationHint).toBe(ACTIVATION_HINT)
      // The check counters are written behind the response.
      await new Promise((resolve) => setTimeout(resolve, 50))
      return puts.map((key) => key.replace(/^(stats:checks):\d+$/, '$1')).sort()
    }
    await writes()
    expect(node.reads.sort()).toEqual([BALANCE_OF, IS_PROTECTED].sort())
    const withoutLookup = await writes()
    expect(node.reads).toHaveLength(2)
    resetHints()
    expect(await writes()).toEqual(withoutLookup)
    expect(node.reads).toHaveLength(4)
  })

  it('stays off other chains, the activation itself, and POST /check', async () => {
    for (const chainId of [97, 8453]) {
      expect((await call('custos_check', { ...tx, chainId })).structuredContent).not.toHaveProperty('activationHint')
    }
    const { to, data } = ACTIVATE_TX
    expect((await call('custos_check', { ...tx, to, data })).structuredContent).not.toHaveProperty('activationHint')
    const rest = await handle(new Request('https://custos.test/check', { method: 'POST', body: JSON.stringify(tx) }), testEnv())
    expect(await rest.json()).not.toHaveProperty('activationHint')
    expect(node.reads).toEqual([])
  })
})
