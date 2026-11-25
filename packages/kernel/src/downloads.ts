/**
 * The download queue every big download goes through: model files, engines, whatever a plugin asks for. Downloads run
 * by priority, then in the order asked, a few at a time; each can be paused, resumed and cancelled, and reports its
 * speed and time left. The queue is kept in downloads.json, so after a restart what was queued or under way carries on
 * from its part file. Request headers (credentials, cookies) are kept there too, readable by the user only, and never
 * logged or shown.
 */
import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import type { DownloadInfo, DownloadRequest } from '@picreation/plugin-api'
import { z } from 'zod'
import { download, sha256Of } from './download'
import { toldSchema } from './modelLibrary'
import { writeAtomic } from './project'

/** A plugin's request, checked: it comes from plugin code the kernel does not trust with paths. */
export const requestSchema = z.object({
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1),
  file: z.string().min(1),
  into: z.enum(['models', 'data']),
  name: z.string().min(1),
  size: z.int().min(0).optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  priority: z.number().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  model: toldSchema.extend({ site: z.string().optional(), page: z.string().optional() }).optional(),
})

/** A request as the queue takes it: the plugin's relative path resolved to where the file goes. */
export interface Wanted extends Omit<DownloadRequest, 'file' | 'into'> {
  /** Absolute. */
  file: string
}

interface Item extends Wanted {
  id: string
  owner: string
  state: DownloadInfo['state']
  priority: number
  bytes: number
  problem?: string
  /** Counts up, so equal priorities keep the order they were asked in. */
  order: number
}

export interface QueueEvents {
  /** The list changed; called a few times a second at most. */
  changed(downloads: DownloadInfo[]): void
  /** A download is done; the queue moves on once this settles. */
  finished(download: Wanted): Promise<void>
  /** The queue could not be saved, or a stopped download's part file deleted. */
  error(message: string): void
}

/** How often, in ms, progress is passed on: the page and the plugins need it a few times a second at most. */
const EVERY_MS = 250
/** Speed is measured over at least this long, in ms, so it does not jump with every piece. */
const SPEED_MS = 1000

/** Why a running download was stopped, which decides what it becomes. */
type Stop = 'pause' | 'cancel' | 'close'

export class Downloads {
  readonly #file: string
  readonly #events: QueueEvents
  readonly #chunk: number | undefined
  #items: Item[] = []
  readonly #running = new Map<string, { abort: AbortController; speed: { at: number; bytes: number }; bytesPerSecond?: number }>()
  readonly #waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>()
  #parallel = 2
  /** Bytes per second all downloads share; 0 for no limit. */
  #bandwidth = 0
  /** Bytes that may be received now without going over the limit; below 0, the debt to wait off. */
  #allowance = 0
  #refilled = Date.now()
  #timer: NodeJS.Timeout | undefined
  #saving = Promise.resolve()
  #closed = false
  /** The downloads running, until each has settled what it became. */
  readonly #runs = new Set<Promise<void>>()

  /** `chunk` is the downloader's Range size, smaller in tests. */
  constructor(file: string, events: QueueEvents, options: { chunk?: number } = {}) {
    this.#file = file
    this.#events = events
    this.#chunk = options.chunk
  }

  /** Reads the kept queue: what was under way when the app stopped is queued again, then the queue starts. */
  async load(): Promise<void> {
    let kept: Item[] = []
    try {
      kept = JSON.parse(await readFile(this.#file, 'utf8')) as Item[]
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.#items = kept.map((item) => (item.state === 'running' ? { ...item, state: 'queued' } : item))
    this.#pump()
  }

  /** How many run at once, and the bandwidth they share in bytes per second (0 for no limit). */
  limit(parallel: number, bandwidth: number): void {
    this.#parallel = parallel
    this.#bandwidth = bandwidth
    this.#allowance = Math.min(this.#allowance, bandwidth)
    this.#pump()
  }

  list(): DownloadInfo[] {
    return this.#items.map((item) => {
      const running = this.#running.get(item.id)
      const speed = running?.bytesPerSecond
      return {
        id: item.id,
        name: item.name,
        owner: item.owner,
        file: item.file,
        state: item.state,
        priority: item.priority,
        bytes: item.bytes,
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(speed ? { bytesPerSecond: speed } : {}),
        ...(speed && item.size ? { etaSeconds: Math.max(0, (item.size - item.bytes) / speed) } : {}),
        ...(item.problem ? { problem: item.problem } : {}),
      }
    })
  }

  /**
   * Queues a download for `owner` and returns its id. A file already queued, paused or under way is that download,
   * resumed if it was paused; one that finished, failed or was cancelled is asked for anew.
   */
  add(owner: string, wanted: Wanted, id: string = randomUUID()): string {
    const same = this.#items.find((i) => i.file === wanted.file)
    if (same && (same.state === 'queued' || same.state === 'running' || same.state === 'paused')) {
      if (same.state === 'paused') this.resume(same.id)
      return same.id
    }
    if (same) this.#items = this.#items.filter((i) => i !== same)
    const order = Math.max(0, ...this.#items.map((i) => i.order)) + 1
    this.#items.push({ ...wanted, id, owner, state: 'queued', priority: wanted.priority ?? 0, bytes: 0, order })
    this.#changed(true)
    this.#pump()
    return id
  }

  /** Resolves once the download is done; rejects when it fails or is cancelled. */
  finished(id: string): Promise<void> {
    const item = this.#items.find((i) => i.id === id)
    if (!item) return Promise.reject(new Error('没有这个下载'))
    if (item.state === 'done') return Promise.resolve()
    if (item.state === 'failed' || item.state === 'cancelled') return Promise.reject(new Error(item.problem ?? '下载已取消'))
    return new Promise((resolve, reject) => this.#waiting.set(id, [...(this.#waiting.get(id) ?? []), { resolve, reject }]))
  }

  /** Stops a download where it is; it keeps what it has and carries on when resumed. */
  pause(id: string): void {
    const item = this.#find(id)
    if (item.state === 'running') this.#running.get(id)?.abort.abort('pause' satisfies Stop)
    else if (item.state === 'queued') this.#set(item, 'paused')
  }

  /** Queues a paused or failed download again. */
  resume(id: string): void {
    const item = this.#find(id)
    if (item.state !== 'paused' && item.state !== 'failed') return
    delete item.problem
    this.#set(item, 'queued')
    this.#pump()
  }

  /** Stops a download for good and deletes what it had. */
  async cancel(id: string): Promise<void> {
    const item = this.#find(id)
    if (item.state === 'running') {
      this.#running.get(id)?.abort.abort('cancel' satisfies Stop)
      return
    }
    if (item.state === 'done' || item.state === 'cancelled') return
    await this.#discard(item)
    this.#end(item, 'cancelled')
  }

  /** Drops finished, failed and cancelled downloads from the list. */
  clear(): void {
    this.#items = this.#items.filter((i) => i.state === 'queued' || i.state === 'running' || i.state === 'paused')
    this.#changed(true)
  }

  /** Stops what runs, keeping it queued for the next start, and waits for the queue to be saved. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    for (const running of this.#running.values()) running.abort.abort('close' satisfies Stop)
    await Promise.all(this.#runs)
    await this.#save()
  }

  #find(id: string): Item {
    const item = this.#items.find((i) => i.id === id)
    if (!item) throw new Error('没有这个下载')
    return item
  }

  #set(item: Item, state: Item['state']): void {
    item.state = state
    this.#changed(true)
  }

  #end(item: Item, state: 'done' | 'failed' | 'cancelled', problem?: string): void {
    if (problem) item.problem = problem
    // Credentials and cookies are kept no longer than they are needed; a failed download keeps them to be resumed.
    if (state !== 'failed') delete item.headers
    this.#set(item, state)
    const waiting = this.#waiting.get(item.id) ?? []
    this.#waiting.delete(item.id)
    for (const w of waiting) {
      if (state === 'done') w.resolve()
      else w.reject(new Error(problem ?? '下载已取消'))
    }
  }

  async #discard(item: Item): Promise<void> {
    for (const path of [`${item.file}.part`, `${item.file}.part.json`]) await rm(path, { force: true })
  }

  #pump(): void {
    if (this.#closed) return
    while (this.#running.size < this.#parallel) {
      const next = this.#items.filter((i) => i.state === 'queued').sort((a, b) => b.priority - a.priority || a.order - b.order)[0]
      if (!next) return
      const run = this.#run(next)
        .catch((error: unknown) => this.#events.error(`could not clean up after a download: ${String(error)}`))
        .finally(() => this.#runs.delete(run))
      this.#runs.add(run)
    }
  }

  async #run(item: Item): Promise<void> {
    const abort = new AbortController()
    const running: { abort: AbortController; speed: { at: number; bytes: number }; bytesPerSecond?: number } = {
      abort,
      speed: { at: Date.now(), bytes: item.bytes },
    }
    this.#running.set(item.id, running)
    this.#set(item, 'running')
    const received = (bytes: number, total?: number) => {
      item.bytes = bytes
      if (total !== undefined) item.size = total
      const now = Date.now()
      if (now - running.speed.at >= SPEED_MS) {
        running.bytesPerSecond = ((bytes - running.speed.bytes) * 1000) / (now - running.speed.at)
        running.speed = { at: now, bytes }
      }
      this.#changed(false)
    }
    try {
      if (!(await this.#there(item))) {
        await download({ urls: item.urls, target: item.file, ...pick(item) }, abort.signal, received, {
          ...(this.#chunk ? { chunk: this.#chunk } : {}),
          throttle: (bytes) => this.#throttle(bytes),
        })
      }
      if (item.size !== undefined) item.bytes = item.size
      await this.#events.finished(item)
      this.#end(item, 'done')
    } catch (error) {
      const stop = abort.signal.aborted ? (abort.signal.reason as Stop) : null
      if (stop === 'pause') this.#set(item, 'paused')
      else if (stop === 'close') item.state = 'queued'
      else if (stop === 'cancel') {
        await this.#discard(item)
        this.#end(item, 'cancelled')
      } else this.#end(item, 'failed', error instanceof Error ? error.message : String(error))
    } finally {
      this.#running.delete(item.id)
      this.#pump()
    }
  }

  /** Whether the file is there already, whole and checked: downloaded before, or by another tool into the same place. */
  async #there(item: Item): Promise<boolean> {
    const info = await stat(item.file).catch(() => null)
    if (!info?.isFile() || (item.size !== undefined && info.size !== item.size)) return false
    if (item.sha256) return (await sha256Of(item.file)) === item.sha256
    return item.size !== undefined
  }

  /** Waits off what receiving `bytes` takes at the limit, shared by every download running. */
  async #throttle(bytes: number): Promise<void> {
    if (!this.#bandwidth) return
    const now = Date.now()
    this.#allowance = Math.min(this.#bandwidth, this.#allowance + ((now - this.#refilled) * this.#bandwidth) / 1000) - bytes
    this.#refilled = now
    if (this.#allowance < 0) await new Promise((resolve) => setTimeout(resolve, (-this.#allowance * 1000) / this.#bandwidth))
  }

  /** Passes the list on, at once for a change of state, else at most every EVERY_MS; a change of state is also saved. */
  #changed(state: boolean): void {
    if (state) {
      this.#save().catch((error: unknown) => this.#events.error(`could not keep the download queue: ${String(error)}`))
      clearTimeout(this.#timer)
      this.#timer = undefined
      this.#events.changed(this.list())
      return
    }
    this.#timer ??= setTimeout(() => {
      this.#timer = undefined
      this.#events.changed(this.list())
    }, EVERY_MS)
  }

  #save(): Promise<void> {
    const write = () => writeAtomic(this.#file, JSON.stringify(this.#items), 0o600)
    // Saves run one after another; one that failed was reported and does not stop the next.
    this.#saving = this.#saving.then(write, write)
    return this.#saving
  }
}

/** The optional parts of a request the downloader takes. */
function pick(item: Item) {
  return {
    ...(item.size !== undefined ? { size: item.size } : {}),
    ...(item.sha256 ? { sha256: item.sha256 } : {}),
    ...(item.headers ? { headers: item.headers } : {}),
  }
}
