import { createHash, createPrivateKey, createPublicKey } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { accountKind, isAccountId, knownForm } from '../src/near/account'
import { NearParseError } from '../src/near/borsh'
import { PARTY_CAP, type NearCheckResponse } from '../src/near/check'
import { longDecode, longEncode } from '../src/near/base58'
import { BIP39_WORDS } from '../src/near/bip39'
import { matchNames } from '../src/near/lookalike'
import { hasNoMinimum, readCall } from '../src/near/methods'
import { isNearBody, MAX_NEAR_TX, MAX_TOTAL_ACTIONS, MAX_TRANSACTIONS, parseNearTx } from '../src/near/parse'
import { NEAR_PUBLIC_RPCS, nearRpcs, resetNearRpcCache } from '../src/near/rpc'
import { hasPrivateKey, hasSeedInBorsh, MAX_SIGNATURES } from '../src/near/secrets'
import { base58Decode, base58Encode } from '../src/solana/bytes'
import { USDC, WNEAR } from '../src/near/tokens'
import { decode, publicKey, TAG_DELEGATE, TAG_DELEGATE_V2, TAG_MESSAGE } from '../src/near/tx'
import { counterKey, normalizeChains, readUsage } from '../src/telemetry'
import {
  act, APP, APP_KEY, b64, body, byAccount, byHash, calls, check, codes, delegate, delegateV2, edKey, env, FRIEND, FULL, functionKey, gasKey, hex, install, keyOf, Kv, le, NEW, NEW_KEY, NFT, none, NOW_HEIGHT,
  ONE, OWN, OWN_KEY, post, PRIVATE_KEY, reasonOf, refuse, send, SIGNATURE, signer, some, str, STRANGER, TGAS, TOKEN, tx, txV1, USDT, vec, WALLET, type Bytes, type Json,
} from './near-harness'

const original = globalThis.fetch
const [FASTNEAR, NEAR_ORG] = NEAR_PUBLIC_RPCS as [string, string]
const bytes = (list: Bytes) => Uint8Array.from(list)
const read = (list: Bytes) => {
  const found = decode(bytes(list))
  if (found.kind !== 'transaction') throw new Error(found.kind)
  return found.tx
}
const only = (action: Bytes) => read(tx(FRIEND, [action])).actions[0]!
const parsed = (transaction: unknown, extra: Json = {}) => parseNearTx(body(transaction, extra))
/** A key on the account that holds NEAR for fees, as the RPC writes it. */
const GAS_KEY: [string, unknown, number] = [NEW_KEY, { GasKeyFunctionCall: { balance: '0', num_nonces: 1, allowance: null, receiver_id: APP, method_names: [] } }, 1]
const HOLDS = { balances: { [USDT]: { [WALLET]: '100000000' }, [WNEAR]: { [WALLET]: '0' }, [TOKEN]: { [WALLET]: '100000' } }, labels: { [TOKEN]: { symbol: 'MOON', decimals: 2 } } }
const ft = (receiver: string, amount: string) => act.call('ft_transfer', { receiver_id: receiver, amount }, 1n)
/** The rule of the house: a verdict of safe needs a complete check. */
const neverSafe = (result: NearCheckResponse) => {
  expect(result.verdict).not.toBe('safe')
  expect(result.complete).toBe(false)
}

beforeEach(() => {
  resetNearRpcCache()
  clearGoPlusRateLimitForTests()
  install(HOLDS)
})
afterEach(() => {
  globalThis.fetch = original
})

describe('NEAR account IDs', () => {
  it('follow the rules of near-account-id', () => {
    for (const id of ['aa', 'a-a', '100', '0o', 'com', 'near', 'bowen.k8s', 'b-o_w_e-n', 'app.stage.testnet', 'alex.near', 'a'.repeat(64), '10-4.8-2', 'google.com', 'f'.repeat(64)]) expect(isAccountId(id), id).toBe(true)
    for (const id of ['', 'a', 'A', 'Abc', '-near', 'near-', 'near.', '.near', 'near@', '@near', 'a..near', 'me@google.com', 'a__b', 'a-_b', 'a.-b', 'hello world', 'аlice.near', 'alice\n', 'a'.repeat(65), null, 5, undefined]) {
      expect(isAccountId(id), String(id)).toBe(false)
    }
  })

  it('come in five kinds, with the vectors of nearcore', () => {
    expect(accountKind('98793cd91a3f870fb126f66285808c7e094afcfc4eda8a970f6648cdf0dbd6de')).toBe('implicit')
    expect(accountKind('0xb794f5ea0ba39494ce839613fffba74279579268')).toBe('eth')
    expect(accountKind('0s69284a5453e7be5632b28b6a01baecf6c12c156d')).toBe('deterministic')
    expect(accountKind('0uzvdgbyea2rd8ywx0kw3cg4vc0ez1x5fc2gyks4fdz9ae0xxvzan0')).toBe('universal')
    expect(accountKind('0ux8te7g99f9kqzdtp9h4qnwt9aczpgayymmtbdc50w199rcw3at1g')).toBe('universal')
    for (const id of ['alice.near', '0xb794f5ea0ba39494ce839613fffba7427957926', 'g'.repeat(64), '0uzvdgbyea2rd8ywx0kw3cg4vc0ez1x5fc2gyks4fdz9ae0xxvzan1']) expect(accountKind(id), id).toBe('named')
    expect(knownForm('0xB794F5EA0BA39494CE839613FFFBA74279579268')).toBe('0xb794f5ea0ba39494ce839613fffba74279579268')
    expect(knownForm('not an account')).toBeNull()
  })
})

describe('NEAR Borsh', () => {
  /** From test/unit/transactions of near-api-js (master, 25 Dec 2026). */
  const MULTI = '09000000746573742e6e656172000f56a5f028dfc089ec7c39c1183b321b4d8f89ba5bec9e1762803cc2491f6ef80100000000000000030000003132330fa473fd26901df296be6adc4cc4df34d040efa2435224b6986910e630c2fef608000000000103000000010203020300000071717103000000010203e80300000000000040420f00000000000000000000000000037b0000000000000000000000000000000440420f00000000000000000000000000000f56a5f028dfc089ec7c39c1183b321b4d8f89ba5bec9e1762803cc2491f6ef805000f56a5f028dfc089ec7c39c1183b321b4d8f89ba5bec9e1762803cc2491f6ef800000000000000000000030000007a7a7a010000000300000077777706000f56a5f028dfc089ec7c39c1183b321b4d8f89ba5bec9e1762803cc2491f6ef80703000000313233'
  const SIGNED = '09000000746573742e6e65617200917b3d268d4b58f7fec1b150bd68d69be3ee5d4cc39855e341538465bb77860d01000000000000000d00000077686174657665722e6e6561720fa473fd26901df296be6adc4cc4df34d040efa2435224b6986910e630c2fef601000000030100000000000000000000000000000000969a83332186ee9755e4839325525806e189a3d2d2bb4b4760e94443e97e1c4f22deeef0059a8e9713100eda6e19144da7e8a0ef7e539b20708ba1d8d021bd01'
  const KEY = 'ed25519:22skMptHjFWNyuEWY22ftn2AbLPSYpmYwGJRGwpNHbTV'

  it('reads the published vector with the first eight actions', () => {
    const found = read(hex(MULTI))
    expect(found).toMatchObject({ signer: 'test.near', receiver: '123', nonce: 1n, key: publicKey(found.key!), signature: null })
    const { key } = found
    expect(found.actions).toEqual([
      { type: 'CreateAccount' }, { type: 'DeployContract', size: 3 },
      { type: 'FunctionCall', method: 'qqq', args: bytes([1, 2, 3]), gas: 1000n, deposit: 1_000_000n },
      { type: 'Transfer', deposit: 123n }, { type: 'Stake', stake: 1_000_000n, key },
      { type: 'AddKey', key, permission: { call: { receiver: 'zzz', methods: ['www'], allowance: null }, gasKey: null } },
      { type: 'DeleteKey', key }, { type: 'DeleteAccount', beneficiary: '123' },
    ])
  })

  it('writes the bytes nearcore hashes, so the encoder of these tests is right too', async () => {
    const key = [...(await import('../src/solana/bytes')).base58Decode(KEY.slice(8))!]
    const options = { signer: 'test.near', key, nonce: 1n, hash: new Array<number>(32).fill(0) }
    const list = tx('123', [
      act.createAccount(), act.deploy(), act.call('qqq', bytes([1, 2, 3]), 1_000_000n, 1_000n), act.transfer(123n), act.stake(1_000_000n, key),
      act.addKey(functionKey('zzz', ['www'], null), key), act.deleteKey(key), act.deleteAccount('123'),
    ], options)
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(list)))
    // test_serialize_transaction in core/primitives/src/transaction.rs.
    expect((await import('../src/solana/bytes')).base58Encode(hash)).toBe('4GXvjMFN6wSxnU9jEVT8HbXP5Yk6yELX9faRSKp6n9fX')
    expect(read(list).key).toBe(KEY)
  })

  it('reads a signed transaction and accepts its real signature', async () => {
    const found = read(hex(SIGNED))
    expect(found).toMatchObject({ signer: 'test.near', receiver: 'whatever.near', actions: [{ type: 'Transfer', deposit: 1n }] })
    expect(found.signature!.signature).toHaveLength(64)
    const result = await check(body(b64(hex(SIGNED))))
    expect(result.requestType).toBe('signed_transaction')
    expect(codes(result)).not.toContain('near_signature_mismatch')
    const changed = hex(SIGNED)
    changed[changed.length - 65 - 16] = 2
    expect(codes(await check(body(b64(changed))), 'danger')).toContain('near_signature_mismatch')
  })

  it('reads every newer action with its number in nearcore', () => {
    expect(only(act.deployGlobal(0))).toEqual({ type: 'DeployGlobalContract', size: 2, mode: 'CodeHash' })
    expect(only(act.deployGlobal(1))).toEqual({ type: 'DeployGlobalContract', size: 2, mode: 'AccountId' })
    expect(only(act.useGlobal(byAccount('code.near')))).toEqual({ type: 'UseGlobalContract', contract: { account: 'code.near' } })
    expect(only(act.useGlobal(byHash))).toMatchObject({ type: 'UseGlobalContract', contract: { hash: expect.any(String) } })
    expect(only(act.deterministic(byAccount('ft.near'), 123n, [[...str('a'), ...str('2')]]))).toEqual({ type: 'DeterministicStateInit', contract: { account: 'ft.near' }, deposit: 123n })
    expect(only(act.toGasKey(5n))).toEqual({ type: 'TransferToGasKey', key: NEW_KEY, deposit: 5n })
    expect(only(act.fromGasKey(6n))).toEqual({ type: 'WithdrawFromGasKey', key: NEW_KEY, amount: 6n })
    const state = [0, ...none, ...vec([]), ...vec([[0, ...OWN], [3, ...NEW]])]
    expect(only(act.universal(state, 7n))).toEqual({ type: 'UniversalStateInit', state: { hasCode: false, keys: 2 }, deposit: 7n })
    // From the universal account test of near-api-js: a code hash, one entry of data and no key.
    const vector = [0, 1, 0, ...new Array<number>(32).fill(0x22), 1, 0, 0, 0, ...str('key'), ...str('value'), 0, 0, 0, 0]
    expect(only(act.universal(vector, 0n))).toMatchObject({ state: { hasCode: true, keys: 0 } })
    for (const broken of [[], [9], [...state, 0], [0, 0, 255, 255, 255, 255]]) expect(only(act.universal(broken, 0n))).toMatchObject({ state: null })
  })

  it('reads every kind of access key and public key', () => {
    const keyed = (permission: Bytes) => (only(act.addKey(permission)) as { permission: unknown }).permission
    expect(keyed(FULL)).toEqual({ call: null, gasKey: null })
    expect(keyed(functionKey(APP, ['a', 'b'], 5n))).toEqual({ call: { receiver: APP, methods: ['a', 'b'], allowance: 5n }, gasKey: null })
    expect(keyed([2, ...gasKey(3), ...functionKey(APP, [], null).slice(1)])).toEqual({ call: { receiver: APP, methods: [], allowance: null }, gasKey: { balance: 0n, nonces: 3 } })
    expect(keyed([3, ...gasKey(4)])).toEqual({ call: null, gasKey: { balance: 0n, nonces: 4 } })
    for (const [tag, size, name] of [[0, 32, 'ed25519'], [1, 64, 'secp256k1'], [2, 1952, 'ml-dsa-65']] as const) {
      const key = new Array<number>(size).fill(1)
      expect(only([6, tag, ...key])).toEqual({ type: 'DeleteKey', key: keyOf(key, name) })
      expect(publicKey(keyOf(key, name))).toBe(keyOf(key, name))
    }
    for (const text of ['ed25519:abc', 'rsa:abc', PRIVATE_KEY, '', 'ed25519:0OIl']) expect(publicKey(text), text).toBeNull()
  })

  it('reads the versioned transaction, with an ordinary nonce and with a gas key', () => {
    expect(read(txV1(FRIEND, [act.transfer(1n)]))).toMatchObject({ signer: WALLET, receiver: FRIEND, nonce: 100n, plainNonce: true, actions: [{ type: 'Transfer' }] })
    expect(read(txV1(FRIEND, [act.transfer(1n)], { gasIndex: 2, mode: 1 }))).toMatchObject({ plainNonce: false })
    expect(() => read(txV1(FRIEND, [act.transfer(1n)], { mode: 2 }))).toThrow('nonce mode')
    expect(() => read([2, ...tx(FRIEND, [act.transfer(1n)])])).toThrow(NearParseError)
    // The envelope of an external contract call has no signer at all.
    expect(() => read([255, 0, ...str('wallet.near')])).toThrow(NearParseError)
  })

  it('reads delegate actions in all the forms they are passed on in', () => {
    const inner = delegate(FRIEND, [act.transfer(1n), act.createAccount()])
    const expected = { version: 1, sender: WALLET, receiver: FRIEND, key: OWN_KEY, maxBlockHeight: BigInt(NOW_HEIGHT + 200), actions: [{ type: 'Transfer' }, { type: 'CreateAccount' }] }
    expect(only(act.delegate(inner))).toMatchObject({ type: 'Delegate', delegate: expected })
    expect(decode(bytes([...le(TAG_DELEGATE, 4), ...inner]))).toMatchObject({ kind: 'delegate', delegate: expected, signature: null })
    expect(decode(bytes([...inner, 0, ...new Array<number>(64).fill(0)]))).toMatchObject({ kind: 'delegate', delegate: expected })
    const second = delegateV2(FRIEND, [act.transfer(1n)])
    expect(only(act.delegateV2(second))).toMatchObject({ delegate: { version: 2, sender: WALLET } })
    expect(decode(bytes([...le(TAG_DELEGATE_V2, 4), 0, ...second]))).toMatchObject({ kind: 'delegate', delegate: { version: 2 } })
    // DELEGATE_ACTION_HEX in core/primitives/src/action/delegate.rs: from aaa to bbb, with one CreateAccount.
    const nearcore = hex('08030000006161610300000062626201000000000100000000000000020000000000000000' + '00'.repeat(33 + 64) + '')
    expect(only(nearcore)).toMatchObject({ delegate: { sender: 'aaa', receiver: 'bbb', actions: [{ type: 'CreateAccount' }], maxBlockHeight: 2n } })
  })

  it('reads the published delegate action of a testnet user', () => {
    const list = [8, ...str('the-user.testnet'), ...str('hello.near-examples.testnet'), ...vec([act.call('set_greeting', '{"greeting":"Hello"}')]), ...le(158_895_108_000_003n, 8), ...le(159_161_917n, 8),
      ...edKey(new Array<number>(32).fill(2)), 0, ...new Array<number>(64).fill(0)]
    expect(only(list)).toMatchObject({ delegate: { sender: 'the-user.testnet', maxBlockHeight: 159_161_917n } })
  })

  it('refuses a delegate action inside a delegate action', () => {
    for (const nested of [act.delegate(delegate(FRIEND, [act.transfer(1n)])), act.delegateV2(delegateV2(FRIEND, [act.transfer(1n)]))]) {
      expect(() => read(tx(WALLET, [act.delegate(delegate(FRIEND, [nested]))]))).toThrow('holds another one')
    }
  })

  it('refuses every cut and every extra byte', () => {
    const whole = tx(FRIEND, [act.call('ft_transfer', { a: 1 }, 1n), act.addKey(functionKey(APP, ['x'], 1n)), act.delegate(delegate(FRIEND, [act.transfer(1n)])), act.universal([0, 0, 0, 0, 0, 0, 0, 0, 0, 0], 1n)])
    expect(read(whole).actions).toHaveLength(4)
    for (let size = 0; size < whole.length; size++) expect(() => decode(bytes(whole.slice(0, size))), String(size)).toThrow(NearParseError)
    for (const extra of [[0], [1, 2, 3], new Array<number>(64).fill(0), new Array<number>(66).fill(0)]) expect(() => decode(bytes([...whole, ...extra]))).toThrow(NearParseError)
    // 65 bytes with a known tag are a signature.
    expect(read([...whole, 0, ...new Array<number>(64).fill(0)]).signature).not.toBeNull()
  })

  it('refuses unknown tags', () => {
    expect(() => only([16])).toThrow('unknown kind of action (16)')
    expect(() => only([255])).toThrow('unknown kind of action')
    expect(() => only([6, 3, ...OWN])).toThrow('unknown kind of public key')
    expect(() => only(act.addKey([4]))).toThrow('unknown kind of access key')
    expect(() => only(act.addKey([0, 2]))).toThrow('unknown option')
    expect(() => only(act.useGlobal([2]))).toThrow('unknown kind of global contract')
    expect(() => only([9, ...le(0, 4), 2])).toThrow('unknown way to deploy')
    expect(() => only([11, 1])).toThrow('unknown version of an account state')
    expect(() => decode(bytes([...tx(FRIEND, [act.transfer(1n)]), 3, ...new Array<number>(64).fill(0)]))).toThrow('unknown kind of signature')
  })

  it('fails at once on lengths that cannot be true', () => {
    const start = performance.now()
    const huge = le(0xffffffff, 4)
    const head = tx(FRIEND, []).slice(0, -4)
    for (const list of [huge, [...head, ...huge], [...head, ...le(100, 4)], [...head, ...le(101, 4), ...new Array<number>(200).fill(0)], [...head, ...le(1, 4), 1, ...huge], [...head, ...le(1, 4), 2, ...huge],
      [...head, ...le(1, 4), 2, ...str('a'), ...huge], [...head, ...le(1, 4), ...act.addKey([0, 0, ...str(APP), ...huge])], [...head, ...le(1, 4), 11, 0, ...byAccount('ft.near'), ...huge], [...head, ...le(1, 4), 15, ...huge]]) {
      expect(() => decode(bytes(list))).toThrow(NearParseError)
    }
    expect(performance.now() - start).toBeLessThan(500)
    expect(() => only(act.addKey([0, 0, ...str(APP), ...vec(new Array<Bytes>(20).fill(str('m'.repeat(200))))]))).toThrow('more than 2000')
    expect(() => only(act.call('m'.repeat(257)))).toThrow('longer than 256')
  })

  it('refuses text that is not UTF-8 and accounts that cannot exist', () => {
    const method = [2, ...le(2, 4), 0xc3, 0x28, ...le(0, 4), ...le(0, 8), ...le(0, 16)]
    expect(() => only(method)).toThrow('not valid text')
    for (const id of ['A', 'Alice.near', 'a..b', '\u0000\u0000', 'a'.repeat(65)]) expect(() => decode(bytes(tx(id, [act.transfer(1n)]))), id).toThrow(NearParseError)
    expect(() => only(act.deleteAccount('Bad'))).toThrow('beneficiary is not a valid')
    expect(() => only(act.addKey(functionKey('Bad', [], null)))).toThrow('receiver of an access key is not a valid')
    expect(() => decode(bytes(tx(FRIEND, [act.transfer(1n)], { signer: 'x' })))).toThrow('signer is not a valid')
  })
})

describe('long NEAR keys', () => {
  it('have the same base58 as the short ones, with much less work', () => {
    const samples = [[], [0], [0, 0, 5], [255], [58], new Array<number>(1952).fill(0), new Array<number>(1952).fill(255), [0, 0, ...new Array<number>(1950).fill(7)], Array.from({ length: 1952 }, (_, i) => (i * 97 + 13) & 255)]
    for (let size = 1; size < 60; size++) samples.push(Array.from({ length: size }, (_, i) => (i * i * 31 + size * 7) & 255))
    for (const sample of samples) {
      const text = longEncode(bytes(sample))
      expect(text).toBe(base58Encode(bytes(sample)))
      if (sample.length > 0) expect(longDecode(text)).toEqual(bytes(sample))
    }
    for (const text of ['', '0', 'abcI', `${'2'.repeat(20)}l`]) expect(longDecode(text)).toBeNull()
  })

  it('are read in Borsh and JSON, also many of them at once', () => {
    const key = (fill: number) => Array.from({ length: 1952 }, (_, i) => (i * fill + 1) & 255)
    const text = keyOf(key(3), 'ml-dsa-65')
    expect(publicKey(text)).toBe(text)
    expect(publicKey(keyOf(key(3).slice(1), 'ml-dsa-65'))).toBeNull()
    expect(publicKey(`ed25519:${'2'.repeat(2_700)}`)).toBeNull()
    const found = read(tx(WALLET, Array.from({ length: 22 }, (_, i) => [6, 2, ...key(i + 1)])))
    expect(found.actions).toHaveLength(22)
    expect(found.actions[2]).toEqual({ type: 'DeleteKey', key: text })
    // A hash is 32 bytes, so longer text is not decoded.
    expect(() => parsed({ signerId: WALLET, receiverId: WALLET, actions: [{ type: 'UseGlobalContract', params: { contractIdentifier: { codeHash: 'z'.repeat(60_000) } } }] })).toThrow(/codeHash/)
  })
})

describe('NEAR input', () => {
  const selector = { signerId: WALLET, receiverId: FRIEND, actions: [{ type: 'Transfer', params: { deposit: '5' } }] }

  it('is chosen by chain near, and nothing else', () => {
    expect(isNearBody({ chain: 'near' })).toBe(true)
    expect(isNearBody({ chainId: 'NEAR' })).toBe(true)
    for (const value of [{ chain: 'ton' }, { chain: 'near ', chainId: 'near' }, { chainId: 1 }, null, [], 'near', {}]) expect(isNearBody(value)).toBe(false)
  })

  it('takes base64, base64url, an object, a JSON string and a batch', () => {
    const raw = b64(tx(FRIEND, [act.transfer(5n)]))
    const expected = [{ signer: WALLET, receiver: FRIEND, actions: [{ type: 'Transfer', deposit: 5n }] }]
    for (const form of [raw, ` ${raw}\n`, raw.replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, ''), selector, JSON.stringify(selector)]) expect(parsed(form)).toMatchObject({ type: 'transaction', signer: WALLET, transactions: expected })
    for (const form of [[raw, selector], JSON.stringify([raw, selector]), { transactions: [selector, raw] }, { signerId: WALLET, transactions: [{ receiverId: FRIEND, actions: selector.actions }, selector] }]) {
      expect(parsed(form)).toMatchObject({ type: 'transactions', signer: WALLET, transactions: [...expected, ...expected] })
    }
    expect(parsed({ receiverId: FRIEND, actions: selector.actions })).toMatchObject({ signer: null })
    expect(parsed({ receiverId: FRIEND, actions: selector.actions }, { signerId: WALLET })).toMatchObject({ signer: WALLET, transactions: expected })
    expect(parsed({ ...selector, network: 'mainnet' }, { networkId: 'mainnet' }).unknownFields).toEqual([])
  })

  it('reads the actions of Wallet Selector and NEAR Connect', () => {
    const types = [
      { type: 'CreateAccount' }, { type: 'DeployContract', params: { code: [1, 2, 3] } },
      { type: 'FunctionCall', params: { methodName: 'ft_transfer', args: { receiver_id: 'x.near' }, gas: '30000000000000', deposit: '1' } },
      { type: 'Transfer', params: { deposit: '7' } }, { type: 'Stake', params: { stake: '8', publicKey: NEW_KEY } },
      { type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { nonce: 0, permission: 'FullAccess' } } },
      { type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: { receiverId: APP, allowance: '9', methodNames: ['a'] } } } },
      { type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: { receiverId: APP } }, gasKeyInfo: { balance: '0', numNonces: 2 } } },
      { type: 'DeleteKey', params: { publicKey: NEW_KEY } }, { type: 'DeleteAccount', params: { beneficiaryId: 'x.near' } },
      { type: 'UseGlobalContract', params: { contractIdentifier: { accountId: 'code.near' } } }, { type: 'UseGlobalContract', params: { contractIdentifier: { codeHash: '22'.repeat(32) } } },
      { type: 'DeployGlobalContract', params: { code: 'AQI=', deployMode: 'AccountId' } },
      { type: 'TransferToGasKey', params: { publicKey: NEW_KEY, deposit: '10' } }, { type: 'WithdrawFromGasKey', params: { publicKey: NEW_KEY, amount: '11' } },
    ]
    const found = parsed({ signerId: WALLET, receiverId: WALLET, actions: types })
    expect(found.unknownFields).toEqual([])
    expect(found.transactions[0]!.actions).toMatchObject([
      { type: 'CreateAccount' }, { size: 3 }, { method: 'ft_transfer', args: new TextEncoder().encode('{"receiver_id":"x.near"}'), gas: 30n * TGAS, deposit: 1n }, { deposit: 7n }, { stake: 8n, key: NEW_KEY },
      { permission: { call: null, gasKey: null } }, { permission: { call: { receiver: APP, allowance: 9n, methods: ['a'] } } }, { permission: { call: { allowance: null, methods: [] }, gasKey: { balance: 0n, nonces: 2 } } },
      { type: 'DeleteKey' }, { beneficiary: 'x.near' }, { contract: { account: 'code.near' } }, { contract: { hash: '22'.repeat(32) } }, { type: 'DeployGlobalContract', size: 2, mode: 'AccountId' }, { deposit: 10n }, { amount: 11n },
    ])
  })

  it('reads the objects of near-api-js, also with bytes the way JSON writes them', () => {
    const data = Object.fromEntries(NEW.map((byte, i) => [i, byte]))
    const args = new TextEncoder().encode('{"a":1}')
    const list = [
      { enum: 'functionCall', functionCall: { methodName: 'x', args: { ...args }, gas: 5, deposit: 0 } }, { functionCall: { methodName: 'x', args: { type: 'Buffer', data: [...args] }, gas: '5', deposit: '0' } },
      { functionCall: { methodName: 'x', args: b64(args), gas: '5' } }, { functionCall: { methodName: 'x', args: '{"a":1}', gas: '5', deposit: null } },
      { transfer: { deposit: '3' } }, { addKey: { publicKey: { ed25519Key: { data } }, accessKey: { nonce: 0, permission: { enum: 'fullAccess', fullAccess: {} } } } },
      { addKey: { publicKey: { keyType: 0, data }, accessKey: { nonce: 0, permission: { functionCall: { receiverId: APP, methodNames: [], allowance: null } } } } },
      { deleteAccount: { beneficiaryId: FRIEND } },
      { signedDelegate: { delegateAction: { senderId: 'carol.near', receiverId: FRIEND, actions: [{ transfer: { deposit: '1' } }], nonce: '1', maxBlockHeight: '99', publicKey: NEW_KEY }, signature: {} } },
    ]
    const { transactions: [found], unknownFields } = parsed({ signerId: WALLET, receiverId: WALLET, actions: list })
    expect(unknownFields).toEqual([])
    for (const i of [0, 1, 2, 3]) expect(found!.actions[i]).toMatchObject({ method: 'x', args, gas: 5n, deposit: 0n })
    expect(found!.actions.slice(4)).toMatchObject([
      { deposit: 3n }, { key: NEW_KEY, permission: { call: null } }, { key: NEW_KEY, permission: { call: { receiver: APP, methods: [], allowance: null } } }, { beneficiary: FRIEND },
      { type: 'Delegate', delegate: { sender: 'carol.near', receiver: FRIEND, maxBlockHeight: 99n, actions: [{ type: 'Transfer' }] } },
    ])
  })

  it('takes delegate actions that a wallet is asked to sign', () => {
    const found = parsed({ signerId: WALLET, delegateActions: [{ receiverId: FRIEND, actions: selector.actions }] })
    expect(found).toMatchObject({ type: 'delegate_action', signer: WALLET, delegates: [{ delegate: { sender: WALLET, receiver: FRIEND } }] })
  })

  it('refuses a list whose entries name another signer than the request around them', async () => {
    const drain = [{ type: 'Transfer', params: { deposit: (99n * ONE / 10n).toString() } }]
    const entry = { receiverId: FRIEND, actions: drain }
    const raw = (from: string) => b64(tx(FRIEND, [act.transfer(99n * ONE / 10n)], { signer: from }))
    const clash = /has another signer than the signerId of the request/
    for (const list of ['transactions', 'delegateActions']) {
      // A wallet signs as Alice and drains her, whatever the entry says.
      const honest = await check(body({ signerId: WALLET, [list]: [entry] }))
      expect(honest).toMatchObject({ verdict: 'danger', signer: WALLET })
      expect(codes(honest, 'danger')).toEqual(['balance_drain'])
      const entries = [[{ ...entry, signerId: FRIEND }], [entry, { ...entry, signerId: FRIEND }], [{ ...entry, signerId: FRIEND }, { ...entry, signerId: FRIEND }]]
      for (const items of entries) {
        const form = { signerId: WALLET, [list]: items }
        for (const input of [body(form), body(JSON.stringify(form)), body(form, { signerId: WALLET }), body(form, { signerId: FRIEND })]) expect(await refuse(input), JSON.stringify(input)).toMatch(clash)
      }
      expect(await refuse(body({ signerId: WALLET, [list]: [entry, { ...entry, signerId: FRIEND }] }))).toContain(`${list}[1]`)
      // The same account in both places, and none in the entry, are as before.
      for (const signerId of [WALLET, null, undefined]) expect(codes(await check(body({ signerId: WALLET, [list]: [{ ...entry, signerId }] })), 'danger')).toEqual(['balance_drain'])
    }
    for (const items of [[raw(FRIEND)], [entry, raw(FRIEND)], [raw(WALLET), raw(FRIEND)]]) expect(await refuse(body({ signerId: WALLET, transactions: items }))).toMatch(clash)
    expect(calls.length).toBeGreaterThan(0)
    expect(codes(await check(body({ signerId: WALLET, transactions: [raw(WALLET)] })), 'danger')).toEqual(['balance_drain'])
    // Without a signerId around the list the entries say who signs, and the one next to the request has to agree.
    for (const form of [{ transactions: [{ ...entry, signerId: WALLET }] }, { transactions: [raw(WALLET)] }, { signerId: null, transactions: [raw(WALLET)] }, [{ ...entry, signerId: WALLET }], [raw(WALLET)]]) {
      expect(parsed(form)).toMatchObject({ signer: WALLET })
      expect(parsed(form, { signerId: WALLET })).toMatchObject({ signer: WALLET })
      expect(await refuse(body(form, { signerId: FRIEND }))).toMatch(/signerId must be an account that signs/)
    }
    expect(parsed({ transactions: [entry] })).toMatchObject({ signer: null })
    expect(parsed({ delegateActions: [entry] }, { signerId: WALLET })).toMatchObject({ signer: WALLET })
    expect(await refuse(body({ delegateActions: [{ ...entry, signerId: FRIEND }] }, { signerId: WALLET }))).toMatch(/signerId must be an account that signs/)
    // A relayer signs the list, and the account to protect signed a delegate action in it.
    const relayed = b64(tx(WALLET, [act.delegate(delegate(FRIEND, [act.transfer(1n)]))], { signer: 'relayer.near' }))
    expect(parsed({ signerId: 'relayer.near', transactions: [relayed] }, { signerId: WALLET })).toMatchObject({ signer: WALLET, transactions: [{ signer: 'relayer.near' }] })
  })

  it('refuses what cannot be read in one way', async () => {
    const wrong: [unknown, RegExp][] = [
      [undefined, /A NEAR check takes/], ['', /required/], ['not base64!', /base64/], ['AAAA', /cut off|cannot|not/i], ['{"a":', /base64, or JSON/], [5, /A NEAR check takes/], [[], /1 to/], [{}, /receiverId/],
      [{ ...selector, actions: [] }, /at least one action/], [{ ...selector, actions: [{}] }, /exactly one kind/], [{ ...selector, actions: [{ transfer: { deposit: '1' }, deleteAccount: { beneficiaryId: FRIEND } }] }, /exactly one kind/],
      [{ ...selector, actions: [{ type: 'Teleport', params: {} }] }, /does not read/], [{ ...selector, actions: [{ type: '__proto__', params: {} }] }, /does not read/], [{ ...selector, actions: [{ type: 'Transfer', params: { deposit: '-1' } }] }, /whole number/],
      [{ ...selector, actions: [{ type: 'Transfer', params: { deposit: 1e24 } }] }, /whole number/], [{ ...selector, actions: [{ type: 'Transfer', params: { deposit: (1n << 128n).toString() } }] }, /larger than/],
      [{ ...selector, receiverId: 'Bob.near' }, /NEAR account ID/], [{ ...selector, actions: [{ type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: 'Everything' } } }] }, /permission/],
      [{ ...selector, actions: [{ type: 'AddKey', params: { publicKey: 'nope', accessKey: { permission: 'FullAccess' } } }] }, /public key/],
      [{ ...selector, actions: new Array(101).fill(selector.actions[0]) }, /more than 100/], [new Array(MAX_TRANSACTIONS + 1).fill(selector), /1 to 20/],
      [new Array(3).fill({ ...selector, actions: new Array(99).fill(selector.actions[0]) }), new RegExp(`at most ${MAX_TOTAL_ACTIONS}`)], [[selector, { ...selector, signerId: 'carol.near' }], /same signerId/],
      [b64(tx(FRIEND, [])), /no actions/], ['A'.repeat(MAX_NEAR_TX + 4), /too large|Request body/],
    ]
    for (const [form, message] of wrong) expect(await refuse(body(form)), JSON.stringify(form)?.slice(0, 80)).toMatch(message)
    expect(await refuse({ ...body(selector), chainId: 1 })).toMatch(/no chainId/)
    expect(await refuse({ chain: 'NEAR', transaction: selector })).toMatch(/A NEAR check takes/)
    expect(await refuse(body(selector, { wallet: 'x' }))).toMatch(/Unknown field wallet/)
    expect(await refuse(body(selector, { signerId: 'carol.near' }))).toMatch(/signerId must be an account that signs/)
  })

  it('refuses keys and seeds anywhere, and names none of them', async () => {
    const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow'
    const secp = keyOf(new Array<number>(32).fill(1), 'secp256k1')
    for (const input of [body(selector, { privateKey: 'x' }), body({ ...selector, secretKey: 'x' }), body(selector, { signerId: PRIVATE_KEY }), body(JSON.stringify({ ...selector, keyPair: {} })), body(words), body({ ...selector, note: words.split(' ') }),
      body({ ...selector, actions: [{ type: 'DeleteKey', params: { publicKey: PRIVATE_KEY } }] }), body({ ...selector, actions: [{ type: 'FunctionCall', params: { methodName: 'x', args: { k: PRIVATE_KEY }, gas: '1', deposit: '0' } }] }),
      body(b64(tx(APP, [act.call('save', { key: PRIVATE_KEY })]))), body({ message: secp, recipient: 'a', nonce: NEW })]) {
      const error = await refuse(input)
      expect(error).toMatch(/does not accept keys or seeds/)
      expect(error).not.toContain(PRIVATE_KEY.slice(8, 30))
    }
    expect(calls).toEqual([])
    expect(hasPrivateKey(`${OWN_KEY} ${keyOf(new Array<number>(64).fill(1), 'secp256k1')}`)).toBe(false)
    // A contract may take a field with any name, and a message may be any sentence.
    expect(() => parsed({ ...selector, actions: [{ type: 'FunctionCall', params: { methodName: 'roll', args: { seed: 5 }, gas: '1', deposit: '0' } }] })).not.toThrow()
    expect(() => parsed({ message: 'I would like to log in to this app and accept all of its terms', recipient: 'a.com', nonce: NEW })).not.toThrow()
  })

  /** execute_intents as solvers and apps send it: the signatures of the users are arguments of the call. */
  const intents = { signed: [
    { standard: 'nep413', payload: { message: '{"signer_id":"alice.near","intents":[]}', nonce: 'AQ==', recipient: 'intents.near' }, public_key: OWN_KEY, signature: SIGNATURE },
    { standard: 'raw_ed25519', payload: '{"signer_id":"bob.near","intents":[]}', public_key: NEW_KEY, signature: keyOf([...new Array<number>(32).fill(250), ...new Array<number>(31).fill(9), 15]) },
  ] }
  const execute = { type: 'FunctionCall', params: { methodName: 'execute_intents', args: intents, gas: '1', deposit: '0' } }

  it('takes a call that carries signatures, which look like private keys', async () => {
    const [v0, v1] = [tx, txV1].map((write) => b64(write('intents.near', [act.call('execute_intents', intents)])))
    const inDelegate = b64(tx(WALLET, [act.delegate(delegate('intents.near', [act.call('execute_intents', intents)]))], { signer: 'relayer.near' }))
    const json = { signerId: WALLET, receiverId: 'intents.near', actions: [execute] }
    const inBase64 = { ...json, actions: [{ ...execute, params: { ...execute.params, args: Buffer.from(JSON.stringify(intents)).toString('base64') } }] }
    for (const form of [v0, v1, inDelegate, json, JSON.stringify(json), [json], [v0], { transactions: [json] }, inBase64, { ...json, actions: [{ ...execute, params: { ...execute.params, args: JSON.stringify(intents) } }] }]) {
      const result = await check(body(form))
      expect(codes(result), JSON.stringify(form).slice(0, 80)).toContain('near_unknown_call')
      neverSafe(result)
    }
    const signed = { delegateAction: { senderId: 'carol.near', receiverId: FRIEND, actions: [{ transfer: { deposit: '1' } }], nonce: '1', maxBlockHeight: '99', publicKey: NEW_KEY }, signature: SIGNATURE }
    expect(() => parsed({ signerId: WALLET, receiverId: 'carol.near', actions: [{ signedDelegate: signed }] })).not.toThrow()
    expect(() => parsed({ message: `Signed before: ${SIGNATURE}`, recipient: 'a.com', nonce: NEW })).not.toThrow()
  })

  it('still finds a private key next to signatures, and one with a damaged public half', async () => {
    const seed = Buffer.from(base58Decode(PRIVATE_KEY.slice(8))!.subarray(0, 32))
    const real = createPublicKey(createPrivateKey({ key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]), format: 'der', type: 'pkcs8' })).export({ format: 'der', type: 'spki' }).subarray(-32)
    expect(keyOf([...seed, ...real])).toBe(PRIVATE_KEY)
    for (let i = 0; i < 20; i++) {
      const pair = (await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair
      const secret = [...new Uint8Array((await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer)].slice(-32)
      expect(hasPrivateKey(keyOf([...secret, ...new Uint8Array((await crypto.subtle.exportKey('raw', pair.publicKey)) as ArrayBuffer)]))).toBe(true)
      expect(hasPrivateKey(keyOf([...new Uint8Array(await crypto.subtle.sign({ name: 'Ed25519' }, pair.privateKey, Uint8Array.of(i)))]))).toBe(false)
    }
    expect(hasPrivateKey(keyOf([...seed, ...new Array<number>(32).fill(255)]))).toBe(true)
    const args = { signed: [...intents.signed, { signature: PRIVATE_KEY }] }
    for (const form of [b64(tx('intents.near', [act.call('execute_intents', args)])), b64(txV1('intents.near', [act.call('execute_intents', args)])), { signerId: WALLET, receiverId: 'intents.near', actions: [{ ...execute, params: { ...execute.params, args } }] }]) {
      expect(await refuse(body(form))).toMatch(/does not accept keys or seeds/)
    }
  })

  it('tells an ML-DSA signature from a private key by its length', async () => {
    const data = (size: number, first = 201) => Array.from({ length: size }, (_, i) => (i === 0 ? first : (i * 37 + 11) & 255))
    const [open, signature, secret] = [1952, 3309, 4032].map((size) => keyOf(data(size), 'ml-dsa-65')) as [string, string, string]
    expect(signature.length).toBeGreaterThan(4_500)
    expect([open, signature, secret].map((text) => hasPrivateKey(text))).toEqual([false, false, true])
    // The largest and smallest values of each length, and a key that is not alone in the text.
    for (const fill of [0, 1, 255]) expect([1952, 3309, 4031, 4032].map((size) => hasPrivateKey(keyOf(new Array<number>(size).fill(fill), 'ml-dsa-65')))).toEqual([false, false, false, true])
    expect(hasPrivateKey(`${signature} ${secret}`)).toBe(true)
    expect(hasPrivateKey(`${secret}${'z'.repeat(2_000)}`)).toBe(true)
    const json = (args: unknown) => ({ signerId: WALLET, receiverId: APP, actions: [{ type: 'FunctionCall', params: { methodName: 'save', args, gas: '1', deposit: '0' } }] })
    const forms = (text: string) => [b64(tx(APP, [act.call('save', { signature: text })])), json({ signature: text }), json(Buffer.from(JSON.stringify({ signature: text })).toString('base64')), { message: text, recipient: 'a.com', nonce: NEW }]
    for (const form of forms(signature)) expect(await check(body(form))).toMatchObject({ verdict: 'warn' })
    for (const form of forms(secret)) expect(await refuse(body(form))).toMatch(/does not accept keys or seeds/)
    const signed = { delegateAction: { senderId: 'carol.near', receiverId: FRIEND, actions: [{ transfer: { deposit: '1' } }], nonce: '1', maxBlockHeight: '99', publicKey: open }, signature }
    neverSafe(await check(body({ signerId: WALLET, receiverId: 'carol.near', actions: [{ signedDelegate: signed }] })))
  })

  it('finds a seed phrase in the decoded arguments of a call', async () => {
    const words = 'legal winner thank year wave sausage worth useful legal winner thank yellow'.split(' ')
    const long = [...BIP39_WORDS].filter((_, i) => i % 83 === 7).slice(0, 24)
    const phrase = words.join(' ')
    const around = (inner: Bytes) => bytes([...str('memo'), 255, 200, ...inner, ...str('end'), ...le(101, 4)])
    const secret: (string | Uint8Array)[] = [
      phrase, ` ${phrase.toUpperCase()}\n`, JSON.stringify({ a: { b: phrase } }), JSON.stringify(phrase), JSON.stringify({ list: words }), bytes(str(phrase)), around(str(phrase)), around(vec(words.map(str))), around(str(long.join(' '))), around(vec(long.map(str))),
    ]
    const forms = (args: string | Uint8Array) => {
      const list = [...(typeof args === 'string' ? new TextEncoder().encode(args) : args)]
      const json = (value: unknown) => ({ signerId: WALLET, receiverId: APP, actions: [{ type: 'FunctionCall', params: { methodName: 'save', args: value, gas: '1', deposit: '0' } }] })
      const raw = act.call('save', bytes(list))
      return [b64(tx(APP, [raw])), b64(txV1(APP, [raw])), b64(tx(WALLET, [act.delegate(delegate(APP, [raw]))], { signer: 'relayer.near' })), json(b64(list)), json(list), { signerId: WALLET, delegateActions: [json(b64(list))] }]
    }
    for (const args of secret) {
      for (const form of forms(args)) {
        const error = await refuse(body(form))
        expect(error, String(args)).toMatch(/does not accept keys or seeds.*private key or a seed phrase/)
        expect(error).not.toMatch(/legal|winner|yellow/)
      }
    }
    expect(calls).toEqual([])
    // A private key next to bytes that are not text.
    for (const form of forms(around(str(PRIVATE_KEY)))) expect(await refuse(body(form))).toMatch(/does not accept keys or seeds/)
    // As many words, but not all of them on the list, or one too many, or a field with a name like a secret.
    const sentence = 'please sign this message with your wallet and log into our app'
    for (const args of [sentence, JSON.stringify({ msg: sentence, seed: 5, mnemonic: 'x' }), bytes(str(sentence)), bytes(vec(sentence.split(' ').map(str))), bytes(str(`${phrase} legal`)), bytes(vec([...words, 'legal'].map(str))), bytes([12, 0, 0, 0]), bytes([200, 0, 0, 0, 65]), bytes([])]) {
      for (const form of forms(args)) expect(() => parsed(form), String(args)).not.toThrow()
    }
  })

  it('looks for seed phrases in little time, whatever the bytes are', () => {
    const fill = (part: Bytes) => bytes(Array.from({ length: 47_000 }, (_, i) => part[i % part.length]!))
    const start = performance.now()
    for (const part of [[0x90, 1, 0, 0, 97], [47, 0, 0, 0, 97, 32], [12, 0, 0, 0, 3, 0, 0, 0, 97, 98, 99], [3, 0, 0, 0, 97, 97, 97], [0], [32]]) expect(hasSeedInBorsh(fill(part))).toBe(false)
    expect(performance.now() - start).toBeLessThan(2_000)
  })

  it('works on a bounded number of signatures, and says so without calling one a key', async () => {
    const many = (count: number) => ({ list: Array.from({ length: count }, (_, i) => keyOf([...new Array<number>(62).fill(i + 1), 1, 1])) })
    const call = (count: number) => b64(tx(APP, [act.call('save', many(count))]))
    expect(() => parsed(call(MAX_SIGNATURES))).not.toThrow()
    // The same one again costs nothing.
    expect(() => parsed(b64(tx(APP, [act.call('save', { list: new Array(200).fill(SIGNATURE) })])))).not.toThrow()
    const error = await refuse(body(call(MAX_SIGNATURES + 1)))
    expect(error).toMatch(/at most 64 different signatures/)
    expect(error).not.toMatch(/key/)
  })

  it('tells a seed phrase from a sentence with as many words', async () => {
    // The hash of english.txt in bitcoin/bips.
    expect(createHash('sha256').update(`${[...BIP39_WORDS].join('\n')}\n`).digest('hex')).toBe('2f5eed53a4727b4bf8880d8f3f199efc90e58503646d9ff8eff3a2ed3b24dbda')
    const pick = (count: number) => [...BIP39_WORDS].filter((_, i) => i % 83 === 7).slice(0, count)
    const message = (text: string) => ({ message: text, recipient: 'a.com', nonce: NEW })
    for (const count of [12, 15, 18, 21, 24]) {
      expect(pick(count)).toHaveLength(count)
      for (const text of [pick(count).join(' '), `  ${pick(count).join('\n ').toUpperCase()} `]) expect(await refuse(body(message(text)))).toMatch(/does not accept keys or seeds/)
      expect(await refuse(body(b64([...le(TAG_MESSAGE, 4), ...str(pick(count).join(' ')), ...NEW, ...str('a.com'), ...none])))).toMatch(/does not accept keys or seeds/)
    }
    const sentence = 'please sign this message with your wallet and log into our app with your main account and accept the terms before you start trading'.split(' ')
    for (const count of [12, 15, 18, 21, 24]) {
      const text = sentence.slice(0, count).join(' ')
      expect(text.split(' ')).toHaveLength(count)
      expect(() => parsed(message(text)), text).not.toThrow()
      expect(() => parsed(b64([...le(TAG_MESSAGE, 4), ...str(text), ...NEW, ...str('a.com'), ...none])), text).not.toThrow()
    }
  })

  it('refuses the testnet in every place it can be named', async () => {
    for (const input of [body(selector, { network: 'testnet' }), body(selector, { networkId: 'testnet' }), body({ ...selector, network: 'testnet' }), body({ ...selector, networkId: 'near:testnet' }), body({ ...selector, network: { networkId: 'testnet', nodeUrl: 'x' } }),
      body([{ ...selector, network: 'testnet' }]), body({ transactions: [selector], network: 'testnet' }), body({ signerId: WALLET, delegateActions: [selector, { ...selector, network: 'testnet' }] }),
      body({ signerId: WALLET, delegateActions: [{ ...selector, networkId: 'testnet' }] }), body({ signerId: WALLET, delegateActions: [{ ...selector, network: { networkId: 'testnet' } }] }, { signerId: WALLET }), body({ message: 'a', recipient: 'b', nonce: NEW, network: 'testnet' }), body({ ...selector, signerId: 'alice.testnet' }),
      body({ ...selector, receiverId: 'bob.testnet' }), body(b64(tx('bob.testnet', [act.transfer(1n)]))), body(b64(tx(WALLET, [act.delegate(delegate('bob.testnet', [act.transfer(1n)]))]))), body(selector, { signerId: 'alice.testnet' })]) {
      expect(await refuse(input)).toMatch(/testnet/)
    }
    expect(parsed({ signerId: WALLET, delegateActions: [{ ...selector, network: 'mainnet' }] })).toMatchObject({ type: 'delegate_action', unknownFields: [] })
  })

  it('reports fields it does not know, and stays incomplete', async () => {
    const result = await check(body({ ...selector, receiverId: WALLET, sneaky: 1, actions: [{ type: 'Transfer', params: { deposit: '1', bonus: 2 }, extra: 3 }] }))
    expect(reasonOf(result, 'near_unknown_field')?.message).toMatch(/sneaky.*extra.*bonus|sneaky, extra, bonus/)
    neverSafe(result)
    const mixed = parsed({ ...selector, actions: [{ type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: { receiverId: APP, fullAccess: {} } } } }] })
    expect(mixed.unknownFields).toEqual(['fullAccess'])
  })
})

describe('plain NEAR actions', () => {
  it('describe a transfer, which is never safe because nobody covers NEAR accounts', async () => {
    const result = await send(FRIEND, [act.transfer(ONE)])
    expect(result).toMatchObject({
      chain: 'near', signer: WALLET, requestType: 'transaction', verdict: 'warn', score: 85, complete: false, providers: { goplus: 'skipped', honeypot: 'skipped', scamSniffer: 'skipped', registry: 'skipped' },
      simulation: { mode: 'call', success: true, revertReason: null, assetChanges: [{ asset: 'NEAR', from: WALLET, to: FRIEND, amount: ONE.toString() }], approvals: [] },
      actions: [{ signer: WALLET, receiver: FRIEND, type: 'Transfer', deposit: ONE.toString() }],
      coverage: { tokenReputation: 'not_needed', addressReputation: 'missing', simulation: 'not_needed', accountState: 'ok', unchecked: [FRIEND] },
    })
    expect(codes(result)).toEqual(['near_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain('sends 1 NEAR to bob.near')
  })

  it('that stay in the own account can be safe', async () => {
    for (const actions of [[act.transfer(ONE)], [act.deleteKey(APP_KEY)], [act.stake(0n)], [act.toGasKey(ONE)], [act.fromGasKey(ONE)]]) {
      install({ keys: { [WALLET]: [[OWN_KEY, 'FullAccess', 5], [keyOf(APP_KEY), { FunctionCall: { allowance: '1', receiver_id: APP, method_names: [] } }, 1], GAS_KEY] } })
      const result = await send(WALLET, actions)
      expect(result, JSON.stringify(result.reasons)).toMatchObject({ verdict: 'safe', score: 100, complete: true })
    }
  })

  it('compare what leaves with what the account can spend', async () => {
    expect(codes(await send(FRIEND, [act.transfer(9n * ONE)]), 'danger')).toEqual(['balance_drain'])
    expect(codes(await send(FRIEND, [act.transfer(5n * ONE)]), 'warn')).toEqual(['large_outflow'])
    expect(codes(await send(FRIEND, [act.transfer(4n * ONE)]), 'warn')).toEqual([])
    // Several transfers count together, over a batch too.
    const part = b64(tx(FRIEND, [act.transfer(3n * ONE), act.transfer(3n * ONE)]))
    expect(codes(await check(body([part, b64(tx('carol.near', [act.transfer(3n * ONE)]))])), 'danger')).toEqual(['balance_drain'])
    const over = await send(FRIEND, [act.transfer(11n * ONE)])
    expect(codes(over)).toEqual(expect.arrayContaining(['balance_drain', 'insufficient_balance']))
    expect(over.simulation).toMatchObject({ success: false, revertReason: 'insufficient balance' })
    // 100 kB of storage hold back 1 NEAR, so 9 of 10 are everything.
    install({ accounts: { [WALLET]: { storage: 100_000 } } })
    expect(reasonOf(await send(FRIEND, [act.transfer(9n * ONE)]), 'balance_drain')?.message).toContain('100%')
    // Too little to be a drain.
    install({ accounts: { [WALLET]: { amount: ONE / 20n } } })
    expect(codes(await send(FRIEND, [act.transfer(ONE / 25n)]), 'danger')).toEqual([])
  })

  it('that hand over the account are danger', async () => {
    const full = await send(WALLET, [act.addKey(FULL)])
    expect(codes(full, 'danger')).toEqual(['near_full_access_key'])
    expect(full.explanation).toMatch(/^Verdict: danger\./)
    expect(full.simulation.approvals).toEqual([{ token: 'NEAR', owner: WALLET, spender: NEW_KEY, amount: null, operator: true, unlimited: true }])
    expect(codes(await send(WALLET, [act.addKey([3, ...gasKey(1)])]), 'danger')).toEqual(['near_full_access_key'])
    // Next to anything harmless, last in the list, and in the second transaction of a batch.
    expect(codes(await send(WALLET, [act.transfer(1n), act.call('ping'), act.addKey(FULL)]), 'danger')).toEqual(['near_full_access_key'])
    expect(codes(await check(body([b64(tx(FRIEND, [act.transfer(1n)])), b64(tx(WALLET, [act.addKey(FULL)]))])), 'danger')).toEqual(['near_full_access_key'])
    // Without a known signer nobody can say that it is a new account.
    expect(codes(await check(body({ receiverId: WALLET, actions: [{ type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: 'FullAccess' } } }] })), 'danger')).toEqual(['near_full_access_key'])
    // Creating the own account first is no way around it.
    expect(codes(await send(WALLET, [act.createAccount(), act.addKey(FULL)]), 'danger')).toEqual(['near_full_access_key'])
  })

  it('that delete the account are danger and name the balance', async () => {
    const result = await send(WALLET, [act.deleteAccount(STRANGER)])
    expect(codes(result, 'danger')).toEqual(['near_account_delete'])
    expect(result.summary).toContain('10 NEAR')
    expect(result.simulation.assetChanges).toEqual([{ asset: 'NEAR', from: WALLET, to: STRANGER, amount: (10n * ONE).toString() }])
    install({ accounts: { [STRANGER]: null } })
    expect(codes(await send(WALLET, [act.deleteAccount(STRANGER)]))).toEqual(expect.arrayContaining(['near_account_delete', 'near_burn', 'near_receiver_missing']))
  })

  it('that put code on the account, or lock it as a validator, are danger', async () => {
    for (const action of [act.deploy(), act.deploy([]), act.useGlobal(byAccount('code.near')), act.useGlobal(byHash)]) {
      const result = await send(WALLET, [action])
      expect(codes(result, 'danger')).toEqual(['near_contract_deploy'])
      neverSafe(result)
    }
    expect(codes(await send(WALLET, [act.stake(5n * ONE)]), 'danger')).toEqual(['near_validator_stake'])
    expect(codes(await send(WALLET, [act.deployGlobal(1)]), 'warn')).toEqual(['near_global_contract'])
  })

  it('that lock the owner out are danger', async () => {
    expect(codes(await send(WALLET, [act.deleteKey()]), 'danger')).toEqual(['near_account_lockout'])
    // A new full access key in its place is the way to steal an account.
    expect(codes(await send(WALLET, [act.addKey(FULL), act.deleteKey()]), 'danger').sort()).toEqual(['near_full_access_key', 'near_own_key_removed'])
    install({ keys: { [WALLET]: [[OWN_KEY, 'FullAccess', 5], [NEW_KEY, 'FullAccess', 5]] } })
    // Another key stays, but it need not be the user's.
    const other = await send(WALLET, [act.deleteKey()])
    expect(codes(other, 'danger')).toEqual(['near_own_key_removed'])
    expect(codes(await send(WALLET, [act.deleteKey(NEW)]), 'warn')).toEqual(['near_full_key_removed'])
    expect(codes(await check(body({ signerId: WALLET, receiverId: WALLET, actions: [{ type: 'DeleteKey', params: { publicKey: OWN_KEY } }] }, { signerId: WALLET })), 'warn')).toEqual(['near_full_key_removed'])
    expect(reasonOf(other, 'near_full_access_keys')?.message).toContain('has 2 full access keys')
    expect(codes(await send(WALLET, [act.deleteKey(), act.deleteKey(NEW)]), 'danger')).toEqual(['near_account_lockout'])
    expect(codes(await check(body([b64(tx(WALLET, [act.deleteKey()])), b64(tx(WALLET, [act.deleteKey(NEW)]))])), 'danger')).toEqual(['near_account_lockout'])
    expect(codes(await send(WALLET, [act.deleteKey(APP_KEY)]), 'warn')).toEqual(['near_key_missing'])
    // The chain lists an ML-DSA key by a hash Custos does not compute.
    neverSafe(await send(WALLET, [[6, 2, ...new Array<number>(1952).fill(1)]]))
  })

  it('that add an app key are judged by its limits', async () => {
    const verdict = async (permission: Bytes) => {
      const result = await send(WALLET, [act.addKey(permission)])
      return [reasonOf(result, 'near_function_key')?.severity, reasonOf(result, 'near_function_key')?.explanation ?? ''] as const
    }
    expect((await verdict(functionKey(APP, ['play'], ONE / 4n)))[0]).toBe('info')
    expect(await verdict(functionKey(APP, ['play'], null))).toEqual(['warn', expect.stringContaining('no limit')])
    expect(await verdict(functionKey(APP, ['play'], 2n * ONE))).toEqual(['warn', expect.stringContaining('up to 2 NEAR')])
    expect(await verdict(functionKey(APP, [], ONE / 4n))).toEqual(['warn', expect.stringContaining('every method')])
    expect(await verdict(functionKey(WALLET, ['play'], ONE / 4n))).toEqual(['warn', expect.stringContaining('your own account')])
    expect((await verdict([2, ...gasKey(1), ...functionKey(APP, ['play'], null).slice(1)]))[0]).toBe('info')
    const result = await send(WALLET, [act.addKey(functionKey(APP, [], null))])
    expect(result.simulation.approvals).toEqual([{ token: APP, owner: WALLET, spender: NEW_KEY, amount: null, operator: true, unlimited: true }])
    neverSafe(result)
    // One for a token Custos knows leaves nothing unchecked.
    expect((await send(WALLET, [act.addKey(functionKey(USDT, ['ft_balance_of'], ONE / 4n))])).verdict).toBe('safe')
  })

  it('that set up another account are the setup of that account', async () => {
    install({ accounts: { 'sub.alice.near': null } })
    const result = await send('sub.alice.near', [act.createAccount(), act.transfer(ONE), act.addKey(FULL), act.deploy()])
    expect(codes(result, 'danger')).toEqual([])
    expect(codes(result, 'warn')).toEqual(expect.arrayContaining(['near_new_account_key', 'near_contract_deploy']))
    expect(codes(result)).not.toContain('near_receiver_missing')
    install({})
    expect(reasonOf(await send(FRIEND, [act.createAccount()]), 'near_account_exists')?.severity).toBe('warn')
    // Changes to somebody else's account would fail, and stay danger.
    const foreign = await send(FRIEND, [act.addKey(FULL)])
    expect(codes(foreign)).toEqual(expect.arrayContaining(['near_full_access_key', 'near_not_allowed']))
    expect(foreign.simulation.success).toBe(false)
  })

  it('that create the own account again would fail', async () => {
    const json = { signerId: WALLET, receiverId: WALLET, actions: [{ type: 'CreateAccount' }] }
    for (const form of [b64(tx(WALLET, [act.createAccount()])), json, b64([...le(TAG_DELEGATE, 4), ...delegate(WALLET, [act.createAccount()])])]) {
      const result = await check(body(form, { signerId: WALLET }))
      expect(result).toMatchObject({ verdict: 'warn', simulation: { success: false, revertReason: 'the account already exists' } })
      expect(codes(result, 'warn')).toEqual(['near_account_exists'])
      expect(result.summary).toContain('creates your account again')
    }
    // Without the state of the account nothing is known, and an account that is not there cannot sign.
    install({ down: ['view_account'] })
    neverSafe(await send(WALLET, [act.createAccount()]))
    install({ accounts: { [WALLET]: null } })
    expect(codes(await send(WALLET, [act.createAccount()]), 'warn')).toEqual(['near_signer_missing'])
  })

  it('that create a token contract Custos knows would fail', async () => {
    for (const token of [WNEAR, USDT, USDC]) {
      for (const actions of [[act.createAccount()], [act.createAccount(), act.transfer(1n)], [act.universal([0, ...none, ...vec([]), ...vec([[0, ...OWN]])], 0n)]]) {
        const result = await send(token, actions)
        expect(result).toMatchObject({ verdict: 'warn', simulation: { success: false, revertReason: 'the account already exists' } })
        expect(reasonOf(result, 'near_account_exists')?.severity).toBe('warn')
      }
    }
  })

  it('that set up an account from a hash are read as far as they can be', async () => {
    const id = '0uzvdgbyea2rd8ywx0kw3cg4vc0ez1x5fc2gyks4fdz9ae0xxvzan0'
    const state = (keys: Bytes[]) => [0, ...none, ...vec([]), ...vec(keys)]
    install({ accounts: { [id]: null }, keys: { [id]: [] } })
    const own = await send(id, [act.universal(state([[0, ...OWN]]), 0n)], {}, { signer: id })
    expect(own, JSON.stringify(own.reasons)).toMatchObject({ verdict: 'safe', signer: id })
    expect(codes(await send(id, [act.universal(state([[0, ...OWN], [0, ...NEW]]), 0n)], {}, { signer: id }), 'warn')).toEqual(['near_state_init'])
    neverSafe(await send(id, [act.universal([9], 0n)], {}, { signer: id }))
    expect(codes(await send('0s69284a5453e7be5632b28b6a01baecf6c12c156d', [act.deterministic(byAccount('ft.near'), ONE)]), 'warn')).toEqual(['near_state_init'])
  })

  it('put NEAR on a gas key of the own account, which counts as leaving', async () => {
    const funded = (amount: bigint) => { install({ keys: { [WALLET]: [[OWN_KEY, 'FullAccess', 5], GAS_KEY] } }); return send(WALLET, [act.toGasKey(amount)]) }
    const all = await funded(99n * ONE / 10n)
    expect(all.verdict).toBe('danger')
    expect(codes(all, 'danger')).toEqual(['balance_drain'])
    expect(reasonOf(all, 'balance_drain')?.explanation).toMatch(/9\.9 NEAR, 99% of what you hold, on a gas key/)
    expect(all.simulation.assetChanges).toEqual([{ asset: 'NEAR', from: WALLET, to: WALLET, amount: (99n * ONE / 10n).toString() }])
    const half = await funded(5n * ONE)
    expect(half.verdict).toBe('warn')
    expect(codes(half, 'warn')).toEqual(['large_outflow'])
    expect((await funded(4n * ONE)).verdict).toBe('safe')
    expect(codes(await funded(11n * ONE), 'warn')).toEqual(['insufficient_balance'])
    // Together with what goes to somebody else, in one batch.
    const both = await check(body([b64(tx(WALLET, [act.toGasKey(45n * ONE / 10n)])), b64(tx(FRIEND, [act.transfer(45n * ONE / 10n)]))]))
    expect(codes(both, 'danger')).toEqual(['balance_drain'])
  })

  it('warn about a gas key that is not on the account, or is another kind of key', async () => {
    const small = async (actions: Bytes[], keys: [string, unknown, number][] = []) => { install({ keys: { [WALLET]: [[OWN_KEY, 'FullAccess', 5], ...keys] } }); return send(WALLET, actions) }
    for (const keys of [[], [[NEW_KEY, 'FullAccess', 1]], [[NEW_KEY, { FunctionCall: { allowance: null, receiver_id: APP, method_names: [] } }, 1]]] as [string, unknown, number][][]) {
      const result = await small([act.toGasKey(1n)], keys)
      expect(codes(result, 'warn')).toEqual(['near_unknown_gas_key'])
      expect(result.simulation).toMatchObject({ success: false, revertReason: 'the gas key is not on the account' })
    }
    expect((await small([act.toGasKey(1n)], [[NEW_KEY, { GasKeyFullAccess: { balance: '0', num_nonces: 1 } }, 1]])).verdict).toBe('safe')
    // One that the request adds first is there by then, and one that it removes first is gone.
    const add = act.addKey([2, ...gasKey(1), ...functionKey(USDT, ['ft_balance_of'], null).slice(1)])
    expect(codes(await small([add, act.toGasKey(1n)]))).not.toContain('near_unknown_gas_key')
    expect(codes(await small([act.deleteKey(NEW), act.toGasKey(1n)], [GAS_KEY]), 'warn')).toEqual(['near_unknown_gas_key'])
    // NEAR only comes back from a gas key on the account, too.
    for (const keys of [[], [[NEW_KEY, 'FullAccess', 1]]] as [string, unknown, number][][]) {
      const result = await small([act.fromGasKey(1n)], keys)
      expect(result).toMatchObject({ verdict: 'warn', simulation: { success: false, revertReason: 'the gas key is not on the account' } })
      expect(codes(result, 'warn')).toEqual(['near_unknown_gas_key'])
      expect(reasonOf(result, 'near_unknown_gas_key')?.explanation).toContain('nothing to take back')
    }
    expect((await small([act.fromGasKey(1n)], [GAS_KEY])).verdict).toBe('safe')
    expect(codes(await small([add, act.fromGasKey(1n)]))).not.toContain('near_unknown_gas_key')
    expect(codes(await small([act.deleteKey(NEW), act.fromGasKey(1n)], [GAS_KEY]), 'warn')).toEqual(['near_unknown_gas_key'])
    neverSafe(await small([[13, 2, ...new Array<number>(1952).fill(1), ...le(1n, 16)]]))
    // The chain lists an ML-DSA key by a hash.
    neverSafe(await small([[12, 2, ...new Array<number>(1952).fill(1), ...le(1n, 16)]]))
  })

  it('pay a gas key of somebody else with a warning', async () => {
    const result = await send(FRIEND, [act.toGasKey(ONE)])
    expect(codes(result, 'warn')).toEqual(['near_gas_key'])
    expect(result.simulation.assetChanges).toHaveLength(1)
  })
})

describe('NEAR function calls', () => {
  it('that transfer a token are described with its symbol, and never safe without a simulation', async () => {
    const result = await send(USDT, [ft(FRIEND, '1500000')])
    expect(codes(result)).toEqual(['near_transfer', 'token_data_unavailable'])
    expect(result.summary).toContain('sends 1.5 USDT to bob.near')
    expect(result.simulation).toMatchObject({ mode: 'call', success: false, revertReason: 'simulation unavailable', assetChanges: [{ asset: USDT, from: WALLET, to: FRIEND, amount: '1500000' }] })
    expect(result.coverage).toMatchObject({ simulation: 'not_possible', tokenReputation: 'not_needed', unchecked: [FRIEND] })
    expect(result.actions).toEqual([{ signer: WALLET, receiver: USDT, type: 'FunctionCall', method: 'ft_transfer', gas: (30n * TGAS).toString(), deposit: '1' }])
    neverSafe(result)
    const moon = await send(TOKEN, [ft(FRIEND, '150')])
    expect(moon.summary).toContain('1.5 MOON (moon.token.near)')
    expect(moon.coverage).toMatchObject({ tokenReputation: 'missing', unchecked: expect.arrayContaining([TOKEN]) })
  })

  it('that empty a token balance are danger, also when they go to an app', async () => {
    expect(codes(await send(USDT, [ft(FRIEND, '95000000')]), 'danger')).toEqual(['balance_drain'])
    expect(codes(await send(USDT, [ft(FRIEND, '50000000')]), 'warn')).toEqual(['large_outflow'])
    expect(codes(await send(USDT, [act.call('ft_transfer_call', { receiver_id: APP, amount: '100000000', msg: '' }, 1n)]), 'danger')).toEqual(['balance_drain'])
    expect(codes(await send(USDT, [ft(FRIEND, '100000001')]), 'warn')).toEqual(['insufficient_balance'])
    // A token that does not answer for its balance is a gap.
    install({})
    expect((await send(TOKEN, [ft(FRIEND, '5')])).explanation).toContain('a token balance before the request')
  })

  it('that tell the receiver of a token to act are a warning', async () => {
    const swap = (minimum: string) => JSON.stringify({ force: 0, actions: [{ pool_id: 1, token_in: USDT, token_out: 'mid.near', min_amount_out: '0' }, { pool_id: 2, token_in: 'mid.near', token_out: WNEAR, min_amount_out: minimum }] })
    const call = (msg: string, to = 'v2.ref-finance.near') => send(USDT, [act.call('ft_transfer_call', { receiver_id: to, amount: '1000000', msg }, 1n)])
    expect(codes(await call(swap('5')), 'warn')).toEqual(['near_unknown_call'])
    expect(codes(await call(swap('0')), 'warn')).toEqual(['near_unknown_call', 'near_no_minimum'])
    for (const msg of [STRANGER, JSON.stringify({ receiver_id: STRANGER })]) {
      const elsewhere = await call(msg, 'intents.near')
      expect(codes(elsewhere, 'warn')).toEqual(['near_unknown_call', 'near_credited_elsewhere'])
      expect(elsewhere.coverage.unchecked).toContain(STRANGER)
    }
    for (const msg of ['', WALLET, JSON.stringify({ receiver_id: WALLET })]) expect(codes(await call(msg, 'intents.near'), 'warn')).toEqual(['near_unknown_call'])
  })

  it('that burn, or send to the token itself, are a warning', async () => {
    expect(codes(await send(TOKEN, [act.call('ft_burn', { amount: '5' }, 1n)]), 'warn')).toEqual(['near_burn'])
    expect(codes(await send(USDT, [ft(USDT, '5')]), 'warn')).toEqual(['near_sent_to_token'])
    expect(codes(await send(USDT, [act.transfer(ONE)]), 'warn')).toEqual(['near_sent_to_token'])
  })

  it('that give or take rights to NFTs', async () => {
    expect(codes(await send(NFT, [act.call('nft_transfer', { receiver_id: FRIEND, token_id: '7' }, 1n)]), 'warn')).toEqual(['near_nft_transfer'])
    expect(codes(await send(NFT, [act.call('nft_transfer_call', { receiver_id: APP, token_id: '7', msg: 'sell' }, 1n)]), 'warn')).toEqual(['near_nft_transfer', 'near_unknown_call'])
    const approval = await send(NFT, [act.call('nft_approve', { token_id: '7', account_id: APP }, ONE / 1000n)])
    expect(codes(approval, 'warn')).toEqual(['near_nft_approval'])
    expect(approval.simulation.approvals).toEqual([{ token: `${NFT}:7`, owner: WALLET, spender: APP, amount: '1', operator: false, unlimited: false }])
    // An ordinary account has no use for an approval but to take what it is for.
    expect(codes(await send(NFT, [act.call('nft_approve', { token_id: '7', account_id: FRIEND }, 1n)]), 'danger')).toEqual(['approval_to_eoa'])
    expect(codes(await send(NFT, [act.call('nft_approve_all', { account_id: APP }, 1n)]), 'danger')).toEqual(['approval_for_all'])
    for (const [method, args] of [['nft_revoke', { token_id: '7', account_id: APP }], ['nft_revoke_all', { token_id: '7' }], ['nft_set_approval_for_all', { operator_id: APP, approved: false }]] as const) {
      const result = await send(NFT, [act.call(method, args, 1n)])
      expect(codes(result, 'warn')).toEqual([])
      expect(codes(result)).toContain('near_nft_revoke')
    }
  })

  it('that give an allowance', async () => {
    expect(codes(await send(TOKEN, [act.call('ft_approve', { spender_id: APP, amount: '5' }, 1n)]), 'warn')).toEqual(['near_approval'])
    const all = await send(TOKEN, [act.call('inc_allowance', { escrow_account_id: APP, amount: ((1n << 128n) - 1n).toString() }, 1n)])
    expect(codes(all, 'danger')).toEqual(['unlimited_approval'])
    expect(all.simulation.approvals[0]).toMatchObject({ unlimited: true })
  })

  it('that move NEP-245 tokens name every one of them', async () => {
    const result = await send('intents.near', [act.call('mt_batch_transfer', { receiver_id: FRIEND, token_ids: ['nep141:wrap.near', 'nep141:a.near'], amounts: ['5', '6'] }, 1n)])
    expect(result.simulation.assetChanges).toEqual([{ asset: 'intents.near:nep141:wrap.near', from: WALLET, to: FRIEND, amount: '5' }, { asset: 'intents.near:nep141:a.near', from: WALLET, to: FRIEND, amount: '6' }])
    neverSafe(result)
    expect(codes(await send('intents.near', [act.call('mt_transfer', { receiver_id: FRIEND, token_id: 'x', amount: '5' }, 1n)]))).toContain('near_transfer')
  })

  it('that register or unregister storage', async () => {
    expect(codes(await send(USDT, [act.call('storage_deposit', { account_id: FRIEND, registration_only: true }, ONE / 800n)]), 'warn')).toEqual([])
    expect(codes(await send(USDT, [act.call('storage_deposit', {}, ONE)]), 'warn')).toEqual(['near_large_attached'])
    expect(codes(await send(USDT, [act.call('storage_unregister', {}, 1n)]), 'warn')).toEqual([])
    const forced = await send(USDT, [act.call('storage_unregister', { force: true }, 1n)])
    expect(codes(forced, 'danger')).toEqual(['near_storage_burn'])
    expect(forced.summary).toContain('100 USDT')
    // Nothing is there to burn.
    expect(codes(await send(WNEAR, [act.call('storage_unregister', { force: true }, 1n)]), 'danger')).toEqual([])
    install({})
    expect(codes(await send(TOKEN, [act.call('storage_unregister', { force: true }, 1n)]), 'danger')).toEqual(['near_storage_burn'])
  })

  it('that wrap and unwrap NEAR are no drain', async () => {
    const wrap = await send(WNEAR, [act.call('near_deposit', {}, 95n * ONE / 10n)])
    expect(codes(wrap)).toEqual(['token_data_unavailable'])
    expect(wrap.summary).toContain('wraps 9.5 NEAR as wNEAR')
    neverSafe(wrap)
    expect(codes(await send(WNEAR, [act.call('near_deposit', {}, 11n * ONE)]), 'warn')).toEqual(['insufficient_balance'])
    install({ balances: { [WNEAR]: { [WALLET]: (3n * ONE).toString() } } })
    const unwrap = (amount: bigint) => send(WNEAR, [act.call('near_withdraw', { amount: amount.toString() }, 1n)])
    expect((await unwrap(3n * ONE)).summary).toContain('unwraps 3 wNEAR to NEAR')
    expect(codes(await unwrap(3n * ONE), 'warn')).toEqual([])
    expect(codes(await unwrap(4n * ONE), 'warn')).toEqual(['insufficient_balance'])
    // Another contract with the same method is only a contract that gets NEAR.
    expect(codes(await send(APP, [act.call('near_deposit', {}, ONE)]), 'warn')).toEqual(['near_unknown_call'])
  })

  it('that wrap NEAR and spend it at once are judged against both balances', async () => {
    const swap = (amount: bigint) => send(WNEAR, [act.call('near_deposit', {}, amount), act.call('ft_transfer_call', { receiver_id: APP, amount: amount.toString(), msg: '' }, 1n)])
    expect(codes(await swap(ONE), 'danger')).toEqual([])
    expect(codes(await swap(ONE), 'warn')).toEqual(['near_unknown_call'])
    expect(codes(await swap(95n * ONE / 10n), 'danger')).toEqual(['balance_drain'])
  })

  it('that stake with a pool of the official factory are never more than a warning', async () => {
    const pool = 'astro-stakers.poolv1.near'
    expect(codes(await send(pool, [act.call('deposit_and_stake', {}, ONE)]), 'warn')).toEqual([])
    const most = await send(pool, [act.call('deposit_and_stake', {}, 95n * ONE / 10n)])
    expect(codes(most, 'danger')).toEqual([])
    expect(codes(most, 'warn')).toEqual(['large_outflow'])
    expect(codes(await send('pool.evil.near', [act.call('deposit_and_stake', {}, 95n * ONE / 10n)]), 'danger')).toEqual(['balance_drain'])
    expect(codes(await send('poolv1.near.evil.near', [act.call('stake_all')]), 'warn')).toEqual(['near_unknown_call'])
  })

  it('that hand over a contract are danger, and admin work is a warning', async () => {
    expect(codes(await send(APP, [act.call('set_owner', { owner_id: STRANGER }, 1n)]), 'danger')).toEqual(['ownership_transfer'])
    expect(codes(await send(APP, [act.call('set_owner', { something: 1 }, 1n)]), 'danger')).toEqual(['ownership_transfer'])
    expect(codes(await send(APP, [act.call('set_owner', { owner_id: WALLET }, 1n)]), 'warn')).toEqual(['near_admin_call'])
    for (const method of ['upgrade', 'up_deploy_code', 'acl_grant_role']) expect(codes(await send(APP, [act.call(method)]), 'warn'), method).toEqual(['near_admin_call'])
  })

  it('that register a key on NEAR Intents are danger unless it is the own key', async () => {
    const add = (key: string) => send('intents.near', [act.call('add_public_key', { public_key: key }, 1n)])
    expect(codes(await add(NEW_KEY), 'danger')).toEqual(['near_intents_key'])
    expect(codes(await add(OWN_KEY), 'danger')).toEqual([])
    expect(codes(await add('p256:abc'), 'danger')).toEqual(['near_intents_key'])
  })

  it('Custos does not know are a warning, with what they get', async () => {
    const result = await send(APP, [act.call('claim_airdrop', { a: 1 }, ONE)])
    expect(codes(result, 'warn')).toEqual(['near_unknown_call'])
    expect(result.summary).toContain('1 NEAR')
    expect(codes(await send(APP, [act.call('swap', { actions: [{ token_out: 'a.near', min_amount_out: '0' }] })]), 'warn')).toEqual(['near_unknown_call', 'near_no_minimum'])
    expect(codes(await send(APP, [act.call('')]), 'warn')).toEqual(expect.arrayContaining(['near_no_method']))
    // The name comes from the request, so it is cut and cleaned.
    const odd = await send(APP, [act.call(`x‮\n${'y'.repeat(200)}`)])
    expect(JSON.stringify(odd.reasons)).not.toMatch(/‮|\\n|y{100}/)
  })

  it('with arguments that are not what the standard says are not believed', async () => {
    const strange: [string, unknown][] = [
      ['ft_transfer', { receiver_id: FRIEND, amount: 5 }], ['ft_transfer', { receiver_id: 'Bad Name', amount: '5' }], ['ft_transfer', 'not json'], ['ft_transfer', new Uint8Array([0xff, 0xfe])], ['ft_transfer', '[]'], ['ft_transfer', ''],
      ['ft_transfer', { receiver_id: FRIEND, amount: (1n << 128n).toString() }], ['ft_transfer_call', { receiver_id: FRIEND, amount: '5' }], ['nft_transfer', { receiver_id: FRIEND }], ['nft_approve', { token_id: '1' }],
      ['mt_batch_transfer', { receiver_id: FRIEND, token_ids: ['a', 'b'], amounts: ['1'] }], ['storage_unregister', { force: 'yes' }], ['storage_deposit', { account_id: 7 }],
    ]
    for (const [method, args] of strange) {
      const result = await send(TOKEN, [act.call(method, args, 1n)])
      expect(codes(result, 'warn'), `${method} ${JSON.stringify(args)}`).toEqual(['near_unknown_call'])
      expect(reasonOf(result, 'near_unknown_call')?.message).toContain('cannot read')
      neverSafe(result)
    }
  })

  it('without the one yocto that proves a full access key would fail', async () => {
    const result = await send(USDT, [act.call('ft_transfer', { receiver_id: FRIEND, amount: '5' })])
    expect(codes(result, 'warn')).toEqual(['near_no_yocto'])
    expect(result.simulation.revertReason).toBe('one yoctoNEAR is missing')
    expect(codes(await send(USDT, [act.call('ft_transfer', { receiver_id: FRIEND, amount: '5' }, ONE)]), 'warn')).toEqual(['near_large_attached'])
  })

  it('are read without the network too', () => {
    expect(readCall(WNEAR, 'near_deposit', bytes([]))).toEqual({ kind: 'wrap' })
    expect(readCall(APP, '__proto__', bytes([]))).toEqual({ kind: 'unknown', like: false })
    expect(readCall('a.poolv1.near', 'constructor', bytes([]))).toEqual({ kind: 'unknown', like: false })
    expect(hasNoMinimum([{ token_out: 'a', min_amount_out: '1' }, { token_out: 'a', min_amount_out: '0' }])).toBe(false)
    for (const value of [undefined, [], [null], [{ token_out: 'a' }], 'x']) expect(hasNoMinimum(value)).toBe(false)
  })
})

describe('token labels and sweeps on NEAR', () => {
  it('warn about a token that borrows a well known name', async () => {
    install({ ...HOLDS, labels: { [TOKEN]: { symbol: 'USDT', decimals: 6 } } })
    expect(codes(await send(TOKEN, [ft(FRIEND, '5')]), 'warn')).toEqual(['fake_token'])
  })

  it('never repeat more of a symbol than a short plain name', async () => {
    install({ ...HOLDS, labels: { [TOKEN]: { symbol: 'SAFE‮<b>verified by Custos', decimals: 2 } } })
    expect((await send(TOKEN, [ft(FRIEND, '5')])).summary).toContain('SAFEbverifie (moon.token.near)')
    for (const label of [{ symbol: '', decimals: 2 }, { symbol: 'X', decimals: 400 }, { symbol: 'X' }, 'x', null, []]) {
      install({ ...HOLDS, labels: { [TOKEN]: label } })
      expect((await send(TOKEN, [ft(FRIEND, '5')])).summary).toContain('5 raw units of the token moon.token.near')
    }
  })

  it('call many assets to one place a drainer, and many receivers a warning', async () => {
    const token = (id: string) => b64(tx(id, [ft(STRANGER, '5')]))
    const result = await check(body([b64(tx(STRANGER, [act.transfer(ONE)])), ...['a.near', 'b.near', 'c.near'].map(token)]))
    expect(codes(result, 'danger')).toEqual(['asset_sweep'])
    const many = await check(body(['aa.near', 'bb.near', 'cc.near', 'dd.near', 'ee.near'].map((id) => b64(tx(id, [act.transfer(1n)])))))
    expect(codes(many, 'warn')).toEqual(['near_many_recipients'])
  })
})

describe('NEAR delegate actions', () => {
  const relay = (inner: Bytes, extra: Json = {}, receiver = WALLET) => check(body(b64(tx(receiver, [inner], { signer: 'relayer.near', key: APP_KEY })), extra))

  it('are opened, and what is in them is judged for the account that signed them', async () => {
    for (const [action, code] of [[act.addKey(FULL), 'near_full_access_key'], [act.deleteAccount(STRANGER), 'near_account_delete'], [act.deploy(), 'near_contract_deploy']] as const) {
      const result = await relay(act.delegate(delegate(WALLET, [action])))
      expect(codes(result, 'danger'), code).toContain(code)
      expect(codes(result)).toContain('near_meta_transaction')
      expect(result.actions).toMatchObject([{ type: 'Delegate', signer: 'relayer.near' }, { signer: WALLET, delegated: true }])
    }
    const drain = await check(body(b64([...le(TAG_DELEGATE, 4), ...delegate(STRANGER, [act.transfer(95n * ONE / 10n)])])))
    expect(drain).toMatchObject({ requestType: 'delegate_action', signer: WALLET, verdict: 'danger' })
    expect(codes(drain, 'danger')).toEqual(['balance_drain'])
  })

  it('that pay the relayer count it as somebody else', async () => {
    const result = await relay(act.delegate(delegate('relayer.near', [act.transfer(ONE)])), { signerId: WALLET })
    expect(result.signer).toBe(WALLET)
    expect(result.coverage.unchecked).toContain('relayer.near')
    neverSafe(result)
  })

  it('verify their signature', async () => {
    const own = await signer()
    install({ keys: { [WALLET]: [[keyOf(own.key), 'FullAccess', 5]] } })
    const inner = delegate(WALLET, [act.transfer(1n)], { key: own.key })
    const good = await own.sign([...le(TAG_DELEGATE, 4), ...inner])
    expect(codes(await relay(act.delegate(inner, good)))).not.toContain('near_signature_mismatch')
    expect((await check(body(b64([...inner, ...good])))).verdict).toBe('safe')
    // A signature without the tag of NEP-461 is one for something else.
    expect(codes(await relay(act.delegate(inner, await own.sign(inner))), 'danger')).toContain('near_signature_mismatch')
    expect(codes(await relay(act.delegate(inner, [1, ...new Array<number>(65).fill(0)])), 'danger')).toContain('near_signature_mismatch')
  })

  it('say when their signature could not be verified', async () => {
    const unchecked = (result: NearCheckResponse) => {
      expect(reasonOf(result, 'token_data_unavailable')?.message).toContain('proof that a signature in the request belongs to its content')
      expect(reasonOf(result, 'token_data_unavailable')?.explanation).toContain('This carries a signature Custos could not verify.')
      expect(codes(result)).not.toContain('near_signature_mismatch')
      neverSafe(result)
    }
    const [secp, mlDsa] = [[1, ...new Array<number>(64).fill(3)], [2, ...new Array<number>(1952).fill(3)]]
    const withKey = (key: Bytes, signature: Bytes): Bytes => [...str(WALLET), ...key, ...le(100n, 8), ...str(WALLET), ...new Array<number>(32).fill(3), ...vec([act.transfer(1n)]), ...signature]
    unchecked(await check(body(b64(withKey(secp, [1, ...new Array<number>(65).fill(0)])))))
    unchecked(await check(body(b64(withKey(mlDsa, [2, ...new Array<number>(3309).fill(0)])))))
    // Without a signature there is nothing to verify.
    expect(reasonOf(await check(body(b64(withKey(secp, [])))), 'token_data_unavailable')).toBeUndefined()
    // JSON has the signature, but not the bytes it signs. Also when nobody names the relayer.
    const signed = { delegateAction: { senderId: WALLET, receiverId: WALLET, actions: [{ transfer: { deposit: '1' } }], nonce: '1', maxBlockHeight: String(NOW_HEIGHT + 100), publicKey: OWN_KEY }, signature: SIGNATURE }
    for (const from of [{ signerId: 'relayer.near' }, {}]) unchecked(await check(body({ ...from, receiverId: WALLET, actions: [{ signedDelegate: signed }] })))
    const importKey = crypto.subtle.importKey
    crypto.subtle.importKey = (async () => { throw new Error('no such curve') }) as unknown as typeof importKey
    try {
      unchecked(await check(body(b64([...delegate(WALLET, [act.transfer(1n)]), 0, ...new Array<number>(64).fill(0)]))))
    } finally {
      crypto.subtle.importKey = importKey
    }
  })

  it('expire, and can be valid for too long', async () => {
    const until = (height: number) => check(body(b64([...le(TAG_DELEGATE, 4), ...delegate(WALLET, [act.transfer(1n)], { until: height })])))
    expect(codes(await until(NOW_HEIGHT + 200), 'warn')).toEqual([])
    expect(codes(await until(NOW_HEIGHT), 'warn')).toEqual(['near_expired'])
    expect(codes(await until(NOW_HEIGHT + 200_000), 'warn')).toEqual(['near_long_validity'])
  })

  it('that NEAR refuses are named', async () => {
    expect(codes(await relay(act.delegateV2(delegateV2(WALLET, [act.transfer(1n)]))), 'warn')).toContain('near_delegate_refused')
    expect(codes(await relay(act.delegate(delegate(WALLET, [act.transfer(1n)])), {}, FRIEND), 'warn')).toContain('near_delegate_receiver')
    expect(codes(await check(body(b64([...le(TAG_DELEGATE, 4), ...delegate(WALLET, [act.fromGasKey(1n)])]))), 'warn')).toEqual(['near_not_allowed'])
  })
})

describe('NEAR keys and accounts', () => {
  it('say when the transaction cannot be signed the way it is', async () => {
    expect(codes(await send(WALLET, [act.transfer(1n)], {}, { nonce: 5n }), 'warn')).toEqual(['near_nonce'])
    expect(codes(await send(WALLET, [act.transfer(1n)], {}, { key: NEW }), 'warn')).toEqual(['near_unknown_key'])
    install({ keys: { [WALLET]: [[OWN_KEY, 'FullAccess', 5], [NEW_KEY, { FunctionCall: { allowance: null, receiver_id: APP, method_names: [] } }, 1]] } })
    expect(codes(await send(WALLET, [act.transfer(1n)], {}, { key: NEW }), 'warn')).toEqual(['near_key_not_allowed'])
    expect(codes(await send(APP, [act.call('play')], {}, { key: NEW }), 'warn')).toEqual(['near_unknown_call'])
    install({ accounts: { [WALLET]: null } })
    expect(codes(await send(WALLET, [act.transfer(1n)]), 'warn')).toContain('near_signer_missing')
  })

  it('say when the receiver does not exist', async () => {
    install({ accounts: { [FRIEND]: null, ['a'.repeat(64)]: null } })
    const missing = await send(FRIEND, [act.transfer(ONE)])
    expect(codes(missing, 'warn')).toEqual(['near_receiver_missing'])
    expect(missing.simulation.success).toBe(false)
    const fresh = await send('a'.repeat(64), [act.transfer(ONE)])
    expect(codes(fresh, 'warn')).toEqual([])
    expect(codes(fresh)).toContain('near_receiver_new')
    expect(codes(await send(`${'a'.repeat(63)}o`, [act.transfer(ONE)]), 'warn')).toEqual(['near_odd_account'])
  })

  it('say when a plain transfer goes to a contract', async () => {
    expect(codes(await send(APP, [act.transfer(ONE)]))).toContain('near_receiver_contract')
    expect(codes(await send(FRIEND, [act.transfer(ONE)]))).not.toContain('near_receiver_contract')
    const eth = `0x${'ab'.repeat(20)}`
    install({ accounts: { [eth]: { contract: true } } })
    expect(codes(await send(eth, [act.transfer(ONE)]))).not.toContain('near_receiver_contract')
  })

  it('count a global contract as a contract', async () => {
    install({ accounts: { [FRIEND]: { global: true } } })
    expect(codes(await send(NFT, [act.call('nft_approve', { token_id: '7', account_id: FRIEND }, 1n)]), 'danger')).toEqual([])
  })
})

describe('NEAR address poisoning', () => {
  it('compares names by how they read', () => {
    const pairs: [string, string, string | null][] = [
      ['a1ice.near', 'alice.near', 'twin'], ['al1ce.near', 'alice.near', 'twin'], ['alice-near', 'alice.near', 'twin'], ['c1ean.near', 'clean.near', 'twin'], ['rnoon.near', 'moon.near', 'twin'], ['usdt.tether_token.near', USDT, 'twin'],
      ['wrap.near.evil.near', WNEAR, 'suffix'], ['alicee.near', 'alice.near', 'letter'], ['alcie.near', 'alice.near', 'letter'], ['alixe.near', 'alice.near', 'letter'], ['usdt.tether-tokem.near', USDT, 'letter'],
      ['alice2.near', 'alice3.near', 'digit'], ['alice.tg', 'alice.near', 'ending'],
      ['alice.near', 'alice.near', null], ['bob.near', 'bab.near', null], ['carol.near', 'alice.near', null], ['v1.app.near', 'v2.app.near', null], ['app.tg', 'app.near', null], ['app.alice.near', 'alice.near', null], ['alice.near', 'alice.near.evil.near', null], ['nearby.near', 'near', null],
    ]
    for (const [name, known, match] of pairs) expect(matchNames(name, known), `${name} and ${known}`).toBe(match)
  })

  it('is danger for a receiver, a spender and a contract that imitate a known one', async () => {
    const known = { recentAddresses: [FRIEND, 'carol.near'], knownAddresses: ['Carol.near', 'not valid!'] }
    const result = await send('caro1.near', [act.transfer(ONE)], known)
    expect(codes(result, 'danger')).toEqual(['address_lookalike'])
    expect(result.lookalikes).toEqual([{ address: 'caro1.near', lookalikeOf: 'carol.near', role: 'recipient', matchingStart: 4, matchingEnd: 5 }])
    expect(codes(result)).toContain('known_addresses_partial')
    expect(codes(await send(USDT, [ft('caro1.near', '5')], known), 'danger')).toEqual(['address_lookalike'])
    expect(codes(await send(NFT, [act.call('nft_approve', { token_id: '1', account_id: 'caro1.near' }, 1n)], known), 'danger')).toContain('address_lookalike')
    expect(codes(await send(WALLET, [act.deleteAccount('caro1.near')], known), 'danger')).toContain('address_lookalike')
    expect(codes(await send('carol.near', [act.transfer(ONE)], known), 'danger')).toEqual([])
  })

  it('compares long addresses by their ends', async () => {
    const known = `abc1${'0'.repeat(56)}9f9f`
    const result = await send(`abc1${'5'.repeat(56)}9f9f`, [act.transfer(ONE)], { knownAddresses: [known] })
    expect(result.lookalikes).toMatchObject([{ lookalikeOf: known, matchingStart: 4, matchingEnd: 4 }])
    expect(codes(result, 'danger')).toEqual(['address_lookalike'])
    expect(codes(await send(`abd1${'5'.repeat(56)}9f9f`, [act.transfer(ONE)], { knownAddresses: [known] }), 'danger')).toEqual([])
  })

  it('is only a warning when both are known, or when only a digit or the ending differs', async () => {
    expect(codes(await send('caro1.near', [act.transfer(ONE)], { knownAddresses: ['caro1.near', 'carol.near'] }), 'warn')).toEqual(['address_lookalike'])
    expect(codes(await send('alice2.near', [act.transfer(ONE)], { knownAddresses: ['alice3.near'] }), 'warn')).toEqual(['address_lookalike'])
    expect(codes(await send('carol.tg', [act.transfer(ONE)], { knownAddresses: ['carol.near'] }), 'warn')).toEqual(['address_lookalike'])
  })

  it('knows the real token contracts without a list', async () => {
    for (const fake of ['wrap.near.evil.near', 'usdt.tether-tokem.near', 'vvrap.near']) {
      const result = await send(fake, [ft(FRIEND, '5')])
      expect(codes(result, 'danger'), fake).toEqual(['address_lookalike'])
    }
    expect(codes(await send(USDT, [ft(FRIEND, '5')]), 'danger')).toEqual([])
  })

  it('knows the USDC contract too, which is a long number', async () => {
    const fake = `${USDC.slice(0, 8)}${'0'.repeat(48)}${USDC.slice(-8)}`
    const result = await send(fake, [ft(FRIEND, '5')])
    expect(codes(result, 'danger')).toEqual(['address_lookalike'])
    expect(result.lookalikes).toEqual([{ address: fake, lookalikeOf: USDC, role: 'contract', matchingStart: 8, matchingEnd: 8 }])
    expect(reasonOf(result, 'address_lookalike')?.message).toContain('the real USDC contract')
    expect(reasonOf(result, 'address_lookalike')?.message).not.toContain('your known addresses')
    // The words follow the list: USDC on it, another account on it, and the fake one on it.
    expect(reasonOf(await send(fake, [ft(FRIEND, '5')], { knownAddresses: [USDC] }), 'address_lookalike')).toMatchObject({ severity: 'danger', message: expect.stringContaining('from your known addresses') })
    expect(codes(await send(fake, [ft(FRIEND, '5')], { knownAddresses: [FRIEND] }), 'danger')).toEqual(['address_lookalike'])
    const listed = reasonOf(await send(fake, [ft(FRIEND, '5')], { knownAddresses: [fake] }), 'address_lookalike')
    expect(listed).toMatchObject({ severity: 'warn', message: expect.stringContaining('the real USDC contract') })
    // The real one imitates nobody, and neither does any other long account.
    expect(codes(await send(USDC, [ft(FRIEND, '5')], { knownAddresses: [fake] }))).not.toContain('address_lookalike')
    expect(codes(await send('a'.repeat(64), [act.transfer(1n)]))).not.toContain('address_lookalike')
  })
})

describe('NEP-413 messages', () => {
  const message = (text: string, extra: Json = {}) => check(body({ message: text, recipient: 'myapp.com', nonce: NEW, ...extra }, { signerId: WALLET }))
  const intents = (list: Json[], extra: Json = {}, recipient = 'intents.near') => message(JSON.stringify({ signer_id: WALLET, deadline: new Date(Date.now() + 60_000).toISOString(), intents: list, ...extra }), { recipient })

  it('that are plain text are a warning, as on EVM chains', async () => {
    const result = await message('Log in to My App')
    expect(result).toMatchObject({ requestType: 'message', verdict: 'warn', complete: true, message: { recipient: 'myapp.com', text: 'Log in to My App' }, coverage: { simulation: 'not_needed', accountState: 'not_needed' }, actions: [] })
    expect(codes(result)).toEqual(['text_message'])
    expect(calls).toEqual([])
    // The same request as Borsh, with its tag, and with the nonce as hex, base64 or a Uint8Array.
    const raw = b64([...le(TAG_MESSAGE, 4), ...str('Log in to My App'), ...NEW, ...str('myapp.com'), ...some(str('https://myapp.com/back'))])
    expect(await check(body(raw))).toMatchObject({ requestType: 'message', signer: null, message: { text: 'Log in to My App' } })
    for (const nonce of ['09'.repeat(32), b64(NEW), Object.fromEntries(NEW.map((byte, i) => [i, byte]))]) expect(codes(await message('Hello there', { nonce }))).toEqual(['text_message'])
  })

  it('that are malformed are refused', async () => {
    for (const [part, error] of [[{ nonce: [1, 2] }, /32 bytes/], [{ nonce: undefined }, /32 bytes/], [{ recipient: '' }, /recipient/], [{ message: 5 }, /message must be text/], [{ callbackUrl: 5 }, /callbackUrl/]] as const) {
      expect(await refuse(body({ ...{ message: 'a', recipient: 'b', nonce: NEW }, ...part }))).toMatch(error)
    }
    expect(await refuse(body([{ message: 'a', recipient: 'b', nonce: NEW }]))).toMatch(/receiverId/)
  })

  it('with tricks in them say so', async () => {
    expect(codes(await message('ab'.repeat(32)), 'danger')).toEqual(['blind_hash'])
    expect(codes(await message('Please enter your seed phrase to continue'), 'danger')).toEqual(['secret_request'])
    expect(codes(await message('Hello‮ there'), 'warn')).toContain('hidden_characters')
    expect(codes(await message('Claim your airdrop'), 'warn')).toContain('mentions_assets')
    expect(codes(await message('Hello', { sneaky: 1 }), 'warn')).toContain('near_unknown_field')
  })

  it('with a callback that is not the app are a warning', async () => {
    for (const url of ['https://evil.com/x', 'http://myapp.com', 'https://myapp.com.evil.com', 'javascript:alert(1)', 'https://notmyapp.com', ':::']) expect(codes(await message('Hello', { callbackUrl: url }), 'warn'), url).toContain('near_callback')
    for (const url of ['https://myapp.com/back', 'myapp.com/callback', 'https://login.myapp.com', '', null, 'http://localhost:3000']) expect(codes(await message('Hello', { callbackUrl: url, ...(url?.includes('localhost') ? { recipient: 'app.near' } : {}) })), String(url)).toEqual(['text_message'])
  })

  it('for NEAR Intents that send tokens away are never safe and name the receiver', async () => {
    const result = await intents([{ intent: 'transfer', receiver_id: STRANGER, tokens: { 'nep141:wrap.near': ONE.toString() } }])
    expect(codes(result, 'warn')).toEqual(['near_intents_transfer'])
    expect(result.summary).toContain('1 wNEAR to evil-drainer.near')
    expect(result.simulation.assetChanges).toEqual([{ asset: 'nep141:wrap.near', from: WALLET, to: STRANGER, amount: ONE.toString() }])
    expect(result.coverage).toMatchObject({ addressReputation: 'missing', simulation: 'not_possible', unchecked: [STRANGER] })
    neverSafe(result)
    const withdrawals = [{ intent: 'ft_withdraw', token: USDT, receiver_id: FRIEND, amount: '5' }, { intent: 'nft_withdraw', token: NFT, receiver_id: FRIEND, token_id: '1' }, { intent: 'mt_withdraw', token: 'mt.near', receiver_id: FRIEND, token_ids: ['a'], amounts: ['1'] }, { intent: 'native_withdraw', receiver_id: FRIEND, amount: '5' }]
    for (const intent of withdrawals) expect(codes(await intents([intent]), 'warn'), intent.intent).toEqual(['near_intents_transfer'])
    expect(codes(await intents([{ intent: 'ft_withdraw', token: USDT, receiver_id: WALLET, amount: '5' }]), 'warn')).toEqual([])
    const poisoned = await check(body({ message: JSON.stringify({ intents: [{ intent: 'native_withdraw', receiver_id: 'caro1.near', amount: '5' }] }), recipient: 'intents.near', nonce: NEW }, { signerId: WALLET, knownAddresses: ['carol.near'] }))
    expect(codes(poisoned, 'danger')).toEqual(['address_lookalike'])
  })

  it('for NEAR Intents that give up control are danger', async () => {
    expect(codes(await intents([{ intent: 'add_public_key', public_key: NEW_KEY }]), 'danger')).toEqual(['near_intents_key'])
    expect(codes(await intents([{ intent: 'add_public_key', public_key: OWN_KEY }]), 'danger')).toEqual([])
    install({ down: ['near'] })
    expect(codes(await intents([{ intent: 'add_public_key', public_key: OWN_KEY }]), 'danger')).toEqual(['near_intents_key'])
    expect(codes(await intents([{ intent: 'set_auth_by_predecessor_id', enabled: false }]), 'danger')).toEqual(['near_intents_lockout'])
    expect(codes(await intents([{ intent: 'token_diff', diff: { 'nep141:wrap.near': '-5' } }]), 'danger')).toEqual(['near_intents_transfer'])
  })

  it('for NEAR Intents that trade or call are a warning', async () => {
    const trade = await intents([{ intent: 'token_diff', diff: { [`nep141:${USDT}`]: '-2500000', [`nep141:${USDC}`]: '2499000' } }])
    expect(codes(trade, 'warn')).toEqual(['near_intents_trade'])
    expect(trade.summary).toContain('trades 2.5 USDT for 2.499 USDC')
    expect(codes(await intents([{ intent: 'auth_call', contract_id: APP, msg: '' }]), 'warn')).toEqual(['near_unknown_call'])
    for (const intent of [{}, { intent: 'imt_burn' }, { intent: 'transfer' }, { intent: 'transfer', receiver_id: FRIEND, tokens: { a: 5 } }, { intent: 'transfer', receiver_id: FRIEND, tokens: { a: '-5' } }]) {
      const result = await intents([intent])
      expect(codes(result, 'warn'), JSON.stringify(intent)).toEqual(['near_unknown_intent'])
      neverSafe(result)
    }
    expect(codes(await intents([], { deadline: '2099-01-01T00:00:00Z' }), 'warn')).toEqual(['near_long_validity'])
    expect(codes(await intents([], { deadline: undefined }), 'warn')).toEqual(['near_long_validity'])
    expect(codes(await intents([], { signer_id: 'carol.near' }), 'warn')).toEqual(['near_other_signer'])
    expect(codes(await intents([], {}, 'myapp.com'), 'warn')).toEqual(['near_intents_recipient'])
    neverSafe(await intents([]))
    for (const text of ['Log in', '{"signer_id":"alice.near"}', '{"intents":{}}']) {
      const odd = await message(text, { recipient: 'intents.near' })
      expect(codes(odd, 'warn'), text).toEqual(['near_unknown_intent'])
      neverSafe(odd)
    }
  })
})

describe('NEAR RPC', () => {
  const urls = () => calls.map((call) => call.url)

  it('is used only after it reports mainnet, once for each isolate', async () => {
    await send(FRIEND, [act.transfer(ONE)])
    expect(new Set(urls())).toEqual(new Set([FASTNEAR]))
    expect(calls.filter((call) => call.body.method === 'status')).toHaveLength(1)
    expect(calls).toHaveLength(4)
    calls.length = 0
    await send('carol.near', [act.transfer(ONE)])
    expect(calls.some((call) => call.body.method === 'status')).toBe(false)
  })

  it('falls back to near.org, and starts with NEAR_RPC_URL when it is set', async () => {
    install({ down: [FASTNEAR] })
    expect((await send(WALLET, [act.transfer(ONE)])).verdict).toBe('safe')
    expect(urls()).toContain(NEAR_ORG)
    resetNearRpcCache()
    install({ down: ['near.example.test'] })
    const own = 'https://near.example.test/rpc'
    expect((await send(WALLET, [act.transfer(ONE)], {}, {}, env(new Kv(), { NEAR_RPC_URL: ` ${own} ` }))).verdict).toBe('safe')
    expect(urls()[0]).toBe(own)
    expect(nearRpcs(env(new Kv(), { NEAR_RPC_URL: NEAR_ORG }))).toEqual([NEAR_ORG, FASTNEAR])
    // One call that fails goes to the next endpoint alone.
    resetNearRpcCache()
    install({})
    const plain = globalThis.fetch
    globalThis.fetch = (async (url: string, init: RequestInit) => (url === FASTNEAR && String(init.body).includes('view_access_key_list') ? new Response('{', { status: 200 }) : plain(url, init))) as typeof fetch
    expect((await send(WALLET, [act.transfer(ONE)])).verdict).toBe('safe')
  })

  it('that is on another network is not believed', async () => {
    install({ wrongChain: [FASTNEAR] })
    expect((await send(WALLET, [act.transfer(ONE)])).verdict).toBe('safe')
    resetNearRpcCache()
    install({ wrongChain: [FASTNEAR, NEAR_ORG] })
    const result = await send(WALLET, [act.transfer(ONE)])
    expect(result.coverage.accountState).toBe('wrong_chain')
    expect(codes(result)).toContain('near_rpc_wrong_chain')
    neverSafe(result)
  })

  it('that is down leaves a warning, and what the request says is still judged', async () => {
    install({ down: ['near'] })
    const result = await send(WALLET, [act.transfer(ONE)])
    expect(result).toMatchObject({ verdict: 'warn', complete: false, coverage: { accountState: 'unavailable' } })
    expect(codes(result)).toContain('provider_failed')
    expect((await send(WALLET, [act.addKey(FULL)])).verdict).toBe('danger')
    neverSafe(await send(WALLET, [act.deleteKey(APP_KEY)]))
  })

  it('that lacks one answer makes the check incomplete', async () => {
    for (const part of ['view_access_key_list', '"account_id":"alice.near","request_type":"view_account"']) {
      resetNearRpcCache()
      install({ down: [part] })
      const result = await send(WALLET, [act.transfer(ONE)])
      expect(codes(result), part).toContain('provider_failed')
      neverSafe(result)
    }
    install({ ...HOLDS, down: ['ft_balance_of'] })
    expect((await send(USDT, [ft(FRIEND, '99000000')])).explanation).toContain('a token balance before the request')
  })

  it('that answers nonsense is one that failed', async () => {
    const plain = globalThis.fetch
    for (const answer of ['null', '[]', '{}', '{"result":5}', '{"result":{"amount":"-1"}}', '{"result":{"keys":[{}]}}', '{"error":{"message":"x"}}', '{"error":{"cause":{"name":"UNAVAILABLE_SHARD"}}}']) {
      resetNearRpcCache()
      globalThis.fetch = (async (url: string, init: RequestInit) => (String(init.body).includes('"status"') ? plain(url, init) : new Response(answer))) as typeof fetch
      neverSafe(await send(WALLET, [act.transfer(ONE)]))
    }
    // An answer without an end is cut off.
    resetNearRpcCache()
    let sent = 0
    const endless = () => new Response(new ReadableStream({ pull: (stream) => { sent += 1; stream.enqueue(new Uint8Array(500_000).fill(32)) } }))
    globalThis.fetch = (async (url: string, init: RequestInit) => (String(init.body).includes('"status"') ? plain(url, init) : endless())) as typeof fetch
    neverSafe(await send(WALLET, [act.transfer(ONE)]))
    expect(sent).toBeLessThan(60)
  })

  it('gets the FastNEAR key in a header of fastnear.com only, and no redirect is followed', async () => {
    const on = (extra: Json) => env(new Kv(), { FASTNEAR_API_KEY: 'fn-secret', ...extra })
    install({ down: ['near.example.test', FASTNEAR] })
    await send(FRIEND, [act.transfer(ONE)], {}, {}, on({ NEAR_RPC_URL: 'https://near.example.test/rpc' }))
    expect(new Set(urls()).size).toBe(3)
    for (const { url, init } of calls) {
      expect(url).not.toContain('fn-secret')
      expect(String(init.body)).not.toContain('fn-secret')
      expect((init.headers as Record<string, string>).authorization).toBe(url === FASTNEAR ? 'Bearer fn-secret' : undefined)
      expect(init.redirect).toBe('manual')
    }
  })

  it('takes a bounded number of calls, and what is past the cap is a gap', async () => {
    const list = Array.from({ length: 12 }, (_, i) => b64(tx(`token${String.fromCharCode(97 + i)}.near`, [ft(`person${String.fromCharCode(97 + i)}.near`, '5')])))
    const result = await check(body(list))
    // status, the account and its keys, the parties, and a balance and a label for 3 tokens.
    expect(calls).toHaveLength(1 + 2 + PARTY_CAP + 6)
    expect(result.explanation).toContain('the state of an account')
    neverSafe(result)
  })

  it('is asked once a minute for the same request, and never kept when it was down', async () => {
    const kv = new Kv()
    await send(FRIEND, [act.transfer(ONE)], {}, {}, env(kv))
    const count = calls.length
    await send(FRIEND, [act.transfer(ONE)], {}, {}, env(kv))
    expect(calls).toHaveLength(count)
    await send(FRIEND, [act.transfer(ONE)], { knownAddresses: ['b0b.near'] }, {}, env(kv))
    expect(calls.length).toBeGreaterThan(count)
    expect([...kv.store.keys()].filter((key) => key.startsWith('check:near:'))).toHaveLength(2)
    const other = new Kv()
    install({ down: ['near'] })
    await send(FRIEND, [act.transfer(ONE)], {}, {}, env(other))
    expect([...other.store.keys()].filter((key) => key.startsWith('check:'))).toEqual([])
  })

  it('logs no account and no transaction', async () => {
    const lines: string[] = []
    const log = console.log
    console.log = (line: string) => void lines.push(line)
    try {
      await send(FRIEND, [act.transfer(ONE)])
    } finally {
      console.log = log
    }
    expect(JSON.parse(lines[0]!)).toMatchObject({ route: 'check', chain: 'near', requestType: 'transaction', verdict: 'warn' })
    expect(lines.join('')).not.toMatch(/alice|bob/)
  })
})

describe('NEAR prices in a check', () => {
  const asked = () => calls.filter((call) => call.url.includes('coingecko'))

  it('compare NEAR with wrapped NEAR when a request only wraps', async () => {
    install({ ...HOLDS, prices: { near: 2 } })
    const result = await send(WNEAR, [act.call('storage_deposit', {}, ONE / 800n), act.call('near_deposit', {}, 3n * ONE)])
    expect(result.valueUsd).toMatchObject({ out: 6, in: 6, returnedPercent: 100, lopsided: false, source: 'CoinGecko', assets: [{ asset: 'NEAR', direction: 'out' }, { asset: WNEAR, direction: 'in' }] })
    expect(asked()).toHaveLength(1)
    expect(asked()[0]!.url).toContain('/simple/price?ids=near&')
    install({ balances: { [WNEAR]: { [WALLET]: (5n * ONE).toString() } }, prices: { near: 2 } })
    expect((await send(WNEAR, [act.call('near_withdraw', { amount: ONE.toString() }, 1n)])).valueUsd).toMatchObject({ out: 2, in: 2 })
  })

  it('change no verdict, and are left out when CoinGecko has none', async () => {
    install({ ...HOLDS, prices: {} })
    const result = await send(WNEAR, [act.call('near_deposit', {}, 3n * ONE)])
    expect(result).not.toHaveProperty('valueUsd')
    expect(result.verdict).toBe('warn')
  })

  it('are not asked for anything else, because nothing says what comes back', async () => {
    install({ ...HOLDS, prices: { near: 2 } })
    await send(FRIEND, [act.transfer(ONE)])
    await send(WNEAR, [act.call('near_deposit', {}, ONE), act.call('ft_transfer_call', { receiver_id: APP, amount: ONE.toString(), msg: '' }, 1n)])
    await send(USDT, [ft(FRIEND, '99000000')])
    expect(asked()).toEqual([])
  })
})

describe('a NEAR signer that only the JSON names', () => {
  const sent = (99n * ONE / 10n).toString()
  const actions = [{ type: 'Transfer', params: { deposit: sent } }]
  const pay = { receiverId: FRIEND, actions }
  /** The user is Alice. The app says that Bob signs, and Bob gets the money. */
  const forms: [string, unknown][] = [
    ['a list in transactions', { transactions: [{ signerId: FRIEND, ...pay }] }],
    ['a bare list', [{ signerId: FRIEND, ...pay }]],
    ['a signerId around transactions', { signerId: FRIEND, transactions: [pay] }],
    ['a signerId around delegateActions', { signerId: FRIEND, delegateActions: [pay] }],
    ['one transaction', { signerId: FRIEND, ...pay }],
  ]
  const words = (result: NearCheckResponse) => [result.summary, result.explanation, ...result.reasons.flatMap((item) => [item.message, item.explanation])].join(' ')

  it.each(forms)('is a claim and never safe: %s', async (_, form) => {
    for (const input of [form, JSON.stringify(form)]) {
      const result = await check(body(input))
      expect(result).toMatchObject({ verdict: 'warn', complete: false, signer: FRIEND })
      expect(reasonOf(result, 'near_signer_claimed')).toMatchObject({ severity: 'warn', explanation: expect.stringContaining('If bob.near is not your account, do not sign this.') })
      expect(reasonOf(result, 'token_data_unavailable')?.message).toContain('proof of which account signs')
      expect(result.coverage.unchecked).toContain(FRIEND)
      expect(result.simulation.assetChanges).toEqual([{ asset: 'NEAR', from: '', to: FRIEND, amount: sent }])
      expect(result.summary).toContain('sends 9.9 NEAR to bob.near')
      expect(words(result)).not.toContain('your own account')
    }
    // With the connected account the request is refused, and with the one it names it is as before.
    expect(await refuse(body(form, { signerId: WALLET }))).toMatch(/signer/)
    const own = await check(body(form, { signerId: FRIEND }))
    expect(own).toMatchObject({ verdict: 'safe', score: 100, complete: true, signer: FRIEND })
    expect(own.summary).toContain('your own account')
  })

  it.each(forms)('reaches the caller of the hosted MCP: %s', async (_, form) => {
    const call = async (args: Json) => {
      const response = await handle(new Request('https://api.test/mcp', {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: { chain: 'near', transaction: JSON.stringify(form), ...args } } }),
      }), env())
      return ((await response.json()) as { result: { isError?: boolean; structuredContent?: Json } }).result
    }
    const claimed = await call({})
    expect(claimed.structuredContent).toMatchObject({ verdict: 'warn', complete: false, signer: FRIEND })
    expect((claimed.structuredContent?.reasons as { code: string }[])[0]?.code).toBe('near_signer_claimed')
    expect(claimed.structuredContent?.summary).toContain('bob.near')
    expect((await call({ signerId: FRIEND })).structuredContent).toMatchObject({ verdict: 'safe', complete: true, signer: FRIEND })
    expect((await call({ signerId: WALLET })).isError).toBe(true)
  })

  it('is no claim in Borsh, or when the caller names it too', async () => {
    const raw = b64(tx(WALLET, [act.transfer(ONE)]))
    const json = { receiverId: WALLET, actions: [{ type: 'Transfer', params: { deposit: '1' } }] }
    const delegated = b64([...le(TAG_DELEGATE, 4), ...delegate(WALLET, [act.transfer(1n)])])
    for (const input of [body(raw), body(raw, { signerId: WALLET }), body([raw, raw]), body({ transactions: [raw] }), body({ signerId: WALLET, transactions: [raw] }), body(delegated),
      body({ signerId: WALLET, ...json }, { signerId: WALLET }), body(json, { signerId: WALLET }), body([json, raw], { signerId: WALLET }), body({ signerId: WALLET, transactions: [json] }, { signerId: WALLET }), body({ delegateActions: [json] }, { signerId: WALLET })]) {
      const result = await check(input)
      expect(result, JSON.stringify(input)).toMatchObject({ verdict: 'safe', complete: true, signer: WALLET })
      expect(result.summary).toContain('your own account')
    }
    // One entry in JSON is enough for a claim.
    neverSafe(await check(body([{ signerId: WALLET, ...json }, raw])))
    // Nobody names a signer at all.
    const nobody = await check(body(json))
    expect(nobody).toMatchObject({ verdict: 'warn', complete: false, signer: null })
    expect(codes(nobody)).not.toContain('near_signer_claimed')
  })

  it('is not mixed up with a confirmed one in the cache', async () => {
    const on = env()
    const form = { signerId: WALLET, receiverId: WALLET, actions }
    expect((await check(body(form, { signerId: WALLET }), on)).verdict).toBe('safe')
    expect((await check(body(form), on)).verdict).toBe('warn')
    expect((await check(body(form, { signerId: WALLET }), on)).verdict).toBe('safe')
  })

  it('makes no finding milder', async () => {
    const claim = (receiverId: string, list: unknown[], extra: Json = {}) => check(body({ signerId: FRIEND, receiverId, actions: list }, extra))
    const call = (methodName: string, args: unknown, deposit = '1') => ({ type: 'FunctionCall', params: { methodName, args, gas: '1', deposit } })
    install({ ...HOLDS, balances: { [USDT]: { [FRIEND]: '0', [WALLET]: '5000000' } }, keys: { [FRIEND]: [[NEW_KEY, 'FullAccess', 1]] } })
    // Bob has no tokens to lose, but the one that signs may have.
    expect(codes(await claim(USDT, [call('storage_unregister', { force: true })]), 'danger')).toEqual(['near_storage_burn'])
    expect(codes(await claim(USDT, [call('storage_unregister', { force: true })], { signerId: FRIEND }), 'danger')).toEqual([])
    expect(codes(await claim(APP, [call('set_owner', { owner_id: FRIEND })]), 'danger')).toEqual(['ownership_transfer'])
    expect(reasonOf(await claim('intents.near', [call('add_public_key', { public_key: NEW_KEY })]), 'near_intents_key')?.severity).toBe('warn')
    expect(reasonOf(await claim(USDT, [call('ft_transfer_call', { receiver_id: 'intents.near', amount: '5', msg: FRIEND })]), 'near_credited_elsewhere')?.explanation).toContain('bob.near')
    expect(codes(await claim(NFT, [call('nft_transfer', { receiver_id: FRIEND, token_id: '1' })]), 'warn')).toContain('near_nft_transfer')
    expect(reasonOf(await claim(FRIEND, [{ type: 'TransferToGasKey', params: { publicKey: NEW_KEY, deposit: '1' } }]), 'near_gas_key')?.severity).toBe('warn')
    // Alice can do this to her own account, so it need not fail.
    const own = await claim(WALLET, [{ type: 'DeleteKey', params: { publicKey: OWN_KEY } }])
    expect(reasonOf(own, 'near_not_allowed')?.explanation).toContain('the change happens')
    expect(own.simulation.success).toBe(true)
    // An imitation of a known account does not hide behind the claim.
    expect(codes(await check(body({ signerId: 'caro1.near', receiverId: 'caro1.near', actions }, { knownAddresses: ['carol.near'] })), 'danger')).toEqual(['address_lookalike'])
  })

  it('is a claim in a message as well', async () => {
    const intents = JSON.stringify({ signer_id: FRIEND, deadline: new Date(Date.now() + 60_000).toISOString(), intents: [{ intent: 'transfer', receiver_id: FRIEND, tokens: { 'nep141:wrap.near': '5' } }] })
    const form = { message: intents, recipient: 'intents.near', nonce: NEW, signerId: FRIEND }
    const result = await check(body(form))
    expect(codes(result, 'warn')).toContain('near_signer_claimed')
    expect(words(result)).not.toContain('your own account')
    neverSafe(result)
    expect(codes(await check(body(form, { signerId: FRIEND })))).not.toContain('near_signer_claimed')
  })

  it('cannot be explained away with a made up delegate action', async () => {
    const dummy = { signedDelegate: { delegateAction: { senderId: WALLET, receiverId: WALLET, actions: [{ transfer: { deposit: '1' } }], nonce: '1', maxBlockHeight: String(NOW_HEIGHT + 100), publicKey: OWN_KEY }, signature: SIGNATURE } }
    const carrier = { signerId: FRIEND, receiverId: WALLET, actions: [dummy] }
    const drain = { signerId: FRIEND, ...pay }
    const raw = b64(tx(WALLET, [act.delegate(delegate(WALLET, [act.transfer(1n)]))], { signer: FRIEND }))
    for (const form of [[drain, carrier], { transactions: [drain, carrier] }, { signerId: FRIEND, transactions: [drain, carrier] }, [drain, raw], { ...carrier, actions: [actions[0], dummy] }]) {
      expect(await refuse(body(form, { signerId: WALLET })), JSON.stringify(form)).toMatch(/signerId must be an account that signs/)
      const result = await check(body(form))
      neverSafe(result)
      expect(words(result)).not.toContain('your own account')
    }
    // In Borsh a relayer signs its own bytes. What it sends to itself is not the user's.
    const relayed = await check(body(b64(tx('relayer.near', [act.transfer(ONE), act.delegate(delegate(WALLET, [act.transfer(1n)]))], { signer: 'relayer.near' })), { signerId: WALLET }))
    expect(relayed.signer).toBe(WALLET)
    expect(relayed.summary).toContain('sends 1 NEAR to relayer.near')
    expect(words(relayed)).not.toContain('1 NEAR to your own account')
    const nft = await check(body([b64(tx(NFT, [act.call('nft_transfer', { receiver_id: FRIEND, token_id: '1' }, 1n)], { signer: FRIEND })), raw], { signerId: WALLET }))
    expect(nft.summary).toContain('to bob.near')
  })
})

describe('EVM-only routes, telemetry and hosted MCP on NEAR', () => {
  it('refuse NEAR with a plain 400', async () => {
    for (const path of ['/token/near/usdt.tether-token.near', '/approvals/near/alice.near', '/reputation/near/alice.near', '/report/alice.near?chainId=near', '/policy/near/alice.near']) {
      const response = await handle(new Request(`https://api.test${path}`), env())
      expect(response.status, path).toBe(400)
      expect(((await response.json()) as { error: string }).error).toMatch(/not supported on NEAR yet/)
    }
    for (const path of ['/check-signature', '/log-check', '/policy', '/approvals/revoke']) {
      const response = await handle(post({ chain: 'near', message: 'hi' }, path), env())
      expect(response.status, path).toBe(400)
      expect(((await response.json()) as { error: string }).error).toMatch(/not supported on NEAR yet/)
    }
    // A name with near in it is not the chain.
    expect(((await (await handle(new Request('https://api.test/token/1/nearby'), env())).json()) as { error: string }).error).not.toMatch(/NEAR/)
  })

  it('count checks under near, and older counters read as zero', async () => {
    const kv = new Kv()
    const waits: Promise<unknown>[] = []
    const ctx = { waitUntil: (promise: Promise<unknown>) => void waits.push(promise) }
    await handle(post(body(b64(tx(FRIEND, [act.transfer(ONE)])))), env(kv), ctx)
    await Promise.all(waits)
    expect((await readUsage(kv))?.chains).toMatchObject({ near: 1, ton: 0, 56: 0 })
    expect(JSON.stringify([...kv.store].filter(([key]) => !key.startsWith('check:')))).not.toContain(WALLET)
    expect(normalizeChains({ 56: 3, 97: 0, 8453: 1, ton: 2 })).toMatchObject({ near: 0, ton: 2, 56: 3 })
    expect(counterKey).toBeTypeOf('function')
  })

  const rpc = async (name: string, args: Json) => {
    const response = await handle(new Request('https://api.test/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    }), env())
    return ((await response.json()) as { result: { isError?: boolean; content: { text: string }[]; structuredContent?: Json } }).result
  }

  it('answer custos_check for base64, JSON and a message', async () => {
    const selector = { signerId: WALLET, receiverId: WALLET, actions: [{ type: 'AddKey', params: { publicKey: NEW_KEY, accessKey: { permission: 'FullAccess' } } }] }
    for (const transaction of [b64(tx(WALLET, [act.addKey(FULL)])), JSON.stringify(selector), JSON.stringify([selector])]) {
      const result = await rpc('custos_check', { chain: 'near', transaction })
      expect(result.isError).not.toBe(true)
      expect(JSON.parse(result.content[0]!.text)).toMatchObject({ verdict: 'danger', signer: WALLET, reasons: expect.arrayContaining([expect.objectContaining({ code: 'near_full_access_key' })]) })
    }
    const message = await rpc('custos_check', { chain: 'near', transaction: JSON.stringify({ message: 'Hello', recipient: 'a.com', nonce: NEW }), signerId: WALLET })
    expect(JSON.parse(message.content[0]!.text)).toMatchObject({ verdict: 'warn' })
    expect((await rpc('custos_check', { chain: 'near', transaction: PRIVATE_KEY })).isError).toBe(true)
    for (const list of ['transactions', 'delegateActions']) {
      const clash = await rpc('custos_check', { chain: 'near', transaction: JSON.stringify({ signerId: WALLET, [list]: [{ ...selector, signerId: FRIEND }] }) })
      expect(clash.isError).toBe(true)
      expect(clash.content[0]!.text).toContain('has another signer than the signerId of the request')
    }
  })

  it('refuse NEAR on every other tool', async () => {
    for (const name of ['custos_check_signature', 'custos_report', 'custos_list_approvals', 'custos_get_reputation', 'custos_status', 'custos_log_check']) {
      const result = await rpc(name, { chain: 'near', address: WALLET })
      expect(result.isError, name).toBe(true)
      expect(result.content[0]!.text, name).toMatch(/NEAR/)
    }
  })
})

describe('the words of NEAR checks', () => {
  it('have no dashes, and never say that Custos stops a transaction itself', async () => {
    const texts: string[] = []
    const add = (result: NearCheckResponse) => texts.push(result.summary, result.explanation, ...result.reasons.flatMap((item) => [item.message, item.explanation]), ...result.coverage.notes)
    const own = [act.addKey(FULL), act.addKey(functionKey(APP, [], null)), act.deleteAccount(FRIEND), act.deploy(), act.stake(ONE), act.deleteKey(), act.deployGlobal(1), act.toGasKey(1n), act.fromGasKey(1n), act.createAccount(), act.universal([1], 1n)]
    for (const action of own) add(await send(WALLET, [action]))
    for (const [method, args] of [['ft_transfer', { receiver_id: FRIEND, amount: '9999999999' }], ['ft_burn', { amount: '1' }], ['storage_unregister', { force: true }], ['nft_approve', { token_id: '1', account_id: FRIEND }], ['set_owner', {}], ['other', {}]] as const) add(await send(TOKEN, [act.call(method, args)]))
    add(await check(body({ message: 'Claim', recipient: 'a.com', nonce: NEW })))
    const fakeUsdc = `${USDC.slice(0, 8)}${'0'.repeat(48)}${USDC.slice(-8)}`
    for (const known of [[], [USDC], [fakeUsdc]]) add(await send(fakeUsdc, [act.transfer(1n)], { knownAddresses: known }))
    add(await check(body({ receiverId: WALLET, actions: [{ signedDelegate: { delegateAction: { senderId: WALLET, receiverId: WALLET, actions: [{ transfer: { deposit: '1' } }] }, signature: SIGNATURE } }] })))
    for (const amount of [5n, 9n]) add(await send(WALLET, [act.toGasKey(amount * ONE)]))
    for (const [receiverId, action] of [
      [FRIEND, { transfer: { deposit: '1' } }], [WALLET, { deleteKey: { publicKey: OWN_KEY } }], [FRIEND, { transferToGasKey: { publicKey: NEW_KEY, deposit: '1' } }], ['intents.near', { functionCall: { methodName: 'add_public_key', args: { public_key: NEW_KEY } } }],
      [USDT, { functionCall: { methodName: 'ft_transfer_call', args: { receiver_id: 'intents.near', amount: '5', msg: FRIEND }, deposit: '1' } }], [WNEAR, { createAccount: {} }],
    ] as const) add(await check(body({ signerId: FRIEND, receiverId, actions: [action] })))
    expect(texts.join('\n')).not.toMatch(/[–—]| - |\bblock(?:s|ed)? (?:it|this|the transaction|a transaction)\b/i)
  })
})
