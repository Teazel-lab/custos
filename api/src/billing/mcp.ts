import { HttpError } from '../http'
import { allowRequest } from '../ratelimit'
import type { AppEnv } from '../types'
import { withTimeout } from '../time'
import { apiKeyOf, BillingError, callerOf, depositUnconfirmed, isAccessToken, openDepositOf, requirePrimary, unavailable } from './accounts'
import {
  ACCOUNT_URL, ACCOUNTS_URL, billingEnabled, checksFor, DEPOSIT_URL, MIN_DEPOSIT_MICROS, MIN_DEPOSIT_USD, NETWORK_V1, PAY_TO, PLAN_DAYS, PLANS, PRICE_USD,
  SUBSCRIBE_URL, usd, USDC_BASE, type Plan,
} from './config'
import { METER_MS } from './meter'
import { plansView, requirePlanOpen } from './plans'
import { depositAmount, planField, readBalance, readKeys, signIn } from './routes'

const STRING = { type: 'string' }
const NUMBER = { type: 'number' }
const NULLABLE = { type: ['string', 'null'] }

/** Only in answers for an internal account. */
const INTERNAL = { type: 'boolean', description: 'True for an internal account of Custos: its checks are unlimited and not charged, whatever the counts of checks left say.' }

const REMINDER = {
  type: 'object',
  properties: { message: STRING, prepaidChecks: NUMBER, lastCheckAt: NULLABLE },
  required: ['message', 'prepaidChecks', 'lastCheckAt'],
}

const OPEN_DEPOSIT = {
  type: 'object',
  properties: { depositId: STRING, amountUsd: STRING, plan: STRING, status: { type: 'string', enum: ['settling', 'unresolved'] }, createdAt: STRING, message: STRING },
  required: ['depositId', 'amountUsd', 'status', 'createdAt', 'message'],
}

const PLAN_ID = { type: 'string', enum: PLANS.map((plan) => plan.id) }

const KEYS = {
  type: 'array',
  items: {
    type: 'object',
    properties: { id: STRING, name: STRING, primary: { type: 'boolean' }, status: { type: 'string', enum: ['active', 'paused'] }, createdAt: NULLABLE },
    required: ['id', 'name', 'primary', 'status', 'createdAt'],
  },
}

/** The hosted tools that cost one check, like POST /check and POST /check-signature. The others are free. */
export const METERED_TOOLS: ReadonlySet<string> = new Set(['custos_check', 'custos_check_signature'])

/** The `billing` field of a metered check. */
const CHECK_BILLING = {
  type: 'object',
  properties: {
    source: { type: 'string', enum: ['plan', 'free', 'prepaid', 'unmetered'] },
    internal: INTERNAL,
    planChecksRemaining: NUMBER,
    freeMonthlyRemaining: NUMBER,
    prepaidChecks: NUMBER,
    totalChecksRemaining: NUMBER,
    balanceReminder: REMINDER,
  },
  required: ['source'],
}

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }

const BALANCE_TOOL = {
  name: 'custos_balance',
  title: 'Read the check balance',
  description:
    'Read how many Custos checks the account of this connection has left: checks of the active plan, free checks this month, and prepaid checks. ' +
    'It also shows the plan and when it ends. The account is the one that this connection signed in to, or the API key in the Authorization header. Prepaid checks never expire. ' +
    'When openDeposit is present, an earlier payment is still being confirmed: tell the user, and do not sign a new payment yet. ' +
    'When balanceReminder is present, tell the user once. Read-only: it does not check a transaction, and it does not pay, sign, or send anything.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      accountId: STRING,
      internal: INTERNAL,
      plan: {
        type: ['object', 'null'],
        properties: { id: PLAN_ID, checksRemaining: NUMBER, expiresAt: STRING },
        required: ['id', 'checksRemaining', 'expiresAt'],
      },
      planChecksRemaining: NUMBER,
      maxActiveKeys: NUMBER,
      freeMonthlyRemaining: NUMBER,
      freeMonthlyLimit: NUMBER,
      freeResetsAt: STRING,
      prepaidChecks: NUMBER,
      prepaidUsd: STRING,
      totalChecksRemaining: NUMBER,
      pricePerCheckUsd: STRING,
      lastCheckAt: NULLABLE,
      lastReminderAt: NULLABLE,
      apiKeys: KEYS,
      openDeposit: OPEN_DEPOSIT,
      balanceReminder: REMINDER,
    },
    required: ['accountId', 'plan', 'planChecksRemaining', 'maxActiveKeys', 'freeMonthlyRemaining', 'freeMonthlyLimit', 'freeResetsAt', 'prepaidChecks', 'prepaidUsd', 'totalChecksRemaining', 'pricePerCheckUsd', 'lastCheckAt', 'lastReminderAt'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
}

const DEPOSIT_TOOL = {
  name: 'custos_deposit',
  title: 'Get deposit instructions',
  description:
    'Get the instructions for a prepaid Custos deposit over x402: USDC on Base, at least $1, $0.005 per check. ' +
    'It returns instructions only. It does not pay, sign, or send anything. ' +
    'Only the primary API key of the account can deposit: with an extra key it returns an error. ' +
    'While an earlier deposit of the account is still being confirmed, it returns an error that says so: do not sign a new payment then. ' +
    'Never sign a deposit without the explicit yes of the user to the amount and the recipient.',
  inputSchema: {
    type: 'object',
    properties: { amountUsd: { type: 'string', pattern: '^\\d{1,7}(\\.\\d{1,6})?$', description: 'Dollars to deposit, for example "5". Defaults to the minimum, "1".' } },
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      amountUsd: STRING, checks: NUMBER, amountAtomic: STRING, minimumUsd: STRING, pricePerCheckUsd: STRING,
      payTo: STRING, asset: STRING, network: STRING, depositUrl: STRING, balanceUrl: STRING, instructions: STRING, safety: STRING,
    },
    required: ['amountUsd', 'checks', 'amountAtomic', 'minimumUsd', 'pricePerCheckUsd', 'payTo', 'asset', 'network', 'depositUrl', 'balanceUrl', 'instructions', 'safety'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
}

const PLANS_TOOL = {
  name: 'custos_plans',
  title: 'List the plans',
  description:
    `List the Custos plans: price in USDC, checks within ${PLAN_DAYS} days, API keys and rate limit of each, and the rules for renewing and changing. ` +
    'Needs no API key. It does not pay, sign, or send anything.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      plans: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            id: PLAN_ID, name: STRING, description: STRING, priceUsd: STRING, amountAtomic: STRING, periodDays: NUMBER, checks: NUMBER, maxActiveKeys: NUMBER,
            rateLimit: { type: 'object', properties: { checksPerMinute: NUMBER, per: { type: 'string', enum: ['ip', 'account'] } }, required: ['checksPerMinute', 'per'] },
          },
          required: ['id', 'name', 'description', 'priceUsd', 'amountAtomic', 'periodDays', 'checks', 'maxActiveKeys', 'rateLimit'],
        },
      },
      freeMonthlyChecks: NUMBER, pricePerCheckUsd: STRING, payTo: STRING, asset: STRING, network: STRING, subscribeUrl: STRING, accountUrl: STRING, terms: STRING,
      rules: { type: 'array', items: STRING },
    },
    required: ['plans', 'freeMonthlyChecks', 'pricePerCheckUsd', 'payTo', 'asset', 'network', 'subscribeUrl', 'accountUrl', 'terms', 'rules'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
}

const SUBSCRIBE_TOOL = {
  name: 'custos_subscribe',
  title: 'Get plan payment instructions',
  description:
    `Get the instructions to pay for a Custos plan over x402: USDC on Base, once, for ${PLAN_DAYS} days. ` +
    'It returns instructions only. It does not pay, sign, or send anything. ' +
    'It returns an error while an earlier payment of the account is still being confirmed, or while the current plan does not allow this one: do not sign a new payment then. ' +
    'Never sign a payment without the explicit yes of the user to the plan, the amount and the recipient.',
  inputSchema: {
    type: 'object',
    properties: { plan: { ...PLAN_ID, description: 'The plan to pay for. custos_plans lists them.' } },
    required: ['plan'],
    additionalProperties: false,
  },
  outputSchema: {
    type: 'object',
    properties: {
      plan: PLAN_ID, amountUsd: STRING, amountAtomic: STRING, checks: NUMBER, periodDays: NUMBER, maxActiveKeys: NUMBER,
      payTo: STRING, asset: STRING, network: STRING, subscribeUrl: STRING, balanceUrl: STRING, instructions: STRING, safety: STRING,
    },
    required: ['plan', 'amountUsd', 'amountAtomic', 'checks', 'periodDays', 'maxActiveKeys', 'payTo', 'asset', 'network', 'subscribeUrl', 'balanceUrl', 'instructions', 'safety'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
}

/** Lists only. A new or rotated key would pass through the model, and a revoked one cannot come back, so all of it stays with the owner over REST. */
const KEYS_TOOL = {
  name: 'custos_keys',
  title: 'List the API keys',
  description:
    'List the API keys of the account of this connection: id, name, and active or paused. It never shows a key itself. ' +
    'Read-only: this tool only lists data. It never creates, rotates, revokes, or deletes a key, and it returns no transactions. ' +
    'Works with the primary API key only. To add, rotate or revoke a key, the owner calls POST /v1/account/keys, POST /v1/account/keys/{id}/rotate or DELETE /v1/account/keys/{id} themselves, or uses https://custosprotocol.com/billing.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: { accountId: STRING, plan: NULLABLE, maxActiveKeys: NUMBER, keys: KEYS },
    required: ['accountId', 'plan', 'maxActiveKeys', 'keys'],
    additionalProperties: false,
  },
  annotations: READ_ONLY,
}

/**
 * Refuses an OAuth token that does not work, on the methods and tools of hosted MCP that would not look at it:
 * the 401 is what makes a client refresh its token, and without it the client would go on as if it were signed in. No
 * header at all passes here, and so does an API key: the tools that need an account check both themselves, as before
 * OAuth. A database that does not answer passes too, because the metered tools have their own rule for that. So does an
 * address over COMPANY_LIMIT, which bounds the lookups that made up tokens can cause, as in limits.ts.
 */
export async function requireLiveToken(request: Request, env: AppEnv): Promise<void> {
  const header = request.headers.get('Authorization') ?? ''
  const key = /^Bearer +(\S+)$/i.exec(header.trim())?.[1] ?? ''
  const db = env.BILLING_DB
  if (!isAccessToken(key) || !db || !billingEnabled(env)) return
  if (!(await allowRequest(env.COMPANY_LIMIT, request))) return
  try {
    await withTimeout(() => callerOf(db, key, Date.now()), METER_MS, 'token')
  } catch (err) {
    if (err instanceof BillingError) throw err
    console.error(JSON.stringify({ billing: 'token_unavailable' }))
  }
}

const again = (name: string): string => `Rate limit exceeded. Wait a minute and retry ${name} once, then stop and tell the user.`

/** The billing tools, with what the model sees when one is limited or fails. Used only while billing is on. */
export const BILLING_TOOL_ERRORS = new Map([
  ['custos_balance', { failed: 'Balance lookup failed.', limited: again('custos_balance') }],
  ['custos_deposit', { failed: 'Deposit instructions failed.', limited: again('custos_deposit') }],
  ['custos_plans', { failed: 'Plan list failed.', limited: again('custos_plans') }],
  ['custos_subscribe', { failed: 'Plan instructions failed.', limited: again('custos_subscribe') }],
  ['custos_keys', { failed: 'Key list failed.', limited: again('custos_keys') }],
])

/** The tool list. With billing off it is `tools` itself. */
export function withBillingTools<T extends { name: string; outputSchema: object }>(env: AppEnv, tools: T[]): object[] {
  if (!billingEnabled(env)) return tools
  const listed = tools.map((tool) => {
    if (!METERED_TOOLS.has(tool.name)) return tool
    const schema = tool.outputSchema as { properties: object }
    return { ...tool, outputSchema: { ...schema, properties: { ...schema.properties, billing: CHECK_BILLING } } }
  })
  return [...listed, BALANCE_TOOL, DEPOSIT_TOOL, PLANS_TOOL, SUBSCRIBE_TOOL, KEYS_TOOL]
}

export async function runBillingTool(name: string, env: AppEnv, args: object, request: Request): Promise<unknown> {
  const allowed = name === 'custos_deposit' ? ['amountUsd'] : name === 'custos_subscribe' ? ['plan'] : []
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new HttpError(400, `Unknown field ${key}.`)
  }
  try {
    if (name === 'custos_deposit') {
      const instructions = depositInstructions(depositAmount(args as Record<string, unknown>) ?? MIN_DEPOSIT_MICROS)
      // Needs no key. With one, the account may have a deposit that is still open.
      if (apiKeyOf(request) === null) return instructions
      const caller = await signIn(request, env, false)
      const open = await openDepositOf(caller.db, requirePrimary(caller).id)
      if (open) throw depositUnconfirmed(open)
      return instructions
    }
    if (name === 'custos_plans') return plansView()
    if (name === 'custos_subscribe') {
      const plan = planField(args as Record<string, unknown>)
      // Needs no key. With one, the answer must hold for that account.
      if (apiKeyOf(request) !== null) {
        const caller = await signIn(request, env, false)
        await requirePlanOpen(caller.db, requirePrimary(caller).id, plan)
      }
      return subscribeInstructions(plan)
    }
    if (name === 'custos_keys') return await readKeys(request, env, false)
    return await readBalance(request, env, false)
  } catch (err) {
    if (err instanceof HttpError) throw err
    throw unavailable(request)
  }
}

/** mcp/src/billing.ts builds the same text for the stdio package. */
function depositInstructions(amount: number): object {
  return {
    amountUsd: usd(amount),
    checks: checksFor(amount),
    amountAtomic: String(amount),
    minimumUsd: MIN_DEPOSIT_USD,
    pricePerCheckUsd: PRICE_USD,
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK_V1,
    depositUrl: DEPOSIT_URL,
    balanceUrl: ACCOUNT_URL,
    instructions:
      `1. If there is no API key yet, create an account with POST ${ACCOUNTS_URL} and save the key it returns. ` +
      `2. With an x402 client, POST ${DEPOSIT_URL} with the header "Authorization: Bearer <primary API key>" and the body {"amountUsd":"${usd(amount)}"}. The 402 answer has the payment terms. ` +
      `3. Show the user the amount and the recipient, and wait for an explicit yes. ` +
      `4. The x402 client signs the USDC authorization in the user's own wallet and sends the request again with the payment header. ` +
      `5. Read the new balance with custos_balance.`,
    safety:
      `Pay only ${PAY_TO}, in USDC on Base, through ${DEPOSIT_URL}. A plain transfer to that address is not credited. ` +
      'If the balance shows openDeposit, an earlier deposit is still being confirmed: do not sign a new payment yet. ' +
      'Custos never asks for a private key or seed phrase. Prepaid checks never expire.',
  }
}

/** The same for a plan. mcp/src/billing.ts has it for the stdio package. */
function subscribeInstructions(plan: Plan): object {
  const price = usd(plan.priceMicros)
  return {
    plan: plan.id,
    amountUsd: price,
    amountAtomic: String(plan.priceMicros),
    checks: plan.checks,
    periodDays: PLAN_DAYS,
    maxActiveKeys: plan.maxKeys,
    payTo: PAY_TO,
    asset: USDC_BASE,
    network: NETWORK_V1,
    subscribeUrl: SUBSCRIBE_URL,
    balanceUrl: ACCOUNT_URL,
    instructions:
      `1. If there is no API key yet, create an account with POST ${ACCOUNTS_URL} and save the key it returns. ` +
      `2. With an x402 client, POST ${SUBSCRIBE_URL} with the header "Authorization: Bearer <primary API key>" and the body {"plan":"${plan.id}"}. The 402 answer has the payment terms. ` +
      `3. Show the user the plan, the amount and the recipient, and wait for an explicit yes. ` +
      `4. The x402 client signs the USDC authorization in the user's own wallet and sends the request again with the payment header. ` +
      `5. Read the plan with custos_balance.`,
    safety:
      `Pay exactly $${price}, only to ${PAY_TO}, in USDC on Base, through ${SUBSCRIBE_URL}. A plain transfer to that address does not start a plan. ` +
      'If the balance shows openDeposit, an earlier payment is still being confirmed: do not sign a new payment yet. ' +
      `Custos never asks for a private key or seed phrase. The plan ends after ${PLAN_DAYS} days and does not renew by itself.`,
  }
}
