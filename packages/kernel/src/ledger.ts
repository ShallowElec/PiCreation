/**
 * What a project spent, action by action: each model call of an agent, what each run spent on each request or edit step,
 * whoever started it, and each tool or other spend outside a run, such as a plugin's call to its own platform. On a
 * server, where several people spend in one project, each entry names its account, so each person's spend is told
 * apart. It lives beside the project, one entry a line in `agent/ledger.jsonl`, appended and never rewritten. It is
 * not part of the document, so neither undo nor deleting or pasting a picture changes it: money spent stays spent.
 */
import { readFile, truncate } from 'node:fs/promises'
import type { Actor } from '@picreation/core'
import type { Cost } from '@picreation/plugin-api'
import { z } from 'zod'
import { Lines } from './append'
import { originSchema } from './runs'
import { sumCosts } from './shared/image'
import { costSchema } from './shared/steps'

/** Where in a project its ledger is. */
export const LEDGER = 'agent/ledger.jsonl'

export interface LedgerEntry {
  at: number
  actor: Actor
  /** The agent turn or task the action was part of. */
  turn?: string
  /** How an external agent used the turn. The task's title and the agent's words belong in activity alone. */
  task?: 'start' | 'finish' | 'loose'
  /** The number of the task handle given at its start: concurrent starts may be recorded in another order. */
  taskSlot?: number
  /** The person whose spend it is (`RunOrigin.account`); a server's ledger names one on every entry. */
  account?: string
  /**
   * `llm`, a call to a language model; `run`, what a run the actor started spent on one request or edit step; `tool`, a
   * tool call or another spend outside any run, with what it spent. A tool that starts runs leaves their cost to the
   * runs' own entries, so nothing is counted twice.
   */
  kind: 'llm' | 'tool' | 'run'
  /** What was done, in words for the person. */
  title: string
  /** The nodes it was done to. */
  targets?: string[]
  cost: Cost[]
  /** The cost is the provider's price list applied to the usage, not what the provider charged. */
  estimated: boolean
  /** `plan`, paid by a subscription the person holds, which costs nothing per call. */
  billing?: 'metered' | 'plan'
  /**
   * The paid request it was spent on, by id (`PaidRequest`), of which there is one entry; what its platform said later
   * that it charged above that has one of its own (`Owed`).
   */
  request?: string
  /** What it was spent for, by its id in 活动 (`RunOrigin.call`). Entries from before have none. */
  call?: string
}

export const ledgerEntrySchema = originSchema.extend({
  at: z.number(),
  kind: z.enum(['llm', 'tool', 'run']),
  task: z.enum(['start', 'finish', 'loose']).optional(),
  taskSlot: z.int().positive().optional(),
  title: z.string(),
  targets: z.array(z.string()).optional(),
  cost: z.array(costSchema),
  estimated: z.boolean(),
  billing: z.enum(['metered', 'plan']).optional(),
  request: z.string().optional(),
}) satisfies z.ZodType<LedgerEntry>

/** A spend reservation, not an action or a charge. A null digest releases one that never started. */
const reservation = z.object({
  kind: z.literal('once'),
  key: z.string().length(64),
  digest: z.string().length(64).nullable(),
  loose: z.object({ actor: originSchema.shape.actor, turn: z.string(), last: z.number() }).optional(),
})
const lineSchema = z.discriminatedUnion('kind', [ledgerEntrySchema, reservation])

/** The JSON in `line`; undefined for none, which the caller reports as a damaged line. */
function json(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

interface Task {
  slot: number
  finished: boolean
}

export class Ledger {
  readonly #lines: Lines
  readonly #entries: LedgerEntry[] = []
  readonly #reserved = new Map<string, string>()
  readonly #loose = new Map<Actor, { turn: string; last: number }>()
  readonly #listeners: ((entry: LedgerEntry) => void)[] = []

  private constructor(file: string) {
    this.#lines = new Lines(file)
  }

  /**
   * Reads the ledger in `file`; an empty one when it is not there. A crash while an entry was appended leaves a line
   * without its end, which is cut off, so the next entry starts a line of its own. Any other line that is no entry is
   * skipped and told to `warn`.
   */
  static async open(file: string, warn: (message: string) => void): Promise<Ledger> {
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    const whole = text.slice(0, text.lastIndexOf('\n') + 1)
    if (whole !== text) await truncate(file, Buffer.byteLength(whole))
    const ledger = new Ledger(file)
    for (const [index, line] of whole.split('\n').entries()) {
      if (!line) continue
      const entry = lineSchema.safeParse(json(line))
      if (entry.success) ledger.#remember(entry.data)
      else warn(`skipped line ${index + 1} of ${file}, which is not a ledger entry`)
    }
    return ledger
  }

  #remember(entry: LedgerEntry | z.infer<typeof reservation>): void {
    if (entry.kind === 'once') {
      const { key, digest, loose } = entry
      if (digest === null) this.#reserved.delete(key)
      else this.#reserved.set(key, digest)
      if (loose) this.#loose.set(loose.actor, { turn: loose.turn, last: loose.last })
      return
    }
    this.#entries.push(entry)
    if (entry.task === 'loose' && entry.turn !== undefined) this.#loose.set(entry.actor, { turn: entry.turn, last: entry.at })
  }

  /** The spend already authorized to leave under this task key, including after a restart. */
  reserved(key: string): string | undefined {
    return this.#reserved.get(key)
  }

  /** Only the single caller admitted by `once` writes this, after approval. Release only if the final checks stop it. */
  async reserve(key: string, digest: string, loose?: { actor: Actor; turn: string }): Promise<() => Promise<void>> {
    // A crash can precede even the very first tool entry of an implicit task.
    const entry = {
      kind: 'once' as const,
      key,
      digest,
      ...(loose ? { loose: { actor: loose.actor, turn: loose.turn, last: Date.now() } } : {}),
    }
    const release = () => {
      this.#reserved.delete(key)
      return this.#lines.add(JSON.stringify({ kind: 'once', key, digest: null }))
    }
    try {
      await this.#lines.add(JSON.stringify(entry))
    } catch (error) {
      // Lines keeps failed appends for its next write. Cancel this one in that same queue.
      await release()
      throw error
    }
    this.#remember(entry)
    return release
  }

  /** Restores just this agent's task handles, including the ones that may no longer be used for changes. */
  tasks(actor: Actor): ReadonlyMap<string, Task> {
    const tasks = new Map<string, Task>()
    for (const entry of this.#entries) {
      const { turn, task, taskSlot } = entry
      if (entry.actor !== actor || turn === undefined) continue
      if (task === 'start' && taskSlot !== undefined) tasks.set(turn, { slot: taskSlot, finished: false })
      if (task === 'finish') {
        const started = tasks.get(turn)
        if (started) started.finished = true
      }
    }
    return new Map([...tasks].sort(([, a], [, b]) => a.slot - b.slot))
  }

  /** The dispatcher applies the same idle timeout after a restart as between calls. */
  loose(actor: Actor): { turn: string; last: number } | undefined {
    return this.#loose.get(actor)
  }

  /**
   * Records `entry`, which counts at once; the promise settles once it is on disk. Entries are written one after
   * another, so the file keeps their order, and one that could not be written goes with the next. One of a paid request
   * that has an entry changes nothing: the app may have ended after it wrote that, and before the request's own record.
   */
  add(entry: LedgerEntry): Promise<void> {
    if (entry.request !== undefined && this.#entries.some((e) => e.request === entry.request)) return Promise.resolve()
    this.#remember(entry)
    for (const listener of this.#listeners) listener(entry)
    return this.#lines.add(JSON.stringify(entry))
  }

  /** Has `listener` hear each entry as it is added. */
  listen(listener: (entry: LedgerEntry) => void): void {
    this.#listeners.push(listener)
  }

  /** The entries of `turn`, oldest first, and what they cost together, per currency. */
  turn(turn: string): { entries: LedgerEntry[]; total: Cost[] } {
    const entries = this.#entries.filter((e) => e.turn === turn)
    return { entries, total: sumCosts(entries.flatMap((e) => e.cost)) }
  }

  /**
   * What was spent outside runs, per currency: calls to language models and what tools spent themselves, such as a
   * provider trial. No picture records it, unlike what runs spend. With `account`, only what was put down to that person.
   */
  outsideRuns(account?: string): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.kind === 'run' || (account !== undefined && e.account !== account) ? [] : e.cost)))
  }

  /** What was spent for `call`, per currency; with `target`, what of it a run of that picture spent. */
  call(call: string, target?: string): Cost[] {
    const spent = this.#entries.filter((e) => e.call === call && (target === undefined || (e.targets?.includes(target) ?? false)))
    return sumCosts(spent.flatMap((e) => e.cost))
  }

  /** What was spent in the project, per currency, by anyone. */
  total(): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => e.cost))
  }

  /** The entries of what runs spent, oldest first. */
  runs(): LedgerEntry[] {
    return this.#entries.filter((e) => e.kind === 'run')
  }

  /** What `actor` has spent in the project, per currency, in runs that are over and in everything else it did, `since` then. */
  spent(actor: Actor, since = 0): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.actor === actor && e.at >= since ? e.cost : [])))
  }

  /** What the person `account` has spent in the project, per currency: everything put down to them, runs included. */
  spentBy(account: string): Cost[] {
    return sumCosts(this.#entries.flatMap((e) => (e.account === account ? e.cost : [])))
  }

  /** Waits for every entry added so far to be written. */
  saved(): Promise<void> {
    return this.#lines.settled()
  }
}
