import { compact, deepFreeze, equal, isPlainObject, withRecord, type AnyRecord, type Change, type ProjectDocument } from './document'
import type { Actor } from './commands'

export interface HistoryEntry {
  actor: Actor
  label: string
  /** Set for agent commands; consecutive commands from the same turn form one entry. */
  turn?: string
  changes: Change[]
}

/**
 * The value to put back for one field: `before` where the field still holds what the step gave it (`after`), the
 * current value otherwise. Plain objects (params, position) are compared key by key, so someone else's later write to
 * one key survives while the step's own keys still go back. `undefined` means the key should not exist.
 */
function revertValue(current: unknown, before: unknown, after: unknown): unknown {
  if (equal(current, after)) return before
  if (!isPlainObject(current) || !isPlainObject(after) || !(before === undefined || isPlainObject(before))) return current
  const result: Record<string, unknown> = { ...current }
  for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after)])) {
    const value = revertValue(current[key], before?.[key], after[key])
    if (value === undefined) delete result[key]
    else result[key] = value
  }
  return result
}

/**
 * Reverts `changes` against the current document. A record another actor deleted meanwhile stays deleted, an edge
 * whose node is gone is not brought back, and removing a node removes the edges others connected to it since.
 * Returns the document and the changes actually made, one per record.
 */
export function revert(doc: ProjectDocument, changes: Change[]): { doc: ProjectDocument; applied: Change[] } {
  const applied: Change[] = []
  for (const { table, id, before, after } of [...changes].reverse()) {
    const current = doc[table][id]
    let next: AnyRecord | undefined
    if (!after) next = current ?? before
    else if (!before || !current) next = undefined
    else next = revertValue(current, before, after) as AnyRecord
    if (next && table === 'edges' && 'from' in next && !(doc.nodes[next.from.node] && doc.nodes[next.to.node])) continue
    if (equal(current, next)) continue
    if (table === 'nodes' && current && !next) {
      for (const edge of Object.values(doc.edges)) {
        if (edge.from.node !== id && edge.to.node !== id) continue
        doc = withRecord(doc, 'edges', edge.id, undefined)
        applied.push({ table: 'edges', id: edge.id, before: edge })
      }
    }
    doc = withRecord(doc, table, id, next ? deepFreeze(next) : undefined)
    applied.push({ table, id, ...(current ? { before: current } : {}), ...(next ? { after: next } : {}) })
  }
  return { doc, applied: compact(applied) }
}
