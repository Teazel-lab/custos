import { HttpError } from '../http'
import type { AppEnv } from '../types'
import { apiKeyOf, depositUnconfirmed, openDepositOf, unavailable } from './accounts'
import {
  ACCOUNT_URL, ACCOUNTS_URL, billingEnabled, checksFor, DEPOSIT_URL, MIN_DEPOSIT_MICROS, MIN_DEPOSIT_USD, NETWORK_V1, PAY_TO, PRICE_USD, usd, USDC_BASE,
} from './config'
import { depositAmount, readBalance, signIn } from './routes'

const STRING = { type: 'string' }
const NUMBER = { type: 'number' }
const NULLABLE = { type: ['string', 'null'] }

const REMINDER = {
  type: 'object',
  properties: { message: STRING, prepaidChecks: NUMBER, lastCheckAt: NULLABLE },
  required: ['message', 'prepaidChecks', 'lastCheckAt'],
}

const OPEN_DEPOSIT = {
  type: 'object',
  properties: { depositId: STRING, amountUsd: STRING, status: { type: 'string', enum: ['settling', 'unresolved'] }, createdAt: STRING, message: STRING },
  required: ['depositId', 'amountUsd', 'status', 'createdAt', 'message'],
}

/** The hosted tools that cost one check, like POST /check and POST /check-signature. The others are free. */
export const METERED_TOOLS: ReadonlySet<string> = new Set(['custos_check', 'custos_check_signature'])

/** The `billing` field of a metered check. */
const CHECK_BILLING = {
  type: 'object',
  properties: {
    source: { type: 'string', enum: ['free', 'prepaid', 'unmetered'] },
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
    'Read how many Custos checks the account of this connection has left: free checks this month plus prepaid checks. ' +
    'The account is the API key in the Authorization header. Prepaid checks never expire. ' +
    'When openDeposit is present, an earlier deposit is still being confirmed: tell the user, and do not sign a new payment yet. ' +
    'When balanceReminder is present, tell the user once. This does not check a transaction.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  outputSchema: {
    type: 'object',
    properties: {
      accountId: STRING,
      freeMonthlyRemaining: NUMBER,
      freeMonthlyLimit: NUMBER,
      freeResetsAt: STRING,
      prepaidChecks: NUMBER,
      prepaidUsd: STRING,
      totalChecksRemaining: NUMBER,
      pricePerCheckUsd: STRING,
      lastCheckAt: NULLABLE,
      lastReminderAt: NULLABLE,
      openDeposit: OPEN_DEPOSIT,
      balanceReminder: REMINDER,
    },
    required: ['accountId', 'freeMonthlyRemaining', 'freeMonthlyLimit', 'freeResetsAt', 'prepaidChecks', 'prepaidUsd', 'totalChecksRemaining', 'pricePerCheckUsd', 'lastCheckAt', 'lastReminderAt'],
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

/** The two tools, with what the model sees when one is limited or fails. Used only while billing is on. */
export const BILLING_TOOL_ERRORS = new Map([
  ['custos_balance', { failed: 'Balance lookup failed.', limited: 'Rate limit exceeded. Wait a minute and retry custos_balance once, then stop and tell the user.' }],
  ['custos_deposit', { failed: 'Deposit instructions failed.', limited: 'Rate limit exceeded. Wait a minute and retry custos_deposit once, then stop and tell the user.' }],
])

/** The tool list. With billing off it is `tools` itself. */
export function withBillingTools<T extends { name: string; outputSchema: object }>(env: AppEnv, tools: T[]): object[] {
  if (!billingEnabled(env)) return tools
  const listed = tools.map((tool) => {
    if (!METERED_TOOLS.has(tool.name)) return tool
    const schema = tool.outputSchema as { properties: object }
    return { ...tool, outputSchema: { ...schema, properties: { ...schema.properties, billing: CHECK_BILLING } } }
  })
  return [...listed, BALANCE_TOOL, DEPOSIT_TOOL]
}

export async function runBillingTool(name: string, env: AppEnv, args: object, request: Request): Promise<unknown> {
  const allowed = name === 'custos_deposit' ? ['amountUsd'] : []
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new HttpError(400, `Unknown field ${key}.`)
  }
  try {
    if (name === 'custos_deposit') {
      const instructions = depositInstructions(depositAmount(args as Record<string, unknown>) ?? MIN_DEPOSIT_MICROS)
      // Needs no key. With one, the account may have a deposit that is still open.
      if (apiKeyOf(request) === null) return instructions
      const { db, account } = await signIn(request, env)
      const open = await openDepositOf(db, account.id)
      if (open) throw depositUnconfirmed(open)
      return instructions
    }
    const { db, account } = await signIn(request, env)
    return await readBalance(db, account)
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
      `2. With an x402 client, POST ${DEPOSIT_URL} with the header "Authorization: Bearer <API key>" and the body {"amountUsd":"${usd(amount)}"}. The 402 answer has the payment terms. ` +
      `3. Show the user the amount and the recipient, and wait for an explicit yes. ` +
      `4. The x402 client signs the USDC authorization in the user's own wallet and sends the request again with the payment header. ` +
      `5. Read the new balance with custos_balance.`,
    safety:
      `Pay only ${PAY_TO}, in USDC on Base, through ${DEPOSIT_URL}. A plain transfer to that address is not credited. ` +
      'If the balance shows openDeposit, an earlier deposit is still being confirmed: do not sign a new payment yet. ' +
      'Custos never asks for a private key or seed phrase. Prepaid checks never expire.',
  }
}
