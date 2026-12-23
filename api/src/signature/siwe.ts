import { chainProfile } from '../chains'
import { shortAddress } from '../plain'
import type { Reason } from '../types'
import type { SignatureRequest } from './parse'
import { clean } from './plain'

/** The fields of a Sign-In with Ethereum message (EIP-4361). */
export interface SiweMessage {
  scheme: string | null
  domain: string
  address: string
  statement: string
  uri: string
  nonce: string
  chainId: string
  expirationTime: string | null
  notBefore: string | null
  requestId: string | null
  resources: string[]
}

const HEADER = /^(?:([a-zA-Z][a-zA-Z0-9+.-]*):\/\/)?([^\s/?#@\\]+) wants you to sign in with your Ethereum account:\n(0x[0-9a-fA-F]{40})\n\n(?:([^\n]+)\n)?\n([\s\S]+)$/
const TIME = '\\d{4}-\\d\\d-\\d\\d[Tt]\\d\\d:\\d\\d:\\d\\d(?:\\.\\d+)?(?:[Zz]|[+-]\\d\\d:\\d\\d)'
const FIELDS = new RegExp(
  `^URI: (\\S+)\\nVersion: 1\\nChain ID: (\\d{1,20})\\nNonce: ([a-zA-Z0-9]{8,})\\nIssued At: (?:${TIME})` +
  `(?:\\nExpiration Time: (${TIME}))?(?:\\nNot Before: (${TIME}))?(?:\\nRequest ID: ([^\\n]*))?(?:\\nResources:((?:\\n- [^\\n]+)*))?$`,
)

/** Null unless the whole message follows the standard. */
export function parseSiwe(text: string): SiweMessage | null {
  const header = HEADER.exec(text)
  const fields = header && FIELDS.exec(header[5]!)
  if (!header || !fields) return null
  return {
    scheme: header[1]?.toLowerCase() ?? null,
    domain: header[2]!,
    address: header[3]!.toLowerCase(),
    statement: header[4] ?? '',
    uri: fields[1]!,
    nonce: fields[3]!,
    chainId: fields[2]!,
    expirationTime: fields[4] ?? null,
    notBefore: fields[5] ?? null,
    requestId: fields[6] ?? null,
    resources: (fields[7] ?? '').split('\n- ').slice(1),
  }
}

/** A web link, or null. `site` ignores a leading www, so https://www.example.com belongs to example.com. */
function webLink(uri: string): { site: string; rest: string } | null {
  try {
    const url = new URL(uri)
    return /^https?:$/.test(url.protocol) ? { site: siteOf(url.host), rest: `${url.pathname}${url.search}${url.hash}` } : null
  } catch {
    return null
  }
}

const siteOf = (host: string) => host.toLowerCase().replace(/^www\./, '')

function decoded(text: string): string {
  try {
    return decodeURIComponent(text)
  } catch {
    return text
  }
}

/** Lowercase words with single spaces. Punctuation, underscores and a capital inside a word all separate words. */
const words = (text: string) => text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase()

const SIGN_IN = /\bsign(?:ing|ed)? ?in(?:to)?\b/g
/** Words about moving assets or giving someone rights. "Sign in" is removed first. */
const POWERS = /\b(?:approv\w*|allowances?|permit\w*|permission\w*|set approval for all|unlimited|transfer\w*|withdraw\w*|spend\w*|claim\w*|airdrop\w*|delegat\w*|authori[sz]\w*|send\w*|sell\w*|sale|sold|pay|pays|payments?|grant\w*|own|owner\w*|sign\w*|all (?:my|your) (?:funds|assets|tokens|nfts|coins))\b/
/** The same without word borders, for one-word identifiers. Short words would match random text. */
const POWERS_INSIDE = /approv|allowance|permit|unlimited|transfer|withdraw|authori[sz]/i
const ADDRESS = /0x[0-9a-f]{40}(?![0-9a-f])/gi
const AMOUNT = /[$€£¥₿Ξ]\s?\d|\b\d[\d.,]*\s?[kmb]?[\s_+-]*(?:eth|ether|weth|gwei|wei|btc|wbtc|bnb|usd[a-z]?|dai|eur|matic|pol|avax|hype|tokens?|coins?|nfts?|dollars?|euros?|percent)\b|\d\s?%(?![0-9a-f]{2})/i

/** What a login statement is made of. A word outside this list is not proof of anything, but Custos cannot vouch for it. */
const LOGIN_WORDS = new Set((
  'a accept account agree an and app application as authenticate authentication by click conditions confirm connect continue cookie ' +
  'dapp ethereum for i identity in is it log logging login message of our please policy privacy prove secure securely ' +
  'service services session site terms that the this to verify via wallet we web web3 website welcome with you your'
).split(' '))
const NO_TRANSACTION = /this (?:request|message|action) will not trigger (?:a|any) blockchain transactions?(?: or cost (?:you )?any gas(?: fees?)?)?/g
const STATEMENT_CHARACTERS = /^[\p{L}\p{N} .,:;!?()'’"&/-]*$/u

/** True when a statement holds nothing but the usual login words, the name of the site, its links, and the wallet itself. */
function ordinaryStatement(siwe: SiweMessage): boolean {
  const site = siteOf(siwe.domain)
  const text = siwe.statement
    .replace(/https?:\/\/[^\s()]+/gi, (link) => (webLink(link)?.site === site ? ' ' : link))
    .replace(ADDRESS, (address) => (address.toLowerCase() === siwe.address ? ' ' : address))
  if (!STATEMENT_CHARACTERS.test(text)) return false
  // One label of the domain, so that a long domain cannot add a sentence of its own words.
  const name = site.replace(/:\d+$/, '').split('.').slice(0, -1).sort((a, b) => b.length - a.length)[0] ?? site.replace(/:\d+$/, '')
  const rest = text.toLowerCase().replace(NO_TRANSACTION, ' ').replace(/\bterms of use\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(SIGN_IN, ' ').trim()
  return rest === '' || rest.split(/\s+/).every((word) => word === name || LOGIN_WORDS.has(word))
}

/** An opaque identifier: a UUID, or one run of letters and digits. */
const REQUEST_ID = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[a-z0-9]{1,64})$/i
const RESOURCE = /^(?:https?|ipfs|ipns|ar):\/\/[!-~]+$/i

/**
 * Anything in the message beyond a plain login. Every line that an app can fill with its own text is read: the
 * statement, the link, the nonce, the request ID and the resources.
 */
function extraContent(siwe: SiweMessage, warn: (code: string, message: string, explanation: string) => void): void {
  const link = decoded(webLink(siwe.uri)?.rest ?? siwe.uri)
  const resources = siwe.resources.map(decoded)
  const lines = [siwe.statement, link, siwe.nonce, siwe.requestId ?? '', ...resources]
  if (lines.some((line) => POWERS.test(words(line).replace(SIGN_IN, ' '))) || [siwe.nonce, siwe.requestId ?? ''].some((id) => POWERS_INSIDE.test(id))) {
    warn('mentions_assets', 'The login mentions moving or approving assets, or giving someone rights.',
      'This login talks about moving or approving assets, or giving someone rights. A normal login does not.')
  }
  if (lines.some((line) => (line.match(ADDRESS) ?? []).some((address) => address.toLowerCase() !== siwe.address))) {
    warn('login_names_address', 'The login names an address other than the wallet that signs in.',
      'This login names another address. A normal login names only your own wallet.')
  }
  if (lines.some((line) => AMOUNT.test(line))) {
    warn('login_names_amount', 'The login names an amount.', 'This login names an amount of money or tokens. A normal login does not.')
  }
  if (!ordinaryStatement(siwe)) {
    warn('login_unusual_statement', 'The login statement says more than Custos recognizes as a plain login.',
      'The text in this login says more than a plain login, and signing means agreeing to it. Read it before you sign.')
  }
  if ((siwe.requestId && !REQUEST_ID.test(siwe.requestId)) || siwe.nonce.length > 128 || (siwe.scheme !== null && !/^https?$/.test(siwe.scheme))) {
    warn('login_unusual_field', 'A technical field of the login holds text that does not belong there.',
      'A technical field in this login holds unusual text, which a normal login does not have.')
  }
  if (siwe.resources.some((item, i) => !item.toLowerCase().startsWith('urn:recap:') && (!RESOURCE.test(item) || /[^!-~]/.test(resources[i]!)))) {
    warn('login_unusual_resource', 'The login lists a resource that is not a plain link.',
      'This login lists something that is not a plain link, which a normal login does not have.')
  }
}

/** Every way a login can be off. Each one is a warning, so the login is not reported safe. */
export function siweProblems(siwe: SiweMessage, request: SignatureRequest, now: number): Reason[] {
  const reasons: Reason[] = []
  const warn = (code: string, message: string, explanation: string) => reasons.push({ code, severity: 'warn', message, explanation })
  const domain = siwe.domain.toLowerCase()
  if (!request.from) {
    warn('login_wallet_unknown', 'The request does not say which wallet signs, so the login could not be matched to it.', `Custos was not told which wallet would sign, so check that ${shortAddress(siwe.address)} is yours.`)
  } else if (siwe.address !== request.from) {
    warn('signer_mismatch', `The login is for ${siwe.address}, not the signing wallet ${request.from}.`, `This login is for the wallet ${shortAddress(siwe.address)}, not the wallet you are signing with.`)
  }
  if (siwe.chainId !== String(request.chainId)) {
    warn('signature_chain_mismatch', `The login names chain ${siwe.chainId}, but this request is for chain ${request.chainId}.`, `This login names chain ${siwe.chainId}, not ${chainProfile(request.chainId).name} where you are signing.`)
  }
  // The same host, not a parent or a subdomain: "com" is a parent of every .com site, and hosting sites share theirs.
  const site = webLink(siwe.uri)?.site
  if (!site || site !== siteOf(domain)) {
    warn('login_domain_mismatch', 'The login names one site and links to another.', `This login names ${clean(siwe.domain)} but links to ${site ? clean(site) : 'something that is not a web address'}, a common sign of phishing.`)
  }
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/.test(domain) || /(?:^|\.)xn--/.test(domain)) {
    warn('login_domain_lookalike', 'The login domain uses letters outside the plain alphabet.', 'The site name in this login uses special letters, which can imitate the name of a site you trust.')
  }
  extraContent(siwe, warn)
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
