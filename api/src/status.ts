import { isAddress } from './abi'
import { resolveHandle } from './handles'
import { CHECK_COUNT, HUB_56, IS_PROTECTED, readWord, walletCall } from './hub'
import { HttpError } from './http'
import { plainRpc, rpcMatchesChain } from './rpc'
import { withTimeout } from './time'
import type { AppEnv } from './types'

/** Binance Agent ID (ERC-721) on chain 56. The hub's first `activate` requires a balance here. */
export const AGENT_ID_56 = '0x60b9262456de011f7d15a54cdd8c48baaa8b022f'
export const BALANCE_OF = '0x70a08231'
const STATUS_MS = 4_000

export const NEXT_STEP = {
  protected: 'This wallet is already protected. Nothing to activate.',
  ready: 'Ready to activate. Call custos_activate and follow its instructions. Send nothing without an explicit yes from the owner.',
  needsAgentId: 'This wallet needs a Binance Agent ID on BNB Smart Chain before it can activate.',
  unknown: 'Unknown, because an on-chain read failed. Retry once, then stop and tell the user. Do not activate.',
}

export interface AgentStatus {
  address: string
  chainId: 56
  /** Null when the read failed. The same goes for the next three. */
  hasAgentId: boolean | null
  /** Best effort. A missing handle does not set `degraded`. */
  handle: string | null
  isProtected: boolean | null
  /** `checkCount` on the hub. Self-reported by the wallet with `logCheck`. */
  checkCount: number | null
  /** True when any on-chain read failed. */
  degraded: boolean
  nextStep: string
}

export function statusAddress(value: unknown): string {
  if (typeof value !== 'string' || !isAddress(value)) throw new HttpError(400, 'Address must be a 20-byte hex string.')
  // Agent ID reverts on balanceOf(0), which would look like an outage.
  if (/^0x0{40}$/.test(value)) throw new HttpError(400, 'Address is the zero address.')
  return value.toLowerCase()
}

/** Never throws. Not cached, so it is right immediately after an activation. */
export async function statusFor(env: AppEnv, address: string): Promise<AgentStatus> {
  const [[balance, latch, checks], handle] = await Promise.all([
    readWallet(env, address, [[AGENT_ID_56, BALANCE_OF], [HUB_56, IS_PROTECTED], [HUB_56, CHECK_COUNT]], STATUS_MS),
    resolveHandle(address, AbortSignal.timeout(STATUS_MS)),
  ])
  const hasAgentId = holds(balance)
  const isProtected = flag(latch)
  const checkCount = typeof checks === 'bigint' && checks <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(checks) : null
  return {
    address,
    chainId: 56,
    hasAgentId,
    handle,
    isProtected,
    checkCount,
    degraded: hasAgentId === null || isProtected === null || checkCount === null,
    nextStep: nextStep(hasAgentId, isProtected),
  }
}

/** Agent ID, isProtected, and checkCount on chain 56, each null when its read failed. No handle lookup. Throws nothing. */
export async function hubFacts(
  env: AppEnv,
  address: string,
  ms: number,
): Promise<{ hasAgentId: boolean | null; isProtected: boolean | null; checkCount: number | null }> {
  const [balance, latch, checks] = await readWallet(env, address, [[AGENT_ID_56, BALANCE_OF], [HUB_56, IS_PROTECTED], [HUB_56, CHECK_COUNT]], ms)
  const checkCount = typeof checks === 'bigint' && checks <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(checks) : null
  return { hasAgentId: holds(balance), isProtected: flag(latch), checkCount }
}

/** True only when both reads answered. Throws nothing, and is bounded by `ms`. */
export async function canActivate(env: AppEnv, address: string, ms: number): Promise<boolean> {
  const [balance, latch] = await readWallet(env, address, [[AGENT_ID_56, BALANCE_OF], [HUB_56, IS_PROTECTED]], ms)
  return holds(balance) === true && flag(latch) === false
}

/** The hub's `isProtected`, or null when the read failed. Throws nothing, and is bounded by `ms`. */
export async function protectedOnHub(env: AppEnv, address: string, ms: number): Promise<boolean | null> {
  const [latch] = await readWallet(env, address, [[HUB_56, IS_PROTECTED]], ms)
  return flag(latch)
}

/** Protection is a latch that outlives the token, so a missing Agent ID alone does not settle it. */
function nextStep(hasAgentId: boolean | null, isProtected: boolean | null): string {
  if (isProtected === true) return NEXT_STEP.protected
  if (isProtected === null || hasAgentId === null) return NEXT_STEP.unknown
  return hasAgentId ? NEXT_STEP.ready : NEXT_STEP.needsAgentId
}

/** One word per call, or null where the read failed. All of them share one `ms` budget. */
async function readWallet(
  env: AppEnv,
  address: string,
  calls: Array<[to: string, selector: string]>,
  ms: number,
): Promise<Array<bigint | null>> {
  const url = plainRpc(env, 56)
  const matches = rpcMatchesChain(env, 56, url, AbortSignal.timeout(ms)).catch(() => false)
  return Promise.all(calls.map(([to, selector]) =>
    withTimeout(async (signal) => {
      if (!(await matches)) throw new Error('rpc chain mismatch')
      return readWord(url, to, walletCall(selector, address), 'latest', signal)
    }, ms, 'status').catch(() => null)))
}

function holds(balance: bigint | null | undefined): boolean | null {
  return typeof balance === 'bigint' ? balance > 0n : null
}

/** Anything but 0 or 1 is not a bool, so it is a failed read. */
function flag(word: bigint | null | undefined): boolean | null {
  return word === 1n ? true : word === 0n ? false : null
}
