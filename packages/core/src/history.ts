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
  changes: Change[]
}

/**
 * A record whose undo meets someone else's later write. `kept`: a value the step wrote now holds a later one, which
 * stays. `removes-edited`: the undo deletes a record that changed after the step made it, or that someone else made.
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
 */
export function revert(doc: ProjectDocument, changes: Change[]): { doc: ProjectDocument; applied: Change[]; conflicts: Conflict[] } {
  const applied: Change[] = []
  const conflicts = new Map<string, Conflict>()
  // Nothing of a record the undo deletes is kept, so `removes-edited` wins over `kept`.
  const conflict = (table: Table, id: string, kind: Conflict['kind']) => {
    const key = `${table}:${id}`
    if (kind === 'removes-edited' || !conflicts.has(key)) conflicts.set(key, { table, id, kind })
  }
  for (const { table, id, before, after } of [...changes].reverse()) {
    const current = doc[table][id]
    let next: AnyRecord | undefined
    if (!after) next = current ?? before
    else if (!before) {
      next = undefined
      // Changes go back newest first, so `current` no longer holds the step's own later edits to this record.
      if (current && !equal(current, after)) conflict(table, id, 'removes-edited')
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
        conflict('edges', edge.id, 'removes-edited')
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(current ? { before: current } : {}), ...(next ? { after: next } : {}) })
  }
  return { doc, applied: compact(applied), conflicts: [...conflicts.values()] }
}
