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
  /** The version of its type's params that `params` follow; absent is 1, so a type's first version stores nothing. */
  version?: number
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

export const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/**
 * Freezes a value and everything in it, so nobody can change the document behind the bus's back. It walks into objects
 * that are already frozen too, because a frozen object can still hold unfrozen ones.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

/** Combines changes to the same record into one, keeping its first `before` and last `after`, and drops no-ops. */
export function compact(changes: Change[]): Change[] {
  const byRecord = new Map<string, Change>()
  for (const change of changes) {
    const key = `${change.table}:${change.id}`
    const first = byRecord.get(key)
    const before = first ? first.before : change.before
    byRecord.delete(key)
    byRecord.set(key, {
      table: change.table,
      id: change.id,
      ...(before ? { before } : {}),
      ...(change.after ? { after: change.after } : {}),
    })
  }
  return [...byRecord.values()].filter((c) => !equal(c.before, c.after))
}

/** Sets or removes one record, returning a new document that shares every untouched table and record. */
export function withRecord(doc: ProjectDocument, table: Table, id: string, record: AnyRecord | undefined): ProjectDocument {
  const { [id]: _old, ...rest } = doc[table]
  return Object.freeze({ ...doc, [table]: Object.freeze(record ? { ...rest, [id]: record } : rest) })
}
