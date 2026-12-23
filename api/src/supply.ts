import { dataWord } from './abi'
import { unlimitedApproval } from './messages'
import { plainRpc, rpc } from './rpc'
import type { AppEnv, Approval, Reason, Tx } from './types'

const DECIMALS = '0x313ce567'
const TOTAL_SUPPLY = '0x18160ddd'
/** Below this an amount is a token id or dust, not worth two reads. */
const FLOOR = 1_000_000n
const APPROVAL_CAP = 4
const TIMEOUT_MS = 3_000

/**
 * An allowance for at least the whole supply of a token has no limit in practice, whatever number was chosen to
 * stay under the fixed threshold. Marks those approvals unlimited (so an owner policy sees it too) and returns the
 * same reason an unlimited one gets. NFTs share approve() and Approval, so a token without decimals() is skipped.
 * A failed read changes nothing: a limited approval is already a warning.
 */
export async function supplyApprovals(env: AppEnv, tx: Tx, approvals: Approval[], signal: AbortSignal): Promise<Reason[]> {
  const user = tx.from.toLowerCase()
  const large = approvals.filter((item) =>
    item.owner.toLowerCase() === user && !item.operator && !item.unlimited && item.amount !== null && BigInt(item.amount) >= FLOOR)
  const linked = AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)])
  const reads = new Map<string, Promise<bigint | null>>()
  const reasons: Reason[] = []
  await Promise.all(large.slice(0, APPROVAL_CAP).map(async (item) => {
    let read = reads.get(item.token)
    if (!read) {
      read = totalSupply(env, tx, item.token, linked)
      reads.set(item.token, read)
    }
    const supply = await read
    if (supply === null || BigInt(item.amount ?? 0) < supply) return
    item.unlimited = true
    reasons.push(unlimitedApproval(tx.chainId, item.spender))
  }))
  return reasons
}

async function totalSupply(env: AppEnv, tx: Tx, token: string, signal: AbortSignal): Promise<bigint | null> {
  const read = async (data: string): Promise<bigint | null> => {
    const result = await rpc(plainRpc(env, tx.chainId), 'eth_call', [{ to: token, data }, 'latest'], signal)
    return typeof result === 'string' ? dataWord(result) : null
  }
  try {
    const [decimals, supply] = await Promise.all([read(DECIMALS), read(TOTAL_SUPPLY)])
    return decimals !== null && decimals <= 255n && supply !== null && supply > 0n ? supply : null
  } catch {
    return null
  }
}
