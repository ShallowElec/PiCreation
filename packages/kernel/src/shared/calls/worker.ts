/** Calls only a worker (`picreation-kernel --worker`) answers, for the kernel that runs pictures on it, its client. */
import type {
  BackendCatalog,
  CheckResult,
  Cost,
  GenerateRequest,
  GpuDevice,
  Output,
  Progress,
  RequestDescription,
} from '@picreation/plugin-api'
import { creativeInputSchema } from '@picreation/plugin-api'
import { z } from 'zod'
import { risksBy } from '../actions'
import { withoutLegacyDesign } from '../creationMigration'
import type { BackendModel, RunFailureCode, Session } from '../api'
import { mediaKinds } from '../media'
import type { DownloadStage } from '../models'
import type { EngineState } from '../standing'
import { call, type CallTable } from '../rpc'

/** What `workerHello` answers: enough for a client to decide whether it can use the worker. */
export interface WorkerHello {
  /** The worker's `WORKER_PROTOCOL`; a client refuses one it does not speak. */
  protocol: number
  version: string
  gpus: GpuDevice[]
  /** Bytes free on the disk of the worker's data folder, where models, inputs and outputs go. */
  free: number
  /** The size of that disk, in bytes. */
  size: number
  /** When its machine started, and the time now, on the worker's clock: a client tells a machine that was down by the first. */
  bootedAt: number
  now: number
  /** What its owner charges the people using it for an hour of its GPU (`setGpuRate`); null while it is free. */
  rate: Cost | null
}

/** Whether a worker shuts its machine down once it has had no job for `minutes` (`idleShutdown.ts`). */
export interface IdleSettings {
  shutdown: boolean
  minutes: number
}

/** A worker's idle time, as the channel `idle` tells it after each change. */
export interface IdleState {
  /** Since when no job has run or waited; null while one does. */
  since: number | null
  /** When it shuts the machine down unless a job comes first; null when it will not. */
  shutdownAt: number | null
  /** Its last try at shutting the machine down: when, and why that failed if it did. */
  shutdown?: { at: number; failed?: string }
}

/**
 * What a client starts from, as a page starts from `session`, which a worker has none of: its backends, library,
 * downloads, runtimes, GPU, plugins and idle time. The events of the same names keep it current.
 */
export type WorkerState = Pick<Session, 'backend' | 'models' | 'downloads' | 'components' | 'envs' | 'gpu' | 'plugins'> & {
  idle: IdleState
  /** As `ServerView.unanswered`. */
  unanswered?: WorkerLine | undefined
}

/** The worker's channels a server owner's pages hear from it rather than from their project's kernel (`serverAdmin.ts`). */
export const RELAYED = ['plugins', 'components', 'envs', 'downloads', 'models', 'gpu'] as const
export type Relayed = (typeof RELAYED)[number]

export const relayed = (channel: string): channel is Relayed => (RELAYED as readonly string[]).includes(channel)

/**
 * A download of the server's as everyone using it sees it: what, how far and whose, never with which login; where from
 * only to the person it is for.
 */
export interface ServerDownload {
  /** The download's id, which the calls on it take; for an approved request, the request's. */
  id: string
  name: string
  size?: number
  received: number
  state: DownloadStage
  /** The name of the person it is for, once the worker was told it since it started; none for the owner's own. */
  account?: string
  /** For a download of the caller's accounts, what that person sees of it besides. */
  mine?: {
    /** The account it is for, as the page tells its person's own rows by it. */
    account: string
    bytesPerSecond?: number
    etaSeconds?: number
    /** Where its bytes come from: a mirror's name, or the host of the address its person gave. */
    source?: string
    /** The owner cancelled it, since the worker last started. */
    cancelledByOwner?: true
  }
}

/** The lines a worker's jobs wait in, one job running in each: for the GPU, and for the processor alone. */
export type WorkerLine = 'gpu' | 'processor'

/** What the people using a server see of its worker: its GPUs, its queue, its disk and its downloads. */
export interface ServerView {
  gpus: string[]
  /** A job runs now. */
  busy: boolean
  /**
   * The line held by a cancelled job whose engine has not stopped (`jobsRestartEngine`), the GPU's when both are; none
   * from an older worker, which does not say.
   */
  unanswered?: WorkerLine
  /** How many jobs wait their turn, everyone's. */
  queued: number
  /** Where the caller's accounts' jobs wait in line, 1 for the next to start: none in what the worker tells every client. */
  positions: { account: string; position: number }[]
  disk: { free: number; size: number }
  downloads: ServerDownload[]
  /**
   * The downloads the caller's accounts asked for that the admin has not started, those declined within the week
   * among them, with nothing of where from: none in what the worker tells every client.
   */
  requests: ServerRequest[]
  /** How many downloads and dropped workflows wait for the owner to decide, everyone's, as the owner's page counts them on 成员. */
  waiting: number
  /** The owner lets anyone download a model at once (`downloadsAnyone`), so a person's 下载 is no request. */
  anyone: boolean
  /**
   * Where each of the worker's engines stands, by its id there, as its owner's page says it (`engineState`): from its
   * Python environments as well, which no one else is told of, so everyone reads one word for an engine.
   */
  engines: { id: string; state: EngineState }[]
}

/**
 * What a project kernel reads of a plugin on its server (`personPlugins`): its version and, for one the kernel runs,
 * the settings its owner gave it and what each of its backends last reported, until the kernel starts the plugin's process.
 */
export interface PersonPlugin {
  id: string
  version: string
  /** The worker runs this plugin itself. Read only its model sheets; no settings, catalogs or code are shared. */
  sheetsOnly?: true
  settings: Record<string, unknown>
  catalogs: { backend: string; catalog: BackendCatalog }[]
}

/** The FFmpeg on the worker's machine (`filmTools`): its program, its version, and the encoders it was built with. */
export interface FilmTools {
  path: string
  version?: string
  encoders?: string[]
}

/** What a kernel client starts from (`serverState`), as the admin does from `workerState`, which it may not call. */
export interface ServerState extends Pick<WorkerState, 'backend'> {
  models: WorkerState['models']['models']
  /** Each plugin's version by its id, which what its backends make records. */
  versions: Record<string, string>
  view: ServerView
  /** What an hour of the GPU costs the kernel's people, as `setGpuRate` set it; null while it is free. */
  rate: Cost | null
  /** The importers of the worker's plugins that the kernel does not run, which it reads a file with through `importerRead`; none from an older worker. */
  importers?: ServerImporter[]
}

/** An importer contribution of a plugin the worker runs and its kernel clients do not, such as an engine's workflow reader. */
export interface ServerImporter {
  plugin: string
  id: string
  name: string
  mime: string[]
  order?: number
}

/**
 * What `importerRead` answers: what the importer found, unchecked, as a kernel checks any importer's answer; and the
 * model it names as the worker now lists it to the caller, none when it names none or the worker does not list it.
 */
export interface ImporterRead {
  found: unknown
  models: BackendModel[]
}

/**
 * The person a job or download is for. A kernel client acts for several people and names one per call, among those it
 * may name; an admin client's are the owner's (`OWNER`).
 */
export interface Account {
  id: string
  name: string
}

export const OWNER: Account = { id: 'owner', name: '所有者' }

/** The header naming the account a file is sent for (`PUT /files/<sha256>`), as a call's `account` names it. */
export const ACCOUNT_HEADER = 'x-picreation-account'

/** A price of a GPU hour; the currency is an ISO 4217 code, which budgets compare by. */
export const rateSchema = z.strictObject({ amount: z.number().positive().finite(), currency: z.string().regex(/^[A-Z]{3}$/) })

const accountSchema = z.strictObject({ id: z.string().min(1).max(100), name: z.string().min(1).max(200) })

/** A project kernel's reference, not an id on a page or a credential. A worker also checks client and account. */
const downloadRef = z.strictObject({ key: z.uuid(), agent: z.uuid() })
export type DownloadRef = z.infer<typeof downloadRef>
export interface DownloadTask {
  state: DownloadStage | 'waiting' | 'declined' | 'shared'
  bytes?: number
}

/**
 * A file of the worker's store, `store:<sha256>`, with the extension of the file the client sent when it had one: how
 * a job names its inputs. The extension is what the worker names its copy for the backend by, as a backend may tell a
 * file's format by it; letters and digits only, so it cannot make the name a path.
 */
export const STORED = /^store:([0-9a-f]{64})(\.[a-z0-9]{1,10})?$/
const stored = z.string().regex(STORED, 'an input is a file of the store, store:<sha256>[.<extension>]')
const json = z.json()

/** The files a request reads, as `GenerateRequest` names them. */
type Inputs = Pick<GenerateRequest, 'media' | 'init' | 'mask' | 'references' | 'control' | 'firstFrame' | 'lastFrame'>

/** `request` with each file it reads replaced by `map` of it. */
export function mapInputs<R extends Inputs>(request: R, map: (path: string) => string): R {
  const { media, init, mask, references, control, firstFrame, lastFrame } = request
  return {
    ...request,
    ...(media ? { media: media.map(map) } : {}),
    ...(init ? { init: { ...init, path: map(init.path) } } : {}),
    ...(mask !== undefined ? { mask: map(mask) } : {}),
    ...(references ? { references: references.map(map) } : {}),
    ...(control ? { control: { ...control, path: map(control.path) } } : {}),
    ...(firstFrame !== undefined ? { firstFrame: map(firstFrame) } : {}),
    ...(lastFrame !== undefined ? { lastFrame: map(lastFrame) } : {}),
  }
}

/** The files `request` reads, in the order `mapInputs` meets them. */
export function inputsOf(request: Inputs): string[] {
  const found: string[] = []
  mapInputs(request, (path) => {
    found.push(path)
    return path
  })
  return found
}

/** A `GenerateRequest` without its `dir` and `preview`, which the worker chooses, with its inputs as `input` takes them. */
const requestSchema = (input: z.ZodString) =>
  z.strictObject({
    kind: z.enum(mediaKinds),
    task: z.string().optional(),
    media: z.array(input).optional(),
    params: z.record(z.string(), json).optional(),
    plugins: z
      .record(z.string(), z.record(z.string(), json))
      .refine((values) => withoutLegacyDesign(values) === values, '创作参数需要更新客户端后再提交')
      .optional(),
    creation: creativeInputSchema.omit({ studio: true }).optional(),
    prompt: z.string(),
    negative: z.string(),
    model: z.string().min(1),
    tier: z.string(),
    vae: z.string(),
    loras: z.array(z.strictObject({ id: z.string(), strength: z.number() })),
    sampler: z.string(),
    scheduler: z.string(),
    steps: z.number(),
    cfg: z.number(),
    shift: z.number(),
    seed: z.int().nullable(),
    width: z.int().positive(),
    height: z.int().positive(),
    duration: z.number().positive().optional(),
    fps: z.number().positive().optional(),
    init: z.strictObject({ path: input, strength: z.number() }).optional(),
    mask: input.optional(),
    references: z.array(input).optional(),
    control: z
      .strictObject({ adapter: z.string(), kind: z.string(), path: input, strength: z.number(), start: z.number(), end: z.number() })
      .optional(),
    firstFrame: input.optional(),
    lastFrame: input.optional(),
  })

/** A job's request: its inputs are files of the store, which the client sent before. */
const jobRequestSchema = requestSchema(stored) satisfies z.ZodType<Omit<GenerateRequest, 'dir' | 'preview'>>
export type JobRequest = z.infer<typeof jobRequestSchema>

/**
 * A request a backend is asked about without running it (`backendCheck`, `backendDescribe`): its inputs are only file
 * names, as nothing reads them, and the worker puts them in a folder of its own.
 */
const askedRequestSchema = requestSchema(z.string().min(1)).extend({
  planning: z.literal(true).optional(),
  inputPictures: z.int().nonnegative().optional(),
})
export type AskedRequest = z.infer<typeof askedRequestSchema>

/** A worker's job, `j-` and 16 hex digits. */
const JOB_ID = /^j-[0-9a-f]{16}$/
const jobId = z.string().regex(JOB_ID, 'not a job of a worker')

/** One file a job made, fetched as `GET /jobs/<job>/<index>`: the store is reached through a job only. */
export interface JobFile {
  index: number
  sha256: string
  size: number
}

type WithoutFiles<O> = O extends Output ? Omit<O, 'file' | 'poster'> : never
/** One output of a job: an `Output` with its file, and a video's poster, as files of the job. */
export type JobOutput = WithoutFiles<Output> & JobFile & { poster?: JobFile }

/** Where a job is: waiting its turn, running, or ended one of four ways. */
export type JobStatus = 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'

/**
 * What a job's journal holds, line by line, and `GET /jobs/<job>/events?from=<seq>` sends: numbered from 0 in the order
 * they happened, so a client that missed some asks again from the first it missed.
 */
export type JobEvent = { seq: number; at: number } &
  /** `key` is the client's for the submit that made it (`jobsSubmit`); a journal of an older worker's has none. */
  /** `client` submitted it for `account`; a journal of a protocol-2 worker has no account, its jobs being the owner's. */
  (
    | { type: 'queued'; n: number; client: string; account?: Account; backend: string; request: JobRequest; key?: string }
    | { type: 'running' }
    | ({ type: 'progress' } & Omit<Progress, 'preview'>)
    /** A newer preview is at `GET /jobs/<job>/preview` while the job runs. */
    | { type: 'preview' }
    /** `gpuSeconds` is how long the job held the GPU, not how long it waited for it. */
    | { type: 'done'; outputs: JobOutput[]; seed?: number; cost?: Cost; note?: string; gpuSeconds: number }
    | { type: 'failed'; reason: string; code?: RunFailureCode; detail?: string; gpuSeconds: number }
    | { type: 'cancelled'; gpuSeconds: number }
    /** It was running when the worker stopped. */
    | { type: 'interrupted'; reason: string }
    /** Its client has what it made; it is kept a day longer. */
    | { type: 'acked' }
  )

/** A job its client has not acknowledged, as `jobsList` lists it. */
export interface JobSummary {
  job: string
  backend: string
  status: JobStatus
  /** Its last event's; replaying from the one after shows what happens next. */
  seq: number
  /** When it was submitted. */
  at: number
  /** The client's key it was submitted under, as its journal has it. */
  key?: string
}

/** A job queued or running, as the admin sees every account's: whose and what, never its request or results. */
export interface QueuedJob {
  id: string
  account: Account
  kind: JobRequest['kind']
  model: string
  state: 'queued' | 'running'
  /** While queued: its place among the jobs that wait for the GPU, or for the processor, as they would start now, from 1. */
  position?: number
  /** While running: cancelled, and its engine has not stopped (`jobsRestartEngine`). */
  unanswered?: true
}

/** What `jobsList` answers: the caller's own jobs, and for the admin every account's queue too and whether it is paused. */
export interface JobList {
  jobs: JobSummary[]
  queue?: QueuedJob[]
  paused?: boolean
}

/** One account's time on the GPU, as `usage` sums it. */
export interface UsageTotal {
  account: string
  gpuSeconds: number
  jobs: number
}

/** A download a kernel client asked for, waiting for the admin to start it (`downloadsApprove`) or drop it. */
export interface RequestedDownload {
  id: string
  account: Account
  name: string
  /** Its file in the worker's models folder; none for an item of an engine's library, which its plugin names. */
  file?: string
  size?: number
  sha256?: string
  /**
   * Where the worker would fetch it from, with its own network: each of its addresses with no login, query or fragment,
   * so the admin sees a private or cloud metadata address before approving it. None for an item of an engine's library.
   */
  sources: string[]
  /** The site the client says it found it on. */
  site?: string
  /**
   * For an item of an engine's library (`libraryRequest`), the engine's name: the item is one of the list its plugin
   * offers, which the plugin downloads from where it knows once the admin approves.
   */
  engine?: string
  /**
   * What it is a request of, by which its person's page tells the row it asked from: an item of an engine's library
   * (`itemOffered`), or a site's file, by its place in the models folder (`fileOffered`, `SiteFileOffer.request`).
   */
  offered?: string
  /** When it was asked for. */
  at: number
  /**
   * Its file is in a format Python unpickles to load (`PICKLE_FORMATS`), which may run any code on the worker's machine:
   * the admin approves it only by saying so, and letting anyone download does not start it.
   */
  pickle: boolean
  /** When the admin declined it; the person who asked sees it so in the server's view for a week (`DECLINED_MS`). */
  declinedAt?: number
  /**
   * It is no download but a model the person brought in a file, such as a dropped workflow, which runs once the admin
   * approves it (`importerRead`); `engine` is the engine it runs on.
   */
  workflow?: true
}

/** A download asked for as its person's page shows it (`ServerView.requests`). */
export type ServerRequest = Pick<
  RequestedDownload,
  'id' | 'account' | 'name' | 'size' | 'offered' | 'at' | 'pickle' | 'declinedAt' | 'workflow'
>

/** The file extensions of the model formats that load by unpickling, which can run code: every other is SafeTensors or GGUF. */
const PICKLE_FORMATS: ReadonlySet<string> = new Set(['.ckpt', '.pt', '.pth', '.bin', '.pkl'])

/** The format `file` is in when it loads by unpickling, going by its extension, as people name it (`CKPT`); undefined for any other. */
export function pickleFormat(file: string): string | undefined {
  const extension = /\.[^./\\]+$/.exec(file)?.[0].toLowerCase()
  return extension !== undefined && PICKLE_FORMATS.has(extension) ? extension.slice(1).toUpperCase() : undefined
}

/**
 * What a request of item `item` of the worker's backend `backend` carries as `offered`: an item's id is its plugin's,
 * so two engines may offer one id, and a request of one is not one of the other.
 */
export const itemOffered = (backend: string, item: string): string => JSON.stringify(['item', backend, item])

/** How long a declined download stays in its person's list before the worker drops it. */
export const DECLINED_MS = 7 * 24 * 60 * 60 * 1000

/**
 * Each call's scope is what a client's token must hold: a kernel client holds `view` and `run`, the admin every scope,
 * so a call needing `admin` is the admin's alone. The client is the token's, never what a call says.
 */
export const workerCalls = {
  workerHello: call('view').returns<WorkerHello>({ plumbing: 'The version the owner’s page compares' }),
  workerState: call('admin').returns<WorkerState>({ plumbing: 'What a kernel follows the worker by' }),
  /** What a kernel client starts from, and what the people using the worker may see of it, their accounts' places in line among it. */
  serverState: call('view').returns<ServerState>({ plumbing: 'What a kernel follows the worker by' }),
  /**
   * The plugins a kernel on the worker's server runs itself: those turned on whose backends all run at a cloud provider,
   * and those with no backends that declare nothing of the machine's (runtimes, Python environments, starter plans,
   * mirrors, tool folders). Local engines run only on the worker.
   */
  personPlugins: call('view').returns<PersonPlugin[]>({ plumbing: 'What a kernel loads for a person' }),
  /**
   * The worker's FFmpeg, downloaded first when it has none, which a kernel on its server works its project's film with
   * itself: both run on one machine, where the clips are. Null while it still downloads after a minute, as a request
   * waits no longer than its client does: it is asked for again. With false nothing is downloaded, and null is that it has
   * none. The path is the kernel's alone, and no page's.
   */
  filmTools: call('run', z.boolean().optional()).returns<FilmTools | null>({ plumbing: 'A kernel fetches FFmpeg by it', of: 'exportFilm' }),
  /** Those of the SHA-256s given that the worker's file store holds, so the client sends only the others. */
  storeHas: call('run', z.array(z.string()).max(10_000)).returns<string[]>({ plumbing: 'A kernel sends a job’s files by it', of: 'run' }),
  /**
   * Queues `request` on backend `backend` for `account` under `key`, which the client makes once per job: the same key
   * again, as when the answer to the first submit was lost, answers the job the first made. Refused when an input is not
   * in the store, when the client may not name `account` (a kernel client must name one; the admin's are the owner's),
   * when the account has as many jobs queued as one may, while the worker's disk is below its floor (`--disk-floor`),
   * while the queue is closing (`queueClose`), or for a kernel client on a model people brought that the admin has not
   * approved (`importerRead`).
   */
  jobsSubmit: call('run', z.string().min(1), jobRequestSchema, z.string().min(1).max(100), accountSchema.optional()).returns<{
    job: string
  }>({ plumbing: 'A kernel hands a job over by it', of: 'run' }),
  /** Removes a queued job, stops a running one, and leaves one that ended. Another client's job is no job (`not-found`), but to the admin. */
  jobsCancel: call('run', jobId).returns({
    title: '取消任务',
    at: 'members',
    risks: ['interrupt'],
    undo: 'none',
    note: '取消的是服务器上某个人的任务',
  }),
  /** The client has what an ended job made: it is kept 24 hours more, then removed with its files. */
  jobsAck: call('run', jobId).returns({ plumbing: 'A kernel says it has a job’s results' }),
  /**
   * The caller's jobs it has not acknowledged, in the order they were submitted; for the admin also every account's
   * jobs queued or running, as a client that replaces the worker needs to know that none runs or waits.
   */
  jobsList: call('run').returns<JobList>({ title: '服务器队列', at: 'members', risks: [], undo: 'look' }),
  /**
   * Restarts the engines that did not answer that a job of theirs was cancelled (`ServerView.unanswered`), which ends
   * whatever else runs on them, everyone's.
   */
  jobsRestartEngine: call('admin').returns({
    title: '重新启动引擎',
    at: 'members',
    risks: ['interrupt'],
    undo: 'none',
    note: '引擎中的其他任务也会中断',
  }),
  /** Starts no new job until `queueResume`; those running go on. */
  queuePause: call('admin').returns({
    title: '暂停队列',
    at: 'members',
    risks: ['interrupt'],
    undo: { by: 'queueResume' },
    note: '运行中的任务继续，新任务不再开始',
  }),
  /**
   * Starts no new job and refuses new ones until `queueResume`, as before the machine shuts down at its owner's cost
   * cap; those running go on, and those waiting keep the machine on no longer.
   */
  queueClose: call('admin').returns({ plumbing: 'A machine refuses jobs before it shuts down', of: 'machineShutdown' }),
  queueResume: call('admin').returns({
    title: '继续队列',
    at: 'members',
    risks: ['interrupt'],
    undo: { by: 'queuePause' },
    note: '可能是所有者有意暂停的',
  }),
  /**
   * Cancels every queued and running job of `account` and drops its requested downloads, as for a person disabled while
   * their kernel is not running.
   */
  cancelAccount: call('admin', z.string().min(1).max(100)).returns({ plumbing: 'Part of disabling a member', of: 'members.disable' }),
  /**
   * Makes a client of the worker, as `worker-client add` does at its machine, for a server's gateway, which runs the
   * worker and makes one per project kernel; answers its id and token, which is not kept and not shown again.
   */
  clientAdd: call('admin', z.enum(['admin', 'kernel']), z.string().min(1).max(200)).returns<{ id: string; token: string }>({
    plumbing: 'The gateway makes one for each project kernel',
  }),
  /** Revokes client `id`: its token works no more. */
  clientRevoke: call('admin', z.string().min(1)).returns({ plumbing: 'The gateway takes a project kernel’s away' }),
  /**
   * Sets the accounts kernel client `id` may name, and which of them is the server's owner's, if one is, whose bringing a
   * model approves it as the admin's does (`importerRead`).
   */
  clientAccounts: call(
    'admin',
    z.string().min(1),
    z.array(z.string().min(1).max(100)).max(10_000),
    z.string().min(1).max(100).optional(),
  ).returns({ plumbing: 'The gateway says whom a kernel may name' }),
  /** Each account's GPU time and jobs since `since` (ms since the epoch): the caller's accounts', or for the admin every one's. */
  usage: call('view', z.strictObject({ since: z.number().optional() })).returns<UsageTotal[]>({
    title: '显卡时长',
    at: 'members',
    risks: [],
    undo: 'look',
  }),
  /**
   * Sets what the owner charges the people using the worker for an hour of its GPU, which their kernels weigh each
   * run on it by and charge it at; null makes it free. Kept on the worker's disk; its kernel clients hear of it.
   */
  setGpuRate: call('admin', rateSchema.nullable()).returns({
    title: '更改显卡费率',
    at: 'members',
    risks: ['rights'],
    undo: 'again',
    note: '按这个价计入成员的预算',
  }),
  /** About how many GPU seconds a job of `model` takes here: the median of its last 20 jobs that made something, else 30. */
  estimateGpuSeconds: call('view', z.string().min(1)).returns<number>({ plumbing: 'A price a kernel shows before a run', of: 'run' }),
  /**
   * Whether backend `backend` would run `request`, as its `check` says; for a kernel client, not on a model people
   * brought that the admin has not approved.
   */
  /** `starting`: the backend may run it in a moment, as `reason` says. */
  backendCheck: call('run', z.string().min(1), askedRequestSchema).returns<CheckResult & { starting?: true }>({
    plumbing: 'A kernel’s check before a run',
    of: 'run',
  }),
  /**
   * Backend `backend`'s own form of `request`; null when it has none. A kernel client's on a model people brought that
   * the admin has not approved is refused, as it would show the graph of the file they brought.
   */
  backendDescribe: call('run', z.string().min(1), askedRequestSchema).returns<RequestDescription | null>({
    plumbing: 'What 提交内容 shows of a job on the worker',
    of: 'pipeline',
  }),
  /**
   * Reads the store's file `source` with importer `importer` of plugin `plugin`, one of `ServerState.importers` that
   * takes `mime`, from a copy named `name`, for `account` as `jobsSubmit` names it. The model its answer names, when a
   * backend of that plugin lists it only since it read the file, is recorded as brought by the account
   * (`workerCarried.ts`): a kernel client's waits for the admin to approve it (`downloadsApprove`) unless the admin lets
   * anyone's run (`carriedAnyone`), and is listed only to the clients that may name one of those who brought it.
   * With `again`, the file is read for a project that carries model `again.model`, which the admin removed when it
   * answers nothing; read so, a model the admin declined stays declined. Refused while the worker's disk is below its
   * floor. Nothing is installed or downloaded for it.
   */
  importerRead: call(
    'run',
    z.string().min(1),
    z.string().min(1),
    stored,
    z.string().regex(/^[a-z]+\/[a-z0-9.+-]+$/),
    z.string().min(1).max(500),
    accountSchema.optional(),
    z.strictObject({ model: z.string().min(1) }).optional(),
  ).returns<ImporterRead>({ plumbing: 'A kernel has the worker read a dropped file', of: 'page.importRecipes' }),
  /**
   * Queues a download into the worker's own model library, a `DownloadRequest` its client made from a model of its
   * library (checked by the worker as a plugin's is, `into` the models only), for `account` as `jobsSubmit` names it;
   * answers the download's id, or null when the library has the file's bytes already. Through the worker's queue, so
   * its own mirror rules and network apply. A kernel client's only asks for it (`downloadsRequested`) unless the admin
   * lets anyone download (`downloadsAnyone`), and is refused while the worker's disk is below its floor.
   */
  downloadsStart: call('run', json, accountSchema.optional(), downloadRef.optional()).returns<string | null>({
    plumbing: 'A kernel asks the worker for a model',
    of: 'machineDownload',
  }),
  /**
   * Downloads item `item` of backend `backend`'s library, a model file it offers, for `account` as `downloadsStart`
   * names it, and as that call does, only asks for it unless the admin lets anyone download: answers the request's id,
   * or null once the backend's plugin was told to download it. A kernel client's may not name an engine build or a node
   * pack, which are code the admin installs, and is refused while the worker's disk is below its floor.
   */
  libraryRequest: call('run', z.string().min(1), z.string().min(1), accountSchema.optional(), downloadRef.optional()).returns<
    string | null
  >({
    plumbing: 'A kernel asks the worker for a model',
    of: 'libraryCall',
  }),
  downloadsResume: call('admin', z.string(), downloadRef).returns({
    plumbing: 'A kernel follows the files it resumes on a remote machine',
    of: 'resumeDownload',
  }),
  downloadTask: call('run', z.uuid(), z.boolean().optional()).returns<DownloadTask>({
    plumbing: 'A kernel follows or stops an agent download on the worker',
    of: 'machineDownload',
  }),
  /** The downloads asked for and waiting for the admin: the caller's accounts', or for the admin every one's. */
  downloadsRequested: call('view').returns<RequestedDownload[]>({ title: '等待批准的请求', at: 'members', risks: [], undo: 'look' }),
  /**
   * Starts a requested download, under the id it was asked for with; one of a `pickle` file only when `pickle` says the
   * admin knows it is one. A request of a model someone brought (`workflow`) lets that model run for everyone it is
   * listed to.
   */
  downloadsApprove: call('admin', z.string().min(1), z.strictObject({ pickle: z.literal(true) }).optional()).returns({
    title: '批准',
    at: 'members',
    risks: ['code', 'rights'],
    undo: 'none',
    note: '开始下载，或让成员拖入的工作流能运行；有的模型格式可能含可执行代码',
  }),
  /**
   * Declines a requested download, which its person then sees as declined; a model someone brought (`workflow`) then
   * runs for no kernel client.
   */
  downloadsDecline: call('admin', z.string().min(1)).returns({ title: '拒绝', at: 'members', risks: ['rights'], undo: 'none' }),
  /**
   * Whether a kernel client's download starts at once rather than waiting for the admin, set first when given; kept on
   * the worker's disk.
   */
  downloadsAnyone: call(
    'admin',
    z
      .boolean()
      .meta(risksBy({ true: ['rights'], false: [] }))
      .optional(),
  ).returns<boolean>({ title: '免批准下载', at: 'members', risks: 'fields', undo: 'again' }),
  /**
   * Whether a model a kernel client brings (`importerRead`) runs at once rather than waiting for the admin, set first
   * when given; kept on the worker's disk.
   */
  carriedAnyone: call(
    'admin',
    z
      .boolean()
      .meta(risksBy({ true: ['rights'], false: [] }))
      .optional(),
  ).returns<boolean>({ title: '免批准工作流', at: 'members', risks: 'fields', undo: 'again' }),
  /**
   * Lists the store's file `sha256`, which the client sent as a model of its library that has no source to download
   * from, in the worker's library as `file` of its models folder, with what the client's library says of it.
   */
  libraryFromStore: call('admin', z.string().regex(/^[0-9a-f]{64}$/), z.string().min(1).max(500), json).returns({
    plumbing: 'Part of sending a model to a machine',
    of: 'machineUpload',
  }),
  /**
   * Turns shutting the machine down when idle on or off, and after how many minutes; kept on the worker's disk. Turning
   * it on is refused by a worker started with `--no-halt`.
   */
  idleSettings: call(
    'admin',
    z.strictObject({
      shutdown: z.boolean(),
      minutes: z
        .int()
        .min(1)
        .max(24 * 60),
    }),
  ).returns({ plumbing: 'A kernel sets what 计费与关机 says', of: 'machineSettings' }),
  /** Keeps the machine on `minutes` longer than idle shutdown would. */
  idleKeep: call(
    'admin',
    z
      .int()
      .min(1)
      .max(24 * 60),
  ).returns({ plumbing: 'A kernel keeps the machine on by it', of: 'machineKeep' }),
  /**
   * Shuts the machine down as soon as no job runs or waits, as when it reached its cost cap or the person quit the app
   * asking for it, whether or not idle shutdown is on; turning idle shutdown off calls it off. Refused with `--no-halt`.
   */
  idleShutdown: call('admin').returns({ plumbing: 'A kernel shuts the machine down by it', of: 'machineShutdown' }),
} satisfies CallTable
