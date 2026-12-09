import { describe, expect, it } from 'vitest'
import { policyFromForm } from '../src/policies'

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
