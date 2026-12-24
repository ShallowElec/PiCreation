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
  /**
   * Where it lies in the stack the canvas draws: a higher order over a lower one. Absent is 0, the order of every node
   * saved before nodes had one; nodes of the same order lie in the order they were made, the table's (`stacked`).
   */
  order?: number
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

export type Item = Record<string, unknown> & { id: string }

/** Whether `value` is a list whose items an `id` tells apart, wherever they stand in it. */
export const isItems = (value: unknown): value is Item[] =>
  Array.isArray(value) &&
  value.every((item) => isPlainObject(item) && typeof item['id'] === 'string') &&
  new Set(value.map((item: Item) => item.id)).size === value.length

export const byId = (items: readonly Item[]): Map<string, Item> => new Map(items.map((item) => [item.id, item]))

/**
 * `next` with every part that `before` holds an equal of taken from there, so that a record written many times, as one
 * edited all day is, keeps in history only what each write changed. Equal text is one string in memory then too.
 */
export function share(before: unknown, next: unknown): unknown {
  if (before === next) return before
  if (Array.isArray(before) && Array.isArray(next)) {
    // Past an item added or taken out, the items after it still find theirs.
    const items = isItems(before) && isItems(next) ? byId(before) : undefined
    const parts = next.map((part: unknown, i) => share(items ? items.get((part as Item).id) : before[i], part))
    return parts.length === before.length && parts.every((part, i) => part === before[i]) ? before : parts
  }
  if (!isPlainObject(before) || !isPlainObject(next)) return next
  const parts = Object.entries(next).map(([key, part]) => [key, share(before[key], part)] as const)
  const same = parts.length === Object.keys(before).length && parts.every(([key, part]) => part === before[key])
  return same ? before : Object.fromEntries(parts)
}

/** What `deepFreeze` has been through: nothing in it can change any more, so it need not go there again. */
const frozen = new WeakSet<object>()

/**
 * Freezes a value and everything in it, so nobody can change the document behind the bus's back. It walks into objects
 * others have frozen too, because a frozen object can still hold unfrozen ones.
 */
export function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !frozen.has(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
    frozen.add(value)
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

/**
 * Sets or removes one record, returning a new document that shares every untouched table and record. A changed record
 * keeps its place in its table, which is where a node without an order lies in the stack (`stacked`).
 */
export function withRecord(doc: ProjectDocument, table: Table, id: string, record: AnyRecord | undefined): ProjectDocument {
  const { [id]: _old, ...rest } = doc[table]
  return Object.freeze({ ...doc, [table]: Object.freeze(record ? { ...doc[table], [id]: record } : rest) })
}

/** `nodes` from the bottom of the stack to its top: by order, and in the table's order where orders are equal. */
export const stacked = (nodes: Readonly<Record<string, NodeRecord>>): NodeRecord[] =>
  Object.values(nodes).sort((a, b) => (a.order ?? 0) - (b.order ?? 0))

/** The next whole order over every one of `nodes`, a node without an order counting as 0. */
export const orderAbove = (nodes: Iterable<NodeRecord>): number => {
  let top = 0
  for (const node of nodes) top = Math.max(top, node.order ?? 0)
  return top + 1
}
