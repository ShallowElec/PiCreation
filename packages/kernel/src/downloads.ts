/**
 * The download queue every big download goes through: model files, engines, whatever a plugin asks for. Downloads run
 * by priority, then in the order asked, a few at a time, through the Net service; each can be paused, resumed and
 * cancelled, and reports its speed, time left and the mirror serving it. The queue is kept in downloads.json with each
 * file's canonical URLs, so after a restart what was queued or under way carries on from its part file, through the
 * mirrors of then. Request headers (credentials, cookies) are kept there too until the download is done or cancelled,
 * or its owner forgets them, readable by the user only, and never logged or shown.
 */
import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import type { DownloadInfo, DownloadRequest, ModelKind } from '@picreation/plugin-api'
import { z } from 'zod'
import { sha256Of } from './download'
import { toldSchema } from './modelLibrary'
import type { Net, Progress, Served } from './net/service'
import { writeAtomic } from './project'

/** What names one file to download, from a plugin: its canonical URLs, and the size, hash and headers it is fetched with. */
const fileSchema = z.object({
  urls: z.array(z.url({ protocol: /^https?$/ })).min(1),
  size: z.int().min(0).optional(),
  sha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
  headers: z.record(z.string(), z.record(z.string(), z.string())).optional(),
})

// Headers go only to the origin they are keyed by; a key that is no URL's origin would never be sent, or be meant for a
// host the request does not name.
const keyedByOrigin = ({ urls, headers = {} }: z.infer<typeof fileSchema>) =>
  Object.keys(headers).every((key) => urls.some((url) => new URL(url).origin === key))
const KEYED_BY_ORIGIN = { message: 'each key of headers must be the origin of one of urls', path: ['headers'] }

/** A file a plugin downloads itself (`context.net.download`), checked as the queue's are. */
export const netFileSchema = fileSchema.refine(keyedByOrigin, KEYED_BY_ORIGIN)

/** A plugin's request, checked: it comes from plugin code the kernel does not trust with paths. */
export const requestSchema = fileSchema
  .extend({
    file: z.string().min(1),
    into: z.enum(['models', 'data']),
    name: z.string().min(1),
    priority: z.number().optional(),
    model: toldSchema
      .extend({
        site: z.string().optional(),
        page: z.string().optional(),
        siteId: z.string().optional(),
        ref: z.record(z.string(), z.string()).optional(),
        version: z.string().optional(),
      })
      .optional(),
  })
  .refine(keyedByOrigin, KEYED_BY_ORIGIN)

/** Where a download's relative `file` goes in `root`; the path comes from code the kernel does not trust with paths. */
export function within(root: string, file: string): string {
  const target = resolve(root, file)
  if (!target.startsWith(root + sep)) throw new Error(`a download cannot go outside its folder: ${file}`)
  return target
}

/** A request as the queue takes it: the plugin's relative path resolved to where the file goes. */
export interface Wanted extends Omit<DownloadRequest, 'file' | 'into'> {
  /** Absolute. */
  file: string
  /** The model folder, absolute, this file is one of the files of, such as a diffusers pipeline (see `pending`). */
  folder?: string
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
  /** The file was there whole already, so cancelling its folder's download leaves it. */
  found?: true
}

export interface QueueEvents {
  /** The list changed; called a few times a second at most. */
  changed(downloads: DownloadInfo[]): void
  /** A download is done; the queue moves on once this settles. `served` is unset when the file was there already. */
  finished(download: Wanted, served?: Served): Promise<void>
  /** The queue could not be saved, or a stopped download's part file deleted. */
  error(message: string): void
}

/** How often, in ms, progress is passed on: the page and the plugins need it a few times a second at most. */
const EVERY_MS = 250

/** Why a running download was stopped, which decides what it becomes. */
type Stop = 'pause' | 'cancel' | 'close' | 'restart'

const active = (item: Item) => item.state === 'queued' || item.state === 'running' || item.state === 'paused'

export class Downloads {
  readonly #file: string
  readonly #events: QueueEvents
  readonly #net: Pick<Net, 'download'>
  readonly #chunk: number | undefined
  #items: Item[] = []
  /** `fetched` once the file is whole, while `finished` hears of it. */
  readonly #running = new Map<string, { abort: AbortController; progress?: Progress; fetched?: true }>()
  readonly #waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>()
  #parallel = 2
  #timer: NodeJS.Timeout | undefined
  #saving = Promise.resolve()
  #closed = false
  /** The downloads running or being cancelled, until each has settled what it became; close() waits for them. */
  readonly #ending = new Set<Promise<void>>()

  /** `chunk` is the downloader's Range size, smaller in tests. */
  constructor(file: string, events: QueueEvents, net: Pick<Net, 'download'>, options: { chunk?: number } = {}) {
    this.#file = file
    this.#events = events
    this.#net = net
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

  /** How many run at once. */
  limit(parallel: number): void {
    this.#parallel = parallel
    this.#pump()
  }

  list(): DownloadInfo[] {
    return this.#items.map((item) => {
      const progress = this.#running.get(item.id)?.progress
      return {
        id: item.id,
        name: item.name,
        owner: item.owner,
        file: item.file,
        state: item.state,
        priority: item.priority,
        bytes: item.bytes,
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(progress?.bytesPerSecond ? { bytesPerSecond: progress.bytesPerSecond } : {}),
        ...(progress?.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
        ...(progress?.via ? { via: progress.via } : {}),
        ...(item.problem ? { problem: item.problem } : {}),
      }
    })
  }

  /**
   * The models still to come into `root`, one per file or per model folder, whose files count as one: with what the
   * library is to know of them, and their bytes so far and in all (unknown while one file's size is).
   */
  incoming(root: string): { path: string; name: string; kind?: ModelKind; bytes: number; size?: number }[] {
    const by = new Map<string, Item[]>()
    for (const item of this.#items) {
      if (!active(item) || !item.file.startsWith(root + sep)) continue
      const path = item.folder ?? item.file
      by.set(path, [...(by.get(path) ?? []), item])
    }
    const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)
    return [...by].map(([path, items]) => {
      const kind = items.find((i) => i.model?.kind)?.model?.kind
      const sizes = items.flatMap((i) => (i.size === undefined ? [] : [i.size]))
      return {
        path,
        name: items[0]!.name,
        ...(kind ? { kind } : {}),
        bytes: sum(items.map((i) => i.bytes)),
        ...(sizes.length === items.length ? { size: sum(sizes) } : {}),
      }
    })
  }

  /**
   * Queues a download for `owner` and returns its id. A file already queued, paused or under way is that download,
   * resumed if it was paused, and becomes one of the files of the model folder `wanted` names; one that finished, failed
   * or was cancelled is asked for anew.
   */
  add(owner: string, wanted: Wanted, id: string = randomUUID()): string {
    const same = this.#items.find((i) => i.file === wanted.file)
    if (same && active(same)) {
      // Else the folder would count as there while this file of it is still downloading.
      if (wanted.folder !== undefined && same.folder === undefined) {
        Object.assign(same, { folder: wanted.folder, name: wanted.name }, wanted.model ? { model: wanted.model } : {})
        this.#changed(true)
      }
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

  /**
   * Whether a file of the model folder `folder` is not there, so the folder is not yet the model: still to come, failed
   * or cancelled, until the list is cleared of it. One whose file is whole counts as there while `finished` hears of
   * it, so the library, told there, lists the folder.
   */
  pending(folder: string): boolean {
    return this.#items.some((i) => i.folder === folder && i.state !== 'done' && !this.#running.get(i.id)?.fetched)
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

  /**
   * Stops a download for good and deletes what it had. A model folder's files are one model, which some of them are not
   * without the others, so for one of them the folder's download stops: each of its files is cancelled, and those it
   * downloaded are deleted, those it found there are left.
   */
  async cancel(id: string): Promise<void> {
    const item = this.#find(id)
    if (item.state === 'done' || item.state === 'cancelled') return
    const items = item.folder === undefined ? [item] : this.#items.filter((i) => i.folder === item.folder)
    await Promise.all(items.map((i) => this.#cancel(i)))
  }

  async #cancel(item: Item): Promise<void> {
    if (item.state === 'running') {
      this.#running.get(item.id)?.abort.abort('cancel' satisfies Stop)
      return
    }
    if (item.state === 'cancelled' || (item.state === 'done' && item.found)) return
    // Held for close(), or a cancel that ends while closing would be saved after the queue's last save.
    await this.#hold(this.#discard(item, item.state === 'done').then(() => this.#end(item, 'cancelled')))
  }

  /**
   * Drops the request headers of every download of `owner`, as when the user signs out of the site that gave them, and
   * waits for the queue to be saved. One under way starts again from what it has, without them; any other goes on
   * without them when it runs.
   */
  async forget(owner: string): Promise<void> {
    for (const item of this.#items.filter((i) => i.owner === owner && i.headers)) {
      delete item.headers
      if (item.state === 'running') this.#running.get(item.id)?.abort.abort('restart' satisfies Stop)
    }
    await this.#save()
  }

  /**
   * Drops finished, failed and cancelled downloads from the list. A model folder's go only all at once, when none is
   * still to finish or failed: until then they say the folder is not whole, and its done ones are what a cancel deletes.
   */
  clear(): void {
    const open = new Set(this.#items.filter((i) => active(i) || i.state === 'failed').map((i) => i.folder))
    this.#items = this.#items.filter((i) => active(i) || (i.folder !== undefined && open.has(i.folder)))
    this.#changed(true)
  }

  /** Stops what runs, keeping it queued for the next start, and waits for the queue to be saved. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    for (const running of this.#running.values()) running.abort.abort('close' satisfies Stop)
    // A cancel that could not delete its part file fails for its caller; the queue is still saved.
    await Promise.allSettled(this.#ending)
    await this.#save()
  }

  #hold(ending: Promise<void>): Promise<void> {
    const settled = () => this.#ending.delete(ending)
    this.#ending.add(ending)
    void ending.then(settled, settled)
    return ending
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

  /** Deletes a download's part file and, with `whole`, the file it made, unless it found that there. */
  async #discard(item: Item, whole = false): Promise<void> {
    const made = whole && !item.found ? [item.file] : []
    for (const path of [`${item.file}.part`, `${item.file}.part.json`, ...made]) await rm(path, { force: true })
  }

  #pump(): void {
    if (this.#closed) return
    while (this.#running.size < this.#parallel) {
      const next = this.#items.filter((i) => i.state === 'queued').sort((a, b) => b.priority - a.priority || a.order - b.order)[0]
      if (!next) return
      void this.#hold(
        this.#run(next).catch((error: unknown) => this.#events.error(`could not clean up after a download: ${String(error)}`)),
      )
    }
  }

  async #run(item: Item): Promise<void> {
    const abort = new AbortController()
    const running: { abort: AbortController; progress?: Progress; fetched?: true } = { abort }
    this.#running.set(item.id, running)
    this.#set(item, 'running')
    const progress = (p: Progress) => {
      item.bytes = p.bytes
      if (p.total !== undefined) item.size = p.total
      running.progress = p
      this.#changed(false)
    }
    try {
      let served: Served | undefined
      if (await this.#there(item)) item.found = true
      else {
        const { urls, headers, size, sha256 } = item
        const request = {
          urls,
          target: item.file,
          ...(headers ? { headers } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(sha256 ? { sha256 } : {}),
        }
        served = await this.#net.download(request, abort.signal, progress, this.#chunk ? { chunk: this.#chunk } : {})
      }
      if (item.size !== undefined) item.bytes = item.size
      running.fetched = true
      await this.#events.finished(item, served)
      // Its folder's download was cancelled while the library heard of it; the file goes with the folder's others.
      if (item.folder !== undefined && abort.signal.reason === ('cancel' satisfies Stop)) throw new Error('下载已取消')
      this.#end(item, 'done')
    } catch (error) {
      const stop = abort.signal.aborted ? (abort.signal.reason as Stop) : null
      if (stop === 'pause') this.#set(item, 'paused')
      else if (stop === 'close' || stop === 'restart') item.state = 'queued'
      else if (stop === 'cancel') {
        await this.#discard(item, running.fetched)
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
