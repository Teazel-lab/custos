import { describe, expect, it } from 'vitest'
import { decodeCalldata } from '../src/calldata'
import { knownSpender } from '../src/spenders'
import type { Tx } from '../src/types'

const USER = '0x0000000000000000000000000000000000000001'
const SPENDER = '0x0000000000000000000000000000000000000002'
const TOKEN = '0x0000000000000000000000000000000000000003'
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
const MAX = (1n << 256n) - 1n

function tx(to: string, data: string): Tx {
  return { chainId: 97, from: USER, to, data, value: 0n }
}

function encode(selector: string, words: bigint[]): string {
  return '0x' + selector + words.map((word) => word.toString(16).padStart(64, '0')).join('')
}

describe('calldata', () => {
  it('flags an unlimited approve', () => {
    const decoded = decodeCalldata(tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), MAX])))
    expect(decoded.reasons.map((reason) => reason.code)).toContain('unlimited_approval')
    expect(decoded.approvals[0]?.unlimited).toBe(true)
  })

  it('warns on a finite approve and only treats a zero spender as a revoke', () => {
    const granted = decodeCalldata(tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), 5n])))
    expect(granted.reasons.map((reason) => reason.severity)).toEqual(['warn'])
    const tokenIdZero = decodeCalldata(tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), 0n])))
    expect(tokenIdZero.reasons.map((reason) => reason.code)).toContain('approval')
    const revoked = decodeCalldata(tx(TOKEN, encode('095ea7b3', [0n, 0n])))
    expect(revoked.reasons).toEqual([])
  })

  it('flags setApprovalForAll only when it grants', () => {
    const granted = decodeCalldata(tx(TOKEN, encode('a22cb465', [BigInt(SPENDER), 1n])))
    expect(granted.reasons[0]?.code).toBe('approval_for_all')
    const revoked = decodeCalldata(tx(TOKEN, encode('a22cb465', [BigInt(SPENDER), 0n])))
    expect(revoked.reasons).toEqual([])
  })

  it('recognizes permit, transferFrom, and Permit2', () => {
    const owner = '0x0000000000000000000000000000000000000009'
    const permit = decodeCalldata(tx(TOKEN, encode('d505accf', [BigInt(owner), BigInt(SPENDER), 5n, 1n, 27n, 1n, 1n])))
    expect(permit.reasons[0]?.code).toBe('permit')
    expect(permit.approvals[0]?.owner).toBe(owner)
    expect(decodeCalldata(tx(TOKEN, encode('23b872dd', [BigInt(USER), BigInt(SPENDER), 1n]))).reasons[0]?.code).toBe('transfer_from')
    const permit2 = decodeCalldata(tx(PERMIT2, encode('2b67b570', [BigInt(owner), BigInt(TOKEN), 5n, 1n, 1n, BigInt(SPENDER), 1n, 64n])))
    expect(permit2.reasons.map((reason) => reason.code)).toContain('permit2')
    expect(permit2.approvals[0]?.spender).toBe(SPENDER)
    expect(permit2.approvals[0]?.owner).toBe(owner)
    expect(permit2.approvals[0]?.unlimited).toBe(false)
    expect(permit2.tokens).toContain(TOKEN)
  })

  it('treats a Permit2 uint160 allowance of at least 2^159 as unlimited', () => {
    const amount = (1n << 160n) - 1n
    const decoded = decodeCalldata(tx(PERMIT2, encode('87517c45', [BigInt(TOKEN), BigInt(SPENDER), amount, 1n])))
    expect(decoded.reasons.map((reason) => reason.code)).toEqual(expect.arrayContaining(['permit2', 'unlimited_approval']))
    expect(decoded.approvals[0]).toMatchObject({ token: TOKEN, spender: SPENDER, owner: USER, unlimited: true })
    const finite = decodeCalldata(tx(PERMIT2, encode('87517c45', [BigInt(TOKEN), BigInt(SPENDER), 100n, 1n])))
    expect(finite.reasons.map((reason) => reason.code)).not.toContain('unlimited_approval')
  })

  it('decodes a Permit2 batch and a near-unlimited ERC-20 amount', () => {
    const amount = 1n << 159n
    const data =
      '0x2a2d80d1' +
      [
        BigInt(USER),
        0x60n,
        0x160n,
        0x60n,
        BigInt(SPENDER),
        1n,
        1n,
        BigInt(TOKEN),
        amount,
        1n,
        1n,
        0x20n,
        0n,
      ]
        .map((word) => word.toString(16).padStart(64, '0'))
        .join('')
    const batch = decodeCalldata(tx(PERMIT2, data))
    expect(batch.approvals[0]).toMatchObject({ token: TOKEN, spender: SPENDER, unlimited: true })
    const near = decodeCalldata(tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), 1n << 120n])))
    expect(near.reasons[0]?.code).toBe('unlimited_approval')
    const below = decodeCalldata(tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), (1n << 120n) - 1n])))
    expect(below.reasons[0]?.code).toBe('approval')
  })

  it('adds transfer and safeTransferFrom recipients to the checked set', () => {
    const transfer = decodeCalldata(tx(TOKEN, encode('a9059cbb', [BigInt(SPENDER), 1n])))
    expect(transfer.spenders).toContain(SPENDER)
    expect(transfer.tokens).toContain(TOKEN)
    const safe = decodeCalldata(tx(TOKEN, encode('42842e0e', [BigInt(USER), BigInt(SPENDER), 1n])))
    expect(safe.spenders).toContain(SPENDER)
    const safeData = decodeCalldata(tx(TOKEN, encode('b88d4fde', [BigInt(USER), BigInt(SPENDER), 1n, 0x80n])))
    expect(safeData.spenders).toContain(SPENDER)
  })

  it('flags an unlimited increaseAllowance', () => {
    const decoded = decodeCalldata(tx(TOKEN, encode('39509351', [BigInt(SPENDER), MAX])))
    expect(decoded.reasons[0]?.severity).toBe('danger')
  })
})

describe('unlimited allowance to a known spender', () => {
  const PANCAKE_V2 = '0x10ed43c718714eb63d5aa57b78b54704e256024e'
  const UNIVERSAL = '0x1a0a18ac4becddbd6389559687d1a73d8927e416'
  const bsc = (to: string, data: string): Tx => ({ chainId: 56, from: USER, to, data, value: 0n })
  const codes = (decoded: { reasons: { code: string }[] }) => decoded.reasons.map((reason) => reason.code)

  it('warns instead of blocking an unlimited approve to the PancakeSwap V2 router on BSC', () => {
    const decoded = decodeCalldata(bsc(TOKEN, encode('095ea7b3', [BigInt(PANCAKE_V2), MAX])))
    expect(decoded.reasons).toEqual([{
      code: 'unlimited_approval_known',
      severity: 'warn',
      message: 'Unlimited token allowance to a well-known router (PancakeSwap V2 Router). Prefer approving only the amount you need.',
    }])
    expect(decoded.approvals[0]).toMatchObject({ spender: PANCAKE_V2, unlimited: true })
    expect(decoded.spenders).toContain(PANCAKE_V2)
  })

  it('still blocks the same amount to an unknown spender on BSC', () => {
    const decoded = decodeCalldata(bsc(TOKEN, encode('095ea7b3', [BigInt(SPENDER), MAX])))
    expect(decoded.reasons).toEqual([{ code: 'unlimited_approval', severity: 'danger', message: 'Unlimited token allowance.' }])
  })

  it('matches the spender case-insensitively', () => {
    const mixed = decodeCalldata(bsc(TOKEN, '0x095ea7b3' + '0'.repeat(24) + '10ED43C718714eb63d5aA57B78B54704E256024E' + 'f'.repeat(64)))
    expect(codes(mixed)).toEqual(['unlimited_approval_known'])
    expect(knownSpender(56, '0x10ED43C718714eb63d5aA57B78B54704E256024E')).toBe('PancakeSwap V2 Router')
    expect(knownSpender(56, PANCAKE_V2.toUpperCase().replace('0X', '0x'))).toBe('PancakeSwap V2 Router')
    expect(knownSpender(56, SPENDER)).toBeNull()
    expect(knownSpender(56, '__proto__')).toBeNull()
    expect(knownSpender(56, null)).toBeNull()
  })

  it('does not trust a known address on any chain other than 56', () => {
    for (const chainId of [97, 8453] as const) {
      const decoded = decodeCalldata({ chainId, from: USER, to: TOKEN, data: encode('095ea7b3', [BigInt(PANCAKE_V2), MAX]), value: 0n })
      expect(codes(decoded)).toEqual(['unlimited_approval'])
      expect(decoded.reasons[0]?.severity).toBe('danger')
    }
  })

  it('applies to increaseAllowance and EIP-2612 / DAI permit', () => {
    expect(codes(decodeCalldata(bsc(TOKEN, encode('39509351', [BigInt(PANCAKE_V2), MAX]))))).toEqual(['unlimited_approval_known'])
    const permit = decodeCalldata(bsc(TOKEN, encode('d505accf', [BigInt(USER), BigInt(PANCAKE_V2), MAX, 1n, 27n, 1n, 1n])))
    expect(codes(permit)).toEqual(['unlimited_approval_known'])
    const dai = decodeCalldata(bsc(TOKEN, encode('8fcbaf0c', [BigInt(USER), BigInt(PERMIT2), 0n, 1n, 1n, 27n, 1n, 1n])))
    expect(dai.reasons[0]).toMatchObject({ code: 'unlimited_approval_known', severity: 'warn' })
    expect(dai.reasons[0]?.message).toContain('Uniswap Permit2')
    const daiUnknown = decodeCalldata(bsc(TOKEN, encode('8fcbaf0c', [BigInt(USER), BigInt(SPENDER), 0n, 1n, 1n, 27n, 1n, 1n])))
    expect(codes(daiUnknown)).toEqual(['unlimited_approval'])
  })

  it('knows the canonical Permit2 on HyperEVM, Avalanche, Optimism and World Chain, and nothing else there', () => {
    for (const chainId of [999, 43114, 10, 480, 3338] as const) {
      expect(knownSpender(chainId, PERMIT2)).toBe('Uniswap Permit2')
      expect(knownSpender(chainId, PERMIT2.toUpperCase().replace('0X', '0x'))).toBe('Uniswap Permit2')
      expect(knownSpender(chainId, SPENDER)).toBeNull()
      const known = decodeCalldata({ ...tx(TOKEN, encode('095ea7b3', [BigInt(PERMIT2), MAX])), chainId })
      expect(codes(known)).toEqual(['unlimited_approval_known'])
      const unknown = decodeCalldata({ ...tx(TOKEN, encode('095ea7b3', [BigInt(SPENDER), MAX])), chainId })
      expect(codes(unknown)).toEqual(['unlimited_approval'])
    }
  })

  it('warns on a Permit2 approve and permit to a known router, and blocks an unknown one', () => {
    const amount = (1n << 160n) - 1n
    const approve = decodeCalldata(bsc(PERMIT2, encode('87517c45', [BigInt(TOKEN), BigInt(UNIVERSAL), amount, 1n])))
    expect(codes(approve)).toEqual(['permit2', 'unlimited_approval_known'])
    expect(approve.reasons[1]?.message).toContain('PancakeSwap Universal Router')
    const permit = decodeCalldata(bsc(PERMIT2, encode('2b67b570', [BigInt(USER), BigInt(TOKEN), amount, 1n, 1n, BigInt(UNIVERSAL), 1n, 64n])))
    expect(codes(permit)).toEqual(['permit2', 'unlimited_approval_known'])
    const unknown = decodeCalldata(bsc(PERMIT2, encode('87517c45', [BigInt(TOKEN), BigInt(SPENDER), amount, 1n])))
    expect(codes(unknown)).toEqual(['permit2', 'unlimited_approval'])
  })

  it('decides a Permit2 batch by its one spender', () => {
    const batch = (spender: string) =>
      '0x2a2d80d1' +
      [BigInt(USER), 0x60n, 0x1e0n, 0x60n, BigInt(spender), 1n, 2n, BigInt(TOKEN), 1n << 159n, 1n, 1n, BigInt(PERMIT2), 5n, 1n, 1n, 0x20n, 0n]
        .map((value) => value.toString(16).padStart(64, '0'))
        .join('')
    const known = decodeCalldata(bsc(PERMIT2, batch(UNIVERSAL)))
    expect(known.approvals.map((approval) => approval.unlimited)).toEqual([true, false])
    expect(codes(known)).toEqual(['permit2', 'unlimited_approval_known'])
    expect(codes(decodeCalldata(bsc(PERMIT2, batch(SPENDER))))).toEqual(['permit2', 'unlimited_approval'])
  })

  it('keeps setApprovalForAll to a known spender as danger', () => {
    const decoded = decodeCalldata(bsc(TOKEN, encode('a22cb465', [BigInt(PANCAKE_V2), 1n])))
    expect(decoded.reasons).toEqual([expect.objectContaining({ code: 'approval_for_all', severity: 'danger' })])
  })

  it('leaves a finite approve to a known router as a plain approval', () => {
    expect(codes(decodeCalldata(bsc(TOKEN, encode('095ea7b3', [BigInt(PANCAKE_V2), 5n]))))).toEqual(['approval'])
  })

  it('treats a known spender with non-zero high address bytes as unknown', () => {
    const dirty = (address: string) => (0xdeadn << 200n) | BigInt(address)
    for (const selector of ['095ea7b3', '39509351']) {
      const decoded = decodeCalldata(bsc(TOKEN, encode(selector, [dirty(PANCAKE_V2), MAX])))
      expect(decoded.reasons).toEqual([expect.objectContaining({ code: 'unlimited_approval', severity: 'danger' })])
    }
    const permit = decodeCalldata(bsc(TOKEN, encode('d505accf', [BigInt(USER), dirty(PANCAKE_V2), MAX, 1n, 27n, 1n, 1n])))
    expect(codes(permit)).toEqual(['unlimited_approval'])
    const dai = decodeCalldata(bsc(TOKEN, encode('8fcbaf0c', [BigInt(USER), dirty(PERMIT2), 0n, 1n, 1n, 27n, 1n, 1n])))
    expect(codes(dai)).toEqual(['unlimited_approval'])
    const amount = (1n << 160n) - 1n
    const permit2 = decodeCalldata(bsc(PERMIT2, encode('87517c45', [BigInt(TOKEN), dirty(UNIVERSAL), amount, 1n])))
    expect(codes(permit2)).toEqual(['permit2', 'unlimited_approval'])
    const batch =
      '0x2a2d80d1' +
      [BigInt(USER), 0x60n, 0x1e0n, 0x60n, dirty(UNIVERSAL), 1n, 1n, BigInt(TOKEN), 1n << 159n, 1n, 1n, 0x20n, 0n]
        .map((value) => value.toString(16).padStart(64, '0'))
        .join('')
    expect(codes(decodeCalldata(bsc(PERMIT2, batch)))).toEqual(['permit2', 'unlimited_approval'])
  })

  it('gives an unlimited ERC-20 approve to Permit2 its own warning', () => {
    const decoded = decodeCalldata(bsc(TOKEN, encode('095ea7b3', [BigInt(PERMIT2), MAX])))
    expect(decoded.reasons).toEqual([{
      code: 'unlimited_approval_known',
      severity: 'warn',
      message:
        'Unlimited allowance to Uniswap Permit2. Any Permit2 signature you sign later can move this token; only sign Permit2 messages from apps you trust.',
    }])
  })
})
