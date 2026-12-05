import {
  compact,
  deepFreeze,
  equal,
  isPlainObject,
  withRecord,
  type AnyRecord,
  type Change,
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
}

/**
 * A record whose undo meets someone else's later write. `kept`: a value the step wrote now holds a later one, which
 * stays. `removes-edited`: the undo deletes a record that another step changed after the step made it, or that another
 * step made.
 */
export interface Conflict {
  table: Table
  id: string
  kind: 'kept' | 'removes-edited'
}

/**
 * The value to put back for one field: `before` where the field still holds what the step gave it (`after`), the
 * current value otherwise. Plain objects (params, position) are compared key by key, so someone else's later write to
 * one key survives while the step's own keys still go back. `undefined` means the key should not exist. `kept` is
 * called when a value the step wrote survives that way; a key the step left alone is no conflict whatever it holds.
 */
function revertValue(current: unknown, before: unknown, after: unknown, kept: () => void): unknown {
  if (equal(current, after)) return before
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
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since.
 * Returns the document, the changes actually made and the conflicts with later writes, each one per record.
 * `editedSince` tells whether another step wrote a record after a revision: a record the undo deletes counts as
 * `removes-edited` only then, since writes outside history (a run storing its results) are nobody's work to lose.
 */
export function revert(
  doc: ProjectDocument,
  changes: Write[],
  editedSince: (table: Table, id: string, rev: number) => boolean,
): { doc: ProjectDocument; applied: Change[]; conflicts: Conflict[] } {
  const applied: Change[] = []
  const conflicts = new Map<string, Conflict>()
  // Nothing of a record the undo deletes is kept, so `removes-edited` wins over `kept`.
  const conflict = (table: Table, id: string, kind: Conflict['kind']) => {
    const key = `${table}:${id}`
    if (kind === 'removes-edited' || !conflicts.has(key)) conflicts.set(key, { table, id, kind })
  }
  for (const { table, id, before, after, rev } of [...changes].reverse()) {
    const current = doc[table][id]
    let next: AnyRecord | undefined
    if (!after) next = current ?? before
    else if (!before) {
      next = undefined
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && !equal(current, after) && editedSince(table, id, rev)) conflict(table, id, 'removes-edited')
      // A record the step made and someone else deleted ends up as the undo would leave it: no conflict.
      if (!current) conflicts.delete(`${table}:${id}`)
    } else if (!current) {
      next = undefined
      conflict(table, id, 'kept')
    } else next = revertValue(current, before, after, () => conflict(table, id, 'kept')) as AnyRecord
    if (next && table === 'edges' && 'from' in next && !(doc.nodes[next.from.node] && doc.nodes[next.to.node])) {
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
  return { doc, applied: compact(applied), conflicts: [...conflicts.values()] }
}

/**
 * Rewrites `history` in place as if the `reverted` writes had never been made, so that undoing the steps left does not
 * bring a reverted value back. The first later write to each value a reverted write changed gets that value's `before`
 * from it; the later writes to a record whose creation was reverted are dropped, since the record is gone.
 */
export function rebase(history: HistoryEntry[], reverted: readonly Write[]): void {
  // Newest first, so a value two reverted writes changed ends up with the older one's `before`.
  for (const { table, id, rev, before, after } of reverted.toSorted((a, b) => b.rev - a.rev)) {
    const isLater = (write: Write) => write.table === table && write.id === id && write.rev > rev
    if (!before) {
      for (const entry of history) if (entry.changes.some(isLater)) entry.changes = entry.changes.filter((w) => !isLater(w))
      continue
    }
    if (!after) continue
    const later = history
      .flatMap((entry) => entry.changes.flatMap((write, index) => (isLater(write) ? [{ entry, index }] : [])))
      .sort((a, b) => a.entry.changes[a.index]!.rev - b.entry.changes[b.index]!.rev)
    rebaseValue(later, [], before, after)
  }
}

/** Gives the first of `later` that changes the value at `path` the reverted `before`, if it overwrote the reverted `after`. */
function rebaseValue(later: { entry: HistoryEntry; index: number }[], path: string[], before: unknown, after: unknown): void {
  for (const [n, { entry, index }] of later.entries()) {
    const write = entry.changes[index]!
    const was = valueAt(write.before, path)
    if (equal(was, valueAt(write.after, path))) continue
    // Compared key by key as revert does, so a later write to one key does not take the reverted value of another.
    if (isPlainObject(was) && isPlainObject(after) && (before === undefined || isPlainObject(before))) {
      for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after)]))
        if (!equal(before?.[key], after[key])) rebaseValue(later.slice(n), [...path, key], before?.[key], after[key])
    } else if (equal(was, after)) {
      entry.changes = entry.changes.with(index, { ...write, before: deepFreeze(withValue(write.before, path, before)) as AnyRecord })
    }
    return
  }
}

const valueAt = (value: unknown, path: string[]): unknown =>
  path.reduce<unknown>((inner, key) => (isPlainObject(inner) ? inner[key] : undefined), value)

/** A copy of `value` with `path` set to `next`; `undefined` removes the key. */
function withValue(value: unknown, path: string[], next: unknown): unknown {
  const [key, ...rest] = path
  if (key === undefined) return next
  const result: Record<string, unknown> = { ...(isPlainObject(value) ? value : {}) }
  const inner = withValue(result[key], rest, next)
  if (inner === undefined) delete result[key]
  else result[key] = inner
  return result
}
