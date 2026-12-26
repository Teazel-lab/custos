import { describe, expect, it } from 'vitest'
import { buildChainRevoke, type ChainRevoke } from '../src/revokebuild'
import { parseSolanaTx } from '../src/solana/check'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from '../src/solana/programs'
import { decode as decodeStellar } from '../src/stellar/tx'
import { parseRoot } from '../src/ton/cell'
import { readRequests } from '../src/ton/wallet'
import { collectFacts } from '../src/tron/analyze'
import { parseTronTx } from '../src/tron/parse'
import V from './fixtures/chain-vectors.json'

/** chain-vectors.json was made with the official SDKs: @solana/spl-token, tronweb, @stellar/stellar-sdk (keys are repeated bytes). */

describe('Solana revoke', () => {
  const { owner, source, blockhash } = V.solanaRevoke
  const build = (program: string) => buildChainRevoke({ type: 'solana_revoke', owner, source, program }, { blockhash })

  it('gives the bytes of the official SDK for both token programs', () => {
    expect(build(TOKEN_PROGRAM)).toEqual({ chain: 'solana', transaction: V.solanaRevoke.transaction })
    expect(build(TOKEN_2022_PROGRAM)).toEqual({ chain: 'solana', transaction: V.solanaRevoke.token2022 })
  })

  it('is one Revoke that the wallet alone signs and pays for', () => {
    const tx = build(TOKEN_PROGRAM)
    const { parsed } = parseSolanaTx({ chain: 'solana', signer: owner, transaction: 'transaction' in tx ? tx.transaction : '' })
    expect(parsed.staticKeys).toEqual([owner, source, TOKEN_PROGRAM])
    expect(parsed.numRequiredSignatures).toBe(1)
    expect(parsed.instructions.map((ix) => [...ix.data])).toEqual([[5]])
  })

  it('refuses any other program, a bad address and a missing block hash', () => {
    expect(() => build('11111111111111111111111111111111')).toThrow(/token program/)
    expect(() => buildChainRevoke({ type: 'solana_revoke', owner, source: 'abc', program: TOKEN_PROGRAM }, { blockhash })).toThrow(/not valid/)
    expect(() => buildChainRevoke({ type: 'solana_revoke', owner, source, program: TOKEN_PROGRAM })).toThrow(/block hash/)
  })
})

describe('Tron revoke', () => {
  const v = V.tronRevoke
  const revoke: ChainRevoke = { type: 'tron_approve_zero', owner: v.owner, token: v.token, spender: v.spender }
  const params = { refBlockBytes: v.refBlockBytes, refBlockHash: v.refBlockHash, timestamp: v.timestamp, expiration: v.expiration, feeLimit: v.feeLimit }

  it('gives the bytes and the id of tronweb', () => {
    const tx = buildChainRevoke(revoke, params)
    expect(tx).toMatchObject({ chain: 'tron', transaction: { raw_data_hex: v.raw, txID: v.txID, visible: false } })
  })

  it('reads back as approve(spender, 0), with raw_data that matches the bytes', () => {
    const tx = buildChainRevoke(revoke, params)
    const { tx: parsed } = parseTronTx({ chain: 'tron', transaction: tx.chain === 'tron' ? tx.transaction : null, owner: v.owner })
    expect(parsed.mismatch).toBeNull()
    expect(parsed.unverified).toBe(false)
    const facts = collectFacts(parsed, null)
    expect(facts.call).toMatchObject({ name: 'approve', decoded: true })
    expect(facts.movements).toEqual([])
    expect(facts.approvals.every((item) => item.amount === 0n)).toBe(true)
  })

  it('refuses an address with a wrong checksum and a bad block', () => {
    expect(() => buildChainRevoke({ ...revoke, spender: 'TTJxU3P8rHycAyFY4kVtGNfmnMH4ezcuM8' }, params)).toThrow(/not valid/)
    expect(() => buildChainRevoke(revoke, { ...params, refBlockHash: 'zz' })).toThrow(/not valid/)
  })
})

describe('Stellar revoke', () => {
  const v = V.stellarRevoke
  const params = { sequence: v.sequence, fee: 10_000, validUntil: v.maxTime }
  const xdr = (revoke: ChainRevoke) => {
    const tx = buildChainRevoke(revoke, params)
    return tx.chain === 'stellar' ? tx.transaction : ''
  }

  it('gives the XDR of the official SDK', () => {
    expect(xdr({ type: 'stellar_remove_trustline', source: v.source, asset: `USDC:${v.issuer}` })).toBe(v.trust4)
    expect(xdr({ type: 'stellar_remove_trustline', source: v.source, asset: `LONGCODE:${v.issuer}` })).toBe(v.trust12)
    expect(xdr({ type: 'stellar_remove_signer', source: v.source, signer: v.other })).toBe(v.signer)
  })

  it('reads back as a limit of 0 and a weight of 0, and nothing else', () => {
    const [trust, signer] = [xdr({ type: 'stellar_remove_trustline', source: v.source, asset: `USDC:${v.issuer}` }), xdr({ type: 'stellar_remove_signer', source: v.source, signer: v.other })].map((text) => decodeStellar(Uint8Array.from(atob(text), (c) => c.charCodeAt(0))).tx)
    expect(trust!.operations).toMatchObject([{ type: 'change_trust', limit: 0n, asset: `USDC:${v.issuer}` }])
    expect(signer!.operations).toMatchObject([{ type: 'set_options', signer: { weight: 0, key: { id: v.other } }, masterWeight: null, low: null, med: null, high: null, setFlags: 0, clearFlags: 0 }])
    expect(trust!.signatures).toEqual([])
  })

  it('never removes the own key, a payload signer or XLM', () => {
    expect(() => xdr({ type: 'stellar_remove_signer', source: v.source, signer: v.source })).toThrow(/cannot be removed/)
    expect(() => xdr({ type: 'stellar_remove_trustline', source: v.source, asset: 'XLM' })).toThrow(/trustline/)
    expect(() => buildChainRevoke({ type: 'stellar_remove_trustline', source: v.source, asset: `USDC:${v.issuer}` }, { ...params, fee: 10_000_001 })).toThrow(/not valid/)
  })
})

describe('NEAR, Starknet, Sui and TON revokes', () => {
  it('deletes one key on the own account', () => {
    expect(buildChainRevoke({ type: 'near_delete_key', account: 'alice.near', publicKey: V.near.publicKey })).toEqual({
      chain: 'near', transaction: { signerId: 'alice.near', receiverId: 'alice.near', actions: [{ type: 'DeleteKey', params: { publicKey: V.near.publicKey } }] },
    })
  })

  it('sets a Starknet allowance and an operator to zero', () => {
    expect(buildChainRevoke({ type: 'starknet_approve_zero', owner: '0x1', token: '0x2', spender: '0x3' })).toEqual({ chain: 'starknet', calls: [{ contract_address: '0x2', entry_point: 'approve', calldata: ['0x3', '0x0', '0x0'] }] })
    expect(buildChainRevoke({ type: 'starknet_remove_operator', owner: '0x1', collection: '0x2', operator: '0x3', entrypoint: 'setApprovalForAll' })).toEqual({ chain: 'starknet', calls: [{ contract_address: '0x2', entry_point: 'setApprovalForAll', calldata: ['0x3', '0x0'] }] })
  })

  it('calls 0x2::allowance::revoke with the cap and the allowance', () => {
    const id = (n: string) => `0x${n.repeat(64)}`
    const fundsType = `0x${'2'.padStart(64, '0')}::balance::Balance<0x${'2'.padStart(64, '0')}::sui::SUI>`
    const tx = buildChainRevoke({ type: 'sui_revoke_allowance', owner: id('a'), cap: id('b'), allowance: id('c'), fundsType })
    const data = JSON.parse(tx.chain === 'sui' ? tx.transaction : '')
    expect(data).toMatchObject({ version: 2, sender: id('a'), inputs: [{ UnresolvedObject: { objectId: id('b') } }, { UnresolvedObject: { objectId: id('c') } }] })
    expect(data.commands).toEqual([{ MoveCall: { package: `0x${'2'.padStart(64, '0')}`, module: 'allowance', function: 'revoke', typeArguments: [fundsType], arguments: [{ Input: 0 }, { Input: 1 }] } }])
    expect(() => buildChainRevoke({ type: 'sui_revoke_allowance', owner: id('a'), cap: 'x', allowance: id('c'), fundsType })).toThrow(/not valid/)
  })

  it.each([['ton_remove_plugin', 'v4', 'plugin_remove'], ['ton_remove_extension', 'v5', 'extension_remove']] as const)('%s is a request the wallet contract reads as a removal', (type, layout, kind) => {
    const helper = `0:${'ab'.repeat(32)}`
    const tx = buildChainRevoke({ type, wallet: V.tonV4.raw, helper }, { seqno: 7, walletId: 698983191, validUntil: 1_800_000_600 })
    if (tx.chain !== 'ton') throw new Error('wrong chain')
    const body = parseRoot(tx.body)
    expect(tx.hash).toBe(body.id)
    const [request, ...others] = readRequests(body)
    expect(others).toEqual([])
    expect(request).toMatchObject({ layout, signed: false, seqno: 7, walletId: 698983191, validUntil: 1_800_000_600, controls: [{ kind, address: helper }] })
    // The v4 wallet tells the plugin. Nothing else leaves.
    expect(request!.sends).toHaveLength(layout === 'v4' ? 1 : 0)
  })
})
