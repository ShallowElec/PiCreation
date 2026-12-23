import {
  byId,
  compact,
  deepFreeze,
  equal,
  isItems,
  isPlainObject,
  share,
  withRecord,
  type AnyRecord,
  type Change,
  type Item,
  type ProjectDocument,
  type Table,
} from './document'
import type { Actor } from './commands'

export interface HistoryEntry {
  actor: Actor
  label: string
  /** Set for a turn's commands; they form one entry until the turn ends. */
  turn?: string
  /** The person the step is kept under (`Invocation.account`). */
  account?: string
  changes: Write[]
}

/** A change as history keeps it, with the revision it was made at: a turn's entry holds writes older than steps below it. */
export interface Write extends Change {
  rev: number
  /**
   * What the document shows in the record's place while it holds none (`BusOptions.shown`): before a step that stores it
   * first, and for a redo in a record that is stored no longer.
   */
  shown?: AnyRecord
  /** What the write replaced, kept once `rebase` has put in `before` a value the record as a whole may never have had. */
  replaced?: AnyRecord
}

/** `changes` made at `rev` as history keeps them, `shown` giving each its `Write.shown`, if it has one. */
export const written = (changes: Change[], rev: number, shown: (change: Change) => AnyRecord | undefined): Write[] =>
  deepFreeze(
    changes.map((change) => {
      const was = shown(change)
      return { ...change, rev, ...(was ? { shown: was } : {}) }
    }),
  )

/** What the host knows of its records, which decides what of a step can go back beside later writes; see `BusOptions`. */
export interface Rules {
  check: (changes: readonly Change[], document: ProjectDocument) => string | null
  basis: (record: AnyRecord) => unknown
  restate: (record: AnyRecord) => Restate | undefined
  shown: (record: AnyRecord, document: ProjectDocument) => AnyRecord | undefined
}

/** `ends`, which say things as the first of `versions` does, with the same said the way the last does; see `BusOptions.restate`. */
export type Restate<T = AnyRecord> = (ends: readonly [before: T, after: T], versions: readonly T[]) => readonly [before: T, after: T]

/** The writes the undo history holds to a record, the oldest first. */
export type Writes = (table: Table, id: string) => readonly Write[]

/**
 * A record whose undo meets someone else's later write. `kept`: a value the step wrote now holds a later one, which
 * stays, or the step's old values do not go with the later ones (`Rules`), and the record stays whole.
 * `removes-edited`: the undo deletes a record that another step changed after the step made it, or that another step made.
 */
export interface Conflict {
  table: Table
  id: string
  kind: 'kept' | 'removes-edited'
}

/**
 * The value to put back for one field: `before` where the field still holds what the step gave it (`after`), the
 * current value otherwise. Plain objects (params, position) are compared key by key and lists of items item by item, so
 * someone else's later write to one key or item survives while the step's own still go back. `undefined` means the key
 * should not exist. `kept` is called when a value the step wrote survives that way; a key the step left alone is no
 * conflict whatever it holds.
 */
function revertValue(current: unknown, before: unknown, after: unknown, kept: () => void = () => {}): unknown {
  if (equal(current, after)) return before
  if (isItems(current) && isItems(before) && isItems(after)) return revertItems(current, before, after, kept)
  if (!isPlainObject(current) || !isPlainObject(after) || !(before === undefined || isPlainObject(before))) {
    if (!equal(before, after)) kept()
    return current
  }
  const result: Record<string, unknown> = { ...current }
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    const value = revertValue(current[key], before?.[key], after[key], kept)
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  return result
}

/**
 * `revertValue` for a list of items. One the step added goes, unless someone changed it since: it stays whole then, as
 * half of it would be nobody's. One the step removed comes back after the one it followed, and one removed since stays
 * gone. The order the step changed goes back unless someone has moved the items since.
 */
function revertItems(current: Item[], before: Item[], after: Item[], kept: () => void): Item[] {
  const [now, was, made] = [byId(current), byId(before), byId(after)] as const
  const items = current.flatMap((item) => {
    const [old, step] = [was.get(item.id), made.get(item.id)]
    if (old && step) return [revertValue(item, old, step, kept) as Item]
    if (step && equal(item, step)) return []
    if (step) kept()
    return [item]
  })
  for (const [id, step] of made) if (was.has(id) && !now.has(id) && !equal(was.get(id), step)) kept()
  const standing = byId(items)
  const old = before.flatMap((item) => standing.get(item.id) ?? (made.has(item.id) ? [] : [item]))
  const [moved, movedSince] = [!sameOrder(before, after), !sameOrder(after, current)]
  if (moved && movedSince) kept()
  return moved && !movedSince ? weave(old, items) : weave(items, old)
}

/** Whether the items two lists share stand in the same order in both. */
function sameOrder(a: Item[], b: Item[]): boolean {
  const [inA, inB] = [byId(a), byId(b)]
  const ids = (items: Item[], other: Map<string, Item>) => items.flatMap(({ id }) => (other.has(id) ? [id] : []))
  return equal(ids(a, inB), ids(b, inA))
}

/** `items` with those of `from` it lacks, each after the one it follows there, or first when it follows none. */
function weave(items: Item[], from: Item[]): Item[] {
  const here = byId(items)
  const followers = new Map<string | undefined, Item[]>()
  let last: string | undefined
  for (const item of from) {
    if (here.has(item.id)) last = item.id
    else followers.set(last, [...(followers.get(last) ?? []), item])
  }
  return [...(followers.get(undefined) ?? []), ...items.flatMap((item) => [item, ...(followers.get(item.id) ?? [])])]
}

const keyOf = ({ table, id }: Pick<Change, 'table' | 'id'>): string => `${table}:${id}`

/** What an undo or redo took back of one write of its step: it made `to` of `from`, the record as it was by then. */
interface Taken {
  write: Write
  from?: AnyRecord
  to?: AnyRecord
}

/** An undo or redo of a step, as it would leave the document. */
interface Reverted {
  /**
   * What comes of it. `nothing`: all the step wrote is gone or written over. `conflict`: nothing goes back either, and
   * whoever asked is told, as a record stays whole, or others changed the same in one the step was the first to store.
   */
  outcome: 'done' | 'nothing' | 'conflict'
  doc: ProjectDocument
  applied: Change[]
  /** The later writes it meets, one per record. */
  conflicts: Conflict[]
  /** What it took back, the step's newest write first, for `rebase` and `release`. */
  taken: Taken[]
}

/**
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since. A record
 * the document showed before the step stored it was changed by the step and not made: it goes back to what was shown.
 * A record the undo deletes counts as `removes-edited` only when another step is among its `writes` since, as writes
 * outside history (a run storing its results) are nobody's work to lose.
 * What goes back exactly to what it was needs none of the `rules`, but values of the step beside someone else's later
 * ones may make a record its type cannot read, or be counted in something else than those, and that record stays whole.
 */
export function revert(doc: ProjectDocument, changes: Write[], writes: Writes, { check, basis, restate }: Rules): Reverted {
  const start = doc
  const applied: Change[] = []
  const taken: Taken[] = []
  const conflicts = new Map<string, Conflict>()
  /** The records that stay whole, by `keyOf`. */
  const refused = new Set<string>()
  const own = new Set(changes)
  /** What other steps wrote to a record since. */
  const since = ({ table, id, rev }: Pick<Write, 'table' | 'id' | 'rev'>) =>
    writes(table, id).filter((other) => other.rev > rev && !own.has(other))
  const joined = (record: AnyRecord) => !('from' in record) || !!(doc.nodes[record.from.node] && doc.nodes[record.to.node])
  // Nothing of a record the undo deletes is kept, so `removes-edited` wins over `kept`.
  const conflict = (table: Table, id: string, kind: Conflict['kind']) => {
    const key = keyOf({ table, id })
    if (kind === 'removes-edited' || !conflicts.has(key)) conflicts.set(key, { table, id, kind })
  }
  for (const write of [...changes].reverse()) {
    const { table, id, rev } = write
    const stored = doc[table][id]
    const current = stored ?? (write.before && write.after ? write.shown : undefined)
    const [was, left] = ends(write)
    const versions = () => [left, ...since(write).flatMap(ends), current]
    const [before, after] = equal(current, left) ? [was, left] : restated([was, left], versions, restate)
    let next: AnyRecord | undefined
    /** Whether someone else's later value stands where the write put its own. */
    let stays = false
    if (!before || (!write.before && !stored)) {
      // The record ends up gone, whoever deleted it, so nothing of it stays.
      conflicts.delete(keyOf(write))
      refused.delete(keyOf(write))
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && !equal(current, after) && since(write).length > 0) conflict(table, id, 'removes-edited')
    } else if (!current || !after) {
      next = current ?? (write.after ? undefined : before)
      stays = true
      if (!next) conflict(table, id, 'kept')
    } else if (refused.has(keyOf(write)) || !(equal(current, after) || portable(after, before, [current], basis))) {
      next = current
      conflict(table, id, 'kept')
      refused.add(keyOf(write))
    } else {
      const put = revertValue(current, before, after, () => {
        stays = true
        conflict(table, id, 'kept')
      })
      next = share(current, put) as AnyRecord
    }
    if (next && !joined(next)) {
      conflict(table, id, 'kept')
      continue
    }
    const changed = !equal(current, next)
    if (changed || !stays) taken.push({ write, from: current, to: next })
    if (!changed) continue
    if (table === 'nodes' && !next) {
      for (const edge of Object.values(doc.edges)) {
        if (edge.from.node !== id && edge.to.node !== id) continue
        doc = withRecord(doc, 'edges', edge.id, undefined)
        applied.push({ table: 'edges', id: edge.id, before: edge })
        if (since({ table: 'edges', id: edge.id, rev }).length > 0) conflict('edges', edge.id, 'removes-edited')
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(stored ? { before: stored } : {}), ...(next ? { after: next } : {}) })
  }
  const steps = Map.groupBy(changes, keyOf)
  for (const change of compact(applied)) {
    const { table, id, before: current, after: next } = change
    const step = steps.get(keyOf(change)) ?? []
    const [first, last] = [step[0], step.at(-1)]
    if (!next || !first || !last) continue
    const exact = !first.replaced && equal(next, first.before)
    if (!refused.has(keyOf(change)) && (exact || check([change], doc) === null)) continue
    // One the step deleted comes back as it was deleted: left as it is now, it would stay gone for good.
    const whole = current ?? (last.after ? undefined : (last.replaced ?? last.before))
    const stays = whole && joined(whole)
    doc = withRecord(doc, table, id, stays ? whole : undefined)
    applied.push({ table, id, before: next, ...(stays ? { after: whole } : {}) })
    conflict(table, id, 'kept')
    refused.add(keyOf(change))
  }
  const made = compact(applied)
  const told = refused.size > 0 || changes.some((write) => write.shown && conflicts.has(keyOf(write)))
  return {
    outcome: made.length > 0 ? 'done' : told ? 'conflict' : 'nothing',
    // A record written and put back leaves an equal copy, which whoever compares documents would take for a change.
    doc: made.length > 0 ? doc : start,
    applied: made,
    conflicts: [...conflicts.values()],
    taken: taken.filter(({ write }) => !refused.has(keyOf(write))),
  }
}

/** What a write replaced and what it left. A record the document showed without holding it was there all the same. */
const ends = ({ before, after, shown }: Write) => [before ?? shown, after ?? shown] as const

/** The ends of a write, which say things as the first of `versions` does, said the way the last does if their type knows how. */
function restated(
  [before, after]: ReturnType<typeof ends>,
  versions: () => (AnyRecord | undefined)[],
  restate: Rules['restate'],
): ReturnType<typeof ends> {
  const anew = before && after && restate(after)
  if (!anew) return [before, after]
  return anew(
    [before, after],
    versions().filter((version) => version !== undefined),
  )
}

/**
 * Whether what made `to` of `from` can be done to these versions of the record too. All must be counted in the same for
 * values of both to go side by side, unless it changed nothing, as a write that stores a record as it was shown.
 */
const portable = (from: AnyRecord | undefined, to: AnyRecord, versions: (AnyRecord | undefined)[], basis: Rules['basis']): boolean => {
  const [first, ...others] = [from, to, ...versions].flatMap((record) => (record ? [basis(record)] : []))
  return equal(from, to) || others.every((other) => equal(other, first))
}

/**
 * Takes out of the steps in `history`, in place, what an undo took back, so that undoing those later does not bring it
 * back: each write to one of its records since has what it replaced and what it left go back as the record itself did.
 * The undone step is among them, and what others had written over stays of it. A write that no longer changes anything is
 * dropped, and so are the later writes to a record the undo deleted. One counted at another `basis` stays as it is, since
 * it only ever goes back whole. When nothing is left of the write that first stored a record, the next one becomes the
 * first.
 */
export function rebase(history: HistoryEntry[], taken: readonly Taken[], { basis, restate }: Rules): void {
  const writes = Map.groupBy(taken, ({ write }) => keyOf(write))
  const others = history.flatMap((entry) => entry.changes.filter((other) => writes.has(keyOf(other)))).sort((a, b) => a.rev - b.rev)
  /** What becomes of each of `others`; undefined for one that is dropped. */
  const rewritten = new Map<Write, Write | undefined>(others.map((other) => [other, other]))
  for (const [key, same] of Map.groupBy(others, keyOf)) {
    for (const { write, from, to } of writes.get(key)!) {
      const since = same.flatMap((other) => (other.rev < write.rev ? [] : (rewritten.get(other) ?? [])))
      /** The record from the undo back to the write, as what stays of the writes since has it. */
      const versions = [from, ...since.flatMap(ends).reverse()]
      const without = (record: AnyRecord | undefined) => {
        const [put, was] = restated([to, from], () => versions.slice(0, versions.indexOf(record) + 1), restate)
        return share(record, revertValue(record, put, was)) as typeof record
      }
      let stores = !write.before
      for (const kept of same) {
        const other = rewritten.get(kept)
        if (!other || other.rev < write.rev) continue
        const own = kept === write
        if (to && !own && !portable(from, to, [other.before, other.after], basis)) continue
        rewritten.set(kept, undefined)
        if (!to) continue
        const was = own ? ends(other)[0] : without(other.before)
        const put = { ...other, after: share(was, without(other.after)) as typeof was }
        if (was && equal(was, put.after)) continue
        const replaced = was === other.before ? other.replaced : (other.replaced ?? other.before)
        if (own) rewritten.set(kept, put)
        else if (!was && other.shown) rewritten.set(kept, { ...put, shown: without(other.shown) })
        else if (stores && other.after) rewritten.set(kept, { ...put, before: undefined, shown: was })
        else rewritten.set(kept, { ...put, before: was, replaced })
        stores = false
      }
    }
  }
  for (const entry of history) {
    if (!entry.changes.some((write) => rewritten.has(write))) continue
    entry.changes = deepFreeze(entry.changes.flatMap((write) => (rewritten.has(write) ? (rewritten.get(write) ?? []) : [write])))
  }
}

/**
 * Takes out of `doc` the records it stores for nobody any more: an undo took back what is in `taken`, no step in `undo`
 * has written the same record, and it holds just what the document shows there without it. Returns the document and the
 * records taken out. One the document would not show, because of others stored beside it since, stays.
 *
 * History learns of it in both cases. The steps in `redo` that wrote such a record find what is shown there
 * (`Write.shown`). And a step that added or removed another beside which this one is not shown by itself, as a second cut
 * beside the first, would have stored or removed this one too without the step taken back, so now it does.
 */
export function release(
  doc: ProjectDocument,
  taken: readonly Taken[],
  undo: HistoryEntry[],
  redo: HistoryEntry[],
  shown: Rules['shown'],
): { doc: ProjectDocument; released: Change[] } {
  const released: Change[] = []
  for (const { table, id, shown: first } of taken.map(({ write }) => write)) {
    const record = doc[table][id]
    const instead = record && shown(record, doc)
    if (!record || !(equal(record, first) || equal(record, instead))) continue
    const same = (write: Write) => write.table === table && write.id === id
    if (undo.some((entry) => entry.changes.some(same))) continue
    if (instead) {
      doc = withRecord(doc, table, id, undefined)
      released.push({ table, id, before: record })
    }
    const hides = ({ before, after }: Write) => {
      const other = before && after ? undefined : (before ?? after)
      return !!other && 'type' in other && !shown(record, { nodes: { [other.id]: other }, edges: {} })
    }
    for (const entry of [...undo, ...redo]) {
      const held = new Set(entry.changes.filter(same).map(({ rev }) => rev))
      const changes = entry.changes.flatMap((write): Write[] => {
        if (same(write)) return [{ ...write, shown: write.shown ?? record }]
        if (held.has(write.rev) || !hides(write)) return [write]
        held.add(write.rev)
        return [write, { table, id, rev: write.rev, ...(write.before ? { before: record } : { after: record }), shown: record }]
      })
      entry.changes = deepFreeze(changes)
    }
  }
  return { doc, released }
}
