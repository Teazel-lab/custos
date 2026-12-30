/**
 * What a wallet signs before a direct USDC transfer. A transfer names no account, and everybody can see it on the chain, so
 * without this anybody could claim the payment of somebody else. The text is a Sign-In with Ethereum message (EIP-4361):
 * wallets warn when another site asks for it, and the signature check of Custos knows it as a plain login. Its Request ID
 * is the Custos account, so it is worth nothing for another one.
 *
 * Pure, and bundled by the website too, so the page and the API build the same text.
 */

export interface WalletProof {
  /** The host of the page that asks. */
  domain: string
  /** The wallet, spelled as it is signed. */
  address: string
  accountId: string
  nonce: string
  /** As Date.toISOString() writes it. */
  issuedAt: string
}

const STATEMENT = 'Verify this wallet for your custosprotocol account. This request will not trigger a blockchain transaction or cost any gas fees.'

/** The exact text. The API rebuilds it and never parses one. */
export function proofMessage({ domain, address, accountId, nonce, issuedAt }: WalletProof): string {
  return [
    `${domain} wants you to sign in with your Ethereum account:`,
    address,
    '',
    STATEMENT,
    '',
    `URI: https://${domain}/billing`,
    'Version: 1',
    'Chain ID: 8453',
    `Nonce: ${nonce}`,
    `Issued At: ${issuedAt}`,
    `Request ID: ${accountId.replace(/^acct_/, '')}`,
  ].join('\n')
}

/** isValidSignature(bytes32,bytes) of a contract wallet (ERC-1271). It answers a good signature with its own selector. */
const IS_VALID_SIGNATURE = '0x1626ba7e'
export const isMagicValue = (answer: unknown): boolean => typeof answer === 'string' && /^0x1626ba7e0{56}$/i.test(answer)

/** The end of a signature by a wallet that is not on the chain yet (ERC-6492). */
const NOT_DEPLOYED = '6492'.repeat(16)
export const isUndeployedSignature = (signature: string): boolean => signature.toLowerCase().endsWith(NOT_DEPLOYED)

/** The calldata that asks a contract wallet about a signature over `digest`. */
export function signatureCall(digest: string, signature: string): string {
  const bytes = innerSignature(signature).slice(2).toLowerCase()
  const word = (value: number) => value.toString(16).padStart(64, '0')
  return IS_VALID_SIGNATURE + digest.replace(/^0x/, '') + word(64) + word(bytes.length / 2) + bytes.padEnd(Math.ceil(bytes.length / 64) * 64, '0')
}

/**
 * ERC-6492 wraps a signature as abi.encode(factory, factory calldata, signature) and the ending above. The first
 * transaction of the wallet creates it, and from then on only the signature inside counts.
 */
function innerSignature(signature: string): string {
  if (!isUndeployedSignature(signature)) return signature
  const hex = signature.slice(2)
  const number = (byte: number) => Number(BigInt(`0x${hex.slice(byte * 2, byte * 2 + 64) || '0'}`))
  const at = number(64)
  const length = number(at)
  const inner = hex.slice((at + 32) * 2, (at + 32 + length) * 2)
  return length > 0 && inner.length === length * 2 ? `0x${inner}` : signature
}
