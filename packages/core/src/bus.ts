import type { Actor, CommandDef } from './commands'
import { emptyDocument, type Change, type ProjectDocument } from './document'
import { revert, type HistoryEntry } from './history'
import { CommandError, Transaction } from './transaction'

export interface Invocation {
  command: string
  args: unknown
  actor: Actor
  /** An agent's turn; its consecutive commands undo as one step. */
  turn?: string
  /** The revision the sender last saw. A write based on an older one is refused, so nobody edits what they have not seen. */
  baseRev?: number
}

export type Outcome =
  | { ok: true; result: unknown; rev: number }
  | { ok: false; code: 'unknown_command' | 'invalid_args' | 'stale' | 'failed' | 'nothing_to_undo'; message: string; rev: number }

/** Sent to every subscriber after each change to the document. */
export interface Broadcast {
  rev: number
  actor: Actor
  /** The command id, or `undo` / `redo`. */
  command: string
  changes: Change[]
}

/** Runs every change to the project document: validates it, applies it, records it for undo and broadcasts it. */
export class CommandBus {
  readonly #commands = new Map<string, CommandDef>()
  readonly #newId: () => string
  readonly #listeners = new Set<(broadcast: Broadcast) => void>()
  #doc: ProjectDocument
  #rev = 0
  #undo: HistoryEntry[] = []
  #redo: HistoryEntry[] = []

  /** `newId` makes record ids; the host passes crypto.randomUUID, tests pass something predictable. */
  constructor(commands: CommandDef[], options: { newId: () => string; document?: ProjectDocument }) {
    for (const command of commands) {
      if (this.#commands.has(command.id)) throw new Error(`command ${command.id} is registered twice`)
      this.#commands.set(command.id, command)
    }
    this.#doc = options.document ?? emptyDocument()
    this.#newId = options.newId
  }

  get document(): ProjectDocument {
    return this.#doc
  }

  get rev(): number {
    return this.#rev
  }

  /** The label of the step `undo` would take back, if any. */
  get undoLabel(): string | undefined {
    return this.#undo.at(-1)?.label
  }

  get redoLabel(): string | undefined {
    return this.#redo.at(-1)?.label
  }

  subscribe(listener: (broadcast: Broadcast) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  execute(invocation: Invocation): Outcome {
    const command = this.#commands.get(invocation.command)
    if (!command) return this.#fail('unknown_command', `no command ${invocation.command}`)
    const args = command.args.safeParse(invocation.args)
    if (!args.success) return this.#fail('invalid_args', args.error.message)
    if (command.effect !== 'read' && invocation.baseRev !== undefined && invocation.baseRev !== this.#rev) {
      return this.#fail('stale', `the document is at revision ${this.#rev}, not ${invocation.baseRev}; read it again`)
    }
    const tx = new Transaction(this.#doc, this.#newId)
    let result: unknown
    try {
      result = command.run(tx, args.data)
    } catch (error) {
      if (error instanceof CommandError) return this.#fail('failed', error.message)
      throw error
    }
    const changes = tx.changes()
    if (changes.length > 0) {
      if (invocation.actor !== 'system') this.#record({ actor: invocation.actor, label: command.title, changes, ...pick(invocation) })
      this.#commit(tx.document, invocation.actor, command.id, changes)
    }
    return { ok: true, result, rev: this.#rev }
  }

  /** Takes back the latest step, whoever made it; history is one timeline. */
  undo(actor: Actor): Outcome {
    return this.#travel(actor, this.#undo, this.#redo, 'undo')
  }

  redo(actor: Actor): Outcome {
    return this.#travel(actor, this.#redo, this.#undo, 'redo')
  }

  #travel(actor: Actor, from: HistoryEntry[], to: HistoryEntry[], command: 'undo' | 'redo'): Outcome {
    const entry = from.pop()
    if (!entry) return this.#fail('nothing_to_undo', `nothing to ${command}`)
    const { doc, applied } = revert(this.#doc, entry.changes)
    to.push({ ...entry, changes: applied })
    if (applied.length > 0) this.#commit(doc, actor, command, applied)
    return { ok: true, result: entry.label, rev: this.#rev }
  }

  #record(entry: HistoryEntry): void {
    const last = this.#undo.at(-1)
    if (entry.turn && last && last.turn === entry.turn && last.actor === entry.actor) {
      last.changes = [...last.changes, ...entry.changes]
    } else {
      this.#undo.push(entry)
    }
    this.#redo = []
  }

  #commit(doc: ProjectDocument, actor: Actor, command: string, changes: Change[]): void {
    this.#doc = doc
    this.#rev += 1
    const broadcast: Broadcast = { rev: this.#rev, actor, command, changes }
    for (const listener of this.#listeners) listener(broadcast)
  }

  #fail(code: Extract<Outcome, { ok: false }>['code'], message: string): Outcome {
    return { ok: false, code, message, rev: this.#rev }
  }
}

const pick = ({ turn }: Invocation) => (turn ? { turn } : {})
