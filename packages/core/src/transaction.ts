import {
  compact,
  deepFreeze,
  orderAbove,
  share,
  withRecord,
  type AnyRecord,
  type Change,
  type EdgeRecord,
  type NodeRecord,
  type ProjectDocument,
  type Table,
} from './document'

/** Thrown by a command to fail with a message the caller sees; the transaction is discarded. */
export class CommandError extends Error {
  /** The line that prevented the command, so a sender who missed its latest change hears that their view is stale. */
  readonly edge?: string

  constructor(message: string, edge?: string) {
    super(message)
    if (edge !== undefined) this.edge = edge
  }
}

/** The draft a command edits. Records it stores are frozen; its changes are the net effect per record. */
export class Transaction {
  #doc: ProjectDocument
  readonly #changes: Change[] = []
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
    if (!edge) throw new CommandError(`no edge ${id}`, id)
    return edge
  }

  /**
   * Adds a new record; an id that is already taken is a bug in whoever made it, not a reason to overwrite. A node that
   * does not say its order goes on top of the stack, so what was made last lies over what was there, whichever command
   * made it.
   */
  add(table: 'nodes', record: NodeRecord): void
  add(table: 'edges', record: EdgeRecord): void
  add(table: Table, record: AnyRecord): void {
    if (this.#doc[table][record.id]) throw new Error(`${table} already has a record ${record.id}`)
    const onTop = table === 'nodes' && (record as NodeRecord).order === undefined
    this.#set(table, record.id, onTop ? { ...record, order: orderAbove(Object.values(this.#doc.nodes)) } : record)
  }

  /** Replaces an existing record. */
  put(table: 'nodes', record: NodeRecord): void
  put(table: 'edges', record: EdgeRecord): void
  put(table: Table, record: AnyRecord): void {
    this.#set(table, record.id, record)
  }

  remove(table: Table, id: string): void {
    this.#set(table, id, undefined)
  }

  changes(): Change[] {
    return compact(this.#changes)
  }

  #set(table: Table, id: string, record: AnyRecord | undefined): void {
    const before = this.#doc[table][id]
    const after = record ? (deepFreeze(share(before, record)) as AnyRecord) : undefined
    this.#doc = withRecord(this.#doc, table, id, after)
    this.#changes.push({ table, id, ...(before ? { before } : {}), ...(after ? { after } : {}) })
  }
}
