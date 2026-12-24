import type { Authorization, ChainId, Reason } from '../types'

export type SignatureKind =
  | 'erc2612_permit'
  | 'dai_permit'
  | 'nft_permit'
  | 'nft_permit_for_all'
  | 'permit2_single'
  | 'permit2_batch'
  | 'permit2_transfer'
  | 'permit2_batch_transfer'
  | 'erc3009_transfer'
  | 'seaport_order'
  | 'unrecognized_typed_data'
  | 'login'
  | 'text'
  | 'hash'
  | 'raw_transaction'
  | 'eip7702_authorization'
  | 'unreadable'

export interface Expiry {
  /** Unix seconds as signed. */
  unix: string
  /** Null when the time is past the year 9999. */
  iso: string | null
  expired: boolean
  /** The signer set no real limit. */
  never: boolean
}

/** One token (or NFT collection) this signature lets `spender` move. */
export interface Permission {
  token: string
  tokenSymbol?: string
  /** Whose tokens. Null when the signed data does not name the owner and the caller did not either. */
  owner: string | null
  spender: string
  spenderName?: string
  /** Raw units. Null when the signature does not carry an amount (an NFT, or an on or off switch). */
  amount: string | null
  /** "100 USDC", "an unlimited amount of USDC", or raw units when the decimals are not known. */
  amountText: string | null
  unlimited: boolean
  /** Control of a whole NFT collection. */
  operator: boolean
  tokenId?: string
  /** Permit2 allowances: when the allowance itself ends. The deadline is separate. */
  expiration?: Expiry
}

export interface OrderSummary {
  gives: string[]
  receives: string[]
}

export interface SignatureDomain {
  name: string | null
  version: string | null
  chainId: string | null
  verifyingContract: string | null
}

/** `signature` in the response: what the request would authorize. It never holds a signature. */
export interface SignatureDetails {
  method: string
  kind: SignatureKind
  /** False when Custos could not tell what this signature authorizes. */
  recognized: boolean
  primaryType?: string
  domain?: SignatureDomain
  permissions: Permission[]
  /** When the signature itself stops being usable. */
  deadline: Expiry | null
  order?: OrderSummary
  /** Message requests: the start of the text, as sent by the app. It is untrusted. */
  text?: string
  textTruncated?: boolean
  /** EIP-7702: the code the wallet would run, and whether this takes a delegation away instead. In a message it only says what the payload names. */
  authorization?: Authorization & { revokes: boolean }
}

export interface Analysis {
  details: SignatureDetails
  /** What the signature does, as a sentence without its final period. */
  action: string
  reasons: Reason[]
  /** The chain the signed data is valid on: the domain's chain when Custos covers it. */
  chainId: ChainId
  owner: string | null
  tokens: string[]
  spenders: string[]
  /** Every address to look up: spenders, the verifying contract, and whatever unknown typed data names. */
  addresses: string[]
  /** Look up whether the spenders are plain wallets. */
  checkCode: boolean
  /** Something could not be decoded or checked, so the result is incomplete and never safe. */
  gap: boolean
  /** The EIP-7702 authorization to look up. */
  authorization?: Authorization
}
