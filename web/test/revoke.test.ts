import { describe, expect, it } from 'vitest'
import type { ApprovalRow, ApprovalsView } from '../src/api'
import { allowanceLabel, allRows, confirmThenRun, nameLine, nameTag, revokeAllMessage, revokeCalldata, riskyRows, riskTone, runRevokes, type RevokeState } from '../src/revoke'

const SPENDER = '0x00000000000000000000000000000000000000b1'
const row = (patch: Partial<ApprovalRow> = {}): ApprovalRow => ({
  kind: 'erc20', token: '0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe', spender: SPENDER, allowance: '5', unlimited: false,
  approvedForAll: false, risk: 'low', reasons: [], revokeTx: { to: '0x1', data: '0x', value: '0x0', chainId: 56 }, ...patch,
})

describe('revokeCalldata', () => {
  it('encodes approve(spender, 0) and setApprovalForAll(operator, false) exactly', () => {
    expect(revokeCalldata(row())).toBe('0x095ea7b3' + SPENDER.slice(2).padStart(64, '0') + '0'.repeat(64))
    expect(revokeCalldata(row({ kind: 'erc721' }))).toBe('0xa22cb465' + SPENDER.slice(2).padStart(64, '0') + '0'.repeat(64))
    expect(revokeCalldata(row({ kind: 'erc1155' })).startsWith('0xa22cb465')).toBe(true)
    expect(revokeCalldata(row({ kind: 'erc721', tokenId: '7' }))).toBe('0x095ea7b3' + '0'.repeat(64) + '7'.padStart(64, '0'))
    expect(() => revokeCalldata(row({ kind: 'erc721', tokenId: '0x7' }))).toThrow()
  })
})

describe('labels', () => {
  it('labels unlimited, limited, unknown and NFT allowances', () => {
    expect(allowanceLabel(row({ unlimited: true }))).toBe('Unlimited')
    expect(allowanceLabel(row())).toBe('Limited (5 raw units)')
    expect(allowanceLabel(row({ allowance: null }))).toBe('Unknown')
    expect(allowanceLabel(row({ kind: 'erc721', allowance: null, approvedForAll: true }))).toMatch(/All items/)
    expect(allowanceLabel(row({ kind: 'erc721', allowance: null, tokenId: '7' }))).toBe('One item (token id 7)')
    expect(riskTone('high')).toBe('high')
  })

  it('selects only risky rows for the kill switch', () => {
    const view = { approvals: [row({ risk: 'high' }), row({ risk: 'low' }), row({ risk: 'medium' })] } as ApprovalsView
    expect(riskyRows(view).map((item) => item.risk)).toEqual(['high', 'medium'])
  })
})

describe('revoke all', () => {
  it('lists every approval whatever its risk, low included', () => {
    const view = { approvals: [row({ risk: 'high' }), row({ risk: 'low' }), row({ risk: 'medium' }), row({ risk: 'low', kind: 'erc721', tokenId: '3' })] } as ApprovalsView
    expect(allRows(view).map((item) => item.risk)).toEqual(['high', 'low', 'medium', 'low'])
    expect(allRows(view)).not.toBe(view.approvals)
    expect(allRows({ approvals: [] } as unknown as ApprovalsView)).toEqual([])
  })

  it('states the transaction count and that low-risk approvals are included', () => {
    expect(revokeAllMessage(5)).toMatch(/5 approvals/)
    expect(revokeAllMessage(5)).toMatch(/5 separate transactions/)
    expect(revokeAllMessage(5)).toMatch(/Low-risk approvals are included/)
    expect(revokeAllMessage(1)).toMatch(/1 separate transaction,/)
  })

  it('confirmThenRun sends nothing when cancelled or empty, and runs the items on a yes', async () => {
    const calls: string[][] = []
    const run = async (items: string[]) => { calls.push(items) }
    expect(await confirmThenRun(['a', 'b'], () => false, run)).toBe(false)
    expect(await confirmThenRun([], () => true, run)).toBe(false)
    expect(calls).toEqual([])
    expect(await confirmThenRun(['a', 'b'], () => true, run)).toBe(true)
    expect(calls).toEqual([['a', 'b']])
  })
})

describe('nameTag', () => {
  it('uses bold only for verified names, muted span for unverified, none without a name', () => {
    expect(nameTag('PancakeSwap Router', true)).toBe('strong')
    expect(nameTag('PancakeSwap Router', false)).toBe('span')
    expect(nameTag(undefined, true)).toBeNull()
  })
})

describe('nameLine', () => {
  it('shows unverified names as muted claims, never trusted', () => {
    expect(nameLine('Uniswap', false)).toEqual({ text: 'claims to be: Uniswap (unverified)', trusted: false })
    expect(nameLine('Evil', undefined as unknown as boolean)?.trusted).toBe(false)
  })
  it('trusts a name only when the API marks it verified', () => {
    expect(nameLine('PancakeSwap V2 Router', true)).toEqual({ text: 'PancakeSwap V2 Router', trusted: true })
  })
  it('shows nothing without a name', () => {
    expect(nameLine(undefined, false)).toBeNull()
    expect(nameLine('', true)).toBeNull()
  })
})

describe('runRevokes', () => {
  const hash = (n: number) => '0x' + String(n).repeat(64)
  const run = async (send: (n: number) => Promise<string>, wait: () => Promise<'confirmed' | 'reverted' | 'unknown'> = async () => 'confirmed') => {
    const log: Array<[number, RevokeState['status']]> = []
    const result = await runRevokes([1, 2, 3], send, wait, (index, state) => log.push([index, state.status]))
    return { log, result }
  }

  it('sends one transaction at a time, in order', async () => {
    let inFlight = 0
    let peak = 0
    const { log, result } = await run(async (n) => {
      inFlight += 1
      peak = Math.max(peak, inFlight)
      await new Promise((resolve) => setTimeout(resolve, 1))
      inFlight -= 1
      return hash(n)
    })
    expect(peak).toBe(1)
    expect(result.stopped).toBe(false)
    expect(log.filter(([, status]) => status === 'confirmed').map(([index]) => index)).toEqual([0, 1, 2])
  })

  it('stops on a wallet rejection and skips the rest', async () => {
    const sent: number[] = []
    const { log, result } = await run(async (n) => {
      sent.push(n)
      if (n === 2) throw Object.assign(new Error('User rejected'), { code: 4001 })
      return hash(n)
    })
    expect(sent).toEqual([1, 2])
    expect(result.stopped).toBe(true)
    expect(log.filter(([index]) => index === 1).map(([, status]) => status)).toEqual(['waiting', 'rejected'])
    expect(log.find(([index]) => index === 2)).toEqual([2, 'skipped'])
  })

  it('shows another failure and carries on, and keeps a pending receipt as sent', async () => {
    const { log, result } = await run(async (n) => {
      if (n === 1) throw new Error('insufficient funds')
      return hash(n)
    }, async () => 'unknown')
    expect(result.stopped).toBe(false)
    expect(log.some(([index, status]) => index === 0 && status === 'failed')).toBe(true)
    expect(log.some(([index, status]) => index === 2 && status === 'sent')).toBe(true)
    expect(log.some(([, status]) => status === 'confirmed')).toBe(false)
  })
})
