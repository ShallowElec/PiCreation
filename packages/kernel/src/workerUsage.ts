/**
 * How long each account's jobs held a worker's GPU: a line per ended job in `<data>/usage.jsonl`, appended as it ends,
 * which totals per account are summed from and a model's next job is estimated by, from those that made something.
 */
import { readFile } from 'node:fs/promises'
import { z } from 'zod'
import { Lines } from './append'
import type { UsageTotal } from './shared/calls/worker'

const lineSchema = z.object({
  account: z.string(),
  job: z.string(),
  gpuSeconds: z.number(),
  model: z.string(),
  ended: z.number(),
  // Lines written before a job's end was told apart are read as made.
  status: z.enum(['done', 'failed', 'cancelled']).default('done'),
})
export type UsageLine = z.infer<typeof lineSchema>

/** `line` as JSON; undefined for one that is not, which the schema then refuses. */
function parsed(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    return undefined
  }
}

/** How many of a model's last jobs its estimate is the median of. */
const RECENT = 20
/** What a model's job is estimated at before any has ended, in GPU seconds. */
const UNKNOWN_SECONDS = 30

export class WorkerUsage {
  readonly #file: string
  readonly #log: (what: string, error: unknown) => void
  /** Each model's last `RECENT` jobs that made something, their GPU seconds, the oldest first. */
  readonly #recent = new Map<string, number[]>()
  readonly #written: Lines

  constructor(file: string, log: (what: string, error: unknown) => void) {
    this.#file = file
    this.#written = new Lines(file, 0o600)
    this.#log = log
  }

  async #lines(): Promise<UsageLine[]> {
    const text = await readFile(this.#file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return ''
      throw error
    })
    // A line cut off by the worker stopping mid-write, or written by hand, costs that line only.
    return text.split('\n').flatMap((line) => {
      const read = lineSchema.safeParse(parsed(line))
      return read.success ? [read.data] : []
    })
  }

  async load(): Promise<void> {
    for (const line of await this.#lines()) this.#remember(line)
  }

  /** Counts a job that made something toward its model's estimate: one that failed or was cancelled may have stopped at once. */
  #remember({ model, gpuSeconds, status }: UsageLine): void {
    if (status !== 'done') return
    this.#recent.set(model, [...(this.#recent.get(model) ?? []), gpuSeconds].slice(-RECENT))
  }

  /** Appends `line`; one that cannot be written is logged and goes with the next, as the job it counts has ended all the same. */
  record(line: UsageLine): void {
    this.#remember(line)
    this.#written.add(JSON.stringify(line)).catch((error: unknown) => this.#log('could not record the GPU time of a job', error))
  }

  /** Settles once every line so far is written, or could not be when tried once more. */
  saved(): Promise<void> {
    return this.#written.settled()
  }

  /** The GPU seconds and jobs of each account `counted` lets through, of jobs that ended at `since` or later. */
  async totals(since: number, counted: (account: string) => boolean): Promise<UsageTotal[]> {
    await this.saved()
    const totals = new Map<string, UsageTotal>()
    for (const { account, gpuSeconds, ended } of await this.#lines()) {
      if (ended < since || !counted(account)) continue
      const total = totals.get(account) ?? { account, gpuSeconds: 0, jobs: 0 }
      totals.set(account, { account, gpuSeconds: total.gpuSeconds + gpuSeconds, jobs: total.jobs + 1 })
    }
    return [...totals.values()]
  }

  /** About how many GPU seconds a job of `model` takes: the median of its last jobs that made something, or a default before any did. */
  estimate(model: string): number {
    const sorted = [...(this.#recent.get(model) ?? [])].sort((a, b) => a - b)
    if (!sorted.length) return UNKNOWN_SECONDS
    const middle = sorted.length >> 1
    return sorted.length % 2 ? (sorted[middle] ?? 0) : ((sorted[middle - 1] ?? 0) + (sorted[middle] ?? 0)) / 2
  }
}
