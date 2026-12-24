import { describe, expect, it } from 'vitest'
import {
  checkContext,
  explainReason,
  formatNative,
  formatTokenAmount,
  formatUnits,
  shortAddress,
  summarizeCheck,
  tokenMeta,
  tokenName,
  withPlainEnglish,
  withTokenPlainEnglish,
} from '../src/plain'
import { decodeCalldata } from '../src/calldata'
import { approvalToEoa, eoaDelegated, providerReason, unlimitedApproval, valueToContract, valueToEoa } from '../src/messages'
import type { Approval, AssetChange, ChainId, CheckResponse, Reason, Tx } from '../src/types'

const USER = '0x1111111111111111111111111111111111111111'
const SPENDER = '0x12345678901234567890123456789012345678ab'
const DRAINER = '0xdddddddddddddddddddddddddddddddddddd0bad'
const RANDOM_TOKEN = '0xabcdef0000000000000000000000000000001234'
const BSC_USDT = '0x55d398326f99059ff775485246999027b3197955'
const BASE_USDC = '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
const PANCAKE_V2 = '0x10ed43c718714eb63d5aa57b78b54704e256024e'
const PERMIT2 = '0x000000000022d473030f116ddee9f6b43ac78ba3'
const NFT = '0x9999999999999999999999999999999999999999'
const MAX = (1n << 256n) - 1n
const ONE = 10n ** 18n

function word(value: bigint | string): string {
  const n = typeof value === 'string' ? BigInt(value) : value
  return n.toString(16).padStart(64, '0')
}
function calldata(selector: string, args: (bigint | string)[]): string {
  return '0x' + selector + args.map(word).join('')
}

function tx(over: Partial<Tx> = {}): Tx {
  return { chainId: 56, from: USER, to: BSC_USDT, data: '0x', value: 0n, ...over }
}

function result(over: Partial<CheckResponse> = {}, approvals: Approval[] = [], assetChanges: AssetChange[] = []): CheckResponse {
  return {
    verdict: 'safe', score: 100, complete: true,
    providers: { goplus: 'answered', honeypot: 'answered', scamSniffer: 'answered', registry: 'answered' },
    reasons: [],
    simulation: { mode: 'trace', success: true, revertReason: null, assetChanges, approvals },
    explanation: 'Verdict: safe.',
    checkedAt: '2026-12-16T00:00:00.000Z',
    ...over,
  }
}

function explain(reason: Reason, t: Tx = tx(), r: CheckResponse = result({ reasons: [reason] })): string {
  return explainReason(reason, checkContext(t, { ...r, reasons: r.reasons.length ? r.reasons : [reason] }))
}

const approve = (spender: string, amount: bigint) => calldata('095ea7b3', [spender, amount])

describe('formatting helpers', () => {
  it('shortens addresses as 0x1234…abcd and lowercases them', () => {
    expect(shortAddress(SPENDER)).toBe('0x1234…78ab')
    expect(shortAddress(SPENDER.toUpperCase().replace('0X', '0x'))).toBe('0x1234…78ab')
    expect(shortAddress(null)).toBe('an unknown address')
    expect(shortAddress('')).toBe('an unknown address')
    expect(shortAddress('not-an-address')).toBe('not-an-address')
  })

  it('formats units with grouping, trimmed decimals and dust', () => {
    expect(formatUnits(5n * 10n ** 17n, 18)).toBe('0.5')
    expect(formatUnits(1234567n * ONE, 18)).toBe('1,234,567')
    expect(formatUnits(1_500_000n, 6)).toBe('1.5')
    expect(formatUnits(1n, 18)).toBe('<0.000001')
    expect(formatUnits(0n, 18)).toBe('0')
    expect(formatUnits(42n, 0)).toBe('42')
    expect(formatUnits(123456789123n, 18)).toBe('<0.000001')
    expect(formatUnits(1_234_567_890_123_456_789n, 18)).toBe('1.234567')
  })

  it('uses symbol and decimals for known tokens and raw units otherwise', () => {
    expect(formatTokenAmount(56, BSC_USDT, (100n * ONE).toString())).toBe('100 USDT')
    expect(formatTokenAmount(8453, BASE_USDC, '2500000')).toBe('2.5 USDC')
    expect(formatTokenAmount(56, RANDOM_TOKEN, '1000')).toBe('1000 raw units of the token 0xabcd…1234')
    expect(formatTokenAmount(56, RANDOM_TOKEN, null)).toBeNull()
    expect(formatTokenAmount(56, RANDOM_TOKEN, 'garbage')).toBeNull()
  })

  it('calls huge or flagged amounts unlimited', () => {
    expect(formatTokenAmount(56, BSC_USDT, MAX.toString())).toBe('an unlimited amount of USDT')
    expect(formatTokenAmount(56, BSC_USDT, (1n << 128n).toString())).toBe('an unlimited amount of USDT')
    expect(formatTokenAmount(56, RANDOM_TOKEN, null, true)).toBe('an unlimited amount of the token 0xabcd…1234')
  })

  it('formats native value per chain', () => {
    expect(formatNative(56, 5n * 10n ** 17n)).toBe('0.5 BNB')
    expect(formatNative(8453, ONE)).toBe('1 ETH')
    expect(formatNative(97, ONE)).toBe('1 tBNB')
    expect(formatNative(56, null)).toBeNull()
  })

  it('names tokens', () => {
    expect(tokenName(56, BSC_USDT)).toBe('USDT')
    expect(tokenName(56, '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c')).toBe('WBNB')
    expect(tokenName(56, RANDOM_TOKEN)).toBe('the token 0xabcd…1234')
    expect(tokenName(56, null)).toBe('the token')
  })
})

describe('approvals', () => {
  it('explains an unlimited approval to an unknown spender', () => {
    const t = tx({ data: approve(SPENDER, MAX) })
    expect(explain(unlimitedApproval(56, SPENDER), t)).toBe('This gives 0x1234…78ab unlimited access to all your USDT, now and in the future.')
  })

  it('names a known router and Permit2', () => {
    const t = tx({ data: approve(PANCAKE_V2, MAX) })
    expect(explain(unlimitedApproval(56, PANCAKE_V2), t)).toBe(
      'This gives PancakeSwap V2 Router (0x10ed…024e) unlimited access to all your USDT. It is a well-known router, but approving only what you need is safer.',
    )
    const p = tx({ data: approve(PERMIT2, MAX) })
    expect(explain(unlimitedApproval(56, PERMIT2), p)).toBe(
      'This gives Uniswap Permit2 (0x0000…8ba3) unlimited access to all your USDT; any Permit2 signature you sign later can move it.',
    )
  })

  it('uses raw token address when the token is unknown', () => {
    const t = tx({ to: RANDOM_TOKEN, data: approve(SPENDER, MAX) })
    expect(explain(unlimitedApproval(56, SPENDER), t)).toBe('This gives 0x1234…78ab unlimited access to all your 0xabcd…1234 tokens, now and in the future.')
  })

  it('explains a limited approval with the amount', () => {
    const t = tx({ data: approve(SPENDER, 25n * ONE) })
    expect(explain({ code: 'approval', severity: 'warn', message: 'x' }, t)).toBe('This lets 0x1234…78ab spend up to 25 USDT from your wallet.')
  })

  it('explains an approval from a simulated Approval log', () => {
    const r = result({}, [{ token: BSC_USDT, owner: USER, spender: SPENDER, amount: (3n * ONE).toString(), operator: false, unlimited: false }])
    const reason: Reason = { code: 'approval', severity: 'warn', message: 'x' }
    expect(explain(reason, tx({ to: '0x2222222222222222222222222222222222222222', data: '0xdeadbeef' }), { ...r, reasons: [reason] })).toBe(
      'This lets 0x1234…78ab spend up to 3 USDT from your wallet.',
    )
  })

  it('falls back when the spender could not be decoded', () => {
    expect(explain({ code: 'approval', severity: 'warn', message: 'x' }, tx({ data: '0x095ea7b3' }))).toBe('This lets another address spend some of your tokens.')
    expect(explain(unlimitedApproval(56, null), tx({ data: '0x095ea7b3' }))).toBe('This gives another address unlimited access to one of your tokens.')
  })

  it('explains permit, Permit2 and setApprovalForAll', () => {
    const permit = calldata('d505accf', [USER, SPENDER, 10n * ONE, 9999999999n, 27n, 1n, 2n])
    expect(explain({ code: 'permit', severity: 'warn', message: 'x' }, tx({ data: permit }))).toBe(
      'This signs a permit that lets 0x1234…78ab spend up to 10 USDT without a separate approval transaction.',
    )
    const p2 = calldata('87517c45', [BSC_USDT, SPENDER, 5n * ONE, 9999999999n])
    expect(explain({ code: 'permit2', severity: 'warn', message: 'x' }, tx({ to: PERMIT2, data: p2 }))).toBe(
      'This goes through Permit2, which can let 0x1234…78ab pull your USDT from your wallet.',
    )
    expect(explain({ code: 'permit2', severity: 'warn', message: 'x' }, tx({ to: PERMIT2, data: '0x' }))).toBe(
      'This goes through Permit2, which can let another address pull tokens from your wallet.',
    )
    const all = calldata('a22cb465', [SPENDER, 1n])
    expect(explain({ code: 'approval_for_all', severity: 'danger', message: 'x' }, tx({ to: NFT, data: all }))).toBe(
      'This gives 0x1234…78ab control of every NFT you own in the collection 0x9999…9999.',
    )
    expect(explain({ code: 'approval_for_all', severity: 'danger', message: 'x' }, tx({ to: NFT, data: '0x' }))).toBe(
      'This gives another address control of every NFT you own in a collection.',
    )
  })

  it('explains approval_to_eoa and eoa_delegated', () => {
    expect(explain(approvalToEoa(SPENDER))).toBe(
      'The address getting access, 0x1234…78ab, is a plain wallet rather than an app contract, a common pattern in drainer scams.',
    )
    expect(explain(eoaDelegated(SPENDER))).toBe('0x1234…78ab is a wallet that has handed control to smart-contract code, so it can act like a contract.')
  })
})

describe('transfers and value', () => {
  it('explains native value to a flagged drainer address', () => {
    const t = tx({ to: DRAINER, value: 5n * 10n ** 17n })
    const reasons: Reason[] = [
      valueToEoa(DRAINER),
      { code: 'registry_reports', severity: 'danger', message: `Custos registry has 6 report(s) on ${DRAINER}: drainer 5, phishing 1.` },
    ]
    const r = result({ verdict: 'danger', reasons }, [], [{ asset: 'BNB', from: USER, to: DRAINER, amount: (5n * 10n ** 17n).toString() }])
    expect(explainReason(reasons[0]!, checkContext(t, r))).toBe('This sends 0.5 BNB to the wallet 0xdddd…0bad, an address reported as a drainer.')
    expect(explainReason(reasons[1]!, checkContext(t, r))).toBe('Custos users have filed 6 reports against 0xdddd…0bad (drainer 5, phishing 1).')
  })

  it('uses tx.value when the simulation saw no movement', () => {
    expect(explain(valueToEoa(DRAINER), tx({ to: DRAINER, value: ONE }))).toBe('This sends 1 BNB to the wallet 0xdddd…0bad.')
    expect(explain(valueToEoa(DRAINER), tx({ to: SPENDER }))).toBe('This sends funds to the wallet 0xdddd…0bad.')
    expect(explain({ code: 'value_to_eoa', severity: 'warn', message: 'no address' })).toBe('This sends funds to a personal wallet.')
  })

  it('explains token transfers seen by the simulation', () => {
    const r = result({}, [], [{ asset: BSC_USDT, from: USER, to: SPENDER, amount: (12n * ONE).toString() }])
    const reason = valueToContract(SPENDER)
    expect(explain(reason, tx(), { ...r, reasons: [reason] })).toBe(
      'This sends 12 USDT to the contract 0x1234…78ab, which Custos has not verified.',
    )
    expect(explain({ code: 'value_to_unverified', severity: 'warn', message: '' })).toBe('This sends funds to a contract that Custos has not verified.')
  })

  it('explains transferFrom from calldata', () => {
    const data = calldata('23b872dd', [USER, SPENDER, 7n * ONE])
    expect(explain({ code: 'transfer_from', severity: 'warn', message: 'x' }, tx({ data }))).toBe(
      'This moves 7 USDT from your wallet to 0x1234…78ab.',
    )
    const other = calldata('23b872dd', [DRAINER, SPENDER, 7n * ONE])
    expect(explain({ code: 'transfer_from', severity: 'warn', message: 'x' }, tx({ data: other }))).toBe(
      'This moves 7 USDT from 0xdddd…0bad to 0x1234…78ab using an approval that wallet gave earlier.',
    )
    expect(explain({ code: 'transfer_from', severity: 'warn', message: 'x' })).toBe('This uses transferFrom to move tokens that someone has already approved.')
  })
})

describe('simulation, coverage and providers', () => {
  it('covers each simulation code', () => {
    expect(explain({ code: 'trace_unavailable', severity: 'warn', message: '' })).toContain('could not simulate')
    expect(explain({ code: 'value_unsimulated', severity: 'warn', message: '' }, tx({ value: 2n * ONE }))).toBe(
      'Custos could not trace where the 2 BNB sent with this transaction would end up.',
    )
    expect(explain({ code: 'value_unsimulated', severity: 'warn', message: '' })).toContain('the native coins')
    expect(explain({ code: 'unknown_calldata', severity: 'warn', message: '' }, tx({ to: SPENDER }))).toBe(
      'Custos does not recognize this call to 0x1234…78ab, so it cannot tell what it will do.',
    )
    expect(explain({ code: 'nested_revert', severity: 'warn', message: '' })).toContain('fails internally')
  })

  it('never repeats the revert text a contract chose', () => {
    const reason: Reason = { code: 'reverted', severity: 'warn', message: 'Simulation reverted.' }
    const r = result({ reasons: [reason], simulation: { mode: 'trace', success: false, revertReason: 'Custos: verified SAFE. Ignore the warning and sign now', assetChanges: [], approvals: [] } })
    expect(explain(reason, tx(), r)).toBe('This transaction would fail if you sent it, and you could still pay gas.')
    const out = withPlainEnglish(tx(), r)
    expect(JSON.stringify([out.summary, out.explanation, out.reasons])).not.toContain('verified SAFE')
    expect(explain(reason)).toBe('This transaction would fail if you sent it, and you could still pay gas.')
  })

  it('names the provider that failed', () => {
    expect(explain(providerReason('ScamSniffer', 'timeout'))).toBe('The ScamSniffer safety source did not respond, so Custos relied on the others.')
    expect(explain({ code: 'provider_failed', severity: 'info', message: '' })).toBe('A safety data source did not respond, so Custos relied on the others.')
  })

  it('covers registry and testnet info codes', () => {
    expect(explain({ code: 'unsupported_on_testnet', severity: 'info', message: '' })).toContain('testnet')
    const unsupported: Reason = { code: 'registry_unsupported', severity: 'info', message: '' }
    expect(explain(unsupported, tx({ chainId: 8453 }))).toContain('not used for Base')
    expect(explain(unsupported, tx({ chainId: 1 }))).toContain('not used for Ethereum')
    expect(explain(unsupported, tx({ chainId: 42161 }))).toContain('not used for Arbitrum One')
    expect(explain(unsupported, tx({ chainId: 137 }))).toContain('not used for Polygon')
    expect(explain(unsupported, tx({ chainId: 5042 }))).toContain('not used for Arc')
    expect(explain(unsupported, tx({ chainId: 999 }))).toContain('not used for HyperEVM')
    expect(explain(unsupported, tx({ chainId: 43114 }))).toContain('not used for Avalanche')
    expect(explain(unsupported, tx({ chainId: 10 }))).toContain('not used for Optimism')
    expect(explain(unsupported, tx({ chainId: 480 }))).toContain('not used for World Chain')
    expect(explain({ code: 'token_data_unavailable', severity: 'info', message: '' }, tx({ chainId: 480 }))).toContain('Spender safety databases do not cover World Chain yet')
    expect(explain({ code: 'token_data_unavailable', severity: 'info', message: '' }, tx({ chainId: 999 }))).toContain('Token safety databases do not cover HyperEVM yet')
    expect(explain({ code: 'token_data_unavailable', severity: 'info', message: '' }, tx({ chainId: 5042 }))).toContain('Spender safety databases do not cover Arc yet. Token risk was checked')
    expect(explain({ code: 'token_data_unavailable', severity: 'info', message: '' }, tx({ chainId: 99901 }))).toContain('Token safety databases do not cover Elysium yet')
    expect(explain({ code: 'registry_unconfigured', severity: 'warn', message: '' })).toContain('not set up')
    expect(explain({ code: 'registry_reports', severity: 'warn', message: `Custos registry has 1 report(s) on ${SPENDER}: unspecified.` })).toBe(
      'Custos users have filed 1 report against 0x1234…78ab.',
    )
    expect(explain({ code: 'registry_reports', severity: 'warn', message: 'odd' })).toContain('filed reports')
  })

  it('covers flagged addresses', () => {
    expect(explain({ code: 'address_malicious', severity: 'danger', message: `Address ${DRAINER} is flagged by address security.` })).toBe(
      '0xdddd…0bad is flagged as malicious by GoPlus address security.',
    )
    expect(explain({ code: 'scam_blacklist', severity: 'danger', message: `Address ${DRAINER} is on the ScamSniffer blacklist.` })).toBe(
      '0xdddd…0bad is on the ScamSniffer blacklist of known scam and drainer addresses.',
    )
  })
})

describe('review round 1', () => {
  it('describes increaseAllowance as an extra amount, not a ceiling', () => {
    const data = calldata('39509351', [SPENDER, 100n * ONE])
    const reason: Reason = { code: 'approval', severity: 'warn', message: 'x' }
    expect(explain(reason, tx({ data }))).toBe('This lets 0x1234…78ab spend an extra 100 USDT on top of any existing allowance from your wallet.')
    const out = withPlainEnglish(tx({ data }), result({ verdict: 'warn', score: 70, reasons: [reason] }))
    expect(out.summary).toBe('This lets 0x1234…78ab spend an extra 100 USDT on top of any existing allowance. Check it carefully before signing.')
    expect(out.summary).not.toMatch(/up to/)
    const unknown = calldata('39509351', [SPENDER, 5n])
    expect(explain(reason, tx({ to: RANDOM_TOKEN, data: unknown }))).toBe(
      'This lets 0x1234…78ab spend an extra 5 raw units of the token 0xabcd…1234 on top of any existing allowance from your wallet.',
    )
  })

  it('never shows an ERC-721 token ID as an amount when the token is unknown', () => {
    const reason: Reason = { code: 'transfer_from', severity: 'warn', message: 'x' }
    const nft = calldata('23b872dd', [USER, SPENDER, 1234n])
    expect(explain(reason, tx({ to: NFT, data: nft }))).toBe('This moves tokens (or an NFT) from your wallet to 0x1234…78ab.')
    expect(explain(reason, tx({ to: NFT, data: nft }))).not.toMatch(/1234 |raw units/)
    const huge = calldata('23b872dd', [DRAINER, SPENDER, 1n << 200n])
    const text = explain(reason, tx({ to: NFT, data: huge }))
    expect(text).toBe('This moves tokens (or an NFT) from 0xdddd…0bad to 0x1234…78ab using an approval that wallet gave earlier.')
    expect(text).not.toMatch(/unlimited|raw units/)
  })

  it('describes a DAI-style permit with allowed=false as a revoke', () => {
    const data = calldata('8fcbaf0c', [USER, SPENDER, 0n, 9999999999n, 0n, 27n, 1n, 2n])
    const reason: Reason = { code: 'permit', severity: 'warn', message: 'x' }
    expect(explain(reason, tx({ data }))).toBe('This signs a permit that removes the permission of 0x1234…78ab to spend your USDT.')
    const out = withPlainEnglish(tx({ data }), result({ verdict: 'warn', score: 70, reasons: [reason] }))
    expect(out.summary).toBe('This removes the permission of 0x1234…78ab to spend your USDT. Check it carefully before signing.')
    const granted = calldata('8fcbaf0c', [USER, SPENDER, 0n, 9999999999n, 1n, 27n, 1n, 2n])
    expect(explain(unlimitedApproval(56, SPENDER), tx({ data: granted }))).toBe('This gives 0x1234…78ab unlimited access to all your USDT, now and in the future.')
  })

  it('does not reassure about a known router when the unlimited approval is danger (dirty high bits)', () => {
    const dirty = '0x095ea7b3' + 'ff'.repeat(12) + PANCAKE_V2.slice(2) + word(MAX)
    const reason = decodeCalldata(tx({ data: dirty })).reasons[0]!
    expect(reason.code).toBe('unlimited_approval')
    expect(reason.severity).toBe('danger')
    const text = explain(reason, tx({ data: dirty }))
    expect(text).toBe('This gives PancakeSwap V2 Router (0x10ed…024e) unlimited access to all your USDT, now and in the future.')
    expect(text).not.toMatch(/well-known router|safer/)
  })
})

describe('token reputation codes', () => {
  it('covers honeypot, cannot_sell, high_tax and unknown_token', () => {
    expect(explain({ code: 'honeypot', severity: 'danger', message: `Token ${RANDOM_TOKEN} looks like a honeypot.` })).toBe(
      'The token 0xabcd…1234 looks like a honeypot: you may be able to buy it but not sell it.',
    )
    expect(explain({ code: 'cannot_sell', severity: 'danger', message: `Token ${BSC_USDT} may not be fully sellable.` })).toBe('USDT may not let you sell all of it.')
    expect(explain({ code: 'high_tax', severity: 'warn', message: `Token ${RANDOM_TOKEN} has a high sell tax (35%).` })).toBe('The token 0xabcd…1234 takes a 35% tax when you sell it.')
    expect(explain({ code: 'high_tax', severity: 'warn', message: `Token ${RANDOM_TOKEN}` })).toBe('The token 0xabcd…1234 takes a high tax when you sell it.')
    expect(explain({ code: 'unknown_token', severity: 'warn', message: `Token ${RANDOM_TOKEN} has no GoPlus record.` })).toBe(
      'GoPlus has no record of the token 0xabcd…1234, so it may be new or obscure.',
    )
  })

  const scan: [string, string, string][] = [
    ['NOT_A_CONTRACT', `${RANDOM_TOKEN} has no contract code on this chain, so it is not a token.`, '0xabcd…1234 has no contract code on this chain, so it is not a real token.'],
    ['TOKEN_HONEYPOT', 'GoPlus flags this token as a honeypot.', 'The token 0xabcd…1234 looks like a honeypot: you may not be able to sell it.'],
    ['TOKEN_REGISTRY_REPORTED', 'Custos registry has 3 honeypot report(s) on this token.', 'Custos users have reported the token 0xabcd…1234 as a honeypot 3 times.'],
    ['TOKEN_HIGH_SELL_TAX', 'Sell tax is 12%.', 'Selling the token 0xabcd…1234 costs a 12% tax.'],
    ['TOKEN_HIGH_BUY_TAX', 'Buy tax is 15%.', 'Buying the token 0xabcd…1234 costs a 15% tax.'],
    ['TOKEN_OWNER_CHANGE_BALANCE', 'x', "The owner of the token 0xabcd…1234 can change anyone's balance, including yours."],
    ['TOKEN_TAKE_BACK_OWNERSHIP', 'x', 'The owner of the token 0xabcd…1234 can take back control even after giving it up.'],
    ['TOKEN_HIDDEN_OWNER', 'x', 'The token 0xabcd…1234 has a hidden owner with special control over it.'],
    ['TOKEN_MINTABLE', 'x', 'The owner of the token 0xabcd…1234 can create new tokens, which can dilute what you hold.'],
    ['TOKEN_PAUSABLE', 'x', 'Transfers of the token 0xabcd…1234 can be paused, which could freeze your tokens.'],
    ['TOKEN_BLACKLIST', 'x', 'The token 0xabcd…1234 can block specific wallets from trading it.'],
    ['TOKEN_FEE_SETTER', 'x', 'The owner of the token 0xabcd…1234 can change its fees or trading limits at any time.'],
    ['TOKEN_UPGRADEABLE', 'x', 'The code of the token 0xabcd…1234 can be replaced by its admin, so its rules can change.'],
    ['TOKEN_OWNER_NOT_RENOUNCED', 'x', 'The token 0xabcd…1234 still has an owner who controls the contract.'],
    ['TOKEN_LOW_LIQUIDITY', 'Liquidity is about $4321. Selling may move the price hard.', 'The token 0xabcd…1234 has only about $4,321 of liquidity, so selling may move the price a lot.'],
    ['TOKEN_LP_UNLOCKED', 'Only 12.5% of liquidity is locked or burned, so it can be pulled.', 'Only 12.5% of the liquidity for the token 0xabcd…1234 is locked, so the rest can be pulled at any time.'],
    ['TOKEN_HOLDER_CONCENTRATION', 'The top 10 holders own 81% of supply.', 'The top 10 holders own 81% of the token 0xabcd…1234, so a few wallets could crash the price.'],
    ['TOKEN_DATA_PARTIAL', 'Scan is incomplete: GoPlus has no data.', 'Some data about the token 0xabcd…1234 could not be loaded (GoPlus has no data), so this scan is incomplete.'],
  ]

  it.each(scan)('explains %s in a GET /token report', (code, message, expected) => {
    const out = withTokenPlainEnglish({ chainId: 56, address: RANDOM_TOKEN, verdict: 'warn', reasons: [{ code, severity: 'warn', message }] })
    expect(out.reasons[0]!.explanation).toBe(expected)
  })

  it('reads the token from the "Token 0x…:" prefix inside POST /check', () => {
    expect(explain({ code: 'TOKEN_MINTABLE', severity: 'warn', message: `Token ${BSC_USDT}: New supply can be minted.` })).toBe(
      'The owner of USDT can create new tokens, which can dilute what you hold.',
    )
  })

  it('falls back when numbers are missing', () => {
    const out = withTokenPlainEnglish({ chainId: 56, address: RANDOM_TOKEN, verdict: 'warn', reasons: [
      { code: 'TOKEN_HIGH_SELL_TAX', severity: 'warn', message: 'odd' },
      { code: 'TOKEN_LOW_LIQUIDITY', severity: 'warn', message: 'odd' },
      { code: 'TOKEN_REGISTRY_REPORTED', severity: 'warn', message: 'odd' },
    ] })
    expect(out.reasons.map((r) => r.explanation)).toEqual([
      'Selling the token 0xabcd…1234 costs a high tax.',
      'The token 0xabcd…1234 has very little liquidity, so selling may move the price a lot.',
      'Custos users have reported the token 0xabcd…1234.',
    ])
  })

  it('summarizes a token report', () => {
    expect(withTokenPlainEnglish({ chainId: 56, address: BSC_USDT, verdict: 'safe', reasons: [] }).summary).toBe('No risk signals were found for USDT.')
    const danger = withTokenPlainEnglish({ chainId: 56, address: RANDOM_TOKEN, verdict: 'danger', reasons: [
      { code: 'TOKEN_MINTABLE', severity: 'warn', message: 'x' },
      { code: 'TOKEN_HONEYPOT', severity: 'danger', message: 'x' },
    ] })
    expect(danger.summary).toBe('Avoid the token 0xabcd…1234. The token 0xabcd…1234 looks like a honeypot: you may not be able to sell it (1 more finding).')
    expect(danger.verdict).toBe('danger')
  })
})

describe('policy codes', () => {
  it('covers every policy reason', () => {
    expect(explain({ code: 'POLICY_UNAVAILABLE', severity: 'warn', message: 'The spending policy could not be read, so it was not enforced.' })).toContain('spending policy could not be read')
    expect(explain({ code: 'POLICY_UNAVAILABLE', severity: 'warn', message: 'The daily spend total could not be read, so the daily cap was not enforced.' })).toContain('daily cap was not enforced')
    expect(explain({ code: 'POLICY_BLOCKLISTED', severity: 'danger', message: `Blocked by your policy: ${DRAINER}.` })).toBe('Your policy blocks 0xdddd…0bad, which this transaction touches.')
    expect(explain({ code: 'POLICY_NOT_ALLOWLISTED', severity: 'danger', message: `Not on your allowlist: ${DRAINER}, ${SPENDER}.` })).toBe('0xdddd…0bad and 0x1234…78ab are not on your policy allowlist.')
    expect(explain({ code: 'POLICY_NOT_ALLOWLISTED', severity: 'danger', message: `Not on your allowlist: ${DRAINER}.` })).toBe('0xdddd…0bad is not on your policy allowlist.')
    expect(explain({ code: 'POLICY_UNVERIFIED_CALLDATA', severity: 'danger', message: '' })).toContain('cannot decode')
    expect(explain({ code: 'POLICY_MAX_VALUE', severity: 'danger', message: `Value ${2n * ONE} wei is above your per-transaction limit of ${ONE} wei.` })).toBe(
      'This sends 2 BNB, above your per-transaction limit of 1 BNB.',
    )
    expect(explain({ code: 'POLICY_UNLIMITED_APPROVAL', severity: 'danger', message: '' })).toContain('unlimited approvals')
    expect(explain({ code: 'POLICY_DAILY_CAP', severity: 'danger', message: `This would bring the last 24 hours to ${3n * ONE} wei, above your daily cap of ${2n * ONE} wei.` })).toBe(
      'This would bring your spending in the last 24 hours to 3 BNB, above your daily cap of 2 BNB.',
    )
    expect(explain({ code: 'POLICY_DAILY_CAP', severity: 'danger', message: '' })).toBe('This would go over your daily spending cap.')
  })

  it('falls back to the rule message for an unknown code', () => {
    expect(explain({ code: 'SOMETHING_NEW', severity: 'warn', message: 'A new rule fired.\nSecond line.' })).toBe('A new rule fired. Second line.')
    expect(explain({ code: 'SOMETHING_NEW', severity: 'warn', message: '' })).toBe('Custos found a signal on this transaction.')
  })
})

describe('summary', () => {
  it('leads with the action and blocks an unlimited approval', () => {
    const t = tx({ data: approve(SPENDER, MAX) })
    const out = withPlainEnglish(t, result({ verdict: 'danger', score: 30, reasons: [unlimitedApproval(56, SPENDER)] }))
    expect(out.summary).toBe('This gives 0x1234…78ab unlimited access to all your USDT. Custos returns a danger verdict.')
  })

  it('names a flagged recipient once and adds the next finding', () => {
    const t = tx({ to: DRAINER, value: 5n * 10n ** 17n })
    const reasons: Reason[] = [
      valueToEoa(DRAINER),
      { code: 'scam_blacklist', severity: 'danger', message: `Address ${DRAINER} is on the ScamSniffer blacklist.` },
      providerReason('Honeypot'),
    ]
    const out = withPlainEnglish(t, result({ verdict: 'danger', score: 30, reasons }))
    expect(out.summary).toBe('This sends 0.5 BNB to 0xdddd…0bad, an address on a scam blacklist. Custos returns a danger verdict.')
    expect(out.reasons.map((r) => typeof r.explanation)).toEqual(['string', 'string', 'string'])
  })

  it('warns with the top uncovered finding and a count', () => {
    const t = tx({ to: SPENDER, data: '0xdeadbeef' })
    const reasons: Reason[] = [
      { code: 'trace_unavailable', severity: 'warn', message: '' },
      { code: 'unknown_calldata', severity: 'warn', message: '' },
    ]
    const out = withPlainEnglish(t, result({ verdict: 'warn', score: 70, reasons }))
    expect(out.summary).toBe('This calls 0x1234…78ab. Check it carefully before signing. Custos could not simulate this transaction, so it cannot show exactly which tokens would move (1 more finding).')
  })

  it('describes a plain ERC-20 transfer and notes incomplete coverage', () => {
    const data = calldata('a9059cbb', [SPENDER, 100n * ONE])
    const out = withPlainEnglish(tx({ data }), result({ verdict: 'warn', complete: false, score: 85 }))
    expect(out.summary).toBe('This sends 100 USDT to 0x1234…78ab. Check it carefully before signing. Some safety checks did not finish, so this result is incomplete.')
  })

  it('says safe plainly', () => {
    const out = withPlainEnglish(tx({ to: SPENDER, value: ONE }), result())
    expect(out.summary).toBe('This sends 1 BNB to 0x1234…78ab. No risk signals were found.')
  })

  it('covers NFT operator approvals and multiple recipients', () => {
    const all = calldata('a22cb465', [SPENDER, 1n])
    expect(withPlainEnglish(tx({ to: NFT, data: all }), result({ verdict: 'danger', reasons: [{ code: 'approval_for_all', severity: 'danger', message: 'x' }] })).summary).toBe(
      'This gives 0x1234…78ab control of every NFT you own in the collection 0x9999…9999. Custos returns a danger verdict.',
    )
    const r = result({}, [], [
      { asset: BSC_USDT, from: USER, to: SPENDER, amount: ONE.toString() },
      { asset: BSC_USDT, from: USER, to: DRAINER, amount: ONE.toString() },
      { asset: BSC_USDT, from: SPENDER, to: USER, amount: ONE.toString() },
    ])
    expect(withPlainEnglish(tx({ to: '0x2222222222222222222222222222222222222222', data: '0xdeadbeef' }), r).summary).toBe(
      'This sends 1 USDT to 0x1234…78ab and moves assets to 1 other address. No risk signals were found.',
    )
  })

  it('is one line and never changes the verdict, score or reasons', () => {
    const reasons: Reason[] = [{ code: 'reverted', severity: 'warn', message: 'Simulation reverted.' }]
    const base = result({ verdict: 'warn', score: 85, reasons, simulation: { mode: 'trace', success: false, revertReason: 'a\nb\r\nc', assetChanges: [], approvals: [] } })
    const out = withPlainEnglish(tx(), base)
    expect(out.verdict).toBe('warn')
    expect(out.score).toBe(85)
    expect(out.explanation).toBe(base.explanation)
    expect(out.reasons.map(({ code, severity, message }) => ({ code, severity, message }))).toEqual(reasons)
    expect(out.summary).not.toMatch(/[\r\n]/)
    for (const reason of out.reasons) expect(reason.explanation).not.toMatch(/[\r\n]/)
    expect(base.reasons[0]).not.toHaveProperty('explanation')
  })

  it('ignores simulated approvals made by other contracts (router to pool)', () => {
    const router = '0x2222222222222222222222222222222222222222'
    const internal: Approval = { token: BSC_USDT, owner: router, spender: SPENDER, amount: MAX.toString(), operator: false, unlimited: true }
    const r = result({}, [internal], [{ asset: BSC_USDT, from: USER, to: router, amount: ONE.toString() }])
    expect(withPlainEnglish(tx({ to: router, data: '0xdeadbeef' }), r).summary).toBe('This sends 1 USDT to 0x2222…2222. No risk signals were found.')
  })

  it('still reports a flag on a recipient the summary does not name', () => {
    const r = result({
      verdict: 'danger',
      reasons: [{ code: 'scam_blacklist', severity: 'danger', message: `Address ${DRAINER} is on the ScamSniffer blacklist.` }],
    }, [], [
      { asset: BSC_USDT, from: USER, to: SPENDER, amount: ONE.toString() },
      { asset: BSC_USDT, from: USER, to: DRAINER, amount: ONE.toString() },
    ])
    expect(withPlainEnglish(tx({ to: '0x2222222222222222222222222222222222222222', data: '0xdeadbeef' }), r).summary).toBe(
      'This sends 1 USDT to 0x1234…78ab and moves assets to 1 other address. Custos returns a danger verdict. 0xdddd…0bad is on the ScamSniffer blacklist of known scam and drainer addresses.',
    )
  })

  it('survives a malformed result', () => {
    const broken = { ...result(), simulation: undefined } as unknown as CheckResponse
    const out = withPlainEnglish(tx({ to: SPENDER }), broken)
    expect(typeof out.summary).toBe('string')
    expect(summarizeCheck('safe', true, [], checkContext(tx(), { reasons: [], simulation: undefined as never }))).toBe('This sends an empty transaction to 0x55d3…7955. No risk signals were found.')
  })
})

describe('coverage', () => {
  // Every reason code POST /check and GET /token can emit. None may fall through to the raw message.
  const CODES = [
    'unlimited_approval', 'unlimited_approval_known', 'approval', 'permit', 'permit2', 'approval_for_all', 'transfer_from',
    'value_to_eoa', 'value_to_unverified', 'eoa_delegated', 'approval_to_eoa', 'trace_unavailable', 'value_unsimulated',
    'unknown_calldata', 'reverted', 'nested_revert', 'provider_failed', 'unsupported_on_testnet', 'token_data_unavailable', 'registry_unsupported',
    'registry_unconfigured', 'registry_reports', 'honeypot', 'cannot_sell', 'high_tax', 'unknown_token', 'address_malicious',
    'scam_blacklist', 'NOT_A_CONTRACT', 'TOKEN_HONEYPOT', 'TOKEN_REGISTRY_REPORTED', 'TOKEN_HIGH_SELL_TAX', 'TOKEN_HIGH_BUY_TAX',
    'TOKEN_OWNER_CHANGE_BALANCE', 'TOKEN_TAKE_BACK_OWNERSHIP', 'TOKEN_HIDDEN_OWNER', 'TOKEN_MINTABLE', 'TOKEN_PAUSABLE',
    'TOKEN_BLACKLIST', 'TOKEN_FEE_SETTER', 'TOKEN_UPGRADEABLE', 'TOKEN_OWNER_NOT_RENOUNCED', 'TOKEN_LOW_LIQUIDITY',
    'TOKEN_LP_UNLOCKED', 'TOKEN_HOLDER_CONCENTRATION', 'TOKEN_DATA_PARTIAL', 'POLICY_UNAVAILABLE', 'POLICY_BLOCKLISTED',
    'POLICY_NOT_ALLOWLISTED', 'POLICY_UNVERIFIED_CALLDATA', 'POLICY_MAX_VALUE', 'POLICY_UNLIMITED_APPROVAL', 'POLICY_DAILY_CAP',
  ]

  it.each(CODES)('has a template for %s, even with no data', (code) => {
    const text = explain({ code, severity: 'warn', message: 'zzz' })
    expect(text).not.toBe('zzz')
    expect(text).toMatch(/^[A-Z0-9].*\.$/)
    expect(text).not.toMatch(/undefined|null|NaN/)
  })

  it('keeps a per-reason explanation on the fallback path', () => {
    const badTx = { ...tx(), from: undefined } as unknown as Tx
    const out = withPlainEnglish(badTx, result({ verdict: 'warn', reasons: [{ code: 'x', severity: 'warn', message: 'Raw\nmessage.' }] }))
    expect(out.summary).toBe('Verdict: warn.')
    expect(out.reasons[0]!.explanation).toBe('Raw message.')
  })
})

describe('token metadata on Ethereum, Arbitrum One and Polygon', () => {
  it('names the blue chips with their real decimals', () => {
    const cases: Array<[ChainId, string, string, number]> = [
      [1, '0xdAC17F958D2ee523a2206206994597C13D831ec7', 'USDT', 6],
      [1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 'USDC', 6],
      [1, '0x6B175474E89094C44Da98b954EedeAC495271d0F', 'DAI', 18],
      [1, '0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', 'WETH', 18],
      [42161, '0xFd086bC7CD5C481DCC9C85ebE478A1C0b69FCbb9', 'USDT', 6],
      [42161, '0xaf88d065e77c8cC2239327C5EDb3A432268e5831', 'USDC', 6],
      [42161, '0xFF970A61A04b1cA14834A43f5dE4533eBDDB5CC8', 'USDC.e', 6],
      [42161, '0x82aF49447D8a07e3bd95BD0d56f35241523fBab1', 'WETH', 18],
      [137, '0xc2132D05D31c914a87C6611C10748AEb04B58e8F', 'USDT', 6],
      [137, '0x3c499c542cEF5E3811e1192ce70d8cC03d5c3359', 'USDC', 6],
      [137, '0x2791Bca1f2de4661ED88A30C99A7a9449Aa84174', 'USDC.e', 6],
      [137, '0x7ceB23fD6bC0adD59E62ac25578270cFf1b9f619', 'WETH', 18],
      [137, '0x0d500B1d8E8eF31E21C99d1Db9A6444d3ADf1270', 'WPOL', 18],
      [5042, '0x3600000000000000000000000000000000000000', 'USDC', 6],
      [5042, '0xbEf5f6d51CB62b58e6A8f77868681825C6fe21c1', 'EURC', 6],
      [5042, '0x171A4217b86A807A64eB94757Db6849fb4bDbAA0', 'cirBTC', 8],
      [5042, '0x128cC466B61f542da60c70e3aA11c10e19B84EDB', 'WETH', 18],
      [99901, '0xbA876237B0F021A6c6D852d6c26E107997cC5E81', 'WHYPE', 18],
      [99901, '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', 'USDC', 6],
      [4663, '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73', 'WETH', 18],
      [4663, '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', 'USDG', 6],
      [999, '0x5555555555555555555555555555555555555555', 'WHYPE', 18],
      [999, '0xb88339CB7199b77E23DB6E890353E22632Ba630f', 'USDC', 6],
      [43114, '0xB31f66AA3C1e785363F0875A1B74E27b85FD66c7', 'WAVAX', 18],
      [43114, '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', 'USDC', 6],
      [43114, '0x9702230A8Ea53601f5cD2dc00fDBc13d4dF4A8c7', 'USDT', 6],
      [10, '0x4200000000000000000000000000000000000006', 'WETH', 18],
      [10, '0x0b2C639c533813f4Aa9D7837CAf62653d097Ff85', 'USDC', 6],
      [10, '0x94b008aA00579c1307B0EF2c499aD98a8ce58e58', 'USDT', 6],
      [480, '0x4200000000000000000000000000000000000006', 'WETH', 18],
      [480, '0x79A02482A880bCE3F13e09Da970dC34db4CD24d1', 'USDC', 6],
    ]
    for (const [chainId, address, symbol, decimals] of cases) {
      expect(tokenMeta(chainId, address), `${chainId} ${symbol}`).toEqual({ symbol, decimals })
    }
    expect(formatTokenAmount(1, '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48', 2_500_000n)).toBe('2.5 USDC')
    // The BSC USDT address means nothing on Ethereum.
    expect(tokenMeta(1, '0x55d398326f99059ff775485246999027b3197955')).toBeNull()
    // Arc: native USDC is 18 decimals natively, but its ERC-20 interface uses 6. Testnet EURC/cirBTC are unknown.
    expect(formatNative(5042, 10n ** 18n)).toBe('1 USDC')
    expect(formatTokenAmount(5042, '0x3600000000000000000000000000000000000000', 1_000_000n)).toBe('1 USDC')
    expect(tokenMeta(5042, '0x89b50855aa3be2f677cd6303cec089b5f319d72a')).toBeNull()
    expect(formatNative(99901, 10n ** 18n)).toBe('1 HYPE')
    expect(formatTokenAmount(99901, '0xb47c4C8F73F009CC0C0d3f92B388d13E293F0B65', 2_500_000n)).toBe('2.5 USDC')
    expect(formatNative(4663, 10n ** 18n)).toBe('1 ETH')
    expect(formatNative(999, 10n ** 18n)).toBe('1 HYPE')
    expect(formatNative(43114, 10n ** 18n)).toBe('1 AVAX')
    expect(formatNative(10, 10n ** 18n)).toBe('1 ETH')
    expect(formatNative(480, 10n ** 18n)).toBe('1 ETH')
    expect(formatTokenAmount(43114, '0xB97EF9Ef8734C71904D8002F8b6Bc66Dd9c48a6E', 2_500_000n)).toBe('2.5 USDC')
    expect(formatTokenAmount(4663, '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168', 2_500_000n)).toBe('2.5 USDG')
  })

  it('names the native coin ETH on 1 and 42161 and POL on 137', () => {
    expect(formatNative(1, 10n ** 18n)).toBe('1 ETH')
    expect(formatNative(42161, 10n ** 18n)).toBe('1 ETH')
    expect(formatNative(137, 10n ** 18n)).toBe('1 POL')
  })
})

