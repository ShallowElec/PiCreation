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
import type { Job } from './backend'
import { writeAtomic } from './project'
import { failureCode, originSchema, type FailedRun, type RunOrigin } from './runs'
import { inputSchema, recipeSchema, resultSchema, type Result } from './shared/image'
import type { Cancellation } from './shared/api'
import { KernelError } from './shared/rpc'
import { failedStepSchema } from './shared/steps'

const lookupSchema = z.object({
  backend: z.string(),
  plugin: z.string(),
  platform: z.string(),
  reference: z.object({ operation: z.string(), id: z.string() }).optional(),
})

export interface KeptRun {
  job: Job
  results: Result[]
  /** The request it is on, counting from 0. */
  index: number
  state?: JobState
  lookup?: z.infer<typeof lookupSchema>
  origin?: RunOrigin
  /** It started: the request it is on may have been sent, which without `state` nothing can find again. */
  sent?: true
}

const keptSchema = z.object({
  job: z.object({ node: z.string(), recipe: recipeSchema, ownPrompt: z.string().optional(), inputs: z.array(inputSchema) }),
  results: z.array(resultSchema),
  index: z.int().min(0),
  state: z.json().optional(),
  lookup: lookupSchema.optional(),
  origin: originSchema.optional(),
  sent: z.literal(true).optional(),
})

const failedSchema = z.object({
  node: z.string(),
  kind: z.enum(['generate', 'steps']),
  message: z.string(),
  code: failureCode.optional(),
  said: z.string().optional(),
  step: failedStepSchema.optional(),
  lane: z.object({ id: z.string(), slots: z.int().min(1) }).optional(),
  from: z.json().optional(),
  interrupted: z.literal(true).optional(),
}) satisfies z.ZodType<FailedRun>

// A cancellation replaces the runnable job atomically. It cannot be replayed, even if a provider changed versions.
const cancellationSchema = z.object({
  version: z.literal(1),
  id: z.string().min(1),
  account: z.string().min(1),
  node: z.string(),
  platform: z.string(),
  index: z.int().nonnegative(),
  at: z.int().nonnegative(),
  status: z.enum(['cancelling', 'unknown', 'cancelled', 'failed', 'completed']),
  lookup: lookupSchema.optional(),
})
export type KeptCancellation = z.infer<typeof cancellationSchema>

const entrySchema = z.union([keptSchema, z.object({ failed: failedSchema }), z.object({ cancellation: cancellationSchema })])

export class KeptRuns {
  readonly #file: string
  /** By node: a node runs one thing at a time. */
  readonly #runs: Map<string, KeptRun>
  #failures: FailedRun[] = []
  readonly #cancellations = new Map<string, KeptCancellation>()
  #saving: Promise<void> = Promise.resolve()

  private constructor(file: string) {
    this.#file = file
    this.#runs = new Map()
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
      return new KeptRuns(file)
    }
    if (!Array.isArray(entries)) {
      damaged(new Error(`${file} holds no list of runs`))
      return new KeptRuns(file)
    }
    const kept = new KeptRuns(file)
    for (const entry of entries) {
      const read = entrySchema.safeParse(entry)
      if (!read.success) damaged(read.error)
      else if ('failed' in read.data) kept.#failures.push(read.data.failed)
      else if ('cancellation' in read.data) {
        const record = read.data.cancellation
        kept.#cancellations.set(record.id, record.status === 'cancelling' ? { ...record, status: 'unknown' } : record)
      } else kept.#runs.set(read.data.job.node, read.data)
    }
    return kept
  }

  list(): KeptRun[] {
    return [...this.#runs.values()]
  }

  cancellations(account: string): Cancellation[] {
    return [...this.#cancellations.values()].flatMap(({ account: owner, id, node, platform, at, status, lookup }) =>
      account === owner
        ? [{ id, node, platform, at, status, ...(lookup?.reference && status === 'unknown' ? { checkable: true as const } : {}) }]
        : [],
    )
  }

  pending(account: string, id: string): KeptCancellation | undefined {
    const record = this.#cancellations.get(id)
    return record?.account === account && record.status === 'unknown' ? record : undefined
  }

  /** Only the first transition may take a job off the queue. The same node can later have another run. */
  cancel(record: KeptCancellation): Promise<void> {
    if (record.status === 'cancelling') this.#runs.delete(record.node)
    this.#cancellations.set(record.id, record)
    return this.#save()
  }

  async dismiss(account: string, id: string, confirmed = false): Promise<void> {
    const record = this.#cancellations.get(id)
    if (!record || record.account !== account || (!confirmed && record.status === 'cancelling'))
      throw new KernelError('not-found', '没有这条待核实的任务')
    this.#cancellations.delete(id)
    try {
      await this.#save()
    } catch (error) {
      this.#cancellations.set(id, confirmed ? { ...record, status: 'unknown' } : record)
      throw error
    }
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
    const data = JSON.stringify([
      ...this.list(),
      ...this.#failures.map((failed) => ({ failed })),
      ...[...this.#cancellations.values()].map((cancellation) => ({ cancellation })),
    ])
    const saved = this.#saving.then(() => writeAtomic(this.#file, data))
    this.#saving = saved.catch(() => undefined)
    return saved
  }
}
