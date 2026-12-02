import { withTimeout } from './time'

export const HANDLE_URL = 'https://agentid.prd.space.id/v1/addresses/'
const HANDLE_TIMEOUT_MS = 2_500
/** Fields that only ever hold an Agent ID name, so the suffix may be left off. */
const HANDLE_FIELDS = ['handle', 'agentHandle', 'agent_handle']
/** Fields that may hold a display name. Only a value that ends in .ai counts. */
const NAME_FIELDS = ['name', 'domain', 'primaryName', 'primary_name', 'agentId', 'agent_id', 'fullName', 'full_name']
const WRAPPERS = ['data', 'result', 'agent', 'address', 'agents', 'items']

/** Best effort. Any failure, odd body, or timeout is null. No key is sent. */
export async function resolveHandle(address: string, parent: AbortSignal): Promise<string | null> {
  try {
    return await withTimeout(async (signal) => {
      const response = await fetch(HANDLE_URL + address, { headers: { accept: 'application/json' }, signal })
      if (!response.ok) return null
      return handleFrom(await response.json())
    }, HANDLE_TIMEOUT_MS, 'handle', parent)
  } catch {
    return null
  }
}

/** The response is third-party text. Only a plain .ai label is taken from it. */
export function handleFrom(body: unknown, depth = 0): string | null {
  if (!body || typeof body !== 'object' || depth > 3) return null
  if (Array.isArray(body)) return body.length > 0 ? handleFrom(body[0], depth + 1) : null
  const record = body as Record<string, unknown>
  for (const key of HANDLE_FIELDS) {
    const handle = label(record[key], true)
    if (handle) return handle
  }
  for (const key of NAME_FIELDS) {
    const handle = label(record[key], false)
    if (handle) return handle
  }
  for (const key of WRAPPERS) {
    const handle = handleFrom(record[key], depth + 1)
    if (handle) return handle
  }
  return null
}

function label(value: unknown, bare: boolean): string | null {
  if (typeof value !== 'string') return null
  const match = /^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.ai)?$/.exec(value.trim().toLowerCase())
  if (!match?.[1] || (!match[2] && !bare) || /^0x[0-9a-f]{40}$/.test(match[1])) return null
  return `${match[1]}.ai`
}
