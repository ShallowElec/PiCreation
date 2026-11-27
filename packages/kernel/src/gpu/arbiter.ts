/**
 * Whose turn it is on the GPU. Each local runtime (diffusers, ComfyUI, MOSS, sd.cpp) sees only how much memory is left,
 * not who holds it, and none can free another's; so they take turns here, and before a turn starts the kernel asks the
 * runtimes that used the GPU before to free their memory, the least recently used first, as Ollama's scheduler evicts
 * its runners. Phase 1 arbitrates device 0 only.
 */
import type { LogLevel } from '@picreation/plugin-api'

/** What a turn must find free besides its estimate: the CUDA context and allocator slack an estimate leaves out. */
const HEADROOM = 2 ** 30
/** How long a runtime has to free its memory before its GPU programs are stopped. */
export const RECLAIM_TIMEOUT_MS = 30_000

export interface Timers {
  setTimeout(run: () => void, ms: number): unknown
  clearTimeout(timer: unknown): void
}

/** The real clock; its timers do not keep the kernel's process alive. */
export const realTimers: Timers = {
  setTimeout: (run, ms) => setTimeout(run, ms).unref(),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
}

export interface Lease {
  /** Ends this lease; the plugin's turn ends with its last one. Once, however often it is called. */
  release(): void
}

export interface AcquireOptions {
  /** The estimate of what the work needs; unknown, every other holder is asked to free its memory. */
  bytes?: number
  /** What the turn is for, in words, which the runtimes asked to free memory hear as `by`. */
  label: string
  signal?: AbortSignal
}

/** What a look at device 0 found. */
export interface Measure {
  /** Undefined when the driver does not say. */
  free?: number
  /** The bytes each plugin's programs hold, as the driver attributes them by process id. */
  held: ReadonlyMap<string, number>
}

/** Why a runtime is asked to free memory: the bytes the next turn needs, when known, and what that turn is for. */
export interface Need {
  bytes?: number
  by: string
}

export interface ArbiterDeps {
  /** Looks at the GPU now. */
  measure(): Promise<Measure>
  /** Asks `plugin`'s process to free the GPU memory it holds; resolves once it did. */
  reclaim(plugin: string, need: Need, signal: AbortSignal): Promise<void>
  /** Stops `plugin`'s programs that use the GPU; each starts again when next needed. */
  stop(plugin: string): Promise<void>
  log(level: LogLevel, message: string): void
  /** A turn began or ended, or a holder came or went. */
  changed(): void
  timers?: Timers
}

interface Waiter {
  plugin: string
  options: AcquireOptions
  resolve(lease: Lease): void
  reject(error: unknown): void
  /** Called off or its plugin exited: it is answered already, and gets no turn. */
  gone: boolean
}

interface Turn {
  plugin: string
  leases: number
}

/** A plugin that used the GPU and was not asked to free it since. */
interface Holder {
  /** What it says it holds (`context.gpu.holding`). */
  reported: number
  /** When it last started or ended a turn, as a count, for least recently used first. */
  used: number
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

export class GpuArbiter {
  readonly #deps: ArbiterDeps
  readonly #timers: Timers
  /** The acquires waiting for a turn, in the order they came. */
  #queue: Waiter[] = []
  /** The waiter whose turn is being made room for. */
  #granting: Waiter | undefined
  #turn: Turn | undefined
  readonly #holders = new Map<string, Holder>()
  #clock = 0

  constructor(deps: ArbiterDeps) {
    this.#deps = deps
    this.#timers = deps.timers ?? realTimers
  }

  /** Waits for `plugin`'s turn; a plugin whose turn it is gets another lease at once, so nested work cannot deadlock. */
  acquire(plugin: string, options: AcquireOptions): Promise<Lease> {
    const { signal } = options
    if (signal?.aborted) return Promise.reject(signal.reason)
    const turn = this.#turn
    if (turn?.plugin === plugin) {
      turn.leases++
      return Promise.resolve(this.#lease(turn))
    }
    return new Promise((resolve, reject) => {
      const waiter: Waiter = { plugin, options, resolve, reject, gone: false }
      this.#queue.push(waiter)
      signal?.addEventListener('abort', () => this.#withdraw(waiter, signal.reason), { once: true })
      void this.#next()
    })
  }

  /** What `plugin` says it holds now; nothing held and no turn, it is no longer worth asking. */
  holding(plugin: string, bytes: number): void {
    const holder = this.#holders.get(plugin)
    if (bytes > 0) this.#holders.set(plugin, { reported: bytes, used: holder?.used ?? ++this.#clock })
    else if (holder && this.#turn?.plugin !== plugin) this.#holders.delete(plugin)
    else if (holder) holder.reported = 0
    this.#deps.changed()
  }

  /** Asks `plugin` to free its memory now, as the user did; one that does not within 30 s has its GPU programs stopped. */
  free(plugin: string): Promise<void> {
    return this.#reclaim(plugin, { by: 'user' })
  }

  /** `plugin`'s process is gone: its waits are refused, its turn ends and what it held went with it. */
  exited(plugin: string): void {
    const gone = new Error('插件已停止')
    for (const waiter of this.#queue.filter((w) => w.plugin === plugin)) this.#withdraw(waiter, gone)
    if (this.#granting?.plugin === plugin) this.#withdraw(this.#granting, gone)
    if (this.#turn?.plugin === plugin) this.#turn = undefined
    this.#holders.delete(plugin)
    this.#deps.changed()
    void this.#next()
  }

  /** The plugins holding memory by the arbiter's account, and whether it is their turn. */
  holders(): { plugin: string; reported: number; busy: boolean }[] {
    return [...this.#holders].map(([plugin, { reported }]) => ({ plugin, reported, busy: this.#turn?.plugin === plugin }))
  }

  /** Whether a plugin has its turn. */
  busy(): boolean {
    return this.#turn !== undefined
  }

  #withdraw(waiter: Waiter, reason: unknown): void {
    if (waiter.gone) return
    waiter.gone = true
    this.#queue = this.#queue.filter((w) => w !== waiter)
    waiter.reject(reason)
  }

  #lease(turn: Turn): Lease {
    let released = false
    return {
      release: () => {
        if (released) return
        released = true
        // A turn its plugin's exit ended is over already.
        if (this.#turn !== turn || --turn.leases > 0) return
        this.#turn = undefined
        this.#use(turn.plugin)
        this.#deps.changed()
        void this.#next()
      },
    }
  }

  #use(plugin: string): void {
    this.#holders.set(plugin, { reported: this.#holders.get(plugin)?.reported ?? 0, used: ++this.#clock })
  }

  async #next(): Promise<void> {
    if (this.#turn || this.#granting) return
    const waiter = this.#queue.shift()
    if (!waiter) return
    this.#granting = waiter
    try {
      await this.#makeRoom(waiter)
    } catch (error) {
      // The turn goes ahead: the runtime's own offloading, and the fixes for running out of memory, handle the rest.
      this.#deps.log('warn', `could not make room on the GPU for ${waiter.options.label}: ${messageOf(error)}`)
    }
    this.#granting = undefined
    if (!waiter.gone) {
      const turn = { plugin: waiter.plugin, leases: 1 }
      this.#turn = turn
      this.#use(waiter.plugin)
      waiter.resolve(this.#lease(turn))
      this.#deps.changed()
    }
    void this.#next()
  }

  /** Asks the other holders to free memory, least recently used first, until the estimate fits or everyone was asked. */
  async #makeRoom(waiter: Waiter): Promise<void> {
    const { plugin, options } = waiter
    const fits = ({ free }: Measure) => options.bytes !== undefined && free !== undefined && options.bytes + HEADROOM <= free
    let seen = await this.#deps.measure()
    if (fits(seen)) return
    const need: Need = { ...(options.bytes !== undefined ? { bytes: options.bytes } : {}), by: options.label }
    const asked = new Set<string>([plugin])
    for (let next = this.#leastRecent(seen, asked); next !== undefined && !waiter.gone; next = this.#leastRecent(seen, asked)) {
      asked.add(next)
      await this.#reclaim(next, need)
      // Without an estimate nothing can fit, so everyone is asked without looking again.
      if (options.bytes === undefined) continue
      seen = await this.#deps.measure()
      if (fits(seen)) return
    }
  }

  /** The holder to ask next: by the arbiter's account or the driver's, never a turn yet coming first. */
  #leastRecent({ held }: Measure, asked: ReadonlySet<string>): string | undefined {
    const candidates = new Set([...this.#holders.keys(), ...[...held].filter(([, bytes]) => bytes > 0).map(([p]) => p)])
    const used = (plugin: string) => this.#holders.get(plugin)?.used ?? 0
    return [...candidates]
      .filter((p) => !asked.has(p))
      .sort((a, b) => used(a) - used(b) || a.localeCompare(b))
      .at(0)
  }

  async #reclaim(plugin: string, need: Need): Promise<void> {
    const abort = new AbortController()
    let timer: unknown
    const late = new Promise<'late'>((resolve) => {
      timer = this.#timers.setTimeout(() => resolve('late'), RECLAIM_TIMEOUT_MS)
    })
    // Settles either way, so the plugin's answer after the timeout rejects nothing nobody waits for.
    const answer = this.#deps.reclaim(plugin, need, abort.signal).then(
      () => 'freed' as const,
      (error: unknown) => ({ error }),
    )
    const outcome = await Promise.race([answer, late])
    this.#timers.clearTimeout(timer)
    if (outcome !== 'freed') {
      abort.abort()
      const why =
        outcome === 'late'
          ? `did not free its GPU memory within ${RECLAIM_TIMEOUT_MS / 1000} s`
          : `could not free its GPU memory (${messageOf(outcome.error)})`
      this.#deps.log('warn', `${plugin} ${why} for ${need.by}, so its GPU programs were stopped`)
      await this.#deps.stop(plugin)
    }
    if (this.#turn?.plugin !== plugin) this.#holders.delete(plugin)
    this.#deps.changed()
  }
}
