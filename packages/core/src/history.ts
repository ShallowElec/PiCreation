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
interface Write extends Change {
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
  shown: (record: AnyRecord, document: ProjectDocument) => AnyRecord | undefined
}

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
  /** The writes of the step that no longer stand, for `rebase` and `release`. */
  reverted: Write[]
}

/**
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since. A record
 * the document showed before the step stored it was changed by the step and not made: it goes back to what was shown.
 * `editedSince` tells whether another step wrote a record after a revision: a record the undo deletes counts as
 * `removes-edited` only then, since writes outside history (a run storing its results) are nobody's work to lose.
 * What goes back exactly to what it was needs none of the `rules`, but values of the step beside someone else's later
 * ones may make a record its type cannot read, or be counted in something else than those, and that record stays whole.
 */
export function revert(
  doc: ProjectDocument,
  changes: Write[],
  editedSince: (table: Table, id: string, rev: number) => boolean,
  { check, basis }: Rules,
): Reverted {
  const start = doc
  const applied: Change[] = []
  const conflicts = new Map<string, Conflict>()
  /** The records that stay whole, by `keyOf`. */
  const refused = new Set<string>()
  const joined = (record: AnyRecord) => !('from' in record) || !!(doc.nodes[record.from.node] && doc.nodes[record.to.node])
  // Nothing of a record the undo deletes is kept, so `removes-edited` wins over `kept`.
  const conflict = (table: Table, id: string, kind: Conflict['kind']) => {
    const key = keyOf({ table, id })
    if (kind === 'removes-edited' || !conflicts.has(key)) conflicts.set(key, { table, id, kind })
  }
  for (const write of [...changes].reverse()) {
    const { table, id, rev } = write
    const [before, after] = ends(write)
    const stored = doc[table][id]
    const current = stored ?? (write.before && write.after ? write.shown : undefined)
    let next: AnyRecord | undefined
    if (!before || (!write.before && !stored)) {
      // The record ends up gone, whoever deleted it, so nothing of it stays.
      conflicts.delete(keyOf(write))
      refused.delete(keyOf(write))
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && !equal(current, after) && editedSince(table, id, rev)) conflict(table, id, 'removes-edited')
    } else if (!current || !after) {
      next = current ?? (write.after ? undefined : before)
      if (!next) conflict(table, id, 'kept')
    } else if (refused.has(keyOf(write)) || !(equal(current, after) || comparable([before, after, current], basis))) {
      next = current
      conflict(table, id, 'kept')
      refused.add(keyOf(write))
    } else {
      const put = revertValue(current, before, after, () => conflict(table, id, 'kept'))
      next = share(current, put) as AnyRecord
    }
    if (next && !joined(next)) {
      conflict(table, id, 'kept')
      continue
    }
    if (equal(current, next)) continue
    if (table === 'nodes' && !next) {
      for (const edge of Object.values(doc.edges)) {
        if (edge.from.node !== id && edge.to.node !== id) continue
        doc = withRecord(doc, 'edges', edge.id, undefined)
        applied.push({ table: 'edges', id: edge.id, before: edge })
        if (editedSince('edges', edge.id, rev)) conflict('edges', edge.id, 'removes-edited')
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(stored ? { before: stored } : {}), ...(next ? { after: next } : {}) })
  }
  const writes = Map.groupBy(changes, keyOf)
  for (const change of compact(applied)) {
    const { table, id, before: current, after: next } = change
    const step = writes.get(keyOf(change)) ?? []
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
    reverted: changes.filter((write) => !refused.has(keyOf(write))),
  }
}

/** What a write replaced and what it left. A record the document showed without holding it was there all the same. */
const ends = ({ before, after, shown }: Write) => [before ?? shown, after ?? shown] as const

/** Whether the values of these versions of one record are counted in the same, so that some of each can go side by side. */
const comparable = (versions: (AnyRecord | undefined)[], basis: Rules['basis']): boolean => {
  const [first, ...others] = versions.flatMap((record) => (record ? [basis(record)] : []))
  return others.every((other) => equal(other, first))
}

/**
 * Rewrites `history` in place as if the `reverted` writes had never been made, so that undoing the steps left does not
 * bring a reverted value back: each later write to one of their records has what it replaced and what it left go back
 * as the record itself does, and is dropped when that leaves the two the same. The later writes to a record whose
 * creation was reverted are dropped too, since the record is gone, and so are those at another `basis`, which cannot be
 * rewritten: a record goes back beside them only once they have cancelled out. When the write that first stored a record
 * is reverted, the next one becomes the first.
 */
export function rebase(history: HistoryEntry[], reverted: readonly Write[], basis: Rules['basis']): void {
  // Newest first, as `revert` takes them back.
  const writes = Map.groupBy(
    reverted.toSorted((a, b) => b.rev - a.rev),
    keyOf,
  )
  const others = history.flatMap((entry) => entry.changes.filter((other) => writes.has(keyOf(other)))).sort((a, b) => a.rev - b.rev)
  /** What becomes of each of `others`; undefined for one that is dropped. */
  const rewritten = new Map<Write, Write | undefined>(others.map((other) => [other, other]))
  for (const [key, same] of Map.groupBy(others, keyOf)) {
    for (const write of writes.get(key)!) {
      const [before, after] = ends(write)
      const without = (record: AnyRecord | undefined) => share(record, revertValue(record, before, after)) as typeof record
      let stores = !write.before
      for (const kept of same) {
        const other = rewritten.get(kept)
        if (!other || other.rev <= write.rev) continue
        rewritten.set(kept, undefined)
        if (!before || !comparable([before, after, other.before, other.after], basis)) continue
        const was = without(other.before)
        const put = { ...other, after: share(was, without(other.after)) as typeof was }
        if (was && equal(was, put.after)) continue
        const replaced = was === other.before ? other.replaced : (other.replaced ?? other.before)
        if (!was && other.shown) rewritten.set(kept, { ...put, shown: without(other.shown) })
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
 * Takes out of `doc` the records it stores for nobody any more: a step no longer has the writes in `reverted`, no step in
 * `undo` has one to the same record, and it holds just what the document shows there without it. Returns the document and
 * the records taken out. One the document would not show, because of others stored beside it since, stays.
 *
 * History learns of it in both cases. The steps in `redo` that wrote such a record find what is shown there
 * (`Write.shown`). And a step that added or removed another beside which this one is not shown by itself, as a second cut
 * beside the first, would have stored or removed this one too without the step taken back, so now it does.
 */
export function release(
  doc: ProjectDocument,
  reverted: readonly Write[],
  undo: HistoryEntry[],
  redo: HistoryEntry[],
  shown: Rules['shown'],
): { doc: ProjectDocument; released: Change[] } {
  const released: Change[] = []
  for (const { table, id, shown: first } of reverted) {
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
