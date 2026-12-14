/**
 * The runs of a project that make something, kept on disk while they last so that a restart picks them up: each with
 * its job as it was queued, the results of the requests already finished (stored in the project), the request it is
 * on, whether it started, and the state the backend handed over for it once a provider took it. Kept in the data folder, one file per
 * project: it is the app's state, not part of the project.
 */
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import type { JobState } from '@picreation/plugin-api'
import type { Job } from './backend'
import { writeAtomic } from './project'
import { originSchema, type RunOrigin } from './runs'
import { inputSchema, recipeSchema, resultSchema, type Result } from './shared/image'

export interface KeptRun {
  job: Job
  results: Result[]
  /** The request it is on, counting from 0. */
  index: number
  state?: JobState
  origin?: RunOrigin
  /** It started: the request it is on may have been sent, which without `state` nothing can find again. */
  sent?: true
}

const keptSchema = z.object({
  job: z.object({ node: z.string(), recipe: recipeSchema, inputs: z.array(inputSchema) }),
  results: z.array(resultSchema),
  index: z.int().min(0),
  state: z.json().optional(),
  origin: originSchema.optional(),
  sent: z.literal(true).optional(),
})

export class KeptRuns {
  readonly #file: string
  /** By node: a node runs one thing at a time. */
  readonly #runs: Map<string, KeptRun>
  #saving: Promise<void> = Promise.resolve()

  private constructor(file: string, runs: KeptRun[]) {
    this.#file = file
    this.#runs = new Map(runs.map((r) => [r.job.node, r]))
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
      return new KeptRuns(file, [])
    }
    if (!Array.isArray(entries)) {
      damaged(new Error(`${file} holds no list of runs`))
      return new KeptRuns(file, [])
    }
    const runs: KeptRun[] = []
    for (const entry of entries) {
      const run = keptSchema.safeParse(entry)
      if (run.success) runs.push(run.data)
      else damaged(run.error)
    }
    return new KeptRuns(file, runs)
  }

  list(): KeptRun[] {
    return [...this.#runs.values()]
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
    const data = JSON.stringify(this.list())
    const saved = this.#saving.then(() => writeAtomic(this.#file, data))
    this.#saving = saved.catch(() => undefined)
    return saved
  }
}
