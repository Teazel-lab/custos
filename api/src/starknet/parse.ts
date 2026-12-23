import { HttpError } from '../http'
import { feltHex, parseFelt, selectorFromName } from './felt'

/** The `chain` value that selects a Starknet mainnet check. EVM checks keep their numeric `chainId`. */
export const STARKNET = 'starknet'
export const MAX_CALLS = 20
export const MAX_CALLDATA_PER_CALL = 256
export const MAX_CALLDATA_TOTAL = 1_024

export interface StarknetCall {
  /** 0x + 64 lowercase hex. */
  to: string
  /** 0x + 64 lowercase hex. */
  selector: string
  /** The entrypoint name when it was sent or is one Custos knows, else null. */
  entrypoint: string | null
  /** Every felt as 0x + 64 lowercase hex. */
  calldata: string[]
}

export interface StarknetTx {
  chain: typeof STARKNET
  /** The account contract that would send the invoke. 0x + 64 lowercase hex. */
  account: string
  calls: StarknetCall[]
}

const TOP_FIELDS = new Set(['chain', 'account', 'calls'])
const CALL_FIELDS = new Set(['contract_address', 'contractAddress', 'to', 'entrypoint', 'entry_point', 'entryPoint', 'selector', 'calldata'])
const ENTRYPOINT = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/

/**
 * Entrypoints Custos decodes, plus the account-control ones it flags. A call sent with only a selector gets its
 * name back from this table, so the rules see it either way.
 */
export const KNOWN_ENTRYPOINTS = [
  'approve', 'increaseAllowance', 'increase_allowance', 'transfer', 'transferFrom', 'transfer_from', 'upgrade',
  'change_owner', 'set_public_key', 'setPublicKey', 'change_signer', 'change_guardian', 'change_guardian_backup',
  'add_owners', 'remove_owners', 'add_signers', 'remove_signers', 'replace_signer', 'set_threshold',
  'change_owners', 'change_guardians', 'set_approval_for_all', 'setApprovalForAll', 'escape_owner', 'escape_guardian', 'trigger_escape_owner', 'trigger_escape_guardian', 'escape_signer', 'trigger_escape_signer',
] as const

const BY_SELECTOR: ReadonlyMap<string, string> = new Map(KNOWN_ENTRYPOINTS.map((name) => [selectorFromName(name), name]))

/** The known entrypoint name for a selector, or null. */
export function entrypointOf(selector: string): string | null {
  return BY_SELECTOR.get(selector) ?? null
}

/** The 400 for a body that names Starknet but does not use the Starknet shape. */
export const STARKNET_SHAPE =
  'A Starknet check takes { "chain": "starknet", "account": "0x...", "calls": [{ "contract_address": "0x...", "entrypoint": "approve", "calldata": ["0x..."] }] } and no chainId.'

const isStarknet = (value: unknown): boolean => typeof value === 'string' && value.toLowerCase() === STARKNET

/**
 * True when the body asks for a Starknet check: `chain` is Starknet, or there is no `chain` and `chainId` is.
 * Route it before the Solana test, which claims every body with a `chain`. parseStarknetTx rejects a wrong shape.
 */
export function isStarknetBody(body: unknown): boolean {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false
  const { chain, chainId } = body as Record<string, unknown>
  return isStarknet(chain) || (chain === undefined && isStarknet(chainId))
}

/**
 * Validates a Starknet check body: { chain: "starknet", account, calls: [{ contract_address, entrypoint, calldata }] }.
 * `entry_point` and `selector` are accepted in place of `entrypoint`. Every felt is normalised to 0x + 64 hex.
 */
export function parseStarknetTx(body: unknown): StarknetTx {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Body must be a JSON object.')
  const record = body as Record<string, unknown>
  if (record.chain !== STARKNET || record.chainId !== undefined) throw new HttpError(400, STARKNET_SHAPE)
  for (const key of Object.keys(record)) {
    if (!TOP_FIELDS.has(key)) throw new HttpError(400, `Unknown field ${key}. A Starknet check takes chain, account and calls.`)
  }
  const account = addressFelt(record.account, 'account')
  if (!Array.isArray(record.calls) || record.calls.length === 0) {
    throw new HttpError(400, `calls must be a non-empty array of at most ${MAX_CALLS} calls.`)
  }
  if (record.calls.length > MAX_CALLS) throw new HttpError(400, `calls has more than ${MAX_CALLS} calls.`)
  let total = 0
  const calls = record.calls.map((raw, index) => {
    const call = parseCall(raw, index)
    total += call.calldata.length
    if (total > MAX_CALLDATA_TOTAL) throw new HttpError(400, `calls carry more than ${MAX_CALLDATA_TOTAL} calldata felts in total.`)
    return call
  })
  return { chain: STARKNET, account, calls }
}

function parseCall(raw: unknown, index: number): StarknetCall {
  const where = `calls[${index}]`
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new HttpError(400, `${where} must be an object.`)
  const call = raw as Record<string, unknown>
  for (const key of Object.keys(call)) {
    if (!CALL_FIELDS.has(key)) throw new HttpError(400, `Unknown field ${where}.${key}.`)
  }
  const target = one(call, ['contract_address', 'contractAddress', 'to'], `${where}.contract_address`)
  const to = addressFelt(target, `${where}.contract_address`)
  const name = one(call, ['entrypoint', 'entry_point', 'entryPoint'], `${where}.entrypoint`)
  let entrypoint: string | null = null
  let selector: string | null = null
  if (name !== undefined) {
    if (typeof name !== 'string' || !ENTRYPOINT.test(name)) throw new HttpError(400, `${where}.entrypoint must be a Cairo function name.`)
    entrypoint = name
    selector = selectorFromName(name)
  }
  if (call.selector !== undefined) {
    const parsed = parseFelt(call.selector)
    if (parsed === null) throw new HttpError(400, `${where}.selector must be a 0x hex felt.`)
    const given = feltHex(parsed)
    if (selector !== null && selector !== given) throw new HttpError(400, `${where}.selector does not match its entrypoint.`)
    selector = given
  }
  if (selector === null) throw new HttpError(400, `${where} needs an entrypoint (or a selector).`)
  const data = call.calldata === undefined ? [] : call.calldata
  if (!Array.isArray(data)) throw new HttpError(400, `${where}.calldata must be an array of felts.`)
  if (data.length > MAX_CALLDATA_PER_CALL) throw new HttpError(400, `${where}.calldata has more than ${MAX_CALLDATA_PER_CALL} felts.`)
  const calldata = data.map((item, i) => {
    const felt = parseFelt(typeof item === 'number' && Number.isSafeInteger(item) && item >= 0 ? String(item) : item, true)
    if (felt === null) throw new HttpError(400, `${where}.calldata[${i}] must be a felt (0x hex or decimal, below the Stark prime).`)
    return feltHex(felt)
  })
  return { to, selector, entrypoint: entrypoint ?? entrypointOf(selector), calldata }
}

/** The one alias that is present. Two aliases for one field are refused, so nothing is silently dropped. */
function one(record: Record<string, unknown>, keys: string[], name: string): unknown {
  const present = keys.filter((key) => record[key] !== undefined)
  if (present.length > 1) throw new HttpError(400, `${name} is given twice (${present.join(', ')}).`)
  return present.length === 1 ? record[present[0]!] : undefined
}

function addressFelt(value: unknown, name: string): string {
  const felt = parseFelt(value)
  if (felt === null) throw new HttpError(400, `${name} must be a Starknet address: 0x hex, at most 64 digits, below the Stark prime.`)
  if (felt === 0n) throw new HttpError(400, `${name} is the zero address.`)
  return feltHex(felt)
}
