import { base58Decode, base58Encode, readU32, readU64 } from './bytes'
import { isTokenProgram, knownProgram, STAKE_PROGRAM, SYSTEM_PROGRAM, UPGRADEABLE_LOADER, VOTE_PROGRAM } from './programs'
import type { CompiledInstruction } from './tx'

/**
 * One instruction, top level or inner (CPI), in a form the analysis can read whichever way the RPC sent it:
 * jsonParsed (`parsed`), partially decoded (accounts as addresses, base58 data) or compiled (indexes).
 */
export interface Ix {
  programId: string
  accounts: string[]
  data: Uint8Array | null
  parsed: { type: string; info: Record<string, unknown> } | null
  inner: boolean
  /** Position of the top-level instruction this one is, or runs under. */
  at: number
}

export type AuthorityKind = 'mint' | 'freeze' | 'accountOwner' | 'closeAccount' | 'permanentDelegate' | 'other'

export type Op =
  | { kind: 'approve'; source: string; delegate: string; authority: string; amount: bigint; mint: string | null; cosigners?: string[] }
  | { kind: 'setAuthority'; target: string; authority: string; authorityKind: AuthorityKind; newAuthority: string | null; cosigners?: string[] }
  | { kind: 'closeAccount'; account: string; destination: string; authority: string; cosigners?: string[] }
  /** `base` is set when the source is an address derived from it (TransferWithSeed): that key signs for it. */
  | { kind: 'sysTransfer'; source: string; destination: string; lamports: bigint; base?: string }
  | { kind: 'assign'; account: string; owner: string }
  /** A new account, funded by `source` and owned by program `owner`. */
  | { kind: 'create'; source: string; account: string; owner: string; lamports: bigint }
  /** A new account is set up, and these keys control it from then on. */
  | { kind: 'init'; account: string; authorities: string[]; nonce?: true }
  /** The authority over a stake, vote, nonce or program account changes. Null means nobody holds it any more. */
  | { kind: 'handover'; what: ControlledKind; target: string; authority: string; newAuthority: string | null }
  /** Lamports leave a stake, vote, nonce or program account. `lamports` is null when the instruction empties it. */
  | { kind: 'withdraw'; what: ControlledKind; account: string; destination: string; authority: string; lamports: bigint | null }

export type ControlledKind = 'stake' | 'vote' | 'nonce' | 'program'

/** Top-level instructions with their accounts resolved. An index that cannot be resolved drops the instruction. */
export function topLevel(instructions: CompiledInstruction[], accounts: (string | undefined)[]): Ix[] {
  const out: Ix[] = []
  for (const [at, instruction] of instructions.entries()) {
    const programId = accounts[instruction.programIdIndex]
    const resolved = instruction.accountIndexes.map((index) => accounts[index])
    if (programId === undefined || resolved.some((key) => key === undefined)) continue
    out.push({ programId, accounts: resolved as string[], data: instruction.data, parsed: null, inner: false, at })
  }
  return out
}

/** Inner instructions in any of the three encodings the node may use. Unreadable entries are skipped and reported. */
export function innerInstructions(groups: unknown, accounts: (string | undefined)[], onUnreadable: () => void = () => {}): Ix[] {
  if (!Array.isArray(groups)) return []
  const out: Ix[] = []
  for (const group of groups) {
    const list = (group as { instructions?: unknown })?.instructions
    const at = (group as { index?: unknown })?.index
    if (!Array.isArray(list) || typeof at !== 'number') onUnreadable()
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const ix = normalizeInner(raw, accounts, typeof at === 'number' ? at : -1)
      if (ix) out.push(ix)
      else onUnreadable()
    }
  }
  return out
}

function normalizeInner(raw: unknown, accounts: (string | undefined)[], at: number): Ix | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const parsed = item.parsed as { type?: unknown; info?: unknown } | undefined
  if (typeof item.programId === 'string' && parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
    const info = parsed.info && typeof parsed.info === 'object' ? (parsed.info as Record<string, unknown>) : {}
    return { programId: item.programId, accounts: [], data: null, parsed: { type: parsed.type, info }, inner: true, at }
  }
  const data = typeof item.data === 'string' ? base58Decode(item.data) ?? (item.data === '' ? new Uint8Array() : null) : null
  if (!data || !Array.isArray(item.accounts)) return null
  if (typeof item.programId === 'string' && item.accounts.every((key) => typeof key === 'string')) {
    return { programId: item.programId, accounts: item.accounts as string[], data, parsed: null, inner: true, at }
  }
  if (typeof item.programIdIndex === 'number' && item.accounts.every((index) => typeof index === 'number')) {
    const programId = accounts[item.programIdIndex]
    const resolved = (item.accounts as number[]).map((index) => accounts[index])
    if (programId === undefined || resolved.some((key) => key === undefined)) return null
    return { programId, accounts: resolved as string[], data, parsed: null, inner: true, at }
  }
  return null
}

const AUTHORITY_BY_INDEX: AuthorityKind[] = ['mint', 'freeze', 'accountOwner', 'closeAccount']
/** Token-2022 AuthorityType, https://github.com/solana-program/token-2022/blob/main/interface/src/instruction.rs (8 = PermanentDelegate). */
function authorityFromIndex(index: number): AuthorityKind {
  if (index === 8) return 'permanentDelegate'
  return AUTHORITY_BY_INDEX[index] ?? 'other'
}

/** jsonParsed names from the RPC's spl-token parser. */
function authorityFromName(name: unknown): AuthorityKind {
  switch (name) {
    case 'mintTokens': return 'mint'
    case 'freezeAccount': return 'freeze'
    case 'accountOwner': return 'accountOwner'
    case 'closeAccount': return 'closeAccount'
    case 'permanentDelegate': return 'permanentDelegate'
    default: return 'other'
  }
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function amountOf(value: unknown): bigint | null {
  if (typeof value === 'string' && /^\d+$/.test(value)) return BigInt(value)
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return BigInt(value)
  return null
}

/** The effect Custos cares about, or null for any other instruction. */
export function decodeIx(ix: Ix): Op | null {
  if (isTokenProgram(ix.programId)) return ix.parsed ? tokenParsed(ix.parsed.type, ix.parsed.info) : tokenRaw(ix)
  if (ix.programId === SYSTEM_PROGRAM) return ix.parsed ? systemParsed(ix.parsed.type, ix.parsed.info) : systemRaw(ix)
  if (ix.programId === STAKE_PROGRAM) return ix.parsed ? controlParsed('stake', ix.parsed.type, ix.parsed.info) : stakeRaw(ix)
  if (ix.programId === VOTE_PROGRAM) return ix.parsed ? controlParsed('vote', ix.parsed.type, ix.parsed.info) : voteRaw(ix)
  if (ix.programId === UPGRADEABLE_LOADER) return ix.parsed ? controlParsed('program', ix.parsed.type, ix.parsed.info) : loaderRaw(ix)
  return null
}

const range = (from: number, to: number): number[] => Array.from({ length: to - from + 1 }, (_, i) => from + i)

/**
 * Instructions with no `Op` that still need no warning: they cannot hand anything over, or what they do shows in the
 * balances. Everything else that uses the signer's key and is not decoded is reported. Tags as in the raw decoders.
 */
const HARMLESS: Record<string, { tags: Set<number>; names: Set<string> }> = {
  // Transfer, Revoke, Burn, TransferChecked, BurnChecked, SyncNative, GetAccountDataSize, InitializeImmutableOwner,
  // the two UI amount helpers. Token-2022 adds Reallocate and CreateNativeMint.
  token: {
    tags: new Set([3, 5, 8, 12, 15, 17, 21, 22, 23, 24, 29, 31]),
    names: new Set(['transfer', 'transferChecked', 'transferCheckedWithFee', 'revoke', 'burn', 'burnChecked', 'syncNative', 'getAccountDataSize', 'initializeImmutableOwner', 'amountToUiAmount', 'uiAmountToAmount', 'reallocate', 'createNativeMint']),
  },
  // AdvanceNonceAccount (reported by nonce.ts), Allocate, AllocateWithSeed, UpgradeNonceAccount.
  system: {
    tags: new Set([4, 8, 9, 12]),
    names: new Set(['advanceNonce', 'allocate', 'allocateWithSeed', 'upgradeNonce']),
  },
  // DelegateStake, Split, Deactivate, Merge, GetMinimumDelegation, DeactivateDelinquent, Redelegate, MoveStake,
  // MoveLamports. The stake keeps its authorities in all of them.
  stake: {
    tags: new Set([2, 3, 5, 7, ...range(13, 17)]),
    names: new Set(['delegate', 'split', 'deactivate', 'merge', 'getMinimumDelegation', 'deactivateDelinquent', 'redelegate', 'moveStake', 'moveLamports']),
  },
  // Write.
  loader: { tags: new Set([1]), names: new Set(['write']) },
}

/** Programs Custos reads instruction by instruction, also when another program calls them. */
export function isDecodedProgram(programId: string): boolean {
  return isTokenProgram(programId) || [SYSTEM_PROGRAM, STAKE_PROGRAM, VOTE_PROGRAM, UPGRADEABLE_LOADER].includes(programId)
}

/** The signer's key is among the accounts of this instruction, so the program it calls may use its signature. */
export function usesKey(ix: Ix, key: string): boolean {
  if (ix.accounts.includes(key)) return true
  return ix.parsed !== null && Object.values(ix.parsed.info).some((value) => value === key || (Array.isArray(value) && value.includes(key)))
}

/** True for a program or an instruction Custos has no reading of. Only call it when decodeIx returned null. */
export function isUndecoded(ix: Ix): boolean {
  const family = isTokenProgram(ix.programId) ? 'token'
    : ix.programId === SYSTEM_PROGRAM ? 'system'
      : ix.programId === STAKE_PROGRAM ? 'stake'
        : ix.programId === UPGRADEABLE_LOADER ? 'loader'
          : null
  const harmless = family === null ? undefined : HARMLESS[family]
  if (!harmless) return knownProgram(ix.programId) === undefined
  if (ix.parsed) return !harmless.names.has(ix.parsed.type)
  if (!ix.data) return true
  if (family !== 'token') {
    const tag = readU32(ix.data, 0)
    return tag === null || !harmless.tags.has(tag)
  }
  const tag = ix.data[0]
  // Token-2022 TransferFeeExtension: only TransferCheckedWithFee (1) is a plain transfer.
  if (tag === 26 && ix.data[1] === 1) return false
  return tag === undefined || !harmless.tags.has(tag)
}

/** A token instruction that takes tokens out of its first account: Transfer, Burn, and their checked and fee versions. */
export function isPlainTokenOut(ix: Ix): boolean {
  const tag = ix.data?.[0]
  if (!isTokenProgram(ix.programId) || tag === undefined) return false
  return [3, 8, 12, 15].includes(tag) || (tag === 26 && ix.data?.[1] === 1)
}

/** Tokens that move (or are minted or burned) in one token instruction. A side that does not exist is null. */
export interface TokenFlow {
  from: string | null
  to: string | null
  mint: string | null
  amount: bigint
}

/** Transfer, MintTo and Burn with their checked and fee versions, however the RPC sent them. Null for anything else. */
export function tokenFlow(ix: Ix): TokenFlow | null {
  if (!isTokenProgram(ix.programId)) return null
  if (ix.parsed) {
    const { type, info } = ix.parsed
    const amount = amountOf(info.amount) ?? amountOf((info.tokenAmount as { amount?: unknown } | undefined)?.amount)
    if (amount === null) return null
    const mint = text(info.mint)
    if (type === 'transfer' || type === 'transferChecked' || type === 'transferCheckedWithFee') {
      const from = text(info.source)
      const to = text(info.destination)
      return from && to ? { from, to, mint, amount } : null
    }
    if (type === 'mintTo' || type === 'mintToChecked') return { from: null, to: text(info.account), mint, amount }
    if (type === 'burn' || type === 'burnChecked') return { from: text(info.account), to: null, mint, amount }
    return null
  }
  const { data, accounts: a } = ix
  const tag = data?.[0]
  if (!data || tag === undefined) return null
  const amount = readU64(data, tag === 26 ? 2 : 1)
  if (amount === null || a.length < 3) return null
  const flow = (from: string | undefined, to: string | undefined, mint: string | undefined): TokenFlow => ({ from: from ?? null, to: to ?? null, mint: mint ?? null, amount })
  if (tag === 3) return flow(a[0], a[1], undefined)
  if (tag === 12 || (tag === 26 && data[1] === 1)) return flow(a[0], a[2], a[1])
  if (tag === 7 || tag === 14) return flow(undefined, a[1], a[0])
  if (tag === 8 || tag === 15) return flow(a[0], undefined, a[1])
  return null
}

function tokenParsed(type: string, info: Record<string, unknown>): Op | null {
  const authority = text(info.owner) ?? text(info.multisigOwner) ?? text(info.authority) ?? text(info.multisigAuthority) ?? ''
  const cosigners = Array.isArray(info.signers) ? info.signers.filter((key): key is string => typeof key === 'string') : []
  if (type === 'approve' || type === 'approveChecked') {
    const source = text(info.source)
    const delegate = text(info.delegate)
    const tokenAmount = info.tokenAmount as { amount?: unknown } | undefined
    const amount = amountOf(type === 'approve' ? info.amount : tokenAmount?.amount)
    if (!source || !delegate || amount === null) return null
    return { kind: 'approve', source, delegate, authority, amount, mint: text(info.mint), cosigners }
  }
  if (type === 'setAuthority') {
    const target = text(info.account) ?? text(info.mint)
    if (!target) return null
    return { kind: 'setAuthority', target, authority, authorityKind: authorityFromName(info.authorityType), newAuthority: text(info.newAuthority), cosigners }
  }
  if (type === 'closeAccount') {
    const account = text(info.account)
    const destination = text(info.destination)
    if (!account || !destination) return null
    return { kind: 'closeAccount', account, destination, authority, cosigners }
  }
  if (/^initializeAccount[23]?$/.test(type)) return init(text(info.account), [text(info.owner)])
  if (/^initializeMint2?$/.test(type)) return init(text(info.mint), [text(info.mintAuthority)])
  if (type === 'initializeMintCloseAuthority') return init(text(info.mint), [text(info.newAuthority)])
  if (/^initializeMultisig2?$/.test(type)) return init(text(info.multisig), cosigners)
  return null
}

/** Null when the account or every authority is missing: a shape that is not known is not a reading. */
function init(account: string | null | undefined, authorities: (string | null | undefined)[]): Op | null {
  const named = authorities.filter((key): key is string => typeof key === 'string')
  return account && named.length > 0 ? { kind: 'init', account, authorities: named } : null
}

const nonceInit = (account: string | null | undefined, authority: string | null): Op | null =>
  account && authority ? { kind: 'init', account, authorities: [authority], nonce: true } : null

const keyAt = (data: Uint8Array, at: number): string | null => (data.length >= at + 32 ? base58Of(data.subarray(at, at + 32)) : null)

function tokenRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data || data.length === 0) return null
  const tag = data[0]
  if (tag === 4 && a.length >= 3) {
    const amount = readU64(data, 1)
    if (amount === null) return null
    return { kind: 'approve', source: a[0] as string, delegate: a[1] as string, authority: a[2] as string, amount, mint: null, cosigners: a.slice(3) }
  }
  if (tag === 13 && a.length >= 4) {
    const amount = readU64(data, 1)
    if (amount === null) return null
    return { kind: 'approve', source: a[0] as string, delegate: a[2] as string, authority: a[3] as string, amount, mint: a[1] as string, cosigners: a.slice(4) }
  }
  if (tag === 6 && a.length >= 2 && data.length >= 3) {
    const present = data[2]
    let newAuthority: string | null = null
    if (present === 1) {
      if (data.length < 35) return null
      newAuthority = base58Of(data.subarray(3, 35))
    } else if (present !== 0) {
      return null
    }
    return { kind: 'setAuthority', target: a[0] as string, authority: a[1] as string, authorityKind: authorityFromIndex(data[1] as number), newAuthority, cosigners: a.slice(2) }
  }
  if (tag === 9 && a.length >= 3) return { kind: 'closeAccount', account: a[0] as string, destination: a[1] as string, authority: a[2] as string, cosigners: a.slice(3) }
  // InitializeAccount: [account, mint, owner, rent]. InitializeAccount2 and 3 have the owner in the data.
  if (tag === 1) return init(a[0], [a[2]])
  if (tag === 16 || tag === 18) return init(a[0], [keyAt(data, 1)])
  // InitializeMint and InitializeMint2: decimals (u8) | mint authority (32) | freeze authority (option).
  if (tag === 0 || tag === 20) return init(a[0], [keyAt(data, 2)])
  // InitializeMultisig: [multisig, rent, signers...]. InitializeMultisig2: [multisig, signers...].
  if (tag === 2 || tag === 19) return init(a[0], a.slice(tag === 2 ? 2 : 1))
  // Token-2022 InitializeMintCloseAuthority: close authority (option). Closing a mint takes its SOL.
  if (tag === 25 && data[1] === 1) return init(a[0], [keyAt(data, 2)])
  return null
}

function systemParsed(type: string, info: Record<string, unknown>): Op | null {
  if (type === 'transfer' || type === 'transferWithSeed') {
    const source = text(info.source)
    const destination = text(info.destination)
    const lamports = amountOf(info.lamports)
    if (!source || !destination || lamports === null) return null
    const base = text(info.sourceBase)
    return { kind: 'sysTransfer', source, destination, lamports, ...(base ? { base } : {}) }
  }
  if (type === 'assign' || type === 'assignWithSeed') {
    const account = text(info.account)
    const owner = text(info.owner)
    return account && owner ? { kind: 'assign', account, owner } : null
  }
  if (type === 'createAccount' || type === 'createAccountWithSeed') {
    const source = text(info.source)
    const account = text(info.newAccount)
    const owner = text(info.owner)
    return source && account && owner ? { kind: 'create', source, account, owner, lamports: amountOf(info.lamports) ?? 0n } : null
  }
  if (type === 'initializeNonce') return nonceInit(text(info.nonceAccount), text(info.nonceAuthority))
  if (type === 'authorizeNonce') {
    const target = text(info.nonceAccount)
    const newAuthority = text(info.newAuthorized)
    return target && newAuthority ? { kind: 'handover', what: 'nonce', target, authority: text(info.nonceAuthority) ?? '', newAuthority } : null
  }
  if (type === 'withdrawFromNonce') {
    const account = text(info.nonceAccount)
    const destination = text(info.destination)
    return account && destination ? { kind: 'withdraw', what: 'nonce', account, destination, authority: text(info.nonceAuthority) ?? '', lamports: amountOf(info.lamports) } : null
  }
  return null
}

/** Stake, vote and upgradeable-loader instructions as the RPC's jsonParsed parsers name them. */
function controlParsed(what: ControlledKind, type: string, info: Record<string, unknown>): Op | null {
  const target = text(info.stakeAccount) ?? text(info.voteAccount) ?? text(info.account)
  if (!target) return null
  if (type === 'initialize' || type === 'initializeChecked' || type === 'initializeBuffer') {
    const authorized = (info.authorized ?? {}) as Record<string, unknown>
    const lockup = (info.lockup ?? {}) as Record<string, unknown>
    return init(target, [
      authorized.staker ?? info.staker, authorized.withdrawer ?? info.withdrawer, lockup.custodian,
      info.authorizedVoter, info.authorizedWithdrawer, info.authority,
    ].map(text))
  }
  if (/^(?:authorize|authorizeChecked|authorizeWithSeed|authorizeCheckedWithSeed|setAuthority|setAuthorityChecked)$/.test(type)) {
    const newAuthority = text(info.newAuthority) ?? text(info.newAuthorized)
    // Only the loader can leave an account with no authority. Elsewhere a missing one is a shape we do not know.
    if (newAuthority === null && what !== 'program') return null
    return { kind: 'handover', what, target, authority: text(info.authority) ?? text(info.authorityBase) ?? text(info.authorityBaseKey) ?? '', newAuthority }
  }
  if (type === 'withdraw' || type === 'close') {
    const destination = text(info.destination) ?? text(info.recipient)
    if (!destination) return null
    return { kind: 'withdraw', what, account: target, destination, authority: text(info.withdrawAuthority) ?? text(info.authority) ?? '', lamports: amountOf(info.lamports) }
  }
  return null
}

/** Stake instruction tags (u32 LE): https://github.com/solana-program/stake/blob/main/interface/src/instruction.rs */
function stakeRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data) return null
  const tag = readU32(data, 0)
  const handover = (authorityAt: number, newAuthority: string | undefined): Op | null =>
    newAuthority === undefined ? null : { kind: 'handover', what: 'stake', target: a[0] as string, authority: a[authorityAt] as string, newAuthority }
  // Initialize: [stake, rent], staker (32) | withdrawer (32) | lockup time (i64) | lockup epoch (u64) | custodian (32).
  if (tag === 0) return init(a[0], [keyAt(data, 4), keyAt(data, 36), keyAt(data, 84)])
  // InitializeChecked: [stake, rent, staker, withdrawer].
  if (tag === 9) return init(a[0], [a[2], a[3]])
  // Authorize: [stake, clock, authority], new key in the data.
  if (tag === 1 && a.length >= 3 && data.length >= 36) return handover(2, base58Of(data.subarray(4, 36)))
  // AuthorizeWithSeed: [stake, authority base, ...], new key in the data.
  if (tag === 8 && a.length >= 2 && data.length >= 36) return handover(1, base58Of(data.subarray(4, 36)))
  // AuthorizeChecked: [stake, clock, authority, new authority]. AuthorizeCheckedWithSeed: [stake, base, clock, new authority].
  if (tag === 10 && a.length >= 4) return handover(2, a[3])
  if (tag === 11 && a.length >= 4) return handover(1, a[3])
  // Withdraw: [stake, recipient, clock, stake history, withdraw authority].
  if (tag === 4 && a.length >= 5) {
    return { kind: 'withdraw', what: 'stake', account: a[0] as string, destination: a[1] as string, authority: a[4] as string, lamports: readU64(data, 4) }
  }
  return null
}

/** Vote instruction tags (u32 LE): https://github.com/anza-xyz/solana-sdk/blob/master/vote-interface/src/instruction.rs */
function voteRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data) return null
  const tag = readU32(data, 0)
  // InitializeAccount: [vote, rent, clock, node], node (32) | authorized voter (32) | authorized withdrawer (32) | commission.
  if (tag === 0) return init(a[0], [keyAt(data, 36), keyAt(data, 68)])
  // Authorize: [vote, clock, authority]. AuthorizeChecked: [vote, clock, authority, new authority].
  if (tag === 1 && a.length >= 3 && data.length >= 36) {
    return { kind: 'handover', what: 'vote', target: a[0] as string, authority: a[2] as string, newAuthority: base58Of(data.subarray(4, 36)) }
  }
  if (tag === 7 && a.length >= 4) return { kind: 'handover', what: 'vote', target: a[0] as string, authority: a[2] as string, newAuthority: a[3] as string }
  // Withdraw: [vote, recipient, withdraw authority].
  if (tag === 3 && a.length >= 3) {
    return { kind: 'withdraw', what: 'vote', account: a[0] as string, destination: a[1] as string, authority: a[2] as string, lamports: readU64(data, 4) }
  }
  return null
}

/** Upgradeable loader tags (u32 LE): https://github.com/anza-xyz/solana-sdk/blob/master/loader-v3-interface/src/instruction.rs */
function loaderRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data) return null
  const tag = readU32(data, 0)
  // InitializeBuffer: [buffer, authority].
  if (tag === 0) return init(a[0], [a[1]])
  // SetAuthority and SetAuthorityChecked: [buffer or program data, authority, new authority]. Without a new one the program is frozen.
  if ((tag === 4 && a.length >= 2) || (tag === 7 && a.length >= 3)) {
    return { kind: 'handover', what: 'program', target: a[0] as string, authority: a[1] as string, newAuthority: a[2] ?? null }
  }
  // Close: [account, recipient, authority]. It empties the account.
  if (tag === 5 && a.length >= 3) {
    return { kind: 'withdraw', what: 'program', account: a[0] as string, destination: a[1] as string, authority: a[2] as string, lamports: null }
  }
  return null
}

/** System instruction tags (u32 LE): https://github.com/anza-xyz/solana-sdk/blob/master/system-interface/src/instruction.rs */
function systemRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data) return null
  const tag = readU32(data, 0)
  if (tag === 2 && a.length >= 2) {
    const lamports = readU64(data, 4)
    return lamports === null ? null : { kind: 'sysTransfer', source: a[0] as string, destination: a[1] as string, lamports }
  }
  if (tag === 11 && a.length >= 3) {
    const lamports = readU64(data, 4)
    return lamports === null ? null : { kind: 'sysTransfer', source: a[0] as string, destination: a[2] as string, lamports, base: a[1] as string }
  }
  // CreateAccount: [funder, new account], lamports (u64) | space (u64) | owner (32).
  // CreateAccountWithSeed puts base (32) | seed length (u64) | seed before the lamports.
  if ((tag === 0 || tag === 3) && a.length >= 2) {
    const seedLength = tag === 0 ? 0n : readU64(data, 36)
    if (seedLength === null || seedLength > 32n) return null
    const lamportsAt = tag === 0 ? 4 : 44 + Number(seedLength)
    const ownerAt = lamportsAt + 16
    const lamports = readU64(data, lamportsAt)
    if (lamports === null || data.length < ownerAt + 32) return null
    return { kind: 'create', source: a[0] as string, account: a[1] as string, owner: base58Of(data.subarray(ownerAt, ownerAt + 32)), lamports }
  }
  // InitializeNonceAccount: [nonce, recent blockhashes, rent], authority in the data.
  if (tag === 6) return nonceInit(a[0], keyAt(data, 4))
  // WithdrawNonceAccount: [nonce, recipient, recent blockhashes, rent, authority].
  if (tag === 5 && a.length >= 5) {
    return { kind: 'withdraw', what: 'nonce', account: a[0] as string, destination: a[1] as string, authority: a[4] as string, lamports: readU64(data, 4) }
  }
  // AuthorizeNonceAccount: [nonce, authority], new key in the data.
  if (tag === 7 && a.length >= 2 && data.length >= 36) {
    return { kind: 'handover', what: 'nonce', target: a[0] as string, authority: a[1] as string, newAuthority: base58Of(data.subarray(4, 36)) }
  }
  if (tag === 1 && a.length >= 1 && data.length >= 36) return { kind: 'assign', account: a[0] as string, owner: base58Of(data.subarray(4, 36)) }
  if (tag === 10 && a.length >= 1 && data.length >= 44) {
    // base (32) | seed length (u64) | seed | owner (32)
    const seedLength = readU64(data, 36)
    if (seedLength === null || seedLength > 32n) return null
    const ownerAt = 44 + Number(seedLength)
    if (data.length < ownerAt + 32) return null
    return { kind: 'assign', account: a[0] as string, owner: base58Of(data.subarray(ownerAt, ownerAt + 32)) }
  }
  return null
}

const base58Of = (bytes: Uint8Array): string => base58Encode(bytes)
