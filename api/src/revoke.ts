import { isAddress, padAddress } from './abi'
import { HttpError } from './http'
import type { ChainId } from './types'

/**
 * Revoke transaction builders. Pure: no network, no keys, no signing. Every result is an UNSIGNED
 * transaction object. The owner reviews and signs each one in their own wallet.
 *
 *   ERC-20            approve(spender, 0)               0x095ea7b3
 *   ERC-721 / 1155    setApprovalForAll(operator, false) 0xa22cb465
 *   ERC-721 one token approve(0x0, tokenId)             0x095ea7b3
 */
export const APPROVE_SELECTOR = '0x095ea7b3'
export const SET_APPROVAL_FOR_ALL_SELECTOR = '0xa22cb465'
const ZERO_WORD = '0'.repeat(64)

export type ApprovalKind = 'erc20' | 'erc721' | 'erc1155'

export interface RevokeTx {
  to: string
  data: string
  value: '0x0'
  chainId: ChainId
}

export interface RevokeItem {
  kind: ApprovalKind
  token: string
  spender: string
  /** ERC-721 only: a single-token approval. Decimal string. The revoke is approve(0x0, tokenId). */
  tokenId?: string
}

/** approve(spender, 0) on an ERC-20 token. */
export function erc20RevokeData(spender: string): string {
  return APPROVE_SELECTOR + padAddress(spender) + ZERO_WORD
}

/** setApprovalForAll(operator, false) on an ERC-721 or ERC-1155 contract. */
export function nftRevokeData(operator: string): string {
  return SET_APPROVAL_FOR_ALL_SELECTOR + padAddress(operator) + ZERO_WORD
}

/** approve(address(0), tokenId) on an ERC-721 contract: clears the approval of one token. */
export function erc721TokenRevokeData(tokenId: string): string {
  return APPROVE_SELECTOR + ZERO_WORD + BigInt(tokenId).toString(16).padStart(64, '0')
}

export function buildRevokeTx(chainId: ChainId, item: RevokeItem): RevokeTx {
  if (!isAddress(item.token) || !isAddress(item.spender)) throw new HttpError(400, 'token and spender must be 20-byte hex addresses.')
  const data =
    item.kind === 'erc20'
      ? erc20RevokeData(item.spender)
      : item.kind === 'erc721' && item.tokenId !== undefined
        ? erc721TokenRevokeData(item.tokenId)
        : nftRevokeData(item.spender)
  return { to: item.token.toLowerCase(), data, value: '0x0', chainId }
}

const KINDS = new Set<string>(['erc20', 'erc721', 'erc1155'])
export const MAX_REVOKE_ITEMS = 50

/** Parses the `items` array of POST /approvals/revoke. Throws HttpError(400). */
export function parseRevokeItems(value: unknown): RevokeItem[] {
  if (!Array.isArray(value) || value.length === 0) throw new HttpError(400, 'items must be a non-empty array, "all-risky", or "all".')
  if (value.length > MAX_REVOKE_ITEMS) throw new HttpError(400, `items holds at most ${MAX_REVOKE_ITEMS} entries.`)
  return value.map((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw new HttpError(400, 'Each item must be an object.')
    const { token, spender, kind, tokenId } = entry as Record<string, unknown>
    if (typeof kind !== 'string' || !KINDS.has(kind)) throw new HttpError(400, 'kind must be erc20, erc721, or erc1155.')
    if (typeof token !== 'string' || !isAddress(token)) throw new HttpError(400, 'token must be a 20-byte hex address.')
    if (typeof spender !== 'string' || !isAddress(spender)) throw new HttpError(400, 'spender must be a 20-byte hex address.')
    const parsed: RevokeItem = { kind: kind as ApprovalKind, token: token.toLowerCase(), spender: spender.toLowerCase() }
    if (tokenId !== undefined) {
      if (kind !== 'erc721') throw new HttpError(400, 'tokenId is only valid for erc721.')
      if (typeof tokenId !== 'string' || !/^\d{1,78}$/.test(tokenId) || BigInt(tokenId) >= 1n << 256n) {
        throw new HttpError(400, 'tokenId must be a decimal string below 2^256.')
      }
      parsed.tokenId = BigInt(tokenId).toString()
    }
    return parsed
  })
}

/** The kill switch: one unsigned revoke per risky (high or medium) approval, in list order. */
export function killSwitch(
  chainId: ChainId,
  approvals: Array<RevokeItem & { risk: 'high' | 'medium' | 'low' }>,
): { txs: RevokeTx[]; count: number; note: string } {
  const txs = approvals.filter((item) => item.risk !== 'low').map((item) => buildRevokeTx(chainId, item))
  return {
    txs,
    count: txs.length,
    note: UNSIGNED_NOTE,
  }
}

const UNSIGNED_NOTE = 'Unsigned transactions. Custos never signs or sends. The owner must review and sign each one in their own wallet.'

/** One unsigned revoke per listed approval, whatever its risk. Owners can revoke any approval, not only risky ones. */
export function allRevokes(chainId: ChainId, approvals: RevokeItem[]): { txs: RevokeTx[]; count: number; note: string } {
  const txs = approvals.map((item) => buildRevokeTx(chainId, item))
  return {
    txs,
    count: txs.length,
    note: UNSIGNED_NOTE,
  }
}
