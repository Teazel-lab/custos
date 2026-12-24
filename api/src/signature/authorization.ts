import { isRevocation } from '../delegation'
import { chainProfile, isChainId } from '../chains'
import { shortAddress } from '../plain'
import type { Authorization } from '../types'
import type { SignatureRequest } from './parse'
import type { Analysis } from './types'

/** The byte in front of the tuple that is signed: keccak256(0x05 || rlp([chain_id, address, nonce])). https://eips.ethereum.org/EIPS/eip-7702 */
const MAGIC = 0x05

/** The items of an RLP list that spans all of `bytes` and holds only strings. Null for anything else. */
function rlpStrings(bytes: Uint8Array): Uint8Array[] | null {
  const prefix = bytes[0]
  // The tuple is at most 65 bytes, so its list has a one or two byte header.
  if (prefix === undefined || prefix < 0xc0 || prefix > 0xf8) return null
  const start = prefix === 0xf8 ? 2 : 1
  if ((prefix === 0xf8 ? bytes[1] : prefix - 0xc0) !== bytes.length - start) return null
  const items: Uint8Array[] = []
  for (let at = start; at < bytes.length; ) {
    const head = bytes[at]!
    if (head > 0xb7) return null
    const from = head < 0x80 ? at : at + 1
    const to = head < 0x80 ? at + 1 : from + head - 0x80
    if (to > bytes.length) return null
    items.push(bytes.subarray(from, to))
    at = to
  }
  return items
}

const hex = (bytes: Uint8Array): string => [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('')

/** Reads the EIP-7702 signing payload 0x05 || rlp([chain_id, address, nonce]). Null when the bytes are anything else. */
export function decodeAuthorization(bytes: Uint8Array): Authorization | null {
  if (bytes[0] !== MAGIC) return null
  const items = rlpStrings(bytes.subarray(1))
  const [chainId, address, nonce] = items ?? []
  if (items?.length !== 3 || !chainId || !address || !nonce || chainId.length > 32 || address.length !== 20 || nonce.length > 8) return null
  return { address: `0x${hex(address)}`, chainId: BigInt(`0x${hex(chainId) || '0'}`).toString(), nonce: BigInt(`0x${hex(nonce) || '0'}`).toString() }
}

/**
 * One EIP-7702 authorization to sign. What its delegate is, a contract, a wallet or a flagged address, needs the network, so
 * those reasons are added by runSignatureCheck. `disguised` says that it was sent as a message to sign. That is never how a
 * wallet takes a delegation away, so only a real authorization request to do so is safe.
 */
export function analyzeAuthorization(request: SignatureRequest, authorization: Authorization, disguised: boolean): Analysis {
  const revokes = isRevocation(authorization)
  const named = Number(authorization.chainId)
  const scope = authorization.chainId === '0' ? ' on every chain that supports EIP-7702' : authorization.chainId === null ? '' : ` on ${isChainId(named) ? chainProfile(named).name : `chain ${authorization.chainId}`}`
  const out: Analysis = {
    details: { method: request.method, kind: 'eip7702_authorization', recognized: true, permissions: [], deadline: null, authorization: { ...authorization, revokes } },
    action: !revokes
      ? `This signature hands control of your wallet to the code at ${shortAddress(authorization.address)}${scope}`
      : disguised
        ? 'This message is an encoded account authorization (EIP-7702), not text. Signing it as a message is not how a wallet removes a delegation'
        : `This signature removes the EIP-7702 delegation of your wallet${scope}`,
    reasons: [],
    // Reputation is read on the chain where the authorization works, when Custos covers it.
    chainId: isChainId(named) ? named : request.chainId,
    owner: request.from,
    tokens: [],
    spenders: [],
    addresses: revokes ? [] : [authorization.address],
    checkCode: false,
    // Custos does not read what the delegate's code would do.
    gap: !revokes || disguised,
    // Left out so that no reason says a delegation is removed: a signed message is not a request to do that.
    ...(revokes && disguised ? {} : { authorization }),
  }
  if (disguised) {
    out.reasons.push({
      code: 'raw_transaction', severity: 'danger', message: 'The message is an encoded account authorization (EIP-7702), not text.',
      explanation: revokes
        ? 'This message is an encoded account authorization in disguise. It names no new code, but signing it as a message is not how a delegation is removed, so whoever asks for this wants something else.'
        : 'This message is an encoded account authorization in disguise. Signing it could put someone else\'s code in control of your wallet.',
    })
  }
  if (revokes) return out
  if (authorization.chainId !== null && authorization.chainId !== '0' && authorization.chainId !== String(request.chainId)) {
    out.reasons.push({
      code: 'signature_chain_mismatch', severity: 'warn', message: `The authorization is for chain ${authorization.chainId}, but this request is for chain ${request.chainId}.`,
      explanation: `This authorization works${scope}, not on ${chainProfile(request.chainId).name} where you are signing. Apps do not normally ask for that.`,
    })
  }
  return out
}
