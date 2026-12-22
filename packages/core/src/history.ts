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
  type NodeRecord,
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
  /** What the write replaced, kept once `rebase` has put in `before` a value the record as a whole may never have had. */
  replaced?: AnyRecord
}

/** What the host knows of its records, which decides what of a step can go back beside later writes; see `BusOptions`. */
export interface Rules {
  check: (changes: readonly Change[], document: ProjectDocument) => string | null
  basis: (node: NodeRecord) => unknown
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

/**
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since.
 * Returns the document, the changes actually made, the conflicts with later writes, each one per record, those of
 * `changes` that no longer stand, for `rebase`, and whether a record stayed whole that the undo had something to put
 * back in.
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
): { doc: ProjectDocument; applied: Change[]; conflicts: Conflict[]; reverted: Write[]; refused: boolean } {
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
    const { table, id, before, after, rev } = write
    const current = doc[table][id]
    let next: AnyRecord | undefined
    if (!after) next = current ?? before
    else if (!before) {
      next = undefined
      // The record ends up gone, whoever deleted it, so nothing of it stays.
      conflicts.delete(keyOf(write))
      refused.delete(keyOf(write))
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && !equal(current, after) && editedSince(table, id, rev)) conflict(table, id, 'removes-edited')
    } else if (!current) {
      next = undefined
      conflict(table, id, 'kept')
    } else if (!equal(current, after) && !comparable([before, after, current], basis)) {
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
    if (table === 'nodes' && current && !next) {
      for (const edge of Object.values(doc.edges)) {
        if (edge.from.node !== id && edge.to.node !== id) continue
        doc = withRecord(doc, 'edges', edge.id, undefined)
        applied.push({ table: 'edges', id: edge.id, before: edge })
        if (editedSince('edges', edge.id, rev)) conflict('edges', edge.id, 'removes-edited')
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(current ? { before: current } : {}), ...(next ? { after: next } : {}) })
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
    const whole = current ?? last.replaced ?? last.before
    const stays = whole && joined(whole)
    doc = withRecord(doc, table, id, stays ? whole : undefined)
    applied.push({ table, id, before: next, ...(stays ? { after: whole } : {}) })
    conflict(table, id, 'kept')
    refused.add(keyOf(change))
  }
  const reverted = changes.filter((write) => !refused.has(keyOf(write)))
  return { doc, applied: compact(applied), conflicts: [...conflicts.values()], reverted, refused: refused.size > 0 }
}

/** Whether the values of these versions of one record are counted in the same, so that some of each can go side by side. */
const comparable = (versions: (AnyRecord | undefined)[], basis: Rules['basis']): boolean => {
  const [first, ...others] = versions.flatMap((record) => (record && 'params' in record ? [basis(record)] : []))
  return others.every((other) => equal(other, first))
}

/**
 * Rewrites `history` in place as if the `reverted` writes had never been made, so that undoing the steps left does not
 * bring a reverted value back: each later write to one of their records has what it replaced and what it left go back
 * as the record itself does. The later writes to a record whose creation was reverted are dropped, since the record is
 * gone, and so are those at another `basis`, which cannot be rewritten: a record goes back beside them only once they
 * have cancelled out.
 */
export function rebase(history: HistoryEntry[], reverted: readonly Write[], basis: Rules['basis']): void {
  // Newest first, as `revert` takes them back.
  for (const { table, id, rev, before, after } of reverted.toSorted((a, b) => b.rev - a.rev)) {
    const isLater = (write: Write) => write.table === table && write.id === id && write.rev > rev
    const without = (record: AnyRecord | undefined) => share(record, revertValue(record, before, after)) as typeof record
    for (const entry of history) {
      if (!entry.changes.some(isLater)) continue
      entry.changes = entry.changes.flatMap((write) => {
        if (!isLater(write)) return [write]
        if (!before || !comparable([before, after, write.before, write.after], basis)) return []
        const was = without(write.before)
        const replaced = was === write.before ? write.replaced : (write.replaced ?? write.before)
        return [deepFreeze({ ...write, before: was, after: share(was, without(write.after)) as typeof was, replaced })]
      })
    }
  }
}
