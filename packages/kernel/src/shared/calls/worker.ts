/** Calls only a worker (`picreation-kernel --worker`) answers, for the kernel that runs pictures on it, its client. */
import type { Cost, GenerateRequest, GpuDevice, Output, Progress } from '@picreation/plugin-api'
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
}

/**
 * What a client starts from, as a page starts from `session`, which a worker has none of: its backends, library,
 * downloads, runtimes and GPU. The events of the same names keep it current.
 */
export type WorkerState = Pick<Session, 'backend' | 'models' | 'downloads' | 'components' | 'envs' | 'gpu'>

/** A file of the worker's store, `store:<sha256>`: how a job names its inputs, which the client sent before. */
export const STORED = /^store:([0-9a-f]{64})$/
const stored = z.string().regex(STORED, 'an input is a file of the store, store:<sha256>')
const json = z.json()

/** A `GenerateRequest` with its inputs in the store; the worker chooses its `dir` and `preview`. */
const jobRequestSchema = z.strictObject({
  kind: z.enum(mediaKinds),
  task: z.string().optional(),
  media: z.array(stored).optional(),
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
  init: z.strictObject({ path: stored, strength: z.number() }).optional(),
  mask: stored.optional(),
  references: z.array(stored).optional(),
  control: z
    .strictObject({ adapter: z.string(), kind: z.string(), path: stored, strength: z.number(), start: z.number(), end: z.number() })
    .optional(),
  firstFrame: stored.optional(),
  lastFrame: stored.optional(),
}) satisfies z.ZodType<Omit<GenerateRequest, 'dir' | 'preview'>>
export type JobRequest = z.infer<typeof jobRequestSchema>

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
export type JobEvent = { seq: number; at: number } & (
  | { type: 'queued'; n: number; client: string; backend: string; request: JobRequest }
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
}

export const workerCalls = {
  workerHello: call('manage').returns<WorkerHello>(),
  workerState: call('manage').returns<WorkerState>(),
  /** Those of the SHA-256s given that the worker's file store holds, so the client sends only the others. */
  storeHas: call('manage', z.array(z.string()).max(10_000)).returns<string[]>(),
  /** Queues `request` on backend `backend` for client `client`; refused when an input is not in the store. */
  jobsSubmit: call('manage', z.string().min(1), jobRequestSchema, z.string().min(1)).returns<{ job: string }>(),
  /** Removes a queued job, stops a running one, and leaves one that ended. */
  jobsCancel: call('manage', jobId).returns(),
  /** The client has what an ended job made: it is kept 24 hours more, then removed with its files. */
  jobsAck: call('manage', jobId).returns(),
  /** The jobs of client `client` it has not acknowledged, in the order they were submitted. */
  jobsList: call('manage', z.string().min(1)).returns<JobSummary[]>(),
} satisfies CallTable
