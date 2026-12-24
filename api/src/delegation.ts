import { isAddress } from './abi'
import { chainProfile, isChainId } from './chains'
import { HttpError } from './http'
import { providerReason } from './messages'
import { shortAddress } from './plain'
import { failedRegistry, registrySignal, type RegistryState } from './registry'
import { checkAddresses, failedAddresses } from './reputation'
import { codeKind, getCode, type CodeKind } from './rpc'
import type { AppEnv, Authorization, ChainId, ProviderState, Reason } from './types'

/**
 * EIP-7702: an authorization is the tuple (chain id, address, nonce). Once signed, it makes the signing wallet run the code
 * at that address. https://eips.ethereum.org/EIPS/eip-7702
 */

const ZERO = '0x' + '0'.repeat(40)
const MAX_CHAIN_ID = (1n << 256n) - 1n
/** EIP-7702 refuses a nonce of 2^64 - 1 or more. */
const MAX_NONCE = (1n << 64n) - 2n
/** One authorization, in viem's or an RPC's spelling. The signature fields are accepted and ignored. */
const FIELDS = new Set(['address', 'contractAddress', 'chainId', 'nonce', 'r', 's', 'v', 'yParity'])
/** Different delegates that are looked up. Real transactions carry one or two. The rest stay danger, because nothing is known about them. */
export const DELEGATE_CAP = 4

/** `what` names the entry in the error text, such as "Each authorizationList entry". A field name is never repeated: it may hold a secret. */
export function parseAuthorization(record: Record<string, unknown>, what: string, fields: ReadonlySet<string> = FIELDS): Authorization {
  if (Object.keys(record).some((key) => !fields.has(key))) throw new HttpError(400, `${what} has an unknown field.`)
  // Libraries disagree on which of the two is signed (viem takes contractAddress first), so they must not differ.
  const named = [record.address, record.contractAddress].filter((address) => address !== undefined && address !== null)
  const addresses = named.map((address) => {
    if (typeof address !== 'string' || !isAddress(address)) throw new HttpError(400, `${what} needs a 20-byte hex address.`)
    return address.toLowerCase()
  })
  const [address] = addresses
  if (address === undefined) throw new HttpError(400, `${what} needs a 20-byte hex address.`)
  if (addresses.some((other) => other !== address)) throw new HttpError(400, `${what} has an address and a contractAddress that differ.`)
  return {
    address,
    chainId: quantity(record.chainId, MAX_CHAIN_ID, `${what} needs a chainId that is a whole number (0 means every chain).`),
    nonce: quantity(record.nonce, MAX_NONCE, `${what} needs a nonce that is a whole number.`),
  }
}

/** A JSON number, or a decimal or 0x string, as a decimal string. Null when it was left out. A bare "0x" is how RPCs write zero. */
function quantity(value: unknown, max: bigint, error: string): string | null {
  if (value === undefined || value === null) return null
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value
  if (typeof text !== 'string' || !/^(?:\d{1,78}|0x[0-9a-fA-F]{0,64})$/.test(text)) throw new HttpError(400, error)
  const parsed = text === '0x' ? 0n : BigInt(text)
  if (parsed > max) throw new HttpError(400, error)
  return parsed.toString()
}

/** The zero address takes a delegation away. */
export function isRevocation(authorization: Authorization): boolean {
  return authorization.address === ZERO
}

/** What Custos found out about one delegate. */
export interface Delegate {
  authorization: Authorization
  /** `unknown` when the code could not be read, on a chain Custos does not cover, or past DELEGATE_CAP. */
  kind: CodeKind
  /**
   * Findings on the chain of the authorization, when that is not the chain of the check, and every lookup that did not
   * answer. A `provider_failed` here keeps the result out of the cache, so that a retry asks again.
   */
  reasons: Reason[]
  /** Who answered on the chain of the authorization. `skipped` when that is the chain of the check, which has its own lookups. */
  goplus: ProviderState
  scamSniffer: ProviderState
  registry: RegistryState
}

const SKIPPED = { reasons: [] as Reason[], goplus: 'skipped', scamSniffer: 'skipped', registry: 'skipped' } as const

/** The chain whose code the delegation would run. An authorization for every chain, or for a chain it does not name, is read on the chain of the check. */
function lookupChain(authorization: Authorization, chainId: ChainId): ChainId | null {
  if (authorization.chainId === null || authorization.chainId === '0') return chainId
  const named = Number(authorization.chainId)
  return isChainId(named) ? named : null
}

/**
 * Reads the code behind each delegate: at most DELEGATE_CAP eth_getCode calls, through the shared code cache. An
 * authorization for another covered chain is also looked up in the address reputation and the Custos registry there. Never throws.
 */
export async function readDelegates(env: AppEnv, chainId: ChainId, authorizations: Authorization[], signal: AbortSignal): Promise<Delegate[]> {
  const distinct = new Map(authorizations.map((item) => [`${item.address}|${item.chainId}`, item]))
  const wanted = [...new Set([...distinct.values()].filter((item) => !isRevocation(item)).map((item) => item.address))].slice(0, DELEGATE_CAP)
  let lookups = 0
  return Promise.all([...distinct.values()].map(async (authorization) => {
    const chain = lookupChain(authorization, chainId)
    if (isRevocation(authorization) || chain === null || !wanted.includes(authorization.address) || ++lookups > DELEGATE_CAP) {
      return { authorization, kind: 'unknown' as const, ...SKIPPED }
    }
    const [kind, elsewhere] = await Promise.all([
      getCode(env, chain, authorization.address, signal).then(codeKind, () => 'unknown' as const),
      chain === chainId ? SKIPPED : reputationOn(env, chain, authorization.address, signal),
    ])
    return { authorization, ...elsewhere, kind, reasons: kind === 'unknown' ? [...elsewhere.reasons, codeUnread()] : elsewhere.reasons }
  }))
}

/** What the address reputation and the registry of another chain say about a delegate. Notes about coverage are left out: they are about the check's own chain. */
async function reputationOn(env: AppEnv, chain: ChainId, address: string, signal: AbortSignal): Promise<Omit<Delegate, 'authorization' | 'kind'>> {
  const [found, registry] = await Promise.all([
    checkAddresses(env, chain, [address], signal).catch(() => failedAddresses([address])),
    registrySignal(env, chain, [address], signal).catch(failedRegistry),
  ])
  const reasons = [...registry.reasons, ...found.reasons].filter((reason) => reason.severity === 'danger' || FLAG_CODES.has(reason.code) || reason.code === 'provider_failed')
  return { reasons, goplus: found.goplus, scamSniffer: found.scamSniffer, registry: registry.state }
}

function codeUnread(): Reason {
  return { ...providerReason('Code lookup'), explanation: 'Custos could not read the code of an EIP-7702 delegate, so it could not see whether there is a contract at that address.' }
}

/** Reputation findings about an address. A delegate gets the whole account, so even one community report counts here. */
const FLAG_CODES = new Set(['address_malicious', 'scam_blacklist', 'registry_reports'])

/**
 * The findings about each authorization. `reputation` are the reasons the address lookups of the same check returned.
 * Only a delegate that has contract code and names one chain stays a warning. Whatever could not be seen is danger, because
 * a delegation gives away the whole account.
 */
export function delegationReasons(chainId: ChainId, delegates: Delegate[], reputation: Reason[]): Reason[] {
  const out: Reason[] = []
  for (const { authorization, kind, reasons } of delegates) {
    const { address } = authorization
    const everyChain = authorization.chainId === '0'
    if (isRevocation(authorization)) {
      out.push({
        code: 'eip7702_revocation', severity: 'info',
        message: `An EIP-7702 authorization removes the code delegation of the signing account ${where(authorization, chainId)}.`,
        explanation: `This takes away the code your wallet was set to run${everyChain ? ' on every chain' : ''} (an EIP-7702 delegation), so it is a plain wallet again.`,
      })
      continue
    }
    const short = shortAddress(address)
    const danger = (code: string, message: string, explanation: string) => out.push({ code, severity: 'danger', message, explanation })
    out.push({
      code: 'eip7702_delegation', severity: 'warn',
      message: `An EIP-7702 authorization hands control of the signing account to the code at ${address} ${where(authorization, chainId)}. That code could move everything in the account.`,
      explanation: `This hands control of your whole wallet to the code at ${short}, which Custos has not verified. That code could move everything you hold.`,
    })
    out.push(...reasons)
    if ([...reputation, ...reasons].some((reason) => FLAG_CODES.has(reason.code) && reason.message.toLowerCase().includes(address))) {
      danger('eip7702_delegate_flagged', `The EIP-7702 delegate ${address} is flagged or reported.`,
        `The code at ${short} would control your whole wallet, and that address is flagged or reported. This is how wallet drainers use EIP-7702.`)
    }
    if (kind === 'eoa' || kind === 'delegated') {
      danger('eip7702_delegate_no_code', `The EIP-7702 delegate ${address} is a plain wallet or an empty address, not a contract.`,
        `Your wallet would run the code at ${short}, but there is no contract there. Real smart account upgrades point to a contract, and code placed there later would control your wallet.`)
    } else if (kind === 'unknown') {
      danger('eip7702_delegate_unchecked', `Custos could not read the code of the EIP-7702 delegate ${address} ${where(authorization, chainId)}.`,
        `Custos could not see what is at ${short}. A delegation gives away your whole wallet, so do not sign one that could not be checked.`)
    }
    if (everyChain) {
      danger('eip7702_all_chains', `The EIP-7702 authorization for ${address} has chain ID 0, so it is valid on every chain that supports EIP-7702.`,
        `This is not limited to one chain. Whoever holds it can put the code at ${short} in control of your wallet on every chain that supports EIP-7702, as long as the wallet nonce matches there.`)
    } else if (authorization.chainId === null) {
      danger('eip7702_chain_unstated', `The request does not name the chain of the EIP-7702 authorization for ${address}, so it may be valid on every chain.`,
        `The request does not say which chain this delegation to ${short} is for. It could be valid on every chain. Check again with the chainId of the authorization.`)
    }
  }
  return out
}

function where(authorization: Authorization, chainId: ChainId): string {
  if (authorization.chainId === '0') return 'on every EIP-7702 chain'
  if (authorization.chainId === null) return 'on a chain the request does not name'
  if (authorization.chainId === String(chainId)) return `on ${chainProfile(chainId).name}`
  const named = Number(authorization.chainId)
  return `on ${isChainId(named) ? chainProfile(named).name : `chain ${authorization.chainId}`}, not on ${chainProfile(chainId).name} where this check runs`
}
