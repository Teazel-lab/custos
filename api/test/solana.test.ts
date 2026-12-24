import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { findLookalikes } from '../src/lookalike'
import { base58Decode, base58Encode, base64Encode, readCompactU16, writeCompactU16 } from '../src/solana/bytes'
import { parseSolanaTx, runSolanaCheck } from '../src/solana/check'
import { ATA_PROGRAM, JUPITER_V6_PROGRAM, MEMO_V4_PROGRAM, NATIVE_MINT, STAKE_PROGRAM, SYSTEM_PROGRAM, TOKEN_2022_PROGRAM, TOKEN_PROGRAM, UPGRADEABLE_LOADER, VOTE_PROGRAM } from '../src/solana/programs'
import { parseTransaction } from '../src/solana/tx'
import { counterKey, normalizeChains, readUsage, recordCheck } from '../src/telemetry'
import type { AppEnv, CheckResponse } from '../src/types'
import { answerPrices, isCoinGecko, NO_PRICES, settled, type CoinGecko } from './coingecko'

const RPC = 'https://solana-rpc.test'
const LAMPORTS = 1_000_000_000n

/** A deterministic 32-byte key, as base58. */
function key(n: number): string {
  return base58Encode(new Uint8Array(32).fill(n))
}
const SIGNER = key(1)
const DEST = key(2)
const TOKEN_ACCOUNT = key(3)
const DELEGATE = key(4)
const MINT = key(5)
const FOREIGN = key(6)
const TABLE = key(7)
const OTHER_PROGRAM = key(8)

interface Ix {
  program: number
  accounts: number[]
  data: number[]
}

interface TxSpec {
  keys: string[]
  signers?: number
  readonlySigned?: number
  readonlyUnsigned: number
  ixs: Ix[]
  lookups?: { table: string; writable: number[]; readonly: number[] }[]
}

function u64(value: bigint): number[] {
  const out: number[] = []
  for (let i = 0n; i < 8n; i++) out.push(Number((value >> (8n * i)) & 0xffn))
  return out
}

/** An unsigned (zero signature) transaction, legacy or v0. */
function buildTx(spec: TxSpec): string {
  const signers = spec.signers ?? 1
  const v0 = spec.lookups !== undefined
  const out: number[] = [...writeCompactU16(signers), ...new Array(64 * signers).fill(0)]
  if (v0) out.push(0x80)
  out.push(signers, spec.readonlySigned ?? 0, spec.readonlyUnsigned)
  out.push(...writeCompactU16(spec.keys.length))
  for (const k of spec.keys) out.push(...(base58Decode(k) as Uint8Array))
  out.push(...new Array(32).fill(9))
  out.push(...writeCompactU16(spec.ixs.length))
  for (const ix of spec.ixs) {
    out.push(ix.program, ...writeCompactU16(ix.accounts.length), ...ix.accounts, ...writeCompactU16(ix.data.length), ...ix.data)
  }
  if (v0) {
    out.push(...writeCompactU16(spec.lookups?.length ?? 0))
    for (const lookup of spec.lookups ?? []) {
      out.push(...(base58Decode(lookup.table) as Uint8Array))
      out.push(...writeCompactU16(lookup.writable.length), ...lookup.writable)
      out.push(...writeCompactU16(lookup.readonly.length), ...lookup.readonly)
    }
  }
  return base64Encode(new Uint8Array(out))
}

const transfer = (from: number, to: number, lamports: bigint): Ix => ({ program: 2, accounts: [from, to], data: [2, 0, 0, 0, ...u64(lamports)] })

/** [signer, destination, System Program]: a plain SOL transfer. */
function solTransfer(lamports: bigint): string {
  return buildTx({ keys: [SIGNER, DEST, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [transfer(0, 1, lamports)] })
}

function tokenAccount(owner: string, amount = '1000', extra: Record<string, unknown> = {}) {
  return {
    lamports: 2_039_280,
    owner: TOKEN_PROGRAM,
    data: { program: 'spl-token', parsed: { type: 'account', info: { mint: MINT, owner, state: 'initialized', tokenAmount: { amount, decimals: 6 }, ...extra } } },
  }
}

const wallet = (lamports: number) => ({ lamports, owner: SYSTEM_PROGRAM, data: ['', 'base64'] })

interface Sim {
  err?: unknown
  pre?: number[]
  post?: number[]
  accounts?: unknown[]
  /** Post-state is returned, and every account in it is empty. */
  blank?: boolean
  inner?: unknown[]
  loaded?: unknown
  preTokens?: unknown[]
  noTokens?: boolean
  postTokens?: unknown[]
}

interface World {
  /** getMultipleAccounts answer, aligned with the requested addresses. */
  pre?: unknown[]
  sim?: Sim
  simStatus?: number
  rpcStatus?: number
  /** GoPlus address_security flags by address. Absent addresses are clean. */
  flagged?: Set<string>
  /** GoPlus token_security record by mint. Absent mints return an empty result. */
  tokens?: Record<string, unknown>
  goplusDown?: boolean
  /** Only the token_security endpoint fails. */
  tokenDown?: boolean
}

/** Prices for the checks of one test. Null: CoinGecko cannot be reached, as in every other test. */
let market: CoinGecko | null = null
let calls: { method: string; params: unknown[] }[] = []
let goplusCalls: string[] = []
const original = globalThis.fetch

function install(world: World): void {
  globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    if (url.startsWith(RPC)) {
      const body = JSON.parse(String(init?.body)) as { method: string; params: unknown[] }
      calls.push(body)
      if (world.rpcStatus) return new Response('down', { status: world.rpcStatus })
      if (body.method === 'simulateTransaction') {
        if (world.simStatus) return new Response('down', { status: world.simStatus })
        const sim = world.sim ?? {}
        return Response.json({
          jsonrpc: '2.0',
          id: 1,
          result: {
            context: { slot: 1 },
            value: {
              err: sim.err ?? null,
              logs: [],
              accounts: sim.err ? null : sim.accounts ?? (sim.blank ? ((body.params[1] as { accounts?: { addresses: string[] } }).accounts?.addresses ?? []).map(() => null) : null),
              fee: 5000,
              innerInstructions: sim.inner ?? [],
              preBalances: sim.pre,
              postBalances: sim.post,
              preTokenBalances: sim.noTokens ? null : sim.preTokens ?? [],
              postTokenBalances: sim.noTokens ? null : sim.postTokens ?? [],
              loadedAddresses: sim.loaded,
            },
          },
        })
      }
      if (body.method === 'getMultipleAccounts') {
        return Response.json({ jsonrpc: '2.0', id: 1, result: { context: { slot: 1 }, value: world.pre ?? (body.params[0] as string[]).map(() => null) } })
      }
      return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'no' } })
    }
    if (url.startsWith('https://api.gopluslabs.io/api/v1/address_security/')) {
      goplusCalls.push(url)
      if (world.goplusDown) return new Response('no', { status: 503 })
      const address = decodeURIComponent(url.split('/address_security/')[1]?.split('?')[0] ?? '')
      expect(url).toContain('chain_id=solana')
      const bad = world.flagged?.has(address) ? '1' : '0'
      return Response.json({ code: 1, message: 'OK', result: { honeypot_related_address: '0', phishing_activities: bad, cybercrime: '0', money_laundering: '0', stealing_attack: '0', blackmail_activities: '0', financial_crime: '0', sanctioned: '0', data_source: 'GoPlus' } })
    }
    if (url.startsWith('https://api.gopluslabs.io/api/v1/solana/token_security')) {
      goplusCalls.push(url)
      if (world.goplusDown || world.tokenDown) return new Response('no', { status: 503 })
      return Response.json({ code: 1, message: 'OK', result: world.tokens ?? {} })
    }
    if (market && isCoinGecko(url)) return answerPrices(market, url)
    throw new Error(`unexpected fetch ${url}`)
  }
}

class Kv {
  store = new Map<string, string>()
  async get(k: string) { return this.store.get(k) ?? null }
  async put(k: string, v: string) { this.store.set(k, v) }
  async delete(k: string) { this.store.delete(k) }
}

function env(kv: Kv = new Kv(), extra: Partial<AppEnv> = {}): AppEnv {
  const limiter = { async limit() { return { success: true } } }
  return { CACHE: kv, CHECK_LIMIT: limiter, MCP_LIMIT: limiter, LLM_BASE_URL: 'https://llm.test', LLM_MODEL: 'm', RPC_URL_SOLANA: RPC, ...extra }
}

const goodToken = {
  mintable: { status: '0', authority: [] },
  freezable: { status: '0', authority: [] },
  closable: { status: '0', authority: [] },
  balance_mutable_authority: { status: '0', authority: [] },
  metadata: { symbol: 'GOOD' },
  trusted_token: 0,
}

function body(transaction: string, signer = SIGNER): Record<string, unknown> {
  return { chain: 'solana', transaction, signer }
}

function checkRequest(payload: unknown): Request {
  return new Request('https://custos.test/check', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
}

async function check(payload: unknown, e = env()): Promise<{ status: number; json: CheckResponse & { error?: string } }> {
  const response = await handle(checkRequest(payload), e)
  return { status: response.status, json: (await response.json()) as CheckResponse & { error?: string } }
}

const codes = (result: CheckResponse): string[] => result.reasons.map((reason) => reason.code)

beforeEach(() => {
  market = null
  calls = []
  goplusCalls = []
  clearGoPlusRateLimitForTests()
})
afterEach(() => {
  globalThis.fetch = original
})

describe('Solana helpers', () => {
  it('round-trips base58 including leading zero bytes', () => {
    const bytes = new Uint8Array([0, 0, 1, 2, 255, 254])
    expect(base58Decode(base58Encode(bytes))).toEqual(bytes)
    expect(base58Encode(new Uint8Array(32))).toBe(SYSTEM_PROGRAM)
    expect(base58Decode('0OIl')).toBeNull()
  })

  it('reads and writes compact-u16', () => {
    for (const value of [0, 1, 127, 128, 16383, 16384, 65535]) {
      const bytes = Uint8Array.from(writeCompactU16(value))
      expect(readCompactU16(bytes, 0)).toEqual({ value, next: bytes.length })
    }
    expect(readCompactU16(Uint8Array.from([0x80, 0x00]), 0)).toBeNull()
  })

  it('parses legacy and v0 messages', () => {
    const legacy = parseTransaction(Uint8Array.from(atob(solTransfer(5n)), (c) => c.charCodeAt(0)))
    expect(legacy.version).toBe('legacy')
    expect(legacy.staticKeys).toEqual([SIGNER, DEST, SYSTEM_PROGRAM])
    const v0 = parseTransaction(Uint8Array.from(atob(buildTx({ keys: [SIGNER, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [transfer(0, 2, 5n)], lookups: [{ table: TABLE, writable: [3], readonly: [] }] })), (c) => c.charCodeAt(0)))
    expect(v0.version).toBe(0)
    expect(v0.lookups).toEqual([{ table: TABLE, writableIndexes: [3], readonlyIndexes: [] }])
  })
})

describe('POST /check, Solana input', () => {
  const bad = async (payload: unknown): Promise<string> => {
    const result = await check(payload)
    expect(result.status).toBe(400)
    return result.json.error ?? ''
  }

  it('rejects bad input with 400', async () => {
    const tx = solTransfer(1n)
    expect(await bad({ ...body(tx), extra: 1 })).toBe('Unknown field extra.')
    expect(await bad({ chain: 'solana', transaction: tx })).toContain('signer')
    expect(await bad({ chain: 'solana', signer: SIGNER })).toContain('transaction')
    expect(await bad({ ...body(tx), chainId: 56 })).toBe('Unknown field chainId.')
    expect(await bad({ ...body(tx), chain: 'sol' })).toContain('chain must be "solana"')
    expect(await bad(body(tx, 'not-a-key'))).toContain('signer')
    expect(await bad(body(tx, DEST))).toBe('signer must be one of the transaction signers.')
    expect(await bad(body('###'))).toContain('base64')
    expect(await bad(body(tx.replaceAll('=', '').slice(0, 19)))).toContain('base64')
    expect(await bad(body(base64Encode(new Uint8Array([1, 0, 0])), SIGNER))).toContain('Transaction')
    expect(await bad(body('A'.repeat(1648)))).toContain('too large')
    expect(await bad(body(base64Encode(new Uint8Array(1300).fill(1))))).toContain('too large')
    expect(await bad(body(tx, SIGNER.slice(1)))).toContain('signer')
  })

  it('rejects a private key or seed field', async () => {
    const result = await check({ ...body(solTransfer(1n)), privateKey: 'x' })
    expect(result.status).toBe(400)
    expect(result.json.error).toContain('does not accept keys')
  })

  it('leaves EVM bodies on the EVM path', async () => {
    const result = await check({ chainId: 56, from: 'x' })
    expect(result.status).toBe(400)
    expect(result.json.error).toBe('from must be a 20-byte hex address.')
  })

  it('parses and returns the request', () => {
    const parsed = parseSolanaTx(body(solTransfer(1n)))
    expect(parsed.request.signer).toBe(SIGNER)
    expect(parsed.parsed.numRequiredSignatures).toBe(1)
  })
})

describe('POST /check, Solana verdicts', () => {
  it('passes a plain SOL transfer to a clean address as safe and complete', async () => {
    install({
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS - LAMPORTS / 10n - 5000n), Number(LAMPORTS / 10n), 1], accounts: [wallet(1), wallet(1)] },
    })
    const { status, json } = await check(body(solTransfer(LAMPORTS / 10n)))
    expect(status).toBe(200)
    expect(json.verdict).toBe('safe')
    expect(json.complete).toBe(true)
    expect(json.providers).toEqual({ goplus: 'answered', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' })
    expect(json.simulation.mode).toBe('simulate')
    expect(json.simulation.success).toBe(true)
    expect(json.simulation.assetChanges).toEqual([{ asset: 'SOL', from: SIGNER, to: DEST, amount: (LAMPORTS / 10n).toString() }])
    expect(json.summary).toContain('0.1 SOL')
    expect(json.reasons.every((reason) => typeof reason.explanation === 'string')).toBe(true)
    expect(codes(json)).toContain('solana_coverage')
    const sent = calls.find((call) => call.method === 'simulateTransaction')?.params[1] as Record<string, unknown>
    expect(sent).toMatchObject({ encoding: 'base64', replaceRecentBlockhash: true, sigVerify: false, innerInstructions: true, accounts: { encoding: 'jsonParsed', addresses: [SIGNER, DEST] } })
  })

  it('blocks an unlimited Approve to an unknown delegate', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, DELEGATE, TOKEN_PROGRAM],
      readonlyUnsigned: 2,
      ixs: [{ program: 3, accounts: [1, 2, 0], data: [4, ...u64((1n << 64n) - 1n)] }],
    })
    // writable: signer, token account. The delegate is read-only.
    install({
      pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER)],
      sim: { pre: [Number(LAMPORTS), 1, 1, 1], post: [Number(LAMPORTS) - 5000, 1, 1, 1], accounts: [wallet(1), tokenAccount(SIGNER, '1000', { delegate: DELEGATE, delegatedAmount: { amount: '18446744073709551615', decimals: 6 } })] },
    })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('unlimited_approval')
    expect(json.simulation.approvals[0]).toMatchObject({ spender: DELEGATE, unlimited: true, owner: SIGNER })
  })

  describe('approval size', () => {
    const approveTx = (amount: bigint, delegate = DELEGATE) =>
      buildTx({ keys: [SIGNER, TOKEN_ACCOUNT, delegate, TOKEN_PROGRAM], readonlyUnsigned: 2, ixs: [{ program: 3, accounts: [1, 2, 0], data: [4, ...u64(amount)] }] })
    const world = (balance: string) => ({
      pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, balance)],
      sim: { pre: [1, 1, 1, 1], post: [1, 1, 1, 1], accounts: [wallet(1), tokenAccount(SIGNER, balance)] },
    })

    it('blocks 2^63-1 to an unknown delegate', async () => {
      install(world('1000'))
      const { json } = await check(body(approveTx((1n << 63n) - 1n)))
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('unlimited_approval')
    })

    it('blocks 10^18 to an unknown delegate', async () => {
      install(world('1000'))
      const { json } = await check(body(approveTx(10n ** 18n)))
      expect(json.verdict).toBe('danger')
    })

    it('blocks an approval that covers the whole balance', async () => {
      install(world('1000'))
      const { json } = await check(body(approveTx(1000n)))
      expect(json.verdict).toBe('danger')
      expect(json.simulation.approvals[0]?.unlimited).toBe(true)
    })

    it('only warns for an approval below the balance', async () => {
      install(world('1000'))
      const { json } = await check(body(approveTx(999n)))
      expect(json.verdict).toBe('warn')
      expect(codes(json)).toContain('approval')
      expect(codes(json)).not.toContain('unlimited_approval')
    })

    it('keeps a known-program delegate at warn even for the whole balance', async () => {
      install(world('1000'))
      const { json } = await check(body(approveTx(1000n, JUPITER_V6_PROGRAM)))
      expect(codes(json)).not.toContain('unlimited_approval')
      expect(json.verdict).not.toBe('danger')
    })
  })

  it('warns, not danger, for a limited approval', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, DELEGATE, TOKEN_PROGRAM],
      readonlyUnsigned: 2,
      ixs: [{ program: 3, accounts: [1, 2, 0], data: [4, ...u64(100n)] }],
    })
    install({ pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER)], sim: { pre: [1, 1, 1, 1], post: [1, 1, 1, 1], accounts: [wallet(1), tokenAccount(SIGNER)] } })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('warn')
    expect(codes(json)).toContain('approval')
  })

  it('blocks SetAuthority AccountOwner to a foreign key', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, TOKEN_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 2, accounts: [1, 0], data: [6, 2, 1, ...(base58Decode(FOREIGN) as Uint8Array)] }],
    })
    install({ pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER)], sim: { pre: [1, 1, 1], post: [1, 1, 1], accounts: [wallet(1), tokenAccount(FOREIGN)] } })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('authority_transfer')
    expect(json.reasons.find((reason) => reason.code === 'authority_transfer')?.message).toContain(FOREIGN)
  })

  it('warns, not danger, when only a mint authority moves', async () => {
    const tx = buildTx({
      keys: [SIGNER, MINT, TOKEN_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 2, accounts: [1, 0], data: [6, 0, 1, ...(base58Decode(FOREIGN) as Uint8Array)] }],
    })
    install({ pre: [wallet(Number(LAMPORTS)), null], sim: { pre: [1, 1, 1], post: [1, 1, 1], accounts: [wallet(1), null] } })
    const { json } = await check(body(tx))
    expect(codes(json)).toContain('authority_change')
    expect(json.verdict).toBe('warn')
  })

  it('blocks CloseAccount with a foreign destination', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, DEST, TOKEN_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 3, accounts: [1, 2, 0], data: [9] }],
    })
    install({ pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, '0'), null], sim: { pre: [1, 1, 1, 1], post: [1, 0, 1, 1], accounts: [wallet(1), null, wallet(1)] } })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('close_account_to_other')
  })

  it('does not flag CloseAccount back to the signer', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, TOKEN_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 2, accounts: [1, 0, 0], data: [9] }],
    })
    install({ pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, '0')], sim: { pre: [Number(LAMPORTS), 1, 1], post: [Number(LAMPORTS) + 2_039_280 - 5000, 0, 1], accounts: [wallet(1), null] } })
    const { json } = await check(body(tx))
    expect(codes(json)).not.toContain('close_account_to_other')
  })

  it('blocks a System Program Assign of the signer account', async () => {
    const tx = buildTx({
      keys: [SIGNER, SYSTEM_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 1, accounts: [0], data: [1, 0, 0, 0, ...(base58Decode(OTHER_PROGRAM) as Uint8Array)] }],
    })
    install({ pre: [wallet(Number(LAMPORTS))], sim: { pre: [Number(LAMPORTS), 1], post: [Number(LAMPORTS) - 5000, 1], accounts: [{ lamports: 1, owner: OTHER_PROGRAM, data: ['', 'base64'] }] } })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('account_assigned')
  })

  it('sees a delegate set by an inner (CPI) instruction', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, OTHER_PROGRAM, TOKEN_PROGRAM],
      readonlyUnsigned: 2,
      ixs: [{ program: 2, accounts: [0, 1, 3], data: [1] }],
    })
    install({
      pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER)],
      sim: {
        pre: [1, 1, 1, 1],
        post: [1, 1, 1, 1],
        accounts: [wallet(1), tokenAccount(SIGNER)],
        inner: [{ index: 0, instructions: [{ programId: TOKEN_PROGRAM, parsed: { type: 'approve', info: { source: TOKEN_ACCOUNT, delegate: FOREIGN, owner: SIGNER, amount: '18446744073709551615' } } }] }],
      },
    })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('unlimited_approval')
  })

  it('blocks a near-full drain with nothing coming back', async () => {
    install({
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(LAMPORTS / 2n) - 5000, Number(95n * LAMPORTS / 10n), 1], accounts: [wallet(1), wallet(1)] },
    })
    const { json } = await check(body(solTransfer(95n * LAMPORTS / 10n)))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('balance_drain')
  })

  describe('what comes back', () => {
    const WSOL_ACCOUNT = key(21)
    const RECEIVED = key(22)
    const VAULT_SOL = key(23)
    const VAULT_TOKEN = key(24)
    const POOL = key(25)
    const SPENT = 99n * LAMPORTS / 10n
    const RENT = 2_039_280
    const trusted = { [MINT]: { ...goodToken, trusted_token: 1 } }
    const bal = (accountIndex: number, owner: string, amount: string, mint = MINT) => ({ accountIndex, mint, owner, uiTokenAmount: { amount, decimals: 6 } })

    /** 99% of the wallet's SOL goes out in a plain transfer, and tokens show up next to it. */
    const drain = (amount: string, tokens: Record<string, unknown> = {}) => {
      install({
        pre: [wallet(Number(10n * LAMPORTS)), null],
        sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(LAMPORTS / 100n) - 5000, Number(SPENT), 1], accounts: [wallet(1), wallet(1)], preTokens: [], postTokens: [bal(1, SIGNER, amount)] },
        tokens,
      })
      return check(body(solTransfer(SPENT)))
    }

    /** The same SOL is wrapped and sold through `program`, which pays `amount` of MINT to the signer's account. */
    const swap = (amount: string, tokens: Record<string, unknown> = {}, world: Partial<World> = {}, program = JUPITER_V6_PROGRAM) => {
      const tx = buildTx({
        keys: [SIGNER, WSOL_ACCOUNT, RECEIVED, VAULT_SOL, VAULT_TOKEN, SYSTEM_PROGRAM, TOKEN_PROGRAM, program],
        readonlyUnsigned: 3,
        ixs: [
          { program: 5, accounts: [0, 1], data: [2, 0, 0, 0, ...u64(SPENT)] },
          { program: 6, accounts: [1], data: [17] },
          { program: 7, accounts: [0, 1, 2, 3, 4], data: [1] },
          { program: 6, accounts: [1, 0, 0], data: [9] },
        ],
      })
      const move = (source: string, destination: string, authority: string, mint: string, value: string) =>
        ({ programId: TOKEN_PROGRAM, parsed: { type: 'transferChecked', info: { source, destination, authority, mint, tokenAmount: { amount: value, decimals: 6 } } } })
      install({
        pre: [wallet(Number(10n * LAMPORTS)), { ...tokenAccount(SIGNER, '0'), data: { parsed: { type: 'account', info: { mint: NATIVE_MINT, owner: SIGNER, tokenAmount: { amount: '0', decimals: 9 } } } } }, tokenAccount(SIGNER, '0'), null, null],
        sim: {
          pre: [Number(10n * LAMPORTS), RENT, RENT, 1, 1, 1, 1, 1],
          post: [Number(LAMPORTS / 10n) + RENT - 5000, 0, RENT, Number(SPENT), 1, 1, 1, 1],
          accounts: [wallet(1), null, tokenAccount(SIGNER, amount), null, null],
          preTokens: [bal(1, SIGNER, '0', NATIVE_MINT), bal(2, SIGNER, '0'), bal(3, POOL, '0', NATIVE_MINT), bal(4, POOL, '5000000000')],
          postTokens: [bal(2, SIGNER, amount), bal(3, POOL, SPENT.toString(), NATIVE_MINT), bal(4, POOL, (5_000_000_000n - BigInt(amount)).toString())],
          inner: [{ index: 2, instructions: [move(WSOL_ACCOUNT, VAULT_SOL, SIGNER, NATIVE_MINT, SPENT.toString()), move(VAULT_TOKEN, RECEIVED, POOL, MINT, amount)] }],
        },
        tokens,
        ...world,
      })
      return check(body(tx))
    }

    it.each([
      ['one base unit of a junk mint', '1', {}],
      ['a large amount of a mint with no GoPlus record', '1000000000', {}],
      ['a large amount of a risky mint', '1000000000', { [MINT]: { ...goodToken, mintable: { status: '1', authority: [{ address: FOREIGN, malicious_address: 0 }] } } }],
      ['dust of a trusted mint', '5', trusted],
    ])('still calls it a drain when %s comes back, by itself or from a swap', async (_name, amount, tokens) => {
      for (const run of [drain, swap]) {
        const { json } = await run(amount, tokens)
        expect(json.verdict).toBe('danger')
        expect(codes(json)).toContain('balance_drain')
      }
    })

    it('only warns when a swap pays a large amount of a clean but untrusted mint', async () => {
      const { json } = await swap('1000000000', { [MINT]: goodToken })
      expect(json.verdict).toBe('warn')
      expect(codes(json)).not.toContain('balance_drain')
      expect(codes(json)).toContain('large_outflow')
      expect(json.reasons.find((r) => r.code === 'large_outflow')?.explanation).toContain('does not recognise as trusted')
    })

    it('warns and is incomplete when GoPlus fails for the mint a swap pays', async () => {
      const { json } = await swap('1000000000', {}, { tokenDown: true })
      expect(json.verdict).toBe('warn')
      expect(json.complete).toBe(false)
      expect(codes(json)).not.toContain('balance_drain')
      expect(codes(json)).toContain('large_outflow')
    })

    it('does not call a swap into a trusted mint a drain, through Jupiter or another program', async () => {
      const jupiter = (await swap('1000000000', trusted)).json
      expect(codes(jupiter)).not.toContain('balance_drain')
      expect(codes(jupiter)).toContain('large_outflow')
      expect(jupiter.verdict).toBe('warn')
      expect(jupiter.complete).toBe(true)
      const direct = (await swap('1000000000', trusted, {}, OTHER_PROGRAM)).json
      expect(codes(direct)).not.toContain('balance_drain')
      expect(direct.verdict).toBe('warn')
    })

    it.each(['1000', '1000000000'])('blocks a plain transfer of all SOL next to %s units of a trusted mint', async (amount) => {
      const { json } = await drain(amount, trusted)
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'balance_drain')?.message).toContain('do not look like payment')
    })

    describe('in USD', () => {
      /** 9.9 SOL at 200 USD, against 1,000 MINT. */
      const [FAIR, RIGGED] = [1.97, 0.01]
      const clean = { [MINT]: goodToken }
      const priced = async (usd: Record<string, number>, run = () => swap('1000000000', clean)) => {
        market = { usd: { solana: 200, ...usd }, urls: [] }
        const { json } = await run()
        expect(market.urls.length).toBeLessThanOrEqual(2)
        market = null
        return json
      }
      const plain = async (run = () => swap('1000000000', clean)) => {
        market = null
        return (await run()).json
      }

      it('keeps a fair swap as it is, and adds what it is worth', async () => {
        const fair = await priced({ [MINT]: FAIR })
        expect(fair.valueUsd).toMatchObject({ out: 1980, in: 1970, returnedPercent: 99.5, lopsided: false, source: 'CoinGecko' })
        expect(fair.valueUsd?.assets.map(({ asset, direction, priceUsd }) => [asset, direction, priceUsd])).toEqual([['SOL', 'out', 200], [MINT, 'in', FAIR]])
        const { valueUsd, ...rest } = fair
        expect(valueUsd).toBeDefined()
        expect(settled(rest)).toEqual(settled(await plain()))
      })

      it.each([['worth far less', { [MINT]: RIGGED }, 'about $10.00 comes back'], ['that CoinGecko does not list', {}, 'not listed on CoinGecko, so it counts as nothing']])('calls a swap of the whole balance for a token %s a drain', async (_name, usd, text) => {
        expect((await plain()).verdict).toBe('warn')
        const json = await priced(usd)
        expect(json.verdict).toBe('danger')
        expect(json.valueUsd?.lopsided).toBe(true)
        expect(codes(json)).toContain('balance_drain')
        expect(codes(json)).not.toContain('large_outflow')
        expect(json.reasons.find((item) => item.code === 'balance_drain')?.explanation).toContain(text)
        expect(JSON.stringify(json)).not.toMatch(/[–—]|\bblock(?:s|ed)\b/i)
      })

      it('is not talked out of it by a GoPlus record that vouches for a worthless token', async () => {
        const run = () => swap('1000000000', trusted)
        expect((await plain(run)).verdict).toBe('warn')
        expect(codes(await priced({ [MINT]: RIGGED }, run))).toContain('balance_drain')
      })

      it('does not call a trusted token worthless because CoinGecko does not list it', async () => {
        const run = () => swap('1000000000', trusted)
        expect(settled(await priced({}, run))).toEqual(settled(await plain(run)))
      })

      it('does not call a token untrusted when GoPlus could not be asked about it', async () => {
        const down = () => swap('1000000000', {}, { tokenDown: true })
        const before = await plain(down)
        expect(before.verdict).toBe('warn')
        expect(settled(await priced({}, down))).toEqual(settled(before))
        // A price CoinGecko does have needs nobody to vouch for the token.
        expect((await priced({ [MINT]: RIGGED }, down)).verdict).toBe('danger')
        // GoPlus answered and has no record: that is not an outage.
        expect((await priced({}, () => swap('1000000000'))).valueUsd).toMatchObject({ lopsided: true })
      })

      it.each(NO_PRICES)('changes nothing on %s', async (_name, world) => {
        const before = await plain()
        for (const usd of [FAIR, RIGGED]) {
          market = { usd: { solana: 200, [MINT]: usd }, urls: [], ...world() }
          const { json } = await swap('1000000000', clean)
          expect(market.urls.length).toBeGreaterThan(0)
          expect(json).not.toHaveProperty('valueUsd')
          expect(settled(json)).toEqual(settled(before))
        }
      })

      it('never lowers a drain because prices call the return fair', async () => {
        // Tokens that arrive next to a plain transfer, dust, and a risky mint, all priced as if they were worth it.
        for (const run of [() => drain('1000000000', trusted), () => drain('1000000000', clean), () => swap('5', trusted), () => swap('1000000000')]) {
          expect((await plain(run)).verdict).toBe('danger')
          const json = await priced({ [MINT]: 400_000_000 }, run)
          expect(json.valueUsd?.lopsided).toBe(false)
          expect(json.verdict).toBe('danger')
          expect(codes(json)).toContain('balance_drain')
        }
      })

      it('does not ask for prices when nothing comes back, or when the balances were not seen whole', async () => {
        market = { usd: { solana: 200, [MINT]: RIGGED }, urls: [] }
        install({
          pre: [wallet(Number(10n * LAMPORTS)), null],
          sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(4n * LAMPORTS) - 5000, Number(6n * LAMPORTS), 1], accounts: [wallet(1), wallet(1)] },
        })
        expect((await check(body(solTransfer(6n * LAMPORTS)))).json).not.toHaveProperty('valueUsd')
        const whole = { pre: [Number(10n * LAMPORTS), 2, 1], post: [Number(LAMPORTS) - 5000, 2, 1], noTokens: true }
        const states = { pre: [wallet(Number(10n * LAMPORTS)), tokenAccount(SIGNER, '0')] }
        install({ ...states, sim: { ...whole } })
        expect((await check(body(solTransfer(SPENT)))).json).not.toHaveProperty('valueUsd')
        expect(market.urls).toEqual([])
        // With the account states before and after, the same balances can be compared.
        install({ ...states, sim: { ...whole, accounts: [wallet(1), tokenAccount(SIGNER, '1000000000')] } })
        expect((await check(body(solTransfer(SPENT)))).json.valueUsd).toMatchObject({ lopsided: true })
      })

      it('does not compare when a token account behind a lookup table may have received something', async () => {
        const tx = buildTx({ keys: [SIGNER, TOKEN_ACCOUNT, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [transfer(0, 3, SPENT)], lookups: [{ table: TABLE, writable: [0], readonly: [] }] })
        const run = async (sim: Sim) => {
          market = { usd: { solana: 200, [MINT]: RIGGED }, urls: [] }
          install({
            pre: [wallet(Number(10n * LAMPORTS)), tokenAccount(SIGNER, '0')],
            sim: { pre: [Number(10n * LAMPORTS), 2, 1, 0], post: [Number(LAMPORTS / 10n) - 5000, 2, 1, Number(SPENT)], accounts: [wallet(1), tokenAccount(SIGNER, '1000000000')], loaded: { writable: [DEST], readonly: [] }, ...sim },
          })
          return { json: (await check(body(tx))).json, asked: market.urls.length }
        }
        const partial = await run({ noTokens: true })
        expect(partial.json).not.toHaveProperty('valueUsd')
        expect(partial.asked).toBe(0)
        const whole = await run({ preTokens: [bal(1, SIGNER, '0')], postTokens: [bal(1, SIGNER, '1000000000')] })
        expect(whole.json.valueUsd).toMatchObject({ out: 1980, in: 10, lopsided: true })
      })
    })
  })

  it('warns on a large but partial outflow', async () => {
    install({
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(4n * LAMPORTS) - 5000, Number(6n * LAMPORTS), 1], accounts: [wallet(1), wallet(1)] },
    })
    const { json } = await check(body(solTransfer(6n * LAMPORTS)))
    expect(json.verdict).toBe('warn')
    expect(codes(json)).toContain('large_outflow')
  })

  it('blocks a recipient flagged by GoPlus address security', async () => {
    install({
      flagged: new Set([DEST]),
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] },
    })
    const { json } = await check(body(solTransfer(1_000_000n)))
    expect(json.verdict).toBe('danger')
    expect(codes(json)).toContain('address_malicious')
  })

  it('treats a failed simulation as a warning with a plain reason', async () => {
    install({ pre: [wallet(Number(LAMPORTS)), null], sim: { err: { InstructionError: [0, { Custom: 1 }] } } })
    const { json } = await check(body(solTransfer(5n)))
    expect(json.verdict).toBe('warn')
    expect(json.simulation.success).toBe(false)
    expect(json.simulation.revertReason).toContain('InstructionError')
    expect(codes(json)).toContain('reverted')
  })

  it('is incomplete and never safe when the RPC fails', async () => {
    install({ rpcStatus: 503 })
    const { status, json } = await check(body(solTransfer(5n)))
    expect(status).toBe(200)
    expect(json.complete).toBe(false)
    expect(json.verdict).not.toBe('safe')
    expect(json.simulation.success).toBe(false)
    expect(codes(json)).toContain('provider_failed')
  })

  it('is incomplete when only the simulation fails', async () => {
    install({ simStatus: 500, pre: [wallet(Number(LAMPORTS)), null] })
    const { json } = await check(body(solTransfer(5n)))
    expect(json.complete).toBe(false)
    expect(json.verdict).not.toBe('safe')
  })

  it('still blocks a dangerous instruction when the RPC is down', async () => {
    const tx = buildTx({
      keys: [SIGNER, TOKEN_ACCOUNT, TOKEN_PROGRAM],
      readonlyUnsigned: 1,
      ixs: [{ program: 2, accounts: [1, 0], data: [6, 2, 1, ...(base58Decode(FOREIGN) as Uint8Array)] }],
    })
    install({ rpcStatus: 503 })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(json.complete).toBe(false)
  })

  it('is incomplete when GoPlus has no answer for the recipient', async () => {
    install({
      goplusDown: true,
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] },
    })
    const { json } = await check(body(solTransfer(1_000_000n)))
    expect(json.complete).toBe(false)
    expect(json.verdict).toBe('warn')
    expect(json.providers.goplus).toBe('failed')
  })

  describe('token security', () => {
    const swap = () =>
      buildTx({ keys: [SIGNER, TOKEN_ACCOUNT, OTHER_PROGRAM], readonlyUnsigned: 1, ixs: [{ program: 2, accounts: [0, 1], data: [1] }] })
    const swapSim = {
      pre: [Number(LAMPORTS), 1, 1],
      post: [Number(LAMPORTS) - 5000, 1, 1],
      accounts: [wallet(1), tokenAccount(SIGNER, '500')],
      preTokens: [{ accountIndex: 1, mint: MINT, owner: SIGNER, uiTokenAmount: { amount: '0', decimals: 6 } }],
      postTokens: [{ accountIndex: 1, mint: MINT, owner: SIGNER, uiTokenAmount: { amount: '500', decimals: 6 } }],
    }

    it('flags risky GoPlus fields on a received token', async () => {
      install({
        pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, '0')],
        sim: swapSim,
        tokens: {
          [MINT]: {
            ...goodToken,
            mintable: { status: '1', authority: [{ address: FOREIGN, malicious_address: 0 }] },
            balance_mutable_authority: { status: '1', authority: [{ address: FOREIGN, malicious_address: 0 }] },
            transfer_hook: [{ address: OTHER_PROGRAM, malicious_address: 0 }],
            transfer_fee: { current_fee_rate: { fee_rate: '0.25' } },
          },
        },
      })
      const { json } = await check(body(swap()))
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toEqual(expect.arrayContaining(['token_balance_mutable', 'token_mintable', 'token_transfer_hook', 'token_transfer_fee']))
      expect(json.simulation.assetChanges).toContainEqual({ asset: MINT, from: 'unknown', to: SIGNER, amount: '500' })
      expect(goplusCalls.some((url) => url.includes(`solana/token_security?contract_addresses=${MINT}`))).toBe(true)
    })

    it('is incomplete when GoPlus has no record for the token', async () => {
      install({ pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, '0')], sim: swapSim, tokens: {} })
      const { json } = await check(body(swap()))
      expect(json.complete).toBe(false)
      expect(json.verdict).not.toBe('safe')
    })

    it('does not warn about mintable on a trusted token', async () => {
      install({
        pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER, '0')],
        sim: swapSim,
        tokens: { [MINT]: { ...goodToken, mintable: { status: '1', authority: [] }, trusted_token: 1 } },
      })
      const { json } = await check(body(swap()))
      expect(codes(json)).not.toContain('token_mintable')
    })
  })

  describe('versioned transactions', () => {
    const v0 = () =>
      buildTx({ keys: [SIGNER, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [{ ...transfer(0, 2, LAMPORTS / 10n), program: 1 }], lookups: [{ table: TABLE, writable: [3], readonly: [] }] })
    const sim = {
      pre: [Number(10n * LAMPORTS), 1, 0],
      post: [Number(10n * LAMPORTS - LAMPORTS / 10n - 5000n), 1, Number(LAMPORTS / 10n)],
      accounts: [wallet(1)],
    }

    it('resolves a lookup table through loadedAddresses', async () => {
      install({ pre: [wallet(Number(10n * LAMPORTS))], sim: { ...sim, loaded: { writable: [DEST], readonly: [] } } })
      const { json } = await check(body(v0()))
      expect(json.verdict).toBe('safe')
      expect(json.complete).toBe(true)
      expect(json.simulation.assetChanges[0]).toMatchObject({ asset: 'SOL', to: DEST })
    })

    it('is incomplete when the lookup table cannot be resolved', async () => {
      install({ pre: [wallet(Number(10n * LAMPORTS))], sim })
      const { json } = await check(body(v0()))
      expect(json.complete).toBe(false)
      expect(json.verdict).not.toBe('safe')
      expect(json.reasons.some((reason) => reason.message.includes('lookup table'))).toBe(true)
    })

    it('is incomplete when lookup-table accounts are writable but token balances are missing', async () => {
      install({ pre: [wallet(Number(10n * LAMPORTS))], sim: { ...sim, noTokens: true, loaded: { writable: [DEST], readonly: [] } } })
      const { json } = await check(body(v0()))
      expect(json.complete).toBe(false)
      expect(json.verdict).not.toBe('safe')
      expect(json.reasons.some((reason) => reason.message.includes('lookup tables could not be read'))).toBe(true)
    })

    it('is incomplete when loadedAddresses does not match the lookups', async () => {
      install({ pre: [wallet(Number(10n * LAMPORTS))], sim: { ...sim, loaded: { writable: [], readonly: [] } } })
      const { json } = await check(body(v0()))
      expect(json.complete).toBe(false)
    })
  })

  describe('recipients next to a Jupiter call', () => {
    const OTHERS = Array.from({ length: 8 }, (_, i) => key(40 + i))
    /** Eight tiny transfers, then 40% of the SOL to DEST, and a Jupiter call that does nothing. */
    const pay = async (options: { tiny?: bigint; jupiter?: boolean; seeded?: boolean }, world: Partial<World>) => {
      const others = options.tiny ? OTHERS : []
      const keys = [SIGNER, ...others, DEST, SYSTEM_PROGRAM, JUPITER_V6_PROGRAM]
      const send = (to: number, lamports: bigint): Ix => ({ program: keys.length - 2, accounts: [0, to], data: [2, 0, 0, 0, ...u64(lamports)] })
      const to = keys.indexOf(DEST)
      const tx = buildTx({
        keys,
        readonlyUnsigned: 2,
        ixs: [
          ...others.map((_, i) => send(i + 1, options.tiny as bigint)),
          options.seeded ? { program: keys.length - 2, accounts: [1, 0, to], data: [11, 0, 0, 0, ...u64(4n * LAMPORTS), ...u64(1n), 65, ...(base58Decode(SYSTEM_PROGRAM) as Uint8Array)] } : send(to, 4n * LAMPORTS),
          ...(options.jupiter === false ? [] : [{ program: keys.length - 1, accounts: [0], data: [1] }]),
        ],
      })
      const before = keys.map((_, i) => (i === 0 ? Number(10n * LAMPORTS) : 1))
      const out = options.seeded ? 8n * (options.tiny ?? 0n) : 4n * LAMPORTS + 8n * (options.tiny ?? 0n)
      install({ sim: { blank: true, pre: before, post: [Number(10n * LAMPORTS - out) - 5000, ...before.slice(1)] }, ...world })
      return (await check(body(tx))).json
    }

    it.each([[1n, true], [1n, false], [undefined, true], [undefined, false]])('finds a flagged recipient of 40%% of the SOL (8 transfers of %s before it, Jupiter call: %s)', async (tiny, jupiter) => {
      const json = await pay({ tiny, jupiter }, { flagged: new Set([DEST]) })
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(DEST)
      const down = await pay({ tiny, jupiter }, { goplusDown: true })
      expect(down.verdict).toBe('warn')
      expect(down.complete).toBe(false)
    })

    it('finds a flagged one among nine whatever its place and amount', async () => {
      for (const [tiny, bad] of [[5n * LAMPORTS / 10n, OTHERS[7]], [1n, OTHERS[0]], [1n, OTHERS[7]], [1n, DEST]] as [bigint, string][]) {
        const json = await pay({ tiny }, { flagged: new Set([bad]) })
        expect(json.verdict).toBe('danger')
        expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(bad)
      }
      const clean = await pay({ tiny: 1n }, {})
      expect(clean.verdict).toBe('safe')
      expect(clean.complete).toBe(true)
    })

    describe('a token payment beside SOL payments', () => {
      const THEIRS = key(13)
      /** 40% of a token to an account of FOREIGN, after `tiny` transfers of 1 lamport. */
      const payToken = async (tiny: number, world: Partial<World>) => {
        const others = OTHERS.slice(0, tiny)
        const keys = [SIGNER, ...others, TOKEN_ACCOUNT, THEIRS, SYSTEM_PROGRAM, TOKEN_PROGRAM]
        const mine = keys.indexOf(TOKEN_ACCOUNT)
        const tx = buildTx({
          keys,
          readonlyUnsigned: 2,
          ixs: [
            ...others.map((_, i): Ix => ({ program: keys.length - 2, accounts: [0, i + 1], data: [2, 0, 0, 0, ...u64(1n)] })),
            { program: keys.length - 1, accounts: [mine, mine + 1, 0], data: [3, ...u64(400n)] },
          ],
        })
        const row = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint: MINT, owner, uiTokenAmount: { amount, decimals: 6 } })
        const same = keys.map((_, i) => (i === 0 ? Number(LAMPORTS) : 1))
        install({
          sim: { blank: true, pre: same, post: [Number(LAMPORTS) - tiny - 5000, ...same.slice(1)], preTokens: [row(mine, SIGNER, '1000'), row(mine + 1, FOREIGN, '0')], postTokens: [row(mine, SIGNER, '600'), row(mine + 1, FOREIGN, '400')] },
          tokens: { [MINT]: goodToken },
          ...world,
        })
        return (await check(body(tx))).json
      }

      it.each([0, 1, 7, 8])('finds the flagged owner after %d transfers of 1 lamport', async (tiny) => {
        const json = await payToken(tiny, { flagged: new Set([FOREIGN]) })
        expect(json.verdict).toBe('danger')
        expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(FOREIGN)
        const clean = await payToken(tiny, {})
        expect(clean.verdict).toBe('safe')
        expect(clean.complete).toBe(true)
        const down = await payToken(tiny, { goplusDown: true })
        expect(down.verdict).toBe('warn')
        expect(down.complete).toBe(false)
      })

      it('names the recipient of each asset, not of another one', async () => {
        for (const tiny of [0, 1, 8]) {
          const changes = (await payToken(tiny, {})).simulation.assetChanges.filter((change) => change.from === SIGNER)
          expect(changes.find((change) => change.asset === MINT)?.to).toBe(FOREIGN)
          if (tiny > 0) expect(OTHERS).toContain(changes.find((change) => change.asset === 'SOL')?.to)
        }
      })

      it('looks the token recipient up early, in case GoPlus stops answering', async () => {
        await payToken(8, {})
        const order = goplusCalls.filter((url) => url.includes('/address_security/'))
        expect(order.findIndex((url) => url.includes(FOREIGN))).toBeLessThan(2)
        expect(order).toHaveLength(9)
      })
    })

    it('looks up a transaction full of recipients behind a lookup table, a few at a time', async () => {
      const many = Array.from({ length: 50 }, (_, i) => key(100 + i))
      const tx = buildTx({
        keys: [SIGNER, SYSTEM_PROGRAM],
        readonlyUnsigned: 1,
        ixs: many.map((_, i) => ({ program: 1, accounts: [0, i + 2], data: [2, 0, 0, 0, ...u64(1n)] })),
        lookups: [{ table: TABLE, writable: many.map((_, i) => i), readonly: [] }],
      })
      const same = [Number(LAMPORTS), 1, ...many.map(() => 1)]
      install({ sim: { blank: true, pre: same, post: [Number(LAMPORTS) - 5050, ...same.slice(1)], loaded: { writable: many, readonly: [] } }, flagged: new Set([many[49] as string]) })
      const mock = globalThis.fetch
      let open = 0
      let most = 0
      globalThis.fetch = async (...args) => {
        if (!String(args[0]).includes('/address_security/')) return mock(...args)
        most = Math.max(most, ++open)
        await new Promise((resolve) => setTimeout(resolve, 1))
        open -= 1
        return mock(...args)
      }
      const { json } = await check(body(tx))
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(many[49])
      expect(goplusCalls).toHaveLength(50)
      expect(most).toBeLessThanOrEqual(6)
    })

    it('names who was paid the most, and finds a flagged one that is paid the least when GoPlus stops answering', async () => {
      const many = Array.from({ length: 45 }, (_, i) => key(100 + i))
      const tx = buildTx({
        keys: [SIGNER, SYSTEM_PROGRAM],
        readonlyUnsigned: 1,
        ixs: many.map((_, i) => ({ program: 1, accounts: [0, i + 2], data: [2, 0, 0, 0, ...u64(BigInt(1000 + i))] })),
        lookups: [{ table: TABLE, writable: many.map((_, i) => i), readonly: [] }],
      })
      const same = [Number(LAMPORTS), 1, ...many.map(() => 1)]
      install({ sim: { blank: true, pre: same, post: [Number(LAMPORTS) - 60_000, ...same.slice(1)], loaded: { writable: many, readonly: [] } }, flagged: new Set([many[0] as string]) })
      const mock = globalThis.fetch
      let left = 30
      globalThis.fetch = async (...args) => (String(args[0]).includes('gopluslabs') && left-- <= 0 ? new Response('no', { status: 503 }) : mock(...args))
      const { json } = await check(body(tx))
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(many[0])
      expect(json.complete).toBe(false)
      expect(json.simulation.assetChanges[0]).toMatchObject({ asset: 'SOL', to: many[44] })
    })

    it('is a warning and incomplete past the bound on lookups, which only made-up inner instructions reach', async () => {
      const far = Array.from({ length: 140 }, (_, i) => base58Encode(new Uint8Array(32).fill(7).fill(i + 1, 0, 1)))
      const tx = buildTx({ keys: [SIGNER, MEMO_V4_PROGRAM], readonlyUnsigned: 1, ixs: [{ program: 1, accounts: [], data: [1] }] })
      install({
        sim: { blank: true, pre: [Number(LAMPORTS), 1], post: [Number(LAMPORTS) - 5140, 1], inner: [{ index: 0, instructions: far.map((destination) => ({ programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: SIGNER, destination, lamports: 1 } } })) }] },
      })
      const { json } = await check(body(tx))
      expect(goplusCalls).toHaveLength(128)
      expect(json.verdict).toBe('warn')
      expect(json.complete).toBe(false)
      expect(json.reasons.some((item) => item.message.includes('More addresses are involved'))).toBe(true)
    })

    it('finds the recipient of SOL sent from an address derived from the signer', async () => {
      const json = await pay({ tiny: 1n, seeded: true, jupiter: false }, { flagged: new Set([DEST]) })
      expect(json.verdict).toBe('danger')
    })

    it('stays safe and complete when every recipient is clean', async () => {
      const json = await pay({}, {})
      expect(json.verdict).toBe('safe')
      expect(json.complete).toBe(true)
    })
  })

  it('names Jupiter and does not warn about it', async () => {
    const tx = buildTx({ keys: [SIGNER, DEST, JUPITER_V6_PROGRAM], readonlyUnsigned: 1, ixs: [{ program: 2, accounts: [0, 1], data: [1] }] })
    install({ pre: [wallet(Number(10n * LAMPORTS)), null], sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] } })
    const { json } = await check(body(tx))
    expect(codes(json)).not.toContain('unknown_program')
  })

  it('warns about an unknown program whether or not funds leave', async () => {
    const tx = buildTx({ keys: [SIGNER, DEST, OTHER_PROGRAM], readonlyUnsigned: 1, ixs: [{ program: 2, accounts: [0, 1], data: [1] }] })
    install({ pre: [wallet(Number(10n * LAMPORTS)), null], sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS), 0, 1], accounts: [wallet(1), wallet(1)] } })
    const still = (await check(body(tx))).json
    expect(codes(still)).toContain('unknown_program')
    expect(still.verdict).toBe('warn')
    expect(still.complete).toBe(false)
    install({ pre: [wallet(Number(10n * LAMPORTS)), null], sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] } })
    const moved = (await check(body(tx))).json
    expect(codes(moved)).toContain('unknown_program')
    expect(moved.verdict).toBe('warn')
    expect(moved.complete).toBe(false)
  })

  describe('authority handovers that move no funds', () => {
    const bytes = (address: string) => [...(base58Decode(address) as Uint8Array)]
    const u32 = (value: number) => [value, 0, 0, 0]
    const TARGET = key(11)
    const SYSVAR = key(12)
    /** [signer, target, sysvar, foreign, program]. Nothing changes balance. */
    const run = async (program: string, accounts: number[], data: number[], inner?: unknown[]) => {
      const tx = buildTx({ keys: [SIGNER, TARGET, SYSVAR, FOREIGN, program], readonlyUnsigned: 3, ixs: [{ program: 4, accounts, data }] })
      const same = [Number(LAMPORTS), 5, 1, 1, 1]
      install({ pre: [wallet(Number(LAMPORTS)), null], sim: { pre: same, post: [same[0]! - 5000, 5, 1, 1, 1], accounts: [wallet(1), null], inner } })
      return (await check(body(tx))).json
    }

    it.each([
      ['Stake Authorize', STAKE_PROGRAM, [1, 2, 0], [...u32(1), ...bytes(FOREIGN), ...u32(1)]],
      ['Stake AuthorizeWithSeed', STAKE_PROGRAM, [1, 0, 2], [...u32(8), ...bytes(FOREIGN), ...u32(1), ...u64(0n), ...bytes(SIGNER)]],
      ['Stake AuthorizeChecked', STAKE_PROGRAM, [1, 2, 0, 3], [...u32(10), ...u32(1)]],
      ['Stake AuthorizeCheckedWithSeed', STAKE_PROGRAM, [1, 0, 2, 3], [...u32(11), ...u32(1), ...u64(0n), ...bytes(SIGNER)]],
      ['Vote Authorize', VOTE_PROGRAM, [1, 2, 0], [...u32(1), ...bytes(FOREIGN), ...u32(1)]],
      ['Vote AuthorizeChecked', VOTE_PROGRAM, [1, 2, 0, 3], [...u32(7), ...u32(1)]],
      ['Loader SetAuthority', UPGRADEABLE_LOADER, [1, 0, 3], u32(4)],
      ['Loader SetAuthorityChecked', UPGRADEABLE_LOADER, [1, 0, 3], u32(7)],
      ['AuthorizeNonceAccount', SYSTEM_PROGRAM, [1, 0], [...u32(7), ...bytes(FOREIGN)]],
    ] as const)('blocks %s to a foreign key', async (_name, program, accounts, data) => {
      const json = await run(program, [...accounts], [...data])
      expect(json.verdict).toBe('danger')
      const reason = json.reasons.find((item) => item.code === 'authority_transfer')
      expect(reason?.message).toContain(FOREIGN)
      expect(reason?.message).toContain(TARGET)
    })

    it.each([
      ['Stake Withdraw', STAKE_PROGRAM, [1, 3, 2, 2, 0], [...u32(4), ...u64(5n)]],
      ['Vote Withdraw', VOTE_PROGRAM, [1, 3, 0], [...u32(3), ...u64(5n)]],
      ['WithdrawNonceAccount', SYSTEM_PROGRAM, [1, 3, 2, 2, 0], [...u32(5), ...u64(5n)]],
      ['Loader Close', UPGRADEABLE_LOADER, [1, 3, 0], u32(5)],
    ] as const)('blocks %s to a foreign recipient', async (_name, program, accounts, data) => {
      const json = await run(program, [...accounts], [...data])
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('withdraw_to_other')
    })

    it('sees a handover in an inner instruction', async () => {
      const inner = [{ index: 0, instructions: [{ programId: STAKE_PROGRAM, parsed: { type: 'authorize', info: { stakeAccount: TARGET, clockSysvar: SYSVAR, authority: SIGNER, newAuthority: FOREIGN, authorityType: 'Withdrawer' } } }] }]
      const json = await run(OTHER_PROGRAM, [0, 1], [1], inner)
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('authority_transfer')
    })

    it('does not flag a handover to the signer, and never calls a frozen program safe', async () => {
      const own = await run(STAKE_PROGRAM, [1, 2, 0], [...u32(1), ...bytes(SIGNER), ...u32(1)])
      expect(own.verdict).toBe('safe')
      const frozen = await run(UPGRADEABLE_LOADER, [1, 0], u32(4))
      expect(frozen.verdict).toBe('warn')
      expect(codes(frozen)).toContain('authority_change')
    })

    it.each([
      ['Stake SetLockup', STAKE_PROGRAM, [1, 0], u32(6)],
      ['a program upgrade', UPGRADEABLE_LOADER, [1, 2, 3, 0], u32(3)],
      ['a truncated Authorize', STAKE_PROGRAM, [1, 2, 0], u32(1)],
      ['a token batch', TOKEN_PROGRAM, [1, 0], [255, 1]],
      ['an unknown System instruction', SYSTEM_PROGRAM, [1, 0], u32(99)],
    ] as const)('warns and is incomplete for %s', async (_name, program, accounts, data) => {
      const json = await run(program, [...accounts], [...data])
      expect(json.verdict).toBe('warn')
      expect(json.complete).toBe(false)
      expect(codes(json)).toContain('undecoded_instruction')
    })

    it('leaves ordinary instructions alone', async () => {
      for (const [program, accounts, data] of [
        [STAKE_PROGRAM, [1, 2, 0], u32(5)], // Deactivate
        [SYSTEM_PROGRAM, [1], u32(8)], // Allocate
        [MEMO_V4_PROGRAM, [0], [104, 105]],
      ] as const) {
        const json = await run(program, [...accounts], [...data])
        expect(json.verdict).toBe('safe')
        expect(json.complete).toBe(true)
      }
    })

    it('is incomplete when an inner instruction cannot be read', async () => {
      const json = await run(MEMO_V4_PROGRAM, [0], [104], [{ index: 0, instructions: [{ nonsense: true }] }])
      expect(json.verdict).toBe('warn')
      expect(json.complete).toBe(false)
    })

    it('blocks a multisig token handover that the signer only co-signs', async () => {
      const tx = buildTx({
        keys: [SIGNER, TARGET, SYSVAR, TOKEN_PROGRAM],
        readonlyUnsigned: 2,
        ixs: [{ program: 3, accounts: [1, 2, 0], data: [6, 2, 1, ...bytes(FOREIGN)] }],
      })
      install({ pre: [wallet(Number(LAMPORTS)), null], sim: { pre: [1, 1, 1, 1], post: [1, 1, 1, 1], accounts: [wallet(1), null] } })
      const { json } = await check(body(tx))
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('authority_transfer')
    })
  })

  describe('SOL that funds a new account', () => {
    const bytes = (address: string) => [...(base58Decode(address) as Uint8Array)]
    const u32 = (value: number) => [value, 0, 0, 0]
    const NEW = key(14)
    const SYSVAR = key(12)
    const AMOUNT = 4n * LAMPORTS
    const create = (owner: string, space = 80n) => [...u32(0), ...u64(AMOUNT), ...u64(space), ...bytes(owner)]
    const seeded = (owner: string) => [...u32(3), ...bytes(SIGNER), ...u64(2n), 104, 105, ...u64(AMOUNT), ...u64(200n), ...bytes(owner)]
    const stakeInit = (staker: string, withdrawer: string, custodian = SYSTEM_PROGRAM) => [...u32(0), ...bytes(staker), ...bytes(withdrawer), ...u64(0n), ...u64(0n), ...bytes(custodian)]
    const system = (accounts: number[], data: number[]): Ix => ({ program: 4, accounts, data })
    const own = (accounts: number[], data: number[]): Ix => ({ program: 5, accounts, data })

    /** Spends 40% of the wallet. [signer, new account, sysvar, foreign, System Program, `program`]. */
    const fund = async (program: string, ixs: Ix[], world: Partial<World> = {}, inner?: unknown[]) => {
      const tx = buildTx({ keys: [SIGNER, NEW, SYSVAR, FOREIGN, SYSTEM_PROGRAM, program], signers: 2, readonlyUnsigned: 4, ixs })
      install({
        pre: [wallet(Number(10n * LAMPORTS)), null],
        sim: { pre: [Number(10n * LAMPORTS), 0, 1, 1, 1, 1], post: [Number(6n * LAMPORTS) - 5000, Number(AMOUNT), 1, 1, 1, 1], accounts: [wallet(1), null], inner },
        ...world,
      })
      return (await check(body(tx))).json
    }

    const toForeign: [string, string, Ix[]][] = [
      ['a nonce account', MEMO_V4_PROGRAM, [system([0, 1], create(SYSTEM_PROGRAM)), system([1, 2, 2], [...u32(6), ...bytes(FOREIGN)])]],
      ['a nonce account funded by a transfer', MEMO_V4_PROGRAM, [system([0, 1], [...u32(2), ...u64(AMOUNT)]), system([1], [...u32(8), ...u64(80n)]), system([1, 2, 2], [...u32(6), ...bytes(FOREIGN)])]],
      ['a stake account (withdrawer)', STAKE_PROGRAM, [system([0, 1], create(STAKE_PROGRAM, 200n)), own([1, 2], stakeInit(SIGNER, FOREIGN))]],
      ['a stake account (staker)', STAKE_PROGRAM, [system([0, 1], create(STAKE_PROGRAM, 200n)), own([1, 2], stakeInit(FOREIGN, SIGNER))]],
      ['a stake account (lockup custodian)', STAKE_PROGRAM, [system([0, 1], create(STAKE_PROGRAM, 200n)), own([1, 2], stakeInit(SIGNER, SIGNER, FOREIGN))]],
      ['a seeded stake account', STAKE_PROGRAM, [system([0, 1], seeded(STAKE_PROGRAM)), own([1, 2], stakeInit(FOREIGN, FOREIGN))]],
      ['a stake account, InitializeChecked', STAKE_PROGRAM, [system([0, 1], create(STAKE_PROGRAM, 200n)), own([1, 2, 0, 3], u32(9))]],
      ['a vote account', VOTE_PROGRAM, [system([0, 1], create(VOTE_PROGRAM, 3762n)), own([1, 2, 2, 0], [...u32(0), ...bytes(SIGNER), ...bytes(SIGNER), ...bytes(FOREIGN), 0])]],
      ['a program buffer', UPGRADEABLE_LOADER, [system([0, 1], create(UPGRADEABLE_LOADER, 37n)), own([1, 3], u32(0))]],
      ['a token account, InitializeAccount', TOKEN_PROGRAM, [system([0, 1], create(TOKEN_PROGRAM, 165n)), own([1, 2, 3, 2], [1])]],
      ['a token account, InitializeAccount3', TOKEN_PROGRAM, [system([0, 1], create(TOKEN_PROGRAM, 165n)), own([1, 2], [18, ...bytes(FOREIGN)])]],
      ['a mint', TOKEN_PROGRAM, [system([0, 1], create(TOKEN_PROGRAM, 82n)), own([1], [20, 6, ...bytes(FOREIGN), 0])]],
      ['a Token-2022 mint that FOREIGN may close', TOKEN_2022_PROGRAM, [system([0, 1], create(TOKEN_2022_PROGRAM, 202n)), own([1], [25, 1, ...bytes(FOREIGN)]), own([1], [20, 6, ...bytes(SIGNER), 0])]],
      ['a multisig', TOKEN_PROGRAM, [system([0, 1], create(TOKEN_PROGRAM, 355n)), own([1, 0, 3], [19, 1])]],
    ]

    it.each(toForeign)('looks up who controls %s', async (_name, program, ixs) => {
      const flagged = await fund(program, ixs, { flagged: new Set([FOREIGN]) })
      expect(flagged.verdict).toBe('danger')
      expect(flagged.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(FOREIGN)
      // No answer about the new controller is a gap, never a pass.
      const unanswered = await fund(program, ixs, { goplusDown: true })
      expect(unanswered.verdict).toBe('warn')
      expect(unanswered.complete).toBe(false)
      expect(unanswered.reasons.some((item) => item.message.includes('no answer for an address that receives'))).toBe(true)
    })

    it('looks up a new account the System Program owns, whose key can spend it', async () => {
      const ixs = [system([0, 1], create(SYSTEM_PROGRAM, 0n))]
      expect((await fund(MEMO_V4_PROGRAM, ixs, { flagged: new Set([NEW]) })).verdict).toBe('danger')
      const clean = await fund(MEMO_V4_PROGRAM, ixs)
      expect(clean.simulation.assetChanges[0]).toMatchObject({ asset: 'SOL', from: SIGNER, to: NEW })
      expect(clean.complete).toBe(true)
    })

    it('sees the new controller in inner instructions', async () => {
      const inner = (list: { program: string; type: string; info: Record<string, unknown> }[]) => [{ index: 0, instructions: list.map(({ program, type, info }) => ({ programId: program, parsed: { type, info } })) }]
      const created = (owner: string) => ({ program: SYSTEM_PROGRAM, type: 'createAccount', info: { source: SIGNER, newAccount: NEW, lamports: Number(AMOUNT), space: 200, owner } })
      for (const [owner, type, info] of [
        [SYSTEM_PROGRAM, 'initializeNonce', { nonceAccount: NEW, nonceAuthority: FOREIGN }],
        [STAKE_PROGRAM, 'initialize', { stakeAccount: NEW, authorized: { staker: SIGNER, withdrawer: FOREIGN }, lockup: { unixTimestamp: 0, epoch: 0, custodian: SYSTEM_PROGRAM } }],
        [STAKE_PROGRAM, 'initializeChecked', { stakeAccount: NEW, staker: SIGNER, withdrawer: FOREIGN }],
        [VOTE_PROGRAM, 'initialize', { voteAccount: NEW, node: SIGNER, authorizedVoter: SIGNER, authorizedWithdrawer: FOREIGN }],
        [UPGRADEABLE_LOADER, 'initializeBuffer', { account: NEW, authority: FOREIGN }],
        [TOKEN_PROGRAM, 'initializeAccount3', { account: NEW, mint: MINT, owner: FOREIGN }],
        [TOKEN_PROGRAM, 'initializeMint2', { mint: NEW, decimals: 6, mintAuthority: FOREIGN }],
        [TOKEN_2022_PROGRAM, 'initializeMintCloseAuthority', { mint: NEW, newAuthority: FOREIGN }],
        [TOKEN_PROGRAM, 'initializeMultisig2', { multisig: NEW, signers: [SIGNER, FOREIGN], numRequiredSignatures: 1 }],
      ] as const) {
        const json = await fund(OTHER_PROGRAM, [own([0, 1], [1])], { flagged: new Set([FOREIGN]) }, inner([created(owner), { program: owner, type, info }]))
        expect(json.verdict, type).toBe('danger')
        expect(codes(json), type).toContain('address_malicious')
      }
    })

    it('is incomplete when a funded account is not set up in the same transaction', async () => {
      for (const program of [STAKE_PROGRAM, TOKEN_PROGRAM]) {
        const steps = [system([0, 1], [...u32(2), ...u64(AMOUNT)]), system([1], [...u32(8), ...u64(200n)]), system([1], [...u32(1), ...bytes(program)])]
        for (const ixs of [[system([0, 1], create(program, 200n))], steps]) {
          const json = await fund(program, ixs)
          expect(json.verdict).toBe('warn')
          expect(json.complete).toBe(false)
          expect(json.reasons.some((item) => item.message.includes('does not say who will control it'))).toBe(true)
        }
      }
    })

    describe('owned by a program Custos does not know', () => {
      const pay = system([0, 1], [...u32(2), ...u64(AMOUNT)])
      const assign = (program: string) => system([1], [...u32(1), ...bytes(program)])
      it.each([
        ['CreateAccount', [system([0, 1], create(OTHER_PROGRAM, 200n))]],
        ['CreateAccountWithSeed', [system([0, 1], seeded(OTHER_PROGRAM))]],
        ['a transfer, then Assign', [pay, assign(OTHER_PROGRAM)]],
        ['Assign, then a transfer', [assign(OTHER_PROGRAM), pay]],
      ] as [string, Ix[]][])('looks up the owner program: %s', async (_name, ixs) => {
        const flagged = await fund(MEMO_V4_PROGRAM, ixs, { flagged: new Set([OTHER_PROGRAM]) })
        expect(flagged.verdict).toBe('danger')
        expect(flagged.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(OTHER_PROGRAM)
        const unknown = await fund(MEMO_V4_PROGRAM, ixs)
        expect(unknown.verdict).toBe('warn')
        expect(unknown.complete).toBe(false)
      })

      it('looks up the program that already owns the account that is paid', async () => {
        const owned = { lamports: 5, owner: OTHER_PROGRAM, data: ['', 'base64'] }
        const json = await fund(MEMO_V4_PROGRAM, [pay], { pre: [wallet(Number(10n * LAMPORTS)), owned], flagged: new Set([OTHER_PROGRAM]) })
        expect(json.verdict).toBe('danger')
      })

      it('is incomplete when the account is assigned to the Stake program before it is funded', async () => {
        const json = await fund(STAKE_PROGRAM, [assign(STAKE_PROGRAM), pay])
        expect(json.verdict).toBe('warn')
        expect(json.complete).toBe(false)
      })
    })

    describe('handed on in the same transaction', () => {
      const CLEAN = key(15)
      const flaggedOnly = { flagged: new Set([FOREIGN]) }
      /** [signer, new account, CLEAN, sysvar, foreign, System Program, `program`]. CLEAN signs too. */
      const via = async (program: string, ixs: Ix[], world: Partial<World> = flaggedOnly) => {
        const tx = buildTx({ keys: [SIGNER, NEW, CLEAN, SYSVAR, FOREIGN, SYSTEM_PROGRAM, program], signers: 3, readonlyUnsigned: 3, ixs })
        install({ sim: { blank: true, pre: [Number(10n * LAMPORTS), 0, 1, 1, 1, 1, 1], post: [Number(6n * LAMPORTS) - 5000, Number(AMOUNT), 1, 1, 1, 1, 1] }, ...world })
        return (await check(body(tx))).json
      }
      const sys = (accounts: number[], data: number[]): Ix => ({ program: 5, accounts, data })
      const prog = (accounts: number[], data: number[]): Ix => ({ program: 6, accounts, data })
      const token = [sys([0, 1], create(TOKEN_PROGRAM, 165n)), prog([1, 3], [18, ...bytes(CLEAN)])]
      const stake = [sys([0, 1], create(STAKE_PROGRAM, 200n)), prog([1, 3], stakeInit(CLEAN, CLEAN))]
      const nonce = [sys([0, 1], create(SYSTEM_PROGRAM)), sys([1, 3, 3], [...u32(6), ...bytes(CLEAN)])]
      const cases: [string, string, Ix[]][] = [
        ['a token account, SetAuthority owner', TOKEN_PROGRAM, [...token, prog([1, 2], [6, 2, 1, ...bytes(FOREIGN)])]],
        ['a token account, SetAuthority close', TOKEN_PROGRAM, [...token, prog([1, 2], [6, 3, 1, ...bytes(FOREIGN)])]],
        ['a token account, CloseAccount', TOKEN_PROGRAM, [...token, prog([1, 4, 2], [9])]],
        ['a stake account, Authorize', STAKE_PROGRAM, [...stake, prog([1, 3, 2], [...u32(1), ...bytes(FOREIGN), ...u32(1)])]],
        ['a stake account, Withdraw', STAKE_PROGRAM, [...stake, prog([1, 4, 3, 3, 2], [...u32(4), ...u64(AMOUNT)])]],
        ['a nonce account, Authorize', MEMO_V4_PROGRAM, [...nonce, sys([1, 2], [...u32(7), ...bytes(FOREIGN)])]],
        ['SOL paid on by a co-signer', MEMO_V4_PROGRAM, [sys([0, 2], [...u32(2), ...u64(AMOUNT)]), sys([2, 4], [...u32(2), ...u64(AMOUNT)])]],
        ['SOL paid on twice', MEMO_V4_PROGRAM, [sys([0, 2], [...u32(2), ...u64(AMOUNT)]), sys([2, 1], [...u32(2), ...u64(AMOUNT)]), sys([1, 4], [...u32(2), ...u64(AMOUNT)])]],
      ]
      it.each(cases)('looks up who ends up with %s', async (_name, program, ixs) => {
        const json = await via(program, ixs)
        expect(json.verdict).toBe('danger')
        expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(FOREIGN)
        const clean = await via(program, ixs, {})
        expect(clean.verdict).not.toBe('danger')
        expect(clean.complete).toBe(true)
      })

      it('looks up the new owner of a token account the signer paid into', async () => {
        const tx = buildTx({
          keys: [SIGNER, CLEAN, TOKEN_ACCOUNT, NEW, TOKEN_PROGRAM], signers: 2, readonlyUnsigned: 1,
          ixs: [{ program: 4, accounts: [2, 3, 0], data: [3, ...u64(400n)] }, { program: 4, accounts: [3, 1], data: [6, 2, 1, ...bytes(FOREIGN)] }],
        })
        const row = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint: MINT, owner, uiTokenAmount: { amount, decimals: 6 } })
        const same = [Number(LAMPORTS), 1, 1, 1, 1]
        install({ ...flaggedOnly, tokens: { [MINT]: goodToken }, sim: { blank: true, pre: same, post: [same[0]! - 5000, 1, 1, 1, 1], preTokens: [row(2, SIGNER, '1000'), row(3, CLEAN, '0')], postTokens: [row(2, SIGNER, '600'), row(3, FOREIGN, '400')] } })
        expect((await check(body(tx))).json.verdict).toBe('danger')
      })
    })

    describe('a wallet that is paid and then becomes a token account', () => {
      const CLEAN = key(15)
      const KEPT = 3_000_000n
      const sys = (accounts: number[], data: number[]): Ix => ({ program: 3, accounts, data })
      const account = (owner: string) => ({
        lamports: Number(KEPT), owner: TOKEN_PROGRAM,
        data: { parsed: { type: 'account', info: { mint: NATIVE_MINT, owner, tokenAmount: { amount: String(KEPT - 2_039_280n), decimals: 9 } } } },
      })
      /** The signer pays 40% of the SOL to NEW, which signs too, may pay it on to FOREIGN, and is set up for `owner` afterwards. */
      const run = async (options: { owner: string; forwards: boolean; nonce?: boolean; before?: string }, flagged: string[]) => {
        const tx = buildTx({
          keys: [SIGNER, NEW, FOREIGN, SYSTEM_PROGRAM, TOKEN_PROGRAM, NATIVE_MINT], signers: 2, readonlyUnsigned: 3,
          ixs: [
            sys([0, 1], [...u32(2), ...u64(AMOUNT)]),
            ...(options.forwards ? [sys([1, 2], [...u32(2), ...u64(AMOUNT - KEPT)])] : []),
            ...(options.before ? [{ program: 4, accounts: [1], data: [17] }]
              : options.nonce ? [sys([1], [...u32(8), ...u64(80n)]), sys([1, 5, 5], [...u32(6), ...bytes(options.owner)])]
                : [sys([1], [...u32(8), ...u64(165n)]), sys([1], [...u32(1), ...bytes(TOKEN_PROGRAM)]), { program: 4, accounts: [1, 5], data: [18, ...bytes(options.owner)] }]),
          ],
        })
        const row = (owner: string, amount: bigint) => ({ accountIndex: 1, mint: NATIVE_MINT, owner, uiTokenAmount: { amount: String(amount), decimals: 9 } })
        const left = Number(6n * LAMPORTS) - 5000
        const got = Number(options.forwards ? AMOUNT - KEPT : 0n)
        const kept = Number(AMOUNT) - got
        install({
          flagged: new Set(flagged),
          pre: [wallet(Number(10n * LAMPORTS)), options.before ? account(options.before) : null, wallet(1)],
          sim: {
            pre: [Number(10n * LAMPORTS), options.before ? Number(KEPT) : 0, 1, 1, 1, 1], post: [left, kept, got + 1, 1, 1, 1],
            accounts: [wallet(left), options.nonce ? wallet(kept) : { ...account(options.owner), lamports: kept }, wallet(got + 1)],
            preTokens: options.before ? [row(options.before, 0n)] : [], postTokens: options.nonce ? [] : [row(options.owner, BigInt(kept) - 2_039_280n)],
          },
        })
        return (await check(body(tx))).json
      }

      it.each([
        ['pays it on, then is the signer\'s token account', { owner: SIGNER, forwards: true }, [NEW, FOREIGN]],
        ['pays it on, then is the signer\'s token account', { owner: SIGNER, forwards: true }, [NEW]],
        ['pays it on, then is the signer\'s token account', { owner: SIGNER, forwards: true }, [FOREIGN]],
        ['keeps it, then is the token account of a clean key', { owner: CLEAN, forwards: false }, [NEW]],
        ['pays it on, then is the token account of a clean key', { owner: CLEAN, forwards: true }, [FOREIGN]],
        ['pays it on, then is the signer\'s nonce account', { owner: SIGNER, forwards: true, nonce: true }, [FOREIGN]],
      ])('is danger when it %s (%o), flagged: %s', async (_name, options, flagged) => {
        const json = await run(options, flagged)
        expect(json.verdict).toBe('danger')
        const found = json.reasons.filter((item) => item.code === 'address_malicious').map((item) => item.message).join()
        for (const address of flagged) expect(found).toContain(address)
        const clean = await run(options, [])
        expect(clean.verdict).toBe('safe')
        expect(clean.complete).toBe(true)
        // The payment is never said to stay with the signer.
        expect(clean.simulation.assetChanges[0]).toMatchObject({ asset: 'SOL', from: SIGNER, to: options.owner === SIGNER ? NEW : CLEAN })
      })

      it('does not look up a token account that was the signer\'s own before', async () => {
        const json = await run({ owner: SIGNER, forwards: false, before: SIGNER }, [NEW])
        expect(json.reasons.map((item) => item.code)).not.toContain('address_malicious')
        expect(goplusCalls.some((url) => url.includes(NEW))).toBe(false)
      })
    })

    describe('an address that was the signer\'s own token account, or is created as a wallet', () => {
      const KEPT = 3_000_000n
      const RENT = 2_039_280
      const USDC = key(16)
      const MY_USDC = key(17)
      const POOL_USDC = key(18)
      const POOL = key(19)
      /** [signer, NEW, FOREIGN, MY_USDC, POOL_USDC, POOL, System Program, Token Program, wSOL mint, `program`]. NEW may sign too. */
      const sys = (accounts: number[], data: number[]): Ix => ({ program: 6, accounts, data })
      const tok = (accounts: number[], data: number[]): Ix => ({ program: 7, accounts, data })
      const close = tok([1, 0, 0], [9])
      const pay = (amount = AMOUNT) => sys([0, 1], [...u32(2), ...u64(amount)])
      const passOn = sys([1, 2], [...u32(2), ...u64(AMOUNT - KEPT)])
      const reopen = [sys([1], [...u32(8), ...u64(165n)]), sys([1], [...u32(1), ...bytes(TOKEN_PROGRAM)]), tok([1, 8], [18, ...bytes(SIGNER)])]
      const account = (lamports: number, closeAuthority?: string) => ({
        lamports, owner: TOKEN_PROGRAM,
        data: { parsed: { type: 'account', info: { mint: NATIVE_MINT, owner: SIGNER, tokenAmount: { amount: String(lamports - RENT), decimals: 9 }, ...(closeAuthority ? { closeAuthority } : {}) } } },
      })
      interface Case {
        /** NEW is the signer's empty wSOL account before, unless it is created here. */
        before?: boolean
        /** What NEW is at the end. */
        after: 'wallet' | 'token'
        paid?: bigint
        forwards?: boolean
        closer?: string
        program?: string
        inner?: unknown[]
        extraTokens?: [unknown[], unknown[]]
        /** Without preTokenBalances and postTokenBalances the balances come from the account state. */
        noTokens?: boolean
      }
      const run = async (ixs: Ix[], options: Case, world: Partial<World> = {}) => {
        const { before = true, after, paid = AMOUNT, forwards = false } = options
        const tx = buildTx({ keys: [SIGNER, NEW, FOREIGN, MY_USDC, POOL_USDC, POOL, SYSTEM_PROGRAM, TOKEN_PROGRAM, NATIVE_MINT, options.program ?? MEMO_V4_PROGRAM], signers: 2, readonlyUnsigned: 4, ixs })
        const row = (lamports: number) => ({ accountIndex: 1, mint: NATIVE_MINT, owner: SIGNER, uiTokenAmount: { amount: String(lamports - RENT), decimals: 9 } })
        const closed = before && ixs.includes(close)
        const start = Number(10n * LAMPORTS)
        const left = start - Number(paid) + (closed ? RENT : 0) - 10_000
        const forwarded = forwards ? Number(AMOUNT - KEPT) : 0
        const held = Number(paid) - forwarded + (before && !closed ? RENT : 0)
        install({
          pre: [wallet(start), before ? account(RENT, options.closer) : null, wallet(1), null, null, null],
          sim: {
            pre: [start, before ? RENT : 0, 1, RENT, RENT, 1, 1, 1, 1, 1], post: [left, held, 1 + forwarded, RENT, RENT, 1, 1, 1, 1, 1],
            accounts: [wallet(left), after === 'token' ? account(held, options.closer) : wallet(held), wallet(1 + forwarded), null, null, null],
            preTokens: [...(before ? [row(RENT)] : []), ...(options.extraTokens?.[0] ?? [])], postTokens: [...(after === 'token' ? [row(held)] : []), ...(options.extraTokens?.[1] ?? [])],
            noTokens: options.noTokens, inner: options.inner,
          },
          ...world,
        })
        return (await check(body(tx))).json
      }
      const flaggedIn = (json: CheckResponse) => json.reasons.filter((item) => item.code === 'address_malicious').map((item) => item.message).join()
      const created = sys([0, 1], create(SYSTEM_PROGRAM, 0n))

      it.each([
        ['closed, then paid', [close, pay()], { after: 'wallet' }, [NEW]],
        ['closed, then paid 60%', [close, pay(6n * LAMPORTS)], { after: 'wallet', paid: 6n * LAMPORTS }, [NEW]],
        ['closed, paid, and pays it on', [close, pay(), passOn], { after: 'wallet', forwards: true }, [NEW]],
        ['closed, paid, and pays it on', [close, pay(), passOn], { after: 'wallet', forwards: true }, [NEW, FOREIGN]],
        ['closed, paid, and pays it on', [close, pay(), passOn], { after: 'wallet', forwards: true }, [FOREIGN]],
        ['closed, paid, pays it on, and is the signer\'s again', [close, pay(), passOn, ...reopen], { after: 'token', forwards: true }, [NEW]],
        ['closed, paid, pays it on, and is the signer\'s again', [close, pay(), passOn, ...reopen], { after: 'token', forwards: true }, [FOREIGN]],
        ['closed, then created as a wallet', [close, created], { after: 'wallet' }, [NEW]],
        ['created as a wallet, pays it on, and is the signer\'s token account', [created, passOn, ...reopen], { before: false, after: 'token', forwards: true }, [NEW]],
        ['created as a wallet, pays it on, and is the signer\'s token account', [created, passOn, ...reopen], { before: false, after: 'token', forwards: true }, [FOREIGN]],
      ] as [string, Ix[], Case, string[]][])('is danger when it is %s (case %#)', async (_name, ixs, options, flagged) => {
        for (const noTokens of [false, true]) {
          const json = await run(ixs, { ...options, noTokens }, { flagged: new Set(flagged) })
          expect(json.verdict).toBe('danger')
          for (const address of flagged) expect(flaggedIn(json)).toContain(address)
          const clean = await run(ixs, { ...options, noTokens })
          expect(clean.verdict).toBe(options.paid ? 'warn' : 'safe')
          expect(clean.complete).toBe(true)
          expect(clean.simulation.assetChanges[0]).toMatchObject({ asset: 'SOL', from: SIGNER, to: NEW })
          clearGoPlusRateLimitForTests()
          const down = await run(ixs, { ...options, noTokens }, { goplusDown: true })
          expect(down.verdict).toBe('warn')
          expect(down.complete).toBe(false)
          clearGoPlusRateLimitForTests()
        }
      })

      it('is danger when a program Custos does not know creates or closes it', async () => {
        const call: Ix = { program: 9, accounts: [0, 1], data: [1] }
        const parsed = (programId: string, type: string, info: Record<string, unknown>) => ({ programId, parsed: { type, info } })
        const creates = [{ index: 0, instructions: [parsed(SYSTEM_PROGRAM, 'createAccount', { source: SIGNER, newAccount: NEW, lamports: Number(AMOUNT), space: 0, owner: SYSTEM_PROGRAM })] }]
        const closes = [{ index: 0, instructions: [parsed(TOKEN_PROGRAM, 'closeAccount', { account: NEW, destination: SIGNER, owner: SIGNER })] }]
        for (const [ixs, options] of [
          [[call, passOn, ...reopen], { before: false, after: 'token', forwards: true, program: OTHER_PROGRAM, inner: creates }],
          [[call, pay(), passOn, ...reopen], { after: 'token', forwards: true, program: OTHER_PROGRAM, inner: closes }],
        ] as [Ix[], Case][]) {
          for (const flagged of [NEW, FOREIGN]) {
            const json = await run(ixs, options, { flagged: new Set([flagged]) })
            expect(json.verdict).toBe('danger')
            expect(flaggedIn(json)).toContain(flagged)
          }
        }
      })

      it('looks it up when Custos cannot tell whether it stays the signer\'s', async () => {
        const world = { flagged: new Set([NEW]) }
        const open: Case = { after: 'token' }
        // A token instruction Custos does not read, which may close it without the signer's key.
        expect((await run([tok([1, 2], [255, 0, 0]), pay()], open, world)).verdict).toBe('danger')
        // Somebody else may close it, and takes the SOL then.
        const closer = await run([pay()], { ...open, closer: FOREIGN }, { flagged: new Set([NEW, FOREIGN]) })
        expect(closer.verdict).toBe('danger')
        expect(flaggedIn(closer)).toContain(NEW)
        expect(flaggedIn(closer)).toContain(FOREIGN)
        // No simulation, or one that fails.
        expect((await run([pay()], open, { ...world, simStatus: 503 })).verdict).toBe('danger')
        expect((await run([pay()], open, { ...world, sim: { err: 'x' } })).verdict).toBe('danger')
      })

      it('looks up an account that is closed again and assigned to another program', async () => {
        const token = [sys([0, 1], create(TOKEN_PROGRAM, 165n)), tok([1, 8], [18, ...bytes(SIGNER)]), close]
        const json = await run([...token, sys([1], [...u32(1), ...bytes(STAKE_PROGRAM)])], { before: false, after: 'wallet' }, { flagged: new Set([NEW]) })
        expect(json.verdict).toBe('danger')
      })

      it('does not look up the signer\'s own token account that stays open (wrapping SOL)', async () => {
        for (const noTokens of [false, true]) {
          const json = await run([pay(), tok([1], [17])], { after: 'token', noTokens }, { flagged: new Set([NEW]), goplusDown: true })
          expect(json.verdict).toBe('safe')
          expect(json.complete).toBe(true)
          expect(goplusCalls).toEqual([])
        }
      })

      it('does not take SOL paid to it for the rent of a swap', async () => {
        const paid = 95n * LAMPORTS / 10n
        const row = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint: USDC, owner, uiTokenAmount: { amount, decimals: 6 } })
        const swap = [
          { programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: SIGNER, destination: POOL, lamports: 1_000_000 } } },
          { programId: TOKEN_PROGRAM, parsed: { type: 'transferChecked', info: { source: POOL_USDC, destination: MY_USDC, mint: USDC, tokenAmount: { amount: '5000000' } } } },
        ]
        const json = await run([{ program: 9, accounts: [0, 3, 4, 5], data: [1] }, close, pay(paid)], {
          after: 'wallet', paid, program: JUPITER_V6_PROGRAM, inner: [{ index: 0, instructions: swap }],
          extraTokens: [[row(3, SIGNER, '0'), row(4, POOL, '5000000')], [row(3, SIGNER, '5000000'), row(4, POOL, '0')]],
        }, { tokens: { [USDC]: { ...goodToken, trusted_token: 1 } } })
        expect(json.verdict).toBe('danger')
        expect(codes(json)).toContain('balance_drain')
      })
    })

    describe('an address that was a token account with a close authority', () => {
      const RENT = 2_039_280
      const CLOSER = key(20)
      /** [signer, NEW, CLOSER, SYSVAR, FOREIGN, System Program, Token Program, `program`]. NEW and CLOSER sign too. */
      const sys = (accounts: number[], data: number[]): Ix => ({ program: 5, accounts, data })
      const close: Ix = { program: 6, accounts: [1, 0, 2], data: [9] }
      const ways: [string, (program: string) => Ix[]][] = [
        ['createAccount', (program) => [sys([0, 1], create(program, 200n))]],
        ['a transfer, then Assign', (program) => [sys([0, 1], [...u32(2), ...u64(AMOUNT)]), sys([1], [...u32(8), ...u64(200n)]), sys([1], [...u32(1), ...bytes(program)])]],
      ]
      const rows = [['stake', STAKE_PROGRAM], ['vote', VOTE_PROGRAM], ['program buffer', UPGRADEABLE_LOADER], ['unknown program', OTHER_PROGRAM]]
        .flatMap(([name, program]) => ways.map(([way, fundIt]) => [name, way, program, fundIt] as [string, string, string, (program: string) => Ix[]]))

      /** CLOSER closes NEW, a token account of `holder`, and the signer puts 40% of the wallet into it as an account of `program`. */
      const run = async (program: string, ixs: Ix[], holder: string, noTokens: boolean, world: Partial<World> = {}) => {
        clearGoPlusRateLimitForTests()
        const start = Number(10n * LAMPORTS)
        const left = start - Number(AMOUNT) + RENT - 15_000
        const tx = buildTx({ keys: [SIGNER, NEW, CLOSER, SYSVAR, FOREIGN, SYSTEM_PROGRAM, TOKEN_PROGRAM, program], signers: 3, readonlyUnsigned: 5, ixs: [close, ...ixs] })
        install({
          pre: [wallet(start), tokenAccount(holder, '0', { closeAuthority: CLOSER }), wallet(1)],
          sim: {
            pre: [start, RENT, 1, 1, 1, 1, 1, 1], post: [left, Number(AMOUNT), 1, 1, 1, 1, 1, 1],
            accounts: [wallet(left), { lamports: Number(AMOUNT), owner: program, data: ['', 'base64'] }, wallet(1)],
            preTokens: [{ accountIndex: 1, mint: MINT, owner: holder, uiTokenAmount: { amount: '0', decimals: 6 } }], postTokens: [], noTokens,
          },
          ...world,
        })
        return (await check(body(tx))).json
      }
      const saysNobodyControlsIt = (json: CheckResponse) => json.reasons.some((item) => item.message.includes('does not say who will control it'))
      const worlds = [SIGNER, CLOSER, FOREIGN].flatMap((holder) => [false, true].map((noTokens) => [holder, noTokens] as [string, boolean]))

      it.each(rows)('is incomplete when nobody sets up the new account (%s): %s', async (_name, _way, program, fundIt) => {
        for (const [holder, noTokens] of worlds) {
          const json = await run(program, fundIt(program), holder, noTokens)
          expect(json.verdict).toBe('warn')
          expect(json.complete).toBe(false)
          expect(saysNobodyControlsIt(json)).toBe(true)
        }
      })

      it.each(rows)('is danger and still incomplete when a flagged address is behind a new account (%s): %s', async (_name, _way, program, fundIt) => {
        for (const [holder, noTokens] of worlds) {
          // The address itself, and the old close authority, which is looked up although it controls nothing any more.
          for (const flagged of [NEW, CLOSER]) {
            const json = await run(program, fundIt(program), holder, noTokens, { flagged: new Set([flagged]) })
            expect(json.verdict).toBe('danger')
            expect(json.complete).toBe(false)
            expect(json.reasons.filter((item) => item.code === 'address_malicious').map((item) => item.message).join()).toContain(flagged)
            expect(saysNobodyControlsIt(json)).toBe(true)
          }
        }
      })

      it.each(ways)('is complete when the signer sets it up as their own stake account: %s', async (_way, fundIt) => {
        const setUp: Ix = { program: 7, accounts: [1, 3], data: stakeInit(SIGNER, SIGNER) }
        for (const [holder, noTokens] of worlds) {
          const json = await run(STAKE_PROGRAM, [...fundIt(STAKE_PROGRAM), setUp], holder, noTokens)
          expect(codes(json)).not.toContain('incomplete_data')
          expect(json.complete).toBe(true)
        }
      })
    })

    describe('an existing account behind a lookup table', () => {
      const run = async (owner: string | null | 'down', world: Partial<World> = {}) => {
        const tx = buildTx({ keys: [SIGNER, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [{ ...transfer(0, 2, AMOUNT), program: 1 }], lookups: [{ table: TABLE, writable: [3], readonly: [] }] })
        install({ sim: { blank: true, pre: [Number(10n * LAMPORTS), 1, 5], post: [Number(6n * LAMPORTS) - 5000, 1, 5 + Number(AMOUNT)], loaded: { writable: [NEW], readonly: [] } }, ...world })
        const mock = globalThis.fetch
        globalThis.fetch = async (input, init) => {
          const asked = String(input).startsWith(RPC) ? (JSON.parse(String(init?.body)) as { method: string; params: [string[]] }) : null
          if (asked?.method !== 'getMultipleAccounts' || !asked.params[0].includes(NEW)) return mock(input, init)
          if (owner === 'down') return new Response('down', { status: 503 })
          return Response.json({ jsonrpc: '2.0', id: 1, result: { value: [owner === null ? null : { lamports: 5, owner, data: ['', 'base64'] }] } })
        }
        return (await check(body(tx))).json
      }

      it('looks up the program that owns it', async () => {
        const json = await run(OTHER_PROGRAM, { flagged: new Set([OTHER_PROGRAM]) })
        expect(json.verdict).toBe('danger')
        expect(json.reasons.find((item) => item.code === 'address_malicious')?.message).toContain(OTHER_PROGRAM)
      })

      it('stays safe and complete for a plain wallet, and is incomplete when it cannot be read', async () => {
        for (const owner of [SYSTEM_PROGRAM, null]) {
          const json = await run(owner)
          expect(json.verdict).toBe('safe')
          expect(json.complete).toBe(true)
        }
        const down = await run('down')
        expect(down.verdict).toBe('warn')
        expect(down.complete).toBe(false)
        expect((await run('down', { flagged: new Set([NEW]) })).verdict).toBe('danger')
      })
    })

    it('leaves accounts the signer keeps control of complete, and says nothing about their controller', async () => {
      const nonce = await fund(MEMO_V4_PROGRAM, [system([0, 1], create(SYSTEM_PROGRAM)), system([1, 2, 2], [...u32(6), ...bytes(SIGNER)])])
      expect(nonce.verdict).toBe('safe')
      expect(nonce.complete).toBe(true)
      const token = await fund(TOKEN_PROGRAM, [system([0, 1], create(TOKEN_PROGRAM, 165n)), own([1, 2], [18, ...bytes(SIGNER)])], { flagged: new Set([FOREIGN]) })
      expect(token.verdict).toBe('safe')
      expect(token.complete).toBe(true)
      const stake = await fund(STAKE_PROGRAM, [system([0, 1], create(STAKE_PROGRAM, 200n)), own([1, 2], stakeInit(SIGNER, SIGNER))], { flagged: new Set([FOREIGN]) })
      expect(codes(stake)).not.toContain('address_malicious')
      expect(stake.complete).toBe(true)
    })
  })

  describe('a small refund does not cancel a drain', () => {
    const RENT = 2_039_280
    const bal = (accountIndex: number, owner: string, amount: string, mint = MINT) => ({ accountIndex, mint, owner, uiTokenAmount: { amount, decimals: 6 } })
    /** Sends all of a token to FOREIGN's account and closes the empty account to the signer, plus `extra` lamports. */
    const THEIRS = key(13)
    const POOL_SOL = key(26)
    const POOL = key(27)
    /** With `jupiter`, the swap itself takes the tokens and pays `extra` lamports to the signer. */
    const drain = (extra: number, options: { jupiter?: boolean; sentBeside?: boolean } = {}) => {
      const program = options.jupiter ? JUPITER_V6_PROGRAM : TOKEN_PROGRAM
      const tx = buildTx({
        keys: [SIGNER, TOKEN_ACCOUNT, THEIRS, TOKEN_PROGRAM, program === TOKEN_PROGRAM ? MEMO_V4_PROGRAM : program],
        readonlyUnsigned: 2,
        ixs: [
          ...(options.jupiter ? [{ program: 4, accounts: [0, 1, 2], data: [1] }] : []),
          ...(!options.jupiter || options.sentBeside ? [{ program: 3, accounts: [1, 2, 0], data: [3, ...u64(1000n)] }] : []),
          { program: 3, accounts: [1, 0, 0], data: [9] },
        ],
      })
      install({
        pre: [wallet(Number(LAMPORTS)), tokenAccount(SIGNER), tokenAccount(FOREIGN, '0')],
        sim: {
          pre: [Number(LAMPORTS), RENT, RENT, 1, 1],
          post: [Number(LAMPORTS) + RENT + extra - 5000, 0, RENT, 1, 1],
          accounts: [wallet(1), null, tokenAccount(FOREIGN, '1000')],
          preTokens: [bal(1, SIGNER, '1000'), bal(2, FOREIGN, '0')],
          postTokens: [bal(2, FOREIGN, '1000')],
          inner: options.jupiter && !options.sentBeside ? [{ index: 0, instructions: [
            { programId: TOKEN_PROGRAM, parsed: { type: 'transfer', info: { source: TOKEN_ACCOUNT, destination: THEIRS, authority: SIGNER, amount: '1000' } } },
            { programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: POOL_SOL, destination: SIGNER, lamports: extra } } },
          ] }] : [],
        },
        tokens: { [MINT]: goodToken },
      })
      return check(body(tx))
    }

    it('blocks a full token drain that only returns the rent', async () => {
      const { json } = await drain(0)
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('balance_drain')
    })

    it('blocks one that adds 0.002 SOL on top of the rent, and says how little comes back', async () => {
      const { json } = await drain(2_000_000)
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'balance_drain')?.message).toContain('only 0.002 SOL comes back')
    })

    it.each([10_000_000, 50_000_000, 5_000_000_000])('blocks a full token drain that returns %d lamports outside a Jupiter swap', async (extra) => {
      const { json } = await drain(extra)
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('balance_drain')
    })

    it('says what comes back, and that it has no price to judge it by', async () => {
      const reason = (await drain(5_000_000_000)).json.reasons.find((item) => item.code === 'balance_drain')
      expect(reason?.message).toContain('5 SOL comes back')
      expect(reason?.message).not.toContain('only')
      expect(reason?.explanation).toContain('no price')
    })

    it('keeps a Jupiter sale at a warning that names the SOL that comes back', async () => {
      const swap = (await drain(2_000_000, { jupiter: true })).json
      expect(swap.verdict).toBe('warn')
      expect(codes(swap)).not.toContain('balance_drain')
      expect(swap.reasons.find((item) => item.code === 'large_outflow')?.explanation).toContain('0.002 SOL')
    })

    it('blocks a drain by plain transfer that only has a Jupiter call next to it', async () => {
      const { json } = await drain(50_000_000, { jupiter: true, sentBeside: true })
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('balance_drain')
    })

    describe('a Jupiter call only softens a drain when it pays the signer', () => {
      const USDC = key(28)
      const MY_WSOL = key(29)
      const POOL_IN = key(30)
      const POOL_USDC = key(31)
      const THEIR_USDC = key(32)
      const FEE_WSOL = key(33)
      const MY_USDC = key(34)
      const PAID = 50_000_000
      const HELD = Number(LAMPORTS)
      const usdc = { ...goodToken, trusted_token: 1 }
      const KEYS = [SIGNER, TOKEN_ACCOUNT, MY_WSOL, MY_USDC, POOL_IN, POOL_SOL, POOL_USDC, THEIR_USDC, FEE_WSOL, FOREIGN, SYSTEM_PROGRAM, TOKEN_PROGRAM, JUPITER_V6_PROGRAM, OTHER_PROGRAM]
      const at = (address: string) => KEYS.indexOf(address)
      const ownerOf: Record<string, string> = { [TOKEN_ACCOUNT]: SIGNER, [MY_WSOL]: SIGNER, [MY_USDC]: SIGNER, [POOL_IN]: POOL, [POOL_SOL]: POOL, [POOL_USDC]: POOL, [THEIR_USDC]: FOREIGN, [FEE_WSOL]: FOREIGN }
      const move = (mint: string, source: string, destination: string, amount: number) =>
        ({ programId: TOKEN_PROGRAM, parsed: { type: 'transferChecked', info: { source, destination, authority: ownerOf[source], mint, tokenAmount: { amount: String(amount), decimals: 6 } } } })
      const swapIx: Ix = { program: 12, accounts: [0, 1, 2, 3, 4, 5, 6, 7, 8], data: [1] }
      const sol = (lamports: number): Ix => ({ program: 10, accounts: [9, 0], data: [2, 0, 0, 0, ...u64(BigInt(lamports))] })
      const inner = (...groups: unknown[][]) => groups.map((instructions, index) => ({ index, instructions }))

      /** `tokens` is [account, mint, before, after]. FOREIGN signs too, so it can pay the signer in a plain transfer. */
      const run = async (ixs: Ix[], groups: unknown[], solBack: number, tokens: [string, string, number, number][], world: Partial<World> = {}) => {
        const tx = buildTx({ keys: [SIGNER, FOREIGN, ...KEYS.filter((k) => k !== SIGNER && k !== FOREIGN)], signers: 2, readonlyUnsigned: 4, ixs: ixs.map((ix) => ({ ...ix, program: moved(ix.program), accounts: ix.accounts.map(moved) })) })
        const row = (address: string, mint: string, amount: number) => ({ accountIndex: moved(at(address)), mint, owner: ownerOf[address], uiTokenAmount: { amount: String(amount), decimals: 6 } })
        const same = KEYS.map(() => 1)
        install({
          sim: { blank: true, pre: [HELD, ...same.slice(1)], post: [HELD + solBack - 5000, ...same.slice(1)], inner: groups, preTokens: tokens.map(([a, m, before]) => row(a, m, before)), postTokens: tokens.map(([a, m, , after]) => row(a, m, after)) },
          tokens: { [MINT]: goodToken, [USDC]: usdc },
          ...world,
        })
        return (await check(body(tx))).json
      }
      /** KEYS index to transaction index: FOREIGN moves up to be a signer. */
      const moved = (i: number) => (i === 9 ? 1 : i === 0 ? 0 : i < 9 ? i + 1 : i)
      const sold: [string, string, number, number][] = [[TOKEN_ACCOUNT, MINT, 1000, 0], [POOL_IN, MINT, 0, 1000]]
      const drained = (json: CheckResponse) => {
        expect(json.verdict).toBe('danger')
        expect(codes(json)).toContain('balance_drain')
      }

      it('blocks one whose output goes to somebody else, who sends 0.001 SOL back', async () => {
        const tokens: [string, string, number, number][] = [...sold, [POOL_USDC, USDC, 9_000_000_000, 4_000_000_000], [THEIR_USDC, USDC, 0, 5_000_000_000]]
        const swapped = [move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000), move(USDC, POOL_USDC, THEIR_USDC, 5_000_000_000)]
        for (const lamports of [999_999, 1_000_000, 50_000_000]) drained(await run([swapIx, sol(lamports)], inner(swapped), lamports, tokens))
        // The same without inner instructions to read.
        drained(await run([swapIx, sol(1_000_000)], [], 1_000_000, tokens))
        // And with 0.001 USDC back instead of SOL, which GoPlus trusts.
        drained(await run([swapIx, { program: 11, accounts: [7, 3, 9], data: [3, ...u64(1000n)] }], inner(swapped), 0, [...tokens.slice(0, 3), [THEIR_USDC, USDC, 0, 4_999_999_000], [MY_USDC, USDC, 0, 1000]]))
        expect((await run([swapIx, sol(1_000_000)], inner(swapped), 1_000_000, tokens, { flagged: new Set([FOREIGN]) })).reasons.map((item) => item.code)).toContain('address_malicious')
      })

      it('blocks one that pays the signer only a fee of the output', async () => {
        const fee = (mint: string, from: string, theirs: string, mine: string) => [move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000), move(mint, from, theirs, 97_500_000), move(mint, from, mine, 2_500_000)]
        drained(await run([swapIx], inner(fee(NATIVE_MINT, POOL_SOL, FEE_WSOL, MY_WSOL)), 0, [...sold, [POOL_SOL, NATIVE_MINT, 100_000_000, 0], [FEE_WSOL, NATIVE_MINT, 0, 97_500_000], [MY_WSOL, NATIVE_MINT, 0, 2_500_000]]))
        drained(await run([swapIx], inner(fee(USDC, POOL_USDC, THEIR_USDC, MY_USDC)), 0, [...sold, [POOL_USDC, USDC, 100_000_000, 0], [THEIR_USDC, USDC, 0, 97_500_000], [MY_USDC, USDC, 0, 2_500_000]]))
      })

      describe('one call that pays somebody else in another asset', () => {
        const take = move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000)
        const theirs = (amount: number): [string, string, number, number][] => [[POOL_USDC, USDC, 9_000_000_000, 9_000_000_000 - amount], [THEIR_USDC, USDC, 0, amount]]

        it('is a drain when the signer gets a little SOL, wSOL or trusted token', async () => {
          const pays = [take, move(USDC, POOL_USDC, THEIR_USDC, 5_000_000_000)]
          const lamports = { programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: POOL, destination: SIGNER, lamports: 1_000_000 } } }
          drained(await run([swapIx], inner([...pays, lamports]), 1_000_000, [...sold, ...theirs(5_000_000_000)]))
          drained(await run([swapIx], inner([...pays, move(NATIVE_MINT, POOL_SOL, MY_WSOL, 1_000_000)]), 0, [...sold, ...theirs(5_000_000_000), [POOL_SOL, NATIVE_MINT, PAID, PAID - 1_000_000], [MY_WSOL, NATIVE_MINT, 0, 1_000_000]]))
          const USDT = key(36)
          drained(await run([swapIx], inner([...pays.slice(0, 1), move(USDT, POOL_USDC, THEIR_USDC, 5_000_000_000), move(USDC, POOL_SOL, MY_USDC, 1000)]), 0, [...sold, [MY_USDC, USDC, 0, 1000]]))
        })

        it('is a drain when SOL goes to somebody else and the signer gets a trusted token', async () => {
          drained(await run([swapIx], inner([take, move(NATIVE_MINT, POOL_SOL, FEE_WSOL, PAID), move(USDC, POOL_USDC, MY_USDC, 1000)]), 0, [...sold, [POOL_SOL, NATIVE_MINT, PAID, 0], [FEE_WSOL, NATIVE_MINT, 0, PAID], [POOL_USDC, USDC, 1000, 0], [MY_USDC, USDC, 0, 1000]]))
        })

        it('is a drain when the other output is minted in the call', async () => {
          const mint = { programId: TOKEN_PROGRAM, parsed: { type: 'mintTo', info: { mint: USDC, account: THEIR_USDC, mintAuthority: POOL, amount: '5000000000' } } }
          drained(await run([swapIx], inner([take, mint, move(NATIVE_MINT, POOL_SOL, MY_WSOL, 1_000_000)]), 0, [...sold, [THEIR_USDC, USDC, 0, 5_000_000_000], [POOL_SOL, NATIVE_MINT, 1_000_000, 0], [MY_WSOL, NATIVE_MINT, 0, 1_000_000]]))
        })

        it('is a drain when who is paid also gives a lamport or a little of some token', async () => {
          const THEIR_USDT = key(36)
          const POOL_USDT = key(37)
          const USDT = key(38)
          ownerOf[THEIR_USDT] = FOREIGN
          ownerOf[POOL_USDT] = POOL
          const system = (source: string, destination: string, lamports: number) => ({ programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source, destination, lamports } } })
          const open = (account: string, owner: string) => ({ programId: TOKEN_PROGRAM, parsed: { type: 'initializeAccount3', info: { account, mint: USDT, owner } } })
          const pays = [take, move(USDC, POOL_USDC, THEIR_USDC, 5_000_000_000), system(POOL, SIGNER, 1_000_000)]
          for (const gift of [
            [system(FOREIGN, POOL, 1)],
            [system(FOREIGN, SIGNER, 1)],
            [open(THEIR_USDT, FOREIGN), open(POOL_USDT, POOL), move(USDT, THEIR_USDT, POOL_USDT, 1)],
            [open(THEIR_USDT, FOREIGN), open(POOL_USDT, POOL), move(USDT, THEIR_USDT, POOL_USDT, 5_000_000)],
          ]) drained(await run([swapIx], inner([...pays, ...gift]), 1_000_000, [...sold, ...theirs(5_000_000_000)]))
        })

        it('stays a warning when a small leg of the route goes through more pools', async () => {
          const [B_SOL, B_USDT, C_USDT, C_USDC] = [key(50), key(51), key(52), key(53)] as [string, string, string, string]
          const USDT = key(38)
          const [B, C] = [key(54), key(55)]
          Object.assign(ownerOf, { [B_SOL]: B, [B_USDT]: B, [C_USDT]: C, [C_USDC]: C })
          const open = (account: string, mint: string) => ({ programId: TOKEN_PROGRAM, parsed: { type: 'initializeAccount3', info: { account, mint, owner: ownerOf[account] } } })
          // 99% of the output from the first pool, 1% by way of SOL and USDT.
          const json = await run([swapIx], inner([
            open(B_SOL, NATIVE_MINT), open(B_USDT, USDT), open(C_USDT, USDT), open(C_USDC, USDC), take,
            move(USDC, POOL_USDC, MY_USDC, 4_950_000), move(NATIVE_MINT, POOL_SOL, B_SOL, PAID), move(USDT, B_USDT, C_USDT, 50_000), move(USDC, C_USDC, MY_USDC, 50_000),
          ]), 0, [...sold, [POOL_SOL, NATIVE_MINT, PAID, 0], [POOL_USDC, USDC, 4_950_000, 0], [MY_USDC, USDC, 0, 5_000_000]])
          expect(json.verdict).toBe('warn')
          expect(codes(json)).not.toContain('balance_drain')
        })

        it('stays a warning for a route through two pools, a fee on the way, and rent the signer pays', async () => {
          const POOL_B = key(37)
          const B_SOL = key(38)
          const B_USDC = key(39)
          ownerOf[B_SOL] = POOL_B
          ownerOf[B_USDC] = POOL_B
          const rent = { programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: SIGNER, destination: key(48), lamports: RENT } } }
          // The accounts of the second pool are not in the balances, so their owners come from the instructions.
          const open = (account: string, mint: string) => ({ programId: TOKEN_PROGRAM, parsed: { type: 'initializeAccount3', info: { account, mint, owner: POOL_B } } })
          const json = await run([swapIx], inner([
            open(B_SOL, NATIVE_MINT), open(B_USDC, USDC), take, rent,
            move(NATIVE_MINT, POOL_SOL, B_SOL, PAID), move(NATIVE_MINT, POOL_SOL, FEE_WSOL, PAID / 40), move(USDC, B_USDC, MY_USDC, 5_000_000),
          ]), -RENT, [...sold, [POOL_SOL, NATIVE_MINT, PAID * 2, 0], [FEE_WSOL, NATIVE_MINT, 0, PAID / 40], [MY_USDC, USDC, 0, 5_000_000]])
          expect(json.verdict).toBe('warn')
          expect(codes(json)).not.toContain('balance_drain')
        })
      })

      it('blocks one split in two, where only the small sale pays the signer', async () => {
        drained(await run([swapIx, swapIx], inner(
          [move(MINT, TOKEN_ACCOUNT, POOL_IN, 990), move(USDC, POOL_USDC, THEIR_USDC, 5_000_000_000)],
          [move(MINT, TOKEN_ACCOUNT, POOL_IN, 10), move(NATIVE_MINT, POOL_SOL, MY_WSOL, 5_000_000)],
        ), 0, [...sold, [POOL_USDC, USDC, 9_000_000_000, 4_000_000_000], [THEIR_USDC, USDC, 0, 5_000_000_000], [POOL_SOL, NATIVE_MINT, 5_000_000, 0], [MY_WSOL, NATIVE_MINT, 0, 5_000_000]]))
      })

      it('blocks one whose proceeds are passed on in the same transaction', async () => {
        const forward: Ix = { program: 10, accounts: [0, 9], data: [2, 0, 0, 0, ...u64(48_000_000n)] }
        const swapped = [move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000), { programId: SYSTEM_PROGRAM, parsed: { type: 'transfer', info: { source: POOL, destination: SIGNER, lamports: PAID } } }]
        drained(await run([swapIx, forward], inner(swapped), PAID - 48_000_000, sold))
      })

      it('blocks tokens moved by an instruction it cannot read next to a Jupiter call', async () => {
        const batch: Ix = { program: 11, accounts: [1, 4, 0], data: [255, 3, 9, 3, ...u64(1000n)] }
        const json = await run([swapIx, batch, sol(PAID)], [], PAID, sold)
        drained(json)
        expect(json.complete).toBe(false)
      })

      it('keeps an honest sale at a warning: to SOL, to wSOL that is unwrapped by the call, to USDC, with a fee, and by raw instructions', async () => {
        const take = move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000)
        const TEMP = key(35)
        const poolSol: [string, string, number, number] = [POOL_SOL, NATIVE_MINT, PAID, 0]
        const system = (type: string, info: Record<string, unknown>) => ({ programId: SYSTEM_PROGRAM, parsed: { type, info } })
        const token = (type: string, info: Record<string, unknown>) => ({ programId: TOKEN_PROGRAM, parsed: { type, info } })
        const raw = (accounts: string[], data: number[]) => ({ programId: TOKEN_PROGRAM, accounts, data: base58Encode(Uint8Array.from(data)) })
        const honest = [
          await run([swapIx], inner([take, move(NATIVE_MINT, POOL_SOL, MY_WSOL, PAID)]), 0, [...sold, poolSol, [MY_WSOL, NATIVE_MINT, 0, PAID]]),
          // A temporary wSOL account of the router, closed to the signer.
          await run([swapIx], inner([
            take,
            system('createAccount', { source: SIGNER, newAccount: TEMP, lamports: RENT, space: 165, owner: TOKEN_PROGRAM }),
            token('initializeAccount3', { account: TEMP, mint: NATIVE_MINT, owner: POOL }),
            move(NATIVE_MINT, POOL_SOL, TEMP, PAID),
            token('closeAccount', { account: TEMP, destination: SIGNER, owner: POOL }),
          ]), PAID, [...sold, poolSol]),
          await run([swapIx], inner([take, move(NATIVE_MINT, POOL_SOL, MY_WSOL, PAID), move(NATIVE_MINT, POOL_SOL, FEE_WSOL, PAID / 40)]), 0, [...sold, [POOL_SOL, NATIVE_MINT, PAID * 2, 0], [MY_WSOL, NATIVE_MINT, 0, PAID], [FEE_WSOL, NATIVE_MINT, 0, PAID / 40]]),
          await run([swapIx], inner([raw([TOKEN_ACCOUNT, POOL_IN, SIGNER], [3, ...u64(1000n)]), raw([POOL_SOL, NATIVE_MINT, MY_WSOL, POOL], [12, ...u64(BigInt(PAID)), 9])]), 0, [...sold, poolSol, [MY_WSOL, NATIVE_MINT, 0, PAID]]),
        ]
        for (const json of honest) {
          expect(json.verdict).toBe('warn')
          expect(json.complete).toBe(true)
          expect(codes(json)).not.toContain('balance_drain')
          expect(json.reasons.find((item) => item.code === 'large_outflow')?.explanation).toContain('SOL comes back')
        }
        const toUsdc = await run([swapIx], inner([take, move(USDC, POOL_USDC, MY_USDC, 5_000_000)]), 0, [...sold, [POOL_USDC, USDC, 5_000_000, 0], [MY_USDC, USDC, 0, 5_000_000]])
        expect(toUsdc.verdict).toBe('warn')
        expect(codes(toUsdc)).not.toContain('balance_drain')
      })

      it('names the pool that takes the token, not somebody who is sent SOL or gains the token some other way', async () => {
        const take = move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000)
        const tip: Ix = { program: 10, accounts: [0, 13], data: [2, 0, 0, 0, ...u64(1000n)] }
        const json = await run([tip, swapIx], [{ index: 1, instructions: [take, move(NATIVE_MINT, POOL_SOL, MY_WSOL, PAID)] }], -1000, [...sold, [POOL_SOL, NATIVE_MINT, PAID, 0], [MY_WSOL, NATIVE_MINT, 0, PAID], [THEIR_USDC, MINT, 0, 9000]])
        const to = (asset: string) => json.simulation.assetChanges.find((change) => change.asset === asset && change.from === SIGNER)?.to
        expect(to(MINT)).toBe(POOL)
        expect(to('SOL')).toBe(OTHER_PROGRAM)
      })

      it('follows a sale that takes two calls', async () => {
        const json = await run([{ ...swapIx, program: 13 }, { ...swapIx, program: 13 }], inner(
          [move(MINT, TOKEN_ACCOUNT, POOL_IN, 1000), move(NATIVE_MINT, POOL_SOL, MY_WSOL, PAID)],
          [move(NATIVE_MINT, MY_WSOL, POOL_SOL, PAID), move(USDC, POOL_USDC, MY_USDC, 5_000_000)],
        ), 0, [...sold, [MY_WSOL, NATIVE_MINT, 0, 0], [POOL_USDC, USDC, 5_000_000, 0], [MY_USDC, USDC, 0, 5_000_000]])
        expect(json.verdict).toBe('warn')
        expect(codes(json)).not.toContain('balance_drain')
      })
    })

    const wsol = (tx: string, sol: [number, number], account: [number, number], token: [string, string]) => {
      install({
        pre: [wallet(sol[0]), null],
        sim: {
          pre: [sol[0], account[0], 1], post: [sol[1], account[1], 1], accounts: [wallet(1), null],
          preTokens: account[0] ? [bal(1, SIGNER, token[0], NATIVE_MINT)] : [], postTokens: account[1] ? [bal(1, SIGNER, token[1], NATIVE_MINT)] : [],
        },
      })
      return check(body(tx))
    }

    it('does not call unwrapping SOL a drain', async () => {
      const tx = buildTx({ keys: [SIGNER, TOKEN_ACCOUNT, TOKEN_PROGRAM], readonlyUnsigned: 1, ixs: [{ program: 2, accounts: [1, 0, 0], data: [9] }] })
      const held = 5 * Number(LAMPORTS)
      const { json } = await wsol(tx, [Number(LAMPORTS), Number(LAMPORTS) + held + RENT - 5000], [held + RENT, 0], [String(held), '0'])
      expect(codes(json)).not.toContain('balance_drain')
    })

    it('blocks a SOL drain that returns a little wrapped SOL', async () => {
      const { json } = await wsol(solTransfer(99n * LAMPORTS / 10n), [Number(10n * LAMPORTS), Number(LAMPORTS / 10n) - 5000], [0, RENT + 20_000_000], ['0', '20000000'])
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('balance_drain')
    })
  })

  it('serves an identical complete request from the cache', async () => {
    install({
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] },
    })
    const e = env()
    const first = await check(body(solTransfer(1_000_000n)), e)
    const rpcCalls = calls.length
    const second = await check(body(solTransfer(1_000_000n)), e)
    expect(first.json.verdict).toBe('safe')
    expect(second.json).toEqual(first.json)
    expect(calls.length).toBe(rpcCalls)
  })

  it('does not cache an incomplete check', async () => {
    install({ rpcStatus: 503 })
    const e = env()
    await check(body(solTransfer(5n)), e)
    const before = calls.length
    await check(body(solTransfer(5n)), e)
    expect(calls.length).toBeGreaterThan(before)
  })

  it('honours the shared rate limit', async () => {
    install({})
    const response = await handle(checkRequest(body(solTransfer(5n))), env(new Kv(), { CHECK_LIMIT: { async limit() { return { success: false } } } }))
    expect(response.status).toBe(429)
  })

  it('falls back to the public RPC when RPC_URL_SOLANA is empty', async () => {
    const urls: string[] = []
    globalThis.fetch = async (input: RequestInfo | URL) => {
      urls.push(typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url)
      return new Response('down', { status: 503 })
    }
    await runSolanaCheck(env(new Kv(), { RPC_URL_SOLANA: '' }), parseSolanaTx(body(solTransfer(5n))))
    expect(urls.some((url) => url === 'https://api.mainnet-beta.solana.com')).toBe(true)
  })
})

describe('telemetry and stats', () => {
  it('counts solana checks beside EVM chains', async () => {
    const kv = new Kv()
    await recordCheck(kv, { chainId: 'solana', from: `solana:${SIGNER}` }, 'danger')
    await recordCheck(kv, { chainId: 56, from: '0x0000000000000000000000000000000000000002' }, 'safe')
    const usage = await readUsage(kv)
    expect(usage?.chains.solana).toBe(1)
    expect(usage?.chains[56]).toBe(1)
    expect(usage?.totalChecks).toBe(2)
  })

  it('loads counters written before solana existed', async () => {
    const kv = new Kv()
    kv.store.set(counterKey(0), JSON.stringify({ total: 3, verdicts: { safe: 1, warn: 1, danger: 1 }, chains: { 56: 1, 97: 1, 8453: 1 } }))
    const usage = await readUsage(kv)
    expect(usage?.chains.solana).toBe(0)
    expect(usage?.totalChecks).toBe(3)
    expect(normalizeChains({ 56: 0, 97: 0, 8453: 0 }).solana).toBe(0)
    expect(() => normalizeChains({ 56: 0, 97: 0, 8453: 0, solana: -1 })).toThrow()
  })

  it('counts a /check call and exposes it in /stats', async () => {
    install({ rpcStatus: 503 })
    const kv = new Kv()
    const work: Promise<unknown>[] = []
    await handle(checkRequest(body(solTransfer(5n))), env(kv), { waitUntil: (promise) => { work.push(promise) } })
    await Promise.all(work)
    expect((await readUsage(kv))?.chains.solana).toBe(1)
  })
})

describe('hosted MCP', () => {
  const rpc = (method: string, params: unknown, e = env()) =>
    handle(
      new Request('https://custos.test/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }),
      e,
    )

  it('lists the Solana shape in the custos_check schema', async () => {
    const response = await rpc('tools/list', {})
    const list = (await response.json()) as { result: { tools: { name: string; description: string; inputSchema: { properties: Record<string, unknown>; additionalProperties: boolean } }[] } }
    const tool = list.result.tools.find((item) => item.name === 'custos_check')
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toEqual(expect.arrayContaining(['chainId', 'chain', 'transaction', 'signer']))
    for (const combinator of ['oneOf', 'anyOf', 'allOf', 'not']) expect(tool?.inputSchema).not.toHaveProperty(combinator)
    expect(tool?.inputSchema.additionalProperties).toBe(false)
    expect(tool?.description).toContain('Solana')
  })

  it('checks a Solana transaction', async () => {
    install({
      pre: [wallet(Number(10n * LAMPORTS)), null],
      sim: { pre: [Number(10n * LAMPORTS), 0, 1], post: [Number(10n * LAMPORTS) - 1005000, 1_000_000, 1], accounts: [wallet(1), wallet(1)] },
    })
    const response = await rpc('tools/call', { name: 'custos_check', arguments: body(solTransfer(1_000_000n)) })
    const result = (await response.json()) as { result: { isError?: boolean; structuredContent: { verdict: string; complete: boolean; providers: Record<string, string> } } }
    expect(result.result.isError).toBeUndefined()
    expect(result.result.structuredContent.verdict).toBe('safe')
    expect(result.result.structuredContent.providers.scamSniffer).toBe('skipped')
  })

  it('rejects a bad Solana call with a plain message', async () => {
    const response = await rpc('tools/call', { name: 'custos_check', arguments: { ...body(solTransfer(1n)), from: SIGNER } })
    const result = (await response.json()) as { result: { isError: boolean; content: { text: string }[] } }
    expect(result.result.isError).toBe(true)
    expect(result.result.content[0]?.text).toBe('Unknown field from.')
  })

  it('refuses chain solana on EVM-only tools', async () => {
    const calls: [string, Record<string, unknown>][] = [
      ['custos_list_approvals', { owner: SIGNER, chainId: 'solana' }],
      ['custos_get_reputation', { address: SIGNER, chain: 'solana' }],
      ['custos_report', { address: SIGNER, chainId: 'solana' }],
      ['custos_log_check', { chain: 'solana' }],
    ]
    for (const [name, args] of calls) {
      const response = await rpc('tools/call', { name, arguments: args })
      const result = (await response.json()) as { result: { isError: boolean; content: { text: string }[] } }
      expect(result.result.isError).toBe(true)
      expect(result.result.content[0]?.text).toBe('Solana is only supported by custos_check. This tool works on EVM chains only.')
    }
  })
})

describe('GET /token stays EVM only', () => {
  it('does not accept a Solana mint', async () => {
    const response = await handle(new Request(`https://custos.test/token/solana/${MINT}`), env())
    expect(response.status).toBe(400)
  })
})

describe('durable nonce, closed accounts and address poisoning on Solana', () => {
  const NONCE = key(20)
  const SYSVAR = key(21)
  const OWN_ACCOUNT = key(22)
  const SOL = Number(10n * LAMPORTS)
  const bytes = (address: string) => [...(base58Decode(address) as Uint8Array)]
  const u32 = (value: number) => [value, 0, 0, 0]
  // 0 signer, 1 token account, 2 destination, 3 nonce, 4 own second account, 5 sysvar, 6 foreign, 7 mint, 8 system, 9 token program, 10 other program
  const KEYS = [SIGNER, TOKEN_ACCOUNT, DEST, NONCE, OWN_ACCOUNT, SYSVAR, FOREIGN, MINT, SYSTEM_PROGRAM]
  const system = (accounts: number[], data: number[]): Ix => ({ program: 8, accounts, data })
  const token = (accounts: number[], data: number[]): Ix => ({ program: 9, accounts, data })
  const other = (accounts: number[], data: number[]): Ix => ({ program: 10, accounts, data })
  const advance = (authority = 0): Ix => system([3, 5, authority], u32(4))

  interface Options { program?: string; world?: World; extra?: Record<string, unknown>; owner?: string; inner?: unknown[]; dest?: string; out?: bigint }
  const run = async (ixs: Ix[], { program = TOKEN_PROGRAM, world = {}, extra = {}, owner = SIGNER, inner, dest = DEST, out = 0n }: Options = {}) => {
    const keys = [...KEYS, program, OTHER_PROGRAM].map((item) => (item === DEST ? dest : item))
    const states = [wallet(SOL), tokenAccount(owner, '1000'), wallet(1), null, tokenAccount(SIGNER, '5')]
    install({
      pre: states,
      sim: { pre: [SOL, 2_039_280, 1, 1, 2_039_280, 1, 1, 1, 1, 1, 1], post: [SOL - 5000 - Number(out), 2_039_280, 1, 1, 2_039_280, 1, 1, 1, 1, 1, 1], accounts: states, inner },
      ...world,
    })
    return (await check({ ...body(buildTx({ keys, readonlyUnsigned: 6, ixs })), ...extra })).json
  }
  const copyIsClean = (json: CheckResponse) => {
    const copy = [json.summary, json.explanation, ...json.reasons.flatMap((reason) => [reason.message, reason.explanation])].join('\n')
    expect(copy).not.toMatch(/[–—]| - /)
    expect(copy).not.toMatch(/custos (?:has )?block(?:s|ed)/i)
    // An explanation that was cut off ends in an ellipsis.
    for (const reason of json.reasons) expect(reason.explanation).toMatch(/\.$/)
  }

  it('warns about a standalone AdvanceNonceAccount, whoever controls the nonce', async () => {
    for (const authority of [0, 6]) {
      const json = await run([advance(authority)])
      expect(json.verdict).toBe('warn')
      expect(json.complete).toBe(true)
      expect(codes(json)).toContain('durable_nonce')
      expect(codes(json)).not.toContain('durable_nonce_drain')
      expect(json.reasons.find((item) => item.code === 'durable_nonce')?.explanation).toContain(authority === 0 ? 'You control the nonce' : 'not you')
      copyIsClean(json)
    }
  })

  const paired: [string, Ix, string, Partial<Options>?][] = [
    ['a SOL transfer', system([0, 2], [...u32(2), ...u64(5n)]), 'a SOL transfer', { out: 5n }],
    ['CreateAccount for somebody else', system([0, 2], [...u32(0), ...u64(5n), ...u64(0n), ...bytes(SYSTEM_PROGRAM)]), 'a SOL transfer'],
    ['a token Transfer', token([1, 2, 0], [3, ...u64(5n)]), 'a token transfer'],
    ['a token TransferChecked', token([1, 7, 2, 0], [12, ...u64(5n), 6]), 'a token transfer'],
    ['Approve', token([1, 6, 0], [4, ...u64(5n)]), 'a token approval'],
    ['ApproveChecked', token([1, 7, 6, 0], [13, ...u64(5n), 6]), 'a token approval'],
    ['SetAuthority', token([1, 0], [6, 2, 1, ...bytes(FOREIGN)]), 'a change of who controls an account'],
    ['SetAuthority of a mint', token([7, 0], [6, 0, 1, ...bytes(FOREIGN)]), 'a change of who controls an account'],
    ['CloseAccount to the signer', token([1, 0, 0], [9]), 'the closing of a token account'],
    ['CloseAccount to somebody else', token([1, 2, 0], [9]), 'the closing of a token account'],
    ['AuthorizeNonceAccount', system([3, 0], [...u32(7), ...bytes(FOREIGN)]), 'a change of who controls an account'],
    ['WithdrawNonceAccount', system([3, 2, 5, 5, 0], [...u32(5), ...u64(5n)]), 'a withdrawal'],
    ['a transfer inside a program', other([0, 1], [1]), 'a token transfer', { inner: [{ index: 1, instructions: [{ programId: TOKEN_PROGRAM, parsed: { type: 'transfer', info: { source: TOKEN_ACCOUNT, destination: DEST, authority: SIGNER, amount: '5' } } }] }] }],
    ['an outflow no instruction explains', other([0, 1], [1]), 'funds leaving your wallet', { out: 1_000_000n }],
  ]
  it.each(paired)('returns danger for a durable nonce with %s', async (_name, ix, what, options = {}) => {
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      for (const authority of [0, 6]) {
        const json = await run([advance(authority), ix], { program, ...options })
        expect(json.verdict).toBe('danger')
        const reason = json.reasons.find((item) => item.code === 'durable_nonce_drain')
        expect(reason?.severity).toBe('danger')
        expect(reason?.message).toContain(what)
        expect(codes(json)).not.toContain('durable_nonce')
        copyIsClean(json)
      }
      // Without the nonce the same instruction never gets the finding.
      expect(codes(await run([ix], { program, ...options }))).not.toContain('durable_nonce_drain')
    }
  })

  it('still sees the pattern when the simulation and the account state are down', async () => {
    for (const ix of [system([0, 2], [...u32(2), ...u64(5n)]), token([1, 2, 0], [3, ...u64(5n)]), token([1, 2, 0], [9])]) {
      const json = await run([advance(), ix], { world: { rpcStatus: 503 } })
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('durable_nonce_drain')
    }
  })

  it.each([['Burn', token([1, 7, 0], [8, ...u64(1n)])], ['BurnChecked', token([1, 7, 0], [15, ...u64(1n), 6])]])('returns danger for a durable nonce with a %s, however small, also when the RPC or the simulation is down', async (_name, ix) => {
    for (const program of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM]) {
      for (const world of [{}, { simStatus: 503 }, { rpcStatus: 503 }] as World[]) {
        const json = await run([advance(), ix], { program, world })
        expect(json.verdict).toBe('danger')
        expect(json.reasons.find((item) => item.code === 'durable_nonce_drain')?.message).toContain('a token burn')
        copyIsClean(json)
      }
      expect(codes(await run([ix], { program, world: { rpcStatus: 503 } }))).not.toContain('durable_nonce_drain')
    }
    // Burning nothing gives nothing away.
    expect(codes(await run([advance(), token([1, 7, 0], [8, ...u64(0n)])], { world: { rpcStatus: 503 } }))).toContain('durable_nonce')
  })

  it('returns danger when a lookup table hides the instruction beside the nonce', async () => {
    const tx = buildTx({
      keys: [SIGNER, NONCE, SYSVAR, SYSTEM_PROGRAM, TOKEN_PROGRAM], readonlyUnsigned: 3,
      ixs: [{ program: 3, accounts: [1, 2, 0], data: u32(4) }, { program: 4, accounts: [5, 6, 0], data: [3, ...u64(5n)] }],
      lookups: [{ table: TABLE, writable: [0, 1], readonly: [] }],
    })
    install({ simStatus: 503 })
    const { json } = await check(body(tx))
    expect(json.verdict).toBe('danger')
    expect(json.reasons.find((item) => item.code === 'durable_nonce_drain')?.message).toContain('could not read')
  })

  it('stays a warning for a nonce with a memo, a price, or SOL and tokens that stay with the signer', async () => {
    const memo: Ix = { program: 9, accounts: [0], data: [104, 105] }
    expect((await run([advance(), memo], { program: MEMO_V4_PROGRAM })).verdict).toBe('warn')
    for (const ix of [system([0, 0], [...u32(2), ...u64(5n)]), system([0, 4], [...u32(2), ...u64(5n)]), token([1, 4, 0], [3, ...u64(5n)]), token([1, 0], [5]), system([0, 2], [...u32(2), ...u64(0n)])]) {
      const json = await run([advance(), ix])
      expect(json.verdict).toBe('warn')
      expect(codes(json)).toContain('durable_nonce')
    }
  })

  it('warns when a new nonce account is put under the control of somebody else', async () => {
    const create = (authority: string) => [system([0, 3], [...u32(0), ...u64(1_500_000n), ...u64(80n), ...bytes(SYSTEM_PROGRAM)]), system([3, 5, 5], [...u32(6), ...bytes(authority)])]
    const foreign = await run(create(FOREIGN), { out: 1_500_000n })
    expect(foreign.verdict).toBe('warn')
    expect(foreign.reasons.find((item) => item.code === 'nonce_authority_other')?.message).toContain(FOREIGN)
    copyIsClean(foreign)
    expect(codes(await run(create(SIGNER), { out: 1_500_000n }))).not.toContain('nonce_authority_other')
    // Handing over an existing one stays danger.
    const handed = await run([system([3, 0], [...u32(7), ...bytes(FOREIGN)])])
    expect(handed.verdict).toBe('danger')
    expect(codes(handed)).toContain('authority_transfer')
  })

  describe.each([['SPL Token', TOKEN_PROGRAM], ['Token-2022', TOKEN_2022_PROGRAM]])('CloseAccount in %s', (_name, program) => {
    it('is danger when the rent goes to a third party', async () => {
      const json = await run([token([1, 2, 0], [9])], { program })
      expect(json.verdict).toBe('danger')
      expect(codes(json)).toContain('close_account_to_other')
      expect(codes(json)).not.toContain('close_account_drain')
      expect(json.reasons.find((item) => item.code === 'close_account_to_other')?.message).toContain(DEST)
      copyIsClean(json)
    })

    it('says so when the account is also emptied or handed over', async () => {
      for (const [ix, text] of [
        [token([1, 2, 0], [3, ...u64(1000n)]), 'moves the tokens out of'],
        [token([1, 7, 2, 0], [12, ...u64(1000n), 6]), 'moves the tokens out of'],
        [token([1, 7, 0], [8, ...u64(1000n)]), 'moves the tokens out of'],
        [token([1, 0], [6, 3, 1, ...bytes(FOREIGN)]), 'changes who controls'],
      ] as [Ix, string][]) {
        const json = await run([ix, token([1, 2, 0], [9])], { program })
        expect(json.verdict).toBe('danger')
        expect(codes(json)).toEqual(expect.arrayContaining(['close_account_to_other', 'close_account_drain']))
        expect(json.reasons.find((item) => item.code === 'close_account_drain')?.message).toContain(text)
        copyIsClean(json)
      }
      // Tokens that leave another account say nothing about this one.
      expect(codes(await run([token([4, 2, 0], [3, ...u64(5n)]), token([1, 2, 0], [9])], { program }))).not.toContain('close_account_drain')
    })

    it('leaves the owner who gets the rent back alone', async () => {
      const json = await run([token([1, 0, 0], [9])], { program })
      expect(json.verdict).toBe('safe')
      expect(json.complete).toBe(true)
      const emptied = await run([token([1, 4, 0], [3, ...u64(1000n)]), token([1, 0, 0], [9])], { program })
      expect(codes(emptied).filter((code) => code.startsWith('close_account'))).toEqual([])
    })

    it('does not flag the rent of somebody else\'s account that goes back to its owner', async () => {
      expect(codes(await run([token([1, 2, 0], [9])], { program, owner: DEST }))).not.toContain('close_account_to_other')
      // To anyone else it stays danger, and so does an owner that could not be read.
      expect(codes(await run([token([1, 2, 0], [9])], { program, owner: FOREIGN }))).toContain('close_account_to_other')
      expect(codes(await run([token([1, 2, 0], [9])], { program, owner: DEST, world: { rpcStatus: 503 } }))).toContain('close_account_to_other')
    })

    it('flags the rent when the account changes hands in the same transaction', async () => {
      // DEST's account, handed to the signer (who signs too), then closed to DEST.
      const close = token([1, 2, 0], [9])
      for (const kind of [2, 3]) {
        const json = await run([token([1, 2], [6, kind, 1, ...bytes(SIGNER)]), close], { program, owner: DEST })
        expect(json.verdict).toBe('danger')
        expect(codes(json)).toContain('close_account_to_other')
        copyIsClean(json)
      }
      const inner = [{ index: 0, instructions: [{ programId: program, parsed: { type: 'setAuthority', info: { account: TOKEN_ACCOUNT, authority: DEST, authorityType: 'accountOwner', newAuthority: SIGNER } } }] }]
      expect(codes(await run([other([1, 2], [1]), close], { program, owner: DEST, inner }))).toContain('close_account_to_other')
      // A change to another account says nothing about this one.
      expect(codes(await run([token([4, 0], [6, 3, 1, ...bytes(SIGNER)]), close], { program, owner: DEST }))).not.toContain('close_account_to_other')
    })

    it('sees it in an inner instruction', async () => {
      const inner = [{ index: 0, instructions: [{ programId: program, parsed: { type: 'closeAccount', info: { account: TOKEN_ACCOUNT, destination: DEST, owner: SIGNER } } }] }]
      expect(codes(await run([other([0, 1], [1])], { program, inner }))).toContain('close_account_to_other')
    })
  })

  describe('known addresses', () => {
    const REAL = key(33)
    const FAKE = (() => {
      const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'
      const swap = (char: string) => alphabet[(alphabet.indexOf(char) + 1) % 58] as string
      return REAL.slice(0, 4) + [...REAL.slice(4, -4)].map(swap).join('') + REAL.slice(-4)
    })()

    it('has a valid pair to test with', () => {
      expect(base58Decode(FAKE)).toHaveLength(32)
      expect(FAKE).not.toBe(REAL)
      expect([FAKE.slice(0, 4), FAKE.slice(-4)]).toEqual([REAL.slice(0, 4), REAL.slice(-4)])
    })

    it.each([
      ['a SOL transfer', system([0, 2], [...u32(2), ...u64(5n)]), 'recipient'],
      ['a token transfer', token([1, 2, 0], [3, ...u64(5n)]), 'recipient'],
      ['a delegate', token([1, 2, 0], [4, ...u64(5n)]), 'spender'],
      ['a new account owner', token([1, 0], [6, 2, 1, ...bytes(FAKE)]), 'recipient'],
      ['the rent of a closed account', token([1, 2, 0], [9]), 'recipient'],
    ] as [string, Ix, string][])('returns danger when %s goes to a lookalike', async (_name, ix, role) => {
      const json = await run([ix], { dest: FAKE, extra: { recentAddresses: [FOREIGN, REAL] } })
      expect(json.verdict).toBe('danger')
      expect(json.lookalikes).toEqual([{ address: FAKE, lookalikeOf: REAL, role, matchingStart: 4, matchingEnd: 4 }])
      const reason = json.reasons.find((item) => item.code === 'address_lookalike')
      for (const text of [reason?.message, reason?.explanation]) for (const address of [FAKE, REAL]) expect(text).toContain(address)
      copyIsClean(json)
      expect(await run([ix], { dest: FAKE })).not.toHaveProperty('lookalikes')
    })

    it('compares the owner of the token account that is paid, too', async () => {
      const states = [wallet(SOL), tokenAccount(SIGNER, '1000'), tokenAccount(FAKE, '0')]
      const json = await run([token([1, 2, 0], [3, ...u64(5n)])], { extra: { knownAddresses: [REAL] }, world: { pre: [...states, null, tokenAccount(SIGNER, '5')], sim: { pre: [SOL, 1, 1], post: [SOL - 5000, 1, 1], noTokens: true, accounts: [...states, null, tokenAccount(SIGNER, '5')] } } })
      expect(json.lookalikes?.[0]).toMatchObject({ address: FAKE, lookalikeOf: REAL })
    })

    describe('a token account that the transaction opens for the recipient', () => {
      const NEW = key(40)
      // 0 signer, 1 own token account, 2 new token account, 3 wallet, 4 mint, 5 system, 6 token program, 7 associated token program
      const open = (walletAt: number, data: number[] = [1]): Ix => ({ program: 7, accounts: [0, 2, walletAt, 4, 5, 6], data })
      const pay: Ix = { program: 6, accounts: [1, 4, 2, 0], data: [12, ...u64(5n), 6] }
      const send = async (ixs: Ix[], world: World, recipient = FAKE) => {
        install({ pre: [wallet(SOL), tokenAccount(SIGNER, '1000'), null], ...world })
        const tx = buildTx({ keys: [SIGNER, TOKEN_ACCOUNT, NEW, recipient, MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM], readonlyUnsigned: 5, ixs })
        return (await check({ ...body(tx), recentAddresses: [REAL] })).json
      }
      const down: [string, World][] = [
        ['the simulation is down', { simStatus: 503 }],
        ['the RPC is down', { rpcStatus: 503 }],
        ['the simulation fails', { sim: { err: { InstructionError: [1, { Custom: 1 }] } } }],
      ]

      it.each(down)('is danger for a lookalike wallet when %s', async (_name, world) => {
        for (const data of [[1], [0], []]) {
          const json = await send([open(3, data), pay], world)
          expect(json.verdict).toBe('danger')
          expect(json.lookalikes).toEqual([{ address: FAKE, lookalikeOf: REAL, role: 'recipient', matchingStart: 4, matchingEnd: 4 }])
          copyIsClean(json)
        }
        // SOL that is wrapped for the recipient goes the same way.
        const wrapped = await send([open(3), { program: 5, accounts: [0, 2], data: [...u32(2), ...u64(5n)] }], world)
        expect(wrapped.lookalikes?.[0]).toMatchObject({ address: FAKE })
      })

      it.each(down)('looks up the wallet, and leaves an honest one alone, when %s', async (_name, world) => {
        const honest = await send([open(3), pay], world, REAL)
        expect(codes(honest)).not.toContain('address_lookalike')
        expect(goplusCalls.some((url) => url.includes(REAL))).toBe(true)
        expect((await send([open(3), pay], { ...world, flagged: new Set([FOREIGN]) }, FOREIGN)).verdict).toBe('danger')
        // RecoverNested has other accounts, and an account that is not paid is nobody's payment.
        expect(await send([open(3, [2]), pay], world)).not.toHaveProperty('lookalikes')
        expect(await send([open(3)], world)).not.toHaveProperty('lookalikes')
      })
    })

    it('keeps case, and does not flag the known address itself', async () => {
      const pay = [system([0, 2], [...u32(2), ...u64(5n)])]
      const same = await run(pay, { dest: REAL, extra: { recentAddresses: [REAL] }, out: 5n })
      expect(same.verdict).toBe('safe')
      expect(codes(same)).not.toContain('address_lookalike')
      const flip = (text: string) => [...text].map((char) => (char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase())).join('')
      const known = findLookalikes({ list: [REAL], skipped: 0 }, new Map([[flip(FAKE.slice(0, 4)) + FAKE.slice(4), 'recipient']]))
      expect(known.lookalikes).toEqual([])
    })

    it('ignores entries that are not Solana addresses, and rejects a list that is not one', async () => {
      const pay = [system([0, 2], [...u32(2), ...u64(5n)])]
      const json = await run(pay, { dest: FAKE, extra: { recentAddresses: ['0x' + '1'.repeat(40), 7, null, REAL] } })
      expect(json.verdict).toBe('danger')
      expect(json.reasons.find((item) => item.code === 'known_addresses_partial')?.message).toContain('3 entries')
      const bad = await check({ ...body(solTransfer(1n)), recentAddresses: REAL })
      expect(bad.status).toBe(400)
    })

    it('has its own cache entry, and costs no extra lookups', async () => {
      const kv = new Kv()
      const states = [wallet(SOL), wallet(1)]
      const tx = buildTx({ keys: [SIGNER, FAKE, SYSTEM_PROGRAM], readonlyUnsigned: 1, ixs: [transfer(0, 1, 5n)] })
      install({ pre: states, sim: { pre: [SOL, 1, 1], post: [SOL - 5005, 6, 1], accounts: states } })
      expect((await check(body(tx), env(kv))).json.verdict).toBe('safe')
      const count = calls.length
      expect((await check({ ...body(tx), recentAddresses: [REAL] }, env(kv))).json.verdict).toBe('danger')
      expect(calls.length).toBe(count * 2)
      expect((await check(body(tx), env(kv))).json).not.toHaveProperty('lookalikes')
      expect(calls.length).toBe(count * 2)
    })
  })
})
