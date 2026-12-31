import { hexToBigInt, hexToString, keccak256, stringToBytes } from 'viem'
import { privateKeyToAccount } from 'viem/accounts'
import { findPlan, parseUsd, PLANS } from '../../api/src/billing/config'
import { planView } from '../../api/src/billing/plans'
import type { Account, BillingDb, BillingStatement } from '../../api/src/billing/store'
import { claimTransfer, parseClaim } from '../../api/src/billing/transfer'
import { paymentRequired, requirements } from '../../api/src/billing/x402'
import { decodeHeader, encodeHeader } from '../src/billing'
import type { Eip1193Provider } from '../src/wallet'

/** Written out here on purpose, so a change to a constant fails a test. */
export const WALLET = '0x46812349266F3D638871080CdF10e8502DC57d03'
export const USDC = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
export const KEY = `custos_${'a'.repeat(24)}_${'b'.repeat(64)}`
export const EXTRA_KEY = `custos_${'c'.repeat(24)}_${'d'.repeat(64)}`
export const TX = `0x${'ab'.repeat(32)}`
/** The code of the wallet that failed in the live test: a delegation to a smart account (EIP-7702). */
export const DELEGATED = '0xef010069007702764179f14f51cdce752f4f775d74e139'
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
/** The 402 for a payment that the facilitator refused, with its reason in the text as the API writes it. */
export const notVerified = (reason: string, micros = 1_000_000): Response => paymentRequired(micros, resource, `The payment did not verify (${reason}).`)
/** What the API says before a direct transfer, and while Base confirms it. */
export const ready = (micros: number, change: Json = {}): Response =>
  Response.json({ status: 'ready', payTo: WALLET, asset: USDC, network: 'eip155:8453', amountAtomic: String(micros), confirmationsNeeded: 100, ...change })
export const waiting = (confirmations: number, code = 'transfer_pending'): Response =>
  Response.json({ status: 'pending', code, confirmations, confirmationsNeeded: 100, message: 'For programs.' }, { status: 202 })

/** Answers by "METHOD /path", and records every request. A payment asks for "PAID /path". `base` is the public RPC of Base. */
export function fakeApi(routes: Record<string, (sent: Sent) => Response | Promise<Response>>) {
  const sent: Sent[] = []
  /** The code it reports for every address. Null: it is down. */
  const base = { code: null as string | null, asked: [] as Json[] }
  const fetch = async (url: string, init: RequestInit): Promise<Response> => {
    if (url === 'https://mainnet.base.org') {
      base.asked.push(JSON.parse(String(init.body)) as Json)
      if (base.code === null) throw new TypeError('Failed to fetch')
      return Response.json({ jsonrpc: '2.0', id: 1, result: base.code })
    }
    const request: Sent = {
      method: init.method!, path: new URL(url).pathname, headers: new Headers(init.headers), body: init.body ? JSON.parse(String(init.body)) as Json : {},
    }
    if (new URL(url).origin !== 'https://api.custosprotocol.com') throw new Error(`unexpected url ${url}`)
    sent.push(request)
    const route = routes[`${request.headers.has('PAYMENT-SIGNATURE') ? 'PAID' : request.method} ${request.path}`]
    if (!route) throw new Error(`no route for ${request.method} ${request.path}`)
    return route(request)
  }
  return { fetch, sent, routes, base, paid: () => sent.filter((item) => item.headers.has('PAYMENT-SIGNATURE')) }
}

/** What the calldata of a USDC transfer by `from` makes the token emit. */
export const transferLog = ({ from, to, data }: Json): Json =>
  ({ address: to, topics: [keccak256(stringToBytes('Transfer(address,address,uint256)')), `0x${from.slice(2).toLowerCase().padStart(64, '0')}`, `0x${data.slice(10, 74)}`], data: `0x${data.slice(74)}` })

/**
 * The real API code for both transfer routes, over a mock Base and a database that takes every credit of one account
 * without a plan. The transaction TX has 100 confirmations and the events that `logs` returns, or is not there for null.
 * `fetch` answers for that Base and leaves everything else to `others`.
 */
export function realTransferApi(others: typeof fetch, logs: () => Json[] | null) {
  const row = { id: `acct_${'a'.repeat(24)}`, plan: null, plan_checks: 0, plan_expires_at: 0, plan_payment_id: null, free_month: '', free_used: 0, prepaid_micros: 5_000_000, last_check_at: null, last_reminder_at: null } as unknown as Account
  // Only the account is there. The second statement of a credit returns it, and nothing else is found.
  const statement: BillingStatement = { bind: () => statement, run: async () => ({ results: [] }) }
  const db: BillingDb = { prepare: () => statement, batch: async <T>(all: BillingStatement[]) => all.map((_, i) => ({ results: (i === 1 ? [row] : []) as T[] })) }
  const env = { RPC_URL_8453: 'https://base.test/' } as Parameters<typeof claimTransfer>[1]
  const handle = async ({ headers, path, body }: Sent): Promise<Response> => {
    const { amountUsd, plan: id, ...fields } = body
    const plan = findPlan(id)
    const request = new Request(`https://api.custosprotocol.com${path}`, { headers: { ...Object.fromEntries(headers), Origin: 'https://custosprotocol.com' } })
    try {
      return await claimTransfer(request, env, db, row, { plan, amount: plan ? plan.priceMicros : parseUsd(amountUsd)! }, parseClaim(fields))
    } catch (err) {
      const { status, body: refusal } = err as { status: number; body: Json }
      return Response.json(refusal, { status })
    }
  }
  const answer = async (url: string, init: RequestInit): Promise<Response> => {
    if (url !== 'https://base.test/') return others(url, init)
    const { method } = JSON.parse(String(init.body)) as { method: string }
    const found = logs()
    const result = {
      eth_chainId: '0x2105', eth_blockNumber: '0xb3',
      eth_getTransactionReceipt: found && { transactionHash: TX, status: '0x1', blockNumber: '0x50', blockHash: '0xb1', logs: found },
      eth_getBlockByNumber: { hash: '0xb1', timestamp: `0x${Math.floor(Date.now() / 1000).toString(16)}` },
    }[method]
    return Response.json({ jsonrpc: '2.0', id: 1, result })
  }
  return { handle, fetch: answer as typeof fetch }
}

/** An injected wallet that really signs. It sends nothing anywhere: a transaction only gets the hash that `onSend` returns. */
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
    /** The code at its address, on the chain it is on. Null: the wallet does not say. */
    code: '0x' as string | null,
    /** The messages it signed (personal_sign), and the transactions it was asked to send and accepted. */
    messages: [] as string[],
    sent: [] as Json[],
    onProve: async (): Promise<void> => {},
    onSend: async (): Promise<unknown> => TX,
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
        case 'eth_getCode':
          if (wallet.code === null) throw Object.assign(new Error('The method is not supported.'), { code: 4200 })
          return wallet.code
        case 'personal_sign': {
          await wallet.onProve()
          const message = hexToString(first)
          wallet.messages.push(message)
          return payer.signMessage({ message })
        }
        case 'eth_sendTransaction': {
          const hash = await wallet.onSend()
          wallet.sent.push(first)
          return hash
        }
        default: throw new Error(`unexpected method ${method}`)
      }
    },
    on(event, listener) { wallet.listeners.set(event, (wallet.listeners.get(event) ?? new Set()).add(listener as () => void)) },
    removeListener(event, listener) { wallet.listeners.get(event)?.delete(listener as () => void) },
  }
  return wallet
}
