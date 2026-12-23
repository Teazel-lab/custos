import { describe, expect, it } from 'vitest'
import type { PolicyRequest } from '../src/api'
import { agreedMessage, policyFromForm, policyMessage } from '../src/policies'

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
