import { base58Decode, base58Encode, readU32, readU64 } from './bytes'
import { isTokenProgram, SYSTEM_PROGRAM } from './programs'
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
}

export type AuthorityKind = 'mint' | 'freeze' | 'accountOwner' | 'closeAccount' | 'permanentDelegate' | 'other'

export type Op =
  | { kind: 'approve'; source: string; delegate: string; authority: string; amount: bigint; mint: string | null }
  | { kind: 'setAuthority'; target: string; authority: string; authorityKind: AuthorityKind; newAuthority: string | null }
  | { kind: 'closeAccount'; account: string; destination: string; authority: string }
  | { kind: 'sysTransfer'; source: string; destination: string; lamports: bigint }
  | { kind: 'assign'; account: string; owner: string }

/** Top-level instructions with their accounts resolved. An index that cannot be resolved drops the instruction. */
export function topLevel(instructions: CompiledInstruction[], accounts: (string | undefined)[]): Ix[] {
  const out: Ix[] = []
  for (const instruction of instructions) {
    const programId = accounts[instruction.programIdIndex]
    const resolved = instruction.accountIndexes.map((index) => accounts[index])
    if (programId === undefined || resolved.some((key) => key === undefined)) continue
    out.push({ programId, accounts: resolved as string[], data: instruction.data, parsed: null, inner: false })
  }
  return out
}

/** Inner instructions in any of the three encodings the node may use. Unreadable entries are skipped. */
export function innerInstructions(groups: unknown, accounts: (string | undefined)[]): Ix[] {
  if (!Array.isArray(groups)) return []
  const out: Ix[] = []
  for (const group of groups) {
    const list = (group as { instructions?: unknown })?.instructions
    if (!Array.isArray(list)) continue
    for (const raw of list) {
      const ix = normalizeInner(raw, accounts)
      if (ix) out.push(ix)
    }
  }
  return out
}

function normalizeInner(raw: unknown, accounts: (string | undefined)[]): Ix | null {
  if (!raw || typeof raw !== 'object') return null
  const item = raw as Record<string, unknown>
  const parsed = item.parsed as { type?: unknown; info?: unknown } | undefined
  if (typeof item.programId === 'string' && parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
    const info = parsed.info && typeof parsed.info === 'object' ? (parsed.info as Record<string, unknown>) : {}
    return { programId: item.programId, accounts: [], data: null, parsed: { type: parsed.type, info }, inner: true }
  }
  const data = typeof item.data === 'string' ? base58Decode(item.data) ?? (item.data === '' ? new Uint8Array() : null) : null
  if (!data || !Array.isArray(item.accounts)) return null
  if (typeof item.programId === 'string' && item.accounts.every((key) => typeof key === 'string')) {
    return { programId: item.programId, accounts: item.accounts as string[], data, parsed: null, inner: true }
  }
  if (typeof item.programIdIndex === 'number' && item.accounts.every((index) => typeof index === 'number')) {
    const programId = accounts[item.programIdIndex]
    const resolved = (item.accounts as number[]).map((index) => accounts[index])
    if (programId === undefined || resolved.some((key) => key === undefined)) return null
    return { programId, accounts: resolved as string[], data, parsed: null, inner: true }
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
  return null
}

function tokenParsed(type: string, info: Record<string, unknown>): Op | null {
  const authority = text(info.owner) ?? text(info.multisigOwner) ?? text(info.authority) ?? text(info.multisigAuthority) ?? ''
  if (type === 'approve' || type === 'approveChecked') {
    const source = text(info.source)
    const delegate = text(info.delegate)
    const tokenAmount = info.tokenAmount as { amount?: unknown } | undefined
    const amount = amountOf(type === 'approve' ? info.amount : tokenAmount?.amount)
    if (!source || !delegate || amount === null) return null
    return { kind: 'approve', source, delegate, authority, amount, mint: text(info.mint) }
  }
  if (type === 'setAuthority') {
    const target = text(info.account) ?? text(info.mint)
    if (!target) return null
    return { kind: 'setAuthority', target, authority, authorityKind: authorityFromName(info.authorityType), newAuthority: text(info.newAuthority) }
  }
  if (type === 'closeAccount') {
    const account = text(info.account)
    const destination = text(info.destination)
    if (!account || !destination) return null
    return { kind: 'closeAccount', account, destination, authority }
  }
  return null
}

function tokenRaw(ix: Ix): Op | null {
  const data = ix.data
  const a = ix.accounts
  if (!data || data.length === 0) return null
  const tag = data[0]
  if (tag === 4 && a.length >= 3) {
    const amount = readU64(data, 1)
    if (amount === null) return null
    return { kind: 'approve', source: a[0] as string, delegate: a[1] as string, authority: a[2] as string, amount, mint: null }
  }
  if (tag === 13 && a.length >= 4) {
    const amount = readU64(data, 1)
    if (amount === null) return null
    return { kind: 'approve', source: a[0] as string, delegate: a[2] as string, authority: a[3] as string, amount, mint: a[1] as string }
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
    return { kind: 'setAuthority', target: a[0] as string, authority: a[1] as string, authorityKind: authorityFromIndex(data[1] as number), newAuthority }
  }
  if (tag === 9 && a.length >= 3) return { kind: 'closeAccount', account: a[0] as string, destination: a[1] as string, authority: a[2] as string }
  return null
}

function systemParsed(type: string, info: Record<string, unknown>): Op | null {
  if (type === 'transfer' || type === 'transferWithSeed') {
    const source = text(info.source)
    const destination = text(info.destination)
    const lamports = amountOf(info.lamports)
    if (!source || !destination || lamports === null) return null
    return { kind: 'sysTransfer', source, destination, lamports }
  }
  if (type === 'assign' || type === 'assignWithSeed') {
    const account = text(info.account)
    const owner = text(info.owner)
    return account && owner ? { kind: 'assign', account, owner } : null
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
    return lamports === null ? null : { kind: 'sysTransfer', source: a[0] as string, destination: a[2] as string, lamports }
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
