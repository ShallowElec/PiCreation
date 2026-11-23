import type { Actor, CommandDef } from './commands'
import { deepFreeze, emptyDocument, type Change, type ProjectDocument } from './document'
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

/** An undo or redo request; `baseRev` works as in {@link Invocation}. */
export interface Travel {
  actor: Actor
  baseRev?: number
}

export type Outcome =
  | { ok: true; result: unknown; rev: number }
  | {
      ok: false
      code: 'unknown_command' | 'invalid_args' | 'stale' | 'failed' | 'nothing_to_undo' | 'nothing_to_redo'
      message: string
      rev: number
    }

/** Sent to every subscriber after each change to the document, in revision order. */
export interface Broadcast {
  rev: number
  actor: Actor
  /** The command id, or `undo` / `redo`. */
  command: string
  changes: readonly Change[]
}

export interface BusOptions {
  /** Makes record ids; the host passes crypto.randomUUID, tests pass something predictable. */
  newId: () => string
  document?: ProjectDocument
  /**
   * Receives an error a subscriber threw. The change it was told about has already been made, so the error goes here
   * instead of to the command's caller, and the other subscribers still get the broadcast. It must not throw itself:
   * that would leave the remaining subscribers waiting for the next change.
   */
  onListenerError: (error: unknown) => void
}

/** Runs every change to the project document: validates it, applies it, records it for undo and broadcasts it. */
export class CommandBus {
  readonly #commands = new Map<string, CommandDef>()
  readonly #options: BusOptions
  readonly #listeners = new Set<(broadcast: Broadcast) => void>()
  readonly #pending: Broadcast[] = []
  #delivering = false
  #doc: ProjectDocument
  #rev = 0
  #undo: HistoryEntry[] = []
  #redo: HistoryEntry[] = []
  /** Set by undo and redo: the entry on top of the undo stack is closed, so no turn continues into it. */
  #sealed = false

  constructor(commands: CommandDef[], options: BusOptions) {
    for (const command of commands) {
      if (this.#commands.has(command.id)) throw new Error(`command ${command.id} is registered twice`)
      this.#commands.set(command.id, command)
    }
    this.#options = options
    this.#doc = deepFreeze(options.document ?? emptyDocument())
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
    const parsed = command.args.safeParse(invocation.args)
    if (!parsed.success) return this.#fail('invalid_args', parsed.error.message)
    if (command.effect !== 'read' && this.#stale(invocation.baseRev)) return this.#staleOutcome(invocation.baseRev)
    const tx = new Transaction(this.#doc, this.#options.newId)
    let result: unknown
    try {
      // A copy, so the caller keeps no handle on what ends up in the document.
      result = command.run(tx, jsonCopy(parsed.data))
    } catch (error) {
      if (error instanceof CommandError) return this.#fail('failed', error.message)
      throw error
    }
    const changes = tx.changes()
    if (changes.length > 0) {
      if (command.effect === 'read') throw new Error(`read command ${command.id} changed the document`)
      if (invocation.actor !== 'system') this.#record({ actor: invocation.actor, label: command.title, changes, ...turnOf(invocation) })
      this.#commit(tx.document, invocation.actor, command.id, changes)
    }
    return { ok: true, result, rev: this.#rev }
  }

  /** Takes back the latest step that still has an effect, whoever made it; history is one timeline. */
  undo(travel: Travel): Outcome {
    return this.#travel(travel, this.#undo, this.#redo, 'undo')
  }

  redo(travel: Travel): Outcome {
    return this.#travel(travel, this.#redo, this.#undo, 'redo')
  }

  #travel({ actor, baseRev }: Travel, from: HistoryEntry[], to: HistoryEntry[], command: 'undo' | 'redo'): Outcome {
    if (this.#stale(baseRev)) return this.#staleOutcome(baseRev)
    // A step whose every field was overwritten since has nothing left to take back; it is dropped, not reported as done.
    for (let entry = from.pop(); entry; entry = from.pop()) {
      const { doc, applied } = revert(this.#doc, entry.changes)
      if (applied.length === 0) continue
      // The turn ends here: an agent command after a person's undo or redo is a step of its own.
      to.push({ actor: entry.actor, label: entry.label, changes: applied })
      this.#sealed = true
      this.#commit(doc, actor, command, applied)
      return { ok: true, result: entry.label, rev: this.#rev }
    }
    return this.#fail(command === 'undo' ? 'nothing_to_undo' : 'nothing_to_redo', `nothing to ${command}`)
  }

  #record(entry: HistoryEntry): void {
    const last = this.#undo.at(-1)
    if (!this.#sealed && entry.turn && last && last.turn === entry.turn && last.actor === entry.actor) {
      this.#undo[this.#undo.length - 1] = { ...last, changes: deepFreeze([...last.changes, ...entry.changes]) }
    } else {
      this.#undo.push(entry)
    }
    this.#sealed = false
    this.#redo = []
  }

  #commit(doc: ProjectDocument, actor: Actor, command: string, changes: Change[]): void {
    // The same frozen list goes to history and to subscribers, so no subscriber can rewrite history.
    deepFreeze(changes)
    this.#doc = doc
    this.#rev += 1
    this.#pending.push({ rev: this.#rev, actor, command, changes })
    this.#deliver()
  }

  /** Delivers queued broadcasts in revision order; a command a subscriber runs is delivered after the current one. */
  #deliver(): void {
    if (this.#delivering) return
    this.#delivering = true
    try {
      for (let broadcast = this.#pending.shift(); broadcast; broadcast = this.#pending.shift()) {
        for (const listener of [...this.#listeners]) {
          try {
            listener(broadcast)
          } catch (error) {
            this.#options.onListenerError(error)
          }
        }
      }
    } finally {
      this.#delivering = false
    }
  }

  #stale(baseRev: number | undefined): boolean {
    return baseRev !== undefined && baseRev !== this.#rev
  }

  #staleOutcome(baseRev: number | undefined): Outcome {
    return this.#fail('stale', `the document is at revision ${this.#rev}, not ${baseRev}; read it again`)
  }

  #fail(code: Extract<Outcome, { ok: false }>['code'], message: string): Outcome {
    return { ok: false, code, message, rev: this.#rev }
  }
}

const turnOf = ({ turn }: Invocation) => (turn ? { turn } : {})

/** Arguments are JSON by contract (they cross processes as JSON), so a JSON round trip is a full copy. */
const jsonCopy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T))
