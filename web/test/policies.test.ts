import { describe, expect, it } from 'vitest'
import type { PolicyRequest } from '../src/api'
import { NON_EVM_CHAINS, type NonEvmChain } from '../../api/src/policychain'
import V from '../../api/test/fixtures/chain-vectors.json'
import { CHAIN_IDS } from '../src/config'
import { agreedMessage, amountHint, nativeUnit, pastedSignature, policyFromForm, policyMessage } from '../src/policies'

const A = '0x00000000000000000000000000000000000000AA'

describe('policyFromForm', () => {
  it('lowercases addresses and turns empty limits into null', () => {
    expect(policyFromForm({ maxValuePerTx: ' ', dailyCap: '5', allowlist: `${A}, ${A}\n`, blocklist: '', deny: true })).toEqual({
      maxValuePerTx: null,
      dailyCap: '5',
      allowlist: [A.toLowerCase(), A.toLowerCase()],
      blocklist: [],
      denyUnlimitedApprovals: true,
    })
  })

  it('rejects bad wei and bad addresses', () => {
    expect(() => policyFromForm({ maxValuePerTx: '1.5', dailyCap: '', allowlist: '', blocklist: '', deny: false })).toThrow(/wei/)
    expect(() => policyFromForm({ maxValuePerTx: '', dailyCap: '', allowlist: '0x12', blocklist: '', deny: false })).toThrow(/20-byte/)
  })
})

describe('the message the wallet signs', () => {
  const B = '0x00000000000000000000000000000000000000bb'
  const request: PolicyRequest = {
    action: 'set',
    agent: A,
    owner: B,
    chainId: 56,
    nonce: 1_700_000_000_000,
    expiry: 1_800_000_000,
    policy: policyFromForm({ maxValuePerTx: '007', dailyCap: '', allowlist: `${B} ${A} ${A}`, blocklist: '', deny: true }),
  }

  // The same text as in api/test/policy.test.ts, where the API builds it.
  const EXPECTED = [
    'Custos spending policy',
    'Domain: custosprotocol.com',
    'Action: set',
    `Agent: ${A.toLowerCase()}`,
    `Owner: ${B}`,
    'Chain: 56',
    'Policy hash: 0x2bdd77c0075fe3e31ffa8f58640c09075ac9d682d48fc2e5086cdbdbb375cbdc',
    'Nonce: 1700000000000',
    'Expires: 1800000000',
  ].join('\n')

  it('is built locally, exactly as the API builds it', () => {
    expect(policyMessage(request)).toBe(EXPECTED)
    expect(agreedMessage(request, EXPECTED)).toBe(EXPECTED)
    const remove = policyMessage({ ...request, action: 'delete', owner: undefined, policy: undefined })
    expect(remove).toContain('Owner: none')
    expect(remove).toContain('Policy hash: 0x9fcba1e1e2be1b4668ce9e58bf81b52190e4098ed5452612e77505295dfbca56')
  })

  it('refuses any other text from the API', () => {
    for (const other of [
      EXPECTED.replace(B, '0x00000000000000000000000000000000000000cc'),
      EXPECTED.replace('Action: set', 'Action: delete'),
      `${EXPECTED}\n`,
      'Sign in to example.com',
      '',
    ]) expect(() => agreedMessage(request, other)).toThrow(/different message/)
  })
})

describe('the other chains', () => {
  const agents: Record<NonEvmChain, string> = { solana: V.solana.address, starknet: V.starknet.account, sui: V.suiEd25519.address, tron: V.tron.address, ton: V.tonV4.address, near: 'Alice.near', stellar: V.stellar.address }

  it('names the coin and the unit of every chain', () => {
    expect(NON_EVM_CHAINS.map((chain) => amountHint(chain, '1' + '0'.repeat(nativeUnit(chain).decimals)))).toEqual(['1 SOL', '1 STRK', '1 SUI', '1 TRX', '1 GRAM', '1 NEAR', '1 XLM'])
    for (const chain of CHAIN_IDS) expect(nativeUnit(chain)).toMatchObject({ unit: 'wei', decimals: 18 })
    expect(amountHint(5042, '1000000000000000000')).toBe('1 USDC')
    expect(amountHint('solana', '1.5')).toBeNull()
  })

  it.each(NON_EVM_CHAINS)('%s: reads the form in the units and the addresses of the chain', (chain) => {
    const form = { maxValuePerTx: '5', dailyCap: '', allowlist: agents[chain], blocklist: '', deny: false }
    expect(policyFromForm(form, chain).allowlist).toHaveLength(1)
    expect(() => policyFromForm({ ...form, maxValuePerTx: '1.5' }, chain)).toThrow(new RegExp(nativeUnit(chain).unit))
    expect(() => policyFromForm({ ...form, allowlist: 'nope!' }, chain)).toThrow(/Allowlist: nope! is not/)
  })

  // The server builds the same text from the same request. Both sides are imported here, so they cannot drift apart.
  it.each(NON_EVM_CHAINS)('%s: builds the text the API builds', async (chain) => {
    const { previewPolicyMessage } = await import('../../api/src/policy')
    const request: PolicyRequest = {
      action: 'set', agent: agents[chain], owner: agents[chain], chain, nonce: 1_700_000_000_000, expiry: 1_800_000_000,
      policy: policyFromForm({ maxValuePerTx: '007', dailyCap: '9', allowlist: agents[chain], blocklist: '', deny: true }, chain),
    }
    const local = policyMessage(request)
    expect(local).toContain(`Chain: ${chain}\n`)
    expect(previewPolicyMessage(request, 1_800_000_000 - 60).message).toBe(local)
    expect(policyMessage({ ...request, chain: undefined, chainId: 56, agent: A, owner: undefined, policy: {} })).toContain('Chain: 56\n')
  })

  it('reads a pasted signature, and never a seed phrase or a key', () => {
    expect(pastedSignature(' abc== ')).toBe('abc==')
    expect(pastedSignature('["0x1", "0x2"]')).toEqual(['0x1', '0x2'])
    expect(pastedSignature('{"publicKey":"ed25519:x","signature":"y"}')).toEqual({ publicKey: 'ed25519:x', signature: 'y' })
    for (const bad of ['', '{"a":', 'word '.repeat(12), '{"privateKey":"x"}']) expect(() => pastedSignature(bad)).toThrow()
  })
})
