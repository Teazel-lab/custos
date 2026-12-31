import type { AppEnv } from '../types'

/** The only wallet that receives deposits and plan payments. A constant and not a variable, so no setting can redirect a payment. */
export const PAY_TO = '0x46812349266F3D638871080CdF10e8502DC57d03'

/** Native USDC on Base. It has 6 decimals, so one atomic unit is one micro-USD. */
export const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'
/** The EIP-712 domain of that contract. An x402 client signs with it. */
export const USDC_DOMAIN = { name: 'USD Coin', version: '2' } as const
/** Base mainnet, as x402 version 1 and version 2 name it. */
export const NETWORK_V1 = 'base'
export const NETWORK_V2 = 'eip155:8453'

export const PRICE_MICROS = 5_000
export const MIN_DEPOSIT_MICROS = 1_000_000
/** One deposit can be at most $1,000,000, which keeps every sum far below the safe integer limit. */
export const MAX_DEPOSIT_MICROS = 1_000_000_000_000
/** A direct transfer counts once it has this many confirmations. Base makes five a second, so that takes about 20 seconds. */
export const TRANSFER_CONFIRMATIONS = 100
/** How long after it was sent a direct transfer can be claimed. */
export const TRANSFER_MAX_AGE_MS = 7 * 86_400_000
/** How far the time in a wallet proof may be from now, either way. Wide, because the clock of a computer can be wrong. */
export const PROOF_WINDOW_MS = 2 * 86_400_000
export const FREE_MONTHLY_CHECKS = 25
export const REMINDER_MS = 30 * 86_400_000

export type PlanId = 'starter' | 'team' | 'company'

/** A 30-day pass, paid once. It does not renew by itself. */
export interface Plan {
  id: PlanId
  name: string
  description: string
  /** The exact price. A payment of any other amount is refused. */
  priceMicros: number
  /** Checks one payment adds. */
  checks: number
  /** API keys that work at the same time, with the primary key counted. */
  maxKeys: number
  /** Checks a minute. For a plan with a `limiter`, wrangler.jsonc must say the same number. */
  checksPerMinute: number
  /** The binding that counts this plan's checks per account. Null: the standard limit per IP address and nothing more. */
  limiter: 'TEAM_LIMIT' | 'COMPANY_LIMIT' | null
}

/** Smallest first. The order is what makes a plan smaller or larger than another. */
export const PLANS: readonly Plan[] = [
  { id: 'starter', name: 'Starter', description: 'Checks for one agent or developer, with one API key.', priceMicros: 29_000_000, checks: 6_000, maxKeys: 1, checksPerMinute: 60, limiter: null },
  { id: 'team', name: 'Team', description: 'For a company with several agents: up to 10 API keys that share one balance.', priceMicros: 109_000_000, checks: 23_000, maxKeys: 10, checksPerMinute: 300, limiter: 'TEAM_LIMIT' },
  { id: 'company', name: 'Company', description: 'For a larger company: up to 50 API keys that share one balance, and the highest rate limit.', priceMicros: 229_000_000, checks: 47_000, maxKeys: 50, checksPerMinute: 1_000, limiter: 'COMPANY_LIMIT' },
]
export const PLAN_DAYS = 30
export const PLAN_MS = PLAN_DAYS * 86_400_000
/** Without a plan only the primary key works. */
export const FREE_MAX_KEYS = 1

export const findPlan = (id: unknown): Plan | null => PLANS.find((plan) => plan.id === id) ?? null

export const PRICE_USD = '0.005'
export const MIN_DEPOSIT_USD = '1.00'
export const ACCOUNTS_URL = 'https://api.custosprotocol.com/v1/accounts'
export const ACCOUNT_URL = 'https://api.custosprotocol.com/v1/account'
export const DEPOSIT_URL = 'https://api.custosprotocol.com/v1/deposit'
export const PLANS_URL = 'https://api.custosprotocol.com/v1/plans'
export const SUBSCRIBE_URL = 'https://api.custosprotocol.com/v1/subscribe'
export const KEYS_URL = 'https://api.custosprotocol.com/v1/account/keys'
export const TERMS_URL = 'https://custosprotocol.com/terms'

/** Written for callers. A Custos API key is not a wallet key, and only the first belongs here. */
export const WALLET_KEY_REFUSED = 'This API does not accept private keys or seed phrases. A Custos API key is not a wallet key.'

const on = (value: string | undefined): boolean => value === 'true' || value === '1'

/** Off unless BILLING_ENABLED is `true` or `1`. Off means the API behaves as if this folder did not exist. */
export function billingEnabled(env: AppEnv): boolean {
  return on(env.BILLING_ENABLED)
}

/** With billing on, a check without an API key is refused unless this is set. For moving existing callers over. */
export function keylessAllowed(env: AppEnv): boolean {
  return on(env.BILLING_ALLOW_KEYLESS)
}

/** `1500000` is `1.50`. Integer math only. */
export function usd(micros: number): string {
  const fraction = String(micros % 1_000_000).padStart(6, '0').replace(/0{1,4}$/, '')
  return `${Math.floor(micros / 1_000_000)}.${fraction}`
}

/** A decimal dollar amount as micro-USD, or null. Reads digits, never a float. */
export function parseUsd(value: unknown): number | null {
  const match = /^(\d{1,7})(?:\.(\d{1,6}))?$/.exec(typeof value === 'number' ? String(value) : typeof value === 'string' ? value : '')
  if (!match) return null
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'))
}

export function checksFor(micros: number): number {
  return Math.floor(micros / PRICE_MICROS)
}
