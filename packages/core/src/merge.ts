import { byId, equal, isItems, isPlainObject, type Item } from './document'

/** A place in a value, which either side of a merge can change. */
interface Place {
  /** The keys that lead to it, an item of a list by its id; empty for the value itself. */
  path: readonly string[]
  /** The same without the ids, joined with dots: `shots.action`. */
  field: string
}

/** A place of which `mine` and `theirs` each made something else than `base` had there. */
export interface Clash extends Place {
  /** What each has there, undefined for nothing; for the order of a list, the ids of the items they still have of `base`. */
  base: unknown
  mine: unknown
  theirs: unknown
}

export interface MergeOptions {
  /** The fields that hold prose, as `Clash.field` names them: changes to separate stretches of one text both hold. */
  prose?: readonly string[]
  /** Gives the text of prose that is to stand where `mine` changed it, for a caller that knows more of it than these three. */
  words?: (text: Clash) => unknown
  /** Says what stands at a clash, as a rule one of its three values. */
  clash: (clash: Clash) => unknown
}

/**
 * Brings what a change made of `base` (`mine`) into what stands now (`theirs`): objects key by key, lists of items item
 * by item, wherever an item stands. Without a clash the result is the same whichever side is which. `undefined` stands
 * for a key or an item that is not there.
 */
export const merge = (base: unknown, mine: unknown, theirs: unknown, options: MergeOptions): unknown =>
  mergeAt({ path: [], field: '' }, base, mine, theirs, options)

function mergeAt(place: Place, base: unknown, mine: unknown, theirs: unknown, options: MergeOptions): unknown {
  if (equal(mine, base)) return theirs
  const sides = [base, mine, theirs]
  const prose = options.prose?.includes(place.field) && sides.every((side) => typeof side === 'string')
  const words = prose ? options.words?.({ ...place, base, mine, theirs }) : undefined
  if (words !== undefined) return words
  // Whoever gives the words is asked for every text in it, so no whole answers for what it holds.
  if (!options.words || !(sides.every(isPlainObject) || sides.every(isItems))) {
    if (equal(theirs, base)) return mine
    if (equal(mine, theirs)) return theirs
  }
  if (isItems(base) && isItems(mine) && isItems(theirs)) return mergeItems(place, base, mine, theirs, options)
  const clash = () => options.clash({ ...place, base, mine, theirs })
  if (prose) return mergeWords(base as string, mine as string, theirs as string) ?? clash()
  if (!sides.every((side) => side === undefined || isPlainObject(side))) return clash()
  // Where a side has no such object, what only the other put into it stands by itself. But half of what both had a hand
  // in would be nobody's, so then it clashes as a whole.
  const whole = sides.includes(undefined)
  let halved = false
  const inner = whole ? { ...options, clash: (met: Clash) => ((halved = true), met.theirs) } : options
  const [was, my, their] = sides.map((side) => side ?? {}) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>]
  const result = { ...their }
  for (const key of new Set([...Object.keys(was), ...Object.keys(my)])) {
    const at = { path: [...place.path, key], field: place.field ? `${place.field}.${key}` : key }
    const value = mergeAt(at, was[key], my[key], their[key], inner)
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  if (halved) return clash()
  return whole && Object.keys(result).length === 0 ? undefined : result
}

/**
 * `mergeAt` for a list of items. One that a side took out and the other changed clashes as a whole. The order is that of
 * the side that moved items. An item added stands after the one it follows on its side, also where that one is gone;
 * those both added at one place go by their ids, so that they stand alike whoever merges them.
 */
function mergeItems(place: Place, base: Item[], mine: Item[], theirs: Item[], options: MergeOptions): Item[] {
  const [was, my, their] = [byId(base), byId(mine), byId(theirs)] as const
  const stands = new Map<string, Item>()
  for (const id of new Set([...was.keys(), ...my.keys(), ...their.keys()])) {
    const [b, m, t] = [was.get(id), my.get(id), their.get(id)]
    const at = { path: [...place.path, id], field: place.field }
    const lost = b && !m !== !t && !equal(m ?? t, b)
    const item = lost ? options.clash({ ...at, base: b, mine: m, theirs: t }) : mergeAt(at, b, m, t, options)
    if (item !== undefined) stands.set(id, item as Item)
  }

  const orders = {
    base: [...was.keys()],
    mine: [...my.keys()].filter((id) => was.has(id)),
    theirs: [...their.keys()].filter((id) => was.has(id)),
  }
  const order = sameOrder(orders.base, orders.theirs)
    ? orders.mine
    : sameOrder(orders.base, orders.mine) || equal(orders.mine, orders.theirs)
      ? orders.theirs
      : (options.clash({ ...place, ...orders }) as string[])

  /** The runs of items each side added, by the item of `base` they follow. */
  const added = new Map<string | undefined, string[][]>()
  for (const side of [my, their]) {
    let after: string | undefined
    let run: string[] | undefined
    for (const id of side.keys()) {
      if (was.has(id)) [after, run] = [id, undefined]
      else if (run) run.push(id)
      else added.set(after, [...(added.get(after) ?? []), (run = [id])])
    }
  }
  const follow = (id?: string) => (added.get(id) ?? []).sort((a, b) => (String(a) < String(b) ? -1 : 1)).flat()
  const ids = new Set([...follow(), ...weave(order, orders.base).flatMap((id) => [id, ...follow(id)])])
  return [...ids].flatMap((id) => stands.get(id) ?? [])
}

/** Whether what two lists of ids share stands in the same order in both. */
function sameOrder(a: readonly string[], b: readonly string[]): boolean {
  const [inA, inB] = [new Set(a), new Set(b)]
  return equal(
    a.filter((id) => inB.has(id)),
    b.filter((id) => inA.has(id)),
  )
}

/** `ids` with those of `from` it lacks, each after the one it follows there, or first when it follows none. */
function weave(ids: readonly string[], from: readonly string[]): string[] {
  const here = new Set(ids)
  const followers = new Map<string | undefined, string[]>()
  let last: string | undefined
  for (const id of from) {
    if (here.has(id)) last = id
    else followers.set(last, [...(followers.get(last) ?? []), id])
  }
  return [...(followers.get(undefined) ?? []), ...ids.flatMap((id) => [id, ...(followers.get(id) ?? [])])]
}

/** Where a text differs from another: `text` stands in the place of what the other has from `start` to `end`. */
export interface Stretch {
  start: number
  end: number
  text: string
}

/** What lies between the common beginning and the common end of two texts, never half of a character that takes two units. */
export function stretch(before: string, after: string): Stretch {
  const most = Math.min(before.length, after.length)
  let start = 0
  while (start < most && before.charCodeAt(start) === after.charCodeAt(start)) start++
  if (halves(before, start) || halves(after, start)) start--
  let same = 0
  while (same < most - start && before.charCodeAt(before.length - 1 - same) === after.charCodeAt(after.length - 1 - same)) same++
  if (halves(before, before.length - same) || halves(after, after.length - same)) same--
  return { start, end: before.length - same, text: after.slice(start, after.length - same) }
}

/** Whether `at` lies between the two units of one character. */
const halves = (text: string, at: number): boolean => /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(text.slice(at - 1, at + 1))

/**
 * `base` with the stretch each side changed of it, undefined when they changed the same words. Two that only touch both
 * hold, and so do two insertions at one place, which go by what they say, so that they stand alike whoever merges them.
 */
function mergeWords(base: string, mine: string, theirs: string): string | undefined {
  const [first, second] = [stretch(base, mine), stretch(base, theirs)].sort(
    (a, b) => a.start - b.start || a.end - b.end || (a.text < b.text ? -1 : 1),
  ) as [Stretch, Stretch]
  if (first.end > second.start) return undefined
  return base.slice(0, first.start) + first.text + base.slice(first.end, second.start) + second.text + base.slice(second.end)
}
