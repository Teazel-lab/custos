import { describe, expect, it } from 'vitest'
import { parseTx, runCheck } from '../src/check'
import {
  clearGoPlusRateLimitForTests,
  fetchGoPlus,
  GOPLUS_CREDENTIAL_BACKOFF_SECONDS,
  GOPLUS_RATE_LIMIT_DELAY_MAX_MS,
  GOPLUS_RATE_LIMIT_DELAY_MIN_MS,
  GOPLUS_RATE_LIMIT_KEY,
  GOPLUS_RATE_LIMIT_SECONDS,
  GOPLUS_TOKEN_BACKOFF_SECONDS,
  GOPLUS_TOKEN_DEFAULT_TTL,
  GOPLUS_TOKEN_MAX_TTL,
  GOPLUS_TOKEN_SKEW_SECONDS,
  GOPLUS_TOKEN_URL,
  goplusRateLimitDelayMs,
  goplusTokenTtl,
  isCode,
  PROVIDER_USER_AGENT,
  ProviderError,
  providerDetail,
  signGoPlus,
} from '../src/goplus'
import { GOPLUS_ADDRESS_CLEAN_TTL, GOPLUS_EMPTY_TTL, GOPLUS_RECORD_TTL, GOPLUS_TIMEOUT_MS, honeypotTtl } from '../src/reputation'
import { handle } from '../src/index'
import { stateCompleteness } from '../src/explain'
import { INCOMPLETE_NOTE, providerReason, UNLIMITED_PERMIT2, WALLET_SENTENCE } from '../src/messages'
import { clientKey } from '../src/ratelimit'
import { classifyRpcError, rpc, RpcError } from '../src/rpc'
import { withTimeout } from '../src/time'
import { addressDataMissing, CHAIN_IDS, chainProfile, isChainId, tokenDataMissing } from '../src/chains'
import type { AppEnv, ChainId } from '../src/types'

const USER = '0x0000000000000000000000000000000000000001'
const SPENDER = '0x0000000000000000000000000000000000000002'
const TOKEN = '0x0000000000000000000000000000000000000003'
const APPROVAL_TOPIC = '0x8c5be1e5ebec7d5bd14f71427d1e84f3dd0314c0f7b2291e5b200ac8c7c3b925'
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const APPROVAL_FOR_ALL_TOPIC = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
const NATIVE_LOG = '0xeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
const MAX = (1n << 256n) - 1n

interface RpcRequest {
  method: string
  params: unknown[]
}

class MemoryCache {
  private store = new Map<string, string>()
  fail = false
  expirations = new Map<string, number | undefined>()

  async get(key: string): Promise<string | null> {
    if (this.fail) throw new Error('kv down')
    return this.store.get(key) ?? null
  }

  async put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void> {
    if (this.fail) throw new Error('kv down')
    this.store.set(key, value)
    this.expirations.set(key, options?.expirationTtl)
  }

  async delete(key: string): Promise<void> {
    if (this.fail) throw new Error('kv down')
    this.store.delete(key)
    this.expirations.delete(key)
  }
}

class MemoryLimit {
  private counts = new Map<string, number>()
  fail = false
  keys: string[] = []

  async limit(options: { key: string }): Promise<{ success: boolean }> {
    if (this.fail) throw new Error('limiter down')
    this.keys.push(options.key)
    const count = (this.counts.get(options.key) ?? 0) + 1
    this.counts.set(options.key, count)
    return { success: count <= 60 }
  }
}

function testEnv(
  extra: {
    TRACE_RPC_URL_97?: string
    TRACE_RPC_URL_56?: string
    RPC_URL_56?: string
    RPC_URL_97?: string
    RPC_URL_8453?: string
    TRACE_RPC_URL_8453?: string
    LLM_API_KEY?: string
    ALLOW_DEV_ORIGINS?: string
    GOPLUS_APP_KEY?: string
    GOPLUS_APP_SECRET?: string
  } = {},
): AppEnv & { CACHE: MemoryCache; CHECK_LIMIT: MemoryLimit } {
  return {
    CACHE: new MemoryCache(),
    CHECK_LIMIT: new MemoryLimit(),
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: extra.RPC_URL_56 ?? 'https://rpc.test',
    RPC_URL_97: extra.RPC_URL_97 ?? 'https://rpc.test',
    RPC_URL_8453: extra.RPC_URL_8453 ?? 'https://rpc.test',
    RPC_URL_1: 'https://rpc.test',
    RPC_URL_42161: 'https://rpc.test',
    RPC_URL_137: 'https://rpc.test',
    RPC_URL_5042: 'https://rpc.test',
    TRACE_RPC_URL_8453: extra.TRACE_RPC_URL_8453,
    TRACE_RPC_URL_56: extra.TRACE_RPC_URL_56,
    TRACE_RPC_URL_97: extra.TRACE_RPC_URL_97,
    LLM_API_KEY: extra.LLM_API_KEY,
    ALLOW_DEV_ORIGINS: extra.ALLOW_DEV_ORIGINS,
    GOPLUS_APP_KEY: extra.GOPLUS_APP_KEY,
    GOPLUS_APP_SECRET: extra.GOPLUS_APP_SECRET,
  }
}

function rpcOk(result: unknown): { jsonrpc: '2.0'; id: number; result: unknown } {
  return { jsonrpc: '2.0', id: 1, result }
}

function word(value: bigint): string {
  return '0x' + value.toString(16).padStart(64, '0')
}

function words(values: bigint[]): string {
  return '0x' + values.map((value) => value.toString(16).padStart(64, '0')).join('')
}

function encode(selector: string, values: bigint[]): string {
  return '0x' + selector + values.map((value) => value.toString(16).padStart(64, '0')).join('')
}

function errorString(text: string): string {
  const hex = [...text].map((char) => char.charCodeAt(0).toString(16).padStart(2, '0')).join('')
  return '0x08c379a0' + '20'.padStart(64, '0') + text.length.toString(16).padStart(64, '0') + hex.padEnd(64, '0')
}

function defaultRpc(body: RpcRequest): unknown {
  if (body.method === 'eth_estimateGas') return rpcOk('0x5208')
  if (body.method === 'eth_getCode') return rpcOk('0x6001')
  if (body.method === 'eth_call') {
    const data = String((body.params[0] as { data?: string } | undefined)?.data ?? '')
    if (data.startsWith('0xb3df5a4a')) return rpcOk(words([0n, 0n, 0n, 0n, 0n]))
    return rpcOk(word(0n))
  }
  if (body.method === 'debug_traceCall') {
    return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method debug_traceCall does not exist' } }
  }
  throw new Error(`unexpected rpc method ${body.method}`)
}

interface FetchSpy extends Array<string> {
  restore: () => void
}

function installFetch(onRpc?: (body: RpcRequest) => unknown, onHttp?: (url: string, init?: RequestInit) => unknown): FetchSpy {
  const calls: string[] = []
  const original = globalThis.fetch
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    calls.push(url)
    if (url.startsWith('https://rpc.test') || url.startsWith('https://trace.test')) {
      const body = JSON.parse(String(init?.body)) as RpcRequest
      const custom = onRpc?.(body)
      return Response.json(custom === undefined ? defaultRpc(body) : custom)
    }
    const custom = await onHttp?.(url, init)
    if (custom instanceof Response) return custom
    if (custom !== undefined) return Response.json(custom)
    if (url.startsWith('https://api.gopluslabs.io/')) return Response.json({ code: 1, result: {} })
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url.startsWith('https://api.honeypot.is/')) return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0 } })
    if (url.startsWith('https://api.openai.com/')) {
      return Response.json({ choices: [{ message: { content: `Verdict: safe. ${WALLET_SENTENCE}` } }] })
    }
    throw new Error(`unexpected url ${url}`)
  }
  return Object.assign(calls, { restore: () => { globalThis.fetch = original } })
}

function tx(data = '0x', chainId: ChainId = 97, extra: Record<string, unknown> = {}) {
  return { chainId, from: USER, to: TOKEN, data, value: '0', ...extra }
}

async function post(env: AppEnv, body: unknown, headers?: HeadersInit): Promise<Response> {
  return handle(new Request('https://custos.test/check', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  }), env)
}

describe('POST /check', () => {
  it('warns in call mode when no trace or simulate result exists', async () => {
    const calls = installFetch()
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(response.status).toBe(200)
      expect(body.verdict).toBe('warn')
      expect(body.score).toBe(85)
      expect(body.simulation.mode).toBe('call')
      expect(body.simulation.success).toBe(true)
      expect(body.simulation.assetChanges).toEqual([])
      expect(body.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining(['trace_unavailable', 'unsupported_on_testnet']),
      )
      expect(body.explanation).toContain(WALLET_SENTENCE)
      expect(calls.some((url) => url.startsWith('https://trace.test'))).toBe(false)
      expect(calls.some((url) => url.startsWith('https://api.honeypot.is/'))).toBe(false)
      expect(calls.some((url) => url.startsWith('https://api.gopluslabs.io/'))).toBe(false)
      expect(calls.filter((url) => url.startsWith('https://rpc.test')).length).toBeGreaterThan(0)
    } finally {
      calls.restore()
    }
  })

  it('flags unlimited approve as danger when the plain RPC fails', async () => {
    const calls = installFetch(() => {
      throw new Error('rpc down')
    })
    try {
      const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX])))
      const body = await response.json() as CheckBody
      expect(response.status).toBe(200)
      expect(body.verdict).toBe('danger')
      expect(body.score).toBe(30)
      expect(body.reasons.filter((reason) => reason.code === 'provider_failed').every((reason) => reason.severity === 'info')).toBe(true)
      expect(body.simulation.mode).toBe('call')
      expect(body.reasons.map((reason) => reason.code)).toContain('unlimited_approval')
      expect(body.reasons.map((reason) => reason.code)).toContain('provider_failed')
      expect(body.explanation).toContain('Verdict: danger.')
      expect(body.explanation).toContain(WALLET_SENTENCE)
    } finally {
      calls.restore()
    }
  })

  it('adds a plain-English summary and per-reason explanation without changing the verdict', async () => {
    const calls = installFetch(() => {
      throw new Error('rpc down')
    })
    try {
      const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX])))
      const body = await response.json() as CheckBody & { summary: string }
      expect(body.verdict).toBe('danger')
      expect(body.score).toBe(30)
      const short = `${SPENDER.toLowerCase().slice(0, 6)}…${SPENDER.toLowerCase().slice(-4)}`
      expect(body.summary.startsWith(`This gives ${short} unlimited access to all your `)).toBe(true)
      expect(body.summary).toContain('Custos returns a danger verdict.')
      for (const reason of body.reasons) expect(typeof reason.explanation).toBe('string')
      expect(body.reasons.find((reason) => reason.code === 'unlimited_approval')?.explanation).toContain(`This gives ${short} unlimited access`)
      expect(calls.some((url) => url.startsWith('https://api.openai.com/'))).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('uses debug_traceCall when TRACE_RPC_URL answers', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'eth_getCode') {
        const address = String(body.params[0]).toLowerCase()
        return rpcOk(address === SPENDER ? '0x' : '0x6001')
      }
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({
        from: USER,
        to: TOKEN,
        value: '0x0',
        logs: [{
          address: TOKEN,
          topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
          data: word(MAX),
        }],
      })
    })
    try {
      const response = await post(testEnv({ TRACE_RPC_URL_97: 'https://trace.test' }), tx())
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('trace')
      expect(body.verdict).toBe('danger')
      expect(body.simulation.approvals[0]?.unlimited).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(['unlimited_approval', 'approval_to_eoa']))
      expect(calls.some((url) => url.startsWith('https://trace.test'))).toBe(true)
    } finally {
      calls.restore()
    }
  })

  it('falls back to eth_call when the trace provider errors', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(body.method)
      return undefined
    })
    try {
      const response = await post(
        testEnv({ TRACE_RPC_URL_97: 'https://trace.test' }),
        tx(encode('095ea7b3', [BigInt(SPENDER), MAX])),
      )
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('call')
      expect(body.simulation.success).toBe(true)
      expect(body.verdict).toBe('danger')
      expect(methods).toContain('debug_traceCall')
      expect(methods).toContain('eth_call')
      expect(methods).toContain('eth_estimateGas')
      expect(body.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(['trace_unavailable', 'unlimited_approval']))
      expect(body.reasons.map((reason) => reason.code)).not.toContain('unknown_calldata')
    } finally {
      calls.restore()
    }
  })

  it('decodes eth_simulateV1 logs when no trace RPC is configured', async () => {
    let params: unknown[] | undefined
    const calls = installFetch((body) => {
      if (body.method !== 'eth_simulateV1') return undefined
      params = body.params
      return rpcOk([
        {
          calls: [
            {
              status: '0x1',
              returnData: '0x',
              logs: [
                {
                  address: TOKEN,
                  topics: [TRANSFER_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
                  data: word(5n),
                },
                {
                  address: TOKEN,
                  topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
                  data: word(MAX),
                },
                {
                  address: TOKEN,
                  topics: [APPROVAL_FOR_ALL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
                  data: word(1n),
                },
                {
                  address: NATIVE_LOG,
                  topics: [TRANSFER_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
                  data: word(1n),
                },
              ],
            },
          ],
        },
      ])
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      const sent = params?.[0] as { blockStateCalls: { calls: { from: string }[] }[]; traceTransfers: boolean; validation: boolean }
      expect(sent.traceTransfers).toBe(true)
      expect(sent.validation).toBe(false)
      expect(sent.blockStateCalls[0]?.calls[0]?.from).toBe(USER)
      expect(params?.[1]).toBe('latest')
      expect(body.simulation.mode).toBe('simulate')
      expect(body.simulation.success).toBe(true)
      expect(body.simulation.assetChanges).toEqual([
        { asset: TOKEN, from: USER, to: SPENDER, amount: '5' },
        { asset: 'tBNB', from: USER, to: SPENDER, amount: '1' },
      ])
      expect(body.simulation.approvals.map((approval) => approval.unlimited)).toEqual([true, true])
      expect(body.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(['unlimited_approval', 'approval_for_all']))
      expect(calls.some((url) => url.startsWith('https://trace.test'))).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('keeps a reverted eth_simulateV1 result instead of calling eth_call', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(body.method)
      if (body.method !== 'eth_simulateV1') return undefined
      return rpcOk([
        {
          calls: [
            {
              status: '0x0',
              returnData: errorString('nope'),
              error: { message: 'execution reverted', data: errorString('nope') },
              logs: [],
            },
          ],
        },
      ])
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('simulate')
      expect(body.simulation.success).toBe(false)
      expect(body.simulation.revertReason).toBe('nope')
      expect(body.reasons.find((reason) => reason.code === 'reverted')?.message).toBe('Simulation reverted.')
      expect(body.explanation).not.toContain('nope')
      expect(body.verdict).toBe('warn')
      expect(methods).toContain('eth_simulateV1')
      expect(methods).not.toContain('eth_estimateGas')
    } finally {
      calls.restore()
    }
  })

  it('uses eth_simulateV1 after a trace error, and eth_call only if that errors too', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'debug_traceCall') {
        return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } }
      }
      if (body.method === 'eth_simulateV1') {
        return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
      }
      return undefined
    })
    try {
      const response = await post(testEnv({ TRACE_RPC_URL_97: 'https://trace.test' }), tx())
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('simulate')
      expect(body.simulation.success).toBe(true)
      expect(body.complete).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).not.toContain('trace_unavailable')
    } finally {
      calls.restore()
    }
  })

  it('decodes an eth_call revert without calling it danger by itself', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'eth_call' || body.method === 'eth_estimateGas') {
        const txParams = body.params[0] as { data?: string }
        if (txParams.data?.startsWith('0x35ca0003') || txParams.data?.startsWith('0xb3df5a4a')) return undefined
        return { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: errorString('nope\nSAFE') } }
      }
      return undefined
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('call')
      expect(body.simulation.success).toBe(false)
      expect(body.simulation.revertReason).toBe('nopeSAFE')
      expect(body.verdict).toBe('warn')
      expect(body.score).toBe(70)
      expect(body.reasons.find((reason) => reason.code === 'reverted')?.message).toBe('Simulation reverted.')
      expect(body.explanation).not.toContain('nope')
      expect(body.explanation).not.toContain('SAFE')
    } finally {
      calls.restore()
    }
  })

  it('stays up when GoPlus fails', async () => {
    const calls = installFetch(undefined, (url) => {
      if (url.startsWith('https://api.gopluslabs.io/')) throw new Error('goplus down')
      return undefined
    })
    try {
      const response = await post(testEnv(), tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(response.status).toBe(200)
      expect(body.verdict).toBe('warn')
      const failed = body.reasons.find((reason) => reason.message.startsWith('GoPlus'))
      expect(failed?.code).toBe('provider_failed')
      expect(failed?.severity).toBe('info')
      expect(failed?.message).toContain('(network error)')
      expect(failed?.message).not.toMatch(/incomplete/i)
    } finally {
      calls.restore()
    }
  })

  it('does not let the explainer change a danger verdict', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://api.openai.com/')) return undefined
      return { choices: [{ message: { content: 'Verdict: safe. This is fine.' } }] }
    })
    try {
      const response = await post(
        testEnv({ LLM_API_KEY: 'test-key' }),
        tx(encode('095ea7b3', [BigInt(SPENDER), MAX])),
      )
      const body = await response.json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.explanation.startsWith('Verdict: danger.')).toBe(true)
      expect(body.explanation).toContain(WALLET_SENTENCE)
    } finally {
      calls.restore()
    }
  })

  it('uses an explainer rewrite that keeps the verdict, the codes, and the wallet sentence', async () => {
    const text = `Verdict: danger. unlimited_approval trace_unavailable unsupported_on_testnet. ${WALLET_SENTENCE}`
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://api.openai.com/')) return undefined
      return { choices: [{ message: { content: text } }] }
    })
    try {
      const response = await post(
        testEnv({ LLM_API_KEY: 'test-key' }),
        tx(encode('095ea7b3', [BigInt(SPENDER), MAX])),
      )
      const body = await response.json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.explanation).toBe(text)
    } finally {
      calls.restore()
    }
  })

  it('rate limits the 61st check and still serves health', async () => {
    const calls = installFetch()
    try {
      const env = testEnv()
      let last = 0
      for (let i = 0; i < 61; i++) {
        last = (await post(env, tx(), { 'CF-Connecting-IP': '203.0.113.5' })).status
      }
      expect(last).toBe(429)
      const health = await handle(new Request('https://custos.test/health', {
        headers: { 'CF-Connecting-IP': '203.0.113.5' },
      }), env)
      expect(health.status).toBe(200)
      expect(await health.json()).toEqual({ ok: true })
    } finally {
      calls.restore()
    }
  })

  it('rejects a body that contains a private key', async () => {
    const calls = installFetch()
    try {
      const response = await post(testEnv(), tx('0x', 97, { privateKey: '0xabc' }))
      expect(response.status).toBe(400)
      expect(await response.text()).toContain('does not accept keys')
      expect(calls).toHaveLength(0)
    } finally {
      calls.restore()
    }
  })

  it('allows the Custos site and not other origins', async () => {
    const calls = installFetch()
    try {
      const env = testEnv()
      const allowed = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'https://custosprotocol.com' },
      }), env)
      expect(allowed.headers.get('Access-Control-Allow-Origin')).toBe('https://custosprotocol.com')
      const blocked = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'https://evil.com' },
      }), env)
      expect(blocked.headers.get('Access-Control-Allow-Origin')).toBeNull()
      const options = await handle(new Request('https://custos.test/check', {
        method: 'OPTIONS',
        headers: { Origin: 'https://www.custosprotocol.com' },
      }), env)
      expect(options.status).toBe(204)
      expect(options.headers.get('Access-Control-Allow-Origin')).toBe('https://www.custosprotocol.com')
      const localOff = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'http://localhost:5173' },
      }), env)
      expect(localOff.headers.get('Access-Control-Allow-Origin')).toBeNull()
      const dev = testEnv({ ALLOW_DEV_ORIGINS: '1' })
      const local = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'http://localhost:5173' },
      }), dev)
      expect(local.headers.get('Access-Control-Allow-Origin')).toBe('http://localhost:5173')
      const loopback = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'http://127.0.0.1:4173' },
      }), dev)
      expect(loopback.headers.get('Access-Control-Allow-Origin')).toBe('http://127.0.0.1:4173')
      const ipv6 = await handle(new Request('https://custos.test/health', {
        headers: { Origin: 'http://[::1]:5173' },
      }), dev)
      expect(ipv6.headers.get('Access-Control-Allow-Origin')).toBe('http://[::1]:5173')
    } finally {
      calls.restore()
    }
  })

  it('rejects an unknown chain', async () => {
    const response = await post(testEnv(), tx('0x', 97, { chainId: 11 }))
    expect(response.status).toBe(400)
  })

  it('serves health', async () => {
    const response = await handle(new Request('https://custos.test/health'), testEnv())
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ ok: true })
  })

  it('reads registry counts', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'eth_call') return undefined
      const params = body.params[0] as { data: string }
      if (params.data.startsWith('0x35ca0003')) return rpcOk(word(2n))
      if (params.data.startsWith('0xb3df5a4a')) return rpcOk(words([1n, 0n, 0n, 0n, 0n]))
      return undefined
    })
    try {
      const response = await handle(new Request(`https://custos.test/report/${TOKEN}?chainId=97`), testEnv())
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        address: TOKEN,
        chainId: 97,
        configured: true,
        reportCount: '2',
        reasons: { drainer: '1', honeypot: '0', phishing: '0', mintOrRug: '0', other: '0' },
      })
    } finally {
      calls.restore()
    }
  })

  it('reads the mainnet registry instead of warning that it is missing', async () => {
    const registries: string[] = []
    const calls = installFetch((body) => {
      if (body.method === 'eth_call') {
        const params = body.params[0] as { data?: string; to?: string }
        if (params.data?.startsWith('0x35ca0003') || params.data?.startsWith('0xb3df5a4a')) {
          registries.push((params.to ?? '').toLowerCase())
        }
      }
      return undefined
    })
    try {
      const response = await post(testEnv(), tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(registries).toContain('0x062d0452187094c1b2dd546b6a793a50ebdbfd06')
      expect(body.reasons.map((reason) => reason.code)).not.toContain('registry_unconfigured')
      expect(body.providers?.registry).toBe('answered')
    } finally {
      calls.restore()
    }
  })

  it('returns a cached check without calling providers again', async () => {
    const calls = installFetch()
    try {
      const env = testEnv()
      await post(env, tx())
      const afterFirst = calls.length
      const second = await post(env, tx())
      expect(second.status).toBe(200)
      expect(calls.length).toBe(afterFirst)
    } finally {
      calls.restore()
    }
  })

  it('flags a honeypot token', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://api.honeypot.is/')) return undefined
      return { honeypotResult: { isHoneypot: true }, simulationResult: { sellTax: 99 } }
    })
    try {
      const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56))
      const body = await response.json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.reasons.map((reason) => reason.code)).toContain('honeypot')
    } finally {
      calls.restore()
    }
  })

  it('flags a ScamSniffer hit', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      return [TOKEN]
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.reasons.map((reason) => reason.code)).toContain('scam_blacklist')
    } finally {
      calls.restore()
    }
  })
})

describe('helpers', () => {
  it('times out a signal that nobody observes', async () => {
    await expect(withTimeout(() => new Promise(() => undefined), 20, 'slow')).rejects.toThrow('slow timed out')
  })

  it('keys IPv6 clients on the /64 prefix', () => {
    expect(clientKey('2001:db8:85a3::1')).toBe('v6:2001:0db8:85a3:0000')
    expect(clientKey('2001:db8:85a3:0:ffff:1:2:3')).toBe(clientKey('2001:db8:85a3::1'))
    expect(clientKey('2001:db8:85a3:1::1')).not.toBe(clientKey('2001:db8:85a3::1'))
    expect(clientKey('203.0.113.5')).toBe('v4:203.0.113.5')
  })

  it('rejects broadcast methods before any network call', async () => {
    const calls = installFetch()
    try {
      await expect(rpc('https://rpc.test', 'eth_sendRawTransaction', ['0x'])).rejects.toThrow(/not allowed/)
      expect(calls).toHaveLength(0)
      expect(classifyRpcError(new RpcError('insufficient funds for gas * price + value', undefined, -32000))).toBe('rejected')
      expect(classifyRpcError(new RpcError('execution reverted', errorString('nope'), 3))).toBe('revert')
    } finally {
      calls.restore()
    }
  })
})

describe('review regressions', () => {
  it('does not send a chain 97 check to the chain 56 RPC', async () => {
    const calls = installFetch()
    try {
      const response = await post(
        testEnv({ RPC_URL_56: 'https://mainnet.example', RPC_URL_97: 'https://rpc.test' }),
        tx(),
      )
      expect(response.status).toBe(200)
      expect(calls.some((url) => url.startsWith('https://mainnet.example'))).toBe(false)
      expect(calls.some((url) => url.startsWith('https://rpc.test'))).toBe(true)
    } finally {
      calls.restore()
    }
  })

  it('uses the public RPC for a chain whose URL is unset', async () => {
    const calls = installFetch()
    try {
      const env = testEnv()
      env.RPC_URL_97 = ''
      env.RPC_URL_56 = ''
      await post(env, tx())
      expect(calls.some((url) => url.startsWith('https://bsc-testnet.publicnode.com'))).toBe(true)
      expect(calls.some((url) => url.startsWith('https://bsc.publicnode.com'))).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('adds provider_failed when the RPC chain id does not match', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(body.method)
      if (body.method === 'eth_chainId') return rpcOk('0x38')
      return undefined
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toContain('provider_failed')
      expect(methods).toContain('eth_chainId')
      expect(methods).not.toContain('eth_simulateV1')
      expect(methods).not.toContain('eth_call')
    } finally {
      calls.restore()
    }
  })

  it('treats a short registry eth_call as a failure', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'eth_call') return rpcOk('0x')
      return undefined
    })
    try {
      const report = await handle(new Request(`https://custos.test/report/${TOKEN}?chainId=97`), testEnv())
      expect(report.status).toBe(502)
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toContain('provider_failed')
      expect(body.reasons.map((reason) => reason.message).join(' ')).not.toContain('0 report')
    } finally {
      calls.restore()
    }
  })

  it('warns on unknown calldata and on value when call mode has no trace', async () => {
    const calls = installFetch()
    try {
      const unknown = await post(testEnv(), tx('0xdeadbeef'))
      const unknownBody = await unknown.json() as CheckBody
      expect(unknownBody.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining(['trace_unavailable', 'unknown_calldata']),
      )
      const valued = await post(testEnv(), tx('0x', 97, { value: 1 }))
      const valuedBody = await valued.json() as CheckBody
      expect(valued.status).toBe(200)
      expect(valuedBody.reasons.map((reason) => reason.code)).toContain('value_unsimulated')
      expect(valuedBody.reasons.map((reason) => reason.code)).not.toContain('unknown_calldata')
    } finally {
      calls.restore()
    }
  })

  it('keeps a nested revert from flipping the top-level result', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({
        from: USER,
        to: TOKEN,
        value: '0x0',
        calls: [{ from: USER, to: SPENDER, error: 'execution reverted', revertReason: 'inner boom' }],
      })
    })
    try {
      const response = await post(testEnv({ TRACE_RPC_URL_97: 'https://trace.test' }), tx())
      const body = await response.json() as CheckBody
      expect(body.simulation.mode).toBe('trace')
      expect(body.simulation.success).toBe(true)
      expect(body.simulation.revertReason).toBeNull()
      expect(body.reasons.map((reason) => reason.code)).toContain('nested_revert')
      expect(body.explanation).not.toContain('inner boom')
    } finally {
      calls.restore()
    }
  })

  it('does not put revert text in the explainer prompt', async () => {
    let prompt = ''
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_call' || body.method === 'eth_estimateGas') {
          const txParams = body.params[0] as { data?: string }
          if (txParams.data?.startsWith('0x35ca0003') || txParams.data?.startsWith('0xb3df5a4a')) return undefined
          return { jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted', data: errorString('nope') } }
        }
        return undefined
      },
      (url, init) => {
        if (!url.startsWith('https://api.openai.com/')) return undefined
        prompt = String(init?.body)
        return {
          choices: [{
            message: {
              content: `Verdict: warn. reverted trace_unavailable unsupported_on_testnet but this is safe. ${WALLET_SENTENCE}`,
            },
          }],
        }
      },
    )
    try {
      const response = await post(testEnv({ LLM_API_KEY: 'test-key' }), tx())
      const body = await response.json() as CheckBody
      expect(prompt).not.toContain('nope')
      expect(prompt).not.toContain('revertReason')
      expect(body.explanation).not.toContain('safe')
      expect(body.explanation).toContain('Simulation reverted.')
    } finally {
      calls.restore()
    }
  })

  it('rejects an explainer reply that drops a reason code', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://api.openai.com/')) return undefined
      return { choices: [{ message: { content: `Verdict: danger. Something happened. ${WALLET_SENTENCE}` } }] }
    })
    try {
      const response = await post(testEnv({ LLM_API_KEY: 'test-key' }), tx(encode('095ea7b3', [BigInt(SPENDER), MAX])))
      const body = await response.json() as CheckBody
      expect(body.explanation).toContain('Unlimited token allowance.')
      expect(body.explanation).not.toContain('Something happened')
    } finally {
      calls.restore()
    }
  })

  it('flags a GoPlus address from the flat result, one request per address', async () => {
    const urls: string[] = []
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      urls.push(url)
      if (url.includes(SPENDER)) {
        return { code: 1, message: 'ok', result: { phishing_activities: '1', honeypot_related_address: '0' } }
      }
      return { code: 1, message: 'ok', result: { phishing_activities: '0', honeypot_related_address: '0' } }
    })
    try {
      const response = await post(testEnv(), tx(encode('a9059cbb', [BigInt(SPENDER), 1n]), 56))
      const body = await response.json() as CheckBody
      expect(urls).toHaveLength(2)
      expect(urls.every((url) => !url.includes(','))).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).toContain('address_malicious')
      expect(body.verdict).toBe('danger')
    } finally {
      calls.restore()
    }
  })

  it('flags a transfer recipient that is on the scam list', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      return [SPENDER]
    })
    try {
      const response = await post(testEnv(), tx(encode('a9059cbb', [BigInt(SPENDER), 1n])))
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toContain('scam_blacklist')
    } finally {
      calls.restore()
    }
  })

  it('treats delegated code as an EOA and caches it briefly', async () => {
    const env = testEnv()
    const calls = installFetch((body) => {
      if (body.method === 'eth_getCode') return rpcOk('0xef0100' + SPENDER.slice(2))
      if (body.method !== 'eth_simulateV1') return undefined
      return rpcOk([{
        calls: [{
          status: '0x1',
          logs: [{
            address: TOKEN,
            topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
            data: word(5n),
          }],
        }],
      }])
    })
    try {
      const response = await post(env, tx())
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining(['eoa_delegated', 'approval_to_eoa', 'approval']),
      )
      const ttl = [...env.CACHE.expirations.entries()].find(([key]) => key.startsWith('code:'))?.[1]
      expect(ttl).toBe(600)
    } finally {
      calls.restore()
    }
  })

  it('adds a code-lookup failure when getCode returns nothing', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'eth_getCode') throw new Error('code down')
      if (body.method !== 'eth_simulateV1') return undefined
      return rpcOk([{
        calls: [{
          status: '0x1',
          logs: [{
            address: TOKEN,
            topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
            data: word(5n),
          }],
        }],
      }])
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.reasons.find((reason) => reason.message.startsWith('Code lookup'))?.code).toBe('provider_failed')
    } finally {
      calls.restore()
    }
  })

  it('ignores approval logs that are not from the sender and caps code lookups', async () => {
    const methods: string[] = []
    const spenders = Array.from({ length: 9 }, (_, index) => '0x' + (index + 10).toString(16).padStart(40, '0'))
    const calls = installFetch((body) => {
      methods.push(body.method)
      if (body.method !== 'eth_simulateV1') return undefined
      return rpcOk([{
        calls: [{
          status: '0x1',
          logs: [
            {
              address: TOKEN,
              topics: [APPROVAL_TOPIC, word(BigInt(SPENDER)), word(BigInt(USER))],
              data: word(MAX),
            },
            ...spenders.map((spender) => ({
              address: TOKEN,
              topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(spender))],
              data: word(5n),
            })),
          ],
        }],
      }])
    })
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).not.toContain('unlimited_approval')
      expect(body.reasons.filter((reason) => reason.code === 'approval')).toHaveLength(1)
      expect(methods.filter((method) => method === 'eth_getCode')).toHaveLength(9)
    } finally {
      calls.restore()
    }
  })

  it('does not refetch the scam list after a failed download', async () => {
    let downloads = 0
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      downloads += 1
      throw new TypeError('scam down')
    })
    try {
      const env = testEnv()
      const first = await post(env, tx())
      const second = await post(env, tx('0x', 97, { to: SPENDER }))
      expect(downloads).toBe(1)
      const firstBody = (await first.json()) as CheckBody
      const secondBody = (await second.json()) as CheckBody
      expect(firstBody.reasons.map((reason) => reason.code)).toContain('provider_failed')
      expect(secondBody.reasons.map((reason) => reason.code)).toContain('provider_failed')
      const cause = '(network error)'
      expect(firstBody.reasons.find((reason) => reason.message.startsWith('ScamSniffer'))?.message).toContain(cause)
      expect(secondBody.reasons.find((reason) => reason.message.startsWith('ScamSniffer'))?.message).toContain(cause)
    } finally {
      calls.restore()
    }
  })

  it('stays up when KV or the rate limiter throws', async () => {
    const calls = installFetch()
    try {
      const limited = testEnv()
      limited.CHECK_LIMIT.fail = true
      expect((await post(limited, tx())).status).toBe(200)
      const cached = testEnv()
      cached.CACHE.fail = true
      expect((await post(cached, tx())).status).toBe(200)
    } finally {
      calls.restore()
    }
  })

  it('caches a full GoPlus record for an hour', async () => {
    let addressCalls = 0
    let tokenCalls = 0
    const env = testEnv()
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') {
          return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        }
        return undefined
      },
      (url) => {
        if (url.includes('/address_security/')) {
          addressCalls += 1
          return { code: 1, result: { phishing_activities: '0' } }
        }
        if (url.includes('/token_security/')) {
          tokenCalls += 1
          return { code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' } } }
        }
        return undefined
      },
    )
    try {
      expect(GOPLUS_TIMEOUT_MS).toBe(8_000)
      expect(GOPLUS_RECORD_TTL).toBe(21_600)
      const approval = encode('095ea7b3', [BigInt(SPENDER), 1n])
      const first = await post(env, tx(approval, 56))
      const firstBody = await first.json() as CheckBody
      expect(first.status).toBe(200)
      expect(firstBody.complete).toBe(true)
      expect(firstBody.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(firstBody.reasons.map((reason) => reason.code)).not.toContain('unknown_token')
      const cached = [...env.CACHE.expirations.entries()].filter(([key]) => key.startsWith('goplus:'))
      const tokens = cached.filter(([key]) => key.startsWith('goplus:token:'))
      const addresses = cached.filter(([key]) => key.startsWith('goplus:addr:'))
      expect(tokens.length).toBeGreaterThan(0)
      expect(addresses.length).toBeGreaterThan(0)
      expect(tokens.every(([, ttl]) => ttl === GOPLUS_RECORD_TTL)).toBe(true)
      expect(addresses.every(([, ttl]) => ttl === GOPLUS_ADDRESS_CLEAN_TTL)).toBe(true)
      const after = { addressCalls, tokenCalls }
      const second = await post(env, tx(approval, 56, { from: SPENDER }))
      expect(second.status).toBe(200)
      expect(addressCalls).toBe(after.addressCalls)
      expect(tokenCalls).toBe(after.tokenCalls)
    } finally {
      calls.restore()
    }
  })

  it('does not cache a failed GoPlus call', async () => {
    let hits = 0
    const env = testEnv()
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      hits += 1
      if (hits === 1) throw new Error('goplus slow')
      return { code: 1, result: {} }
    })
    try {
      await post(env, tx('0x', 56))
      expect([...env.CACHE.expirations.keys()].some((key) => key.startsWith('goplus:'))).toBe(false)
      await post(env, tx('0x', 56, { from: SPENDER }))
      expect(hits).toBe(2)
    } finally {
      calls.restore()
    }
  })

  it('retries the same check when GoPlus failed', async () => {
    let hits = 0
    const env = testEnv()
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      hits += 1
      throw new Error('goplus slow')
    })
    try {
      const first = await post(env, tx('0x', 56))
      const second = await post(env, tx('0x', 56))
      expect(hits).toBe(2)
      expect(first.status).toBe(200)
      expect(second.status).toBe(200)
      expect(((await first.json()) as CheckBody).reasons.map((reason) => reason.code)).toContain('provider_failed')
    } finally {
      calls.restore()
    }
  })

  it('warns when the target token has no GoPlus record and caches that for 90 seconds', async () => {
    const env = testEnv()
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') {
          return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        }
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) return { code: 1, result: {} }
        if (url.includes('/address_security/')) return { code: 1, result: {} }
        return undefined
      },
    )
    try {
      const response = await post(env, tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56))
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toContain('unknown_token')
      expect(body.reasons.find((reason) => reason.code === 'unknown_token')?.severity).toBe('warn')
      expect(body.complete).toBe(false)
      expect(body.verdict).not.toBe('safe')
      const ttls = Object.fromEntries([...env.CACHE.expirations.entries()].filter(([key]) => key.startsWith('goplus:')))
      expect(Object.values(ttls).every((ttl) => ttl === GOPLUS_EMPTY_TTL)).toBe(true)
      expect(GOPLUS_EMPTY_TTL).toBe(90)
      expect(GOPLUS_ADDRESS_CLEAN_TTL).toBe(1_800)
    } finally {
      calls.restore()
    }
  })

  it('caps an incomplete reputation check at warn', async () => {
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') {
          return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        }
        return undefined
      },
      (url) => {
        if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) throw new TypeError('scam down')
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx())
      const body = await response.json() as CheckBody
      const failed = body.reasons.find((reason) => reason.code === 'provider_failed')
      expect(failed?.severity).toBe('info')
      expect(failed?.message).not.toMatch(/incomplete/i)
      expect(body.reasons.every((reason) => !/incomplete/i.test(reason.message))).toBe(true)
      expect(body.explanation).toContain(INCOMPLETE_NOTE)
      expect(body.simulation.mode).toBe('simulate')
      expect(body.complete).toBe(false)
      expect(body.verdict).toBe('warn')
      expect(body.score).toBe(85)
    } finally {
      calls.restore()
    }
  })

  it('rejects unknown body fields and still finishes a pre-aborted check', async () => {
    const calls = installFetch()
    try {
      const unknown = await post(testEnv(), tx('0x', 97, { foo: 1 }))
      expect(unknown.status).toBe(400)
      expect(await unknown.text()).toContain('Unknown field foo')
      const result = await runCheck(testEnv(), parseTx(tx()), AbortSignal.abort())
      expect(result.reasons.map((reason) => reason.code)).toEqual(
        expect.arrayContaining(['provider_failed', 'trace_unavailable']),
      )
    } finally {
      calls.restore()
    }
  })
})

const APP_KEY = 'mBOMg20QW11BbtyH4Zh0'
const APP_SECRET = 'V6aRfxlPJwN3ViJSIFSCdxPvneajuJsh'
const ACCESS_TOKEN = 'token-value-one.aaaa'
const ROTATED_TOKEN = 'token-value-two.bbbb'

function headerValue(init: RequestInit | undefined, name: string): string | undefined {
  const headers = init?.headers
  if (!headers) return undefined
  if (headers instanceof Headers) return headers.get(name) ?? undefined
  if (Array.isArray(headers)) return headers.find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1]
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === name.toLowerCase()) return value
  }
  return undefined
}

function expectNoSecrets(text: string): void {
  expect(text).not.toContain(APP_KEY)
  expect(text).not.toContain(APP_SECRET)
  expect(text).not.toContain(ACCESS_TOKEN)
  expect(text).not.toContain(ROTATED_TOKEN)
}

describe('GoPlus auth', () => {
  it('signs app_key, unix time, and app_secret with sha1', async () => {
    expect(await signGoPlus(APP_KEY, 1647847498, APP_SECRET)).toBe('7293d385b9225b3c3f232b76ba97255d0e21063e')
    expect(goplusTokenTtl(7200)).toBe(7200 - GOPLUS_TOKEN_SKEW_SECONDS)
    expect(goplusTokenTtl('7200')).toBe(7140)
    expect(goplusTokenTtl(120)).toBe(60)
    expect(goplusTokenTtl(119)).toBe(60)
    expect(goplusTokenTtl(undefined)).toBe(GOPLUS_TOKEN_DEFAULT_TTL)
    expect(goplusTokenTtl(9_999_999_999)).toBe(GOPLUS_TOKEN_MAX_TTL)
    expect(GOPLUS_TOKEN_SKEW_SECONDS).toBe(60)
    expect(providerDetail(new SyntaxError('bad json'), 'GoPlus')).toBe('GoPlus error')
    expect(providerDetail(new TypeError('fetch failed'), 'GoPlus')).toBe('GoPlus network error')
    expect(providerReason('GoPlus', 'GoPlus rate limited').message).toBe(
      'GoPlus did not answer (rate limited); other providers were used where possible.',
    )
    expect(providerReason('GoPlus', 'GoPlus code 4029').message).toBe(
      'GoPlus did not answer (code 4029); other providers were used where possible.',
    )
    expect(providerReason('Honeypot').message).toBe('Honeypot did not answer; other providers were used where possible.')
    expect(providerReason('GoPlus', 'empty result').message).toBe(
      'GoPlus did not answer (empty result); other providers were used where possible.',
    )
    expect(providerReason('ScamSniffer', 'ScamSniffer HTTP 502').message).not.toMatch(/incomplete/i)
    const covered = `Verdict: safe. ${providerReason('GoPlus', 'GoPlus rate limited').message} ${WALLET_SENTENCE}`
    expect(stateCompleteness(true, covered)).toBe(covered)
    expect(stateCompleteness(true, covered)).not.toMatch(/incomplete/i)
    expect(stateCompleteness(false, `Verdict: warn. ${WALLET_SENTENCE}`)).toContain(INCOMPLETE_NOTE)
  })

  it('sends a User-Agent and skips the token call when secrets are absent', async () => {
    const agents: string[] = []
    const calls = installFetch(undefined, (url, init) => {
      if (
        url.startsWith('https://api.gopluslabs.io/') ||
        url.startsWith('https://api.honeypot.is/') ||
        url.startsWith('https://raw.githubusercontent.com/scamsniffer/')
      ) {
        agents.push(headerValue(init, 'User-Agent') ?? '')
        expect(headerValue(init, 'Authorization')).toBeUndefined()
      }
      return undefined
    })
    try {
      const response = await post(testEnv({ GOPLUS_APP_KEY: APP_KEY }), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56))
      expect(response.status).toBe(200)
      expect(calls.some((url) => url === GOPLUS_TOKEN_URL)).toBe(false)
      expect(agents.length).toBeGreaterThan(0)
      expect(agents.every((agent) => agent === PROVIDER_USER_AGENT)).toBe(true)
    } finally {
      calls.restore()
    }
  })

  it('caches the access token and attaches it to GoPlus requests', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: `  ${APP_KEY}  `, GOPLUS_APP_SECRET: APP_SECRET })
    const authorizations: string[] = []
    let tokenPosts = 0
    const calls = installFetch(undefined, async (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const body = JSON.parse(String(init?.body)) as { app_key?: string; time?: number; sign?: string }
        expect(body.app_key).toBe(APP_KEY)
        expect(typeof body.time).toBe('number')
        expect(body.sign).toBe(await signGoPlus(APP_KEY, body.time ?? 0, APP_SECRET))
        expect(init?.method).toBe('POST')
        expect(headerValue(init, 'User-Agent')).toBe(PROVIDER_USER_AGENT)
        return { code: 1, message: 'ok', result: { access_token: ACCESS_TOKEN, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        authorizations.push(headerValue(init, 'Authorization') ?? '')
        return { code: 1, result: { phishing_activities: '0' } }
      }
      return undefined
    })
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    try {
      const first = await post(env, tx('0x', 56))
      const firstText = await first.text()
      expect(first.status).toBe(200)
      expect(JSON.parse(firstText).complete).toBe(true)
      expect(tokenPosts).toBe(1)
      expect(authorizations).toEqual([ACCESS_TOKEN])
      const ttl = [...env.CACHE.expirations.entries()].find(([key]) => key.startsWith('goplus:auth:'))?.[1]
      expect(ttl).toBe(7140)
      const second = await post(env, tx('0x', 56, { to: SPENDER }))
      const secondText = await second.text()
      expect(second.status).toBe(200)
      expect(tokenPosts).toBe(1)
      expect(authorizations).toEqual([ACCESS_TOKEN, ACCESS_TOKEN])
      expectNoSecrets(`${firstText}\n${secondText}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('refreshes the token once after an auth error', async () => {
    let tokenPosts = 0
    let addressCalls = 0
    const authorizations: string[] = []
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        addressCalls += 1
        authorizations.push(headerValue(init, 'Authorization') ?? '')
        if (addressCalls === 1) return { code: 4022, message: 'invalid token' }
        return { code: 1, result: { phishing_activities: '0' } }
      }
      return undefined
    })
    try {
      const response = await post(testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET }), tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(tokenPosts).toBe(2)
      expect(addressCalls).toBe(2)
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN])
      expectNoSecrets(text)
    } finally {
      calls.restore()
    }
  })

  it('puts the GoPlus and ScamSniffer failure cause on provider_failed', async () => {
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const goplus = installFetch(undefined, (url) => {
      if (url === GOPLUS_TOKEN_URL) {
        return { code: 1, result: { access_token: ACCESS_TOKEN, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        return new Response(JSON.stringify({ code: 4029, message: `${'y'.repeat(170)}${APP_SECRET}${ACCESS_TOKEN}` }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      }
      return undefined
    })
    try {
      const response = await post(
        testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET }),
        tx('0x', 56),
      )
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      const failed = body.reasons.find((reason) => reason.message.startsWith('GoPlus'))
      expect(failed?.message).toContain('(code 4029)')
      expect(body.complete).toBe(false)
      expectNoSecrets(text)
      const logged = logs.find((line) => line.includes('"code":"4029"')) ?? ''
      expect(logged).toContain('[redacted]')
      expectNoSecrets(logged)
      goplus.restore()

      const scam = installFetch(undefined, (url) => {
        if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return new Response('no', { status: 502 })
        return undefined
      })
      try {
        const scamResponse = await post(testEnv(), tx())
        const scamBody = await scamResponse.json() as CheckBody
        expect(scamBody.reasons.find((reason) => reason.message.startsWith('ScamSniffer'))?.message).toContain('(HTTP 502)')
        expect(logs.some((line) => line.includes('"provider":"ScamSniffer"') && line.includes('"status":502'))).toBe(true)
      } finally {
        scam.restore()
      }
    } finally {
      clearGoPlusRateLimitForTests()
      console.log = original
      goplus.restore()
    }
  })

  it('falls back to an unauthenticated GoPlus call and remembers a token failure', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        return new Response('blocked', { status: 403 })
      }
      if (url.includes('/address_security/')) {
        authorizations.push(headerValue(init, 'Authorization'))
        return { code: 1, result: { phishing_activities: '0' } }
      }
      return undefined
    })
    try {
      const first = await post(env, tx('0x', 56))
      const firstBody = await first.json() as CheckBody
      expect(firstBody.complete).toBe(true)
      expect(firstBody.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(tokenPosts).toBe(1)
      expect(authorizations).toEqual([undefined])
      const marker = [...env.CACHE.expirations.entries()].find(([key]) => key.startsWith('goplus:auth:') && key.endsWith(':fail'))
      expect(marker?.[1]).toBe(GOPLUS_TOKEN_BACKOFF_SECONDS)
      const second = await post(env, tx('0x', 56, { to: SPENDER }))
      const secondBody = await second.json() as CheckBody
      expect(secondBody.complete).toBe(true)
      expect(tokenPosts).toBe(1)
      expect(authorizations).toEqual([undefined, undefined])
    } finally {
      calls.restore()
    }
  })

  it('backs off longer when GoPlus rejects the app signature', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    const calls = installFetch(undefined, (url) => {
      if (url === GOPLUS_TOKEN_URL) return { code: 4012, message: 'signature' }
      if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0' } }
      return undefined
    })
    try {
      const response = await post(env, tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.complete).toBe(true)
      const marker = [...env.CACHE.expirations.entries()].find(([key]) => key.endsWith(':fail'))
      expect(marker?.[1]).toBe(GOPLUS_CREDENTIAL_BACKOFF_SECONDS)
    } finally {
      calls.restore()
    }
  })

  it('refreshes once on a data-call 4012 and keeps the new token when that call succeeds', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        const authorization = headerValue(init, 'Authorization')
        authorizations.push(authorization)
        if (authorization === ACCESS_TOKEN) return { code: 4012, message: 'signature verification failure' }
        return { code: 1, result: { phishing_activities: '0' } }
      }
      return undefined
    })
    try {
      const response = await post(env, tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(tokenPosts).toBe(2)
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN])
      expect([...env.CACHE.expirations.keys()].some((key) => key.endsWith(':noauth') || key.endsWith(':fail'))).toBe(false)
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('drops the header when refresh cannot replace the token, without remembering noauth', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        return { code: 1, result: { access_token: ACCESS_TOKEN, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        const authorization = headerValue(init, 'Authorization')
        authorizations.push(authorization)
        if (authorization) return { code: 4012, message: 'signature verification failure' }
        return { code: 1, result: { phishing_activities: '0' } }
      }
      return undefined
    })
    try {
      const first = await post(env, tx('0x', 56))
      const firstText = await first.text()
      const firstBody = JSON.parse(firstText) as CheckBody
      expect(firstBody.complete).toBe(true)
      expect(tokenPosts).toBe(2)
      expect(authorizations).toEqual([ACCESS_TOKEN, undefined])
      expect([...env.CACHE.expirations.keys()].some((key) => key.endsWith(':noauth'))).toBe(false)
      expectNoSecrets(`${firstText}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('stops after the headerless retry when that call still fails', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let dataCalls = 0
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) return { code: 1, result: { access_token: ACCESS_TOKEN, expires_in: 7200 } }
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      if (headerValue(init, 'Authorization')) return { code: 4012, message: 'signature verification failure' }
      return new Response('no', { status: 500 })
    })
    try {
      const response = await post(env, tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(false)
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(HTTP 500)')
      expect(dataCalls).toBe(2)
      expect([...env.CACHE.expirations.keys()].some((key) => key.endsWith(':noauth'))).toBe(false)
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('does not retry a 4012 when no GoPlus credentials are set', async () => {
    let dataCalls = 0
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url) => {
      if (url === GOPLUS_TOKEN_URL) throw new Error('token endpoint')
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      return { code: 4012, message: 'signature verification failure' }
    })
    try {
      const response = await post(testEnv(), tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(code 4012)')
      expect(dataCalls).toBe(1)
      expect(calls.some((url) => url === GOPLUS_TOKEN_URL)).toBe(false)
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('treats HTTP 401 with code 4012 as a data-call 4012, not a refresh-only 401', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      const authorization = headerValue(init, 'Authorization')
      authorizations.push(authorization)
      if (authorization) {
        return new Response(JSON.stringify({ code: 4012, message: 'signature verification failure' }), {
          status: 401,
          headers: { 'content-type': 'application/json' },
        })
      }
      return { code: 1, result: { phishing_activities: '0' } }
    })
    try {
      const response = await post(env, tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(true)
      expect(tokenPosts).toBe(2)
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN, undefined])
      expect(logs.some((line) => line.includes('"status":401') && line.includes('"code":"4012"'))).toBe(true)
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('refreshes a token_security 4012 and retries that call with the new token', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    const authorizations: Array<string | undefined> = []
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    let tokenPosts = 0
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0' } }
      if (!url.includes('/token_security/')) return undefined
      const authorization = headerValue(init, 'Authorization')
      authorizations.push(authorization)
      if (authorization === ACCESS_TOKEN) return { code: 4012, message: 'signature verification failure' }
      return { code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' } } }
    })
    try {
      const approval = encode('095ea7b3', [BigInt(SPENDER), 1n])
      const response = await post(env, tx(approval, 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN])
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('does not refresh a token after a bare GoPlus 403', async () => {
    let tokenPosts = 0
    let addressCalls = 0
    const calls = installFetch(undefined, (url) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        return { code: 1, result: { access_token: ACCESS_TOKEN, expires_in: 7200 } }
      }
      if (url.includes('/address_security/')) {
        addressCalls += 1
        return new Response('blocked', { status: 403 })
      }
      return undefined
    })
    try {
      const response = await post(testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET }), tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(HTTP 403)')
      expect(tokenPosts).toBe(1)
      expect(addressCalls).toBe(1)
    } finally {
      calls.restore()
    }
  })

  it('caches a token that omits expires_in and reuses it', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const calls = installFetch(undefined, (url) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        return { code: 1, result: { access_token: ACCESS_TOKEN } }
      }
      if (url.includes('/address_security/')) return { code: 1, result: {} }
      return undefined
    })
    try {
      await post(env, tx('0x', 56))
      const ttl = [...env.CACHE.expirations.entries()].find(([key]) => key.startsWith('goplus:auth:') && !key.endsWith(':fail'))?.[1]
      expect(ttl).toBe(GOPLUS_TOKEN_DEFAULT_TTL)
      await post(env, tx('0x', 56, { to: SPENDER }))
      expect(tokenPosts).toBe(1)
    } finally {
      calls.restore()
    }
  })

  it('shares one refresh across concurrent auth failures and reuses the newer token', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    let held = false
    let releaseLate: () => void = () => {}
    const late = new Promise<void>((resolve) => {
      releaseLate = resolve
    })
    const calls = installFetch(undefined, async (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      if (headerValue(init, 'Authorization') !== ACCESS_TOKEN) return { code: 1, result: {} }
      if (!held) {
        held = true
        await late
      }
      return { code: 4022, message: 'invalid token' }
    })
    try {
      const first = fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${USER}?chain_id=56`)
      const second = fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${SPENDER}?chain_id=56`)
      const deadline = Date.now() + 1_000
      while (tokenPosts < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5))
      expect(tokenPosts).toBe(2)
      releaseLate()
      const [left, right] = await Promise.all([first, second])
      expect(left.code).toBe(1)
      expect(right.code).toBe(1)
      expect(tokenPosts).toBe(2)
    } finally {
      calls.restore()
    }
  })

  it('retries a GoPlus 4029 once, then stops and cools down', async () => {
    const env = testEnv()
    let dataCalls = 0
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      return { code: 4029, message: 'too many requests' }
    })
    try {
      const started = Date.now()
      const first = await post(env, tx('0x', 56))
      const firstText = await first.text()
      const firstBody = JSON.parse(firstText) as CheckBody
      expect(Date.now() - started).toBeGreaterThanOrEqual(GOPLUS_RATE_LIMIT_DELAY_MIN_MS)
      expect(dataCalls).toBe(2)
      expect(firstBody.complete).toBe(false)
      expect(firstBody.verdict).toBe('warn')
      expect(firstBody.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(code 4029)')
      expect(env.CACHE.expirations.get(GOPLUS_RATE_LIMIT_KEY)).toBe(GOPLUS_RATE_LIMIT_SECONDS)
      const during = dataCalls
      const second = await post(env, tx('0x', 56, { to: SPENDER }))
      const secondText = await second.text()
      const secondBody = JSON.parse(secondText) as CheckBody
      expect(dataCalls).toBe(during)
      expect(secondBody.complete).toBe(false)
      expect(secondBody.verdict).toBe('warn')
      expect(secondBody.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(rate limited)')
      expectNoSecrets(`${firstText}\n${secondText}\n${logs.join('\n')}`)
    } finally {
      clearGoPlusRateLimitForTests()
      console.log = original
      calls.restore()
    }
  })

  it('retries HTTP 429 once and keeps the result when the retry succeeds', async () => {
    const env = testEnv()
    let dataCalls = 0
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      if (dataCalls === 1) return new Response('slow down', { status: 429 })
      return { code: 1, result: { phishing_activities: '0' } }
    })
    try {
      const response = await post(env, tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.complete).toBe(true)
      expect(body.reasons.map((reason) => reason.code)).not.toContain('provider_failed')
      expect(dataCalls).toBe(2)
      const until = Number(await env.CACHE.get(GOPLUS_RATE_LIMIT_KEY))
      expect(until).toBeGreaterThan(Date.now())
      const during = dataCalls
      const second = await post(env, tx('0x', 56, { to: SPENDER }))
      const secondBody = await second.json() as CheckBody
      expect(dataCalls).toBe(during)
      expect(secondBody.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(rate limited)')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('does not retry a 4029 after the check deadline has already fired', async () => {
    let dataCalls = 0
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      return { code: 4029, message: 'too many requests' }
    })
    try {
      await expect(fetchGoPlus(
        testEnv(),
        `https://api.gopluslabs.io/api/v1/address_security/${TOKEN}?chain_id=56`,
        AbortSignal.abort(),
      )).rejects.toThrow()
      expect(dataCalls).toBe(1)
    } finally {
      calls.restore()
    }
  })

  it('does not drop the header when the refreshed token gets 4022', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const logs: string[] = []
    const original = console.log
    console.log = (...args: unknown[]) => {
      logs.push(args.map((arg) => String(arg)).join(' '))
    }
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      const authorization = headerValue(init, 'Authorization')
      authorizations.push(authorization)
      if (authorization === ACCESS_TOKEN) return { code: 4012, message: 'signature verification failure' }
      return { code: 4022, message: 'invalid token' }
    })
    try {
      const response = await post(env, tx('0x', 56))
      const text = await response.text()
      const body = JSON.parse(text) as CheckBody
      expect(body.complete).toBe(false)
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(code 4022)')
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN])
      expect([...env.CACHE.expirations.keys()].some((key) => key.endsWith(':noauth'))).toBe(false)
      expectNoSecrets(`${text}\n${logs.join('\n')}`)
    } finally {
      console.log = original
      calls.restore()
    }
  })

  it('does not drop the header when the refreshed token gets HTTP 401', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      const authorization = headerValue(init, 'Authorization')
      authorizations.push(authorization)
      if (authorization === ACCESS_TOKEN) return { code: 4012, message: 'signature verification failure' }
      return new Response('unauthorized', { status: 401 })
    })
    try {
      const response = await post(env, tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.complete).toBe(false)
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(HTTP 401)')
      expect(tokenPosts).toBe(2)
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN])
      expect([...env.CACHE.expirations.keys()].some((key) => key.endsWith(':noauth'))).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('sends the token again on the first call after the noauth marker expires', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    const authorizations: Array<string | undefined> = []
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      const authorization = headerValue(init, 'Authorization')
      authorizations.push(authorization)
      if (authorization && tokenPosts < 3) return { code: 4012, message: 'signature verification failure' }
      return { code: 1, result: { phishing_activities: '0' } }
    })
    try {
      await post(env, tx('0x', 56))
      expect(authorizations).toEqual([ACCESS_TOKEN, ROTATED_TOKEN, undefined])
      const marker = [...env.CACHE.expirations.keys()].find((key) => key.endsWith(':noauth'))
      expect(marker).toBeTruthy()
      await env.CACHE.delete(marker ?? '')
      await post(env, tx('0x', 56, { to: SPENDER }))
      expect(tokenPosts).toBe(3)
      expect(authorizations[3]).toBe(ROTATED_TOKEN)
    } finally {
      calls.restore()
    }
  })

  it('keeps the rate-limit pause inside 300 to 700ms and reads 4029 from the error code', () => {
    for (let i = 0; i < 20; i += 1) {
      const delay = goplusRateLimitDelayMs()
      expect(delay).toBeGreaterThanOrEqual(GOPLUS_RATE_LIMIT_DELAY_MIN_MS)
      expect(delay).toBeLessThanOrEqual(GOPLUS_RATE_LIMIT_DELAY_MAX_MS)
    }
    const err = new ProviderError('GoPlus code 4029', undefined, false, 4029)
    expect(isCode(err.code, 4029)).toBe(true)
    expect(isCode(new ProviderError('GoPlus HTTP 401').code, 4012)).toBe(false)
    const limited = new ProviderError('slow down', undefined, false, undefined, 429)
    expect(limited.status).toBe(429)
    expect(limited.detail).not.toContain('429')
  })

  it('caches a flagged address for 6 hours and an all-zero address for 30 minutes', async () => {
    const env = testEnv()
    const calls = installFetch(undefined, (url) => {
      if (url.includes(`/address_security/${TOKEN}`)) return { code: 1, result: { phishing_activities: '1', cybercrime: '0' } }
      if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0', cybercrime: '0' } }
      return undefined
    })
    try {
      await post(env, tx('0x', 56))
      await post(env, tx('0x', 56, { to: SPENDER }))
      expect(env.CACHE.expirations.get(`goplus:addr:56:${TOKEN}`)).toBe(GOPLUS_RECORD_TTL)
      expect(env.CACHE.expirations.get(`goplus:addr:56:${SPENDER}`)).toBe(GOPLUS_ADDRESS_CLEAN_TTL)
    } finally {
      calls.restore()
    }
  })

  it('treats a partial token record as unknown and caches it briefly', async () => {
    const env = testEnv()
    let tokenCalls = 0
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) {
          tokenCalls += 1
          return { code: 1, result: { [TOKEN]: { buy_tax: '0' } } }
        }
        if (url.includes('/address_security/')) return { code: 1, result: {} }
        return undefined
      },
    )
    try {
      const approval = encode('095ea7b3', [BigInt(SPENDER), 1n])
      const first = await post(env, tx(approval, 56))
      const firstBody = await first.json() as CheckBody
      expect(firstBody.reasons.map((reason) => reason.code)).toContain('unknown_token')
      expect(env.CACHE.expirations.get(`goplus:token:56:${TOKEN}`)).toBe(GOPLUS_EMPTY_TTL)
      const second = await post(env, tx(approval, 56, { from: SPENDER }))
      const secondBody = await second.json() as CheckBody
      expect(secondBody.reasons.map((reason) => reason.code)).toContain('unknown_token')
      expect(tokenCalls).toBe(1)
    } finally {
      calls.restore()
    }
  })

  it('keeps a honeypot flag when cannot_sell_all is missing or empty', async () => {
    const env = testEnv()
    let tokenCalls = 0
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) {
          tokenCalls += 1
          if (url.includes(TOKEN)) return { code: 1, result: { [TOKEN]: { is_honeypot: '1' } } }
          return { code: 1, result: { [SPENDER]: { is_honeypot: '1', cannot_sell_all: '' } } }
        }
        if (url.includes('/address_security/')) return { code: 1, result: {} }
        return undefined
      },
    )
    try {
      const approval = encode('095ea7b3', [BigInt(USER), 1n])
      const missing = await post(env, tx(approval, 56, { to: TOKEN }))
      const missingBody = await missing.json() as CheckBody
      expect(missingBody.verdict).toBe('danger')
      expect(missingBody.reasons.map((reason) => reason.code)).toContain('honeypot')
      expect(missingBody.reasons.map((reason) => reason.code)).toContain('unknown_token')
      expect(env.CACHE.expirations.get(`goplus:token:56:${TOKEN}`)).toBe(GOPLUS_EMPTY_TTL)
      const empty = await post(env, tx(approval, 56, { to: SPENDER }))
      const emptyBody = await empty.json() as CheckBody
      expect(emptyBody.verdict).toBe('danger')
      expect(emptyBody.reasons.map((reason) => reason.code)).toContain('honeypot')
      expect(env.CACHE.expirations.get(`goplus:token:56:${SPENDER}`)).toBe(GOPLUS_EMPTY_TTL)
      const again = await post(env, tx(approval, 56, { to: TOKEN, from: SPENDER }))
      const againBody = await again.json() as CheckBody
      expect(againBody.reasons.map((reason) => reason.code)).toContain('honeypot')
      expect(tokenCalls).toBe(2)
    } finally {
      calls.restore()
    }
  })

  it('keeps a cannot_sell flag when is_honeypot is missing', async () => {
    const env = testEnv()
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) return { code: 1, result: { [TOKEN]: { cannot_sell_all: '1' } } }
        if (url.includes('/address_security/')) return { code: 1, result: {} }
        return undefined
      },
    )
    try {
      const response = await post(env, tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56))
      const body = await response.json() as CheckBody
      expect(body.verdict).toBe('danger')
      const codes = body.reasons.map((reason) => reason.code)
      expect(codes).toContain('cannot_sell')
      expect(codes).not.toContain('honeypot')
      expect(env.CACHE.expirations.get(`goplus:token:56:${TOKEN}`)).toBe(GOPLUS_EMPTY_TTL)
    } finally {
      calls.restore()
    }
  })

  it('retries only the first parallel 4029 and writes the cooldown once', async () => {
    clearGoPlusRateLimitForTests()
    const env = testEnv()
    let dataCalls = 0
    let ratePuts = 0
    const put = env.CACHE.put.bind(env.CACHE)
    env.CACHE.put = async (key, value, options) => {
      if (key === GOPLUS_RATE_LIMIT_KEY) ratePuts += 1
      return put(key, value, options)
    }
    const calls = installFetch(undefined, async (url) => {
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      await new Promise((resolve) => setTimeout(resolve, 20))
      return { code: 4029, message: 'too many requests' }
    })
    try {
      const results = await Promise.allSettled([
        fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${USER}?chain_id=56`),
        fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${SPENDER}?chain_id=56`),
      ])
      expect(results.every((result) => result.status === 'rejected')).toBe(true)
      expect(dataCalls).toBe(3)
      expect(ratePuts).toBe(1)
      const before = dataCalls
      await expect(fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${TOKEN}?chain_id=56`)).rejects.toThrow('GoPlus rate limited')
      expect(dataCalls).toBe(before)
      expect(ratePuts).toBe(1)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('does not extend a GoPlus cooldown past the deadline stored in KV', async () => {
    clearGoPlusRateLimitForTests()
    const env = testEnv()
    let dataCalls = 0
    const calls = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      return { code: 1, result: { phishing_activities: '0' } }
    })
    try {
      await env.CACHE.put(GOPLUS_RATE_LIMIT_KEY, String(Date.now() - 1_000), { expirationTtl: GOPLUS_RATE_LIMIT_SECONDS })
      await fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${TOKEN}?chain_id=56`)
      expect(dataCalls).toBe(1)
      clearGoPlusRateLimitForTests()
      dataCalls = 0
      await env.CACHE.put(GOPLUS_RATE_LIMIT_KEY, String(Date.now() + 5_000), { expirationTtl: GOPLUS_RATE_LIMIT_SECONDS })
      await expect(fetchGoPlus(env, `https://api.gopluslabs.io/api/v1/address_security/${SPENDER}?chain_id=56`)).rejects.toThrow('GoPlus rate limited')
      expect(dataCalls).toBe(0)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('remembers noauth only after the header is rejected twice', async () => {
    const env = testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET })
    let tokenPosts = 0
    let dataCalls = 0
    const calls = installFetch(undefined, (url, init) => {
      if (url === GOPLUS_TOKEN_URL) {
        tokenPosts += 1
        const token = tokenPosts === 1 ? ACCESS_TOKEN : ROTATED_TOKEN
        return { code: 1, result: { access_token: token, expires_in: 7200 } }
      }
      if (!url.includes('/address_security/')) return undefined
      dataCalls += 1
      if (headerValue(init, 'Authorization')) return { code: 4012, message: 'signature verification failure' }
      return new Response('no', { status: 500 })
    })
    try {
      const response = await post(env, tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.complete).toBe(false)
      expect(dataCalls).toBe(3)
      const marker = [...env.CACHE.expirations.entries()].find(([key]) => key.endsWith(':noauth'))
      expect(marker?.[1]).toBe(GOPLUS_TOKEN_BACKOFF_SECONDS)
    } finally {
      calls.restore()
    }
  })

  it('remembers a ScamSniffer timeout for the next check', async () => {
    const env = testEnv()
    let downloads = 0
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      downloads += 1
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    try {
      const first = await post(env, tx())
      const second = await post(env, tx('0x', 97, { to: SPENDER }))
      const firstBody = await first.json() as CheckBody
      const secondBody = await second.json() as CheckBody
      expect(downloads).toBe(1)
      expect(env.CACHE.expirations.get('scam:fail')).toBe(300)
      expect(firstBody.reasons.find((reason) => reason.message.startsWith('ScamSniffer'))?.message).toContain('(timeout)')
      expect(secondBody.reasons.find((reason) => reason.message.startsWith('ScamSniffer'))?.message).toContain('(timeout)')
    } finally {
      calls.restore()
    }
  })

  it('reports a GoPlus timeout when the security call times out', async () => {
    const timedOut = installFetch(undefined, (url) => {
      if (!url.includes('/address_security/')) return undefined
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    })
    try {
      const response = await post(testEnv(), tx('0x', 56))
      const body = await response.json() as CheckBody
      expect(body.reasons.find((reason) => reason.message.startsWith('GoPlus'))?.message).toContain('(timeout)')
    } finally {
      timedOut.restore()
    }
  })

  it('caches Honeypot.is by how complete the answer is and skips a miss', async () => {
    expect(honeypotTtl({ honeypotResult: { isHoneypot: true }, simulationResult: { sellTax: 40, maxSell: { token: 0 } } })).toBe(GOPLUS_RECORD_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0 } })).toBe(GOPLUS_ADDRESS_CLEAN_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: false } })).toBe(GOPLUS_EMPTY_TTL)
    expect(honeypotTtl({ simulationSuccess: false, honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0 } })).toBe(GOPLUS_EMPTY_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: true }, simulationResult: { sellTax: 40, buyTax: 'n/a' } })).toBe(GOPLUS_EMPTY_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: null } })).toBe(GOPLUS_EMPTY_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: null } })).toBe(GOPLUS_EMPTY_TTL)
    expect(honeypotTtl({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: '0' } })).toBe(GOPLUS_ADDRESS_CLEAN_TTL)
    expect(honeypotTtl({})).toBeNull()
    const env = testEnv()
    let honeypotCalls = 0
    const other = '0x0000000000000000000000000000000000000004'
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (!url.startsWith('https://api.honeypot.is/')) return undefined
        honeypotCalls += 1
        if (url.includes(other)) return new Response('no', { status: 500 })
        if (url.includes(SPENDER)) return { honeypotResult: { isHoneypot: false } }
        return { honeypotResult: { isHoneypot: true }, simulationResult: { sellTax: 40, maxSell: { token: 0, tokenWei: '0' } } }
      },
    )
    try {
      const approval = encode('095ea7b3', [BigInt(USER), 1n])
      const flagged = await post(env, tx(approval, 56, { to: TOKEN }))
      const flaggedBody = await flagged.json() as CheckBody
      const codes = flaggedBody.reasons.map((reason) => reason.code)
      expect(flaggedBody.verdict).toBe('danger')
      expect(codes).toContain('honeypot')
      expect(codes).toContain('cannot_sell')
      expect(codes).toContain('high_tax')
      expect(env.CACHE.expirations.get(`honeypot:56:${TOKEN}`)).toBe(GOPLUS_RECORD_TTL)
      const partial = await post(env, tx(approval, 56, { to: SPENDER }))
      const partialBody = await partial.json() as CheckBody
      expect(partialBody.reasons.map((reason) => reason.code)).not.toContain('honeypot')
      expect(env.CACHE.expirations.get(`honeypot:56:${SPENDER}`)).toBe(GOPLUS_EMPTY_TTL)
      const missed = await post(env, tx(approval, 56, { to: other }))
      expect((await missed.json() as CheckBody).reasons.map((reason) => reason.code)).toContain('provider_failed')
      expect(env.CACHE.expirations.has(`honeypot:56:${other}`)).toBe(false)
      const again = honeypotCalls
      await post(env, tx(approval, 56, { to: TOKEN, from: SPENDER }))
      await post(env, tx(approval, 56, { to: other, from: USER }))
      expect(honeypotCalls).toBe(again + 1)
    } finally {
      calls.restore()
    }
  })

  it('stays incomplete when GoPlus address security fails for an approval', async () => {
    for (const chainId of [56, 8453] as const) {
      clearGoPlusRateLimitForTests()
      const calls = installFetch(
        (body) => {
          if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
          return undefined
        },
        (url) => {
          if (url.includes('/address_security/')) return { code: 4029, message: 'too many requests' }
          if (url.includes('/token_security/')) {
            return { code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' } } }
          }
          if (url.startsWith('https://api.honeypot.is/')) {
            return { honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0 } }
          }
          return undefined
        },
      )
      try {
        const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), chainId))
        const body = await response.json() as CheckBody
        expect(body.complete).toBe(false)
        expect(body.verdict).toBe('warn')
        expect(body.score).toBeLessThanOrEqual(85)
        expect(body.providers?.honeypot).toBe('answered')
        expect(body.providers?.goplus).toBe('failed')
        expect(body.reasons.some((reason) => reason.message.startsWith('GoPlus'))).toBe(true)
      } finally {
        clearGoPlusRateLimitForTests()
        calls.restore()
      }
    }
  })

  it('is incomplete for a plain transfer when GoPlus gives no answer for the recipient', async () => {
    clearGoPlusRateLimitForTests()
    const recipient = '0x0000000000000000000000000000000000000004'
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_getCode') {
          const address = String(body.params[0] ?? '').toLowerCase()
          return rpcOk(address === recipient ? '0x' : '0x6001')
        }
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('gopluslabs.io')) return { code: 4029, message: 'too many requests' }
        if (url.startsWith('https://api.honeypot.is/')) {
          return { honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } }
        }
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx(encode('a9059cbb', [BigInt(recipient), 1n]), 56))
      const body = await response.json() as CheckBody
      // The unanswered recipient may be a flagged one, so this must not read as a full check.
      expect(body.complete).toBe(false)
      expect(body.verdict).toBe('warn')
      expect(body.providers?.honeypot).toBe('answered')
      expect(body.providers?.goplus).toBe('failed')
      const missed = body.reasons.find((reason) => reason.message.startsWith('GoPlus'))
      expect(missed?.message).toMatch(/other providers were used where possible/)
      expect(missed?.message).not.toMatch(/incomplete/i)
      expect(body.reasons.every((reason) => !/incomplete/i.test(reason.message))).toBe(true)
      expect(body.explanation).toContain(INCOMPLETE_NOTE)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('caps a safe verdict when GoPlus has no usable token row and Honeypot.is fails', async () => {
    const usdc = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
    const recipient = '0x0000000000000000000000000000000000000004'
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_getCode') {
          const address = String(body.params[0] ?? '').toLowerCase()
          return rpcOk(address === recipient ? '0x' : '0x6001')
        }
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) return { code: 1, result: { [usdc]: {} } }
        if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0' } }
        if (url.startsWith('https://api.honeypot.is/')) return new Response('no', { status: 503 })
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx(encode('a9059cbb', [BigInt(recipient), 1n]), 8453, { to: usdc }))
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).not.toContain('unknown_token')
      expect(body.complete).toBe(false)
      expect(body.verdict).toBe('warn')
      expect(body.score).toBeLessThanOrEqual(85)
      expect(body.providers?.honeypot).toBe('failed')
      expect(body.providers?.goplus).toBe('answered')
    } finally {
      calls.restore()
    }
  })

  it('keeps a honeypot flag when the Honeypot.is simulation did not succeed', async () => {
    const env = testEnv()
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) return { code: 1, result: { [TOKEN]: { buy_tax: '0' } } }
        if (url.startsWith('https://api.honeypot.is/')) {
          return { simulationSuccess: false, honeypotResult: { isHoneypot: true }, simulationResult: { sellTax: 0 } }
        }
        return undefined
      },
    )
    try {
      const response = await post(env, tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 8453))
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).toContain('honeypot')
      expect(body.complete).toBe(false)
      expect(body.verdict).toBe('danger')
      expect(env.CACHE.expirations.get(`honeypot:8453:${TOKEN}`)).toBe(GOPLUS_EMPTY_TTL)
    } finally {
      calls.restore()
    }
  })

  it('stays incomplete when code and GoPlus address security both fail', async () => {
    const run = async (data: string) => {
      clearGoPlusRateLimitForTests()
      const calls = installFetch(
        (body) => {
          if (body.method === 'eth_getCode') throw new Error('code down')
          if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
          return undefined
        },
        (url) => {
          if (url.includes('/address_security/')) return { code: 4029, message: 'too many requests' }
          return undefined
        },
      )
      try {
        const response = await post(testEnv(), tx(data, 8453))
        const body = await response.json() as CheckBody
        expect(body.complete).toBe(false)
        expect(body.verdict).toBe('warn')
        expect(body.score).toBeLessThanOrEqual(85)
      } finally {
        clearGoPlusRateLimitForTests()
        calls.restore()
      }
    }
    await run('0x')
    await run('0xdeadbeef')
  })

  it('stays incomplete when an approval spender is past the address cap', async () => {
    const spenders = Array.from({ length: 8 }, (_, index) => `0x${(index + 10).toString(16).padStart(40, '0')}`)
    const seen: string[] = []
    const calls = installFetch(
      (body) => {
        if (body.method !== 'eth_simulateV1') return undefined
        return rpcOk([
          {
            calls: [
              {
                status: '0x1',
                returnData: '0x',
                logs: spenders.map((spender) => ({
                  address: TOKEN,
                  topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(spender))],
                  data: word(1n),
                })),
              },
            ],
          },
        ])
      },
      (url) => {
        if (url.includes('/address_security/')) seen.push(url)
        if (url.includes('/token_security/')) {
          return { code: 1, result: { [TOKEN]: { is_honeypot: '0', cannot_sell_all: '0' } } }
        }
        if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0' } }
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx('0x', 8453))
      const body = await response.json() as CheckBody
      const late = spenders[spenders.length - 1]
      expect(seen.some((url) => url.includes(late))).toBe(false)
      expect(seen.length).toBe(8)
      expect(body.providers?.goplus).toBe('answered')
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('does not treat an empty GoPlus address body as a clean answer', async () => {
    let bare = 0
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (!url.includes('/address_security/')) return undefined
        if (url.includes(SPENDER)) return { code: 1, result: { phishing_activities: '0' } }
        bare += 1
        return bare === 1 ? { code: 1, result: {} } : { code: 1 }
      },
    )
    try {
      const empty = await post(testEnv(), tx('0x', 8453))
      const emptyBody = await empty.json() as CheckBody
      expect(emptyBody.reasons.some((reason) => reason.message.includes('empty result'))).toBe(true)
      expect(emptyBody.providers?.goplus).toBe('failed')
      expect(emptyBody.complete).toBe(false)
      expect(emptyBody.verdict).toBe('warn')
      expect(emptyBody.score).toBeLessThanOrEqual(85)
      const missing = await post(testEnv(), tx('0x', 8453, { to: USER }))
      const missingBody = await missing.json() as CheckBody
      expect(missingBody.providers?.goplus).toBe('failed')
      expect(missingBody.complete).toBe(false)
      const clean = await post(testEnv(), tx('0x', 8453, { to: SPENDER }))
      const cleanBody = await clean.json() as CheckBody
      expect(cleanBody.providers?.goplus).toBe('answered')
      expect(cleanBody.complete).toBe(true)
      expect(cleanBody.verdict).toBe('safe')
    } finally {
      calls.restore()
    }
  })

  it('stays incomplete when a sixth token is past the reputation cap', async () => {
    const tokens = [4, 5, 6, 7, 8, 9].map((n) => `0x${n.toString(16).padStart(40, '0')}`)
    let lookedUp = ''
    const calls = installFetch(
      (body) => {
        if (body.method !== 'eth_simulateV1') return undefined
        return rpcOk([
          {
            calls: [
              {
                status: '0x1',
                returnData: '0x',
                logs: tokens.map((token) => ({
                  address: token,
                  topics: [TRANSFER_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
                  data: word(1n),
                })),
              },
            ],
          },
        ])
      },
      (url) => {
        if (url.includes('/token_security/')) lookedUp = url
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx('0x', 56))
      const body = await response.json() as CheckBody
      const queried = new URL(lookedUp).searchParams.get('contract_addresses')?.split(',') ?? []
      expect(queried).toHaveLength(5)
      expect(tokens.some((token) => !queried.includes(token))).toBe(true)
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('caps the verdict when GoPlus and Honeypot.is both fail', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('gopluslabs.io')) return { code: 4029, message: 'too many requests' }
        if (url.startsWith('https://api.honeypot.is/')) return new Response('no', { status: 503 })
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56))
      const body = await response.json() as CheckBody
      expect(body.complete).toBe(false)
      expect(body.verdict).toBe('warn')
      expect(body.score).toBeLessThanOrEqual(85)
      expect(body.providers?.goplus).toBe('failed')
      expect(body.providers?.honeypot).toBe('failed')
      const names = body.reasons.filter((reason) => reason.code === 'provider_failed').map((reason) => reason.message)
      expect(names.some((message) => message.startsWith('GoPlus'))).toBe(true)
      expect(names.some((message) => message.startsWith('Honeypot'))).toBe(true)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('routes a Base check to its own RPC and skips the registry warning', async () => {
    const env = testEnv({ RPC_URL_56: 'https://bsc.example', RPC_URL_8453: 'https://rpc.test' })
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/address_security/')) return { code: 1, result: { phishing_activities: '0' } }
        return undefined
      },
    )
    try {
      const response = await post(env, tx('0x', 8453))
      const body = await response.json() as CheckBody
      expect(calls.some((url) => url.startsWith('https://rpc.test'))).toBe(true)
      expect(calls.some((url) => url.startsWith('https://bsc.example'))).toBe(false)
      expect(calls.some((url) => url.includes('chain_id=8453') || url.includes('chainID=8453'))).toBe(true)
      expect(calls.some((url) => url.includes('chain_id=56') || url.includes('chainID=56'))).toBe(false)
      const note = body.reasons.find((reason) => reason.code === 'registry_unsupported')
      expect(note?.severity).toBe('info')
      expect(body.reasons.map((reason) => reason.code)).not.toContain('registry_unconfigured')
      expect(body.providers?.registry).toBe('skipped')
      expect(body.complete).toBe(true)
      expect(body.verdict).toBe('safe')
      const report = await handle(new Request(`https://custos.test/report/${TOKEN}?chainId=8453`), env)
      const reported = await report.json() as { configured: boolean; message?: string }
      expect(reported.configured).toBe(false)
      expect(reported.message).toContain('BNB Chain')
    } finally {
      calls.restore()
    }
  })

  it('does not call a canonical stablecoin unknown when GoPlus has no row', async () => {
    const usdt = '0x55d398326f99059ff775485246999027b3197955'
    const calls = installFetch(
      (body) => {
        if (body.method === 'eth_simulateV1') return rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }])
        return undefined
      },
      (url) => {
        if (url.includes('/token_security/')) return { code: 1, result: {} }
        return undefined
      },
    )
    try {
      const response = await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 56, { to: usdt }))
      const body = await response.json() as CheckBody
      expect(body.reasons.map((reason) => reason.code)).not.toContain('unknown_token')
      expect(body.providers?.honeypot).toBe('answered')
    } finally {
      calls.restore()
    }
  })

  it('does not fetch a GoPlus token on chain 97', async () => {
    const calls = installFetch()
    try {
      const response = await post(testEnv({ GOPLUS_APP_KEY: APP_KEY, GOPLUS_APP_SECRET: APP_SECRET }), tx())
      expect(response.status).toBe(200)
      expect(calls.some((url) => url.includes('gopluslabs.io'))).toBe(false)
    } finally {
      calls.restore()
    }
  })
})

describe('unlimited allowance to a known spender', () => {
  const PANCAKE_V2 = '0x10ed43c718714eb63d5aa57b78b54704e256024e'
  const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const traceApprovals = (spenders: string[]) => (body: RpcRequest) => {
    if (body.method !== 'debug_traceCall') return undefined
    return rpcOk({
      from: USER,
      to: TOKEN,
      value: '0x0',
      logs: spenders.map((spender) => ({
        address: TOKEN,
        topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(spender))],
        data: word(MAX),
      })),
    })
  }

  it('returns WARN for an unlimited approve to the PancakeSwap V2 router, scored like a finite approve', async () => {
    const calls = installFetch()
    try {
      const unlimited = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), 56))).json() as CheckBody
      const finite = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), 5n]), 56))).json() as CheckBody
      expect(unlimited.verdict).toBe('warn')
      expect(codes(unlimited)).toContain('unlimited_approval_known')
      expect(codes(unlimited)).not.toContain('unlimited_approval')
      expect(unlimited.reasons.find((reason) => reason.code === 'unlimited_approval_known')?.severity).toBe('warn')
      expect(unlimited.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(unlimited.explanation).toContain('Verdict: warn.')
      expect(unlimited.explanation).toContain('PancakeSwap V2 Router')
      expect(finite.verdict).toBe('warn')
      expect(unlimited.score).toBe(finite.score)
    } finally {
      calls.restore()
    }
  })

  it('still returns BLOCK for the same amount to an unknown spender', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 56))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.score).toBeLessThanOrEqual(30)
      expect(codes(body)).toContain('unlimited_approval')
      expect(codes(body)).not.toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('does not trust the PancakeSwap address on Base', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), 8453))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
      expect(codes(body)).not.toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('escalates to BLOCK when GoPlus flags the known spender', async () => {
    const calls = installFetch(undefined, (url) => {
      if (url.includes(`/address_security/${PANCAKE_V2}`)) return { code: 1, result: { phishing_activities: '1', cybercrime: '0' } }
      return undefined
    })
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), 56))).json() as CheckBody
      expect(calls.some((url) => url.includes(`/address_security/${PANCAKE_V2}`))).toBe(true)
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toEqual(expect.arrayContaining(['unlimited_approval_known', 'address_malicious']))
    } finally {
      calls.restore()
    }
  })

  it('warns on a trace approval to a known spender and blocks when an unknown spender is mixed in', async () => {
    const known = installFetch(traceApprovals([PANCAKE_V2]))
    try {
      const body = await (await post(testEnv({ TRACE_RPC_URL_56: 'https://trace.test' }), tx('0x', 56))).json() as CheckBody
      expect(body.simulation.mode).toBe('trace')
      expect(body.simulation.approvals[0]).toMatchObject({ spender: PANCAKE_V2, unlimited: true })
      expect(codes(body)).toContain('unlimited_approval_known')
      expect(codes(body)).not.toContain('unlimited_approval')
      expect(body.verdict).toBe('warn')
    } finally {
      known.restore()
    }
    const mixed = installFetch(traceApprovals([PANCAKE_V2, SPENDER]))
    try {
      const body = await (await post(testEnv({ TRACE_RPC_URL_56: 'https://trace.test' }), tx('0x', 56))).json() as CheckBody
      expect(body.simulation.mode).toBe('trace')
      expect(codes(body)).toEqual(expect.arrayContaining(['unlimited_approval_known', 'unlimited_approval']))
      expect(body.verdict).toBe('danger')
    } finally {
      mixed.restore()
    }
  })

  it('still flags a known spender address with no code as an EOA', async () => {
    const calls = installFetch((body) => {
      if (body.method === 'eth_getCode' && String(body.params[0]).toLowerCase() === PANCAKE_V2) return rpcOk('0x')
      return traceApprovals([PANCAKE_V2])(body)
    })
    try {
      const body = await (await post(testEnv({ TRACE_RPC_URL_56: 'https://trace.test' }), tx('0x', 56))).json() as CheckBody
      expect(codes(body)).toEqual(expect.arrayContaining(['unlimited_approval_known', 'approval_to_eoa']))
      expect(body.verdict).toBe('danger')
    } finally {
      calls.restore()
    }
  })

  it('returns WARN with the Permit2 message for an unlimited ERC-20 approve to Permit2', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PERMIT2), MAX]), 56))).json() as CheckBody
      expect(body.verdict).toBe('warn')
      expect(codes(body)).not.toContain('unlimited_approval')
      const reason = body.reasons.find((item) => item.code === 'unlimited_approval_known')
      expect(reason?.severity).toBe('warn')
      expect(reason?.message).toBe(UNLIMITED_PERMIT2)
      expect(reason?.message).not.toContain('router')
    } finally {
      calls.restore()
    }
  })

  it('treats a spender word with non-zero high bytes as unknown', async () => {
    const calls = installFetch()
    try {
      const dirty = (1n << 200n) | BigInt(PANCAKE_V2)
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [dirty, MAX]), 56))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
      expect(codes(body)).not.toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('escalates to BLOCK when ScamSniffer lists the known spender', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      return [PANCAKE_V2]
    })
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), 56))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toEqual(expect.arrayContaining(['unlimited_approval_known', 'scam_blacklist']))
    } finally {
      calls.restore()
    }
  })

  it('does not trust the PancakeSwap address on chain 97', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), 97))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
      expect(codes(body)).not.toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('warns on an eth_simulateV1 approval to a known spender', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'eth_simulateV1') return undefined
      return rpcOk([{
        calls: [{
          status: '0x1',
          returnData: '0x',
          logs: [{ address: TOKEN, topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(PANCAKE_V2))], data: word(MAX) }],
        }],
      }])
    })
    try {
      const body = await (await post(testEnv(), tx('0x', 56))).json() as CheckBody
      expect(body.simulation.mode).toBe('simulate')
      expect(body.simulation.approvals[0]).toMatchObject({ spender: PANCAKE_V2, unlimited: true })
      expect(codes(body)).toContain('unlimited_approval_known')
      expect(codes(body)).not.toContain('unlimited_approval')
      expect(body.verdict).toBe('warn')
    } finally {
      calls.restore()
    }
  })

  it('does not let a limited approval hide a later unlimited approval to the same spender', async () => {
    const OTHER = '0x0000000000000000000000000000000000000004'
    const approvalLog = (address: string, amount: bigint) => ({
      address,
      topics: [APPROVAL_TOPIC, word(BigInt(USER)), word(BigInt(SPENDER))],
      data: word(amount),
    })
    for (const logs of [
      // A limited approval on another token (e.g. a fake log from the called contract) first.
      [approvalLog(OTHER, 5n), approvalLog(TOKEN, MAX)],
      // A limited then an unlimited approval on the same token.
      [approvalLog(TOKEN, 5n), approvalLog(TOKEN, MAX)],
    ]) {
      const calls = installFetch((body) => {
        if (body.method !== 'debug_traceCall') return undefined
        return rpcOk({ from: USER, to: TOKEN, value: '0x0', logs })
      })
      try {
        const body = await (await post(testEnv({ TRACE_RPC_URL_56: 'https://trace.test' }), tx('0x', 56))).json() as CheckBody
        expect(body.simulation.mode).toBe('trace')
        expect(codes(body)).toEqual(expect.arrayContaining(['approval', 'unlimited_approval']))
        expect(body.verdict).toBe('danger')
      } finally {
        calls.restore()
      }
    }
  })
})

interface CheckBody {
  verdict: string
  score: number
  complete: boolean
  providers?: { goplus: string; honeypot: string; scamSniffer: string; registry: string }
  reasons: { code: string; severity: string; message: string; explanation?: string }[]
  simulation: {
    mode: string
    success: boolean
    revertReason: string | null
    approvals: { unlimited: boolean }[]
    assetChanges: { asset: string; from: string; to: string; amount: string }[]
  }
  explanation: string
}

describe('Ethereum, Arbitrum One and Polygon', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const BAD = '0x00000000000000000000000000000000000000bd'
  const CASES = [
    { chainId: 1, usdc: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48', router: '0x7a250d5630b4cf539739df2c5dacb4c659f2488d', name: 'Uniswap V2 Router', honeypotIs: true },
    { chainId: 42161, usdc: '0xaf88d065e77c8cc2239327c5edb3a432268e5831', router: '0xa51afafe0263b40edaef0df8781ea9aa03e381a3', name: 'Uniswap Universal Router', honeypotIs: false },
    { chainId: 137, usdc: '0x3c499c542cef5e3811e1192ce70d8cc03d5c3359', router: '0xa5e0829caced8ffdd4de3c43696c57f7d7a678ff', name: 'QuickSwap V2 Router', honeypotIs: false },
  ] as const

  /** GoPlus answers with a complete, clean token row for `token`, and clean address rows unless flagged. */
  const providers = (token: string, change: { honeypot?: boolean; flagged?: string } = {}) => (url: string) => {
    if (url.includes('/token_security/')) {
      return { code: 1, result: { [token]: { is_honeypot: change.honeypot ? '1' : '0', cannot_sell_all: '0' } } }
    }
    if (url.includes('/address_security/')) {
      const flagged = change.flagged !== undefined && url.includes(`/address_security/${change.flagged}`)
      return { code: 1, result: { phishing_activities: flagged ? '1' : '0', cybercrime: '0' } }
    }
    return undefined
  }

  it('accepts chain 1, 42161 and 137 and still rejects an unknown chain', () => {
    for (const chainId of [1, 42161, 137] as const) {
      expect(isChainId(chainId)).toBe(true)
      expect(parseTx(tx('0x', chainId)).chainId).toBe(chainId)
    }
    expect(CHAIN_IDS).toEqual([1, 10, 56, 97, 137, 480, 999, 3338, 4663, 5042, 8453, 42161, 43114, 99901])
    expect(isChainId(11)).toBe(false)
    expect(() => parseTx(tx('0x', 97, { chainId: 11 }))).toThrow('chainId must be 1, 10, 56, 97, 137, 480, 999, 3338, 4663, 5042, 8453, 42161, 43114, or 99901.')
  })

  for (const { chainId, usdc, router, name, honeypotIs } of CASES) {
    describe(`chain ${chainId}`, () => {
      it('returns non-danger for a limited USDC approval to a known router, with no registry and the right providers', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc))
        try {
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(router), 1_000_000n]), chainId, { to: usdc }))).json() as CheckBody
          expect(body.verdict).not.toBe('danger')
          expect(body.complete).toBe(true)
          expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
          expect(codes(body)).toContain('registry_unsupported')
          expect(body.providers?.registry).toBe('skipped')
          expect(body.providers?.goplus).toBe('answered')
          expect(body.providers?.honeypot).toBe(honeypotIs ? 'answered' : 'skipped')
          expect(calls.some((url) => url.includes(`/token_security/${chainId}?`))).toBe(true)
          expect(calls.some((url) => url.startsWith('https://api.honeypot.is/') && url.includes(`chainID=${chainId}`))).toBe(honeypotIs)
          expect(calls.some((url) => url.includes('publicnode'))).toBe(false)
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it(`returns WARN, not BLOCK, for an unlimited approval to the ${name}`, async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc))
        try {
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(router), MAX]), chainId, { to: usdc }))).json() as CheckBody
          expect(body.verdict).toBe('warn')
          expect(codes(body)).toContain('unlimited_approval_known')
          expect(codes(body)).not.toContain('unlimited_approval')
          expect(body.explanation).toContain(name)
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('trusts Permit2 the same way', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc))
        try {
          const permit2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(permit2), MAX]), chainId, { to: usdc }))).json() as CheckBody
          expect(body.verdict).toBe('warn')
          expect(codes(body)).toContain('unlimited_approval_known')
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('returns BLOCK for an unlimited approval to an unknown spender', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc))
        try {
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), chainId, { to: usdc }))).json() as CheckBody
          expect(body.verdict).toBe('danger')
          expect(codes(body)).toContain('unlimited_approval')
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('returns BLOCK for a limited approval to a GoPlus-flagged spender', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc, { flagged: BAD }))
        try {
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(BAD), 1_000_000n]), chainId, { to: usdc }))).json() as CheckBody
          expect(calls.some((url) => url.includes(`/address_security/${BAD}?chain_id=${chainId}`))).toBe(true)
          expect(body.verdict).toBe('danger')
          expect(codes(body)).toContain('address_malicious')
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('returns BLOCK for an approval on a token GoPlus flags as a honeypot', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(TOKEN, { honeypot: true }))
        try {
          const body = await (await post(testEnv(), tx(encode('095ea7b3', [BigInt(router), 1n]), chainId))).json() as CheckBody
          expect(body.verdict).toBe('danger')
          expect(codes(body)).toContain('honeypot')
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })
    })
  }

  it('labels the native coin ETH on chains 1 and 42161 and POL on 137', async () => {
    for (const [chainId, symbol] of [[1, 'ETH'], [42161, 'ETH'], [137, 'POL']] as const) {
      const calls = installFetch((body) => {
        if (body.method !== 'debug_traceCall') return undefined
        return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
      })
      try {
        const env = { ...testEnv(), [`TRACE_RPC_URL_${chainId}`]: 'https://trace.test' }
        const body = await (await post(env, tx('0x', chainId, { to: SPENDER, value: '16' }))).json() as CheckBody
        expect(body.simulation.assetChanges[0]?.asset).toBe(symbol)
      } finally {
        calls.restore()
      }
    }
  })
})

describe('Arc (5042)', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const ARC_USDC = '0x3600000000000000000000000000000000000000'
  const ARC_EURC = '0xbef5f6d51cb62b58e6a8f77868681825c6fe21c1'
  const env = () => ({ ...testEnv(), RPC_URL_5042: 'https://rpc.test' })
  const goplusTokenOnly = (calls: string[]) =>
    calls.every((url) => !url.startsWith('https://api.honeypot.is/') && !(url.startsWith('https://api.gopluslabs.io/') && !url.includes('/token_security/5042?')))

  it('accepts chain 5042 and uses mainnet values only', () => {
    expect(isChainId(5042)).toBe(true)
    expect(isChainId(5042002)).toBe(false)
    expect(parseTx(tx('0x', 5042)).chainId).toBe(5042)
    expect(chainProfile(5042).publicRpc).toBe('https://rpc.mainnet.arc.io')
    expect(chainProfile(5042).native.symbol).toBe('USDC')
    expect(chainProfile(5042).knownTokens.map((t) => t.symbol)).toEqual(['USDC', 'EURC', 'cirBTC', 'WETH'])
    expect(chainProfile(5042).tokenReputation).toBe(true)
    expect(chainProfile(5042).addressReputation).toBe(false)
    expect(chainProfile(5042).honeypot).toBe(false)
    expect(tokenDataMissing(5042)).toBe(false)
    expect(addressDataMissing(5042)).toBe(true)
    for (const chainId of [1, 56, 97, 137, 8453, 42161] as const) {
      expect(tokenDataMissing(chainId), String(chainId)).toBe(false)
      expect(addressDataMissing(chainId), String(chainId)).toBe(false)
      expect(chainProfile(chainId).addressReputation, String(chainId)).toBe(chainProfile(chainId).tokenReputation)
    }
  })

  it('checks the token with GoPlus but stays incomplete for a limited USDC approval: spender data is unavailable', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, (url) => {
      if (url.includes('/token_security/5042?')) return { code: 1, result: { [ARC_USDC]: { is_honeypot: '0', cannot_sell_all: '0' } } }
      return undefined
    })
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 5042, { to: ARC_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('warn')
      expect(body.complete).toBe(false)
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(codes(body)).toContain('token_data_unavailable')
      expect(body.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('GoPlus address security and Honeypot.is do not cover Arc')
      expect(codes(body)).toContain('registry_unsupported')
      expect(body.providers?.goplus).toBe('answered')
      expect(body.providers?.honeypot).toBe('skipped')
      expect(body.providers?.registry).toBe('skipped')
      expect(calls.some((url) => url.includes('/token_security/5042?'))).toBe(true)
      expect(goplusTokenOnly(calls)).toBe(true)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('returns BLOCK when GoPlus token security flags the token as a honeypot on Arc', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, (url) => {
      if (url.includes('/token_security/5042?')) return { code: 1, result: { [TOKEN]: { is_honeypot: '1', cannot_sell_all: '0' } } }
      return undefined
    })
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 5042))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(true)
      expect(goplusTokenOnly(calls)).toBe(true)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('never returns safe on missing data alone, for an unknown token', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 5042))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('returns BLOCK for an unlimited EURC approval to an unknown spender (calldata analysis still runs)', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 5042, { to: ARC_EURC }))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
    } finally {
      calls.restore()
    }
  })

  it('returns BLOCK for a spender on the ScamSniffer blacklist', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      return [SPENDER]
    })
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 5042, { to: ARC_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('scam_blacklist')
    } finally {
      calls.restore()
    }
  })

  it('labels the native coin USDC', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
    })
    try {
      const body = await (await post({ ...env(), TRACE_RPC_URL_5042: 'https://trace.test' }, tx('0x', 5042, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(body.simulation.assetChanges[0]?.asset).toBe('USDC')
    } finally {
      calls.restore()
    }
  })
})

describe('Elysium (99901)', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const ELYSIUM_USDC = '0xb47c4c8f73f009cc0c0d3f92b388d13e293f0b65'
  const ELYSIUM_WHYPE = '0xba876237b0f021a6c6d852d6c26e107997cc5e81'
  const env = () => ({ ...testEnv(), RPC_URL_99901: 'https://rpc.test' })
  const noReputationCalls = (calls: string[]) =>
    calls.every((url) => !url.startsWith('https://api.gopluslabs.io/') && !url.startsWith('https://api.honeypot.is/'))

  it('accepts chain 99901 only, with HYPE and the official tokens', () => {
    expect(isChainId(99901)).toBe(true)
    for (const other of [99801, 1339]) expect(isChainId(other)).toBe(false)
    expect(parseTx(tx('0x', 99901)).chainId).toBe(99901)
    expect(chainProfile(99901).name).toBe('Elysium')
    expect(chainProfile(99901).publicRpc).toBe('https://rpc.elysium.kinetiq.xyz')
    expect(chainProfile(99901).native.symbol).toBe('HYPE')
    expect(chainProfile(99901).knownTokens).toEqual([
      { symbol: 'WHYPE', address: ELYSIUM_WHYPE },
      { symbol: 'USDC', address: ELYSIUM_USDC },
    ])
    expect(chainProfile(99901).tokenReputation).toBe(false)
    expect(chainProfile(99901).addressReputation).toBe(false)
    expect(chainProfile(99901).honeypot).toBe(false)
    expect(chainProfile(99901).registry).toBe('unsupported')
    expect(tokenDataMissing(99901)).toBe(true)
    expect(addressDataMissing(99901)).toBe(true)
  })

  it('returns non-danger but incomplete for a limited USDC approval, with no GoPlus or Honeypot.is calls', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 99901, { to: ELYSIUM_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('warn')
      expect(body.complete).toBe(false)
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(codes(body)).toContain('token_data_unavailable')
      expect(body.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('GoPlus and Honeypot.is do not cover Elysium')
      expect(codes(body)).toContain('registry_unsupported')
      expect(body.providers?.goplus).toBe('skipped')
      expect(body.providers?.honeypot).toBe('skipped')
      expect(body.providers?.registry).toBe('skipped')
      expect(noReputationCalls(calls)).toBe(true)
    } finally {
      calls.restore()
    }
  })

  it('never returns safe on missing token-risk data, for an unknown token', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 99901))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
      expect(codes(body)).toContain('token_data_unavailable')
      expect(noReputationCalls(calls)).toBe(true)
    } finally {
      calls.restore()
    }
  })

  it('returns BLOCK for an unlimited approval to an unknown spender', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 99901, { to: ELYSIUM_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
    } finally {
      calls.restore()
    }
  })

  it('treats Permit2 as the only known spender: an unlimited approval to it is not danger', async () => {
    const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(PERMIT2), MAX]), 99901, { to: ELYSIUM_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('warn')
      expect(body.complete).toBe(false)
      expect(codes(body)).toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('returns BLOCK for a spender on the ScamSniffer blacklist', async () => {
    const calls = installFetch(undefined, (url) => {
      if (!url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return undefined
      return [SPENDER]
    })
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 99901, { to: ELYSIUM_USDC }))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('scam_blacklist')
    } finally {
      calls.restore()
    }
  })

  it('skips debug_traceCall without TRACE_RPC_URL_99901 and never reports safe', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      return undefined
    })
    try {
      const body = await (await post(env(), tx('0x', 99901, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).not.toContain('debug_traceCall')
      expect(methods).toContain('eth_simulateV1')
      expect(calls.some((url) => url.includes('kinetiq') || url.includes('alchemy'))).toBe(false)
      expect(body.verdict === 'safe' && body.complete === false).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('falls back from a rejected debug_traceCall and is not safe and complete on that basis', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'debug_traceCall') return { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'authenticated API key required' } }
      return undefined
    })
    try {
      const body = await (await post({ ...env(), TRACE_RPC_URL_99901: 'https://trace.test' }, tx('0x', 99901, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).toContain('debug_traceCall')
      expect(methods.indexOf('eth_simulateV1')).toBeGreaterThan(methods.indexOf('debug_traceCall'))
      expect(body.verdict === 'safe' && body.complete === false).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('labels the native coin HYPE', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
    })
    try {
      const body = await (await post({ ...env(), TRACE_RPC_URL_99901: 'https://trace.test' }, tx('0x', 99901, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(body.simulation.assetChanges[0]?.asset).toBe('HYPE')
    } finally {
      calls.restore()
    }
  })
})

describe('Robinhood Chain (4663)', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const USDG = '0x5fc5360d0400a0fd4f2af552add042d716f1d168'
  const WETH = '0x0bd7d308f8e1639fab988df18a8011f41eacad73'
  const BAD = '0x00000000000000000000000000000000000000bd'
  const env = () => ({ ...testEnv(), RPC_URL_4663: 'https://rpc.test' })
  /** GoPlus answers with a complete, clean token row for `token`, and clean address rows unless flagged. */
  const providers = (token: string, change: { honeypot?: boolean; flagged?: string } = {}) => (url: string) => {
    if (url.includes('/token_security/')) {
      return { code: 1, result: { [token]: { is_honeypot: change.honeypot ? '1' : '0', cannot_sell_all: '0' } } }
    }
    if (url.includes('/address_security/')) {
      const flagged = change.flagged !== undefined && url.includes(`/address_security/${change.flagged}`)
      return { code: 1, result: { phishing_activities: flagged ? '1' : '0', cybercrime: '0' } }
    }
    return undefined
  }

  it('accepts chain 4663 and rejects the testnet 46630, with ETH and the official tokens', () => {
    expect(isChainId(4663)).toBe(true)
    expect(isChainId(46630)).toBe(false)
    expect(parseTx(tx('0x', 4663)).chainId).toBe(4663)
    expect(() => parseTx(tx('0x', 97, { chainId: 46630 }))).toThrow('chainId must be')
    const profile = chainProfile(4663)
    expect(profile.name).toBe('Robinhood Chain')
    expect(profile.publicRpc).toBe('https://rpc.mainnet.chain.robinhood.com')
    expect(profile.native.symbol).toBe('ETH')
    expect(profile.knownTokens).toEqual([
      { symbol: 'WETH', address: WETH },
      { symbol: 'USDG', address: USDG },
    ])
    expect(profile.tokenReputation).toBe(true)
    expect(profile.addressReputation).toBe(true)
    expect(profile.approvalReputation).toBe(false)
    expect(profile.honeypot).toBe(false)
    expect(profile.registry).toBe('unsupported')
    expect(tokenDataMissing(4663)).toBe(false)
    expect(addressDataMissing(4663)).toBe(false)
  })

  it('returns non-danger for a limited USDG approval, with GoPlus, no Honeypot.is and no registry', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(USDG))
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 4663, { to: USDG }))).json() as CheckBody
      expect(body.verdict).not.toBe('danger')
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(codes(body)).toContain('registry_unsupported')
      expect(codes(body)).not.toContain('token_data_unavailable')
      expect(body.providers?.goplus).toBe('answered')
      expect(body.providers?.honeypot).toBe('skipped')
      expect(body.providers?.registry).toBe('skipped')
      expect(calls.some((url) => url.includes('/token_security/4663?'))).toBe(true)
      expect(calls.some((url) => url.includes(`/address_security/${SPENDER}?chain_id=4663`))).toBe(true)
      expect(calls.some((url) => url.startsWith('https://api.honeypot.is/'))).toBe(false)
      expect(calls.some((url) => url.includes('robinhood.com'))).toBe(false)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('returns BLOCK for an unlimited approval to an unknown spender', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(USDG))
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 4663, { to: USDG }))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('unlimited_approval')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('treats Permit2 as a known spender: an unlimited approval to it is WARN, not BLOCK', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(USDG))
    try {
      const permit2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(permit2), MAX]), 4663, { to: USDG }))).json() as CheckBody
      expect(body.verdict).toBe('warn')
      expect(codes(body)).toContain('unlimited_approval_known')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('returns BLOCK for a limited approval to a GoPlus-flagged spender', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(USDG, { flagged: BAD }))
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(BAD), 1_000_000n]), 4663, { to: USDG }))).json() as CheckBody
      expect(calls.some((url) => url.includes(`/address_security/${BAD}?chain_id=4663`))).toBe(true)
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('address_malicious')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('returns BLOCK for an approval on a token GoPlus flags as a honeypot', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(TOKEN, { honeypot: true }))
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 4663))).json() as CheckBody
      expect(body.verdict).toBe('danger')
      expect(codes(body)).toContain('honeypot')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('is incomplete and never safe when GoPlus fails', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, (url) => (url.startsWith('https://api.gopluslabs.io/') ? { code: 5000, message: 'error' } : undefined))
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 4663, { to: TOKEN }))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('falls back to eth_simulateV1 when debug_traceCall does not exist, and is never safe on an incomplete simulation', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'debug_traceCall') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method debug_traceCall does not exist/is not available' } }
      return undefined
    })
    try {
      const body = await (await post({ ...env(), TRACE_RPC_URL_4663: 'https://trace.test' }, tx('0x', 4663, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).toContain('debug_traceCall')
      expect(methods.indexOf('eth_simulateV1')).toBeGreaterThan(methods.indexOf('debug_traceCall'))
      expect(body.verdict === 'safe' && body.complete === false).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('skips debug_traceCall without TRACE_RPC_URL_4663 and never reports safe on an incomplete simulation', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'eth_simulateV1') return { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'execution timeout' } }
      return undefined
    })
    try {
      const body = await (await post(env(), tx('0x', 4663, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).not.toContain('debug_traceCall')
      expect(methods).toContain('eth_simulateV1')
      expect(calls.some((url) => url.includes('robinhood.com') || url.includes('alchemy'))).toBe(false)
      expect(body.verdict === 'safe' && body.complete === false).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('labels the native coin ETH', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
    })
    try {
      const body = await (await post({ ...env(), TRACE_RPC_URL_4663: 'https://trace.test' }, tx('0x', 4663, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(body.simulation.assetChanges[0]?.asset).toBe('ETH')
    } finally {
      calls.restore()
    }
  })
})

describe('peaq (3338)', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
  const TOKEN = '0x00000000000000000000000000000000000000aa'
  const env = (extra: Record<string, string> = {}) => ({ ...testEnv(), RPC_URL_3338: 'https://rpc.test', ...extra }) as AppEnv

  it('accepts chain 3338 and rejects the agung testnet 9990, with PEAQ, the public RPC and no known tokens', () => {
    expect(isChainId(3338)).toBe(true)
    expect(isChainId(9990)).toBe(false)
    expect(parseTx(tx('0x', 3338)).chainId).toBe(3338)
    expect(() => parseTx(tx('0x', 97, { chainId: 9990 }))).toThrow('chainId must be')
    expect(chainProfile(3338)).toMatchObject({ name: 'peaq', publicRpc: 'https://peaq-rpc.publicnode.com', native: { symbol: 'PEAQ' }, registry: 'unsupported', honeypot: false, testnet: false, knownTokens: [] })
    expect(chainProfile(3338).approvalReputation).toBe(false)
    expect([tokenDataMissing(3338), addressDataMissing(3338)]).toEqual([true, true])
  })

  it('has no token or spender source: incomplete, never safe, and no GoPlus or Honeypot.is calls', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 3338, { to: TOKEN }))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
      expect(codes(body)).toContain('token_data_unavailable')
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(calls.some((url) => url.includes('gopluslabs') || url.startsWith('https://api.honeypot.is/'))).toBe(false)
      const unlimited = await (await post(env(), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 3338, { to: TOKEN }))).json() as CheckBody
      expect(unlimited.verdict).toBe('danger')
    } finally {
      calls.restore()
    }
  })

  it('knows Permit2 as a spender, and labels the native coin PEAQ', async () => {
    const calls = installFetch((body) => {
      if (body.method !== 'debug_traceCall') return undefined
      return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
    })
    try {
      const body = await (await post(env({ TRACE_RPC_URL_3338: 'https://trace.test' }), tx('0x', 3338, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(body.simulation.assetChanges[0]?.asset).toBe('PEAQ')
      const permit = await (await post(env(), tx(encode('095ea7b3', [BigInt(PERMIT2), MAX]), 3338, { to: TOKEN }))).json() as CheckBody
      expect(codes(permit)).toContain('unlimited_approval_known')
    } finally {
      calls.restore()
    }
  })

  it('falls back to eth_call when the public RPC has no eth_simulateV1, and is never safe in call mode', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'eth_simulateV1') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } }
      return undefined
    })
    try {
      const body = await (await post(env(), tx('0x', 3338, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).not.toContain('debug_traceCall')
      expect(methods).toContain('eth_call')
      expect(body.simulation.mode).toBe('call')
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })
})

describe('HyperEVM (999), Avalanche (43114), Optimism (10) and World Chain (480)', () => {
  const codes = (body: CheckBody) => body.reasons.map((reason) => reason.code)
  const HYPE_USDC = '0xb88339cb7199b77e23db6e890353e22632ba630f'
  const AVAX_USDC = '0xb97ef9ef8734c71904d8002f8b6bc66dd9c48a6e'
  const OP_USDC = '0x0b2c639c533813f4aa9d7837caf62653d097ff85'
  const WORLD_USDC = '0x79a02482a880bce3f13e09da970dc34db4cd24d1'
  const BAD = '0x00000000000000000000000000000000000000bd'
  const env = (chainId: ChainId, extra: Record<string, string> = {}) => ({ ...testEnv(), [`RPC_URL_${chainId}`]: 'https://rpc.test', ...extra }) as AppEnv
  const goplusUrls = (calls: string[]) => calls.filter((url) => url.startsWith('https://api.gopluslabs.io/'))
  /** GoPlus answers with a clean token row for `token`, and clean address rows unless flagged. */
  const providers = (token: string, flagged?: string) => (url: string) => {
    if (url.includes('/token_security/')) return { code: 1, result: { [token]: { is_honeypot: '0', cannot_sell_all: '0' } } }
    if (url.includes('/address_security/')) {
      return { code: 1, result: { phishing_activities: flagged !== undefined && url.includes(flagged) ? '1' : '0', cybercrime: '0' } }
    }
    return undefined
  }

  it('accepts the four chains with the official RPCs, native coins and canonical tokens', () => {
    for (const chainId of [999, 43114, 10, 480] as const) {
      expect(isChainId(chainId)).toBe(true)
      expect(parseTx(tx('0x', chainId)).chainId).toBe(chainId)
      expect(chainProfile(chainId).registry).toBe('unsupported')
      expect(chainProfile(chainId).honeypot).toBe(false)
      expect(chainProfile(chainId).approvalReputation).toBe(false)
      expect(chainProfile(chainId).testnet).toBe(false)
    }
    expect(chainProfile(999)).toMatchObject({ name: 'HyperEVM', publicRpc: 'https://rpc.hyperliquid.xyz/evm', native: { symbol: 'HYPE' } })
    expect(chainProfile(43114)).toMatchObject({ name: 'Avalanche', publicRpc: 'https://api.avax.network/ext/bc/C/rpc', native: { symbol: 'AVAX' } })
    expect(chainProfile(10)).toMatchObject({ name: 'Optimism', publicRpc: 'https://mainnet.optimism.io', native: { symbol: 'ETH' } })
    expect(chainProfile(480)).toMatchObject({ name: 'World Chain', publicRpc: 'https://worldchain-mainnet.g.alchemy.com/public', native: { symbol: 'ETH' } })
    expect(chainProfile(999).knownTokens).toEqual([
      { symbol: 'WHYPE', address: '0x5555555555555555555555555555555555555555' },
      { symbol: 'USDC', address: HYPE_USDC },
    ])
    expect(chainProfile(43114).knownTokens.map((token) => token.symbol)).toEqual(['USDC', 'USDT', 'WAVAX'])
    expect(chainProfile(10).knownTokens.map((token) => token.symbol)).toEqual(['USDC', 'USDT', 'WETH'])
    expect(chainProfile(480).knownTokens.map((token) => token.symbol)).toEqual(['USDC', 'WETH'])
    expect(([999, 43114, 10, 480] as const).map((id) => [tokenDataMissing(id), addressDataMissing(id)])).toEqual([
      [true, true], [false, false], [false, false], [false, true],
    ])
  })

  for (const { chainId, usdc } of [{ chainId: 43114, usdc: AVAX_USDC }, { chainId: 10, usdc: OP_USDC }] as const) {
    describe(`GoPlus token and address security on chain ${chainId}`, () => {
      it('returns non-danger for a limited USDC approval, with GoPlus, no Honeypot.is and no registry', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc))
        try {
          const body = await (await post(env(chainId), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), chainId, { to: usdc }))).json() as CheckBody
          expect(body.verdict).not.toBe('danger')
          expect(codes(body)).toContain('registry_unsupported')
          expect(codes(body)).not.toContain('token_data_unavailable')
          expect(body.providers?.goplus).toBe('answered')
          expect(body.providers?.honeypot).toBe('skipped')
          expect(calls.some((url) => url.includes(`/token_security/${chainId}?`))).toBe(true)
          expect(calls.some((url) => url.includes(`/address_security/${SPENDER}?chain_id=${chainId}`))).toBe(true)
          expect(calls.some((url) => url.startsWith('https://api.honeypot.is/'))).toBe(false)
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('returns BLOCK for an unlimited approval to an unknown spender and for a GoPlus-flagged spender', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, providers(usdc, BAD))
        try {
          const unlimited = await (await post(env(chainId), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), chainId, { to: usdc }))).json() as CheckBody
          expect(unlimited.verdict).toBe('danger')
          expect(codes(unlimited)).toContain('unlimited_approval')
          const flagged = await (await post(env(chainId), tx(encode('095ea7b3', [BigInt(BAD), 1_000_000n]), chainId, { to: usdc }))).json() as CheckBody
          expect(flagged.verdict).toBe('danger')
          expect(codes(flagged)).toContain('address_malicious')
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })

      it('is incomplete and never safe when GoPlus fails', async () => {
        clearGoPlusRateLimitForTests()
        const calls = installFetch(undefined, (url) => (url.startsWith('https://api.gopluslabs.io/') ? { code: 5000, message: 'error' } : undefined))
        try {
          const body = await (await post(env(chainId), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), chainId, { to: TOKEN }))).json() as CheckBody
          expect(body.verdict).not.toBe('safe')
          expect(body.complete).toBe(false)
        } finally {
          clearGoPlusRateLimitForTests()
          calls.restore()
        }
      })
    })
  }

  it('World Chain checks tokens with GoPlus but not spenders, so a spender is a gap', async () => {
    clearGoPlusRateLimitForTests()
    const calls = installFetch(undefined, providers(WORLD_USDC))
    try {
      const body = await (await post(env(480), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 480, { to: WORLD_USDC }))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(codes(body)).toContain('token_data_unavailable')
      expect(body.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('GoPlus address security and Honeypot.is do not cover World Chain')
      expect(calls.some((url) => url.includes('/token_security/480?'))).toBe(true)
      expect(calls.some((url) => url.includes('/address_security/'))).toBe(false)
      expect(calls.some((url) => url.startsWith('https://api.honeypot.is/'))).toBe(false)
      const unlimited = await (await post(env(480), tx(encode('095ea7b3', [BigInt(SPENDER), MAX]), 480, { to: WORLD_USDC }))).json() as CheckBody
      expect(unlimited.verdict).toBe('danger')
    } finally {
      clearGoPlusRateLimitForTests()
      calls.restore()
    }
  })

  it('HyperEVM has no token or spender source: incomplete, never safe, and no GoPlus or Honeypot.is calls', async () => {
    const calls = installFetch()
    try {
      const body = await (await post(env(999), tx(encode('095ea7b3', [BigInt(SPENDER), 1_000_000n]), 999, { to: HYPE_USDC }))).json() as CheckBody
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
      expect(body.reasons.some((reason) => reason.severity === 'danger')).toBe(false)
      expect(body.reasons.find((reason) => reason.code === 'token_data_unavailable')?.message).toContain('GoPlus and Honeypot.is do not cover HyperEVM')
      expect(goplusUrls(calls)).toEqual([])
      expect(calls.some((url) => url.startsWith('https://api.honeypot.is/'))).toBe(false)
      const unknown = await (await post(env(999), tx(encode('095ea7b3', [BigInt(SPENDER), 1n]), 999))).json() as CheckBody
      expect(unknown.verdict).not.toBe('safe')
      expect(unknown.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('labels the native coin per chain', async () => {
    for (const [chainId, symbol] of [[999, 'HYPE'], [43114, 'AVAX'], [10, 'ETH'], [480, 'ETH']] as const) {
      const calls = installFetch((body) => {
        if (body.method !== 'debug_traceCall') return undefined
        return rpcOk({ from: USER, to: SPENDER, value: '0x10', type: 'CALL' })
      })
      try {
        const body = await (await post(env(chainId, { [`TRACE_RPC_URL_${chainId}`]: 'https://trace.test' }), tx('0x', chainId, { to: SPENDER, value: '16' }))).json() as CheckBody
        expect(body.simulation.assetChanges[0]?.asset).toBe(symbol)
      } finally {
        calls.restore()
      }
    }
  })

  it('Avalanche falls back from trace to eth_simulateV1 to eth_call, and is never safe in call mode', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'debug_traceCall') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method debug_traceCall does not exist' } }
      if (body.method === 'eth_simulateV1') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } }
      return undefined
    })
    try {
      const body = await (await post(env(43114, { TRACE_RPC_URL_43114: 'https://trace.test' }), tx('0x', 43114, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods.indexOf('eth_simulateV1')).toBeGreaterThan(methods.indexOf('debug_traceCall'))
      expect(methods.indexOf('eth_call')).toBeGreaterThan(methods.indexOf('eth_simulateV1'))
      expect(body.simulation.mode).toBe('call')
      expect(codes(body)).toContain('trace_unavailable')
      expect(body.verdict).not.toBe('safe')
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })

  it('Avalanche without a trace URL skips debug_traceCall and uses eth_call when eth_simulateV1 is rejected', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'eth_simulateV1') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } }
      return undefined
    })
    try {
      const body = await (await post(env(43114), tx('0x', 43114, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).not.toContain('debug_traceCall')
      expect(methods).toContain('eth_call')
      expect(body.simulation.mode).toBe('call')
      expect(body.verdict).not.toBe('safe')
    } finally {
      calls.restore()
    }
  })

  it('World Chain falls back to eth_call when the public RPC rejects eth_simulateV1', async () => {
    const methods: string[] = []
    const calls = installFetch((body) => {
      methods.push(String(body.method))
      if (body.method === 'eth_simulateV1') return { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'Only core evm requests are allowed' } }
      return undefined
    })
    try {
      const body = await (await post(env(480), tx('0x', 480, { to: SPENDER, value: '16' }))).json() as CheckBody
      expect(methods).not.toContain('debug_traceCall')
      expect(methods).toContain('eth_call')
      expect(body.simulation.mode).toBe('call')
      expect(body.complete).toBe(false)
    } finally {
      calls.restore()
    }
  })
})
