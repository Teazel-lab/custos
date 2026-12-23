/**
 * Programs and addresses Custos recognises on Solana mainnet. Each address is copied from the program's own
 * source repository or the SDK id list, never from memory. Anything not listed here is "unknown", which is not
 * an accusation: it only means Custos has no verified name for it.
 */
/** https://github.com/anza-xyz/solana-sdk/blob/master/sdk-ids/src/lib.rs (system_program) */
export const SYSTEM_PROGRAM = '11111111111111111111111111111111'
/** https://github.com/solana-program/token/blob/main/interface/src/lib.rs (declare_id) */
export const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA'
/** https://github.com/solana-program/token-2022/blob/main/interface/src/lib.rs (declare_id) */
export const TOKEN_2022_PROGRAM = 'TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb'
/** https://github.com/solana-program/associated-token-account/blob/main/interface/src/lib.rs */
export const ATA_PROGRAM = 'ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL'
/** https://github.com/anza-xyz/solana-sdk/blob/master/sdk-ids/src/lib.rs (compute_budget) */
export const COMPUTE_BUDGET_PROGRAM = 'ComputeBudget111111111111111111111111111111'
/** https://github.com/anza-xyz/solana-sdk/blob/master/sdk-ids/src/lib.rs (address_lookup_table) */
export const ADDRESS_LOOKUP_TABLE_PROGRAM = 'AddressLookupTab1e1111111111111111111111111'
/** https://github.com/solana-program/memo/blob/main/interface/src/lib.rs (v1, v3, v4) */
export const MEMO_V1_PROGRAM = 'Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo'
export const MEMO_V3_PROGRAM = 'MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr'
export const MEMO_V4_PROGRAM = 'Memo4c2pN8afCj432Lb7RMVKi9PbQnnW7ewFFaV3oAH'
/**
 * Native programs whose accounts are controlled by an authority key. They are decoded (instructions.ts) but are not in
 * KNOWN_PROGRAMS: that list means "nothing to say about this program", and a stake or upgrade authority is worth a word.
 * https://github.com/anza-xyz/solana-sdk/blob/master/sdk-ids/src/lib.rs (stake, vote, bpf_loader_upgradeable)
 */
export const STAKE_PROGRAM = 'Stake11111111111111111111111111111111111111'
export const VOTE_PROGRAM = 'Vote111111111111111111111111111111111111111'
export const UPGRADEABLE_LOADER = 'BPFLoaderUpgradeab1e11111111111111111111111'
/** Jupiter Aggregator v6. https://github.com/jup-ag/jupiter-cpi/blob/main/src/lib.rs (declare_id) */
export const JUPITER_V6_PROGRAM = 'JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4'
/** Wrapped SOL. https://github.com/solana-program/token/blob/main/interface/src/native_mint.rs (declare_id) */
export const NATIVE_MINT = 'So11111111111111111111111111111111111111112'

export const KNOWN_PROGRAMS: Readonly<Record<string, string>> = {
  [SYSTEM_PROGRAM]: 'System Program',
  [TOKEN_PROGRAM]: 'SPL Token',
  [TOKEN_2022_PROGRAM]: 'Token-2022',
  [ATA_PROGRAM]: 'Associated Token Account',
  [COMPUTE_BUDGET_PROGRAM]: 'Compute Budget',
  [ADDRESS_LOOKUP_TABLE_PROGRAM]: 'Address Lookup Table',
  [MEMO_V1_PROGRAM]: 'Memo',
  [MEMO_V3_PROGRAM]: 'Memo',
  [MEMO_V4_PROGRAM]: 'Memo',
  [JUPITER_V6_PROGRAM]: 'Jupiter',
}

export function knownProgram(address: string | null | undefined): string | undefined {
  return typeof address === 'string' && Object.prototype.hasOwnProperty.call(KNOWN_PROGRAMS, address) ? KNOWN_PROGRAMS[address] : undefined
}

export function isTokenProgram(address: string): boolean {
  return address === TOKEN_PROGRAM || address === TOKEN_2022_PROGRAM
}
