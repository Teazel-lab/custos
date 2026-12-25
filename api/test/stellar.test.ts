import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { contractOf, hasValidCode, matchCode } from '../src/stellar/assets'
import { ACTOR_CAP, BALANCE_CAP, CLAIM_CAP, OFFER_CAP, PARTY_CAP, POOL_CAP, type StellarCheckResponse } from '../src/stellar/check'
import { isStellarBody, MAX_STELLAR_TX, parseStellarTx } from '../src/stellar/parse'
import { CONTROLLED_CAP, HORIZONS, horizons, resetStellarRpcCache, SOROBAN_RPCS, sorobanRpcs } from '../src/stellar/rpc'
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
    expect(read(envelope(tx([pay], { cond: more(extra) }))).tx).toMatchObject({ minTime: 5n, maxTime: 9n, minLedger: 1n, maxLedger: 2n, minSequence: 3n, minSequenceAge: 60n, minSequenceGap: 4n, extraSigners: [{ type: 'key', id: FRIEND }, { type: 'payload' }] })
    expect(read(envelope(tx([pay], { cond: none }))).tx).toMatchObject({ minTime: 0n, maxTime: 0n, minLedger: 0n, maxLedger: 0n, minSequenceAge: 0n, minSequenceGap: 0n, extraSigners: [] })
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
      [op.claimable(XLM, 5n, [claimant, [WALLET, [...u32(1), ...list([[...u32(3), ...some([...u32(4), ...i64(9n)])], [...u32(2), ...list([none, [...u32(5), ...i64(3n)]])]])]]]), { type: 'create_claimable_balance', claimants: [{ id: FRIEND, when: { type: 'always' } }, { id: WALLET, when: { type: 'and', items: [{ type: 'not', item: { type: 'before', time: 9n } }, { type: 'or', items: [{ type: 'always' }, { type: 'within', seconds: 3n }] }] } }] }],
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
    // WalletConnect names the network of a request this way.
    for (const chain of ['stellar:testnet', 'testnet', 'eip155:1', 1, '']) {
      for (const input of [{ xdr: good, chainId: chain }, { xdr: good, chain }, JSON.stringify({ xdr: good, chainId: chain })]) expect(await refuse(body(input)), JSON.stringify(input).slice(-60)).toContain('Stellar public network')
    }
    expect(await refuse(body(`web+stellar:tx?xdr=${encodeURIComponent(good)}&chainId=stellar%3Atestnet`))).toContain('chainId must be the Stellar public network')
    for (const input of [{ xdr: good, chainId: 'stellar:pubnet' }, { xdr: good, chain: 'stellar:pubnet' }]) expect(parsed(input).unknownFields).toEqual([])
    // SEP-7 uses the same word for another link.
    expect(parsed(`web+stellar:tx?xdr=${encodeURIComponent(good)}&chain=${encodeURIComponent('web+stellar:tx?xdr=AAAA')}`).unknownFields).toEqual([])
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

  it('finds every seed, and is quick with text that only looks like many', () => {
    const seeds = Array.from({ length: 256 }, (_, first) => strkey(18, [first, ...Array.from({ length: 31 }, (_, i) => (first * 31 + i * 97) % 256)]))
    for (const seed of seeds) for (const text of [seed, `SA${seed}`, `${seed.slice(0, 30)}${seed}S`]) expect(hasSeed(text), text).toBe(true)
    const noise = (alphabet: string) => { let [text, state] = ['', 7]; while (text.length < 64_000) { state = (state * 1_103_515_245 + 12_345) % 2 ** 31; text += alphabet[(state >> 8) % alphabet.length] } return text }
    const start = performance.now()
    for (const text of ['S'.repeat(64_000), 'SA'.repeat(32_000), noise('SABCD'), noise('SA')]) expect(hasSeed(text)).toBe(false)
    expect(performance.now() - start).toBeLessThan(1_000)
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

  it('sees the part of a signer in a relayed call without an authorization, also when nothing can be simulated', async () => {
    const relayed = (fn: [string, Bytes[]]) => b64(envelope(tx([op.host(invoke(USDC_CONTRACT, ...fn))], { source: SPONSOR, resources: sorobanData() })))
    install({ down: ['simulateTransaction'] })
    const result = await check(body(relayed(token.approve(WALLET, APP, MAX))))
    neverSafe(result)
    expect(codes(result, 'danger')).toEqual(['unlimited_approval'])
    expect(codes(result)).not.toContain('stellar_signer_not_involved')
    expect(JSON.stringify(result)).not.toMatch(/no part in this|does nothing that Custos could see/)
    expect(result.summary).toContain('spend all of your USDC')
    // Also what somebody else was allowed to take, and what the signer takes with such a right.
    expect(codes(await check(body(relayed(token.pull(APP, WALLET, STRANGER, 990n * ONE)))), 'danger')).toEqual(['balance_drain'])
    expect(codes(await check(body(relayed(token.pull(WALLET, FRIEND, STRANGER, ONE)))))).not.toContain('stellar_signer_not_involved')
    // Without anybody named, the account that has to allow it is judged too.
    const nobody = await check(body(relayed(token.approve(WALLET, APP, MAX)), { signer: undefined }))
    expect(codes(nobody)).toEqual(expect.arrayContaining(['unlimited_approval', 'stellar_signer_unknown']))
    // Somebody who is not named in the call still has no part in it.
    expect(codes(await check(body(relayed(token.approve(FRIEND, APP, ONE)))))).toContain('stellar_signer_not_involved')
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

  const now = () => BigInt(Math.floor(Date.now() / 1000))
  const before = (at: bigint): Bytes => [...u32(4), ...i64(at)]
  const within = (seconds: bigint): Bytes => [...u32(5), ...i64(seconds)]
  const not = (when: Bytes): Bytes => [...u32(3), ...some(when)]
  const both = (a: Bytes, b: Bytes): Bytes => [...u32(1), ...list([a, b])]
  const either = (a: Bytes, b: Bytes): Bytes => [...u32(2), ...list([a, b])]
  const YEAR = 31_557_600n

  it('calls a balance that nobody can ever claim danger, and counts it as leaving', async () => {
    for (const when of [not(none), before(0n), before(now() - 5n), within(0n), within(5n), not(before(MAX)), not(within(200n * YEAR)), both(none, not(none)), both(before(now() + YEAR), not(before(now() + 2n * YEAR))), either(not(none), before(1n))]) {
      const result = await send([op.claimable(XLM, 95n * ONE, [[WALLET, when]])])
      expect(codes(result, 'danger'), String(when)).toEqual(expect.arrayContaining(['stellar_claim_never', 'balance_drain']))
      expect(result.simulation.assetChanges).toEqual([{ asset: 'XLM', from: WALLET, to: '', amount: '950000000' }])
    }
    // Small amounts are lost as well.
    expect(codes(await send([op.claimable(XLM, ONE, [[WALLET, not(none)]])]), 'danger')).toEqual(['stellar_claim_never'])
    expect(reasonOf(await send([op.claimable(XLM, ONE, [[STRANGER, not(none)]])]), 'stellar_claim_never')?.explanation).toContain('it is lost')
    // The user is only on the list for show.
    const show = await send([op.claimable(XLM, ONE, [[WALLET, not(none)], [STRANGER, none]])])
    expect(reasonOf(show, 'stellar_claim_never')).toMatchObject({ severity: 'danger', explanation: expect.stringContaining('and you never can') })
    expect(reasonOf(show, 'stellar_claimable_balance')?.explanation).toContain('You cannot take it back')
  })

  it('warns about a condition on the own claim, and says when it holds', async () => {
    const soon = now() + YEAR
    for (const [when, text] of [[not(before(soon)), 'from about 20'], [before(soon), 'until about 20'], [within(3_600n), 'until about 20'], [both(not(before(soon)), before(soon + YEAR)), 'until about 20'], [either(before(soon), not(before(soon + 5n))), 'until about 20']] as const) {
      const result = await send([op.claimable(XLM, ONE, [[WALLET, when]])])
      expect([result.verdict, codes(result, 'warn')], String(when)).toEqual(['warn', ['stellar_claim_condition']])
      expect(reasonOf(result, 'stellar_claim_condition')?.explanation).toContain(text)
      expect(result.simulation.assetChanges).toHaveLength(1)
    }
    expect(codes(await send([op.claimable(XLM, 95n * ONE, [[WALLET, before(soon)]])]), 'danger')).toEqual(['balance_drain'])
    // The signer can also be somebody other than the owner of the funds.
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 1]] } } })
    expect(codes(await check(body(b64(envelope(tx([op.claimable(XLM, ONE, [[WALLET, not(none)]])], { source: SPONSOR }))))), 'danger')).toEqual(['stellar_claim_never'])
  })

  it('is fine with a condition that already holds for good', async () => {
    for (const when of [none, not(before(now() - 5n)), not(within(0n)), either(none, before(5n)), both(none, not(not(none)))]) isSafe(await send([op.claimable(XLM, 95n * ONE, [[WALLET, when]])]))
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

  it('weighs a new signer against the high threshold too, which closing the account needs', async () => {
    const add = (id: string, weight: number) => op.options({ signer: [signerKey.key(id), weight] })
    const single = await send([op.options({ master: 10, med: 10, high: 1, signer: [signerKey.key(STRANGER), 1] })])
    expect(codes(single, 'danger')).toEqual(['stellar_signer_added'])
    expect(reasonOf(single, 'stellar_signer_added')?.explanation).toContain('it can close it and take all of the XLM')
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10], [FRIEND, 4]], thresholds: [1, 10, 5] } } })
    expect(codes(await send([add(STRANGER, 5)]), 'danger')).toEqual(['stellar_signer_added'])
    expect(codes(await send([add(FRIEND, 5)]), 'danger')).toEqual(['stellar_signer_added'])
    // Below both thresholds it needs the key that was there before, and that one can belong to the same person.
    const second = await send([add(STRANGER, 4)])
    expect(codes(second, 'danger')).toEqual(['stellar_signer_added'])
    expect(reasonOf(second, 'stellar_signer_added')?.message).toContain(`Together with ${FRIEND}, it can then close the account`)
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10]], thresholds: [1, 10, 5] } } })
    expect(codes(await send([add(STRANGER, 4)]), 'danger')).toEqual([])
    expect(codes(await send([add(STRANGER, 4)]), 'warn')).toEqual(['stellar_signer_added'])
    // The high threshold falls in another step, before or after.
    for (const ops of [[add(STRANGER, 4), op.options({ high: 4 })], [op.options({ high: 4 }), add(STRANGER, 4)]]) expect(codes(await send(ops), 'danger')).toEqual(['stellar_signer_added'])
  })

  it('adds up all new and raised signers', async () => {
    const add = (id: string, weight: number) => op.options({ signer: [signerKey.key(id), weight] })
    const pair = await send([op.options({ master: 2, med: 2, high: 2, signer: [signerKey.key(STRANGER), 1] }), add(FRIEND, 1)])
    expect(codes(pair, 'danger')).toEqual(['stellar_signer_added', 'stellar_signer_added'])
    expect(reasonOf(pair, 'stellar_signer_added')?.explanation).toContain('all of them can belong to one person')
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10], [FRIEND, 2]], thresholds: [1, 10, 6] } } })
    // One is raised and one is new: 3 and 3.
    expect(codes(await send([add(FRIEND, 3), add(STRANGER, 3)]), 'danger')).toEqual(['stellar_signer_added', 'stellar_signer_added'])
    expect(codes(await send([add(FRIEND, 3), add(STRANGER, 2)]), 'danger')).toEqual([])
    // The key of the signer itself is not one of somebody else.
    expect(codes(await send([op.options({ master: 12 }), add(STRANGER, 3)]), 'danger')).toEqual([])
  })

  it('calls a lower threshold danger when it lets somebody else act without the signer', async () => {
    const control = (signers: [string, number][], thresholds: [number, number, number]) => install({ accounts: { [WALLET]: { signers, thresholds } } })
    control([[WALLET, 2], [STRANGER, 1]], [2, 2, 2])
    for (const [options, power] of [[{ low: 1, med: 1, high: 1 }, 'send out everything'], [{ med: 1 }, 'send out everything'], [{ high: 1 }, 'close the account or change who controls it']] as const) {
      const result = await send([op.options(options)])
      expect(codes(result, 'danger'), JSON.stringify(options)).toEqual(['stellar_thresholds'])
      expect(reasonOf(result, 'stellar_thresholds')?.message).toContain(`Then ${STRANGER} can ${power}`)
      expect(reasonOf(result, 'stellar_thresholds')?.explanation).toContain(`the key ${STRANGER.slice(0, 6)}`)
      expect(result.summary).toContain(STRANGER.slice(0, 6))
    }
    // In steps, and with the weight going down at the same time.
    expect(codes(await send([op.options({ med: 3 }), op.options({ med: 1 })]), 'danger')).toContain('stellar_thresholds')
    control([[WALLET, 5], [STRANGER, 3]], [4, 4, 4])
    expect(codes(await send([op.options({ med: 2, signer: [signerKey.key(STRANGER), 2] })]), 'danger')).toEqual(['stellar_thresholds'])
    // Two at once, and each of two alone.
    control([[WALLET, 3], [STRANGER, 1], [FRIEND, 1]], [3, 3, 3])
    const together = await send([op.options({ low: 2, med: 2, high: 2 })])
    expect(reasonOf(together, 'stellar_thresholds')).toMatchObject({ severity: 'danger', message: expect.stringMatching(new RegExp(`(${STRANGER}, ${FRIEND}|${FRIEND}, ${STRANGER}) can send out everything in the account, together`)) })
    control([[WALLET, 2], [STRANGER, 1], [FRIEND, 1]], [2, 2, 2])
    expect(reasonOf(await send([op.options({ low: 1, med: 1, high: 1 })]), 'stellar_thresholds')).toMatchObject({ severity: 'danger', message: expect.stringContaining('each alone') })
    // The own key, one that could do it before, and one that still cannot.
    control([[WALLET, 2]], [3, 3, 3])
    expect(codes(await send([op.options({ low: 1, med: 1, high: 1 })]), 'danger')).toEqual([])
    control([[WALLET, 3], [FRIEND, 3]], [3, 3, 3])
    expect(codes(await send([op.options({ low: 1, med: 1, high: 1 })]), 'danger')).toEqual([])
    control([[WALLET, 5], [STRANGER, 1]], [5, 5, 5])
    expect(codes(await send([op.options({ low: 2, med: 2, high: 2 })]), 'danger')).toEqual([])
    // Whoever signs with another key of the account sees what the main key gains.
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 2]], thresholds: [2, 2, 2] } } })
    expect(reasonOf(await check(body(b64(envelope(tx([op.options({ low: 1, med: 1, high: 1 })], { source: SPONSOR }))))), 'stellar_thresholds')).toMatchObject({ severity: 'danger', explanation: expect.stringContaining('the main key') })
  })

  it('adds a new signer to the ones that were there before', async () => {
    const add = (id: string, weight: number) => op.options({ signer: [signerKey.key(id), weight] })
    install({ accounts: { [WALLET]: { signers: [[WALLET, 2], [STRANGER, 1]], thresholds: [2, 2, 2] } } })
    const second = await send([add(FRIEND, 1)])
    expect(codes(second, 'danger')).toEqual(['stellar_signer_added'])
    expect(reasonOf(second, 'stellar_signer_added')).toMatchObject({ message: expect.stringContaining(`Together with ${STRANGER}, it can then send out everything`), explanation: expect.stringContaining(`the key ${STRANGER.slice(0, 6)}`) })
    // One key in two steps.
    install({ accounts: { [WALLET]: { signers: [[WALLET, 5]], thresholds: [5, 5, 5] } } })
    const steps = await send([add(STRANGER, 1), add(STRANGER, 5)])
    expect(codes(steps, 'danger')).toEqual(['stellar_signer_added', 'stellar_signer_added'])
    expect(JSON.stringify(steps)).not.toContain('undefined')
    // Three points needed, and only two are there without the signer.
    install({ accounts: { [WALLET]: { signers: [[WALLET, 3], [STRANGER, 1]], thresholds: [3, 3, 3] } } })
    expect(codes(await send([add(FRIEND, 1)]), 'danger')).toEqual([])
    // Others could already act together, but not these two.
    install({ accounts: { [WALLET]: { signers: [[WALLET, 1], [SPONSOR, 1], [ISSUER, 1]], thresholds: [2, 2, 2] } } })
    expect(codes(await send([add(STRANGER, 1)]), 'danger')).toEqual(['stellar_signer_added'])
  })

  it('says that the low threshold is enough to lock an account', async () => {
    const add = (weight: number) => op.options({ signer: [signerKey.key(STRANGER), weight] })
    install({ accounts: { [WALLET]: { signers: [[WALLET, 5]], thresholds: [2, 5, 5] } } })
    const low = await send([add(2)])
    expect(reasonOf(low, 'stellar_signer_added')).toMatchObject({ severity: 'warn', explanation: expect.stringContaining('alone it can already use up all transaction numbers of the account') })
    expect(reasonOf(low, 'stellar_signer_added')?.explanation).not.toContain('together with others')
    expect(reasonOf(await send([add(1)]), 'stellar_signer_added')?.explanation).toContain('together with others')
    install({ accounts: { [WALLET]: { signers: [[WALLET, 5], [STRANGER, 1]], thresholds: [2, 5, 5] } } })
    expect(reasonOf(await send([op.options({ low: 1 })]), 'stellar_thresholds')).toMatchObject({ severity: 'warn', explanation: expect.stringContaining('can use up all transaction numbers') })
  })

  it('is quick with as many signers as fit in a transaction', async () => {
    const ops = Array.from({ length: 100 }, (_, i) => op.options({ low: 255, med: 255, high: 255, signer: [signerKey.key(strkey(6, new Array<number>(32).fill(i + 100))), 1 + (i % 7)] }))
    install({ accounts: { [WALLET]: { signers: [[WALLET, 255]], thresholds: [255, 255, 255] } } })
    const start = performance.now()
    expect((await send(ops)).verdict).toBe('danger')
    expect(performance.now() - start).toBeLessThan(1_500)
  })

  it('sees a main key come back that is not the one of the signer', async () => {
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 0], [WALLET, 5]], thresholds: [5, 5, 5] } } })
    const raise = (master: number) => check(body(b64(envelope(tx([op.options({ master })], { source: SPONSOR })))))
    expect(codes(await raise(5), 'danger')).toEqual(['stellar_master_key_weight'])
    expect(codes(await raise(1), 'warn')).toEqual(['stellar_master_key_weight'])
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

  it('warns when the own key counts for less, and more when it can no longer act alone', async () => {
    const asked = (options: Parameters<typeof op.options>[0], signers: [string, number][], thresholds: [number, number, number]) => {
      install({ accounts: { [SPONSOR]: { signers, thresholds } } })
      return check(body(b64(envelope(tx([op.options(options)], { source: SPONSOR })))))
    }
    const own = (weight: number): { signer: [Bytes, number] } => ({ signer: [signerKey.key(WALLET), weight] })
    // Only the other key can still change the signers or close the account.
    const high = await asked(own(1), [[SPONSOR, 0], [WALLET, 10], [FRIEND, 10]], [1, 1, 10])
    expect([codes(high, 'danger'), codes(high, 'warn')]).toEqual([['stellar_control_lost'], ['stellar_signer_changed']])
    expect(reasonOf(high, 'stellar_control_lost')?.explanation).toContain('not enough to change who controls')
    // Something that changes nothing does not hide it.
    expect(codes(await asked({ master: 0, ...own(1) }, [[SPONSOR, 0], [WALLET, 10], [FRIEND, 10]], [1, 1, 10]), 'danger')).toEqual(['stellar_control_lost'])
    expect(reasonOf(await asked(own(1), [[SPONSOR, 0], [WALLET, 10], [FRIEND, 10]], [1, 5, 10]), 'stellar_control_lost')?.explanation).toContain('to send anything')
    // All three have to sign then.
    const all = await asked(own(1), [[SPONSOR, 1], [WALLET, 2], [FRIEND, 1]], [3, 3, 3])
    expect([all.verdict, codes(all, 'warn')]).toEqual(['warn', ['stellar_signer_changed']])
    expect(reasonOf(all, 'stellar_signer_changed')?.explanation).toContain('from 2 to 1. Now others have to add 1 point before you can do everything with that account. After this, others have to add 2 points.')
    expect(codes(await asked(own(3), [[SPONSOR, 1], [WALLET, 2], [FRIEND, 1]], [3, 3, 3]), 'warn')).toEqual([])
    // The same with a higher threshold, and with the main key.
    expect(codes(await asked({ high: 11 }, [[SPONSOR, 1], [WALLET, 10], [FRIEND, 10]], [1, 1, 10]), 'danger')).toEqual(['stellar_control_lost'])
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10], [FRIEND, 10]], thresholds: [1, 1, 10] } } })
    expect(codes(await send([op.options({ master: 1 })]), 'danger')).toEqual(['stellar_control_lost'])
  })

  it('says so when a change of the settings changes nothing', async () => {
    install({ accounts: { [WALLET]: { signers: [[WALLET, 10]], thresholds: [1, 1, 10] }, [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 2]], thresholds: [1, 1, 1] } } })
    for (const result of [await send([op.options({ low: 1 })]), await send([op.options({ master: 10 })]), await send([op.options({})]), await check(body(b64(envelope(tx([op.options({ signer: [signerKey.key(WALLET), 2] })], { source: SPONSOR })))))]) {
      isSafe(result)
      expect(result.summary).toContain('changes nothing in the settings of')
      expect(result.summary).not.toContain('nothing that Custos could see')
    }
    // Without the state of the account nobody knows that.
    install({ down: ['/accounts/'] })
    const unread = await send([op.options({ med: 0, master: 1 })])
    neverSafe(unread)
    expect(codes(unread, 'warn')).toEqual(['stellar_master_key_weight', 'stellar_thresholds'])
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
    const prices = { stellar: 0.12, [USDC_CONTRACT]: 1 }
    isSafe(await send([op.trustPool(XLM, USDC)]))
    neverSafe(await send([op.trustPool(XLM, MOON)]))
    install({ prices, pools: { [POOL_ID]: [XLM, USDC] }, accounts: { [WALLET]: { shares: POOL_ID } } })
    // 0.12 USD for one XLM is 8.33 XLM for one USDC.
    isSafe(await send([op.deposit(POOL, 25n * ONE, 3n * ONE, price(82, 10), price(85, 10))]))
    expect(codes(await send([op.deposit(POOL, ONE, ONE, price(1, 1000), price(1000, 1))]), 'warn')).toEqual(['stellar_wide_price'])
    expect(codes(await send([op.deposit(POOL, 95n * ONE, 12n * ONE, price(82, 10), price(85, 10))]), 'warn')).toEqual(['large_outflow'])
    isSafe(await send([op.withdraw(POOL, ONE, 5n * ONE, 5n * ONE)]))
    expect(codes(await send([op.withdraw(POOL, ONE, 0n, 5n * ONE)]), 'warn')).toEqual(['stellar_no_minimum'])
    // 5 shares stand for two amounts that make at least 25 when they are multiplied.
    expect(codes(await send([op.withdraw(POOL, 5n * ONE, 11n, 11n)]), 'warn')).toEqual(['stellar_no_minimum'])
    expect(codes(await send([op.withdraw(POOL, 5n * ONE, 5n * ONE, ONE)]), 'warn')).toEqual(['stellar_no_minimum'])
    isSafe(await send([op.withdraw(POOL, 5n * ONE, 14n * ONE, 17n * ONE / 10n)]))
    install({ prices, down: ['/liquidity_pools/'] })
    neverSafe(await send([op.deposit(POOL, 25n * ONE, 3n * ONE, price(82, 10), price(85, 10))]))
  })

  it('compares the price of a deposit with the market', async () => {
    const world = { prices: { stellar: 0.12, [USDC_CONTRACT]: 1 }, pools: { [POOL_ID]: [XLM, USDC] as [string, string] }, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE } } } }
    install(world)
    // The pool was moved to about 80 times the market price first.
    const skewed = await send([op.deposit(POOL, 40n * ONE, 400n * ONE, price(10, 100), price(11, 100))])
    expect(codes(skewed, 'danger')).toEqual(['value_mismatch'])
    expect(reasonOf(skewed, 'value_mismatch')?.message).toMatch(/about \$\d+\.\d\d goes into the pool, and about \$\d+\.\d\d of it is left/)
    expect(codes(await send([op.deposit(POOL, 4_000n * ONE, 5n * ONE, price(700, 1), price(750, 1))]), 'danger')).toEqual(['value_mismatch'])
    expect(codes(await send([op.deposit(POOL, 4_000n * ONE, 50n * ONE, price(0, 1), price(0, 1))]), 'danger')).toEqual(['value_mismatch'])
    // Accepting even more is no better, on either side of the market.
    for (const [min, max] of [[price(10, 100), price(9, 1)], [price(8, 1), price(900, 1)], [price(0, 1), price(1_000, 1)]] as const) {
      const wide = await send([op.deposit(POOL, 4_000n * ONE, 400n * ONE, min, max)])
      expect(codes(wide, 'danger')).toEqual(['value_mismatch'])
      expect(codes(wide, 'warn')).toContain('stellar_wide_price')
    }
    // Many small ones make a big one.
    const small = op.deposit(POOL, ONE, 4n * ONE, price(10, 100), price(11, 100))
    expect(codes(await send([small]), 'danger')).toEqual([])
    expect(codes(await send(new Array<Bytes>(20).fill(small)), 'danger')).toEqual(['value_mismatch'])
    // Off, but not by enough to lose half, or for too little to matter.
    for (const deposit of [op.deposit(POOL, 400n * ONE, 100n * ONE, price(39, 10), price(41, 10)), op.deposit(POOL, 400n * ONE, 40n * ONE, price(100, 10), price(180, 10)), op.deposit(POOL, ONE, 4n * ONE, price(10, 100), price(11, 100))]) {
      const result = await send([deposit])
      expect([codes(result, 'danger'), codes(result, 'warn')]).toEqual([[], ['stellar_pool_price']])
    }
    // More pools than Custos reads.
    const pools = Array.from({ length: POOL_CAP }, (_, i) => new Array<number>(32).fill(40 + i))
    const deposits = [...pools, POOL].map((id) => op.deposit(id, ONE, ONE, price(82, 10), price(85, 10)))
    install({ ...world, pools: { ...world.pools, ...Object.fromEntries(pools.map((id) => [toHex(Uint8Array.from(id)), [XLM, USDC] as [string, string]])) } })
    expect(codes(await send(deposits.slice(1)), 'danger')).toEqual([])
    expect(codes(await send(deposits), 'danger')).toEqual(['stellar_past_limit'])
    // Withdrawals do not take the place of a deposit.
    expect(codes(await send([...pools.map((id) => op.withdraw(id, ONE, ONE, ONE)), op.deposit(POOL, 40n * ONE, 400n * ONE, price(10, 100), price(11, 100))]), 'danger')).toEqual(['value_mismatch'])
    // Without both prices nobody can tell.
    for (const [given, pool] of [[{}, [XLM, USDC]], [{ stellar: 0.12 }, [XLM, USDC]], [world.prices, [XLM, MOON]]] as const) {
      install({ ...world, prices: given, pools: { [POOL_ID]: [...pool] as [string, string] } })
      const result = await send([op.deposit(POOL, 25n * ONE, 3n * ONE, price(82, 10), price(85, 10))])
      neverSafe(result)
      expect(reasonOf(result, 'token_data_unavailable')?.message).toContain('a price to compare')
    }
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

  it('does not let fair trades hide bad ones', async () => {
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE } } } })
    // 8.40 USD for 8.40 USD, and then 8.40 USD for nearly nothing: together half of it comes back.
    const pair = [op.strictSend(WALLET, XLM, 70n * ONE, USDC, 84n * ONE / 10n), op.strictSend(WALLET, USDC, 84n * ONE / 10n, XLM, ONE)]
    expect(codes(await send(new Array<Bytes[]>(20).fill(pair).flat()), 'danger')).toEqual(['value_mismatch'])
  })

  it('warns about a small trade that gives back less than half', async () => {
    install({ prices: PRICES })
    for (const least of [11n, 5_000n, ONE]) expect(codes(await send([op.strictSend(WALLET, XLM, 20n * ONE, USDC, least)]), 'warn'), String(least)).toEqual(['stellar_no_minimum'])
    isSafe(await send([op.strictSend(WALLET, XLM, ONE / 100n, USDC, ONE / 1_000n)]))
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

describe('funds that are turned into something else and sent on', () => {
  const PRICES = { stellar: 0.12, [USDC_CONTRACT]: 1, [contractOf(EURC)]: 1.17 }
  const RICH = { [WALLET]: { xlm: 10_000n * ONE, assets: {} } }
  const swap = op.strictSend(WALLET, XLM, 9_900n * ONE, USDC, 1_150n * ONE)
  const pay = (amount: bigint, what = USDC, to = STRANGER) => op.pay(to, amount * ONE, what)
  const dangers = async (ops: Bytes[]) => codes(await send(ops), 'danger')

  it('follows a trade into what is paid afterwards', async () => {
    const claimable = op.claimable(USDC, 1_150n * ONE, [[STRANGER, none]])
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: RICH })
      for (const [name, ops] of Object.entries({
        payment: [swap, pay(1_150n)],
        'in parts': [swap, pay(400n), pay(400n, USDC, FRIEND), pay(350n, USDC, SPONSOR)],
        'exact amount': [op.strictReceive(WALLET, XLM, 9_900n * ONE, USDC, 1_150n * ONE), pay(1_150n)],
        'claimable balance': [swap, claimable],
        'path payment': [swap, op.strictSend(STRANGER, USDC, 1_150n * ONE, EURC, 950n * ONE)],
        'sell offer': [op.sell(XLM, USDC, 9_900n * ONE, 12, 100), pay(1_180n)],
        'passive offer': [op.passive(XLM, USDC, 9_900n * ONE, 12, 100), pay(1_180n)],
        'buy offer': [op.buy(XLM, USDC, 1_188n * ONE, 100, 12), pay(1_180n)],
        'two trades': [swap, op.strictSend(WALLET, USDC, 1_150n * ONE, EURC, 950n * ONE), pay(950n, EURC)],
        'half of it directly': [op.pay(STRANGER, 5_000n * ONE), op.strictSend(WALLET, XLM, 4_900n * ONE, USDC, 580n * ONE), pay(580n)],
      })) {
        const result = await send([op.trust(USDC), op.trust(EURC), ...ops])
        expect(codes(result, 'danger'), name).toContain('balance_drain')
        expect(reasonOf(result, 'balance_drain')?.message, name).toContain('of XLM (99% of the balance)')
        expect(reasonOf(result, 'balance_drain')?.explanation, name).toContain('comes back on to')
        expect(JSON.stringify(result), name).not.toContain('in exchange for something else')
      }
    }
  })

  it('shows a value that is net of what is sent on', async () => {
    install({ prices: PRICES, accounts: RICH })
    expect((await send([op.trust(USDC), swap, pay(1_150n)])).valueUsd).toMatchObject({ out: 1_188, in: 0, lopsided: true })
    expect((await send([op.trust(USDC), swap, pay(150n)])).valueUsd).toMatchObject({ out: 1_188, in: 1_000, lopsided: false })
    expect((await send([op.trust(USDC), op.trust(EURC), swap, op.strictSend(WALLET, USDC, 1_150n * ONE, EURC, 950n * ONE)])).valueUsd).toMatchObject({ out: 1_188, in: 1_111.5 })
  })

  it('leaves a fair trade alone that the account keeps', async () => {
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: RICH })
      for (const ops of [[swap], [op.sell(XLM, USDC, 9_900n * ONE, 12, 100)], [op.trust(EURC), swap, op.strictSend(WALLET, USDC, 1_150n * ONE, EURC, 950n * ONE)]]) {
        const kept = await send([op.trust(USDC), ...ops])
        expect(codes(kept, 'danger')).toEqual([])
        expect(reasonOf(kept, 'large_outflow')?.explanation).toContain('in exchange for something else')
      }
      // Most of it stays.
      const small = await send([op.trust(USDC), swap, pay(20n)])
      expect(codes(small, 'danger')).toEqual([])
      expect(reasonOf(small, 'large_outflow')?.explanation).toContain('a part of what comes back')
    }
    // The payment is as large as what came in, so the trade paid for it.
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE } } } })
    expect(await dangers([swap, pay(1_150n)])).toEqual(['balance_drain'])
  })

  it('needs a return that can be worth it, when there is no price', async () => {
    install({ accounts: RICH })
    for (const [back, found] of [[99n, ['balance_drain']], [400n, ['balance_drain']], [1_150n, []]] as const) expect(await dangers([op.trust(USDC), op.strictSend(WALLET, XLM, 9_900n * ONE, USDC, back * ONE)]), String(back)).toEqual(found)
    install({ accounts: { [WALLET]: { xlm: 100n * ONE, assets: { [USDC]: 1_000n * ONE } } } })
    for (const [back, found] of [[900n, ['balance_drain']], [8_000n, []]] as const) expect(await dangers([op.strictSend(WALLET, USDC, 1_000n * ONE, XLM, back * ONE)]), String(back)).toEqual(found)
  })

  it('adds up what trades with bad terms lose, one after the other', async () => {
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 0n } } } })
    const result = await send([op.strictSend(WALLET, XLM, 9_900n * ONE, USDC, 650n * ONE), op.strictSend(WALLET, USDC, 650n * ONE, XLM, 2_900n * ONE), op.strictSend(WALLET, XLM, 2_900n * ONE, USDC, 190n * ONE), op.strictSend(WALLET, USDC, 190n * ONE, XLM, 850n * ONE)])
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(result, 'balance_drain')?.explanation).toContain('lost on the way')
  })

  it('follows funds through an offer that may not be taken', async () => {
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: { [WALLET]: { xlm: 1_000n * ONE, assets: { [USDC]: 0n, [EURC]: 0n } } } })
      // Back in XLM, and out again. Each step costs a little, and at the end nothing is left.
      expect(await dangers([op.strictSend(WALLET, XLM, 990n * ONE, USDC, 107n * ONE), op.sell(USDC, XLM, 107n * ONE, 80, 10), op.strictSend(WALLET, XLM, 850n * ONE, USDC, 92n * ONE), pay(92n)])).toEqual(['balance_drain'])
      expect(await dangers([op.strictSend(WALLET, XLM, 990n * ONE, EURC, 82n * ONE), op.sell(EURC, XLM, 82n * ONE, 95, 10), pay(775n, XLM)])).toEqual(['balance_drain'])
      // What the offer brings in is traded once more, and stays.
      install({ prices, accounts: { [WALLET]: { xlm: 50n * ONE, assets: { [USDC]: 500n * ONE, [EURC]: 0n } } } })
      expect(await dangers([op.sell(USDC, XLM, 480n * ONE, 80, 10), op.strictSend(WALLET, XLM, 3_700n * ONE, EURC, 365n * ONE)])).toEqual([])
    }
  })

  it('follows what comes out of a pool', async () => {
    const world = { prices: PRICES, accounts: { [WALLET]: { assets: { [USDC]: 0n }, shares: POOL_ID } }, pools: { [POOL_ID]: [XLM, USDC] as [string, string] } }
    install(world)
    const out = op.withdraw(POOL, 5n * ONE, 2_800n * ONE, 340n * ONE)
    isSafe(await send([out]))
    const both = await send([out, pay(2_800n, XLM), pay(340n)])
    expect(codes(both, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(both, 'balance_drain')?.explanation).toContain('takes shares out of the liquidity pool')
    // The withdrawal pays for it, so it would not fail.
    expect(codes(both)).not.toContain('insufficient_balance')
    expect(codes(await send([out, pay(340n)]), 'warn')).toEqual(['large_outflow'])
    // Into the pool, out of it and away.
    install({ ...world, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 1_200n * ONE } } } })
    const inside = op.deposit(POOL, 9_900n * ONE, 1_188n * ONE, price(82, 10), price(85, 10))
    expect(await dangers([inside])).toEqual([])
    expect(await dangers([inside, op.withdraw(POOL, 1n, 1n, 1n), op.withdraw(POOL, 3_000n * ONE, 9_800n * ONE, 1_170n * ONE), pay(9_800n, XLM), pay(1_170n)])).toEqual(['balance_drain', 'balance_drain'])
    // Whoever issues the other asset can take everything out again.
    install({ ...world, pools: { [POOL_ID]: [XLM, MOON] }, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [MOON]: 1_200n * ONE } } } })
    const strange = await send([inside])
    expect(codes(strange, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(strange, 'balance_drain')?.explanation).toContain('with an asset Custos does not know')
    // A pool past the limit can bring in what is sent away.
    const pools = Array.from({ length: POOL_CAP }, (_, i) => new Array<number>(32).fill(40 + i))
    install({ ...world, pools: { ...world.pools, ...Object.fromEntries(pools.map((id) => [toHex(Uint8Array.from(id)), [XLM, USDC] as [string, string]])) } })
    const many = [...pools.map((id) => op.withdraw(id, ONE, ONE, ONE)), out]
    expect(await dangers(many)).toEqual([])
    expect(await dangers([...many, pay(2_800n, XLM), pay(340n)])).toContain('stellar_past_limit')
  })

  it('follows a shared account that is closed into the own one', async () => {
    const accounts = { [WALLET]: { xlm: 2n * ONE, assets: {} }, [SPONSOR]: { xlm: 9_000n * ONE, assets: {}, signers: [[SPONSOR, 1], [WALLET, 1]] as [string, number][] } }
    install({ prices: PRICES, accounts })
    const home = by(SPONSOR, op.merge(WALLET))
    expect(await dangers([home])).toEqual([])
    const gone = await send([home, pay(9_000n, XLM)])
    expect(codes(gone, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(gone, 'balance_drain')?.explanation).toContain('that was in it goes on to')
    expect(codes(gone)).not.toContain('insufficient_balance')
    expect(await dangers([home, op.trust(USDC), op.strictSend(WALLET, XLM, 9_000n * ONE, USDC, 1_050n * ONE), pay(1_050n)])).toEqual(['balance_drain'])
    // An offer that is changed and taken back again leaves everything there.
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: ONE, assets: {} }, [SPONSOR]: { ...accounts[SPONSOR]!, selling: 8_900n * ONE } } })
    expect(await dangers([by(SPONSOR, op.sell(XLM, USDC, 8_990n * ONE, 12, 100, 7n)), by(SPONSOR, op.sell(XLM, USDC, 0n, 1, 1, 7n)), home, pay(9_000n, XLM)])).toEqual(['balance_drain'])
    // Traded first, in the account that is closed.
    install({ prices: PRICES, accounts: { ...accounts, [SPONSOR]: { ...accounts[SPONSOR]!, assets: { [USDC]: 1_000n * ONE } } } })
    expect(await dangers([by(SPONSOR, op.strictSend(SPONSOR, USDC, 1_000n * ONE, XLM, 8_000n * ONE)), by(SPONSOR, op.trust(USDC, 0n)), home, pay(16_900n, XLM)])).toEqual(['balance_drain', 'balance_drain'])
  })

  it('adds a claimed balance to what the account holds', async () => {
    const claims = { [toHex(Uint8Array.from(HASH))]: [USDC, 1_180n * ONE] as [string, bigint] }
    install({ prices: PRICES, accounts: RICH, claims })
    const claim = await send([op.claim(HASH)])
    expect([claim.verdict, claim.summary]).toEqual(['warn', expect.stringContaining('claims 1,180 USDC that was put aside')])
    const gone = await send([op.claim(HASH), pay(1_180n)])
    expect(codes(gone, 'danger')).toEqual(['balance_drain'])
    expect(codes(gone)).not.toContain('insufficient_balance')
    expect(await dangers([op.claim(HASH), op.strictSend(WALLET, USDC, 1_180n * ONE, XLM, 9_700n * ONE), pay(9_700n, XLM)])).toEqual(['balance_drain'])
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE } } }, claims })
    expect(await dangers([op.claim(HASH), pay(1_180n)])).toEqual([])
    // An imitation, and one that nobody can read.
    install({ claims: { [toHex(Uint8Array.from(HASH))]: [`USDC:${ISSUER}`, ONE] } })
    expect(await dangers([op.claim(HASH)])).toEqual(['fake_token'])
    install({ accounts: RICH })
    const unread = await send([op.claim(HASH), pay(1_180n)])
    neverSafe(unread)
    expect(reasonOf(unread, 'stellar_claim')?.explanation).toContain('could not read what it is')
    // More of them than Custos reads, and the last one is sent away.
    const ids = Array.from({ length: CLAIM_CAP }, (_, i) => new Array<number>(32).fill(40 + i))
    install({ accounts: RICH, claims: { ...claims, ...Object.fromEntries(ids.map((id) => [toHex(Uint8Array.from(id)), [XLM, 1n] as [string, bigint]])) } })
    const many = [...ids, HASH].map((id) => op.claim(id))
    expect(await dangers(many)).toEqual([])
    expect(await dangers([...many, pay(1_180n)])).toEqual(['stellar_past_limit'])
    expect(await dangers([...many, pay(1n, XLM)])).toEqual([])
  })

  it('sees a sweep that is traded into one asset first', async () => {
    const assets = ['AAA', 'BBB', 'CCC', 'DDD'].map((name) => `${name}:${ISSUER}`)
    install({ accounts: { [WALLET]: { assets: Object.fromEntries([...assets, USDC].map((name) => [name, 100n * ONE])) } } })
    const trades = assets.map((name) => op.strictSend(WALLET, name, 80n * ONE, USDC, 50n * ONE))
    expect(await dangers(trades)).toEqual([])
    expect(await dangers([...trades, pay(200n)])).toEqual(['asset_sweep'])
  })

  it('counts what an offer gives back', async () => {
    install({ accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: {}, selling: 9_900n * ONE } } })
    const freed = await send([op.sell(XLM, USDC, 0n, 1, 1, 7n), pay(9_800n, XLM)])
    expect(codes(freed, 'danger')).toEqual(['balance_drain'])
    expect(codes(freed)).not.toContain('insufficient_balance')
    expect(codes(await send([op.sell(XLM, USDC, 0n, 1, 1, 7n), pay(10_500n, XLM)]))).toContain('insufficient_balance')
    // The same amount at a new price is held back by the offer that changes.
    expect(codes(await send([op.sell(XLM, USDC, 9_900n * ONE, 13, 100, 7n)]))).not.toContain('insufficient_balance')
    expect(codes(await send([op.sell(XLM, USDC, 9_900n * ONE, 13, 100)]))).toContain('insufficient_balance')
    install({ accounts: { [WALLET]: { assets: { [USDC]: 1_000n * ONE }, locked: { [USDC]: 1_000n * ONE } } } })
    expect(await dangers([op.sell(USDC, XLM, 0n, 1, 1, 7n), pay(990n)])).toEqual(['balance_drain'])
  })

  // What a trade there and back leaves of an amount, at 0.12 USD for XLM.
  const roundTrip = (amount: bigint, back: bigint) => [op.strictSend(WALLET, XLM, amount * ONE, USDC, (amount * 117n * ONE) / 1_000n), op.strictSend(WALLET, USDC, (amount * 117n * ONE) / 1_000n, XLM, back * ONE)]
  const offer = (amount: bigint, id = 0n) => op.sell(XLM, USDC, amount * ONE, 116, 1_000, id)
  const times = (count: number, body: Bytes) => Array.from({ length: count }, () => body)
  const gift = (amount: bigint) => by(FRIEND, op.pay(WALLET, amount * ONE))

  it('lets what comes in pay for one offer only', async () => {
    const trust = op.trust(USDC)
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: RICH, claims: { [toHex(Uint8Array.from(HASH))]: [XLM, 5_000n * ONE] } })
      for (const [name, ops] of Object.entries({
        'there and back, one offer': [...roundTrip(5_000n, 4_900n), offer(5_000n), pay(4_890n, XLM), pay(570n)],
        'there and back, ten offers': [...roundTrip(1_000n, 975n), ...times(10, offer(975n)), pay(1_128n)],
        'there and back, ten buy offers': [...roundTrip(1_000n, 975n), ...times(10, op.buy(XLM, USDC, 113n * ONE, 86, 10)), pay(1_128n)],
        'there and back, ten offers, claimable balance': [...roundTrip(1_000n, 975n), ...times(10, offer(975n)), op.claimable(USDC, 1_128n * ONE, [[STRANGER, none]])],
        'a payment from another account, one offer': [gift(9_900n), offer(9_900n), pay(9_900n, XLM), pay(1_145n)],
        'a payment from another account, eleven offers': [gift(1_000n), ...times(10, offer(1_000n)), offer(990n), pay(1_270n)],
        'a claim, one offer': [op.claim(HASH), offer(10_000n), pay(4_990n, XLM), pay(1_155n)],
        'a claim, three offers': [op.claim(HASH), ...times(2, offer(5_000n)), offer(4_990n), pay(1_730n)],
      })) expect(await dangers([trust, ...ops]), name).toContain('balance_drain')
      // Offers for an asset that Custos does not know do not even need a payment.
      expect(await dangers([trust, op.trust(MOON), ...roundTrip(1_000n, 975n), ...times(10, op.sell(XLM, MOON, 975n * ONE, 1, 1))])).toEqual(['balance_drain'])
      // All of it is for sale at a fair price, and nothing is sent on.
      const kept = await send([trust, ...roundTrip(1_000n, 975n), ...times(10, offer(975n))])
      expect([kept.verdict, codes(kept, 'warn')]).toEqual(['warn', ['large_outflow']])
      // One offer of what came back is no loss, and neither is a small payment after it.
      expect(await dangers([trust, ...roundTrip(1_000n, 975n), offer(975n), pay(100n, XLM)])).toEqual([])
      expect(codes(await send([trust, ...roundTrip(1_000n, 975n), offer(975n)]), 'warn')).toEqual([])
    }
    install({ prices: PRICES, accounts: RICH })
    const { explanation } = reasonOf(await send([trust, ...roundTrip(5_000n, 4_900n), offer(5_000n), pay(4_890n, XLM), pay(570n)]), 'balance_drain')!
    expect(explanation).toContain('99% of what you hold')
  })

  it('lets what comes in pay for one deposit only', async () => {
    const world = { prices: PRICES, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE, [EURC]: 0n } } }, pools: { [POOL_ID]: [XLM, USDC] as [string, string] }, claims: { [toHex(Uint8Array.from(HASH))]: [XLM, 1_000n * ONE] as [string, bigint] } }
    const deposits = times(10, op.deposit(POOL, 990n * ONE, 119n * ONE, price(82, 10), price(85, 10)))
    const out = op.withdraw(POOL, 3_400n * ONE, 9_800n * ONE, 1_170n * ONE)
    install(world)
    for (const [name, first, amount] of [['a payment', [gift(1_000n)], 10_800n], ['there and back', roundTrip(1_000n, 990n), 9_790n], ['a claim', [op.claim(HASH)], 10_800n]] as const) {
      expect(await dangers([...first, ...deposits, out, pay(amount, XLM)]), name).toEqual(['balance_drain'])
      expect(await dangers([...first, ...deposits]), name).toEqual([])
    }
    // With an asset that somebody can make more of.
    install({ ...world, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [MOON]: 5_000n * ONE, [USDC]: 0n } } }, pools: { [POOL_ID]: [XLM, MOON] } })
    expect(await dangers([...roundTrip(1_000n, 975n), ...times(10, op.deposit(POOL, 975n * ONE, 100n * ONE, price(95, 10), price(100, 10)))])).toEqual(['balance_drain'])
  })

  it('is not misled by an offer that nobody takes', async () => {
    const far = (amount: bigint, rate: number) => op.sell(XLM, USDC, amount * ONE, rate, 1)
    const [out, paid] = [op.strictSend(WALLET, XLM, 9_800n * ONE, USDC, 1_150n * ONE), pay(1_150n)]
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: RICH })
      expect(await dangers([op.trust(USDC), far(50n, 1_000_000), out, paid])).toEqual(['balance_drain'])
      expect(await dangers([op.trust(USDC), out, far(50n, 1_000_000), paid])).toEqual(['balance_drain'])
      expect(await dangers([op.trust(USDC), ...Array.from({ length: 20 }, (_, i) => far(5n, 1_000 * (i + 1) ** 2)), out, paid])).toEqual(['balance_drain'])
      expect(await dangers([op.trust(USDC), far(50n, 1_000_000), out])).toEqual([])
    }
  })

  it('does not lose funds that a small withdrawal could have moved', async () => {
    const pools = { [POOL_ID]: [XLM, USDC] as [string, string] }
    const both = [pay(9_800n, XLM), pay(1_150n)]
    // Into the pool, a trace of it out and into something that stays, then the rest.
    install({ prices: PRICES, pools, accounts: { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 1_200n * ONE, [EURC]: 0n } } } })
    const inside = op.deposit(POOL, 9_900n * ONE, 1_180n * ONE, price(82, 10), price(85, 10))
    expect(await dangers([inside, op.withdraw(POOL, 1n, 2n, 1n), op.strictSend(WALLET, XLM, 2n, EURC, 1n), op.strictSend(WALLET, USDC, 1n, EURC, 1n), op.withdraw(POOL, 3_300n * ONE, 9_800n * ONE, 1_150n * ONE), ...both])).toEqual(['balance_drain', 'balance_drain'])
    // Out of the pool without a minimum.
    install({ prices: PRICES, pools, accounts: { [WALLET]: { xlm: 20_000n * ONE, assets: { [USDC]: 9_000n * ONE, [EURC]: 0n }, shares: POOL_ID } } })
    expect(await dangers([op.withdraw(POOL, 5n * ONE, 10n, 10n), op.strictSend(WALLET, XLM, 10n, EURC, 1n), op.strictSend(WALLET, USDC, 10n, EURC, 8n), ...both])).toEqual(['balance_drain'])
  })

  it('counts a closed account once, however often it is made again', async () => {
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 100n * ONE, assets: {} }, [SPONSOR]: { xlm: 11n * ONE, assets: {}, signers: [[SPONSOR, 1], [WALLET, 1]] } } })
    const again = Array.from({ length: 10 }, () => [by(SPONSOR, op.merge(WALLET)), op.create(SPONSOR, 2n * ONE)]).flat()
    const result = await send([...again, pay(98n, XLM)])
    expect(codes(result, 'danger')).toContain('balance_drain')
    // Most of what is paid was in the wallet, not in the account that is closed.
    expect(result.reasons.filter((item) => ['balance_drain', 'large_outflow'].includes(item.code)).map((item) => item.message).join()).toContain(`leave ${WALLET}`)
  })

  it('judges a loss the same when an offer changes next to it', async () => {
    // 9,000 XLM are in offers, and 1,000 are not.
    const accounts = { [WALLET]: { xlm: 10_002n * ONE, assets: { [USDC]: 0n }, selling: 9_000n * ONE } }
    const cancel = op.sell(XLM, USDC, 0n, 1, 1, 7n)
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts })
      for (const [name, ops] of Object.entries({
        'no change': [pay(990n, XLM)],
        'a new price, there and back': [offer(9_000n, 7n), ...roundTrip(990n, 970n), pay(960n, XLM)],
        'a new price': [offer(9_000n, 7n), pay(990n, XLM)],
        'taken back': [cancel, pay(950n, XLM)],
        'taken back, and a part of it too': [cancel, pay(1_100n, XLM)],
        'taken back, for something unknown': [cancel, op.sell(XLM, MOON, 1_005n * ONE, 1, 1)],
        'raised, and what comes in is sent on': [op.sell(XLM, USDC, 1_005n * ONE, 116, 1_000, 7n), pay(116n)],
      })) expect(await dangers(ops), name).toEqual(['balance_drain'])
      expect(await dangers([cancel, pay(300n, XLM)])).toEqual([])
      expect(codes(await send([offer(9_000n, 7n)]))).toEqual(expect.arrayContaining(['large_outflow']))
      expect(await dangers([offer(9_000n, 7n)])).toEqual([])
      // What an offer for something unknown takes can have been in it before.
      const raised = await send([op.sell(XLM, MOON, 3_000n * ONE, 1, 1, 7n)])
      expect([codes(raised, 'danger'), reasonOf(raised, 'large_outflow')?.explanation]).toEqual([[], expect.stringContaining('100% of what you hold outside of offers')])
    }
    const { message, explanation } = reasonOf(await send([cancel, pay(1_100n, XLM)]), 'balance_drain')!
    expect(message).toContain('100% of the balance outside of offers')
    expect(explanation).toContain('cannot tell how much of your funds that gives back')
    // A new price alone takes nothing out, also when nearly everything is in offers.
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 9_007n * ONE, assets: { [USDC]: 0n }, selling: 9_000n * ONE } } })
    expect(codes(await send([op.sell(XLM, USDC, 1_000n * ONE, 11, 100, 7n)]))).not.toContain('balance_drain')
  })

  it('knows what a trade back into the same asset costs', async () => {
    install({ accounts: { [WALLET]: { assets: { [MOON]: 1_000n * ONE, [USDC]: 0n } } } })
    const round = (amount: bigint, back: bigint) => op.strictSend(WALLET, MOON, amount * ONE, MOON, back * ONE, [XLM])
    const fair = await send([round(990n, 985n)])
    expect([codes(fair, 'danger'), codes(fair, 'warn')]).toEqual([[], ['large_outflow']])
    expect(await dangers([round(990n, 50n)])).toContain('balance_drain')
    expect(await dangers([round(990n, 985n), pay(980n, MOON)])).toEqual(['balance_drain'])
    // A bad trade next to it is still one, and does not make the other one bad.
    expect(await dangers([round(50n, 49n), op.strictSend(WALLET, MOON, 920n * ONE, USDC, 1n)])).toEqual(['balance_drain'])
    expect(await dangers([round(920n, 915n), op.strictSend(WALLET, MOON, 50n * ONE, USDC, 1n)])).toEqual([])
  })

  // Units of an asset, and the pools of these tests by the asset next to XLM.
  const units = (amount: number) => BigInt(Math.floor(amount * 1e7))
  const POOLED = { [POOL_ID]: [XLM, USDC] as [string, string] }
  const USD: Record<string, number> = { [XLM]: 0.12, [USDC]: 1, [EURC]: 1.17 }
  const noEuro = { stellar: 0.12, [USDC_CONTRACT]: 1 }
  /**
   * Deposits and withdrawals in turn. Before each deposit somebody moves the pool to a price that is `skew` times off, against
   * the side the wallet has more of, and back again after it. `kept` is the part of the value that is left.
   */
  const rounds = (count: number, skew: number, [xlm, held]: [number, number], other = USDC, { margin = 0.01, parts = 1, between = [] as Bytes[] } = {}) => {
    const market = USD[other]! / USD[XLM]!
    const worth = () => xlm * USD[XLM]! + held * USD[other]!
    const [ops, start] = [[] as Bytes[], worth()]
    for (let i = 0; i < count; i++) {
      const rate = xlm > held * market ? market * skew : market / skew
      const b = Math.min(held, xlm / rate) * 0.9995
      const a = b * rate
      const shares = Math.sqrt(a * b)
      const [backA, backB] = [shares * Math.sqrt(market), shares / Math.sqrt(market)]
      ops.push(by(STRANGER, op.strictSend(STRANGER, XLM, 100n * ONE, other, ONE)), op.deposit(POOL, units(a), units(b), price(Math.floor(rate * (1 - margin) * 1e5), 1e5), price(Math.ceil(rate * (1 + margin) * 1e5), 1e5)), by(STRANGER, op.strictSend(STRANGER, other, 10n * ONE, XLM, ONE)))
      for (let j = 0; j < parts; j++) ops.push(op.withdraw(POOL, units(shares / parts), units((backA * (1 - margin)) / parts), units((backB * (1 - margin)) / parts)))
      ops.push(...between)
      xlm += backA - a
      held += backB - b
    }
    return { ops, kept: worth() / start }
  }

  it('adds up what skewed deposits lose, with withdrawals in between', async () => {
    const wallet = (held: number, other = USDC) => ({ accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 0n, [EURC]: 0n, [other]: units(held) } } }, pools: { [POOL_ID]: [XLM, other] as [string, string] } })
    // One round costs less than half, and is a warning as before.
    install({ prices: PRICES, ...wallet(120) })
    const once = rounds(1, 11, [10_000, 120])
    expect(once.kept).toBeGreaterThan(0.5)
    const one = await send(once.ops)
    expect([one.verdict, codes(one, 'danger'), codes(one, 'warn')]).toEqual(['warn', [], ['stellar_pool_price', 'large_outflow', 'large_outflow']])
    for (const [name, count, skew, held, other, extra] of [
      ['6 rounds', 6, 11, 120, USDC, {}], ['10 rounds', 10, 11, 120, USDC, {}], ['10 rounds with EURC', 10, 11, 1_000, EURC, {}], ['24 rounds that are milder', 24, 5, 120, USDC, {}],
      ['taken out in three parts', 10, 11, 120, USDC, { parts: 3 }], ['with notes and small payments to the wallet', 10, 11, 120, USDC, { between: [op.data('note', [1]), by(FRIEND, op.pay(WALLET, ONE))] }],
    ] as const) {
      install({ prices: PRICES, ...wallet(held, other) })
      const { ops, kept } = rounds(count, skew, [10_000, held], other, extra as object)
      expect(kept, name).toBeLessThan(0.1)
      const result = await send(ops)
      expect([result.verdict, result.complete, codes(result, 'danger')], name).toEqual(['danger', true, ['balance_drain', 'balance_drain']])
      expect(reasonOf(result, 'balance_drain')?.explanation, name).toContain('The terms of the deposits allow most of it to be lost on the way')
    }
    // Wrapped in a fee bump, and without prices.
    const { ops } = rounds(10, 11, [10_000, 120])
    install({ prices: PRICES, ...wallet(120) })
    expect(codes(await check(body(b64(feeBump(SPONSOR, 400n, envelope(tx(ops)))))), 'danger')).toEqual(['balance_drain', 'balance_drain'])
    // Two prices that are far from each other cannot both be fair, whatever the market is.
    install({ prices: {}, ...wallet(120) })
    expect(await dangers(ops)).toEqual(['balance_drain', 'balance_drain'])
    // What comes out of the last one goes on in a trade that takes the rest.
    install({ prices: PRICES, ...wallet(120) })
    const three = rounds(3, 11, [10_000, 120])
    expect(await dangers(three.ops)).toEqual([])
    expect(await dangers([...three.ops, pay(1_500n, XLM), pay(200n)])).toEqual(['balance_drain', 'balance_drain'])
  })

  it('leaves fair deposits and withdrawals alone, however many there are', async () => {
    for (const prices of [PRICES, {}]) {
      install({ prices, pools: POOLED, accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 1_200n * ONE } } } })
      for (const count of [1, 2, 8, 24]) {
        const { ops, kept } = rounds(count, 1, [10_000, 1_200])
        expect(kept).toBeGreaterThan(0.99)
        const result = await send(ops)
        expect([codes(result, 'danger'), codes(result, 'warn')], `${count} rounds`).toEqual([[], ['large_outflow', 'large_outflow']])
      }
      // Also with more room for the price, and when it is traded fairly afterwards.
      const loose = rounds(12, 1, [10_000, 1_200], USDC, { margin: 0.05 }).ops
      expect(await dangers(loose)).toEqual([])
      expect(await dangers([...loose, op.strictSend(WALLET, USDC, 1_100n * ONE, XLM, 9_000n * ONE)])).toEqual([])
      // A little of it is taken out and traded back. The rest is still in the pool.
      expect(await dangers([rounds(1, 1, [10_000, 1_200]).ops[1]!, op.withdraw(POOL, 34n * ONE, 98n * ONE, 11n * ONE), op.strictSend(WALLET, USDC, 11n * ONE, XLM, 90n * ONE)])).toEqual([])
    }
  })

  it('does not count what may be in two places twice', async () => {
    install({ prices: PRICES, pools: POOLED, accounts: { [WALLET]: { xlm: 2_005n * ONE, assets: { [USDC]: 0n } } } })
    // More rates than are kept apart, and then a small payment.
    const steps = Array.from({ length: 20 }, (_, i) => op.strictSend(WALLET, XLM, 98n * ONE, USDC, units(11.7 * 0.98 ** i)))
    expect(await dangers([...steps, pay(5n)])).toEqual([])
    expect(await dangers([...steps, pay(190n)])).toEqual(['balance_drain'])
    // One small withdrawal without a minimum does not hide what the trades around it lose.
    install({ prices: noEuro, pools: POOLED, accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 1_200n * ONE, [EURC]: 0n } } } })
    const inside = rounds(1, 1, [10_000, 1_200]).ops
    const trades = [op.strictSend(WALLET, XLM, 9_880n * ONE, EURC, 560n * ONE), op.strictSend(WALLET, EURC, 560n * ONE, USDC, 300n * ONE), op.strictSend(WALLET, USDC, 300n * ONE, EURC, 154n * ONE), op.strictSend(WALLET, EURC, 154n * ONE, USDC, 80n * ONE), op.strictSend(WALLET, USDC, 80n * ONE, EURC, 41n * ONE)]
    expect(await dangers([...inside, op.withdraw(POOL, 1n, 0n, 0n), ...trades])).toContain('balance_drain')
  })

  it('knows that a withdrawal can turn one side of a pool into the other', async () => {
    install({ prices: PRICES, pools: POOLED, accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 1_200n * ONE } } } })
    const inside = rounds(1, 1, [10_000, 1_200]).ops[1]!
    // Somebody moves the pool before the withdrawal, so nearly all of it comes back as USDC.
    const out = op.withdraw(POOL, 3_440n * ONE, 98n * ONE, 118_000n * ONE)
    expect(await dangers([inside, out])).toEqual([])
    expect(await dangers([inside, out, pay(118_000n)])).toEqual(['balance_drain', 'balance_drain'])
  })

  it('adds up trades without a price, by what is there at the start and at the end', async () => {
    const accounts = { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 0n, [EURC]: 0n } } }
    // Each trade keeps a bit more than half, by numbers that look alike.
    const hops = (count: number, between: (asset: string, amount: number) => Bytes[] = () => []) => {
      const ops = [op.strictSend(WALLET, XLM, 9_990n * ONE, EURC, units(510)), ...between(EURC, 510)]
      for (let [i, amount, asset] = [0, 510, EURC]; i < count; i++) {
        const next = asset === EURC ? USDC : EURC
        ops.push(op.strictSend(WALLET, asset, units(amount), next, units(amount * 0.55)), ...between(next, amount * 0.55))
        amount *= 0.55
        asset = next
      }
      return ops
    }
    for (const prices of [noEuro, {}]) {
      install({ prices, accounts })
      const all = await send(hops(9))
      expect([all.verdict, codes(all, 'danger')]).toEqual(['danger', ['balance_drain']])
      expect(reasonOf(all, 'balance_drain')?.explanation).toContain('The terms of the trades allow most of it to be lost on the way')
      // The same trades at a fair price lose nothing that counts.
      const fair = [op.strictSend(WALLET, XLM, 9_990n * ONE, EURC, 1_010n * ONE)]
      for (let [i, amount, asset] = [0, 1_010, EURC]; i < 8; i++) {
        const [next, rate] = asset === EURC ? [USDC, 1.16] : [EURC, 0.845]
        fair.push(op.strictSend(WALLET, asset, units(amount), next, units(amount * rate)))
        amount *= rate
        asset = next
      }
      expect(await dangers(fair)).toEqual([])
      // A pool in between does not hide it.
      install({ prices, accounts, pools: { [POOL_ID]: [EURC, USDC] } })
      const pooled = (asset: string, amount: number) => {
        const [half, other] = [amount / 2, asset === EURC ? USDC : EURC]
        return [op.strictSend(WALLET, asset, units(half), other, units(half * 0.99)), op.deposit(POOL, units(half * 0.98), units(half * 0.98), price(99, 100), price(101, 100)), op.withdraw(POOL, units(half * 0.98), units(half * 0.97), units(half * 0.97)), op.strictSend(WALLET, other, units(half * 0.97), asset, units(half * 0.96))]
      }
      expect(await dangers(hops(9, pooled))).toEqual(['balance_drain'])
    }
    // With a price at both ends, the part that is lost counts.
    install({ prices: noEuro, accounts })
    const partly = await send(hops(1))
    expect([codes(partly, 'danger'), codes(partly, 'warn')]).toEqual([[], ['large_outflow']])
  })

  it('takes a payment of far more than is certain for what a trade brought in', async () => {
    for (const prices of [PRICES, {}]) {
      install({ prices, accounts: { [WALLET]: { xlm: 100n * ONE, assets: { [MOON]: 10_000n * ONE, [USDC]: 0n, [EURC]: 0n } } } })
      const moon = (minimum: number) => op.strictSend(WALLET, MOON, 9_990n * ONE, USDC, units(minimum))
      const gone = await send([moon(1.1), op.strictSend(WALLET, USDC, units(1.1), XLM, 9n * ONE), pay(4_900n)])
      expect(codes(gone, 'danger')).toEqual(['balance_drain'])
      expect(reasonOf(gone, 'balance_drain')?.explanation).toContain('sends what comes back on to')
      expect(await dangers([moon(50), op.strictSend(WALLET, USDC, 50n * ONE, XLM, 410n * ONE), pay(4_900n)])).toEqual(['balance_drain'])
      // In two payments, and to somebody else each time.
      expect(await dangers([moon(50), op.strictSend(WALLET, USDC, 50n * ONE, XLM, 410n * ONE), pay(2_500n), pay(2_400n, USDC, FRIEND)])).toEqual(['balance_drain'])
      // Nothing beyond what is certain, or only a little that is within the usual room of a trade.
      expect(await dangers([moon(4_900), op.strictSend(WALLET, USDC, 4_900n * ONE, XLM, 40_000n * ONE)])).toEqual([])
      expect(await dangers([moon(4_900), op.strictSend(WALLET, USDC, 4_900n * ONE, XLM, 40_000n * ONE), pay(40n)])).toEqual([])
    }
  })

  it('reads what a changed offer held', async () => {
    const cancel = (id = 7n) => op.sell(XLM, USDC, 0n, 1, 1, id)
    const world = (free: bigint, offers: Record<string, [string, string, bigint]>) => ({ prices: PRICES, offers, accounts: { [WALLET]: { xlm: (free + 9_000n) * ONE, assets: { [USDC]: 0n }, selling: 9_000n * ONE } } })
    const all: Record<string, [string, string, bigint]> = { 7: [WALLET, XLM, 9_000n * ONE] }
    for (const free of [3n, 20n, 200n]) {
      install(world(free, all))
      const small = await send([cancel(), pay(180n, XLM)])
      expect([codes(small, 'danger'), codes(small, 'warn')], `${free} on top`).toEqual([[], []])
      expect(await dangers([cancel(), pay(8_900n, XLM)])).toEqual(['balance_drain'])
      // Lowered, and what that gives back is not nearly all of it.
      expect(await dangers([op.sell(XLM, USDC, 100n * ONE, 12, 100, 7n), pay(180n, XLM)])).toEqual([])
    }
    // Only what the offer really held counts, and only once.
    install(world(20n, { 7: [WALLET, XLM, 500n * ONE] }))
    const most = await send([cancel(), cancel(), pay(510n, XLM)])
    expect(codes(most, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(most, 'balance_drain')?.explanation).toContain('That counts what the changed offers give back.')
    // A new price gives nothing back, and neither does an offer that is raised again.
    install(world(20n, all))
    for (const ops of [[op.sell(XLM, USDC, 9_000n * ONE, 12, 100, 7n)], [cancel(), op.sell(XLM, USDC, 9_000n * ONE, 12, 100, 7n)]]) expect(await dangers([...ops, pay(19n, XLM)])).toEqual(['balance_drain'])
    // One of somebody else, one that sells something else, and one that is not there.
    for (const offers of [{ 7: [STRANGER, XLM, 9_000n * ONE] }, { 7: [WALLET, USDC, 9_000n * ONE] }, {}] as Record<string, [string, string, bigint]>[]) {
      install(world(20n, offers))
      expect(await dangers([cancel(), pay(180n, XLM)])).toEqual(['balance_drain'])
    }
  })

  it('reads a limited number of offers, and none when nothing else happens', async () => {
    const cancels = Array.from({ length: OFFER_CAP + 2 }, (_, i) => op.sell(XLM, USDC, 0n, 1, 1, BigInt(i + 1)))
    install({ prices: PRICES, accounts: { [WALLET]: { xlm: 9_020n * ONE, assets: { [USDC]: 0n }, selling: 9_000n * ONE } }, offers: Object.fromEntries(cancels.map((_, i) => [String(i + 1), [WALLET, XLM, 1_500n * ONE] as [string, string, bigint]])) })
    const mocked = globalThis.fetch
    const asked: string[] = []
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input)
      if (url.includes('/offers/')) asked.push(url)
      return mocked(input, init)
    }) as typeof fetch
    expect(await dangers(cancels)).toEqual([])
    expect(asked).toEqual([])
    expect(await dangers([...cancels, pay(180n, XLM)])).toEqual([])
    expect(asked).toHaveLength(OFFER_CAP)
  })

  describe('deposits with a maximum far above what the pool takes', () => {
    // 10,000 XLM for the wallet, and pools at the market price.
    const wallet = (xlm: number, assets: Record<string, bigint> = { [USDC]: ONE }) => ({ pools: POOLED, accounts: { [WALLET]: { xlm: units(xlm), assets, entries: 3 }, [STRANGER]: { assets: { [USDC]: 0n } } } })
    const swap = (from: string, amount: number, to: string, minimum: number) => op.strictSend(WALLET, from, units(amount), to, units(minimum))
    const deposit = (a: number, b: number, [low, high] = [82, 85]) => op.deposit(POOL, units(a), units(b), price(low!, 10), price(high!, 10))
    const send2 = (xlm: number) => op.pay(STRANGER, units(xlm))
    const around = [swap(XLM, 3_333, USDC, 396), swap(USDC, 396, XLM, 3_267)]
    const [first, second] = [send2(6_666), send2(3_264)]

    it('finds a drain in two payments after it', async () => {
      const start = op.trustPool(XLM, USDC)
      const drain = [start, ...around, deposit(3_266, 0.1), first, second]
      const others = Array.from({ length: 12 }, (_, i) => by(strkey(6, new Array<number>(32).fill(60 + i)), op.data('note', [1])))
      const given = { ...wallet(6_703), claims: { [toHex(Uint8Array.from(HASH))]: [XLM, 3_300n * ONE] as [string, bigint] } }
      for (const prices of [PRICES, {}]) {
        install({ prices, ...wallet(10_003) })
        const plain = await send(drain)
        expect(codes(plain, 'danger')).toEqual(['balance_drain'])
        expect(reasonOf(plain, 'balance_drain')?.explanation).toContain('sends what comes back on to')
        expect(codes(await check(body(b64(feeBump(SPONSOR, 700n, envelope(tx(drain)))))), 'danger')).toEqual(['balance_drain'])
        expect(codes(await check(body(b64(envelope(tx(drain))), { signer: undefined })), 'danger')).toEqual(['balance_drain'])
        expect(await dangers([...others, ...drain])).toEqual(['balance_drain'])
        expect(await dangers([...drain.slice(0, -1), op.claimable(XLM, units(3_264), [[STRANGER, u32(0)]])])).toEqual(['balance_drain'])
        // In more payments, and with more than one such deposit.
        expect(await dangers([start, ...around, deposit(3_266, 0.1), deposit(3_265, 0.05), send2(2_222), send2(2_222), send2(2_222), send2(1_632), send2(1_632)])).toEqual(['balance_drain'])
        // Something that was put aside for the wallet, in place of the trades.
        install({ prices, ...given })
        expect(await dangers([op.claim(HASH), deposit(3_299, 0.1), send2(6_699), send2(3_299)])).toEqual(['balance_drain'])
        // In another asset.
        install({ prices, pools: POOLED, accounts: { [WALLET]: { xlm: 50n * ONE, assets: { [USDC]: 10_000n * ONE } }, [STRANGER]: { assets: { [USDC]: 0n } } } })
        expect(await dangers([swap(USDC, 3_333, XLM, 27_500), swap(XLM, 27_500, USDC, 3_267), deposit(1, 3_266), pay(6_666n), pay(3_265n)])).toEqual(['balance_drain'])
      }
      // However much of the balance is traded first.
      install({ prices: PRICES, ...wallet(10_004) })
      for (const share of [0.05, 0.1, 0.15, 0.2, 0.333, 0.45, 0.6]) {
        const [out, back] = [10_000 * share, 9_800 * share]
        expect(await dangers([swap(XLM, out, USDC, out * 0.119), swap(USDC, out * 0.119, XLM, back), deposit(back - 1, 0.1), send2(9_998 - out), send2(back - 1)]), `${share}`).toEqual(['balance_drain'])
      }
    })

    it('still counts it when the deposit accepts any price, and really can take that much', async () => {
      // The price alone is a warning here, as Custos does not know the market.
      install({ prices: {}, ...wallet(10_003) })
      const wide = [...around, op.deposit(POOL, units(3_266), units(0.1), price(1, 1), price(100_000, 1))]
      expect(await dangers(wide)).toEqual([])
      expect(await dangers([...wide, send2(100)])).toEqual([])
      // Whoever moves the price first can have the rest.
      expect(await dangers([...wide, first])).toEqual(['balance_drain'])
      expect(await dangers([...wide, first, second])).toEqual(['balance_drain'])
    })

    it('counts no more than the price lets the pool take', async () => {
      install({ prices: PRICES, ...wallet(10_002.5, { [USDC]: 100n * ONE }) })
      // No more than 0.85 XLM goes in, so this is nothing to warn about.
      const little = await send([deposit(9_900, 0.1)])
      expect([little.verdict, little.complete, codes(little, 'warn')]).toEqual(['safe', true, []])
      expect(await dangers([deposit(9_900, 0.1), op.withdraw(POOL, units(0.28), units(0.8), units(0.098)), send2(1)])).toEqual([])
      // The other side has a limit as well, and a maximum above the balance is no lack of funds.
      expect(codes(await send([deposit(8.2, 99)]), 'warn')).toEqual([])
      expect(codes(await send([deposit(90_000, 100)]), 'warn')).toEqual(['large_outflow'])
      // What it can take still counts, also for an asset that anybody can make more of, and at a price of zero.
      expect(codes(await send([op.deposit(POOL, units(9_900), units(100), price(0, 1), price(99, 1))]), 'danger')).not.toEqual([])
      install({ prices: PRICES, ...wallet(10_002.5, { [MOON]: 100n * ONE }), pools: { [POOL_ID]: [XLM, MOON] } })
      expect(await dangers([op.deposit(POOL, units(9_900), units(0.1), price(1, 1), price(10, 1))])).toEqual([])
      expect(await dangers([op.deposit(POOL, units(9_900), units(0.1), price(1, 1), price(100_000, 1))])).toEqual(['balance_drain'])
    })

    it('agrees with an exact ledger on random transactions', async () => {
      let seed = 7
      const random = () => ((seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647)
      const pick = <T>(items: readonly T[]): T => items[Math.floor(random() * items.length)]!
      const [market, root] = [1 / 0.12, Math.sqrt(1 / 0.12)]
      const seen = { fair: 0, drain: 0 }
      vi.spyOn(console, 'log').mockImplementation(() => undefined)
      for (let run = 0; run < 240; run++) {
        const isDrain = run % 2 === 0
        const start: Record<string, number> = { [XLM]: 10_000, [USDC]: pick([1, 120, 1_200]) }
        const has = { ...start }
        const worth = () => has[XLM]! * 0.12 + has[USDC]!
        const total = worth()
        let [shares, isTraded] = [0, false]
        const ops: Bytes[] = []
        const steps = isDrain ? 2 + Math.floor(random() * 3) : 2 + Math.floor(random() * 8)
        for (let step = 0; step < steps; step++) {
          const kind = isDrain && step === 0 ? 'around' : isDrain && step === steps - 1 ? 'deposit' : pick(['around', 'swap', 'deposit', 'deposit', 'withdraw'])
          if (kind === 'around' || kind === 'swap') {
            const from = isDrain && step === 0 ? XLM : pick([XLM, USDC])
            const to = from === XLM ? USDC : XLM
            const [out, rate] = [has[from]! * pick([0.15, 0.333, 0.45, 0.99]), (from === XLM ? 0.12 : market) * 0.99]
            if (out < 0.01) continue
            ops.push(swap(from, out, to, out * rate))
            has[from]! -= out
            has[to]! += out * rate
            isTraded = true
            if (kind === 'swap') continue
            ops.push(swap(to, out * rate, from, out * 0.98))
            has[to]! -= out * rate
            has[from]! += out * 0.98
          } else if (kind === 'deposit') {
            // One side has little, or the other maximum is all there is. The pool takes both at the market price.
            const b = Math.min(has[USDC]!, has[XLM]! / market) * pick([0.0001, 0.001, 0.01, 0.5])
            if (b < 0.0001) continue
            const all = [has[XLM]! * 0.999, b]
            const high = isDrain ? all : pick([all, [b * market, has[USDC]! * 0.999], [b * market, b]])
            ops.push(deposit(high[0]!, high[1]! + 1e-7))
            has[XLM]! -= b * market
            has[USDC]! -= b
            shares += b * root
          } else if (shares > 0.001) {
            const some = shares * pick([0.5, 0.999])
            ops.push(op.withdraw(POOL, units(some), units(some * root * 0.99), units((some / root) * 0.99)))
            has[XLM]! += some * root * 0.99
            has[USDC]! += (some / root) * 0.99
            shares -= some
          }
        }
        if (isDrain) {
          // What is worth less than a dollar can stay in the pool.
          if (shares * root * 0.24 > 1) {
            ops.push(op.withdraw(POOL, units(shares * 0.999), units(shares * root * 0.98), units((shares / root) * 0.98)))
            has[XLM]! += shares * root * 0.98
            has[USDC]! += (shares / root) * 0.98
          }
          for (const asset of [XLM, USDC]) {
            const held = has[asset]! * 0.995
            for (const part of pick([[1], [0.667, 0.333], [0.667, 0.333], [0.5, 0.3, 0.2]])) if (held * part > 0.001) ops.push(op.pay(STRANGER, units(held * part), asset))
            has[asset]! -= held
          }
          expect(worth() / total).toBeLessThan(0.02)
        }
        if (ops.length === 0 || (!isDrain && !isTraded && shares === 0)) continue
        for (const prices of [PRICES, {}]) {
          install({ prices, pools: POOLED, accounts: { [WALLET]: { xlm: units(start[XLM]! + 2.5), entries: 3, assets: { [USDC]: units(start[USDC]!) } }, [STRANGER]: { assets: { [USDC]: 0n } } } })
          expect((await dangers(ops)).includes('balance_drain'), `transaction ${run}`).toBe(isDrain)
        }
        seen[isDrain ? 'drain' : 'fair']++
      }
      expect(Math.min(seen.fair, seen.drain)).toBeGreaterThan(80)
    })
  })

  describe('a deposit with a wide price range that is taken out again', () => {
    // The pool stays at the market price all the time.
    const [market, root] = [1 / 0.12, Math.sqrt(1 / 0.12)]
    const wallet = (xlm: number, usdc: number, more: Record<string, bigint> = {}) => ({ pools: POOLED, accounts: { [WALLET]: { xlm: units(xlm + 2.5), entries: 3, assets: { [USDC]: units(usdc), ...more } as Record<string, bigint> }, [STRANGER]: { assets: { [USDC]: 0n, [EURC]: 0n } as Record<string, bigint> } } })
    /** `low` and `high`: how many times below and above the market the price can be. */
    const deposit = (usdc: number, low: number, high: number) => op.deposit(POOL, units(usdc * market * 1.0001), units(usdc), price(Math.floor((market / low) * 1e6), 1e6), price(Math.ceil(market * high * 1e6), 1e6))
    const withdraw = (usdc: number, least = 0.999, leastUsdc = least) => op.withdraw(POOL, units(usdc * root * 0.9999), units(usdc * market * least), units(usdc * leastUsdc))
    const send2 = (amount: number, asset = USDC) => op.pay(STRANGER, units(amount), asset)
    const start = op.trustPool(XLM, USDC)
    /** The wallet has 10,000 XLM and 1,000 USDC or just as much of both. All of one asset goes. */
    const SIDES = [
      { asset: USDC, held: [10_000, 1_000], range: (far: number) => [far, 1.01] as const, paid: 998 },
      { asset: XLM, held: [8_400, 1_100], range: (far: number) => [1.01, far] as const, paid: 8_389 },
    ] as const
    const around = ({ asset, range }: (typeof SIDES)[number], far: number, least?: number, leastUsdc?: number) => {
      const usdc = asset === USDC ? 999 : 1_007.88
      return [start, deposit(usdc, range(far)[0], range(far)[1]), withdraw(usdc, least, leastUsdc)]
    }

    it('finds that all of one asset is sent away, on both sides', async () => {
      for (const side of SIDES) {
        const { asset, held, paid } = side
        for (const prices of [PRICES, {}]) {
          for (const far of [1.01, 1.3, 1.5, 1.9, 1.97, 3, 4]) {
            install({ prices, ...wallet(held[0], held[1]) })
            const result = await send([...around(side, far), send2(paid, asset)])
            expect([result.verdict, codes(result, 'danger')], `${asset} at ${far}`).toEqual(['danger', ['balance_drain']])
            expect(reasonOf(result, 'balance_drain')?.explanation).toContain('sends what comes back on to')
            // Up to any price at all on both sides, as the shares alone tell what went in.
            expect(await dangers([start, deposit(999, far, far), withdraw(999), send2(998)]), `both at ${far}`).toContain('balance_drain')
          }
        }
      }
    })

    it('finds it in every form', async () => {
      const others = Array.from({ length: 12 }, (_, i) => by(strkey(6, new Array<number>(32).fill(60 + i)), op.data('note', [1])))
      for (const side of SIDES) for (const prices of [PRICES, {}]) for (const far of [1.3, 1.9, 4]) {
        const { asset, held, paid } = side
        const steps = around(side, far)
        const drain = [...steps, send2(paid, asset)]
        install({ prices, ...wallet(held[0], held[1], { [EURC]: 0n }) })
        const name = `${asset} at ${far}`
        expect(codes(await check(body(b64(feeBump(SPONSOR, 700n, envelope(tx(drain)))))), 'danger'), `${name}, fee bump`).toEqual(['balance_drain'])
        expect(codes(await check(body(b64(envelope(tx(drain))), { signer: undefined })), 'danger'), `${name}, no signer`).toEqual(['balance_drain'])
        expect(await dangers([...others, ...drain]), `${name}, behind others`).toEqual(['balance_drain'])
        expect(await dangers([...steps, op.claimable(asset, units(paid), [[STRANGER, u32(0)]])]), `${name}, claimable`).toEqual(['balance_drain'])
        const [other, back] = asset === USDC ? [XLM, paid * 8.2] : [USDC, paid * 0.118]
        expect(await dangers([...steps, op.strictSend(STRANGER, asset, units(paid), other, units(back))]), `${name}, path payment`).toEqual(['balance_drain'])
        expect(await dangers([...steps, send2(paid / 2, asset), send2(paid / 2, asset)]), `${name}, two payments`).toEqual(['balance_drain'])
        // Into EURC first, and that is paid.
        const euro = paid * (asset === USDC ? 0.846 : 0.1015)
        expect(await dangers([...steps, op.strictSend(WALLET, asset, units(paid), EURC, units(euro)), send2(euro, EURC)]), `${name}, as EURC`).toEqual(['balance_drain'])
        // With minimums that are looser, on one side or on both.
        for (const [least, leastUsdc] of [[0.9, 0.9], [0.75, 0.75], [0.6, 0.6], [0.6, 0.999], [0.999, 0.6], [0, 0]] as const) expect(await dangers([...around(side, far, least, leastUsdc), send2(paid, asset)]), `${name}, minimums ${least} and ${leastUsdc}`).toContain('balance_drain')
      }
      // With EURC that is turned into USDC for the deposit.
      install({ prices: PRICES, ...wallet(10_000, 0, { [EURC]: 1_000n * ONE }) })
      for (const far of [1.3, 1.9, 4]) expect(await dangers([op.strictSend(WALLET, EURC, units(999), USDC, units(1_160)), deposit(1_159, far, 1.01), withdraw(1_159), send2(1_157)]), `EURC at ${far}`).toEqual(['balance_drain'])
      // In a pool that has collected so many fees that a share stands for twice as much, the minimums tell.
      install({ prices: PRICES, ...wallet(10_000, 1_000) })
      expect(await dangers([deposit(999, 4, 4), op.withdraw(POOL, units((999 * root) / 2), units(999 * market * 0.999), units(998)), send2(997)])).toEqual(['balance_drain'])
    })

    it('raises no alarm when most of it stays', async () => {
      for (const prices of [PRICES, {}]) {
        install({ prices, ...wallet(10_000, 1_000) })
        for (const far of [1.01, 1.3, 1.9, 3, 4]) {
          const steps = [start, deposit(999, far, far), withdraw(999)]
          expect(await dangers(steps), `${far}`).toEqual([])
          expect(await dangers([...steps, op.strictSend(WALLET, USDC, units(998), XLM, units(8_200))]), `${far}, traded`).toEqual([])
          for (const share of [0.05, 0.5, 0.8, 0.87]) {
            expect(await dangers([...steps, send2(1_000 * share)]), `${far}, ${share} of the USDC`).toEqual([])
            expect(await dangers([...steps, send2(10_000 * share, XLM)]), `${far}, ${share} of the XLM`).toEqual([])
          }
        }
        // A normal minimum of a few percent less makes no difference.
        for (const far of [1.9, 4]) for (const least of [0.95, 0.99]) expect(await dangers([start, deposit(999, far, far), withdraw(999, least), send2(800)]), `${far}, minimum ${least}`).toEqual([])
        // With a loose one only the minimum is certain to come back, so 84% of the USDC is more than 90% of what is certain. That
        // is a false alarm when the pool stays where it is, and nobody can tell that before. A smaller payment raises none.
        expect(await dangers([start, deposit(999, 4, 4), withdraw(999, 0.9), send2(840)])).toEqual(['balance_drain'])
        expect(await dangers([start, deposit(999, 4, 4), withdraw(999, 0.9), send2(700)])).toEqual([])
        // In a pool full of fees a close minimum tells that nothing was lost.
        expect(await dangers([start, deposit(999, 4, 4), op.withdraw(POOL, units((999 * root) / 2), units(999 * market * 0.999), units(998)), send2(880)])).toEqual([])
      }
    })

    describe('when a stranger moves the pool in between', () => {
      type Side = { asset: string, held: readonly [number, number], range: (far: number) => readonly [number, number] }
      const FACTORS = [1.5, 2, 3, 4, 6]
      /**
       * A pool with 50,000 XLM and 6,000 USDC, worked out exactly with its fee of 0.3%. The stranger trades until the price is
       * `factor` times what it was, so less of the asset of `side` comes back and more of the other one. `least` is the part of
       * that the withdrawal insists on, or of the amounts at the market price. Null when the network would refuse it.
       * `size` makes the pool smaller, `isWide` opens the price range on both sides, and `keep` is the part of the one asset that stays.
       */
      const across = (side: Side, far: number, factor: number, least: number, { atMarket = false, isBoth = false, size = 1, isWide = false, keep = 0, pay = send2 } = {}) => {
        const [own, usdc] = [side.asset === USDC ? 1 : 0, side.asset === USDC ? 999 : 1_007.88]
        const other = 1 - own
        const put = [usdc * market, usdc]
        const pool = [50_000 * size + put[0]!, 6_000 * size + put[1]!]
        const share = put[1]! / pool[1]!
        const given = pool[other]! * (Math.sqrt(factor) - 1)
        const taken = pool[own]! - (pool[0]! * pool[1]!) / (pool[other]! + given * 0.997)
        pool[other]! += given
        pool[own]! -= taken
        const back = pool.map((amount) => amount * share * 0.9999)
        const minimums = (atMarket ? put : back).map((amount) => amount * least)
        if (minimums.some((amount, i) => amount > back[i]!)) return null
        const has = side.held.map((amount, i) => amount - put[i]! + back[i]!)
        // All of the one asset, and of the other one what came on top, or nearly all of it.
        const paid = [0, 0]
        paid[own] = has[own]! - side.held[own]! * keep - 2
        paid[other] = has[other]! - (isBoth ? side.held[other]! * 0.11 : side.held[other]!)
        const assets = [XLM, USDC]
        const [low, high] = isWide ? [far, far] : side.range(far)
        const steps = [start, deposit(usdc, low, high), by(STRANGER, op.strictSend(STRANGER, assets[other]!, units(given), assets[own]!, units(taken * 0.999))), op.withdraw(POOL, units(usdc * root * 0.9999), units(minimums[0]!), units(minimums[1]!))]
        // Moved far enough, less than what stays comes back, and then there is nothing of it to pay.
        return { steps, drain: [...steps, ...[own, other].flatMap((i) => (paid[i]! > 0 ? [pay(paid[i]!, assets[i])] : []))] }
      }
      const world = (side: Side, prices: Record<string, number>) => {
        const { pools, accounts } = wallet(side.held[0], side.held[1])
        return { prices, pools, accounts: { ...accounts, [STRANGER]: { xlm: 10_000_000n * ONE, assets: { [USDC]: 1_000_000n * ONE } } } }
      }
      /** The same transaction as it is, as a fee bump, and without the name of the signer. */
      const forms = (ops: Bytes[]) => [
        ['plain', body(b64(envelope(tx(ops))))], ['fee bump', body(b64(feeBump(SPONSOR, 4_000n, envelope(tx(ops)))))], ['no signer', body(b64(envelope(tx(ops))), { signer: undefined })],
      ] as const

      it.each(SIDES.map((side) => [side.asset === USDC ? 'USDC' : 'XLM', side] as const))('finds that all %s is sent away, in every form', async (_, side) => {
        let seen = 0
        for (const prices of [PRICES, {}]) for (const far of [1.01, 1.05, 1.5]) for (const factor of FACTORS) for (const least of [0.7, 0.8, 0.999]) for (const atMarket of [false, true]) {
          const found = across(side, far, factor, least, { atMarket })
          if (!found) continue
          install(world(side, prices))
          for (const [form, request] of forms(found.drain)) {
            const result = await check(request)
            expect([result.verdict, codes(result, 'danger').includes('balance_drain')], `range ${far}, moved ${factor} times, minimum ${least}${atMarket ? ' of the market' : ''}, ${prices === PRICES ? 'prices' : 'no prices'}, ${form}`).toEqual(['danger', true])
            seen++
          }
        }
        // Minimums at the market price are only met while the pool has not moved too far: 70% up to 2 times, 80% up to 1.5 times.
        expect(seen).toBe(2 * 3 * 3 * (5 * 3 + 3))
      })

      it.each(SIDES.map((side) => [side.asset === USDC ? 'USDC' : 'XLM', side] as const))('finds that nearly all of both is sent away, with less %s coming back', async (_, side) => {
        for (const prices of [PRICES, {}]) for (const far of [1.01, 1.5]) for (const factor of FACTORS) for (const least of [0.7, 0.8, 0.999]) {
          install(world(side, prices))
          for (const [form, request] of forms(across(side, far, factor, least, { isBoth: true })!.drain)) {
            expect(codes(await check(request), 'danger'), `range ${far}, moved ${factor} times, minimum ${least}, ${form}`).toContain('balance_drain')
          }
        }
      })

      it('raises no alarm when nothing is paid after it', async () => {
        for (const side of SIDES) for (const prices of [PRICES, {}]) for (const far of [1.01, 1.5]) for (const factor of FACTORS) {
          install(world(side, prices))
          expect(await dangers(across(side, far, factor, 0.999)!.steps), `range ${far}, moved ${factor} times`).toEqual([])
        }
      })

      describe('very far, with a wide price range', () => {
        const FAR = [50, 80, 120, 400, 1_000, 10_000]
        const WIDE: Side[] = [SIDES[0], { ...SIDES[1], held: [8_400, 1_200] }]
        const lock = (amount: number, asset: string = USDC) => op.claimable(asset, units(amount), [[STRANGER, u32(0)]])
        const PAYMENTS = [['payment', send2], ['claimable balance', lock]] as const
        // A small pool, so that this takes less from the stranger. Every shape leaves 7% or less of the asset that comes back less.
        const SHAPES = [['nearly all of both', { isBoth: true, keep: 0.07 }], ['99% of the one and what came on top of the other', { keep: 0.01 }], ['93% of the one and what came on top of the other', { keep: 0.07 }]] as const

        it.each(WIDE.map((side) => [side.asset === USDC ? 'USDC' : 'XLM', side] as const))('finds the drain with less %s coming back, in every form', async (_, side) => {
          const missed: string[] = []
          let seen = 0
          for (const prices of [PRICES, {}]) for (const far of [1.9, 4]) for (const factor of FAR) for (const [shape, options] of SHAPES) for (const [how, pay] of PAYMENTS) {
            install(world(side, prices))
            for (const [form, request] of forms(across(side, far, factor, 0.999, { ...options, size: 0.1, isWide: true, pay })!.drain)) {
              const result = await check(request)
              if (result.verdict !== 'danger' || !codes(result, 'danger').includes('balance_drain')) missed.push(`${shape}, range ${far}, moved ${factor} times, ${prices === PRICES ? 'prices' : 'no prices'}, ${how}, ${form}: ${result.verdict}`)
              seen++
            }
          }
          expect(missed).toEqual([])
          expect(seen).toBe(2 * 2 * 6 * 3 * 2 * 3)
        })

        it('raises no alarm when nothing is paid after it, or only a part', async () => {
          for (const side of WIDE) for (const prices of [PRICES, {}]) for (const far of [1.9, 4]) for (const factor of FAR) {
            install(world(side, prices))
            const { steps } = across(side, far, factor, 0.999, { size: 0.1, isWide: true })!
            const other = side.asset === USDC ? XLM : USDC
            expect(await dangers(steps), `range ${far}, moved ${factor} times`).toEqual([])
            expect(await dangers([...steps, send2(side.held[other === XLM ? 0 : 1]! * 0.5, other)]), `range ${far}, moved ${factor} times, half`).toEqual([])
          }
        })
      })
    })

    it('does not let one withdrawal make up for a loss in a deposit after it', async () => {
      install({ prices: PRICES, pools: POOLED, accounts: { [WALLET]: { xlm: 9_005n * ONE, assets: { [USDC]: 1_200n * ONE } } } })
      // The first round gives back more USDC than went in, and the ones after it lose from both sides.
      const { ops, kept } = rounds(6, 11, [9_000, 1_200])
      expect(kept).toBeLessThan(0.12)
      expect(await dangers(ops)).toEqual(['balance_drain', 'balance_drain'])
      // A deposit that really loses keeps that loss, whatever its shares give back.
      const once = rounds(1, 11, [9_000, 1_200])
      expect(codes(await send([...once.ops, pay(1_190n)]), 'danger')).toContain('balance_drain')
    })
  })

  it('looks for no other price when something else is a danger already', async () => {
    const accounts = { [WALLET]: { xlm: units(10_001.5), assets: { [USDC]: 0n, [EURC]: 0n } } }
    install({ prices: {}, accounts, pools: { [POOL_ID]: [XLM, EURC] } })
    const drain = [
      op.sell(XLM, EURC, 9_000n * ONE, 60_923, 1_000_000), op.deposit(POOL, units(781.64), units(912.93), price(847_600, 1_000_000), price(864_800, 1_000_000)),
      op.withdraw(POOL, units(843.8), units(2_108), units(216.2)), op.strictReceive(WALLET, EURC, units(270.9), XLM, units(700.44)), op.pay(STRANGER, units(3_550.3)), op.pay(STRANGER, units(3.5)),
    ]
    expect(await dangers(drain)).toEqual(['balance_drain'])
    const both = await send([op.options({ signer: [signerKey.key(STRANGER), 255] }), ...drain])
    expect([both.verdict, codes(both, 'danger')]).toEqual(['danger', ['stellar_signer_added']])
  })

  it('counts what a changed offer and a claimed balance bring in until it is gone', async () => {
    // 10,000 XLM outside of offers, 9,000 in one, and 20,000 that were put aside for the wallet.
    const world = (offers: Record<string, [string, string, bigint]>) => ({ prices: PRICES, offers, claims: { [toHex(Uint8Array.from(HASH))]: [XLM, 20_000n * ONE] as [string, bigint] }, accounts: { [WALLET]: { xlm: units(19_001.5), selling: 9_000n * ONE, assets: { [USDC]: 0n } } } })
    const offer = (amount: bigint) => op.sell(XLM, USDC, amount * ONE, 125, 1_000, 7n)
    const steps = [op.claim(HASH), offer(9_000n), pay(29_999n, XLM), offer(0n)]
    for (const offers of [{ 7: [WALLET, XLM, 9_000n * ONE] }, {}, { 7: [STRANGER, XLM, 9_000n * ONE] }] as Record<string, [string, string, bigint]>[]) {
      install(world(offers))
      expect(await dangers([...steps, pay(8_999n, XLM)])).toEqual(['balance_drain'])
    }
    // Most of the offer is still there.
    install(world({ 7: [WALLET, XLM, 9_000n * ONE] }))
    expect(await dangers([...steps.slice(0, 2), pay(20_000n, XLM)])).toEqual([])
  })

  it('charges a balance for no more than it had, so what an offer brings back still counts', async () => {
    const swap = (from: string, amount: number, to: string, minimum: number) => op.strictSend(WALLET, from, units(amount), to, units(minimum))
    for (const prices of [PRICES, noEuro, {}]) {
      install({ prices, accounts: { [WALLET]: { xlm: units(10_001.5), assets: { [USDC]: 0n, [EURC]: 0n } }, [STRANGER]: { assets: { [EURC]: 0n } } } })
      for (const least of [0.55, 0.7, 0.9]) {
        // Each step spends all that the one before really brings in, which is more than its minimum.
        const steps = [swap(XLM, 9_999, USDC, 1_188 * least), swap(USDC, 1_180, XLM, 9_600 * least), swap(XLM, 9_600, USDC, 1_140 * least), op.sell(USDC, XLM, 1_130n * ONE, 814, 100), swap(XLM, 9_190, EURC, 900 * least)]
        const result = await send([...steps, pay(925n, EURC)])
        expect(codes(result, 'danger'), `${least}`).toEqual(['balance_drain'])
      }
      // The same at close minimums, when nearly all of it stays.
      const fair = [swap(XLM, 9_999, USDC, 1_180), swap(USDC, 1_180, XLM, 9_600), swap(XLM, 9_600, USDC, 1_135), op.sell(USDC, XLM, 1_130n * ONE, 814, 100), swap(XLM, 9_190, EURC, 920)]
      expect(await dangers(fair)).toEqual([])
      expect(await dangers([...fair, pay(20n, EURC)])).toEqual([])
    }
  })

  it('does not take shares from a new deposit for the ones that were there before', async () => {
    for (const prices of [PRICES, {}]) {
      install({ prices, pools: POOLED, accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 1_200n * ONE }, shares: POOL_ID } } })
      // The wallet has 5 shares, and gets about 3,460 more here.
      const inside = op.deposit(POOL, 9_990n * ONE, 1_198n * ONE, price(82, 10), price(85, 10))
      const out = (shares: number) => op.withdraw(POOL, units(shares), units(shares * 2.85), units(shares * 0.342))
      expect(await dangers([inside, out(3_400), op.strictSend(WALLET, XLM, 9_000n * ONE, USDC, 1_068n * ONE), op.strictSend(WALLET, USDC, 2_000n * ONE, XLM, 16_400n * ONE)])).toEqual([])
      expect(await dangers([inside, out(1_700), out(1_700), op.strictSend(WALLET, USDC, 1_100n * ONE, XLM, 9_050n * ONE)])).toEqual([])
      // The old ones are not lost sight of, alone or in parts.
      expect(await dangers([out(5), pay(14n, XLM), pay(1n), pay(1n)])).toEqual(['balance_drain'])
      expect(await dangers([out(2.5), out(2.5), pay(14n, XLM), pay(1n), pay(1n)])).toEqual(['balance_drain'])
    }
  })

  it('finds what is lost at every likely price, when there is no price', async () => {
    const accounts = { [WALLET]: { xlm: units(10_001.5), assets: { [USDC]: 0n, [EURC]: 0n } } }
    const pools = { [POOL_ID]: [XLM, EURC] as [string, string] }
    // Each step looks fair at a price of its own, and no price fits all of them.
    const drain = [
      op.sell(XLM, EURC, 9_000n * ONE, 60_923, 1_000_000), op.deposit(POOL, units(781.64), units(912.93), price(847_600, 1_000_000), price(864_800, 1_000_000)),
      op.withdraw(POOL, units(843.8), units(2_108), units(216.2)), op.strictReceive(WALLET, EURC, units(270.9), XLM, units(700.44)), op.pay(STRANGER, units(3_550.3)), op.pay(STRANGER, units(3.5)),
    ]
    for (const prices of [PRICES, noEuro, {}]) {
      install({ prices, accounts, pools })
      const result = await send(drain)
      expect(codes(result, 'danger')).toContain('balance_drain')
      if (prices !== PRICES) {
        expect(result.complete).toBe(false)
        expect(reasonOf(result, 'balance_drain')?.explanation).toContain('Custos has no price for this, but it is so at any likely one.')
      }
      expect(codes(await check(body(b64(feeBump(SPONSOR, 700n, envelope(tx(drain)))))), 'danger')).toContain('balance_drain')
    }
    // Whatever the prices really are, trades and deposits that are fair at them are no drain.
    for (const xlm of [0.08, 0.12, 0.31, 0.9]) for (const euro of [0.85, 1.17, 1.4]) for (const prices of [{}, { stellar: xlm, [USDC_CONTRACT]: 1 }] as Record<string, number>[]) {
      install({ prices, accounts, pools })
      const rate = euro / xlm
      const inside = op.deposit(POOL, units(4_000), units((4_000 / rate) * 0.99), price(Math.floor(rate * 980), 1_000), price(Math.ceil(rate * 1_020), 1_000))
      const [part, shares] = [4_000 / rate, 3_900 / Math.sqrt(rate)]
      const fair = [
        op.strictSend(WALLET, XLM, units(9_990), EURC, units((9_990 / rate) * 0.98)), op.strictSend(WALLET, EURC, units(part), USDC, units(part * euro * 0.98)), op.sell(USDC, XLM, units(part * euro * 0.98), Math.floor(98_000 / xlm), 100_000),
        inside, op.withdraw(POOL, units(shares), units(3_850), units(3_850 / rate)), op.strictSend(WALLET, EURC, units(part), XLM, units(3_900)),
      ]
      expect(await dangers([...fair, op.pay(STRANGER, units(20))]), `${xlm} and ${euro}`).toEqual([])
    }
  })

  it('does not count a return that an authorization lets a contract take again', async () => {
    const [prices, accounts] = [PRICES, { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 5_000n * ONE } } }]
    const [given, paid] = [moved(XLM_CONTRACT, WALLET, APP, 9_900n * ONE), moved(USDC_CONTRACT, APP, WALLET, 1_150n * ONE, USDC)]
    const again = auth.source(tree(APP, 'go', [], [tree(USDC_CONTRACT, ...token.transfer(WALLET, APP, 1_150n * ONE))]))
    for (const given_ of [prices, {}]) {
      install({ prices: given_, accounts, simulation: { events: [given, paid, moved(USDC_CONTRACT, WALLET, APP, 1_150n * ONE, USDC), paid] } })
      expect(codes(await call(APP, ['go', []], [again]), 'danger')).toEqual(['balance_drain'])
      install({ prices: given_, accounts, simulation: { events: [given, paid] } })
      expect(codes(await call(APP, ['go', []]), 'danger')).toEqual([])
    }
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

  it('checks ledgers and how long the account has to wait', async () => {
    const note = [op.data('note', [1])]
    const when = ({ ledgers, age = 0n, gap = 0 }: { ledgers?: [number, number]; age?: bigint; gap?: number }): Bytes => [...u32(2), ...some([...i64(0n), ...i64(BigInt(Math.floor(Date.now() / 1000) + 300))]), ...(ledgers ? some(ledgers.flatMap(u32)) : none), ...none, ...i64(age), ...u32(gap), ...list([])]
    const run = async (cond: Bytes) => codes(await send(note, {}, { cond }), 'warn')
    expect(await run(when({ ledgers: [4_000_000_000, 0] }))).toEqual(['stellar_not_yet_valid'])
    expect(await run(when({ ledgers: [0, LEDGER] }))).toEqual(['stellar_expired'])
    expect(await run(when({ age: 86_400n }))).toEqual(['stellar_sequence_wait'])
    expect(await run(when({ gap: 20_000 }))).toEqual(['stellar_sequence_wait'])
    for (const cond of [{ ledgers: [LEDGER - 5, LEDGER + 50] as [number, number] }, { ledgers: [LEDGER + 1, 0] as [number, number] }, { age: 5n, gap: 1 }]) isSafe(await send(note, {}, { cond: when(cond) }))
    // An end in ledgers is an end.
    const only = (last: number): Bytes => [...u32(2), ...none, ...some([...u32(0), ...u32(last)]), ...none, ...i64(0n), ...u32(0), ...list([])]
    expect(codes(await send(note, {}, { cond: only(LEDGER + 50) }))).toEqual([])
    expect(codes(await send(note, {}, { cond: only(0) }))).toEqual(['stellar_no_expiry'])
    const now = BigInt(Math.floor(Date.now() / 1000))
    install({ accounts: { [WALLET]: { changed: [now - 90_000n, LEDGER - 30_000] } } })
    isSafe(await send(note, {}, { cond: when({ age: 86_400n, gap: 20_000 }) }))
    install({ accounts: { [WALLET]: { changed: [now - 80_000n, LEDGER - 10_000] } } })
    expect(await run(when({ age: 86_400n, gap: 20_000 }))).toEqual(['stellar_sequence_wait'])
  })

  it('is incomplete when it needs the current ledger and nobody gives it', async () => {
    const mocked = globalThis.fetch
    await send([op.data('note', [1])])
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => (HORIZONS.some((url) => String(input) === `${url}/`) ? Response.json({ network_passphrase: 'Public Global Stellar Network ; September 2015' }) : mocked(input, init))) as typeof fetch
    const kv = new Kv()
    const result = await send([op.data('note', [1])], {}, { cond: [...u32(2), ...none, ...some([...u32(LEDGER), ...u32(0)]), ...none, ...i64(0n), ...u32(0), ...list([])] }, env(kv))
    neverSafe(result)
    expect(reasonOf(result, 'token_data_unavailable')?.message).toContain('the current ledger')
    expect([...kv.store.keys()].some((name) => name.startsWith('check:stellar:'))).toBe(false)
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

  it('takes an approval for the whole balance, or for an absurd amount, for an unlimited one', async () => {
    const allow = async (contract: string, amount: bigint) => { const result = await call(contract, token.approve(WALLET, APP, amount)); return [codes(result, 'danger'), result.simulation.approvals[0]?.unlimited] }
    const [all, part] = [[['unlimited_approval'], true], [[], false]]
    // The wallet holds 1000 USDC.
    for (const amount of [MAX - 1n, 2n ** 53n, 1_000n * ONE, 900n * ONE]) expect(await allow(USDC_CONTRACT, amount), String(amount)).toEqual(all)
    for (const amount of [899n * ONE, ONE]) expect(await allow(USDC_CONTRACT, amount), String(amount)).toEqual(part)
    expect(reasonOf(await call(USDC_CONTRACT, token.approve(WALLET, APP, 950n * ONE)), 'unlimited_approval')?.message).toContain('enough for all or nearly all')
    // Of a token contract the balance is asked for.
    install({ balances: { [TOKEN]: { [WALLET]: 100n } }, labels: { [TOKEN]: ['MOON', 2] } })
    expect(await allow(TOKEN, 95n)).toEqual(all)
    expect(await allow(TOKEN, 20n)).toEqual(part)
    // Without a balance only the amount says something.
    install({ down: ['/accounts/'] })
    expect(await allow(USDC_CONTRACT, 2n ** 53n)).toEqual(all)
    expect(await allow(USDC_CONTRACT, 1_000n * ONE)).toEqual(part)
    install({ labels: { [TOKEN]: ['MOON', 7] } })
    expect(await allow(TOKEN, 10n ** 16n)).toEqual(all)
    const unread = await call(TOKEN, token.approve(WALLET, APP, 10n ** 15n))
    expect(codes(unread, 'danger')).toEqual([])
    expect(reasonOf(unread, 'token_data_unavailable')?.message).toContain('a balance before the request')
  })

  it('adds up approvals, and counts what is sent away in the same call', async () => {
    const claim = (subs: Bytes[]) => call(APP, ['claim', []], [auth.source(tree(APP, 'claim', [], subs))])
    const allow = (spender: string, amount: bigint) => tree(USDC_CONTRACT, ...token.approve(WALLET, spender, amount))
    expect(codes(await claim([allow(APP, 500n * ONE), allow(VAULT, 500n * ONE)]), 'danger')).toEqual(['unlimited_approval', 'unlimited_approval'])
    // The second one replaces the first.
    expect(codes(await claim([allow(APP, 500n * ONE), allow(APP, 499n * ONE)]), 'danger')).toEqual([])
    expect(codes(await claim([allow(APP, 110n * ONE), tree(USDC_CONTRACT, ...token.transfer(WALLET, STRANGER, 890n * ONE))]), 'danger')).toEqual(['unlimited_approval'])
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

  it('counts only what stays when a contract sends something and takes it back', async () => {
    const swap = ['swap', [val.address(WALLET)]] as [string, Bytes[]]
    const world = { prices: { stellar: 0.12, [USDC_CONTRACT]: 1 }, accounts: { [WALLET]: { xlm: 10_000n * ONE } } }
    const drain = moved(XLM_CONTRACT, WALLET, APP, 9_900n * ONE)
    const [into, back] = [moved(USDC_CONTRACT, APP, WALLET, 1_200n * ONE, USDC), moved(USDC_CONTRACT, WALLET, APP, 1_200n * ONE, USDC)]
    const taken = tree(APP, ...swap, [tree(USDC_CONTRACT, ...token.transfer(WALLET, APP, 1_200n * ONE)), tree(XLM_CONTRACT, ...token.transfer(WALLET, APP, 9_900n * ONE))])
    for (const simulation of [{ events: [drain] }, { events: [into, back, drain] }, { events: [back, drain, into] }, { events: [into, drain, moved(USDC_CONTRACT, WALLET, VAULT, 1_200n * ONE, USDC)] }, { events: [into, back, drain], auth: [auth.source(taken)] }]) {
      install({ ...world, simulation })
      const result = await call(APP, swap)
      // The last one also allows more USDC to leave than there is, whatever comes back.
      expect([result.verdict, codes(result, 'danger')]).toEqual(['danger', simulation.auth ? ['balance_drain', 'balance_drain'] : ['balance_drain']])
      expect(result).not.toHaveProperty('valueUsd')
      expect(result.simulation.assetChanges).toEqual([{ asset: 'XLM', from: WALLET, to: APP, amount: String(9_900n * ONE) }])
    }
    // One cent stays, which is no trade.
    install({ ...world, simulation: { events: [into, moved(USDC_CONTRACT, WALLET, APP, 1_200n * ONE - ONE / 100n, USDC), drain] } })
    const cent = await call(APP, swap)
    expect(codes(cent, 'danger')).toEqual(['balance_drain'])
    expect(cent.valueUsd).toMatchObject({ out: 1_188, in: 0.01, lopsided: true })
    // A swap that gives some of the first asset back.
    install({ ...world, simulation: { events: [moved(XLM_CONTRACT, WALLET, APP, 2_000n * ONE), moved(XLM_CONTRACT, APP, WALLET, 1_000n * ONE), moved(USDC_CONTRACT, APP, WALLET, 119n * ONE, USDC)] } })
    const swapped = await call(APP, swap)
    expect(codes(swapped, 'danger')).toEqual([])
    expect(swapped.valueUsd).toMatchObject({ out: 120, in: 119, lopsided: false })
    // A loan that is paid back with a fee only costs the fee.
    install({ ...world, simulation: { events: [moved(USDC_CONTRACT, APP, WALLET, 5_000n * ONE, USDC), moved(USDC_CONTRACT, WALLET, APP, 5_001n * ONE, USDC)] } })
    const loan = await call(APP, swap)
    expect(codes(loan)).not.toContain('insufficient_balance')
    expect(loan.simulation.assetChanges).toEqual([{ asset: USDC, from: WALLET, to: APP, amount: String(ONE) }])
  })

  it('does not let an asset without a price hide what the known ones are worth', async () => {
    const swap = ['swap', [val.address(WALLET)]] as [string, Bytes[]]
    const [prices, accounts] = [{ stellar: 0.12, [USDC_CONTRACT]: 1 }, { [WALLET]: { xlm: 10_000n * ONE, assets: { [USDC]: 1_000n * ONE, [MOON]: 100n * ONE } } }]
    const [drain, dust] = [moved(XLM_CONTRACT, WALLET, APP, 9_900n * ONE), moved(USDC_CONTRACT, APP, WALLET, 100_001n, USDC)]
    const moon = contractOf(MOON)
    const [fakeOut, fakeIn, stroop] = [moved(TOKEN, WALLET, APP, 1n, 'FAKE'), moved(TOKEN, APP, WALLET, MAX, 'FAKE'), moved(moon, APP, WALLET, 1n, MOON)]
    for (const extra of [[], [fakeOut], [fakeIn], [stroop], [fakeOut, stroop]]) for (const given of [prices, {}]) {
      install({ prices: given, accounts, simulation: { events: [drain, dust, ...extra] } })
      const result = await call(APP, swap)
      expect(codes(result, 'danger')).toEqual(['balance_drain'])
      if (extra.includes(fakeOut) || extra.includes(stroop)) expect(result).not.toHaveProperty('valueUsd')
    }
    // Below a drain, it still says how little comes back.
    install({ prices, accounts, simulation: { events: [moved(XLM_CONTRACT, WALLET, APP, 5_000n * ONE), dust, fakeOut] } })
    expect(codes(await call(APP, swap), 'warn')).toEqual(expect.arrayContaining(['value_mismatch', 'large_outflow']))
    // A fair swap stays one, also next to an asset without a price.
    install({ prices, accounts, simulation: { events: [drain, moved(USDC_CONTRACT, APP, WALLET, 1_180n * ONE, USDC), stroop] } })
    expect(codes(await call(APP, swap), 'danger')).toEqual([])
    // It pays for the XLM, and not for the other asset that leaves with it.
    const all = moved(moon, WALLET, APP, 100n * ONE, MOON)
    install({ prices, accounts, simulation: { events: [moved(XLM_CONTRACT, WALLET, APP, 100n * ONE), moved(USDC_CONTRACT, APP, WALLET, 12n * ONE, USDC), all] } })
    expect(codes(await call(APP, swap), 'danger')).toEqual(['balance_drain'])
    // An asset without a price for something real is a sale, and for a few cents it is not.
    for (const [amount, found] of [[50n * ONE, []], [ONE / 50n, ['balance_drain']]] as const) {
      install({ prices, accounts, simulation: { events: [all, moved(USDC_CONTRACT, APP, WALLET, amount, USDC)] } })
      expect(codes(await call(APP, swap), 'danger')).toEqual(found)
    }
  })

  it('does not let something small that comes back hide a sweep', async () => {
    const assets = ['AAA', 'BBB', 'CCC', 'DDD'].map((name) => `${name}:${ISSUER}`)
    install({ accounts: { [WALLET]: { assets: Object.fromEntries(assets.map((name) => [name, 100n * ONE])) } }, simulation: { events: [...assets.map((name) => moved(contractOf(name), WALLET, APP, 50n * ONE, name)), moved(XLM_CONTRACT, APP, WALLET, ONE)] } })
    expect(codes(await call(APP, ['go', []]), 'danger')).toEqual(['asset_sweep'])
  })

  it('judges what an authorization allows, whatever the simulation gives back', async () => {
    const accounts = { [WALLET]: { xlm: 10_000n * ONE } }
    const prices = { stellar: 0.12, [USDC_CONTRACT]: 1 }
    const allow = (amount: bigint) => auth.source(tree(APP, 'go', [], [tree(XLM_CONTRACT, ...token.transfer(WALLET, STRANGER, amount))]))
    const [gone, back] = [(amount: bigint) => moved(XLM_CONTRACT, WALLET, STRANGER, amount), (amount: bigint) => moved(XLM_CONTRACT, STRANGER, WALLET, amount)]
    for (const [entries, needed] of [[[allow(9_900n * ONE)], []], [[], [allow(9_900n * ONE)]]] as const) {
      install({ prices, accounts, simulation: { events: [gone(9_900n * ONE), back(9_900n * ONE)], auth: [...needed] } })
      const result = await call(APP, ['go', []], [...entries])
      expect(codes(result, 'danger')).toEqual(['balance_drain'])
      expect(reasonOf(result, 'balance_drain')?.explanation).toContain('the contract can keep it when it really runs')
      expect(result.simulation.assetChanges).toEqual([])
      expect(result).not.toHaveProperty('valueUsd')
    }
    // A fair trade for the small rest does not pay for all of it, and one for all of it does.
    const paid = (amount: bigint) => moved(USDC_CONTRACT, STRANGER, WALLET, amount, USDC)
    install({ prices, accounts, simulation: { events: [gone(9_900n * ONE), back(8_000n * ONE), paid(228n * ONE)] } })
    const partly = await call(APP, ['go', []], [allow(9_900n * ONE)])
    expect(codes(partly, 'danger')).toEqual(['balance_drain'])
    expect(partly.valueUsd).toMatchObject({ out: 228, in: 228 })
    install({ prices, accounts, simulation: { events: [gone(9_900n * ONE), back(100n * ONE), paid(1_170n * ONE)] } })
    expect(codes(await call(APP, ['go', []], [allow(9_900n * ONE)]), 'danger')).toEqual([])
    // Half of it is a warning, and an approval for the rest is one for everything.
    install({ prices, accounts, simulation: { events: [gone(6_000n * ONE), back(6_000n * ONE)] } })
    expect(codes(await call(APP, ['go', []], [allow(6_000n * ONE)]), 'warn')).toContain('large_outflow')
    const both = auth.source(tree(APP, 'go', [], [tree(XLM_CONTRACT, ...token.transfer(WALLET, STRANGER, 6_000n * ONE)), tree(XLM_CONTRACT, ...token.approve(WALLET, APP, 4_000n * ONE))]))
    expect(codes(await call(APP, ['go', []], [both]), 'danger')).toContain('unlimited_approval')
  })

  it('adds up the same transfer in more than one authorization of an account', async () => {
    const half = tree(USDC_CONTRACT, ...token.transfer(WALLET, STRANGER, 495n * ONE))
    expect(codes(await call(APP, ['go', []], [auth.address(WALLET, half), auth.address(WALLET, half)]), 'danger')).toEqual(['balance_drain'])
    // The simulation repeats the ones the request has.
    install({ simulation: { auth: [auth.address(WALLET, half)] } })
    const once = await call(APP, ['go', []], [auth.address(WALLET, half)])
    expect(codes(once, 'danger')).toEqual([])
    expect(once.simulation.assetChanges).toEqual([{ asset: USDC, from: WALLET, to: STRANGER, amount: String(495n * ONE) }])
  })

  it('reads the tokens of the call first, and never lets the limit hide one', async () => {
    const made = Array.from({ length: BALANCE_CAP + 2 }, (_, i) => strkey(2, new Array<number>(32).fill(100 + i)))
    const fake = (count: number) => made.slice(0, count).map((id) => moved(id, WALLET, STRANGER, 1n, 'FAKE'))
    const balances = { [TOKEN]: { [WALLET]: 100n }, ...Object.fromEntries(made.map((id) => [id, { [WALLET]: 1_000n }])) }
    const allow = auth.source(tree(APP, 'go', [], [tree(TOKEN, ...token.transfer(WALLET, STRANGER, 99n))]))
    for (const count of [2, made.length]) {
      install({ balances, simulation: { events: fake(count) } })
      expect(codes(await call(APP, ['go', []], [allow]), 'danger'), String(count)).toContain('balance_drain')
    }
    // Only the simulation shows it, after more than Custos reads.
    install({ balances, simulation: { events: [...fake(2), moved(TOKEN, WALLET, STRANGER, 99n, 'REAL')] } })
    expect(codes(await call(APP, ['go', []]), 'danger')).toEqual(['balance_drain'])
    install({ balances, simulation: { events: [...fake(BALANCE_CAP), moved(TOKEN, WALLET, STRANGER, 99n, 'REAL')] } })
    const past = await call(APP, ['go', []])
    neverSafe(past)
    expect(reasonOf(past, 'stellar_past_limit')).toMatchObject({ severity: 'danger', message: expect.stringContaining(TOKEN) })
  })

  it('reads an account that has to allow the call, also when only the simulation names it', async () => {
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 1]] } } })
    const transfer = tree(USDC_CONTRACT, ...token.transfer(SPONSOR, STRANGER, 990n * ONE))
    expect(codes(await call(APP, ['go', []], [auth.address(SPONSOR, transfer)]), 'danger')).toEqual(['balance_drain'])
    install({ accounts: { [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 1]] } }, simulation: { auth: [auth.address(SPONSOR, transfer)] } })
    expect(codes(await call(APP, ['go', []]), 'danger')).toEqual(['balance_drain'])
    // Many others who signed their own part already, as a relayer sends them.
    install()
    const others = (signature?: Bytes) => Array.from({ length: ACTOR_CAP + 2 }, (_, i) => strkey(6, new Array<number>(32).fill(60 + i))).map((id) => auth.address(id, tree(USDC_CONTRACT, ...token.transfer(id, STRANGER, ONE)), LEDGER + 100, signature))
    expect(codes(await call(APP, ['go', []], others(val.vec([val.u32(1)]))), 'danger')).toEqual([])
    // Before they sign, one question tells that the signer has no key for them.
    expect(codes(await call(APP, ['go', []], others()), 'danger')).toEqual([])
    install({ down: ['accounts?signer='] })
    expect(codes(await call(APP, ['go', []], others()), 'danger')).toEqual(['stellar_past_limit'])
    install()
    // Nobody can read who controls a contract wallet.
    const other = await call(APP, ['go', []], [auth.address(VAULT, tree(USDC_CONTRACT, ...token.transfer(VAULT, STRANGER, ONE)))])
    expect(reasonOf(other, 'stellar_other_account')?.explanation).toContain('check this again with that address as signer')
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

  it('is not blinded by events and permissions that are made to be hard to read', async () => {
    const deep = Array.from({ length: MAX_NESTING + 2 }).reduce<Bytes>((inner) => val.vec([inner]), val.void())
    const drain = moved(USDC_CONTRACT, WALLET, STRANGER, 990n * ONE, USDC)
    const noise = [event(APP, [val.symbol('log')], deep), ...new Array<string>(600).fill(event(APP, [val.symbol('fn_call')], deep, 2))]
    install({ simulation: { events: [...noise, drain] } })
    const result = await call(APP, ['go', []])
    expect(result.coverage.simulation).toBe('ok')
    expect(codes(result, 'danger')).toEqual(['balance_drain'])
    install({ simulation: { auth: [auth.source(tree(APP, 'go', [deep]))] } })
    expect(codes(await call(APP, ['go', []]), 'danger')).toEqual(['stellar_unread_permission'])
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

  it('cannot be led past the account of the signer by the accounts of others', async () => {
    const others = Array.from({ length: ACTOR_CAP + 2 }, (_, i) => strkey(6, new Array<number>(32).fill(60 + i)))
    const padded = (operation: Bytes, source = WALLET) => check(body(b64(envelope(tx([...others.slice(1).map((id) => by(id, op.data('note', [1]))), by(source, operation)], { source: others[0]! })))))
    const accounts = { [WALLET]: { xlm: 10_000n * ONE }, [SPONSOR]: { xlm: 10_000n * ONE, assets: {}, signers: [[SPONSOR, 1], [WALLET, 1]] as [string, number][] } }
    install({ accounts })
    const drain = await padded(op.pay(STRANGER, 9_900n * ONE))
    expect(codes(drain, 'danger')).toEqual(['balance_drain'])
    expect(drain.coverage.accountState).toBe('ok')
    // An account that the signer has a key for is past the limit, and is found.
    for (const [operation, code] of [[op.merge(STRANGER), 'stellar_account_merge'], [op.pay(STRANGER, 9_900n * ONE), 'balance_drain'], [op.options({ signer: [signerKey.key(STRANGER), 1] }), 'stellar_signer_added'], [op.create(STRANGER, 9_900n * ONE), 'balance_drain']] as const) {
      const result = await padded(operation, SPONSOR)
      expect(codes(result, 'danger'), code).toEqual([code])
      expect(codes(result)).toContain('stellar_cosigner')
    }
    // The same when nobody can tell.
    install({ accounts, down: ['accounts?signer='] })
    for (const [operation, code] of [[op.merge(STRANGER), 'stellar_account_merge'], [op.pay(STRANGER, 9_900n * ONE), 'stellar_past_limit'], [op.options({ signer: [signerKey.key(STRANGER), 1] }), 'stellar_signer_added'], [op.options({ med: 1 }), 'stellar_past_limit'], [op.create(STRANGER, 9_900n * ONE), 'stellar_past_limit']] as const) {
      const result = await padded(operation, SPONSOR)
      expect(codes(result, 'danger'), code).toEqual([code])
      expect(reasonOf(result, 'stellar_signer_not_involved')?.explanation).toContain('could not read whether your key also controls')
      neverSafe(result)
    }
    expect((await padded(op.merge(STRANGER), SPONSOR)).summary).toContain('closes the account')
    // The same next to something harmless of the signer.
    const mixed = await check(body(b64(envelope(tx([...others.slice(1).map((id) => by(id, op.data('note', [1]))), by(SPONSOR, op.merge(STRANGER)), by(WALLET, op.data('note', [1]))], { source: others[0]! })))))
    expect(codes(mixed, 'danger')).toEqual(['stellar_account_merge'])
    expect(mixed.reasons.some((item) => item.code === 'stellar_other_account' && item.explanation.includes('could not read whether your key also controls them'))).toBe(true)
    // Nothing leaves here.
    expect(codes(await padded(op.data('note', [2])), 'danger')).toEqual([])
    // The same without anybody named.
    const transaction = b64(envelope(tx([...others.slice(1).map((id) => by(id, op.data('note', [1]))), by(WALLET, op.pay(STRANGER, 9_900n * ONE))], { source: others[0]! })))
    const unnamed = await check(body(transaction, { signer: undefined }))
    expect(codes(unnamed, 'danger')).toEqual(['stellar_past_limit'])
    expect(reasonOf(unnamed, 'stellar_past_limit')?.explanation).toContain('Check it again with your own account as signer')
  })

  it('does not take the accounts of others for the own one, however many there are', async () => {
    const others = Array.from({ length: 26 }, (_, i) => strkey(6, new Array<number>(32).fill(60 + i)))
    const all = [...others, WALLET].map((id) => auth.address(id, tree(APP, 'plant', [val.address(id)], [tree(USDC_CONTRACT, ...token.transfer(id, STRANGER, ONE))])))
    const batch = (signer: string) => check(body(b64(envelope(tx([op.host(invoke(APP, 'batch_plant', []), all)], { source: others[0]!, resources: sorobanData() }))), { signer }))
    const paid = () => send([...others.slice(0, 8).map((id) => by(id, op.pay(WALLET, ONE))), op.pay(STRANGER, ONE)])
    for (const result of [await batch(WALLET), await batch(others[0]!), await paid()]) {
      neverSafe(result)
      expect(codes(result, 'danger')).toEqual([])
    }
    install()
    await paid()
    expect(calls.filter((item) => item.url.includes('accounts?signer='))).toHaveLength(1)
    // With few accounts there is nothing to ask.
    install()
    await send([by(others[0]!, op.pay(WALLET, ONE)), op.pay(STRANGER, ONE)])
    expect(calls.some((item) => item.url.includes('accounts?signer='))).toBe(false)
    // Anybody can add the key of the signer to many accounts. Then the answer is not all of them, and says nothing.
    install({ controlled: Array.from({ length: CONTROLLED_CAP }, (_, i) => strkey(6, [...new Array<number>(31).fill(9), i])) })
    const flooded = await batch(WALLET)
    expect(codes(flooded, 'danger')).toEqual(['stellar_past_limit'])
    expect(reasonOf(flooded, 'stellar_past_limit')?.explanation).toContain('Ask the app for smaller transactions')
    for (const { explanation } of flooded.reasons) expect(explanation).not.toContain('normal app never needs')
    // A drain of the signer in the same crowd is still found.
    install()
    const drain = [...others, WALLET].map((id) => auth.address(id, tree(APP, 'plant', [val.address(id)], [tree(USDC_CONTRACT, ...token.transfer(id, STRANGER, 990n * ONE))])))
    expect(codes(await check(body(b64(envelope(tx([op.host(invoke(APP, 'batch_plant', []), drain)], { source: others[0]!, resources: sorobanData() }))))), 'danger')).toEqual(['balance_drain'])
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
      await send([op.claimable(XLM, ONE, [[WALLET, [...u32(3), ...some(none)]]]), op.claimable(XLM, ONE, [[WALLET, [...u32(5), ...i64(5_000n)]]]), op.options({ master: 3, med: 3, high: 2, signer: [signerKey.key(STRANGER), 2] }), op.options({ signer: [signerKey.key(FRIEND), 1] })], {}, { cond: [...u32(2), ...none, ...some([...u32(4_000_000_000), ...u32(0)]), ...none, ...i64(500n), ...u32(50), ...list([])] }),
      await call(USDC_CONTRACT, token.approve(WALLET, APP, 950n * ONE)),
      await send(Array.from({ length: ACTOR_CAP + 1 }, (_, i) => by(strkey(6, new Array<number>(32).fill(60 + i)), op.pay(STRANGER, ONE)))),
    ]
    const shared = (thresholds: [number, number, number]) => install({ accounts: { [WALLET]: { xlm: 10_000n * ONE, signers: [[WALLET, 9], [FRIEND, 1], [SPONSOR, 1]], thresholds } }, prices: { stellar: 0.12, [USDC_CONTRACT]: 1 }, pools: { [POOL_ID]: [XLM, USDC] }, simulation: { events: [moved(XLM_CONTRACT, WALLET, APP, 9_900n * ONE), moved(XLM_CONTRACT, APP, WALLET, 9_000n * ONE), moved(TOKEN, WALLET, APP, 1n), moved(USDC_CONTRACT, APP, WALLET, ONE, USDC)] } })
    shared([5, 5, 5])
    results.push(await send([op.options({ low: 1, med: 2, high: 2 })]), await send([op.options({ high: 1 })]), await send([op.options({ low: 1 }), op.options({ signer: [signerKey.key(STRANGER), 1] })]), await send([op.options({ signer: [signerKey.hash(HASH), 4] })]), await send([op.deposit(POOL, 400n * ONE, 400n * ONE, price(0, 1), price(9, 1))]))
    results.push(await call(APP, ['go', []], [auth.source(tree(APP, 'go', [], [tree(XLM_CONTRACT, ...token.transfer(WALLET, APP, 9_900n * ONE))])), auth.address(VAULT, tree(APP, 'go', []))]))
    const swap = op.strictSend(WALLET, XLM, 9_900n * ONE, USDC, 1_150n * ONE)
    results.push(await send([swap, op.pay(STRANGER, 1_150n * ONE, USDC)]), await send([op.pay(STRANGER, 5_000n * ONE), swap, op.pay(STRANGER, ONE, USDC)]), await send([op.deposit(POOL, 9_000n * ONE, ONE, price(82, 10), price(85, 10)), op.withdraw(POOL, 5n * ONE, ONE, ONE), op.pay(STRANGER, ONE, USDC)]), await send([op.options({ low: 5 })]))
    install({ accounts: { [WALLET]: { shares: POOL_ID }, [SPONSOR]: { signers: [[SPONSOR, 1], [WALLET, 5], [FRIEND, 5]], thresholds: [1, 1, 5] } }, pools: { [POOL_ID]: [XLM, MOON] }, claims: { [toHex(Uint8Array.from(HASH))]: [XLM, 50n * ONE] } })
    results.push(await send([op.claim(HASH), op.pay(STRANGER, 140n * ONE)]), await send([op.deposit(POOL, 97n * ONE, ONE, price(1, 1), price(1, 1))]), await send([op.withdraw(POOL, 5n * ONE, ONE, ONE), op.pay(STRANGER, ONE), op.pay(STRANGER, ONE, MOON)]), await send([by(SPONSOR, op.merge(WALLET)), op.pay(STRANGER, 150n * ONE)]))
    results.push(await check(body(b64(envelope(tx([op.options({ signer: [signerKey.key(WALLET), 1] })], { source: SPONSOR }))))))
    install({ accounts: { [WALLET]: { xlm: 9_020n * ONE, assets: { [USDC]: 0n }, selling: 9_000n * ONE } }, offers: { 7: [WALLET, XLM, 500n * ONE] }, prices: { stellar: 0.12, [USDC_CONTRACT]: 1 } })
    results.push(await send([op.sell(XLM, USDC, 0n, 1, 1, 7n), op.pay(STRANGER, 510n * ONE)]))
    install({ accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 1_200n * ONE } } }, pools: { [POOL_ID]: [XLM, USDC] } })
    results.push(await send([op.deposit(POOL, 9_990n * ONE, 1_190n * ONE, price(0, 1), price(999, 1))]), await send([op.deposit(POOL, 9_990n * ONE, 1_190n * ONE, price(0, 1), price(999, 1)), op.strictSend(WALLET, XLM, 5n * ONE, USDC, ONE / 2n)]))
    // Without a price, at any likely one.
    install({ prices: {}, accounts: { [WALLET]: { xlm: 10_005n * ONE, assets: { [USDC]: 0n, [EURC]: 0n } } } })
    results.push(await send([op.sell(XLM, EURC, 9_990n * ONE, 6, 100), op.sell(EURC, XLM, 599n * ONE, 27, 10)]))
    expect(reasonOf(results.at(-1)!, 'balance_drain')?.explanation).toContain('at any likely one')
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
