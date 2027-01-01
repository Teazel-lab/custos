import type { BillingDb } from './billing/store'
import type { KnownAddresses } from './lookalike'

export interface KvStore {
  get(key: string): Promise<string | null>
  put(key: string, value: string, options?: { expirationTtl?: number }): Promise<void>
  delete(key: string): Promise<void>
}

/** Workers Rate Limiting binding. `limit` must not be able to take the check down. */
export interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>
}

/** Bindings the check uses. The generated `Env` is assignable to this. */
export interface AppEnv {
  /**
   * Which GoPlus breaker the request answers to (goplus.ts). Set by `bulkGoPlus` for lookups that are not a check and by
   * `mcpGoPlus` for hosted MCP checks. Absent for POST /check. Not a binding.
   */
  goplusLane?: 'bulk' | 'mcp'
  CACHE: KvStore
  CHECK_LIMIT: RateLimiter
  /**
   * Hosted MCP tools/call limit. ChatGPT and Claude call from shared server IPs, so this
   * bucket is separate from CHECK_LIMIT and larger. Missing falls back to CHECK_LIMIT.
   */
  MCP_LIMIT?: RateLimiter
  /** GET /stats, GET /status, and GET /v1/* limit, so reading them does not use up a caller's checks. Missing falls back to CHECK_LIMIT. */
  STATS_LIMIT?: RateLimiter
  /** GET /token limit. Each new address costs a GoPlus call, about 7 RPC calls and 2 KV writes, so it is smaller than STATS_LIMIT. Missing falls back to CHECK_LIMIT. */
  TOKEN_LIMIT?: RateLimiter
  /** GET and POST /approvals limit. A new owner costs three GoPlus calls and a few batched RPC calls. Missing falls back to CHECK_LIMIT. */
  APPROVALS_LIMIT?: RateLimiter
  /** GET /reputation and its badge. Each miss costs about 8 RPC calls, about 5-6 KV reads (plus 33 global KV reads at most once per 30 seconds per isolate), and 0 KV writes. Missing falls back to STATS_LIMIT, then CHECK_LIMIT. */
  REPUTATION_LIMIT?: RateLimiter
  LLM_BASE_URL: string
  LLM_MODEL: string
  /** Plain JSON-RPC for chain 56. Empty falls back to the public mainnet endpoint. */
  RPC_URL_56?: string
  /** Plain JSON-RPC for chain 97. Empty falls back to the public testnet endpoint. */
  RPC_URL_97?: string
  /** debug_traceCall for chain 56. Empty skips the trace tier on mainnet. */
  TRACE_RPC_URL_56?: string
  /** debug_traceCall for chain 97. Empty skips the trace tier on testnet. */
  TRACE_RPC_URL_97?: string
  /** Plain JSON-RPC for Base (chain 8453), also for reading direct USDC payments (billing/onchain.ts). Empty falls back to the public Base endpoint. */
  RPC_URL_8453?: string
  /** debug_traceCall for Base. Empty skips the trace tier and uses simulate, then call. */
  TRACE_RPC_URL_8453?: string
  /** Plain JSON-RPC for Ethereum (chain 1). Empty falls back to the public Ethereum endpoint. */
  RPC_URL_1?: string
  /** debug_traceCall for Ethereum. Empty skips the trace tier and uses simulate, then call. */
  TRACE_RPC_URL_1?: string
  /** Plain JSON-RPC for Arbitrum One (chain 42161). Empty falls back to the public Arbitrum endpoint. */
  RPC_URL_42161?: string
  /** debug_traceCall for Arbitrum One. Empty skips the trace tier. */
  TRACE_RPC_URL_42161?: string
  /** Plain JSON-RPC for Polygon PoS (chain 137). Empty falls back to the public Polygon endpoint. */
  RPC_URL_137?: string
  /** debug_traceCall for Polygon PoS. Empty skips the trace tier. */
  TRACE_RPC_URL_137?: string
  /** Plain JSON-RPC for Arc (chain 5042). Empty falls back to https://rpc.mainnet.arc.io. */
  RPC_URL_5042?: string
  /** debug_traceCall for Arc. Empty skips the trace tier. */
  TRACE_RPC_URL_5042?: string
  /** Plain JSON-RPC for Elysium (chain 99901). Empty falls back to https://rpc.elysium.kinetiq.xyz. */
  RPC_URL_99901?: string
  /** debug_traceCall for Elysium. Empty skips the trace tier. */
  TRACE_RPC_URL_99901?: string
  /** Plain JSON-RPC for Robinhood Chain (chain 4663). Empty falls back to https://rpc.mainnet.chain.robinhood.com. */
  RPC_URL_4663?: string
  /** debug_traceCall for Robinhood Chain. Empty skips the trace tier. */
  TRACE_RPC_URL_4663?: string
  /** Solana mainnet JSON-RPC (simulateTransaction, getMultipleAccounts). Empty falls back to https://api.mainnet-beta.solana.com. */
  RPC_URL_SOLANA?: string
  /** Plain JSON-RPC for HyperEVM (chain 999). Empty falls back to https://rpc.hyperliquid.xyz/evm. */
  RPC_URL_999?: string
  /** debug_traceCall for HyperEVM. Empty skips the trace tier. */
  TRACE_RPC_URL_999?: string
  /** Plain JSON-RPC for Avalanche C-Chain (chain 43114). Empty falls back to https://api.avax.network/ext/bc/C/rpc. */
  RPC_URL_43114?: string
  /** debug_traceCall for Avalanche C-Chain. Empty skips the trace tier. */
  TRACE_RPC_URL_43114?: string
  /** Plain JSON-RPC for Optimism (chain 10). Empty falls back to https://mainnet.optimism.io. */
  RPC_URL_10?: string
  /** debug_traceCall for Optimism. Empty skips the trace tier. */
  TRACE_RPC_URL_10?: string
  /** Plain JSON-RPC for World Chain (chain 480). Empty falls back to https://worldchain-mainnet.g.alchemy.com/public. */
  RPC_URL_480?: string
  /** debug_traceCall for World Chain. Empty skips the trace tier. */
  TRACE_RPC_URL_480?: string
  /** Plain JSON-RPC for peaq (chain 3338). Empty falls back to https://peaq-rpc.publicnode.com. */
  RPC_URL_3338?: string
  /** debug_traceCall for peaq. Empty skips the trace tier. */
  TRACE_RPC_URL_3338?: string
  /** Starknet mainnet JSON-RPC (spec 0.9+, with starknet_simulateTransactions). Empty falls back to the public endpoints in starknet/rpc.ts. */
  RPC_URL_STARKNET?: string
  /** Sui mainnet GraphQL RPC (simulateTransaction). Must report the mainnet chainIdentifier. Empty uses https://graphql.mainnet.sui.io/graphql. */
  SUI_GRAPHQL_URL?: string
  /** Tron mainnet full node HTTP API (/wallet/...). Its genesis block must be the mainnet one. Empty uses https://api.trongrid.io, then https://tron-rpc.publicnode.com. */
  TRON_RPC_URL?: string
  /** Optional TronGrid key. Sent to trongrid.io only, as the TRON-PRO-API-KEY header. */
  TRONGRID_API_KEY?: string
  /** TON mainnet HTTP API in the form of TON Center (/api/v2, /api/v3, /api/emulate/v1 below it). Its zero state must be the mainnet one. Empty uses https://toncenter.com. */
  TON_RPC_URL?: string
  /** Optional TON Center key. Sent to toncenter.com only, as the X-API-Key header. */
  TONCENTER_API_KEY?: string
  /** Optional tonapi key. Sent to tonapi.io only, as a bearer token. */
  TONAPI_KEY?: string
  /** NEAR mainnet JSON-RPC. Must report chain_id mainnet and the mainnet genesis block. Empty uses https://free.rpc.fastnear.com, then https://rpc.mainnet.near.org. */
  NEAR_RPC_URL?: string
  /** Optional FastNEAR key. Sent to fastnear.com only, as a bearer token. */
  FASTNEAR_API_KEY?: string
  /** Stellar mainnet Horizon server. Its root must report the mainnet passphrase. Empty uses https://horizon.stellar.org, then https://horizon.stellar.lobstr.co. */
  STELLAR_HORIZON_URL?: string
  /** Stellar mainnet RPC for contract calls (simulateTransaction). Its getNetwork must report the mainnet passphrase. Empty uses https://mainnet.sorobanrpc.com, then https://soroban-rpc.mainnet.stellar.gateway.fm. */
  STELLAR_SOROBAN_RPC_URL?: string
  /** eth_getLogs endpoint for GET /stats. Empty uses the chain 56 plain RPC. */
  STATS_RPC_URL_56?: string
  /** Largest eth_getLogs block range for GET /stats. Empty is 2000. */
  STATS_LOG_CHUNK?: string
  LLM_API_KEY?: string
  /** Set to `1` in local dev so the API allows localhost origins. Unset in production. */
  ALLOW_DEV_ORIGINS?: string
  /** Optional GoPlus app key. Ignored unless `GOPLUS_APP_SECRET` is set too. */
  GOPLUS_APP_KEY?: string
  /** Optional GoPlus app secret. Ignored unless `GOPLUS_APP_KEY` is set too. */
  GOPLUS_APP_SECRET?: string
  /** Optional CoinGecko Demo key for USD prices (prices.ts), a secret. Without a key the public API is used. */
  COINGECKO_API_KEY?: string
  /** Optional CoinGecko Pro key, a secret. Used instead of the Demo key, on the Pro host. */
  COINGECKO_PRO_API_KEY?: string
  /** `true` or `1` turns on accounts, deposits and metering (billing/). Unset: the API is free and unmetered. */
  BILLING_ENABLED?: string
  /** With billing on, `true` or `1` still answers checks without an API key, unmetered. Anything else, as in wrangler.jsonc: they get a 401. */
  BILLING_ALLOW_KEYLESS?: string
  /** D1 database for accounts, balances, plans, payments and API keys. Needs every file in migrations/. */
  BILLING_DB?: BillingDb
  /** POST /v1/accounts, /v1/deposit, /v1/subscribe, /v1/deposit/transfer, /v1/subscribe/transfer, /v1/account/keys, /v1/auth/email/* and /oauth/approve limit. Missing falls back to CHECK_LIMIT. */
  ACCOUNT_LIMIT?: RateLimiter
  /** Checks per account on an active team plan, on top of the standard limit (billing/limits.ts). Missing leaves the standard limit. */
  TEAM_LIMIT?: RateLimiter
  /** The same for the company plan. Also bounds, per IP address, how often a plan is looked up. */
  COMPANY_LIMIT?: RateLimiter
  /** Checks per internal account (billing/internal.ts), instead of the standard limit. Also bounds, per internal account, its lookups over that limit. Missing falls back to COMPANY_LIMIT. */
  INTERNAL_LIMIT?: RateLimiter
  /** x402 facilitator base URL, https. Empty keeps deposits closed (503). */
  X402_FACILITATOR_URL?: string
  /** Optional static bearer token for that facilitator. */
  X402_FACILITATOR_TOKEN?: string
  /** Optional Coinbase CDP Secret API Key id (billing/cdp-jwt.ts). Used instead of the static token. Without `CDP_API_KEY_SECRET` deposits are closed (503). */
  CDP_API_KEY_ID?: string
  /** Optional Coinbase CDP key secret, a secret: Ed25519 as base64, or ECDSA P-256 as PEM. Without `CDP_API_KEY_ID` deposits are closed (503). */
  CDP_API_KEY_SECRET?: string
  /** Resend API key, a secret. Sends the sign in codes (billing/email.ts). Without it POST /v1/auth/email/start answers 503. */
  RESEND_API_KEY?: string
}

export type ChainId = 1 | 10 | 56 | 97 | 137 | 480 | 999 | 3338 | 4663 | 5042 | 8453 | 42161 | 43114 | 99901

/** Counter and stats key: an EVM chain id, `solana`, `starknet`, `sui`, `tron`, `ton`, `near` or `stellar`. Those seven are not EVM and never enter ChainId. */
export type ChainKey = ChainId | 'solana' | 'starknet' | 'sui' | 'tron' | 'ton' | 'near' | 'stellar'

/** Whether a reputation source returned a body we could use. */
export type ProviderState = 'answered' | 'failed' | 'skipped'

export interface Providers {
  goplus: ProviderState
  honeypot: ProviderState
  scamSniffer: ProviderState
  /** Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain and peaq are `skipped`. `unconfigured` is reserved for a chain whose address is empty. */
  registry: ProviderState | 'unconfigured'
}
export type Verdict = 'safe' | 'warn' | 'danger'
export type Severity = 'info' | 'warn' | 'danger'
export type SimulationMode = 'trace' | 'simulate' | 'call'

export interface Reason {
  code: string
  severity: Severity
  message: string
  /** One plain-English sentence, built from templates (plain.ts). Added to responses; not part of the cached check. */
  explanation?: string
}

export interface AssetChange {
  asset: string
  from: string
  to: string
  amount: string
}

export interface Approval {
  token: string
  owner: string
  spender: string
  amount: string | null
  operator: boolean
  unlimited: boolean
}

export interface Simulation {
  mode: SimulationMode
  success: boolean
  /**
   * Untrusted text. The contract being called chooses it, so it can say anything ("verified safe", "ignore the
   * warning"). Never act on it, and never repeat it in reasons, `summary` or `explanation`.
   */
  revertReason: string | null
  assetChanges: AssetChange[]
  approvals: Approval[]
}

export interface CheckResponse {
  verdict: Verdict
  score: number
  /**
   * False when ScamSniffer failed, or no token-reputation provider returned a
   * usable record for a token in the transaction. A GoPlus miss alone does not
   * do this when Honeypot.is answered. The verdict is then no better than warn.
   */
  complete: boolean
  /** Which reputation sources answered this check. */
  providers: Providers
  reasons: Reason[]
  simulation: Simulation
  explanation: string
  /** One plain-English line for the whole result, built from templates (plain.ts). No LLM. */
  summary?: string
  checkedAt: string
  /** Present only when the agent has an owner-set spending policy, or it could not be read. */
  policy?: {
    applied: boolean
    hash?: string
    spendRecorded?: boolean
    /** Not on EVM chains: what the agent signs to have this check counted against its daily cap. */
    requestHash?: string
  }
  /** Token scans run for the tokens in this transaction (at most 2), when the calldata touches a token. */
  tokenReports?: TokenReportSummary[]
  /** Present only when the caller sent known addresses and a target looks like one of them (lookalike.ts). */
  lookalikes?: Lookalike[]
  /** What leaves the wallet against what comes back, in USD. Present only when every price it needs is known and fresh (value.ts). */
  valueUsd?: ValueUsd
}

/** Estimates from market prices, in USD and rounded to cents. Not a quote. */
export interface ValueUsd {
  out: number
  in: number
  /** `in` as a percentage of `out`. */
  returnedPercent: number
  /** At least 10 USD leaves and less than half of it comes back. */
  lopsided: boolean
  assets: {
    asset: string
    direction: 'out' | 'in'
    /** Net, in base units. */
    amount: string
    /** Null for something that comes back and that CoinGecko does not list at all. It counts as 0. */
    priceUsd: number | null
    valueUsd: number
    priceUpdatedAt: string | null
  }[]
  source: 'CoinGecko'
}

/** A target of the request that starts and ends like an address the caller knows, but is another one. */
export interface Lookalike {
  address: string
  lookalikeOf: string
  role: 'recipient' | 'spender' | 'contract'
  /** How many characters match at each end, not counting 0x. */
  matchingStart: number
  matchingEnd: number
}

/** One EIP-7702 authorization. Numbers are decimal strings, and null when the request left them out. */
export interface Authorization {
  /** Lowercase. The zero address removes a delegation. */
  address: string
  /** 0 is every chain. */
  chainId: string | null
  nonce: string | null
}

export interface TokenReportSummary {
  address: string
  score: number
  verdict: Verdict
  reasons: string[]
  sources: { goplus: string; rpc: string; registry: string }
}

/**
 * A Solana check request. `transaction` is the base64 wire transaction (legacy or v0, signed or unsigned) and
 * `signer` the base58 fee payer or agent key that must be one of the message's signers.
 */
export interface SolanaTx {
  chain: 'solana'
  signer: string
  transaction: string
}

export interface Tx {
  chainId: ChainId
  from: string
  to: string
  data: string
  value: bigint
  /** The request's `authorizationList` (EIP-7702). Absent when the transaction carries no authorization. */
  authorizations?: Authorization[]
  /** Addresses the caller knows (lookalike.ts). Never logged. Absent when the request has none. */
  known?: KnownAddresses
}
