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

/**
 * A web link, or null. `site` ignores a leading www, so https://www.example.com belongs to example.com. `userinfo` is
 * true for text before an @ sign: https://bank.com@evil.net opens evil.net.
 */
function webLink(uri: string): { site: string; userinfo: boolean } | null {
  try {
    const url = new URL(uri)
    return /^https?:$/.test(url.protocol) ? { site: siteOf(url.host), userinfo: url.username !== '' || url.password !== '' } : null
  } catch {
    return null
  }
}

const siteOf = (host: string) => host.toLowerCase().replace(/^www\./, '')

/** Real links are encoded once or twice. What is still encoded after this many rounds is not a plain link. */
const DECODE_ROUNDS = 8

/** Percent-encoding removed until the text stops changing, so %2561 reads as "a". A broken escape does not hide the others. */
function decoded(text: string): string {
  for (let round = 0; round < DECODE_ROUNDS; round++) {
    let next: string
    try {
      next = decodeURIComponent(text)
    } catch {
      next = text.replace(/%([0-7][0-9a-f])/gi, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    }
    if (next === text) break
    text = next
  }
  return text
}

/** A link in URL characters, with a plain host and nothing before an @ sign. */
const PLAIN_LINK = /^(?:https?|ipfs|ipns|ar):\/\/[a-z0-9][a-z0-9._-]*(?::\d{1,5})?(?:[/?#][\w\-.~:/?#[\]@!$&'()*+,;=%]*)?$/i
/** Printable ASCII without spaces, and with no percent sign left over from broken or endless encoding. */
const PLAIN_DECODED = /^[!-$&-~]*$/

const isPlainLink = (link: string) => PLAIN_LINK.test(link) && PLAIN_DECODED.test(decoded(link))

/** Lowercase words with single spaces. Punctuation, underscores and a capital inside a word all separate words. */
const words = (text: string) => text.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().toLowerCase()

const SIGN_IN = /\bsign(?:ing|ed)? ?in(?:to)?\b/g
/** Words about moving assets or giving someone rights. "Sign in" is removed first. */
const POWERS = /\b(?:approv\w*|allowances?|permit\w*|permission\w*|set approval for all|unlimited|transfer\w*|withdraw\w*|spend\w*|claim\w*|airdrop\w*|delegat\w*|authori[sz]\w*|send\w*|sell\w*|sale|sold|pay|pays|payments?|grant\w*|own|owner\w*|sign\w*|giv(?:e|es|en|ing)|burn\w*|everything|(?:my|your) (?:eth|crypto|money|funds|assets|tokens|nfts|coins))\b/
/** Inside one run of letters, such as "iagreetosendallmyeth". "Disclaimer" and "suspended" are fine. */
const POWERS_INSIDE = /approv|allowance|permit|unlimited|transfer|withdraw|authori[sz]|delegat|airdrop|send|sell|(?<!su)spend|(?<!dis)claim|grant|owner|everything|pay(?:to|all|my|ment)|all(?:my|your)/i
/** Across separators and digits, such as "a-p-p-r-o-v-e". Short words are left out: "apps/endpoint" is not "send". */
const POWERS_ACROSS = /approv|allowance|permit|unlimited|transfer|withdraw|authori[sz]|delegat|airdrop|everything|(?:send|sell|give|pay)(?:all|my|your)|all(?:my|your)(?:eth|crypto|money|funds|assets|tokens|nfts|coins)/i
const mentionsPowers = (line: string) =>
  POWERS.test(words(line).replace(SIGN_IN, ' ')) || POWERS_INSIDE.test(line) || POWERS_ACROSS.test(line.replace(/[^a-z]+/gi, ''))

const ADDRESS = /0x[0-9a-f]{40}(?![0-9a-f])/gi
/** Addresses in the line as written, and in the line without separators. */
const addressesIn = (line: string) => [line, line.replace(/[^0-9a-z]+/gi, '')].flatMap((text) => text.match(ADDRESS) ?? [])

/** Reads one digit before the unit, not the whole number: a run of digits here takes quadratic time on "1.1.1.1.". */
const AMOUNT = /[$€£¥₿Ξ]\s?\d|(?:\b|[\d.,])\d[.,]*\s?[kmb]?[\s_+-]*(?:eth|ether|weth|gwei|wei|btc|wbtc|bnb|usd[a-z]?|dai|eur|matic|pol|avax|hype|tokens?|coins?|nfts?|dollars?|euros?|percent)(?![a-z0-9])|\d\s?%(?![0-9a-f]{2})/i

/** What a login statement is made of. A word outside this list is not proof of anything, but Custos cannot vouch for it. */
const LOGIN_WORDS = new Set((
  'a accept account agree an and app application as authenticate authentication by click conditions confirm connect continue cookie ' +
  'dapp ethereum for i identity in is it log logging login message of our please policy privacy prove secure securely ' +
  'service services session site terms that the this to verify via wallet we web web3 website welcome with you your'
).split(' '))
const NO_TRANSACTION = /this (?:request|message|action) will not trigger (?:a|any) blockchain transactions?(?: or cost (?:you )?any gas(?: fees?)?)?/g
/** ASCII and the curly apostrophe. Any other letter can imitate a plain one. */
const STATEMENT_CHARACTERS = /^[a-zA-Z0-9 .,:;!?()'’"&/-]*$/

const STATEMENT_LINK = /https?:\/\/[^\s()"’]+/gi

/** True when a statement holds nothing but the usual login words, the name of the site, its links, and the wallet itself. */
function ordinaryStatement(siwe: SiweMessage): boolean {
  const site = siteOf(siwe.domain)
  if ((siwe.statement.match(STATEMENT_LINK) ?? []).some((link) => webLink(link)?.site !== site || !isPlainLink(link))) return false
  const text = siwe.statement
    .replace(STATEMENT_LINK, ' ')
    .replace(ADDRESS, (address) => (address.toLowerCase() === siwe.address ? ' ' : address))
  if (!STATEMENT_CHARACTERS.test(text)) return false
  // One label of the domain, so that a long domain cannot add a sentence of its own words.
  const name = site.replace(/:\d+$/, '').split('.').slice(0, -1).sort((a, b) => b.length - a.length)[0] ?? site.replace(/:\d+$/, '')
  const rest = text.toLowerCase().replace(NO_TRANSACTION, ' ').replace(/\bterms of use\b/g, ' ').replace(/[^\p{L}\p{N}]+/gu, ' ').replace(SIGN_IN, ' ').trim()
  return rest === '' || rest.split(/\s+/).every((word) => word === name || LOGIN_WORDS.has(word))
}

/** An opaque identifier: a UUID, or one run of letters and digits. */
const REQUEST_ID = /^(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[a-z0-9]{1,64})$/i

/**
 * Anything in the message beyond a plain login. Every line that an app can fill with its own text is read: the
 * statement, the link, the nonce, the request ID and the resources.
 */
function extraContent(siwe: SiweMessage, warn: (code: string, message: string, explanation: string) => void): void {
  const lines = [siwe.statement, siwe.uri, siwe.nonce, siwe.requestId ?? '', ...siwe.resources].map(decoded)
  if (webLink(siwe.uri)?.userinfo) {
    warn('login_link_userinfo', 'The login link has text before an @ sign.',
      'The link in this login has text before an @ sign, which can make one site look like another. This is a common sign of phishing.')
  } else if (!isPlainLink(siwe.uri)) {
    warn('login_unusual_link', 'The login link is not a plain web link.',
      'The link in this login has special letters, spaces or encoded text in it, which can hide what it says. A normal login does not have that.')
  }
  if (lines.some(mentionsPowers)) {
    warn('mentions_assets', 'The login mentions moving or approving assets, or giving someone rights.',
      'This login talks about moving or approving assets, or giving someone rights. A normal login does not.')
  }
  if (lines.some((line) => addressesIn(line).some((address) => address.toLowerCase() !== siwe.address))) {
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
  if (siwe.resources.some((item) => !item.toLowerCase().startsWith('urn:recap:') && !isPlainLink(item))) {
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
  if (!/^[a-z0-9.-]+(?::\d{1,5})?$/i.test(siwe.domain) || /(?:^|\.)xn--/.test(domain)) {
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
