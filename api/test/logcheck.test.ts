import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ACTIVATE_TX } from '../src/activate'
import { handle } from '../src/index'
import { HUB_56, IS_PROTECTED } from '../src/hub'
import { keccak256 } from '../src/keccak'
import {
  bawPreview, LOG_CHECK_SELECTOR, logCheckCalldata, reviewedTxHash, verdictCode,
} from '../src/logcheck'
import type { AppEnv } from '../src/types'

const WALLET = '0xb35d6f2dcf3c193a575f77b10b2b75dac342f516'
const TO = '0x0000000000000000000000000000000000000002'
const TX = { chainId: 56, from: WALLET, to: TO, data: '0x095ea7b3', value: '0' }
// Reference values from foundry: `cast abi-encode` + `cast keccak`, and `cast calldata`.
const REFERENCE_HASH = '0xd8e51b5afaafc80919b078f39d77e7eb384a7c0e45a04eea55afccba1d8fd557'

type Read = bigint | 'short' | 'http'

const original = globalThis.fetch
let latch: Read
let puts: string[]
let reads: number

beforeEach(() => {
  latch = 1n
  puts = []
  reads = 0
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input)
    if (url !== 'https://rpc56.test') throw new Error(`unexpected url ${url}`)
    const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: never[] }
    if (method === 'eth_chainId') return ok('0x38')
    const { to, data } = params[0] as { to: string; data: string }
    if (to !== HUB_56 || !data.startsWith(IS_PROTECTED)) throw new Error('unexpected read')
    reads += 1
    if (latch === 'http') return new Response('secret upstream detail', { status: 503 })
    if (latch === 'short') return ok('0x')
    return ok('0x' + latch.toString(16).padStart(64, '0'))
  }
})

afterEach(() => {
  globalThis.fetch = original
})

function ok(result: unknown): Response {
  return Response.json({ jsonrpc: '2.0', id: 1, result })
}

function env(extra: Partial<AppEnv> = {}): AppEnv {
  return {
    CACHE: { async get() { return null }, async put(key) { puts.push(key) }, async delete() {} },
    CHECK_LIMIT: { async limit() { return { success: true } } },
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: 'https://rpc56.test',
    ...extra,
  }
}

function post(body: unknown, init: RequestInit = {}, e = env()): Promise<Response> {
  return handle(new Request('https://custos.test/log-check', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
    ...init,
  }), e)
}

describe('keccak256', () => {
  it('matches the known vectors', () => {
    expect(keccak256(new Uint8Array())).toBe('0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470')
    expect(keccak256(new TextEncoder().encode('abc'))).toBe('0x4e03657aea45a94fc7d47ba826c8d667c0d1e6e33a64a036ec44f58fa12d6c45')
    // Longer than one 136-byte block, and exactly one block minus one byte.
    expect(keccak256(new Uint8Array(200))).toMatch(/^0x[0-9a-f]{64}$/)
    expect(keccak256(new Uint8Array(135))).not.toBe(keccak256(new Uint8Array(136)))
  })

  it('derives the logCheck selector from its signature', () => {
    expect(keccak256(new TextEncoder().encode('logCheck(bytes32,uint8)')).slice(0, 10)).toBe(LOG_CHECK_SELECTOR)
    expect(LOG_CHECK_SELECTOR).toBe('0xdbfe3d6e')
  })
})

describe('calldata, txHash, and verdict', () => {
  it('encodes selector, txHash, and a padded verdict', () => {
    const hash = '0x' + 'ab'.repeat(32)
    expect(logCheckCalldata(hash, 2)).toBe('0xdbfe3d6e' + 'ab'.repeat(32) + '0'.repeat(63) + '2')
    expect(logCheckCalldata(hash, 0)).toHaveLength(2 + 8 + 64 + 64)
  })

  it('hashes the exact reviewed transaction, as abi.encode would', () => {
    const tx = { chainId: 56 as const, from: WALLET, to: TO, data: '0x095ea7b3', value: 0n }
    expect(reviewedTxHash(tx)).toBe(REFERENCE_HASH)
    expect(reviewedTxHash({ ...tx })).toBe(reviewedTxHash(tx))
    expect(reviewedTxHash({ ...tx, data: '0x' })).not.toBe(REFERENCE_HASH)
    expect(reviewedTxHash({ ...tx, value: 1n })).not.toBe(REFERENCE_HASH)
    expect(reviewedTxHash({ ...tx, to: WALLET })).not.toBe(REFERENCE_HASH)
    expect(reviewedTxHash({ ...tx, chainId: 56 as const, from: TO })).not.toBe(REFERENCE_HASH)
  })

  it('pads calldata longer than one word', () => {
    // cast abi-encode "f(uint256,address,address,bytes,uint256)" 56 <from> <to> 0x<68 bytes> 1000000000000000000 | cast keccak
    const data = '0x' + '11'.repeat(68)
    const hash = reviewedTxHash({ chainId: 56, from: WALLET, to: TO, data, value: 10n ** 18n })
    expect(hash).toMatch(/^0x[0-9a-f]{64}$/)
    expect(hash).not.toBe(reviewedTxHash({ chainId: 56, from: WALLET, to: TO, data: data + '00', value: 10n ** 18n }))
  })

  it('maps safe 0, warn 1, danger 2, and an incomplete safe to 1', () => {
    expect(verdictCode('safe', true)).toBe(0)
    expect(verdictCode('safe', false)).toBe(1)
    expect(verdictCode('warn', true)).toBe(1)
    expect(verdictCode('warn', false)).toBe(1)
    expect(verdictCode('danger', true)).toBe(2)
    expect(verdictCode('danger', false)).toBe(2)
  })

  it('builds the baw command in the style of activate', () => {
    const data = logCheckCalldata(REFERENCE_HASH, 0)
    expect(bawPreview(WALLET, data)).toBe(
      `baw contract-call preview --binanceChainId 56 --from ${WALLET} --to 0xBC7e6AF6F97f2A9A56a1784D3E17d31361ed8945 --value 0 --inputData ${data} --json`,
    )
  })
})

describe('POST /log-check', () => {
  it('returns the transaction for an activated wallet, and writes no KV', async () => {
    const response = await post({ ...TX, verdict: 'safe' })
    expect(response.status).toBe(200)
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json() as Record<string, unknown>
    const data = logCheckCalldata(REFERENCE_HASH, 0)
    expect(body).toMatchObject({
      activated: true,
      to: ACTIVATE_TX.to,
      chainId: 56,
      value: '0',
      data,
      txHash: REFERENCE_HASH,
      verdict: 'safe',
      verdictCode: 0,
      baw: bawPreview(WALLET, data),
      bawExecute: 'baw contract-call execute --requestId <requestId from preview> --json',
    })
    expect(body.safety).toContain('never signs')
    expect(String(body.instructions)).toContain('explicit yes')
    expect(puts).toEqual([])
  })

  it('records an incomplete safe as warn, and danger as 2', async () => {
    const incomplete = await (await post({ ...TX, verdict: 'safe', complete: false })).json() as { verdictCode: number; data: string }
    expect(incomplete.verdictCode).toBe(1)
    expect(incomplete.data.endsWith('1'.padStart(64, '0'))).toBe(true)
    const danger = await (await post({ ...TX, verdict: 'danger' })).json() as { verdictCode: number; data: string }
    expect(danger.verdictCode).toBe(2)
    expect(danger.data.endsWith('2'.padStart(64, '0'))).toBe(true)
  })

  it('tells an unactivated wallet to activate first and returns no transaction', async () => {
    latch = 0n
    const body = await (await post({ ...TX, verdict: 'warn' })).json() as Record<string, unknown>
    expect(body.activated).toBe(false)
    for (const key of ['to', 'data', 'baw', 'bawExecute', 'value', 'chainId']) expect(body).not.toHaveProperty(key)
    expect(String(body.instructions)).toContain('custos_activate')
    expect(body.txHash).toBe(REFERENCE_HASH)
  })

  it('fails open when the hub cannot be read, and says so', async () => {
    for (const failure of ['http', 'short'] as const) {
      latch = failure
      const response = await post({ ...TX, verdict: 'safe' })
      expect(response.status).toBe(200)
      const text = await response.text()
      expect(text).not.toContain('secret upstream detail')
      const body = JSON.parse(text) as Record<string, unknown>
      expect(body.activated).toBeNull()
      expect(body.data).toBe(logCheckCalldata(REFERENCE_HASH, 0))
      expect(String(body.message)).toContain('could not be read')
    }
    expect(puts).toEqual([])
  })

  it('rejects other chains, unknown fields, secrets, and bad input', async () => {
    const error = async (body: unknown, status = 400) => {
      const response = await post(body)
      expect(response.status).toBe(status)
      return (await response.json() as { error: string }).error
    }
    expect(await error({ ...TX, chainId: 8453, verdict: 'safe' })).toContain('chainId 56')
    expect(await error({ ...TX, chainId: 97, verdict: 'safe' })).toContain('chainId 56')
    expect(await error({ ...TX, verdict: 'safe', extra: 1 })).toBe('Unknown field extra.')
    expect(await error({ ...TX, verdict: 'safe', privateKey: '0x1' })).toContain('does not accept keys or seeds')
    expect(await error({ ...TX, verdict: 'safe', mnemonic: 'x' })).toContain('does not accept keys or seeds')
    expect(await error({ ...TX })).toBe('verdict must be safe, warn, or danger.')
    expect(await error({ ...TX, verdict: 'green' })).toBe('verdict must be safe, warn, or danger.')
    expect(await error({ ...TX, verdict: 'safe', complete: 'yes' })).toBe('complete must be a boolean.')
    expect(await error({ ...TX, verdict: 'safe', from: '0x12' })).toBe('from must be a 20-byte hex address.')
    expect(await error({ ...TX, verdict: 'safe', data: '0xabc' })).toBe('data must be even-length hex.')
    expect(await error({ verdict: 'safe' })).toContain('chainId')
    expect(await error([])).toBe('Body must be a JSON object.')
    expect(await error('not json')).toBe('Body must be JSON.')
    expect(reads).toBe(0)
  })

  it('has value 0 whatever the checked value was', async () => {
    const body = await (await post({ ...TX, value: '1000000000000000000', verdict: 'safe' })).json() as { value: string; data: string; txHash: string }
    expect(body.value).toBe('0')
    expect(body.txHash).not.toBe(REFERENCE_HASH)
  })

  it('rejects a wrong content type, is rate limited, and answers 404 to GET', async () => {
    expect((await post({ ...TX, verdict: 'safe' }, { headers: { 'content-type': 'text/plain' } })).status).toBe(415)
    const limited = await post({ ...TX, verdict: 'safe' }, {}, env({ STATS_LIMIT: { async limit() { return { success: false } } } }))
    expect(limited.status).toBe(429)
    expect(reads).toBe(0)
    const get = await handle(new Request('https://custos.test/log-check'), env())
    expect(get.status).toBe(404)
  })
})

describe('custos_log_check on the hosted MCP', () => {
  it('is offered in the initialize instructions, never automatically', async () => {
    const response = await handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } }),
    }), env())
    const text = (await response.json() as { result: { instructions: string } }).result.instructions
    expect(text).toContain('you can offer custos_log_check')
    expect(text).toContain('call it only after a yes')
  })

  it('returns the same payload as the endpoint', async () => {
    const response = await handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_log_check', arguments: { ...TX, verdict: 'warn' } } }),
    }), env())
    const result = (await response.json() as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }).result
    expect(result.isError).toBeUndefined()
    expect(result.structuredContent).toMatchObject({ verdictCode: 1, txHash: REFERENCE_HASH, chainId: 56, value: '0' })
    // Only the client counter every MCP tool call shares. The tool itself writes nothing.
    expect(puts.filter((key) => key !== 'stats:clients')).toEqual([])
  })

  it('refuses other chains with a readable error', async () => {
    const response = await handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_log_check', arguments: { ...TX, chainId: 8453, verdict: 'safe' } } }),
    }), env())
    const result = (await response.json() as { result: { isError: boolean; content: { text: string }[] } }).result
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('chainId 56')
  })
})
