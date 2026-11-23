import { equal, withRecord, type AnyRecord, type Change, type ProjectDocument } from './document'
import type { Actor } from './commands'

export interface HistoryEntry {
  actor: Actor
  label: string
  /** Set for agent commands; consecutive commands from the same turn form one entry. */
  turn?: string
  changes: Change[]
}

/**
 * Reverts `changes` against the current document, field by field: a field is put back only while it still holds the
 * value the change gave it, so a later write by someone else (a finished run, another actor) survives the undo.
 * Returns the document and the changes actually made, which become the opposite stack's entry.
 */
export function revert(doc: ProjectDocument, changes: Change[]): { doc: ProjectDocument; applied: Change[] } {
  const applied: Change[] = []
  for (const change of [...changes].reverse()) {
    const { table, id, before, after } = change
    const current = doc[table][id]
    let next: AnyRecord | undefined
    if (!after) next = current ?? before
    else if (!before) next = undefined
    else if (!current) next = undefined
    else {
      const merged: Record<string, unknown> = { ...current }
      for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
        const was = before as unknown as Record<string, unknown>
        if (!equal(merged[key], (after as unknown as Record<string, unknown>)[key])) continue
        if (key in was) merged[key] = was[key]
        else delete merged[key]
      }
      next = merged as unknown as AnyRecord
    }
    if (!before && !current) continue
    if (equal(current, next)) continue
    doc = withRecord(doc, table, id, next)
    applied.push({ table, id, ...(current ? { before: current } : {}), ...(next ? { after: next } : {}) })
  }
  return { doc, applied }
}
