/**
 * Worker mode, `picreation-kernel --worker`: the kernel on a GPU machine that another kernel, its client, runs pictures
 * on through an SSH tunnel. It keeps that machine's backends, model library, downloads, runtimes and plugins, and has
 * no projects, pages or agent: those stay with the client. It listens on 127.0.0.1 only and tells its client where and
 * with which token in `<data>/worker.json`, which only its user can read.
 */
import { randomUUID } from 'node:crypto'
import { link, mkdir, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import type { Choice, GenerateRequest, ModelEntry } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Backends } from './backend'
import type { FileStore } from './fileStore'
import type { Gpu } from './gpu/probe'
import { writeAtomic } from './project'
import type { BackendInfo } from './shared/api'
import { backendsCalls } from './shared/calls/backends'
import { componentsCalls } from './shared/calls/components'
import { downloadsCalls } from './shared/calls/downloads'
import { modelsCalls } from './shared/calls/models'
import { runtimesCalls } from './shared/calls/runtimes'
import { mapInputs, workerCalls, type AskedRequest, type WorkerState } from './shared/calls/worker'
import { entryOf } from './shared/models'
import { KernelError, type CallContext, type Handlers } from './shared/rpc'
import type { WorkerJobs } from './workerJobs'

/** The worker's calls and files as a client sees them; a client and a worker that differ in it do not talk. */
export const WORKER_PROTOCOL = 1

/** Where a worker tells its client its port and token. */
const WORKER_FILE = 'worker.json'
/** Holds the pid of the worker running on a data folder, so a second one is refused. */
const LOCK_FILE = 'worker.pid'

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
  // Of the plugins' calls, those that only read.
  'pluginCatalog',
  'credentialHint',
])

type Dispatch = (name: string, args: unknown, ctx: CallContext) => Promise<unknown>

/** A worker's dispatch: its own calls (`workerCalls`) by `own`, the kernel's it serves by `kernel`, and no others. */
export function workerDispatch(own: Dispatch, kernel: Dispatch): Dispatch {
  return async (name, args, ctx) => {
    if (Object.hasOwn(workerCalls, name)) return own(name, args, ctx)
    if (SERVED.has(name)) return kernel(name, args, ctx)
    throw new KernelError('not-found', `a worker has no call ${name}`)
  }
}

/**
 * `info` as a worker lists it to its client: each choice of a file carries the SHA-256 its model library worked out,
 * which the client knows the model by wherever its copies are; one whose file the library has not hashed, or does not
 * hold, is left out until it has, as a path of the worker's would otherwise name the model in the client's recipes.
 */
export function listedByWorker(info: BackendInfo, models: ModelEntry[]): BackendInfo {
  const listed = <C extends Choice>(choices: C[]): C[] =>
    choices.flatMap((c) => {
      if (c.file === undefined && c.fileName === undefined) return [c]
      const sha256 = entryOf(c, models)?.sha256
      return sha256 === undefined ? [] : [{ ...c, sha256 }]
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

export function workerRoutes({
  version,
  dataDir,
  gpu,
  files,
  jobs,
  backends,
  checks,
  state,
}: {
  version: string
  dataDir: string
  gpu: Pick<Gpu, 'devices'>
  files: Pick<FileStore, 'has'>
  jobs: Pick<WorkerJobs, 'claim' | 'submit' | 'cancel' | 'ack' | 'list'>
  backends: Pick<Backends, 'checkOn' | 'describeOn'>
  /** A folder no request is made in, which a request only asked about names as its own. */
  checks: string
  state: () => WorkerState
}): Handlers<typeof workerCalls> {
  // Nothing reads the inputs of a request only asked about, so they are named in a folder of the worker's own.
  const asked = (request: AskedRequest): GenerateRequest => ({
    ...mapInputs(request, (name) => join(checks, basename(name))),
    dir: checks,
  })
  return {
    async workerHello() {
      const { bavail, bsize } = await statfs(dataDir)
      return { protocol: WORKER_PROTOCOL, version, gpus: await gpu.devices(), free: bavail * bsize }
    },
    workerClaim: (client, name, takeOver) => jobs.claim(client, name, takeOver),
    workerState: state,
    storeHas: (sha256s) => files.has(sha256s),
    jobsSubmit: async (backend, request, client) => ({ job: await jobs.submit(backend, request, client) }),
    jobsCancel: (job) => jobs.cancel(job),
    jobsAck: (job) => jobs.ack(job),
    jobsList: (client) => jobs.list(client),
    backendCheck: (backend, request) => backends.checkOn(backend, asked(request)),
    backendDescribe: (backend, request) => backends.describeOn(backend, asked(request)),
  }
}

/** Why the command line's options cannot start a worker; null when they can. */
export function workerRefusal(options: { host: string; projects?: string; web?: string; 'sample-board'?: string }): string | null {
  const given = (['projects', 'web', 'sample-board'] as const).filter((name) => options[name] !== undefined)
  if (given.length) return `--worker takes no ${given.map((name) => `--${name}`).join(', ')}: a worker has no projects and serves no page`
  // Its client reaches it through a tunnel; any other address would put the machine's GPU on a network.
  if (options.host !== '127.0.0.1') return `--worker listens on 127.0.0.1 only, not --host ${options.host}`
  return null
}

/** Whether process `pid` runs; one of another user's is still running. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/**
 * Makes this process the worker of `dataDir`, until the function returned is called. Rejects, naming its pid, while
 * another worker runs there; a lock left by one that died is taken over. The pid is written before the lock file
 * appears, by linking a finished file to its name, so a worker never reads a lock without its pid.
 */
export async function lockWorker(dataDir: string): Promise<() => Promise<void>> {
  await mkdir(dataDir, { recursive: true })
  const lock = join(dataDir, LOCK_FILE)
  const mine = `${lock}.${randomUUID()}`
  await writeFile(mine, String(process.pid), { mode: 0o600 })
  try {
    await hold(lock, mine, dataDir)
  } finally {
    await rm(mine, { force: true })
  }
  return () => release(lock)
}

/**
 * Links `mine` to the name `lock`. A lock whose holder died is removed only under a second lock named after that pid,
 * and only while it still holds that pid: of several workers taking it over at once, one removes it and links its own,
 * and the others find that one's pid. The second lock is taken over the same way if its holder died meanwhile.
 */
async function hold(lock: string, mine: string, dataDir: string): Promise<void> {
  for (;;) {
    try {
      await link(mine, lock)
      return
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
    }
    const pid = await holder(lock)
    if (pid === null) continue
    if (alive(pid)) throw new Error(`another worker (pid ${pid}) is running on ${dataDir}`)
    const takeover = `${lock}.takeover-${pid}`
    await hold(takeover, mine, dataDir)
    try {
      if ((await holder(lock)) === pid) await rm(lock, { force: true })
    } finally {
      await release(takeover)
    }
  }
}

/** The pid in lock file `lock`; null when there is none. */
async function holder(lock: string): Promise<number | null> {
  const held = await readFile(lock, 'utf8').catch((error: unknown) => {
    // Its worker stopped meanwhile.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  })
  return held === null ? null : Number(held)
}

/**
 * Removes the second locks (see `hold`) left in `dataDir` by workers that died while taking over a dead one's lock. Run
 * by the worker holding the lock, which every other is refused at, so none is taking over meanwhile.
 */
export async function sweepTakeovers(dataDir: string): Promise<void> {
  for (const name of await readdir(dataDir)) {
    if (!name.startsWith(`${LOCK_FILE}.takeover-`)) continue
    const takeover = join(dataDir, name)
    const pid = await holder(takeover)
    if (pid !== null && !alive(pid)) await rm(takeover, { force: true })
  }
}

/** Removes lock file `lock` if this process holds it, so a lock another worker took is left alone. */
async function release(lock: string): Promise<void> {
  if ((await holder(lock)) === process.pid) await rm(lock, { force: true })
}

/** Writes `<data>/worker.json` for the worker listening on `port`; the function returned removes it. */
export async function publishWorker(dataDir: string, port: number, token: string, version: string): Promise<() => Promise<void>> {
  const file = join(dataDir, WORKER_FILE)
  const published: WorkerFile = { port, token, protocol: WORKER_PROTOCOL, version, pid: process.pid }
  // Written whole under another name first, so a client never reads half of it; the token makes it the user's only.
  await writeAtomic(file, JSON.stringify(published), 0o600)
  return () => rm(file, { force: true })
}
