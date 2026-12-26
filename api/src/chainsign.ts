import { ed25519 } from '@noble/curves/ed25519.js'
import { p256 } from '@noble/curves/nist.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { blake2b } from '@noble/hashes/blake2.js'
import { HttpError } from './http'
import { hexToBytes, keccak256 } from './keccak'
import { readAccount as readNear, readKeys, session as nearSession } from './near/rpc'
import { publicKey as nearPublicKey, keyBytes as nearKeyBytes, TAG_MESSAGE } from './near/tx'
import { NON_EVM, type NonEvmChain } from './policychain'
import { recoverAddress } from './secp'
import { nearNonce, SIGN_DOMAIN } from './signing'
import { base58Decode, base64Decode, base64Encode } from './solana/bytes'
import { FELT_PRIME, parseFelt } from './starknet/felt'
import { isValidSignature } from './starknet/rpc'
import { messageHash } from './starknet/typed'
import { readAccount as readStellar, session as stellarSession } from './stellar/rpc'
import { keyBytes as stellarKeyBytes } from './stellar/strkey'
import { bytesToAddress } from './sui/address'
import { verifyPersonalMessage } from './sui/rpc'
import { workchainOf } from './ton/address'
import { bytesToHex, fromBase64, parseRoot } from './ton/cell'
import { readWallet, session as tonSession } from './ton/rpc'
import { sha256 } from './ton/sha256'
import { readStateInit } from './ton/tlb'
import { readWalletState, walletCode } from './ton/wallet'
import { evmHex } from './tron/address'
import { readAccount as readTron } from './tron/rpc'
import type { AppEnv } from './types'

/**
 * Checks that `signer` signed `message` on a chain that is not an EVM one, in the form its wallets produce:
 *
 *   solana    Ed25519 over the text (signMessage)
 *   stellar   SEP-53: Ed25519 over SHA-256 of "Stellar Signed Message:\n" and the text
 *   tron      TIP-191 (signMessageV2): secp256k1 over keccak256 of the prefix, the length and the text
 *   sui       signPersonalMessage: any scheme the network knows
 *   near      NEP-413: Ed25519 with a full access key of the account
 *   ton       TON Connect signData (text): Ed25519 with the key in the wallet contract
 *   starknet  SNIP-12 typed data: the account contract decides
 *
 * A signature that holds is not enough where an account can change its keys (Stellar, Tron, Sui, NEAR, TON, Starknet): then
 * the chain has to say that the key still controls the account. When no node can say so the answer is a 502, never a yes.
 */

const DEADLINE_MS = 12_000
/** How far the clock of a TON wallet may be off, and how old its signature may be. */
const TON_WINDOW = 900
const MAX_PROOF = 16_384

const utf8 = (text: string) => new TextEncoder().encode(text)
const bad = (message: string): never => {
  throw new HttpError(400, message)
}
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}

function unavailable(chain: NonEvmChain): never {
  throw new HttpError(502, `No ${NON_EVM[chain].name} node could confirm that this key controls the account. Nothing was changed. Try again in a minute.`)
}

/** RFC 8032 rules, so there is one valid encoding and no signature under a weak key. */
function ed25519Valid(signature: Uint8Array, message: Uint8Array, key: Uint8Array): boolean {
  try {
    return ed25519.verify(signature, message, key, { zip215: false })
  } catch {
    return false
  }
}

/** The 64 bytes of an Ed25519 signature in base64, base58 or hex. */
function signature64(value: unknown): Uint8Array {
  if (typeof value === 'string' && value.length <= 130) {
    const hex = /^(?:0x)?([0-9a-fA-F]{128})$/.exec(value)?.[1]
    if (hex) return hexToBytes(`0x${hex}`)
    // Most base58 signatures have 88 characters and read as base64 too, but then as 66 bytes. 64 bytes in base64 end with "==",
    // which base58 does not have, so a text can only be one of the two.
    for (const bytes of [base64Decode(value), base58Decode(value)]) if (bytes?.length === 64) return bytes
  }
  return bad('signature must be a 64-byte Ed25519 signature in base64 or base58.')
}

export async function verifyChainSignature(env: AppEnv, chain: NonEvmChain, signer: string, message: string, proof: unknown, now: number): Promise<boolean> {
  if (JSON.stringify(proof ?? null).length > MAX_PROOF) return bad('signature is too large.')
  const signal = AbortSignal.timeout(DEADLINE_MS)
  switch (chain) {
    case 'solana': return ed25519Valid(signature64(proof), utf8(message), base58Decode(signer)!)
    case 'stellar': return stellar(env, signer, message, proof, signal)
    case 'tron': return tron(env, signer, message, proof, signal)
    case 'sui': return sui(env, signer, message, proof, signal)
    case 'near': return near(env, signer, message, proof, signal)
    case 'ton': return ton(env, signer, message, proof, now, signal)
    case 'starknet': return starknet(env, signer, message, proof, signal)
  }
}

async function stellar(env: AppEnv, signer: string, message: string, proof: unknown, signal: AbortSignal): Promise<boolean> {
  if (!signer.startsWith('G')) return bad('A Stellar contract account (C...) cannot sign a message. Use a G... account.')
  const signature = signature64(proof)
  if (!ed25519Valid(signature, sha256(utf8(`Stellar Signed Message:\n${message}`)), stellarKeyBytes(signer))) return false
  // The key in the address can be switched off, or be one of several that only act together.
  const account = await readStellar(stellarSession(env, signal), signer)
  if (account.kind !== 'ok') return unavailable('stellar')
  const { exists, signers, med } = account.value
  if (!exists) return true
  const weight = signers.find((item) => item.key === signer)?.weight ?? 0
  return weight > 0 && weight >= med
}

const TRON_PREFIX = '\x19TRON Signed Message:\n'

export function tronDigest(message: string): Uint8Array {
  const body = utf8(message)
  return hexToBytes(keccak256(concat(utf8(`${TRON_PREFIX}${body.length}`), body)))
}

async function tron(env: AppEnv, signer: string, message: string, proof: unknown, signal: AbortSignal): Promise<boolean> {
  const found = typeof proof === 'string' ? recoverAddress(tronDigest(message), proof.startsWith('0x') ? proof : `0x${proof}`) : null
  if (found === null) return bad('signature must be the 65-byte hex signature of signMessageV2.')
  if (found !== evmHex(signer)) return false
  // An owner permission can hand the account to other keys. The address then no longer says who controls it.
  const account = await readTron(env, signer, signal)
  if (account.kind !== 'ok') return unavailable('tron')
  const permission = account.value.ownerPermission
  if (permission === null) return true
  const keys = permission.keys as { address: string; weight: bigint }[]
  return keys.some((key) => key.address === signer && key.weight >= (permission.threshold as bigint))
}

/** Intent (personal message, version 0, app 0), then the text as a BCS vector<u8>. */
export function suiDigest(message: string): Uint8Array {
  const body = utf8(message)
  const length: number[] = []
  for (let rest = body.length; ; rest >>>= 7) {
    length.push(rest > 127 ? (rest & 127) | 128 : rest)
    if (rest < 128) break
  }
  return blake2b(concat(Uint8Array.of(3, 0, 0, ...length), body), { dkLen: 32 })
}

async function sui(env: AppEnv, signer: string, message: string, proof: unknown, signal: AbortSignal): Promise<boolean> {
  const bytes = typeof proof === 'string' ? base64Decode(proof) : null
  if (!bytes || bytes.length < 97) return bad('signature must be the base64 signature that signPersonalMessage returns.')
  const flag = bytes[0]!
  if (flag <= 2) {
    // The three plain schemes carry their key, so they are checked here first and a wrong one never reaches a node.
    const [signature, key] = [bytes.subarray(1, 65), bytes.subarray(65)]
    if (key.length !== (flag === 0 ? 32 : 33)) return bad('signature has the wrong length.')
    if (bytesToAddress(blake2b(concat(Uint8Array.of(flag), key), { dkLen: 32 })) !== signer) return false
    const digest = suiDigest(message)
    try {
      const valid = flag === 0 ? ed25519Valid(signature, digest, key) : (flag === 1 ? secp256k1 : p256).verify(signature, digest, key, { prehash: true, lowS: true })
      if (!valid) return false
    } catch {
      return false
    }
  }
  const answer = await verifyPersonalMessage(env, signer, base64Encode(utf8(message)), proof as string, signal)
  return answer ?? unavailable('sui')
}

const u32le = (value: number) => Uint8Array.of(value & 255, (value >>> 8) & 255, (value >>> 16) & 255, value >>> 24)
const borshText = (text: string) => concat(u32le(utf8(text).length), utf8(text))

export function nearDigest(message: string, callbackUrl: string | null): Uint8Array {
  return sha256(concat(u32le(TAG_MESSAGE), borshText(message), nearNonce(message), borshText(SIGN_DOMAIN), callbackUrl === null ? Uint8Array.of(0) : concat(Uint8Array.of(1), borshText(callbackUrl))))
}

async function near(env: AppEnv, signer: string, message: string, proof: unknown, signal: AbortSignal): Promise<boolean> {
  const shape = 'signature must be { "publicKey": "ed25519:...", "signature": "<base64>" } from a NEP-413 signMessage.'
  if (!isRecord(proof) || typeof proof.publicKey !== 'string') return bad(shape)
  const key = nearPublicKey(proof.publicKey)
  if (key === null || !key.startsWith('ed25519:')) return bad('publicKey must be an ed25519 key. Other NEAR key types cannot sign a policy.')
  const callback = proof.callbackUrl ?? null
  if (callback !== null && (typeof callback !== 'string' || !callback.startsWith(`https://${SIGN_DOMAIN}/`))) return bad(`callbackUrl must be a page of https://${SIGN_DOMAIN}.`)
  if (!ed25519Valid(signature64(proof.signature), nearDigest(message, callback), nearKeyBytes(key))) return false
  // An account ID says nothing about its keys, and even an implicit account can have other ones.
  const on = nearSession(env, signal)
  const keys = await readKeys(on, signer)
  if (keys.kind !== 'ok') return unavailable('near')
  if (keys.value.size === 0) return signer === bytesToHex(nearKeyBytes(key)) && !(await nearExists(env, signer, signal))
  const found = keys.value.get(key)
  return found !== undefined && found.isFull && !found.isGas
}

async function nearExists(env: AppEnv, id: string, signal: AbortSignal): Promise<boolean> {
  const answer = await readNear(nearSession(env, signal), id)
  return answer.kind === 'ok' ? answer.value.exists : unavailable('near')
}

function u32be(value: number): Uint8Array {
  return Uint8Array.of(value >>> 24, (value >>> 16) & 255, (value >>> 8) & 255, value & 255)
}

export function tonDigest(message: string, signer: string, timestamp: number): Uint8Array {
  const [domain, body] = [utf8(SIGN_DOMAIN), utf8(message)]
  const time = concat(u32be(Math.floor(timestamp / 2 ** 32)), u32be(timestamp >>> 0))
  return sha256(concat(
    Uint8Array.of(255, 255), utf8('ton-connect/sign-data/'), u32be(workchainOf(signer)), hexToBytes(`0x${signer.split(':')[1]}`),
    u32be(domain.length), domain, time, utf8('txt'), u32be(body.length), body,
  ))
}

async function ton(env: AppEnv, signer: string, message: string, proof: unknown, now: number, signal: AbortSignal): Promise<boolean> {
  if (!isRecord(proof)) return bad('signature must be { "signature": "<base64>", "timestamp": <seconds>, "domain": "custosprotocol.com" } from a TON Connect signData.')
  const { timestamp, domain } = proof
  if (domain !== SIGN_DOMAIN) return bad(`The signature must be made for the domain ${SIGN_DOMAIN}.`)
  if (typeof timestamp !== 'number' || !Number.isSafeInteger(timestamp) || Math.abs(now - timestamp) > TON_WINDOW) return bad('The signature was not made in the last 15 minutes.')
  const signature = signature64(proof.signature)
  const key = await tonKey(env, signer, proof.stateInit, signal)
  return key !== null && ed25519Valid(signature, tonDigest(message, signer, timestamp), key)
}

/** The key the wallet contract itself checks requests with. An address that was never used brings its contract in stateInit. */
async function tonKey(env: AppEnv, signer: string, stateInit: unknown, signal: AbortSignal): Promise<Uint8Array | null> {
  const account = await readWallet(tonSession(env, signal), signer)
  if (account.kind !== 'ok') return unavailable('ton')
  let [code, data] = [account.value.codeHash, account.value.data]
  if (account.value.status !== 'active') {
    if (typeof stateInit !== 'string' || !fromBase64(stateInit)) return bad('This wallet has no contract on TON yet. Send stateInit (walletStateInit from the wallet, base64) with the signature.')
    let init
    try {
      init = readStateInit(parseRoot(stateInit))
    } catch {
      return bad('stateInit could not be read.')
    }
    if (init.id !== signer.split(':')[1]) return bad('stateInit does not belong to this address.')
    ;[code, data] = [init.code?.id ?? null, init.data]
  }
  const known = walletCode(code)
  const state = known && readWalletState(known.layout, data, workchainOf(signer))
  if (!state) return bad('The contract at this address is not a standard TON wallet, so its key cannot be read.')
  return state.signatureAllowed ? state.publicKey : null
}

async function starknet(env: AppEnv, signer: string, message: string, proof: unknown, signal: AbortSignal): Promise<boolean> {
  const list = isRecord(proof) ? proof.signature : proof
  const felts = Array.isArray(list) ? list.map((item) => parseFelt(typeof item === 'string' ? item : null, true)) : []
  if (felts.length === 0 || felts.length > 64 || felts.some((felt) => felt === null || felt >= FELT_PRIME)) return bad('signature must be the list of felts that wallet_signTypedData returns.')
  const answer = await isValidSignature(env, signer, messageHash(message, signer), felts as bigint[], signal)
  if (answer === 'not_deployed') return bad('This account is not deployed on Starknet mainnet yet, and only a deployed account can confirm a signature. Send any transaction from it first.')
  return answer === null ? unavailable('starknet') : answer === 'valid'
}
