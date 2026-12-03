/**
 * A worker shutting its machine down once it has had no job for a while, which the person turns on per machine: the
 * worker does it, not its client, so it happens while the client's computer sleeps or is gone. Idle means no job running
 * or waiting; a client being connected does not count, so an open app does not keep a machine billing all night. It
 * never shuts down during a job.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { z } from 'zod'
import { writeAtomic } from './project'
import type { IdleSettings, IdleState } from './shared/calls/worker'

const settingsSchema = z.object({ shutdown: z.boolean(), minutes: z.int().min(1) }) satisfies z.ZodType<IdleSettings>

/** As a machine is added with: off, and 15 minutes once turned on. */
const DEFAULT: IdleSettings = { shutdown: false, minutes: 15 }

export interface IdleDeps {
  /** Where the settings are kept, so they hold after the worker restarts with no client there. */
  file: string
  /** Whether a job runs or waits. */
  busy(): boolean
  now(): number
  /** Shuts the machine down; rejects, saying why, when it could not. */
  halt(): Promise<void>
  /** The state changed, as `state` tells it now. */
  changed(state: IdleState): void
  /** Writes down each attempt and how it ended, on the worker's own disk. */
  log(message: string): void
}

const run = promisify(execFile)

/**
 * Halts this machine: `shutdown -h now`, or `poweroff` where there is no `shutdown`, as in a container without systemd.
 * Either may be refused to a user that is not root.
 */
export async function haltMachine(): Promise<void> {
  try {
    await run('shutdown', ['-h', 'now'])
  } catch (first) {
    try {
      await run('poweroff', [])
    } catch (second) {
      const why = (error: unknown) => (error instanceof Error ? error.message : String(error)).trim()
      throw new Error(`shutdown：${why(first)}；poweroff：${why(second)}`, { cause: second })
    }
  }
}

export class IdleShutdown {
  readonly #d: IdleDeps
  #settings: IdleSettings = DEFAULT
  /** Since when no job has run or waited; null while one does. */
  #since: number | null
  /** The person asked to keep the machine on until then (`keep`). */
  #keptUntil = 0
  /** The machine reached its cost cap: it shuts down as soon as no job runs, whatever the idle minutes. */
  #soon = false
  #timer: NodeJS.Timeout | undefined
  #shutdown: IdleState['shutdown']

  constructor(deps: IdleDeps) {
    this.#d = deps
    this.#since = deps.busy() ? null : deps.now()
  }

  /** Reads the settings kept from before; none kept leaves idle shutdown off. */
  async load(): Promise<void> {
    const text = await readFile(this.#d.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#settings = settingsSchema.parse(JSON.parse(text))
    this.#schedule()
  }

  state(): IdleState {
    return { since: this.#since, shutdownAt: this.#deadline(), ...(this.#shutdown ? { shutdown: this.#shutdown } : {}) }
  }

  /** When the machine is shut down if no job comes first; null while a job runs or idle shutdown is off. */
  #deadline(): number | null {
    if (!this.#settings.shutdown || this.#since === null) return null
    const idle = this.#soon ? this.#since : this.#since + this.#settings.minutes * 60_000
    return Math.max(idle, this.#keptUntil)
  }

  /** A job was queued, started or ended: the idle time starts again once none runs or waits. */
  activity(): void {
    const busy = this.#d.busy()
    if (busy === (this.#since === null)) return
    this.#since = busy ? null : this.#d.now()
    this.#schedule()
  }

  async set(settings: IdleSettings): Promise<void> {
    const read = settingsSchema.parse(settings)
    await writeAtomic(this.#d.file, JSON.stringify(read))
    this.#settings = read
    if (!read.shutdown) this.#soon = false
    this.#schedule()
  }

  /** Keeps the machine on for `minutes` more than it would have been, from now at the soonest. */
  keep(minutes: number): void {
    this.#keptUntil = Math.max(this.#deadline() ?? 0, this.#d.now()) + minutes * 60_000
    this.#schedule()
  }

  /** Shuts the machine down as soon as no job runs or waits, as when it reached its cost cap. */
  soon(): void {
    this.#soon = true
    this.#schedule()
  }

  close(): void {
    clearTimeout(this.#timer)
  }

  #schedule(): void {
    clearTimeout(this.#timer)
    const at = this.#deadline()
    this.#d.changed(this.state())
    if (at === null) return
    this.#timer = setTimeout(() => void this.#halt(), Math.max(0, at - this.#d.now()))
    this.#timer.unref()
  }

  async #halt(): Promise<void> {
    // A job that came as the timer fired keeps the machine on.
    if (this.#d.busy()) return this.activity()
    const at = this.#d.now()
    this.#shutdown = { at }
    this.#d.log(`idle for ${Math.round((at - (this.#since ?? at)) / 60_000)} minutes: shutting the machine down`)
    this.#d.changed(this.state())
    try {
      await this.#d.halt()
      this.#d.log('the machine is shutting down')
    } catch (error) {
      const failed = error instanceof Error ? error.message : String(error)
      this.#d.log(`could not shut the machine down: ${failed}`)
      this.#shutdown = { at, failed }
      // Not tried again until the machine is idle once more, so a refused command is not run again every moment.
      this.#since = null
      this.#d.changed(this.state())
    }
  }
}
