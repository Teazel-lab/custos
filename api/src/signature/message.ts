import { HttpError } from '../http'
import type { Reason, Severity } from '../types'
import { analyzeAuthorization, decodeAuthorization } from './authorization'
import { isRecord, looksLikeSeedPhrase, own, parseTypedData, SIGNATURE_SECRET, type SignatureRequest } from './parse'
import { clean } from './plain'
import { parseSiwe, siweProblems } from './siwe'
import { analyzeTypedData } from './typed'
import type { Analysis, SignatureKind } from './types'

const TEXT_SHOWN = 500
const HEX = /^0[xX](?:[0-9a-fA-F]{2})+$/
/** Characters that change or hide what the reader sees. Tab, line feed and carriage return are fine. */
export const HIDDEN = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufeff\uffa0]/u
/** What a reader does not see around or inside a value: spaces, control and format characters, fillers, variation selectors. */
const INVISIBLE = /[\s\p{C}\p{Z}\p{Default_Ignorable_Code_Point}\u2800]+/gu
/** Quotes at both ends. The lookbehind starts the last match only at the first quote of a run: without it, a long run in the middle takes quadratic time. */
const QUOTES = /^[\p{Quotation_Mark}`]+|(?<![\p{Quotation_Mark}`])[\p{Quotation_Mark}`]+$/gu
const SECRET = /\b(?:(?:seed|recovery|secret|backup|mnemonic)[\s_-]*(?:phrase|words?|key)|mnemonic|private[\s_-]*keys?|keystore|12[\s-]*words?|24[\s-]*words?)\b/i
const ASK = /\b(?:enter|send|share|provide|type|paste|submit|reveal|give|verify|confirm|import|input|tell|export|reply|include|disclose|supply|upload|need|require[ds]?|fill)\b/i
/** "Never share your private key" is advice. The clause ends at a comma, so "never mind, enter your seed phrase" still asks. */
const NEVER = /\b(?:never|not|don['’]?t|won['’]?t|no one|nobody)\b[^,;:]*/gi
export const ASSETS = /\b(?:approv(?:e|al|es|ing)|allowance|permit|setapprovalforall|unlimited|transfer(?:s|ring)?|withdraw(?:al|als|s)?|spend(?:er|ing)?|claim(?:s|ing)?|airdrop|delegat(?:e|ion|es)|all (?:my|your) (?:funds|assets|tokens|nfts))\b/i

/** The byte length an RLP list starting at `at` claims to span, or null when it is not a list. */
function rlpListEnd(bytes: Uint8Array, at: number): number | null {
  const prefix = bytes[at]
  if (prefix === undefined || prefix < 0xc0) return null
  if (prefix <= 0xf7) return at + 1 + prefix - 0xc0
  const size = prefix - 0xf7
  if (size > 4 || at + 1 + size > bytes.length) return null
  let length = 0
  for (let i = 0; i < size; i++) length = length * 256 + bytes[at + 1 + i]!
  return at + 1 + size + length
}

/** A legacy transaction (an RLP list), a typed one (0x01 to 0x04 and a list), or an EIP-7702 authorization (0x05 and a list). */
export function looksLikeTransaction(bytes: Uint8Array): boolean {
  if (bytes.length < 9) return false
  const start = bytes[0]! >= 1 && bytes[0]! <= 5 ? 1 : 0
  return rlpListEnd(bytes, start) === bytes.length
}

function toBytes(hex: string): Uint8Array {
  const out = new Uint8Array((hex.length - 2) / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 + i * 2, 4 + i * 2), 16)
  return out
}

/** Readable UTF-8, or null. A few hidden characters still count as text and are flagged on their own. */
function toText(bytes: Uint8Array): string | null {
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  } catch {
    return null
  }
  // eslint-disable-next-line no-control-regex
  const control = text.match(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g)?.length ?? 0
  return control * 10 > text.length ? null : text
}

/** Decodes one personal_sign or eth_sign request. Pure: no network. Only a clean Sign-In with Ethereum login adds no warning. */
export function analyzeMessage(request: SignatureRequest, message: string, now: number): Analysis {
  const raw = request.method === 'eth_sign'
  const bytes = HEX.test(message) ? toBytes(message) : null
  const text = bytes ? toText(bytes) : message
  if (text !== null && looksLikeSeedPhrase(text)) throw new HttpError(400, SIGNATURE_SECRET)
  const out = messageAnalysis(request, raw, bytes, text, now)
  if (raw) {
    out.reasons.push({
      code: 'eth_sign', severity: 'warn', message: 'eth_sign is an old method that can sign anything, a transaction included.',
      explanation: 'This uses eth_sign, an old signing method that can sign anything, even a transaction. Modern apps do not ask for it.',
    })
  }
  return out
}

function messageAnalysis(request: SignatureRequest, raw: boolean, bytes: Uint8Array | null, text: string | null, now: number): Analysis {
  // A hex string shown as text is as unreadable as the bytes, also in quotes or with characters in it that nobody sees.
  const bare = text === null ? '' : text.replace(INVISIBLE, '').replace(QUOTES, '')
  const inner = HEX.test(bare) ? toBytes(bare) : null
  const authorization = [bytes, inner].map((item) => item && decodeAuthorization(item)).find((item) => item !== null)
  if (authorization) return analyzeAuthorization(request, authorization, true)
  if ([bytes, inner].some((item) => item && looksLikeTransaction(item))) {
    return opaque(request, 'raw_transaction', 'This message is a raw transaction', 'danger', 'raw_transaction', 'The message is an encoded transaction or account authorization, not text.',
      'This message is an encoded transaction or account authorization in disguise. Signing it could let someone send it for you.')
  }
  const isHash = (item: Uint8Array | null) => item !== null && (item.length === 32 || (item.length === 66 && item[0] === 0x19 && item[1] === 0x01))
  const bareHash = /^[0-9a-fA-F]{64}$/.test(bare)
  // eth_sign of exactly 32 bytes is blind even when the bytes happen to be printable.
  if ((raw && isHash(bytes)) || (text === null && isHash(bytes)) || isHash(inner) || bareHash) {
    return opaque(request, 'hash', 'This message is a hash, so nobody can see what it stands for', 'danger', 'blind_hash', 'The message is a bare hash with no readable text. What it authorizes cannot be seen.',
      raw
        ? 'This is blind signing: it asks you to sign a bare hash. It could be the hash of a transaction that empties your wallet, and there is no way to see that. Drainers use this trick.'
        : 'This is blind signing: it asks you to sign a bare hash with no readable text. It could stand for an order or a permission that empties your wallet, and there is no way to see that. Drainers use this trick.')
  }
  if (text === null || inner) {
    return opaque(request, 'unreadable', 'This message is raw data that cannot be read as text', raw ? 'danger' : 'warn', 'unreadable_message', 'The message is not readable text, so what it authorizes cannot be seen.',
      'This message is raw data, not readable text, so there is no way to see what it authorizes.')
  }
  return typedDataInText(request, text, now) ?? plainText(request, text, now)
}

function base(request: SignatureRequest, kind: SignatureKind, action: string, recognized: boolean): Analysis {
  return {
    details: { method: request.method, kind, recognized, permissions: [], deadline: null },
    action, reasons: [], chainId: request.chainId, owner: request.from, tokens: [], spenders: [], addresses: [], checkCode: false, gap: !recognized,
  }
}

/** The bytes are not echoed: 32 of them may be a key that was sent by mistake. */
function opaque(request: SignatureRequest, kind: SignatureKind, action: string, severity: Severity, code: string, message: string, explanation: string): Analysis {
  const out = base(request, kind, action, false)
  out.reasons.push({ code, severity, message, explanation })
  return out
}

/** The first form of eth_signTypedData: a list of { type, name, value } with no domain. */
export function analyzeLegacyTypedData(request: SignatureRequest): Analysis {
  return opaque(request, 'unrecognized_typed_data', 'This signs typed data in an old format that Custos cannot decode', 'warn', 'signature_unrecognized',
    'Unrecognized typed data in the old eth_signTypedData list format. Custos could not decode what this signature authorizes.',
    'Custos could not decode what this signature authorizes. It uses an old typed data format that names no app and no chain.')
}

/** JSON typed data sent through personal_sign or eth_sign is read as typed data, with a warning about the disguise. */
function typedDataInText(request: SignatureRequest, text: string, now: number): Analysis | null {
  if (!text.trimStart().startsWith('{')) return null
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    return null
  }
  if (!isRecord(parsed) || (own(parsed, 'types') === undefined && own(parsed, 'primaryType') === undefined)) return null
  const disguise: Reason = {
    code: 'typed_data_as_message', severity: 'warn', message: 'The message is typed data sent as a plain message.',
    explanation: 'This is structured typed data sent as a plain message, which hides what it does from your wallet screen.',
  }
  try {
    const out = analyzeTypedData(request, parseTypedData(parsed), now)
    out.reasons.push(disguise)
    return out
  } catch (err) {
    if (!(err instanceof HttpError) || err.message === SIGNATURE_SECRET) throw err
    const out = opaque(request, 'unrecognized_typed_data', 'This message holds typed data that Custos cannot decode', 'warn', 'signature_unrecognized',
      'The message holds malformed typed data. Custos could not decode what this signature authorizes.',
      'Custos could not decode what this signature authorizes. It holds typed data that is malformed.')
    out.reasons.push(disguise)
    return out
  }
}

/** Any text about a seed phrase or key: danger when it asks for one, a warning when it only mentions one. */
export function secretFinding(text: string): (Reason & { explanation: string }) | null {
  let mentioned = false
  for (const sentence of text.split(/[.!?\n]+/)) {
    if (!SECRET.test(sentence)) continue
    mentioned = true
    if (ASK.test(sentence.replace(NEVER, ''))) {
      return {
        code: 'secret_request', severity: 'danger', message: 'The message asks for a private key or seed phrase.',
        explanation: 'This message asks for your private key or seed phrase. No real app needs it, and anyone who has it can take everything you own.',
      }
    }
  }
  return mentioned
    ? {
        code: 'secret_mention', severity: 'warn', message: 'The message mentions a private key or seed phrase.',
        explanation: 'This message talks about your private key or seed phrase. Never type either one into an app or a chat.',
      }
    : null
}

function plainText(request: SignatureRequest, text: string, now: number): Analysis {
  const siwe = parseSiwe(text)
  const out = base(request, siwe ? 'login' : 'text', siwe ? `This signs you in to ${clean(siwe.domain)}` : `This signs a text message that says "${clean(text, 160)}"`, true)
  const add = (code: string, severity: Severity, message: string, explanation: string) => out.reasons.push({ code, severity, message, explanation })
  const shown = text.replace(new RegExp(HIDDEN.source, 'gu'), '\ufffd')
  out.details.text = shown.slice(0, TEXT_SHOWN)
  if (shown.length > TEXT_SHOWN) out.details.textTruncated = true
  if (siwe) {
    add('login_message', 'info', `Sign-In with Ethereum login for ${clean(siwe.domain)}. It is not a transaction or a token permission.`,
      `This logs your wallet in to ${clean(siwe.domain)} and does not move tokens. Only sign it if you are on that site right now.`)
    out.reasons.push(...siweProblems(siwe, request, now))
    // Not matched to a wallet, so the check is incomplete as well.
    if (!request.from) out.gap = true
  } else {
    add('text_message', 'warn', 'Plain text message. It is not a transaction or a token permission, but Custos cannot tell what the app will do with it.',
      'This is a plain text message, not a token permission. Custos cannot tell what the app will do with your signature, so only sign it if you started this yourself.')
    if (/wants you to sign in with your Ethereum account/i.test(text)) {
      add('login_malformed', 'warn', 'The message looks like a Sign-In with Ethereum login but does not follow the standard.',
        'This looks like a standard wallet login, but parts of it are missing or changed.')
    }
  }
  const secret = secretFinding(text)
  if (secret) out.reasons.push(secret)
  if (HIDDEN.test(text)) {
    add('hidden_characters', 'warn', 'The message holds hidden characters, so it may read differently than it looks.',
      'This message has hidden characters in it, which can make it look different from what you really sign.')
  }
  // siweProblems reads a login line by line, with a wider list.
  if (!siwe && ASSETS.test(text)) {
    add('mentions_assets', 'warn', 'The message mentions moving, approving or claiming assets.',
      'This message talks about moving, approving or claiming assets. A normal login does not.')
  }
  return out
}
