/**
 * A worker shutting its machine down once it has had nothing to do for a while, which the person turns on per machine:
 * the worker does it, not its client, so it happens while the client's computer sleeps or is gone. Idle means no job,
 * download, install or upload under way or waiting (`underway`); a client being connected does not count, so an open
 * app does not keep a machine billing all night. It never shuts down during any of them.
 */
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import type { DownloadInfo } from '@picreation/plugin-api'
import { z } from 'zod'
import { writeAtomic } from './project'
import type { ComponentInfo, EnvInfo } from './shared/api'
import { KernelError } from './shared/rpc'
import type { IdleSettings, IdleState } from './shared/calls/worker'

const settingsSchema = z.object({ shutdown: z.boolean(), minutes: z.int().min(1) }) satisfies z.ZodType<IdleSettings>

/** As a machine is added with: off, and 15 minutes once turned on. */
const DEFAULT: IdleSettings = { shutdown: false, minutes: 15 }

/** What a worker has under way that shutting its machine down would cut short, losing it and the time paid for it. */
export interface Underway {
  jobs: boolean
  uploads: number
  downloads: Pick<DownloadInfo, 'state'>[]
  components: Pick<ComponentInfo, 'state'>[]
  envs: Pick<EnvInfo, 'state'>[]
}

/** Whether anything is under way: a paused, failed or finished download is not. */
export const underway = (u: Underway): boolean =>
  u.jobs ||
  u.uploads > 0 ||
  u.downloads.some((d) => d.state === 'queued' || d.state === 'running') ||
  u.components.some((c) => c.state === 'downloading') ||
  u.envs.some((e) => e.state === 'installing')

export interface IdleDeps {
  /** Where the settings are kept, so they hold after the worker restarts with no client there. */
  file: string
  /** Whether anything is under way (`underway`); first asked by `load`. */
  busy(): boolean
  now(): number
  /**
   * Shuts the machine down; rejects, saying why, when it could not, with a `HaltFailure` when it knows whether trying
   * again helps. Without it the machine is never shut down (`--no-halt`), and turning that on is refused.
   */
  halt?(): Promise<void>
  /** The state changed, as `state` tells it now. */
  changed(state: IdleState): void
  /** Writes down each attempt and how it ended, on the worker's own disk. */
  log(message: string): void
}

/** Runs a program with its arguments, rejecting as `execFile` does when it cannot start or exits with a failure. */
export type Run = (file: string, args: readonly string[]) => Promise<unknown>

/** Why the machine could not be shut down, in words for the person, and whether trying again later can help. */
export class HaltFailure extends Error {
  readonly retry: boolean
  constructor(message: string, retry: boolean, options?: ErrorOptions) {
    super(message, options)
    this.retry = retry
  }
}

/** What a failed run said: its message, and its stderr, where a command that ran and failed says why. */
const said = (error: unknown) =>
  `${error instanceof Error ? error.message : String(error)}\n${String((error as { stderr?: unknown }).stderr ?? '')}`.trim()

/** No such command, or systemd's, which cannot work where systemd is not the init, as in a container that has it. */
const CANNOT = /ENOENT|not been booted with systemd|failed to connect to bus/i
const NOT_ALLOWED = /EACCES|EPERM|must be (root|superuser)|need to be root|access denied|not permitted|authentication required/i

/**
 * Halts this machine: `shutdown -h now`, or `poweroff` where there is no `shutdown`. Rented machines are mostly
 * containers, which have neither or cannot use them: only the platform turns those off, and trying again cannot help.
 * Either may be refused to a user that is not root, which the person can put right meanwhile.
 */
export async function haltMachine(run: Run = promisify(execFile)): Promise<void> {
  const failures: string[] = []
  for (const [file, ...args] of [['shutdown', '-h', 'now'], ['poweroff']] as const) {
    try {
      await run(file, args)
      return
    } catch (error) {
      failures.push(`${file}: ${said(error)}`)
    }
  }
  const cause = new Error(failures.join('\n'))
  if (failures.every((failure) => CANNOT.test(failure))) throw new HaltFailure('这台机器不能自己关机：请在租用平台上关机', false, { cause })
  if (failures.some((failure) => NOT_ALLOWED.test(failure))) throw new HaltFailure('没有关机权限（需要 root）', true, { cause })
  throw new HaltFailure(`关机命令失败：${failures.at(-1)?.split('\n').at(-1)?.trim()}`, true, { cause })
}

export class IdleShutdown {
  readonly #d: IdleDeps
  #settings: IdleSettings = DEFAULT
  /** Since when nothing has been under way; null while something is. */
  #since: number | null
  /** The person asked to keep the machine on until then (`keep`). */
  #keptUntil = 0
  /**
   * The machine reached its cost cap, or the person asked for it to be shut down: it shuts down as soon as no job runs,
   * whatever the idle minutes, and also with idle shutdown off, until the settings are set again. The client tells it
   * again after setting them while that still holds, so a raised cap brings the idle minutes back.
   */
  #soon = false
  #timer: NodeJS.Timeout | undefined
  #shutdown: IdleState['shutdown']
  /** The machine cannot shut itself down (`HaltFailure.retry`): it is not tried again, nor counted down to. */
  #cannot = false

  constructor(deps: IdleDeps) {
    this.#d = deps
    this.#since = deps.now()
  }

  /** Reads the settings kept from before; none kept leaves idle shutdown off. */
  async load(): Promise<void> {
    const text = await readFile(this.#d.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    if (text !== null) this.#settings = settingsSchema.parse(JSON.parse(text))
    if (this.#d.busy()) this.#since = null
    this.#schedule()
  }

  state(): IdleState {
    return { since: this.#since, shutdownAt: this.#deadline(), ...(this.#shutdown ? { shutdown: this.#shutdown } : {}) }
  }

  /** When the machine is shut down if no job comes first; null while a job runs, or while idle shutdown is off and none was asked for. */
  #deadline(): number | null {
    if (!this.#d.halt || this.#cannot || this.#since === null || !(this.#settings.shutdown || this.#soon)) return null
    const idle = this.#soon ? this.#since : this.#since + this.#settings.minutes * 60_000
    return Math.max(idle, this.#keptUntil)
  }

  /** Something was queued, started or ended: the idle time starts again once nothing is under way. */
  activity(): void {
    const busy = this.#d.busy()
    if (busy === (this.#since === null)) return
    this.#since = busy ? null : this.#d.now()
    this.#schedule()
  }

  async set(settings: IdleSettings): Promise<void> {
    const read = settingsSchema.parse(settings)
    if (read.shutdown) this.#halts()
    await writeAtomic(this.#d.file, JSON.stringify(read))
    this.#settings = read
    this.#soon = false
    this.#schedule()
  }

  /** Keeps the machine on for `minutes` more than it would have been, from now at the soonest. */
  keep(minutes: number): void {
    this.#keptUntil = Math.max(this.#deadline() ?? 0, this.#d.now()) + minutes * 60_000
    this.#schedule()
  }

  /** Shuts the machine down as soon as no job runs or waits, as when it reached its cost cap. */
  soon(): void {
    this.#halts()
    this.#soon = true
    this.#schedule()
  }

  close(): void {
    clearTimeout(this.#timer)
  }

  /** Refuses what would shut down a machine that is never shut down. */
  #halts(): void {
    if (!this.#d.halt) throw new KernelError('refused', '这台服务器不会自动关机')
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
      // Never scheduled without it (`#deadline`).
      await this.#d.halt?.()
      this.#d.log('the machine is shutting down')
    } catch (error) {
      const failed = error instanceof Error ? error.message : String(error)
      const cause = error instanceof Error && error.cause instanceof Error ? `: ${error.cause.message}` : ''
      this.#d.log(`could not shut the machine down: ${failed}${cause}`)
      this.#shutdown = { at, failed }
      if (error instanceof HaltFailure && !error.retry) {
        this.#cannot = true
        return this.#schedule()
      }
      // Tried again after the idle minutes, not at once, so a refused command is not run every moment; the person can
      // put it right meanwhile, as the failure shows on the machine's card.
      this.#keptUntil = at + this.#settings.minutes * 60_000
      this.#schedule()
    }
  }
}
