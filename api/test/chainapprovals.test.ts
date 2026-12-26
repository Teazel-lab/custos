import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { listChainApprovals, TRON_CAP, type BuiltRevokes, type ChainApprovalsReport } from '../src/chainapprovals'
import { listApprovals } from '../src/approvals'
import { logPlans, mainPairs } from '../src/approvallogs'
import { CHAIN_IDS } from '../src/chains'
import { clearGoPlusRateLimitForTests } from '../src/goplus'
import { handle } from '../src/index'
import { MODELS, NON_EVM_CHAINS, normalizeChainAddress, type NonEvmChain } from '../src/policychain'
import { buildChainRevoke } from '../src/revokebuild'
import { base58Decode } from '../src/solana/bytes'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/solana/programs'
import { selectorFromName } from '../src/starknet/felt'
import { STARKGATE_BRIDGES, SN_USDCE } from '../src/starknet/tokens'
import { b64, calls, envWith, install, Kv, restore, setNodes, V } from './chain-harness'

let kv: Kv
beforeEach(() => {
  kv = new Kv()
  install()
})
afterEach(restore)

const get = async (path: string) => {
  const res = await handle(new Request(`https://custos.test${path}`), envWith(kv))
  return { status: res.status, body: await res.json() as ChainApprovalsReport & { error?: string } }
}
const build = async (body: unknown) => {
  const res = await handle(new Request('https://custos.test/approvals/revoke', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }), envWith(kv))
  return { status: res.status, body: await res.json() as BuiltRevokes & { error?: string } }
}
const OWNERS: Record<NonEvmChain, string> = {
  solana: V.solana.address, starknet: normalizeChainAddress('starknet', V.starknet.account)!, sui: V.suiEd25519.address, tron: V.tron.address, ton: V.tonV4.raw, near: 'alice.near', stellar: V.stellar.address,
}

/** The first 129 bytes of a token account. */
function tokenAccount(delegate: string | null, delegated: bigint, balance: bigint, owner = V.solana.address): string {
  const data = Buffer.alloc(129)
  data.set(base58Decode(V.solanaTx.mint)!, 0)
  data.set(base58Decode(owner)!, 32)
  data.writeBigUInt64LE(balance, 64)
  if (delegate) {
    data.writeUInt32LE(1, 72)
    data.set(base58Decode(delegate)!, 76)
  }
  data.writeBigUInt64LE(delegated, 121)
  return b64(data)
}
const PDA = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'

describe('Solana delegates', () => {
  it('lists delegates of both token programs, and a wallet as delegate is high risk', async () => {
    setNodes({ solanaAccounts: {
      [TOKEN_PROGRAM]: [{ pubkey: V.solanaRevoke.source, account: { data: [tokenAccount(V.solanaTx.friend, 5n, 100n), 'base64'] } }, { pubkey: V.solanaTx.theirs, account: { data: [tokenAccount(null, 0n, 100n), 'base64'] } }],
      [TOKEN_2022_PROGRAM]: [{ pubkey: V.solanaTx.theirs, account: { data: [tokenAccount(PDA, 2n ** 64n - 1n, 0n), 'base64'] } }],
    } })
    const { status, body } = await get(`/approvals/solana/${V.solana.address}`)
    expect(status).toBe(200)
    expect(body).toMatchObject({ chain: 'solana', owner: V.solana.address, summary: { total: 2, risky: 2 }, sources: { node: 'ok' }, model: MODELS.solana })
    expect(body.approvals[0]).toMatchObject({ kind: 'token_delegate', spender: V.solanaTx.friend, token: V.solanaTx.mint, amount: '5', unlimited: false, risk: 'high', revoke: { type: 'solana_revoke', source: V.solanaRevoke.source, program: TOKEN_PROGRAM } })
    const program = body.approvals.find((item) => item.revoke?.type === 'solana_revoke' && item.revoke.program === TOKEN_2022_PROGRAM)!
    expect(program.unlimited).toBe(true)
  })

  it('builds the transaction of the official SDK with a fresh block hash', async () => {
    setNodes({ solanaAccounts: { [TOKEN_PROGRAM]: [{ pubkey: V.solanaRevoke.source, account: { data: [tokenAccount(V.solanaTx.friend, 5n, 100n), 'base64'] } }] } })
    const { body } = await build({ chain: 'solana', owner: V.solana.address, items: [`delegate:${V.solanaRevoke.source}`] })
    expect(body.revokes[0]!.tx).toEqual({ chain: 'solana', transaction: V.solanaRevoke.transaction })
    expect(body.note).toMatch(/never signs or sends/)
  })

  it('ignores an account that the node says belongs to somebody else', async () => {
    setNodes({ solanaAccounts: { [TOKEN_PROGRAM]: [{ pubkey: V.solanaRevoke.source, account: { data: [tokenAccount(V.solanaTx.friend, 5n, 1n, V.solanaTx.friend), 'base64'] } }] } })
    expect((await get(`/approvals/solana/${V.solana.address}`)).body.approvals).toEqual([])
  })
})

describe('Tron allowances', () => {
  const pair = (token: string, spender: string) => ({ contract_address: token, to_address: spender, tokenInfo: { tokenAbbr: 'USDT‮' } })
  const key = `${V.tronRevoke.token}:${'be365314f2e77fd1257d60c346bb32dbda369403'}`

  it('takes candidates from TronScan and the amount from the token', async () => {
    setNodes({ tron: { address: V.tron.address }, tronscan: [pair(V.tronRevoke.token, V.tronRevoke.spender)], allowance: { [key]: (1n << 256n) - 1n } })
    const { body } = await get(`/approvals/tron/${V.tron.address}`)
    expect(body.approvals).toMatchObject([{ kind: 'allowance', token: V.tronRevoke.token, tokenSymbol: 'USDT', spender: V.tronRevoke.spender, spenderName: 'SUN.io Permit2', spenderNameVerified: true, unlimited: true, risk: 'medium' }])
    const built = await build({ chain: 'tron', owner: V.tron.address, items: 'all' })
    const tx = built.body.revokes[0]!.tx
    expect(tx).toMatchObject({ chain: 'tron', transaction: { raw_data: { ref_block_bytes: 'ee9e', ref_block_hash: '88c75ad0d13619af', expiration: 1_798_245_474_000 } } })
    expect(tx).toEqual(buildChainRevoke(built.body.revokes[0]!.revoke, built.body.params))
  })

  it('risks less TRX on a token it does not know, and still revokes there', async () => {
    const spam = normalizeChainAddress('tron', `41${'12'.repeat(20)}`)!
    setNodes({ tron: { address: V.tron.address }, tronscan: [pair(V.tronRevoke.token, V.tronRevoke.spender), pair(spam, V.tronRevoke.spender)], allowance: { [key]: 5n, [`${spam}:${'be365314f2e77fd1257d60c346bb32dbda369403'}`]: 5n } })
    const { body } = await build({ chain: 'tron', owner: V.tron.address, items: 'all' })
    const limits = Object.fromEntries(body.revokes.map(({ revoke, tx }) => [(revoke as { token: string }).token, (tx as unknown as { transaction: { raw_data: { fee_limit: number } } }).transaction.raw_data.fee_limit]))
    expect(limits).toEqual({ [V.tronRevoke.token]: 100_000_000, [spam]: 20_000_000 })
    // Room for an approve that costs several times what a plain one does (30,000 energy at 100 sun).
    expect(limits[spam]! / 100 / 30_000).toBeGreaterThan(5)
    // `params` belongs to the first one, which is how the website asks: one at a time.
    for (const id of body.revokes.map((item) => item.id)) {
      const one = (await build({ chain: 'tron', owner: V.tron.address, items: [id] })).body
      expect(one.revokes[0]!.tx).toEqual(buildChainRevoke(one.revokes[0]!.revoke, one.params))
    }
  })

  it('drops what the token says is zero, and names what it could not read', async () => {
    setNodes({ tron: { address: V.tron.address }, tronscan: [pair(V.tronRevoke.token, V.tronRevoke.spender)], allowance: { [key]: 0n } })
    expect((await get(`/approvals/tron/${V.tron.address}`)).body).toMatchObject({ approvals: [], partial: false })
    setNodes({ tron: { address: V.tron.address }, tronscan: [pair(V.tronRevoke.token, V.tronRevoke.spender)] })
    expect((await get(`/approvals/tron/${V.tron.address}?fresh=1`)).body).toMatchObject({ approvals: [], partial: true })
  })

  it('falls back to the own transactions on TronGrid', async () => {
    const data = `095ea7b3${'be365314f2e77fd1257d60c346bb32dbda369403'.padStart(64, '0')}${'5'.padStart(64, '0')}`
    setNodes({ tron: { address: V.tron.address }, tronscan: 'down', trongrid: [{ raw_data: { contract: [{ parameter: { value: { contract_address: '41a614f803b6fd780986a42c78ec9c7f77e6ded13c', data } } }] } }, { raw_data: {} }], allowance: { [key]: 5n } })
    const { body } = await get(`/approvals/tron/${V.tron.address}`)
    expect(body.approvals).toMatchObject([{ token: V.tronRevoke.token, amount: '5', risk: 'low' }])
    expect(body.notes.join(' ')).toMatch(/last 200 transactions/)
  })

  it('makes a bounded number of calls however many approvals there are', async () => {
    const many = Array.from({ length: 50 }, () => pair(V.tronRevoke.token, V.tronRevoke.spender)).map((item, i) => ({ ...item, to_address: `0x${(i + 1).toString(16).padStart(40, '7')}` }))
    setNodes({ tron: { address: V.tron.address }, tronscan: many, allowance: Object.fromEntries(many.map((item) => [`${V.tronRevoke.token}:${item.to_address.slice(2)}`, 5n])) })
    const { body } = await get(`/approvals/tron/${V.tron.address}`)
    expect(body.approvals).toHaveLength(TRON_CAP)
    expect(body.partial).toBe(true)
    // A Worker on the free plan may make 50.
    expect(calls.length).toBeLessThanOrEqual(45)
  })
})

describe('NEAR access keys', () => {
  const limited = (allowance: string | null, methods: string[] = ['play']) => ({ public_key: `ed25519:${V.solanaTx.friend}`, access_key: { nonce: 1, permission: { FunctionCall: { allowance, method_names: methods, receiver_id: 'app.near' } } } })
  const full = { public_key: V.near.publicKey, access_key: { nonce: 1, permission: 'FullAccess' } }

  it('offers to delete function call keys and never a full access key', async () => {
    setNodes({ near: [full, limited('250000000000000000000000'), { ...limited(null, []), public_key: `ed25519:${V.solanaRevoke.source}` }] })
    const { body } = await get('/approvals/near/alice.near')
    expect(body.approvals.map((item) => [item.kind, item.risk, item.revoke?.type ?? null])).toEqual([['access_key', 'medium', 'near_delete_key'], ['full_access_key', 'low', null], ['access_key', 'low', 'near_delete_key']])
    expect(body.approvals.find((item) => item.amount !== null)!.scope).toBe('Calls play on app.near, with up to 0.25 NEAR for fees')
    expect(body.all.count).toBe(2)
    const refused = await build({ chain: 'near', owner: 'alice.near', items: [`key:${V.near.publicKey}`] })
    expect(refused.status).toBe(400)
    expect(refused.body.error).toMatch(/full access key/)
    const all = await build({ chain: 'near', owner: 'alice.near', items: 'all' })
    expect(all.body.revokes.map((item) => item.tx)).toEqual(expect.arrayContaining([{ chain: 'near', transaction: { signerId: 'alice.near', receiverId: 'alice.near', actions: [{ type: 'DeleteKey', params: { publicKey: `ed25519:${V.solanaTx.friend}` } }] } }]))
  })
})

describe('Stellar signers and trustlines', () => {
  const trust = (code: string, balance: string, more = {}) => ({ asset_type: 'credit_alphanum4', asset_code: code, asset_issuer: V.stellarRevoke.issuer, balance, selling_liabilities: '0.0000000', buying_liabilities: '0.0000000', ...more })
  const native = { asset_type: 'native', balance: '50.0000000', selling_liabilities: '0.0000000' }
  const signers = (own: number, other: number) => [{ key: V.stellar.address, weight: own }, { key: V.stellarRevoke.other, weight: other }]

  it('lists extra signers and only trustlines that are empty', async () => {
    setNodes({ stellar: { balances: [native, trust('USDC', '0.0000000'), trust('EURC', '1.0000000'), trust('AQUA', '0.0000000', { buying_liabilities: '1.0000000' })], signers: signers(1, 1) } })
    const { body } = await get(`/approvals/stellar/${V.stellar.address}`)
    expect(body.approvals.map((item) => [item.id, item.risk])).toEqual([[`signer:${V.stellarRevoke.other}`, 'high'], [`trustline:USDC:${V.stellarRevoke.issuer}`, 'low']])
    // Removing a signer can lock a shared account, so it is never part of a bulk run.
    expect(body.all.ids).toEqual([`trustline:USDC:${V.stellarRevoke.issuer}`])
    expect(body.killSwitch.ids).toEqual([])
    const built = await build({ chain: 'stellar', owner: V.stellar.address, items: [`signer:${V.stellarRevoke.other}`, `trustline:USDC:${V.stellarRevoke.issuer}`] })
    expect(built.body.params).toMatchObject({ sequence: '41', fee: 10_000 })
    expect(built.body.revokes.map((item) => item.tx)).toEqual(built.body.revokes.map((item, i) => buildChainRevoke(item.revoke, { ...built.body.params, sequence: String(41 + i) })))
  })

  it('does not offer what the own key cannot sign alone', async () => {
    setNodes({ stellar: { balances: [native, trust('USDC', '0.0000000')], signers: signers(1, 1), thresholds: { low_threshold: 2, med_threshold: 2, high_threshold: 2 } } })
    const { body } = await get(`/approvals/stellar/${V.stellar.address}`)
    expect(body.approvals.map((item) => item.revoke)).toEqual([null, null])
    expect(body.approvals[0]).toMatchObject({ risk: 'medium' })
    expect((await build({ chain: 'stellar', owner: V.stellar.address, items: [`signer:${V.stellarRevoke.other}`] })).body.error).toMatch(/every signature/)
  })
})

describe('Starknet allowances', () => {
  const [TOKEN, SPENDER, NFT] = ['0xabc', '0xdef', '0x123']
  const event = (name: string, from: string, ...keys: string[]) => ({ from_address: from, keys: [`0x${BigInt(selectorFromName(name)).toString(16)}`, V.starknet.account, ...keys], data: [] })
  const is = (selector: string, name: string) => BigInt(selector) === BigInt(selectorFromName(name))
  const felt = (value: string) => normalizeChainAddress('starknet', value)!

  it('confirms events on the contract, with both spellings for NFT operators', async () => {
    setNodes({
      starknetEvents: [event('Approval', TOKEN, SPENDER), event('Approval', TOKEN, '0x999'), event('ApprovalForAll', NFT, SPENDER), event('Approval', NFT, SPENDER, '0x7')],
      starknetAllowance: ([, spender], to, selector) => {
        if (BigInt(to) === BigInt(NFT)) return is(selector, 'isApprovedForAll') ? ['0x1'] : null
        return BigInt(to) === BigInt(TOKEN) && BigInt(spender!) === BigInt(SPENDER) ? ['0x5', '0x0'] : ['0x0', '0x0']
      },
    })
    const { body } = await get(`/approvals/starknet/${V.starknet.account}`)
    expect(body.approvals.map((item) => [item.kind, item.token, item.spender, item.amount, item.risk])).toEqual([
      ['nft_operator', felt(NFT), felt(SPENDER), null, 'medium'], ['allowance', felt(TOKEN), felt(SPENDER), '5', 'low'],
    ])
    const built = await build({ chain: 'starknet', owner: V.starknet.account, items: 'all' })
    expect(built.body.revokes.map((item) => item.tx)).toEqual([
      { chain: 'starknet', calls: [{ contract_address: felt(NFT), entry_point: 'setApprovalForAll', calldata: [felt(SPENDER), '0x0'] }] },
      { chain: 'starknet', calls: [{ contract_address: felt(TOKEN), entry_point: 'approve', calldata: [felt(SPENDER), '0x0', '0x0'] }] },
    ])
  })

  it('asks tokens whose events do not name the owner about known spenders', async () => {
    const bridge = [...STARKGATE_BRIDGES.keys()][0]!
    setNodes({ starknetAllowance: ([, spender], to) => (BigInt(to) === BigInt(SN_USDCE) && BigInt(spender!) === BigInt(bridge) ? [`0x${'f'.repeat(32)}`, `0x${'f'.repeat(32)}`] : ['0x0', '0x0']) })
    const { body } = await get(`/approvals/starknet/${V.starknet.account}`)
    expect(body.approvals).toMatchObject([{ token: SN_USDCE, tokenSymbol: 'USDC.e', spenderNameVerified: true, unlimited: true, risk: 'medium' }])
  })
})

describe('Sui allowances', () => {
  const TWO = `0x${'2'.padStart(64, '0')}`
  const FUNDS = `${TWO}::balance::Balance<${TWO}::sui::SUI>`
  const id = (n: string) => `0x${n.repeat(64)}`
  const cap = (n: string) => ({ address: id(n), contents: { type: { repr: `${TWO}::allowance::AllowanceCap<${FUNDS}>` }, json: { id: id(n), allowance: id('c') } } })
  const allowance = (settings: object, spent = '0') => ({ address: id('c'), asMoveObject: { contents: { json: { settings: { funder: V.suiEd25519.address, spender: id('d'), app: null, lifetime_cap: null, start_timestamp_ms: null, expiration_timestamp_ms: null, rate_limit: null, name: 'subscription', ...settings }, current_spend: spent } } } })

  it('lists what the caps of the wallet stand for, and builds 0x2::allowance::revoke', async () => {
    setNodes({ suiCaps: [cap('a'), cap('b'), cap('e')], suiAllowances: [allowance({}), allowance({ lifetime_cap: '3000000000' }, '1000000000'), allowance({ lifetime_cap: '5' }, '5')] })
    const { body } = await get(`/approvals/sui/${V.suiEd25519.address}`)
    expect(body.approvals.map((item) => [item.id, item.unlimited, item.risk, item.scope])).toEqual([
      [`allowance:${id('a')}`, true, 'medium', 'No total limit, never expires'], [`allowance:${id('b')}`, false, 'low', 'Up to 2 SUI more, never expires'], [`allowance:${id('e')}`, false, 'low', 'Used up or expired'],
    ])
    const built = await build({ chain: 'sui', owner: V.suiEd25519.address, items: [`allowance:${id('a')}`] })
    const tx = built.body.revokes[0]!.tx
    expect(JSON.parse(tx.chain === 'sui' ? tx.transaction : '').commands[0].MoveCall).toMatchObject({ module: 'allowance', function: 'revoke', typeArguments: [FUNDS] })
  })

  it('leaves out an allowance that somebody else funds, and says that something is missing', async () => {
    setNodes({ suiCaps: [cap('a')], suiAllowances: [allowance({ funder: id('9') })] })
    expect((await get(`/approvals/sui/${V.suiEd25519.address}`)).body).toMatchObject({ approvals: [], partial: true })
  })
})

describe('TON plugins and extensions', () => {
  const account = (codeHash: string, data: string, address: string) => ({ address, status: 'active', balance: '1', code_hash: Buffer.from(codeHash, 'hex').toString('base64'), data_boc: data })

  it('a wallet without any has nothing to revoke, and the answer says why', async () => {
    setNodes({ ton: account(V.tonV4.codeHash, V.tonV4.data, V.tonV4.raw) })
    const { body } = await get(`/approvals/ton/${V.tonV4.address}`)
    expect(body).toMatchObject({ owner: V.tonV4.raw, approvals: [], partial: false })
    expect(body.model).toMatch(/no allowances/)
    // Never used: no contract, so nothing can act for it.
    setNodes({})
    expect((await get(`/approvals/ton/${V.tonV4.address}?fresh=1`)).body).toMatchObject({ approvals: [], partial: false, sources: { node: 'ok' } })
  })

  it('lists an installed extension as high risk and builds its removal', async () => {
    const { Builder, parseRoot, toBase64, toBoc } = await import('../src/ton/cell')
    const plain = parseRoot(V.tonV5.data).read()
    // A dictionary with one entry: hml_same or hml_long of 256 bits, then the value.
    const helper = 'ab'.repeat(32)
    const dict = new Builder().uint(2, 2).uint(256, 9).uint(BigInt(`0x${helper}`), 256).bit(1).end()
    const data = new Builder().bit(plain.bit()).uint(plain.num(32), 32).uint(plain.num(32), 32).bytes(plain.bytes(32)).maybeRef(dict).end()
    setNodes({ ton: account(V.tonV5.codeHash, toBase64(toBoc(data)), V.tonV5.raw) })
    const { body } = await get(`/approvals/ton/${V.tonV5.address}`)
    expect(body.approvals).toMatchObject([{ kind: 'extension', risk: 'high', unlimited: true, revoke: { type: 'ton_remove_extension', helper: `0:${helper}` } }])
    expect(body.all.count).toBe(0)
    const built = await build({ chain: 'ton', owner: V.tonV5.address, items: [body.approvals[0]!.id] })
    expect(built.body.revokes[0]!.tx).toMatchObject({ chain: 'ton', body: expect.any(String), hash: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(built.body.params).toMatchObject({ seqno: 0 })
  })
})

describe('the routes', () => {
  it('say so when no node answers, instead of an empty list that looks clean', async () => {
    setNodes({ down: true })
    for (const chain of NON_EVM_CHAINS) {
      const report = await listChainApprovals(envWith(kv), chain, OWNERS[chain])
      expect(report, chain).toMatchObject({ approvals: [], partial: true, sources: { node: 'unavailable' } })
      expect(report.notes[0]).toMatch(/does not mean/)
      expect((await build({ chain, owner: OWNERS[chain], items: 'all' })).status, chain).toBe(502)
    }
  }, 40_000)

  it('refuse bad input, and never sees an address of another chain', async () => {
    expect((await get('/approvals/solana/0x12')).status).toBe(400)
    expect((await get('/approvals/bitcoin/x')).status).toBe(400)
    expect((await get(`/approvals/tron/${'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb'}`)).status).toBe(400)
    for (const items of [undefined, [], ['x'.repeat(500)], [5], new Array(41).fill('a')]) expect((await build({ chain: 'near', owner: 'alice.near', items })).status).toBe(400)
    expect((await build({ chain: 'near', chainId: 56, owner: 'alice.near', items: 'all' })).status).toBe(400)
    expect((await build({ chain: 'near', owner: 'alice.near', items: 'all', mnemonic: 'x' })).status).toBe(400)
    setNodes({ near: [] })
    expect((await build({ chain: 'near', owner: 'alice.near', items: ['key:gone'] })).status).toBe(404)
    expect((await build({ chain: 'near', owner: 'alice.near', items: 'all' })).body.revokes).toEqual([])
  })

  it('serve a repeat from KV and read again with fresh', async () => {
    setNodes({ near: [] })
    await get('/approvals/near/alice.near')
    const before = calls.length
    await get('/approvals/near/ALICE.near')
    expect(calls.length).toBe(before)
    await get('/approvals/near/alice.near?fresh=1')
    expect(calls.length).toBeGreaterThan(before)
  })

  it('only ever call fixed hosts', async () => {
    setNodes({ near: [], stellar: {}, tron: { address: V.tron.address }, tronscan: [], ton: undefined, sui: true, solanaAccounts: {} })
    for (const chain of NON_EVM_CHAINS) await listChainApprovals(envWith(kv), chain, OWNERS[chain])
    const hosts = new Set(calls.map((url) => new URL(url).hostname))
    for (const host of hosts) expect(['api.mainnet-beta.solana.com', 'starknet-rpc.publicnode.com', 'api.zan.top', 'graphql.mainnet.sui.io', 'apilist.tronscanapi.com', 'api.trongrid.io', 'toncenter.com', 'tonapi.io', 'free.rpc.fastnear.com', 'horizon.stellar.org', 'api.gopluslabs.io']).toContain(host)
  })
})

describe('EVM chains that GoPlus does not cover', () => {
  const OWNER = '0x00000000000000000000000000000000000000a1'
  const word = (value: bigint) => `0x${value.toString(16).padStart(64, '0')}`
  interface Rpc { refuse?: (url: string, filter: any) => boolean; logs?: unknown[]; allowance?: (to: string, spender: string) => bigint; goplus?: (url: string) => object }

  /** A mock that enforces what the real endpoints do: longest range, and whether a contract has to be named. */
  function evm(chainId: number, { refuse = () => false, logs = [], allowance = () => 0n, goplus }: Rpc): { filters: { url: string; filter: any }[] } {
    const filters: { url: string; filter: any }[] = []
    clearGoPlusRateLimitForTests()
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input)
      calls.push(url)
      if (url.startsWith('https://api.gopluslabs.io')) return Response.json(goplus ? goplus(url) : { code: 2018, message: 'Main chain does not exist!', result: null })
      const body = JSON.parse(String(init!.body))
      const one = ({ id, method, params }: any) => {
        if (method === 'eth_chainId') return { id, result: `0x${chainId.toString(16)}` }
        if (method === 'eth_blockNumber') return { id, result: '0x1000000' }
        if (method === 'eth_getCode') return { id, result: '0x6001' }
        if (method === 'eth_getLogs') {
          filters.push({ url, filter: params[0] })
          return refuse(url, params[0]) ? { id, error: { code: -32602, message: 'range' } } : { id, result: logs }
        }
        const { to, data } = params[0]
        return { id, result: data.startsWith('0xdd62ed3e') ? word(allowance(to, `0x${data.slice(-40)}`)) : '0x' }
      }
      return Response.json(Array.isArray(body) ? body.map(one) : one(body))
    }) as typeof fetch
    return { filters }
  }
  const span = (filter: any) => (filter.toBlock === 'latest' ? 0x1000000 : Number(filter.toBlock)) - Number(filter.fromBlock)

  it.each([
    [97, (_url: string, f: any) => !f.address || span(f) > 10_000], [999, (_url: string, f: any) => span(f) > 1_000], [480, (url: string, f: any) => span(f) > (url.includes('thirdweb') ? 1_000 : 99)],
    [43114, (url: string, f: any) => (url.includes('publicnode') ? !f.address : span(f) > 100)], [3338, (url: string, f: any) => url.includes('publicnode') && !f.address],
  ] as const)('chain %i: finds logs within the limits of its public nodes', async (chainId, refuse) => {
    const { filters } = evm(chainId, { refuse })
    const report = await listApprovals(envWith(kv), chainId, OWNER)
    expect(report.sources.rpc).toBe('ok')
    expect(report.notes[0]).toMatch(/GoPlus does not list approvals on/)
    expect(filters.length).toBeLessThanOrEqual(16)
    expect(calls.length).toBeLessThanOrEqual(12)
  })

  it('every chain without GoPlus finds an old approval of a main token to Permit2, with no logs at all', async () => {
    const permit2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
    for (const chainId of CHAIN_IDS.filter((id) => ![56, 8453, 1, 42161, 137, 3338].includes(id))) {
      const pair = mainPairs(chainId).find((item) => item.spender === permit2)!
      evm(chainId, { refuse: () => true, allowance: (to, spender) => (to === pair.token && spender === permit2 ? (1n << 256n) - 1n : 0n) })
      const report = await listApprovals(envWith(new Kv()), chainId, OWNER)
      expect(report.approvals, String(chainId)).toMatchObject([{ token: pair.token, spender: permit2, unlimited: true, revokeTx: { chainId, to: pair.token } }])
      expect(report.partial).toBe(true)
    }
  })

  it('keeps ERC-20 data of GoPlus when a chain has no NFT feeds, and takes NFTs from logs', async () => {
    const topic = '0x17307eab39ab6107e8899845ad3d59bd9653f200f220920489ca2b5937696c31'
    const nft = { address: '0x3333333333333333333333333333333333333333', topics: [topic, word(0xa1n), word(0xb1n)] }
    evm(8453, { logs: [nft], goplus: (url) => (url.includes('/token_approval_security/') ? { code: 1, result: [] } : { code: 2018, message: 'Main chain does not exist!', result: null }) })
    const report = await listApprovals(envWith(kv), 8453, OWNER)
    expect(report.sources.goplus).toBe('ok')
    expect(report.notes.join(' ')).toMatch(/no answer for ERC-721 and ERC-1155/)
  })

  it('has plans with fixed https hosts and small bounds only', () => {
    for (const chainId of CHAIN_IDS) {
      for (const plan of logPlans(chainId)) {
        if (plan.rpc !== null) expect(plan.rpc).toMatch(/^https:\/\/[a-z0-9.-]+\/?$/)
        expect(plan.chunks).toBeLessThanOrEqual(10)
        expect(plan.span * plan.chunks).toBeLessThanOrEqual(50_000)
      }
      expect(mainPairs(chainId).length).toBeLessThanOrEqual(50)
    }
  })
})

describe('hosted MCP', () => {
  const tool = async (name: string, args: object) => {
    const res = await handle(new Request('https://custos.test/mcp', { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }) }), envWith(kv))
    return ((await res.json()) as { result: { isError?: boolean; structuredContent: Record<string, any>; content: { text: string }[] } }).result
  }

  it('lists access keys, allowances and signers by chain name', async () => {
    setNodes({ near: [{ public_key: V.near.publicKey, access_key: { nonce: 1, permission: { FunctionCall: { allowance: '1', method_names: [], receiver_id: 'app.near' } } } }] })
    const { isError, structuredContent } = await tool('custos_list_approvals', { chain: 'near', owner: 'alice.near' })
    expect(isError).toBeUndefined()
    expect(structuredContent).toMatchObject({ chain: 'near', approvals: [{ kind: 'access_key', revoke: { type: 'near_delete_key' } }], model: MODELS.near })
  })

  it('wants one of chain and chainId, and the address of that chain', async () => {
    for (const [args, text] of [
      [{ owner: 'alice.near' }, /chainId is required/], [{ owner: 'alice.near', chain: 'near', chainId: 56 }, /not both/], [{ owner: 'alice.near', chainId: 'near' }, /"chain": "near"/],
      [{ owner: 'alice.near', chain: 'solana' }, /base58 Solana address/], [{ owner: 'x', chain: 'bitcoin' }, /chain must be/],
    ] as const) {
      const result = await tool('custos_list_approvals', args)
      expect(result.isError).toBe(true)
      expect(result.content[0]!.text).toMatch(text)
    }
  })

  it('custos_check enforces a policy on another chain, and never records a spend', async () => {
    kv.store.set('policy:near:alice.near', JSON.stringify({ policy: { maxValuePerTx: null, dailyCap: '1', allowlist: [], blocklist: ['bob.near'], denyUnlimitedApprovals: false }, hash: '0x1', owner: null, nonce: 1, updatedAt: 'x' }))
    const { structuredContent } = await tool('custos_check', { chain: 'near', signerId: 'alice.near', transaction: JSON.stringify({ signerId: 'alice.near', receiverId: 'bob.near', actions: [{ type: 'Transfer', params: { deposit: '5' } }] }) })
    expect(structuredContent.verdict).toBe('danger')
    expect(structuredContent.reasons.map((item: { code: string }) => item.code)).toEqual(expect.arrayContaining(['POLICY_BLOCKLISTED', 'POLICY_DAILY_CAP']))
    expect(structuredContent.policy).toMatchObject({ applied: true, spendRecorded: false })
  })
})
