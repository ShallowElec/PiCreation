/**
 * Worker mode, `picreation-kernel --worker`: the kernel on a GPU machine that other kernels, its clients, run pictures
 * on, through an SSH tunnel or on the same machine. It keeps that machine's backends, model library, downloads,
 * runtimes and plugins, and has no projects, pages or agent: those stay with the clients. It listens on 127.0.0.1 only
 * and tells the owner's computer where and with which token, the admin's, in `<data>/worker.json`, which only its user
 * can read; other clients have tokens of their own (`workerClients.ts`), and any number of them run on it at once.
 */
import { execFile } from 'node:child_process'
import { createHmac, randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, link, mkdir, open, readFile, rm, stat, statfs, writeFile } from 'node:fs/promises'
import { uptime } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import type { Choice, GenerateRequest, LibraryKind, ModelEntry } from '@picreation/plugin-api'
import { z } from 'zod'
import { requireScope } from './auth'
import type { Backends } from './backend'
import type { Contributions } from './contributions'
import { requestSchema, within, type Downloads } from './downloads'
import type { FileStore } from './fileStore'
import type { Gpu } from './gpu/probe'
import type { IdleShutdown } from './idleShutdown'
import { createWhole, Held, sweepTakeovers as sweepLockTakeovers, takeLock } from './lock'
import { toldSchema, type ModelLibrary } from './modelLibrary'
import { writeAtomic } from './project'
import type { BackendInfo, BackendSummary, EnvInfo, PluginInfo } from './shared/api'
import { backendsCalls } from './shared/calls/backends'
import { componentsCalls } from './shared/calls/components'
import { downloadsCalls } from './shared/calls/downloads'
import { modelsCalls } from './shared/calls/models'
import { runtimesCalls } from './shared/calls/runtimes'
import {
  mapInputs,
  OWNER,
  pickleFormat,
  workerCalls,
  type Account,
  type AskedRequest,
  type PersonPlugin,
  type ServerView,
  type WorkerState,
} from './shared/calls/worker'
import { entryOf } from './shared/models'
import { KernelError, type CallContext, type Handlers } from './shared/rpc'
import { engineState } from './shared/standing'
import type { WorkerClients } from './workerClients'
import { callerOf, type WorkerJobs } from './workerJobs'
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
const SERVED: ReadonlySet<string> = new Set([
  ...Object.keys(backendsCalls),
  ...Object.keys(modelsCalls),
  ...Object.keys(downloadsCalls),
  ...Object.keys(componentsCalls),
  // A fix restarts a picture of a project.
  ...Object.keys(runtimesCalls).filter((name) => name !== 'applyFix'),
  // Of the plugins' calls, those that only read, and those that set a plugin up for this machine, as its settings and
  // credentials are its own: offloading fit for 8 GB is wrong for 48, and a ComfyUI's address is that machine's.
  'pluginCatalog',
  'credentialHint',
  'savePluginSetting',
  'saveCredential',
  'enablePlugin',
  // Its owner installs the plugins every kernel on its server loads, from the catalog or an archive sent to its store
  // (`STORED`), never from a path, and browses its folders for the fields that name its paths, which only the owner,
  // holding `own`, may.
  'installPlugin',
  'installFromCatalog',
  'updatePlugin',
  'removePlugin',
  'listFolder',
  'folderRoots',
  // What the server offers its owner to start with: the plans that fit its GPU, the other tools' folders on it, and the
  // disk its models go to; and starting one there.
  'firstRun',
  'starterSize',
  'startStarter',
])

/** Whether a worker answers call `name` of the kernel's calls (`CALLS`). */
export const servedByWorker = (name: string): boolean => SERVED.has(name)

const DISK_FULL = '服务器磁盘空间不足'

/** How `installPlugin` names an archive in the worker's store, by its SHA-256. */
const STORED = /^store:([0-9a-f]{64})$/

/** What a plugin declares that only its machine runs; a kernel on the server never runs a plugin that declares any. */
export const MACHINE_KINDS = ['components', 'pythonEnvs', 'starterPlans', 'mirrors', 'toolFolders'] as const

/**
 * Served calls only the admin may make, though a kernel client holds their scope: the server's first run is its owner's,
 * and tells the paths of its folders and reads model sites for it.
 */
const OWNER_ONLY: ReadonlySet<string> = new Set(['firstRun', 'starterSize'])

/** The kinds of a backend's library a kernel client may download: model files, never code such as an engine or a node pack. */
const MODEL_ITEMS: ReadonlySet<LibraryKind> = new Set(['model', 'text-encoder', 'vae', 'lora', 'control'])

/** The calls on a download (`downloadsCalls`) the account that asked for it may make, as well as the admin. */
const REQUESTER_CALLS: ReadonlySet<string> = new Set(['pauseDownload', 'resumeDownload', 'cancelDownload', 'downloadFirst'])

/** What the client asks the worker to download: a request as a plugin's is checked, into the model library only. */
const downloadSchema = requestSchema.refine((r) => r.into === 'models', {
  message: 'a client downloads into the models only',
  path: ['into'],
})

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
 * (`REQUESTER_CALLS`), and cancelling one that waits for the admin, or that the admin declined, drops it. The admin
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
  }: {
    clients: Pick<WorkerClients, 'accountsOf'>
    queue: Pick<Downloads, 'list'>
    requests: DownloadRequests
    files: Pick<FileStore, 'has' | 'path'>
    views: Pick<ServerViews, 'cancelledByOwner'>
  },
): Dispatch {
  return async (name, args, ctx) => {
    if (Object.hasOwn(workerCalls, name)) return own(name, args, ctx)
    if (!SERVED.has(name)) throw new KernelError('not-found', `a worker has no call ${name}`)
    if (OWNER_ONLY.has(name)) requireScope(ctx.principal, 'admin')
    if (name === 'installPlugin') {
      // Before the store is looked in, so a client that may not install learns nothing of what it holds.
      requireScope(ctx.principal, 'admin')
      return kernel(name, [await stored(files, args)], ctx)
    }
    const id: unknown = REQUESTER_CALLS.has(name) && Array.isArray(args) ? args[0] : undefined
    if (typeof id !== 'string') return kernel(name, args, ctx)
    const requested = requests.whose(id)
    if (requested !== undefined) {
      if (name !== 'cancelDownload' || !mayName(clients, ctx, requested)) throw new KernelError('not-found', '没有这个下载')
      await requests.remove(id)
      return null
    }
    const owner = queue.list().find((d) => d.id === id)?.owner
    // Told first, as the view the cancel sends out at once is the one its person sees. It reads only of a cancelled one.
    if (name === 'cancelDownload' && owner !== undefined && owner !== OWNER.id && callerOf(ctx.principal).admin) views.cancelledByOwner(id)
    // In-process, as the call's own scope would refuse the requester's client.
    return kernel(name, args, owner !== undefined && mayName(clients, ctx, owner) ? {} : ctx)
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

/** The plugins a kernel on the worker's server runs itself, for its people (`personPlugins`). */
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
  return plugins.flatMap(({ id, version, enabled, state }) => {
    if (!enabled || state === 'blocked') return []
    const declared = contributions.list('backends', { enabled: true }).filter((b) => b.plugin === id)
    const person =
      declared.length > 0
        ? declared.every((b) => backends.inCloud(id, b.id))
        : MACHINE_KINDS.every((kind) => !contributions.list(kind, { enabled: true }).some((e) => e.plugin === id))
    if (!person) return []
    const catalogs = declared.flatMap(({ id: backend }) => {
      const catalog = backends.reported(backend)
      return catalog ? [{ backend, catalog }] : []
    })
    return [{ id, version, settings: settings(id), catalogs }]
  })
}

/**
 * `info` as a worker lists it to its client: each choice of a file carries the SHA-256 its model library worked out,
 * which the client knows the model by wherever its copies are, and not the file, which is a path of the worker's; one
 * whose file the library has not hashed, or does not hold, is left out until it has, as that path would otherwise name
 * the model in the client's recipes.
 */
export function listedByWorker(info: BackendInfo, models: ModelEntry[]): BackendInfo {
  const listed = <C extends Choice>(choices: C[]): C[] =>
    choices.flatMap((c) => {
      if (c.file === undefined && c.fileName === undefined) return [c]
      const sha256 = entryOf(c, models)?.sha256
      const { file: _file, fileName: _fileName, ...choice } = c
      return sha256 === undefined ? [] : [{ ...choice, sha256 } as C]
    })
  return {
    ...info,
    models: listed(info.models),
    backends: info.backends.map((b) => ({
      ...b,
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

/** What may not come right before a path: a character of a name or path, or the `]` of an address such as `[::1]`. */
const PATH_START = String.raw`(?<![A-Za-z0-9_.~/\]-])`
/** What ends a path wherever it is: whitespace, a quote, a bracket, a comma or a semicolon. */
const ENDS = String.raw`\s"'\`<>()[\]{},;`
/** A `:` a name goes on after, unlike the one that ends a path in `PYTHONPATH=/a:/b` or `mkdir: /a: …`. */
const INNER_COLON = String.raw`:(?![/\s]|$)`
/** CJK and full-width punctuation, which ends a path whatever script its folders are named in. */
const WIDE_PUNCTUATION = String.raw`\u2018-\u201F\u3000-\u303F\uFF00-\uFFEF`
/** What may follow a folder named itself: the end, a character no name holds, or a sentence's `.`, `!` or `?`. */
const AFTER_FOLDER = String.raw`(?=$|[^A-Za-z0-9_.~/-]|[.!?]+(?:$|[^A-Za-z0-9_~/-]))`
/** The same after the folder's trailing `/`, where text in another script would name a folder inside it. */
const AFTER_SLASH = String.raw`(?=$|[^A-Za-z0-9_.~/\x7F-\uFFFF-]|[${WIDE_PUNCTUATION}]|[.!?]+(?:$|[^A-Za-z0-9_~/-]))`

/** A character of a folder's or file's name in any script, short of CJK and full-width punctuation, which would join two paths. */
const NAMED = String.raw`(?:[^${ENDS}:/${WIDE_PUNCTUATION}]|${INNER_COLON})`
/** A character of a name in ASCII. */
const ASCII_NAMED = String.raw`(?:[^${ENDS}:/\x7F-\uFFFF]|${INNER_COLON})`

/**
 * A path in an engine's words: `/…`, `~/…` or `file:///…`, not inside a longer name or path and not the `//` of a URL.
 * Its folders may be named in any script; its last part is ASCII, so the words after it, as in `x.png失败`, are not
 * taken for its name. A last part in another script, as in `/data/模型`, is left outside it (`withoutPaths`).
 */
const PATH = String.raw`${PATH_START}(?:file://)?~?/(?!/)(?:${NAMED}*/)*${ASCII_NAMED}*`
/** Text in another script than ASCII, short of punctuation: a name, such as the last part of a path that ends before it. */
const OTHER_SCRIPT = new RegExp(String.raw`^[^\x00-\x7F${WIDE_PUNCTUATION}]$`)

/**
 * `text` without the characters of `trailing` it ends in, keeping at least its first `keep`. A loop rather than a
 * regex anchored at the end, which would scan a long run of them again from each of its characters: an engine may
 * echo a member's prompt, and a stalled worker stalls every member.
 */
function trimEnd(text: string, trailing: string, keep = 0): string {
  let end = text.length
  while (end > keep && trailing.includes(text.charAt(end - 1))) end--
  return text.slice(0, end)
}

/** What stands for a path that is one of the folders itself, whose last part, such as the owner's user name, says too much. */
const A_FOLDER = '<folder>'

/**
 * `text` with each absolute path of more than one part cut to its last part, and each that is one of `folders` to
 * `A_FOLDER`: an engine's words about a file, as in a failure, would tell the worker's clients where the owner keeps
 * things and who they are. A path of one part, as in `加载模型/VAE`, tells nothing and stays. A `.`, `!` or `?` that
 * ends a path ends the sentence, not the name. Its limits:
 * - a space inside a path shows the part after the space;
 * - a folder that is not one of `folders` shows its last part when named itself;
 * - `~user/…`, `file://host/…` and Windows paths are not cut.
 */
export function withoutPaths(text: string, folders: readonly string[]): string {
  const known = [...new Set(folders.map((folder) => trimEnd(folder, '/')).filter((folder) => folder !== ''))]
    // A folder inside another goes first.
    .sort((a, b) => b.length - a.length)
  // Each folder itself, first and as written, as its name may be in a script that ends a path's last part.
  const named = known.reduce(
    (cut, folder) =>
      cut.replace(
        new RegExp(`${PATH_START}(?:file://)?${folder.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/+${AFTER_SLASH}|${AFTER_FOLDER})`, 'g'),
        A_FOLDER,
      ),
    text,
  )
  return named.replace(new RegExp(PATH, 'g'), (run: string, at: number) => {
    const path = trimEnd(run, '.!?')
    const after = run.slice(path.length)
    const bare = trimEnd(path.replace(/^file:\/\//, ''), '/', 1)
    const parts = bare.split('/').filter((part) => part !== '' && part !== '~')
    // A path whose last part is in another script, as in `/data/模型`, ends at the `/` before it; that part stays.
    if (run.endsWith('/') && parts.length > 0 && OTHER_SCRIPT.test(named.charAt(at + run.length))) return ''
    if (known.includes(bare)) return A_FOLDER + after
    return parts.length < 2 ? run : parts.at(-1) + after
  })
}

/** What the people using the worker see of it (`ServerView`), and the names of the accounts its downloads are for. */
export interface ServerViews {
  /** The view with the places in line of the accounts `mine` says are the caller's. */
  view(mine: (account: string) => boolean): Promise<ServerView>
  /** A download was started for `account`, whose name its row then shows. */
  named(account: Account): void
  /** The admin cancelled download `id` of another account's, whose person's page then says the owner did. */
  cancelledByOwner(id: string): void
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
  jobs: Pick<WorkerJobs, 'list'>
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
      const { bavail, blocks, bsize } = await statfs(dataDir)
      const owners = new Map(queue.list().map((d) => [d.id, d.owner]))
      return {
        gpus: gpus(),
        busy: queued.some((job) => job.state === 'running'),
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
    cancelledByOwner: (id) => void byOwner.add(id),
  }
}

/** Where each engine of `backends` stands (`ServerView.engines`), its plugin's environments among `envs`. */
const standing = ({ backends, envs }: { backends: BackendSummary[]; envs: EnvInfo[] }) =>
  backends
    .filter((b) => !b.cloud)
    .map((b) => ({
      id: b.id,
      state: engineState(
        b,
        envs.filter((e) => e.plugin === b.plugin),
      ),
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
}: {
  version: string
  dataDir: string
  gpu: Pick<Gpu, 'devices'>
  files: Pick<FileStore, 'has' | 'path'>
  jobs: Pick<WorkerJobs, 'submit' | 'cancel' | 'ack' | 'list' | 'cancelAccount' | 'pause' | 'closing' | 'resume'>
  backends: Pick<Backends, 'checkOn' | 'describeOn' | 'libraryCall'>
  /** A folder no request is made in, which a request only asked about names as its own. */
  checks: string
  state: () => WorkerState
  library: Pick<ModelLibrary, 'dir' | 'list' | 'downloaded'>
  queue: Pick<Downloads, 'add'>
  idle: Pick<IdleShutdown, 'set' | 'keep' | 'soon'>
  clients: Pick<WorkerClients, 'accountsOf' | 'setAccounts' | 'add' | 'revoke'>
  requests: DownloadRequests
  usage: Pick<WorkerUsage, 'totals' | 'estimate'>
  rate: Pick<GpuRate, 'get' | 'set'>
  views: ServerViews
  persons: () => PersonPlugin[]
  /** The free bytes of its disk below which it takes no new job and no download a kernel client starts; 0 for none. */
  floor: number
  /** An engine's words as the worker tells them to a client, its paths cut out (`withoutPaths`). */
  told: (text: string) => string
}): Handlers<typeof workerCalls> {
  /** The account a call of `ctx`'s is for: `given`, which a kernel client must name and may; the admin's are the owner's. */
  const accountFor = (given: Account | undefined, ctx: CallContext): Account => {
    checkAccount(clients, ctx, given?.id)
    return callerOf(ctx.principal).admin || !given ? OWNER : given
  }
  // Nothing reads the inputs of a request only asked about, so they are named in a folder of the worker's own.
  const asked = (request: AskedRequest): GenerateRequest => ({
    ...mapInputs(request, (name) => join(checks, basename(name))),
    dir: checks,
  })
  /** Refused below the floor: the disk is where everyone's projects and pictures are saved too. */
  const roomLeft = async () => {
    if (!floor) return
    const { bavail, bsize } = await statfs(dataDir)
    if (bavail * bsize < floor) throw new KernelError('refused', DISK_FULL)
  }
  const held = (sha256: string | undefined) => sha256 !== undefined && library.list().some((m) => m.sha256 === sha256)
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
    workerState: state,
    async serverState(ctx) {
      const { backend, models, plugins } = state()
      return {
        backend,
        models: models.models,
        versions: Object.fromEntries(plugins.plugins.map((plugin) => [plugin.id, plugin.version])),
        view: await views.view((account) => mayName(clients, ctx, account)),
        rate: rate.get(),
      }
    },
    personPlugins: persons,
    storeHas: (sha256s) => files.has(sha256s),
    async jobsSubmit(backend, request, key, account, ctx) {
      const caller = callerOf(ctx.principal)
      const named = accountFor(account, ctx)
      await roomLeft()
      return { job: await jobs.submit(backend, request, key, caller, named) }
    },
    jobsCancel: (job, ctx) => jobs.cancel(job, callerOf(ctx.principal)),
    jobsAck: (job, ctx) => jobs.ack(job, callerOf(ctx.principal)),
    jobsList: (ctx) => jobs.list(callerOf(ctx.principal)),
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
    clientAccounts: (id, list) => clients.setAccounts(id, list),
    usage: ({ since }, ctx) => usage.totals(since ?? 0, (account) => mayName(clients, ctx, account)),
    setGpuRate: (to) => rate.set(to),
    estimateGpuSeconds: (model) => usage.estimate(model),
    async backendCheck(backend, request) {
      const checked = await backends.checkOn(backend, asked(request))
      return checked.reason === undefined ? checked : { ...checked, reason: told(checked.reason) }
    },
    backendDescribe: (backend, request) => backends.describeOn(backend, asked(request)),
    async downloadsStart(request, given, ctx) {
      const { into: _into, ...wanted } = read(downloadSchema, request)
      const account = accountFor(given, ctx)
      const admin = callerOf(ctx.principal).admin
      if (!admin) await roomLeft()
      // A file that may run code waits for the admin whoever may download, as approving it means knowing it is one.
      if (admin || (requests.anyone && pickleFormat(wanted.file) === undefined)) return download(account, wanted)
      // Answered now rather than once the admin approves: a file the library holds, and one outside its folder.
      if (held(wanted.sha256)) return null
      within(library.dir, wanted.file)
      return requests.add(account, wanted)
    },
    async libraryRequest(backend, item, given, ctx) {
      const account = accountFor(given, ctx)
      const admin = callerOf(ctx.principal).admin
      const engine = state().backend.backends.find((b) => b.id === backend)
      const offered = engine?.library?.items.find((i) => i.id === item)
      if (!engine || !offered) throw new KernelError('not-found', '这个引擎没有这一项可下载')
      if (!admin && !MODEL_ITEMS.has(offered.kind)) throw new KernelError('forbidden', '引擎和节点包由服务器所有者安装')
      if (!admin) await roomLeft()
      if (admin || requests.anyone) {
        await backends.libraryCall('download', [item], backend)
        return null
      }
      return requests.addItem(account, { backend, item }, { name: offered.name, size: offered.size, engine: engine.name })
    },
    downloadsRequested: (ctx) => requests.list((account) => mayName(clients, ctx, account)),
    async downloadsApprove(id, given) {
      const found = requests.find(id)
      if (!found) throw new KernelError('not-found', '没有这个下载请求')
      const { file, asked, item } = found
      if (found.pickle && file !== undefined && !given?.pickle)
        throw new KernelError('refused', `「${basename(file)}」是 ${pickleFormat(file)} 格式，可能含有可执行代码，批准时要确认`)
      // Removed once queued, so a request refused here, as for a file there meanwhile, still waits.
      if (item) await backends.libraryCall('download', [item.item], item.backend)
      else if (asked) await download(found.account, asked, id)
      await requests.remove(id)
    },
    async downloadsDecline(id) {
      if (!(await requests.decline(id))) throw new KernelError('not-found', '没有这个下载请求')
    },
    async downloadsAnyone(anyone) {
      if (anyone !== undefined) await requests.setAnyone(anyone)
      return requests.anyone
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
  return takeLock(join(dataDir, LOCK_FILE), false).catch((error: unknown) => {
    if (error instanceof Held) throw new WorkerRunning(`another worker (pid ${error.holder.pid}) is running on ${dataDir}`)
    throw error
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
