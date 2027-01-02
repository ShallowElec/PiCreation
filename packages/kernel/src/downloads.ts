/**
 * The download queue every big download goes through: model files, engines, whatever a plugin asks for. Downloads run
 * by priority, then in the order asked, a few at a time, through the Net service; each can be paused, resumed and
 * cancelled, and reports its speed, time left and the mirror serving it. Pages see the files of one model as one
 * download in parts (`groups`), which pausing, resuming and cancelling act on as a whole. The queue is kept in
 * downloads.json with each file's canonical URLs, so after a restart what was queued or under way carries on from its
 * part file, through the mirrors of then. Request headers (credentials, cookies) are kept there too until the download
 * is done or cancelled, or its owner forgets them, readable by the user only, and never logged or shown.
 */
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, rmdir, stat } from 'node:fs/promises'
import { dirname, resolve, sep } from 'node:path'
import type { DownloadInfo, DownloadRequest, ModelKind } from '@picreation/plugin-api'
import { z } from 'zod'
import { HttpError, sha256Of } from './download'
import { workUnderWay } from './downloadWork'
import { behindSentence } from './installFailure'
import { toldSchema } from './modelLibrary'
import type { Net, Progress, Served, TransferOptions } from './net/service'
import { writeAtomic } from './project'
import type { DownloadGroup, DownloadPart, DownloadStage } from './shared/models'
import { inWords, isFull, NO_ROOM, type Worded } from './shared/reason'
import { KernelError } from './shared/rpc'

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
    group: z.object({ id: z.string().min(1), name: z.string().min(1) }).optional(),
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
  /** The person whose login `headers` carry, so their signing out forgets only theirs (`forget`). */
  account?: string
}

interface Item extends Wanted {
  id: string
  owner: string
  state: DownloadInfo['state']
  priority: number
  bytes: number
  problem?: string
  /** What the source or the system said of it, which `problem` puts into a sentence. */
  detail?: string
  /** Counts up, so equal priorities keep the order they were asked in. */
  order: number
  /** The file was there whole already, so cancelling its download leaves it. */
  found?: true
  /** The outermost folder made for the file, absolute, which a cancel removes again once it is empty. */
  made?: string
  /**
   * The other downloads that asked for the file while it or the download it is a part of was under way (`add`), first
   * first: when that download is cancelled, it goes on as a part of the first of them that still wants it, rather than
   * being deleted.
   */
  also?: Asker[]
  /** A second request's cancellation id, retained when that request takes over the file. */
  claim?: string
  /** The source that delivers its attempt under way, once one has; between attempts, the last attempt's. */
  source?: { id: string; name: string }
  /** The sources, by id, whose attempts failed, which a retry does not take again. */
  avoid?: string[]
  /** When it was done, in ms since the epoch. */
  ended?: number
  /** The first run's starter plan it was queued for (`forStarter`), by id. */
  starter?: string
  /** When a requested cancellation becomes final, in ms since the epoch. */
  cancelAt?: number
  /** The active state a grace cancellation stopped, so undo restores only that work. */
  cancelSoonState?: 'queued' | 'running'
}

/** Who asked for a file, as much as says which download it is a part of (`keyOf`). */
type Asker = Pick<Item, 'owner' | 'folder' | 'group' | 'claim'>

/** A download under way: how to stop it, and what it last said. */
interface Running {
  abort: AbortController
  progress?: Progress
  /** Every byte is there; set while `finished` hears of it. */
  fetched?: true
  /** Every byte is there, and its SHA-256 is being checked. */
  verifying?: true
}

export interface QueueEvents {
  /** Someone asked for the file of download `id`: `queued` for them now, or there or under way already. */
  asked?(id: string, queued: boolean): void
  /** `file` could not be downloaded, for `error`, which the list tells in words. */
  failed?(file: string, error: unknown): void
  /** The list changed; called a few times a second at most. */
  changed(downloads: DownloadInfo[]): void
  /** A download is done; the queue moves on once this settles. `served` is unset when the file was there already. */
  finished(download: Wanted, served?: Served): Promise<void>
  /** A cancel deleted `file`, which was done and which `finished` was told of. */
  deleted?(file: string): void
  /**
   * The SHA-256 held for `file` while it is still `size` bytes changed at `modified`, as the model library worked it out,
   * so a file there already is not read again to check it: a model's weights take minutes to hash.
   */
  hashed?(file: string, at: { size: number; modified: number }): string | undefined
  /** Why nothing can go to `file` now, as the user reads it, which fails its download before anything is fetched. */
  blocked?(file: string): Promise<string | undefined>
  /** Whether `folder` stays even when a cancel leaves it empty, as the folder downloads go to, which the app lists. */
  kept?(folder: string): boolean
  /** The queue could not do `what`: save its list, or delete a stopped download's part file. */
  error(what: string, error: unknown): void
}

/** How often, in ms, progress is passed on: the page and the plugins need it a few times a second at most. */
const EVERY_MS = 250
/** How far back, in seconds, a download's speeds are kept: enough for a small chart of the last minute. */
const HISTORY_S = 60
/** The whole seconds of speed a download's time left is worked out from, each of which must have heard one. */
const PACE_S = 5

/**
 * Which download a file is a part of: its model folder, whose files are one model; else the group its asker named by an
 * id of its own (`group.id`), never by what the group is called, which two downloads may share; else itself.
 */
const keyFor = (item: Asker, id: string) =>
  item.folder !== undefined ? `folder:${item.folder}` : item.group !== undefined ? `group:${item.owner}:${item.group.id}` : `file:${id}`

const keyOf = (item: Item) => keyFor(item, item.id)
const requestedBy = (item: Item, key: string) => keyOf(item) === key || item.also?.some((a) => keyFor(a, item.id) === key)

/** What decides a download's state, first first: one failed file fails it, and one still fetching outweighs one checking. */
const STAGES: readonly DownloadStage[] = ['failed', 'running', 'verifying', 'queued', 'paused', 'cancelled', 'done']

const sum = (values: number[]) => values.reduce((a, b) => a + b, 0)

/** The system's codes for a connection that could not be made or broke off, Node's and its fetch's (undici's). */
const NO_CONNECTION = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_SOCKET',
])

/**
 * The sources the next attempt at `item` is to leave out, by id. A failed file is tried from another than the one that
 * delivered most of its last attempt: bytes that failed their SHA-256 would come from there again, and a source that
 * failed otherwise is the likeliest to fail again.
 */
const toAvoid = (item: Item): string[] | undefined =>
  item.state === 'failed' && item.source ? [...new Set([...(item.avoid ?? []), item.source.id])] : item.avoid

/**
 * Why a download failed, as a sentence the user reads. The downloader gives its own reasons in words already; what a
 * source or the download folder refuses is put into words here, the rest as everywhere.
 */
function problemOf(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  // A model's site, unlike where the app fetches its runtimes, can be signed in to.
  if (error instanceof HttpError && (error.status === 401 || error.status === 403)) return '下载源拒绝访问：先在网站上登录或填写访问令牌'
  const errno = (e: unknown) => (e instanceof Error ? (e as NodeJS.ErrnoException).code : undefined)
  const code = errno(error) ?? errno(error instanceof Error ? error.cause : undefined)
  if (isFull(error)) return NO_ROOM
  if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') return '没有写入下载文件夹的权限'
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return '找不到下载源：检查网络或代理'
  if ((code && NO_CONNECTION.has(code)) || message === 'fetch failed') return '无法连接下载源：检查网络或代理后重试'
  return inWords(error) ?? '下载失败，请重试'
}

/** Why a running download was stopped, which decides what it becomes. */
type Stop = 'pause' | 'cancel' | 'cancel-soon' | 'close' | 'restart'

const CANCEL_SOON_MS = 8_000

const active = (item: Item) => item.state === 'queued' || item.state === 'running' || item.state === 'paused'

export class Downloads {
  readonly #file: string
  readonly #events: QueueEvents
  readonly #net: Pick<Net, 'download'>
  readonly #chunk: number | undefined
  readonly #now: () => number
  #items: Item[] = []
  /** Worker-side ownership is per file, not per plugin or account. A second requester makes it shared. */
  readonly #agents = new WeakMap<Item, string>()
  readonly #running = new Map<string, Running>()
  /** By download id: its speed in each of the last HISTORY_S seconds it was under way, by second since the epoch. */
  readonly #speeds = new Map<string, Map<number, number>>()
  readonly #waiting = new Map<string, { resolve(): void; reject(error: Error): void }[]>()
  #parallel = 2
  #timer: NodeJS.Timeout | undefined
  #saving = Promise.resolve()
  #closed = false
  readonly #cancelTimers = new Map<string, NodeJS.Timeout>()
  /** The running files an expiry has committed to cancelling, even if their first abort was for the grace window. */
  readonly #cancelling = new Set<string>()
  /** The downloads running or being cancelled, until each has settled what it became; close() waits for them. */
  readonly #ending = new Set<Promise<void>>()

  /** `chunk` is the downloader's Range size, smaller in tests; `now` the clock speeds and ends are timed by. */
  constructor(file: string, events: QueueEvents, net: Pick<Net, 'download'>, options: { chunk?: number; now?: () => number } = {}) {
    this.#file = file
    this.#events = events
    this.#net = net
    this.#chunk = options.chunk
    this.#now = options.now ?? Date.now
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
    const expiring = new Set<string>()
    for (const item of this.#items) {
      // Queues saved before shared requests had cancellation ids still have their group identities.
      for (const other of item.also ?? []) if (other.group && !other.folder) other.claim ??= randomUUID()
      if (item.cancelAt === undefined) continue
      if (item.cancelAt <= this.#now()) expiring.add(keyOf(item))
      else this.#armCancel(item.id, item.cancelAt)
    }
    await Promise.all([...expiring].map((key) => this.cancel(this.#items.find((item) => keyOf(item) === key)!.id)))
    this.#pump()
  }

  /** How many run at once. */
  limit(parallel: number): void {
    this.#parallel = parallel
    this.#pump()
  }

  list(): DownloadInfo[] {
    return this.#items.map((item) => {
      const running = this.#running.get(item.id)
      const progress = item.state === 'running' && !running?.verifying && !running?.abort.signal.aborted ? running?.progress : undefined
      const shared = item.also?.flatMap((a) => (a.owner === item.owner && a.group && a.claim ? [{ group: a.group.id, id: a.claim }] : []))
      return {
        id: item.id,
        name: item.name,
        owner: item.owner,
        ...(item.group ? { group: item.group.id } : {}),
        ...(shared?.length ? { shared } : {}),
        file: item.file,
        state: item.state,
        priority: item.priority,
        bytes: item.bytes,
        ...(item.size !== undefined ? { size: item.size } : {}),
        ...(progress?.bytesPerSecond ? { bytesPerSecond: progress.bytesPerSecond } : {}),
        ...(progress?.etaSeconds !== undefined ? { etaSeconds: progress.etaSeconds } : {}),
        ...(progress?.via ? { via: progress.via } : {}),
        ...(item.problem ? { problem: item.problem } : {}),
        ...(item.detail ? { detail: item.detail } : {}),
      }
    })
  }

  /**
   * The downloads as pages show them, the files of one model as one, in the order first asked. `models` is the library's
   * folder: a download into it says where it went.
   */
  groups(models: string): DownloadGroup[] {
    const by = new Map<string, Item[]>()
    for (const item of this.#items) by.set(keyOf(item), [...(by.get(keyOf(item)) ?? []), item])
    const second = Math.floor(this.#now() / 1000)
    const groups = new Map([...by].map(([key, items]) => [key, this.#group(items, second, models)]))
    let position = 0
    for (const key of new Set(this.#line().map(keyOf))) {
      const group = groups.get(key)
      if (group?.state === 'queued') group.position = ++position
    }
    return [...groups.values()]
  }

  #group(items: Item[], second: number, models: string): DownloadGroup {
    const first = items[0]!
    const parts = items.map((i): DownloadPart => ({
      id: i.id,
      name: i.name,
      ...(i.model?.kind ? { kind: i.model.kind } : {}),
      state: i.state === 'running' && this.#running.get(i.id)?.verifying ? 'verifying' : i.state,
      bytes: i.bytes,
      ...(i.size !== undefined ? { size: i.size } : {}),
    }))
    const state = STAGES.find((s) => parts.some((p) => p.state === s)) ?? 'done'
    const under = state === 'running' || state === 'verifying'
    const bytes = sum(parts.map((p) => p.bytes))
    const sizes = parts.flatMap((p) => (p.size === undefined ? [] : [p.size]))
    const size = sizes.length === parts.length ? sum(sizes) : undefined
    const speedOf = (i: Item) => this.#running.get(i.id)?.progress?.bytesPerSecond ?? 0
    const bytesPerSecond = under ? sum(items.map(speedOf)) : 0
    const speeds = Array.from({ length: HISTORY_S }, (_, k) =>
      sum(items.map((i) => this.#speeds.get(i.id)?.get(second - HISTORY_S + 1 + k) ?? 0)),
    )
    // Until a download has come in for a few whole seconds, just started, resumed or after a stall, the time left would
    // go by a speed of a moment and read hours; it is said once it can go by a steady pace.
    const recent = speeds.slice(-PACE_S - 1, -1)
    const pace = under && recent.every((s) => s > 0) ? sum(recent) / PACE_S : 0
    // Under way, the fastest file that has heard from a source names it, and none has while it still connects: a file
    // done or failed before names where it came from, not where this attempt does. Else the one that failed, or the first
    // that was fetched.
    const fetching = items.filter((i) => i.state === 'running').sort((a, b) => speedOf(b) - speedOf(a))
    const source = (under ? fetching : [...items.filter((i) => i.state === 'failed'), ...items]).find((i) => i.source)?.source
    const problem = items.find((i) => i.state === 'failed')?.problem
    // The part the download is named after says what it is and where it went: a model or video, else the one asked for
    // last, as an asker queues what a model needs before the model.
    const named = items.find((i) => i.model?.kind === 'model' || i.model?.kind === 'video') ?? items.at(-1)!
    const kind = named.model?.kind
    const path = first.folder ?? named.file
    const page = items.find((i) => i.model?.page)?.model?.page
    const starter = items.find((i) => i.starter)?.starter
    const ended = Math.max(0, ...items.map((i) => i.ended ?? 0))
    return {
      id: first.id,
      name: first.group?.name ?? first.name,
      ...(kind ? { kind } : {}),
      state,
      parts,
      bytes,
      ...(size !== undefined ? { size } : {}),
      ...(bytesPerSecond ? { bytesPerSecond } : {}),
      ...(pace && size !== undefined ? { etaSeconds: Math.max(0, (size - bytes) / pace) } : {}),
      ...(under ? { speeds } : {}),
      ...(source ? { source: source.name } : {}),
      ...(problem ? { problem } : {}),
      ...(path.startsWith(models + sep) ? { path } : {}),
      ...(state === 'done' && ended ? { ended } : {}),
      ...(page ? { page } : {}),
      ...(starter ? { starter } : {}),
      ...(items.some((i) => i.cancelAt !== undefined || (i.state !== 'cancelled' && this.#cancelling.has(i.id)))
        ? { cancelPending: true }
        : {}),
    }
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
    return [...by].map(([path, items]) => {
      const first = items[0]!
      const kind = items.find((i) => i.model?.kind)?.model?.kind
      const sizes = items.flatMap((i) => (i.size === undefined ? [] : [i.size]))
      return {
        path,
        // A file of no folder is a model of its own, whatever download in parts it came in.
        name: first.folder !== undefined && first.group ? first.group.name : first.name,
        ...(kind ? { kind } : {}),
        bytes: sum(items.map((i) => i.bytes)),
        ...(sizes.length === items.length ? { size: sum(sizes) } : {}),
      }
    })
  }

  /**
   * Queues a download for `owner` and returns its id. A file already queued, paused or under way is that download,
   * resumed if it was paused, and becomes one of the files of the model folder `wanted` names. So is one done as a part
   * of a download still under way, which would delete it if cancelled. One that finished otherwise, failed or was
   * cancelled is asked for anew.
   */
  add(owner: string, wanted: Wanted, id: string = randomUUID()): string {
    const work = workUnderWay.getStore()
    work?.signal.throwIfAborted()
    const same = this.#items.find((i) => i.file === wanted.file)
    // A plugin retry must not replace a failed file while another page's cancellation still owns it.
    if (same?.state === 'failed' && (same.cancelAt !== undefined || this.#cancelling.has(same.id)))
      throw new KernelError('conflict', '下载已取消，无法重试')
    const finishedGroup = same?.state === 'done' && keyOf(same)
    const held = finishedGroup && this.#items.some((i) => active(i) && requestedBy(i, finishedGroup))
    if (same && (active(same) || held)) {
      // Continuing the same model from the library must withdraw the group's pending cancellation.
      // A different group sharing this file must not undo the original group's cancellation.
      if (
        same.cancelAt !== undefined &&
        same.group &&
        same.owner === owner &&
        same.group.id === wanted.group?.id &&
        same.folder === wanted.folder
      ) {
        this.resume(same.id)
        return same.id
      }
      let joined = false
      // Else the folder would count as there while this file of it is still downloading.
      if (!held && wanted.folder !== undefined && same.folder === undefined) {
        this.#alsoFor(same, { owner: same.owner, ...(same.group ? { group: same.group } : {}) })
        const group = wanted.group !== undefined ? { group: wanted.group } : {}
        Object.assign(same, { folder: wanted.folder, name: wanted.name }, group, wanted.model ? { model: wanted.model } : {})
        this.#changed(true)
      } else {
        const folder = wanted.folder !== undefined ? { folder: wanted.folder } : {}
        joined = this.#alsoFor(same, { owner, ...folder, ...(wanted.group !== undefined ? { group: wanted.group } : {}) })
      }
      // This file alone: the others of a download in parts were paused as they were.
      // A grace cancellation is still aborting this file. Let that attempt settle before the new owner starts it.
      if (same.state === 'paused' && !this.#running.has(same.id)) {
        this.#requeue(same)
        this.#changed(true)
        this.#pump()
      } else if (joined) this.#changed(true)
      if (this.#agents.get(same) !== work?.agent) this.#agents.delete(same)
      work?.file(this, same.id)
      this.#events.asked?.(same.id, false)
      return same.id
    }
    if (this.#items.some((i) => (i !== same && i.id === id) || i.claim === id || i.also?.some((a) => a.claim === id)))
      throw new KernelError('conflict', '下载标识重复')
    // A retry of the same shared file replaces its transfer, not the other models' requests for it.
    const shared =
      same?.state === 'failed' &&
      same.owner === owner &&
      same.folder === wanted.folder &&
      same.sha256 === wanted.sha256 &&
      same.group &&
      same.also &&
      wanted.group &&
      requestedBy(same, keyFor({ owner, group: wanted.group }, same.id))
        ? { group: same.group, also: same.also, ...(same.claim && { claim: same.claim }) }
        : undefined
    if (same) this.#items = this.#items.filter((i) => i !== same)
    const order = Math.max(0, ...this.#items.map((i) => i.order)) + 1
    // Asked for anew, as an engine's 重试 does, it is the same file: where it went wrong it would again.
    const avoid = same && toAvoid(same)
    this.#items.push({
      ...wanted,
      ...shared,
      id,
      owner,
      state: 'queued',
      priority: wanted.priority ?? 0,
      bytes: 0,
      order,
      ...(avoid ? { avoid } : {}),
    })
    this.#events.asked?.(id, true)
    if (work) {
      if (!shared) this.#agents.set(this.#items.at(-1)!, work.agent)
      work.file(this, id)
    }
    this.#changed(true)
    this.#pump()
    return id
  }

  /** Notes that download `asker`, unless it is the one `item` is a part of already, wants `item` too. */
  #alsoFor(item: Item, asker: Asker): boolean {
    if (requestedBy(item, keyFor(asker, item.id))) return false
    if (asker.group && !asker.folder) asker.claim = randomUUID()
    ;(item.also ??= []).push(asker)
    return true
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

  /**
   * Notes that the files `ids` were queued for the first run's starter plan `plan`, so a page tells the plan's download
   * by the plan's id rather than by the page the site kit read, which need not be the address the plan names.
   */
  forStarter(ids: readonly string[], plan: string): void {
    for (const item of this.#items) if (ids.includes(item.id)) item.starter = plan
    this.#changed(true)
  }

  /** Stops the download the file `id` is a part of where it is; it keeps what it has and carries on when resumed. */
  pause(id: string): void {
    for (const item of this.#members(id)) {
      if (item.state === 'running') this.#running.get(item.id)?.abort.abort('pause' satisfies Stop)
      else if (item.state === 'queued') this.#set(item, 'paused')
    }
  }

  /** A starter retry must still name its failed group at the moment it is queued, not merely when the page last saw it. */
  resume(id: string, starter?: string): void {
    const members = this.#members(id)
    const failed = members.some((i) => i.state === 'failed')
    if ((failed || starter !== undefined) && members.some((i) => i.cancelAt !== undefined || this.#cancelling.has(i.id)))
      throw new KernelError('conflict', '下载已取消，无法重试')
    if (starter !== undefined) {
      if (!failed || !members.some((i) => i.starter === starter)) throw new KernelError('conflict', '下载状态已变化，请查看下载队列')
      if (members.some((i) => i.state === 'paused' || i.state === 'cancelled' || this.#running.get(i.id)?.abort.signal.aborted))
        throw new KernelError('conflict', '下载已暂停或取消，请查看下载队列')
    }
    this.#clearCancelSoon(members)
    for (const item of members) {
      if (item.cancelSoonState && this.#running.has(item.id)) continue
      delete item.cancelSoonState
      this.#requeue(item)
      if (active(item)) workUnderWay.getStore()?.file(this, item.id)
    }
    this.#changed(true)
    this.#pump()
  }

  /** Stops a download now but keeps its partial files until its cancellation becomes final in eight seconds. */
  async cancelSoon(id: string): Promise<void> {
    const members = this.#members(id)
    const at = members.find((item) => item.cancelAt !== undefined)?.cancelAt ?? this.#now() + CANCEL_SOON_MS
    for (const item of members) {
      if (item.also?.length) {
        // Another download still needs this file, so its transfer keeps going until final cancellation hands it on.
      } else if (item.state === 'running') {
        item.cancelSoonState = 'running'
        item.state = 'paused'
        this.#running.get(item.id)?.abort.abort('cancel-soon' satisfies Stop)
      } else if (item.state === 'queued') {
        item.cancelSoonState = 'queued'
        item.state = 'paused'
      }
      item.cancelAt ??= at
    }
    this.#armCancel(id, at)
    this.#changed(true)
    await this.#saving
  }

  /** Withdraws a grace cancellation and restores only the work it stopped. */
  undoCancelSoon(id: string): void {
    const members = this.#members(id)
    this.#clearCancelSoon(members)
    for (const item of members) {
      if (this.#running.has(item.id) || !item.cancelSoonState) continue
      delete item.cancelSoonState
      item.state = 'queued'
    }
    this.#changed(true)
    this.#pump()
  }

  #armCancel(id: string, at: number): void {
    const members = this.#members(id)
    const key = keyOf(members[0]!)
    clearTimeout(this.#cancelTimers.get(key))
    this.#cancelTimers.set(
      key,
      setTimeout(
        () => {
          this.#cancelTimers.delete(key)
          const item = this.#items.find((candidate) => keyOf(candidate) === key && candidate.cancelAt === at)
          if (item) void this.cancel(item.id).catch((error: unknown) => this.#events.error('could not cancel a download', error))
        },
        Math.max(0, at - this.#now()),
      ),
    )
  }

  #clearCancelSoon(members: Item[]): void {
    const key = keyOf(members[0]!)
    clearTimeout(this.#cancelTimers.get(key))
    this.#cancelTimers.delete(key)
    for (const item of members) delete item.cancelAt
  }

  #requeue(item: Item): void {
    if (item.state !== 'paused' && item.state !== 'failed') return
    const avoid = toAvoid(item)
    if (avoid) item.avoid = avoid
    delete item.problem
    delete item.detail
    item.state = 'queued'
  }

  /** Moves the download the file `id` is a part of to the front of the line. */
  first(id: string): void {
    const top = Math.max(...this.#items.map((i) => i.priority)) + 1
    for (const item of this.#members(id).filter(active)) item.priority = top
    this.#changed(true)
    this.#pump()
  }

  /** A plugin may withdraw only its own request, including one that has no file exclusively to itself. */
  #pluginRequest(id: string, owner: string, group: string | undefined): string | undefined {
    for (const item of this.#items) {
      if (item.owner === owner && (item.id === id || item.claim === id) && (group === undefined || item.group?.id === group))
        return keyOf(item)
      const other = item.also?.find((a) => a.claim === id && a.owner === owner && (group === undefined || a.group?.id === group))
      if (other) return keyFor(other, item.id)
    }
  }

  /**
   * Stops the download the file `id` is a part of for good and deletes what it had: every file of it, done ones too,
   * as what is left of a download called off is no model (a pipeline's configs without its weights would be listed as
   * one), less those it found there, and the folders it made once they are empty. A file another download asked for
   * too is neither stopped nor deleted but goes on as a part of that one (`also`), and the files this one asked other
   * downloads for are no longer wanted by it.
   */
  async cancel(id: string, by?: { owner: string; group?: string }): Promise<void> {
    const key = by ? this.#pluginRequest(id, by.owner, by.group) : keyOf(this.#find(id))
    if (!key) return
    const members = this.#items.filter((i) => (!by || i.owner === by.owner) && keyOf(i) === key)
    if (members.length) this.#clearCancelSoon(members)
    for (const item of members) delete item.cancelSoonState
    let released = false
    for (const item of this.#items) {
      if (!item.also) continue
      const index = item.also.findIndex((a) => (!by || a.owner === by.owner) && keyFor(a, item.id) === key)
      if (index < 0) continue
      released = true
      if (item.also.length === 1) delete item.also
      else item.also.splice(index, 1)
    }
    if (!released && members.every((i) => i.state === 'done' || i.state === 'cancelled')) return
    const left = members.filter((i) => !this.#handOn(i))
    if (released || left.length < members.length) this.#changed(true)
    if (left.length < members.length) this.#pump()
    await Promise.all(left.map((i) => this.#cancel(i)))
  }

  /** Makes `item`, of a download being cancelled, a part of the first other download that asked for it; false with none. */
  #handOn(item: Item): boolean {
    const next = item.also?.[0]
    if (!next || item.state === 'cancelled') return false
    if (item.also!.length > 1) item.also = item.also!.slice(1)
    else delete item.also
    item.owner = next.owner
    if (next.claim) item.claim = next.claim
    else delete item.claim
    if (next.folder !== undefined) item.folder = next.folder
    else delete item.folder
    if (next.group !== undefined) item.group = next.group
    else delete item.group
    return true
  }

  /** A second request for the library item can join it without the plugin enqueuing each file a second time. */
  share(id: string): void {
    const item = this.#items.find((i) => i.id === id)
    if (item && this.#agents.delete(item)) this.#events.asked?.(id, false)
  }

  /** The worker may stop a group only while the same agent alone wants every file in it. */
  solelyFor(id: string, agent: string): boolean {
    const file = this.#items.find((i) => i.id === id)
    if (!file) return false
    const key = keyOf(file)
    return this.#items.every((item) => keyOf(item) !== key || this.#agents.get(item) === agent)
  }

  /** The ids of the files `cancel` calls off with the file `id`, itself among them. */
  filesOf(id: string): string[] {
    return this.#members(id).map((item) => item.id)
  }

  /** The files of the download the file `id` is a part of, itself among them. */
  #members(id: string): Item[] {
    const key = keyOf(this.#find(id))
    return this.#items.filter((i) => keyOf(i) === key)
  }

  async #cancel(item: Item): Promise<void> {
    if (this.#running.has(item.id)) {
      this.#cancelling.add(item.id)
      this.#running.get(item.id)?.abort.abort('cancel' satisfies Stop)
      return
    }
    if (item.state === 'cancelled' || (item.state === 'done' && item.found)) return
    // Held for close(), or a cancel that ends while closing would be saved after the queue's last save.
    this.#cancelling.add(item.id)
    try {
      await this.#hold(this.#discard(item, item.state === 'done').then(() => this.#end(item, 'cancelled')))
    } finally {
      this.#cancelling.delete(item.id)
    }
  }

  /**
   * Drops the request headers of every download of `owner` that carry `account`'s login, as when they sign out of the
   * site that gave them, and waits for the queue to be saved. One under way starts again from what it has, without them;
   * any other goes on without them when it runs.
   */
  async forget(owner: string, account: string): Promise<void> {
    for (const item of this.#items.filter((i) => i.owner === owner && i.account === account && i.headers)) {
      delete item.headers
      if (item.state === 'running') this.#running.get(item.id)?.abort.abort('restart' satisfies Stop)
    }
    await this.#save()
  }

  /**
   * Drops finished, failed and cancelled downloads from the list. A download in parts goes only all at once, once none
   * of its files is still to finish, nor, for a model folder, failed: until then a folder's say it is not whole, and its
   * done ones are what a cancel deletes.
   */
  clear(): void {
    const kept = new Set<string>()
    for (const i of this.#items) {
      if (!active(i) && i.cancelAt === undefined && !(i.state === 'failed' && i.folder !== undefined)) continue
      kept.add(keyOf(i))
      for (const a of i.also ?? []) kept.add(keyFor(a, i.id))
    }
    this.#items = this.#items.filter((i) => kept.has(keyOf(i)))
    this.#changed(true)
  }

  /** Stops what runs, keeping it queued for the next start, and waits for the queue to be saved. */
  async close(): Promise<void> {
    this.#closed = true
    clearTimeout(this.#timer)
    for (const timer of this.#cancelTimers.values()) clearTimeout(timer)
    this.#cancelTimers.clear()
    for (const running of this.#running.values()) running.abort.abort('close' satisfies Stop)
    // A cancel that could not delete its part file fails for its caller; the queue is still saved.
    await Promise.allSettled(this.#ending)
    await this.#keep()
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

  #end(item: Item, state: 'done' | 'failed' | 'cancelled', why?: Worded): void {
    if (why) Object.assign(item, { problem: why.message, ...(why.detail && { detail: why.detail }) })
    // Credentials and cookies are kept no longer than they are needed; a failed download keeps them to be resumed.
    if (state !== 'failed') delete item.headers
    if (state === 'done') {
      item.ended = this.#now()
      delete item.avoid
    }
    this.#speeds.delete(item.id)
    this.#set(item, state)
    const waiting = this.#waiting.get(item.id) ?? []
    this.#waiting.delete(item.id)
    for (const w of waiting) {
      if (state === 'done') w.resolve()
      else w.reject(new Error(why?.message ?? '下载已取消'))
    }
  }

  /**
   * Deletes a download's part file and, with `whole`, the file it made, unless it found that there; then the folders
   * its download made that it leaves empty.
   */
  async #discard(item: Item, whole = false): Promise<void> {
    const made = whole && !item.found ? [item.file] : []
    for (const path of [`${item.file}.part`, `${item.file}.part.json`, ...made]) await rm(path, { force: true })
    if (made.length) this.#events.deleted?.(item.file)
    await this.#prune(item)
  }

  /**
   * Removes the empty folders from the file's up to the outermost one any file of its download made around it. Each
   * file of the download does so once it is gone, so the last to go removes the folders the others shared with it.
   */
  async #prune(item: Item): Promise<void> {
    const key = keyOf(item)
    const tops = this.#items.flatMap((i) => (keyOf(i) === key && i.made && item.file.startsWith(i.made + sep) ? [i.made] : []))
    const top = tops.sort((a, b) => a.length - b.length)[0]
    if (top === undefined) return
    for (let folder = dirname(item.file); folder === top || folder.startsWith(top + sep); folder = dirname(folder)) {
      if (this.#events.kept?.(folder)) return
      try {
        await rmdir(folder)
      } catch (error) {
        // A folder another file of the download removed already is no reason to stop; one with something in it is.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return
      }
    }
  }

  /** The queued files in the order they start. */
  #line(): Item[] {
    return this.#items.filter((i) => i.state === 'queued').sort((a, b) => b.priority - a.priority || a.order - b.order)
  }

  #pump(): void {
    if (this.#closed) return
    while (this.#running.size < this.#parallel) {
      const next = this.#line()[0]
      if (!next) return
      void this.#hold(this.#run(next).catch((error: unknown) => this.#events.error('could not clean up after a download', error)))
    }
  }

  async #run(item: Item): Promise<void> {
    const abort = new AbortController()
    const running: Running = { abort }
    this.#running.set(item.id, running)
    // Each attempt names the source that delivers it, once one does; the last attempt's is kept until here, for `#requeue`
    // to avoid.
    delete item.source
    this.#set(item, 'running')
    const progress = (p: Progress) => {
      item.bytes = p.bytes
      if (p.total !== undefined) item.size = p.total
      if (p.source) item.source = p.source
      running.progress = p
      this.#sample(item.id, p.bytesPerSecond ?? 0)
      this.#changed(false)
    }
    const verifying = () => {
      running.verifying = true
      this.#changed(false)
    }
    try {
      const blocked = await this.#events.blocked?.(item.file)
      if (blocked) throw new Error(blocked)
      let served: Served | undefined
      if (await this.#there(item, verifying, abort.signal)) item.found = true
      else {
        const { urls, headers, size, sha256 } = item
        const request = {
          urls,
          target: item.file,
          ...(headers ? { headers } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(sha256 ? { sha256 } : {}),
        }
        const options: TransferOptions = {
          verifying,
          ...(this.#chunk ? { chunk: this.#chunk } : {}),
          ...(item.avoid ? { avoid: item.avoid } : {}),
        }
        // Made here rather than by the downloader, which would not say which folder it made, for a cancel to remove.
        const made = await mkdir(dirname(item.file), { recursive: true })
        if (made !== undefined) item.made = made
        served = await this.#net.download(request, abort.signal, progress, options)
      }
      if (item.size !== undefined) item.bytes = item.size
      running.fetched = true
      await this.#events.finished(item, served)
      // Its download was cancelled while the library heard of it; the file goes with its others.
      if (abort.signal.reason === ('cancel' satisfies Stop) || abort.signal.reason === ('cancel-soon' satisfies Stop))
        throw new Error('下载已取消')
      this.#end(item, 'done')
    } catch (error) {
      const stop = abort.signal.aborted ? (abort.signal.reason as Stop) : null
      if (stop === 'pause') this.#set(item, 'paused')
      else if (stop === 'close' || stop === 'restart') item.state = 'queued'
      else if (stop === 'cancel' || (stop === 'cancel-soon' && this.#cancelling.delete(item.id))) {
        this.#cancelling.delete(item.id)
        await this.#discard(item, running.fetched)
        this.#end(item, 'cancelled')
      } else if (stop === 'cancel-soon') {
        const requeue = item.cancelAt === undefined || item.also?.length
        if (requeue) {
          if (item.cancelAt === undefined) delete item.cancelSoonState
          item.state = 'queued'
          this.#changed(true)
        } else if (item.cancelAt !== undefined) this.#set(item, 'paused')
      } else {
        this.#events.failed?.(item.file, error)
        this.#end(item, 'failed', behindSentence(problemOf(error), error))
      }
    } finally {
      this.#running.delete(item.id)
      this.#pump()
    }
  }

  /** Whether the file is there already, whole and checked: downloaded before, or by another tool into the same place. */
  async #there(item: Item, verifying: () => void, signal: AbortSignal): Promise<boolean> {
    const info = await stat(item.file).catch(() => null)
    if (!info?.isFile() || (item.size !== undefined && info.size !== item.size)) return false
    if (!item.sha256) return item.size !== undefined
    // A held hash of other bytes means another file is there, which is fetched again without reading it.
    const held = this.#events.hashed?.(item.file, { size: info.size, modified: info.mtimeMs })
    if (held !== undefined) return held === item.sha256
    verifying()
    return (await sha256Of(item.file, signal)) === item.sha256
  }

  /** Keeps a download's speed for the second it is now: the last it heard in that second. */
  #sample(id: string, bytesPerSecond: number): void {
    const second = Math.floor(this.#now() / 1000)
    const speeds = this.#speeds.get(id) ?? new Map<number, number>()
    speeds.set(second, bytesPerSecond)
    for (const at of speeds.keys()) if (at <= second - HISTORY_S) speeds.delete(at)
    this.#speeds.set(id, speeds)
  }

  /** Passes the list on, at once for a change of state, else at most every EVERY_MS; a change of state is also saved. */
  #changed(state: boolean): void {
    if (state) {
      void this.#keep()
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

  /** Saves the list, which the next change saves again if it cannot be now: nobody waits for it to tell why. */
  #keep(): Promise<void> {
    return this.#save().catch((error: unknown) => this.#events.error('could not keep the download queue', error))
  }

  #save(): Promise<void> {
    const write = () => writeAtomic(this.#file, JSON.stringify(this.#items), 0o600)
    // Saves run one after another; one that failed was reported and does not stop the next.
    this.#saving = this.#saving.then(write, write)
    return this.#saving
  }
}
