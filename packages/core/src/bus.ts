import type { Actor, CommandDef } from './commands'
import {
  compact,
  deepFreeze,
  emptyDocument,
  equal,
  type AnyRecord,
  type Change,
  type EdgeRecord,
  type NodeRecord,
  type ProjectDocument,
  type Table,
  withRecord,
} from './document'
import {
  keyOf,
  lastOf,
  parted,
  rebase,
  release,
  replace,
  restore,
  revert,
  telling,
  written,
  type Conflict,
  type HistoryEntry,
  type Restate,
  type Replaced,
  type Reverted,
  type Rules,
  type TakenBack,
  type Write,
  type Writes,
} from './history'
import { CommandError, Transaction } from './transaction'
import { Texts } from './words'

export interface Invocation {
  command: string
  args: unknown
  actor: Actor
  /**
   * An agent's turn, a plugin action or an external agent's task. Its commands from one actor undo as one step, also
   * when others edit in between, until the turn ends or anyone undoes or redoes.
   */
  turn?: string
  /** The name of the whole turn in the undo history; without it the turn is named after its first command. */
  turnLabel?: string
  /**
   * The revision the sender last saw. A write is refused when a record it changes was written after that revision, so
   * nobody edits what they have not seen, while edits elsewhere in the document since then do not get in the way.
   */
  baseRev?: number
  /**
   * Of the sender's making, for this one invocation. Whoever heard no answer sends the same again under it: had it been
   * run, it is answered as it was then and changes nothing. A refusal is not kept, as nothing came of that. One whose
   * `baseRev` is from before the oldest answer still kept is refused as `forgotten`: it may have been run or not.
   */
  id?: string
  /** A single-use approval for a command the actor may not run on its own; `BusOptions.authorize` checks it. */
  grant?: string
  /**
   * Says why what the command changes is not to be, for a sender that knows more of what it has seen than `baseRev` says;
   * null lets it. A write it turns down is refused as `stale` with its words.
   */
  unseen?: (changes: readonly Change[]) => string | null
  /**
   * The person the write is for, when the host keeps steps by person: their own commands, their agent's turns and the
   * plugin actions they started. Their undo then takes back the newest step kept under it (`UndoTarget`).
   */
  account?: string
}

/**
 * An undo or redo request. Unlike a command it is refused when anything changed after `baseRev`, since the sender cannot
 * know which records it will touch.
 */
export interface Travel {
  actor: Actor
  baseRev?: number
  /**
   * The revision the step the sender means last wrote at (`undoRevOf`, `redoRevOf`). The travel is refused as `other_step` when it
   * would take another step, as it does once that one has nothing left to take back and an older one is next.
   */
  step?: number
  /** The person taking back an agent's step, where the host keeps steps by person (`Invocation.account`). */
  account?: string
  /** A single-use approval, as for a command; an undo or a redo is checked as the destructive command `undo` or `redo`. */
  grant?: string
}

/**
 * The result of a successful undo or redo: the step's name, how many records keep someone else's later value, and the
 * nodes it changed, added or removed, in the order the step wrote them, which a page can show.
 */
export interface Undone {
  label: string
  /**
   * The revision the step wrote at now, by which the travel back names it (`Travel.step`). The outcome's own is later
   * where the host wrote more on hearing of it.
   */
  rev: number
  kept: number
  nodes: string[]
  /** The nodes the step made that stay all the same (`BusOptions.holds`). */
  held?: string[]
  /** It brought back an agent's step that the person had taken back, whose name `label` is. */
  restored?: true
}

/** What undoing a step would do, worked out on the current document without changing it. */
export interface UndoPreview {
  label: string
  conflicts: Conflict[]
  /** The turn the step belongs to, if it is one. */
  turn?: string
  /** That turn is the built-in agent's, which the person's undo takes as one of their own steps. */
  agent?: true
}

/**
 * The step a selective undo takes back: a turn's newest, the newest an actor made, or the newest kept under a person's
 * account, with the turns of their built-in agent (`CommandBus.startTurn`), wherever it is in history. With none, the undo
 * is the owner's (`CommandBus.undo`).
 */
export type UndoTarget = { turn: string } | { actor: Actor } | { account: string }

/**
 * Parts of the undo history to take back as one step: what the steps `steps`, by their ids, wrote, or with `nodes` only
 * what they wrote to these and to the lines that arrive at them, and to every line of one that came or went.
 */
export interface UndoParts {
  steps: readonly number[]
  nodes?: readonly string[]
}

/**
 * What goes with an undo of a turn that no step holds, as the picture a card showed before the turn's run: what is to
 * change in the document the undo leaves. It is part of the undone step, which is `label`'s of `actor` when the turn has none.
 */
export interface Beside extends Pick<HistoryEntry, 'actor' | 'label'> {
  turn: string
  account?: string
  changes: (document: ProjectDocument) => Change[]
}

/**
 * What becomes of what others have written since where the steps wrote too, which an undo else lets stand, but for a
 * record the undo deletes. `keep`: such a record stays as well. `replace`: theirs goes, and what the steps replaced comes back.
 */
export type Edited = 'keep' | 'replace'

export type Outcome =
  | { ok: true; result: unknown; rev: number }
  | {
      ok: false
      code:
        | 'unknown_command'
        | 'invalid_args'
        | 'denied'
        | 'stale'
        | 'forgotten'
        | 'failed'
        | 'nothing_to_undo'
        | 'nothing_to_redo'
        | 'other_step'
        | 'conflict'
      message: string
      rev: number
      /**
       * For an undo or redo that ended in `conflict`: the name of the step, whose old values do not go with what others
       * have written since. It is told of once: the next one takes the step before it, unless this one can go by then.
       */
      label?: string
      /** For an undo that ended in `conflict`: the nodes the step made that stay (`BusOptions.holds`). */
      held?: string[]
      /**
       * For a write refused as `stale`: who else wrote the newest of the records it changes since its base revision.
       * Absent when only the sender and runs storing their results (`system`) did, which the sender knows of or which
       * are no one's edit, and for a base revision of another document.
       */
      by?: Actor
    }
type Failure = Extract<Outcome, { ok: false }>

/**
 * Sent to every subscriber after each change to the document, in revision order. One without changes follows an undo or
 * redo that ended in `conflict`: only the step to undo or redo next is another then.
 */
export interface Broadcast {
  rev: number
  actor: Actor
  /** The command id, or `undo` / `redo`. */
  command: string
  changes: readonly Change[]
}

/** What came of a step of the undo history, as `BusOptions.onStep` hears it. */
export interface StepNews {
  /** The same for the step's every command, undo and redo. */
  id: number
  /** `done` also as a further command joins the step. */
  kind: 'done' | 'undo' | 'redo'
  /** The other steps that were undone or redone with it as one, by their ids (`CommandBus.undoParts`). */
  also?: readonly number[]
  /** For an undo or redo of a part, the nodes it was of. */
  nodes?: readonly string[]
  /** For an undo, the nodes that keep something the step's own no more, as someone changed it since. */
  kept?: readonly string[]
  label: string
  /** Who did this: for an undo, whoever undid the step. */
  actor: Actor
  turn?: string
  account?: string
  /** What the command, undo or redo changed, which of a step several commands joined is not all of it. */
  changes: readonly Change[]
}

export interface BusOptions {
  /** Makes record ids; the host passes crypto.randomUUID, tests pass something predictable. */
  newId: () => string
  /** The id of what `request`, all that was asked for and by whom, makes, the same each time (`Sender.named`). */
  idFor?: (request: string) => string
  document?: ProjectDocument
  /**
   * Receives an error a subscriber threw. The change it was told about has already been made, so the error goes here
   * instead of to the command's caller, and the other subscribers still get the broadcast. It must not throw itself:
   * that would leave the remaining subscribers waiting for the next change.
   */
  onListenerError: (error: unknown) => void
  /**
   * Hears each step as a command makes it or joins it, and as it is undone or redone, before the subscribers hear of the
   * change. An error it throws goes to `onListenerError`.
   */
  onStep?: (step: StepNews) => void
  /** The call under way, when the host groups one call's commands apart from the rest of its turn (`inBatch`). */
  batch?: () => symbol | undefined
  /**
   * Decides whether an invocation, an undo or a redo may run, before it runs: null lets it, a reason refuses it as
   * `denied`. The host's policy lives here, so a caller that skips the host's own checks is still stopped at the one
   * place every write passes.
   */
  authorize?: (invocation: Pick<Invocation, 'actor' | 'grant'>, command: Pick<CommandDef, 'id' | 'title' | 'effect'>) => string | null
  /**
   * Checks what a command leaves, before it is kept: null keeps it, a reason refuses it as `invalid_args`. The core takes
   * any JSON as params; the host knows what each type of node may hold, and every command, whoever runs it, passes here.
   * Undo and redo put back what was kept before, which is not checked again. A record they would leave with old values
   * beside someone else's later ones was never kept as such: it passes here too, and stays as it is when refused.
   * Only for that merge, `historyFrom` is the document before the undo or redo.
   */
  check?: (changes: readonly Change[], document: ProjectDocument, historyFrom?: ProjectDocument) => string | null
  /** Whether a value can still be restored, even verbatim: a file the record relied on may no longer be available. */
  canRestore?: (change: Change, writes: readonly Change[]) => boolean
  /** An input that takes just one line. Other inputs take one per distinct source port. */
  singleInput?: (node: NodeRecord, port: string) => boolean
  /**
   * What the values of a node are counted in, as the frames of a cut are at its rate; the same for every version of a
   * node without it. An undo or redo puts a step's old values beside later ones only where all are counted in the same:
   * a step that changed that, or was made before someone did, goes back whole or not at all.
   */
  basis?: (node: NodeRecord) => unknown
  /**
   * For a node whose type can say one thing in more than one way, as a caption in a cut starts on whatever clip is under
   * it: gives what a write replaced and what it left, which say things as the first of `versions` does, with the same said
   * the way the last does. The versions are the node from one write to the next, as only there what is said anew is told
   * from what is changed. An undo or redo then takes a value back that later writes only said anew.
   */
  restate?: (node: NodeRecord) => Restate<NodeRecord> | undefined
  /**
   * The params of `node` that hold prose, their keys joined with dots and the ids of items left out: `shots.action`. An
   * undo or redo takes a step's words out of such a text, or puts them back, beside what others wrote elsewhere in it; of
   * any other value the later write stands.
   */
  prose?: (node: NodeRecord) => readonly string[] | undefined
  /**
   * What `document` shows in the place of `node` whenever it does not hold it, as such a record; undefined when it would
   * show nothing there. Whoever stores such a record first changes what was shown and does not make it: undoing that
   * takes back their change, and the record itself only while nobody else has written it since.
   */
  shown?: (node: NodeRecord, document: ProjectDocument) => NodeRecord | undefined
  /**
   * Whether `node`, which a step of `maker` made and left as `made`, is to stay when the step is undone, for what it has got
   * since that no step holds, as the pictures of a run. The rest of the step goes back beside it. `beside` are the ids of
   * all the nodes the step made.
   */
  holds?: (node: NodeRecord, made: NodeRecord | undefined, maker: Actor, beside: ReadonlySet<string>) => boolean
}

/**
 * Undo and redo as `authorize` sees them. Taking back a step can delete what someone made (undoing an add, or redoing
 * a delete), so both count as destructive whatever the step was.
 */
const TRAVELS = {
  undo: { id: 'undo', title: '撤销', effect: 'destructive' },
  redo: { id: 'redo', title: '重做', effect: 'destructive' },
} as const

/** How many invocations with an id are remembered: hours of several people's typing, for a page that is long without a connection. */
const REMEMBERED = 10_000

/** A number that tells `text` from another, but for one time in four billion. */
function digest(text: string): number {
  let sum = 0
  for (let i = 0; i < text.length; i++) sum = Math.imul(sum, 31) + text.charCodeAt(i)
  return sum | 0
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
  /** The entries of turns still running, which their next command joins wherever they are in history. */
  readonly #open = new Set<HistoryEntry>()
  /** The turns the built-in agents are at work on, with whose each is and the steps that it is to have at its end (`goesWith`). */
  readonly #working = new Map<string, { actor: Actor; late: HistoryEntry[] }>()
  /** Those that are over, with whose each was and the revision it ended at. */
  readonly #over = new Map<string, { actor: Actor; rev: number }>()
  /** The steps whose person said that what they changed since stays, by which those are weighed from then on. */
  readonly #keeping = new WeakSet<HistoryEntry>()
  /** Independent calls of a turn can overlap; a revision range would include others' writes. */
  readonly #batches = new Map<symbol, Batch>()
  /**
   * The entries an undo or redo was made of, and those its refusal answered for. Whoever asked was told that something of
   * them stays, so one that cannot go back is passed over from then on. It stays in history, for its work is still there
   * for others' undos to ask about.
   */
  readonly #tried = new WeakSet<HistoryEntry>()
  /** The revision each record was last written at, by `table:id`; a record untouched since the document was loaded is absent. */
  readonly #written = new Map<string, number>()
  /**
   * By `table:id`, the newest write by anyone but `system`, then the newest by anyone else than its writer: between
   * them they hold the newest write by anyone but any one sender, which a stale write names (`Outcome.by`).
   */
  readonly #writers = new Map<string, [Writer] | [Writer, Writer]>()
  /** What the last invocations with an id that were run asked for and were answered, by their actor and that id, the oldest first. */
  readonly #answered = new Map<string, { asked: number; outcome: Outcome }>()
  /** The revision of the newest answer no longer kept. */
  #forgotten = 0
  /** The answers of `#step`, until something they rest on changes. */
  readonly #steps = new Map<string, Step>()
  readonly #rules: Rules

  constructor(commands: CommandDef[], options: BusOptions) {
    for (const command of commands) {
      if (this.#commands.has(command.id)) throw new Error(`command ${command.id} is registered twice`)
      this.#commands.set(command.id, command)
    }
    this.#options = options
    const prose = (record: AnyRecord) => ('params' in record ? options.prose?.(record)?.map((field) => `params.${field}`) : undefined)
    this.#rules = {
      check: (changes, document) => options.check?.(changes, document, this.#doc) ?? null,
      ...(options.canRestore && { canRestore: options.canRestore }),
      occupied: ({ nodes, edges }, { id, from, to }) => {
        const target = nodes[to.node]
        const single = target && options.singleInput?.(target, to.port)
        return Object.values(edges).find(
          (e) =>
            e.id !== id &&
            e.to.node === to.node &&
            e.to.port === to.port &&
            (single || (e.from.node === from.node && e.from.port === from.port)),
        )
      },
      basis: (record) => ('params' in record ? options.basis?.(record) : undefined),
      restate: (record) => ('params' in record ? (options.restate?.(record) as Restate | undefined) : undefined),
      prose,
      texts: new Texts(prose),
      shown: (record, document) => ('params' in record ? options.shown?.(record, document) : undefined),
    }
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
    return this.undoLabelOf(undefined)
  }

  get redoLabel(): string | undefined {
    return this.redoLabelOf(undefined)
  }

  /** The label of the step an undo of `target` (`undoByActor`, `undoByAccount`, or with none `undo`) would take back, if any. */
  undoLabelOf(target: UndoTarget | undefined): string | undefined {
    const next = this.#step('undo', target)
    return next && labelOf(next)
  }

  /**
   * The revision of the newest write of the step `undoLabelOf(target)` names, if any: it tells that step from another of
   * the same label, as a page tells whether the step its command made at that revision is still the one undo takes back.
   */
  undoRevOf(target: UndoTarget | undefined): number | undefined {
    const next = this.#step('undo', target)
    return next && lastOf(next.entry)
  }

  /** The label of the step a redo of `target` would bring back, if any. */
  redoLabelOf(target: UndoTarget | undefined): string | undefined {
    const next = this.#step('redo', target)
    return next && labelOf(next)
  }

  /** The revision at which the step `redoLabelOf(target)` names was last taken back, if any, as `undoRevOf` has it of an undo. */
  redoRevOf(target: UndoTarget | undefined): number | undefined {
    const next = this.#step('redo', target)
    return next && lastOf(next.entry)
  }

  /**
   * The nodes that the step `undoLabelOf(target)` or `redoLabelOf(target)` names wrote, or drew or took a line to, for a page
   * that shows only some of them.
   */
  nodesOf(way: 'undo' | 'redo', target: UndoTarget | undefined): string[] {
    const changes = this.#step(way, target)?.changes ?? []
    const written = ({ table, id, before, after }: Change) =>
      table === 'nodes' ? [id] : [before, after].flatMap((line) => (line && 'to' in line ? [line.to.node] : []))
    return [...new Set(changes.flatMap(written))]
  }

  /** The document as that step would leave it, taken back or done again now. */
  documentAfter(way: 'undo' | 'redo', target: UndoTarget | undefined): ProjectDocument {
    const next = this.#step(way, target)
    return next ? this.#taking(directionOf(way, next), next).forced.doc : this.#doc
  }

  /**
   * The revision at which `table`'s record `id` was last written, by anyone, undo and redo too; 0 when it has not been
   * since the document was loaded. A sender checks with it a record it relies on but does not change.
   */
  writtenAt(table: Table, id: string): number {
    return this.#written.get(`${table}:${id}`) ?? 0
  }

  subscribe(listener: (broadcast: Broadcast) => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  execute(invocation: Invocation): Outcome {
    const { actor, id, command, args, baseRev = Infinity } = invocation
    if (id === undefined) return this.#run(invocation)
    const [key, asked] = [JSON.stringify([actor, id]), digest(JSON.stringify([command, args]))]
    const answered = this.#answered.get(key)
    if (answered) return answered.asked === asked ? answered.outcome : this.#fail('invalid_args', `${id} was another invocation`)
    if (baseRev < this.#forgotten) return this.#fail('forgotten', `nobody knows any more whether ${id} was run`)
    const outcome = this.#run(invocation)
    if (outcome.ok) this.#answered.set(key, { asked, outcome })
    const [oldest] = this.#answered
    if (oldest && this.#answered.size > REMEMBERED) {
      this.#forgotten = oldest[1].outcome.rev
      this.#answered.delete(oldest[0])
    }
    return outcome
  }

  #named({ actor, id, command, args }: Invocation): string | undefined {
    return id === undefined ? undefined : this.#options.idFor?.(JSON.stringify([actor, id, command, args]))
  }

  /** Checks a draft against the current document, without spending a grant, assigning real ids or making a step. */
  preview(
    invocation: Invocation,
    sequence?: { document: ProjectDocument; newId: () => string },
  ): { ok: true; result: unknown; changes: Change[]; rev: number } | Failure {
    // A sequence owns its ids because later commands can still reference a deleted record.
    const draft = { changes: [] as Change[], document: sequence?.document ?? this.#doc, newId: sequence?.newId ?? previewIds(this.#doc) }
    const outcome = this.#run(invocation, draft)
    if (sequence && outcome.ok) sequence.document = draft.document
    return outcome.ok ? { ...outcome, changes: draft.changes } : outcome
  }

  #run(invocation: Invocation, draft?: { changes: Change[]; document: ProjectDocument; newId: () => string }): Outcome {
    const command = this.#commands.get(invocation.command)
    if (!command) return this.#fail('unknown_command', `no command ${invocation.command}`)
    const parsed = command.args.safeParse(invocation.args)
    if (!parsed.success) return this.#fail('invalid_args', parsed.error.message)
    const { baseRev } = invocation
    // A revision the document never reached comes from another document, e.g. the project open before this one. It is
    // refused before authorize, which may use up a grant on a write that cannot happen.
    if (command.effect !== 'read' && baseRev !== undefined && baseRev > this.#rev) return this.#staleOutcome(baseRev)
    const reason = draft ? null : (this.#options.authorize?.(invocation, command) ?? null)
    if (reason !== null) return this.#fail('denied', reason)
    const before = draft?.document ?? this.#doc
    const tx = new Transaction(before, draft?.newId ?? this.#options.newId)
    let result: unknown
    let changes: Change[]
    try {
      // A copy, so the caller keeps no handle on what ends up in the document.
      result = command.run(tx, jsonCopy(parsed.data), { ...invocation, named: () => this.#named(invocation) })
      changes = tx.changes()
      for (const { after } of changes) {
        // A copied node can bring all its old lines. On an existing one, only a line removed in this transaction makes room.
        if (!after || !('from' in after) || !before.nodes[after.to.node]) continue
        const taken = this.#rules.occupied(tx.document, after)
        if (taken) throw new CommandError(`this input is already connected by edge ${taken.id}`, taken.id)
      }
    } catch (error) {
      if (!(error instanceof CommandError)) throw error
      if (error.edge !== undefined && baseRev !== undefined && this.writtenAt('edges', error.edge) > baseRev)
        return this.#staleOutcome(baseRev, this.writerBut(invocation.actor, 'edges', error.edge, baseRev))
      return this.#fail('failed', error.message)
    }
    if (changes.length > 0) {
      if (command.effect === 'read') throw new Error(`read command ${command.id} changed the document`)
      if (baseRev !== undefined && changes.some((c) => (this.#written.get(`${c.table}:${c.id}`) ?? 0) > baseRev))
        return this.#staleOutcome(baseRev, this.#writerSince(changes, baseRev, invocation.actor))
      const unseen = invocation.unseen?.(changes) ?? null
      if (unseen !== null) return this.#fail('stale', unseen)
      const problem = this.#options.check?.(changes, tx.document) ?? null
      if (problem !== null) return this.#fail('invalid_args', problem)
      if (draft) {
        draft.changes = changes
        draft.document = tx.document
        return { ok: true, result, rev: this.#rev }
      }
      let step: StepNews | undefined
      if (invocation.actor !== 'system') {
        const entry = this.#record({
          id: this.#rev + 1,
          actor: invocation.actor,
          label: invocation.turnLabel ?? command.label?.(parsed.data, this.#doc) ?? command.title,
          changes: written(changes, this.#rev + 1, (change) => this.#shownFor(change, this.#doc)),
          ...turnOf(invocation),
          ...(invocation.account === undefined ? {} : { account: invocation.account }),
        })
        step = { ...entry, kind: 'done', changes }
      }
      this.#commit(tx.document, invocation.actor, command.id, changes, step)
    }
    return { ok: true, result, rev: this.#rev }
  }

  /**
   * The owner's undo: takes back the latest step that still has an effect, except another person's at a page
   * (`user:<id>`) and an external agent's. Another person takes back their own (`undoByActor`), and an external agent's work
   * goes back by name (`undoTurn`, `undoParts`), so the owner's undo never quietly removes what someone else just did. A turn
   * of the built-in agent is one step among the owner's, all of it, while the agent is not at work (`startTurn`). Having
   * taken an agent's step back by name is a step of the person's who did: their undo brings it back.
   */
  undo(travel: Travel, edited?: Edited): Outcome {
    return this.#travel(travel, 'undo', undefined, undefined, edited)
  }

  /** The owner's redo: brings back what the owner's undo took back last. */
  redo(travel: Travel): Outcome {
    return this.#travel(travel, 'redo', undefined)
  }

  /** Takes back the newest step of `turn` and leaves the steps made after it, so other actors' later edits survive. */
  undoTurn(turn: string, travel: Travel): Outcome {
    return this.#travel(travel, 'undo', { turn })
  }

  /** Takes back the newest step `actor` made and leaves the steps others made after it. */
  undoByActor(actor: Actor, travel: Travel): Outcome {
    return this.#travel(travel, 'undo', { actor })
  }

  /** Brings back the newest undone step `actor` made and leaves the other undone steps to redo. */
  redoByActor(actor: Actor, travel: Travel): Outcome {
    return this.#travel(travel, 'redo', { actor })
  }

  /** Takes back the newest step kept under `account`, of those the owner's undo takes where there is one person alone. */
  undoByAccount(account: string, travel: Travel, edited?: Edited): Outcome {
    return this.#travel(travel, 'undo', { account }, undefined, edited)
  }

  /** Brings back the newest undone step kept under `account` and leaves the other undone steps to redo. */
  redoByAccount(account: string, travel: Travel): Outcome {
    return this.#travel(travel, 'redo', { account })
  }

  /** Takes back `parts` of the history wherever they are in it, as one step that one undo or redo brings back, and leaves the rest. */
  undoParts(parts: UndoParts, travel: Omit<Travel, 'step'>, edited?: Edited, beside?: Beside): Outcome {
    const { changes, ...step } = beside ?? {}
    const alone = changes?.(this.#doc).length && 'turn' in step ? { ...step, id: this.#rev + 1, changes: [] } : undefined
    const next = this.#parts(parts) ?? (alone && { entry: alone, changes: [] })
    return this.#travel(travel, 'undo', undefined, { next, edited, beside: changes })
  }

  /** A single undo step of `actor`, still in its turn. The host returns its mark from `batch` while doing its work. */
  async inBatch<T>(actor: Actor, work: (mark: symbol) => Promise<T>): Promise<T> {
    const mark = Symbol()
    this.#batches.set(mark, { actor })
    try {
      return await work(mark)
    } finally {
      this.#batches.delete(mark)
    }
  }

  #batch(actor: Actor): Batch | undefined {
    const mark = this.#options.batch?.()
    const batch = mark && this.#batches.get(mark)
    return batch?.actor === actor ? batch : undefined
  }

  /** Discards this call's step only. Unlike undoing a finished step, it leaves no redo and ends no other open turn. */
  rollback(mark: symbol, travel: Pick<Travel, 'actor' | 'grant'>): { ok: true; changes: Change[]; rev: number; held: string[] } | Failure {
    const batch = this.#batches.get(mark)
    if (!batch || batch.actor !== travel.actor) return this.#fail('denied', 'not an active batch of this actor')
    const reason = this.#options.authorize?.(travel, TRAVELS.undo) ?? null
    if (reason !== null) return this.#fail('denied', reason)
    let step = batch.step
    delete batch.step
    if (batch.displaced) {
      for (const { at, entry } of batch.displaced) this.#redo.splice(at, 0, entry)
      delete batch.displaced
      this.#steps.clear()
    }
    if (!batch.moves?.length) return { ok: true, ...this.#discard(step, travel.actor), rev: this.#rev }

    // Reverse the exact moves, not the latest steps: even this same actor and turn may have written in another call.
    // Reversing a redo can recreate the very entry an earlier undo made, now known by a newer revision.
    const restored = new Map<HistoryEntry, HistoryEntry>()
    const changes: Change[] = []
    const held = new Set<string>()
    for (;;) {
      if (step) {
        const discarded = this.#discard(restored.get(step) ?? step, travel.actor)
        for (const change of discarded.changes) changes.push(change)
        for (const id of discarded.held) held.add(id)
      }
      const move = batch.moves.pop()
      if (!move) break
      step = move.before
      const entry = restored.get(move.moved) ?? move.moved
      if (!entry.changes.length) continue
      const inverse = move.command === 'undo' ? 'redo' : 'undo'
      const back: Returning = { at: move.at, changes, held }
      this.#move({ actor: travel.actor }, inverse, undefined, { next: { entry, changes: entry.changes }, edited: 'keep', back })
      if (!back.entry) continue
      restored.set(move.original, back.entry)
      // A selective undo may have combined this call's edits with older steps of its task. The combined step now
      // stands for those other steps only; the call's own writes are discarded separately, field by field.
      const batchId = step?.id
      if (batchId !== undefined && back.entry.also?.length && idsOf(back.entry).includes(batchId)) {
        const [first, ...also] = idsOf(back.entry).filter((id) => id !== batchId)
        back.entry.id = first!
        if (also.length) back.entry.also = also
        else delete back.entry.also
      }
    }
    return { ok: true, changes: compact(changes), held: [...held], rev: this.#rev }
  }

  #discard(entry: HistoryEntry | undefined, actor: Actor): { changes: Change[]; held: string[] } {
    if (!entry?.changes.length) return { changes: [], held: [] }
    const { doc, applied, conflicts, taken, words, blocked } = this.#taking('undo', { entry, changes: entry.changes }, 'keep')
    if (blocked && entry.changes.every(blocked.keeps)) return { changes: [], held: [...blocked.nodes] }
    for (const { words: text, went } of words) text.take(went, this.#rev + 1)
    rebase(this.#undo, taken, words, this.#rules)
    // An ordinary undo leaves overwritten fields in the step until they become visible again. A failed call must
    // also disappear from what a later edit replaced, or undoing that edit would bring the failure back.
    const hidden = entry.changes
      .toReversed()
      .flatMap((write) => (write.before && write.after && !blocked?.keeps(write) ? [{ write, from: write.after, to: write.before }] : []))
    if (hidden.length) rebase(this.#undo, hidden, [], this.#rules)
    // A line that could not be rolled back is still the caller's edit, undoable once the competing line leaves.
    this.#undo = this.#undo.filter((other) => {
      if (other.id === entry.id) {
        if (!blocked) return false
        other.changes = deepFreeze(other.changes.filter(blocked.keeps))
      }
      return other.changes.length > 0
    })
    for (const open of this.#open) if (!open.changes.length) this.#open.delete(open)
    this.#steps.clear()
    const rest = release(doc, taken, this.#undo, this.#redo, this.#rules.shown)
    const changes = rest.released.length ? compact([...applied, ...rest.released]) : applied
    const held = conflicts.flatMap(({ table, id, kind }) => (kind === 'held' && table === 'nodes' ? [id] : []))
    if (blocked) for (const id of blocked.nodes) if (!held.includes(id)) held.push(id)
    this.#commit(rest.doc, actor, 'undo', changes, {
      id: entry.id,
      actor,
      label: entry.label,
      kind: 'undo',
      changes,
      ...turnOf(entry),
      ...(entry.account === undefined ? {} : { account: entry.account }),
      ...(held.length ? { kept: held } : {}),
    })
    return { changes, held }
  }

  /** Who last wrote record `id` after revision `since` but for `sender` and the app itself (`system`). */
  writerBut(sender: Actor, table: Table, id: string, since: number): Actor | undefined {
    return this.#writers.get(`${table}:${id}`)?.find(({ actor, rev }) => actor !== sender && rev > since)?.actor
  }

  /** The steps of `turn` in the undo history, by their ids: several when an undo or redo came between its commands. */
  stepsOf(turn: string): number[] {
    return this.#undo.flatMap((entry) => (entry.turn === turn ? idsOf(entry) : []))
  }

  /** What the travel of `target` would take back and which later writes it meets; null if nothing. */
  undoPreview(target?: UndoTarget | UndoParts, command: 'undo' | 'redo' = 'undo'): UndoPreview | null {
    const next = target && 'steps' in target ? this.#parts(target) : this.#next(command, target)
    if (!next) return null
    const { conflicts } = this.#taking(directionOf(command, next), next)
    const isAgents = !next.restores && !(target && 'steps' in target) && !matches(next.entry, target)
    return { label: labelOf(next), conflicts, ...(next.restores ? {} : turnOf(next.entry)), ...(isAgents ? { agent: true as const } : {}) }
  }

  /** What `parts` wrote that still stands in the undo history, oldest first. */
  partsChanges(parts: UndoParts): readonly Change[] {
    return this.#parts(parts)?.changes ?? []
  }

  /** The accounts the steps `ids` are kept under, for the host to say who may take them back. */
  accountsOf(ids: readonly number[]): (string | undefined)[] {
    return this.#undo.filter((entry) => idsOf(entry).some((id) => ids.includes(id))).map(({ account }) => account)
  }

  #parts({ steps, nodes }: UndoParts): Next | undefined {
    const entries = this.#undo.filter((entry) => idsOf(entry).some((id) => steps.includes(id)))
    const newest = entries.at(-1)
    if (!newest) return undefined
    const all = entries.flatMap(({ changes }) => changes).sort((a, b) => a.rev - b.rev)
    const whole = new Set(all.flatMap(({ table, id, before, after }) => (table === 'nodes' && !(before && after) ? [id] : [])))
    const of = ({ table, id, before, after }: Change) => {
      if (!nodes) return true
      if (table === 'nodes') return nodes.includes(id)
      const line = after ?? before
      if (!line || !('from' in line)) return false
      return nodes.includes(line.to.node) || (whole.has(line.from.node) && nodes.includes(line.from.node))
    }
    const also = entries.flatMap(idsOf).filter((id) => id !== newest.id)
    const { also: _, nodes: _nodes, by: _by, ...entry } = newest
    return { entry: { ...entry, ...(also.length ? { also } : {}), ...(nodes ? { nodes } : {}) }, changes: all.filter(of) }
  }

  /**
   * The rules an undo of `changes`, made by `actor`, goes by: a node of theirs the host will not have deleted stays, with
   * the lines they drew to it, and so does what is in `kept`. Where only some nodes are taken back, a line from one that
   * stays to one that is left alone stays too.
   */
  #holding({ entry: { actor, nodes }, changes }: Next, kept: ReadonlySet<string> = new Set()): Rules {
    const { holds } = this.#options
    const made = new Map(changes.flatMap(({ table, id, before, after }) => (table === 'nodes' && !before && after ? [[id, after]] : [])))
    const beside = new Set(made.keys())
    const stays = (node: NodeRecord | undefined) => {
      const first = node && made.get(node.id)
      return !!first && (kept.has(node.id) || !!holds?.(node, first as NodeRecord, actor, beside))
    }
    const staysOn = ({ id, from, to }: EdgeRecord) =>
      kept.has(id) || stays(this.#doc.nodes[to.node]) || (!!nodes && !nodes.includes(to.node) && stays(this.#doc.nodes[from.node]))
    return { ...this.#rules, holds: (record) => ('from' in record ? staysOn(record) : stays(record)) }
  }

  /**
   * What undoing or redoing `next` would change now, beside what others wrote since, which `edited` says what becomes of.
   * Both what is offered and what is then done are this, so that nothing is offered that does nothing.
   */
  #taking(command: 'undo' | 'redo', next: Next, edited?: Edited): Reverted & { forced: Replaced } {
    const rules =
      command === 'redo' && edited !== 'keep' ? this.#rules : this.#holding(next, edited === 'keep' ? this.#editedSince(next) : undefined)
    const reverted = revert(this.#doc, next.changes, this.#writes(), rules)
    const { blocked } = reverted
    const changes = blocked && edited === 'replace' ? next.changes.filter((write) => !blocked.keeps(write)) : next.changes
    const forced = replace(reverted.doc, changes, edited === 'replace' ? reverted.conflicts : [], rules)
    const asBefore = next.restores === false && !blocked ? this.#asBefore(next.entry, forced.doc) : []
    for (const { table, id, after } of asBefore) forced.doc = withRecord(forced.doc, table, id, after)
    forced.applied.push(...asBefore)
    return { ...reverted, outcome: forced.applied.length ? 'done' : reverted.outcome, forced }
  }

  /**
   * What is left to change in `doc` for the records `entry` edited to be as they were before its person undid having taken
   * it back. None where one was written since. A text many have written over tells no two undos the same of itself.
   */
  #asBefore({ by }: HistoryEntry, doc: ProjectDocument): Change[] {
    const back = by?.back ?? []
    if (!back.every(({ table, id, after }) => equal(this.#doc[table][id], after))) return []
    return back.flatMap(({ table, id, before, after }) => {
      const now = doc[table][id]
      if (!before || !after || !now || equal(now, before) || ('from' in before && this.#rules.occupied(doc, before))) return []
      const change = { table, id, before: now, after: before }
      return this.#rules.canRestore?.(change, [{ table, id, before, after }]) === false ? [] : [change]
    })
  }

  /** What an undo of `next` would delete that someone has edited since, or drawn a line to. */
  #editedSince(next: Next): Set<string> {
    const { conflicts } = revert(this.#doc, next.changes, this.#writes(), this.#holding(next))
    return new Set(
      conflicts.flatMap(({ table, id, kind }) => {
        const line = table === 'edges' ? this.#doc.edges[id] : undefined
        return kind === 'removes-edited' ? [id, ...(line ? [line.from.node, line.to.node] : [])] : []
      }),
    )
  }

  /**
   * What `turn`'s steps still in the undo history wrote, oldest first. A turn can be several steps when an undo or redo
   * came between its commands; what was undone of them is left out, since nothing of that stands.
   */
  turnChanges(turn: string): readonly Change[] {
    return this.#undo.flatMap((entry) => (entry.turn === turn ? entry.changes : [])).sort((a, b) => a.rev - b.rev)
  }

  /**
   * The built-in agent `actor` is at work on `turn`. Once that is over (`endTurn`) the turn is a step of the person's it is
   * kept under, or with no account the owner's. While the agent works none of its turns is: the turn under way may build on
   * those before it.
   */
  startTurn(turn: string, actor: Actor): void {
    this.#working.set(turn, { actor, late: [] })
    this.#steps.clear()
  }

  /** Ends `turn`, whose step is called `label` from now on, where given: its next command starts a step of its own. */
  endTurn(turn: string, label?: string): void {
    for (const entry of this.#open) if (entry.turn === turn) this.#open.delete(entry)
    const begun = this.#working.get(turn)
    if (begun) {
      this.#working.delete(turn)
      this.#over.set(turn, { actor: begun.actor, rev: this.#rev })
      this.#undo.push(...begun.late)
    }
    this.nameTurn(turn, label)
  }

  /** Names the finished agent turns still in undo history in one pass. A split turn gets one name for all its pieces. */
  nameTurns(name: (turn: string, changes: readonly Change[]) => string | undefined): void {
    if (!this.#over.size) return
    const turns = Map.groupBy(this.#undo, ({ turn }) => (turn !== undefined && this.#over.has(turn) ? turn : undefined))
    for (const [turn, pieces] of turns) {
      if (turn === undefined) continue
      const changes = pieces.flatMap((piece) => piece.changes).sort((a, b) => a.rev - b.rev)
      const label = name(turn, changes)
      if (label !== undefined) for (const piece of pieces) piece.label = label
    }
    this.#steps.clear()
  }

  /** Has the step of `turn` be called `label` from now on, where given; what was undone of it keeps the name of what a redo brings. */
  nameTurn(turn: string, label: string | undefined): void {
    if (label !== undefined) for (const entry of this.#undo) if (entry.turn === turn) entry.label = label
    this.#steps.clear()
  }

  /**
   * Has `change`, which the last commit made for the built-in agent's `turn` though no command of its, go back with that
   * turn, and answers the step's id; undefined for a turn of anyone else's. It stands where the turn ended, also when the
   * change came later, so the turn does not pass what its person did since.
   */
  goesWith(turn: string, change: Change, { label, account }: Pick<HistoryEntry, 'label' | 'account'>): number | undefined {
    const [working, over] = [this.#working.get(turn), this.#over.get(turn)]
    const actor = (working ?? over)?.actor
    if (actor === undefined) return undefined
    const id = this.#rev
    const changes = written([change], id, () => undefined)
    const entry: HistoryEntry = { id, actor, label, turn, ...(account === undefined ? {} : { account }), changes }
    if (working) working.late.push(entry)
    else if (over) this.#undo.splice(this.#undo.findLastIndex((step) => lastOf(step) <= over.rev) + 1, 0, entry)
    this.#steps.clear()
    return id
  }

  /** Whether `target` takes the step; `atWork` counts a turn of the built-in agent also while that works on another. */
  #isOf(entry: HistoryEntry, target: UndoTarget | undefined, atWork = false): boolean {
    if (matches(entry, target)) return true
    const { actor, account, turn } = entry
    if (!actor.startsWith('agent:') || turn === undefined || !this.#over.has(turn)) return false
    if (target && !('account' in target && target.account === account)) return false
    return atWork || ![...this.#working.values()].some((turn) => turn.actor === actor)
  }

  /** With `part`, an undo takes that and not the step `target` says. */
  #travel(travel: Travel, asked: 'undo' | 'redo', target: UndoTarget | undefined, part?: Part, answer?: Edited): Outcome {
    if (this.#stale(travel.baseRev)) return this.#staleOutcome(travel.baseRev)
    const reason = this.#options.authorize?.(travel, TRAVELS[asked]) ?? null
    if (reason !== null) return this.#fail('denied', reason)
    return this.#move(travel, asked, target, part, answer)
  }

  /** The authorized travel, or the inverse of one logged by a rollback which has itself passed authorization. */
  #move(travel: Travel, asked: 'undo' | 'redo', target: UndoTarget | undefined, part?: Part, answer?: Edited): Outcome {
    const { actor, account, step } = travel
    const next = part ? part.next : this.#next(asked, target)
    if (!next) return this.#fail(asked === 'undo' ? 'nothing_to_undo' : 'nothing_to_redo', `nothing to ${asked}`)
    const { entry, changes, restores } = next
    const command = directionOf(asked, next)
    const [from, to] = command === 'undo' ? [this.#undo, this.#redo] : [this.#redo, this.#undo]
    const last = lastOf(entry)
    if (step !== undefined && last !== step) return this.#fail('other_step', `the step to ${asked} last wrote at ${last}, not ${step}`)
    this.#steps.clear()
    const pieces = part ? [] : piecesOf(entry, from)
    for (const piece of pieces) {
      this.#tried.add(piece)
      if (answer === 'keep') this.#keeping.add(piece)
    }
    const was = this.#doc
    const edited = part ? part.edited : (answer ?? this.#answerFor(next))
    const { outcome, conflicts, taken, words: spoken, forced, ...reverted } = this.#taking(command, next, edited)
    const more = part?.beside?.(forced.doc) ?? []
    const doc = more.reduce((now, { table, id, after }) => withRecord(now, table, id, after && deepFreeze(after)), forced.doc)
    const added = [...forced.applied, ...more]
    const applied = added.length ? compact([...reverted.applied, ...added]) : reverted.applied
    const held = conflicts.flatMap(({ table, id, kind }) => (kind === 'held' && table === 'nodes' ? [id] : []))
    const holding = held.length ? { held } : {}
    const back = part?.back
    if (back) {
      for (const { table, id } of conflicts) if (table === 'nodes') back.held.add(id)
      if (reverted.blocked) for (const id of reverted.blocked.nodes) back.held.add(id)
    }
    if (part && !applied.length)
      return { ...this.#fail('conflict', `nothing of ${entry.label} goes back`), label: labelOf(next), ...holding }
    if (outcome === 'conflict' && !part) {
      const met = new Set(conflicts.map(({ table, id }) => `${table}:${id}`))
      // It answers for the steps before that meet no more than it did, as one's five trims before someone's change of rate do.
      for (const older of from.slice(0, from.indexOf(pieces[0] ?? entry)).reverse()) {
        if (restores !== undefined || !this.#isOf(older, target)) continue
        const same = this.#taking(command, { entry: older, changes: older.changes })
        if (same.outcome === 'done' || same.conflicts.some(({ table, id }) => !met.has(`${table}:${id}`))) break
        if (same.outcome === 'conflict') this.#tried.add(older)
      }
      this.#commit(was, actor, asked, [])
      return { ...this.#fail('conflict', `${asked} of ${entry.label} does not go with later writes`), label: labelOf(next), ...holding }
    }
    const batch = back ? undefined : this.#batch(actor)
    const at = batch ? from.findLastIndex((one) => one.id === entry.id) : -1
    const original = from[at] ?? entry
    // An undo of parts can leave only a slice of the open step, or join it to another. Keep its own immutable writes.
    const open = batch?.step
    const before = open && part && idsOf(entry).includes(open.id) ? { ...open } : open
    // A turn's step sits above steps that overwrote its older writes, and a selective undo skips newer steps: either
    // way, undoing those steps later must put back what was there before this one, not this one's values.
    for (const { key, words, went } of spoken) if (!forced.revs.has(key)) words.take(went, this.#rev + 1)
    // Of what a redo wrote the step's words were not told from others' (`Write.edited`), yet they are taken back all the same.
    const whole = new Map(forced.revs)
    for (const { write } of taken) if (write.edited && !whole.has(keyOf(write))) whole.set(keyOf(write), new Set([write.rev]))
    for (const [key, revs] of whole) for (const words of this.#rules.texts.all(key)) words.take(words.made(revs), this.#rev + 1)
    const steps = command === 'undo' ? from : from.filter((step) => step.changes.some((write) => changes.includes(write)))
    const carried = rebase(steps, [...taken, ...forced.taken], spoken, this.#rules)
    for (const step of forced.revs.size ? from : [])
      step.changes = step.changes.filter((write) => !forced.revs.get(keyOf(write))?.has(write.rev))
    // What others have written over stays in history as the rest of the step, for when they take that back.
    for (const empty of from.filter(({ changes }) => changes.length === 0)) from.splice(from.indexOf(empty), 1)
    // Only a redo stores a record first: what an undo stores was removed, and its redo removes it again.
    const shown = (change: Change) => (command === 'redo' ? this.#shownFor(change, was) : undefined)
    // The step keeps its turn, so the turn can still be undone by name after a redo.
    const made = written(applied, this.#rev + 1, shown)
    const lost = [...conflicts.filter(({ kind }) => kind === 'removes-edited'), ...forced.applied]
    const isNamed = !!part || (!!target && 'turn' in target)
    const taker: TakenBack = { actor, ...(account === undefined ? {} : { account }), ...(edited ? { edited } : {}) }
    const by =
      restores === undefined
        ? isNamed && isAgent(entry.actor) && !isAgent(actor)
          ? taker
          : undefined
        : entry.by && { ...entry.by, back: applied }
    const { by: _, carried: _carried, ...plain } = entry
    // What is left of it in history is not taken back once more by the next redo.
    if (restores === false) delete entry.by
    const rev = this.#rev + 1
    const again: HistoryEntry = { ...plain, ...(by ? { by } : {}), at: rev, changes: [] }
    if (batch) {
      batch.moves ??= []
      batch.moves.push({ command, at, original, moved: again, before })
      delete batch.step
    }
    if (back) {
      back.entry = again
      // A run's chosen picture alone can be taken back without an earlier step of its own.
      if (back.at >= 0) to.splice(back.at, 0, again)
    } else to.push(again)
    if (command === 'undo') {
      again.changes = telling(made, changes, new Set(lost.map(keyOf)))
      if (carried.length) again.carried = carried
    } else {
      again.changes = parted(made, changes)
      restore(to, again, entry.carried ?? [], doc)
    }
    const rest = release(doc, taken, this.#undo, this.#redo, this.#rules.shown)
    // A normal travel ends every turn. Restoring a failed call must leave other calls that began since open.
    if (!back) this.#open.clear()
    else for (const step of this.#open) if (!step.changes.length) this.#open.delete(step)
    const { id, label, also, nodes: of } = entry
    const replaced = new Set(forced.applied.map(keyOf))
    const kept = conflicts.flatMap((c) =>
      c.kind === 'kept' && c.table === 'nodes' && rest.doc.nodes[c.id] && !replaced.has(keyOf(c)) ? [c.id] : [],
    )
    const committed = compact([...applied, ...rest.released])
    if (back) for (const change of committed) back.changes.push(change)
    this.#commit(rest.doc, actor, asked, committed, {
      id,
      ...(also ? { also } : {}),
      ...(of ? { nodes: of } : {}),
      ...(command === 'undo' && kept.length ? { kept } : {}),
      label,
      kind: command,
      actor,
      changes: applied,
    })
    const nodes = applied.flatMap((change) => (change.table === 'nodes' ? change.id : []))
    const result: Undone = {
      label,
      rev,
      ...(restores ? { restored: true as const } : {}),
      kept: conflicts.filter((c) => c.kind === 'kept').length,
      // An undo goes through the step from its end.
      nodes: command === 'undo' ? nodes.reverse() : nodes,
      ...holding,
    }
    return { ok: true, result, rev: this.#rev }
  }

  /**
   * The step a travel of `target` would take, or say it cannot: the newest of which something can go back, or
   * of which nobody was told yet that nothing can. Those it passes over stay in history: they can go back once the writes
   * over them are undone. One that came to nothing without meeting anyone goes with the step before it instead, as a
   * correction of words that others took out since would keep those it corrected from going; but not one that made what
   * someone has deleted, which is there again once that is undone. `records` is given the keys of the records that decided it.
   */
  #next(command: 'undo' | 'redo', target: UndoTarget | undefined, records?: Set<string>): Next | undefined {
    let nil: HistoryEntry['changes'] = []
    for (const { entry: one, restores } of this.#ofTarget(command, target)) {
      const entry = command === 'undo' && restores === undefined && !matches(one, target) ? this.#wholeTurn(one) : one
      // A rewire depends on the nodes and inputs at both ends of its move.
      if (records)
        for (const write of entry.changes) {
          for (const key of touches(write)) records.add(key)
          if (write.before && 'from' in write.before) {
            records.add(`nodes:${write.before.from.node}`)
            records.add(`nodes:${write.before.to.node}`)
          }
        }
      const changes = [...entry.changes, ...(restores === undefined ? nil : [])].sort((a, b) => a.rev - b.rev)
      const next: Next = { entry, changes, ...(restores === undefined ? {} : { restores }) }
      const { outcome, conflicts } = this.#taking(directionOf(command, next), next, this.#answerFor(next))
      if (outcome === 'done' || (outcome === 'conflict' && !this.#tried.has(one))) return next
      if (conflicts.length === 0 && restores === undefined && entry.changes.every(({ table, id }) => this.#doc[table][id])) nil = changes
    }
    return undefined
  }

  /**
   * The steps `target` may undo or redo, the newest first: those made or undone, and in their places among them the
   * agents' steps it took back, to undo, or brought back again, to redo (`HistoryEntry.by`).
   */
  #ofTarget(command: 'undo' | 'redo', target: UndoTarget | undefined): Pick<Next, 'entry' | 'restores'>[] {
    const [own, others] = command === 'undo' ? [this.#undo, this.#redo] : [this.#redo, this.#undo]
    const steps: Pick<Next, 'entry' | 'restores'>[] = own.flatMap((entry) =>
      this.#isOf(entry, target) && !(command === 'redo' && entry.by) ? [{ entry }] : [],
    )
    steps.reverse()
    if (target && 'turn' in target) return steps
    for (const entry of others) {
      if (!entry.by || !matches(entry.by, target)) continue
      const at = steps.findIndex((step) => lastOf(step.entry) < lastOf(entry))
      steps.splice(at < 0 ? steps.length : at, 0, { entry, restores: command === 'undo' })
    }
    return steps
  }

  /** All of the turn of `entry`, which is in pieces where its person undid or redid something while the agent worked. */
  #wholeTurn(entry: HistoryEntry): HistoryEntry {
    const pieces = this.#undo.filter(({ turn }) => turn === entry.turn)
    if (pieces.length < 2) return entry
    const changes = pieces.flatMap((piece) => piece.changes).sort((a, b) => a.rev - b.rev)
    const also = [...new Set(pieces.flatMap(idsOf))].filter((id) => id !== entry.id)
    return { ...entry, also, at: lastOf(entry), changes }
  }

  /** What the person said should become of later changes, of those that `next` would take back or has before. */
  #answerFor(next: Next): Edited | undefined {
    return piecesOf(next.entry, this.#undo).some((piece) => this.#keeping.has(piece)) ? 'keep' : this.#editedAgain(next)
  }

  /**
   * What the person said should become of later changes as they first took back `next`, which a redo is about to take back
   * again. Changes anyone else has made since then stay: they were not asked of those.
   */
  #editedAgain(next: Next): Edited | undefined {
    const { by } = next.entry
    if (next.restores !== false || !by) return undefined
    const { conflicts } = this.#taking('undo', next)
    const isAsAsked = conflicts.every(({ table, id }) => !this.writerBut(by.actor, table, id, lastOf(next.entry)))
    return isAsAsked ? by.edited : 'keep'
  }

  /**
   * What `#next` finds. Every open page asks after every write, and most writes are to records that did not decide the
   * answer, so it is kept until one of those is written or the target's steps change.
   */
  #step(command: 'undo' | 'redo', target: UndoTarget | undefined): Next | undefined {
    const key = JSON.stringify([command, target])
    const known = this.#steps.get(key)
    if (known) return known.next
    const records = new Set<string>()
    const next = this.#next(command, target, records)
    this.#steps.set(key, { command, target, next, records })
    return next
  }

  /**
   * Finds the writes the undo history holds to a record, each record's once. Commands from `system` (a run storing its
   * results) are no step, so a record only they changed since is no one's edit.
   */
  #writes(): Writes {
    const found = new Map<string, Write[]>()
    return (table, id) => {
      const key = `${table}:${id}`
      const same = ({ changes }: HistoryEntry) => changes.filter((write) => write.table === table && write.id === id)
      const writes = found.get(key) ?? this.#undo.flatMap(same).sort((a, b) => a.rev - b.rev)
      found.set(key, writes)
      return writes
    }
  }

  /** What `document` shows in place of the record a change to it is the first to store, if anything. */
  #shownFor({ before, after }: Change, document: ProjectDocument): AnyRecord | undefined {
    return before || !after ? undefined : this.#rules.shown(after, document)
  }

  /** Puts `entry` in history, as the step of its own it is or as more of its turn's, which it answers. */
  #record(entry: HistoryEntry): HistoryEntry {
    const touched = new Set(entry.changes.flatMap(touches))
    const batch = this.#batch(entry.actor)
    const open = batch ? batch.step : entry.turn ? [...this.#open].find((e) => e.turn === entry.turn && e.actor === entry.actor) : undefined
    if (open?.changes.length) {
      // The turn's latest command is the newest thing in history, so undo takes the turn back before older steps.
      this.#undo.splice(this.#undo.indexOf(open), 1)
      this.#open.delete(open)
      entry = { ...open, changes: deepFreeze([...open.changes, ...entry.changes]) }
    }
    this.#undo.push(entry)
    if (batch) batch.step = entry
    else if (entry.turn) this.#open.add(entry)
    // A new step ends what its own actor could redo, or the person it is kept under. Another's redo puts a value back
    // only where it still holds what the undo left, so it keeps this step's writes, and one person's typing does not
    // take away another's redo. A redo that deletes a record this step wrote, or a node this step connected an edge to,
    // would take this step's work with it, so that redo ends too.
    // One a person took back by name stays theirs to undo, and asks first where it would delete someone's work.
    const { account, actor } = entry
    const own: UndoTarget | undefined =
      isAgent(actor) || (account === undefined && actor !== 'user') ? { actor } : account === undefined ? undefined : { account }
    const stays = (other: HistoryEntry) =>
      !!other.by || (!this.#isOf(other, own, true) && !other.changes.some((w) => !w.before && touched.has(`${w.table}:${w.id}`)))
    // A failed call also leaves the redos it displaced, unless another call would have ended them independently.
    for (const other of this.#batches.values())
      if (other !== batch && other.displaced) other.displaced = other.displaced.filter(({ entry }) => stays(entry))
    const redo = this.#redo.filter((other, at) => {
      if (stays(other)) return true
      if (batch && !batch.moves?.some(({ moved }) => moved === other)) {
        batch.displaced ??= []
        batch.displaced.push({ at, entry: other })
      }
      return false
    })
    let isLess = redo.length < this.#redo.length
    for (const other of [...this.#undo, ...redo.flatMap(({ carried = [] }) => carried.map(({ step }) => step))])
      if (other.by && matches(other.by, own)) {
        delete other.by
        isLess = true
      }
    for (const [key, { command, target }] of this.#steps)
      if (command === 'undo' ? this.#isOf(entry, target, true) : isLess) this.#steps.delete(key)
    this.#redo = redo
    return entry
  }

  #commit(doc: ProjectDocument, actor: Actor, command: string, changes: Change[], step?: StepNews): void {
    // Frozen, and history keeps its own copies, so no subscriber can rewrite history.
    deepFreeze(changes)
    const travels = command === 'undo' || command === 'redo'
    for (const change of changes) {
      const before = change.before ?? this.#shownFor(change, this.#doc)
      this.#rules.texts.write({ ...change, ...(before ? { before } : {}) }, this.#rev + 1, travels)
    }
    this.#doc = doc
    this.#rev += 1
    for (const [step, { records }] of this.#steps) {
      // A different edge id can occupy or free an input this step needs.
      const input = (record?: AnyRecord) => record && 'to' in record && records.has(`nodes:${record.to.node}`)
      if (changes.some((c) => records.has(keyOf(c)) || input(c.before) || input(c.after))) this.#steps.delete(step)
    }
    for (const change of changes) {
      const key = `${change.table}:${change.id}`
      this.#written.set(key, this.#rev)
      if (actor === 'system') continue
      const [last, other] = this.#writers.get(key) ?? []
      const now = { actor, rev: this.#rev }
      const before = last && last.actor !== actor ? last : other
      this.#writers.set(key, before ? [now, before] : [now])
    }
    if (step) {
      try {
        this.#options.onStep?.(step)
      } catch (error) {
        this.#options.onListenerError(error)
      }
    }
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

  #staleOutcome(baseRev: number | undefined, by?: Actor): Outcome {
    const message = `the document changed after revision ${baseRev} and is at ${this.#rev}; read it again`
    return { ok: false, code: 'stale', message, rev: this.#rev, ...(by === undefined ? {} : { by }) }
  }

  /** Who other than `sender` and `system` wrote the newest write after `baseRev` to a record `changes` changes, if anyone. */
  #writerSince(changes: readonly Change[], baseRev: number, sender: Actor): Actor | undefined {
    const since = changes.flatMap((c) => this.#writers.get(`${c.table}:${c.id}`) ?? []).filter((w) => w.actor !== sender && w.rev > baseRev)
    return since.sort((a, b) => b.rev - a.rev)[0]?.actor
  }

  #fail(code: Failure['code'], message: string): Failure {
    return { ok: false, code, message, rev: this.#rev }
  }
}

/** The steps `entry` holds writes of, its own first. */
const idsOf = ({ id, also = [] }: HistoryEntry): number[] => [id, ...also]

/** The entries of `history` that `entry` is, or is all of where it stands for a turn in pieces. */
const piecesOf = (entry: HistoryEntry, history: readonly HistoryEntry[]): readonly HistoryEntry[] =>
  history.includes(entry) ? [entry] : history.filter((one) => one.turn === entry.turn && idsOf(one).some((id) => idsOf(entry).includes(id)))

const turnOf = ({ turn }: { turn?: string }) => (turn ? { turn } : {})

/** The records a change writes, and for an edge it leaves the nodes it joins, since removing a node removes its edges. */
const touches = ({ table, id, after }: Change): string[] => {
  const ends = table === 'edges' && after && 'from' in after ? [after.from.node, after.to.node] : []
  return [`${table}:${id}`, ...ends.map((node) => `nodes:${node}`)]
}

const isAgent = (actor: Actor) => actor.startsWith('agent:') || actor.startsWith('external:')

/** Whether `next` is undone or done again: to undo having taken back an agent's step is to redo that step. */
const directionOf = (asked: 'undo' | 'redo', { restores }: Next): 'undo' | 'redo' =>
  restores === undefined ? asked : restores ? 'redo' : 'undo'

/** What the step is called to whoever undoes or redoes it. */
const labelOf = ({ entry: { label }, restores }: Next): string => (restores === undefined ? label : `撤销：${label}`)

/** Whether an undo of `target` is for the step whatever the agents do now: turns of the built-in one come beside (`#isOf`). */
const matches = ({ actor, account, turn }: Pick<HistoryEntry, 'actor' | 'account' | 'turn'>, target: UndoTarget | undefined) => {
  if (!target) return !actor.startsWith('user:') && !isAgent(actor)
  if ('turn' in target) return turn === target.turn
  return 'account' in target ? account === target.account && !isAgent(actor) : actor === target.actor
}

interface Batch {
  actor: Actor
  step?: HistoryEntry
  displaced?: { at: number; entry: HistoryEntry }[]
  /** Each explicit undo or redo ends the preceding group of commands; both are reversible until this call ends. */
  moves?: { command: 'undo' | 'redo'; at: number; original: HistoryEntry; moved: HistoryEntry; before: HistoryEntry | undefined }[]
}

interface Returning {
  at: number
  entry?: HistoryEntry
  changes: Change[]
  held: Set<string>
}

interface Part {
  next: Next | undefined
  edited?: Edited
  beside?: Beside['changes']
  back?: Returning
}

/** A write to a record, as `CommandBus` keeps who wrote it. */
interface Writer {
  actor: Actor
  rev: number
}

/** What an undo or redo takes: a step, and with it the later ones of the same person that come to nothing. */
interface Next {
  entry: HistoryEntry
  changes: HistoryEntry['changes']
  /** It is an agent's step the person took back by name: whether that is undone, or done again. */
  restores?: boolean
}

/** An answer of `CommandBus.#step`: `next` is the next step of `target` while nobody writes `records`, by `table:id`. */
interface Step {
  command: 'undo' | 'redo'
  target: UndoTarget | undefined
  next: Next | undefined
  records: Set<string>
}

/** Stable ids keep repeated previews of the same addition comparable without consuming ids of real records. */
function previewIds({ nodes, edges }: ProjectDocument): () => string {
  let next = 0
  return () => {
    let id = `preview-${++next}`
    while (nodes[id] || edges[id]) id = `preview-${++next}`
    return id
  }
}

/** Arguments are JSON by contract (they cross processes as JSON), so a JSON round trip is a full copy. */
const jsonCopy = <T>(value: T): T => (value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T))
