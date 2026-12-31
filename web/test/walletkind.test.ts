import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { SECURITY_HEADERS } from '../worker'
import { CHAINS } from '../src/config'
import { kindOfCode, needsTransfer, readWalletKind } from '../src/walletkind'
import { DELEGATED, fakeApi, fakeWallet, payer } from './billing-harness'

const CONTRACT = '0x363d3d373d3d3d363d73'

describe('the code at an address', () => {
  it('tells a plain wallet from a delegated one and from a contract', () => {
    for (const code of ['0x', '0x0']) expect(kindOfCode(code), code).toBe('plain')
    for (const code of [DELEGATED, DELEGATED.toUpperCase().replace('0X', '0x')]) expect(kindOfCode(code), code).toBe('delegated')
    for (const code of [CONTRACT, '0x00', '0xef', '0xef0101', '0xfe']) expect(kindOfCode(code), code).toBe('contract')
    for (const code of [undefined, null, 0, '', 'ef0100', '0xzz', {}, []]) expect(kindOfCode(code), String(code)).toBe('unknown')
  })

  it('sends the smart ones to a transfer, and an unknown one not', () => {
    expect((['plain', 'delegated', 'contract', 'unknown', null] as const).map(needsTransfer)).toEqual([false, true, true, false, false])
  })
})

describe('reading it', () => {
  let wallet: ReturnType<typeof fakeWallet>
  let server: ReturnType<typeof fakeApi>
  const read = (isOnBase = true, ms?: number) => readWalletKind(wallet.provider, payer.address, isOnBase, ms)
  beforeEach(() => {
    wallet = fakeWallet()
    server = fakeApi({})
    vi.stubGlobal('fetch', server.fetch)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  it('asks the wallet when it is on Base, and nobody else', async () => {
    for (const [code, kind] of [['0x', 'plain'], [DELEGATED, 'delegated'], [CONTRACT, 'contract']] as const) {
      wallet.code = code
      expect(await read()).toBe(kind)
    }
    expect(server.base.asked).toEqual([])
  })

  it('asks the public RPC of Base when the wallet is on another network: its answer would be about that one', async () => {
    wallet.code = '0x'
    server.base.code = DELEGATED
    expect(await read(false)).toBe('delegated')
    expect(wallet.methods).toEqual([])
    expect(server.base.asked).toEqual([{ jsonrpc: '2.0', id: 1, method: 'eth_getCode', params: [payer.address, 'latest'] }])
  })

  it('asks the public RPC of Base when the wallet refuses, answers nonsense, or never answers', async () => {
    server.base.code = DELEGATED
    wallet.code = null
    expect(await read()).toBe('delegated')
    wallet.code = 'nonsense'
    expect(await read()).toBe('delegated')
    wallet.provider.request = () => new Promise(() => {})
    expect(await read(true, 5)).toBe('delegated')
  })

  it('is unknown, and never an error, when nobody can tell', async () => {
    wallet.code = null
    expect(await read()).toBe('unknown')
    server.base.code = 'nonsense'
    expect(await read()).toBe('unknown')
    vi.stubGlobal('fetch', async () => new Response('<html>', { status: 503 }))
    expect(await read()).toBe('unknown')
    vi.stubGlobal('fetch', () => new Promise(() => {}))
    expect(await read(false, 5)).toBe('unknown')
  })

  it('is allowed to reach that RPC by the content security policy', () => {
    const headers = readFileSync(new URL('../public/_headers', import.meta.url), 'utf8')
    for (const policy of [/Content-Security-Policy:(.*)/.exec(headers)![1]!, SECURITY_HEADERS['Content-Security-Policy']!]) {
      const sources = policy.split(';').map((part) => part.trim().split(/\s+/)).find(([name]) => name === 'connect-src')!
      expect(sources).toContain(CHAINS[8453].rpc)
    }
    expect(CHAINS[8453].rpc).toBe('https://mainnet.base.org')
  })
})
