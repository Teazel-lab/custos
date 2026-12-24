import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearGoPlusRateLimitForTests, GOPLUS_RATE_LIMIT_KEY } from '../src/goplus'
import { HttpError } from '../src/http'
import { handle } from '../src/index'
import { keccak256 } from '../src/keccak'
import { addressBytes, addressFromBytes, addressFromEvm, BLACK_HOLE, bytesToHex, evmHex, hexBytes, sha256, tronAddress } from '../src/tron/address'
import { TOKEN_CAP } from '../src/tron/check'
import { isTronBody, MAX_TRON_TX, parseTronTx } from '../src/tron/parse'
import { operationIds, permissionRules } from '../src/tron/permissions'
import { resetTronRpcCache, TRON_PUBLIC_RPCS, tronRpcs } from '../src/tron/rpc'
import { USDC, WTRX } from '../src/tron/tokens'
import { counterKey, normalizeChains, readUsage } from '../src/telemetry'
import {
  ALL_RIGHTS, anyOf, APP, approvalEvent, approve, body, build, calldata, calls, check, cleanAddress, cleanToken, codes, contractBytes, env, event, FRIEND, goplusCalls, hexed, install,
  Kv, len, MAX, NOW, num, ONE, paid, permission, person, post, raw, resetCalls, rights, STRANGER, text, toHex, TOKEN, transfer, trigger, USDT, WALLET, word, type Json,
} from './tron-harness'

const original = globalThis.fetch
const [GRID, PUBLICNODE] = TRON_PUBLIC_RPCS as [string, string]
const PERMIT2 = 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM9'
const send = (to: string, amount: bigint | number) => build('TransferContract', { to_address: to, amount: Number(amount) })
const errorOf = async (payload: unknown) => {
  const response = await handle(post(payload), env())
  return { status: response.status, error: ((await response.json()) as { error: string }).error }
}

beforeEach(() => {
  resetTronRpcCache()
  clearGoPlusRateLimitForTests()
  resetCalls()
  install()
})
afterEach(() => {
  globalThis.fetch = original
})

describe('Tron addresses', () => {
  const VECTORS = [
    [USDT, '41a614f803b6fd780986a42c78ec9c7f77e6ded13c'],
    [WTRX, '41891cdb91d149f23b1a45d9c5ca78a88d0cb44c18'],
    ['T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb', `41${'0'.repeat(40)}`],
  ] as const

  it('converts known addresses both ways', () => {
    for (const [base58, hex] of VECTORS) {
      expect(addressFromBytes(hexBytes(hex)!)).toBe(base58)
      expect(bytesToHex(addressBytes(base58)!)).toBe(hex)
      expect(evmHex(base58)).toBe(`0x${hex.slice(2)}`)
      for (const form of [base58, hex, hex.toUpperCase(), `0x${hex}`, `0x${hex.slice(2)}`]) expect(tronAddress(form), form).toBe(base58)
      expect(addressFromEvm(hex.slice(2))).toBe(base58)
    }
    expect(BLACK_HOLE).toBe(VECTORS[2][0])
    for (const address of [USDC, PERMIT2]) expect(tronAddress(address)).toBe(address)
  })

  it('refuses a wrong checksum, a wrong prefix and a wrong length', () => {
    const bad = ['TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u', 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6', USDT.toLowerCase(), `t${USDT.slice(1)}`, 'T0OIl' + USDT.slice(5),
      '42a614f803b6fd780986a42c78ec9c7f77e6ded13c', 'a614f803b6fd780986a42c78ec9c7f77e6ded13c', '41a614', '0x', '', ` ${USDT}`, null, 41, {}]
    for (const value of bad) expect(tronAddress(value), String(value)).toBeNull()
  })

  it('has the same SHA-256 as WebCrypto', async () => {
    for (const size of [0, 1, 21, 55, 56, 63, 64, 65, 119, 120, 1_000]) {
      const input = Uint8Array.from({ length: size }, (_, i) => (i * 31 + size) & 255)
      expect(bytesToHex(sha256(input)), String(size)).toBe(bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', input))))
    }
  })
})

describe('Tron input', () => {
  it('reads the bytes of a real TransferContract', () => {
    // Written out by hand from the protobuf definition, not with the test encoder.
    const hex = '0a020102220801020304050607084080a0e8f3d933' + '5a65080112610a2d747970652e676f6f676c65617069732e636f6d2f70726f746f636f6c2e5472616e73666572436f6e7472616374' +
      `1230${'0a15'}41a614f803b6fd780986a42c78ec9c7f77e6ded13c${'1215'}41891cdb91d149f23b1a45d9c5ca78a88d0cb44c18${'1801'}`
    const { tx } = parseTronTx(body(hex))
    expect(tx.contract).toMatchObject({ type: 'TransferContract', owner: USDT, decoded: true, unread: false, permissionId: 0 })
    expect(tx.contract.value).toEqual({ owner_address: USDT, to_address: WTRX, amount: 1n })
  })

  it('takes the TronWeb object, a JSON string, raw_data_hex, a whole signed transaction and the triggerSmartContract wrapper', () => {
    const tx = send(FRIEND, 5n * ONE)
    const expected = { owner_address: WALLET, to_address: FRIEND, amount: 5_000_000n }
    const signed = toHex([...len(1, hexed(tx.raw_data_hex)), ...len(2, new Array<number>(65).fill(1))])
    for (const form of [tx, JSON.stringify(tx), tx.raw_data_hex, `0x${tx.raw_data_hex}`, signed, { result: { result: true }, transaction: tx }, { raw_data_hex: tx.raw_data_hex }, { ...tx, signature: ['00'] }, { ...tx, ret: [{}] }]) {
      const read = parseTronTx(body(form)).tx
      expect(read.contract.value).toEqual(expected)
      expect(read).toMatchObject({ mismatch: null, differs: [], unverified: false, contract: { unread: false } })
    }
    // Readable, but nobody saw the bytes that would be signed.
    expect(parseTronTx(body({ visible: true, raw_data: tx.raw_data })).tx).toMatchObject({ contract: { value: expected }, rawHex: null, mismatch: null, unverified: true })
  })

  it('takes hex addresses and names when visible is false', () => {
    const tx = build('TransferAssetContract', { to_address: FRIEND, asset_name: '1000001', amount: 7 })
    const hex = (address: string) => `41${evmHex(address).slice(2)}`
    const value = { owner_address: hex(WALLET), to_address: hex(FRIEND), asset_name: '31303030303031', amount: 7 }
    const read = parseTronTx(body({ ...tx, visible: false, raw_data: { contract: [{ type: 'TransferAssetContract', parameter: { value } }] } })).tx
    expect(read.mismatch).toBeNull()
    expect(read.contract.value).toEqual({ asset_name: '1000001', owner_address: WALLET, to_address: FRIEND, amount: 7n })
  })

  it('takes owner in any form, and only the owner inside the transaction', async () => {
    const tx = send(FRIEND, ONE)
    for (const owner of [WALLET, `41${evmHex(WALLET).slice(2)}`]) expect(() => parseTronTx(body(tx, { owner }))).not.toThrow()
    expect(await errorOf(body(tx, { owner: STRANGER }))).toEqual({ status: 400, error: 'owner must be the owner_address inside the transaction.' })
    expect((await errorOf(body(tx, { owner: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u' }))).error).toContain('valid checksum')
  })

  it('refuses malformed input with a 400 and no network call', async () => {
    const tx = send(FRIEND, ONE)
    const contract = tx.raw_data.contract as Json[]
    const good = contractBytes('TransferContract', { owner_address: WALLET, to_address: FRIEND, amount: 1 })
    const value = { owner_address: WALLET, to_address: FRIEND, amount: 1 }
    const json = (change: Json, type = 'TransferContract') => ({ visible: true, raw_data: { contract: [{ type, parameter: { value: { ...value, ...change } } }] } })
    const cases: [string, unknown][] = [
      ['no transaction', { chain: 'tron' }],
      ['null', body(null)],
      ['an array', body([])],
      ['an empty string', body('')],
      ['odd hex', body('abc')],
      ['not hex', body('zz')],
      ['broken JSON', body('{"raw_data":')],
      ['an empty object', body({})],
      ['too long', body('00'.repeat(MAX_TRON_TX / 2 + 1))],
      ['garbage bytes', body('ff'.repeat(20))],
      ['truncated bytes', body(tx.raw_data_hex.slice(0, -40))],
      ['no contract', body({ raw_data: { contract: [] } })],
      ['two contracts', body({ raw_data: { contract: [contract[0], contract[0]] } })],
      ['two contracts in the bytes', body(toHex([...len(11, good), ...len(11, good)]))],
      ['a repeated field', body(toHex(raw([...good, ...num(1, 31)])))],
      ['a repeated field in the parameter', body(toHex(raw([...num(1, 1), ...len(2, anyOf('TransferContract', [...len(1, hexed(`41${evmHex(WALLET).slice(2)}`)), ...num(3, 1), ...num(3, 2)]))])))],
      ['a type that is not its parameter', body(toHex(raw([...num(1, 1), ...len(2, anyOf('TriggerSmartContract', []))])))],
      ['an unknown type name', body(json({}, 'NopeContract'))],
      ['a bad checksum', body(json({ to_address: 'TR7NHqjeKQxGTCi8q8ZY4pL8otSzgjLj6u' }))],
      ['no owner', body(json({ owner_address: undefined }))],
      ['a negative amount', body(json({ amount: -1 }))],
      ['a fractional amount', body(json({ amount: 1.5 }))],
      ['a negative amount in the bytes', body(toHex(raw(contractBytes('TransferContract', { owner_address: WALLET, to_address: FRIEND, amount: -5 }))))],
      ['an unknown field', body(tx, { from: WALLET })],
      ['a chainId', body(tx, { chainId: 1 })],
      ['a private key', body(tx, { privateKey: 'x' })],
      ['a txID that is a number', body({ ...tx, txID: 123 })],
      ['a txID that is an object', body({ visible: true, raw_data: tx.raw_data, txID: {} })],
      ['a memo that is a number', body({ ...tx, raw_data: { ...tx.raw_data, data: 5 } })],
      ['a type_url that is a number', body({ ...tx, raw_data: { contract: [{ type: 'TransferContract', parameter: { value, type_url: 1 } }] } })],
      ['a permission id above int32', body(toHex(raw([...good, ...num(5, 2 ** 32)])))],
      ['a private key inside the transaction', body({ ...tx, privateKey: 'x' })],
      ['bad known addresses', body(tx, { recentAddresses: FRIEND })],
      ['a resource that does not exist', body({ raw_data: { contract: [{ type: 'FreezeBalanceV2Contract', parameter: { value: { owner_address: WALLET, frozen_balance: 1, resource: 'constructor' } } }] } })],
      ['a chain in capitals', { ...body(tx), chain: 'TRON' }],
      ['chainId tron', { chainId: 'tron', from: WALLET }],
    ]
    for (const [name, payload] of cases) {
      const { status, error } = await errorOf(payload)
      expect(status, name).toBe(400)
      expect(error, name).toBeTruthy()
      expect(error, name).not.toMatch(/[–—]/)
    }
    expect(calls).toHaveLength(0)
    expect(goplusCalls).toHaveLength(0)
  })

  it('is told apart from the other chains', () => {
    expect(isTronBody({ chain: 'tron' })).toBe(true)
    expect(isTronBody({ chainId: 'Tron' })).toBe(true)
    for (const other of [{ chain: 'solana' }, { chain: 'sui', chainId: 'tron' }, { chainId: 56 }, null, []]) expect(isTronBody(other)).toBe(false)
  })

  it('is danger when the readable part or the txID is not what would be signed', async () => {
    const [shown, signed] = [send(FRIEND, ONE), send(STRANGER, 900n * ONE)]
    const swapped = await check(body({ ...shown, raw_data_hex: signed.raw_data_hex, txID: signed.txID }))
    expect(swapped.verdict).toBe('danger')
    expect(codes(swapped, 'danger')).toEqual(['tron_transaction_mismatch', 'balance_drain'])
    // The bytes are judged, not the readable part.
    expect(swapped.simulation.assetChanges).toEqual([{ asset: 'TRX', from: WALLET, to: STRANGER, amount: '900000000' }])
    expect(codes(await check(body({ ...shown, txID: signed.txID })), 'danger')).toEqual(['tron_transaction_mismatch'])
    const permissionSwap = { ...shown, raw_data: { ...shown.raw_data, contract: [{ ...(shown.raw_data.contract as Json[])[0], Permission_id: 2 }] } }
    expect(codes(await check(body(permissionSwap)), 'danger')).toEqual(['tron_transaction_mismatch'])
  })

  it('is danger when any field of raw_data is not the one in the bytes, and names it', async () => {
    const tx = send(FRIEND, ONE)
    for (const [name, value] of [
      ['fee_limit', 1_000_000], ['expiration', NOW + 50_000], ['timestamp', NOW - 1], ['ref_block_bytes', '0103'], ['ref_block_hash', '0102030405060709'], ['ref_block_num', 7], ['data', '6869'],
    ] as const) {
      const result = await check(body({ ...tx, raw_data: { ...tx.raw_data, [name]: value } }))
      expect(codes(result, 'danger'), name).toEqual(['tron_transaction_mismatch'])
      expect(result.reasons[0]?.message, name).toContain(`They differ in: ${name}.`)
    }
    // The other way around: the bytes hold a memo and raw_data shows another one, the same one, or none.
    const hex = toHex([...hexed(tx.raw_data_hex), ...len(10, text('hi'))])
    const memo = (raw_data: Json) => parseTronTx(body({ visible: true, raw_data, raw_data_hex: hex })).tx
    expect(memo({ ...tx.raw_data, data: '686f' })).toMatchObject({ mismatch: 'raw_data', differs: ['data'] })
    for (const data of ['6869', '0x6869', 'hi']) expect(memo({ ...tx.raw_data, data }), data).toMatchObject({ mismatch: null, unverified: false })
    expect(memo(tx.raw_data)).toMatchObject({ mismatch: null, unverified: true })
    // A field that is left out was not shown to anybody.
    const { fee_limit: _limit, ...shorter } = tx.raw_data
    expect(await check(body({ ...tx, raw_data: shorter }))).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('is incomplete when the JSON or the envelope holds a field Custos does not know', async () => {
    const tx = send(FRIEND, ONE)
    const contract = (tx.raw_data.contract as Json[])[0] as { parameter: Json }
    const withContract = (change: Json) => ({ ...tx, raw_data: { ...tx.raw_data, contract: [{ ...contract, ...change }] } })
    const value = [...len(1, hexed(`41${evmHex(WALLET).slice(2)}`)), ...len(2, hexed(`41${evmHex(FRIEND).slice(2)}`)), ...num(3, 1)]
    const any = anyOf('TransferContract', value)
    for (const [name, transaction] of [
      ['next to raw_data', { ...tx, extra: 1 }], ['in raw_data', { ...tx, raw_data: { ...tx.raw_data, scripts: '00' } }], ['in the contract', withContract({ provider: '00' })],
      ['in the parameter', withContract({ parameter: { ...contract.parameter, extra: 1 } })], ['in the value', withContract({ parameter: { ...contract.parameter, value: { ...(contract.parameter.value as Json), extra: 1 } } })],
      ['in the contract bytes', toHex(raw([...num(1, 1), ...len(2, any), ...len(3, [1])]))], ['in the parameter bytes', toHex(raw([...num(1, 1), ...len(2, [...any, ...num(3, 1)])]))],
      ['scripts in the bytes', toHex([...raw([...num(1, 1), ...len(2, any)]), ...len(12, [1])])],
    ] as const) {
      expect(await check(body(transaction)), name).toMatchObject({ verdict: 'warn', complete: false })
    }
    expect(await check(body(toHex(raw([...num(1, 1), ...len(2, any)]))))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('refuses bytes that can be read as two different transactions', async () => {
    const takeover = raw(contractBytes('AccountPermissionUpdateContract', { owner_address: WALLET, owner: permission([[STRANGER, 1]]), actives: [permission([[STRANGER, 1]], 1, ALL_RIGHTS)] }))
    const harmless = contractBytes('TransferContract', { owner_address: WALLET, to_address: FRIEND, amount: 1_000_000 })
    const whole = [...len(1, takeover), ...len(2, new Array<number>(65).fill(1)), ...len(5, [])]
    const [refBytes, refHash] = [len(1, [1, 2]), len(4, [1, 2, 3, 4, 5, 6, 7, 8])]
    const cases: [string, number[]][] = [
      // A signer that reads a whole Transaction skips field 11 and signs the takeover in field 1.
      ['a takeover in field 1 and a transfer in field 11', [...len(1, takeover), ...len(11, harmless)]],
      ['the same with a block hash', [...len(1, takeover), ...refHash, ...num(8, NOW + 60_000), ...len(11, harmless), ...num(14, NOW)]],
      ['the same the other way around', [...len(11, harmless), ...len(1, takeover)]],
      ['two raw messages', [...len(1, takeover), ...len(1, raw(harmless))]],
      ['a short block hash', [...refBytes, ...len(4, [1, 2, 3, 4]), ...len(11, harmless)]],
      ['a long block reference', [...len(1, [1, 2, 3]), ...refHash, ...len(11, harmless)]],
      ['no block reference', [...refHash, ...len(11, harmless)]],
      ['no block hash', [...refBytes, ...len(11, harmless)]],
      ['a block reference that is a number', [...num(1, 258), ...refHash, ...len(11, harmless)]],
      ['a block hash that is a number', [...refBytes, ...num(4, 258), ...len(11, harmless)]],
      ['an expiration that is bytes', [...refBytes, ...refHash, ...len(8, [1]), ...len(11, harmless)]],
      ['a contract that is a number', [...refBytes, ...refHash, ...num(11, 1)]],
    ]
    for (const [name, bytes] of cases) {
      const hex = toHex(bytes)
      for (const form of [hex, { raw_data_hex: hex }, JSON.stringify({ raw_data_hex: hex })]) expect((await errorOf(body(form))).status, name).toBe(400)
    }
    // A whole Transaction is read as bare hex only, and only with the fields it can have.
    for (const [name, bytes] of [['an unknown field', num(3, 1)], ['a signature that is a number', num(2, 1)], ['a block hash outside the raw message', refHash]] as const) {
      expect((await errorOf(body(toHex([...whole, ...bytes])))).status, name).toBe(400)
    }
    expect((await errorOf(body({ raw_data_hex: toHex(whole) }))).status).toBe(400)
    expect(calls).toHaveLength(0)
    for (const bytes of [takeover, whole]) expect(codes(await check(body(toHex(bytes))), 'danger')).toContain('tron_owner_permission_change')
  })

  it('answers cut off, changed and random bytes with a 400 or a reading of all of them', () => {
    let state = 7
    const random = (below: number) => (state = (state * 48_271) % 2_147_483_647) % below
    const read = (transaction: unknown) => {
      try {
        return parseTronTx(body(transaction)).tx
      } catch (err) {
        expect(err).toBeInstanceOf(HttpError)
        expect((err as HttpError).status).toBe(400)
        return null
      }
    }
    for (const tx of [send(FRIEND, ONE), approve(USDT, APP, MAX), build('AccountPermissionUpdateContract', { owner: permission([[STRANGER, 1]]), actives: [permission([[WALLET, 1]], 1, ALL_RIGHTS)] })]) {
      const bytes = hexed(tx.raw_data_hex)
      for (let size = 0; size < bytes.length; size++) {
        const cut = read({ ...tx, raw_data_hex: toHex(bytes.slice(0, size)) })
        // An empty string counts as no bytes at all.
        if (cut) expect(cut.mismatch !== null || cut.unverified, String(size)).toBe(true)
      }
      for (let round = 0; round < 1_000; round++) {
        const changed = [...bytes]
        const at = random(bytes.length)
        changed[at] = (changed[at]! + 1 + random(255)) & 255
        const other = read({ ...tx, raw_data_hex: toHex(changed) })
        if (other) expect(other.mismatch, String(at)).not.toBeNull()
        read(toHex(changed))
      }
    }
    for (let round = 0; round < 1_000; round++) expect(read(toHex(Array.from({ length: 1 + random(120) }, () => random(256))))).toBeNull()
  })

  it('is incomplete when the bytes were not sent, or hold unknown fields', async () => {
    const tx = send(FRIEND, ONE)
    for (const transaction of [{ visible: true, txID: tx.txID, raw_data: tx.raw_data }, { visible: true, raw_data: tx.raw_data }, { visible: true, raw_data: tx.raw_data, raw_data_hex: '' }]) {
      const noBytes = await check(body(transaction))
      expect(noBytes).toMatchObject({ verdict: 'warn', complete: false })
      expect(noBytes.reasons.at(-1)?.message).toContain('raw_data_hex')
    }
    const extra = await check(body(toHex([...raw(contractBytes('TransferContract', { owner_address: WALLET, to_address: FRIEND, amount: 1_000_000 })), ...num(99, 1)])))
    expect(extra).toMatchObject({ verdict: 'warn', complete: false })
  })
})

describe('TRX and TRC-10 transfers', () => {
  it('is safe and complete for a small transfer to a clean address', async () => {
    const result = await check(body(send(FRIEND, 10n * ONE)))
    expect(result).toMatchObject({
      chain: 'tron', owner: WALLET, contractType: 'TransferContract', verdict: 'safe', score: 100, complete: true,
      providers: { goplus: 'answered', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' },
      simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [{ asset: 'TRX', from: WALLET, to: FRIEND, amount: '10000000' }], approvals: [] },
      coverage: { tokenReputation: 'not_needed', addressReputation: 'ok', simulation: 'not_needed', accountState: 'ok', unchecked: [] },
    })
    expect(result.summary).toContain('sends 10 TRX to')
    expect(calls.map((call) => call.path)).toEqual(['getblockbynum', 'getaccount'])
  })

  it('calls 90% of the balance a drain and 50% a large outflow', async () => {
    for (const [amount, verdict, code] of [[900n, 'danger', 'balance_drain'], [899n, 'warn', 'large_outflow'], [500n, 'warn', 'large_outflow'], [499n, 'safe', 'tron_transfer']] as const) {
      const result = await check(body(send(FRIEND, amount * ONE)))
      expect(result.verdict, String(amount)).toBe(verdict)
      expect(codes(result)[0], String(amount)).toBe(code)
    }
  })

  it('says when the wallet holds less than it sends, and keeps the drain', async () => {
    const result = await check(body(send(FRIEND, 5_000n * ONE)))
    expect(codes(result)).toEqual(['balance_drain', 'insufficient_balance', 'tron_transfer'])
    expect(result.simulation).toMatchObject({ success: false, revertReason: 'insufficient balance' })
  })

  it('warns about a transfer to nobody, to the wallet itself, and to the zero address', async () => {
    expect(codes(await check(body(send(WALLET, ONE))), 'warn')).toEqual(['tron_invalid_transfer'])
    expect(codes(await check(body(send(FRIEND, 0n))), 'warn')).toEqual(['tron_invalid_transfer'])
    expect(codes(await check(body(send(BLACK_HOLE, ONE))), 'warn')).toEqual(['tron_burn'])
  })

  it('warns when the transaction has expired or the account is not active', async () => {
    expect(codes(await check(body(build('TransferContract', { to_address: FRIEND, amount: 1_000_000 }, { expiration: NOW - 1_000 }))), 'warn')).toEqual(['tron_expired'])
    install({ rawAccount: {} })
    const result = await check(body(send(FRIEND, ONE)))
    expect(codes(result, 'warn')).toEqual(expect.arrayContaining(['tron_account_not_active', 'insufficient_balance']))
  })

  it('never calls a TRC-10 transfer safe, and sees a drain of one', async () => {
    const tx = build('TransferAssetContract', { to_address: FRIEND, asset_name: '1000001', amount: 100 })
    install({ account: { assetV2: [{ key: '1000001', value: 1_000 }] } })
    const small = await check(body(tx))
    expect(small).toMatchObject({ verdict: 'warn', complete: false, coverage: { tokenReputation: 'missing', unchecked: ['trc10:1000001'] } })
    expect(small.summary).toContain('100 raw units of TRC-10 token 1000001')
    install({ account: { assetV2: [{ key: '1000001', value: 100 }] } })
    expect(codes(await check(body(tx)), 'danger')).toEqual(['balance_drain'])
    // A node that keeps TRC-10 balances elsewhere did not say what the wallet holds.
    install({ account: { asset_optimized: true } })
    expect((await check(body(tx))).reasons.at(-1)?.message).toContain('a token balance')
  })

  it('warns about buying a TRC-10 token from its issuer', async () => {
    const result = await check(body(build('ParticipateAssetIssueContract', { to_address: STRANGER, asset_name: '1000009', amount: 1_000_000 })))
    expect(result).toMatchObject({ verdict: 'warn', complete: false })
    expect(codes(result, 'warn')).toEqual(['tron_asset_purchase'])
  })
})

describe('TRC-20 calls', () => {
  it('is safe and complete for a small USDT transfer', async () => {
    const result = await check(body(transfer(USDT, FRIEND, 25n * ONE)))
    expect(result).toMatchObject({
      verdict: 'safe', complete: true, contractType: 'TriggerSmartContract',
      simulation: { mode: 'simulate', success: true, assetChanges: [{ asset: USDT, from: WALLET, to: FRIEND, amount: '25000000' }] },
      coverage: { tokenReputation: 'ok', addressReputation: 'ok', simulation: 'ok' },
    })
    expect(result.summary).toContain('sends 25 USDT to')
    // The simulation gets the exact call. The USDT contract is a token, so address security is not asked about it.
    expect(calls.find((call) => call.path === 'triggerconstantcontract' && String(call.body.data).startsWith('a9059cbb'))?.body)
      .toEqual({ owner_address: WALLET, contract_address: USDT, data: calldata('a9059cbb', FRIEND, 25n * ONE), visible: true })
    expect(goplusCalls.sort()).toEqual([
      `https://api.gopluslabs.io/api/v1/address_security/${FRIEND}?chain_id=tron`,
      `https://api.gopluslabs.io/api/v1/token_security/tron?contract_addresses=${USDT}`,
    ])
  })

  it('sees a token drain, and a fee token is not counted twice', async () => {
    install({ tokenBalances: { [USDT]: 100n * ONE } })
    expect(codes(await check(body(transfer(USDT, FRIEND, 95n * ONE))), 'danger')).toEqual(['balance_drain'])
    install({ tokenBalances: { [TOKEN]: 100n * ONE }, logs: [event(TOKEN, WALLET, FRIEND, 36n * ONE), event(TOKEN, WALLET, TOKEN, 4n * ONE)] })
    const fee = await check(body(transfer(TOKEN, FRIEND, 40n * ONE)))
    expect(codes(fee, 'warn')).toEqual([])
    expect(fee.simulation.assetChanges).toHaveLength(2)
  })

  it('is danger for an unlimited approval to an unknown contract, in every form', async () => {
    install({ contracts: [APP] })
    const calls_ = [
      approve(USDT, APP, MAX), approve(USDT, APP, 1n << 128n), approve(USDT, APP, 10n ** 18n), approve(TOKEN, APP, MAX - 5n),
      trigger(USDT, calldata('39509351', APP, MAX)), trigger(USDT, calldata('d73dd623', APP, MAX)),
    ]
    for (const tx of calls_) {
      const result = await check(body(tx))
      expect(result.verdict).toBe('danger')
      expect(codes(result, 'danger')).toEqual(['unlimited_approval'])
      expect(result.simulation.approvals).toMatchObject([{ owner: WALLET, spender: APP, unlimited: true, operator: false }])
    }
  })

  it('treats an approval for the whole supply as unlimited, a limited one as a warning and zero as a revoke', async () => {
    install({ contracts: [APP], supply: { [TOKEN]: 5_000n * ONE } })
    expect(codes(await check(body(approve(TOKEN, APP, 5_000n * ONE))), 'danger')).toEqual(['unlimited_approval'])
    const limited = await check(body(approve(TOKEN, APP, 50n * ONE)))
    expect(limited).toMatchObject({ verdict: 'warn', complete: true })
    expect(codes(limited, 'warn')).toEqual(['approval'])
    const revoke = await check(body(approve(USDT, APP, 0n)))
    expect(revoke).toMatchObject({ verdict: 'safe', complete: true })
    expect(codes(revoke)).toEqual(['tron_approval_revoke'])
    expect(codes(await check(body(trigger(USDT, calldata('66188463', APP, 5n)))))).toEqual(['tron_approval_revoke'])
  })

  it('says what is left of an allowance after a decrease, as severe as a new one', async () => {
    for (const selector of ['66188463', 'a457c2d7']) {
      const lower = body(trigger(USDT, calldata(selector, APP, 5n)))
      install({ contracts: [APP], logs: [approvalEvent(USDT, WALLET, APP, MAX - 5n)] })
      const unlimited = await check(lower)
      expect(codes(unlimited, 'danger')).toEqual(['unlimited_approval'])
      expect(unlimited.reasons[0]?.message).toContain('still unlimited after this decrease')
      expect(unlimited.reasons[0]?.explanation).toContain('set the allowance to zero instead')
      expect(unlimited.summary).toContain('still lets')
      expect(unlimited.simulation.approvals).toMatchObject([{ spender: APP, unlimited: true }])
      install({ contracts: [APP], logs: [approvalEvent(USDT, WALLET, APP, 7n * ONE)] })
      const limited = await check(lower)
      expect(codes(limited, 'danger')).toEqual([])
      expect(limited.reasons.find((item) => item.code === 'approval')?.explanation).toContain('can still take 7 USDT')
      // A right for somebody else is a new one.
      install({ contracts: [APP, TOKEN], logs: [approvalEvent(USDT, WALLET, TOKEN, MAX)] })
      expect((await check(lower)).reasons[0]?.message).toMatch(/^Unlimited allowance on/)
    }
    // Permit2 keeps its warning.
    install({ contracts: [PERMIT2], logs: [approvalEvent(USDT, WALLET, PERMIT2, MAX - 5n)] })
    const known = await check(body(trigger(USDT, calldata('66188463', PERMIT2, 5n))))
    expect(codes(known, 'warn')).toEqual(['unlimited_approval_known'])
    expect(known.reasons[0]?.explanation).toContain('meant to lower')
  })

  it('is danger for any approval to a plain account', async () => {
    const result = await check(body(approve(USDT, STRANGER, 5n * ONE)))
    expect(codes(result, 'danger')).toEqual(['approval_to_eoa'])
  })

  it('only warns for the SUN.io Permit2, and is danger for an NFT operator', async () => {
    install({ contracts: [PERMIT2, APP] })
    expect(codes(await check(body(approve(USDT, PERMIT2, MAX))), 'warn')).toEqual(['unlimited_approval_known'])
    const operator = await check(body(trigger(TOKEN, calldata('a22cb465', APP, 1n))))
    expect(codes(operator, 'danger')).toEqual(['approval_for_all'])
    expect(codes(await check(body(trigger(TOKEN, calldata('a22cb465', APP, 0n)))))).toContain('tron_approval_revoke')
  })

  it('says so when a right goes to the zero address', async () => {
    for (const data of [calldata('a22cb465', BLACK_HOLE, 1n), calldata('095ea7b3', BLACK_HOLE, MAX), calldata('39509351', BLACK_HOLE, MAX), calldata('d505accf', WALLET, BLACK_HOLE, MAX, 1n, 27n, 1n, 1n)]) {
      const result = await check(body(trigger(TOKEN, data)))
      expect(result.verdict, data.slice(0, 8)).toBe('safe')
      expect(codes(result), data.slice(0, 8)).toEqual(['tron_approval_revoke'])
      expect(result.reasons[0]?.explanation).toContain('nobody gets any rights')
      expect(result.summary).toContain('approves nobody')
    }
  })

  it('does not take the end of an NFT approval in a transfer for a new approval', async () => {
    const nft = (topic: string, a: string, b: string) => ({ address: evmHex(TOKEN).slice(2), topics: [topic, word(a), word(b), word(7n)], data: '' })
    install({ logs: [nft(approvalEvent(TOKEN, WALLET, APP, 1n).topics[0]!, WALLET, BLACK_HOLE), nft(event(TOKEN, WALLET, FRIEND, 1n).topics[0]!, WALLET, FRIEND)] })
    const result = await check(body(trigger(TOKEN, calldata('42842e0e', WALLET, FRIEND, 7n))))
    expect(result).toMatchObject({ verdict: 'warn', complete: true, simulation: { approvals: [] } })
    expect(codes(result)).toEqual(['tron_nft_transfer'])
  })

  it('reads Permit2 approvals and permits', async () => {
    install({ contracts: [PERMIT2, APP] })
    const direct = await check(body(trigger(PERMIT2, calldata('87517c45', USDT, APP, (1n << 160n) - 1n, 9_999_999_999n))))
    expect(codes(direct)).toEqual(expect.arrayContaining(['unlimited_approval', 'permit2']))
    expect(direct.simulation.approvals).toMatchObject([{ token: USDT, spender: APP, unlimited: true }])
    const permit = await check(body(trigger(USDT, calldata('d505accf', WALLET, APP, MAX, 1n, 27n, 1n, 1n))))
    expect(codes(permit, 'danger')).toEqual(['unlimited_approval'])
  })

  it('warns about transferFrom out of another wallet, and judges one out of the own wallet as a transfer', async () => {
    const pull = await check(body(trigger(USDT, calldata('23b872dd', FRIEND, STRANGER, 5n * ONE))))
    expect(codes(pull, 'warn')).toEqual(['transfer_from'])
    expect(pull.simulation.assetChanges).toEqual([{ asset: USDT, from: FRIEND, to: STRANGER, amount: '5000000' }])
    expect(codes(await check(body(trigger(USDT, calldata('23b872dd', FRIEND, WALLET, 5n * ONE)))), 'warn')).toEqual(['transfer_from'])
    install({ tokenBalances: { [USDT]: 5n * ONE } })
    expect(codes(await check(body(trigger(USDT, calldata('23b872dd', WALLET, STRANGER, 5n * ONE)))), 'danger')).toEqual(['balance_drain'])
  })

  it('never calls an unknown function safe, and still judges what the simulation shows', async () => {
    const claim = trigger(APP, calldata('4e71d92d'))
    const quiet = await check(body(claim))
    expect(quiet).toMatchObject({ verdict: 'warn', complete: false, coverage: { unchecked: [APP] } })
    expect(codes(quiet, 'warn')).toEqual(['tron_unknown_call'])
    install({ logs: [event(USDT, WALLET, STRANGER, 990n * ONE)] })
    expect(codes(await check(body(claim)), 'danger')).toEqual(['balance_drain'])
    install({ logs: [approvalEvent(USDT, WALLET, APP, MAX)], contracts: [APP] })
    expect(codes(await check(body(claim)), 'danger')).toEqual(['unlimited_approval'])
    // Somebody else's events are not the wallet's.
    install({ logs: [event(USDT, FRIEND, STRANGER, 990n * ONE), approvalEvent(USDT, FRIEND, APP, MAX)] })
    expect(codes(await check(body(claim)), 'danger')).toEqual([])
    // No data at all runs the fallback function.
    expect(codes(await check(body(trigger(APP, '')))) ).toContain('tron_unknown_call')
  })

  it('counts TRX sent with a call, and a swap that pays a fair amount back is not a drain', async () => {
    const swap = trigger(APP, calldata('fb3bdb41', 1n), { call_value: 950_000_000 })
    install({ logs: [] })
    const nothing = await check(body(swap))
    expect(codes(nothing, 'danger')).toEqual(['balance_drain'])
    expect(calls.find((call) => call.path === 'triggerconstantcontract')?.body.call_value).toBe(950_000_000)
    install({ logs: [event(USDT, APP, WALLET, 250n * ONE)] })
    expect(codes(await check(body(swap)), 'danger')).toEqual([])
    // One USDT for 950 TRX is not a price, it is there to look like one.
    install({ logs: [event(USDT, APP, WALLET, ONE)] })
    expect(codes(await check(body(swap)), 'danger')).toEqual(['balance_drain'])
    // A clean token nobody can value lowers it to a warning. One GoPlus has no record for does not.
    install({ logs: [event(TOKEN, APP, WALLET, ONE)] })
    expect(codes(await check(body(swap)), 'danger')).toEqual([])
    install({ logs: [event(TOKEN, APP, WALLET, ONE)] }, { [TOKEN]: 'none' })
    expect(codes(await check(body(swap)), 'danger')).toEqual(['balance_drain'])
    // Neither does a speck of a clean one.
    install({ logs: [event(TOKEN, APP, WALLET, 999n)] })
    expect(codes(await check(body(swap)), 'danger')).toEqual(['balance_drain'])
  })

  it('counts TRX that a contract pays out, unless that call was undone', async () => {
    const sell = trigger(APP, calldata('18cbafe5', 1n))
    const logs = [event(USDT, WALLET, APP, 1_000n * ONE)]
    install({ logs, internal: [paid(APP, WALLET, 3_300_000_000)] })
    const fair = await check(body(sell))
    expect(codes(fair, 'danger')).toEqual([])
    expect(fair.simulation.assetChanges).toContainEqual({ asset: 'TRX', from: APP, to: WALLET, amount: '3300000000' })
    install({ logs, internal: [{ ...paid(APP, WALLET, 3_300_000_000), rejected: true }] })
    expect(codes(await check(body(sell)), 'danger')).toEqual(['balance_drain'])
  })

  it('knows that wrapping TRX is not a drain', async () => {
    const wrap = await check(body(trigger(WTRX, 'd0e30db0', { call_value: 950_000_000 })))
    expect(wrap.verdict).toBe('warn')
    expect(codes(wrap, 'warn')).toEqual(['large_outflow'])
    const unwrap = await check(body(trigger(WTRX, calldata('2e1a7d4d', 10n * ONE))))
    expect(unwrap).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('flags control over a contract, with Tron addresses in the text', async () => {
    const result = await check(body(trigger(APP, calldata('f2fde38b', STRANGER))))
    expect(codes(result, 'danger')).toEqual(['ownership_transfer'])
    expect(result.reasons[0]?.message).toContain(STRANGER)
    expect(result.reasons[0]?.message).not.toContain('0x')
  })

  it('reports a revert, in both forms a node uses, and a contract that does not exist', async () => {
    const reason = `08c379a0${word(32n)}${word(3n)}${Buffer.from('NOP').toString('hex').padEnd(64, '0')}`
    install({ simulation: { result: { result: true, message: Buffer.from('REVERT opcode executed').toString('hex') }, constant_result: [reason], transaction: { ret: [{ ret: 'FAILED' }] } } })
    const reverted = await check(body(transfer(USDT, FRIEND, ONE)))
    expect(codes(reverted, 'warn')).toEqual(['reverted'])
    expect(reverted).toMatchObject({ simulation: { success: false, revertReason: 'NOP' }, coverage: { simulation: 'reverted' } })
    install({ simulation: { result: { code: 'CONTRACT_VALIDATE_ERROR', message: Buffer.from('Smart contract is not exist.').toString('hex') } } })
    expect((await check(body(transfer(TOKEN, FRIEND, ONE)))).simulation.revertReason).toBe('Smart contract is not exist.')
  })
})

describe('AccountPermissionUpdateContract', () => {
  const update = (owner: Json | null, actives: Json[], extra: Json = {}) => body(build('AccountPermissionUpdateContract', { ...(owner ? { owner } : {}), actives, ...extra }))
  const mine = permission([[WALLET, 1]])
  const myActive = permission([[WALLET, 1]], 1, ALL_RIGHTS)

  it('reads the operations bitmap', () => {
    expect([...operationIds(rights(1, 31, 46))!]).toEqual([1, 31, 46])
    const usual = operationIds(ALL_RIGHTS)!
    for (const id of [1, 2, 31, 54, 57]) expect(usual.has(id), String(id)).toBe(true)
    expect(usual.has(46)).toBe(false)
    for (const bad of ['', 'ff', 'z'.repeat(64)]) expect(operationIds(bad)).toBeNull()
  })

  it('is danger when another address becomes the owner', async () => {
    const result = await check(update(permission([[STRANGER, 1]]), [permission([[STRANGER, 1]], 1, ALL_RIGHTS)]))
    expect(result.verdict).toBe('danger')
    expect(codes(result, 'danger')).toEqual(['tron_owner_permission_change', 'tron_active_permission_change'])
    expect(result.summary).toMatch(/^Danger: do not sign this\. This hands your wallet to/)
    // The new key holder is looked up like a spender.
    expect(goplusCalls.some((url) => url.includes(STRANGER))).toBe(true)
  })

  it('is danger for every way to add an owner key', async () => {
    const cases: [string, Json][] = [
      ['alone beside the wallet', permission([[WALLET, 1], [STRANGER, 1]])],
      ['only together', permission([[WALLET, 1], [STRANGER, 1]], 2)],
      ['too light to act alone', permission([[WALLET, 2], [STRANGER, 1]], 2)],
      ['two that reach the threshold together', permission([[WALLET, 2], [STRANGER, 1], [APP, 1]], 2)],
    ]
    for (const [name, owner] of cases) {
      const result = await check(update(owner, [myActive]))
      expect(codes(result, 'danger'), name).toEqual(['tron_owner_permission_change'])
      expect(result.reasons[0]?.message, name).toContain(STRANGER)
    }
    const heavy = await check(update(permission([[WALLET, 1]], 5), [myActive]))
    expect(codes(heavy, 'danger')).toEqual(['tron_owner_permission_change'])
    expect(heavy.reasons[0]?.explanation).toContain('locked out')
  })

  it('is danger for an active permission that can move funds, and names the rights', async () => {
    for (const [ids, expected] of [[[1], 'send TRX'], [[31], 'approving every TRC-20 token'], [[46], 'change the permissions again'], [[57], 'delegate your energy'], [[17], 'use other rights']] as const) {
      const result = await check(update(mine, [myActive, permission([[STRANGER, 1]], 1, rights(...ids))]))
      expect(codes(result, 'danger'), expected).toEqual(['tron_active_permission_change'])
      expect(result.reasons[0]?.message).toContain(expected)
    }
  })

  it('warns for an active permission that can only vote or collect rewards', async () => {
    const result = await check(update(mine, [myActive, permission([[FRIEND, 1]], 1, rights(4, 13))]))
    expect(result.verdict).toBe('warn')
    expect(codes(result, 'warn')).toEqual(['tron_active_permission_change'])
  })

  it('is danger when the own key of the wallet comes off a shared owner permission', async () => {
    const [A, B] = [FRIEND, APP]
    const active = permission([[A, 1], [B, 1]], 2, ALL_RIGHTS)
    const before = (keys: [string, number][], threshold: number) => install({ account: { owner_permission: permission(keys, threshold), active_permission: [active] } })
    before([[WALLET, 1], [A, 1], [B, 1]], 2)
    const out = await check(update(permission([[A, 1], [B, 1]], 2), [active]))
    expect(out).toMatchObject({ verdict: 'danger', complete: true })
    expect(codes(out, 'danger')).toEqual(['tron_owner_permission_change'])
    expect(out.reasons[0]?.message).toContain("removes the account's own key")
    expect(out.reasons[0]?.explanation).toContain('takes your own key off the owner permission, so you lose all owner rights')
    // Also when the rest cannot reach the threshold, when the own key stays with no weight, and when somebody new comes on.
    for (const [name, owner] of [
      ['one left', permission([[A, 1]], 2)], ['no weight', permission([[WALLET, 0], [A, 1], [B, 1]], 2)], ['a new key', permission([[A, 1], [STRANGER, 1]], 2)],
    ] as const) {
      const result = await check(update(owner, [active]))
      expect(codes(result, 'danger'), name).toEqual(['tron_owner_permission_change'])
      expect(result.reasons[0]?.explanation, name).toContain('your own key off the owner permission')
    }
    // Two owners who could each act alone.
    before([[WALLET, 1], [A, 1]], 1)
    expect((await check(update(permission([[A, 1]], 1), [active]))).reasons[0]?.explanation).toContain('your own key off the owner permission')
    // Still on it, and counting for less.
    before([[WALLET, 1], [A, 1], [B, 1]], 2)
    const weaker = await check(update(permission([[WALLET, 1], [A, 1], [B, 1]], 3), [active]))
    expect(codes(weaker, 'danger')).toEqual([])
    expect(codes(weaker, 'warn')).toEqual(['tron_owner_key_weaker', 'tron_permission_update'])
    // Never on it: nothing is lost.
    before([[A, 1], [B, 1]], 2)
    expect(codes(await check(update(permission([[A, 1], [B, 1]], 2), [active])), 'danger')).toEqual([])
  })

  it('reads an update that puts the own key of the wallet on an owner permission it was not on', async () => {
    const [A, B] = [FRIEND, APP]
    const active = permission([[A, 1], [B, 1]], 2, ALL_RIGHTS)
    const strangers = permission([[STRANGER, 1]], 1, ALL_RIGHTS)
    const both: [string, number][] = [[A, 1], [B, 1]]
    for (const [name, before, after, actives, danger] of [
      ['joins two others', permission(both, 2), permission([...both, [WALLET, 1]], 2), [active], []],
      ['joins with less weight', permission([[A, 1]]), permission([[A, 2], [WALLET, 1]], 2), [active], []],
      ['joins while a stranger gets every active right', permission(both, 2), permission([...both, [WALLET, 1]], 2), [active, strangers], ['tron_active_permission_change']],
      ['joins without weight', permission(both, 2), permission([...both, [WALLET, 0]], 2), [active], []],
      ['had no weight', permission([...both, [WALLET, 0]], 2), permission([...both, [WALLET, 1]], 2), [active], []],
      ['joins and can act alone', permission(both, 2), permission([...both, [WALLET, 2]], 2), [active], []],
      ['joins while the others need more', permission(both, 2), permission([...both, [WALLET, 1]], 3), [active], []],
      ['joins while one of the others leaves', permission(both, 2), permission([[A, 1], [WALLET, 1]], 2), [active], []],
      ['joins while the others need less', permission(both, 2), permission([...both, [WALLET, 1]], 1), [active], ['tron_owner_permission_change']],
      ['is the only one, below the threshold', permission(both, 2), permission([[WALLET, 1]], 2), [myActive], []],
      ['is on neither', permission(both, 2), permission(both, 2), [active], []],
    ] as [string, Json, Json, Json[], string[]][]) {
      install({ account: { owner_permission: before, active_permission: [active] } })
      const result = await check(update(after, actives))
      expect(codes(result, 'danger'), name).toEqual(danger)
      expect(result, name).toMatchObject({ verdict: danger.length > 0 ? 'danger' : 'warn', complete: true })
      // The own key gains rights here, so nothing may say that it counts for less.
      expect(codes(result), name).not.toContain('tron_owner_key_weaker')
    }
  })

  it('says when the own key of the wallet loses its active rights', async () => {
    const shared = permission([[WALLET, 1], [FRIEND, 1]], 2)
    const both = permission([[WALLET, 1], [FRIEND, 1]], 2, ALL_RIGHTS)
    // It keeps its place on the owner permission, so it is a warning. The other two could act together before.
    const three: [string, number][] = [[WALLET, 1], [FRIEND, 1], [APP, 1]]
    install({ account: { owner_permission: permission(three, 2), active_permission: [permission(three, 2, ALL_RIGHTS)] } })
    const off = await check(update(permission(three, 2), [permission(three.slice(1), 2, ALL_RIGHTS)]))
    expect(codes(off, 'danger')).toEqual([])
    expect(codes(off, 'warn')).toEqual(['tron_own_key_removed', 'tron_permission_update'])
    // It was on the active permission only, so nothing is left.
    const others = permission([[FRIEND, 1], [APP, 1]], 2)
    install({ account: { owner_permission: others, active_permission: [permission([[WALLET, 1]], 1, rights(1)), permission([[FRIEND, 1]], 1, rights(1))] } })
    const gone = await check(update(others, [permission([[FRIEND, 1]], 1, rights(1))]))
    expect(codes(gone, 'danger')).toEqual(['tron_own_key_removed'])
    expect(gone.reasons[0]?.explanation).toContain('no rights left')
    // It could act alone, and now needs the other one.
    install({ account: { owner_permission: shared, active_permission: [myActive] } })
    const alone = await check(update(shared, [both]))
    expect(codes(alone, 'danger')).toEqual([])
    expect(codes(alone, 'warn')).toEqual(['tron_own_key_weaker', 'tron_permission_update'])
    expect(alone.reasons[0]?.explanation).toContain('send TRX')
    // The only owner can always set its active rights again.
    install({ account: { active_permission: [myActive] } })
    expect(await check(update(mine, [permission([[WALLET, 1]], 1, rights(1))]))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('judges a missing bitmap as every right', async () => {
    const result = await check(update(mine, [permission([[STRANGER, 1]])]))
    expect(codes(result, 'danger')).toEqual(['tron_active_permission_change'])
    expect(result.complete).toBe(false)
  })

  it('is safe when only the wallet itself has rights, also when that takes back control', async () => {
    const own = await check(update(mine, [myActive]))
    expect(own).toMatchObject({ verdict: 'safe', complete: true })
    expect(codes(own)).toEqual(['tron_permission_self'])
    install({ account: { owner_permission: permission([[WALLET, 1], [STRANGER, 1]]), active_permission: [permission([[STRANGER, 1]], 1, ALL_RIGHTS)] } })
    const recover = await check(update(mine, [myActive]))
    expect(recover.verdict).toBe('safe')
    expect(codes(recover)).toEqual(expect.arrayContaining(['tron_permission_self', 'tron_shared_control']))
  })

  it('warns, not more, when an existing shared wallet stays as it is', async () => {
    const shared = permission([[WALLET, 1], [FRIEND, 1]], 2)
    const active = permission([[WALLET, 1], [FRIEND, 1]], 2, ALL_RIGHTS)
    install({ account: { owner_permission: shared, active_permission: [active] } })
    const same = await check(update(shared, [active]))
    expect(codes(same, 'danger')).toEqual([])
    expect(codes(same, 'warn')).toEqual(['tron_permission_update'])
    // A lower threshold lets the friend act alone, and one more right is a new right.
    expect(codes(await check(update(permission([[WALLET, 1], [FRIEND, 1]], 1), [active])), 'danger')).toEqual(['tron_owner_permission_change'])
    install({ account: { active_permission: [permission([[FRIEND, 1]], 1, rights(1))] } })
    expect(codes(await check(update(mine, [permission([[FRIEND, 1]], 1, rights(1))])), 'danger')).toEqual([])
    expect(codes(await check(update(mine, [permission([[FRIEND, 1]], 1, rights(1, 31))])), 'danger')).toEqual(['tron_active_permission_change'])
  })

  it('assumes nothing about existing rights when the account cannot be read', async () => {
    install({ accountsDown: true })
    const shared = await check(update(permission([[WALLET, 1], [FRIEND, 1]], 2), [myActive]))
    expect(codes(shared, 'danger')).toEqual(['tron_owner_permission_change'])
    const own = await check(update(mine, [myActive]))
    expect(own).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('warns about a witness key and about an update Tron would refuse', async () => {
    expect(codes(await check(update(mine, [myActive], { witness: permission([[FRIEND, 1]]) })), 'warn')).toEqual(['tron_witness_permission'])
    const missing = await check(update(null, [myActive]))
    expect(codes(missing, 'warn')).toEqual(['tron_permission_invalid'])
    expect(missing.complete).toBe(false)
  })

  it('is danger when two existing keys can act together without the wallet for the first time', async () => {
    const [A, B, C] = [FRIEND, APP, TOKEN]
    const withA = permission([[WALLET, 1], [A, 1]], 2)
    const withB = (operations = ALL_RIGHTS) => permission([[WALLET, 1], [B, 1]], 2, operations)
    const pair = (operations = ALL_RIGHTS) => permission([[A, 1], [B, 1]], 2, operations)
    install({ account: { owner_permission: withA, active_permission: [withB()] } })
    const result = await check(update(withA, [withB(), pair()]))
    expect(result).toMatchObject({ verdict: 'danger', complete: true })
    expect(codes(result, 'danger')).toEqual(['tron_active_permission_change'])
    expect(result.reasons[0]?.explanation).toContain('can act together without your signature')
    expect(result.reasons[0]?.message).toContain(`${A}, ${B}`)
    // One right is enough. Voting is not a danger. With the wallet still needed, nothing changes.
    expect(codes(await check(update(withA, [withB(), pair(rights(1))])), 'danger')).toEqual(['tron_active_permission_change'])
    const vote = await check(update(withA, [withB(), pair(rights(4))]))
    expect(codes(vote, 'danger')).toEqual([])
    expect(codes(vote, 'warn')).toEqual(['tron_active_permission_change', 'tron_permission_update'])
    expect(codes(await check(update(withA, [withB(), permission([[WALLET, 1], [A, 1], [B, 1]], 3, ALL_RIGHTS)])), 'danger')).toEqual([])
    // A missing bitmap is every right.
    const blind = await check(update(withA, [withB(), permission([[A, 1], [B, 1]], 2)]))
    expect(codes(blind, 'danger')).toEqual(['tron_active_permission_change'])
    expect(blind.complete).toBe(false)
    // What the two could do together before is not new, and one more right is.
    install({ account: { owner_permission: withA, active_permission: [withB(), pair(rights(1))] } })
    expect(codes(await check(update(withA, [withB(), pair(rights(1))])), 'danger')).toEqual([])
    const more = await check(update(withA, [withB(), pair(rights(1, 31))]))
    expect(codes(more, 'danger')).toEqual(['tron_active_permission_change'])
    expect(more.reasons[0]?.message).toContain('approving every TRC-20 token')
    expect(more.reasons[0]?.message).not.toContain('send TRX')
    // Owners who reach the threshold together already have every right.
    const owners = permission([[WALLET, 1], [A, 1], [B, 1]], 2)
    install({ account: { owner_permission: owners, active_permission: [myActive] } })
    expect(codes(await check(update(owners, [myActive, pair()])), 'danger')).toEqual([])
    // Three keys had to agree, and now two of them are enough. Only those two are named.
    install({ account: { owner_permission: withA, active_permission: [withB(), permission([[A, 1], [B, 1], [C, 1]], 3, ALL_RIGHTS)] } })
    const fewer = await check(update(withA, [permission([[A, 2], [B, 2], [C, 1]], 4, ALL_RIGHTS)]))
    expect(codes(fewer, 'danger')).toEqual(['tron_active_permission_change'])
    expect(fewer.reasons.find((item) => item.severity === 'danger')?.message).toContain(`${A}, ${B} act together`)
  })

  it('never calls an update safe that Tron would refuse', async () => {
    const shared = permission([[WALLET, 1], [FRIEND, 1]], 2)
    install({ account: { owner_permission: shared, active_permission: [myActive] } })
    const high = await check(update(permission([[WALLET, 1]], 2), [myActive]))
    expect(high).toMatchObject({ verdict: 'warn', complete: true })
    expect(codes(high, 'warn')).toEqual(['tron_permission_invalid'])
    expect(codes(high)).not.toContain('tron_permission_self')
    expect(high.reasons.find((item) => item.code === 'tron_permission_invalid')?.message).toContain('needs a weight of 2, and all its keys together have 1')
    install()
    for (const [name, tx, text] of [
      ['active threshold', update(mine, [permission([[WALLET, 1]], 2, ALL_RIGHTS)]), 'needs a weight of 2'],
      ['active without keys', update(mine, [myActive, permission([], 1, ALL_RIGHTS)]), 'has no keys'],
      ['active without a threshold', update(mine, [permission([[WALLET, 1]], 0, ALL_RIGHTS)]), 'has no threshold'],
      ['a key without weight', update(mine, [myActive, permission([[WALLET, 0]], 1, ALL_RIGHTS)]), 'has a key without weight'],
      ['a key listed twice', update(permission([[WALLET, 1], [WALLET, 1]], 2), [myActive]), 'lists a key twice'],
      ['an owner bitmap', update(permission([[WALLET, 1]], 1, ALL_RIGHTS), [myActive]), 'operations bitmap'],
      ['nine active permissions', update(mine, Array.from({ length: 9 }, () => myActive)), 'more than 8 active permissions'],
      ['a witness threshold', update(mine, [myActive], { witness: permission([[WALLET, 1]], 2) }), 'The witness permission needs a weight of 2'],
    ] as [string, unknown, string][]) {
      const result = await check(tx)
      expect(result.verdict, name).toBe('warn')
      expect(codes(result, 'warn'), name).toEqual(['tron_permission_invalid'])
      expect(result.reasons.map((item) => item.message).join(' '), name).toContain(text)
    }
    // It never hides the danger next to it.
    expect((await check(update(permission([[STRANGER, 1]], 2), [myActive]))).verdict).toBe('danger')
  })

  it('answers every combination of current and new keys', async () => {
    const people = [WALLET, FRIEND, APP]
    const sets = Array.from({ length: 27 }, (_, i) => people.flatMap((who, at): [string, number][] => {
      const weight = Math.floor(i / 3 ** at) % 3
      return weight > 0 ? [[who, weight]] : []
    })).filter((keys) => keys.length > 0)
    const plain = (keys: [string, number][], threshold: number, operations = '') => ({ threshold: BigInt(threshold), operations, keys: keys.map(([address, weight]) => ({ address, weight: BigInt(weight) })) })
    for (const old of sets) for (const oldThreshold of [1, 2, 3]) for (const now of sets) for (const threshold of [1, 2, 3]) {
      const before = { owner: plain(old, oldThreshold), actives: [plain(old, oldThreshold, ALL_RIGHTS)] }
      const others = now.filter(([who]) => who !== WALLET)
      for (const value of [
        { owner: plain(now, threshold), witness: null, actives: [plain([[WALLET, 1]], 1, ALL_RIGHTS)] },
        { owner: plain([[WALLET, 1]], 1), witness: null, actives: [plain(now, threshold, ALL_RIGHTS)] },
      ]) {
        const { reasons } = permissionRules(WALLET, value, before)
        const name = JSON.stringify({ old, oldThreshold, now, threshold })
        expect(reasons.length, name).toBeGreaterThan(0)
        // Whoever can newly act without the wallet is a danger, and only an update for the wallet alone passes without a warning.
        const total = (keys: [string, number][]) => keys.reduce((all, [who, weight]) => all + (others.some(([other]) => other === who) ? weight : 0), 0)
        if (total(now) >= threshold && total(old) < oldThreshold) expect(reasons.some((item) => item.severity === 'danger'), name).toBe(true)
        if (reasons.every((item) => item.severity === 'info')) expect([others.length, now[0]![1] >= threshold], name).toEqual([0, true])
      }
    }
  })

  it('decodes the same update from raw hex', async () => {
    const tx = build('AccountPermissionUpdateContract', { owner: permission([[STRANGER, 1]]), actives: [myActive] })
    expect(codes(await check(body(tx.raw_data_hex)), 'danger')).toEqual(['tron_owner_permission_change'])
  })
})

describe('staking, delegation and account contracts', () => {
  it('describes delegation, and warns only when it is locked', async () => {
    const free = await check(body(build('DelegateResourceContract', { receiver_address: FRIEND, balance: 10_000_000, resource: 'ENERGY' })))
    expect(free).toMatchObject({ verdict: 'safe', complete: true })
    expect(free.summary).toContain('lends energy from 10 TRX of staked TRX to')
    const locked = await check(body(build('DelegateResourceContract', { receiver_address: FRIEND, balance: 10_000_000, resource: 'ENERGY', lock: true, lock_period: 864_000 })))
    expect(codes(locked, 'warn')).toEqual(['tron_delegate_resource'])
    expect(locked.reasons[0]?.explanation).toContain('30 days')
    install({}, { [FRIEND]: cleanAddress({ phishing_activities: '1' }) })
    expect((await check(body(build('DelegateResourceContract', { receiver_address: FRIEND, balance: 10_000_000 })))).verdict).toBe('danger')
  })

  it('describes staking and unstaking', async () => {
    const stake = await check(body(build('FreezeBalanceV2Contract', { frozen_balance: 100_000_000, resource: 'ENERGY' })))
    expect(stake).toMatchObject({ verdict: 'safe', complete: true })
    expect(stake.reasons[0]?.explanation).toContain('14 days')
    expect(codes(await check(body(build('FreezeBalanceV2Contract', { frozen_balance: 990_000_000 }))), 'warn')).toEqual(['tron_large_stake'])
    for (const [type, fields] of [
      ['UnfreezeBalanceV2Contract', { unfreeze_balance: 5_000_000 }], ['UnDelegateResourceContract', { receiver_address: STRANGER, balance: 5 }], ['WithdrawExpireUnfreezeContract', {}],
      ['CancelAllUnfreezeV2Contract', {}], ['WithdrawBalanceContract', {}], ['VoteWitnessContract', { votes: [{ vote_address: FRIEND, vote_count: 3 }] }],
      ['AccountUpdateContract', { account_name: 'me' }], ['SetAccountIdContract', { account_id: 'me' }], ['AccountCreateContract', { account_address: FRIEND }],
    ] as [string, Json][]) {
      const result = await check(body(build(type, fields)))
      expect(result, type).toMatchObject({ verdict: 'safe', complete: true, contractType: type })
    }
  })

  it('warns about contract settings, deployment and contract types it does not read', async () => {
    for (const type of ['ClearABIContract', 'UpdateSettingContract']) {
      expect(codes(await check(body(build(type, { contract_address: APP }))), 'warn'), type).toEqual(['tron_contract_settings'])
    }
    for (const [type, code] of [['CreateSmartContract', 'tron_contract_create'], ['ExchangeTransactionContract', 'tron_unknown_contract']] as const) {
      const result = await check(body(build(type, { exchange_id: 1 })))
      expect(codes(result, 'warn'), type).toEqual([code])
      expect(result.complete, type).toBe(false)
    }
  })

  it('mentions the permission a transaction is signed under', async () => {
    const result = await check(body(build('TransferContract', { to_address: FRIEND, amount: 1_000_000 }, { permission: 2 })))
    expect(result.verdict).toBe('safe')
    expect(codes(result)).toContain('tron_permission_id')
  })
})

describe('address poisoning on Tron', () => {
  /** Two real addresses with the same start and the same last four characters, found by search. */
  const KNOWN = person(0x10035b)
  const FAKE = person(0x100857)

  it('is danger for a recipient, spender, contract, delegate or key that only looks like a known address', async () => {
    expect([KNOWN.slice(-4), KNOWN.slice(0, 5)]).toEqual([FAKE.slice(-4), FAKE.slice(0, 5)])
    expect(KNOWN).not.toBe(FAKE)
    install({ contracts: [FAKE] })
    for (const [tx, role] of [
      [send(FAKE, ONE), 'recipient'], [build('TransferAssetContract', { to_address: FAKE, asset_name: '1', amount: 1 }), 'recipient'], [transfer(USDT, FAKE, ONE), 'recipient'],
      [approve(USDT, FAKE, ONE), 'spender'], [transfer(FAKE, FRIEND, ONE), 'contract'], [build('DelegateResourceContract', { receiver_address: FAKE, balance: 1 }), 'recipient'],
      [build('AccountPermissionUpdateContract', { owner: permission([[FAKE, 1]]), actives: [permission([[WALLET, 1]], 1, ALL_RIGHTS)] }), 'spender'],
    ] as const) {
      // The list may be written as base58 or as hex.
      for (const known of [KNOWN, `41${evmHex(KNOWN).slice(2)}`]) {
        const result = await check(body(tx, { recentAddresses: [FRIEND, known] }))
        expect(result.verdict).toBe('danger')
        expect(codes(result, 'danger')).toContain('address_lookalike')
        expect(result.lookalikes).toMatchObject([{ address: FAKE, lookalikeOf: KNOWN, role }])
        expect(result.lookalikes![0]!.matchingEnd).toBe(4)
      }
    }
    expect(codes(await check(body(send(FAKE, ONE), { recentAddresses: [KNOWN, FAKE] })), 'warn')).toEqual(['address_lookalike'])
    expect(codes(await check(body(send(FAKE, ONE))))).not.toContain('address_lookalike')
  })

  it('normalizes the known addresses, counts the bad ones, and is quiet for a known recipient', async () => {
    const tx = send(FRIEND, ONE)
    const { known } = parseTronTx(body(tx, { recentAddresses: [`41${evmHex(FRIEND).slice(2)}`, FRIEND, FRIEND.toLowerCase(), 'x'], knownAddresses: [USDT] }))
    expect(known).toEqual({ list: [FRIEND, USDT], skipped: 2 })
    const result = await check(body(tx, { recentAddresses: [FRIEND, 'x'] }))
    expect(result.verdict).toBe('safe')
    expect(codes(result)).toContain('known_addresses_partial')
    expect(result.lookalikes).toBeUndefined()
  })
})

describe('GoPlus on Tron', () => {
  it('is danger for a flagged recipient, spender, contract and permission key', async () => {
    const flagged = { [STRANGER]: cleanAddress({ stealing_attack: '1' }) }
    install({ contracts: [STRANGER] }, flagged)
    for (const tx of [
      send(STRANGER, ONE), transfer(USDT, STRANGER, ONE), approve(USDT, STRANGER, ONE), trigger(STRANGER, calldata('4e71d92d')),
      build('AccountPermissionUpdateContract', { owner: permission([[STRANGER, 1]]), actives: [permission([[WALLET, 1]], 1, ALL_RIGHTS)] }),
    ]) {
      const result = await check(body(tx))
      expect(result.verdict).toBe('danger')
      expect(codes(result, 'danger')).toContain('address_malicious')
    }
  })

  it('reads token flags, and keeps issuer powers quiet for trusted tokens', async () => {
    const tx = transfer(TOKEN, FRIEND, ONE)
    for (const [record, severity, code] of [
      [cleanToken({ is_honeypot: '1' }), 'danger', 'honeypot'], [cleanToken({ cannot_sell_all: '1' }), 'danger', 'cannot_sell'], [cleanToken({ is_airdrop_scam: '1' }), 'danger', 'airdrop_scam'],
      [cleanToken({ fake_token: { value: 1, true_token_address: USDT } }), 'danger', 'fake_token'], [cleanToken({ owner_change_balance: '1' }), 'danger', 'token_balance_mutable'],
      [cleanToken({ sell_tax: '0.6' }), 'danger', 'high_tax'], [cleanToken({ sell_tax: '0.2' }), 'warn', 'high_tax'], [cleanToken({ is_mintable: '1' }), 'warn', 'token_mintable'],
      [cleanToken({ is_open_source: '0' }), 'warn', 'token_closed_source'], [cleanToken({ is_proxy: '1' }), 'warn', 'token_upgradeable'], [cleanToken({ is_blacklisted: '1' }), 'warn', 'token_blacklist'],
      // A flag counts even in a record that is not complete.
      [{ is_honeypot: '1' }, 'danger', 'honeypot'],
    ] as const) {
      install({}, { [TOKEN]: record })
      expect(codes(await check(body(tx)), severity), code).toEqual([code])
    }
    install({}, { [TOKEN]: cleanToken({ is_mintable: '1', trust_list: '1' }), [USDT]: { is_open_source: '1', is_mintable: '1', is_blacklisted: '1' } })
    expect((await check(body(tx))).verdict).toBe('safe')
    expect((await check(body(transfer(USDT, FRIEND, ONE))))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('accepts a result key in lowercase and keeps symbols harmless', async () => {
    install({}, { [TOKEN]: cleanToken({ token_symbol: 'A<b>‮' + 'x'.repeat(40) }) })
    const mocked = globalThis.fetch
    globalThis.fetch = async (target, init) => {
      const response = await mocked(target, init)
      if (!String(target).includes('/token_security/')) return response
      return new Response((await response.text()).replace(TOKEN, TOKEN.toLowerCase()))
    }
    const result = await check(body(transfer(TOKEN, FRIEND, ONE)))
    expect(result).toMatchObject({ verdict: 'safe', complete: true })
    expect(result.summary).toContain('Abxxxxxxxxxx (')
  })

  it('is never safe when GoPlus is down, has no record, or only part of one', async () => {
    const tx = transfer(TOKEN, FRIEND, ONE)
    for (const [name, goplus, state] of [
      ['all down', { '*': 'down' }, 'failed'], ['token down', { [TOKEN]: 'down' }, 'failed'], ['address down', { [FRIEND]: 'down' }, 'failed'],
      ['no token', { [TOKEN]: 'none' }, 'answered'], ['no address', { [FRIEND]: 'none' }, 'answered'], ['part of a token', { [TOKEN]: { is_open_source: '1', is_honeypot: '0' } }, 'answered'],
    ] as const) {
      clearGoPlusRateLimitForTests()
      install({}, goplus)
      const result = await check(body(tx))
      expect(result, name).toMatchObject({ verdict: 'warn', complete: false, providers: { goplus: state } })
      expect(result.score, name).toBeLessThanOrEqual(85)
      expect(codes(result, 'info').includes('provider_failed'), name).toBe(state === 'failed')
    }
    install({}, { '*': 'down' })
    expect(await check(body(send(FRIEND, ONE)))).toMatchObject({ verdict: 'warn', complete: false })
  })

  it('uses the KV cache, and does not call while the breaker is open', async () => {
    const kv = new Kv()
    await check(body(transfer(USDT, FRIEND, ONE)), env(kv))
    expect([...kv.store.keys()]).toEqual(expect.arrayContaining([`goplus:tron:token:${USDT}`, `goplus:tron:addr:${FRIEND}`]))
    expect(kv.store.get(`goplus:tron:token:${USDT}`)).not.toContain('holders')
    resetCalls()
    await check(body(transfer(USDT, FRIEND, 2n * ONE)), env(kv))
    expect(goplusCalls).toHaveLength(0)
    const limited = new Kv()
    limited.store.set(GOPLUS_RATE_LIMIT_KEY, String(Date.now() + 30_000))
    expect(await check(body(send(FRIEND, ONE)), env(limited))).toMatchObject({ verdict: 'warn', complete: false, providers: { goplus: 'failed' } })
    expect(goplusCalls).toHaveLength(0)
  })

  it('looks up a bounded number of tokens, and the rest are gaps', async () => {
    const tokens = Array.from({ length: TOKEN_CAP + 2 }, (_, i) => person(0x5000 + i))
    install({ logs: tokens.map((token) => event(token, WALLET, FRIEND, 1n)) })
    const result = await check(body(trigger(APP, calldata('4e71d92d'))))
    expect(goplusCalls.filter((url) => url.includes('token_security'))).toHaveLength(TOKEN_CAP)
    expect(result.coverage.unchecked).toEqual(expect.arrayContaining(tokens.slice(TOKEN_CAP)))
  })
})

describe('Tron RPC', () => {
  it('uses TRON_RPC_URL first, then the public nodes', async () => {
    expect(tronRpcs(env())).toEqual([GRID, PUBLICNODE])
    expect(tronRpcs(env(undefined, { TRON_RPC_URL: ' https://tron.test/base/ ' }))).toEqual(['https://tron.test/base', GRID, PUBLICNODE])
    await check(body(send(FRIEND, ONE)), env(undefined, { TRON_RPC_URL: 'https://tron.test/base/' }))
    expect(new Set(calls.map((call) => call.url))).toEqual(new Set(['https://tron.test/base']))
  })

  it('sends the TronGrid key to TronGrid only, as a header, and never repeats it', async () => {
    const lines: string[] = []
    const log = console.log
    console.log = (line: string) => void lines.push(line)
    install({ down: ['https://tron.test/base', GRID] })
    try {
      const result = await check(body(send(FRIEND, ONE)), env(undefined, { TRON_RPC_URL: 'https://tron.test/base', TRONGRID_API_KEY: 'grid-secret' }))
      expect(JSON.stringify(result)).not.toContain('grid-secret')
    } finally {
      console.log = log
    }
    expect(lines.join('\n')).not.toMatch(/grid-secret|T[1-9A-HJ-NP-Za-km-z]{33}/)
    for (const call of calls) {
      expect(call.headers['TRON-PRO-API-KEY'], call.url).toBe(call.url === GRID ? 'grid-secret' : undefined)
      expect(call.init?.redirect).toBe('manual')
      expect(call.url + JSON.stringify(call.body)).not.toContain('grid-secret')
    }
    expect(new Set(calls.map((call) => call.url)).size).toBe(3)
  })

  it('moves on to the next node, and is incomplete when none answers', async () => {
    install({ down: [GRID] })
    expect(await check(body(send(FRIEND, ONE)))).toMatchObject({ verdict: 'safe', complete: true })
    install({ down: true })
    for (const tx of [send(FRIEND, ONE), transfer(USDT, FRIEND, ONE), build('VoteWitnessContract', { votes: [] }), approve(USDT, APP, 0n)]) {
      resetTronRpcCache()
      const result = await check(body(tx))
      expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'unavailable' }, simulation: { success: false } })
      expect(codes(result)).toContain('provider_failed')
    }
    // What the calldata says is still judged.
    expect((await check(body(approve(USDT, APP, MAX)))).verdict).toBe('danger')
  })

  it('still finds a flagged recipient while every node hangs', async () => {
    install({}, { [STRANGER]: cleanAddress({ cybercrime: '1' }) })
    const mocked = globalThis.fetch
    const stop = new AbortController()
    globalThis.fetch = (target, init) => String(target).includes('gopluslabs')
      ? mocked(target, init)
      : new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true }))
    setTimeout(() => stop.abort(), 50)
    const { runTronCheck } = await import('../src/tron/check')
    const result = await runTronCheck(env(), parseTronTx(body(send(STRANGER, ONE))), stop.signal)
    expect(codes(result, 'danger')).toEqual(['address_malicious'])
    expect(result).toMatchObject({ complete: false, coverage: { accountState: 'unavailable', addressReputation: 'ok' } })
  })

  it('does not trust a node of another network', async () => {
    install({ wrongChain: true })
    const result = await check(body(transfer(USDT, FRIEND, ONE)))
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'wrong_chain', simulation: 'wrong_chain' } })
    expect(codes(result)).toContain('tron_rpc_wrong_chain')
    expect(calls.every((call) => call.path === 'getblockbynum')).toBe(true)
    resetTronRpcCache()
    install({ wrongChain: [GRID] })
    expect((await check(body(send(FRIEND, ONE)))).verdict).toBe('safe')
  })

  it('is incomplete when only the simulation, a balance, a spender or the events are missing', async () => {
    install({ simulationDown: true })
    expect(await check(body(transfer(USDT, FRIEND, ONE)))).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'unavailable', accountState: 'ok' } })
    install({ tokenBalances: { [USDT]: null } })
    expect(await check(body(transfer(USDT, FRIEND, ONE)))).toMatchObject({ verdict: 'warn', complete: false })
    install({ logs: [] })
    expect(await check(body(transfer(USDT, FRIEND, ONE)))).toMatchObject({ verdict: 'warn', complete: false })
    install({ accountsDown: true })
    expect((await check(body(approve(USDT, APP, 5n * ONE)))).coverage.unchecked).toContain(APP)
    for (const rawAccount of [{ address: STRANGER, balance: 5 }, { address: WALLET, balance: -5 }, { address: WALLET, balance: '5' }, { address: WALLET, owner_permission: {} }]) {
      install({ rawAccount: rawAccount as Json })
      expect(await check(body(send(FRIEND, ONE))), JSON.stringify(rawAccount)).toMatchObject({ verdict: 'warn', complete: false })
    }
  })

  it('is never safe when an event or an internal transaction cannot be read', async () => {
    const tx = transfer(USDT, FRIEND, ONE)
    const good = event(USDT, WALLET, FRIEND, ONE)
    const incomplete = async (name: string, node: Parameters<typeof install>[0]) => {
      install(node)
      const result = await check(body(tx))
      expect(result, name).toMatchObject({ verdict: 'warn', complete: false, coverage: { simulation: 'ok' } })
      expect(result.coverage.notes.join(' '), name).toContain('not fully simulated')
    }
    const hidden = event(USDT, WALLET, STRANGER, 900n * ONE)
    for (const [name, log] of [
      ['garbage', { foo: 'bar' }], ['null', null], ['text', 'log'], ['no address', { ...hidden, address: undefined }], ['a bad address', { ...hidden, address: 'zz' }], ['a short topic', { ...hidden, topics: ['ddf252ad'] }],
      ['a topic that is a number', { ...hidden, topics: [hidden.topics[0], 5, 6] }], ['topics that are text', { ...hidden, topics: hidden.topics.join('') }], ['data that is not hex', { ...hidden, data: 'xyz' }],
      ['half a byte of data', { ...hidden, data: '0' }], ['data that is a number', { ...hidden, data: 5 }], ['no amount', { ...hidden, data: '' }], ['an approval without an amount', { ...approvalEvent(USDT, WALLET, APP, MAX), data: undefined }],
      // The topics or the amount can be under a name Custos does not know.
      ['topics under another name', { address: hidden.address, topic_list: hidden.topics, data: hidden.data }], ['data under another name', { address: hidden.address, topics: [], raw: hidden.data }],
    ] as [string, unknown][]) {
      await incomplete(`only ${name}`, { logs: [log] })
      await incomplete(`also ${name}`, { logs: [good, log] })
    }
    await incomplete('one more field', { logs: [{ ...good, extra: 1 }] })
    // What can be read of such a log still counts.
    install({ logs: [good, { ...hidden, extra: 1 }] })
    expect(await check(body(tx))).toMatchObject({ verdict: 'danger', complete: false })
    await incomplete('logs that are not a list', { logs: { 0: good } as unknown as unknown[] })
    const inner = paid(APP, WALLET, 5)
    for (const [name, call] of [
      ['garbage', { foo: 'bar' }], ['null', null], ['no caller', { ...inner, caller_address: undefined }], ['a bad receiver', { ...inner, transferTo_address: 'zz' }], ['no values', { ...inner, callValueInfo: undefined }],
      ['a value that is text', { ...inner, callValueInfo: [{ callValue: '5' }] }], ['a negative value', { ...inner, callValueInfo: [{ callValue: -5 }] }], ['a value under another name', { ...inner, callValueInfo: [{ call_value: 5 }] }],
      ['a value that is null', { ...inner, callValueInfo: [null] }], ['a token id that is an object', { ...inner, callValueInfo: [{ callValue: 5, tokenId: {} }] }], ['a strange rejected flag', { ...inner, rejected: 'no' }],
    ] as [string, unknown][]) await incomplete(name, { internal: [call] })
    await incomplete('internal transactions that are not a list', { internal: 'x' as unknown as unknown[] })
    // Valid, and nothing to report: a log without topics, an event of another kind, and a call without value.
    install({ logs: [good, { address: good.address, data: '00' }, { address: good.address, topics: [], data: '' }, { address: good.address, topics: ['ab'.repeat(32)], data: '' }], internal: [{ ...inner, callValueInfo: [{}] }, { ...inner, rejected: false, callValueInfo: [{ callValue: 0 }] }] })
    expect(await check(body(tx))).toMatchObject({ verdict: 'safe', complete: true })
  })

  it('wants the very event a call must cause, not just any', async () => {
    install({ contracts: [APP, PERMIT2], logs: [] })
    const other = event(TOKEN, FRIEND, STRANGER, 5n)
    const [move, allow] = [event(USDT, WALLET, FRIEND, ONE), approvalEvent(USDT, WALLET, APP, ONE)]
    const pull = trigger(USDT, calldata('23b872dd', FRIEND, STRANGER, ONE))
    const permit2 = (topic: string) => ({ address: evmHex(PERMIT2).slice(2), topics: [topic, word(WALLET), word(USDT), word(APP)], data: word(ONE) + word(1n) + word(1n) })
    const PERMIT2_PERMIT = keccak256(new TextEncoder().encode('Permit(address,address,address,uint160,uint48,uint48)')).replace(/^0x/, '')
    for (const [name, tx, wrong, right] of [
      ['transfer, other token', transfer(USDT, FRIEND, ONE), other, move], ['transfer, other recipient', transfer(USDT, FRIEND, ONE), event(USDT, WALLET, STRANGER, ONE), move],
      ['transfer, an approval', transfer(USDT, FRIEND, ONE), allow, move], ['approve, a transfer', approve(USDT, APP, ONE), move, allow],
      ['approve, other spender', approve(USDT, APP, ONE), approvalEvent(USDT, WALLET, PERMIT2, ONE), allow], ['transferFrom between others', pull, other, event(USDT, FRIEND, STRANGER, ONE)],
      // Zero can be the id of an NFT.
      ['approve zero', approve(USDT, APP, 0n), other, approvalEvent(USDT, WALLET, APP, 0n)],
      ['Permit2 permit', trigger(PERMIT2, calldata('2b67b570', WALLET, USDT, ONE, 1n, 1n, APP, 1n, 0x100n, 0n)), other, permit2(PERMIT2_PERMIT)],
    ] as const) {
      for (const logs of [[], [wrong]]) {
        install({ contracts: [APP, PERMIT2], logs })
        expect((await check(body(tx))).coverage.notes.join(' '), name).toContain('not fully simulated')
      }
      install({ contracts: [APP, PERMIT2], logs: [wrong, right] })
      expect((await check(body(tx))).coverage.notes.join(' '), name).not.toContain('not fully simulated')
    }
  })

  it('does not use an account whose permissions or tokens are not lists', async () => {
    for (const account of [{ active_permission: {} }, { assetV2: 'x' }]) {
      install({ account })
      expect(await check(body(send(FRIEND, ONE)))).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'unavailable' } })
    }
  })

  it('caches a whole check for the same bytes and list, and not one with a source down', async () => {
    const kv = new Kv()
    const stored = () => [...kv.store.keys()].filter((key) => key.startsWith('check:tron:')).length
    install({ down: true })
    await check(body(send(FRIEND, ONE)), env(kv))
    expect(stored()).toBe(0)
    install()
    await check(body(send(FRIEND, ONE)), env(kv))
    expect(stored()).toBe(1)
    resetCalls()
    await check(body(send(FRIEND, ONE)), env(kv))
    expect(calls).toHaveLength(0)
    await check(body(send(FRIEND, ONE), { recentAddresses: [STRANGER] }), env(kv))
    await check(body(send(FRIEND, 2n * ONE)), env(kv))
    expect(stored()).toBe(3)
  })
})

describe('EVM-only routes, telemetry and hosted MCP', () => {
  it('refuse Tron with a plain 400', async () => {
    const get = (path: string) => new Request(`https://api.test${path}`)
    for (const request of [
      get(`/token/tron/${USDT}`), get(`/approvals/tron/${WALLET}`), get(`/reputation/tron/${WALLET}`), get(`/policy/tron/${WALLET}`), get(`/report/${WALLET}?chainId=tron`),
      post({ chainId: 'tron', owner: WALLET, items: 'all' }, '/approvals/revoke'), post({ chain: 'tron' }, '/log-check'), post({ chainId: 'tron' }, '/policy/message'),
      post({ chain: 'tron', method: 'personal_sign', message: 'hi' }, '/check-signature'),
    ]) {
      const response = await handle(request, env())
      expect(response.status, request.url).toBe(400)
      expect(((await response.json()) as { error: string }).error, request.url).toContain('not supported on Tron yet')
    }
  })

  it('counts checks under tron, and older counters read as zero', async () => {
    const kv = new Kv()
    const work: Promise<unknown>[] = []
    await handle(post(body(send(FRIEND, ONE))), env(kv), { waitUntil: (promise) => void work.push(promise) })
    await Promise.all(work)
    expect(await readUsage(kv)).toMatchObject({ totalChecks: 1, uniqueAgents: 1, chains: { tron: 1, sui: 0 } })
    expect(JSON.stringify([...kv.store].filter(([key]) => key.startsWith('stats:')))).not.toContain(WALLET)
    kv.store.set(counterKey(0), JSON.stringify({ total: 1, verdicts: { safe: 1, warn: 0, danger: 0 }, chains: { 56: 1, 97: 0, 8453: 0 } }))
    expect(normalizeChains({ 56: 1, 97: 0, 8453: 0 }).tron).toBe(0)
  })

  const rpc = async (method: string, params: unknown, on = env()) =>
    ((await (await handle(post({ jsonrpc: '2.0', id: 1, method, params }, '/mcp'), on)).json()) as { result: Json }).result

  it('answers custos_check for Tron with the declared fields only, and takes a JSON string', async () => {
    const result = await rpc('tools/call', { name: 'custos_check', arguments: body(JSON.stringify(approve(USDT, STRANGER, MAX)), { owner: WALLET }) })
    expect(Object.keys(result.structuredContent as Json).sort()).toEqual(['complete', 'explanation', 'providers', 'reasons', 'summary', 'verdict'])
    expect(result.structuredContent).toMatchObject({ verdict: 'danger' })
    const tools = (await rpc('tools/list', {})).tools as { name: string; description: string; inputSchema: { properties: Record<string, Json> } }[]
    const tool = tools.find((item) => item.name === 'custos_check')!
    expect(tool.description).toContain('Tron mainnet has a fifth shape')
    expect(tool.inputSchema.properties.chain!.enum).toContain('tron')
    expect(tool.inputSchema.properties.owner!.pattern).toBeTruthy()
    expect(new RegExp(tool.inputSchema.properties.owner!.pattern as string).test(WALLET)).toBe(true)
  })

  it('refuses Tron on every other tool', async () => {
    for (const [name, args] of [
      ['custos_report', { address: WALLET, chainId: 'tron' }], ['custos_list_approvals', { owner: WALLET, chainId: 'tron' }], ['custos_get_reputation', { address: WALLET, chainId: 'tron' }],
      ['custos_log_check', { chain: 'tron' }], ['custos_check_signature', { chain: 'tron' }],
    ] as const) {
      const result = await rpc('tools/call', { name, arguments: args })
      expect(result.isError, name).toBe(true)
      expect((result.content as { text: string }[])[0]?.text, name).toContain('not supported on Tron yet')
    }
  })
})
