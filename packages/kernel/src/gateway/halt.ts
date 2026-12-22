/**
 * Shutting the server's machine down, for a rented machine whose owner set it up to be: only when `gateway.json`
 * beside the worker's data says `haltAllowed` (written when the owner opens a billed machine to several people), so
 * the cost cap and the idle rule hold while the owner's own computer is off. The gateway never runs a power command:
 * it tells the worker, whose idle shutdown does (`idleShutdown.ts`).
 *
 * The cap counts what the machine cost since it started, `rate` an hour, or its hours. Five minutes before it the
 * worker's queue is closed, starting and taking no job, as are the turns to export a film, and every project's pages are
 * told when the machine goes; at the cap the worker shuts it down as soon as no job runs, the jobs waiting kept for when
 * it starts again. Meanwhile the worker shuts it down after `idleMinutes` with nothing under way, which a person working
 * at a page puts off as their job would, unless `idleShutdown` is false: then only the cap shuts it down. A film being
 * made, which the worker knows nothing of, keeps the machine on past either, as a job there does.
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { capSchema, newMachineSchema } from '../shared/calls/machines'
import type { IdleState, WorkerHello } from '../shared/calls/worker'

const GATEWAY_FILE = 'gateway.json'

const MINUTE = 60_000
const HOUR = 60 * MINUTE
/** How long before the cap the queue is closed and pages are told. */
const WARN_MS = 5 * MINUTE
/** How long a look at a film being made keeps the machine on at least; the gateway looks each minute. */
const FILM_MS = 3 * MINUTE
/** As the machine's idle minutes are when its owner set none. */
const IDLE_MINUTES = 15
/** The longest timer waited on at once; a cap further off is looked at again then, as a timer longer than ~24 days fires at once. */
const LONGEST_MS = 24 * HOUR

const gatewayFileSchema = z
  .strictObject({
    haltAllowed: z.boolean(),
    /** What an hour of the machine costs its owner. */
    rate: newMachineSchema.shape.rate,
    cap: capSchema.optional(),
    idleMinutes: z
      .int()
      .min(1)
      .max(24 * 60)
      .optional(),
    /** False when the machine's owner turned idle shutdown off: the machine stays on while idle, until its cap. */
    idleShutdown: z.boolean().optional(),
  })
  .refine(({ rate, cap }) => !rate || !cap || !('currency' in cap) || cap.currency === rate.currency, {
    message: 'the cap and the rate are in different currencies',
    path: ['cap'],
  })
export type GatewayFile = z.infer<typeof gatewayFileSchema>

/** The settings in `<workerDir>/gateway.json`; null without the file, which a server started by hand has none of. */
export async function readGatewayFile(workerDir: string): Promise<GatewayFile | null> {
  const file = join(workerDir, GATEWAY_FILE)
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (text === null) return null
  const read = gatewayFileSchema.safeParse(JSON.parse(text))
  if (!read.success) throw new Error(`${file}: ${z.prettifyError(read.error)}`)
  return read.data
}

/** How long the machine may run in all before its cap, in ms; null for none, or for a cap in money on a free machine. */
function capMs({ rate, cap }: GatewayFile): number | null {
  if (!cap) return null
  if ('hours' in cap) return cap.hours * HOUR
  if (!rate?.amount) return null
  return (cap.amount / rate.amount) * HOUR
}

export interface HaltDeps {
  settings: GatewayFile
  /** Makes a call of the worker's as its admin. */
  call<T>(name: string, args: unknown[]): Promise<T>
  /** How many films are being made. */
  films(): number
  now(): number
  /** The machine shuts down at `at`: every kernel tells its pages, and no other film is exported. */
  closing(at: number): void
  log(line: string): void
}

export class HaltRule {
  readonly #d: HaltDeps
  readonly #idleMinutes: number
  readonly #idleShutdown: boolean
  /** When the cap is reached, on the gateway's clock; null without one. */
  #capAt: number | null = null
  #timer: NodeJS.Timeout | undefined
  /** The queue was closed and pages told; no page's call puts off the idle time any more. */
  #warned = false
  #shut = false
  /** When the worker shuts the machine down if nothing comes first, as it last said; null while it will not. */
  #shutdownAt: number | null = null
  /** When the idle time was last put off. */
  #keptAt = -Infinity

  constructor(deps: HaltDeps) {
    this.#d = deps
    this.#idleMinutes = deps.settings.idleMinutes ?? IDLE_MINUTES
    this.#idleShutdown = deps.settings.idleShutdown !== false
  }

  /**
   * Sets the worker's idle shutdown and schedules the cap, from what the machine cost since it booted: at each start of
   * the worker, which keeps neither a closed queue nor a shutdown asked for.
   */
  async start(): Promise<void> {
    clearTimeout(this.#timer)
    this.#warned = false
    this.#shut = false
    await this.#d.call('idleSettings', [{ shutdown: this.#idleShutdown, minutes: this.#idleMinutes }])
    const ms = capMs(this.#d.settings)
    if (ms === null) return
    const { bootedAt, now } = await this.#d.call<WorkerHello>('workerHello', [])
    this.#capAt = this.#d.now() + ms - (now - bootedAt)
    // One started again past the cap shuts the machine down as soon as it is told to, and has not heard of the films yet.
    if (this.#d.films()) await this.#d.call('idleKeep', [FILM_MS / MINUTE])
    this.#tick()
  }

  /** The worker's idle time, as its `idle` event tells it. */
  heard(state: IdleState): void {
    this.#shutdownAt = state.shutdownAt
  }

  /**
   * A page made a call that changes something: the machine stays on for the idle minutes from now, as it would after a
   * job, but never past the warning before the cap. The worker is told at most once a minute.
   */
  activity(): void {
    const now = this.#d.now()
    if (this.#warned || this.#shutdownAt === null || now - this.#keptAt < MINUTE) return
    this.#keep(now, this.#idleEnd(now))
  }

  /**
   * A film is being made, as the gateway sees each minute: the machine stays on as after a page's call, and past the
   * warning and the cap for as long as it is made. The worker is told also while it has no shutdown ahead, as its last
   * job may end, or the cap come, before the next look.
   */
  filming(): void {
    const now = this.#d.now()
    this.#keep(now, Math.max(this.#idleEnd(now), now + FILM_MS))
  }

  close(): void {
    clearTimeout(this.#timer)
  }

  /** When the idle minutes from `now` are over, or the warning before the cap comes. */
  #idleEnd(now: number): number {
    return Math.min(now + this.#idleMinutes * MINUTE, this.#capAt === null ? Infinity : this.#capAt - WARN_MS)
  }

  /** Has the worker keep the machine on until `until`, to the minute. */
  #keep(now: number, until: number): void {
    // As the worker counts: from when it would have shut down, or from now if that is past.
    const from = Math.max(this.#shutdownAt ?? 0, now)
    const minutes = Math.min(Math.floor((until - from) / MINUTE), 24 * 60)
    if (minutes < 1) return
    this.#keptAt = now
    if (this.#shutdownAt !== null) this.#shutdownAt = from + minutes * MINUTE
    this.#d.call('idleKeep', [minutes]).catch((error: unknown) => this.#d.log(`could not keep the machine on: ${String(error)}`))
  }

  #tick(): void {
    const capAt = this.#capAt
    if (capAt === null) return
    const now = this.#d.now()
    if (now >= capAt - WARN_MS && !this.#warned) {
      this.#warned = true
      this.#d.log(`the machine reaches its cost cap at ${new Date(capAt).toISOString()}: closing the queue`)
      this.#d.call('queueClose', []).catch((error: unknown) => this.#d.log(`could not close the queue: ${String(error)}`))
      this.#d.closing(capAt)
    }
    if (now >= capAt && !this.#shut) {
      this.#shut = true
      this.#d.log('the machine reached its cost cap: it shuts down once no job runs')
      this.#d.call('idleShutdown', []).catch((error: unknown) => this.#d.log(`could not shut the machine down: ${String(error)}`))
      return
    }
    const next = this.#warned ? capAt : capAt - WARN_MS
    this.#timer = setTimeout(() => this.#tick(), Math.min(next - now, LONGEST_MS))
    this.#timer.unref()
  }
}
