import type { NonEvmChain } from './policychain'
import { sha256 } from './ton/sha256'

/**
 * What a wallet on each chain is asked to sign for one message text. Pure, and bundled by the website too, so the page
 * builds the request itself from the text the user sees. chainsign.ts checks the result.
 */

export const SIGN_DOMAIN = 'custosprotocol.com'

const utf8 = (text: string) => new TextEncoder().encode(text)

/** NEP-413 wants 32 bytes. They follow from the text, so a signature fits one text only and nothing else needs to be sent. */
export const nearNonce = (message: string): Uint8Array => sha256(utf8(message))

export interface StarknetTypedData {
  types: Record<string, { name: string; type: string }[]>
  primaryType: 'CustosMessage'
  domain: { name: string; version: string; chainId: string; revision: string }
  message: { Statement: string }
}

/** SNIP-12, revision 1. The domain names mainnet, so the signature is worth nothing on another network. */
export function starknetTypedData(message: string): StarknetTypedData {
  return {
    types: {
      StarknetDomain: [
        { name: 'name', type: 'shortstring' },
        { name: 'version', type: 'shortstring' },
        { name: 'chainId', type: 'shortstring' },
        { name: 'revision', type: 'shortstring' },
      ],
      CustosMessage: [{ name: 'Statement', type: 'string' }],
    },
    primaryType: 'CustosMessage',
    domain: { name: 'Custos', version: '1', chainId: 'SN_MAIN', revision: '1' },
    message: { Statement: message },
  }
}

export type SigningRequest =
  | { method: 'solana:signMessage' | 'sui:signPersonalMessage' | 'tron:signMessageV2' | 'stellar:SEP-53'; message: string }
  | { method: 'near:NEP-413'; message: string; recipient: string; /** Base64. */ nonce: string }
  | { method: 'ton:signData'; payload: { type: 'text'; text: string; network: '-239'; from: string } }
  | { method: 'starknet:SNIP-12'; typedData: StarknetTypedData }

/** How `signer` signs `message` on this chain, for wallets and command line tools. */
export function signingRequest(chain: NonEvmChain, signer: string, message: string): SigningRequest {
  switch (chain) {
    case 'solana': return { method: 'solana:signMessage', message }
    case 'sui': return { method: 'sui:signPersonalMessage', message }
    case 'tron': return { method: 'tron:signMessageV2', message }
    case 'stellar': return { method: 'stellar:SEP-53', message }
    case 'near': return { method: 'near:NEP-413', message, recipient: SIGN_DOMAIN, nonce: btoa(String.fromCharCode(...nearNonce(message))) }
    case 'ton': return { method: 'ton:signData', payload: { type: 'text', text: message, network: '-239', from: signer } }
    case 'starknet': return { method: 'starknet:SNIP-12', typedData: starknetTypedData(message) }
  }
}
