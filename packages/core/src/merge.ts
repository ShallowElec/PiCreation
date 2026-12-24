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
  /**
   * What each has there, undefined for nothing; for the order of a list, the ids of the items they still have of `base`,
   * and for prose the lines both changed the same words of, each such run of lines a clash of its own.
   */
  base: unknown
  mine: unknown
  theirs: unknown
}

export interface MergeOptions {
  /** The fields that hold prose, as `Clash.field` names them: changes to separate stretches of one text both hold. */
  prose?: readonly string[]
  /** Gives the text of prose that is to stand where `mine` changed it, for a caller that knows more of it than these three. */
  words?: (text: Clash) => unknown
  /** Takes changes to a text that only touch for a clash too, for a caller to whom one may be about the other. */
  touching?: boolean
  /** Leaves out what `mine` changed, so that it is `theirs` that comes back, but for what stands at a clash. */
  leave?: boolean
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
    if (equal(theirs, base)) return options.leave ? theirs : mine
    if (equal(mine, theirs)) return theirs
  }
  if (isItems(base) && isItems(mine) && isItems(theirs)) return mergeItems(place, base, mine, theirs, options)
  const clash = () => options.clash({ ...place, base, mine, theirs })
  if (prose) return mergeWords(place, base as string, mine as string, theirs as string, options)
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
    ? orders[options.leave ? 'theirs' : 'mine']
    : sameOrder(orders.base, orders.mine) || equal(orders.mine, orders.theirs)
      ? orders.theirs
      : (options.clash({ ...place, ...orders }) as string[])

  /** The runs of items each side added, by the item of `base` they follow. */
  const added = new Map<string | undefined, string[][]>()
  for (const side of options.leave ? [their] : [my, their]) {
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

/**
 * What `stands` was made of, part by part: `before`, or `after`, which a change made of that. It tells which of its
 * changes a value has already, for whoever has no answer to them. Nothing tells it of a text that has neither the words
 * the change put in nor their place as it was: then `doubt` is called and it is `before`.
 */
export function origin(before: unknown, after: unknown, stands: unknown, doubt: () => void): unknown {
  if (equal(before, after) || equal(before, stands)) return before
  if (equal(after, stands)) return after
  if (isItems(before) && isItems(after) && isItems(stands)) {
    const [was, my, now] = [byId(before), byId(after), byId(stands)]
    const orders = [[...was.keys()], [...my.keys()]]
    const order = orders.reduce(weave, orders.find((ids) => sameOrder(ids, [...now.keys()])) ?? orders[0]!)
    // One that was added has an id of its own, so where it stands it came of this change.
    const part = (id: string) => (was.has(id) || !now.has(id) ? origin(was.get(id), my.get(id), now.get(id), doubt) : my.get(id))
    return order.map(part).filter((item) => item !== undefined)
  }
  if (isPlainObject(before) && isPlainObject(after) && isPlainObject(stands)) {
    const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
    const parts = keys.map((key) => [key, origin(before[key], after[key], stands[key], doubt)])
    return Object.fromEntries(parts.filter(([, value]) => value !== undefined))
  }
  if (typeof before === 'string' && typeof after === 'string' && typeof stands === 'string') {
    if (keeps(after, before, stands)) return after
    if (keeps(before, after, stands)) return before
    doubt()
  }
  return before
}

/** Whether `stands`, made of `text`, still has all of that in which `text` differs from `other`, and not what that has there. */
const keeps = (text: string, other: string, stands: string): boolean =>
  stretches(text, other).every((own) => {
    const [from, to] = placesOf(own, text)
    const isBack = (put: string) => !!own.text.trim() && put.includes(own.text)
    return stretches(text, stands).every(({ start, end, text: put }) =>
      // Where it has no words of its own, anything done at their place can be about them.
      own.start < own.end ? (put.includes(text.slice(start, end)) && !isBack(put)) || end <= from || start >= to : end < from || start > to,
    )
  })

/** From where to where in `text` a change can be: of two letters alike, nothing tells which one was put in or taken out. */
function placesOf({ start, end, text: other }: Stretch, text: string): [from: number, to: number] {
  const words = text.slice(start, end) || other
  if (start < end && other) return [start, end]
  let [from, to] = [start, end]
  while (from > 0 && text[from - 1] === words.at((from - 1 - start) % words.length)) from--
  while (to < text.length && text[to] === words[(to - end) % words.length]) to++
  return [from, to]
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

/** Where a text differs from another, in order: a line that stands once in each parts what differs before it from what does after. */
export const stretches = (before: string, after: string): Stretch[] =>
  parted(before, after, 0).map((change) => {
    const { start, end, text } = change
    if (start < end && text) return change
    // Which of two like letters was put in or taken out, nothing tells: so it is lines where it can be, each with the break after it.
    let words = text || before.slice(start, end)
    const isAt = (from: number) =>
      (words.endsWith('\n') && startsLine(before, from)) || (words.startsWith('\n') && endsLine(before, from + end - start))
    let from = start
    while (!isAt(from) && from > 0 && before[from - 1] === words.at(-1)) [from, words] = [from - 1, words.at(-1) + words.slice(0, -1)]
    if (!isAt(from)) return change
    while (words.startsWith('\n') && before[from + end - start] === '\n') [from, words] = [from + 1, words.slice(1) + '\n']
    return { start: from, end: from + end - start, text: text && words }
  })

function parted(before: string, after: string, from: number): Stretch[] {
  if (before === after) return []
  const change = stretch(before, after)
  let { start, end } = change
  while (!startsLine(before, start)) start--
  while (!endsLine(before, end)) end++
  const lines = keptLines(before.slice(start, end), after.slice(start, end + after.length - before.length))
  if (lines.length === 0) return [{ start: from + change.start, end: from + change.end, text: change.text }]
  const parts: Stretch[] = []
  let [at, there] = [0, 0]
  for (const { line, was, is } of [...lines, { line: '', was: before.length, is: after.length }]) {
    const [old, now] = line ? [start + was, start + is] : [was, is]
    parts.push(...parted(before.slice(at, old), after.slice(there, now), from + at))
    ;[at, there] = [old + line.length, now + line.length]
  }
  return parts
}

/** A line two texts have once each, and where it begins in either. */
interface Kept {
  line: string
  was: number
  is: number
}

/** The most lines two texts have once each that stand in the same order in both: the others were moved. */
function keptLines(before: string, after: string): Kept[] {
  const there = linesOf(after)
  /** The run of each length that ends the earliest in `after`, by its last line. */
  const runs: (Kept & { last?: Kept })[] = []
  for (const [line, was] of linesOf(before)) {
    const is = there.get(line)
    if (was === undefined || is === undefined || !line.trim()) continue
    let [length, most] = [0, runs.length]
    while (length < most) {
      const middle = (length + most) >> 1
      if (runs[middle]!.is < is) length = middle + 1
      else most = middle
    }
    const last = runs[length - 1]
    runs[length] = { line, was, is, ...(last ? { last } : {}) }
  }
  const kept: Kept[] = []
  for (let one: (Kept & { last?: Kept }) | undefined = runs.at(-1); one; one = one.last) kept.unshift(one)
  return kept
}

/** Where each line of a text begins, undefined for one it holds more than once. */
function linesOf(text: string): Map<string, number | undefined> {
  const lines = new Map<string, number | undefined>()
  let at = 0
  for (const line of text.split('\n')) {
    lines.set(line, lines.has(line) ? undefined : at)
    at += line.length + 1
  }
  return lines
}

/** Where `changes`, which made `text` of `base`, took a line out and where they put it in again. */
function movesOf(base: string, text: string, changes: readonly Stretch[]): [out: Stretch, put: Stretch][] {
  const [was, is] = [linesOf(base), linesOf(text)]
  return changes.flatMap((put) =>
    put.text.split('\n').flatMap((line): [Stretch, Stretch][] => {
      const at = was.get(line)
      if (at === undefined || is.get(line) === undefined || !line.trim()) return []
      const out = changes.find(({ start, end }) => start <= at && at + line.length <= end)
      return out && out !== put ? [[out, put]] : []
    }),
  )
}

/**
 * `mergeAt` for prose. Two stretches that only touch both hold, and so do two insertions at one place, which go by what
 * they say, so that they stand alike whoever merges them. Where both changed the same words, it is about whole lines:
 * half a line of each would say what nobody wrote. A line that was moved is one change: where one end of it clashes, or
 * the other took it out as well, the clash reaches over all of it. Else the line would be gone, or there again or twice.
 */
function mergeWords(place: Place, base: string, mine: string, theirs: string, options: MergeOptions): string {
  const [my, their] = [stretches(base, mine), new Set(stretches(base, theirs))]
  /** Whole lines go before or after what is put into the line they are put at. */
  const rank = (change: Stretch) => (!isLines(base, change) ? 1 : change.text.endsWith('\n') ? 0 : 2)
  const all = [...my, ...their].sort((a, b) => a.start - b.start || a.end - b.end || rank(a) - rank(b) || (a.text < b.text ? -1 : 1))
  const groups: { from: number; to: number; changes: Stretch[]; clashes?: boolean }[] = []
  for (const change of all) {
    const [from, to] = linesAt(base, change)
    const last = groups.at(-1)
    // What both did stands once, though it only touches.
    if (last && (from < last.to || equal(change, last.changes.at(-1)) || (options.touching && from === last.to))) {
      last.to = Math.max(last.to, to)
      last.changes.push(change)
    } else groups.push({ from, to, changes: [change] })
  }
  for (const group of groups)
    group.clashes = group.changes.some((change, i) => {
      const before = group.changes[i - 1]
      if (!before || equal(change, before)) return false
      return change.start < before.end || (options.touching && change.start === before.end && their.has(change) !== their.has(before))
    })
  const does = (changes: Iterable<Stretch>, change: Stretch) => [...changes].some((one) => equal(one, change))
  /** Whether one of `changes` is about words in the lines `out` takes out, though it only touches them, as at their end. */
  const writesIn = (changes: Iterable<Stretch>, out: Stretch) =>
    [...changes].some((change) => {
      const [from, to] = linesAt(base, change)
      return !isLines(base, change) && out.start <= from && to <= out.end
    })
  /**
   * The moves of `changes`, and whether the others took the same line out and left it so, put it elsewhere, or wrote in it
   * where it was.
   */
  const moves = (changes: readonly Stretch[], text: string, others: readonly Stretch[]) =>
    movesOf(base, text, changes).map((ends) => ({
      ends,
      isContested: does(others, ends[0]) ? !does(others, ends[1]) : writesIn(others, ends[0]),
    }))
  const moved = [...moves(my, mine, [...their]), ...moves([...their], theirs, my)]
  for (let i = 0; i < moved.length; i++) {
    const { ends, isContested } = moved[i]!
    const [first, last] = ends.map((change) => groups.findIndex(({ changes }) => changes.includes(change))).sort((a, b) => a - b)
    const joined = groups.slice(first, last! + 1)
    const [start, end] = [joined[0]!, joined.at(-1)!]
    if ((start === end && start.clashes) || !(isContested || start.clashes || end.clashes)) continue
    const changes = joined.flatMap((group) => group.changes)
    groups.splice(first!, joined.length, { from: start.from, to: end.to, changes, clashes: true })
    // One end of another can be in there now.
    i = -1
  }
  let [merged, at] = ['', 0]
  for (const { from, to, changes, clashes } of groups) {
    const text = (kept: (change: Stretch, i: number) => boolean) => put(base, from, to, changes.filter(kept))
    merged += base.slice(at, from)
    at = to
    if (clashes) {
      const lines = { base: base.slice(from, to), mine: text((change) => !their.has(change)), theirs: text((change) => their.has(change)) }
      merged += lines.mine === lines.theirs ? lines.mine : (options.clash({ ...place, ...lines }) as string)
    } else merged += text((change, i) => (options.leave ? their.has(change) : !equal(change, changes[i - 1])))
  }
  return merged + base.slice(at)
}

/** `base` from `from` to `to` with `changes` made to it. */
function put(base: string, from: number, to: number, changes: readonly Stretch[]): string {
  let [text, at] = ['', from]
  for (const change of changes) {
    text += base.slice(at, change.start) + change.text
    at = change.end
  }
  return text + base.slice(at, to)
}

const startsLine = (text: string, at: number) => at === 0 || text[at - 1] === '\n'
const endsLine = (text: string, at: number) => at === text.length || text[at] === '\n'

/** Whether `change` puts lines of their own between those of `base`. */
const isLines = (base: string, { start, end, text }: Stretch): boolean =>
  start === end && ((text.endsWith('\n') && startsLine(base, start)) || (text.startsWith('\n') && endsLine(base, start)))

/** The part of `base` with the lines in which `change` is. */
function linesAt(base: string, change: Stretch): [from: number, to: number] {
  const { start, end } = change
  if (isLines(base, change)) return [start, end]
  let [from, to] = [start, end]
  while (!startsLine(base, from) && (start === end || base[start] !== '\n')) from--
  while (!endsLine(base, to) && (start === end || base[end - 1] !== '\n')) to++
  return [from, to]
}
