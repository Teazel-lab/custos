import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { buildChainRevokes as build, listChainApprovals, type BuiltRevokes, type ChainApproval } from '../../api/src/chainapprovals'
import { normalizeChainAddress, type NonEvmChain } from '../../api/src/policychain'
import { buildChainRevoke, type ChainRevoke } from '../../api/src/revokebuild'
import { base58Decode } from '../../api/src/solana/bytes'
import { TOKEN_PROGRAM } from '../../api/src/solana/programs'
import { selectorFromName } from '../../api/src/starknet/felt'
import { Builder, parseRoot, toBase64, toBoc } from '../../api/src/ton/cell'
import { envWith, install, Kv, restore, setNodes, V, type Nodes } from '../../api/test/chain-harness'
import { agreedRevoke, isShownAction } from '../src/chainrevoke'

/** The rows as the API really makes them, from the mock nodes of its own tests. So a change there cannot stop honest revokes here. */
let kv: Kv
beforeEach(() => {
  kv = new Kv()
  install()
})
afterEach(restore)

const TWO = `0x${'2'.padStart(64, '0')}`
const FUNDS = `${TWO}::balance::Balance<${TWO}::sui::SUI>`
const id = (n: string) => `0x${n.repeat(64)}`
const STARK = normalizeChainAddress('starknet', V.starknet.account)!
const SPAM = normalizeChainAddress('tron', `41${'12'.repeat(20)}`)!
const HOLDER = 'be365314f2e77fd1257d60c346bb32dbda369403'

function tokenAccount(): string {
  const data = Buffer.alloc(129)
  data.set(base58Decode(V.solanaTx.mint)!, 0)
  data.set(base58Decode(V.solana.address)!, 32)
  data.writeBigUInt64LE(100n, 64)
  data.writeUInt32LE(1, 72)
  data.set(base58Decode(V.solanaTx.friend)!, 76)
  data.writeBigUInt64LE(5n, 121)
  return data.toString('base64')
}
function tonData(): string {
  const plain = parseRoot(V.tonV5.data).read()
  const dict = new Builder().uint(2, 2).uint(256, 9).uint(BigInt(`0x${'ab'.repeat(32)}`), 256).bit(1).end()
  return toBase64(toBoc(new Builder().bit(plain.bit()).uint(plain.num(32), 32).uint(plain.num(32), 32).bytes(plain.bytes(32)).maybeRef(dict).end()))
}
const event = (name: string, from: string) => ({ from_address: from, keys: [`0x${BigInt(selectorFromName(name)).toString(16)}`, V.starknet.account, '0xdef'], data: [] })
const pair = (token: string) => ({ contract_address: token, to_address: V.tronRevoke.spender, tokenInfo: { tokenAbbr: 'X' } })

const LISTS: [NonEvmChain, string, Nodes, ChainRevoke['type'][]][] = [
  ['solana', V.solana.address, { solanaAccounts: { [TOKEN_PROGRAM]: [{ pubkey: V.solanaRevoke.source, account: { data: [tokenAccount(), 'base64'] } }] } }, ['solana_revoke']],
  ['tron', V.tron.address, { tron: { address: V.tron.address }, tronscan: [pair(V.tronRevoke.token), pair(SPAM)], allowance: { [`${V.tronRevoke.token}:${HOLDER}`]: 5n, [`${SPAM}:${HOLDER}`]: 5n } }, ['tron_approve_zero', 'tron_approve_zero']],
  ['near', 'alice.near', { near: [{ public_key: V.near.publicKey, access_key: { nonce: 1, permission: { FunctionCall: { allowance: '5', method_names: [], receiver_id: 'app.near' } } } }] }, ['near_delete_key']],
  ['stellar', V.stellar.address, { stellar: { balances: [{ asset_type: 'native', balance: '50.0000000', selling_liabilities: '0.0000000' }, { asset_type: 'credit_alphanum4', asset_code: 'USDC', asset_issuer: V.stellarRevoke.issuer, balance: '0.0000000', selling_liabilities: '0.0000000', buying_liabilities: '0.0000000' }], signers: [{ key: V.stellar.address, weight: 1 }, { key: V.stellarRevoke.other, weight: 1 }] } }, ['stellar_remove_signer', 'stellar_remove_trustline']],
  ['starknet', STARK, { starknetEvents: [event('Approval', '0xabc'), event('ApprovalForAll', '0x123')], starknetAllowance: (_data, to) => (BigInt(to) === 0x123n ? ['0x1'] : BigInt(to) === 0xabcn ? ['0x5', '0x0'] : ['0x0', '0x0']) }, ['starknet_remove_operator', 'starknet_approve_zero']],
  ['sui', V.suiEd25519.address, { suiCaps: [{ address: id('a'), contents: { type: { repr: `${TWO}::allowance::AllowanceCap<${FUNDS}>` }, json: { id: id('a'), allowance: id('c') } } }], suiAllowances: [{ address: id('c'), asMoveObject: { contents: { json: { settings: { funder: V.suiEd25519.address, spender: id('d'), app: null, lifetime_cap: null, start_timestamp_ms: null, expiration_timestamp_ms: null, rate_limit: null, name: 'x' }, current_spend: '0' } } } }] }, ['sui_revoke_allowance']],
  ['ton', V.tonV5.raw, { ton: { address: V.tonV5.raw, status: 'active', balance: '1', code_hash: Buffer.from(V.tonV5.codeHash, 'hex').toString('base64'), data_boc: tonData() } }, ['ton_remove_extension']],
]

describe.each(LISTS)('the rows of %s', (chain, owner, nodes, types) => {
  it('are accepted as they are, and refused once they show something else', async () => {
    setNodes(nodes)
    const rows = (await listChainApprovals(envWith(kv), chain, owner)).approvals.filter((row) => row.revoke !== null)
    expect(rows.map((row) => row.revoke!.type).sort()).toEqual([...types].sort())
    for (const row of rows) {
      const built = await build(envWith(kv), chain, owner, [row.id])
      expect(agreedRevoke(row, owner, built), row.id).toEqual(built.revokes[0]!.tx)
      for (const kind of ['token_delegate', 'allowance', 'nft_operator', 'access_key', 'full_access_key', 'signer', 'trustline', 'plugin', 'extension'] as const) {
        if (kind !== row.kind) expect(() => agreedRevoke({ ...row, kind }, owner, built), `${row.id} as ${kind}`).toThrow(/different transaction/)
      }
      // Solana and Sui name neither side in the transaction. The account and the cap stand for them.
      if (chain === 'solana') expect(isShownAction({ ...row, scope: `5 from the token account ${V.solanaTx.theirs}` }, row.revoke!)).toBe(false)
      else if (chain === 'sui') expect(isShownAction({ ...row, token: `${TWO}::usdc::USDC` }, row.revoke!)).toBe(false)
      else expect(isShownAction({ ...row, spender: 'somebody else' }, row.revoke!)).toBe(false)
      if (row.token !== null && chain !== 'solana') expect(isShownAction({ ...row, token: 'something else' }, row.revoke!)).toBe(false)
    }
  })
})

describe('an API that shows one thing and sends another', () => {
  const row = (over: Partial<ChainApproval>): ChainApproval => ({ id: 'x', kind: 'allowance', token: null, spender: null, scope: '', amount: null, unlimited: false, risk: 'low', reasons: [], revoke: null, ...over })
  const refused = (shown: ChainApproval, owner: string, chain: NonEvmChain, params: BuiltRevokes['params'] = {}) =>
    expect(() => agreedRevoke(shown, owner, { chain, owner, params, revokes: [{ id: shown.id, revoke: shown.revoke!, tx: buildChainRevoke(shown.revoke!, params) }], note: '' })).toThrow(/different transaction than the row you picked. Nothing was sent/)
  const stellar = { sequence: '41', fee: 100, validUntil: 1_900_000_000 }
  const tron = { refBlockBytes: '5212', refBlockHash: '889a5b39f0aabbcc', timestamp: 1_798_245_174_000, expiration: 1_798_245_234_000 }

  it('NEAR: another key than the one in the row', () => {
    refused(row({ kind: 'access_key', spender: 'ed25519:HARMLESSAPPKEY', revoke: { type: 'near_delete_key', account: 'alice.near', publicKey: 'ed25519:FULLACCESSKEY' } }), 'alice.near', 'near')
    // A full access key is never deleted here, not even under its own name.
    refused(row({ kind: 'full_access_key', spender: 'ed25519:FULLACCESSKEY', revoke: { type: 'near_delete_key', account: 'alice.near', publicKey: 'ed25519:FULLACCESSKEY' } }), 'alice.near', 'near')
  })

  it('Stellar: a signer that is shown as a trustline, which would skip the question about signers', () => {
    const asset = `USDC:${V.stellarRevoke.issuer}`
    refused(row({ kind: 'trustline', token: asset, spender: V.stellarRevoke.issuer, revoke: { type: 'stellar_remove_signer', source: V.stellar.address, signer: V.stellarRevoke.other } }), V.stellar.address, 'stellar', stellar)
    refused(row({ kind: 'signer', spender: V.stellarRevoke.issuer, revoke: { type: 'stellar_remove_signer', source: V.stellar.address, signer: V.stellarRevoke.other } }), V.stellar.address, 'stellar', stellar)
    refused(row({ kind: 'trustline', token: `EURC:${V.stellarRevoke.issuer}`, spender: V.stellarRevoke.issuer, revoke: { type: 'stellar_remove_trustline', source: V.stellar.address, asset } }), V.stellar.address, 'stellar', stellar)
  })

  it('Starknet: another call under the name of a removal', () => {
    const revoke = { type: 'starknet_remove_operator' as const, owner: STARK, collection: id('1'), operator: id('2'), entrypoint: 'transfer' as 'setApprovalForAll' }
    refused(row({ kind: 'nft_operator', token: id('1'), spender: id('2'), revoke }), STARK, 'starknet')
  })

  it('Tron: a fee limit above what the token gets', () => {
    const shown = (token: string) => row({ token, spender: V.tronRevoke.spender, revoke: { type: 'tron_approve_zero', owner: V.tron.address, token, spender: V.tronRevoke.spender } })
    const built = (token: string, feeLimit: number): BuiltRevokes => {
      const params = { ...tron, feeLimit }
      return { chain: 'tron', owner: V.tron.address, params, revokes: [{ id: 'x', revoke: shown(token).revoke!, tx: buildChainRevoke(shown(token).revoke!, params) }], note: '' }
    }
    for (const [token, most] of [[V.tronRevoke.token, 100_000_000], [SPAM, 20_000_000]] as const) {
      expect(agreedRevoke(shown(token), V.tron.address, built(token, most))).toMatchObject({ chain: 'tron' })
      expect(() => agreedRevoke(shown(token), V.tron.address, built(token, most + 1))).toThrow(/different transaction/)
    }
  })
})
