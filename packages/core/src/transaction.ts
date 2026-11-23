import {
  equal,
  withRecord,
  type AnyRecord,
  type Change,
  type EdgeRecord,
  type NodeRecord,
  type ProjectDocument,
  type Table,
} from './document'

/** Thrown by a command to fail with a message the caller sees; the transaction is discarded. */
export class CommandError extends Error {}

/** The draft a command edits. It records each record's first `before` and latest `after`. */
export class Transaction {
  #doc: ProjectDocument
  readonly #changes = new Map<string, Change>()
  readonly newId: () => string

  constructor(doc: ProjectDocument, newId: () => string) {
    this.#doc = doc
    this.newId = newId
  }

  get document(): ProjectDocument {
    return this.#doc
  }

  node(id: string): NodeRecord {
    const node = this.#doc.nodes[id]
    if (!node) throw new CommandError(`no node ${id}`)
    return node
  }

  edge(id: string): EdgeRecord {
    const edge = this.#doc.edges[id]
    if (!edge) throw new CommandError(`no edge ${id}`)
    return edge
  }

  put(table: 'nodes', record: NodeRecord): void
  put(table: 'edges', record: EdgeRecord): void
  put(table: Table, record: AnyRecord): void {
    this.#set(table, record.id, record)
  }

  remove(table: Table, id: string): void {
    this.#set(table, id, undefined)
  }

  /** The net changes, leaving out records that ended where they started. */
  changes(): Change[] {
    return [...this.#changes.values()].filter((c) => !equal(c.before, c.after))
  }

  #set(table: Table, id: string, record: AnyRecord | undefined): void {
    const key = `${table}:${id}`
    const before = this.#changes.has(key) ? this.#changes.get(key)?.before : this.#doc[table][id]
    this.#doc = withRecord(this.#doc, table, id, record)
    this.#changes.set(key, { table, id, ...(before ? { before } : {}), ...(record ? { after: record } : {}) })
  }
}
