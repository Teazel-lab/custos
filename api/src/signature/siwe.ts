import { chainProfile } from '../chains'
import { shortAddress } from '../plain'
import type { Reason } from '../types'
import type { SignatureRequest } from './parse'
import { clean } from './plain'

/** The fields of a Sign-In with Ethereum message (EIP-4361). */
export interface SiweMessage {
  domain: string
  address: string
  statement: string
  uri: string
  chainId: string
  expirationTime: string | null
  notBefore: string | null
  resources: string[]
}

const HEADER = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?([^\s/?#@\\]+) wants you to sign in with your Ethereum account:\n(0x[0-9a-fA-F]{40})\n\n(?:([^\n]+)\n)?\n([\s\S]+)$/
const TIME = '\\d{4}-\\d\\d-\\d\\d[Tt]\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?(?:[Zz]|[+-]\\d\\d:\\d\\d)'
const FIELDS = new RegExp(
  `^URI: (\\S+)\\nVersion: 1\\nChain ID: (\\d{1,20})\\nNonce: ([a-zA-Z0-9]{8,})\\nIssued At: (?:${TIME})` +
  `(?:\\nExpiration Time: (${TIME}))?(?:\\nNot Before: (${TIME}))?(?:\\nRequest ID: [^\\n]*)?(?:\\nResources:((?:\\n- [^\\n]+)*))?$`,
)

/** Null unless the whole message follows the standard. */
export function parseSiwe(text: string): SiweMessage | null {
  const header = HEADER.exec(text)
  const fields = header && FIELDS.exec(header[5]!)
  if (!header || !fields) return null
  return {
    domain: header[2]!,
    address: header[3]!.toLowerCase(),
    statement: header[4] ?? '',
    uri: fields[1]!,
    chainId: fields[2]!,
    expirationTime: fields[4] ?? null,
    notBefore: fields[5] ?? null,
    resources: (fields[6] ?? '').split('\n- ').filter((item) => item.trim() !== ''),
  }
}

function hostOf(uri: string): string | null {
  try {
    return new URL(uri).host.toLowerCase()
  } catch {
    return null
  }
}

/** Every way a login can be off. Each one is a warning, so the login is not reported safe. */
export function siweProblems(siwe: SiweMessage, request: SignatureRequest, now: number): Reason[] {
  const reasons: Reason[] = []
  const warn = (code: string, message: string, explanation: string) => reasons.push({ code, severity: 'warn', message, explanation })
  const domain = siwe.domain.toLowerCase()
  if (request.from && siwe.address !== request.from) {
    warn('signer_mismatch', `The login is for ${siwe.address}, not the signing wallet ${request.from}.`, `This login is for the wallet ${shortAddress(siwe.address)}, not the wallet you are signing with.`)
  }
  if (siwe.chainId !== String(request.chainId)) {
    warn('signature_chain_mismatch', `The login names chain ${siwe.chainId}, but this request is for chain ${request.chainId}.`, `This login names chain ${siwe.chainId}, not ${chainProfile(request.chainId).name} where you are signing.`)
  }
  const host = hostOf(siwe.uri)
  if (!host || (host !== domain && !host.endsWith(`.${domain}`) && !domain.endsWith(`.${host}`))) {
    warn('login_domain_mismatch', 'The login names one site and links to another.', `This login names ${clean(siwe.domain)} but links to ${host ? clean(host) : 'something that is not a web address'}, a common sign of phishing.`)
  }
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(domain) || /(?:^|\.)xn--/.test(domain)) {
    warn('login_domain_lookalike', 'The login domain uses letters outside the plain alphabet.', 'The site name in this login uses special letters, which can imitate the name of a site you trust.')
  }
  const seconds = (time: string) => Date.parse(time) / 1000
  if (siwe.expirationTime !== null && !(seconds(siwe.expirationTime) > now)) {
    warn('login_expired', 'The login request has expired.', 'This login request has expired, so ask the site for a new one.')
  }
  if (siwe.notBefore !== null && !(seconds(siwe.notBefore) <= now)) {
    warn('login_not_yet_valid', 'The login request is not valid yet.', 'This login request only becomes valid later, which a normal login does not do.')
  }
  if (siwe.resources.some((item) => item.toLowerCase().startsWith('urn:recap:'))) {
    warn('login_capabilities', 'The login also delegates capabilities to the site (ReCap).', 'This login also gives the site permission to act for you, not only to log you in.')
  }
  return reasons
}
