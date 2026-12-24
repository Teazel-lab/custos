import type { Reason } from '../types'
import { readU32 } from './bytes'
import { shortKey } from './plain'
import { SYSTEM_PROGRAM } from './programs'
import type { ParsedTransaction } from './tx'

/** https://github.com/anza-xyz/solana-sdk/blob/master/system-interface/src/instruction.rs (AdvanceNonceAccount) */
const ADVANCE_NONCE = 4

export interface NonceAdvance {
  /** Null when the accounts of the instruction could not be resolved. */
  account: string | null
  authority: string | null
}

/**
 * The first top-level AdvanceNonceAccount: [nonce account, recent blockhashes, authority]. Read from the message itself, so
 * it is seen even when an account behind a lookup table is not. An advance inside another program does not make the
 * transaction durable, so inner instructions are not read.
 */
export function nonceAdvance(tx: ParsedTransaction, accounts: (string | undefined)[]): NonceAdvance | null {
  const found = tx.instructions.find((ix) => accounts[ix.programIdIndex] === SYSTEM_PROGRAM && readU32(ix.data, 0) === ADVANCE_NONCE)
  if (!found) return null
  const at = (index: number) => accounts[found.accountIndexes[index] ?? -1] ?? null
  return { account: at(0), authority: at(2) }
}

/**
 * A normal transaction expires after about a minute. One that uses a durable nonce does not: whoever holds the signed copy
 * can wait and send it later. `paired` names what else it does with the signer's assets. With any of that it is the offline
 * drainer pattern, so it is danger. Alone it is a warning.
 */
export function nonceReason(advance: NonceAdvance, signer: string, paired: string[]): Reason {
  const account = advance.account ?? 'an account that could not be read'
  const cancel = advance.authority === signer
    ? 'You control the nonce, so advancing it again cancels the signed copy.'
    : advance.authority === null
      ? 'Custos could not see who controls the nonce.'
      : `${shortKey(advance.authority)} controls the nonce, not you, so you could not cancel it.`
  if (paired.length === 0) {
    return {
      code: 'durable_nonce', severity: 'warn',
      message: `The transaction uses a durable nonce (${account}), so a signed copy does not expire.`,
      explanation: `Once signed, this transaction does not expire: whoever holds it can send it much later. ${cancel} Only sign it if you set up the nonce yourself.`,
    }
  }
  const named = paired.length > 3 ? [...paired.slice(0, 2), `${paired.length - 2} more risky steps`] : paired
  const what = named.length > 1 ? `${named.slice(0, -1).join(', ')} and ${named.at(-1)}` : named[0]
  return {
    code: 'durable_nonce_drain', severity: 'danger',
    message: `The transaction uses a durable nonce (${account}) together with ${what}, so a signed copy does not expire and can be sent at any later time.`,
    explanation: `This holds ${what}, and once signed it does not expire: whoever holds it can send it weeks later. Drainers collect signatures this way. ${cancel}`,
  }
}
