import { hexToBigInt } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { PLANS } from '../../api/src/billing/config'
import { planView } from '../../api/src/billing/plans'
import { paymentRequired, requirements } from '../../api/src/billing/x402'
import { decodeHeader, encodeHeader } from '../src/billing'
import type { Eip1193Provider } from '../src/wallet'

/** Written out here on purpose, so a change to a constant fails a test. */
export const WALLET = '0x46812349266F3D638871080CdF10e8502DC57d03'
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const KEY = `custos_${'a'.repeat(24)}_${'b'.repeat(64)}`
export const EXTRA_KEY = `custos_${'c'.repeat(24)}_${'d'.repeat(64)}`
export const TX = `0x${'ab'.repeat(32)}`
/** A throwaway key for tests only. */
export const payer = privateKeyToAccount(`0x${'11'.repeat(32)}`)

export type Json = Record<string, any>
export interface Sent { method: string; path: string; headers: Headers; body: Json }

export const resource = { url: 'https://api.custosprotocol.com/v1/deposit', description: 'test' }
/** The real 402 of the API. */
export const terms402 = (micros: number): Response => paymentRequired(micros, resource, 'Payment required to deposit.')
/** The same with one thing changed in the offer. */
export function tampered(micros: number, change: Json): Response {
  return new Response('{}', {
    status: 402,
    headers: { 'PAYMENT-REQUIRED': encodeHeader({ x402Version: 2, resource, accepts: [{ ...requirements(2, micros, resource), ...change }] }) },
  })
}

export const accountBody = (extra: Json = {}): Json => ({
  accountId: `acct_${'a'.repeat(24)}`, plan: null, planChecksRemaining: 0, maxActiveKeys: 1, freeMonthlyRemaining: 20, freeMonthlyLimit: 25,
  freeResetsAt: '2027-01-01T00:00:00.000Z', prepaidChecks: 400, prepaidUsd: '2.00', totalChecksRemaining: 420,
  apiKeys: [{ id: 'primary', name: 'Primary key', primary: true, status: 'active', createdAt: '2026-12-01T00:00:00.000Z' }], ...extra,
})
/** A sign in with email. */
export const SESSION = `custos_web_${'e'.repeat(64)}`
export const sessionBody = (account: Json = accountBody()): Json =>
  ({ sessionToken: SESSION, expiresAt: '2027-01-04T12:00:00.000Z', email: 'ada@example.com', accountId: account.accountId, account })
export const plansBody = { plans: PLANS.map(planView) }
export const credited = (extra: Json = {}): Response => Response.json({ status: 'credited', depositId: 'x', amountUsd: '1.00', checks: 200, transaction: TX, ...extra })
export const paymentOf = (sent: Sent): Json => decodeHeader(sent.headers.get('PAYMENT-SIGNATURE')!)

/** Answers by "METHOD /path", and records every request. A payment asks for "PAID /path". */
export function fakeApi(routes: Record<string, (sent: Sent) => Response | Promise<Response>>) {
  const sent: Sent[] = []
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    const request: Sent = {
      method: init.method!, path: new URL(url).pathname, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) as Json : {},
    }
    if (new URL(url).origin !== 'https://api.custosprotocol.com') throw new Error(`unexpected url ${url}`)
    sent.push(request)
    const route = routes[`${request.headers.has('PAYMENT-SIGNATURE') ? 'PAID' : request.method} ${request.path}`]
    if (!route) throw new Error(`no route for ${request.method} ${request.path}`)
    return route(request)
  }
  return { fetch, sent, routes, paid: () => sent.filter((item) => item.headers.has('PAYMENT-SIGNATURE')) }
}

/** An injected wallet that really signs. */
export function fakeWallet(options: { chainId?: number; usdc?: bigint; knowsBase?: boolean } = {}) {
  const wallet = {
    chainId: options.chainId ?? 8453,
    usdc: options.usdc ?? 1_000_000_000n,
    knowsBase: options.knowsBase ?? true,
    accounts: [payer.address as string],
    methods: [] as string[],
    signed: [] as Json[],
    calls: [] as Json[],
    /** Runs before each signature. Throw to reject it. */
    onSign: async (): Promise<void> => {},
    listeners: new Map<string, Set<() => void>>(),
    emit(event: string) { for (const listener of wallet.listeners.get(event) ?? []) listener() },
    provider: {} as Eip1193Provider,
  }
  wallet.provider = {
    async request({ method, params }) {
      wallet.methods.push(method)
      const [first, second] = (params ?? []) as [any, any]
      switch (method) {
        case 'eth_requestAccounts':
        case 'eth_accounts': return wallet.accounts
        case 'eth_chainId': return `0x${wallet.chainId.toString(16)}`
        case 'wallet_switchEthereumChain':
          if (!wallet.knowsBase) throw Object.assign(new Error('unknown chain'), { code: 4902 })
          wallet.chainId = Number(hexToBigInt(first.chainId))
          return null
        case 'wallet_addEthereumChain':
          wallet.knowsBase = true
          wallet.chainId = Number(hexToBigInt(first.chainId))
          return null
        case 'eth_call':
          wallet.calls.push(first)
          return `0x${wallet.usdc.toString(16).padStart(64, '0')}`
        case 'eth_signTypedData_v4': {
          await wallet.onSign()
          const typed = JSON.parse(second) as Json
          wallet.signed.push(typed)
          const { EIP712Domain: _, ...types } = typed.types
          return payer.signTypedData({ domain: typed.domain, types, primaryType: typed.primaryType, message: typed.message } as never)
        }
        default: throw new Error(`unexpected method ${method}`)
      }
    },
    on(event, listener) { wallet.listeners.set(event, (wallet.listeners.get(event) ?? new Set()).add(listener as () => void)) },
    removeListener(event, listener) { wallet.listeners.get(event)?.delete(listener as () => void) },
  }
  return wallet
}
