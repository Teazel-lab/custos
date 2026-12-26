import { ed25519 } from '@noble/curves/ed25519.js'
import { cleanText } from './approvals'
import { cacheGet, cachePut } from './cache'
import { bulkGoPlus } from './goplus'
import { HttpError } from './http'
import { readKeys, session as nearSession } from './near/rpc'
import { formatUnits } from './plain'
import { NON_EVM, type NonEvmChain } from './policychain'
import { buildChainRevoke, type ChainRevoke, type ChainRevokeTx, type RevokeParams } from './revokebuild'
import { base58Decode } from './solana/bytes'
import { TOKEN_2022_PROGRAM, TOKEN_PROGRAM } from './solana/programs'
import { checkSolanaAddresses } from './solana/reputation'
import { readBlockhash, readDelegates, readMintDecimals } from './solana/rpc'
import { readAllowances } from './starknet/rpc'
import { isUnlimited as isStarknetUnlimited, starkgateBridge, STARKGATE_BRIDGES, starknetToken, SN_USDCE, SN_WBTC } from './starknet/tokens'
import { codeOf } from './stellar/assets'
import { readAccount as readStellar, session as stellarSession } from './stellar/rpc'
import { decodeKey } from './stellar/strkey'
import { readSuiAllowances } from './sui/rpc'
import { friendly, workchainOf } from './ton/address'
import { readWallet, session as tonSession, type TonAccount } from './ton/rpc'
import { readWalletState, walletCode } from './ton/wallet'
import { loadTronAddresses, tronAddressReasons } from './tron/reputation'
import { readAccount as readTron, readAllowance, readApprovalPairs, readBlockRef } from './tron/rpc'
import { isUnlimited as isTronUnlimited, tronSpender, tronToken } from './tron/tokens'
import type { AppEnv, Reason } from './types'

/**
 * What others may do with a wallet on Solana, Starknet, Sui, Tron, TON, NEAR and Stellar, and how to take it back.
 *
 *   solana    delegates of SPL Token and Token-2022 accounts
 *   tron      TRC-20 allowances, found by TronScan (or the last transactions on TronGrid) and read from the token
 *   near      access keys
 *   stellar   extra signers, and empty trustlines
 *   starknet  ERC-20 allowances and NFT operators, found in events and read from the contract
 *   sui       allowances of 0x2::allowance, by the caps the wallet holds
 *   ton       plugins (wallet v4) and extensions (wallet v5). Jettons have no allowances
 *
 * Every read goes to a fixed or configured host that says it is mainnet, and every list has a cap, so one request costs a
 * bounded number of calls. Custos never signs or sends: it returns unsigned transactions (revokebuild.ts).
 */
export const MAX_CHAIN_APPROVALS = 40
/** One node call each, and a Worker has a limited number of them. */
export const TRON_CAP = 16
const SPENDER_CAP = 8
const DEADLINE_MS = 15_000
const TTL = 180
const DEGRADED_TTL = 60
/** Seconds a Stellar or TON revoke stays valid, and milliseconds on Tron. */
const VALID_SECONDS = 600
const TRON_VALID_MS = 300_000
/** Sun. An approve costs far less. What is not used is not taken. */
const TRON_FEE_LIMIT = 100_000_000
/** Stroops, the most this pays. The network takes what it needs, normally 100. */
const STELLAR_FEE = 10_000
/** Half of the u64 range, as in the Solana check. */
const SOLANA_UNLIMITED = 1n << 63n

export type ChainApprovalKind = 'token_delegate' | 'allowance' | 'nft_operator' | 'access_key' | 'full_access_key' | 'signer' | 'trustline' | 'plugin' | 'extension'

export interface ChainApproval {
  /** Names the row in POST /approvals/revoke. */
  id: string
  kind: ChainApprovalKind
  /** The token, collection, asset or coin type it is about. Null for a right over the whole account. */
  token: string | null
  tokenSymbol?: string
  /** Who has the right: an address, an account, a key. Null when the chain does not say. */
  spender: string | null
  spenderName?: string
  /** True only for names from Custos' own lists. Any other name is a claim. */
  spenderNameVerified?: boolean
  /** What the right covers, as text for people. */
  scope: string
  /** Base units, or null when there is no amount. */
  amount: string | null
  unlimited: boolean
  risk: 'high' | 'medium' | 'low'
  reasons: Reason[]
  /** Null when Custos does not offer to take it away. `note` then says why. */
  revoke: ChainRevoke | null
  note?: string
}

export interface ChainApprovalsReport {
  chain: NonEvmChain
  owner: string
  /** How permissions work on this chain. */
  model: string
  approvals: ChainApproval[]
  summary: { total: number; risky: number }
  sources: { node: 'ok' | 'unavailable'; goplus: 'ok' | 'unavailable' | 'not_covered' }
  partial: boolean
  notes: string[]
  updatedAt: string
  /** Rows to take away in one go, by id. Every one is a transaction of its own that the owner signs. */
  killSwitch: { ids: string[]; count: number }
  all: { ids: string[]; count: number }
}

export const MODELS: Readonly<Record<NonEvmChain, string>> = {
  solana: 'On Solana a token account can have one delegate, who may move tokens out of it up to a limit. Revoking removes the delegate. SOL itself has no delegates.',
  tron: 'TRC-20 tokens work like ERC-20: a spender you approved can take tokens up to its allowance. Revoking sets that allowance to zero. TRX itself has no allowances.',
  near: 'On NEAR an app can hold an access key to your account. A function call key can only call one contract and pay its fees, and never attach NEAR. A full access key can do everything. Deleting a key takes its rights away.',
  stellar: 'Stellar has no allowances on classic assets. What can act on an account is its signers, and each trustline holds back 0.5 XLM until it is removed. Allowances inside smart contract tokens expire on their own and cannot be listed.',
  starknet: 'Starknet tokens work like ERC-20: a spender you approved can take tokens up to its allowance, and an NFT operator can move a whole collection. Revoking sets both to nothing.',
  sui: 'Sui coins are objects, so an app normally moves only what a transaction hands to it and there is nothing to revoke. The exception is a spending allowance (0x2::allowance), which lets a spender take coins later. Revoking deletes it.',
  ton: 'Jettons and NFTs on TON have no allowances, so a token approval cannot exist there. What can act for a wallet is a plugin (wallet v4) or an extension (wallet v5) that was installed on it.',
}

const UNSIGNED = 'Unsigned transactions. Custos never signs or sends. The owner must review and sign each one in their own wallet.'

const why = (code: string, severity: Reason['severity'], message: string): Reason => ({ code, severity, message })
const UNLIMITED = why('APPROVAL_UNLIMITED', 'warn', 'There is no real limit. The spender can take the whole balance, now and later.')

interface Listing {
  approvals: ChainApproval[]
  goplus: ChainApprovalsReport['sources']['goplus']
  notes: string[]
}

/** Null when no node answered. */
type Reader = (env: AppEnv, owner: string, signal: AbortSignal) => Promise<Listing | null>

const riskOf = (reasons: Reason[]): ChainApproval['risk'] => (reasons.some((item) => item.severity === 'danger') ? 'high' : reasons.some((item) => item.severity === 'warn') ? 'medium' : 'low')

function row(item: Omit<ChainApproval, 'risk'>): ChainApproval {
  return { ...item, risk: riskOf(item.reasons) }
}

/** A key that somebody can hold. Programs sign with addresses that are off the curve, and nobody has the key of those. */
function isWallet(address: string): boolean {
  try {
    ed25519.Point.fromBytes(base58Decode(address)!)
    return true
  } catch {
    return false
  }
}

const solana: Reader = async (env, owner, signal) => {
  const settled = await Promise.allSettled([TOKEN_PROGRAM, TOKEN_2022_PROGRAM].map((program) => readDelegates(env, owner, program, signal)))
  if (settled.every((item) => item.status === 'rejected')) return null
  const notes: string[] = []
  if (settled.some((item) => item.status === 'rejected')) notes.push('One of the two token programs could not be read.')
  const all = settled.flatMap((item, i) => (item.status === 'fulfilled' ? item.value.map((found) => ({ ...found, program: i === 0 ? TOKEN_PROGRAM : TOKEN_2022_PROGRAM })) : [])).filter((item) => item.delegate !== owner)
  if (all.length > MAX_CHAIN_APPROVALS) notes.push(`More than ${MAX_CHAIN_APPROVALS} delegates were found. Only the first ${MAX_CHAIN_APPROVALS} are shown.`)
  const list = all.slice(0, MAX_CHAIN_APPROVALS)
  const delegates = [...new Set(list.map((item) => item.delegate))]
  const [decimals, reputation] = await Promise.all([
    readMintDecimals(env, [...new Set(list.map((item) => item.mint))].slice(0, 32), signal).catch(() => new Map<string, number>()),
    checkSolanaAddresses(env, delegates.slice(0, SPENDER_CAP), signal),
  ])
  if (delegates.some((address) => !reputation.answered.has(address))) notes.push('GoPlus did not answer for every delegate.')
  return {
    notes, goplus: delegates.length === 0 || reputation.answered.size > 0 ? 'ok' : 'unavailable',
    approvals: list.map((item) => {
      const unlimited = item.delegated >= SOLANA_UNLIMITED || (item.balance > 0n && item.delegated >= item.balance)
      const places = decimals.get(item.mint)
      const reasons = [
        ...(reputation.reasons.some((reason) => reason.severity === 'danger' && reason.message.includes(item.delegate)) ? [why('APPROVAL_SPENDER_MALICIOUS', 'danger', 'GoPlus flags this delegate as malicious.')] : []),
        ...(isWallet(item.delegate) ? [why('APPROVAL_SPENDER_WALLET', 'danger', 'The delegate is an ordinary wallet and not a program. Whoever has its key can take your tokens.')] : []),
        ...(unlimited ? [why('APPROVAL_UNLIMITED', 'warn', 'The delegate can take everything that is in this token account.')] : []),
      ]
      return row({
        id: `delegate:${item.account}`, kind: 'token_delegate', token: item.mint, spender: item.delegate,
        scope: `${places === undefined ? `${item.delegated} base units` : formatUnits(item.delegated, places)} from the token account ${item.account}`,
        amount: item.delegated.toString(), unlimited, reasons, revoke: { type: 'solana_revoke', owner, source: item.account, program: item.program },
      })
    }),
  }
}

const tron: Reader = async (env, owner, signal) => {
  const found = await readApprovalPairs(env, owner, signal)
  if (!found) return null
  const notes: string[] = []
  if (found.from === 'trongrid') notes.push('TronScan did not answer, so only approvals from your last 200 transactions were found.')
  else if (!found.isWhole || found.pairs.length > TRON_CAP) notes.push('There are more approvals than Custos checks at once. Revoke these and look again.')
  const pairs = found.pairs.slice(0, TRON_CAP)
  // Any account read tells which node is up and on mainnet.
  const own = await readTron(env, owner, signal)
  if (own.kind !== 'ok') return null
  const amounts = await Promise.all(pairs.map((pair) => readAllowance(env, own.url, pair.token, owner, pair.spender, signal)))
  if (amounts.includes(null)) notes.push('Some allowances could not be read from their token and are not shown.')
  const live = pairs.flatMap((pair, i) => (amounts[i] ? [{ ...pair, amount: amounts[i]! }] : []))
  const spenders = [...new Set(live.map((item) => item.spender))].slice(0, SPENDER_CAP)
  const [reputation, accounts] = await Promise.all([
    loadTronAddresses(env, spenders, signal),
    Promise.all(spenders.map(async (address) => [address, await readTron(env, address, signal)] as const)),
  ])
  const flagged = new Set(tronAddressReasons(reputation).flatMap((reason) => spenders.filter((address) => reason.message.includes(address))))
  const isPlain = new Set(accounts.flatMap(([address, answer]) => (answer.kind === 'ok' && !answer.value.isContract ? [address] : [])))
  if (live.some((item) => !reputation.checked.has(item.spender))) notes.push('GoPlus did not answer for every spender.')
  return {
    notes, goplus: spenders.length === 0 || reputation.checked.size > 0 ? 'ok' : 'unavailable',
    approvals: live.map((item) => {
      const [known, name] = [tronToken(item.token), tronSpender(item.spender)]
      const unlimited = isTronUnlimited(item.token, item.amount)
      const symbol = known?.symbol ?? cleanText(item.symbol)
      const reasons = [
        ...(flagged.has(item.spender) ? [why('APPROVAL_SPENDER_MALICIOUS', 'danger', 'GoPlus flags this spender as malicious.')] : []),
        ...(isPlain.has(item.spender) ? [why('APPROVAL_SPENDER_WALLET', 'danger', 'The spender is an ordinary wallet and not a contract. Whoever has its key can take your tokens.')] : []),
        ...(unlimited ? [UNLIMITED] : []),
      ]
      return row({
        id: `allowance:${item.token}:${item.spender}`, kind: 'allowance', token: item.token, ...(symbol ? { tokenSymbol: symbol } : {}), spender: item.spender,
        ...(name ? { spenderName: name, spenderNameVerified: true } : {}),
        scope: unlimited ? 'Unlimited' : known ? `${formatUnits(item.amount, known.decimals)} ${known.symbol}` : `${item.amount} base units`,
        amount: item.amount.toString(), unlimited, reasons, revoke: { type: 'tron_approve_zero', owner, token: item.token, spender: item.spender },
      })
    }),
  }
}

const FULL_KEY_NOTE = 'Custos does not offer to delete a full access key: without the last one the account is lost for good. Remove one you do not know in your wallet, after making sure that you hold another.'

const near: Reader = async (env, owner, signal) => {
  const keys = await readKeys(nearSession(env, signal), owner)
  if (keys.kind !== 'ok') return null
  const all = [...keys.value]
  const full = all.filter(([, key]) => key.isFull)
  const limited = all.filter(([, key]) => !key.isFull)
  const notes = all.length > MAX_CHAIN_APPROVALS ? [`More than ${MAX_CHAIN_APPROVALS} keys were found. Only the first ${MAX_CHAIN_APPROVALS} are shown.`] : []
  return {
    notes, goplus: 'not_covered',
    approvals: [...full, ...limited].slice(0, MAX_CHAIN_APPROVALS).map(([publicKey, key]) => {
      if (key.isFull || !key.call) {
        return row({
          id: `key:${publicKey}`, kind: 'full_access_key', token: null, spender: publicKey, scope: 'Everything on the account', amount: null, unlimited: true,
          reasons: full.length > 1 ? [why('NEAR_FULL_ACCESS_KEYS', 'warn', `The account has ${full.length} full access keys. Each one can move everything. Make sure that all of them are yours.`)] : [],
          revoke: null, note: key.isFull ? FULL_KEY_NOTE : 'This key could not be read in full.',
        })
      }
      const { receiver, methods, allowance } = key.call
      const what = methods.length === 0 ? 'any method' : methods.slice(0, 5).map((name) => cleanText(name) ?? '?').join(', ') + (methods.length > 5 ? ` and ${methods.length - 5} more` : '')
      return row({
        id: `key:${publicKey}`, kind: 'access_key', token: null, spender: publicKey, spenderName: receiver,
        scope: `Calls ${what} on ${receiver}, ${allowance === null ? 'with no limit on fees' : `with up to ${formatUnits(allowance, 24)} NEAR for fees`}`,
        amount: allowance?.toString() ?? null, unlimited: allowance === null,
        reasons: allowance === null ? [why('NEAR_KEY_NO_ALLOWANCE', 'warn', 'The key has no limit on fees, so whoever holds it could burn the NEAR of the account on them.')] : [],
        revoke: { type: 'near_delete_key', account: owner, publicKey },
        // The balance of a gas key is burned with it.
        ...(key.isGas ? { note: 'This is a gas key. NEAR that is left in it is lost when it is deleted.' } : {}),
      })
    }),
  }
}

const stellar: Reader = async (env, owner, signal) => {
  const answer = await readStellar(stellarSession(env, signal), owner)
  if (answer.kind !== 'ok') return null
  const { exists, signers, empty, med, high } = answer.value
  if (!exists) return { approvals: [], goplus: 'not_covered', notes: [] }
  const own = signers.find((item) => item.key === owner)?.weight ?? 0
  const others = signers.filter((item) => item.key !== owner && item.weight > 0)
  const canSign = (threshold: number) => own > 0 && own >= threshold
  const shared = 'Your key alone cannot sign this for the account, so it has to be done in a tool that collects every signature.'
  const signerRows = others.map((item) => {
    const kind = decodeKey(item.key)?.kind
    const alone = item.weight >= med
    const removable = canSign(high) && (kind === 'G' || kind === 'T' || kind === 'X')
    return row({
      id: `signer:${item.key}`, kind: 'signer', token: null, spender: item.key, scope: `Signs for the account with weight ${item.weight} (payments need ${med}, changes to signers ${high})`,
      amount: null, unlimited: alone,
      reasons: [alone
        ? why('STELLAR_SIGNER', 'danger', 'This signer can send payments from the account on its own. If you did not add it, somebody else controls your funds.')
        : why('STELLAR_SIGNER', 'warn', 'This signer can act for the account together with others. If it is part of a shared account, do not remove it.')],
      revoke: removable ? { type: 'stellar_remove_signer', source: owner, signer: item.key } : null,
      ...(removable ? {} : { note: canSign(high) ? 'Custos cannot remove this kind of signer.' : shared }),
    })
  })
  const trustRows = empty.map((asset) => row({
    id: `trustline:${asset}`, kind: 'trustline', token: asset, tokenSymbol: cleanText(codeOf(asset)) ?? '', spender: asset.split(':')[1] ?? null, scope: 'An empty trustline. Removing it frees 0.5 XLM and refuses the asset from then on',
    amount: '0', unlimited: false, reasons: [], revoke: canSign(med) ? { type: 'stellar_remove_trustline', source: owner, asset } : null, ...(canSign(med) ? {} : { note: shared }),
  }))
  const all = [...signerRows, ...trustRows]
  return { approvals: all.slice(0, MAX_CHAIN_APPROVALS), goplus: 'not_covered', notes: all.length > MAX_CHAIN_APPROVALS ? [`More than ${MAX_CHAIN_APPROVALS} entries were found. Only the first ${MAX_CHAIN_APPROVALS} are shown.`] : [] }
}

/** Their events do not index the owner, so they are asked directly. */
const UNINDEXED = [SN_USDCE, SN_WBTC]

const starknet: Reader = async (env, owner, signal) => {
  const found = await readAllowances(env, owner, UNINDEXED, [...STARKGATE_BRIDGES.keys()], MAX_CHAIN_APPROVALS, signal)
  if (!found) return null
  return {
    goplus: 'not_covered', notes: found.isWhole ? [] : ['The wallet has a long history, so older approvals may be missing.'],
    approvals: found.list.filter((item) => item.spender !== owner).map((item) => {
      const [known, bridge] = [starknetToken(item.token), starkgateBridge(item.spender)]
      const unlimited = item.isOperator || isStarknetUnlimited(item.token, item.amount)
      return row({
        id: `${item.isOperator ? 'operator' : 'allowance'}:${item.token}:${item.spender}`, kind: item.isOperator ? 'nft_operator' : 'allowance',
        token: item.token, ...(known ? { tokenSymbol: known.symbol } : {}), spender: item.spender, ...(bridge ? { spenderName: bridge, spenderNameVerified: true } : {}),
        scope: item.isOperator ? 'Every item in the collection' : unlimited ? 'Unlimited' : known ? `${formatUnits(item.amount, known.decimals)} ${known.symbol}` : `${item.amount} base units`,
        amount: item.isOperator ? null : item.amount.toString(), unlimited,
        reasons: item.isOperator ? [why('APPROVAL_NFT_ALL', 'warn', 'The operator can move every item you hold in this collection.')] : unlimited ? [UNLIMITED] : [],
        revoke: item.isOperator
          ? { type: 'starknet_remove_operator', owner, collection: item.token, operator: item.spender, entrypoint: item.entrypoint === 'setApprovalForAll' ? 'setApprovalForAll' : 'set_approval_for_all' }
          : { type: 'starknet_approve_zero', owner, token: item.token, spender: item.spender },
      })
    }),
  }
}

const HUGE = 1n << 63n

const sui: Reader = async (env, owner, signal) => {
  const found = await readSuiAllowances(env, owner, signal)
  if (!found) return null
  const now = Date.now()
  return {
    goplus: 'not_covered', notes: found.isWhole ? [] : ['Some allowances could not be read, or there are more than 40.'],
    approvals: found.list.map((item) => {
      const left = item.lifetimeCap === null ? null : item.lifetimeCap > item.spent ? item.lifetimeCap - item.spent : 0n
      const isOver = left === 0n || (item.expires !== null && item.expires <= now)
      const hasRate = item.rateLimit !== null && item.rateLimit < HUGE
      const unlimited = !isOver && (left === null || left >= HUGE)
      const coin = /<(.+)>$/.exec(item.fundsType)?.[1] ?? item.fundsType
      const symbol = cleanText(coin.split('<')[0]!.split('::').at(-1))
      const amount = left === null ? null : coin.endsWith('::sui::SUI') ? `${formatUnits(left, 9)} SUI` : `${left} base units`
      const claims = [cleanText(item.name), item.app === null ? null : `app ${cleanText(item.app.split('::').slice(1).join('::')) ?? ''}`].filter(Boolean).join(', ')
      return row({
        id: `allowance:${item.cap}`, kind: 'allowance', token: coin, ...(symbol ? { tokenSymbol: symbol } : {}), spender: item.spender ?? item.app, ...(claims ? { spenderName: claims } : {}),
        scope: isOver ? 'Used up or expired' : `${amount === null ? 'No total limit' : `Up to ${amount} more`}${item.expires === null ? ', never expires' : `, until ${new Date(Math.min(item.expires, 8.64e15)).toISOString().slice(0, 10)}`}${hasRate ? ', with a rate limit' : ''}`,
        amount: left?.toString() ?? null, unlimited,
        reasons: unlimited ? [why('APPROVAL_UNLIMITED', 'warn', `The spender can keep taking this coin from your balance${hasRate ? ', a part in each period' : ''}, until you delete the allowance.`)] : [],
        revoke: { type: 'sui_revoke_allowance', owner, cap: item.cap, allowance: item.allowance, fundsType: item.fundsType },
      })
    }),
  }
}

async function tonWallet(env: AppEnv, owner: string, signal: AbortSignal): Promise<TonAccount | null> {
  const answer = await readWallet(tonSession(env, signal), owner)
  return answer.kind === 'ok' ? answer.value : null
}

const ton: Reader = async (env, owner, signal) => {
  const account = await tonWallet(env, owner, signal)
  if (!account) return null
  if (account.status !== 'active') return { approvals: [], goplus: 'not_covered', notes: [] }
  const code = walletCode(account.codeHash)
  const state = code && readWalletState(code.layout, account.data, workchainOf(owner))
  if (!code || !state) return { approvals: [], goplus: 'not_covered', notes: ['The contract at this address is not a standard wallet, so what can act for it cannot be read.'] }
  const isPlugin = code.layout === 'v4'
  // Without its own key the wallet only listens to its extensions, and the beta has no request to remove one that Custos knows.
  const canSign = state.signatureAllowed && (isPlugin || code.layout === 'v5') && state.walletId !== null && state.seqno !== null
  return {
    goplus: 'not_covered', notes: state.signatureAllowed ? [] : ['Your own key is turned off on this wallet. Only its extensions can move funds.'],
    approvals: state.helpers.slice(0, MAX_CHAIN_APPROVALS).map((helper) => row({
      id: `helper:${helper}`, kind: isPlugin ? 'plugin' : 'extension', token: null, spender: friendly(helper, true), scope: isPlugin ? 'Can take GRAM from the wallet' : 'Can do everything the wallet can', amount: null, unlimited: true,
      reasons: [isPlugin
        ? why('TON_PLUGIN', 'warn', 'The plugin can ask the wallet for GRAM at any time, without your signature. Subscriptions work this way.')
        : why('TON_EXTENSION', 'danger', 'The extension can send everything in the wallet without your signature. If you did not install it, somebody else controls your funds.')],
      revoke: canSign ? { type: isPlugin ? 'ton_remove_plugin' : 'ton_remove_extension', wallet: owner, helper } : null,
      note: canSign
        ? 'TON Connect has no request to remove it. Remove it in your wallet app if the app offers that, or sign the request below with a command line tool that holds your wallet key.'
        : 'Custos cannot build the request that removes it for this kind of wallet. Move your funds to a new wallet if you do not know it.',
    })),
  }
}

const READERS: Readonly<Record<NonEvmChain, Reader>> = { solana, starknet, sui, tron, ton, near, stellar }

export async function listChainApprovals(callerEnv: AppEnv, chain: NonEvmChain, owner: string, options: { fresh?: boolean } = {}): Promise<ChainApprovalsReport> {
  // A list that anyone can ask for must not use up what POST /check gets from GoPlus.
  const env = bulkGoPlus(callerEnv)
  const key = `approvals:${chain}:${owner}`
  const hit = options.fresh ? null : await cacheGet(env.CACHE, key)
  if (hit !== null) {
    try {
      return JSON.parse(hit) as ChainApprovalsReport
    } catch {
      // A corrupt entry is a miss.
    }
  }
  const signal = AbortSignal.timeout(DEADLINE_MS)
  const found = await READERS[chain](env, owner, signal).catch(() => null)
  const order = { high: 0, medium: 1, low: 2 }
  const approvals = [...(found?.approvals ?? [])].sort((a, b) => order[a.risk] - order[b.risk])
  const notes = found?.notes ?? [`No ${NON_EVM[chain].name} node answered, so the list could not be read. An empty list here does not mean that there is nothing to revoke.`]
  const ids = (list: ChainApproval[]) => {
    const names = list.filter((item) => item.revoke !== null && item.revoke.type !== 'stellar_remove_signer' && CHAIN_BULK.has(chain)).map((item) => item.id)
    return { ids: names, count: names.length }
  }
  const report: ChainApprovalsReport = {
    chain, owner, model: MODELS[chain], approvals,
    summary: { total: approvals.length, risky: approvals.filter((item) => item.risk !== 'low').length },
    sources: { node: found ? 'ok' : 'unavailable', goplus: found?.goplus ?? (chain === 'solana' || chain === 'tron' ? 'unavailable' : 'not_covered') },
    partial: notes.length > 0, notes, updatedAt: new Date().toISOString(),
    killSwitch: ids(approvals.filter((item) => item.risk !== 'low')), all: ids(approvals),
  }
  if (!signal.aborted) await cachePut(env.CACHE, key, JSON.stringify(report), report.partial ? DEGRADED_TTL : TTL)
  return report
}

/**
 * Chains whose rows can go in one run. A signer on Stellar is always one by one, because removing the wrong one can lock a
 * shared account, and TON needs a command line tool for each.
 */
const CHAIN_BULK: ReadonlySet<NonEvmChain> = new Set(['solana', 'starknet', 'sui', 'tron', 'near', 'stellar'])

/** What has to be read right before signing. Throws a 502 when no node answers. */
export async function readRevokeParams(env: AppEnv, chain: NonEvmChain, owner: string): Promise<RevokeParams> {
  const signal = AbortSignal.timeout(DEADLINE_MS)
  const down = (): never => {
    throw new HttpError(502, `No ${NON_EVM[chain].name} node answered, so no transaction could be built. Try again in a minute.`)
  }
  const until = Math.floor(Date.now() / 1000) + VALID_SECONDS
  switch (chain) {
    case 'solana': return { blockhash: await readBlockhash(env, signal).catch(down) }
    case 'tron': {
      const block = await readBlockRef(env, signal)
      return block.kind === 'ok' ? { refBlockBytes: block.value.bytes, refBlockHash: block.value.hash, timestamp: block.value.timestamp, expiration: block.value.timestamp + TRON_VALID_MS, feeLimit: TRON_FEE_LIMIT } : down()
    }
    case 'stellar': {
      const account = await readStellar(stellarSession(env, signal), owner)
      return account.kind === 'ok' && account.value.exists ? { sequence: account.value.sequence.toString(), fee: STELLAR_FEE, validUntil: until } : down()
    }
    case 'ton': {
      const account = await tonWallet(env, owner, signal)
      const code = walletCode(account?.codeHash)
      const state = code && readWalletState(code.layout, account!.data, workchainOf(owner))
      return state && state.seqno !== null && state.walletId !== null ? { seqno: state.seqno, walletId: state.walletId, validUntil: until } : down()
    }
    default: return {}
  }
}

export interface BuiltRevokes {
  chain: NonEvmChain
  owner: string
  params: RevokeParams
  revokes: { id: string; revoke: ChainRevoke; tx: ChainRevokeTx }[]
  note: string
}

/**
 * Builds the transactions for the rows with these ids, or for all of them. The list is read fresh, so only what is on the
 * chain now and can be revoked gets one. Several on Stellar or TON count up, and have to be sent in this order.
 */
export async function buildChainRevokes(env: AppEnv, chain: NonEvmChain, owner: string, items: unknown): Promise<BuiltRevokes> {
  const isAll = items === 'all' || items === 'all-risky'
  if (!isAll && (!Array.isArray(items) || items.length === 0 || items.length > MAX_CHAIN_APPROVALS || !items.every((item) => typeof item === 'string' && item.length <= 400))) {
    throw new HttpError(400, `items must be "all", "all-risky", or 1 to ${MAX_CHAIN_APPROVALS} ids from GET /approvals/${chain}/{owner}.`)
  }
  const report = await listChainApprovals(env, chain, owner, { fresh: true })
  if (report.sources.node !== 'ok') throw new HttpError(502, report.notes[0] ?? 'The list could not be read.')
  const wanted = isAll ? (items === 'all' ? report.all : report.killSwitch).ids : [...new Set(items as string[])]
  const rows = wanted.map((id) => {
    const found = report.approvals.find((item) => item.id === id)
    if (!found) throw new HttpError(404, 'One of the items is not on the chain any more. Read the list again.')
    if (!found.revoke) throw new HttpError(400, found.note ?? 'One of the items cannot be revoked from here.')
    return { id, revoke: found.revoke }
  })
  const params = rows.length === 0 ? {} : await readRevokeParams(env, chain, owner)
  const at = (i: number): RevokeParams => ({
    ...params, ...(params.sequence === undefined ? {} : { sequence: (BigInt(params.sequence) + BigInt(i)).toString() }), ...(params.seqno === undefined ? {} : { seqno: params.seqno + i }),
  })
  return { chain, owner, params, revokes: rows.map((item, i) => ({ ...item, tx: buildChainRevoke(item.revoke, at(i)) })), note: UNSIGNED }
}
