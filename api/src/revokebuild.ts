import type { NonEvmChain } from './policychain'
import { base58Decode, base64Encode } from './solana/bytes'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './solana/programs'
import { issuerOf, codeOf, hasValidCode } from './stellar/assets'
import { decodeKey, keyBytes } from './stellar/strkey'
import { concat, write } from './stellar/xdr'
import { Builder, toBase64, toBoc } from './ton/cell'
import { addressBytes, bytesToHex, evmHex, hexBytes, sha256 } from './tron/address'
import { tronToken } from './tron/tokens'

/**
 * Unsigned revoke transactions for the chains that are not EVM ones. Pure: no network, no keys, no signing, and no import
 * from the Worker, because the website bundles it. The page builds each transaction again from the row the user sees and the
 * few network values of the API (a block hash, a sequence number), and refuses to ask the wallet when the two differ.
 */

/** What takes one permission away, without anything that goes stale. */
export type ChainRevoke =
  /** SPL Token `Revoke` (5) on a token account: it has no delegate afterwards. */
  | { type: 'solana_revoke'; owner: string; source: string; program: string }
  /** approve(spender, 0) on a TRC-20 token. */
  | { type: 'tron_approve_zero'; owner: string; token: string; spender: string }
  /** DeleteKey. Only ever for a function call key. */
  | { type: 'near_delete_key'; account: string; publicKey: string }
  /** ChangeTrust with the limit 0, which removes an empty trustline. */
  | { type: 'stellar_remove_trustline'; source: string; asset: string }
  /** SetOptions with a signer weight of 0, which removes the signer. */
  | { type: 'stellar_remove_signer'; source: string; signer: string }
  /** approve(spender, 0) on a Starknet ERC-20, with the name the token has for it. */
  | { type: 'starknet_approve_zero'; owner: string; token: string; spender: string }
  | { type: 'starknet_remove_operator'; owner: string; collection: string; operator: string; entrypoint: 'set_approval_for_all' | 'setApprovalForAll' }
  /** 0x2::allowance::revoke, which deletes the allowance and its cap. */
  | { type: 'sui_revoke_allowance'; owner: string; cap: string; allowance: string; fundsType: string }
  /** Removes a plugin (wallet v4) or an extension (wallet v5). */
  | { type: 'ton_remove_plugin' | 'ton_remove_extension'; wallet: string; helper: string }

/** Values only the network knows, read right before signing. */
export interface RevokeParams {
  /** Solana. */
  blockhash?: string
  /** Tron. Milliseconds, and sun for the fee limit. */
  refBlockBytes?: string
  refBlockHash?: string
  timestamp?: number
  expiration?: number
  feeLimit?: number
  /** Stellar: the last used sequence number, the largest fee in stroops, and Unix seconds. */
  sequence?: string
  fee?: number
  /** Stellar and TON. */
  validUntil?: number
  /** TON. */
  seqno?: number
  walletId?: number
}

export interface TronTransactionJson {
  visible: false
  txID: string
  raw_data: Record<string, unknown>
  raw_data_hex: string
}

export type ChainRevokeTx =
  | { chain: 'solana'; /** Base64 of the unsigned legacy transaction. */ transaction: string }
  | { chain: 'tron'; transaction: TronTransactionJson }
  | { chain: 'near'; transaction: { signerId: string; receiverId: string; actions: { type: 'DeleteKey'; params: { publicKey: string } }[] } }
  | { chain: 'stellar'; /** Base64 XDR of the unsigned envelope. */ transaction: string; networkPassphrase: string }
  | { chain: 'starknet'; calls: { contract_address: string; entry_point: string; calldata: string[] }[] }
  | { chain: 'sui'; /** Transaction data v2 as JSON. The wallet adds gas and object versions. */ transaction: string }
  /** What the wallet key signs: the base64 BOC of the request without its signature, and the hash to sign as hex. */
  | { chain: 'ton'; body: string; hash: string }

export const CHAIN_OF: Readonly<Record<ChainRevoke['type'], NonEvmChain>> = {
  solana_revoke: 'solana', tron_approve_zero: 'tron', near_delete_key: 'near', stellar_remove_trustline: 'stellar', stellar_remove_signer: 'stellar',
  starknet_approve_zero: 'starknet', starknet_remove_operator: 'starknet', sui_revoke_allowance: 'sui', ton_remove_plugin: 'ton', ton_remove_extension: 'ton',
}

/** Sun. An approve costs far less, and what is not used is not taken. The code of USDT can cost extra energy when it is busy. */
const TRON_FEE = 100_000_000
/**
 * For a token Custos does not know. Its contract is untrusted and can burn all of the limit, whatever an estimate says. At 100
 * sun per unit this pays for 200,000 energy, and an ordinary approve needs 10,000 to 30,000.
 */
const TRON_FEE_UNKNOWN = 20_000_000

/** The most that taking away an allowance on this token may cost. The page checks the same limit. */
export const tronFeeLimit = (token: string): number => (tronToken(token) ? TRON_FEE : TRON_FEE_UNKNOWN)

const PASSPHRASE = 'Public Global Stellar Network ; September 2015'

function need<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`The revoke needs ${name}.`)
  return value
}

export function buildChainRevoke(revoke: ChainRevoke, params: RevokeParams = {}): ChainRevokeTx {
  switch (revoke.type) {
    case 'solana_revoke': return { chain: 'solana', transaction: solanaRevoke(revoke, need(params.blockhash, 'a block hash')) }
    case 'tron_approve_zero': return { chain: 'tron', transaction: tronRevoke(revoke, params) }
    case 'near_delete_key': return { chain: 'near', transaction: { signerId: revoke.account, receiverId: revoke.account, actions: [{ type: 'DeleteKey', params: { publicKey: revoke.publicKey } }] } }
    case 'stellar_remove_trustline':
    case 'stellar_remove_signer': return { chain: 'stellar', transaction: stellarRevoke(revoke, params), networkPassphrase: PASSPHRASE }
    case 'starknet_approve_zero': return { chain: 'starknet', calls: [{ contract_address: revoke.token, entry_point: 'approve', calldata: [revoke.spender, '0x0', '0x0'] }] }
    case 'starknet_remove_operator': return { chain: 'starknet', calls: [{ contract_address: revoke.collection, entry_point: revoke.entrypoint, calldata: [revoke.operator, '0x0'] }] }
    case 'sui_revoke_allowance': return { chain: 'sui', transaction: suiRevoke(revoke) }
    case 'ton_remove_plugin':
    case 'ton_remove_extension': return tonRevoke(revoke, params)
  }
}

function key32(address: string): Uint8Array {
  const bytes = base58Decode(address)
  if (bytes?.length !== 32) throw new Error('A Solana address is not valid.')
  return bytes
}

/** One signature slot, header [1, 0, 1], the keys owner, token account and program, and one instruction: Revoke [account, owner]. */
function solanaRevoke({ owner, source, program }: Extract<ChainRevoke, { type: 'solana_revoke' }>, blockhash: string): string {
  if (program !== TOKEN_PROGRAM && program !== TOKEN_2022_PROGRAM) throw new Error('This is not a token program.')
  if (owner === source) throw new Error('The token account cannot be the wallet itself.')
  return base64Encode(concat(
    Uint8Array.of(1), new Uint8Array(64), Uint8Array.of(1, 0, 1, 3), key32(owner), key32(source), key32(program), key32(blockhash),
    Uint8Array.of(1, 2, 2, 1, 0, 1, 5),
  ))
}

function varint(value: number | bigint): Uint8Array {
  const out: number[] = []
  for (let rest = BigInt(value); ; rest >>= 7n) {
    out.push(Number(rest & 127n) | (rest > 127n ? 128 : 0))
    if (rest < 128n) return Uint8Array.from(out)
  }
}
const bytesField = (no: number, value: Uint8Array) => concat(varint((no << 3) | 2), varint(value.length), value)
const intField = (no: number, value: number) => concat(varint(no << 3), varint(value))
const TRIGGER = 'type.googleapis.com/protocol.TriggerSmartContract'
const TRIGGER_NO = 31

/** Transaction.raw of Tron with one TriggerSmartContract, in the field order of java-tron, so that a node gives the same bytes. */
function tronRevoke({ owner, token, spender }: Extract<ChainRevoke, { type: 'tron_approve_zero' }>, params: RevokeParams): TronTransactionJson {
  const [from, contract] = [addressBytes(owner), addressBytes(token)]
  if (!from || !contract || !addressBytes(spender)) throw new Error('A Tron address is not valid.')
  const data = `095ea7b3${evmHex(spender).slice(2).padStart(64, '0')}${'0'.repeat(64)}`
  const [refBytes, refHash] = [need(params.refBlockBytes, 'a block'), need(params.refBlockHash, 'a block')]
  const [timestamp, expiration, feeLimit] = [need(params.timestamp, 'a time'), need(params.expiration, 'a time'), need(params.feeLimit, 'a fee limit')]
  if (!/^[0-9a-f]{4}$/.test(refBytes) || !/^[0-9a-f]{16}$/.test(refHash)) throw new Error('The block reference is not valid.')
  if (![timestamp, expiration, feeLimit].every((value) => Number.isSafeInteger(value) && value > 0)) throw new Error('A number is not valid.')
  const call = concat(bytesField(1, from), bytesField(2, contract), bytesField(4, hexBytes(data)!))
  const any = concat(bytesField(1, new TextEncoder().encode(TRIGGER)), bytesField(2, call))
  const raw = concat(
    bytesField(1, hexBytes(refBytes)!), bytesField(4, hexBytes(refHash)!), intField(8, expiration),
    bytesField(11, concat(intField(1, TRIGGER_NO), bytesField(2, any))), intField(14, timestamp), intField(18, feeLimit),
  )
  return {
    visible: false,
    txID: bytesToHex(sha256(raw)),
    raw_data: {
      contract: [{ parameter: { value: { data, owner_address: bytesToHex(from), contract_address: bytesToHex(contract) }, type_url: TRIGGER }, type: 'TriggerSmartContract' }],
      ref_block_bytes: refBytes, ref_block_hash: refHash, expiration, fee_limit: feeLimit, timestamp,
    },
    raw_data_hex: bytesToHex(raw),
  }
}

const u64 = (value: bigint): Uint8Array => concat(write.u32(Number(value >> 32n)), write.u32(Number(value & 0xffff_ffffn)))
const NONE = write.u32(0)
/** The signer kinds a removal can name, by the letter of the key. A signed payload (P) is left out. */
const SIGNER_KIND: Readonly<Record<string, number>> = { G: 0, T: 1, X: 2 }

function accountXdr(id: string): Uint8Array {
  if (decodeKey(id)?.kind !== 'G') throw new Error('A Stellar account is not valid.')
  return concat(NONE, keyBytes(id))
}

function stellarOperation(revoke: Extract<ChainRevoke, { type: 'stellar_remove_trustline' | 'stellar_remove_signer' }>): Uint8Array {
  if (revoke.type === 'stellar_remove_trustline') {
    const issuer = issuerOf(revoke.asset)
    if (issuer === null || !hasValidCode(revoke.asset)) throw new Error('This is not an asset with a trustline.')
    const code = new TextEncoder().encode(codeOf(revoke.asset))
    const padded = new Uint8Array(code.length <= 4 ? 4 : 12)
    padded.set(code)
    return concat(write.u32(6), write.u32(code.length <= 4 ? 1 : 2), padded, accountXdr(issuer), u64(0n))
  }
  const key = decodeKey(revoke.signer)
  const kind = key ? SIGNER_KIND[key.kind] : undefined
  if (!key || kind === undefined || revoke.signer === revoke.source) throw new Error('This signer cannot be removed.')
  // SetOptions: eight fields that stay as they are, then the signer with the weight 0.
  return concat(write.u32(5), ...new Array<Uint8Array>(8).fill(NONE), write.u32(1), write.u32(kind), key.payload, NONE)
}

function stellarRevoke(revoke: Extract<ChainRevoke, { type: 'stellar_remove_trustline' | 'stellar_remove_signer' }>, params: RevokeParams): string {
  const [sequence, fee, until] = [need(params.sequence, 'a sequence number'), need(params.fee, 'a fee'), need(params.validUntil, 'a time')]
  if (!/^\d{1,19}$/.test(sequence) || !Number.isSafeInteger(fee) || fee <= 0 || fee > 10_000_000 || !Number.isSafeInteger(until)) throw new Error('A number is not valid.')
  return base64Encode(concat(
    write.u32(2), accountXdr(revoke.source), write.u32(fee), u64(BigInt(sequence) + 1n), write.u32(1), u64(0n), u64(BigInt(until)), NONE,
    write.u32(1), NONE, stellarOperation(revoke), NONE, NONE,
  ))
}

function suiRevoke({ owner, cap, allowance, fundsType }: Extract<ChainRevoke, { type: 'sui_revoke_allowance' }>): string {
  if (![owner, cap, allowance].every((id) => /^0x[0-9a-f]{64}$/.test(id)) || !/^0x[0-9a-f]{64}::[\w:<>, ]+$/.test(fundsType)) throw new Error('A Sui object is not valid.')
  return JSON.stringify({
    version: 2, sender: owner, expiration: null, gasData: { budget: null, price: null, owner: null, payment: null },
    inputs: [cap, allowance].map((objectId) => ({ UnresolvedObject: { objectId } })),
    commands: [{ MoveCall: { package: `0x${'2'.padStart(64, '0')}`, module: 'allowance', function: 'revoke', typeArguments: [fundsType], arguments: [{ Input: 0 }, { Input: 1 }] } }],
  })
}

/** Goes to the plugin with the notice that it was removed. What is left comes back. */
const TON_NOTICE = 50_000_000n

/** wallet v4: operation 3. wallet v5: an external request with one extended action, 3. Neither carries a payment besides the notice. */
function tonRevoke({ type, helper }: Extract<ChainRevoke, { type: 'ton_remove_plugin' | 'ton_remove_extension' }>, params: RevokeParams): ChainRevokeTx {
  const [walletId, until, seqno] = [need(params.walletId, 'a wallet id'), need(params.validUntil, 'a time'), need(params.seqno, 'a seqno')]
  const [workchain, hash] = helper.split(':') as [string, string]
  const body = type === 'ton_remove_plugin'
    ? new Builder().uint(walletId, 32).uint(until, 32).uint(seqno, 32).uint(3, 8).uint(BigInt(workchain), 8).uint(BigInt(`0x${hash}`), 256).coins(TON_NOTICE).uint(0, 64).end()
    : new Builder().uint(0x7369676e, 32).uint(walletId, 32).uint(until, 32).uint(seqno, 32).bit(0).bit(1).uint(3, 8).address(helper).end()
  return { chain: 'ton', body: toBase64(toBoc(body)), hash: body.id }
}
