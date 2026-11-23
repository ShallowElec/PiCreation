/** The project document: nodes and edges, each table a map keyed by id so changes never depend on positions in a list. */

export interface Position {
  x: number
  y: number
}

export interface NodeRecord {
  id: string
  type: string
  position: Position
  params: Record<string, unknown>
}

export interface PortRef {
  node: string
  port: string
}

export interface EdgeRecord {
  id: string
  from: PortRef
  to: PortRef
}

export interface ProjectDocument {
  nodes: Readonly<Record<string, NodeRecord>>
  edges: Readonly<Record<string, EdgeRecord>>
}

export type Table = keyof ProjectDocument
export type AnyRecord = NodeRecord | EdgeRecord

/** One record's change: added (no `before`), removed (no `after`) or updated (both). */
export interface Change {
  table: Table
  id: string
  before?: AnyRecord
  after?: AnyRecord
}

export const emptyDocument = (): ProjectDocument => ({ nodes: {}, edges: {} })

export function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const keys = Object.keys(a)
  if (keys.length !== Object.keys(b).length) return false
  return keys.every((k) => equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
}

/** Sets or removes one record, returning a new document that shares every untouched table and record. */
export function withRecord(doc: ProjectDocument, table: Table, id: string, record: AnyRecord | undefined): ProjectDocument {
  const { [id]: _old, ...rest } = doc[table]
  return { ...doc, [table]: record ? { ...rest, [id]: record } : rest }
}
