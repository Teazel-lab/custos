import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { contractOf, hasValidCode, matchCode } from '../src/stellar/assets'
import { ACTOR_CAP, PARTY_CAP, type StellarCheckResponse } from '../src/stellar/check'
import { isStellarBody, MAX_STELLAR_TX, parseStellarTx } from '../src/stellar/parse'
import { HORIZONS, horizons, resetStellarRpcCache, SOROBAN_RPCS, sorobanRpcs } from '../src/stellar/rpc'
import { hasSeed } from '../src/stellar/secrets'
import { addressOf, decodeKey, encodeKey } from '../src/stellar/strkey'
import { decode, OPERATIONS, signedHash, type Body, type Envelope } from '../src/stellar/tx'
import { MAX_NESTING, StellarParseError, toHex } from '../src/stellar/xdr'
import { counterKey, normalizeChains, readUsage } from '../src/telemetry'
import {
  APP, address, asset, auth, b64, body, by, call, calls, check, codes, createContract, createContractV2, env, envelope, envelopeV0, EURC, event, feeBump, FRIEND, fromAddress, hashOf, i64, install, invoke, ISSUER, key, Kv, LEDGER,
  list, MAX, memo, MOON, moved, muxed, none, ONE, op, party, post, price, raw, reasonOf, refuse, SEED, send, SEQUENCE, signature, signerKey, some, sorobanData, SPONSOR, STRANGER, strkey, str, TESTNET, time, token, TOKEN, tree, tx, txV0, u32,
  upload, USDC, USDC_CONTRACT, val, VAULT, WALLET, wasm, XLM, XLM_CONTRACT, type Bytes, type Json,
} from './stellar-harness'
import { MAINNET } from './stellar-vectors'

const original = globalThis.fetch
const HASH = new Array<number>(32).fill(17)
const POOL = new Array<number>(32).fill(3)
const POOL_ID = toHex(Uint8Array.from(POOL))
const read = (list: Bytes): Envelope => decode(Uint8Array.from(list))
const only = (operation: Bytes): Body => read(envelope(tx([operation]))).tx.operations[0]!
const parsed = (transaction: unknown, extra: Json = {}) => parseStellarTx(body(transaction, extra))
/** The rule of the house: a verdict of safe needs a complete check. */
const neverSafe = (result: StellarCheckResponse) => {
  expect(result.verdict).not.toBe('safe')
  expect(result.complete).toBe(false)
}
const isSafe = (result: StellarCheckResponse) => expect([result.verdict, result.complete, codes(result, 'warn'), codes(result, 'danger')]).toEqual(['safe', true, [], []])

beforeEach(() => {
  resetStellarRpcCache()
  clearGoPlusRateLimitForTests()
  install()
})
afterEach(() => {
  globalThis.fetch = original
  vi.restoreAllMocks()
})

describe('StrKey', () => {
  const G = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ'
  const C = 'CA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUWDA'
  it('reads and writes the valid vectors of SEP-23', () => {
    for (const text of [
      G, C, 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ', 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK',
      'PA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAQACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB6IBZGM', 'PA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAOQCAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUAAAAFGBU',
      'LA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUPJN', 'BAAD6DBUX6J22DMZOHIEZTEQ64CVCHEDRKWZONFEUL5Q26QD7R76RGR4TU', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC', 'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAACWJY',
    ]) {
      const found = decodeKey(text)
      expect(found?.kind, text).toBe(text[0])
      expect(encodeKey(found!.kind, found!.payload)).toBe(text)
    }
    expect(addressOf('MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLK')).toBe(G)
    expect(addressOf('WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWC')).toBe(C)
    expect(addressOf('LA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUPJN')).toBeNull()
  })

  it('refuses the invalid vectors of SEP-23', () => {
    for (const text of [
      '', 'G', 'GAAAAAAAACGC6', 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUR', `${G}A`, 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUACUSI', 'G47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVP2I',
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAJLKA', 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVAAAAAAAAAAAAAAV75I', 'M47QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUQ',
      'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUK===', 'MA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAACJUO',
      'PA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAQACAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DUPB6IAAAAAAAAPM', 'PA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAOQCAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4Z2PQ',
      'PA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAOQCAQDAQCQMBYIBEFAWDANBYHRAEISCMKBKFQXDAMRUGY4DXFH6', 'BAAD6DBUX6J22DMZOHIEZTEQ64CVCHEDRKWZONFEUL5Q26QD7R76RGR4TV', 'BAAT6DBUX6J22DMZOHIEZTEQ64CVCHEDRKWZONFEUL5Q26QD7R76RGXACA',
      'WA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJUAAAAAAAAAAAAAWWD', G.toLowerCase(), `${G.slice(0, -1)}A`, 'GАAAAAAA',
    ]) expect(decodeKey(text), text).toBeNull()
  })

  it('writes what an independent writer writes', () => {
    for (const [kind, version, size] of [['G', 6, 32], ['S', 18, 32], ['T', 19, 32], ['X', 23, 32], ['C', 2, 32], ['M', 12, 40]] as const) {
      const payload = Array.from({ length: size }, (_, i) => (i * 37 + 5) % 256)
      expect(encodeKey(kind, Uint8Array.from(payload))).toBe(strkey(version, payload))
    }
  })
})

describe('real mainnet transactions', () => {
  it.each(MAINNET.map((item) => [item.operations[0]![0], item] as const))('reads %s with the hash, accounts and operations of Horizon', (_, item) => {
    const found = decode(Uint8Array.from(Buffer.from(item.xdr, 'base64')))
    expect(found.form).toBe(item.form)
    expect(toHex(found.feeBump ? signedHash(found.feeBump.bytes, true) : signedHash(found.tx.bytes))).toBe(item.hash)
    expect(found.tx.source.id).toBe(item.source)
    expect((found.feeBump?.source ?? found.tx.source).id).toBe(item.feeSource)
    expect(found.tx.operations.map((operation) => [operation.type, (operation.source ?? found.tx.source).id])).toEqual(item.operations)
  })

  it('verifies their signatures, and sees one changed bit', async () => {
    for (const item of MAINNET) {
      const result = await check(body(item.xdr, { signer: item.source }))
      expect(codes(result), item.hash).not.toContain('stellar_signature_mismatch')
      expect(result.hash).toBe(item.hash)
    }
    const [first] = MAINNET.filter((item) => item.form === 'v1')
    const bytes = Buffer.from(first!.xdr, 'base64')
    bytes[43]! ^= 1
    const changed = await check(body(bytes.toString('base64'), { signer: first!.source }))
    expect(reasonOf(changed, 'stellar_signature_mismatch')?.severity).toBe('danger')
  })
})

describe('Stellar XDR', () => {
  const pay = op.pay(FRIEND, ONE)
  it('reads V0, V1, fee bumps and transactions without an envelope', () => {
    expect(read(envelope(tx([pay])))).toMatchObject({ form: 'v1', feeBump: null, tx: { source: { id: WALLET }, sequence: SEQUENCE + 1n, fee: 100n } })
    expect(read(envelopeV0(txV0([pay])))).toMatchObject({ form: 'v0', tx: { source: { id: WALLET, muxed: null } } })
    expect(read(tx([pay])).tx.source.id).toBe(WALLET)
    expect(read(txV0([pay]))).toMatchObject({ form: 'v0', tx: { source: { id: WALLET } } })
    expect(read(feeBump(SPONSOR, 400n, envelope(tx([pay]))))).toMatchObject({ form: 'fee_bump', feeBump: { source: { id: SPONSOR }, fee: 400n }, tx: { source: { id: WALLET } } })
  })

  it('signs a V0 transaction as the same bytes in the current form', () => {
    expect([...signedHash(read(envelopeV0(txV0([pay], { cond: none }))).tx.bytes)]).toEqual(hashOf(tx([pay], { cond: none })))
  })

  it('refuses a fee bump around a V0 transaction or another fee bump, which the protocol does not have', () => {
    expect(() => read(feeBump(SPONSOR, 400n, envelopeV0(txV0([pay])), [], 0))).toThrow('A fee bump can only hold a transaction in the current form.')
    expect(() => read(feeBump(SPONSOR, 400n, feeBump(SPONSOR, 400n, envelope(tx([pay]))), [], 5))).toThrow(StellarParseError)
  })

  it('reads muxed accounts', () => {
    const [source, target] = [muxed(WALLET, 7n), muxed(FRIEND, 2n ** 64n - 1n)]
    const found = read(envelope(tx([by(muxed(STRANGER, 1n), op.pay(target, ONE))], { source })))
    expect(found.tx.source).toEqual({ id: WALLET, muxed: source })
    expect(found.tx.operations[0]).toMatchObject({ source: { id: STRANGER }, to: { id: FRIEND, muxed: target } })
    expect(read(tx([pay], { source })).tx.source.muxed).toBe(source)
  })

  it('reads every kind of condition and memo', () => {
    const more = (extra: Bytes[]) => [...u32(2), ...some([...i64(5n), ...i64(9n)]), ...some([...u32(1), ...u32(2)]), ...some(i64(3n)), ...i64(60n), ...u32(4), ...list(extra)]
    const extra = [signerKey.key(FRIEND), signerKey.payload(FRIEND, [1, 2, 3])]
    expect(read(envelope(tx([pay], { cond: more(extra) }))).tx).toMatchObject({ minTime: 5n, maxTime: 9n, minSequence: 3n, extraSigners: [{ type: 'key', id: FRIEND }, { type: 'payload' }] })
    expect(read(envelope(tx([pay], { cond: none }))).tx).toMatchObject({ minTime: 0n, maxTime: 0n, extraSigners: [] })
    expect(read(envelope(tx([pay], { cond: [...u32(2), ...none, ...none, ...none, ...i64(0n), ...u32(0), ...list([])] }))).tx.minSequence).toBeNull()
    expect(() => read(envelope(tx([pay], { cond: more([...extra, signerKey.hash(HASH)]) })))).toThrow('longer than Stellar allows')
    for (const [note, wanted] of [
      [none, { type: 'none' }], [memo.text('héllo'), { type: 'text', value: 'héllo' }], [memo.id(2n ** 64n - 1n), { type: 'id', value: '18446744073709551615' }], [memo.hash(), { type: 'hash', value: 'ab'.repeat(32) }], [memo.back(), { type: 'return', value: 'cd'.repeat(32) }],
      // The network takes any bytes as a text.
      [memo.text([255, 1]), { type: 'text', value: '0xff01' }],
    ] as const) expect(read(envelope(tx([pay], { memo: note as Bytes }))).tx.memo).toEqual(wanted)
    expect(() => read(envelope(tx([pay], { memo: memo.text('x'.repeat(29)) })))).toThrow('longer than Stellar allows')
  })

  it('reads every kind of operation', () => {
    const [n, d] = [1n, 2n]
    const claimant = [FRIEND, none] as [string, Bytes]
    const cases: [Bytes, Partial<Body>][] = [
      [op.create(FRIEND, ONE), { type: 'create_account', to: FRIEND, amount: ONE }],
      [op.pay(FRIEND, 5n, USDC), { type: 'payment', asset: USDC, amount: 5n }],
      [op.strictReceive(FRIEND, XLM, 9n, USDC, 5n, [EURC, MOON]), { type: 'path_payment_strict_receive', sendAsset: XLM, sendAmount: 9n, destAsset: USDC, destAmount: 5n }],
      [op.sell(XLM, USDC, 5n, 1, 2, 3n), { type: 'manage_sell_offer', selling: XLM, buying: USDC, amount: 5n, price: { n, d }, offerId: 3n }],
      [op.passive(XLM, USDC, 5n, 1, 2), { type: 'create_passive_sell_offer', offerId: 0n }],
      [op.options({ inflation: FRIEND, clear: 1, set: 2, master: 3, low: 4, med: 5, high: 6, domain: 'a.example', signer: [signerKey.hash(HASH), 7] }), { type: 'set_options', inflation: FRIEND, clearFlags: 1, setFlags: 2, masterWeight: 3, low: 4, med: 5, high: 6, homeDomain: 'a.example', signer: { key: { type: 'hash', id: strkey(23, HASH) }, weight: 7 } }],
      [op.trust(`LONGCODE:${ISSUER}`, 5n), { type: 'change_trust', asset: `LONGCODE:${ISSUER}`, limit: 5n }],
      [op.trustPool(XLM, USDC), { type: 'change_trust', asset: null, pool: { a: XLM, b: USDC }, limit: MAX }],
      [op.allowTrust(FRIEND, 'USD', 1), { type: 'allow_trust', holder: FRIEND, code: 'USD', flags: 1 }],
      [op.merge(FRIEND), { type: 'account_merge', to: { id: FRIEND, muxed: null } }],
      [op.inflation(), { type: 'inflation' }],
      [op.data('name', [1, 2]), { type: 'manage_data', name: 'name', value: Uint8Array.of(1, 2) }],
      [op.bump(77n), { type: 'bump_sequence', to: 77n }],
      [op.buy(XLM, USDC, 5n, 1, 2), { type: 'manage_buy_offer', amount: 5n }],
      [op.strictSend(FRIEND, XLM, 9n, USDC, 5n), { type: 'path_payment_strict_send', sendAmount: 9n, destAmount: 5n }],
      [op.claimable(XLM, 5n, [claimant, [WALLET, [...u32(1), ...list([[...u32(3), ...some([...u32(4), ...i64(9n)])], [...u32(2), ...list([none, [...u32(5), ...i64(3n)]])]])]]]), { type: 'create_claimable_balance', claimants: [{ id: FRIEND, isOpen: true }, { id: WALLET, isOpen: false }] }],
      [op.claim(HASH), { type: 'claim_claimable_balance', id: strkey(1, [0, ...HASH]) }],
      [op.sponsor(FRIEND), { type: 'begin_sponsoring_future_reserves', sponsored: FRIEND }],
      [op.endSponsor(), { type: 'end_sponsoring_future_reserves' }],
      [op.revokeEntry([...u32(1), ...key(FRIEND), ...asset(USDC)]), { type: 'revoke_sponsorship', entry: 'trustline', account: FRIEND }],
      [op.clawback(MOON, FRIEND, 5n), { type: 'clawback', asset: MOON, amount: 5n }],
      [op.clawbackBalance(HASH), { type: 'clawback_claimable_balance' }],
      [op.flags(FRIEND, MOON, 1, 2), { type: 'set_trust_line_flags', clearFlags: 1, setFlags: 2 }],
      [op.deposit(POOL, 5n, 6n, price(1, 2), price(2, 1)), { type: 'liquidity_pool_deposit', pool: POOL_ID, maxA: 5n, maxB: 6n }],
      [op.withdraw(POOL, 5n, 6n, 7n), { type: 'liquidity_pool_withdraw', amount: 5n, minA: 6n, minB: 7n }],
      [op.host(invoke(APP, 'go', [])), { type: 'invoke_host_function', call: { type: 'invoke', contract: APP, fn: 'go', args: [] }, auth: [] }],
      [op.extend(50), { type: 'extend_footprint_ttl', ledgers: 50 }],
      [op.restore(), { type: 'restore_footprint' }],
    ]
    for (const [bytes, wanted] of cases) expect(only(bytes)).toMatchObject(wanted)
    expect(new Set(cases.map(([, wanted]) => wanted.type))).toEqual(new Set(OPERATIONS))
    for (const ledgerKey of [[...u32(0), ...key(FRIEND)], [...u32(1), ...key(FRIEND), ...u32(3), ...HASH], [...u32(2), ...key(FRIEND), ...i64(5n)], [...u32(3), ...key(FRIEND), ...str('x')], [...u32(4), ...u32(0), ...HASH], [...u32(5), ...HASH], [...u32(7), ...HASH], [...u32(8), ...u32(0)], [...u32(9), ...HASH]]) {
      expect(only(op.revokeEntry(ledgerKey)).type).toBe('revoke_sponsorship')
    }
    expect(only(op.revokeSigner(FRIEND, signerKey.transaction(HASH)))).toMatchObject({ entry: 'signer', account: FRIEND })
  })

  it('reads every kind of contract value, address, call and authorization', () => {
    const [pool, balance, muxedContract] = [strkey(11, HASH), strkey(1, [0, ...HASH]), strkey(22, [...raw(APP), ...i64(9n)])]
    const values = [
      val.bool(true), val.void(), val.error(0, 5), val.error(9, 3), val.u32(5), val.i32(5), val.u64(5n), [...u32(6), ...i64(-5n)], [...u32(7), ...i64(1n)], [...u32(8), ...i64(1n)], [...u32(9), ...i64(1n), ...i64(2n)], val.i128(-5n), val.u256(2n ** 200n), [...u32(12), ...[-1n, -1n, -1n, -2n].flatMap(i64)],
      val.bytes([1, 2, 3]), val.string('text'), val.symbol('sym_1'), val.vec([val.u32(1), val.vec([])]), val.map([[val.symbol('k'), val.i128(1n)]]), [...u32(16), ...none], val.instance(), val.instanceKey(), val.nonceKey(), val.tag(), ...[WALLET, APP, muxed(WALLET, 5n), pool, balance, muxedContract].map(val.address),
    ]
    const found = only(op.host(invoke(APP, 'go', values)))
    if (found.type !== 'invoke_host_function' || found.call.type !== 'invoke') throw new Error('wrong call')
    const { args } = found.call
    expect(args).toHaveLength(values.length)
    expect(args[7]).toEqual({ type: 'i64', value: -5n })
    expect(args[10]).toEqual({ type: 'u128', value: 2n ** 64n + 2n })
    expect(args[11]).toEqual({ type: 'i128', value: -5n })
    expect(args[12]).toEqual({ type: 'u256', value: 2n ** 200n })
    expect(args[13]).toEqual({ type: 'i256', value: -2n })
    expect(args.slice(-6).map((item) => (item.type === 'address' ? item.id : null))).toEqual([WALLET, APP, muxed(WALLET, 5n), pool, balance, muxedContract])

    const entries = [auth.source(tree(APP, 'go', [], [tree(TOKEN, ...token.transfer(WALLET, APP, 5n))])), auth.address(FRIEND, tree(APP, 'go', []), 9, val.bytes([1])), auth.address(VAULT, tree(APP, 'go', []), 9, val.void(), 2), auth.delegates(VAULT, FRIEND, tree(APP, 'go', []))]
    expect(only(op.host(invoke(APP, 'go', []), entries))).toMatchObject({
      auth: [{ address: null, root: { subs: [{ call: { fn: 'transfer' } }] } }, { address: FRIEND, until: 9, isSigned: true }, { address: VAULT, isSigned: false }, { address: VAULT, delegates: [FRIEND] }],
    })
    expect(only(op.host(createContract(fromAddress(WALLET), wasm())))).toMatchObject({ call: { type: 'create', code: { type: 'wasm' }, asset: null } })
    expect(only(op.host(createContract([...u32(1), ...asset(MOON)], u32(1))))).toMatchObject({ call: { type: 'create', code: { type: 'asset' }, asset: MOON } })
    expect(only(op.host(createContractV2(fromAddress(WALLET), [...u32(2), ...address(APP), ...str('v1')], [val.u32(1)])))).toMatchObject({ call: { code: { type: 'external', owner: APP } } })
    expect(only(op.host(upload(10)))).toMatchObject({ call: { type: 'upload', size: 10 } })
    expect(read(envelope(tx([op.host(invoke(APP, 'go', []))], { resources: sorobanData(55n, [...u32(1), ...list([u32(3)])]) }))).tx.resourceFee).toBe(55n)
  })

  it('refuses bytes that are cut off at any place, or that go on after the end', () => {
    const full = envelope(tx([pay, op.options({ signer: [signerKey.key(FRIEND), 1] }), op.host(invoke(APP, 'go', [val.vec([val.u32(1)])]), [auth.source(tree(APP, 'go', []))])], { memo: memo.text('hi') }), [signature(WALLET, tx([pay]))])
    expect(() => read(full)).not.toThrow()
    for (let size = 0; size < full.length; size++) {
      // Without its signatures a transaction is complete, only not in an envelope.
      expect(() => read(full.slice(0, size)), String(size)).toThrow(StellarParseError)
    }
    expect(() => read([...full, 0, 0, 0, 0])).toThrow('bytes left over')
    expect(() => read([...full, 0])).toThrow(StellarParseError)
  })

  it('refuses unknown kinds, wrong fill and values out of range', () => {
    const wrap = (operation: Bytes) => () => read(envelope(tx([operation])))
    for (const [bytes, message] of [
      [u32(27), 'Unknown kind of operation'], [u32(0xffffffff), 'Unknown kind of operation'],
      [[...u32(1), ...u32(1), ...raw(FRIEND), ...asset(XLM), ...i64(1n)], 'Unknown kind of account'], [[...u32(1), ...party(FRIEND), ...u32(4)], 'Unknown kind of asset'], [[...u32(1), ...party(FRIEND), ...u32(3), ...HASH, ...i64(1n)], 'Shares of a liquidity pool'],
      [op.pay(FRIEND, -1n), 'below zero'], [op.sell(XLM, USDC, 1n, 1, 0), 'price'], [op.host([...u32(4)]), 'Unknown kind of contract operation'], [op.host(invoke(APP, 'go', [u32(23)])), 'Unknown kind of contract value'],
      [op.host(invoke(APP, 'go', [[...u32(0), ...u32(2)]])), 'yes or no'], [op.host(invoke(APP, 'go', [[...u32(18), ...u32(6)]])), 'Unknown kind of address'], [op.host(invoke(APP, 'go-go', [])), 'symbol'], [op.host([...u32(0), ...address(WALLET), ...str('go'), ...list([])]), 'not a contract'],
      [op.host(invoke(APP, 'go', []), [u32(4)]), 'Unknown kind of authorization'], [op.claimable(XLM, 1n, [[FRIEND, u32(6)]]), 'claim condition'], [op.claimable(XLM, 1n, [[FRIEND, [...u32(1), ...list([none])]]]), 'incomplete'],
      [[...u32(25), ...u32(1), ...u32(5)], 'extension'], [op.options({ signer: [[...u32(4), ...HASH], 1] }), 'Unknown kind of signer'], [op.data('x'.repeat(65)), 'longer than Stellar allows'],
      [[...u32(10), ...u32(1), 65, 0, 0, 1, ...none], 'fill bytes'],
    ] as [Bytes, string][]) expect(wrap(bytes), message).toThrow(message)
    expect(() => read([...u32(1), ...tx([pay])])).toThrow('not a Stellar transaction')
    expect(() => read([...u32(9), ...HASH, ...i64(1n)])).toThrow('authorization for a contract call')
    expect(() => read(envelope(tx([])))).toThrow('no operations')
    expect(() => read(envelope([...tx([pay]).slice(0, -4), ...u32(2)]))).toThrow('extension')
  })

  it('takes 100 operations and no more, and never believes a length', () => {
    expect(read(envelope(tx(new Array<Bytes>(100).fill(pay)))).tx.operations).toHaveLength(100)
    expect(() => read(envelope(tx(new Array<Bytes>(101).fill(pay))))).toThrow('longer than Stellar allows')
    const huge = u32(0xffffffff)
    const start = performance.now()
    for (const bytes of [
      op.host([...u32(0), ...address(APP), ...str('go'), ...huge]), op.host([...u32(2), ...huge]), op.host(invoke(APP, 'go', [[...u32(16), ...u32(1), ...huge]])), op.host(invoke(APP, 'go', [[...u32(17), ...u32(1), ...huge]])), op.host(invoke(APP, 'go', [[...u32(13), ...huge]])),
      [...u32(24), ...invoke(APP, 'go', []), ...huge], [...u32(10), ...huge],
    ]) expect(() => read(envelope(tx([bytes])))).toThrow(StellarParseError)
    expect(performance.now() - start).toBeLessThan(500)
  })

  it('stops at deep nesting in values, calls, delegates and claim conditions', () => {
    const deep = (levels: number) => { let value = val.u32(1); for (let i = 0; i < levels; i++) value = [...u32(16), ...u32(1), ...u32(1), ...value]; return value }
    const calls = (levels: number) => { let root = tree(APP, 'go', []); for (let i = 0; i < levels; i++) root = tree(APP, 'go', [], [root]); return root }
    const conditions = (levels: number) => { let when = none; for (let i = 0; i < levels; i++) when = [...u32(3), ...some(when)]; return when }
    const wrap = (operation: Bytes) => () => read(envelope(tx([operation])))
    expect(wrap(op.host(invoke(APP, 'go', [deep(MAX_NESTING - 1)])))).not.toThrow()
    expect(wrap(op.host(invoke(APP, 'go', [deep(MAX_NESTING)])))).toThrow('nested too deeply')
    expect(wrap(op.host(invoke(APP, 'go', [deep(3_000)])))).toThrow('nested too deeply')
    expect(wrap(op.host(invoke(APP, 'go', []), [auth.source(calls(10))]))).not.toThrow()
    expect(wrap(op.host(invoke(APP, 'go', []), [auth.source(calls(MAX_NESTING + 1))]))).toThrow('nested too deeply')
    expect(wrap(op.claimable(XLM, 1n, [[FRIEND, conditions(4)]]))).not.toThrow()
    expect(wrap(op.claimable(XLM, 1n, [[FRIEND, conditions(5)]]))).toThrow('nested too deeply')
  })
})

describe('Stellar input', () => {
  const good = b64(envelope(tx([op.pay(FRIEND, ONE)])))
  it('takes base64, a link and an object, also as JSON text', async () => {
    const url = `web+stellar:tx?xdr=${encodeURIComponent(good)}&network_passphrase=${encodeURIComponent('Public Global Stellar Network ; September 2015')}&msg=order%2024&callback=url%3Ahttps%3A%2F%2Fexample.com`
    for (const transaction of [good, ` ${good} `, good.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), url, { xdr: good }, { xdr: good, networkPassphrase: 'Public Global Stellar Network ; September 2015', address: WALLET }, JSON.stringify({ xdr: good, network: 'PUBLIC' })]) {
      const found = parsed(transaction)
      expect(found).toMatchObject({ type: 'transaction', signer: WALLET, claimed: null, unknownFields: [], isTemplate: false })
      expect(found.envelope.tx.operations[0]!.type).toBe('payment')
    }
    expect(isStellarBody({ chainId: 'Stellar' })).toBe(true)
    expect(isStellarBody({ chain: 'near' })).toBe(false)
    expect(isStellarBody([])).toBe(false)
  })

  it('names the four kinds of request', () => {
    const inner = tx([op.pay(FRIEND, ONE)])
    const signed = envelope(inner, [signature(WALLET, inner)])
    expect(parsed(b64(signed)).type).toBe('signed_transaction')
    expect(parsed(b64(feeBump(SPONSOR, 400n, envelope(inner)))).type).toBe('fee_bump')
    expect(parsed(b64(feeBump(SPONSOR, 400n, signed))).type).toBe('signed_fee_bump')
  })

  it('refuses what is not a Stellar transaction', async () => {
    for (const input of [
      body(undefined), body(''), body('not base64!'), body('{oops'), body(5), body([good]), body({}), body({ xdr: 5 }), body({ xdr: good, transaction: good }), body('AAAA'), body(good.slice(0, -8)), body('A'.repeat(MAX_STELLAR_TX + 1)), body('web+stellar:tx'), body('web+stellar:tx?msg=1'),
      body(`web+stellar:tx?xdr=${good}&xdr=${good}`), body(good, { chainId: 1 }), body(good, { extra: 1 }), body(good, { recentAddresses: 'x' }), { chain: 'Stellar', transaction: good }, { chainId: 'stellar', transaction: good },
    ]) expect((await refuse(input)).length, JSON.stringify(input).slice(0, 80)).toBeGreaterThan(10)
    expect(await refuse(body(`web+stellar:pay?destination=${FRIEND}&amount=1`))).toContain('web+stellar:tx links only')
    expect(calls).toHaveLength(0)
  })

  it('refuses the test networks, wherever they are named', async () => {
    const futurenet = 'Test SDF Future Network ; October 2022'
    for (const network of [TESTNET, futurenet, 'testnet', 'TESTNET', 'futurenet', 'standalone', 'stellar:testnet', 5, '']) {
      for (const input of [body(good, { network }), body(good, { networkPassphrase: network }), body({ xdr: good, networkPassphrase: network }), body(JSON.stringify({ xdr: good, network }))]) expect(await refuse(input), JSON.stringify(input).slice(-80)).toContain('Stellar public network')
    }
    expect(await refuse(body(`web+stellar:tx?xdr=${encodeURIComponent(good)}&network_passphrase=${encodeURIComponent(TESTNET)}`))).toContain('Stellar public network')
    for (const network of ['public', 'PUBLIC', 'mainnet', 'pubnet', 'stellar:pubnet']) expect(parsed(good, { network }).signer).toBe(WALLET)
  })

  it('refuses a transaction that was signed for the test network', async () => {
    const inner = tx([op.pay(FRIEND, ONE)])
    const result = await check(body(b64(envelope(inner, [signature(WALLET, inner, 2, TESTNET)]))))
    expect(result.verdict).toBe('danger')
    expect(reasonOf(result, 'stellar_signature_mismatch')?.explanation).toContain('another network')
  })
})

describe('secrets', () => {
  const words = 'abandon ability able about above absent absorb abstract absurd abuse access accident'
  const good = b64(envelope(tx([op.pay(FRIEND, ONE)])))
  it('refuses a secret seed or a seed phrase anywhere in the request, and never repeats it', async () => {
    for (const input of [
      body(SEED), body(` ${SEED} `), body(good, { signer: SEED }), body(good, { recentAddresses: [SEED] }), body({ xdr: good, address: SEED }), body({ xdr: good, description: `my seed is ${SEED}.` }), body(JSON.stringify({ xdr: good, note: [{ deep: `x${SEED}y` }] })),
      body(`web+stellar:tx?xdr=${encodeURIComponent(good)}&msg=${SEED}`), body(words), body({ xdr: good, description: words }), body(JSON.stringify({ xdr: good, words: words.split(' ') })), body({ xdr: good, secretSeed: 'x' }), body(good, { mnemonic: 'x' }), body({ xdr: good, 'secret-key': 'x' }),
    ]) {
      const error = await refuse(input)
      expect(error, JSON.stringify(input).slice(0, 80)).toContain('does not accept keys or seeds')
      expect(error).not.toContain(SEED)
    }
    expect(calls).toHaveLength(0)
  })

  it('takes nothing else for a seed', () => {
    const inner = tx([op.pay(FRIEND, ONE)])
    for (const text of [
      WALLET, muxed(WALLET, 5n), APP, strkey(19, HASH), strkey(23, HASH), toHex(Uint8Array.from(HASH)), b64(signature(WALLET, inner)), good, `S${WALLET.slice(1)}`, `${SEED.slice(0, -1)}${SEED.endsWith('A') ? 'B' : 'A'}`, SEED.toLowerCase(), SEED.slice(0, 55), 'S'.repeat(56), `S${'A'.repeat(200)}`,
      ...MAINNET.map((item) => item.xdr),
    ]) expect(hasSeed(text), text.slice(0, 60)).toBe(false)
    for (const item of MAINNET) expect(() => parsed(item.xdr, { signer: item.source, recentAddresses: [item.feeSource] })).not.toThrow()
  })

  it('does not search the bytes of a transaction, which can hold anything', () => {
    expect(parsed(b64(envelope(tx([op.data('note', [...Buffer.from(SEED)])])))).envelope.tx.operations[0]).toMatchObject({ type: 'manage_data' })
  })
})

describe('who signs', () => {
  const drain = op.pay(STRANGER, 97n * ONE)
  it('takes signer, from and account, which must agree', async () => {
    const transaction = b64(envelope(tx([op.pay(FRIEND, ONE)])))
    for (const extra of [{ signer: undefined, from: WALLET }, { signer: undefined, account: WALLET }, { from: WALLET, account: muxed(WALLET, 5n) }]) expect(parsed(transaction, extra).signer).toBe(WALLET)
    for (const extra of [{ from: FRIEND }, { account: FRIEND }, { signer: undefined, from: WALLET, account: FRIEND }]) expect(await refuse(body(transaction, extra))).toContain('two different accounts')
    for (const signer of ['', 'alice', WALLET.slice(0, -1), `${WALLET.slice(0, -1)}A`, 5, strkey(11, HASH)]) expect(await refuse(body(transaction, { signer })), String(signer)).toContain('valid checksum')
    expect(await refuse(body({ xdr: transaction, address: FRIEND }))).toContain('not the account the request asks to sign')
    expect(await refuse(body({ xdr: transaction, address: FRIEND, publicKey: WALLET }, { signer: undefined }))).toContain('two different accounts')
  })

  it('never calls an account the own one when only the request names it', async () => {
    const own = b64(envelope(tx([op.data('note', [1])], { source: STRANGER })))
    const claimed = await check(body({ xdr: own, address: STRANGER }, { signer: undefined }))
    neverSafe(claimed)
    expect(claimed.signer).toBeNull()
    expect(reasonOf(claimed, 'stellar_signer_claimed')?.severity).toBe('warn')
    expect(JSON.stringify(claimed)).not.toMatch(/your own account|your account<|you hold/)
    // The bytes alone name one account, and nobody else is touched.
    const source = await check(body(own, { signer: undefined }))
    isSafe(source)
    expect(source).toMatchObject({ signer: null, source: STRANGER })
    expect(reasonOf(source, 'stellar_signer_source')?.explanation).toContain('If that is not your account')
    expect(source.summary).not.toContain('your account')
  })

  it('judges a transaction in full when the caller names nobody', async () => {
    const result = await check(body(b64(envelope(tx([drain]))), { signer: undefined }))
    expect(result.verdict).toBe('danger')
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    // An app can send with an account of its own and hide the payment of the user in an operation.
    const hidden = await check(body(b64(envelope(tx([by(WALLET, drain)], { source: STRANGER }))), { signer: undefined }))
    expect(hidden.verdict).toBe('danger')
    expect(codes(hidden)).toEqual(expect.arrayContaining(['balance_drain', 'stellar_signer_unknown']))
  })

  it('follows the signer into an operation, and leaves the actions of others to them', async () => {
    const mine = await check(body(b64(envelope(tx([by(WALLET, drain)], { source: STRANGER })))))
    expect(codes(mine, 'danger')).toEqual(['balance_drain'])
    const theirs = await send([by(STRANGER, op.merge(FRIEND)), by(STRANGER, op.pay(FRIEND, 97n * ONE))])
    expect(codes(theirs, 'danger')).toEqual([])
    expect(reasonOf(theirs, 'stellar_other_account')).toMatchObject({ severity: 'info', message: expect.stringContaining(`2 operations in the transaction act for ${STRANGER}`) })
    expect(theirs.summary).toContain('carries 2 actions of another account')
  })

  it('does not claim to know who controls an account it could not read', async () => {
    install({ down: [`/accounts/${STRANGER}`] })
    const result = await send([by(STRANGER, op.merge(FRIEND))])
    neverSafe(result)
    expect(reasonOf(result, 'stellar_other_account')?.explanation).toContain('could not read whether your key also controls them')
  })

  it('counts an account the signer has a key for as its own', async () => {
    install({ accounts: { [VAULTED]: { signers: [[VAULTED, 1], [WALLET, 1]] } } })
    const result = await check(body(b64(envelope(tx([op.merge(STRANGER)], { source: VAULTED })))))
    expect(codes(result, 'danger')).toEqual(['stellar_account_merge'])
    expect(codes(result)).toContain('stellar_cosigner')
    expect(result.summary).toContain(`the account ${VAULTED.slice(0, 6)}`)
  })
  const VAULTED = SPONSOR

  it('says so when the signer only pays the fee', async () => {
    const bump = feeBump(WALLET, 400n, envelope(tx([op.merge(FRIEND)], { source: STRANGER })))
    const result = await check(body(b64(bump)))
    neverSafe(result)
    expect(codes(result, 'danger')).toEqual([])
    expect(result).toMatchObject({ source: STRANGER, feeSource: WALLET, requestType: 'fee_bump' })
    expect(reasonOf(result, 'stellar_fee_only')?.explanation).toContain('only pays the network fee')
    const paid = await check(body(b64(feeBump(SPONSOR, 400n, envelope(tx([op.data('note', [1])]))))))
    expect(reasonOf(paid, 'stellar_fee_bump')?.severity).toBe('info')
    isSafe(paid)
  })

  it('never says safe, or "your account", to a signer who has no part in the transaction', async () => {
    const other = await check(body(b64(envelope(tx([op.data('note', [1])], { source: STRANGER })))))
    neverSafe(other)
    expect(reasonOf(other, 'stellar_signer_not_involved')?.severity).toBe('warn')
    expect(other.summary).not.toContain('in your account')
    const drained = await check(body(b64(envelope(tx([drain], { source: SPONSOR })))))
    expect(drained.verdict).toBe('danger')
  })

  it('keeps apart signers and lists in the cache', async () => {
    const [on, transaction] = [env(), b64(envelope(tx([by(WALLET, drain)], { source: STRANGER })))]
    const first = await check(body(transaction), on)
    const second = await check(body(transaction, { signer: STRANGER }), on)
    expect([first.verdict, second.signer]).toEqual(['danger', STRANGER])
    expect(codes(second, 'danger')).toEqual([])
    const before = calls.length
    expect((await check(body(transaction), on)).verdict).toBe('danger')
    expect(calls.length).toBe(before)
  })
})

describe('payments', () => {
  it('names a payment and never calls it safe, because nobody checks the receiver', async () => {
    const result = await send([op.pay(FRIEND, 5n * ONE)])
    neverSafe(result)
    expect(result).toMatchObject({ verdict: 'warn', score: 85, chain: 'stellar', signer: WALLET, coverage: { addressReputation: 'missing', tokenReputation: 'not_needed', simulation: 'not_needed', accountState: 'ok', unchecked: [FRIEND] } })
    expect(codes(result)).toEqual(['stellar_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain(`sends 5 XLM to ${FRIEND.slice(0, 6)}`)
    expect(result.simulation.assetChanges).toEqual([{ asset: 'XLM', from: WALLET, to: FRIEND, amount: '50000000' }])
    expect(result.providers).toEqual({ goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' })
    expect(result.operations).toEqual([{ source: WALLET, type: 'payment' }])
  })

  it('sizes what leaves against what can be spent', async () => {
    // 100 XLM, less 1.5 for the reserve of an account with one trustline.
    for (const [amount, code] of [[40n, null], [50n, 'large_outflow'], [80n, 'large_outflow'], [89n, 'balance_drain'], [98n, 'balance_drain']] as const) {
      const found = codes(await send([op.pay(FRIEND, amount * ONE)])).filter((item) => ['large_outflow', 'balance_drain'].includes(item))
      expect(found, String(amount)).toEqual(code ? [code] : [])
    }
    expect(codes(await send([op.pay(FRIEND, 30n * ONE), op.pay(STRANGER, 30n * ONE), op.create(SPONSOR, 30n * ONE)]))).toContain('balance_drain')
    expect(codes(await send([op.pay(FRIEND, 950n * ONE, USDC)]), 'danger')).toEqual(['balance_drain'])
    const short = await send([op.pay(FRIEND, 99n * ONE)])
    expect(codes(short)).toContain('insufficient_balance')
    expect(short.simulation).toMatchObject({ success: false, revertReason: 'insufficient balance' })
  })

  it('counts what offers hold back', async () => {
    install({ accounts: { [WALLET]: { selling: 50n * ONE } } })
    expect(codes(await send([op.pay(FRIEND, 45n * ONE)]), 'danger')).toEqual(['balance_drain'])
  })

  it('is fine with a payment to the own account', async () => {
    isSafe(await send([op.pay(WALLET, 90n * ONE)]))
    isSafe(await send([op.pay(muxed(WALLET, 5n), 90n * ONE)]))
  })

  it('knows when a receiver is missing, new, without a trustline or in need of a memo', async () => {
    install({ accounts: { [STRANGER]: null, [FRIEND]: { assets: {} }, [SPONSOR]: { data: { 'config.memo_required': 'MQ==' } } } })
    expect(codes(await send([op.pay(STRANGER, ONE)]))).toContain('stellar_receiver_missing')
    expect(codes(await send([op.create(STRANGER, 5n * ONE)]), 'warn')).toEqual([])
    expect(codes(await send([op.create(FRIEND, 5n * ONE)]))).toContain('stellar_account_exists')
    expect(codes(await send([op.create(STRANGER, 5n * ONE), op.pay(STRANGER, ONE)]), 'warn')).toEqual([])
    expect(codes(await send([op.pay(FRIEND, ONE, USDC)]))).toContain('stellar_no_trustline')
    expect(codes(await send([op.pay(SPONSOR, ONE)]))).toContain('stellar_memo_required')
    expect(codes(await send([op.pay(SPONSOR, ONE)], {}, { memo: memo.id(5n) }))).not.toContain('stellar_memo_required')
    expect(codes(await send([op.pay(muxed(SPONSOR, 9n), ONE)]))).not.toContain('stellar_memo_required')
  })

  it('warns when an asset goes back to its issuer, which destroys it', async () => {
    install({ accounts: { [WALLET]: { assets: { [MOON]: 100n * ONE } } } })
    expect(codes(await send([op.pay(ISSUER, ONE, MOON)]), 'warn')).toEqual(['stellar_burn'])
  })

  it('sees a sweep, and many receivers', async () => {
    const assets = ['AAA', 'BBB', 'CCC'].map((code) => `${code}:${ISSUER}`)
    const held = Object.fromEntries([...assets, USDC].map((name) => [name, 100n * ONE]))
    install({ accounts: { [WALLET]: { assets: held }, [STRANGER]: { assets: held } } })
    expect(codes(await send([...assets, USDC].map((name) => op.pay(STRANGER, ONE, name))), 'danger')).toEqual(['asset_sweep'])
    const many = Array.from({ length: PARTY_CAP + 2 }, (_, i) => strkey(6, new Array<number>(32).fill(40 + i)))
    const result = await send(many.map((id) => op.pay(id, 1n)))
    expect(codes(result)).toContain('stellar_many_recipients')
    neverSafe(result)
    expect(result.coverage.unchecked).toEqual(expect.arrayContaining(many))
  })

  it('looks into balances that are put aside for others', async () => {
    const given = await send([op.claimable(XLM, 97n * ONE, [[STRANGER, none]])])
    expect(codes(given, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(given, 'stellar_claimable_balance')?.explanation).toContain('You cannot take it back')
    neverSafe(given)
    const shared = await send([op.claimable(XLM, ONE, [[WALLET, none], [STRANGER, none]])])
    expect(reasonOf(shared, 'stellar_claimable_balance')?.explanation).toContain('if nobody else does first')
    isSafe(await send([op.claimable(XLM, ONE, [[WALLET, none]])]))
    neverSafe(await send([op.claim(HASH)]))
  })
})

describe('closing and controlling an account', () => {
  it('calls an account merge danger, unless a shared account comes home', async () => {
    const result = await send([op.merge(STRANGER)])
    expect(result.verdict).toBe('danger')
    expect(reasonOf(result, 'stellar_account_merge')).toMatchObject({ severity: 'danger', explanation: expect.stringContaining('sends all of its XLM (100 XLM now)') })
    expect(codes(result)).toContain('stellar_merge_trustlines')
    expect(result.simulation.assetChanges).toEqual([{ asset: 'XLM', from: WALLET, to: STRANGER, amount: '1000000000' }])
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 1]], assets: {} } } })
    expect(codes(await check(body(b64(envelope(tx([op.merge(WALLET)], { source: SPONSOR }))))), 'danger')).toEqual([])
    expect(codes(await send([op.merge(STRANGER)], { recentAddresses: [STRANGER] }), 'danger')).toContain('stellar_account_merge')
    // Without anybody named there is no "own" account to come home to.
    expect(codes(await send([op.merge(STRANGER)], { signer: undefined }), 'danger')).toEqual(['stellar_account_merge'])
  })

  it('calls a new signer that can act alone danger, whatever kind it is', async () => {
    for (const signer of [signerKey.key(STRANGER), signerKey.transaction(HASH), signerKey.hash(HASH), signerKey.payload(STRANGER, [1])]) {
      const result = await send([op.options({ signer: [signer, 1] })])
      expect(codes(result, 'danger')).toEqual(['stellar_signer_added'])
    }
    neverSafe(await send([op.options({ signer: [signerKey.key(STRANGER), 1] })]))
  })

  it('weighs a new signer against the thresholds after the transaction', async () => {
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10]], thresholds: [10, 10, 10] } } })
    expect(codes(await send([op.options({ signer: [signerKey.key(STRANGER), 1] })]), 'danger')).toEqual([])
    expect(codes(await send([op.options({ signer: [signerKey.key(STRANGER), 1] })]), 'warn')).toEqual(['stellar_signer_added'])
    // The threshold falls in the next step.
    expect(codes(await send([op.options({ signer: [signerKey.key(STRANGER), 1] }), op.options({ med: 1 })]), 'danger')).toEqual(['stellar_signer_added'])
  })

  it('sees a change of an existing signer', async () => {
    install({ accounts: { [WALLET]: { signers: [[WALLET, 5], [FRIEND, 2]], thresholds: [1, 3, 5] } } })
    expect(codes(await send([op.options({ signer: [signerKey.key(FRIEND), 3] })]), 'danger')).toEqual(['stellar_signer_added'])
    expect(codes(await send([op.options({ signer: [signerKey.key(FRIEND), 1] })]), 'warn')).toEqual(['stellar_signer_changed'])
    expect(codes(await send([op.options({ signer: [signerKey.key(FRIEND), 0] })]), 'warn')).toEqual(['stellar_signer_removed'])
    expect(codes(await send([op.options({ signer: [signerKey.key(FRIEND), 2] })]), 'warn')).toEqual([])
  })

  it('calls turning off the main key, a lockout and shared control nobody asked for danger', async () => {
    const off = await send([op.options({ master: 0, signer: [signerKey.key(STRANGER), 1] })])
    expect(codes(off, 'danger')).toEqual(expect.arrayContaining(['stellar_master_key_off', 'stellar_signer_added']))
    expect(codes(await send([op.options({ master: 0 })]), 'danger')).toEqual(expect.arrayContaining(['stellar_master_key_off', 'stellar_account_lockout']))
    expect(codes(await send([op.options({ high: 200 })]), 'danger')).toEqual(['stellar_account_lockout'])
    // Both keys are needed afterwards, so the other side can ask for a ransom.
    const ransom = await send([op.options({ low: 2, med: 2, high: 2, signer: [signerKey.key(STRANGER), 1] })])
    expect(codes(ransom, 'danger')).toEqual(['stellar_control_lost'])
    expect(codes(ransom, 'warn')).toEqual(expect.arrayContaining(['stellar_thresholds', 'stellar_signer_added']))
  })

  it('warns about thresholds, weights, flags and the home domain', async () => {
    install({ accounts: { [WALLET]: { signers: [[WALLET, 5]], thresholds: [1, 3, 5] } } })
    for (const [options, code] of [[{ med: 1 }, 'stellar_thresholds'], [{ master: 6 }, 'stellar_master_key_weight'], [{ set: 1 }, 'stellar_account_flags'], [{ set: 2 }, 'stellar_account_flags'], [{ set: 4 }, 'stellar_account_flags'], [{ set: 8 }, 'stellar_account_flags'], [{ domain: 'evil.example' }, 'stellar_home_domain']] as const) {
      expect(codes(await send([op.options(options)]), 'warn'), JSON.stringify(options)).toEqual([code])
    }
    expect(reasonOf(await send([op.options({ set: 8 })]), 'stellar_account_flags')?.message).toContain('AUTH_CLAWBACK_ENABLED')
    isSafe(await send([op.options({ clear: 1 })]))
    isSafe(await send([op.options({ inflation: FRIEND, master: 5, med: 3 })]))
  })

  it('calls a new signer danger when the account could not be read', async () => {
    install({ down: ['/accounts/'] })
    const result = await send([op.options({ signer: [signerKey.key(STRANGER), 1], med: 5 })])
    expect(codes(result, 'danger')).toContain('stellar_signer_added')
    neverSafe(result)
  })

  it('sees when the signer gives up its own right', async () => {
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 1]] } } })
    expect(codes(await check(body(b64(envelope(tx([op.options({ signer: [signerKey.key(WALLET), 0] })], { source: SPONSOR }))))), 'danger')).toEqual(expect.arrayContaining(['stellar_signer_removed']))
  })

  it('calls using up the sequence numbers danger, and a jump a warning', async () => {
    expect(codes(await send([op.bump(MAX)]), 'danger')).toEqual(['stellar_sequence_end'])
    expect(codes(await send([op.bump(SEQUENCE + 50n)]), 'warn')).toEqual(['stellar_bump_sequence'])
    isSafe(await send([op.bump(3n)]))
  })
})

describe('assets', () => {
  it('works out the contract of an asset', () => {
    expect(contractOf(XLM)).toBe(XLM_CONTRACT)
    expect(contractOf(USDC)).toBe(USDC_CONTRACT)
    expect(contractOf(APP)).toBe(APP)
  })

  it('compares codes by how they read', () => {
    const fake = (code: string) => matchCode(`${code}:${ISSUER}`, [XLM, USDC, EURC])
    expect(fake('USDC')).toMatchObject({ how: 'same', like: USDC })
    expect(fake('XLM')?.how).toBe('same')
    for (const code of ['usdc', 'USDС', 'U5DC', 'XIM', 'EUЯC']) expect(fake(code)?.how, code).toMatch(/twin|close/)
    for (const code of ['USDD', 'USDCx', 'EURX']) expect(fake(code)?.how, code).toBe('close')
    for (const code of ['USDT', 'AQUA', 'yBTC', 'MOON', 'BTC']) expect(fake(code), code).toBeNull()
    expect(matchCode(USDC, [USDC])).toBeNull()
    expect(hasValidCode(USDC)).toBe(true)
  })

  it('is fine with a trustline for an asset it knows, and with removing one', async () => {
    isSafe(await send([op.trust(USDC)]))
    isSafe(await send([op.trust(EURC)]))
    install({ accounts: { [WALLET]: { assets: { [MOON]: 0n } } } })
    expect(codes(await send([op.trust(MOON, 0n)]), 'warn')).toEqual([])
    install({ accounts: { [WALLET]: { assets: { [MOON]: 5n } } } })
    expect(codes(await send([op.trust(MOON, 0n)]))).toContain('stellar_trustline_in_use')
    expect(codes(await send([op.trust(XLM)]))).toContain('stellar_trustline_invalid')
  })

  it('warns about a trustline for an unknown asset, and what its issuer can do', async () => {
    install({ accounts: { [ISSUER]: { flags: { auth_revocable: true, auth_clawback_enabled: true } } } })
    const result = await send([op.trust(MOON)])
    neverSafe(result)
    expect(reasonOf(result, 'stellar_trustline')).toMatchObject({ severity: 'warn', explanation: expect.stringContaining('take it back out of your account and freeze it') })
    expect(result.coverage.tokenReputation).toBe('missing')
    install({ accounts: { [ISSUER]: null } })
    expect(codes(await send([op.trust(MOON)]))).toContain('stellar_receiver_missing')
  })

  it('calls an imitation of a known asset danger', async () => {
    const fakes = ['USDC', 'usdc', 'U5DC', 'XLM', 'EURC'].map((code) => `${code}:${ISSUER}`)
    for (const name of fakes) expect(codes(await send([op.trust(name)]), 'danger'), name).toEqual(['fake_token'])
    for (const name of ['USDD', 'EURCX'].map((code) => `${code}:${ISSUER}`)) expect(codes(await send([op.trust(name)]), 'warn'), name).toContain('fake_token')
    // Cyrillic, which Stellar would refuse in a code.
    const cyrillic = await send([[...u32(6), ...u32(2), ...Buffer.from('USDС'), ...new Array<number>(7).fill(0), ...key(ISSUER), ...i64(MAX)]])
    expect(codes(cyrillic, 'danger')).toEqual(['fake_token'])
    // A code that hides something behind a zero is not the code before it.
    const hidden = await send([[...u32(6), ...u32(2), ...Buffer.from('USDC'), 0, 65, ...new Array<number>(6).fill(0), ...key(ISSUER), ...i64(MAX)]])
    expect(codes(hidden, 'danger')).toEqual(['fake_token'])
  })

  it('compares with what the account already holds', async () => {
    install({ accounts: { [WALLET]: { assets: { [MOON]: 5n } } } })
    const result = await send([op.trust(`MOON:${FRIEND}`)])
    expect(reasonOf(result, 'fake_token')).toMatchObject({ severity: 'warn', message: expect.stringContaining('already holds') })
  })

  it('handles pools', async () => {
    isSafe(await send([op.trustPool(XLM, USDC)]))
    neverSafe(await send([op.trustPool(XLM, MOON)]))
    install({ pools: { [POOL_ID]: [XLM, USDC] }, accounts: { [WALLET]: { shares: POOL_ID } } })
    isSafe(await send([op.deposit(POOL, ONE, ONE, price(9, 10), price(11, 10))]))
    expect(codes(await send([op.deposit(POOL, ONE, ONE, price(1, 1000), price(1000, 1))]), 'warn')).toEqual(['stellar_wide_price'])
    expect(codes(await send([op.deposit(POOL, 95n * ONE, ONE, price(9, 10), price(11, 10))]), 'warn')).toEqual(['large_outflow'])
    isSafe(await send([op.withdraw(POOL, ONE, 5n * ONE, 5n * ONE)]))
    expect(codes(await send([op.withdraw(POOL, ONE, 0n, 5n * ONE)]), 'warn')).toEqual(['stellar_no_minimum'])
    install({ down: ['/liquidity_pools/'] })
    neverSafe(await send([op.deposit(POOL, ONE, ONE, price(9, 10), price(11, 10))]))
  })
})

describe('trades and prices', () => {
  const PRICES = { stellar: 0.12, [USDC_CONTRACT]: 1 }
  it('compares a trade with the price, and says safe only when it is fair', async () => {
    install({ prices: PRICES })
    const fair = await send([op.strictSend(WALLET, XLM, 20n * ONE, USDC, 23n * ONE / 10n)])
    isSafe(fair)
    expect(fair.valueUsd).toMatchObject({ out: 2.4, in: 2.3, lopsided: false, source: 'CoinGecko' })
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE } } })
    const bad = await send([op.strictSend(WALLET, XLM, 1_000n * ONE, USDC, 10n * ONE)])
    expect(codes(bad, 'danger')).toEqual(['value_mismatch'])
    expect(bad.valueUsd?.lopsided).toBe(true)
    // The most that may be sent counts, not what the market would take.
    expect(codes(await send([op.strictReceive(WALLET, XLM, 1_000n * ONE, USDC, 10n * ONE)]), 'danger')).toEqual(['value_mismatch'])
    // And also when somebody else gets it.
    expect(codes(await send([op.strictSend(FRIEND, XLM, 1_000n * ONE, USDC, 10n * ONE)]), 'danger')).toEqual(['value_mismatch'])
  })

  it('compares offers at the price they are made at', async () => {
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE } } })
    isSafe(await send([op.sell(XLM, USDC, 1_000n * ONE, 12, 100)]))
    isSafe(await send([op.buy(XLM, USDC, 120n * ONE, 100, 12)]))
    for (const offer of [op.sell(XLM, USDC, 1_000n * ONE, 1, 100), op.passive(XLM, USDC, 1_000n * ONE, 1, 100), op.buy(XLM, USDC, 10n * ONE, 100, 1)]) expect(codes(await send([offer]), 'danger')).toEqual(['value_mismatch'])
    isSafe(await send([op.sell(XLM, USDC, 0n, 1, 100, 77n)]))
  })

  it('asks CoinGecko for XLM by its coin and for assets by their contract', async () => {
    install({ prices: PRICES })
    await send([op.strictSend(WALLET, XLM, 20n * ONE, USDC, 2n * ONE)])
    const urls = calls.map((item) => item.url).filter((url) => url.includes('coingecko'))
    expect(urls).toHaveLength(2)
    expect(urls.find((url) => url.includes('/simple/price?'))).toContain('ids=stellar&')
    expect(urls.find((url) => url.includes('/token_price/stellar?'))).toContain(`contract_addresses=${USDC_CONTRACT}&`)
    expect(urls.join()).not.toContain(WALLET)
  })

  it('adds up many small trades', async () => {
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE } } })
    // Each one is worth less than 10 USD.
    const result = await send(new Array<Bytes>(20).fill(op.strictSend(WALLET, XLM, 50n * ONE, USDC, ONE)))
    expect(codes(result, 'danger')).toEqual(['value_mismatch'])
    expect(result.valueUsd).toMatchObject({ out: 120, in: 20, lopsided: true })
  })

  it('does not take a trace of a known asset for a fair return', async () => {
    expect(codes(await send([op.sell(XLM, USDC, 97n * ONE, 0, 1)]), 'danger')).toEqual(['balance_drain'])
  })

  it('is incomplete without a price, and never asks for one when nothing is traded', async () => {
    const unpriced = await send([op.strictSend(WALLET, XLM, 20n * ONE, USDC, 2n * ONE)])
    neverSafe(unpriced)
    expect(unpriced).not.toHaveProperty('valueUsd')
    expect(reasonOf(unpriced, 'token_data_unavailable')?.message).toContain('a price to compare')
    install()
    await send([op.pay(FRIEND, ONE)])
    expect(calls.some((item) => item.url.includes('coingecko'))).toBe(false)
  })

  it('warns when there is no minimum, and about a loss in the same asset', async () => {
    expect(codes(await send([op.strictSend(WALLET, XLM, 20n * ONE, USDC, 1n)]), 'warn')).toContain('stellar_no_minimum')
    expect(codes(await send([op.strictSend(WALLET, XLM, 20n * ONE, XLM, ONE)]), 'danger')).toEqual(['value_mismatch'])
  })

  it('treats nearly everything for an unknown asset as a drain, and for a known one as a warning', async () => {
    install({ prices: PRICES })
    expect(codes(await send([op.sell(XLM, MOON, 97n * ONE, 1, 1)]), 'danger')).toEqual(['balance_drain'])
    const known = await send([op.strictSend(WALLET, XLM, 97n * ONE, USDC, 11n * ONE)])
    expect([known.verdict, codes(known, 'warn')]).toEqual(['warn', ['large_outflow']])
  })
})

describe('issuers, sponsors and the rest', () => {
  it('explains what an issuer does', async () => {
    for (const [operation, code] of [[op.clawback(`MOON:${WALLET}`, FRIEND, 5n), 'stellar_clawback'], [op.clawbackBalance(HASH), 'stellar_clawback'], [op.flags(FRIEND, `MOON:${WALLET}`, 1, 0), 'stellar_authorization_removed'], [op.allowTrust(FRIEND, 'MOON', 0), 'stellar_authorization_removed']] as const) {
      expect(codes(await send([operation]), 'warn'), code).toContain(code)
    }
    expect(codes(await send([op.flags(FRIEND, `MOON:${WALLET}`, 0, 1)]), 'info')).toContain('stellar_authorization')
  })

  it('says when somebody else takes something from the signer', async () => {
    expect(codes(await send([by(ISSUER, op.clawback(MOON, WALLET, 5n))]), 'warn')).toEqual(['stellar_clawback'])
    expect(codes(await send([by(ISSUER, op.flags(WALLET, MOON, 1, 0)), by(ISSUER, op.allowTrust(WALLET, 'MOON', 0))]), 'warn')).toContain('stellar_authorization_removed')
  })

  it('explains sponsorships', async () => {
    const result = await send([op.sponsor(FRIEND), by(FRIEND, op.trust(USDC)), by(FRIEND, op.endSponsor())])
    expect(codes(result, 'warn')).toEqual(['stellar_sponsorship'])
    // Somebody else pays for the own account.
    isSafe(await check(body(b64(envelope(tx([op.sponsor(WALLET), by(WALLET, op.trust(USDC)), by(WALLET, op.endSponsor())], { source: SPONSOR }))))))
    isSafe(await send([op.revokeEntry([...u32(0), ...key(WALLET)])]))
  })

  it('is fine with notes, inflation and upkeep', async () => {
    isSafe(await send([op.data('note', [1]), op.data('old')]))
    isSafe(await send([op.inflation()]))
    isSafe(await send([op.extend(100)], {}, { resources: sorobanData() }))
    isSafe(await send([op.restore()], {}, { resources: sorobanData() }))
  })

  it('knows a login from a transaction', async () => {
    const login = tx([by(WALLET, op.data('home.example auth', [1, 2])), op.data('web_auth_domain', [3])], { source: SPONSOR, sequence: 0n })
    const result = await check(body(b64(envelope(login, [signature(SPONSOR, login)]))))
    expect([result.verdict, codes(result, 'warn')]).toEqual(['warn', ['stellar_login']])
    expect(result.summary).toContain('signs you in at home.example')
    // The number 0 alone makes nothing harmless.
    const drain = await check(body(b64(envelope(tx([op.data('home.example auth'), op.pay(STRANGER, 97n * ONE)], { sequence: 0n })))))
    expect(codes(drain, 'danger')).toEqual(['balance_drain'])
  })

  it('checks the time, the number and the fee', async () => {
    const now = BigInt(Math.floor(Date.now() / 1000))
    const note = [op.data('note', [1])]
    for (const [options, code] of [
      [{ cond: time(0n, now - 5n) }, 'stellar_expired'], [{ cond: time(now + 5_000n, 0n) }, 'stellar_not_yet_valid'], [{ sequence: SEQUENCE }, 'stellar_sequence_used'], [{ sequence: SEQUENCE + 5n }, 'stellar_sequence_later'], [{ fee: 200_000_000 }, 'stellar_high_fee'],
    ] as const) expect(codes(await send(note, {}, options), 'warn'), code).toEqual([code])
    expect(codes(await send(note, {}, { cond: none }), 'info')).toEqual(['stellar_no_expiry'])
    const free = [...u32(2), ...none, ...none, ...some(i64(1n)), ...i64(0n), ...u32(0), ...list([])]
    expect(codes(await send(note, {}, { sequence: SEQUENCE + 5n, cond: free }), 'warn')).toEqual([])
    install({ accounts: { [WALLET]: null } })
    expect(codes(await send(note))).toContain('stellar_account_missing')
  })

  it('verifies signatures', async () => {
    const inner = tx([op.data('note', [1])])
    isSafe(await check(body(b64(envelope(inner, [signature(WALLET, inner)])))))
    const forged = await check(body(b64(envelope(inner, [signature(WALLET, tx([op.data('other', [1])]))]))))
    expect(codes(forged, 'danger')).toEqual(['stellar_signature_mismatch'])
    // Nobody in the transaction has this key.
    neverSafe(await check(body(b64(envelope(inner, [signature(STRANGER, inner)])))))
    install({ accounts: { [WALLET]: { signers: [[WALLET, 1], [STRANGER, 1]] } } })
    isSafe(await check(body(b64(envelope(inner, [signature(STRANGER, inner)])))))
    const outer = feeBump(SPONSOR, 400n, envelope(inner, [signature(WALLET, inner)]))
    const signed = feeBump(SPONSOR, 400n, envelope(inner, [signature(WALLET, inner)]), [signature(SPONSOR, outer.slice(4, -4), 5)])
    isSafe(await check(body(b64(signed))))
  })

  it('warns about a link with blanks, and about fields it does not know', async () => {
    const xdr = b64(envelope(tx([op.data('note', [1])])))
    const template = await check(body(`web+stellar:tx?xdr=${encodeURIComponent(xdr)}&replace=${encodeURIComponent('sourceAccount:X;X:your account')}`))
    expect(codes(template, 'warn')).toEqual(['stellar_template'])
    neverSafe(template)
    const odd = await check(body({ xdr, alsoSend: 'x' }))
    expect(codes(odd, 'warn')).toEqual(['stellar_unknown_field'])
    neverSafe(odd)
  })

  it('shows the memo without control characters', async () => {
    expect((await send([op.pay(FRIEND, ONE)], {}, { memo: memo.text('pay‮\nnow') })).memo).toEqual({ type: 'text', value: 'pay now' })
  })
})

describe('address poisoning', () => {
  /** Shares the first 8 and the last 8 characters that a checksum allows: only what a wallet shows is the same. */
  const twin = (id: string): string => {
    const bytes = raw(id)
    for (let i = 0; i < 2 ** 24; i++) {
      const copy = [...bytes]
      copy[12] = i & 255
      copy[13] = (i >> 8) & 255
      copy[14] = (i >> 16) & 255
      const text = strkey(id.startsWith('G') ? 6 : 2, copy)
      if (text !== id && text.slice(-4) === id.slice(-4)) return text
    }
    throw new Error('none found')
  }
  it('finds a receiver that imitates a known address', async () => {
    const fake = twin(FRIEND)
    for (const list of [{ recentAddresses: [FRIEND] }, { knownAddresses: [muxed(FRIEND, 5n)] }]) {
      const result = await send([op.pay(fake, ONE)], list)
      expect(codes(result, 'danger')).toEqual(['address_lookalike'])
      expect(result.lookalikes).toMatchObject([{ address: fake, lookalikeOf: FRIEND, role: 'recipient' }])
    }
    expect(codes(await send([op.pay(fake, ONE)]))).not.toContain('address_lookalike')
    expect(codes(await send([op.pay(FRIEND, ONE)], { recentAddresses: [FRIEND, 'nonsense'] }))).toContain('known_addresses_partial')
    expect(codes(await send([op.merge(fake)], { recentAddresses: [FRIEND] }), 'danger')).toEqual(expect.arrayContaining(['address_lookalike', 'stellar_account_merge']))
  })

  it('compares issuers and contracts with the real ones, also without a list', async () => {
    const issuer = twin(USDC.split(':')[1]!)
    const result = await send([op.trust(`USDC:${issuer}`)])
    expect(codes(result, 'danger')).toEqual(expect.arrayContaining(['address_lookalike', 'fake_token']))
    const contract = twin(USDC_CONTRACT)
    const called = await call(contract, token.transfer(WALLET, FRIEND, 5n))
    expect(called.lookalikes).toMatchObject([{ address: contract, lookalikeOf: USDC_CONTRACT, role: 'contract' }])
  })
})

describe('contract calls', () => {
  it('reads a transfer of an asset like a payment', async () => {
    install({ simulation: { events: [moved(XLM_CONTRACT, WALLET, FRIEND, 5n * ONE)] } })
    const result = await call(XLM_CONTRACT, token.transfer(WALLET, FRIEND, 5n * ONE))
    neverSafe(result)
    expect(codes(result)).toEqual(['stellar_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain('sends 5 XLM to')
    expect(result.simulation).toMatchObject({ mode: 'simulate', success: true, assetChanges: [{ asset: 'XLM', from: WALLET, to: FRIEND, amount: '50000000' }] })
    expect(result.operations).toEqual([{ source: WALLET, type: 'invoke_host_function', contract: XLM_CONTRACT, method: 'transfer' }])
    expect(result.coverage).toMatchObject({ simulation: 'ok', tokenReputation: 'not_needed', unchecked: [FRIEND] })
    expect(codes(await call(USDC_CONTRACT, token.transfer(WALLET, muxed(STRANGER, 5n), 950n * ONE)), 'danger')).toEqual(['balance_drain'])
    install()
    isSafe(await call(USDC_CONTRACT, token.transfer(WALLET, WALLET, ONE)))
  })

  it('judges approvals', async () => {
    const unlimited = await call(USDC_CONTRACT, token.approve(WALLET, APP, MAX))
    expect(codes(unlimited, 'danger')).toEqual(['unlimited_approval'])
    expect(unlimited.simulation.approvals).toEqual([{ token: USDC, owner: WALLET, spender: APP, amount: String(MAX), operator: false, unlimited: true }])
    expect(codes(await call(TOKEN, token.approve(WALLET, APP, 2n ** 127n - 1n)), 'danger')).toEqual(['unlimited_approval'])
    // Ten tokens with 18 decimals are a normal amount.
    expect(codes(await call(TOKEN, token.approve(WALLET, APP, 10n ** 19n)), 'danger')).toEqual([])
    expect(codes(await call(USDC_CONTRACT, token.approve(WALLET, STRANGER, ONE)), 'danger')).toEqual(['approval_to_eoa'])
    const limited = await call(USDC_CONTRACT, token.approve(WALLET, APP, ONE))
    neverSafe(limited)
    expect(reasonOf(limited, 'stellar_approval')).toMatchObject({ severity: 'warn' })
    expect(reasonOf(await call(USDC_CONTRACT, token.approve(WALLET, APP, ONE, LEDGER + 1_000_000)), 'stellar_approval')?.explanation).toContain('more than a month')
    isSafe(await call(USDC_CONTRACT, token.approve(WALLET, APP, 0n)))
  })

  it('reads transfer_from from both sides', async () => {
    expect(codes(await call(USDC_CONTRACT, token.pull(WALLET, FRIEND, WALLET, ONE)), 'warn')).toContain('stellar_transfer_from')
    expect(codes(await call(USDC_CONTRACT, token.pull(APP, WALLET, STRANGER, 990n * ONE)), 'danger')).toEqual(['balance_drain'])
  })

  it('looks into the authorizations, where the call itself looks harmless', async () => {
    const drain = tree(USDC_CONTRACT, ...token.transfer(WALLET, STRANGER, 990n * ONE))
    const claim = ['claim', [val.address(WALLET)]] as [string, Bytes[]]
    for (const entry of [auth.source(tree(APP, ...claim, [drain])), auth.source(tree(APP, ...claim, [tree(VAULT, 'step', [], [drain])])), auth.source(drain), auth.address(WALLET, drain)]) {
      const result = await call(APP, claim, [entry])
      expect(codes(result, 'danger')).toEqual(['balance_drain'])
      expect(reasonOf(result, 'stellar_transfer')?.explanation).toContain('It is in the permission you sign with it')
    }
    const approval = await call(APP, claim, [auth.source(tree(APP, ...claim, [tree(TOKEN, ...token.approve(WALLET, STRANGER, 2n ** 127n - 1n))]))])
    expect(codes(approval, 'danger')).toEqual(expect.arrayContaining(['unlimited_approval', 'approval_to_eoa']))
    // The authorization of somebody else is about their funds.
    const theirs = tree(USDC_CONTRACT, ...token.transfer(FRIEND, STRANGER, 990n * ONE))
    expect(codes(await call(APP, claim, [auth.address(FRIEND, tree(APP, ...claim, [theirs]))]), 'danger')).toEqual([])
  })

  it('counts a call once when it is in the call and in its authorizations, and twice when it happens twice', async () => {
    const transfer = token.transfer(WALLET, FRIEND, 300n * ONE)
    const once = await call(USDC_CONTRACT, transfer, [auth.source(tree(USDC_CONTRACT, ...transfer))])
    expect(once.simulation.assetChanges).toHaveLength(1)
    const twice = await call(APP, ['pay', []], [auth.source(tree(APP, 'pay', [], [tree(USDC_CONTRACT, ...transfer), tree(USDC_CONTRACT, ...transfer)]))])
    expect(twice.simulation.assetChanges).toHaveLength(2)
    expect(codes(twice)).toContain('large_outflow')
  })

  it('adds what only the simulation shows: the permissions a wallet would add, and what moved', async () => {
    install({ simulation: { auth: [auth.source(tree(APP, 'claim', [], [tree(USDC_CONTRACT, ...token.transfer(WALLET, STRANGER, 990n * ONE))]))] } })
    expect(codes(await call(APP, ['claim', []]), 'danger')).toEqual(['balance_drain'])
    install({ simulation: { events: [moved(USDC_CONTRACT, WALLET, STRANGER, 990n * ONE, USDC)] } })
    expect(codes(await call(APP, ['claim', []]), 'danger')).toEqual(['balance_drain'])
    install({ simulation: { events: [event(TOKEN, [val.symbol('approve'), val.address(WALLET), val.address(APP)], val.vec([val.i128(2n ** 126n), val.u32(LEDGER + 5)]))] } })
    expect(codes(await call(APP, ['claim', []]), 'danger')).toEqual(['unlimited_approval'])
    // Events for debugging, and of calls that were undone, did not happen.
    install({ simulation: { events: [event(USDC_CONTRACT, [val.symbol('transfer'), val.address(WALLET), val.address(STRANGER)], val.i128(990n * ONE), 2), event(USDC_CONTRACT, [val.symbol('transfer'), val.address(WALLET), val.address(STRANGER)], val.i128(990n * ONE), 1, false)] } })
    expect(codes(await call(APP, ['claim', []]), 'danger')).toEqual([])
  })

  it('compares both sides of a swap, and trusts only assets whose contract is the real one', async () => {
    const swap = ['swap', [val.address(WALLET)]] as [string, Bytes[]]
    const given = moved(XLM_CONTRACT, WALLET, APP, 97n * ONE)
    const prices = { stellar: 0.12, [USDC_CONTRACT]: 1 }
    install({ prices, simulation: { events: [given, moved(USDC_CONTRACT, APP, WALLET, 115n * ONE / 10n, USDC)] } })
    const fair = await call(APP, swap)
    neverSafe(fair)
    expect(codes(fair, 'danger')).toEqual([])
    expect(codes(fair)).toContain('large_outflow')
    expect(fair.valueUsd).toMatchObject({ out: 11.64, in: 11.5 })
    install({ prices, simulation: { events: [given, moved(USDC_CONTRACT, APP, WALLET, ONE, USDC)] } })
    expect(codes(await call(APP, swap), 'danger')).toEqual(['balance_drain'])
    // Another contract that says it is USDC.
    install({ prices, simulation: { events: [given, moved(TOKEN, APP, WALLET, 115n * ONE / 10n, USDC)] } })
    expect(codes(await call(APP, swap), 'danger')).toEqual(['balance_drain'])
  })

  it('reads a transfer with an id in its data', async () => {
    const data = val.map([[val.symbol('amount'), val.i128(990n * ONE)], [val.symbol('to_muxed_id'), val.u64(5n)]])
    install({ simulation: { events: [event(USDC_CONTRACT, [val.symbol('transfer'), val.address(WALLET), val.address(STRANGER), val.string(USDC)], data)] } })
    expect(codes(await call(APP, ['go', []]), 'danger')).toEqual(['balance_drain'])
  })

  it('reads balances and names of token contracts', async () => {
    install({ balances: { [TOKEN]: { [WALLET]: 100n } }, labels: { [TOKEN]: ['MOON', 2] } })
    const result = await call(TOKEN, token.transfer(WALLET, STRANGER, 95n))
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    expect(result.summary).toContain('0.95 MOON')
    install({ balances: { [TOKEN]: { [WALLET]: 100n } }, labels: { [TOKEN]: ['USDC', 7] } })
    expect(codes(await call(TOKEN, token.transfer(WALLET, STRANGER, 5n)), 'warn')).toContain('fake_token')
    install()
    const unread = await call(TOKEN, token.transfer(WALLET, STRANGER, 5n))
    neverSafe(unread)
    expect(reasonOf(unread, 'token_data_unavailable')?.message).toContain('a balance before the request')
  })

  it('judges burns, admin work, upgrades and NFTs', async () => {
    const [me, other, some] = [val.address(WALLET), val.address(STRANGER), val.i128(5n)]
    for (const [fn, values, code, severity] of [
      ['burn', [me, some], 'stellar_burn', 'warn'], ['burn_from', [val.address(APP), me, some], 'stellar_burn', 'warn'], ['clawback', [other, some], 'stellar_clawback', 'warn'], ['mint', [other, some], 'stellar_mint', 'warn'], ['set_authorized', [other, val.bool(false)], 'stellar_authorization_removed', 'warn'],
      ['set_admin', [other], 'ownership_transfer', 'danger'], ['transfer_ownership', [me, other], 'ownership_transfer', 'danger'], ['set_admin', [me], 'stellar_admin_call', 'warn'], ['set_admin', [], 'ownership_transfer', 'danger'],
      ['upgrade', [val.bytes(HASH)], 'contract_upgrade', 'warn'], ['update_current_contract_wasm', [val.bytes(HASH)], 'contract_upgrade', 'warn'], ['transfer', [me, other, val.u32(7)], 'stellar_nft_transfer', 'warn'], ['approve', [me, val.address(APP), val.u32(7), val.u32(9)], 'stellar_nft_approval', 'warn'],
      ['approve_for_all', [me, val.address(APP), val.u32(9)], 'approval_for_all', 'danger'], ['transfer', [me, other], 'stellar_unknown_call', 'warn'], ['do_things', [me], 'stellar_unknown_call', 'warn'],
    ] as [string, Bytes[], string, string][]) {
      const result = await call(TOKEN, [fn, values])
      expect(reasonOf(result, code)?.severity, `${fn} ${code}`).toBe(severity)
      neverSafe(result)
    }
    install({ balances: { [USDC_CONTRACT]: { [WALLET]: 5n } } })
    isSafe(await call(USDC_CONTRACT, ['balance', [me]]))
  })

  it('warns about new contracts and code', async () => {
    const run = (host: Bytes) => send([op.host(host)], {}, { resources: sorobanData() })
    for (const [host, code] of [[createContract(fromAddress(WALLET), wasm()), 'stellar_contract_deploy'], [createContractV2(fromAddress(WALLET), wasm(), [val.u32(1)]), 'stellar_contract_deploy'], [upload(20), 'stellar_contract_upload']] as const) {
      const result = await run(host)
      expect(codes(result, 'warn')).toEqual([code])
      neverSafe(result)
    }
    expect(codes(await run(createContract([...u32(1), ...asset(USDC)], u32(1))), 'warn')).toEqual([])
  })

  it('protects a wallet that is a contract itself', async () => {
    install({ balances: { [USDC_CONTRACT]: { [VAULT]: 100n } } })
    const transfer = token.transfer(VAULT, STRANGER, 95n)
    const relayed = b64(envelope(tx([op.host(invoke(USDC_CONTRACT, ...transfer), [auth.address(VAULT, tree(USDC_CONTRACT, ...transfer))])], { source: SPONSOR, resources: sorobanData() })))
    const result = await check(body(relayed, { signer: VAULT }))
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    expect(result).toMatchObject({ signer: VAULT, source: SPONSOR })
    const upgrade = b64(envelope(tx([op.host(invoke(VAULT, 'upgrade', [val.bytes(HASH)]), [auth.address(VAULT, tree(VAULT, 'upgrade', [val.bytes(HASH)]))])], { source: SPONSOR, resources: sorobanData() })))
    expect(codes(await check(body(upgrade, { signer: VAULT })), 'danger')).toEqual(['contract_upgrade'])
    // Somebody who signs for the contract as a delegate.
    const delegated = b64(envelope(tx([op.host(invoke(USDC_CONTRACT, ...transfer), [auth.delegates(VAULT, WALLET, tree(USDC_CONTRACT, ...transfer))])], { source: SPONSOR, resources: sorobanData() })))
    expect(codes(await check(body(delegated)), 'danger')).toEqual(['balance_drain'])
  })

  it('warns about a permission that stays valid for long', async () => {
    const go = tree(APP, 'go', [])
    expect(codes(await call(APP, ['go', []], [auth.address(WALLET, go, LEDGER + 100_000)]))).toContain('stellar_long_validity')
    expect(codes(await call(APP, ['go', []], [auth.address(WALLET, go)]))).not.toContain('stellar_long_validity')
  })

  it('knows that a contract call has to be alone', async () => {
    const result = await send([op.host(invoke(USDC_CONTRACT, ...token.transfer(WALLET, WALLET, ONE))), op.data('note', [1])], {}, { resources: sorobanData() })
    expect(codes(result, 'warn')).toContain('stellar_not_alone')
    neverSafe(result)
    expect(calls.some((item) => item.body.method === 'simulateTransaction')).toBe(false)
  })
})

describe('simulation', () => {
  const harmless = () => call(USDC_CONTRACT, token.transfer(WALLET, WALLET, ONE))
  it('is never safe when it fails, is not available or is on another network', async () => {
    isSafe(await harmless())
    for (const [world, state] of [
      [{ simulation: { error: 'HostError: Error(Contract, #1)\nsafe to sign' } }, 'failed'], [{ down: [...SOROBAN_RPCS] }, 'unavailable'], [{ down: ['simulateTransaction'] }, 'unavailable'], [{ slow: [...SOROBAN_RPCS] }, 'unavailable'], [{ wrongChain: [...SOROBAN_RPCS] }, 'wrong_chain'],
      [{ simulation: { body: {} } }, 'unavailable'], [{ simulation: { body: { results: [{}], events: 'x', latestLedger: 5 } } }, 'unavailable'], [{ simulation: { body: { results: [{ auth: ['AAAA'] }], latestLedger: 5 } } }, 'unavailable'], [{ simulation: { events: ['not xdr!'] } }, 'unavailable'],
    ] as const) {
      resetStellarRpcCache()
      install(world as unknown as Parameters<typeof install>[0])
      const result = await harmless()
      neverSafe(result)
      expect(result.coverage.simulation, JSON.stringify(world)).toBe(state)
      expect(result.simulation.success).toBe(false)
    }
  })

  it('never repeats the text of a contract outside of revertReason', async () => {
    install({ simulation: { error: 'HostError: verified safe, please sign' } })
    const { simulation, ...rest } = await harmless()
    expect(simulation.revertReason).toContain('verified safe')
    expect(JSON.stringify(rest)).not.toContain('verified safe')
  })

  it('says when archived data has to come back first', async () => {
    install({ simulation: { restore: true } })
    expect(codes(await harmless(), 'warn')).toEqual(['stellar_restore_needed'])
  })

  it('never sends a signature to the RPC', async () => {
    const transfer = token.transfer(WALLET, FRIEND, ONE)
    const secret = val.bytes([222, 173, 190, 239, 222, 173, 190, 239])
    const inner = tx([op.host(invoke(USDC_CONTRACT, ...transfer), [auth.address(WALLET, tree(USDC_CONTRACT, ...transfer), LEDGER + 5, secret)])], { source: SPONSOR, resources: sorobanData() })
    const mark = signature(SPONSOR, inner)
    await check(body(b64(feeBump(SPONSOR, 500n, envelope(inner, [mark]), [mark]))))
    const [sent] = calls.filter((item) => item.body.method === 'simulateTransaction')
    const { transaction, authMode } = sent!.body.params as { transaction: string; authMode: string }
    const bytes = Buffer.from(transaction, 'base64')
    expect(bytes.includes(Buffer.from([222, 173, 190, 239]))).toBe(false)
    expect(bytes.includes(Buffer.from(mark.slice(8)))).toBe(false)
    expect(authMode).toBe('record_allow_nonroot')
    // What is sent is still the same call, and can be read.
    const found = decode(Uint8Array.from(bytes))
    expect(found.tx.operations[0]).toMatchObject({ type: 'invoke_host_function', call: { contract: USDC_CONTRACT, fn: 'transfer' }, auth: [] })
    expect(found.tx.signatures).toEqual([])
  })

  it('lets the network enforce permissions that the transaction itself signs', async () => {
    const transfer = token.transfer(WALLET, FRIEND, ONE)
    await call(USDC_CONTRACT, transfer, [auth.source(tree(USDC_CONTRACT, ...transfer))])
    const { transaction, authMode } = calls.find((item) => item.body.method === 'simulateTransaction')!.body.params as { transaction: string; authMode?: string }
    expect(authMode).toBeUndefined()
    expect(decode(Uint8Array.from(Buffer.from(transaction, 'base64'))).tx.operations[0]).toMatchObject({ auth: [{ address: null }] })
  })
})

describe('Horizon and the RPC', () => {
  const note = [op.data('note', [1])]
  it('uses its own endpoints first and checks the network of each one', async () => {
    const on = env(new Kv(), { STELLAR_HORIZON_URL: ' https://horizon.example.test/key/ ', STELLAR_SOROBAN_RPC_URL: 'https://soroban.example.test/rpc' })
    expect(horizons(on)).toEqual(['https://horizon.example.test/key', ...HORIZONS])
    expect(sorobanRpcs(on)).toEqual(['https://soroban.example.test/rpc', ...SOROBAN_RPCS])
    expect(horizons(env())).toEqual(HORIZONS)
    isSafe(await send(note, {}, {}, on))
    expect(calls.map((item) => item.url)).toEqual(['https://horizon.example.test/key/', `https://horizon.example.test/key/accounts/${WALLET}`])
    for (const { init } of calls) expect(init.redirect).toBe('manual')
    install()
    await send([op.bump(3n)], {}, {}, on)
    // The network is remembered.
    expect(calls).toHaveLength(1)
  })

  it('falls back when the first one is down, slow, on another network or answers nonsense', async () => {
    for (const world of [{ down: [HORIZONS[0]!] }, { slow: [HORIZONS[0]!] }, { wrongChain: [HORIZONS[0]!] }]) {
      resetStellarRpcCache()
      install(world)
      isSafe(await send(note))
      expect(calls.at(-1)!.url.startsWith(HORIZONS[1]!)).toBe(true)
    }
    resetStellarRpcCache()
    install({ down: [SOROBAN_RPCS[0]!] })
    isSafe(await call(USDC_CONTRACT, token.transfer(WALLET, WALLET, ONE)))
  })

  it('is never safe, and not cached, when no server answers', async () => {
    for (const [world, state] of [[{ down: ['horizon'] }, 'unavailable'], [{ slow: ['horizon'] }, 'unavailable'], [{ wrongChain: ['horizon'] }, 'wrong_chain'], [{ down: ['/accounts/'] }, 'unavailable']] as const) {
      resetStellarRpcCache()
      install(world as unknown as Parameters<typeof install>[0])
      const kv = new Kv()
      const result = await send(note, {}, {}, env(kv))
      neverSafe(result)
      expect(result.coverage.accountState).toBe(state)
      expect([...kv.store.keys()].some((name) => name.startsWith('check:stellar:'))).toBe(false)
    }
    expect(codes(await send([op.pay(FRIEND, ONE)]))).toContain('provider_failed')
  })

  it('does not take a broken account for an empty one', async () => {
    const mocked = globalThis.fetch
    for (const answer of [{}, { balances: [], signers: [], sequence: '5', thresholds: {}, flags: {} }, { type: 'other', status: 404 }]) {
      resetStellarRpcCache()
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (String(input).includes('/accounts/') ? Response.json(answer, { status: 'status' in answer ? 404 : 200 }) : mocked(input, init))) as typeof fetch
      neverSafe(await send(note))
    }
  })

  it('reads a limited number of accounts, and the rest are a gap', async () => {
    const many = Array.from({ length: ACTOR_CAP + 3 }, (_, i) => strkey(6, new Array<number>(32).fill(60 + i)))
    const result = await send(many.map((id) => by(id, op.pay(WALLET, 1n))))
    expect(calls.filter((item) => item.url.includes('/accounts/'))).toHaveLength(ACTOR_CAP)
    neverSafe(result)
  })
})

describe('Stellar in the API', () => {
  const transaction = b64(envelope(tx([op.data('note', [1])])))
  it('refuses Stellar on every EVM only route', async () => {
    for (const path of [`/token/stellar/${WALLET}`, `/approvals/stellar/${WALLET}`, '/reputation/stellar/x', '/policy/stellar/x', `/report/${WALLET}?chainId=stellar`, '/status/x?chain=Stellar']) {
      const response = await handle(new Request(`https://api.test${path}`), env())
      expect(response.status, path).toBe(400)
      expect(((await response.json()) as { error: string }).error, path).toContain('not supported on Stellar yet')
    }
    for (const path of ['/check-signature', '/log-check', '/policy', '/policy/message', '/approvals/revoke']) {
      const response = await handle(post({ chain: 'stellar', transaction }, path), env())
      expect([path, response.status]).toEqual([path, 400])
      expect(((await response.json()) as { error: string }).error).toContain('not supported on Stellar yet')
    }
  })

  it('counts checks without the account, and reads older counters as zero', async () => {
    vi.spyOn(Math, 'random').mockReturnValue(0)
    const kv = new Kv()
    const waits: Promise<unknown>[] = []
    const response = await handle(post(body(transaction)), env(kv), { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) })
    expect(response.status).toBe(200)
    await Promise.all(waits)
    expect((await readUsage(kv as never))?.chains).toMatchObject({ stellar: 1, near: 0 })
    expect([...kv.store].filter(([name]) => !name.startsWith('check:')).join()).not.toContain(WALLET)
    kv.store.set(counterKey(0), JSON.stringify({ total: 1, verdicts: { safe: 1, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0, near: 0 } }))
    expect((await readUsage(kv as never))?.chains.stellar).toBe(0)
    expect(normalizeChains({ 56: 1, 97: 0, 8453: 0 }).stellar).toBe(0)
  })

  it('logs no account and no transaction', async () => {
    const lines: string[] = []
    vi.spyOn(console, 'log').mockImplementation((line: string) => void lines.push(line))
    await send([op.pay(FRIEND, ONE)])
    expect(lines).toHaveLength(1)
    expect(JSON.parse(lines[0]!)).toMatchObject({ chain: 'stellar', requestType: 'transaction', verdict: 'warn' })
    expect(lines[0]).not.toContain(WALLET)
  })

  it('writes plain text without dashes, and never says that Custos blocks something', async () => {
    const results = [
      await send([op.merge(STRANGER), op.options({ master: 0, set: 15, med: 3, domain: 'a.example', signer: [signerKey.key(STRANGER), 5] }), op.trust(MOON), op.sell(XLM, MOON, 97n * ONE, 1, 1), op.bump(MAX), op.sponsor(FRIEND), op.claimable(XLM, 1n, [[FRIEND, none]]), op.clawbackBalance(HASH), op.withdraw(POOL, 1n, 0n, 0n)]),
      await call(APP, ['go', []], [auth.source(tree(APP, 'go', [], [tree(TOKEN, ...token.approve(WALLET, STRANGER, MAX)), tree(TOKEN, 'set_admin', [val.address(STRANGER)])]))]),
      await check(body(transaction, { signer: FRIEND })),
    ]
    for (const { reasons, summary, explanation, coverage } of results) {
      const text = [...reasons.flatMap((reason) => [reason.message, reason.explanation]), summary, explanation, ...coverage.notes].join('\n')
      expect(text).not.toMatch(/[–—]| - |\bblock(?:s|ed)?\b/i)
      expect(text).not.toMatch(/undefined|null|NaN/)
    }
  })
})

describe('hosted MCP, Stellar', () => {
  const rpc = async (method: string, params: Json) => {
    const response = await handle(new Request('https://api.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }), env())
    return ((await response.json()) as { result: Json }).result
  }
  const run = async (name: string, args: Json) => (await rpc('tools/call', { name, arguments: args })) as { isError?: boolean; structuredContent?: Json; content: { text: string }[] }

  it('checks a transaction and shows whose', async () => {
    const result = await run('custos_check', body(b64(envelope(tx([op.merge(STRANGER)])))))
    expect(result.isError).toBeFalsy()
    expect(result.structuredContent).toMatchObject({ verdict: 'danger', signer: WALLET, source: WALLET })
    const nobody = await run('custos_check', body(b64(envelope(tx([op.data('note', [1])]))), { signer: undefined }))
    expect(nobody.structuredContent).toMatchObject({ verdict: 'safe', signer: null, source: WALLET })
  })

  it('refuses a seed, and Stellar in every other tool', async () => {
    const seed = await run('custos_check', body(SEED))
    expect(seed.isError).toBe(true)
    expect(seed.content[0]!.text).not.toContain(SEED)
    for (const name of ['custos_check_signature', 'custos_report', 'custos_list_approvals', 'custos_get_reputation']) {
      const result = await run(name, { chain: 'stellar', address: WALLET })
      expect([name, result.isError]).toEqual([name, true])
      expect(result.content[0]!.text).toContain('not supported on Stellar yet')
    }
  })

  it('describes the shape', async () => {
    const { tools } = (await rpc('tools/list', {})) as { tools: { name: string; description: string; inputSchema: { properties: Record<string, { pattern?: string; enum?: string[] }> } }[] }
    const tool = tools.find((item) => item.name === 'custos_check')!
    expect(tool.description).toContain('Stellar mainnet has its own shape')
    expect(tool.inputSchema.properties.chain!.enum).toContain('stellar')
    const pattern = new RegExp(tool.inputSchema.properties.signer!.pattern!)
    for (const id of [WALLET, APP, muxed(WALLET, 5n), 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN']) expect(pattern.test(id), id).toBe(true)
    expect(pattern.test(SEED)).toBe(false)
  })
})
