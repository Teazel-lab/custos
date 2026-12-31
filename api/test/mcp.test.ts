import { describe, expect, it } from 'vitest'
import { EXECUTE_NOTICE, HANDLE_NOTICE } from '../src/activate'
import { resetReputationCaches } from '../src/agentrep'
import { handle } from '../src/index'
import type { AppEnv } from '../src/types'

const PRESIGN = ['custos_check', 'BSC, 56', 'Base (8453)', 'setApprovalForAll', 'On danger: do not sign or submit; say why.', 'On warn, or complete false: show it; get an explicit yes.', 'unchecked', 'Never send a private key', 'Use custos_activate only if the user asks.', 'you can offer custos_log_check; call it only after a yes', 'custos_check_signature', 'chain solana: transaction, signer', 'starknet: account, calls', 'sui: transaction, sender', 'tron: transaction', 'ton: transaction', 'near: transaction', 'stellar: transaction, signer', 'do not sign or submit', 'times out']
const FROM = '0x0000000000000000000000000000000000000001'
const TO = '0x0000000000000000000000000000000000000002'

interface Counter { calls: number; allow: boolean }

function env(options: { check?: Counter; mcp?: Counter; reputation?: Counter; stats?: Counter; store?: Map<string, string> } = {}): AppEnv {
  const store = options.store
  const limiter = (counter?: Counter) => ({
    async limit() {
      if (counter) counter.calls += 1
      return { success: counter?.allow !== false }
    },
  })
  return {
    CACHE: {
      async get(key: string) { return store?.get(key) ?? null },
      async put(key: string, value: string) { store?.set(key, value) },
      async delete(key: string) { store?.delete(key) },
    },
    CHECK_LIMIT: limiter(options.check),
    MCP_LIMIT: limiter(options.mcp),
    ...(options.reputation ? { REPUTATION_LIMIT: limiter(options.reputation) } : {}),
    ...(options.stats ? { STATS_LIMIT: limiter(options.stats) } : {}),
    LLM_BASE_URL: 'https://api.openai.com/v1',
    LLM_MODEL: 'gpt-4o-mini',
    RPC_URL_56: 'https://rpc56.test',
    RPC_URL_97: 'https://rpc97.test',
    RPC_URL_8453: 'https://rpc8453.test',
  }
}

function rpcOk(result: unknown) {
  return { jsonrpc: '2.0', id: 1, result }
}

function word(value: bigint): string {
  return '0x' + value.toString(16).padStart(64, '0')
}

function installFetch(options: { rpcDown?: boolean } = {}): { restore: () => void; count: () => number } {
  const original = globalThis.fetch
  let count = 0
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    count += 1
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (options.rpcDown && url.startsWith('https://rpc')) return new Response('upstream secret detail', { status: 503 })
    if (url.startsWith('https://rpc56.test') || url.startsWith('https://rpc97.test') || url.startsWith('https://rpc8453.test')) {
      const body = JSON.parse(String(init?.body)) as { method: string; params?: unknown[] }
      if (body.method === 'eth_chainId') {
        const chain = url.startsWith('https://rpc56.test') ? '0x38' : url.startsWith('https://rpc8453.test') ? '0x2105' : '0x61'
        return Response.json(rpcOk(chain))
      }
      if (body.method === 'eth_getCode') return Response.json(rpcOk('0x'))
      if (body.method === 'eth_estimateGas') return Response.json(rpcOk('0x5208'))
      if (body.method === 'eth_getTransactionCount') return Response.json(rpcOk('0x2a'))
      if (body.method === 'eth_simulateV1') {
        return Response.json(rpcOk([{ calls: [{ status: '0x1', returnData: '0x', logs: [] }] }]))
      }
      if (body.method === 'eth_call') {
        const data = String((body.params?.[0] as { data?: string } | undefined)?.data ?? '')
        if (data.startsWith('0xb3df5a4a')) return Response.json(rpcOk('0x' + '0'.repeat(64 * 5)))
        return Response.json(rpcOk(word(0n)))
      }
      throw new Error(`unexpected rpc ${body.method}`)
    }
    if (url.startsWith('https://raw.githubusercontent.com/scamsniffer/')) return Response.json([])
    if (url.startsWith('https://api.gopluslabs.io/')) return Response.json({ code: 1, result: {} })
    if (url.startsWith('https://api.honeypot.is/')) {
      return Response.json({ honeypotResult: { isHoneypot: false }, simulationResult: { sellTax: 0, buyTax: 0 } })
    }
    throw new Error(`unexpected url ${url}`)
  }
  return { restore: () => { globalThis.fetch = original }, count: () => count }
}

function raw(body: string, headers?: HeadersInit): Request {
  return new Request('https://custos.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body,
  })
}

const CHECK_ARGS = { chainId: 97, from: FROM, to: TO, data: '0x', value: '0' }

function post(method: string, params: unknown, id: number | string = 1, headers?: HeadersInit): Request {
  return new Request('https://custos.test/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
  })
}

const TRIGGERS = ['"custos activate"', '"activate custos"', '"/custos activate"']

describe('hosted MCP', () => {
  it('negotiates initialize and lists the four tools', async () => {
    const response = await handle(post('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'curl', version: '0' },
    }), env())
    expect(response.status).toBe(200)
    const body = await response.json() as { result: { protocolVersion: string; serverInfo: { name: string }; instructions: string } }
    expect(body.result.protocolVersion).toBe('2025-03-26')
    expect(body.result.serverInfo.name).toBe('custos-hosted')
    expect(body.result.instructions).toContain('Danger stands even when complete is false')
    for (const phrase of PRESIGN) expect(body.result.instructions).toContain(phrase)
    expect(body.result.instructions.indexOf('Call custos_check before preparing, signing or broadcasting')).toBe(0)
    for (const phrase of TRIGGERS) expect(body.result.instructions).toContain(phrase)
    expect(body.result.instructions).toContain('call custos_activate. This call is read-only')
    expect(body.result.instructions).toContain("follow the client's normal approval rules")
    expect(body.result.instructions).toContain(EXECUTE_NOTICE)
    expect(body.result.instructions).toContain('Never run execute without')
    // Some clients cut instructions off after 2 KB.
    expect(body.result.instructions.length).toBeLessThanOrEqual(2_048)

    const listed = await handle(post('tools/list', {}), env())
    const tools = (await listed.json() as { result: { tools: { name: string; description: string }[] } }).result.tools
    expect(tools.map((tool) => tool.name)).toEqual(['custos_check', 'custos_report', 'custos_status', 'custos_activate', 'custos_log_check', "custos_list_approvals", "custos_get_reputation", 'custos_check_signature'])
    expect(tools[0]?.description).toContain('Danger stands even when complete is false: do not sign, and tell the owner.')
    expect(tools[0]?.description).toMatch(/^Call this before preparing, signing, or broadcasting/)
    expect(tools[0]?.description).toContain('The verdict is safe, warn, or danger. On danger, do not sign.')
    expect(tools[0]?.description).toContain('On warn, warn the user and get explicit confirmation.')
    expect(tools[1]?.description).toContain('not a substitute for custos_check')
    for (const phrase of TRIGGERS) expect(tools[3]?.description).toContain(phrase)
    expect(tools[3]?.description).toContain('call this tool. This call is read-only')
    for (const tool of tools.slice(2, 4)) expect(tool.description).toContain(HANDLE_NOTICE)
  })

  it('lists approvals read-only, with unsigned revoke txs and the kill switch', async () => {
    const listed = await handle(post('tools/list', {}), env())
    const tool = (await listed.json() as { result: { tools: { name: string; description: string; annotations: { readOnlyHint: boolean }; inputSchema: { required: string[] } }[] } }).result.tools.find((t) => t.name === 'custos_list_approvals')
    expect(tool?.annotations.readOnlyHint).toBe(true)
    expect(tool?.inputSchema.required).toEqual(['owner'])
    expect(tool?.description).toContain('the wallet owner reviews and signs each revoke transaction in their own wallet')
    expect(tool?.description).toContain('this tool only lists data and, on EVM chains, returns unsigned transactions. It never revokes, deletes, signs, or sends anything itself.')
    const original = globalThis.fetch
    const spender = '0x00000000000000000000000000000000000000b1'
    const token = '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe'
    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      if (url.startsWith('https://api.gopluslabs.io/')) {
        const rows = url.includes('/token_approval_security/')
          ? [{ token_address: token, token_symbol: 'TKN', approved_list: [{ approved_contract: spender, approved_amount: '1', address_info: { is_contract: 1, is_open_source: 1 } }] }]
          : []
        return Response.json({ code: 1, result: rows })
      }
      const body = JSON.parse(String(init?.body))
      const answer = (item: { id: number; method: string; params: any[] }) => {
        if (item.method === 'eth_chainId') return rpcOk('0x38')
        if (item.method === 'eth_getCode') return rpcOk('0x6001')
        const data = String(item.params[0]?.data)
        if (data.startsWith('0xdd62ed3e')) return rpcOk(word((1n << 256n) - 1n))
        return rpcOk(word(0n))
      }
      return Response.json(Array.isArray(body) ? body.map((item) => ({ ...answer(item), id: item.id })) : answer(body))
    }
    try {
      const response = await handle(post('tools/call', { name: 'custos_list_approvals', arguments: { owner: FROM, chainId: 56 } }), env())
      const result = (await response.json() as { result: { isError?: boolean; structuredContent: { approvals: { risk: string; unlimited: boolean; revokeTx: { data: string } }[]; killSwitch: { count: number; txs: { to: string; data: string }[] } }; content: { text: string }[] } }).result
      expect(result.isError).toBeUndefined()
      const content = result.structuredContent
      expect(content.approvals[0]).toMatchObject({ risk: 'medium', unlimited: true })
      expect(content.approvals[0]?.revokeTx.data).toBe('0x095ea7b3' + spender.slice(2).padStart(64, '0') + '0'.repeat(64))
      expect(content.killSwitch.count).toBe(1)
      expect(content.killSwitch.txs[0]?.to).toBe(token)
      expect(JSON.parse(result.content[0]?.text ?? '{}').approvals).toHaveLength(1)
      const bad = await handle(post('tools/call', { name: 'custos_list_approvals', arguments: { owner: '0x12', chainId: 56 } }), env())
      expect((await bad.json() as { result: { isError: boolean } }).result.isError).toBe(true)
      const missing = await handle(post('tools/call', { name: 'custos_list_approvals', arguments: { owner: FROM } }), env())
      expect((await missing.json() as { result: { isError: boolean } }).result.isError).toBe(true)
    } finally {
      globalThis.fetch = original
    }
  })

  it('applies APPROVALS_LIMIT to custos_list_approvals', async () => {
    const no = { limit: async () => ({ success: false }) }
    const response = await handle(post('tools/call', { name: 'custos_list_approvals', arguments: { owner: FROM, chainId: 56 } }), { ...env(), APPROVALS_LIMIT: no })
    const result = (await response.json() as { result: { isError: boolean; content: { text: string }[] } }).result
    expect(result.isError).toBe(true)
    expect(result.content[0]?.text).toContain('Rate limit exceeded')
  })

  it('falls back when the client asks for an older protocol it still speaks', async () => {
    const response = await handle(post('initialize', { protocolVersion: '2024-11-05', capabilities: {} }), env())
    const body = await response.json() as { result: { protocolVersion: string } }
    expect(body.result.protocolVersion).toBe('2024-11-05')
    const unknown = await handle(post('initialize', { protocolVersion: '1999-01-01', capabilities: {} }), env())
    const negotiated = await unknown.json() as { result: { protocolVersion: string } }
    expect(negotiated.result.protocolVersion).toBe('2025-11-25')
    const newer = await handle(post('initialize', { protocolVersion: '2099-01-01', capabilities: {} }), env())
    expect((await newer.json() as { result: { protocolVersion: string } }).result.protocolVersion).toBe('2025-11-25')
    for (const version of ['2025-11-25', '2025-06-18']) {
      const current = await handle(post('initialize', { protocolVersion: version, capabilities: {} }), env())
      expect((await current.json() as { result: { protocolVersion: string } }).result.protocolVersion).toBe(version)
    }
  })

  it('publishes an outputSchema for check and report that matches structuredContent', async () => {
    const listed = await handle(post('tools/list', {}), env())
    const tools = (await listed.json() as { result: { tools: { name: string; outputSchema: { required: string[] } }[] } }).result.tools
    expect(tools[0]?.outputSchema.required).toEqual(['verdict', 'complete', 'reasons', 'providers', 'explanation'])
    expect(tools[1]?.outputSchema.required).toEqual(['address', 'chainId', 'configured', 'reportCount', 'reasons'])
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', { name: 'custos_report', arguments: { address: TO, chainId: 56 } }), env())
      const content = (await response.json() as { result: { structuredContent: { reasons: Record<string, string> } } }).result.structuredContent
      expect(Object.keys(content.reasons).sort()).toEqual(['drainer', 'honeypot', 'mintOrRug', 'other', 'phishing'])
    } finally {
      calls.restore()
    }
  })

  it('counts only tools/call against its own MCP limit and says so as a tool error', async () => {
    const check = { calls: 0, allow: true }
    const mcp = { calls: 0, allow: false }
    const limited = env({ check, mcp })
    const init = await handle(post('initialize', { protocolVersion: '2025-06-18', capabilities: {} }), limited)
    expect(init.status).toBe(200)
    await handle(post('tools/list', {}), limited)
    await handle(post('ping', {}), limited)
    await handle(raw(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })), limited)
    expect(mcp.calls).toBe(0)
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', { name: 'custos_check', arguments: CHECK_ARGS }), limited)
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
      expect(body.result.isError).toBe(true)
      expect(body.result.content[0]?.text).toContain('Rate limit exceeded')
      expect(body.result.content[0]?.text).toContain('Do not sign')
      expect(mcp.calls).toBe(1)
      expect(check.calls).toBe(0)
      expect(calls.count()).toBe(0)
    } finally {
      calls.restore()
    }
  })

  it('serves a repeated custos_check from the shared 60s cache', async () => {
    const store = new Map<string, string>()
    const calls = installFetch()
    try {
      const first = await handle(post('tools/call', { name: 'custos_check', arguments: CHECK_ARGS }), env({ store }))
      const firstBody = await first.json() as { result: { structuredContent: { verdict: string } } }
      expect(firstBody.result.structuredContent.verdict).toBe('safe')
      const keys = [...store.keys()].filter((key) => key.startsWith('check:'))
      expect(keys).toHaveLength(1)
      const fetched = calls.count()
      expect(fetched).toBeGreaterThan(0)
      const second = await handle(post('tools/call', { name: 'custos_check', arguments: CHECK_ARGS }), env({ store }))
      const secondBody = await second.json() as { result: { structuredContent: unknown } }
      expect(secondBody.result.structuredContent).toEqual(firstBody.result.structuredContent)
      expect(calls.count()).toBe(fetched)
    } finally {
      calls.restore()
    }
  })

  it('enforces an owner policy in hosted custos_check', async () => {
    const store = new Map<string, string>()
    const from = (CHECK_ARGS as { from: string }).from.toLowerCase()
    store.set(`policy:${(CHECK_ARGS as { chainId: number }).chainId}:${from}`, JSON.stringify({
      policy: { maxValuePerTx: '0', dailyCap: null, allowlist: [], blocklist: [TO.toLowerCase()], denyUnlimitedApprovals: false },
      hash: '0x' + 'ab'.repeat(32), nonce: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    const calls = installFetch()
    try {
      const res = await handle(post('tools/call', { name: 'custos_check', arguments: CHECK_ARGS }), env({ store }))
      const body = await res.json() as { result: { structuredContent: { verdict: string; summary: string; reasons: { code: string; explanation?: string }[]; policy: { applied: boolean } }; content: { text: string }[] } }
      expect(body.result.structuredContent.verdict).toBe('danger')
      expect(body.result.structuredContent.reasons.map((r) => r.code)).toContain('POLICY_BLOCKLISTED')
      expect(body.result.structuredContent.policy.applied).toBe(true)
      // Plain-English text reaches policy reasons too, and the text content mirrors structuredContent.
      const blocked = body.result.structuredContent.reasons.find((r) => r.code === 'POLICY_BLOCKLISTED')
      expect(blocked?.explanation).toMatch(/^Your policy blocks 0x[0-9a-f]{4}…[0-9a-f]{4}, which this transaction touches\.$/)
      expect(body.result.structuredContent.summary).toContain('Custos returns a danger verdict.')
      expect(JSON.parse(body.result.content[0]!.text).summary).toBe(body.result.structuredContent.summary)
    } finally {
      calls.restore()
    }
  })

  it('merges token-scan danger and policy danger in hosted custos_check', async () => {
    const store = new Map<string, string>()
    const args = CHECK_ARGS as { chainId: 97; from: string; to: string; data: string; value: string }
    store.set(`policy:${args.chainId}:${args.from.toLowerCase()}`, JSON.stringify({
      policy: { maxValuePerTx: '0', dailyCap: null, allowlist: [], blocklist: [args.to.toLowerCase()], denyUnlimitedApprovals: false },
      hash: '0x' + 'ab'.repeat(32), nonce: 1, updatedAt: '2026-01-01T00:00:00.000Z',
    }))
    const { requestHash } = await import('../src/check')
    const tokenDanger = {
      verdict: 'danger', score: 10, complete: true,
      providers: { goplus: 'answered', honeypot: 'skipped', scamSniffer: 'answered', registry: 'skipped' },
      reasons: [{ code: 'TOKEN_HONEYPOT', severity: 'danger', message: 'Token: honeypot.' }],
      simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [], approvals: [] },
      explanation: 'token danger', checkedAt: '2026-01-01T00:00:00.000Z',
    }
    store.set(`check:${await requestHash({ ...args, value: 0n })}`, JSON.stringify(tokenDanger))
    const calls = installFetch()
    try {
      const res = await handle(post('tools/call', { name: 'custos_check', arguments: CHECK_ARGS }), env({ store }))
      const body = await res.json() as { result: { structuredContent: { verdict: string; reasons: { code: string }[] } } }
      expect(body.result.structuredContent.verdict).toBe('danger')
      expect(body.result.structuredContent.reasons.map((r) => r.code)).toEqual(expect.arrayContaining(['TOKEN_HONEYPOT', 'POLICY_BLOCKLISTED']))
    } finally {
      calls.restore()
    }
  })

  it('does not pass internal RPC error text to the model', async () => {
    const calls = installFetch({ rpcDown: true })
    try {
      const response = await handle(post('tools/call', { name: 'custos_report', arguments: { address: TO, chainId: 56 } }), env())
      const body = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
      expect(body.result.isError).toBe(true)
      expect(body.result.content[0]?.text).toBe('Registry read failed.')
      expect(JSON.stringify(body.result)).not.toMatch(/rpc|503|upstream|mismatch/i)
    } finally {
      calls.restore()
    }
  })

  it('answers over SSE when the client accepts only text/event-stream', async () => {
    const response = await handle(post('ping', {}, 7, { accept: 'text/event-stream' }), env())
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('text/event-stream')
    expect(await response.text()).toBe('event: message\ndata: {"jsonrpc":"2.0","id":7,"result":{}}\n\n')
  })

  it('rejects batches, parse errors, malformed messages, and a body over 64 KB with 400 or 413', async () => {
    const batch = await handle(raw(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }])), env())
    expect(batch.status).toBe(400)
    expect((await batch.json() as { error: { code: number } }).error.code).toBe(-32600)
    const parse = await handle(raw('{not json'), env())
    expect(parse.status).toBe(400)
    expect((await parse.json() as { error: { code: number } }).error.code).toBe(-32700)
    for (const message of [{ jsonrpc: '1.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'ping' }, { jsonrpc: '2.0', id: 1 }]) {
      const bad = await handle(raw(JSON.stringify(message)), env())
      expect(bad.status).toBe(400)
      expect((await bad.json() as { error: { code: number } }).error.code).toBe(-32600)
    }
    const big = await handle(raw(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', params: { pad: 'x'.repeat(70_000) } })), env())
    expect(big.status).toBe(413)
  })

  it('accepts a client JSON-RPC response with 202', async () => {
    for (const message of [{ jsonrpc: '2.0', id: 3, result: {} }, { jsonrpc: '2.0', id: 4, error: { code: -1, message: 'no' } }]) {
      const response = await handle(raw(JSON.stringify(message)), env())
      expect(response.status).toBe(202)
      expect(await response.text()).toBe('')
    }
  })

  it('answers ping, ignores the initialized notification, and rejects an unknown method', async () => {
    const ping = await handle(post('ping', {}), env())
    expect(await ping.json()).toEqual({ jsonrpc: '2.0', id: 1, result: {} })
    const note = await handle(new Request('https://custos.test/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    }), env())
    expect(note.status).toBe(202)
    expect(await note.text()).toBe('')
    const missing = await handle(post('prompts/list', {}), env())
    const body = await missing.json() as { error: { code: number } }
    expect(body.error.code).toBe(-32601)
  })

  it('calls custos_check through the worker, not a loopback HTTP request', async () => {
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', {
        name: 'custos_check',
        arguments: { chainId: 97, from: FROM, to: TO, data: '0x', value: '0' },
      }), env())
      expect(response.status).toBe(200)
      const body = await response.json() as { result: { isError?: boolean; structuredContent: { verdict: string; complete: boolean; providers: { registry: string } } } }
      expect(body.result.isError).toBeUndefined()
      expect(body.result.structuredContent.verdict).toBe('safe')
      expect(typeof body.result.structuredContent.complete).toBe('boolean')
      expect(body.result.structuredContent.providers.registry).toBe('answered')
    } finally {
      calls.restore()
    }
  })

  it('accepts chains 1, 42161 and 137 in every chain schema and in custos_report', async () => {
    const listed = await handle(post('tools/list', {}), env())
    const tools = (await listed.json() as { result: { tools: { name: string; description: string; inputSchema: { properties: Record<string, { enum?: number[] }> } }[] } }).result.tools
    for (const tool of tools) {
      const chain = tool.inputSchema.properties.chainId
      // custos_log_check records on CustosHub, which is on BSC only.
      if (chain?.enum && tool.name !== 'custos_log_check') expect(chain.enum, tool.name).toEqual(expect.arrayContaining([56, 97, 8453, 1, 42161, 137]))
    }
    expect(tools[0]?.description).toContain('Ethereum (1), Arbitrum One (42161), Polygon (137), Arc (5042), Elysium (99901), Robinhood Chain (4663), HyperEVM (999), Avalanche (43114), Optimism (10), World Chain (480), or peaq (3338)')
    const calls = installFetch()
    try {
      for (const chainId of [1, 42161, 137]) {
        const response = await handle(post('tools/call', { name: 'custos_report', arguments: { address: TO, chainId } }), env())
        const body = await response.json() as { result: { isError?: boolean; structuredContent: { chainId: number; configured: boolean; message?: string } } }
        expect(body.result.isError).toBeUndefined()
        expect(body.result.structuredContent).toMatchObject({ chainId, configured: false })
        expect(body.result.structuredContent.message).toMatch(/BNB Chain\. (Ethereum|Arbitrum One|Polygon) has no registry\./)
      }
    } finally {
      calls.restore()
    }
  })

  it('calls custos_report for a mainnet address', async () => {
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', {
        name: 'custos_report',
        arguments: { address: TO, chainId: 56 },
      }), env())
      const body = await response.json() as { result: { structuredContent: { chainId: number; configured: boolean; reportCount: string } } }
      expect(body.result.structuredContent).toMatchObject({ chainId: 56, configured: true, reportCount: '0' })
    } finally {
      calls.restore()
    }
  })

  it('calls custos_get_reputation through the worker, read-only, with an outputSchema that matches', async () => {
    resetReputationCaches()
    const listed = await handle(post('tools/list', {}), env())
    const tools = (await listed.json() as { result: { tools: { name: string; description: string; annotations: { readOnlyHint: boolean }; outputSchema: { required: string[] } }[] } }).result.tools
    const tool = tools.find((item) => item.name === 'custos_get_reputation')
    expect(tool?.annotations.readOnlyHint).toBe(true)
    expect(tool?.description).toContain('not a substitute for custos_check')
    expect(tool?.outputSchema.required).toEqual(['chainId', 'address', 'score', 'tier', 'reasons', 'inputs', 'sources', 'formula', 'updatedAt', 'cached'])
    const store = new Map<string, string>()
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', { name: 'custos_get_reputation', arguments: { address: TO, chainId: 56 } }), env({ store }))
      const body = await response.json() as { result: { isError?: boolean; structuredContent: Record<string, unknown> } }
      expect(body.result.isError).toBeUndefined()
      expect(Object.keys(body.result.structuredContent).sort()).toEqual([...(tool?.outputSchema.required ?? [])].sort())
      expect(body.result.structuredContent).toMatchObject({ chainId: 56, address: TO, formula: 'agent-rep-v1' })
      // The reputation tool writes no KV.
      expect([...store.keys()].filter((key) => key.startsWith('reputation:'))).toEqual([])
      for (const args of [{ address: 'nope', chainId: 56 }, { address: TO, chainId: 11 }, { address: TO }, { address: TO, chainId: 56, extra: 1 }]) {
        const bad = await handle(post('tools/call', { name: 'custos_get_reputation', arguments: args }), env())
        expect((await bad.json() as { result: { isError: boolean } }).result.isError).toBe(true)
      }
    } finally {
      calls.restore()
    }
  })

  it('counts custos_get_reputation against MCP_LIMIT', async () => {
    const check = { calls: 0, allow: true }
    const mcp = { calls: 0, allow: false }
    const calls = installFetch()
    try {
      const response = await handle(post('tools/call', { name: 'custos_get_reputation', arguments: { address: TO, chainId: 56 } }), env({ check, mcp }))
      const body = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
      expect(body.result.isError).toBe(true)
      expect(body.result.content[0]?.text).toContain('retry custos_get_reputation once')
      expect(mcp.calls).toBe(1)
      expect(check.calls).toBe(0)
      expect(calls.count()).toBe(0)
    } finally {
      calls.restore()
    }
  })

  it('also counts custos_get_reputation against REPUTATION_LIMIT, falling back like the route, unless cached', async () => {
    const calls = installFetch()
    try {
      const call = (options: Parameters<typeof env>[0]) => {
        resetReputationCaches()
        return handle(post('tools/call', { name: 'custos_get_reputation', arguments: { address: TO, chainId: 56 } }), env(options))
      }
      const refused = async (options: Parameters<typeof env>[0]) => {
        const body = await (await call(options)).json() as { result: { isError?: boolean; content: { text: string }[] } }
        return body.result.isError === true && (body.result.content[0]?.text ?? '').includes('retry custos_get_reputation once')
      }
      const reputation = { calls: 0, allow: false }
      expect(await refused({ reputation, stats: { calls: 0, allow: true } })).toBe(true)
      expect(reputation.calls).toBe(1)
      expect(calls.count()).toBe(0)
      // No REPUTATION_LIMIT: STATS_LIMIT, then CHECK_LIMIT, as GET /reputation does.
      expect(await refused({ stats: { calls: 0, allow: false } })).toBe(true)
      expect(await refused({ check: { calls: 0, allow: false } })).toBe(true)
      expect(await refused({ reputation: { calls: 0, allow: true } })).toBe(false)
      // A cached answer is served without spending the reputation limit.
      const again = { calls: 0, allow: false }
      const cached = await handle(post('tools/call', { name: 'custos_get_reputation', arguments: { address: TO, chainId: 56 } }), env({ reputation: again }))
      const body = await cached.json() as { result: { isError?: boolean; structuredContent: { cached: boolean } } }
      expect(body.result.isError).toBeUndefined()
      expect(body.result.structuredContent.cached).toBe(true)
      expect(again.calls).toBe(0)
    } finally {
      calls.restore()
    }
  })

  it('rejects a key, a bad chain, and an unknown tool without signing anything', async () => {
    const calls = installFetch()
    try {
      const secret = await handle(post('tools/call', {
        name: 'custos_check',
        arguments: { chainId: 56, from: FROM, to: TO, data: '0x', value: '0', privateKey: '0xsecret' },
      }), env())
      const secretBody = await secret.json() as { result: { isError: boolean; content: { text: string }[] } }
      expect(secretBody.result.isError).toBe(true)
      expect(secretBody.result.content[0]?.text).toContain('does not accept keys')
      const bad = await handle(post('tools/call', {
        name: 'custos_check',
        arguments: { chainId: 11, from: FROM, to: TO, data: '0x', value: '0' },
      }), env())
      const badBody = await bad.json() as { result: { isError: boolean; content: { text: string }[] } }
      expect(badBody.result.isError).toBe(true)
      expect(badBody.result.content[0]?.text).toContain('chainId')
      const unknown = await handle(post('tools/call', { name: 'custos_sign', arguments: {} }), env())
      const unknownBody = await unknown.json() as { error: { code: number } }
      expect(unknownBody.error.code).toBe(-32602)
    } finally {
      calls.restore()
    }
  })

  it('refuses GET and DELETE because there is no session stream', async () => {
    const get = await handle(new Request('https://custos.test/mcp'), env())
    expect(get.status).toBe(405)
    expect(get.headers.get('allow')).toBe('POST')
    const del = await handle(new Request('https://custos.test/mcp', { method: 'DELETE' }), env())
    expect(del.status).toBe(405)
  })

  it('allows ChatGPT and Claude preflight and not an unrelated origin', async () => {
    for (const origin of ['https://chatgpt.com', 'https://claude.ai']) {
      const response = await handle(new Request('https://custos.test/mcp', {
        method: 'OPTIONS',
        headers: { Origin: origin, 'Access-Control-Request-Headers': 'content-type, mcp-protocol-version' },
      }), env())
      expect(response.status).toBe(204)
      expect(response.headers.get('Access-Control-Allow-Origin')).toBe(origin)
      expect(response.headers.get('Access-Control-Allow-Headers')?.toLowerCase()).toContain('mcp-protocol-version')
    }
    const blocked = await handle(new Request('https://custos.test/mcp', {
      method: 'OPTIONS',
      headers: { Origin: 'https://evil.example' },
    }), env())
    expect(blocked.headers.get('Access-Control-Allow-Origin')).toBeNull()
    const site = await handle(new Request('https://custos.test/health', {
      headers: { Origin: 'https://chatgpt.com' },
    }), env())
    expect(site.headers.get('Access-Control-Allow-Origin')).toBeNull()
  })

  it('rejects an unsupported protocol header', async () => {
    const response = await handle(post('ping', {}, 1, { 'MCP-Protocol-Version': '1999-01-01' }), env())
    expect(response.status).toBe(400)
    const body = await response.json() as { error: { code: number } }
    expect(body.error.code).toBe(-32600)
  })
})
