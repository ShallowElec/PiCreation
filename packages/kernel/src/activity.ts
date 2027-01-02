/**
 * What agents and people did in a project, and to their own settings: each call of an agent's, however it ended, each
 * step of the undo history and what became of it, each picture's run, each setting changed and each end of an agent's
 * turn or task. A project's lives beside it in `agent/activity.jsonl`; a person's settings' among their own things. It
 * holds no amounts, which are the ledger's, and names no path, key or token. It is appended to: a later line of an entry
 * adds to the ones before, so a call that began and never ended reads as unfinished.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { readFile, truncate } from 'node:fs/promises'
import { z } from 'zod'
import { briefly } from './activityChanges'
import { Lines } from './append'
import type { Ruling } from './questions'
import { originSchema } from './runs'
import type { AskAnswer } from './shared/ask'
import { briefSchema, progressSchema } from './shared/creation'
import {
  activityKinds,
  activityOutcomes,
  changeSchema,
  joined,
  stepChoiceSchema,
  type ActivityChange,
  type ActivityEntry,
  type ActivityView,
} from './shared/activity'

/** Where in a project its activity is, and in a person's folder that of their settings. */
export const ACTIVITY = 'agent/activity.jsonl'

/** How large a file grows before its oldest entries are cut down, then left out. */
const ACTIVITY_LIMIT = 5 * 1024 * 1024
/** How much of the limit the entries with their long texts take once it was reached, those with any details, and all that are kept. */
const LONG_TEXTS = 0.25
const WHOLE = 0.5
const KEPT = 0.7
/** How long further changes of an entry are gathered, as while a person types or drags. */
const GATHER_MS = 1000

const entrySchema = originSchema.omit({ accountName: true, call: true }).extend({
  id: z.string().min(1),
  at: z.number(),
  ms: z.number().optional(),
  kind: z.enum(activityKinds),
  name: z.string().optional(),
  task: z.string().optional(),
  title: z.string(),
  tool: z.string().optional(),
  effect: z.enum(['read', 'edit', 'destructive', 'run']).optional(),
  args: z.unknown().optional(),
  targets: z.array(z.object({ id: z.string(), name: z.string(), piece: z.string().optional() })).optional(),
  changes: z.array(changeSchema).optional(),
  stepChoices: z.array(stepChoiceSchema).optional(),
  more: z.number().optional(),
  outcome: z.enum(activityOutcomes).optional(),
  reason: z.string().optional(),
  detail: z.string().optional(),
  said: z.string().optional(),
  brief: briefSchema.optional(),
  creation: progressSchema.optional(),
  filmProof: z.string().optional(),
  agreed: z.boolean().optional(),
  waited: z.number().optional(),
  within: z.literal('allowance').optional(),
  outside: z.boolean().optional(),
  materialsKept: z.int().positive().optional(),
  kept: z.array(z.string()).optional(),
  of: z.array(z.string()).optional(),
  stopped: z
    .object({
      cancelled: z.number(),
      submitted: z.number(),
      charged: z.number(),
      unsure: z.number(),
      downloads: z.number(),
      kept: z.number(),
    })
    .optional(),
  undone: z.boolean().optional(),
}) satisfies z.ZodType<ActivityEntry>
/** A line of the file: a new entry, or what is to be added to one. */
const lineSchema = entrySchema.partial().required({ id: true })
type Line = z.infer<typeof lineSchema>

/** Whether `entry` is of a setting put back as it was at once (`OwnActivity.record`), of which nothing is to be said. */
export const isUnmade = ({ kind, changes }: Pick<ActivityEntry, 'kind' | 'changes'>): boolean => kind === 'setting' && changes?.length === 0

/** What an old entry keeps once the file is too large: who, when, what it was called and how it ended. */
const bare = ({
  args: _args,
  targets: _targets,
  changes: _changes,
  stepChoices: _stepChoices,
  more: _more,
  kept: _kept,
  detail: _detail,
  ...kept
}: ActivityEntry): ActivityEntry => kept

function json(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/**
 * The entries `text` holds, by id and in order; `skipped` hears the number of each line that is none, or a setting's
 * where `settings` says that the file has none of those.
 */
function entriesOf(text: string, settings: boolean, skipped: (line: number) => void = () => undefined): Map<string, ActivityEntry> {
  const entries = new Map<string, ActivityEntry>()
  for (const [index, line] of text.split('\n').entries()) {
    if (!line) continue
    const read = lineSchema.safeParse(json(line))
    const whole = read.success && entrySchema.safeParse({ ...entries.get(read.data.id), ...read.data })
    if (whole && whole.success && (settings || whole.data.kind !== 'setting')) entries.set(whole.data.id, whole.data)
    else skipped(index + 1)
  }
  return entries
}

/** `entries` made to fit: the newest whole, older ones with their texts cut short and then `bare`, and the oldest left out. */
function shrunk(entries: ReadonlyMap<string, ActivityEntry>, limit: number): ActivityEntry[] {
  const kept: ActivityEntry[] = []
  let size = 0
  for (const entry of [...entries.values()].reverse()) {
    if (isUnmade(entry)) continue
    const sizeOf = (one: ActivityEntry) => Buffer.byteLength(JSON.stringify(one)) + 1
    const [most, less] = [size <= limit * LONG_TEXTS ? entry : briefly(entry), bare(entry)]
    const fit = size + sizeOf(most) <= limit * WHOLE ? most : less
    size += sizeOf(fit)
    if (size > limit * KEPT) break
    kept.push(fit)
  }
  return kept.reverse()
}

/** `value` with every text in it as `cut` leaves it. */
function cutAll(value: unknown, cut: (text: string) => string): unknown {
  if (typeof value === 'string') return cut(value)
  if (Array.isArray(value)) return value.map((v) => cutAll(v, cut))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, cutAll(v, cut)]))
}

export interface ActivityOptions {
  /** Takes the paths, keys and tokens out of a text (`shownWith`), before any of it is kept. */
  cut: (text: string) => string
  /** Reports what could not be read or written, for the log. */
  warn: (message: string) => void
  mode?: number
  limit?: number
  /**
   * Whether the file is a person's own, which says what was changed of their settings. A project's never does: it may come
   * from someone else, and 撤销 of a setting puts back what its entry says.
   */
  settings?: boolean
  /** Keeps other kernels that write the same file from it, until what this gives is called. */
  lock?: () => Promise<() => Promise<void>>
}

export class Activity {
  readonly #file: string
  readonly #options: ActivityOptions
  readonly #lines: Lines
  #entries: Map<string, ActivityEntry>
  /** The entries under way now; one without an outcome that is not among them never came to its end. */
  readonly #live = new Set<string>()
  /** The runs held from before a restart until their person lets them go on. */
  readonly #held = new Set<string>()
  /** The entries whose further changes are gathered before they are written. */
  readonly #gathered = new Map<string, Line>()
  #timer: NodeJS.Timeout | undefined
  readonly #listeners: ((entry: ActivityView | undefined) => void)[] = []
  #size: number
  #limit: number
  #shrinking = false
  #unsaved = false

  private constructor(file: string, options: ActivityOptions, entries: Map<string, ActivityEntry>, size: number) {
    this.#file = file
    this.#options = options
    this.#lines = new Lines(file, options.mode, options.lock)
    this.#entries = entries
    this.#size = size
    this.#limit = options.limit ?? ACTIVITY_LIMIT
  }

  /**
   * Reads the activity in `file`; none when it is not there. The line a crash left without its end is cut off, any other
   * that is no entry of its kind of file is skipped, and a file that cannot be read has nothing to show but stops nobody:
   * `warn` hears of each.
   */
  static async open(file: string, options: ActivityOptions): Promise<Activity> {
    try {
      const text = await readFile(file, 'utf8')
      const whole = text.slice(0, text.lastIndexOf('\n') + 1)
      const size = Buffer.byteLength(whole)
      // Where others write too it may be a line just being written, and the next goes on a line of its own.
      if (whole !== text && !options.lock) await truncate(file, size)
      const entries = entriesOf(whole, options.settings ?? false, (line) =>
        options.warn(`skipped line ${line} of ${file}, which is no activity`),
      )
      return new Activity(file, options, entries, size)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') options.warn(`could not read ${file}: ${String(error)}`)
      return new Activity(file, options, new Map(), 0)
    }
  }

  /** Records that `entry` began; `end` says how it ended. One known already goes on, as a run does after a restart. */
  begin(entry: ActivityEntry): void {
    this.#held.delete(entry.id)
    this.#live.add(entry.id)
    if (this.#entries.has(entry.id)) this.#tell(entry.id)
    else this.#put(entry)
  }

  /** Says of the entry `id`, which a restart cut off, that it waits for its person. */
  hold(id: string): void {
    this.#held.add(id)
    this.retell(id)
  }

  /** Adds `more` to the entry `id`, with its outcome. */
  end(id: string, more: Omit<Line, 'id'>): void {
    this.#held.delete(id)
    this.#live.delete(id)
    this.#put({ id, ...more })
  }

  /** Records `entry`, which is over. */
  add(entry: ActivityEntry): void {
    this.#put(entry)
  }

  /** Changes the entry `id`, which may change again at once: it is written a moment later, with what comes until then. */
  amend(id: string, more: Omit<Line, 'id'>): void {
    const line = this.#merge({ id, ...more })
    if (!line) return
    this.#gathered.set(id, { ...this.#gathered.get(id), ...line })
    this.#timer ??= setTimeout(() => this.#flush(), GATHER_MS).unref()
  }

  /** `ActivityOptions.cut`. */
  get cut(): ActivityOptions['cut'] {
    return this.#options.cut
  }

  get(id: string): ActivityEntry | undefined {
    return this.#entries.get(id)
  }

  /** The `count` newest entries, the newest first. */
  newest(count: number): ActivityEntry[] {
    return [...this.#entries.values()].slice(-count).reverse()
  }

  /** At most `limit` entries older than `before`, or the newest, and whether there are more, the newest first. */
  list(limit: number, before?: string): { entries: ActivityView[]; more: boolean } {
    const all = [...this.#entries.values()]
    const at = before === undefined ? all.length : all.findIndex((e) => e.id === before)
    const from = Math.max(0, at - limit)
    return {
      entries: all
        .slice(from, Math.max(0, at))
        .reverse()
        .map((e) => this.#view(e)),
      more: from > 0,
    }
  }

  /** Whether some entries are not on the disk, as it is full or gone. */
  get unsaved(): boolean {
    return this.#unsaved
  }

  /** Has `listener` hear each entry as it is added or changed, and nothing as the file fails to be written or is again. */
  listen(listener: (entry: ActivityView | undefined) => void): void {
    this.#listeners.push(listener)
  }

  /** Tells the entry `id` anew, as what the ledger has of it changed. */
  retell(id: string): void {
    if (this.#entries.has(id)) this.#tell(id)
  }

  /** Waits for all that was recorded so far to be written, or to fail once more. */
  saved(): Promise<void> {
    this.#flush()
    return this.#lines.settled()
  }

  #view(entry: ActivityEntry): ActivityView {
    const { id, outcome, stepChoices: _choices, ...visible } = entry
    return { id, ...visible, outcome: outcome ?? (this.#live.has(id) ? 'running' : this.#held.has(id) ? 'paused' : 'unfinished') }
  }

  #tell(id: string | undefined): void {
    const entry = id === undefined ? undefined : this.#entries.get(id)
    for (const listener of this.#listeners) listener(entry && this.#view(entry))
  }

  /** Takes `line` in, without what it must not hold; undefined for a change of an entry that is no more. */
  #merge(line: Line): Line | undefined {
    const { id, at, actor, turn, account, ...words } = line
    const cut = {
      ...(cutAll(words, this.#options.cut) as typeof words),
      ...(at === undefined ? {} : { at }),
      ...(actor === undefined ? {} : { actor }),
      ...(turn === undefined ? {} : { turn }),
      ...(account === undefined ? {} : { account }),
      id,
    }
    const entry = { ...this.#entries.get(id), ...cut }
    if (entry.kind === undefined) return undefined
    this.#entries.set(id, entry as ActivityEntry)
    return cut
  }

  #put(line: Line): void {
    const waiting = this.#gathered.get(line.id)
    this.#gathered.delete(line.id)
    const cut = this.#merge(line)
    if (!cut) return
    this.#write({ ...waiting, ...cut })
    this.#tell(line.id)
  }

  #flush(): void {
    clearTimeout(this.#timer)
    this.#timer = undefined
    const lines = [...this.#gathered.values()]
    this.#gathered.clear()
    for (const line of lines) {
      this.#write(line)
      this.#tell(line.id)
    }
  }

  #write(line: Line): void {
    const text = JSON.stringify(line)
    this.#size += Buffer.byteLength(text) + 1
    this.#follow(this.#lines.add(text))
    if (this.#size > this.#limit && !this.#shrinking) this.#shrink()
  }

  #shrink(): void {
    const limit = this.#options.limit ?? ACTIVITY_LIMIT
    this.#shrinking = true
    const rewritten = this.#lines.rewrite((text) => {
      // What was recorded while the file was read is only here, and what another kernel wrote only there.
      const kept = shrunk(new Map([...entriesOf(text, this.#options.settings ?? false), ...this.#entries]), limit)
      this.#entries = new Map(kept.map((entry) => [entry.id, entry]))
      const all = kept.map((entry) => `${JSON.stringify(entry)}\n`).join('')
      this.#size = Buffer.byteLength(all)
      return all
    })
    this.#follow(
      rewritten.then(
        () => {
          this.#shrinking = false
          this.#limit = limit
        },
        (error: unknown) => {
          this.#shrinking = false
          // Not tried again at each entry, as on a disk that is full.
          this.#limit = this.#size + limit / 10
          throw error
        },
      ),
    )
  }

  /** Whoever did what is recorded is not held up by the disk, nor stopped by it. */
  #follow(written: Promise<void>): void {
    written.then(
      () => this.#stands(false),
      (error: unknown) => {
        if (!this.#unsaved) this.#options.warn(`could not write ${this.#file}: ${String(error)}`)
        this.#stands(true)
      },
    )
  }

  #stands(unsaved: boolean): void {
    if (this.#unsaved === unsaved) return
    this.#unsaved = unsaved
    this.#tell(undefined)
  }
}

/** A tool call under way, which what it does tells of itself: the steps it writes and the questions the person answers for it. */
export class CallRecord {
  readonly id: string
  /** What it has changed so far, and the records that is of. */
  changes: ActivityChange[] = []
  targets: NonNullable<ActivityEntry['targets']> = []
  /** The records it was pointed at. */
  given: string[] = []
  /** On the film pages, which item inside the first record it is working on. */
  piece: string | undefined
  /** The task it is of, or started. */
  task: Pick<ActivityEntry, 'turn' | 'task'> = {}
  /** How the last question ended. */
  answer: AskAnswer['action'] | undefined
  /** Whether the person said yes to any, and how long they took over all. */
  agreed = false
  /** What became of the question it needed a yes to, where it had none. */
  ruled: Extract<Ruling, { is: 'no' | 'wait' }> | undefined
  waited = 0
  /** What let it through without asking (`ActivityEntry.within`). */
  within: ActivityEntry['within']
  /** Whether it has ended: what goes on in its context since, as a program it started, is not its doing. */
  over = false
  /** The task it is of is over, as its agent said in these words. */
  said: string | undefined
  /** What its agent is called, where it has a name of its own: which of several asks, or did it. */
  agent: string | undefined
  /** The questions it waits for the answer of now, by id. */
  readonly asking = new Set<string>()
  /** Hears that any of this changed (`live.ts`). */
  tell: () => void = () => undefined

  constructor(id: string) {
    this.id = id
  }

  /** One of its commands changed what `of` says; whether it still takes that. */
  wrote(of: Pick<ActivityEntry, 'targets' | 'changes'>): boolean {
    if (this.over) return false
    this.changes = joined(this.changes, of.changes ?? [])
    this.targets = [...new Map([...this.targets, ...(of.targets ?? [])].map((target) => [target.id, target])).values()]
    this.tell()
    return true
  }

  /** Question `id` waits for the person; what it answers hears that it no longer does. */
  asked(id: string): () => void {
    this.asking.add(id)
    this.tell()
    return () => {
      this.asking.delete(id)
      this.tell()
    }
  }

  answered(action: AskAnswer['action'], ms: number): void {
    if (this.over) return
    this.answer = action
    this.agreed ||= action === 'accept'
    this.waited += ms
  }
}

/** The tool call that whatever runs now is part of. */
export const callUnderWay = new AsyncLocalStorage<CallRecord>()
