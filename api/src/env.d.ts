declare global {
  interface Env {
    /** Plain JSON-RPC for chain 56. eth_simulateV1, eth_call, eth_estimateGas, eth_getCode, registry. */
    RPC_URL_56?: string
    /** Plain JSON-RPC for chain 97. Never used for chain 56. */
    RPC_URL_97?: string
    /** debug_traceCall for chain 56. Pay As You Go Alchemy bnb-mainnet answers callTracer with withLog. */
    TRACE_RPC_URL_56?: string
    /** debug_traceCall for chain 97. */
    TRACE_RPC_URL_97?: string
    /** Plain JSON-RPC for Base (chain 8453), also for reading direct USDC payments. Never used for chain 56 or 97. */
    RPC_URL_8453?: string
    /** debug_traceCall for Base. Empty skips the trace tier. */
    TRACE_RPC_URL_8453?: string
    /** Plain JSON-RPC for Ethereum (chain 1). Empty falls back to https://ethereum-rpc.publicnode.com. */
    RPC_URL_1?: string
    /** debug_traceCall for Ethereum. Empty skips the trace tier. */
    TRACE_RPC_URL_1?: string
    /** Plain JSON-RPC for Arbitrum One (chain 42161). Empty falls back to https://arbitrum-one-rpc.publicnode.com. */
    RPC_URL_42161?: string
    /** debug_traceCall for Arbitrum One. Empty skips the trace tier. */
    TRACE_RPC_URL_42161?: string
    /** Plain JSON-RPC for Polygon PoS (chain 137). Empty falls back to https://polygon-bor-rpc.publicnode.com. */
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
    /** Solana mainnet JSON-RPC. Empty falls back to https://api.mainnet-beta.solana.com. */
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
    /** Starknet mainnet JSON-RPC. Must answer starknet_chainId SN_MAIN. Empty falls back to ZAN, then PublicNode. */
    RPC_URL_STARKNET?: string
    /** Sui mainnet GraphQL RPC. Must report the mainnet chainIdentifier. Empty uses https://graphql.mainnet.sui.io/graphql. */
    SUI_GRAPHQL_URL?: string
    /** Tron mainnet full node HTTP API. Its genesis block must be the mainnet one. Empty uses https://api.trongrid.io, then https://tron-rpc.publicnode.com. */
    TRON_RPC_URL?: string
    /** Optional TronGrid key. Sent to trongrid.io only, as the TRON-PRO-API-KEY header. */
    TRONGRID_API_KEY?: string
    /** TON mainnet HTTP API in the form of TON Center. Its zero state must be the mainnet one. Empty uses https://toncenter.com, with https://tonapi.io as the fallback. */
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
    /** Optional OpenAI-compatible key. Rewrites the explanation only. */
    LLM_API_KEY?: string
    /** `1` allows localhost origins. Set it in `.dev.vars` only. */
    ALLOW_DEV_ORIGINS?: string
    /** Optional GoPlus app key. Ignored unless `GOPLUS_APP_SECRET` is set too. */
    GOPLUS_APP_KEY?: string
    /** Optional GoPlus app secret. Ignored unless `GOPLUS_APP_KEY` is set too. */
    GOPLUS_APP_SECRET?: string
    /** Optional CoinGecko Demo key for USD prices. Without a key the public API is used. */
    COINGECKO_API_KEY?: string
    /** Optional CoinGecko Pro key. Used instead of the Demo key, on the Pro host. */
    COINGECKO_PRO_API_KEY?: string
    /** D1 database for billing, bound to `custos-billing` in wrangler.jsonc. Optional: without it, checks with an API key run unmetered and the account routes answer 503. */
    BILLING_DB?: D1Database
    /** `true` or `1` turns on accounts, deposits and metering. Unset: the API is free and unmetered. */
    BILLING_ENABLED?: string
    /** With billing on, `true` or `1` still answers checks without an API key, unmetered. Anything else, as in wrangler.jsonc: they get a 401. */
    BILLING_ALLOW_KEYLESS?: string
    /** x402 facilitator base URL, https. Empty keeps deposits closed. */
    X402_FACILITATOR_URL?: string
    /** Optional static bearer token for the facilitator. Not used when the CDP keys are set. */
    X402_FACILITATOR_TOKEN?: string
    /** Optional Coinbase CDP Secret API Key id, for the CDP facilitator. Set it together with `CDP_API_KEY_SECRET`: one alone closes deposits. */
    CDP_API_KEY_ID?: string
    /** Optional Coinbase CDP key secret, a secret: Ed25519 as base64, or ECDSA P-256 as PEM. Signs a new JWT for each facilitator request. */
    CDP_API_KEY_SECRET?: string
    /** Resend API key, a secret. Sends the 6 digit sign in codes. Without it, sign in with email answers 503. */
    RESEND_API_KEY?: string
  }
}

export {}
