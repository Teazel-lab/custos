/** When somebody can claim a balance that was put aside (CAP-23). */

export type Condition =
  | { type: 'always' }
  | { type: 'and' | 'or'; items: Condition[] }
  | { type: 'not'; item: Condition }
  /** Unix seconds. */
  | { type: 'before'; time: bigint }
  /** Counted from the moment the balance is made. */
  | { type: 'within'; seconds: bigint }

/** Nobody waits longer than this for their funds. 100 years. */
const HORIZON = 3_155_760_000n
/** A ledger closes about every 5 seconds, so a shorter time than this is no real chance to claim something. */
const MIN_WINDOW = 60n

const endOf = (condition: Extract<Condition, { type: 'before' | 'within' }>, now: bigint): bigint => (condition.type === 'before' ? condition.time : now + condition.seconds)

/** Whether it holds from now on without an end. Anything that still depends on the time is not. */
export const isOpen = (condition: Condition, now: bigint): boolean => settled(condition, now) === true

/** Null while the answer can still change. */
function settled(condition: Condition, now: bigint): boolean | null {
  switch (condition.type) {
    case 'always': return true
    case 'not': {
      const inner = settled(condition.item, now)
      return inner === null ? null : !inner
    }
    case 'and':
    case 'or': {
      const [items, decides] = [condition.items.map((item) => settled(item, now)), condition.type === 'or']
      return items.includes(decides) ? decides : items.includes(null) ? null : !decides
    }
    case 'before':
    case 'within': return endOf(condition, now) <= now ? false : null
  }
}

function holds(condition: Condition, at: bigint, now: bigint): boolean {
  switch (condition.type) {
    case 'always': return true
    case 'not': return !holds(condition.item, at, now)
    case 'and': return condition.items.every((item) => holds(item, at, now))
    case 'or': return condition.items.some((item) => holds(item, at, now))
    case 'before':
    case 'within': return at < endOf(condition, now)
  }
}

function edges(condition: Condition, now: bigint): bigint[] {
  switch (condition.type) {
    case 'always': return []
    case 'not': return edges(condition.item, now)
    case 'and':
    case 'or': return condition.items.flatMap((item) => edges(item, now))
    case 'before':
    case 'within': return [endOf(condition, now)]
  }
}

/** The first time in which it can really be claimed. `until` is null without an end. Null when that never comes. */
export function claimWindow(condition: Condition, now: bigint): { from: bigint; until: bigint | null } | null {
  // The answer only changes at these times.
  const times = [...new Set([now, ...edges(condition, now).filter((time) => time > now)])].sort((a, b) => (a < b ? -1 : 1))
  for (let i = 0; i < times.length; i++) {
    const from = times[i]!
    if (from > now + HORIZON) return null
    if (!holds(condition, from, now)) continue
    while (i + 1 < times.length && holds(condition, times[i + 1]!, now)) i++
    const until = times[i + 1] ?? null
    if (until === null || until - from >= MIN_WINDOW) return { from, until: until !== null && until > now + HORIZON ? null : until }
  }
  return null
}

const dateOf = (time: bigint): string => `${new Date(Number(time) * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/** "from 2027-01-01 00:00 UTC until 2027-02-01 00:00 UTC" */
export function windowText({ from, until }: { from: bigint; until: bigint | null }, now: bigint): string {
  return [...(from > now ? [`from about ${dateOf(from)}`] : []), ...(until === null ? [] : [`until about ${dateOf(until)}`])].join(' ') || 'under a condition the transaction sets'
}
