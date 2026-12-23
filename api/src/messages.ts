import { isPermit2, knownSpender } from './spenders'
import { chainProfile } from './chains'
import type { ChainId, Reason } from './types'

export const WALLET_SENTENCE =
  'This check does not sign or send the transaction. Confirm it in your own wallet.'

export const UNLIMITED = 'Unlimited token allowance.'

export const UNLIMITED_PERMIT2 =
  'Unlimited allowance to Uniswap Permit2. Any Permit2 signature you sign later can move this token; only sign Permit2 messages from apps you trust.'

export function unlimitedKnown(name: string): string {
  return `Unlimited token allowance to a well-known router (${name}). Prefer approving only the amount you need.`
}
export const APPROVAL = 'Token allowance granted to a spender.'
export const APPROVAL_FOR_ALL = 'Operator approval for an entire collection.'
export const PERMIT = 'Permit signature that can grant an allowance.'
export const PERMIT2 = 'Permit2 can grant a spender the right to pull tokens.'
export const TRANSFER_FROM = 'transferFrom can pull tokens the caller is allowed to move.'
export const TRACE_UNAVAILABLE =
  'No trace or simulate result, so token movements were not decoded.'
export const REVERTED = 'Simulation reverted.'
export const NESTED_REVERT = 'An inner call reverted and was caught by the transaction.'
export const UNKNOWN_CALLDATA =
  'Calldata selector was not recognized, and call mode cannot see its effects.'
export const UNKNOWN_CALLDATA_SIMULATED =
  'Calldata was not recognized, so the simulated events may not show everything this call does. It may change who controls a contract or an account.'
export const UNKNOWN_CALLDATA_SELF =
  'Calldata Custos does not recognize is sent to the sending address itself. That is how a smart account runs a batch of calls, also one set up with EIP-7702, so it may do more than the simulated events show.'
export const SELF_CALL_NO_CODE =
  'Calldata is sent to the sending address itself, and Custos sees no code there that would run it. If the same transaction also sets the address up as a smart account (EIP-7702), that code runs it and may do more than the simulated events show.'
export const PERMIT_BATCH_UNREADABLE =
  'This Permit2 batch is too large or malformed, so not every allowance in it could be read. It may grant unlimited allowances.'
export const VALUE_UNSIMULATED = 'Native value was not simulated. Call mode cannot see where it goes.'
export const UNSUPPORTED_TESTNET =
  'Honeypot.is and GoPlus do not cover this testnet. Those checks were skipped.'
/** A mainnet GoPlus and Honeypot.is do not fully cover (Arc: address security; Elysium: everything). */
export function tokenDataUnavailable(chainId: ChainId): string {
  const profile = chainProfile(chainId)
  if (!profile.tokenReputation) {
    return `GoPlus and Honeypot.is do not cover ${profile.name}. Token and spender reputation could not be checked, so this result is incomplete.`
  }
  return `GoPlus address security and Honeypot.is do not cover ${profile.name}. Token risk was checked with GoPlus, but spender and contract reputation could not be checked, so a result that depends on them is incomplete.`
}
export const REGISTRY_BASE =
  'The Custos registry and Agent ID are on BNB Chain. This Base check does not use them.'

/** The registry_unsupported message for a chain with no Custos registry (Base, Ethereum, Arbitrum One, Polygon, Arc, Elysium, Robinhood Chain, HyperEVM, Avalanche, Optimism, World Chain, peaq). */
export function registryElsewhere(chainId: ChainId): string {
  return `The Custos registry and Agent ID are on BNB Chain. This ${chainProfile(chainId).name} check does not use them.`
}

/** Added to the explanation only when the check's `complete` field is false. */
export const INCOMPLETE_NOTE = 'This check is incomplete.'

/**
 * Names the provider that missed. It does not say the check is incomplete:
 * another provider may already have covered the transaction, and only
 * `complete: false` means the check is incomplete.
 */
export function providerReason(name: string, detail?: string): Reason {
  const cause = detail ? ` (${publicCause(name, detail)})` : ''
  return {
    code: 'provider_failed',
    severity: 'info',
    message: `${name} did not answer${cause}; other providers were used where possible.`,
  }
}

function publicCause(name: string, detail: string): string {
  const prefix = `${name} `
  return detail.startsWith(prefix) ? detail.slice(prefix.length) : detail
}

/**
 * An unlimited ERC-20 allowance to one spender. A canonical spender on the allowlist (spenders.ts) is
 * a warning; any other spender is danger. Not for operator approvals (`approval_for_all`).
 */
export function unlimitedApproval(chainId: number, spender: string | null | undefined): Reason {
  const name = knownSpender(chainId, spender)
  if (name) {
    // Permit2 is not a router: the allowance is then spent by whatever Permit2 signatures the user signs.
    const message = isPermit2(spender) ? UNLIMITED_PERMIT2 : unlimitedKnown(name)
    return { code: 'unlimited_approval_known', severity: 'warn', message }
  }
  return { code: 'unlimited_approval', severity: 'danger', message: UNLIMITED }
}

export function approvalToEoa(spender: string): Reason {
  return {
    code: 'approval_to_eoa',
    severity: 'danger',
    message: `Approval spender ${spender} is an EOA (no contract code).`,
  }
}

export function valueToEoa(to: string): Reason {
  return {
    code: 'value_to_eoa',
    severity: 'warn',
    message: `Value leaves the sender toward EOA ${to}.`,
  }
}

export function eoaDelegated(address: string): Reason {
  return {
    code: 'eoa_delegated',
    severity: 'warn',
    message: `Address ${address} is an EOA with delegated code.`,
  }
}

export function valueToContract(to: string): Reason {
  return {
    code: 'value_to_unverified',
    severity: 'warn',
    message: `Value leaves the sender toward contract ${to}. This check did not verify that contract.`,
  }
}

/* ---- control of a contract or an account. Built from the call or the simulated event with the same text, so `dedupe` keeps one. ---- */

const ZERO = '0x' + '0'.repeat(40)

export function ownershipTransfer(target: string, to: string): Reason {
  if (to === ZERO) {
    return { code: 'ownership_renounced', severity: 'warn', message: `Ownership of contract ${target} is given up for good. Nobody will be able to manage it.` }
  }
  return {
    code: 'ownership_transfer',
    severity: 'danger',
    message: `Control of contract ${target} is handed to ${to}. That address could then change it or take what it holds.`,
  }
}

export function operatorAuthorized(target: string, operator: string): Reason {
  return {
    code: 'operator_authorized',
    severity: 'danger',
    message: `${operator} is authorized to act for your whole account on contract ${target}, including moving what you hold there.`,
  }
}

export function roleGranted(target: string, role: bigint, to: string): Reason {
  return role === 0n
    ? { code: 'role_granted', severity: 'danger', message: `${to} gets the admin role on contract ${target}. It could then grant itself every other role.` }
    : { code: 'role_granted', severity: 'warn', message: `${to} gets a privileged role on contract ${target}. Check that you trust it.` }
}

export function contractUpgrade(target: string, implementation: string): Reason {
  return {
    code: 'contract_upgrade',
    severity: 'warn',
    message: `The code of contract ${target} is replaced by ${implementation}. Custos did not verify the new code, which could take everything the contract holds.`,
  }
}

export function voteDelegation(target: string, to: string): Reason {
  return { code: 'vote_delegation', severity: 'warn', message: `Your voting power on contract ${target} is delegated to ${to}.` }
}

export function creditDelegation(target: string, to: string, unlimited: boolean): Reason {
  return {
    code: 'credit_delegation',
    severity: unlimited ? 'danger' : 'warn',
    message: `${to} may borrow ${unlimited ? 'an unlimited amount' : 'a limited amount'} against your collateral through ${target}. You would owe the debt.`,
  }
}

export function accountDelegation(to: string): Reason {
  return {
    code: 'eip7702_delegation',
    severity: 'danger',
    message: `An EIP-7702 authorization hands control of the signing account to the code at ${to}. That code could move everything in the account.`,
  }
}
