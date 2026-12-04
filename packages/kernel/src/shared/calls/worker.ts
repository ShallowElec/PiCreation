/** Calls only a worker (`picreation-kernel --worker`) answers, for the kernel that runs pictures on it, its client. */
import type { CheckResult, Cost, GenerateRequest, GpuDevice, Output, Progress, RequestDescription } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Session } from '../api'
import { mediaKinds } from '../image'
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
}

/** Whether a client is the one a worker works for at present (`workerClaim`), or which other one is. */
export type WorkerClaim = { ok: true } | { ok: false; by: string }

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
const askedRequestSchema = requestSchema(z.string().min(1))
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
  (
    | { type: 'queued'; n: number; client: string; backend: string; request: JobRequest; key?: string }
    | { type: 'running' }
    | ({ type: 'progress' } & Omit<Progress, 'preview'>)
    /** A newer preview is at `GET /jobs/<job>/preview` while the job runs. */
    | { type: 'preview' }
    /** `gpuSeconds` is how long the job held the GPU, not how long it waited for it. */
    | { type: 'done'; outputs: JobOutput[]; seed?: number; cost?: Cost; gpuSeconds: number }
    | { type: 'failed'; reason: string; gpuSeconds: number }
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

export const workerCalls = {
  workerHello: call('manage').returns<WorkerHello>(),
  /**
   * Client `client`, named `name` for others to read, asks to be the one the worker works for. Refused, naming the other,
   * while another is, unless `takeOver`; the other's jobs it has not acknowledged stay listed for it.
   */
  workerClaim: call('manage', z.string().min(1), z.string().min(1).max(200), z.boolean()).returns<WorkerClaim>(),
  workerState: call('manage').returns<WorkerState>(),
  /** Those of the SHA-256s given that the worker's file store holds, so the client sends only the others. */
  storeHas: call('manage', z.array(z.string()).max(10_000)).returns<string[]>(),
  /**
   * Queues `request` on backend `backend` for client `client` under `key`, which the client makes once per job: the same
   * key again, as when the answer to the first submit was lost, answers the job the first made. Refused when an input
   * is not in the store.
   */
  jobsSubmit: call('manage', z.string().min(1), jobRequestSchema, z.string().min(1), z.string().min(1).max(100)).returns<{
    job: string
  }>(),
  /** Removes a queued job, stops a running one, and leaves one that ended. */
  jobsCancel: call('manage', jobId).returns(),
  /** The client has what an ended job made: it is kept 24 hours more, then removed with its files. */
  jobsAck: call('manage', jobId).returns(),
  /**
   * The jobs of client `client` it has not acknowledged, in the order they were submitted; without `client`, every
   * client's, as a client that replaces the worker needs to know that none runs or waits.
   */
  jobsList: call('manage', z.string().min(1).optional()).returns<JobSummary[]>(),
  /** Whether backend `backend` would run `request`, as its `check` says. */
  backendCheck: call('manage', z.string().min(1), askedRequestSchema).returns<CheckResult>(),
  /** Backend `backend`'s own form of `request`; null when it has none. */
  backendDescribe: call('manage', z.string().min(1), askedRequestSchema).returns<RequestDescription | null>(),
  /**
   * Queues a download into the worker's own model library, a `DownloadRequest` its client made from a model of its
   * library (checked by the worker as a plugin's is, `into` the models only); answers the download's id, or null when
   * the library has the file's bytes already. Through the worker's queue, so its own mirror rules and network apply.
   */
  downloadsStart: call('manage', json).returns<string | null>(),
  /**
   * Lists the store's file `sha256`, which the client sent as a model of its library that has no source to download
   * from, in the worker's library as `file` of its models folder, with what the client's library says of it.
   */
  libraryFromStore: call('manage', z.string().regex(/^[0-9a-f]{64}$/), z.string().min(1).max(500), json).returns(),
  /** Turns shutting the machine down when idle on or off, and after how many minutes; kept on the worker's disk. */
  idleSettings: call(
    'manage',
    z.strictObject({
      shutdown: z.boolean(),
      minutes: z
        .int()
        .min(1)
        .max(24 * 60),
    }),
  ).returns(),
  /** Keeps the machine on `minutes` longer than idle shutdown would. */
  idleKeep: call(
    'manage',
    z
      .int()
      .min(1)
      .max(24 * 60),
  ).returns(),
  /**
   * Shuts the machine down as soon as no job runs or waits, as when it reached its cost cap or the person quit the app
   * asking for it, whether or not idle shutdown is on; turning idle shutdown off calls it off.
   */
  idleShutdown: call('manage').returns(),
} satisfies CallTable
