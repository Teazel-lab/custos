import { secp256k1 } from '@noble/curves/secp256k1.js'
import { beforeEach } from 'vitest'
import { proofMessage, type WalletProof } from '../src/billing/proof'
import { hexToBytes, keccak256 } from '../src/keccak'
import { personalDigest } from '../src/policy'
import type { AppEnv } from '../src/types'
import { env, send, START, WALLET, type Json, type Options } from './billing-harness'

/** Shared by the tests of direct transfers, on top of billing-harness.ts. Base is a mock: nothing here is sent or read anywhere. */

/** With a path that must never show up in a log or an answer, as an RPC key would. */
export const BASE_RPC = 'https://base.test/rpc-secret'
/** Written out here on purpose, so a change to a constant fails a test. */
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
export const AUTHORIZATION_USED = '0x98de503528ee59b575ef0c0a2576a82497bfc029a5685b209e9ec333479b10a5'
const HEAD = 40_000_000

const hex = (value: number | bigint) => `0x${value.toString(16)}`
const word = (value: number | bigint) => `0x${value.toString(16).padStart(64, '0')}`
const topic = (address: string) => `0x${address.slice(2).toLowerCase().padStart(64, '0')}`

export let base: {
  chainId: string
  head: number
  receipts: Map<string, Json>
  /** The block at a height, as the chain has it now. */
  block: (height: number) => Json | null
  /** The addresses with code on them, in lower case. Everything else is a plain wallet. */
  contracts: Set<string>
  /** What a contract wallet answers to isValidSignature, or throws. */
  accepts: (call: { to: string; digest: string; signature: string }) => string
  /** Answers instead of the node, for a method it returns something for. */
  instead: (method: string) => Response | Promise<Response> | undefined
  methods: string[]
}
let mined = 0

export const blockHash = (height: number) => keccak256(new TextEncoder().encode(String(height)))

beforeEach(() => {
  base = {
    chainId: '0x2105',
    head: HEAD,
    receipts: new Map(),
    // Five blocks a second, and a time in whole seconds.
    block: (height) => ({ number: hex(height), hash: blockHash(height), timestamp: hex(Math.floor(START / 1000 - (HEAD - height) / 5)) }),
    contracts: new Set(),
    accepts: () => { throw new Error('execution reverted') },
    instead: () => undefined,
    methods: [],
  }
  const others = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    if (String(input) !== BASE_RPC) return others(input, init)
    const { id, method, params } = JSON.parse(String(init?.body)) as { id: number; method: string; params: any[] }
    base.methods.push(method)
    const instead = await base.instead(method)
    if (instead) return instead
    try {
      return Response.json({ jsonrpc: '2.0', id, result: node(method, params) })
    } catch (err) {
      return Response.json({ jsonrpc: '2.0', id, error: { code: 3, message: (err as Error).message } })
    }
  }
})

function node(method: string, params: any[]): unknown {
  switch (method) {
    case 'eth_chainId': return base.chainId
    case 'eth_blockNumber': return hex(base.head)
    case 'eth_getTransactionReceipt': return base.receipts.get(params[0]) ?? null
    case 'eth_getBlockByNumber': return base.block(Number(params[0]))
    case 'eth_call': {
      const { to, data } = params[0] as { to: string; data: string }
      if (!base.contracts.has(to)) return '0x'
      const at = (byte: number) => data.slice(10 + byte * 2)
      if (!data.startsWith('0x1626ba7e') || BigInt(`0x${at(32).slice(0, 64)}`) !== 64n) throw new Error('not isValidSignature(bytes32,bytes)')
      return base.accepts({ to, digest: `0x${at(0).slice(0, 64)}`, signature: `0x${at(96).slice(0, Number(`0x${at(64).slice(0, 64)}`) * 2)}` })
    }
    default: throw new Error(`the API asked Base for ${method}`)
  }
}

/** A Transfer event, by the USDC contract unless another one is named. */
export const moved = (from: string, to: string, value: number | bigint, token = USDC): Json =>
  ({ address: token, topics: [TRANSFER, topic(from), topic(to)], data: word(value), removed: false })
/** What USDC adds to the transfer of an x402 payment. */
export const authorized = (from: string): Json => ({ address: USDC, topics: [AUTHORIZATION_USED, topic(from), `0x${'cd'.repeat(32)}`], data: '0x', removed: false })

/** Puts a transaction with these events on the chain and returns its hash. */
export function mine(logs: Json[], { confirmations = 100, status = '0x1' }: { confirmations?: number; status?: string } = {}): string {
  const transactionHash = `0x${(++mined).toString(16).padStart(64, 'e')}`
  const height = base.head - confirmations + 1
  // Nodes write addresses and hashes in either case.
  base.receipts.set(transactionHash, { transactionHash: transactionHash.toUpperCase().replace('0X', '0x'), status, blockNumber: hex(height), blockHash: blockHash(height), logs })
  return transactionHash
}

/** A wallet with a real key. Throwaway keys, for tests only. */
export interface Wallet { address: string; sign(message: string): string }
export function walletOf(seed: string): Wallet {
  const key = hexToBytes(`0x${seed.repeat(32)}`)
  return {
    address: `0x${keccak256(secp256k1.getPublicKey(key, false).subarray(1)).slice(26)}`,
    sign(message) {
      const signed = secp256k1.sign(personalDigest(message), key, { prehash: false, format: 'recovered' })
      return `0x${[...signed.subarray(1), signed[0]! + 27].map((byte) => byte.toString(16).padStart(2, '0')).join('')}`
    },
  }
}
export const BUYER = walletOf('31')
export const STRANGER = walletOf('32')
/** The transfer that pays for an order of `micros`. */
export const paid = (micros: number, options: Parameters<typeof mine>[1] = {}, wallet = BUYER): string => mine([moved(wallet.address, WALLET, micros)], options)

/** What the wallet signs for an account, as the fields of a claim. `over` changes the text that is signed. */
export function proofBy(wallet: Wallet, accountId: string, over: Partial<WalletProof> = {}): Json {
  const text = { domain: 'custosprotocol.com', address: wallet.address, accountId, nonce: 'abcdef123456', issuedAt: new Date().toISOString(), ...over }
  return { from: wallet.address, nonce: text.nonce, issuedAt: text.issuedAt, signature: wallet.sign(proofMessage(text)) }
}

export const baseEnv = (extra: Partial<AppEnv> = {}) => env({ RPC_URL_8453: BASE_RPC, ...extra })
/** A request to the route for `order`, with a proof by BUYER unless the body brings its own. */
export const claim = (account: { id: string; key: string }, order: Json, options: Options = {}) =>
  send('POST', 'plan' in order ? '/v1/subscribe/transfer' : '/v1/deposit/transfer', { key: account.key, env: baseEnv(), body: { ...proofBy(BUYER, account.id), ...order }, ...options })
