import { FINDING_CAP, findLookalikes, partialReason, type KnownAddresses, type Role } from '../lookalike'
import type { Lookalike, Reason } from '../types'
import { contractOf, KNOWN_ASSETS, KNOWN_ISSUERS } from './assets'

/**
 * Address poisoning on Stellar. Whoever gets something, issuers and contracts are compared with the addresses the caller knows,
 * and also without a list with the issuers and contracts of the assets Custos knows.
 */
export function stellarLookalikes(known: KnownAddresses | undefined, targets: Map<string, Role>): { reasons: Reason[]; lookalikes: Lookalike[] } {
  const listed = new Set(known?.list)
  const official = [...KNOWN_ISSUERS, ...KNOWN_ASSETS.map(contractOf)]
  const others = new Map([...targets].filter(([id]) => !official.includes(id)))
  const found = findLookalikes({ list: [...listed, ...official.filter((id) => !listed.has(id))], skipped: 0 }, others)
  const reasons = found.lookalikes.slice(0, FINDING_CAP).map(({ address, lookalikeOf, role }, i): Reason => {
    if (listed.has(lookalikeOf)) return found.reasons[i]!
    return {
      code: 'address_lookalike', severity: 'danger',
      message: `The ${role} ${address} is not ${lookalikeOf}, the real issuer or contract of an asset Custos knows, but looks like it.`,
      explanation: `The ${role} ${address} imitates ${lookalikeOf}, which belongs to a well known asset. Only the start and the end match. Do not sign it. Copy the address from a source you trust.`,
    }
  })
  return { reasons: known ? [...reasons, ...partialReason(known)] : reasons, lookalikes: found.lookalikes }
}
