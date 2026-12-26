import type { AppEnv } from '../types'

/**
 * Bearer tokens for the Coinbase Developer Platform (CDP) x402 facilitator. CDP takes no static token: every request
 * carries its own short JWT, signed with the Secret API Key and bound to the method, host and path of that request.
 * No error from this file has the key, a part of it, or a token in it, and none keeps the original error as its cause.
 */
const LIFETIME_SECONDS = 120

/** The CDP settings cannot be used. The message never says what the key was. */
export class CdpAuthError extends Error {}

export interface CdpCredentials { id: string; secret: string }

interface Signer { alg: 'EdDSA' | 'ES256'; sign(data: Uint8Array): Promise<Uint8Array> }

/** Null when CDP is not set up. Throws when only one of the two values is there, or when the key id cannot be one. */
export function cdpCredentials(env: Pick<AppEnv, 'CDP_API_KEY_ID' | 'CDP_API_KEY_SECRET'>): CdpCredentials | null {
  const id = env.CDP_API_KEY_ID?.trim() ?? ''
  const secret = env.CDP_API_KEY_SECRET?.trim() ?? ''
  if (!id && !secret) return null
  if (!id || !secret) throw new CdpAuthError('CDP_API_KEY_ID and CDP_API_KEY_SECRET must be set together.')
  if (/[\u0000-\u001f\u007f-\u009f]/.test(id)) throw new CdpAuthError('CDP_API_KEY_ID is not a valid key id.')
  return { id, secret }
}

/** A new token for one request. `target` is the exact URL that is requested. */
export async function cdpJwt({ id, secret }: CdpCredentials, method: string, target: string): Promise<string> {
  const uri = `${method} ${signedTarget(target)}`
  const signer = await signerFor(secret)
  const now = Math.floor(Date.now() / 1000)
  const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')
  const header = { alg: signer.alg, kid: id, typ: 'JWT', nonce }
  const claims = { sub: id, iss: 'cdp', iat: now, nbf: now, exp: now + LIFETIME_SECONDS, uris: [uri] }
  const text = `${base64url(utf8(JSON.stringify(header)))}.${base64url(utf8(JSON.stringify(claims)))}`
  try {
    return `${text}.${base64url(await signer.sign(utf8(text)))}`
  } catch {
    throw new CdpAuthError('The CDP token could not be signed.')
  }
}

/** Host and path as CDP compares them. A URL with anything else in it would not match what is signed. */
function signedTarget(target: string): string {
  let url: URL
  try {
    url = new URL(target)
  } catch {
    throw new CdpAuthError('The facilitator URL is not valid.')
  }
  if (url.protocol !== 'https:') throw new CdpAuthError('A CDP token is only signed for an https URL.')
  if (url.search || url.hash || url.username || url.password) {
    throw new CdpAuthError('With a CDP key, the facilitator URL must be only a host and a path.')
  }
  return url.host + url.pathname
}

async function signerFor(secret: string): Promise<Signer> {
  try {
    return secret.includes('PRIVATE KEY') ? await p256Signer(secret) : await ed25519Signer(secret)
  } catch {
    // Whatever failed may quote its input, so nothing of it is repeated.
    throw new CdpAuthError('CDP_API_KEY_SECRET is not a valid Ed25519 or ECDSA P-256 key.')
  }
}

const ED25519 = { name: 'Ed25519' }
/** PKCS#8 for an Ed25519 key, up to the 32 byte seed. */
const ED25519_PKCS8 = [0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x04, 0x22, 0x04, 0x20]

/** Base64 of 64 bytes: the seed, then the public key. */
async function ed25519Signer(secret: string): Promise<Signer> {
  if (!/^[A-Za-z0-9+/]{86}==$/.test(secret)) throw new Error('not 64 bytes of base64')
  const bytes = base64(secret)
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.of(...ED25519_PKCS8, ...bytes.subarray(0, 32)), ED25519, false, ['sign'])
  const sign = async (data: Uint8Array) => new Uint8Array(await crypto.subtle.sign(ED25519, key, data as BufferSource))
  // Any 32 bytes are a seed, so a damaged secret still signs. Its public half shows whether this is the key CDP knows.
  const publicKey = await crypto.subtle.importKey('raw', bytes.slice(32), ED25519, false, ['verify'])
  const probe = utf8('custos')
  if (!(await crypto.subtle.verify(ED25519, publicKey, await sign(probe) as BufferSource, probe as BufferSource))) throw new Error('halves do not match')
  return { alg: 'EdDSA', sign }
}

const SEQUENCE = 0x30
const INTEGER = 0x02
const OCTET_STRING = 0x04
const OID = 0x06
/** The [0] field of a SEC1 key, which names its curve. */
const PARAMETERS = 0xa0
/** 1.2.840.10045.2.1 */
const EC_PUBLIC_KEY = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01]
/** 1.2.840.10045.3.1.7 */
const P256 = [0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07]

/** PEM, as SEC1 (EC PRIVATE KEY) or PKCS#8 (PRIVATE KEY), also with its line breaks stored as backslash and n. */
async function p256Signer(secret: string): Promise<Signer> {
  const pem = /-----BEGIN (EC )?PRIVATE KEY-----([\s\S]*?)-----END \1PRIVATE KEY-----/.exec(secret.replace(/\\r|\\n/g, '\n'))
  if (!pem) throw new Error('not a private key PEM')
  const der = base64(pem[2]!.replace(/\s+/g, ''))
  const pkcs8 = pem[1] ? fromSec1(der) : checkedPkcs8(der)
  const key = await crypto.subtle.importKey('pkcs8', pkcs8 as BufferSource, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
  return {
    alg: 'ES256',
    // Web Crypto answers r and s as 64 raw bytes, the form a JWT needs.
    sign: async (data) => new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, data as BufferSource)),
  }
}

/** Web Crypto reads PKCS#8 only, so a SEC1 key is wrapped in it. A key that does not name its curve is refused. */
function fromSec1(der: Uint8Array): Uint8Array {
  const [version, privateKey, parameters] = fields(only(der, SEQUENCE))
  if (version?.tag !== INTEGER || privateKey?.tag !== OCTET_STRING || parameters?.tag !== PARAMETERS) throw new Error('not a SEC1 key')
  if (!equal(only(parameters.body, OID), P256)) throw new Error('not P-256')
  const algorithm = encoded(SEQUENCE, [...encoded(OID, EC_PUBLIC_KEY), ...encoded(OID, P256)])
  return Uint8Array.from(encoded(SEQUENCE, [...encoded(INTEGER, [0]), ...algorithm, ...encoded(OCTET_STRING, der)]))
}

function checkedPkcs8(der: Uint8Array): Uint8Array {
  const [version, algorithm] = fields(only(der, SEQUENCE))
  if (version?.tag !== INTEGER || algorithm?.tag !== SEQUENCE) throw new Error('not a PKCS#8 key')
  const [type, curve] = fields(algorithm.body)
  if (type?.tag !== OID || !equal(type.body, EC_PUBLIC_KEY) || curve?.tag !== OID || !equal(curve.body, P256)) throw new Error('not P-256')
  return der
}

interface Field { tag: number; body: Uint8Array }

/** The DER values that follow each other in `bytes`. */
function fields(bytes: Uint8Array): Field[] {
  const found: Field[] = []
  let at = 0
  while (at < bytes.length) {
    const tag = bytes[at]!
    let length = bytes[at + 1] ?? NaN
    at += 2
    if (length >= 0x80) {
      // The long form: how many bytes hold the length. No key here needs more than two.
      const size = length - 0x80
      if (size < 1 || size > 2) throw new Error('bad DER')
      length = 0
      for (let i = 0; i < size; i += 1) length = length * 256 + (bytes[at + i] ?? NaN)
      at += size
    }
    if (!(at + length <= bytes.length)) throw new Error('bad DER')
    found.push({ tag, body: bytes.subarray(at, at + length) })
    at += length
  }
  return found
}

/** The content of the one value in `bytes`, which must have this tag. */
function only(bytes: Uint8Array, tag: number): Uint8Array {
  const all = fields(bytes)
  if (all.length !== 1 || all[0]!.tag !== tag) throw new Error('bad DER')
  return all[0]!.body
}

function encoded(tag: number, body: ArrayLike<number>): number[] {
  const { length } = body
  const size = length < 0x80 ? [length] : length < 0x100 ? [0x81, length] : [0x82, length >> 8, length & 0xff]
  return [tag, ...size, ...Array.from(body)]
}

const equal = (bytes: Uint8Array, expected: number[]): boolean => bytes.length === expected.length && expected.every((byte, i) => bytes[i] === byte)
const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text)
const base64 = (text: string) => Uint8Array.from(atob(text), (char) => char.charCodeAt(0))
const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
