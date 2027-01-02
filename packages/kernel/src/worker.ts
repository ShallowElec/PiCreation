/**
 * Worker mode, `picreation-kernel --worker`: the kernel on a GPU machine that other kernels, its clients, run pictures
 * on, through an SSH tunnel or on the same machine. It keeps that machine's backends, model library, downloads,
 * runtimes and plugins, and has no projects, pages or agent: those stay with the clients. It listens on 127.0.0.1 only
 * and tells the owner's computer where and with which token, the admin's, in `<data>/worker.json`, which only its user
 * can read; other clients have tokens of their own (`workerClients.ts`), and any number of them run on it at once.
 */
import { execFile } from 'node:child_process'
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, mkdir, open, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Choice, GenerateRequest, LibraryKind, ModelEntry } from '@picreation/plugin-api'
import { z } from 'zod'
import { requireScope } from './auth'
import { Starting, type Backends } from './backend'
import type { Components } from './components'
import type { Contributions } from './contributions'
import { belowFloor } from './diskFloor'
import { requestSchema, within, type Downloads } from './downloads'
import type { FileStore } from './fileStore'
import type { Gpu } from './gpu/probe'
import type { IdleShutdown } from './idleShutdown'
import { createWhole, Held, sweepTakeovers as sweepLockTakeovers, takeLock } from './lock'
import { toldSchema, type ModelLibrary } from './modelLibrary'
import { writeAtomic } from './project'
import { CALLS, type BackendInfo, type BackendSummary, type EnvInfo, type PluginInfo } from './shared/api'
import type { Principal } from './shared/auth'
import {
  mapInputs,
  OWNER,
  pickleFormat,
  STORED as STORED_FILE,
  workerCalls,
  type Account,
  type AskedRequest,
  type PersonPlugin,
  type ServerImporter,
  type ServerView,
  type WorkerState,
} from './shared/calls/worker'
import { canMake, runnableModels } from './shared/image'
import { entryOf, MODEL_FORMATS, pathIn } from './shared/models'
import { because, DISK_FULL, inWords, worded } from './shared/reason'
import { KernelError, type CallContext, type Handlers, type WorkerCalls } from './shared/rpc'
import { engineState, envsOf } from './shared/standing'
import type { WorkerClients } from './workerClients'
import { callerOf, type WorkerJobs } from './workerJobs'
import { carriedTo, type CarriedModels, type Viewer } from './workerCarried'
import { WorkerDownloads } from './workerDownloads'
import type { Asked, DownloadRequests } from './workerRequests'
import type { GpuRate } from './workerRate'
import type { WorkerUsage } from './workerUsage'

/** The worker's calls and files as a client sees them; a client and a worker that differ in it do not talk. */
export const WORKER_PROTOCOL = 3

/** Where a worker tells its client its port and token. */
const WORKER_FILE = 'worker.json'
/** Holds the pid of the worker running on a data folder, so a second one is refused. */
const LOCK_FILE = 'worker.pid'
/** The key of the ids a worker gives choices of no file (`idsKey`), and its length. */
const IDS_KEY_FILE = 'ids.key'
const IDS_KEY_BYTES = 32

/** What `<data>/worker.json` holds while a worker runs; its client reads it back through ssh (`ssh/bootstrap.ts`). */
export const workerFileSchema = z.object({
  port: z.number(),
  token: z.string(),
  protocol: z.number(),
  version: z.string(),
  pid: z.number(),
})
export type WorkerFile = z.infer<typeof workerFileSchema>

/**
 * The calls of `CALLS` a worker answers: those on what its machine has. Projects, documents, views, delivery, the
 * agent, sites, shares and questions to a page are the client's, and a worker answers them as no call at all.
 */
export const workerMachineCalls = Object.fromEntries(Object.entries(CALLS).filter(([, def]) => def.worker !== undefined)) as WorkerCalls<
  typeof CALLS
>

export const servedByWorker = (name: string): name is keyof typeof workerMachineCalls => Object.hasOwn(workerMachineCalls, name)

/** How long `filmTools` waits for a download in one request: `fetch`, which its client asks by, gives up after 5 minutes. */
const FETCHED_MS = 60_000

/** How `installPlugin` names an archive in the worker's store, by its SHA-256. */
const STORED = /^store:([0-9a-f]{64})$/

/** What a plugin declares that only its machine runs; a kernel on the server never runs a plugin that declares any. */
export const MACHINE_KINDS = ['components', 'pythonEnvs', 'starterPlans', 'mirrors', 'toolFolders'] as const

/** The kinds of a backend's library a kernel client may download: model files, never code such as an engine or a node pack. */
const MODEL_ITEMS: ReadonlySet<LibraryKind> = new Set(['model', 'text-encoder', 'vae', 'lora', 'control'])

/** What the client asks the worker to download: a request as a plugin's is checked, into the model library only. */
const downloadSchema = requestSchema.refine((r) => r.into === 'models', {
  message: 'a client downloads into the models only',
  path: ['into'],
})

/** The model an importer's answer names, as `ImportedSettings.model` does; undefined when it names none. */
const modelOf = (found: unknown): { backend: string; id: string } | undefined => {
  const named = z.object({ settings: z.object({ model: z.object({ backend: z.string(), id: z.string() }) }) }).safeParse(found)
  return named.success ? named.data.settings.model : undefined
}

/** `value`, what the client sent, as `schema` reads it; refused as invalid otherwise. */
function read<T>(schema: z.ZodType<T>, value: unknown): T {
  const read = schema.safeParse(value)
  if (!read.success) throw new KernelError('invalid', z.prettifyError(read.error))
  return read.data
}

/** What `bootedAt` reads the time from: `/proc`, the clock's ticks per second, and the uptime the system tells. */
export interface BootClock {
  read(file: string): Promise<string>
  ticksPerSecond(): Promise<number>
  uptime(): number
  now(): number
}

/** USER_HZ, which /proc counts in; asked once, as it never changes. */
let ticks: Promise<number> | undefined

const systemClock: BootClock = {
  read: (file) => readFile(file, 'utf8'),
  ticksPerSecond: () => (ticks ??= promisify(execFile)('getconf', ['CLK_TCK']).then(({ stdout }) => Number(stdout))),
  uptime,
  now: Date.now,
}

/**
 * When this machine started, in ms: the start of its PID 1, from the boot time in `/proc/stat` and PID 1's start in
 * clock ticks after it. On a VM that is its boot; rented machines are mostly containers, where the uptime is the host's
 * and outlives a restart of the container, which is a new start to bill from. Where `/proc/1/stat` cannot be read, the
 * uptime is all there is.
 */
export async function bootedAt(clock: BootClock = systemClock): Promise<number> {
  const init = await clock.read('/proc/1/stat').catch(() => null)
  if (init === null) return clock.now() - clock.uptime() * 1000
  // The fields after the command's name, which may hold spaces and parentheses: the state is field 3, the start 22.
  const started = Number(init.slice(init.lastIndexOf(')') + 2).split(' ')[22 - 3])
  const booted = Number(/^btime (\d+)$/m.exec(await clock.read('/proc/stat'))?.[1])
  if (!Number.isFinite(started) || !Number.isFinite(booted)) throw new Error('/proc/1/stat or /proc/stat is not as Linux writes it')
  return Math.round((booted + started / (await clock.ticksPerSecond())) * 1000)
}

type Dispatch = (name: string, args: unknown, ctx: CallContext) => Promise<unknown>

/** Whether the caller of `ctx` acts for `account`, as `clients` lists a kernel client's; the admin acts for every one. */
const mayName = (clients: Pick<WorkerClients, 'accountsOf'>, ctx: CallContext, account: string): boolean =>
  callerOf(ctx.principal).admin || clients.accountsOf(ctx.principal?.id ?? '').includes(account)

/** Who `principal`, a client of the worker's, is to a listing of the models people brought (`carriedTo`). */
export const viewerOf = (clients: Pick<WorkerClients, 'accountsOf'>, principal: Principal | undefined): Viewer => ({
  admin: callerOf(principal).admin,
  names: (account) => mayName(clients, { principal }, account),
})

/**
 * Refuses the caller of `ctx` account `id` (`forbidden`) unless it may act for it: a kernel client must name one of its
 * accounts; the admin's are the owner's, named or not.
 */
export function checkAccount(clients: Pick<WorkerClients, 'accountsOf'>, ctx: CallContext, id: string | undefined): void {
  if (callerOf(ctx.principal).admin) {
    if (id !== undefined && id !== OWNER.id) throw new KernelError('forbidden', '管理客户端只能替所有者使用这台机器')
    return
  }
  if (id === undefined || !mayName(clients, ctx, id)) throw new KernelError('forbidden', '这个客户端不能替这个账号使用这台机器')
}

/**
 * A worker's dispatch: its own calls (`workerCalls`) by `own`, the kernel's it serves by `kernel`, and no others. A
 * download's calls need `admin`, which only the admin holds; the account that asked for it may make them as well
 * (`worker: 'requester'`), and cancelling one that waits for the admin, or that the admin declined, drops it. The admin
 * cancelling another account's download is told to `views`, as that person's page says so.
 */
export function workerDispatch(
  own: Dispatch,
  kernel: Dispatch,
  {
    clients,
    queue,
    requests,
    files,
    views,
    carried,
  }: {
    clients: Pick<WorkerClients, 'accountsOf'>
    queue: Pick<Downloads, 'list'>
    requests: DownloadRequests
    files: Pick<FileStore, 'has' | 'path'>
    views: Pick<ServerViews, 'cancelledByOwner'>
    carried: Pick<CarriedModels, 'remove'>
  },
): Dispatch {
  /** Downloads an administrator has cancelled for another account, which only that administrator may restore. */
  const cancelledByAdmin = new Set<string>()
  return async (name, args, ctx) => {
    if (Object.hasOwn(workerCalls, name)) return own(name, args, ctx)
    if (!servedByWorker(name)) throw new KernelError('not-found', `a worker has no call ${name}`)
    const access = workerMachineCalls[name].worker
    if (access === 'owner') requireScope(ctx.principal, 'admin')
    if (name === 'installPlugin') {
      // Before the store is looked in, so a client that may not install learns nothing of what it holds.
      requireScope(ctx.principal, 'admin')
      return kernel(name, [await stored(files, args)], ctx)
    }
    if (name === 'libraryCall') {
      const answer = await kernel(name, args, ctx)
      // Once removed, a model someone brought is no longer brought back by a project that carries it, nor asked about.
      const [method, [model] = [], backend] = args as [string, unknown[] | undefined, string]
      if (method === 'remove' && typeof model === 'string') {
        await carried.remove(backend, model)
        await requests.dropCarried({ backend, model })
      }
      return answer
    }
    const id: unknown = access === 'requester' && Array.isArray(args) ? args[0] : undefined
    if (typeof id !== 'string') return kernel(name, args, ctx)
    const requested = requests.whose(id)
    if (requested !== undefined) {
      if (name !== 'cancelDownload' || !mayName(clients, ctx, requested)) throw new KernelError('not-found', '没有这个下载')
      // A workflow's request is the workflow's, whoever brought it: withdrawn, its cards would wait for an approval no one
      // is asked for. Only one declined, which waits for nothing, goes.
      if (requests.find(id)?.carried) throw new KernelError('refused', '无法撤回：工作流请求只能由所有者批准或拒绝')
      await requests.remove(id)
      return null
    }
    const owner = queue.list().find((d) => d.id === id)?.owner
    if (name === 'undoCancelSoonDownload' && cancelledByAdmin.has(id) && !callerOf(ctx.principal).admin)
      throw new KernelError('not-found', '没有这个下载')
    // Told first, as the view the cancel sends out at once is the one its person sees. It reads only of a cancelled one.
    if (
      (name === 'cancelDownload' || name === 'cancelSoonDownload') &&
      owner !== undefined &&
      owner !== OWNER.id &&
      callerOf(ctx.principal).admin
    ) {
      if (name === 'cancelSoonDownload') cancelledByAdmin.add(id)
      views.cancelledByOwner(id)
    }
    // In-process, as the call's own scope would refuse the requester's client.
    const answer = await kernel(name, args, owner !== undefined && mayName(clients, ctx, owner) ? {} : ctx)
    if (name === 'undoCancelSoonDownload') {
      cancelledByAdmin.delete(id)
      views.cancelledByOwner(id, false)
    }
    return answer
  }
}

/**
 * The archive in `files` that `installPlugin`'s one argument names (`STORED`), by its path there. Refused for anything
 * else: a path could name any file of the machine's, such as one a model site downloaded.
 */
async function stored(files: Pick<FileStore, 'has' | 'path'>, args: unknown): Promise<string> {
  const sha256 = Array.isArray(args) && args.length === 1 && typeof args[0] === 'string' ? STORED.exec(args[0])?.[1] : undefined
  if (sha256 === undefined) throw new KernelError('invalid', '远程机器只安装插件目录里的插件，或先传到它那里的插件包')
  if (!(await files.has([sha256])).length) throw new KernelError('not-found', '远程机器没有收到这个插件包')
  return files.path(sha256)
}

/** The plugins a kernel on the worker's server runs for its people, and those whose model sheets alone it reads. */
export function personPlugins({
  plugins,
  contributions,
  backends,
  settings,
}: {
  plugins: Pick<PluginInfo, 'id' | 'version' | 'enabled' | 'state'>[]
  contributions: Pick<Contributions, 'list'>
  backends: Pick<Backends, 'inCloud' | 'reported'>
  /** What the owner set for plugin `id`. */
  settings(id: string): Record<string, unknown>
}): PersonPlugin[] {
  const sheets = new Set(contributions.list('modelSheets', { enabled: true }).map((s) => s.plugin))
  return plugins.flatMap(({ id, version, enabled, state }): PersonPlugin[] => {
    if (!enabled || state === 'blocked') return []
    const declared = contributions.list('backends', { enabled: true }).filter((b) => b.plugin === id)
    const person =
      declared.length > 0
        ? declared.every((b) => backends.inCloud(id, b.id))
        : MACHINE_KINDS.every((kind) => !contributions.list(kind, { enabled: true }).some((e) => e.plugin === id))
    if (!person) return sheets.has(id) ? [{ id, version, sheetsOnly: true, settings: {}, catalogs: [] }] : []
    const catalogs = declared.flatMap(({ id: backend }) => {
      const catalog = backends.reported(backend)
      return catalog ? [{ backend, catalog }] : []
    })
    return [{ id, version, settings: settings(id), catalogs }]
  })
}

/** The same catalogue travels over events and RPC. Pending files have no usable model id yet. */
export interface WorkerCatalogue extends BackendInfo {
  revision?: number
  awaitingHash?: string[]
  hashTargets?: string[]
}

/** Compare an exact public model name without listing a pending file's name or path. Never hash a path here. */
export const hashTarget = (engine: string, model: string, output: 'image' | 'video') =>
  createHash('sha256')
    .update(JSON.stringify([engine, model, output]))
    .digest('hex')

/**
 * `info` as a worker lists it to its client: each choice of a file carries the SHA-256 its model library worked out,
 * which the client knows the model by wherever its copies are, and not the file, which is a path of the worker's; one
 * whose file the library has not hashed, or does not hold, is left out until it has, as that path would otherwise name
 * the model in the client's recipes. Of the ids a choice went by before (`formerIds`), it carries only those that hold
 * no path of the worker's, such as the `worker:` id it was listed by while its own id held one: the server's projects
 * were renamed from the ids with paths when its ids became path-free. An engine's and its plugin's words may name the
 * worker's files, as a failure does, so each goes as `told` cuts them: why a backend cannot run or what it is busy
 * with, its library's problems, remarks and tips, a key check's reason, a choice's remark and what a model still lacks.
 */
export function listedByWorker(
  info: BackendInfo,
  models: ModelEntry[],
  told: (text: string) => string,
  revision?: number,
  hashing?: (entry: ModelEntry) => boolean,
): WorkerCatalogue {
  /** `words` with each of `keys` it holds as `told` cuts it. */
  const cut = <T extends object>(words: T, ...keys: (keyof T)[]): T => {
    const shown = { ...words }
    for (const key of keys) {
      const text = words[key]
      if (typeof text === 'string') Object.assign(shown, { [key]: told(text) })
    }
    return shown
  }
  const unindexed = new Map<string, number>()
  const awaitingHash = new Set<string>()
  const hashTargets: string[] = []
  const listed = <C extends Choice>(choices: C[], withheld?: (choice: C, entry?: ModelEntry, suffix?: string) => void): C[] =>
    choices.flatMap((c) => {
      const { file: _file, fileName: _fileName, formerIds, ...rest } = cut(c, 'note')
      const kept = formerIds?.filter((f) => pathIn(f) === undefined) ?? []
      const choice = kept.length > 0 ? { ...rest, formerIds: kept } : rest
      if (c.file === undefined && c.fileName === undefined) return [choice as C]
      const entry = entryOf(c, models)
      const file = c.fileName ?? (c.file && basename(c.file))
      const suffix = file?.startsWith(c.name) && file.slice(c.name.length)
      const fileSuffix = entry && suffix && MODEL_FORMATS[suffix.toLowerCase()] === entry.format ? suffix : undefined
      if (!entry?.sha256) {
        withheld?.(c, entry, fileSuffix)
        return []
      }
      return [{ ...choice, sha256: entry.sha256, ...(fileSuffix && { fileSuffix }) } as C]
    })
  const visible = listed(info.models, (model, entry, suffix) => {
    const { backend, name } = model
    unindexed.set(backend, (unindexed.get(backend) ?? 0) + 1)
    if (!entry || (hashing && !hashing(entry))) return
    awaitingHash.add(backend)
    const offer = { models: [model], backends: info.backends }
    if (/[\\/]/.test(name) || !runnableModels(offer).length) return
    for (const output of ['image', 'video'] as const) {
      if (!canMake(offer, model.id, output)) continue
      hashTargets.push(hashTarget(backend, name, output))
      if (suffix) hashTargets.push(hashTarget(backend, name + suffix, output))
    }
  })
  return {
    ...info,
    ...(revision !== undefined && { revision }),
    ...(awaitingHash.size && { awaitingHash: [...awaitingHash] }),
    ...(hashTargets.length && { hashTargets }),
    models: visible.map((m) => ({
      ...cut(m, 'unfit'),
      ...((m.samplingDefaults || m.promptLanguages) && { rawSampling: true as const }),
      ...(m.lacking ? { lacking: m.lacking.map(told) } : {}),
    })),
    backends: info.backends.map((b) => ({
      ...cut(b, 'problem', 'busy'),
      ...(unindexed.has(b.id) && {
        unindexed: unindexed.get(b.id)!,
        ...(b.modelCount !== undefined && { modelCount: b.modelCount - unindexed.get(b.id)! }),
      }),
      ...(b.key && 'reason' in b.key ? { key: cut(b.key, 'reason') } : {}),
      ...(b.library
        ? {
            library: {
              ...cut(b.library, 'problem', 'unsupported'),
              items: b.library.items.map((i) => cut(i, 'problem', 'detail', 'note', 'tip')),
            },
          }
        : {}),
      offers: { ...b.offers, vaes: listed(b.offers.vaes), loras: listed(b.offers.loras), controls: listed(b.offers.controls) },
    })),
  }
}

/**
 * The worker's key for the ids it gives choices of no file (`workerNaming`), `<data>/ids.key`: made on its first start,
 * readable by its user only, and read after, so a recipe's id names the same choice after a restart. Rejects when the
 * file holds anything but a key, as every id would change silently with another. The key is written and synced beside
 * it, linked in (`createWhole`) and the folder synced, so neither a start that dies writing it nor a power cut leaves a
 * key cut short or loses it, except on a file system with no links, where it is written in place.
 */
export async function idsKey(dataDir: string): Promise<Buffer> {
  const file = join(dataDir, IDS_KEY_FILE)
  const read = await readFile(file).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  if (read === null) {
    const key = randomBytes(IDS_KEY_BYTES)
    await mkdir(dataDir, { recursive: true })
    const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`
    try {
      const handle = await open(temp, 'wx', 0o600)
      try {
        await writeFile(handle, key)
        await handle.sync()
      } finally {
        await handle.close()
      }
      // Never over a key another start made meanwhile; that one is read instead.
      if (!(await createWhole(file, temp, key))) return idsKey(dataDir)
      await syncFolder(dataDir)
    } finally {
      await rm(temp, { force: true })
    }
    return key
  }
  if (read.length !== IDS_KEY_BYTES)
    throw new Error(
      `${file} holds ${read.length} bytes, not a key of ${IDS_KEY_BYTES}. Delete it and start the worker again to make a new key. Its worker: ids (workflows and other choices of no file) then change, so pick them again where they are used.`,
    )
  return read
}

/** Writes out the folder's own entries, as a file just linked into it could be lost with them in a power cut. */
async function syncFolder(dir: string): Promise<void> {
  const folder = await open(dir, 'r')
  try {
    await folder.sync()
  } catch (error) {
    // Some file systems cannot sync a folder; the link is then as safe as they make it.
    if (!['EINVAL', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error
  } finally {
    await folder.close()
  }
}

/**
 * How a worker names a choice of no file whose own id holds a path (`Backends`' `naming`), such as a workflow: `worker:`
 * and 24 hex digits of an HMAC of the backend and the id under `key`. A plain hash of the path could be confirmed by
 * guessing the path.
 */
export const workerNaming =
  (key: Buffer) =>
  (backend: string, id: string): string =>
    `worker:${createHmac('sha256', key).update(`${backend}\0${id}`).digest('hex').slice(0, 24)}`

/** What the people using the worker see of it (`ServerView`), and the names of the accounts its downloads are for. */
export interface ServerViews {
  /** The view with the places in line of the accounts `mine` says are the caller's. */
  view(mine: (account: string) => boolean): Promise<ServerView>
  /** A download was started for `account`, whose name its row then shows. */
  named(account: Account): void
  /** The admin cancelled download `id` of another account's, whose person's page then says the owner did. */
  cancelledByOwner(id: string, on?: boolean): void
}

export function serverViews({
  dataDir,
  gpus,
  jobs,
  queue,
  requests,
  library,
  engines,
}: {
  dataDir: string
  gpus: () => string[]
  jobs: Pick<WorkerJobs, 'list' | 'held'>
  queue: Pick<Downloads, 'list' | 'groups'>
  requests: Pick<DownloadRequests, 'asked' | 'list' | 'anyone'>
  library: Pick<ModelLibrary, 'dir'>
  /** The worker's engines and their Python environments, which say where each stands. */
  engines: () => { backends: BackendSummary[]; envs: EnvInfo[] }
}): ServerViews {
  // Kept in memory only: a download started before the worker's last start shows whose it is once named again, and one
  // the owner cancelled before it reads as cancelled.
  const names = new Map<string, string>()
  const byOwner = new Set<string>()
  return {
    async view(mine) {
      // The admin's list has every account's jobs, the queued in the order they would start.
      const queued = jobs.list({ client: OWNER.id, admin: true }).queue ?? []
      const held = jobs.held()
      const { bavail, blocks, bsize } = await statfs(dataDir)
      const owners = new Map(queue.list().map((d) => [d.id, d.owner]))
      return {
        gpus: gpus(),
        busy: queued.some((job) => job.state === 'running'),
        ...(held ? { unanswered: held } : {}),
        queued: queued.filter((job) => job.state === 'queued').length,
        positions: queued.flatMap((job) =>
          job.position !== undefined && mine(job.account.id) ? [{ account: job.account.id, position: job.position }] : [],
        ),
        disk: { free: bavail * bsize, size: blocks * bsize },
        downloads: queue.groups(library.dir).map((group) => {
          const owner = owners.get(group.id)
          // The owner's own say no one's name: 请求者 所有者 tells no one anything.
          const name = owner === undefined || owner === OWNER.id ? undefined : names.get(owner)
          const { bytesPerSecond, etaSeconds, source } = group
          return {
            id: group.id,
            name: group.name,
            ...(group.size === undefined ? {} : { size: group.size }),
            received: group.bytes,
            state: group.state,
            ...(name === undefined ? {} : { account: name }),
            // Where it comes from is the asker's alone, as the address was theirs.
            ...(owner !== undefined && mine(owner)
              ? {
                  mine: {
                    account: owner,
                    ...(bytesPerSecond === undefined ? {} : { bytesPerSecond }),
                    ...(etaSeconds === undefined ? {} : { etaSeconds }),
                    ...(source === undefined ? {} : { source }),
                    ...(group.state === 'cancelled' && byOwner.has(group.id) ? { cancelledByOwner: true as const } : {}),
                  },
                }
              : {}),
          }
        }),
        requests: requests.asked(mine),
        waiting: requests.list(() => true).length,
        anyone: requests.anyone,
        engines: standing(engines()),
      }
    },
    named: (account) => void names.set(account.id, account.name),
    cancelledByOwner: (id, on = true) => (on ? byOwner.add(id) : byOwner.delete(id)),
  }
}

/** Where each engine of `backends` stands (`ServerView.engines`) with its environments among `envs`. */
const standing = ({ backends, envs }: { backends: BackendSummary[]; envs: EnvInfo[] }) =>
  backends
    .filter((b) => !b.cloud)
    .map((b) => ({
      id: b.id,
      state: engineState(b, envsOf(b, envs)),
    }))

/**
 * Calls `tell` at once, and when called again within `ms` of that, once more at the end of the wait, however often it
 * was called meanwhile; `failed` hears why a call failed. `stop` drops the call waiting.
 */
export function atMostEvery(ms: number, tell: () => Promise<void>, failed: (error: unknown) => void): { changed(): void; stop(): void } {
  let timer: NodeJS.Timeout | undefined
  let again = false
  const fire = () => {
    tell().catch(failed)
    timer = setTimeout(() => {
      timer = undefined
      if (!again) return
      again = false
      fire()
    }, ms).unref()
  }
  return {
    changed: () => {
      if (timer) again = true
      else fire()
    },
    stop: () => {
      clearTimeout(timer)
      timer = undefined
      again = false
    },
  }
}

export function workerRoutes({
  version,
  dataDir,
  gpu,
  components,
  files,
  jobs,
  backends,
  checks,
  state,
  library,
  queue,
  idle,
  clients,
  requests,
  usage,
  rate,
  views,
  persons,
  floor,
  told,
  importers,
  carried,
  restartEngine,
}: {
  version: string
  dataDir: string
  gpu: Pick<Gpu, 'devices'>
  components: Pick<Components, 'found' | 'present'>
  files: Pick<FileStore, 'has' | 'path'>
  jobs: Pick<WorkerJobs, 'submit' | 'cancel' | 'ack' | 'receipts' | 'cancelAccount' | 'pause' | 'closing' | 'resume'>
  backends: Pick<Backends, 'checkOn' | 'describeOn' | 'libraryCall' | 'pluginOf'>
  /** A folder no request is made in, which a request only asked about names as its own. */
  checks: string
  state: () => WorkerState
  library: Pick<ModelLibrary, 'dir' | 'list' | 'downloaded'>
  queue: Pick<Downloads, 'add' | 'list' | 'filesOf' | 'solelyFor' | 'cancel' | 'resume'>
  idle: Pick<IdleShutdown, 'set' | 'keep' | 'soon'>
  clients: Pick<WorkerClients, 'accountsOf' | 'ownerOf' | 'setAccounts' | 'add' | 'revoke'>
  requests: DownloadRequests
  usage: Pick<WorkerUsage, 'totals' | 'estimate'>
  rate: Pick<GpuRate, 'get' | 'set'>
  views: ServerViews
  persons: () => PersonPlugin[]
  /** The free bytes of its disk below which it takes no new job and no download a kernel client starts; 0 for none. */
  floor: number
  /** An engine's words as the worker tells them to a client, without its paths and keys (`shownWith`). */
  told: (text: string) => string
  importers: {
    /** Those of the plugins the worker runs and its kernel clients do not (`ServerState.importers`). */
    list(): ServerImporter[]
    /** What importer `importer` of plugin `plugin` answers for a copy of `file`, of type `mime`, named `name`. */
    read(plugin: string, importer: string, file: string, name: string, mime: string): Promise<unknown>
  }
  carried: CarriedModels
  /** Restarts the plugins whose engines did not answer a cancel (`PluginManager.restartSilent`). */
  restartEngine: () => Promise<void>
}): Handlers<typeof workerCalls> {
  const tracked = new WorkerDownloads(requests, queue)
  /** The account a call of `ctx`'s is for: `given`, which a kernel client must name and may; the admin's are the owner's. */
  const accountFor = (given: Account | undefined, ctx: CallContext): Account => {
    checkAccount(clients, ctx, given?.id)
    return callerOf(ctx.principal).admin || !given ? OWNER : given
  }
  // A check carries names only. Backends that decode planned images get their inputs on this machine.
  const asked = (request: AskedRequest): GenerateRequest => ({
    ...mapInputs(request, (name) => join(checks, basename(name))),
    dir: checks,
  })
  /** Refused below the floor: the disk is where everyone's projects and pictures are saved too. */
  const roomLeft = async () => {
    if (await belowFloor(dataDir, floor)) throw new KernelError('refused', DISK_FULL)
  }
  const held = (sha256: string | undefined) => sha256 !== undefined && library.list().some((m) => m.sha256 === sha256)
  /** Why a kernel client may not run model `model` of backend `backend`, one someone brought that the admin has not let run. */
  const unapproved = (backend: string, model: string, ctx: CallContext): string | undefined =>
    callerOf(ctx.principal).admin ? undefined : carried.refusal(backend, model)
  /** The worker's backends, as the caller of `ctx` is listed them. */
  const listed = (ctx: CallContext) => carriedTo(state().backend, carried, viewerOf(clients, ctx.principal))
  /** Where the client's `file` goes in the models folder; refused when a file is there, which may be the person's own. */
  const target = async (file: string) => {
    const to = within(library.dir, file)
    if (await stat(to).catch(() => null)) throw new KernelError('conflict', `远程机器的模型库中已有同名文件 ${file}，没有覆盖`)
    return to
  }
  /** Queues `asked` for `account`, under `id` when it was requested by it; null when the library has its bytes already. */
  const download = async (account: Account, { file, ...wanted }: Asked, id?: string) => {
    if (held(wanted.sha256)) return null
    const queued = queue.add(account.id, { ...wanted, file: await target(file) }, id)
    views.named(account)
    return queued
  }
  return {
    async workerHello() {
      const { bavail, blocks, bsize } = await statfs(dataDir)
      const now = Date.now()
      return {
        protocol: WORKER_PROTOCOL,
        version,
        gpus: await gpu.devices(),
        free: bavail * bsize,
        size: blocks * bsize,
        bootedAt: await bootedAt(),
        now,
        rate: rate.get(),
      }
    },
    workerState(ctx) {
      const now = state()
      return { ...now, backend: carriedTo(now.backend, carried, viewerOf(clients, ctx.principal)) }
    },
    async serverState(ctx) {
      const { models, plugins } = state()
      return {
        backend: listed(ctx),
        models: models.models,
        versions: Object.fromEntries(plugins.plugins.map((plugin) => [plugin.id, plugin.version])),
        view: await views.view((account) => mayName(clients, ctx, account)),
        rate: rate.get(),
        importers: importers.list(),
      }
    },
    personPlugins: persons,
    async filmTools(fetch) {
      if (fetch === false) return components.present('ffmpeg')
      const late = Promise.withResolvers<null>()
      const timer = setTimeout(late.resolve, FETCHED_MS, null)
      try {
        // Asked again, it joins the download.
        return await Promise.race([components.found('ffmpeg'), late.promise])
      } catch (error) {
        const { message, detail } = worded(error)
        throw new KernelError('unavailable', told(message), { detail: detail && told(detail) })
      } finally {
        clearTimeout(timer)
      }
    },
    storeHas: (sha256s) => files.has(sha256s),
    async jobsSubmit(backend, request, key, account, ctx) {
      const caller = callerOf(ctx.principal)
      const named = accountFor(account, ctx)
      const refused = unapproved(backend, request.model, ctx)
      if (refused !== undefined) throw new KernelError('refused', refused)
      await roomLeft()
      return { job: await jobs.submit(backend, request, key, caller, named) }
    },
    jobsCancel: (job, ctx) => jobs.cancel(job, callerOf(ctx.principal)),
    jobsAck: (job, ctx) => jobs.ack(job, callerOf(ctx.principal)),
    jobsList: (ctx) => jobs.receipts(callerOf(ctx.principal)),
    jobsRestartEngine: restartEngine,
    queuePause: () => jobs.pause(),
    queueClose: () => jobs.closing(),
    queueResume: () => jobs.resume(),
    async cancelAccount(account) {
      await jobs.cancelAccount(account)
      await requests.dropAccount(account)
    },
    async clientAdd(kind, name) {
      const { client, token } = await clients.add(kind, name)
      return { id: client.id, token }
    },
    clientRevoke: (id) => clients.revoke(id),
    clientAccounts: (id, list, owner) => clients.setAccounts(id, list, owner),
    usage: ({ since }, ctx) => usage.totals(since ?? 0, (account) => mayName(clients, ctx, account)),
    setGpuRate: (to) => rate.set(to),
    estimateGpuSeconds: (model) => usage.estimate(model),
    async backendCheck(backend, request, ctx) {
      const refused = unapproved(backend, request.model, ctx)
      if (refused !== undefined) return { ok: false, reason: refused }
      try {
        const checked = await backends.checkOn(backend, asked(request))
        return checked.reason === undefined ? checked : { ...checked, reason: told(checked.reason) }
      } catch (error) {
        // Told apart from one that cannot run it, which over the wire is no more than unavailable too.
        if (error instanceof Starting) return { ok: false, reason: told(worded(error).message), starting: true }
        throw error
      }
    },
    backendDescribe(backend, request, ctx) {
      const refused = unapproved(backend, request.model, ctx)
      if (refused !== undefined) throw new KernelError('refused', refused)
      return backends.describeOn(backend, asked(request))
    },
    async importerRead(plugin, importer, source, mime, name, given, again, ctx) {
      const account = accountFor(given, ctx)
      await roomLeft()
      if (!importers.list().some((i) => i.plugin === plugin && i.id === importer && i.mime.includes(mime)))
        throw new KernelError('not-found', '远程机器没有能读这种文件的导入方式')
      const sha256 = STORED_FILE.exec(source)?.[1] ?? ''
      if (!(await files.has([sha256])).length) throw new KernelError('not-found', '远程机器没有收到这个文件')
      const ours = (backend: string) => backends.pluginOf(backend) === plugin
      // Read again, the importer would keep the file anew and list what the owner removed.
      if (again && carried.removed(again.model, ours)) return { found: null, models: [] }
      // The importer lists what it read before it answers: until then, what it lists is no one's to see or run.
      const reading = carried.reading(ours, state().backend.models)
      try {
        const found = await importers.read(plugin, importer, files.path(sha256), name, mime).catch((error: unknown) => {
          const { message, detail } = worded(inWords(error) === undefined ? because('无法读取这个文件', error) : error)
          throw new KernelError('invalid', told(message), { detail: detail && told(detail) })
        })
        const model = modelOf(found)
        // A model listed before that no one brought is one the worker offers everyone, such as one in an engine's own folder.
        if (!model || !ours(model.backend) || (reading.listedBefore(model.backend, model.id) && !carried.of(model.backend, model.id)))
          return { found, models: [] }
        // The server's owner's project kernel names the owner by their account, as the admin does by `OWNER`.
        const owner = callerOf(ctx.principal).admin || clients.ownerOf(ctx.principal?.id ?? '') === account.id
        const brought = await carried.brought(model.backend, model.id, account.id, { dropped: again === undefined, owner })
        const asked = { backend: model.backend, model: model.id }
        const models = listed(ctx).models.filter((m) => m.backend === model.backend && m.id === model.id)
        if (brought === 'approved') await requests.dropCarried(asked)
        else if (brought === 'waiting') {
          const engine = state().backend.backends.find((b) => b.id === model.backend)?.name ?? model.backend
          await requests.addCarried(account, asked, { name: models[0]?.name ?? name.replace(/\.[^.]*$/, ''), engine })
        }
        return { found, models }
      } catch (error) {
        // What it listed before it failed is someone's, unrecorded: listed to everyone, it would run as theirs.
        reading.failed(state().backend.models)
        throw error
      } finally {
        reading.done()
      }
    },
    async downloadsStart(request, given, ref, ctx) {
      const { into: _into, ...wanted } = read(downloadSchema, request)
      const account = accountFor(given, ctx)
      const admin = callerOf(ctx.principal).admin
      // A file that may run code waits for the admin whoever may download, as approving it means knowing it is one.
      return tracked.start(ref, callerOf(ctx.principal).client, account.id, async () => {
        if (!admin) await roomLeft()
        if (admin || (requests.anyone && pickleFormat(wanted.file) === undefined)) return download(account, wanted)
        // Answered now rather than once the admin approves: a file the library holds, and one outside its folder.
        if (held(wanted.sha256)) return null
        within(library.dir, wanted.file)
        return requests.add(account, wanted)
      })
    },
    async libraryRequest(backend, item, given, ref, ctx) {
      const account = accountFor(given, ctx)
      const admin = callerOf(ctx.principal).admin
      const engine = state().backend.backends.find((b) => b.id === backend)
      const offered = engine?.library?.items.find((i) => i.id === item)
      if (!engine || !offered) throw new KernelError('not-found', '这个引擎没有这一项可下载')
      if (!admin && !MODEL_ITEMS.has(offered.kind)) throw new KernelError('forbidden', '引擎和节点包由服务器所有者安装')
      return tracked.start(ref, callerOf(ctx.principal).client, account.id, async () => {
        if (!admin) await roomLeft()
        if (admin || requests.anyone) {
          await backends.libraryCall('download', [item], backend)
          return null
        }
        return requests.addItem(account, { backend, item }, { name: offered.name, size: offered.size, engine: engine.name })
      })
    },
    async downloadsResume(id, ref, ctx) {
      await tracked.start(ref, callerOf(ctx.principal).client, OWNER.id, async () => {
        queue.resume(id)
        return null
      })
    },
    downloadTask: (key, stop, ctx) =>
      tracked.read(key, callerOf(ctx.principal).client, (account) => mayName(clients, ctx, account), !!stop),
    downloadsRequested: (ctx) => requests.list((account) => mayName(clients, ctx, account)),
    async downloadsApprove(id, given) {
      const found = requests.find(id)
      if (!found) throw new KernelError('not-found', '没有这个下载请求')
      const { file, asked, item, carried: brought } = found
      if (found.pickle && file !== undefined && !given?.pickle)
        throw new KernelError('refused', `「${basename(file)}」是 ${pickleFormat(file)} 格式，可能含有可执行代码，批准时要确认`)
      // Removed once queued, so a request refused here, as for a file there meanwhile, still waits.
      await tracked.approve(id, async () => {
        if (item) await backends.libraryCall('download', [item.item], item.backend)
        else if (brought) await carried.decide(brought.backend, brought.model, 'approved')
        else if (asked) await download(found.account, asked, id)
        await requests.remove(id)
      })
    },
    async downloadsDecline(id) {
      const brought = requests.find(id)?.carried
      if (brought) await carried.decide(brought.backend, brought.model, 'declined')
      if (!(await requests.decline(id))) throw new KernelError('not-found', '没有这个下载请求')
    },
    async downloadsAnyone(anyone) {
      if (anyone !== undefined) await requests.setAnyone(anyone)
      return requests.anyone
    },
    async carriedAnyone(anyone) {
      if (anyone !== undefined) await carried.setAnyone(anyone)
      return carried.anyone
    },
    async libraryFromStore(sha256, file, told) {
      const model = read(toldSchema, told)
      if (held(sha256)) return
      if (!(await files.has([sha256])).length) throw new KernelError('not-found', '远程机器没有收到这个文件')
      const to = await target(file)
      await mkdir(dirname(to), { recursive: true })
      // A second name for the store's bytes, which the store drops a day later; a copy when the library is on another disk.
      await link(files.path(sha256), to).catch(async (error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error
        await copyFile(files.path(sha256), to, constants.COPYFILE_EXCL)
      })
      await library.downloaded(to, { sha256, ...model })
    },
    idleSettings: (settings) => idle.set(settings),
    idleKeep: (minutes) => idle.keep(minutes),
    idleShutdown: () => idle.soon(),
  }
}

/**
 * What `--client-of <url> --worker-token-file <file>` reach a server's worker with: the address, and the kernel client's
 * token in the file. Refused when the address is not http(s), or the file is empty or open to anyone but its user, as
 * the token runs jobs for every person of the project.
 */
export async function workerClientOf(url: string, tokenFile: string): Promise<{ url: string; token: string }> {
  if (!/^https?:$/.test(URL.parse(url)?.protocol ?? '')) throw new Error(`--client-of takes the worker's http(s) address, not ${url}`)
  const { mode } = await stat(tokenFile)
  if (process.platform !== 'win32' && (mode & 0o077) !== 0)
    throw new Error(`${tokenFile} may be read by others; only its user may read a worker's token (chmod 600)`)
  const token = (await readFile(tokenFile, 'utf8')).trim()
  if (!token) throw new Error(`${tokenFile} holds no token`)
  return { url, token }
}

/** Why the command line's options cannot start a worker; null when they can. */
export function workerRefusal(options: {
  host: string
  projects?: string
  web?: string
  'sample-board'?: string
  base?: string
  'client-of'?: string
}): string | null {
  // Its client reaches its routes at the root, and it runs on no other worker.
  const given = (['projects', 'web', 'sample-board', 'base', 'client-of'] as const).filter((name) => options[name] !== undefined)
  if (given.length) return `--worker takes no ${given.map((name) => `--${name}`).join(', ')}: a worker has no projects and serves no page`
  // Its client reaches it through a tunnel; any other address would put the machine's GPU on a network.
  if (options.host !== '127.0.0.1') return `--worker listens on 127.0.0.1 only, not --host ${options.host}`
  return null
}

/** Another worker runs on the data folder. */
export class WorkerRunning extends Error {}

/**
 * Makes this process the worker of `dataDir`, until the function returned is called. Rejects with `WorkerRunning`,
 * naming its pid, while another worker runs there; a lock left by one that is gone is taken over (see `lock.ts`).
 */
export async function lockWorker(dataDir: string): Promise<() => Promise<void>> {
  return takeLock(join(dataDir, LOCK_FILE)).catch((error: unknown) => {
    if (!(error instanceof Held)) throw error
    const { sure, holder } = error
    const remedy = sure ? '' : `; if none is, delete ${join(dataDir, LOCK_FILE)}`
    throw new WorkerRunning(`another worker (pid ${holder.pid}) ${sure ? 'is' : 'may be'} running on ${dataDir}${remedy}`)
  })
}

/** Removes the second locks left in `dataDir` by workers that went while taking over a lock; see `lock.ts`. */
export const sweepTakeovers = (dataDir: string): Promise<void> => sweepLockTakeovers(dataDir, LOCK_FILE)

/** Writes `<data>/worker.json` for the worker listening on `port`; the function returned removes it. */
export async function publishWorker(dataDir: string, port: number, token: string, version: string): Promise<() => Promise<void>> {
  const file = join(dataDir, WORKER_FILE)
  const published: WorkerFile = { port, token, protocol: WORKER_PROTOCOL, version, pid: process.pid }
  // Written whole under another name first, so a client never reads half of it; the token makes it the user's only.
  await writeAtomic(file, JSON.stringify(published), 0o600)
  return () => rm(file, { force: true })
}
