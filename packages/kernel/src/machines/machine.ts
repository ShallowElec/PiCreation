/**
 * One remote machine as the kernel sees it: the connection to its worker, kept up while the machine is wanted, and the
 * proxy that offers each of the worker's backends here as `<backend>@<machine>`. A run sent there puts its input files
 * in the worker's store, is submitted as a job, follows the job's events and fetches what it made; the job goes on when
 * the connection goes, and the run picks it up where it left off once the machine is back, after a restart too. A worker
 * that is not this app's version is replaced by it once no job would be cut short.
 */
import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { extname, join } from 'node:path'
import type {
  BackendCatalog,
  CheckResult,
  Cost,
  DownloadRequest,
  GenerateRequest,
  JobState,
  LibraryState,
  Made,
  Output,
  Progress,
  RequestDescription,
} from '@picreation/plugin-api'
import { z } from 'zod'
import { Starting, STARTING, Unsubmitted, type BackendCalls, type Backends, type Call } from '../backend'
import { followInstall, workUnderWay } from '../downloadWork'
import type { RemoteImporter } from '../imageFormats'
import type { HeldModel } from '../modelLibrary'
import { failureCode, RunFailure } from '../runs'
import type { BackendInfo, BackendModel, GpuState, Plugins, ServerInfo } from '../shared/api'
import {
  AWAY,
  AWAY_SUBMITTING,
  canConfirmStopped,
  type MachineCap,
  type MachineHardware,
  type MachineInfo,
  type MachineState,
  type NewMachine,
  SERVER_MACHINE,
  type TransportConfig,
} from '../shared/calls/machines'
import {
  inputsOf,
  mapInputs,
  OWNER,
  type Account,
  type DownloadTask,
  type ImporterRead,
  type IdleState,
  type JobList,
  type JobSummary,
  type PersonPlugin,
  type ServerState,
  type ServerView,
  type WorkerHello,
  type WorkerLine,
  type WorkerState,
} from '../shared/calls/worker'
import { MEDIA_TYPES } from '../shared/mediaId'
import { costSchema } from '../shared/steps'
import {
  cardSchema,
  kindSchema,
  type DownloadGroup,
  type DownloadsState,
  type LibraryEntry,
  type ModelsState,
  type NetSettings,
} from '../shared/models'
import { DISK_FULL, inWords, messageOf, NO_ROOM, saying } from '../shared/reason'
import { KernelError } from '../shared/rpc'
import type { Spend, Spender } from '../spend'
import { hashTarget, WORKER_PROTOCOL, type WorkerCatalogue } from '../worker'
import { checkCap, costOf, INCREMENT_MS, MachineBilling, type Owed, type Session as BillingSession } from './billing'
import { SILENT_MS, Unreachable, WorkerClient } from './client'
import { lacking } from './models'
import { serverAddress } from './sshTransport'
import type { Transport, WorkerUpdates } from './transport'

interface Catalogue {
  backend: WorkerCatalogue
  versions: Record<string, string>
}

/** A backend of the worker's, as last heard: what is offered here while the machine is not connected. */
interface KnownBackend {
  /** Its id on the worker. */
  id: string
  name: string
  plugin: string
  /** Its plugin's version on the worker. */
  version: string
  catalog: BackendCatalog
  library?: LibraryState
  unindexed?: number
  /** It has `edit` (`BackendSummary.edits`). */
  edits?: true
}

/**
 * Something to tell the worker that waits for the machine to be connected: a job to cancel, or one whose files are
 * kept; or the job submitted under `key` to cancel, which the worker may have made though its answer was lost.
 */
export type Pending = { op: 'cancel' | 'ack'; job: string } | { op: 'cancel'; key: string }

/** A machine as `machines.json` keeps it, with its token, which the file does not hold. */
export interface MachineRecord
  extends Omit<NewMachine, 'transport'>, Pick<MachineInfo, 'cap' | 'idleMinutes' | 'idleShutdown'>, MachineHardware {
  id: string
  transport: TransportConfig
  known?: KnownBackend[]
  pending?: Pending[]
  /** The models its worker's library listed, as last heard. */
  models?: HeldModel[]
  /** Whether the person agreed to send each site's login to the machine, by the site's id, as they answered once. */
  logins?: Record<string, boolean>
  /** How fast a file of a run or a model last went to the worker, in bytes per second: what an upload's time is told by. */
  upload?: number
  /** The folder of the project that last ran something on it, which its standing time is charged to. */
  lastProject?: string
  /**
   * The open session as last saved: at its start, at each increment charged, as each run ends and as the kernel stops,
   * so the next start continues or ends it (`Machine`'s constructor) after a crash too, missing at most one increment.
   * A run still under way at a crash is not in it, so its time up to the crash is charged as standing time when the
   * session continues; its GPU time counts once it ends, which makes that up only out of standing time charged later.
   */
  session?: SavedSession
  /** The owner confirmed the rental ended elsewhere. Only an explicit connection may start another session. */
  confirmedStopped?: true
  /** What of its standing time could not be charged yet; it outlives the session it is of. */
  owed?: readonly Owed[]
}

/** A billing session as the kernel left it: what it had, when the machine was last known up, and which start it was of. */
interface SavedSession extends BillingSession {
  heardAt: number
  bootedAt: number | null
}

/**
 * `text` without where a machine is, as ssh's messages quote it: the host `transport` reaches, and any `user@host`,
 * IPv4 address or port, such as a jump host's from the person's ssh config.
 */
function placeless(text: string, transport: TransportConfig): string {
  const host = transport.kind === 'ssh' ? transport.host : new URL(transport.url).hostname
  return text
    .replace(/[^\s@'"()[\]]+@[^\s:'"()[\]]+/g, '<user>@<host>')
    .replaceAll(host, '<host>')
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, '<host>')
    .replace(/\bport \d+/gi, 'port <port>')
}

/** Idle minutes a machine is added with, and assumed for one that has none. */
const IDLE_MINUTES = 15
/** About how long a machine takes to start and be reached, which connecting to one is estimated with. */
const STARTING_MINUTES = 2
/** How far two hellos' boot times of one machine may differ, as the worker works them out from its uptime and clock. */
const BOOT_SLACK_MS = 60_000

/**
 * Bringing the machine's worker to this app's version, from finding it older until the new one is connected. It is
 * uploaded first (`ready`); the old worker is replaced once nothing would be cut short (`switching`).
 */
interface Update {
  updates: WorkerUpdates
  /** The old worker speaks another protocol: it takes no new jobs, it only finishes and hands back what it has. */
  incompatible: boolean
  ready: boolean
  switching: boolean
}

/** Why a connection is ended on purpose: to put this app's worker in the old one's place. */
const SWITCH = new Unreachable('正在更新远程机器')
/** What a run waiting for an update says. */
const UPDATING = '正在更新远程机器'
/** What a run says while the job ahead of it on the worker was cancelled and its engine has not stopped. */
const BEHIND = '前一个任务还没有停止'
/** What a run says while its own job was cancelled there, as by the server's owner, and its engine has not stopped. */
const STUCK = '引擎还没有停止'
/**
 * How often an update waiting on jobs no run here follows, such as another client's, looks again whether they ended;
 * the runs here say when theirs end.
 */
const UPDATE_POLL_MS = 30_000

/**
 * What a run on a machine hands over (`submitted`), so the kernel picks it up after a restart: the key its job is
 * submitted under, from before it is, and the job once the worker answered.
 */
interface Handed {
  machine: string
  key: string
  job?: string
  /** Frozen before submitting, including when the reply is lost or the kernel stops. */
  rate?: z.infer<typeof rateSchema>
}

export interface MachineDeps {
  backends: Pick<Backends, 'declare' | 'undeclare' | 'library'>
  /** The models the machine holds, which the model library lists as held there; `null` once it is not offered. */
  held(machine: string, models: HeldModel[] | null): void
  /** The library's model `id`, wherever its copies are. */
  model(id: string): LibraryEntry | undefined
  /** Whether downloads here go through mirrors, which the worker's downloads then do too. */
  mirrors(): NetSettings['mirrors']
  /** The machine's downloads changed (`downloads`). */
  downloadsChanged(): void
  /** The transport the machine is reached through, as `record` says now. */
  transport(record: MachineRecord): Transport
  /** The machine's record changed: its known backends or its pending messages. */
  changed(): void
  /** Wait for pending instructions to reach the machine store without delaying the cancellation itself. */
  saved?(): Promise<void>
  /** What pages see of the machine changed (`info`): its state, name, backends, models or hardware. */
  shown(): void
  /** A line for the kernel's log: a warning unless `level` says it is news that asks nothing of the person. */
  log(message: string, level?: 'info'): void
  /** The run itself may already be gone when the worker refuses its cancellation. */
  warn?(message: string): void
  /**
   * How long to wait before trying to reconnect the `attempt`th time in a row, from 1; the longest wait for `Infinity`,
   * which a machine that shut itself down is tried again at.
   */
  retryMs(attempt: number): number
  /** The open project's folder, which a run on the machine ending now was part of; undefined while none is open. */
  project(): string | undefined
  /** Charges a spend to the project in folder `project`, or the open one (`billing.ts`). */
  charge(project: string | undefined, spend: Spend): Promise<void>
  /**
   * Puts `spend` through the spend gate as `by`'s, the person who asked, at their page; the owner's when left out.
   * Rejects when it is refused.
   */
  approve(spend: Spend, by?: MachineCaller): Promise<void>
  /** The project budget, whose currency a rate counts toward only if it is the same. */
  budget(): Cost | null
  /**
   * The machine is the worker of the server this kernel runs on, which it is a kernel client of: it names the account
   * of each job, file and download, reads `serverState` rather than the admin's `workerState`, and leaves the idle
   * settings, mirrors and billing to the server's owner.
   */
  kernelClient?: boolean
  /** For a `kernelClient`, hears what the worker lists for the kernel to run (`personPlugins`), as `#plugins` asks. */
  personPlugins?(list: PersonPlugin[]): Promise<void>
}

/** Who asks to connect a machine, as the spend gate puts it down, and the page to ask. */
export type MachineCaller = Pick<Spender, 'actor' | 'account' | 'accountName' | 'client'>

/** A tool's own gate carries its task, allowance and consent; a page uses `MachineDeps.approve`. */
export type Connecting = MachineCaller | { spend(request: Spend): Promise<unknown> }

/** A new machine and one reconnected from the list are priced by the same start and idle interval. */
export function connectionPrice(name: string, rate: Cost, idleMinutes: number): Omit<Spend, 'spend'> {
  return {
    kind: 'spend',
    title: `连接「${name}」`,
    estimate: async () => [costOf(rate, (STARTING_MINUTES + idleMinutes) * 60)],
    parts: [
      { label: `连接（约 ${STARTING_MINUTES} 分钟）`, cost: [costOf(rate, STARTING_MINUTES * 60)] },
      { label: `空闲等待（${idleMinutes} 分钟）`, cost: [costOf(rate, idleMinutes * 60)] },
    ],
  }
}

/** What a run handed over (`Handed`). */
function handedOf(state: JobState, expected?: string): Handed {
  const { machine, key, job, rate } = typeof state === 'object' && state !== null && !Array.isArray(state) ? state : {}
  if (typeof machine !== 'string' || typeof key !== 'string' || !(job === undefined || typeof job === 'string')) {
    throw new Error('这次运行交给远程机器的记录不完整')
  }
  if (expected !== undefined && machine !== expected) throw new RunFailure('原来的远程机器已更改，未重新提交任务')
  return { machine, key, ...(job === undefined ? {} : { job }), ...(rate !== undefined && { rate: checked(rateSchema, rate) }) }
}

/** The job a run handed over names. */
function jobOf(state: JobState): string {
  const { job } = handedOf(state)
  if (job === undefined) throw new Error('这次运行交给远程机器的记录不完整')
  return job
}

const PROBLEMS: Record<MachineState['state'], (state: MachineState) => string> = {
  connecting: () => '正在连接远程机器',
  connected: () => '',
  lost: () => '连接中断，正在重连',
  stopped: () => '远程机器已关机',
  disconnected: () => '已断开',
  failed: (s) => `连接失败：${s.state === 'failed' ? s.reason : ''}`,
}

/** Why a machine in `state` runs nothing now, in words for the user. */
const problemOf = (state: MachineState) => PROBLEMS[state.state](state)

/**
 * The smallest file whose put tells how fast files go to the worker: a smaller one takes about as long as a request
 * there and back, whatever its size.
 */
const TIMED_PUT = 8 * 2 ** 20

/** How often, in ms, an upload's progress is passed on, as the download queue passes on its own. */
const UPLOAD_EVERY_MS = 250

/** A model file sent from here to the worker's store, listed among the machine's downloads. */
interface Upload {
  group: DownloadGroup
  done: Promise<void>
  sha256: string
  abort: AbortController
  /** Sends it again, as `resumeDownload` on it does once it failed. */
  again(): void
}

/** A picture's file name for a media type, so whoever reads it by name sees its format. */
const extensionOf = (mime: string) => Object.entries(MEDIA_TYPES).find(([, type]) => type === mime)?.[0] ?? ''

/*
 * What the worker says is checked before the kernel acts on it: the machine is outside what the person trusts, as a
 * rented one is, and its numbers and ids go into names of files and folders here.
 */
const count = z.int().nonnegative()
const hex256 = z.string().regex(/^[0-9a-f]{64}$/)
const jobFile = z.object({ index: count, sha256: hex256, size: count })
const mime = z.enum(Object.values(MEDIA_TYPES))
const size = { width: z.number().positive(), height: z.number().positive() }
const timed = { duration: z.number().nonnegative() }
const jobOutput = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('image'), mime, ...size, ...jobFile.shape }),
  z.object({ kind: z.literal('video'), mime, ...size, ...timed, fps: z.number().positive(), ...jobFile.shape, poster: jobFile.optional() }),
  z.object({ kind: z.literal('audio'), mime, ...timed, ...jobFile.shape }),
])
/** The events of a job a run follows. */
const jobEvent = z.discriminatedUnion('type', [
  z.object({
    seq: count,
    type: z.literal('progress'),
    fraction: z.number().optional(),
    phase: z.string().optional(),
    etaSeconds: z.number().optional(),
  }),
  z.object({
    seq: count,
    type: z.literal('done'),
    outputs: z.array(jobOutput),
    seed: z.number().optional(),
    cost: z.object({ amount: z.number(), currency: z.string() }).optional(),
    note: z.string().optional(),
    gpuSeconds: z.number().nonnegative(),
  }),
  z.object({
    seq: count,
    type: z.enum(['failed', 'interrupted']),
    reason: z.string(),
    code: failureCode.optional(),
    detail: z.string().optional(),
  }),
  z.object({ seq: count, type: z.enum(['queued', 'running', 'preview', 'cancelled', 'acked']) }),
])
/**
 * A model of the worker's library, without its paths there, which mean nothing here; one not hashed yet has no
 * `sha256`, and is not listed until it has.
 */
const listedModel = z.object({
  sha256: hex256.optional(),
  kind: kindSchema,
  architecture: z.string().min(1).optional(),
  format: z.enum(['safetensors', 'gguf', 'ckpt', 'folder']),
  size: count,
  modified: z.number(),
  source: z.object({
    url: z.string().optional(),
    servedFrom: z.string().optional(),
    mirror: z.string().optional(),
    site: z.string().optional(),
    page: z.string().optional(),
    siteId: z.string().optional(),
    ref: z.record(z.string(), z.string()).optional(),
    version: z.string().optional(),
    tool: z.string().optional(),
  }),
  card: cardSchema.extend({ name: z.string() }),
})
/** A backend of the worker's, by ids of the forms a manifest allows: the plugin's names a folder of its calls here. */
const remoteBackend = z.object({ id: z.string().regex(/^[a-z0-9-]+$/), plugin: z.string().regex(/^[a-z0-9-]+\.[a-z0-9-]+$/) })
const pendingEngines = z.array(remoteBackend.shape.id)
const hashTargets = z.array(hex256)

/** `value`, something the worker sent, as `schema` reads it; refused, saying the worker sent what it should not, when it is not that. */
function checked<T>(schema: z.ZodType<T>, value: unknown): T {
  const read = schema.safeParse(value)
  if (!read.success) throw new Error(`远程机器发来的消息不对：${z.prettifyError(read.error)}`)
  return read.data
}

/** `data`, an event's, as `schema` reads it (`checked`). */
const heard = <T>(schema: z.ZodType<T>, data: string): T => checked(schema, JSON.parse(data))

const diskSchema = z.object({ free: z.number().nonnegative(), size: z.number().nonnegative() })
const instant = z.number().nonnegative()
const idleSchema = z.object({
  since: instant.nullable(),
  shutdownAt: instant.nullable(),
  shutdown: z.object({ at: instant, failed: z.string().max(2000).optional() }).optional(),
}) satisfies z.ZodType<IdleState>
const workerLine = z.enum(['gpu', 'processor']) satisfies z.ZodType<WorkerLine>
/** What a server's worker says the people using it see, which pages show as it is: anything else it sent is left out. */
const serverViewSchema = z.object({
  gpus: z.array(z.string().max(200)),
  busy: z.boolean(),
  unanswered: workerLine.optional(),
  queued: count,
  positions: z.array(z.object({ account: z.string().max(100), position: count })),
  disk: diskSchema,
  downloads: z.array(
    z.object({
      id: z.string().max(100),
      name: z.string().max(500),
      size: count.optional(),
      received: count,
      state: z.enum(['queued', 'running', 'paused', 'done', 'failed', 'cancelled', 'verifying']),
      account: z.string().max(200).optional(),
      mine: z
        .object({
          account: z.string().max(100),
          bytesPerSecond: z.number().nonnegative().optional(),
          etaSeconds: z.number().nonnegative().optional(),
          source: z.string().max(500).optional(),
          cancelledByOwner: z.literal(true).optional(),
        })
        .optional(),
    }),
  ),
  requests: z.array(
    z.object({
      id: z.string().max(100),
      account: z.object({ id: z.string().max(100), name: z.string().max(200) }),
      name: z.string().max(500),
      size: count.optional(),
      offered: z.string().max(500).optional(),
      at: instant,
      pickle: z.boolean(),
      declinedAt: instant.optional(),
    }),
  ),
  waiting: count,
  anyone: z.boolean(),
  engines: z.array(
    z.object({
      id: z.string().max(200),
      state: z.enum(['ready', 'installing', 'absent', 'empty', 'unset', 'failed', 'starting']),
    }),
  ),
}) satisfies z.ZodType<ServerView>
/** What the channel `server` tells of the worker's engines to the owner of a machine, who reads no view of it. */
const serverNewsSchema = z.object({ view: z.object({ unanswered: workerLine.optional() }) })
/** What a server's worker says an hour of its GPU costs its people (`ServerState.rate`). */
const rateSchema = costSchema.nullable()

/** An importer a server's worker reads files with for its kernel clients (`ServerState.importers`). */
const importerSchema = z.object({
  plugin: remoteBackend.shape.plugin,
  id: z.string().min(1).max(200),
  name: z.string().max(200),
  mime: z.array(z.string().max(200)).max(50),
  order: z.number().optional(),
})

/** What an importer found on the worker, with the backend of the model it names as `offered` names it here. */
function offeredFound(found: unknown, offered: (backend: string) => string): unknown {
  const named = z
    .object({ settings: z.object({ model: z.object({ backend: z.string(), id: z.string() }).loose() }).loose() })
    .loose()
    .safeParse(found)
  if (!named.success) return found
  const { settings } = named.data
  return { ...named.data, settings: { ...settings, model: { ...settings.model, backend: offered(settings.model.backend) } } }
}

/**
 * The store's name for `file`, by its SHA-256: the extension tells the worker what to name its copy, as a backend or an
 * importer may know a format by it.
 */
function storedAs(sha256: string, file: string): string {
  const extension = extname(file).toLowerCase()
  return `store:${sha256}${/^\.[a-z0-9]{1,10}$/.test(extension) ? extension : ''}`
}
/** The worker's GPUs, which pages show as they are: names and figures only. */
const gpuDevices = z.array(
  z.object({
    index: count,
    name: z.string().max(200),
    totalBytes: z.number().nonnegative(),
    usedBytes: z.number().nonnegative().optional(),
  }),
)

/**
 * A choice as offered here: the worker's paths of its files mean nothing on this machine, and its names match none
 * here; the SHA-256 the worker gives its file is what it is known by here, once it is one.
 */
function here<C extends { file?: string; fileName?: string; sha256?: string }>(choice: C): C {
  const { file: _file, fileName: _fileName, sha256: hash, ...rest } = choice
  return (hash !== undefined && hex256.safeParse(hash).success ? { ...rest, sha256: hash } : rest) as C
}

/**
 * The models a machine holds once its worker listed `listed` at `now`: those it lists that are hashed, and, no longer
 * present, those it held `before` that it lists no more.
 */
function heldNow(before: HeldModel[], listed: ModelsState['models'], now: number): HeldModel[] {
  const models = new Map<string, HeldModel>()
  for (const read of checked(z.array(listedModel), listed)) {
    const { sha256: hash, ...model } = read
    if (hash !== undefined) models.set(hash, { ...model, sha256: hash, present: true, checkedAt: now })
  }
  const gone = before.filter((m) => !models.has(m.sha256)).map((m) => ({ ...m, present: false, checkedAt: now }))
  return [...models.values(), ...gone]
}

/** Each plugin's version by its id, as the worker's plugins say. */
const versionsOf = (plugins: Plugins): Record<string, string> => Object.fromEntries(plugins.plugins.map((p) => [p.id, p.version]))

/** The worker's backends that run on its machine, in the terms this kernel offers them in, with its plugins' `versions`. */
function knownOf(info: BackendInfo, versions: Record<string, string>): KnownBackend[] {
  // Its cloud platforms bill an account of the worker's from the worker's network, which is no use from here.
  return info.backends
    .filter((b) => !b.cloud && remoteBackend.safeParse(b).success)
    .map((b) => ({
      id: b.id,
      name: b.name,
      plugin: b.plugin,
      version: versions[b.plugin] ?? '',
      ...(b.unindexed && count.safeParse(b.unindexed).success && { unindexed: b.unindexed }),
      catalog: {
        ready: b.ready,
        ...(b.noModels && { noModels: true as const }),
        // One not reported yet has no catalog there, so its problem is only the worker's word for starting, which names
        // no place and so fits a server as well as a remote machine: as what it is busy with, it reads as starting.
        ...(b.starting ? { busy: b.problem ?? STARTING } : b.problem ? { problem: b.problem } : {}),
        // What it is busy with, as while it starts its engine, so it reads as starting here as on its own machine.
        ...(b.busy ? { busy: b.busy } : {}),
        ...(b.engine ? { engine: b.engine } : {}),
        // Each model carries its capabilities, as `Backends.info` lists them.
        models: info.models.filter((m) => m.backend === b.id).map(({ backend: _backend, ...m }) => here(m)),
        capabilities: [],
        vaes: b.offers.vaes.map(here),
        loras: b.offers.loras.map(here),
        samplers: b.offers.samplers,
        schedulers: b.offers.schedulers,
        controls: b.offers.controls.map(here),
      },
      ...(b.library ? { library: b.library } : {}),
      ...(b.edits ? { edits: true as const } : {}),
    }))
}

/** The SHA-256 and size of `file`, read as a stream. */
async function hashOf(file: string): Promise<{ sha256: string; size: number }> {
  const hash = createHash('sha256')
  let size = 0
  for await (const chunk of createReadStream(file) as AsyncIterable<Buffer>) {
    size += chunk.byteLength
    hash.update(chunk)
  }
  return { sha256: hash.digest('hex'), size }
}

/** `ms`, or less when `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer)
        resolve()
      },
      { once: true },
    )
  })

export class Machine {
  #record: MachineRecord
  readonly #d: MachineDeps
  #state: MachineState = { state: 'disconnected' }
  /** The worker while connected. */
  #client: WorkerClient | null = null
  #catalogue: Catalogue | undefined
  #transport: Transport | null = null
  #stopTransport: (() => void) | null = null
  /** Stops the connection's loop, which keeps it up until then. */
  #loop: AbortController | null = null
  /** Ends this connection, which the loop then makes again. */
  #connection: AbortController | null = null
  /** The backends declared here, by their ids here. */
  #declared = new Set<string>()
  /** Runs waiting for the machine to be connected. */
  readonly #waiting = new Set<() => void>()
  /** The kernel is stopping: the runs it picks up at the next start must not cancel their jobs as they stop. */
  #closing = false
  /** Why the machine is no longer offered, as when it was removed: runs on it end rather than wait for it. */
  #gone: string | null = null
  /** The jobs of the runs following them now. */
  readonly #following = new Set<string>()
  /** Keys not yet handed off to `#following`, and any submit whose answer is still on its way. */
  readonly #ordering = new Map<string, Promise<{ job: string }> | undefined>()
  /** Report a pending cancellation once, not on every attempt to reconnect. */
  readonly #warned = new WeakSet<Pending>()
  /** The worker's downloads as last heard, and its network settings, which its mirror choice is sent within. */
  #downloads: DownloadGroup[] = []
  #net: NetSettings | null = null
  /** The model files sent from here, by their download id, until the list is cleared. */
  readonly #uploads = new Map<string, Upload>()
  #uploadTimer: NodeJS.Timeout | undefined
  #update: Update | null = null
  /** Runs submitting a job now, and jobs whose results were fetched but not yet acknowledged: an update waits for both. */
  #submitting = 0
  readonly #handing = new Set<string>()
  #updatePoll: NodeJS.Timeout | undefined
  readonly #billing: MachineBilling
  /** Charges the standing time as the session goes on. */
  #increments: NodeJS.Timeout | undefined
  /** The worker's idle time while connected. */
  #idle: IdleState | null = null
  /** The worker was told to shut down after its jobs, as the session reached its cap. */
  #capTold = false
  /** The person had the worker shut the machine down over this connection (`shutdown`). */
  #haltAsked = false
  /**
   * A server's gateway runs the worker, as the last connect found (`Connected.managed`): its owner's cost cap and idle
   * rule there decide when the machine shuts down, which idle settings sent from here would undo.
   */
  #managed = false
  /**
   * When the worker last tried to shut the machine down as this connection was made: as it still answered, that try
   * did not take the machine down, though the worker goes on telling it.
   */
  #triedBefore: number | undefined
  /**
   * How far the machine is known up from connections that ended, on this computer's clock: when the worker was last
   * heard from, or as far as its session was counted while it was connected, whichever is later.
   */
  #heardAt = 0
  /** The worker's clock less this computer's, as its last hello told. */
  #offset = 0
  /** When the machine started, on the worker's clock, as its last hello told: a later start means it was down between. */
  #bootedAt: number | null = null
  /** How often the machine was stopped or hidden, which a connect waiting for the spend gate checks it was not since. */
  #stops = 0
  /** A new connection must not take the place of the session being confirmed on disk. */
  #confirming = false
  /** A server's worker's view, as last heard (`kernelClient`). */
  #view: ServerView | null = null
  /** Re-read tracked downloads on worker news and on reconnect, not on a polling timer. */
  readonly #transfers = new Set<() => void>()
  /** The worker's line held by a job whose engine has not stopped, as last heard (`ServerView.unanswered`). */
  #unanswered: WorkerLine | undefined
  /** Told as `#unanswered` changed: the runs following a job. */
  readonly #lineHeard = new Set<() => void>()
  /** What an hour of a server's worker's GPU costs the kernel's people, as last heard (`kernelClient`); null while free. */
  #serverRate: Cost | null = null
  /**
   * The importers a server's worker reads files with, as last heard (`kernelClient`): null from an older worker, which
   * reads none; undefined before it was heard.
   */
  #importers: z.infer<typeof importerSchema>[] | null | undefined
  /** Why importers the worker told were left out, as last logged; empty while none was. */
  #importersRefused = ''
  /** The view being asked for, which is asked for again once that answers. */
  #looking: Promise<void> | null = null
  #lookAgain = false

  constructor(record: MachineRecord, deps: MachineDeps) {
    const { session, owed } = record
    // Kept in the record until it ends, so a save before the machine is reached again does not lose it.
    this.#record = record
    this.#d = deps
    if (session) {
      // Known up as far as it was heard; the machine's next hello tells whether it ran on since.
      this.#heardAt = session.heardAt
      this.#bootedAt = session.bootedAt
    }
    this.#billing = new MachineBilling(
      {
        now: Date.now,
        upTo: () => this.#upTo(),
        machine: () => this.#record,
        charge: (project, spend) => this.#d.charge(project, spend),
        log: (message) => this.#d.log(`machine ${this.id}: ${message}`),
      },
      record.lastProject,
      session,
      owed,
    )
  }

  get id(): string {
    return this.#record.id
  }

  get record(): MachineRecord {
    return this.#record
  }

  info(): MachineInfo {
    const {
      known,
      pending: _pending,
      models,
      logins: _logins,
      upload: _upload,
      lastProject: _project,
      session: _saved,
      owed: _owed,
      confirmedStopped: _confirmed,
      transport: t,
      ...shown
    } = this.#record
    const transport: MachineInfo['transport'] =
      t.kind === 'direct'
        ? { kind: t.kind, url: t.url }
        : {
            kind: t.kind,
            host: t.host,
            port: t.port,
            user: t.user,
            dataDir: t.dataDir,
            ...(t.server ? { server: { port: t.server.port, tls: t.server.tls, address: serverAddress(t) } } : {}),
          }
    const connected = this.#connectedNow()
    const engines = (known ?? []).map((b) => ({
      id: `${b.id}@${this.id}`,
      name: b.name,
      ready: connected && b.catalog.ready,
      ...(b.catalog.problem ? { problem: b.catalog.problem } : {}),
    }))
    const session = this.#billing.info()
    const budget = this.#d.budget()
    return {
      ...shown,
      transport,
      state: this.#state,
      engines,
      models: (models ?? []).filter((m) => m.present).length,
      ...(this.#update ? { update: this.#update.switching ? ('switching' as const) : ('waiting' as const) } : {}),
      ...(session ? { session } : {}),
      ...(this.#idle && connected ? { idle: this.#idle } : {}),
      ...(this.#unanswered && connected ? { unanswered: true as const } : {}),
      ...(budget && shown.rate && shown.rate.currency !== budget.currency ? { budgetCounted: false as const } : {}),
    }
  }

  /** The server's worker as its people see it, for a machine that is one (`kernelClient`). */
  serverInfo(): ServerInfo {
    return { online: this.#connectedNow(), view: this.#view, rate: this.#serverRate }
  }

  #connectedNow(): boolean {
    return this.#client !== null && this.#state.state === 'connected'
  }

  get name(): string {
    return this.#record.name
  }

  get connected(): boolean {
    return this.#client !== null
  }

  /**
   * The worker's downloads as last heard, without paths of the worker's, then the uploads from here, each saying it is
   * this machine's.
   */
  get downloads(): DownloadGroup[] {
    const groups = [...this.#downloads.map(({ path: _path, ...group }) => group), ...[...this.#uploads.values()].map((u) => u.group)]
    return groups.map((group) => ({ ...group, machine: this.id }))
  }

  /** Whether the person agreed to send site `site`'s login to the machine; undefined until they answered. */
  login(site: string): boolean | undefined {
    return this.#record.logins?.[site]
  }

  /** Keeps the person's answer to sending site `site`'s login to the machine. */
  rememberLogin(site: string, send: boolean): void {
    this.#record = { ...this.#record, logins: { ...this.#record.logins, [site]: send } }
    this.#d.changed()
  }

  /** How fast files last went to the worker, in bytes per second; undefined before one big enough to tell did. */
  get uploadSpeed(): number | undefined {
    return this.#record.upload
  }

  rename(name: string): void {
    this.#record = { ...this.#record, name }
    this.#declare()
  }

  #checkConnection(): void {
    if (this.#confirming) throw new KernelError('conflict', '正在保存停机确认，请稍后再连接')
  }

  /** Snapshot the price before an agent starts a background transfer. A later stop or price change voids the approval. */
  connection() {
    this.#checkConnection()
    const { rate, billed, name, idleMinutes = IDLE_MINUTES } = this.#record
    const stops = this.#stops
    const price = billed && rate && !this.#loop ? connectionPrice(name, rate, idleMinutes) : undefined
    const connect = (machine: Machine) => {
      const now = this.#record
      if (machine !== this || stops !== this.#stops || now.rate !== rate || (now.idleMinutes ?? IDLE_MINUTES) !== idleMinutes)
        throw new KernelError('conflict', '机器或计费设置已更改，请重新连接')
      if (!this.#loop) this.start()
    }
    return { price, connect }
  }
  /**
   * Connects as the person asks: a machine billed at a rate is first weighed by the spend gate at what starting it and
   * waiting out its idle time cost, as `by`'s, asking their page past their budget, and stays disconnected when that is
   * refused. One already connected or being reconnected is in a session, which this does not begin again.
   */
  async connect(by?: Connecting): Promise<void> {
    this.#checkConnection()
    const { rate, billed, name, idleMinutes = IDLE_MINUTES } = this.#record
    if (!billed || !rate || this.#loop) return this.start()
    const asked = this.#stops
    const request: Spend = {
      ...connectionPrice(name, rate, idleMinutes),
      spend: async () => {
        // The answer may come after the machine was stopped, hidden or removed, as when the preference was turned off.
        if (asked === this.#stops) this.start()
        // What the machine costs is charged as it runs (`billing.ts`), not here.
        return []
      },
    }
    if (by && 'spend' in by) await by.spend(request)
    else await this.#d.approve(request, by)
  }

  /** Connects, and keeps the connection up until `stop`. */
  start(): void {
    this.#checkConnection()
    this.#gone = null
    this.#d.held(this.id, this.#record.models ?? [])
    // What waits for the old connection's answer hears that it went, and waits for the new one.
    this.#loop?.abort(new Unreachable('正在重新连接'))
    const loop = new AbortController()
    this.#loop = loop
    void this.#keep(loop.signal)
  }

  /**
   * Stops talking to the worker; its backends stay offered, not ready, saying why. What waited for the worker fails as
   * if the connection went: a run waits for the machine to come back, and what it would have told the worker waits too.
   */
  async stop(state: MachineState = { state: 'disconnected' }): Promise<void> {
    this.#stops++
    this.#heardAt = this.#upTo()
    this.#loop?.abort(new Unreachable(problemOf(state)))
    this.#loop = null
    this.#client = null
    this.#catalogue = undefined
    // The next connection finds out again whether the worker needs it.
    this.#update = null
    clearTimeout(this.#updatePoll)
    this.#set(state)
    this.#stopTransport?.()
    this.#stopTransport = null
    const transport = this.#transport
    this.#transport = null
    this.#idle = null
    // A lost or deliberately closed connection tells us nothing about the provider's bill.
    const end = this.#record.confirmedStopped || (!this.#closing && !this.#record.billed)
    await Promise.all([this.#pauseBilling(end ? this.#heardAt : undefined), transport?.close()])
    this.#d.shown()
  }

  /** The confirmation belongs to the session the owner saw, not a later rental of the same machine. */
  async confirmStopped(startedAt: number, save: (commit: () => Promise<void>) => Promise<void>): Promise<void> {
    const machine = this.info()
    if (this.#confirming || !canConfirmStopped(machine) || machine.session.startedAt !== startedAt)
      throw new KernelError('conflict', '机器或计费会话已更改，请重新确认')
    this.#confirming = true
    try {
      // Cancel reconnects and settle known time, keeping the session visible and retryable until the write succeeds.
      await this.stop()
      await save(async () => {
        const { session: _session, ...current } = this.#record
        this.#record = { ...current, confirmedStopped: true }
        await this.#pauseBilling(this.#heardAt)
        this.#d.shown()
      })
    } finally {
      this.#confirming = false
    }
  }

  /**
   * Takes the machine away, for `reason`; with `forget`, the models chosen to run there no longer are. What waited for
   * the worker is told it first while connected, and the jobs of runs on it are cancelled, as no run follows them any
   * more: each ends saying `reason`. What the worker could not be told now waits with the machine for its next connection.
   */
  async hide(reason: string, forget = false): Promise<void> {
    this.#stops++
    this.#gone = reason
    for (const read of this.#transfers) read()
    const client = this.#client
    // A submit may already be running on the worker with its answer still in flight. Capture both sets before waiting.
    const jobs = [...this.#following]
    const keys = [...this.#ordering]
    if (client) {
      try {
        await this.#flush(client)
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error
        this.#lost(client)
      }
    }
    await Promise.all([
      ...jobs.map((job) => this.#send({ op: 'cancel', job })),
      ...keys.map(([key, answer]) => this.#send({ op: 'cancel', key }, answer)),
    ])
    // Removing the record would also discard the only way to cancel a submit that lost its receipt.
    const uncertain = forget && this.#record.pending?.some((pending) => pending.op === 'cancel')
    const warning = '尚未确认在途任务已取消，已保留远程机器。请重新连接后再移除'
    if (uncertain) this.#gone = warning
    await this.stop()
    if (uncertain) throw new KernelError('unavailable', warning)
    for (const id of this.#declared) this.#d.backends.undeclare(id, forget)
    this.#declared.clear()
    this.#d.held(this.id, null)
    for (const upload of this.#uploads.values()) upload.abort.abort()
    this.#uploads.clear()
    this.#heardDownloads([])
  }

  /**
   * Stops as the kernel stops: the runs on it that it picks up at the next start do not cancel their jobs, and its
   * session stays open, kept in the record. A machine left on goes on being billed by its provider, so the next start
   * continues the session if it is the same boot, and ends it where the machine was last known up if not.
   */
  async close(): Promise<void> {
    this.#closing = true
    await this.stop()
  }

  /** Charges what is owed, connected or not: the machine may have been given back, and never connect again. */
  async settleOwed(): Promise<void> {
    if (this.#billing.owed.length) await this.#settle()
  }

  /** Charges the standing time not yet charged and what is owed. */
  #settle(): Promise<void> {
    return this.#savedAround(this.#billing.settle())
  }

  /**
   * Saves the session without what `charging` charges, then what of that could not be charged, as owed. Not only once it
   * is done: a crash meanwhile loses the charge rather than make it twice.
   */
  #savedAround(charging: Promise<void>): Promise<void> {
    this.#saveSession()
    return charging.then(() => this.#saveSession())
  }

  /** Keeps the session as it is now in the saved record, or none once it ended, and what is owed. */
  #saveSession(): void {
    const session = this.#billing.snapshot()
    const { owed } = this.#billing
    const { session: saved, owed: before, ...record } = this.#record
    if (!session && !saved && !owed.length && !before) return
    this.#record = {
      ...record,
      ...(session ? { session: { ...session, heardAt: this.#upTo(), bootedAt: this.#bootedAt } } : {}),
      ...(owed.length ? { owed } : {}),
    }
    this.#d.changed()
  }

  #set(state: MachineState): void {
    this.#state = state
    this.#declare()
    this.#wake()
  }

  /** Wakes what waits for the machine to change (`#changed`). */
  #wake(): void {
    for (const wake of this.#waiting) wake()
  }

  /** Whether new runs wait for the worker being updated: it is being replaced, or speaks another protocol. */
  #holding(): boolean {
    return this.#update !== null && (this.#update.incompatible || this.#update.switching)
  }

  /**
   * Offers each backend the worker was last known to have, ready only while connected, and takes away the others. While
   * the worker is being replaced they stay ready: a run sent there waits for the new one.
   */
  #declare(): void {
    const connected = this.#connectedNow()
    const offered = connected || this.#update?.switching === true
    const known = this.#record.known ?? []
    const ids = new Set(known.map((b) => `${b.id}@${this.id}`))
    for (const id of this.#declared) if (!ids.has(id)) this.#d.backends.undeclare(id)
    for (const b of known) {
      const id = `${b.id}@${this.id}`
      const catalog = this.#priced(offered ? b.catalog : { ...b.catalog, ready: false, problem: problemOf(this.#state) })
      this.#d.backends.declare(
        {
          id,
          name: `${b.name}（${this.#record.name}）`,
          ownName: b.name,
          plugin: b.plugin,
          version: b.version,
          machine: this.id,
          ...(!offered && this.id !== SERVER_MACHINE ? { machineOffline: true as const } : {}),
          ...(connected && b.unindexed && { unindexed: b.unindexed }),
          ...(this.#record.billed ? { billed: true } : {}),
        },
        this.calls,
        catalog,
        b.edits === true,
      )
      this.#d.backends.library(id, connected ? (b.library ?? null) : null)
    }
    this.#declared = ids
    this.#d.shown()
  }

  /**
   * `catalog` with each model priced at a server's rate by the hour, so a run of it is weighed by the spend gate before
   * it starts and 运行于 shows the price; but for one that runs on the processor alone, which holds no GPU. A billed
   * machine's rate is not a price: it is what its owner pays for it.
   */
  #priced(catalog: BackendCatalog): BackendCatalog {
    const rate = this.#serverRate
    if (!rate) return catalog
    return {
      ...catalog,
      // A model with no tiers, as ComfyUI lists its checkpoints, is priced once.
      models: catalog.models.map((m) =>
        m.processorOnly ? m : { ...m, prices: (m.tiers.length ? m.tiers : ['']).map((tier) => ({ tier, per: 'hour', ...rate })) },
      ),
    }
  }

  /**
   * Keeps the connection up: tries again after a temporary failure, waiting longer each time, until stopped. A machine
   * that shut itself down is tried at the longest wait, as only the person starting it again brings it back.
   */
  async #keep(signal: AbortSignal): Promise<void> {
    let connected = false
    let stopped = false
    for (let attempt = 0; !signal.aborted; attempt++) {
      if (attempt > 0) {
        const wait = this.#d.retryMs(stopped ? Infinity : attempt)
        this.#set(stopped ? { state: 'stopped' } : { state: 'lost', retries: attempt - 1, retryAt: Date.now() + wait })
        await pause(wait, signal)
        if (signal.aborted) return
      } else this.#set({ state: 'connecting' })
      try {
        const ended = await this.#connect(signal, connected)
        connected = true
        if (ended === 'switch') {
          await this.#switch()
          // The new worker is connected to at once.
          attempt = -1
          continue
        }
        // It was connected, so the next try is the first of a new series.
        stopped = ended === 'stopped'
        attempt = 0
      } catch (error) {
        if (signal.aborted) return
        for (const pending of this.#record.pending ?? []) if (pending.op === 'cancel') this.#unconfirmed(pending)
        if (!(error instanceof Unreachable)) {
          const reason = inWords(error) ?? '无法连接这台机器'
          this.#log(`failed: ${messageOf(error)}`)
          if (this.#loop?.signal === signal) await this.stop({ state: 'failed', reason })
          return
        }
      }
    }
  }

  /**
   * Writes `message` about the machine to the kernel's log, naming it by its name, never by its address or user, which
   * an ssh failure it quotes would give (`placeless`).
   */
  #log(message: string, level?: 'info'): void {
    this.#d.log(`machine ${this.#record.name} (${this.id}): ${placeless(message, this.#record.transport)}`, level)
  }

  /**
   * Whether the worker was shutting the machine down when last heard: over this connection, it said on its idle channel
   * that it tried and had not said that failed, or the person had it shut down.
   */
  #halting(): boolean {
    const shutdown = this.#idle?.shutdown
    return this.#haltAsked || (shutdown !== undefined && shutdown.failed === undefined && shutdown.at !== this.#triedBefore)
  }

  /**
   * One connection: says hello, sends what waited for the worker, then follows its events and offers its backends until
   * the connection ends. Resolves `switch` when the worker is to be replaced by this app's, and once it was connected and
   * went, `stopped` when the worker was shutting the machine down (`#halting`), else `lost`. A worker that speaks another protocol is only followed for the jobs it has. `again`
   * says the loop was connected before, as the log tells.
   */
  async #connect(loop: AbortSignal, again: boolean): Promise<'lost' | 'stopped' | 'switch'> {
    const connection = new AbortController()
    this.#connection = connection
    const signal = AbortSignal.any([loop, connection.signal])
    if (!this.#transport) {
      this.#transport = this.#d.transport(this.#record)
      this.#stopTransport = this.#transport.onState((state) => {
        if (state.state === 'lost') connection.abort(new Unreachable('到远程机器的通道断了'))
        if (state.state === 'failed') {
          this.#log(`failed: ${state.reason}`)
          void this.stop({ state: 'failed', reason: state.reason })
        }
      })
    }
    const { baseUrl, token, managed } = await this.#transport.connect()
    signal.throwIfAborted()
    this.#managed = managed === true
    const client = new WorkerClient(baseUrl, token, signal, this.#diskFull)
    const sent = Date.now()
    const hello = await client.call<WorkerHello>('workerHello', [])
    signal.throwIfAborted()
    const rebooted = this.#bootedAt !== null && Math.abs(hello.bootedAt - this.#bootedAt) > BOOT_SLACK_MS
    const previousEnd = rebooted ? this.#upTo() : undefined
    const offset = hello.now - (sent + Date.now()) / 2
    const { updates } = this.#transport
    const incompatible = hello.protocol !== WORKER_PROTOCOL
    if (incompatible && !updates) throw new Error(`远程机器上的 PiCreation ${hello.version} 和这台电脑上的版本不兼容`)
    const stale = updates !== undefined && (incompatible || (await updates.stale()))
    this.#update = stale ? { updates, incompatible, ready: false, switching: false } : null
    this.#record = { ...this.#record, disk: checked(diskSchema, { free: hello.free, size: hello.size }) }
    await this.#flush(client)
    // Opened before the state is read, so no change after it is missed; one heard before the state answered is older.
    const events = await client.stream('/events')
    let state: Catalogue | undefined
    // An idle deadline from another boot must not advance the old session during the handshake.
    let idle = rebooted ? null : this.#idle
    let connected = false
    const follow = (async () => {
      for await (const { type, data } of events) {
        if (!state) continue
        if (type === 'models') {
          this.#hold((JSON.parse(data) as ModelsState).models, false)
          continue
        }
        if (type === 'downloads') {
          const { downloads, net } = JSON.parse(data) as DownloadsState
          this.#heardDownloads(downloads, net)
          continue
        }
        if (type === 'gpu') {
          this.#gpus(JSON.parse(data) as GpuState)
          continue
        }
        if (type === 'idle') {
          idle = heard(idleSchema, data)
          if (this.#client === client) this.#idleHeard(idle)
          continue
        }
        if (type === 'server') {
          // Without the places in line of this kernel's accounts, which only asking gives.
          if (this.#d.kernelClient) void this.#look(client)
          else {
            this.#lineIs(heard(serverNewsSchema, data).view.unanswered)
            for (const read of this.#transfers) read()
          }
          continue
        }
        if (type === 'pluginsChanged') {
          void this.#plugins(client)
          continue
        }
        if (type === 'backend') this.#publish(state, JSON.parse(data) as WorkerCatalogue)
        else if (type === 'plugins') {
          state.versions = versionsOf(JSON.parse(data) as Plugins)
          this.#publish(state)
        }
      }
    })()
    // Awaited below; until then, a connection that ends early is not left unheard.
    follow.catch(() => undefined)
    try {
      // What a worker of another protocol says of its state may not read as this app's: its backends stay as last heard.
      if (!incompatible && this.#d.kernelClient) {
        const served = await client.call<ServerState>('serverState', [])
        state = { backend: served.backend, versions: served.versions }
        this.#record = { ...this.#record, known: knownOf(state.backend, state.versions) }
        this.#hold(served.models, true)
        this.#view = checked(serverViewSchema, served.view)
        this.#lineIs(this.#view.unanswered)
        this.#serverRate = checked(rateSchema, served.rate)
        this.#importersHeard(served.importers)
        // Each connection, as they may have changed while there was none.
        void this.#plugins(client)
      } else if (!incompatible) {
        const worker = await client.call<WorkerState>('workerState', [])
        state = { backend: worker.backend, versions: versionsOf(worker.plugins) }
        this.#record = { ...this.#record, known: knownOf(state.backend, state.versions) }
        this.#gpus(worker.gpu)
        this.#hold(worker.models.models, true)
        this.#heardDownloads(worker.downloads.downloads, worker.downloads.net)
        idle = checked(idleSchema.nullable(), worker.idle ?? null)
        this.#lineIs(checked(workerLine.optional(), worker.unanswered))
        // Settings changed while others were on their way are not sent by `settings` or `mirrorsChanged`, as there is no
        // client yet, so each pass sends what is set now. It ends on a pass whose mirror choice, checked last, needed no
        // sending: nothing was awaited after the idle settings were found current, so neither changed unsent.
        while (!(await this.#idleSettings(client)) || (await this.#mirror(client))) continue
      }
      // A failed handshake must not clear the warning, nor a late one restart a session the owner just closed.
      signal.throwIfAborted()
      if (previousEnd !== undefined) void this.#pauseBilling(previousEnd)
      this.#idle = idle
      this.#offset = offset
      this.#bootedAt = hello.bootedAt
      this.#client = client
      this.#catalogue = state
      for (const read of this.#transfers) read()
      // A shutdown asked over an earlier connection was undone by the idle settings just sent.
      if (!this.#managed) this.#haltAsked = false
      this.#triedBefore = this.#idle?.shutdown?.at
      connected = true
      this.#set({ state: 'connected' })
      // News that asks nothing of the person: at info it does not raise the log's mark as a failure does, and the log
      // panel leaves PiCreation's own info notes to the log's file, so it is in English like them.
      this.#log(again ? 'reconnected' : 'connected', 'info')
      // The server's owner pays for it, not the people using it.
      if (!this.#d.kernelClient) this.#began()
      // The idle settings just sent undid a shutdown at the cap the worker was told of in this session.
      this.#capCheck()
      const update = this.#update
      if (update) void this.#prepare(update)
      // What the person did while the machine was asked how it stands, such as cancelling a run.
      await this.#flush(client)
      await follow
      throw new Unreachable('远程机器结束了连接')
    } catch (error) {
      // The events stop too, so this connection leaves nothing behind.
      connection.abort(error)
      await follow.catch(() => undefined)
      if (connection.signal.reason === SWITCH) return 'switch'
      if (!connected || loop.aborted || !(error instanceof Unreachable)) throw error
      if (this.#halting()) {
        this.#log('the connection went as its worker was shutting the machine down: stopped')
        return 'stopped'
      }
      this.#log(`the connection went: ${messageOf(error)}`)
      return 'lost'
    } finally {
      this.#letGo(client)
      if (connected || !rebooted) this.#heardAt = Math.max(this.#heardAt, client.heardAt)
    }
  }

  /**
   * Puts this app's bundle on the machine, then replaces the worker as soon as nothing would be cut short. A failed
   * upload is tried again by the next connection; until then an old worker that speaks this app's protocol runs on, and
   * one that does not runs nothing new, so the machine fails, saying why, rather than leave runs waiting for it.
   */
  async #prepare(update: Update): Promise<void> {
    try {
      await update.updates.upload()
    } catch (error) {
      if (this.#update !== update || error instanceof Unreachable) return
      const reason = saying('无法把新版本传到远程机器', error)
      this.#log(`could not send it the new version: ${messageOf(error)}`)
      if (update.incompatible) await this.stop({ state: 'failed', reason })
      return
    }
    if (this.#update !== update) return
    update.ready = true
    await this.#tryUpdate()
  }

  /** Whether a run here is submitting a job, following one, or has its results not yet acknowledged. */
  #busy(): boolean {
    return this.#submitting > 0 || this.#following.size > 0 || this.#handing.size > 0
  }

  /**
   * Replaces the worker once its update is uploaded and nothing would be cut short: no run here is busy with a job
   * (`#busy`), and the worker has none queued or running, other clients' included. New runs wait from before the
   * worker is asked, so none slips in between; the connection is then ended for the switch (`#connect`, `#switch`).
   */
  async #tryUpdate(): Promise<void> {
    const update = this.#update
    const client = this.#client
    if (!update?.ready || update.switching || !client || this.#busy()) return
    clearTimeout(this.#updatePoll)
    update.switching = true
    let jobs: Pick<JobSummary, 'status'>[]
    try {
      // This computer's token is the worker's admin's, so it hears every client's jobs. A worker of protocol 2, which
      // an update replaces, lists them all as one array.
      const listed = await client.call<JobList | JobSummary[]>('jobsList', [])
      jobs = Array.isArray(listed) ? listed : [...listed.jobs, ...(listed.queue ?? []).map((j) => ({ status: j.state }))]
    } catch (error) {
      update.switching = false
      this.#wake()
      if (this.#update !== update) return
      if (!(error instanceof Unreachable)) {
        // Such as a worker built before it could list every client's jobs. One of another protocol would hold new runs
        // for ever, so the machine fails, saying why, and they are refused; one of this protocol runs on, asked again.
        const reason = saying('无法确认远程机器上没有任务，没有更新它', error)
        this.#log(`could not read its jobs, so it is not updated: ${messageOf(error)}`)
        if (update.incompatible) {
          await this.stop({ state: 'failed', reason })
          return
        }
      }
      this.#updatePoll = setTimeout(() => void this.#tryUpdate(), UPDATE_POLL_MS).unref()
      return
    }
    if (this.#update !== update || this.#client !== client) return
    const running = jobs.some((job) => job.status === 'queued' || job.status === 'running')
    if (running || this.#busy()) {
      update.switching = false
      this.#wake()
      if (!this.#busy()) this.#updatePoll = setTimeout(() => void this.#tryUpdate(), UPDATE_POLL_MS).unref()
      return
    }
    this.#d.shown()
    this.#connection?.abort(SWITCH)
  }

  /**
   * Stops the old worker and starts this app's in its place, keeping how the machine is now reached; runs sent there
   * meanwhile wait for the new one, which the machine then connects to.
   */
  async #switch(): Promise<void> {
    const update = this.#update
    if (!update) return
    this.#set({ state: 'connecting' })
    const transport = await update.updates.replace()
    this.#record = { ...this.#record, transport }
    this.#d.changed()
  }

  /**
   * The worker's GPUs, as its monitor tells them; kept with the record, which is saved with its next change, so a page
   * shows them while the machine is away too.
   */
  #gpus(gpu: GpuState): void {
    const devices = checked(gpuDevices, gpu.devices)
    this.#record = { ...this.#record, gpus: devices }
    this.#d.shown()
  }

  /**
   * The worker's library lists `listed` now: the model library hears what the machine holds, and the record keeps it.
   * A model it no longer lists stays, not present, until the next `full` list, which a connection starts with.
   */
  #hold(listed: ModelsState['models'], full: boolean): void {
    const models = heldNow(full ? [] : (this.#record.models ?? []), listed, Date.now())
    this.#record = { ...this.#record, models }
    this.#d.held(this.id, models)
    this.#d.changed()
    this.#d.shown()
  }

  /** The worker's downloads are `downloads` now, and its network settings `net` when told. */
  #heardDownloads(downloads: DownloadGroup[], net?: NetSettings): void {
    if (net) this.#net = net
    if (JSON.stringify(downloads) === JSON.stringify(this.#downloads)) return
    this.#downloads = downloads
    this.#d.downloadsChanged()
    for (const read of this.#transfers) read()
  }

  /**
   * Has the worker's downloads go through mirrors as they do here, or not. Only that is sent of the network settings:
   * a proxy here is of this machine's network, and which mirror is fastest is measured from the worker's. Resolves
   * whether the worker was sent the choice, which may have changed again while it was on its way.
   */
  async #mirror(client: WorkerClient): Promise<boolean> {
    const mirrors = this.#d.mirrors()
    if (!this.#net || this.#net.mirrors === mirrors) return false
    try {
      await client.call('saveNetSettings', [{ ...this.#net, mirrors }])
      this.#net = { ...this.#net, mirrors }
      return true
    } catch (error) {
      // The machine still runs pictures; its downloads keep its own choice, and the next connection tries again.
      if (!(error instanceof KernelError)) throw error
      this.#d.log(`machine ${this.id}: the worker refused the mirror choice: ${error.message}`)
      return false
    }
  }

  /** A session begins once the worker is first reached after a connect, with its standing time charged as it goes. */
  #began(): void {
    // A session the kernel left open has no increments yet; `begin` leaves it as it is.
    if (this.#increments !== undefined && this.#billing.info()) return
    this.#capTold = false
    // One the kernel left open was up through the gap, which is standing time charged now.
    const resumed = this.#billing.info() !== undefined
    this.#billing.begin()
    if (this.#record.confirmedStopped) {
      const { confirmedStopped: _confirmed, ...active } = this.#record
      this.#record = active
    }
    if (resumed || this.#billing.owed.length) void this.#settle()
    else this.#saveSession()
    this.#capCheck()
    this.#increments = setInterval(() => {
      void this.#settle()
      this.#capCheck()
    }, INCREMENT_MS)
    this.#increments.unref()
    this.#d.shown()
  }

  /**
   * Asks the server's worker its view again, one ask at a time: one asked for meanwhile follows it. Resolves once a view
   * asked for after this call is kept, or once asking failed, which is logged, or the connection changed.
   */
  #look(client: WorkerClient): Promise<void> {
    if (this.#looking) {
      this.#lookAgain = true
      return this.#looking
    }
    const look = async () => {
      try {
        do {
          this.#lookAgain = false
          const { view, rate, importers } = await client.call<ServerState>('serverState', [])
          this.#view = checked(serverViewSchema, view)
          for (const read of this.#transfers) read()
          this.#lineIs(this.#view.unanswered)
          this.#importersHeard(importers)
          const priced = checked(rateSchema, rate)
          if (JSON.stringify(priced) === JSON.stringify(this.#serverRate)) this.#d.shown()
          else {
            this.#serverRate = priced
            // Its models' prices change with it, and so what a run of them is weighed at.
            this.#declare()
          }
        } while (this.#lookAgain && this.#client === client)
      } finally {
        // In the turn of the loop's last check, so a look asked for after it starts anew instead of awaiting this one.
        this.#looking = null
      }
    }
    this.#looking = look().catch((error: unknown) => {
      // A connection that went is found by the loop, which asks again once it is back.
      if (!(error instanceof Unreachable))
        this.#log(`could not read the server's state: ${error instanceof Error ? error.message : String(error)}`)
    })
    return this.#looking
  }

  /** Keeps the importers a server's worker says it reads files with; an older worker, which says none, is logged once. */
  #importersHeard(importers: unknown): void {
    if (importers === undefined) {
      if (this.#importers !== null)
        this.#log(
          'its worker is of a version that reads no file brought here: a dropped workflow imports as its parameters only, until the server is updated',
        )
      this.#importers = null
      return
    }
    // A manifest may give an importer what this kernel does not take, such as a longer name: that importer alone is left
    // out, and logged once, rather than the connection failing for every project. The first 200 alone are kept, so a
    // worker cannot have the kernel hold a list of any length.
    const read = (Array.isArray(importers) ? importers : [importers]).slice(0, 200).map((i) => importerSchema.safeParse(i))
    const refused = read.flatMap((r) => (r.success ? [] : [z.prettifyError(r.error)])).join('; ')
    if (refused && refused !== this.#importersRefused) this.#log(`leaves out importers its worker told it cannot take: ${refused}`)
    this.#importersRefused = refused
    this.#importers = read.flatMap((r) => (r.success ? [r.data] : []))
  }

  /**
   * The importers of a server's worker that this kernel does not run, each reading a file there (`importerRead`); none
   * from an older worker, or before it told them.
   */
  importers(): RemoteImporter[] {
    return (this.#importers ?? []).map((importer) => ({
      ...importer,
      read: (file, name, mime, account) => this.importerRead(importer, file, name, mime, account),
    }))
  }

  /**
   * Has importer `importer` on the worker read `file`, of type `mime`, under the name `name`, for `account`, once the file
   * is in the worker's store (`importerRead`); `again` for a project that carries model `again.model`. Answers what the
   * importer found, the model it names as offered here (`<backend>@<machine>`), and offers that model here before it
   * answers, so a card made of it does not first show it missing. Refused while the machine is not connected, which
   * this never connects.
   */
  async importerRead(
    importer: { plugin: string; id: string },
    file: string,
    name: string,
    mime: string,
    account: Account | undefined,
    again?: { model: string },
  ): Promise<unknown> {
    const client = this.#connected()
    // Another machine's worker takes everything as its owner's, whom it is named for.
    const [named = OWNER] = this.#named(account)
    const { sha256, size } = await hashOf(file)
    if (!(await client.call<string[]>('storeHas', [[sha256]])).length)
      await this.put(client, sha256, file, size, undefined, undefined, named)
    const args = [importer.plugin, importer.id, storedAs(sha256, file), mime, name, named, ...(again ? [again] : [])]
    const { found, models } = await client.call<ImporterRead>('importerRead', args)
    this.#offer(models)
    return offeredFound(found, (backend) => `${backend}@${this.id}`)
  }

  /**
   * Offers `models`, of the worker's backends as it lists them now, among what those backends offer here, until the
   * worker next tells its backends.
   */
  #offer(models: BackendModel[]): void {
    if (!models.length) return
    const known = (this.#record.known ?? []).map((b) => {
      const theirs = models.filter((m) => m.backend === b.id).map(({ backend: _backend, ...m }) => here(m))
      if (!theirs.length) return b
      const ids = new Set(theirs.map((m) => m.id))
      return { ...b, catalog: { ...b.catalog, models: [...b.catalog.models.filter((m) => !ids.has(m.id)), ...theirs] } }
    })
    this.#record = { ...this.#record, known }
    this.#declare()
  }

  /** Asks the worker what it lists for this kernel to run, and hands that on (`personPlugins`); a failure is logged. */
  async #plugins(client: WorkerClient): Promise<void> {
    const told = this.#d.personPlugins
    if (!told) return
    try {
      await told(await client.call<PersonPlugin[]>('personPlugins', []))
    } catch (error) {
      this.#log(`could not read which plugins to run: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /**
   * Who a call on the worker is for: the server's worker is told the account of each job, file and download; another
   * machine's takes them all as its owner's. Refused, as a bug, for the server's without one.
   */
  #named(account: Account | undefined): Account[] {
    if (!this.#d.kernelClient) return []
    if (!account) throw new KernelError('invalid', '服务器上的任务、文件和下载要写明是谁的')
    return [account]
  }

  /** Has the worker download `request` into its library for `account`; answers its id, or null when it holds the file. */
  async startDownload(client: WorkerClient, request: DownloadRequest, account: Account): Promise<string | null> {
    return this.#submitDownload(client, 'downloadsStart', [request], account)
  }

  /**
   * Has the worker download item `item` of its backend `backend`'s library for `account`; answers the request's id, or
   * null when it started at once.
   */
  async requestLibraryItem(client: WorkerClient, backend: string, item: string, account: Account): Promise<string | null> {
    return this.#submitDownload(client, 'libraryRequest', [backend, item], account)
  }

  async #submitDownload(client: WorkerClient, method: string, args: unknown[], account?: Account): Promise<string | null> {
    const work = workUnderWay.getStore()
    const named = account ? this.#named(account) : []
    work?.signal.throwIfAborted()
    if (this.#gone !== null) throw new KernelError('unavailable', this.#gone)
    if (!work?.follow) {
      const id = await client.call<string | null>(method, [...args, ...named])
      await this.#asked(client)
      return id
    }

    const { signal } = work
    const ref = { key: randomUUID(), agent: work.agent }
    const done = Promise.withResolvers<void>()
    let status = 'queued'
    // Listen before submitting, but don't ask about the key until the worker has had the call.
    let busy = true
    let again = false
    const check = async () => {
      if (this.#gone !== null) return done.reject(new KernelError('unavailable', this.#gone))
      if (busy) {
        again = true
        return
      }
      busy = true
      do {
        again = false
        const on = this.#client
        if (!on) break
        const stop = signal.aborted
        try {
          const { state, bytes } = await on.call<DownloadTask>('downloadTask', [ref.key, stop])
          status = bytes === undefined ? state : `${state} ${bytes} bytes`
          if (state === 'done') return done.resolve()
          if (stop && state === 'cancelled') work.stopped?.()
          if (['failed', 'declined', 'cancelled', 'shared'].includes(state))
            return done.reject(new KernelError('refused', `Worker download: ${state}. Check the server download queue.`))
        } catch (error) {
          if (!(error instanceof Unreachable)) return done.reject(error)
          this.#lost(on)
        }
      } while (again)
      busy = false
    }
    const read = () => void check()
    this.#transfers.add(read)
    signal.addEventListener('abort', read, { once: true })
    work.follow(
      done.promise.finally(() => {
        signal.removeEventListener('abort', read)
        this.#transfers.delete(read)
      }),
      () => status,
    )

    let id: string | null = null
    try {
      id = await client.call<string | null>(method, account ? [...args, named[0] ?? OWNER, ref] : [...args, ref])
    } catch (error) {
      if (!(error instanceof Unreachable)) {
        done.reject(error)
        throw error
      }
      // The reply, not the submission, may be lost. Reconnect and follow the same key without submitting again.
      this.#lost(client)
    }
    busy = false
    read()
    if (client === this.#client) await this.#asked(client)
    return id
  }

  /**
   * After a call that may have made a request of the server's worker: its view is read before the call answers, so the
   * person's next look at a model page, or cancel of the request, finds it. The worker tells of its view at most once a
   * second (`atMostEvery`), so its news of the request may come a second late.
   */
  async #asked(client: WorkerClient): Promise<void> {
    if (this.#d.kernelClient) await this.#look(client)
  }

  /** The worker says which of its lines a job that has not stopped holds: the machine's card and the runs behind it say so. */
  #lineIs(held: WorkerLine | undefined): void {
    if (held === this.#unanswered) return
    this.#unanswered = held
    this.#d.shown()
    this.#wake()
    for (const tell of this.#lineHeard) tell()
  }

  /** The worker's idle time changed. */
  #idleHeard(idle: IdleState): void {
    this.#idle = idle
    this.#d.shown()
  }

  /**
   * The latest moment the machine is known to have been up: now while it is connected, as far as a connection may last
   * without a word from the worker (`SILENT_MS`, a keepalive coming every 25 s); else as far as it was known up then
   * (`#heardAt`), or when its idle shutdown was due if that has passed since.
   */
  #upTo(): number {
    const now = Date.now()
    const heard = Math.max(this.#heardAt, this.#client?.heardAt ?? 0)
    const known = this.#client ? Math.min(now, heard + SILENT_MS) : heard
    const due = this.#idle?.shutdownAt
    const shutDown = due === null || due === undefined ? 0 : due - this.#offset
    return Math.max(known, shutDown <= now ? shutDown : 0)
  }

  /** Settle known standing time. Only a confirmed stop or a different boot closes a billed session. */
  #pauseBilling(endAt?: number): Promise<void> {
    clearInterval(this.#increments)
    this.#increments = undefined
    return endAt === undefined ? this.#settle() : this.#savedAround(this.#billing.end(endAt))
  }

  /**
   * Tells the worker whether and when to shut the machine down once idle, as the person set it here. That undoes a
   * shutdown at the cap, so the cap is told again by the next `#capCheck` if the machine is still at it. Nothing is sent
   * to a worker a server's gateway runs, whose settings are the gateway's.
   */
  async #idleSettings(client: WorkerClient): Promise<boolean> {
    if (this.#managed) return true
    const settings = { shutdown: this.#record.idleShutdown === true, minutes: this.#record.idleMinutes ?? IDLE_MINUTES }
    try {
      await client.call('idleSettings', [settings])
      this.#capTold = false
      // Whether they are still what the person set once the worker has them.
      return settings.shutdown === (this.#record.idleShutdown === true) && settings.minutes === (this.#record.idleMinutes ?? IDLE_MINUTES)
    } catch (error) {
      // The machine still runs pictures; it is not shut down when idle, which its card shows, and the next connect tries again.
      if (!(error instanceof KernelError)) throw error
      this.#d.log(`machine ${this.id}: the worker refused the idle settings: ${error.message}`)
      return true
    }
  }

  /**
   * Changes how the machine is billed and shut down: with a rate it is billed by the time, without one it is not. A
   * connected worker hears the idle settings at once. Refused on a machine opened to several people, whose gateway
   * shuts it down as its billing was when it was opened (`gateway.json`), which nothing here changes.
   */
  async settings(changes: { rate?: Cost | null; cap?: MachineCap | null; idleMinutes?: number; idleShutdown?: boolean }): Promise<void> {
    const { transport } = this.#record
    if (transport.kind === 'ssh' && transport.server)
      throw new KernelError('refused', `「${this.#record.name}」开放给多人使用时已定下计费和关机设置，不能再改`)
    const { rate: _rate, cap: _cap, ...record } = this.#record
    const rate = changes.rate === undefined ? _rate : (changes.rate ?? undefined)
    const cap = changes.cap === undefined ? _cap : (changes.cap ?? undefined)
    checkCap(rate, cap)
    this.#record = {
      ...record,
      ...(changes.idleMinutes === undefined ? {} : { idleMinutes: changes.idleMinutes }),
      ...(changes.idleShutdown === undefined ? {} : { idleShutdown: changes.idleShutdown }),
      billed: rate !== undefined,
      ...(rate ? { rate } : {}),
      ...(cap ? { cap } : {}),
    }
    this.#d.changed()
    // Whether it is billed decides whether a run lands there unasked.
    this.#declare()
    if (this.#client) await this.#idleSettings(this.#client)
    this.#capCheck()
  }

  /** Keeps the machine on `minutes` longer than idle shutdown would; refused while it is not connected. */
  async keep(minutes: number): Promise<void> {
    await this.call('idleKeep', [minutes])
  }

  /**
   * Has the worker shut the machine down as soon as no job runs or waits there, idle shutdown on or not, as the person
   * asks when quitting the app would leave it billing; refused while it is not connected.
   */
  async shutdown(): Promise<void> {
    await this.call('idleShutdown', [])
    this.#haltAsked = true
  }

  /** How many jobs run and wait on the worker, every client's, as its admin hears them; refused while not connected. */
  async jobs(): Promise<{ running: number; queued: number }> {
    const listed = await this.call<JobList>('jobsList', [])
    const states = listed.queue ? listed.queue.map((job) => job.state) : listed.jobs.map((job) => job.status)
    return { running: states.filter((s) => s === 'running').length, queued: states.filter((s) => s === 'queued').length }
  }

  /** Restarts the worker's engines that have not stopped (`machineRestartEngine`); refused while it is not connected. */
  async restartEngine(): Promise<void> {
    await this.call('jobsRestartEngine', [])
  }

  /**
   * Disconnects, has `change` change how the worker is reached meanwhile, and connects again, as it was when `change`
   * fails: opening the machine to several people puts a server's gateway in charge of the worker. As the worker stops
   * meanwhile, it is refused while a job runs or waits there or a run here is busy with one.
   */
  async rework(change: () => Promise<TransportConfig>): Promise<void> {
    const { running, queued } = await this.jobs()
    if (running || queued || this.#busy()) throw new KernelError('conflict', `「${this.#record.name}」上还有任务，等它们结束后再试`)
    await this.stop()
    try {
      this.#record = { ...this.#record, transport: await change() }
      this.#d.changed()
    } finally {
      if (!this.#record.confirmedStopped) this.start()
    }
  }

  /** Once the session reached its cap, a worker that shuts down when idle does so after its jobs; told once a session. */
  #capCheck(): void {
    const client = this.#client
    if (this.#capTold || !client || !this.#record.idleShutdown || this.#billing.capped() === null) return
    this.#capTold = true
    client.call('idleShutdown', []).catch((error: unknown) => {
      this.#capTold = false
      this.#d.log(
        `machine ${this.id}: could not have the worker shut down at its cap: ${error instanceof Error ? error.message : String(error)}`,
      )
    })
  }

  /** The mirror choice here changed: a connected worker follows it now, any other once connected. */
  async mirrorsChanged(): Promise<void> {
    try {
      if (this.#client) await this.#mirror(this.#client)
    } catch (error) {
      // The choice here is saved all the same, and the next connection sends it.
      if (!(error instanceof Unreachable)) throw error
    }
  }

  /** The scan's reply and the event stream can arrive in either order, including a hash finishing between them. */
  #publish(state: Catalogue, backend?: WorkerCatalogue): void {
    if (backend) {
      if (backend.revision !== undefined && checked(count, backend.revision) <= (state.backend.revision ?? -1)) return
      state.backend = backend
    }
    this.#record = { ...this.#record, known: knownOf(state.backend, state.versions) }
    this.#declare()
    this.#wake()
  }

  /** Scanning the roots starts hashing and notifies plugins, but does not wait for a running engine to re-read its offers. */
  async refreshModels(engines: string[], signal: AbortSignal): Promise<void> {
    const client = this.#connected()
    await client.call('rescanModels', [], signal)
    await Promise.all(engines.map((id) => client.call('libraryCall', ['refresh', [], this.#remote(id)], signal)))
    const { backend } = await client.call<WorkerState>('workerState', [], signal)
    if (this.#client !== client || !this.#catalogue) throw new Unreachable('远程机器的连接已更改')
    this.#publish(this.#catalogue, backend)
  }

  /** Read the live catalogue, not the first scan's reply. An older worker cannot confirm a specific model. */
  hashingModels(model?: string, capability?: 'image' | 'video'): string[] {
    const catalogue = this.#catalogue?.backend
    if (!catalogue?.awaitingHash) return []
    const engines = checked(pendingEngines, catalogue.awaitingHash)
    const outputs = capability ? [capability] : (['image', 'video'] as const)
    const keys = model && catalogue.hashTargets ? checked(hashTargets, catalogue.hashTargets) : []
    return engines
      .filter((id) => !model || outputs.some((kind) => keys.includes(hashTarget(id, model, kind))))
      .map((id) => `${id}@${this.id}`)
  }

  /** A check belongs to this connection only, even if the machine reconnects before its caller resumes. */
  async catalogueChanged(signal: AbortSignal): Promise<void> {
    const client = this.#connected()
    if (!signal.aborted) await this.#changed(signal)
    if (client !== this.#client) throw new KernelError('unavailable', '等待模型校验时 Worker 连接已断开，请检查远程机器后重试')
  }

  /** Makes call `name` of the worker's while connected; refused, saying why, otherwise. */
  call<T>(name: string, args: unknown[], signal?: AbortSignal): Promise<T> {
    return this.#connected().call<T>(name, args, signal)
  }

  /**
   * The worker, connecting to the machine first when nothing is: what a person's asking for something on it means.
   * Rejects, saying why, once connecting failed or `signal` aborts.
   */
  async reach(signal: AbortSignal, connect?: (machine: Machine) => void): Promise<WorkerClient> {
    signal.throwIfAborted()
    if (connect) connect(this)
    else if (!this.#client && !this.#loop) await this.connect()
    while (!this.#client) {
      const { state } = this.#state
      if (this.#gone !== null) throw new KernelError('unavailable', this.#gone)
      if (state === 'failed' || state === 'disconnected') throw new KernelError('unavailable', problemOf(this.#state))
      if (signal.aborted) throw new KernelError('unavailable', `连不上「${this.#record.name}」：${problemOf(this.#state)}`)
      await this.#changed(signal)
    }
    return this.#client
  }

  /**
   * Sends `file`, `size` bytes hashing to `sha256`, into the worker's store, and keeps how fast it went when the file
   * was big enough for that to say more than the time a request takes to go there and back.
   */
  async put(
    client: WorkerClient,
    sha256: string,
    file: string,
    size: number,
    signal?: AbortSignal,
    sent?: (bytes: number) => void,
    account?: Account,
  ): Promise<void> {
    const started = performance.now()
    await client.put(sha256, file, size, signal, sent, account)
    const seconds = (performance.now() - started) / 1000
    if (size < TIMED_PUT || seconds <= 0) return
    this.#record = { ...this.#record, upload: size / seconds }
    this.#d.changed()
  }

  /**
   * Sends model file `file`, `size` bytes hashing to `sha256`, into the worker's store, then has `stored` put it where
   * it belongs, listed among the machine's downloads as `name` meanwhile: how far it got and how long it has left.
   * `cancelDownload` on it stops it, and `resumeDownload` sends it again once it failed. Answers its id at once; a file
   * still on its way there is not sent twice, its upload's id is answered.
   */
  upload(
    model: { sha256: string; file: string; size: number; name: string; kind?: DownloadGroup['kind'] },
    stored: (client: WorkerClient) => Promise<void>,
  ): string {
    const running = this.uploading(model.sha256)
    if (running !== undefined) return running
    const id = `upload-${randomUUID()}`
    const { sha256, file, size, name, kind } = model
    const part = { id, name, ...(kind ? { kind } : {}), size }
    const set = (state: DownloadGroup['state'], bytes: number, more: Partial<DownloadGroup> = {}): DownloadGroup => ({
      ...part,
      upload: true,
      state,
      bytes,
      parts: [{ ...part, state, bytes }],
      source: '这台电脑',
      ...more,
    })
    const send = () => {
      const abort = new AbortController()
      const upload: Upload = { group: set('running', 0), sha256, abort, again: send, done: Promise.resolve() }
      this.#uploads.set(id, upload)
      this.#uploadsChanged(true)
      const started = performance.now()
      // The read stream can still deliver a chunk after the upload ended; that must not bring a dead row back to running.
      let over = false
      const sent = (bytes: number) => {
        if (over) return
        const seconds = (performance.now() - started) / 1000
        // Over its first second it has not said how fast it goes, as the first bytes only fill buffers.
        const speed = seconds >= 1 ? bytes / seconds : this.uploadSpeed
        upload.group = set('running', bytes, speed ? { bytesPerSecond: speed, etaSeconds: Math.max(0, (size - bytes) / speed) } : {})
        this.#uploadsChanged(false)
      }
      const ended = (group: DownloadGroup) => {
        over = true
        upload.group = group
        this.#uploadsChanged(true)
      }
      const run = async () => {
        const client = this.#connected()
        await this.put(client, sha256, file, size, abort.signal, sent)
        await stored(client)
      }
      upload.done = run()
      followInstall(
        upload.done,
        () => `${upload.group.bytes}/${size} bytes`,
        () => abort.abort(),
      )
      upload.done.then(
        () => ended(set('done', size, { ended: Date.now() })),
        (error: unknown) => {
          const problem = inWords(error) ?? '上传失败，请重试'
          if (!abort.signal.aborted) this.#log(`could not send it a model: ${messageOf(error)}`)
          ended(abort.signal.aborted ? set('cancelled', upload.group.bytes) : set('failed', upload.group.bytes, { problem }))
        },
      )
    }
    send()
    return id
  }

  /** The id of the upload of the file hashing to `sha256` while it is on its way to the worker. */
  uploading(sha256: string): string | undefined {
    for (const [id, u] of this.#uploads) {
      if (u.sha256 !== sha256 || u.group.state !== 'running') continue
      followInstall(u.done, () => `${u.group.bytes} bytes`)
      return id
    }
    return undefined
  }

  /**
   * Makes `call` on download `id` of the machine's: on the worker for its own, here for an upload, which can only be
   * cancelled, or sent again once it failed.
   */
  async downloadCall(
    call: 'pauseDownload' | 'resumeDownload' | 'cancelDownload' | 'cancelSoonDownload' | 'undoCancelSoonDownload' | 'downloadFirst',
    id: string,
  ): Promise<void> {
    const upload = this.#uploads.get(id)
    if (!upload) {
      const client = this.#connected()
      if (call === 'resumeDownload' && workUnderWay.getStore()?.follow)
        return void (await this.#submitDownload(client, 'downloadsResume', [id]))
      await client.call(call, [id])
      return this.#asked(client)
    }
    if (call === 'cancelDownload') return upload.abort.abort()
    if (call === 'cancelSoonDownload' || call === 'undoCancelSoonDownload') throw new KernelError('refused', '上传不能撤销')
    if (call === 'resumeDownload' && upload.group.state === 'failed') return upload.again()
    if (call !== 'resumeDownload') throw new KernelError('refused', '上传不能暂停或调整顺序，只能取消')
  }

  /** Drops the uploads that ended from the list, as clearing the downloads does. */
  clearUploads(): void {
    for (const [id, u] of this.#uploads) if (u.group.state !== 'running') this.#uploads.delete(id)
    this.#uploadsChanged(true)
  }

  /** Passes the list on, at once when an upload started or ended, else at most every UPLOAD_EVERY_MS. */
  #uploadsChanged(now: boolean): void {
    if (now) {
      clearTimeout(this.#uploadTimer)
      this.#uploadTimer = undefined
      this.#d.downloadsChanged()
      return
    }
    this.#uploadTimer ??= setTimeout(() => {
      this.#uploadTimer = undefined
      this.#d.downloadsChanged()
    }, UPLOAD_EVERY_MS)
  }

  /** The connection through `client` was found gone: the loop makes it again, and runs wait for it meanwhile. */
  #lost(client: WorkerClient): void {
    if (this.#client !== client) return
    this.#letGo(client)
    this.#connection?.abort(new Unreachable('连接中断'))
  }

  /**
   * Stops using `client`, the connection while it is connected, keeping the time its session was counted up to then:
   * a page shows that time counting on, so it never falls back to when the worker was last heard from.
   */
  #letGo(client: WorkerClient): void {
    if (this.#client !== client) return
    this.#heardAt = Math.max(this.#heardAt, this.#upTo())
    this.#client = null
    this.#catalogue = undefined
    this.#wake()
  }

  /** The worker while connected; refused, saying why, otherwise. */
  #connected(): WorkerClient {
    if (!this.#client) throw new KernelError('unavailable', problemOf(this.#state))
    return this.#client
  }

  /** The worker once the machine is connected again; rejects when `signal` aborts first. */
  async #reconnected(signal: AbortSignal): Promise<WorkerClient> {
    while (!this.#client) {
      if (signal.aborted) throw signal.reason
      if (this.#gone !== null) throw new Error(this.#gone)
      await this.#changed(signal)
    }
    return this.#client
  }

  /** Resolves once the machine's state changes, or `signal` aborts. */
  #changed(signal: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      const wake = () => {
        this.#waiting.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      this.#waiting.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }

  /** Sends what waited for the machine to be connected, in the order it happened, before anything else. */
  async #flush(client: WorkerClient): Promise<void> {
    for (const pending of this.#record.pending ?? []) await this.#tell(client, pending)
  }

  #remember(pending: Pending): Pending {
    const previous = this.#record.pending?.find((p) =>
      'key' in pending ? 'key' in p && p.key === pending.key : 'job' in p && p.op === pending.op && p.job === pending.job,
    )
    if (previous) return previous
    this.#record = { ...this.#record, pending: [...(this.#record.pending ?? []), pending] }
    this.#d.changed()
    return pending
  }

  /** Only the request that got an answer is retired. A lost acknowledgement must not turn back into a cancellation. */
  #answered(pending: Pending, next?: Pending): void {
    const entries = this.#record.pending
    if (!entries?.includes(pending)) return
    this.#record = {
      ...this.#record,
      pending: next ? entries.map((p) => (p === pending ? next : p)) : entries.filter((p) => p !== pending),
    }
    this.#d.changed()
  }

  #unconfirmed(pending: Pending): void {
    if (this.#warned.has(pending)) return
    this.#warned.add(pending)
    this.#d.warn?.('远程任务尚未确认取消，可能仍会计费。请勿重启远程机器或重新提交，检查磁盘后重新连接以重试取消')
  }

  /** A running engine can still finish successfully after cancellation. Never acknowledge a result we did not collect. */
  async #cancelled(client: WorkerClient, job: JobSummary): Promise<boolean> {
    const waiting = new AbortController()
    const stuck = () => {
      if (this.#unanswered) waiting.abort(new KernelError('unavailable', STUCK))
    }
    this.#lineHeard.add(stuck)
    try {
      stuck()
      const events = await client.stream(`/jobs/${job.job}/events?from=${job.seq + 1}`, waiting.signal)
      for await (const { type, data } of events) {
        if (type !== 'job') continue
        const event = heard(jobEvent, data)
        if (event.type === 'cancelled') return true
        if (event.type === 'done' || event.type === 'failed' || event.type === 'interrupted' || event.type === 'acked') return false
      }
      throw new Unreachable('远程任务的取消确认中断了')
    } finally {
      this.#lineHeard.delete(stuck)
    }
  }

  async #tell(client: WorkerClient, pending: Pending, answer?: Promise<{ job: string }>): Promise<void> {
    try {
      if ('key' in pending) {
        // The submit reply can be blocked even when the worker already knows the receipt.
        const job = (await this.#byKey(client, pending.key)) ?? (await answer)?.job
        if (job === undefined) return this.#answered(pending)
        const known: Pending = { op: 'cancel', job }
        this.#answered(pending, known)
        pending = known
      }
      const { job } = pending
      if (pending.op === 'cancel') {
        await client.call('jobsCancel', [job])
        const listed = (await client.call<JobList>('jobsList', [])).jobs.find((item) => item.job === job)
        if (listed?.status === 'queued') return this.#unconfirmed(pending)
        // The second flush has the worker's state and can hear if the engine does not stop.
        if (listed?.status === 'running' && this.#client !== client) return
        const cancelled = listed?.status === 'running' ? await this.#cancelled(client, listed) : listed?.status === 'cancelled'
        if (!cancelled) return this.#answered(pending)
        const ack: Pending = { op: 'ack', job }
        this.#answered(pending, ack)
        pending = ack
      }
      await client.call('jobsAck', [job])
      this.#answered(pending)
    } catch (error) {
      if (error instanceof Unreachable) throw error
      // A malformed reply, like a refusal, confirms nothing. Never put the worker's response in a project-wide warning.
      const code = error instanceof KernelError ? error.code : 'invalid response'
      if (pending.op === 'cancel') this.#unconfirmed(pending)
      else if (code === 'not-found') this.#answered(pending)
      else this.#remember(pending)
      this.#log(`the worker did not confirm ${pending.op}: ${code}`)
    }
  }

  /** Whose disk is full, as the worker itself cannot tell: the person's own computer has nothing to do with it. */
  readonly #diskFull = (): string => (this.#d.kernelClient ? DISK_FULL : `「${this.#record.name}」${NO_ROOM}`)

  /** Tells the worker `pending` now, or once the machine is connected again. */
  async #send(pending: Pending, answer?: Promise<{ job: string }>): Promise<void> {
    // The run stops listening immediately. Keep the instruction until the worker confirms it, even while connected.
    if (pending.op === 'cancel') pending = this.#remember(pending)
    const client = this.#client
    if (client) {
      try {
        await this.#tell(client, pending, answer)
        if (pending.op === 'cancel') await this.#d.saved?.()
        return
      } catch (error) {
        if (!(error instanceof Unreachable)) throw error
        this.#lost(client)
      }
    }
    if (pending.op === 'ack') this.#remember(pending)
    else if (this.#record.pending?.some((entry) => entry.op === 'cancel')) this.#unconfirmed(pending)
    await this.#d.saved?.()
  }

  /** How the kernel reaches the worker's backends, each by its id here. */
  readonly calls: BackendCalls = {
    check: async (backend, request) => {
      const { starting, ...checked } = await this.#ask<CheckResult & { starting?: true }>('backendCheck', backend, request)
      if (starting) throw new Starting(checked.reason)
      const rate = this.#d.kernelClient ? this.#serverRate : null
      if (!rate || this.#lineOf(this.#remote(backend), request.model) === 'processor') return checked
      // A server prices a picture at how long its model's pictures usually hold the GPU, which the worker knows.
      const seconds = await this.#connected().call<number>('estimateGpuSeconds', [request.model])
      return { ...checked, cost: costOf(rate, seconds) }
    },
    describe: (backend, request) => this.#ask<RequestDescription | null>('backendDescribe', backend, request),
    // Only the backends that run on the machine are offered, not its cloud platforms, and none of them keeps an account.
    balance: () => Promise.resolve(null),
    libraryCall: async (backend, method, args) => {
      const client = this.#connected()
      const id = this.#remote(backend)
      if (!this.#d.kernelClient && method === 'download' && typeof args[0] === 'string' && workUnderWay.getStore())
        await this.requestLibraryItem(client, id, args[0], OWNER)
      else await client.call('libraryCall', [method, args, id])
    },
    generate: (backend, request, call) => this.#generate(this.#remote(backend), request, call),
    cancelMachine: async (state) => {
      const { job, key } = handedOf(state, this.id)
      await this.#send(job === undefined ? { op: 'cancel', key } : { op: 'cancel', job })
    },
    taken: async (_backend, state) => {
      const job = jobOf(state)
      await this.#send({ op: 'ack', job })
      this.#handing.delete(job)
      void this.#tryUpdate()
    },
    lacking: (_backend, model) =>
      lacking({ id: this.id, name: this.#record.name, connected: this.#client !== null }, model, this.#d.model(model)),
  }

  /** The worker's line a job of model `model` of its backend `remote` waits in. */
  #lineOf(remote: string, model: string): WorkerLine {
    const known = this.#record.known?.find((b) => b.id === remote)
    return known?.catalog.models.find((m) => m.id === model)?.processorOnly ? 'processor' : 'gpu'
  }

  /** The worker's id of backend `backend` here. */
  #remote(backend: string): string {
    return backend.slice(0, -`@${this.id}`.length)
  }

  /** The worker needs the input roles to check a request. Project files travel only when it runs. */
  #ask<T>(name: string, backend: string, request: GenerateRequest): Promise<T> {
    const { dir: _dir, preview: _preview, ...asked } = mapInputs(request, (file) => file.replace(/^.*[\\/]/, '') || 'input')
    return this.#connected().call<T>(name, [this.#remote(backend), asked])
  }

  /** The cap stops only new orders. A job already running finishes even after reaching it. */
  #allowOrder(): void {
    const capped = this.#billing.capped()
    if (capped) throw new RunFailure(capped, { fixes: [{ label: '提高上限', action: { kind: 'machineCard', machine: this.id } }] })
  }

  async #generate(remote: string, request: GenerateRequest, call: Call): Promise<Made> {
    let handed = call.state === undefined ? undefined : handedOf(call.state, this.id)
    let job: string | undefined
    try {
      if (handed === undefined) {
        // A worker being updated takes no new job: the run waits for the new one.
        while (this.#holding()) {
          call.progress({ phase: UPDATING })
          await this.#changed(call.signal)
          if (call.signal.aborted) throw call.signal.reason
        }
        this.#allowOrder()
        // A new run is refused at once while the machine is not connected; one handed over waits for it below.
        this.#connected()
        this.#named(call.account)
        const key = randomUUID()
        // Kept before the submit, so a submit whose answer is lost, with the connection or as the kernel stops, is made
        // again under the same key, which gets the job the first made rather than a second.
        await call.submitted({ machine: this.id, key } satisfies Handed)
        handed = { machine: this.id, key }
      }
      if (this.#gone !== null) throw new KernelError('unavailable', this.#gone)
      job = handed.job
      if (job === undefined) {
        // A new key cannot have reached the worker until jobsSubmit. A restored key may already be there.
        if (call.state !== undefined) this.#ordering.set(handed.key, undefined)
        try {
          job = await this.#submitted(remote, request, handed, call)
        } finally {
          this.#ordering.delete(handed.key)
        }
      }
      // Switch from key to job without a wait in between, so `hide` cannot miss either.
      this.#following.add(job)
      if (handed.job === undefined) {
        // The job is on the machine now, so a phase shown while waiting to submit is no longer true; the job's own
        // progress may be a while coming, as it waits in the worker's queue or loads its model.
        call.progress({ fraction: 0 })
        await call.submitted({ ...handed, job })
      }
      return await this.#followed(job, remote, request, call, handed.rate === undefined ? call.serverRate : handed.rate)
    } finally {
      if (job !== undefined) this.#following.delete(job)
      void this.#tryUpdate()
    }
  }

  /**
   * Submits `request` under `key` (`#submit`), and while the connection is gone, says so, waits for the machine as a
   * run following its job does, and submits again. A run that ends first cancels the job its key may have made, now or
   * once the machine is back, unless the kernel stopping leaves it to be picked up at the next start.
   */
  async #submitted(remote: string, request: GenerateRequest, handed: Handed, call: Call): Promise<string> {
    const { signal } = call
    const { key } = handed
    let job: string | undefined
    try {
      for (;;) {
        if (signal.aborted) throw signal.reason
        if (!this.#client) call.progress({ phase: AWAY_SUBMITTING })
        const client = await this.#reconnected(signal)
        // The machine came back as a worker being updated: the job goes to the new one, which has the old one's jobs.
        if (this.#holding()) {
          call.progress({ phase: UPDATING })
          await this.#changed(signal)
          continue
        }
        this.#submitting += 1
        try {
          job = await this.#submit(client, remote, request, handed, call)
          // `hide` is cancelling this submission under its key.
          if (this.#gone !== null) throw new KernelError('unavailable', this.#gone)
          return job
        } catch (error) {
          if (signal.aborted) throw signal.reason
          // Another computer took the machine over, so the worker made no job; connecting again finds out which.
          const taken = error instanceof KernelError && error.code === 'conflict'
          if (taken || error instanceof Unreachable) this.#lost(client)
          if (!(error instanceof Unreachable)) throw error
        } finally {
          this.#submitting -= 1
        }
      }
    } catch (error) {
      if (this.#gone === null && this.#ordering.has(key) && !(error instanceof Unsubmitted) && !(this.#closing && call.resumes))
        await this.#send({ op: 'cancel', ...(job === undefined ? { key } : { job }) })
      throw error
    }
  }

  /**
   * Follows job `job` to its end, as `#follow`, counting its time on the GPU in the session; a billed machine's rate, or
   * a server's, makes that what the run cost. Its standing time goes to the project open as it ends from then on.
   */
  async #followed(job: string, remote: string, request: GenerateRequest, call: Call, agreed: Cost | null | undefined): Promise<Made> {
    this.#billing.runStarted()
    let gpuSeconds = 0
    try {
      const made = await this.#follow(job, remote, request, call)
      gpuSeconds = made.gpuSeconds ?? 0
      // Its job is acknowledged once the kernel stored what it made (`taken`), which an update waits for.
      this.#handing.add(job)
      const { billed, rate } = this.#record
      const server = agreed === undefined ? this.#serverRate : agreed
      const hourly = this.#d.kernelClient ? server : billed ? rate : undefined
      return hourly ? { ...made, cost: costOf(hourly, gpuSeconds) } : made
    } finally {
      this.#billing.runEnded(gpuSeconds, this.#d.project())
      const { project } = this.#billing
      const moved = project !== undefined && project !== this.#record.lastProject
      if (moved) this.#record = { ...this.#record, lastProject: project }
      // A kernel that crashes resumes the session as saved: without this run's GPU time, it would charge that time again
      // as standing time.
      if (this.#billing.snapshot()) this.#saveSession()
      else if (moved) this.#d.changed()
      this.#capCheck()
      this.#d.shown()
    }
  }

  async #byKey(client: WorkerClient, key: string, signal?: AbortSignal): Promise<string | undefined> {
    return (await client.call<JobList>('jobsList', [], signal)).jobs.find((j) => j.key === key)?.job
  }

  /**
   * Puts `request`'s files into the worker's store, skipping those it has, and submits it under `key`; resolves with its
   * job. `signal` does not cut the submit itself short: the worker may make the job all the same, which is then known,
   * and cancelled rather than left running.
   */
  async #submit(client: WorkerClient, remote: string, request: GenerateRequest, handed: Handed, call: Call): Promise<string> {
    const { signal, account, serverRate } = call
    const { key } = handed
    if (call.ifMissing || this.#ordering.has(key)) {
      // Look up the key before pricing or uploading. A saved key, even one with a frozen rate, is not a receipt.
      const existing = await this.#byKey(client, key, signal)
      if (existing) return existing
      if (call.ifMissing === 'hold') throw new Unsubmitted('远程机器尚未接收视频任务，请确认后继续')
      this.#allowOrder()
      await call.ifMissing?.()
    }
    const named = this.#named(account)
    const files = new Map<string, { sha256: string; size: number }>()
    for (const file of inputsOf(request)) if (!files.has(file)) files.set(file, await hashOf(file))
    const held = new Set(await client.call<string[]>('storeHas', [[...new Set([...files.values()].map((f) => f.sha256))]], signal))
    for (const [file, { sha256, size }] of files) {
      if (held.has(sha256)) continue
      await this.put(client, sha256, file, size, signal, undefined, named[0])
      held.add(sha256)
    }
    const { dir: _dir, preview: _preview, ...asked } = mapInputs(request, (file) => storedAs(files.get(file)?.sha256 ?? '', file))
    if (serverRate !== undefined) {
      // The upload can outlast a tariff change. Read the worker, not the last catalog event.
      const rate =
        !this.#d.kernelClient || this.#lineOf(remote, request.model) === 'processor'
          ? null
          : checked(rateSchema, (await client.call<ServerState>('serverState', [], signal)).rate)
      if (rate && (rate.currency !== serverRate?.currency || rate.amount > serverRate.amount))
        throw new RunFailure('显卡费率已变，请重新确认视频')
      handed.rate = rate
      await call.submitted({ ...handed })
    }
    signal.throwIfAborted()
    if (this.#gone !== null) throw new KernelError('unavailable', this.#gone)
    // The cap may have changed or been reached while the inputs were uploading.
    this.#allowOrder()
    call.beforeSubmit?.()
    const answer = client.call<{ job: string }>('jobsSubmit', [remote, asked, key, ...named])
    this.#ordering.set(key, answer)
    return (await answer).job
  }

  /**
   * Follows job `job` on the worker's backend `remote` until it ends: its progress and previews as they come, and what it made fetched into the
   * request's folder. While the machine is not connected, the run says so and waits; it then asks again from the first
   * event it missed. Cancelling it cancels the job, now or once the machine is back.
   */
  async #follow(job: string, remote: string, request: GenerateRequest, call: Call): Promise<Made> {
    const { signal } = call
    // A run the kernel picks up after a restart leaves its job running as the kernel stops.
    const cancel = () => {
      if (!(this.#closing && call.resumes)) void this.#send({ op: 'cancel', job })
    }
    if (signal.aborted) {
      cancel()
      throw signal.reason
    }
    signal.addEventListener('abort', cancel, { once: true })
    let from = 0
    // Before the job says anything, its share is the 0 the handover reported: left out of what the run reports while
    // the connection is gone, it would be estimated from the time gone by, which says nothing of a job waiting in the
    // worker's queue. Once the job reports progress without a share, that estimate goes on as for its own reports.
    let last: Progress = { fraction: 0 }
    let away = false
    let started = false
    let stuck = false
    const behind = () => !started && this.#unanswered === this.#lineOf(remote, request.model)
    // While the connection is gone, the run says that instead.
    const shown = (): Progress => {
      const phase = behind() ? BEHIND : stuck ? STUCK : undefined
      return phase === undefined ? last : { ...last, phase }
    }
    const tell = () => {
      if (!away) call.progress(shown())
    }
    const marked = () => {
      // A line has one job at a time, so a mark that comes once this one has started is its own; one from before may be
      // that of the job it waited for, whose end is told a moment later.
      stuck = started && this.#unanswered === this.#lineOf(remote, request.model)
      tell()
    }
    this.#lineHeard.add(marked)
    try {
      if (behind()) tell()
      for (;;) {
        if (!this.#client) {
          call.progress({ ...last, phase: AWAY })
          away = true
        }
        const client = await this.#reconnected(signal)
        try {
          const events = await client.stream(`/jobs/${job}/events?from=${from}`, signal)
          // Back on the machine, the away phase is no longer true; the job's own progress may be a while coming, as it
          // waits in the worker's queue or loads its model.
          if (away) {
            away = false
            tell()
          }
          for await (const { type, data } of events) {
            if (type !== 'job') continue
            const event = heard(jobEvent, data)
            if (event.type === 'running') {
              const waited = behind()
              started = true
              if (waited) tell()
            } else if (event.type === 'progress') {
              const { type: _type, seq: _seq, ...progress } = event
              last = progress
              tell()
            } else if (event.type === 'preview') await this.#preview(client, job, request, shown(), call)
            else if (event.type === 'done') return await this.#outputs(client, job, event, request, signal)
            else if (event.type === 'failed' || event.type === 'interrupted') {
              const reason = event.reason === NO_ROOM ? this.#diskFull() : event.reason
              throw event.type === 'failed' && (event.code || event.detail)
                ? new RunFailure(reason, { code: event.code, detail: event.detail })
                : new Error(reason)
            } else if (event.type === 'cancelled') {
              if (this.#gone === null) await this.#send({ op: 'ack', job })
              // A job cancelled as the machine was taken away ends its run with the reason for that.
              throw new Error(this.#gone ?? '远程机器上的任务被取消了')
            }
            // Only once it was handled: what was cut off in the middle is asked for again.
            from = event.seq + 1
          }
          // The worker ends the events only after the job's end, which was not among them: the connection went.
          this.#lost(client)
        } catch (error) {
          if (signal.aborted) throw signal.reason
          if (!(error instanceof Unreachable)) throw error
          this.#lost(client)
        }
      }
    } finally {
      signal.removeEventListener('abort', cancel)
      this.#lineHeard.delete(marked)
    }
  }

  /** Writes the job's newest preview where the request wants it, and says so; none is there once the job moved on. */
  async #preview(client: WorkerClient, job: string, request: GenerateRequest, last: Progress, call: Call): Promise<void> {
    if (request.preview === undefined) return
    const png = await client.bytes(`/jobs/${job}/preview`, call.signal)
    if (!png) return
    await writeFile(request.preview, png)
    call.progress({ ...last, preview: true })
  }

  /**
   * Fetches what the job made into the request's folder, each checked by its hash, under names of the kernel's own: the
   * worker's numbers only say which of the job's files to ask for.
   */
  async #outputs(
    client: WorkerClient,
    job: string,
    done: z.infer<typeof jobEvent> & { type: 'done' },
    request: GenerateRequest,
    signal: AbortSignal,
  ): Promise<Made> {
    const fetched = async (file: z.infer<typeof jobFile>, name: string) => {
      const to = join(request.dir, name)
      await client.download(`/jobs/${job}/${file.index}`, to, file, signal)
      return to
    }
    const outputs: Output[] = []
    for (const [i, { index, sha256, size, ...output }] of done.outputs.entries()) {
      const file = await fetched({ index, sha256, size }, `out-${i}${extensionOf(output.mime)}`)
      if (output.kind !== 'video') outputs.push({ ...output, file })
      else {
        const { poster, ...video } = output
        outputs.push({ ...video, file, ...(poster ? { poster: await fetched(poster, `out-${i}-poster`) } : {}) })
      }
    }
    return {
      outputs,
      ...(done.seed === undefined ? {} : { seed: done.seed }),
      ...(done.cost ? { cost: done.cost } : {}),
      ...(done.note ? { note: done.note } : {}),
      gpuSeconds: done.gpuSeconds,
    }
  }
}
