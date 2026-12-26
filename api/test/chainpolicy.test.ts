import { ed25519 } from '@noble/curves/ed25519.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { p256 } from '@noble/curves/nist.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { keccak_256 } from '@noble/hashes/sha3.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { nearDigest, suiDigest, tonDigest, tronDigest, verifyChainSignature } from '../src/chainsign'
import { handle } from '../src/index'
import { chainSpendAuthMessage, normalizePolicy, policyHash, policyMessage } from '../src/policy'
import { isZeroAddress, NON_EVM, NON_EVM_CHAINS, normalizeChainAddress, type NonEvmChain } from '../src/policychain'
import { nearNonce, signingRequest } from '../src/signing'
import { messageHash } from '../src/starknet/typed'
import { associatedAccount } from '../src/solana/ata'
import { base58Decode, base58Encode, isPubkey, writeCompactU16 } from '../src/solana/bytes'
import { ATA_PROGRAM, NATIVE_MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM } from '../src/solana/programs'
import { selectorFromName } from '../src/starknet/felt'
import { Builder, toBase64, toBoc } from '../src/ton/cell'
import type { CheckResponse } from '../src/types'
import { b64, calls, envWith, install, Kv, OTHER_SEED, restore, SEED, setNodes, sign, V, type Nodes } from './chain-harness'

let kv: Kv
beforeEach(() => {
  kv = new Kv()
  install()
})
afterEach(restore)

const now = () => Math.floor(Date.now() / 1000)
const utf8 = (text: string) => new TextEncoder().encode(text)
const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) =>
  handle(new Request(`https://custos.test${path}`, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), envWith(kv))

const STARK = normalizeChainAddress('starknet', V.starknet.account)!
/** The wallet of each chain, a stranger of the same kind, and the account state that lets the wallet's key act. */
const WALLETS: Record<NonEvmChain, { agent: string; stranger: string; nodes: Nodes }> = {
  solana: { agent: V.solana.address, stranger: V.solanaTx.friend, nodes: {} },
  starknet: { agent: STARK, stranger: `0x${'5'.padStart(64, '0')}`, nodes: { starknetAllowance: ([hash, , first, key]) => (BigInt(hash!) === BigInt(first!) && key === '0x7' ? ['0x56414c4944'] : ['0x0']) } },
  sui: { agent: V.suiEd25519.address, stranger: V.suiTx.friend, nodes: { sui: true } },
  tron: { agent: V.tron.address, stranger: V.tronRevoke.spender, nodes: {} },
  ton: { agent: V.tonV4.raw, stranger: `0:${'cd'.repeat(32)}`, nodes: { ton: { address: V.tonV4.raw, status: 'active', balance: '1', code_hash: Buffer.from(V.tonV4.codeHash, 'hex').toString('base64'), data_boc: V.tonV4.data } } },
  near: { agent: 'alice.near', stranger: 'bob.near', nodes: { near: [{ public_key: V.near.publicKey, access_key: { nonce: 1, permission: 'FullAccess' } }] } },
  stellar: { agent: V.stellar.address, stranger: V.stellarTx.friend, nodes: { stellar: {} } },
}

/** Signs as the wallet of the chain does, with the key 0x07... or another one. */
function prove(chain: NonEvmChain, message: string, seed = SEED): unknown {
  const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex')
  switch (chain) {
    case 'solana': return sign(utf8(message), seed)
    case 'stellar': return sign(sha256(utf8(`Stellar Signed Message:\n${message}`)), seed)
    case 'tron': {
      const sig = secp256k1.sign(tronDigest(message), seed, { prehash: false, format: 'recovered' })
      return `0x${hex(sig.subarray(1))}${(sig[0]! + 27).toString(16)}`
    }
    case 'sui': {
      const key = Buffer.from(V.suiEd25519.signature, 'base64').subarray(65)
      return b64(Buffer.concat([Buffer.from([0]), Buffer.from(sign(suiDigest(message), seed), 'base64'), key]))
    }
    case 'near': return { publicKey: V.near.publicKey, signature: sign(nearDigest(message, null), seed) }
    case 'ton': return { timestamp: now(), domain: 'custosprotocol.com', signature: sign(tonDigest(message, V.tonV4.raw, now()), seed) }
    // Only the account contract can tell. The one of the mock accepts the hash it is asked about, and its own key.
    case 'starknet': return [messageHash(message, STARK), seed === SEED ? '0x7' : '0x8']
  }
}

function signedBody(chain: NonEvmChain, over: Record<string, unknown> = {}, seed = SEED, messageChain: string = chain) {
  const f = { action: 'set', agent: WALLETS[chain].agent, owner: null as string | null, policy: { maxValuePerTx: '1000' } as unknown, nonce: 1, expiry: now() + 600, ...over }
  const message = policyMessage({
    action: f.action as 'set', agent: f.agent, owner: f.owner, chainId: messageChain as NonEvmChain, nonce: f.nonce, expiry: f.expiry,
    hash: f.action === 'delete' ? '0x9fcba1e1e2be1b4668ce9e58bf81b52190e4098ed5452612e77505295dfbca56' : policyHash(normalizePolicy(f.policy, chain)),
  })
  const { owner, ...rest } = f
  return { chain, ...rest, ...(owner ? { owner } : {}), signature: prove(chain, message, seed), message }
}
const put = (_chain: NonEvmChain, body: Record<string, unknown>) => {
  const { message: _message, ...sent } = body
  return call(sent.action === 'delete' ? 'DELETE' : 'PUT', '/policy', sent)
}

describe('addresses', () => {
  it.each([
    ['solana', V.solana.address, V.solana.address, [`${V.solana.address}x`, '0x12', 'O0Il', '']],
    ['starknet', '0xABC', `0x${'abc'.padStart(64, '0')}`, ['abc', `0x${'f'.repeat(64)}`, `0x${'1'.repeat(65)}`]],
    ['sui', '0xABC', `0x${'abc'.padStart(64, '0')}`, ['0x', `0x${'1'.repeat(65)}`, 'sui']],
    ['tron', V.tron.address, V.tron.address, [V.tron.address.replace(/.$/, 'A'), 'T123', V.solana.address]],
    ['ton', V.tonV4.address, V.tonV4.raw, [V.tonV4.address.replace(/.$/, 'A'), '0:12', 'kQAqbua3_0G_7K_jgzhjJceolfT-TONGsY65wUoBUtZinHoz']],
    ['near', 'Alice.NEAR', 'alice.near', ['alice.testnet', 'a', 'al ice.near', '.near']],
    ['stellar', V.stellar.address, V.stellar.address, [V.stellar.address.replace(/.$/, 'A'), 'GABC', `S${V.stellar.address.slice(1)}`]],
  ] as [NonEvmChain, string, string, string[]][])('%s: one stored form, and nothing else passes', (chain, input, stored, wrong) => {
    expect(normalizeChainAddress(chain, input)).toBe(stored)
    expect(normalizeChainAddress(chain, ` ${input} `)).toBe(stored)
    for (const bad of [...wrong, null, 5, {}]) expect(normalizeChainAddress(chain, bad)).toBeNull()
  })

  it('gives two spellings of one account the same form', () => {
    expect(normalizeChainAddress('ton', V.tonV4.raw.toUpperCase().replace('0:', '0:'))).toBe(V.tonV4.raw)
    expect(normalizeChainAddress('tron', '41' + '4a62316623ad457f02cdc5d997ded67a383ec569')).toBe(V.tron.address)
  })

  it('knows the addresses nobody has the key of', () => {
    expect(isZeroAddress('solana', '1'.repeat(32))).toBe(true)
    expect(isZeroAddress('tron', 'T9yD14Nj9j7xAB4dbGeiX9h8unkKHxuWwb')).toBe(true)
    expect(isZeroAddress('stellar', 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF')).toBe(true)
    for (const chain of NON_EVM_CHAINS) expect(isZeroAddress(chain, WALLETS[chain].agent)).toBe(false)
  })
})

describe('signatures made by the official SDKs', () => {
  const verify = (chain: NonEvmChain, signer: string, proof: unknown, at = now()) => verifyChainSignature(envWith(kv), chain, signer, V.text, proof, at)

  it('accepts each of them', async () => {
    expect(await verify('solana', V.solana.address, V.solana.signature)).toBe(true)
    setNodes({ stellar: {}, sui: true, near: WALLETS.near.nodes.near!, ton: WALLETS.ton.nodes.ton! })
    expect(await verify('stellar', V.stellar.address, V.stellar.signature)).toBe(true)
    expect(await verify('tron', V.tron.address, V.tron.signature)).toBe(true)
    for (const key of ['suiEd25519', 'suiSecp256k1', 'suiSecp256r1'] as const) expect(await verify('sui', V[key].address, V[key].signature), key).toBe(true)
    expect(await verify('near', 'alice.near', { publicKey: V.near.publicKey, signature: V.near.signature })).toBe(true)
    expect(await verify('near', 'alice.near', { publicKey: V.near.publicKey, signature: V.near.withCallback, callbackUrl: 'https://custosprotocol.com/policies' })).toBe(true)
    expect(await verify('ton', V.tonV4.raw, { ...V.tonV4, domain: 'custosprotocol.com' }, V.tonV4.timestamp + 5)).toBe(true)
    // SNIP-12 against starknet.js.
    for (const [text, hash] of [[V.text, V.starknet.hash], ['gm', V.starknet.short], ['x'.repeat(93), V.starknet.long]] as const) expect(BigInt(messageHash(text, V.starknet.account))).toBe(BigInt(hash))
  })

  it('Solana: takes base58 too, although most of those texts also read as base64', async () => {
    let both = 0
    for (let i = 0; i < 60; i++) {
      const text = `${V.text}${i}`
      const signature = Buffer.from(sign(utf8(text)), 'base64')
      const base58 = base58Encode(signature)
      if (base58.length % 4 === 0) both++
      expect(await verifyChainSignature(envWith(kv), 'solana', V.solana.address, text, base58, now()), base58).toBe(true)
      expect(await verifyChainSignature(envWith(kv), 'solana', V.solana.address, `${text}.`, base58, now())).toBe(false)
    }
    expect(both).toBeGreaterThan(20)
    for (const bad of [base58Encode(new Uint8Array(63).fill(9)), base58Encode(new Uint8Array(65).fill(9)), b64(new Uint8Array(66).fill(9)), '0'.repeat(88), 'x'.repeat(200)]) {
      await expect(verify('solana', V.solana.address, bad)).rejects.toThrow(/64-byte Ed25519 signature in base64 or base58/)
    }
  })

  it('SEP-53: accepts the vectors of the specification', async () => {
    const address = 'GBXFXNDLV4LSWA4VB7YIL5GBD7BVNR22SGBTDKMO2SBZZHDXSKZYCP7L'
    for (const [message, signature] of [
      ['Hello, World!', 'fO5dbYhXUhBMhe6kId/cuVq/AfEnHRHEvsP8vXh03M1uLpi5e46yO2Q8rEBzu3feXQewcQE5GArp88u6ePK6BA=='],
      ['こんにちは、世界！', 'CDU265Xs8y3OWbB/56H9jPgUss5G9A0qFuTqH2zs2YDgTm+++dIfmAEceFqB7bhfN3am59lCtDXrCtwH2k1GBA=='],
    ] as const) {
      expect(await verifyChainSignature(envWith(kv), 'stellar', address, message, signature, now())).toBe(true)
      expect(await verifyChainSignature(envWith(kv), 'stellar', address, `${message}.`, signature, now())).toBe(false)
    }
  })

  it('refuses a high s, which would be a second signature for the same text', async () => {
    setNodes({ sui: true })
    for (const [key, curve] of [['suiSecp256k1', secp256k1], ['suiSecp256r1', p256]] as const) {
      const bytes = Buffer.from(V[key].signature, 'base64')
      const s = curve.Point.Fn.ORDER - BigInt(`0x${bytes.subarray(33, 65).toString('hex')}`)
      Buffer.from(s.toString(16).padStart(64, '0'), 'hex').copy(bytes, 33)
      expect(await verify('sui', V[key].address, bytes.toString('base64'))).toBe(false)
    }
  })
})

describe('who controls an account can change', () => {
  const verify = (chain: NonEvmChain, proof: unknown, signer = WALLETS[chain].agent) => verifyChainSignature(envWith(kv), chain, signer, V.text, proof, now())
  const near = (keys: Nodes['near'], extra: Nodes = {}) => setNodes({ near: keys, ...extra })
  const key = (permission: unknown) => [{ public_key: V.near.publicKey, access_key: { nonce: 1, permission } }]

  it('Stellar: a key that was switched off, or that needs others, does not count', async () => {
    const signers = (weight: number) => [{ key: V.stellar.address, weight }, { key: V.stellarTx.friend, weight: 5 }]
    setNodes({ stellar: { signers: signers(0) } })
    expect(await verify('stellar', V.stellar.signature)).toBe(false)
    setNodes({ stellar: { signers: signers(1), thresholds: { low_threshold: 1, med_threshold: 5, high_threshold: 5 } } })
    expect(await verify('stellar', V.stellar.signature)).toBe(false)
    setNodes({})
    expect(await verify('stellar', V.stellar.signature)).toBe(true)
  })

  it('Tron: an owner permission that belongs to other keys wins over the address', async () => {
    const permission = (address: string, weight = 1, threshold = 1) => ({ address: V.tron.address, balance: 1, owner_permission: { threshold, keys: [{ address, weight }] } })
    setNodes({ tron: permission(V.tronRevoke.spender) })
    expect(await verify('tron', V.tron.signature)).toBe(false)
    setNodes({ tron: permission(V.tron.address, 1, 2) })
    expect(await verify('tron', V.tron.signature)).toBe(false)
    setNodes({ tron: permission(V.tron.address) })
    expect(await verify('tron', V.tron.signature)).toBe(true)
  })

  it('Sui: the network has the last word, for replaced keys and for schemes Custos does not check itself', async () => {
    setNodes({ sui: false })
    expect(await verify('sui', V.suiEd25519.signature)).toBe(false)
    const zkLogin = b64(new Uint8Array(200).fill(5))
    expect(await verify('sui', zkLogin)).toBe(false)
    setNodes({ sui: true })
    expect(await verify('sui', zkLogin)).toBe(true)
    // A plain signature of somebody else never gets that far.
    calls.length = 0
    expect(await verify('sui', V.suiSecp256k1.signature)).toBe(false)
    expect(calls).toEqual([])
  })

  it('NEAR: only a full access key that is on the account now', async () => {
    const proof = { publicKey: V.near.publicKey, signature: V.near.signature }
    near(key({ FunctionCall: { allowance: null, method_names: [], receiver_id: 'app.near' } }))
    expect(await verify('near', proof)).toBe(false)
    near([])
    expect(await verify('near', proof)).toBe(false)
    near([{ public_key: `ed25519:${V.solanaTx.friend}`, access_key: { nonce: 1, permission: 'FullAccess' } }])
    expect(await verify('near', proof)).toBe(false)
    // An implicit account that was never used belongs to its key. One that exists without that key does not.
    setNodes({})
    expect(await verify('near', proof, V.near.implicit)).toBe(true)
    expect(await verify('near', proof, 'a'.repeat(64))).toBe(false)
    near([], { nearExists: true })
    expect(await verify('near', proof, V.near.implicit)).toBe(false)
    await expect(verify('near', { ...proof, callbackUrl: 'https://evil.example/' })).rejects.toThrow(/callbackUrl/)
  })

  it('TON: takes the key from the contract, or from a stateInit that hashes to the address', async () => {
    const at = V.tonV5.timestamp + 1
    const verifyTon = (proof: Record<string, unknown>, signer = V.tonV5.raw, time = at) => verifyChainSignature(envWith(kv), 'ton', signer, V.text, { domain: 'custosprotocol.com', timestamp: V.tonV5.timestamp, signature: V.tonV5.signature, ...proof }, time)
    setNodes({})
    expect(await verifyTon({ stateInit: V.tonV5.stateInit })).toBe(true)
    await expect(verifyTon({})).rejects.toThrow(/stateInit/)
    await expect(verifyTon({ stateInit: V.tonV4.stateInit })).rejects.toThrow(/does not belong/)
    await expect(verifyTon({ stateInit: V.tonV5.stateInit, domain: 'evil.example' })).rejects.toThrow(/domain/)
    await expect(verifyTon({ stateInit: V.tonV5.stateInit }, V.tonV5.raw, at + 5_000)).rejects.toThrow(/15 minutes/)
    // Deployed with the own key switched off: only its extensions count.
    const off = Buffer.from(V.tonV5.data, 'base64')
    setNodes({ ton: { address: V.tonV5.raw, status: 'active', balance: '1', code_hash: 'ff'.repeat(32), data_boc: off.toString('base64') } })
    await expect(verifyTon({})).rejects.toThrow(/not a standard TON wallet/)
  })

  it('Starknet: asks the account, and says when it is not deployed', async () => {
    const proof = ['0x1', '0x2']
    setNodes({ starknet: 'VALID' })
    expect(await verify('starknet', proof)).toBe(true)
    expect(await verify('starknet', { signature: proof })).toBe(true)
    setNodes({ starknet: 'invalid' })
    expect(await verify('starknet', proof)).toBe(false)
    setNodes({ starknet: 'missing' })
    await expect(verify('starknet', proof)).rejects.toThrow(/not deployed/)
    for (const bad of [[], 'x', ['zz'], new Array(65).fill('0x1')]) await expect(verify('starknet', bad)).rejects.toThrow(/list of felts/)
  })

  it('never says yes when no node answers', async () => {
    setNodes({ down: true })
    const proofs: Partial<Record<NonEvmChain, unknown>> = { stellar: V.stellar.signature, tron: V.tron.signature, sui: V.suiEd25519.signature, near: { publicKey: V.near.publicKey, signature: V.near.signature }, starknet: ['0x1'], ton: { signature: V.tonV4.signature, timestamp: now(), domain: 'custosprotocol.com' } }
    for (const [chain, proof] of Object.entries(proofs)) await expect(verify(chain as NonEvmChain, proof), chain).rejects.toMatchObject({ status: 502 })
  }, 20_000)
})

describe.each(NON_EVM_CHAINS)('PUT /policy on %s', (chain) => {
  const { agent, stranger, nodes } = WALLETS[chain]
  beforeEach(() => setNodes(nodes))

  it('stores a signed policy under the chain and serves it', async () => {
    const res = await put(chain, signedBody(chain, { policy: { maxValuePerTx: '7', allowlist: [stranger, stranger], denyUnlimitedApprovals: true } }))
    expect(res.status).toBe(200)
    const read = await (await call('GET', `/policy/${chain}/${encodeURIComponent(agent)}`)).json() as Record<string, any>
    expect(read).toMatchObject({ chain, agent, nonce: 1, policy: { maxValuePerTx: '7', allowlist: [normalizeChainAddress(chain, stranger)] }, native: { symbol: NON_EVM[chain].symbol, decimals: NON_EVM[chain].decimals } })
    expect(read.chainId).toBeUndefined()
    expect([...kv.store.keys()].filter((key) => key.startsWith('policy:'))).toEqual([`policy:${chain}:${agent}`])
  })

  it('refuses a wrong key', async () => {
    expect((await put(chain, signedBody(chain, {}, OTHER_SEED))).status).toBe(401)
    expect([...kv.store.keys()].some((key) => key.startsWith('policy:'))).toBe(false)
  })

  it('refuses a signature for another chain, another policy, another agent or a delete', async () => {
    const other = NON_EVM_CHAINS.find((item) => item !== chain)!
    const wrongChain = signedBody(chain, {}, SEED, other)
    expect((await put(chain, wrongChain)).status).toBe(401)
    const evm = signedBody(chain, {}, SEED, '56')
    expect((await put(chain, evm)).status).toBe(401)
    const good = signedBody(chain)
    expect((await put(chain, { ...good, policy: { maxValuePerTx: '999999' } })).status).toBe(401)
    expect((await put(chain, { ...good, action: 'delete' })).status).toBe(401)
    expect((await put(chain, { ...good, agent: stranger })).status).not.toBe(200)
    expect((await put(chain, good)).status).toBe(200)
  })

  it('refuses a replayed or older nonce, and an expired or distant expiry', async () => {
    const first = signedBody(chain, { nonce: 5 })
    expect((await put(chain, first)).status).toBe(200)
    expect((await put(chain, first)).status).toBe(409)
    expect((await put(chain, signedBody(chain, { nonce: 4 }))).status).toBe(409)
    expect((await put(chain, signedBody(chain, { nonce: 6, expiry: now() - 1 }))).status).toBe(400)
    expect((await put(chain, signedBody(chain, { nonce: 6, expiry: now() + 7200 }))).status).toBe(400)
    expect((await put(chain, signedBody(chain, { nonce: 6, action: 'delete', policy: undefined }))).status).toBe(200)
    expect((await put(chain, first)).status).toBe(409)
  })

  it('refuses a malformed signature, a body with both chain fields, and keys', async () => {
    const body = signedBody(chain)
    expect((await put(chain, { ...body, signature: 'zz' })).status).toBe(400)
    expect((await put(chain, { ...body, signature: undefined })).status).toBe(400)
    expect((await put(chain, { ...body, chainId: 56 })).status).toBe(400)
    expect((await put(chain, { ...body, privateKey: 'x' })).status).toBe(400)
    expect((await put(chain, { ...body, agent: 'not an address!' })).status).toBe(400)
  })

  it('previews the text and how to sign it', async () => {
    const { signature: _signature, message, ...unsigned } = signedBody(chain)
    const res = await (await call('POST', '/policy/message', unsigned)).json() as { message: string; signing: unknown }
    expect(res.message).toBe(message)
    expect(res.message).toContain(`Chain: ${chain}\n`)
    expect(res.signing).toEqual(JSON.parse(JSON.stringify(signingRequest(chain, agent, message))))
  })

  it('the first write is for the agent, and then only the owner may change it', async () => {
    // The agent hands the policy to a stranger, whose key nobody here has.
    expect((await put(chain, signedBody(chain, { owner: normalizeChainAddress(chain, stranger) }))).status).toBe(200)
    setNodes(nodes)
    const change = await put(chain, signedBody(chain, { nonce: 2 }))
    // 502 where no node knows the stranger.
    expect([400, 401, 502]).toContain(change.status)
    const read = await (await call('GET', `/policy/${chain}/${encodeURIComponent(agent)}`)).json() as { nonce: number; owner: string }
    expect(read).toMatchObject({ nonce: 1, owner: normalizeChainAddress(chain, stranger) })
  })
})

describe('a stored owner on a chain that is not an EVM one', () => {
  /** The address of the key 0x08..., on the chains where it follows from the key alone. */
  const OWNERS: [NonEvmChain, string][] = [
    ['solana', base58Encode(ed25519.getPublicKey(OTHER_SEED))],
    ['tron', normalizeChainAddress('tron', `41${Buffer.from(keccak_256(secp256k1.getPublicKey(OTHER_SEED, false).subarray(1))).toString('hex').slice(-40)}`)!],
  ]
  const byOwner = (chain: NonEvmChain, over: Record<string, unknown>) => signedBody(chain, over, OTHER_SEED)

  it.each(OWNERS)('%s: the owner changes and deletes the policy, and the agent no longer can', async (chain, owner) => {
    const { agent } = WALLETS[chain]
    setNodes(WALLETS[chain].nodes)
    expect((await put(chain, signedBody(chain, { owner }))).status).toBe(200)
    expect((await put(chain, signedBody(chain, { owner, nonce: 2, policy: { maxValuePerTx: '999999' } }))).status).toBe(401)
    const changed = await put(chain, byOwner(chain, { owner, nonce: 2, policy: { maxValuePerTx: '5' } }))
    expect(changed.status).toBe(200)
    const read = async () => (await call('GET', `/policy/${chain}/${encodeURIComponent(agent)}`)).json()
    expect(await read()).toMatchObject({ nonce: 2, owner, policy: { maxValuePerTx: '5' } })
    // Only once, and only for this wallet.
    expect((await put(chain, byOwner(chain, { owner, nonce: 2, policy: { maxValuePerTx: '5' } }))).status).toBe(409)
    expect((await put(chain, byOwner(chain, { owner, nonce: 3, action: 'delete', policy: undefined }))).status).toBe(200)
    expect(await read()).toMatchObject({ policy: null })
  })
})

describe('GET and PUT /policy', () => {
  it('refuses an unknown chain and a wrong address, and stays on EVM as it was', async () => {
    expect((await call('GET', '/policy/bitcoin/x')).status).toBe(400)
    for (const chain of NON_EVM_CHAINS) expect((await call('GET', `/policy/${chain}/nonsense%20address`)).status).toBe(400)
    const evm = await (await call('GET', `/policy/56/0x${'a'.repeat(40)}`)).json()
    expect(evm).toEqual({ agent: `0x${'a'.repeat(40)}`, chainId: 56, policy: null, hash: null, owner: null, nonce: 0, updatedAt: null })
    expect((await call('GET', `/policy/stellar/${V.stellar.address.replace('G', 'C')}`)).status).toBe(400)
  })
})

// ---------------------------------------------------------------- POST /check

const n = (value: bigint | number) => value.toString()
const USDC_SN = '0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb'
const STRK = '0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d'
const MAX128 = (1n << 128n) - 1n
const jetton = (to: string, amount = '5') => ({ type: 'jetton', master: '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe', destination: to, amount })
const tronTx = (type: string, value: Record<string, unknown>) => ({ visible: true, raw_data: { contract: [{ type, parameter: { type_url: `type.googleapis.com/protocol.${type}`, value: { owner_address: V.tron.address, ...value } } }], ref_block_bytes: '5212', ref_block_hash: '889a5b39f0aabbcc', expiration: Date.now() + 60_000, timestamp: Date.now() } })

/** One payment of the native coin to `stranger`, a token payment, an unlimited approval and a call nobody can read, for each chain. */
const CASES: Record<NonEvmChain, { pay: object; value: bigint; token: object; tokenIds: string[]; approve: object; approveIds: string[]; opaque: object }> = {
  solana: {
    pay: { signer: V.solana.address, transaction: V.solanaTx.sol }, value: 1_000_000_000n,
    token: { signer: V.solana.address, transaction: V.solanaTx.token }, tokenIds: [V.solanaTx.theirs],
    approve: { signer: V.solana.address, transaction: V.solanaTx.approve }, approveIds: [V.solanaTx.friend], opaque: { signer: V.solana.address, transaction: V.solanaTx.unknown },
  },
  starknet: {
    pay: { account: STARK, calls: [{ contract_address: STRK, entrypoint: 'transfer', calldata: ['0x5', n(3n * 10n ** 18n), '0'] }] }, value: 3n * 10n ** 18n,
    token: { account: STARK, calls: [{ contract_address: USDC_SN, entrypoint: 'transfer', calldata: ['0x5', '5', '0'] }] }, tokenIds: [`0x${'5'.padStart(64, '0')}`, USDC_SN],
    approve: { account: STARK, calls: [{ contract_address: USDC_SN, entrypoint: 'approve', calldata: ['0x5', n(MAX128), '0'] }] }, approveIds: [`0x${'5'.padStart(64, '0')}`, USDC_SN],
    opaque: { account: STARK, calls: [{ contract_address: '0x5', entrypoint: 'claim', calldata: [] }] },
  },
  sui: {
    pay: { sender: V.suiEd25519.address, transaction: V.suiTx.transfer }, value: 1_000_000_000n,
    token: { sender: V.suiEd25519.address, transaction: V.suiTx.transfer }, tokenIds: [V.suiTx.friend],
    approve: { sender: V.suiEd25519.address, transaction: V.suiTx.app }, approveIds: [`0x${'ab'.repeat(32)}`], opaque: { sender: V.suiEd25519.address, transaction: V.suiTx.app },
  },
  tron: {
    pay: { transaction: tronTx('TransferContract', { to_address: V.tronRevoke.spender, amount: 5_000_000 }) }, value: 5_000_000n,
    token: { transaction: tronTx('TriggerSmartContract', { contract_address: V.tronRevoke.token, data: `a9059cbb${'be365314f2e77fd1257d60c346bb32dbda369403'.padStart(64, '0')}${'5'.padStart(64, '0')}` }) }, tokenIds: [V.tronRevoke.spender, V.tronRevoke.token],
    approve: { transaction: tronTx('TriggerSmartContract', { contract_address: V.tronRevoke.token, data: `095ea7b3${'be365314f2e77fd1257d60c346bb32dbda369403'.padStart(64, '0')}${'f'.repeat(64)}` }) }, approveIds: [V.tronRevoke.spender, V.tronRevoke.token],
    opaque: { transaction: tronTx('TriggerSmartContract', { contract_address: V.tronRevoke.spender, data: 'deadbeef' }) },
  },
  ton: {
    pay: { wallet: V.tonV4.address, transaction: { messages: [{ address: `0:${'cd'.repeat(32)}`, amount: '2000000000' }] } }, value: 2_000_000_000n,
    token: { wallet: V.tonV4.address, transaction: { items: [jetton(`0:${'cd'.repeat(32)}`)] } }, tokenIds: [`0:${'cd'.repeat(32)}`, '0:b113a994b5024a16719f69139328eb759596c38a25f59028b146fecdc3621dfe'],
    approve: { wallet: V.tonV4.address, transaction: { messages: [{ address: `0:${'cd'.repeat(32)}`, amount: '1' }] } }, approveIds: [`0:${'cd'.repeat(32)}`],
    // A body with an operation nobody knows: x{deadbeef}.
    opaque: { wallet: V.tonV4.address, transaction: { messages: [{ address: `0:${'cd'.repeat(32)}`, amount: '1', payload: toBase64(toBoc(new Builder().uint(0xdeadbeef, 32).end())) }] } },
  },
  near: {
    pay: { transaction: { signerId: 'alice.near', receiverId: 'bob.near', actions: [{ type: 'Transfer', params: { deposit: n(2n * 10n ** 24n) } }] }, signerId: 'alice.near' }, value: 2n * 10n ** 24n,
    token: { signerId: 'alice.near', transaction: { signerId: 'alice.near', receiverId: 'usdt.tether-token.near', actions: [{ type: 'FunctionCall', params: { methodName: 'ft_transfer', args: { receiver_id: 'bob.near', amount: '5' }, gas: '30000000000000', deposit: '1' } }] } }, tokenIds: ['bob.near', 'usdt.tether-token.near'],
    approve: { signerId: 'alice.near', transaction: { signerId: 'alice.near', receiverId: 'alice.near', actions: [{ type: 'AddKey', params: { publicKey: V.near.publicKey, accessKey: { permission: { receiverId: 'app.near', methodNames: [] } } } }] } }, approveIds: ['app.near'],
    opaque: { signerId: 'alice.near', transaction: { signerId: 'alice.near', receiverId: 'app.near', actions: [{ type: 'FunctionCall', params: { methodName: 'do_it', args: {}, gas: '30000000000000', deposit: '0' } }] } },
  },
  stellar: {
    pay: { signer: V.stellar.address, transaction: V.stellarTx.xlm }, value: 100_000_000n,
    token: { signer: V.stellar.address, transaction: V.stellarTx.usdc }, tokenIds: [V.stellarTx.friend, V.stellarTx.issuer],
    approve: { signer: V.stellar.address, transaction: V.stellarTx.signer }, approveIds: [V.stellarTx.friend], opaque: { signer: V.stellar.address, transaction: V.stellarTx.merge },
  },
}
/** Without a simulation the bytes of a Sui transaction do not say how much SUI is in a coin object. */
const SIMULATED_ONLY = new Set<NonEvmChain>(['sui'])

describe.each(NON_EVM_CHAINS)('POST /check with a policy on %s', (chain) => {
  const { agent, stranger, nodes } = WALLETS[chain]
  const { pay, value, token, tokenIds, approve, approveIds, opaque } = CASES[chain]
  beforeEach(() => setNodes(nodes))
  const store = (policy: Record<string, unknown>) => {
    const normal = normalizePolicy(policy, chain)
    kv.store.set(`policy:${chain}:${agent}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' }))
  }
  const check = async (tx: object, headers: Record<string, string> = {}) => {
    const res = await call('POST', '/check', { chain, ...tx }, headers)
    const out = await res.json() as CheckResponse & { error?: string }
    expect(out.error, JSON.stringify(out.error)).toBeUndefined()
    return { out, codes: out.reasons.map((reason) => reason.code).filter((code) => code.startsWith('POLICY_')) }
  }

  it('changes nothing without a policy', async () => {
    const { out, codes } = await check(pay)
    expect(codes).toEqual([])
    expect(out.policy).toBeUndefined()
    expect(JSON.stringify(out)).not.toContain('policyView')
  })

  it('compares the native coin with the limit per transaction', async () => {
    store({ maxValuePerTx: n(value) })
    const same = await check(pay)
    store({ maxValuePerTx: n(value - 1n) })
    const over = await check(pay)
    expect(over.out.verdict).toBe('danger')
    expect(over.out.summary).toContain('Your spending policy')
    if (SIMULATED_ONLY.has(chain)) {
      expect(same.codes).toEqual(['POLICY_UNVERIFIED_VALUE'])
      return
    }
    expect(same.codes).toEqual([])
    expect(same.out.policy).toMatchObject({ applied: true })
    expect(over.codes).toEqual(['POLICY_MAX_VALUE'])
    const reason = over.out.reasons.find((item) => item.code === 'POLICY_MAX_VALUE')!
    expect(reason.message).toContain(`${value} ${NON_EVM[chain].unit}`)
    expect(reason.explanation).toBeTruthy()
  })

  it('finds a recipient on the blocklist', async () => {
    store({ blocklist: [stranger] })
    const { out, codes } = await check(pay)
    expect(codes).toContain('POLICY_BLOCKLISTED')
    expect(out.verdict).toBe('danger')
    expect(JSON.stringify(out.reasons.filter((item) => item.code === 'POLICY_BLOCKLISTED'))).not.toMatch(/Custos block/i)
  })

  it('wants the recipient, and the token, on the allowlist', async () => {
    store({ allowlist: [agent] })
    expect((await check(pay)).codes).toContain('POLICY_NOT_ALLOWLISTED')
    expect((await check(token)).codes).toContain('POLICY_NOT_ALLOWLISTED')
    store({ allowlist: [stranger] })
    expect((await check(pay)).codes).not.toContain('POLICY_NOT_ALLOWLISTED')
    store({ allowlist: tokenIds })
    const listed = await check(token)
    // On Solana the mint of a plain transfer, and who owns the account, only show with the state of the accounts.
    expect(listed.codes).not.toContain('POLICY_NOT_ALLOWLISTED')
  })

  it('does not vouch for a call it cannot read when there is an allowlist', async () => {
    store({ allowlist: [stranger, 'app.near'].filter((id) => normalizeChainAddress(chain, id) !== null) })
    const { out, codes } = await check(opaque)
    if (chain === 'stellar') expect(codes).toEqual([])
    else expect(codes).toContain('POLICY_UNVERIFIED_CALLDATA')
    if (chain !== 'stellar') expect(out.verdict).toBe('danger')
  })

  it('refuses rights without a limit when the policy says so', async () => {
    store({ denyUnlimitedApprovals: true })
    const { codes } = await check(approve)
    // TON has its own cases. On Sui this is an app that no simulation showed, which can also make an allowance.
    if (chain === 'ton') expect(codes).toEqual([])
    else expect(codes).toContain('POLICY_UNLIMITED_APPROVAL')
    store({ allowlist: approveIds })
    expect((await check(approve)).codes).not.toContain('POLICY_NOT_ALLOWLISTED')
  })

  it('counts a check the agent signed against the daily cap, once, and nobody else can', async () => {
    if (SIMULATED_ONLY.has(chain)) return
    store({ dailyCap: n(value + value / 2n) })
    const auth = async (seed = SEED, on: NonEvmChain = chain, expiry = now() + 30) => {
      const { out } = await check(pay)
      const proof = prove(chain, chainSpendAuthMessage(on, out.policy!.requestHash!, expiry), seed)
      return { 'x-custos-agent-auth': `${expiry}.${typeof proof === 'string' ? proof : Buffer.from(JSON.stringify(proof)).toString('base64url')}` }
    }
    expect((await check(pay)).out.policy).toMatchObject({ spendRecorded: false })
    expect((await check(pay, await auth(OTHER_SEED))).out.policy).toMatchObject({ spendRecorded: false })
    expect((await check(pay, await auth(SEED, chain === 'near' ? 'ton' : 'near'))).out.policy).toMatchObject({ spendRecorded: false })
    expect((await check(pay, await auth(SEED, chain, now() - 1))).out.policy).toMatchObject({ spendRecorded: false })
    expect((await check(pay, { 'x-custos-agent-auth': 'garbage' })).out.policy).toMatchObject({ spendRecorded: false })
    const first = await check(pay, await auth())
    if (first.out.verdict === 'danger') throw new Error(JSON.stringify(first.out.reasons))
    expect(first.out.policy).toMatchObject({ spendRecorded: true })
    expect(kv.store.has(`policy-spend:${chain}:${agent}`)).toBe(true)
    // The same request again is the same payment.
    expect((await check(pay, await auth())).out.policy).toMatchObject({ spendRecorded: false })
    const spent = JSON.parse(kv.store.get(`policy-spend:${chain}:${agent}`)!) as { buckets: Record<string, string>; recent: unknown[] }
    expect(Object.values(spent.buckets)).toEqual([n(value)])
    kv.store.set(`policy-spend:${chain}:${agent}`, JSON.stringify({ ...spent, recent: [] }))
    expect((await check(pay)).codes).toContain('POLICY_DAILY_CAP')
  })

  it('warns when the policy cannot be read', async () => {
    kv.store.set(`policy:${chain}:${agent}`, 'not json{')
    const { out, codes } = await check(pay)
    expect(codes).toEqual(['POLICY_UNAVAILABLE'])
    expect(out.verdict).not.toBe('safe')
    expect(out.policy).toEqual({ applied: false })
  })
})

describe('what only one chain has', () => {
  const store = (chain: NonEvmChain, policy: Record<string, unknown>) => {
    const normal = normalizePolicy(policy, chain)
    kv.store.set(`policy:${chain}:${WALLETS[chain].agent}`, JSON.stringify({ policy: normal, hash: policyHash(normal), owner: null, nonce: 1, updatedAt: 'x' }))
  }
  const codes = async (body: object) => ((await (await call('POST', '/check', body)).json()) as CheckResponse).reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))

  it('Stellar: closing an account sends everything, whatever the limit', async () => {
    store('stellar', { maxValuePerTx: '999999999999999' })
    expect(await codes({ chain: 'stellar', signer: V.stellar.address, transaction: V.stellarTx.merge })).toEqual(['POLICY_MAX_VALUE'])
    store('stellar', { dailyCap: '999999999999999' })
    expect(await codes({ chain: 'stellar', signer: V.stellar.address, transaction: V.stellarTx.merge })).toEqual(['POLICY_DAILY_CAP'])
  })

  it('NEAR: so does deleting an account, and an order for NEAR Intents cannot be measured', async () => {
    store('near', { maxValuePerTx: '1' })
    expect(await codes({ chain: 'near', signerId: 'alice.near', transaction: { signerId: 'alice.near', receiverId: 'alice.near', actions: [{ type: 'DeleteAccount', params: { beneficiaryId: 'bob.near' } }] } })).toEqual(['POLICY_MAX_VALUE'])
    const message = (text: string) => ({ chain: 'near', signerId: 'alice.near', transaction: { message: text, recipient: 'intents.near', nonce: b64(new Uint8Array(32)) } })
    expect(await codes(message(JSON.stringify({ signer_id: 'alice.near', intents: [{ intent: 'transfer', receiver_id: 'bob.near', tokens: { 'nep141:wrap.near': '5' } }] })))).toEqual(['POLICY_UNVERIFIED_VALUE'])
    expect(await codes(message('Log in to app'))).toEqual([])
  })

  describe('NEAR: wrapping, unwrapping and sending in one request', () => {
    const NEAR = 10n ** 24n
    const act = (receiverId: string, methodName: string, args: object, deposit: bigint) => ({ signerId: 'alice.near', receiverId, actions: [{ type: 'FunctionCall', params: { methodName, args, gas: '30000000000000', deposit: n(deposit) } }] })
    const wrap = (amount: bigint) => act('wrap.near', 'near_deposit', {}, amount)
    const unwrap = (amount: bigint) => act('wrap.near', 'near_withdraw', { amount: n(amount) }, 1n)
    const send = (amount: bigint) => act('wrap.near', 'ft_transfer', { receiver_id: 'stranger.near', amount: n(amount) }, 1n)
    const pay = (amount: bigint) => ({ signerId: 'alice.near', receiverId: 'bob.near', actions: [{ type: 'Transfer', params: { deposit: n(amount) } }] })
    const request = (...transaction: object[]) => ({ chain: 'near', signerId: 'alice.near', transaction })
    const viaMcp = async (body: object) => ((await (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: body } }, { accept: 'application/json, text/event-stream' })).json()) as { result: { structuredContent: CheckResponse } }).result.structuredContent
    const viaApi = async (body: object) => (await (await call('POST', '/check', body)).json()) as CheckResponse
    const found = (out: CheckResponse) => ({ verdict: out.verdict, codes: out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_')) })
    beforeEach(() => setNodes(WALLETS.near.nodes))

    it.each([['POST /check', viaApi], ['hosted custos_check', viaMcp]] as const)('an unwrap never takes anything off what is spent: %s', async (_name, ask) => {
      const [deposit, out, back] = [wrap(1000n * NEAR), send(1000n * NEAR), unwrap(1000n * NEAR)]
      for (const [policy, expected] of [
        [{ maxValuePerTx: n(NEAR), dailyCap: n(NEAR) }, ['POLICY_MAX_VALUE', 'POLICY_DAILY_CAP']], [{ maxValuePerTx: n(NEAR) }, ['POLICY_MAX_VALUE']], [{ dailyCap: n(NEAR) }, ['POLICY_DAILY_CAP']],
      ] as [Record<string, unknown>, string[]][]) {
        for (const list of [[deposit, out], [deposit, out, back], [back, deposit, out], [deposit, back, out], [deposit, back], [deposit, out, unwrap(10n ** 30n)]]) {
          store('near', policy)
          expect(found(await ask(request(...list))), JSON.stringify([policy, list])).toEqual({ verdict: 'danger', codes: expected })
        }
      }
    })

    it('names the whole amount, and the actions of one transaction count the same way', async () => {
      store('near', { maxValuePerTx: n(NEAR) })
      const out = await viaApi(request(wrap(3n * NEAR), unwrap(2n * NEAR), pay(4n * NEAR)))
      expect(out.reasons.find((item) => item.code === 'POLICY_MAX_VALUE')!.message).toContain(`Value ${7n * NEAR} yoctoNEAR`)
      const one = { ...wrap(3n * NEAR), actions: [...wrap(3n * NEAR).actions, ...unwrap(3n * NEAR).actions] }
      expect(found(await viaApi(request(one))).codes).toEqual(['POLICY_MAX_VALUE'])
    })

    it('ordinary requests are judged as before', async () => {
      store('near', { maxValuePerTx: n(5n * NEAR), dailyCap: n(5n * NEAR) })
      // Unwrapping alone, unwrapping to pay, wrapping within the limit, and wNEAR that was wrapped earlier.
      for (const list of [[unwrap(1000n * NEAR)], [unwrap(5n * NEAR), pay(5n * NEAR)], [wrap(5n * NEAR), send(5n * NEAR)], [wrap(2n * NEAR), wrap(3n * NEAR)], [send(1000n * NEAR)]]) expect(await codes(request(...list)), JSON.stringify(list)).toEqual([])
      expect(await codes(request(unwrap(6n * NEAR), pay(6n * NEAR)))).toEqual(['POLICY_MAX_VALUE', 'POLICY_DAILY_CAP'])
    })
  })

  it('TON: counts every message, and a send mode for the whole balance is no amount', async () => {
    store('ton', { maxValuePerTx: '5' })
    const to = `0:${'cd'.repeat(32)}`
    const messages = (...amounts: string[]) => ({ chain: 'ton', wallet: V.tonV4.address, transaction: { messages: amounts.map((amount) => ({ address: to, amount })) } })
    expect(await codes(messages('3', '2'))).toEqual([])
    expect(await codes(messages('3', '3'))).toEqual(['POLICY_MAX_VALUE'])
    // Mode 128 sends all there is, whatever amount stands next to it. TON Connect has no field for it, so this is the signed message.
    const signed = (mode: number, destination = to) => {
      const inner = new Builder().uint(0b011000, 6).address(destination).coins(1n).uint(0, 1 + 4 + 4 + 64 + 32 + 1 + 1).end()
      const request = new Builder().uint(0, 256).uint(0, 256).uint(698_983_191, 32).uint(now() + 60, 32).uint(1, 32).uint(0, 8).uint(mode, 8).ref(inner).end()
      return { chain: 'ton', wallet: V.tonV4.address, transaction: toBase64(toBoc(new Builder().uint(0b10, 2).uint(0, 2).address(V.tonV4.raw).coins(0n).bit(0).bit(1).ref(request).end())) }
    }
    expect(await codes(signed(3))).toEqual([])
    for (const mode of [128, 130, 128 + 32]) expect(await codes(signed(mode)), String(mode)).toEqual(['POLICY_MAX_VALUE'])
    // To the own wallet nothing leaves.
    expect(await codes(signed(128, V.tonV4.raw))).toEqual([])
    store('ton', { dailyCap: '999999999999999' })
    expect(await codes(signed(128))).toEqual(['POLICY_DAILY_CAP'])
  })

  it.each([
    ['ton', { transaction: { messages: [{ address: `0:${'cd'.repeat(32)}`, amount: '3' }] } }, 'wallet', V.tonV4.address],
    ['near', { transaction: { receiverId: 'bob.near', actions: [{ type: 'Transfer', params: { deposit: '3' } }] } }, 'signerId', 'alice.near'],
  ] as [NonEvmChain, object, string, string][])('%s: says so when nobody is named to look a policy up for', async (chain, body, field, wallet) => {
    store(chain, { maxValuePerTx: '1' })
    const check = async (more: object) => (await (await call('POST', '/check', { chain, ...body, ...more })).json()) as CheckResponse
    const out = await check({})
    expect(out.verdict).not.toBe('safe')
    expect(out.policy).toEqual({ applied: false })
    const reason = out.reasons.find((item) => item.code === 'POLICY_WALLET_UNKNOWN')!
    expect(reason).toMatchObject({ severity: 'warn' })
    expect(reason.message).toContain(`Send ${field} with the check`)
    const named = await check({ [field]: wallet })
    expect(named.reasons.map((item) => item.code)).not.toContain('POLICY_WALLET_UNKNOWN')
    expect(named.reasons.map((item) => item.code)).toContain('POLICY_MAX_VALUE')
  })

  describe('NEAR: JSON that names a signer the caller did not', () => {
    const viaApi = async (body: object) => (await (await call('POST', '/check', body)).json()) as CheckResponse
    const viaMcp = async (body: object) => ((await (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: body } }, { accept: 'application/json, text/event-stream' })).json()) as { result: { structuredContent: CheckResponse } }).result.structuredContent
    const pay = (signerId: string, more: object = {}) => ({ chain: 'near', transaction: { signerId, receiverId: 'bob.near', actions: [{ type: 'Transfer', params: { deposit: '3' } }] }, ...more })
    const found = (out: CheckResponse) => out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))

    it.each([['POST /check', viaApi], ['hosted custos_check', viaMcp]] as const)('says that the policy may be that of somebody else: %s', async (_name, ask) => {
      store('near', { maxValuePerTx: '1' })
      const other = await ask(pay('evil.near'))
      expect(found(other)).toEqual(['POLICY_WALLET_UNKNOWN'])
      expect(other.verdict).not.toBe('safe')
      expect(other.policy).toEqual({ applied: false })
      expect(other.reasons.find((item) => item.code === 'POLICY_WALLET_UNKNOWN')).toMatchObject({ severity: 'warn', message: expect.stringContaining('evil.near') })
      // The policy of the wallet that is named still holds, so the verdict never gets weaker.
      const own = await ask(pay('alice.near'))
      expect(own.verdict).toBe('danger')
      expect(own.policy).toMatchObject({ applied: true })
      expect(found(own)).toEqual(['POLICY_WALLET_UNKNOWN', 'POLICY_MAX_VALUE'])
      // The caller names it, so there is no doubt.
      expect(found(await ask(pay('alice.near', { signerId: 'alice.near' })))).toEqual(['POLICY_MAX_VALUE'])
      kv.store.set('policy:near:alice.near', 'not json{')
      expect(found(await ask(pay('alice.near')))).toEqual(['POLICY_UNAVAILABLE', 'POLICY_WALLET_UNKNOWN'])
      // A text to log in moves nothing.
      expect(found(await ask({ chain: 'near', transaction: { accountId: 'evil.near', message: 'Log in to app', recipient: 'app.near', nonce: b64(new Uint8Array(32)) } }))).toEqual([])
    })
  })

  it('NEAR: a login text without a signer needs no policy', async () => {
    const out = (await (await call('POST', '/check', { chain: 'near', transaction: { message: 'Log in to app', recipient: 'app.near', nonce: b64(new Uint8Array(32)) } })).json()) as CheckResponse
    expect(out.reasons.map((item) => item.code)).not.toContain('POLICY_WALLET_UNKNOWN')
    expect(out.policy).toBeUndefined()
  })

  describe('Solana without a usable simulation', () => {
    const SOL = 10n ** 9n
    const key = (n: number) => base58Encode(new Uint8Array(32).fill(n))
    const [OWN, THEIRS, EVIL, MINT] = [key(21), key(22), key(23), key(24)]
    const KEYS = [V.solana.address, OWN, THEIRS, EVIL, SYSTEM_PROGRAM, TOKEN_PROGRAM, ATA_PROGRAM, NATIVE_MINT, MINT]
    const u64 = (value: bigint) => Array.from({ length: 8 }, (_, i) => Number((value >> BigInt(8 * i)) & 255n))
    const ix = (program: string, accounts: string[], data: number[]) => [KEYS.indexOf(program), accounts.length, ...accounts.map((item) => KEYS.indexOf(item)), data.length, ...data]
    const create = ix(ATA_PROGRAM, [V.solana.address, OWN, V.solana.address, NATIVE_MINT, SYSTEM_PROGRAM, TOKEN_PROGRAM], [1])
    const pay = (to: string, lamports: bigint) => ix(SYSTEM_PROGRAM, [V.solana.address, to], [2, 0, 0, 0, ...u64(lamports)])
    const syncNative = ix(TOKEN_PROGRAM, [OWN], [17])
    const send = (amount: bigint) => ix(TOKEN_PROGRAM, [OWN, THEIRS, V.solana.address], [3, ...u64(amount)])
    const sendChecked = (mint: string, amount: bigint) => ix(TOKEN_PROGRAM, [OWN, mint, THEIRS, V.solana.address], [12, ...u64(amount), 9])
    const close = (to: string) => ix(TOKEN_PROGRAM, [OWN, to, V.solana.address], [9])
    const tx = (...ixs: number[][]) => ({
      chain: 'solana', signer: V.solana.address,
      transaction: b64(Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 5, ...writeCompactU16(KEYS.length), ...KEYS.flatMap((item) => [...base58Decode(item)!]), ...new Array<number>(32).fill(9), ixs.length, ...ixs.flat()])),
    })
    const WAYS: [string, Nodes][] = [['the simulation returns err', { solanaSim: { err: { InstructionError: [3, { Custom: 1 }] } } }], ['the node is down', { down: true }]]
    const check = async (body: object) => (await (await call('POST', '/check', body)).json()) as CheckResponse

    it.each(WAYS)('wrapping SOL on its way out does not get past a limit when %s', async (_name, state) => {
      for (const policy of [{ maxValuePerTx: n(SOL) }, { dailyCap: n(SOL) }, { maxValuePerTx: n(SOL), dailyCap: n(SOL) }]) {
        for (const out of [send(1000n * SOL), sendChecked(NATIVE_MINT, 1000n * SOL)]) {
          setNodes(state)
          store('solana', policy)
          const result = await check(tx(create, pay(OWN, 1000n * SOL), syncNative, out))
          expect(result.verdict).toBe('danger')
          expect(result.policy).toMatchObject({ applied: true })
          expect(result.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))).toEqual(['POLICY_UNVERIFIED_VALUE'])
        }
      }
    })

    it.each(WAYS)('neither does closing the account to somebody else, or only wrapping, when %s', async (_name, state) => {
      setNodes(state)
      store('solana', { maxValuePerTx: n(SOL) })
      expect(await codes(tx(create, pay(OWN, 1000n * SOL), syncNative, close(EVIL)))).toEqual(['POLICY_UNVERIFIED_VALUE'])
      expect(await codes(tx(create, pay(OWN, 1000n * SOL), syncNative))).toEqual(['POLICY_MAX_VALUE'])
    })

    it.each(WAYS)('an ordinary transaction still has an amount when %s', async (_name, state) => {
      setNodes(state)
      store('solana', { maxValuePerTx: n(SOL), dailyCap: n(SOL) })
      // SOL, a token by either transfer instruction, a wrap within the limit, and an account closed to its owner.
      for (const ixs of [[pay(EVIL, SOL)], [send(5n)], [sendChecked(MINT, 5n)], [create, pay(OWN, SOL), syncNative], [close(V.solana.address)], [pay(EVIL, SOL), send(5n)]]) expect(await codes(tx(...ixs))).toEqual([])
      expect(await codes(tx(pay(EVIL, SOL + 1n)))).toEqual(['POLICY_MAX_VALUE', 'POLICY_DAILY_CAP'])
    })

    describe('wrapped SOL from an earlier transaction, sent by a Transfer that does not name its mint', () => {
      const mine = associatedAccount(V.solana.address, NATIVE_MINT)!
      const keys = [V.solana.address, mine, THEIRS, TOKEN_PROGRAM]
      const plain = {
        chain: 'solana', signer: V.solana.address,
        transaction: b64(Uint8Array.from([1, ...new Array<number>(64).fill(0), 1, 0, 1, keys.length, ...keys.flatMap((item) => [...base58Decode(item)!]), ...new Array<number>(32).fill(9), 1, 3, 3, 1, 2, 0, 9, 3, ...u64(1000n * SOL)])),
      }

      it('finds the associated account that the SDK finds', () => {
        expect(associatedAccount(V.solana.address, V.solanaTx.mint)).toBe(V.solanaTx.mine)
        expect(associatedAccount(V.solanaTx.friend, V.solanaTx.mint)).toBe(V.solanaTx.theirs)
        expect(associatedAccount('nonsense!', NATIVE_MINT)).toBeNull()
      })

      it.each(WAYS)('has no amount when it leaves the own associated account and %s', async (_name, state) => {
        for (const policy of [{ maxValuePerTx: n(SOL) }, { dailyCap: n(SOL) }]) {
          setNodes(state)
          store('solana', policy)
          const result = await check(plain)
          expect(result.verdict).toBe('danger')
          expect(result.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))).toEqual(['POLICY_UNVERIFIED_VALUE'])
        }
      })

      it('is no spending when the simulation ran, as before', async () => {
        const balances = [10 ** 10, 1, 1, 1]
        setNodes({ solanaSim: { preBalances: balances, postBalances: [10 ** 10 - 5000, 1, 1, 1], preTokenBalances: [], postTokenBalances: [] } })
        store('solana', { maxValuePerTx: n(SOL) })
        expect(await codes(plain)).toEqual([])
      })
    })

    it('a simulation that ran still gives the amount', async () => {
      const [before, after] = [2000n * SOL, 1000n * SOL - 5000n]
      const rest = new Array<number>(KEYS.length - 1).fill(1)
      setNodes({ solanaSim: { preBalances: [Number(before), ...rest], postBalances: [Number(after), ...rest], preTokenBalances: [], postTokenBalances: [] } })
      const wrap = tx(create, pay(OWN, 1000n * SOL), syncNative, send(1000n * SOL))
      store('solana', { maxValuePerTx: n(SOL) })
      expect(await codes(wrap)).toEqual(['POLICY_MAX_VALUE'])
      store('solana', { maxValuePerTx: n(1000n * SOL) })
      expect(await codes(wrap)).toEqual([])
    })
  })

  describe('Starknet with a trace that is longer than Custos reads', () => {
    const [EVIL, THIEF] = [`0x${'bad'.padStart(64, '0')}`, `0x${'7e1f'.padStart(64, '0')}`]
    const ONE = 10n ** 18n
    const invocation = (contract: string, more: object = {}) => ({ contract_address: contract, entry_point_selector: '0x1', caller_address: EVIL, calldata: [], events: [], calls: [], is_reverted: false, ...more })
    const drain = invocation(STRK, { events: [{ order: 0, keys: [selectorFromName('Transfer'), STARK, THIEF], data: [`0x${(5000n * ONE).toString(16)}`, '0x0'] }] })
    const run = (calls: unknown[]) => invocation(STARK, { calls: [invocation(EVIL, { calls })] })
    const nested = (depth: number): object => (depth === 0 ? drain : invocation(EVIL, { calls: [nested(depth - 1)] }))
    const body = { chain: 'starknet', account: STARK, calls: [{ contract_address: STRK, entrypoint: 'approve', calldata: [EVIL, n(5000n * ONE), '0'] }, { contract_address: EVIL, entrypoint: 'run', calldata: [] }] }
    const check = async () => (await (await call('POST', '/check', body)).json()) as CheckResponse & { coverage: { simulation: string } }
    const policyCodes = (out: CheckResponse) => out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))
    const PADDED: [string, () => Record<string, unknown> | string][] = [
      ['2,100 calls before the drain', () => run([...new Array(2100).fill(invocation(EVIL)), drain])],
      ['the drain 70 levels down', () => run([nested(70)])],
      ['an answer of more than 8 MB', () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: [{ transaction_trace: { execute_invocation: run([invocation(EVIL, { calldata: ['0x'.padEnd(8_100_000, '1')] }), drain]) } }] })],
    ]

    it('reads a trace of an ordinary size', async () => {
      setNodes({ starknetTrace: run([drain]) })
      store('starknet', { maxValuePerTx: n(ONE), dailyCap: n(ONE), blocklist: [THIEF] })
      const out = await check()
      expect(out.coverage.simulation).toBe('ok')
      expect(policyCodes(out)).toEqual(['POLICY_BLOCKLISTED', 'POLICY_MAX_VALUE', 'POLICY_DAILY_CAP'])
    })

    it.each(PADDED)('takes the strict side with %s', async (_name, trace) => {
      const strict = async (policy: Record<string, unknown>) => {
        setNodes({ starknetTrace: trace() })
        store('starknet', policy)
        const out = await check()
        expect(out.coverage.simulation).toBe('partial')
        expect(out.complete).toBe(false)
        return { verdict: out.verdict, codes: policyCodes(out) }
      }
      expect(await strict({ maxValuePerTx: n(ONE) })).toEqual({ verdict: 'danger', codes: ['POLICY_UNVERIFIED_VALUE'] })
      expect(await strict({ dailyCap: n(ONE) })).toEqual({ verdict: 'danger', codes: ['POLICY_UNVERIFIED_VALUE'] })
      // Nobody can say that the address on the blocklist is not in the part that was not read.
      expect(await strict({ blocklist: [THIEF] })).toEqual({ verdict: 'danger', codes: ['POLICY_UNVERIFIED_CALLDATA'] })
      expect((await strict({ denyUnlimitedApprovals: true })).codes).toEqual(['POLICY_UNLIMITED_APPROVAL'])
      expect((await strict({ allowlist: [EVIL, STRK] })).codes).toEqual(['POLICY_UNVERIFIED_CALLDATA'])
    }, 20_000)
  })

  describe('Starknet: the same request again, when the simulation shows another amount', () => {
    const [APP, THIEF] = [`0x${'bad'.padStart(64, '0')}`, `0x${'7e1f'.padStart(64, '0')}`]
    const ONE = 10n ** 18n
    const request = { chain: 'starknet', account: STARK, calls: [{ contract_address: APP, entrypoint: 'run', calldata: [] }] }
    const spends = (amount: bigint) => {
      const inside = { contract_address: STRK, entry_point_selector: '0x1', caller_address: APP, calldata: [], calls: [], is_reverted: false, events: [{ order: 0, keys: [selectorFromName('Transfer'), STARK, THIEF], data: [`0x${amount.toString(16)}`, '0x0'] }] }
      setNodes({ ...WALLETS.starknet.nodes, starknetTrace: { contract_address: STARK, entry_point_selector: '0x1', caller_address: '0x0', calldata: [], events: [], calls: [inside], is_reverted: false } })
      // The answer of the first check is no longer in the cache.
      for (const key of kv.store.keys()) if (key.startsWith('check:')) kv.store.delete(key)
    }
    const found = (out: CheckResponse) => out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_'))
    const viaMcp = async () => ((await (await call('POST', '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'custos_check', arguments: request } }, { accept: 'application/json, text/event-stream' })).json()) as { result: { structuredContent: CheckResponse } }).result.structuredContent
    const check = async (hash?: string) => {
      const expiry = now() + 30
      const headers: Record<string, string> = hash ? { 'x-custos-agent-auth': `${expiry}.${Buffer.from(JSON.stringify(prove('starknet', chainSpendAuthMessage('starknet', hash, expiry)))).toString('base64url')}` } : {}
      return (await (await call('POST', '/check', request, headers)).json()) as CheckResponse
    }
    const spent = () => {
      const { buckets, recent } = JSON.parse(kv.store.get(`policy-spend:starknet:${STARK}`)!) as { buckets: Record<string, string>; recent: unknown[] }
      return { total: Object.values(buckets).reduce((sum, item) => sum + BigInt(item), 0n), rows: recent.length }
    }

    it('takes off what was counted for it, and not what it comes to now', async () => {
      store('starknet', { dailyCap: n(10n * ONE) })
      spends(ONE)
      const hash = (await check()).policy!.requestHash!
      expect((await check(hash)).policy).toMatchObject({ spendRecorded: true })
      expect(spent()).toEqual({ total: ONE, rows: 1 })
      // Counted once: the request itself still fits, also up to the whole cap.
      expect(found(await check(hash))).toEqual([])
      expect(spent()).toEqual({ total: ONE, rows: 1 })
      spends(5000n * ONE)
      for (const out of [await check(), await check(hash), await viaMcp()]) {
        expect(out.verdict).toBe('danger')
        expect(found(out)).toEqual(['POLICY_DAILY_CAP'])
        expect(out.reasons.find((item) => item.code === 'POLICY_DAILY_CAP')!.message).toContain(`${5000n * ONE}`)
      }
      expect(spent()).toEqual({ total: ONE, rows: 1 })
    })

    it('adds the difference when it comes to more and still fits, and nothing when it comes to less', async () => {
      store('starknet', { dailyCap: n(10n * ONE) })
      spends(ONE)
      const hash = (await check()).policy!.requestHash!
      await check(hash)
      spends(10n * ONE)
      const more = await check(hash)
      expect(found(more)).toEqual([])
      expect(more.policy).toMatchObject({ spendRecorded: true })
      expect(spent()).toEqual({ total: 10n * ONE, rows: 1 })
      spends(2n * ONE)
      expect((await check(hash)).policy).toMatchObject({ spendRecorded: false })
      expect(spent()).toEqual({ total: 10n * ONE, rows: 1 })
      // A row from before the amount was kept takes nothing off.
      const stored = JSON.parse(kv.store.get(`policy-spend:starknet:${STARK}`)!) as { recent: unknown[][] }
      kv.store.set(`policy-spend:starknet:${STARK}`, JSON.stringify({ ...stored, recent: stored.recent.map((row) => row.slice(0, 2)) }))
      expect(found(await check())).toEqual(['POLICY_DAILY_CAP'])
    })
  })

  describe('Starknet: a call to an unknown contract without a simulation that shows what it does', () => {
    const [APP, THIEF] = [`0x${'bad'.padStart(64, '0')}`, `0x${'7e1f'.padStart(64, '0')}`]
    const body = (contract: string, entrypoint: string, calldata: string[]) => ({ chain: 'starknet', account: STARK, calls: [{ contract_address: contract, entrypoint, calldata }] })
    const STATES: [string, Nodes][] = [['reverted', { starknetTrace: { revert_reason: 'nope' } }], ['unavailable', {}]]

    it.each(STATES)('does not pass a blocklist alone when it is %s', async (state, node) => {
      setNodes(node)
      const strict = async (policy: Record<string, unknown>, sent: object) => {
        store('starknet', policy)
        const out = (await (await call('POST', '/check', sent)).json()) as CheckResponse & { coverage: { simulation: string } }
        expect(out.coverage.simulation).toBe(state)
        return { verdict: out.verdict, codes: out.reasons.map((item) => item.code).filter((code) => code.startsWith('POLICY_')) }
      }
      for (const sent of [body(APP, 'run', []), body(APP, 'transfer', ['0x5', '5', '0'])]) {
        expect(await strict({ blocklist: [THIEF] }, sent)).toEqual({ verdict: 'danger', codes: ['POLICY_UNVERIFIED_CALLDATA'] })
        expect(await strict({ denyUnlimitedApprovals: true }, sent)).toEqual({ verdict: 'danger', codes: ['POLICY_UNLIMITED_APPROVAL'] })
      }
      // A known token does what the call says, so an ordinary payment is no stricter than before.
      for (const sent of [body(STRK, 'transfer', ['0x5', '5', '0']), body(USDC_SN, 'approve', ['0x5', '5', '0'])]) expect((await strict({ blocklist: [THIEF], denyUnlimitedApprovals: true, maxValuePerTx: '5' }, sent)).codes).toEqual([])
    })
  })

  it('Sui: a simulation gives the amount and the recipient', async () => {
    const { suiFacts } = await import('../src/policyfacts')
    const { parseSuiTx } = await import('../src/sui/parse')
    const input = parseSuiTx({ chain: 'sui', sender: V.suiEd25519.address, transaction: V.suiTx.transfer })
    const SUI = `0x${'2'.padStart(64, '0')}::sui::SUI`
    const facts = (assetChanges: unknown[], simulation = 'ok', spent: string | null = '0') => suiFacts(input, { simulation: { assetChanges, approvals: [] }, coverage: { simulation } } as never, { spent, parties: [], types: [], isUnread: false })
    const change = { asset: SUI, from: V.suiEd25519.address, to: V.suiTx.friend, amount: '1000000000' }
    expect(facts([change])).toMatchObject({ value: 1_000_000_000n, opaque: false, unread: false, unlimited: false })
    expect(facts([change]).targets.map((item) => [item.label, item.isBuiltin ?? false])).toEqual([[V.suiTx.friend, false], [SUI, true]])
    expect(facts([change], 'unavailable').value).toBeNull()
    // Staked SUI is an object, so only the check itself knows how much of it leaves.
    expect(facts([change], 'ok', '3000000000').value).toBe(3_000_000_000n)
    expect(facts([change], 'ok', null).value).toBeNull()
    expect(facts([change], 'partial')).toMatchObject({ value: null, unread: true, opaque: true })
    // Twenty lines is where the check stops listing, so there may be more.
    expect(facts(new Array(20).fill(change))).toMatchObject({ value: null, unread: true })
  })

  it('Solana: the wallet behind a token account counts, by either name', async () => {
    const { applyChainPolicy } = await import('../src/policy')
    const { solanaFacts } = await import('../src/policyfacts')
    const view = { value: '5', targets: [{ label: 'x', ids: [V.solanaTx.theirs, V.solanaTx.friend] }], unlimited: false, opaque: false, unread: false, dark: { accounts: [], data: [] } }
    const result = { verdict: 'safe', score: 100, complete: true, reasons: [], explanation: '', summary: 'It sends. No risk signals were found.', simulation: { approvals: [], assetChanges: [] } } as unknown as CheckResponse
    const run = async (policy: Record<string, unknown>) => {
      store('solana', policy)
      return (await applyChainPolicy(envWith(kv), 'solana', V.solana.address, () => solanaFacts(view), result, 'x')).reasons.map((item) => item.code)
    }
    expect(isPubkey(V.solanaTx.theirs)).toBe(true)
    for (const id of view.targets[0]!.ids) {
      expect(await run({ allowlist: [id] })).toEqual([])
      expect(await run({ blocklist: [id] })).toEqual(['POLICY_BLOCKLISTED'])
    }
    // A cached check from before this version has no view, and then nothing counts as read.
    expect((await applyChainPolicy(envWith(kv), 'solana', V.solana.address, () => solanaFacts(undefined), result, 'x')).reasons.map((item) => item.code)).toEqual(['POLICY_UNVERIFIED_CALLDATA'])
  })

  it('Solana: the simulation says who owns a token account and how much SOL left', async () => {
    const { friend, mint, mine, theirs, token, sol } = V.solanaTx
    const balance = (accountIndex: number, owner: string, amount: string) => ({ accountIndex, mint, owner, programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA', uiTokenAmount: { amount, decimals: 6 } })
    const { parseSolanaTx } = await import('../src/solana/check')
    const at = (key: string) => parseSolanaTx({ chain: 'solana', signer: V.solana.address, transaction: token }).parsed.staticKeys.indexOf(key)
    const tokens = (own: string, other: string) => [balance(at(mine), V.solana.address, own), balance(at(theirs), friend, other)]
    setNodes({ solanaSim: { preBalances: [10 ** 10, 1, 1, 1], postBalances: [10 ** 10 - 5000, 1, 1, 1], preTokenBalances: tokens('100', '0'), postTokenBalances: tokens('95', '5') } })
    const send = { chain: 'solana', signer: V.solana.address, transaction: token }
    // The owner of the account is on the list, and the account and the Token program do not have to be.
    store('solana', { allowlist: [friend, mint] })
    expect(await codes(send)).toEqual([])
    store('solana', { allowlist: [friend] })
    expect(await codes(send)).toEqual(['POLICY_NOT_ALLOWLISTED'])
    store('solana', { blocklist: [friend] })
    expect(await codes(send)).toEqual(['POLICY_BLOCKLISTED'])
    // A second check comes from the cache and still knows all of it.
    expect(await codes(send)).toEqual(['POLICY_BLOCKLISTED'])
    // More SOL can leave in the simulation than the instructions say.
    setNodes({ solanaSim: { preBalances: [10 ** 10, 0, 1], postBalances: [10 ** 10 - 3 * 10 ** 9 - 5000, 3 * 10 ** 9, 1], preTokenBalances: [], postTokenBalances: [] } })
    store('solana', { maxValuePerTx: String(2 * 10 ** 9) })
    expect(await codes({ chain: 'solana', signer: V.solana.address, transaction: sol })).toEqual(['POLICY_MAX_VALUE'])
  })

  it('a reader that fails takes the strict side and never skips the policy', async () => {
    const { applyChainPolicy } = await import('../src/policy')
    const result = { verdict: 'safe', score: 100, complete: true, reasons: [], explanation: '', simulation: { approvals: [], assetChanges: [] } } as unknown as CheckResponse
    store('near', { maxValuePerTx: '1', allowlist: ['bob.near'] })
    const out = await applyChainPolicy(envWith(kv), 'near', 'alice.near', () => { throw new Error('boom') }, result, 'x')
    expect(out.verdict).toBe('danger')
    expect(out.reasons.map((item) => item.code)).toEqual(['POLICY_UNVERIFIED_CALLDATA', 'POLICY_UNVERIFIED_VALUE'])
  })

  it('binds the nonce of NEP-413 to the text', () => {
    expect(nearNonce('a')).not.toEqual(nearNonce('b'))
    expect(b64(nearNonce(V.text))).toBe(b64(sha256(utf8(V.text))))
  })
})
