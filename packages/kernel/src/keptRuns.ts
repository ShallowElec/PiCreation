/**
 * The runs of a project that make something, kept on disk while they last so that a restart picks them up: each with
 * its job as it was queued, the results of the requests already finished (stored in the project), the request it is
 * on, whether it started, and the state the backend handed over for it once a provider took it. With them, the
 * project's failed runs (`RunQueue.failures`), so a picture whose run failed still says why after a restart. Kept in
 * the data folder, one file per project: it is the app's state, not part of the project.
 */
import { createHash } from 'node:crypto'
import { readFile, rename } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import type { JobState } from '@picreation/plugin-api'
import type { Job, NamedPlace, NamedPlaces } from './backend'
import { writeAtomic } from './project'
import { originSchema, type FailedRun, type RunOrigin } from './runs'
import { inputSchema, recipeSchema, resultSchema, type Result } from './shared/image'
import { costSchema } from './shared/steps'
import { failedStepSchema } from './shared/steps'

export interface KeptRun {
  job: Job
  results: Result[]
  /** The request it is on, counting from 0. */
  index: number
  state?: JobState
  origin?: RunOrigin
  /** Where the engine tasks of its edit steps go and what they ask, as its checks said when it was started (`TaskCall.named`). */
  named?: NamedPlaces
  /** It started: the request it is on may have been sent, which without `state` nothing can find again. */
  sent?: true
}

const placeSchema = z.object({
  backend: z.string(),
  name: z.string(),
  model: z.string(),
  tier: z.string(),
  card: recipeSchema.pick({ output: true, model: true, tier: true, width: true, height: true, duration: true }),
  paid: z.object({ cost: costSchema.optional(), rate: costSchema.optional() }).optional(),
}) satisfies z.ZodType<NamedPlace>

const keptSchema = z.object({
  job: z.object({ node: z.string(), recipe: recipeSchema, ownPrompt: z.string().optional(), inputs: z.array(inputSchema) }),
  results: z.array(resultSchema),
  index: z.int().min(0),
  state: z.json().optional(),
  origin: originSchema.optional(),
  named: z.record(z.string(), placeSchema).optional(),
  sent: z.literal(true).optional(),
})

const failedSchema = z.object({
  node: z.string(),
  kind: z.enum(['generate', 'steps']),
  message: z.string(),
  step: failedStepSchema.optional(),
  retry: z.string().optional(),
  lane: z.object({ id: z.string(), slots: z.int().min(1) }).optional(),
  from: z.json().optional(),
  interrupted: z.literal(true).optional(),
}) satisfies z.ZodType<FailedRun>

/** An entry of the file: a run, or a failure, which is told by its one key. */
const entrySchema = z.union([keptSchema, z.object({ failed: failedSchema })])

export class KeptRuns {
  readonly #file: string
  /** By node: a node runs one thing at a time. */
  readonly #runs: Map<string, KeptRun>
  #failures: FailedRun[]
  #saving: Promise<void> = Promise.resolve()

  private constructor(file: string, runs: KeptRun[], failures: FailedRun[]) {
    this.#file = file
    this.#runs = new Map(runs.map((r) => [r.job.node, r]))
    this.#failures = failures
  }

  /** The file in the data folder `dataDir` that keeps the runs of the project in `project`. */
  static fileOf(dataDir: string, project: string): string {
    return join(dataDir, 'runs', `${createHash('sha256').update(project).digest('hex').slice(0, 16)}.json`)
  }

  /**
   * Gives the project now in `to` the runs and failures kept in the data folder `dataDir` for the one that was in
   * `from`, which moved there; with none kept, nothing changes. Only for a project not open, whose runs nothing saves.
   */
  static async move(dataDir: string, from: string, to: string): Promise<void> {
    await rename(KeptRuns.fileOf(dataDir, from), KeptRuns.fileOf(dataDir, to)).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
    })
  }

  /**
   * Reads the runs kept in `file`; none when it is not there. A damaged file is reported to `damaged` and its runs are
   * given up, so the project still opens; so is each run that cannot be read, such as one an older app kept differently,
   * and the others are kept.
   */
  static async open(file: string, damaged: (error: unknown) => void): Promise<KeptRuns> {
    const text = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '[]'
      throw error
    })
    let entries: unknown
    try {
      entries = JSON.parse(text)
    } catch (error) {
      damaged(error)
      return new KeptRuns(file, [], [])
    }
    if (!Array.isArray(entries)) {
      damaged(new Error(`${file} holds no list of runs`))
      return new KeptRuns(file, [], [])
    }
    const runs: KeptRun[] = []
    const failures: FailedRun[] = []
    for (const entry of entries) {
      const read = entrySchema.safeParse(entry)
      if (!read.success) damaged(read.error)
      else if ('failed' in read.data) failures.push(read.data.failed)
      else runs.push(read.data)
    }
    return new KeptRuns(file, runs, failures)
  }

  list(): KeptRun[] {
    return [...this.#runs.values()]
  }

  /** The failed runs, as `fail` was last given them. */
  failures(): FailedRun[] {
    return this.#failures
  }

  /** Keeps `failures` in place of the failed runs kept; the file is written only when they changed. */
  fail(failures: FailedRun[]): Promise<void> {
    if (JSON.stringify(failures) === JSON.stringify(this.#failures)) return this.#saving
    this.#failures = failures
    return this.#save()
  }

  /** Keeps a node's run as it is now. */
  set(run: KeptRun): Promise<void> {
    this.#runs.set(run.job.node, run)
    return this.#save()
  }

  /** Forgets the runs of every node `keep` says no to. */
  forget(keep: (node: string) => boolean): Promise<void> {
    const before = this.#runs.size
    for (const node of this.#runs.keys()) if (!keep(node)) this.#runs.delete(node)
    return this.#runs.size === before ? this.#saving : this.#save()
  }

  /** Waits for every save asked for so far. */
  saved(): Promise<void> {
    return this.#saving
  }

  /** Saves one after another, so an older list never lands after a newer one. */
  #save(): Promise<void> {
    const data = JSON.stringify([...this.list(), ...this.#failures.map((failed) => ({ failed }))])
    const saved = this.#saving.then(() => writeAtomic(this.#file, data))
    this.#saving = saved.catch(() => undefined)
    return saved
  }
}
