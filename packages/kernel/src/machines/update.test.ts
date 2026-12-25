// Updating a machine's worker to this app's version, or leaving it to the server's gateway that runs it, with real
// workers on localhost: the transport here swaps one worker kernel for another on the same data folder, as an SSH
// machine's does with the bundles (`sshTransport.ts`).
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { JobState, Made } from '@picreation/plugin-api'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { OWNER } from '../auth'
import { Backends } from '../backend'
import { serve, type Server } from '../http'
import { createKernel, type WorkerKernel } from '../kernel'
import { RequestFolders } from '../requestFolders'
import type { BackendInfo } from '../shared/api'
import type { TransportConfig } from '../shared/calls/machines'
import type { JobEvent, JobList, WorkerState } from '../shared/calls/worker'
import { KernelError } from '../shared/rpc'
import { defaultRecipe } from '../shared/image'
import { WORKER_PROTOCOL } from '../worker'
import { Machine } from './machine'
import type { Transport, WorkerUpdates } from './transport'

const TOKEN = 'client-token'
const MODEL = 'moss-image-sft'
const CONFIG: TransportConfig = { kind: 'direct', url: 'http://127.0.0.1:1', token: TOKEN }
const WAIT = { timeout: 8000, interval: 10 }

let dir: string
const closing: (() => Promise<void>)[] = []

beforeEach(async () => {
  // Steps of 20 ms: a run of 40 steps outlasts what a test does meanwhile.
  process.env['PICREATION_MOCK_STEP_MS'] = '20'
  dir = await mkdtemp(join(tmpdir(), 'picreation-update-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
})

afterEach(async () => {
  for (const close of closing.splice(0).reverse()) await close()
  await rm(dir, { recursive: true, force: true })
})

/** A worker kernel of version `version` on the machine's data folder, which can be told to speak an older protocol. */
interface Worker {
  kernel: WorkerKernel
  server: Server
  /** The jobs submitted to it, by the run's prompt. */
  submitted: string[]
  older: boolean
  /** Whether it lists every client's jobs when asked for no client's, as a worker built before that could not. */
  listsAll: boolean
}

async function startWorker(version: string): Promise<Worker> {
  const kernel = await createKernel({
    dataDir: join(dir, 'worker'),
    worker: true,
    version,
    token: TOKEN,
    pluginDirs: [join(dir, 'plugins')],
    fakeBackend: true,
  })
  const ready = new Promise<void>((resolve) => kernel.on('backend', (b) => b.backends.some((x) => x.ready) && resolve()))
  const server = await serve(kernel, { host: '127.0.0.1', port: 0 })
  await ready
  const worker: Worker = { kernel, server, submitted: [], older: false, listsAll: true }
  const dispatch = kernel.dispatch.bind(kernel)
  vi.spyOn(kernel, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name === 'jobsSubmit') worker.submitted.push((args as [string, { prompt: string }])[1].prompt)
    if (name === 'jobsList' && !worker.listsAll && (args as unknown[])[0] === undefined) {
      throw new KernelError('invalid', '✖ Invalid input: expected string, received undefined')
    }
    const answer = await dispatch(name, args, ctx)
    if (!worker.older) return answer
    if (name === 'workerHello') return { ...(answer as object), protocol: WORKER_PROTOCOL - 1 }
    // As a worker of protocol 2 lists every client's jobs: one array.
    return name === 'jobsList' ? (answer as JobList).jobs : answer
  })
  return worker
}

/** The way to a worker that runs bundle `running` while this app's is `app`; replacing it starts version 2.0.0. */
interface Swapping extends Transport {
  worker: Worker
  running: string
  app: string
}

async function swapping(): Promise<Swapping> {
  const first = await startWorker('1.0.0')
  const t: Swapping = {
    worker: first,
    running: 'old',
    app: 'old',
    connect: async () => ({ baseUrl: `http://127.0.0.1:${t.worker.server.port}`, token: TOKEN }),
    close: async () => undefined,
    onState: () => () => undefined,
    updates: {
      stale: async () => t.running !== t.app,
      upload: async () => undefined,
      async replace() {
        await t.worker.server.close()
        await t.worker.kernel.close()
        t.worker = await startWorker('2.0.0')
        t.running = t.app
        return CONFIG
      },
    } satisfies WorkerUpdates,
  }
  closing.push(async () => {
    await t.worker.server.close()
    await t.worker.kernel.close()
  })
  return t
}

/** This kernel's backends and the machine reached through `t`, once its worker's backend runs here. */
async function connected(t: Swapping): Promise<{ backends: Backends; machine: Machine }> {
  const requests = await RequestFolders.create(join(dir, 'requests'))
  const backends = new Backends(
    () => ({ fields: [], values: {} }),
    () => undefined,
    requests,
  )
  backends.remember({ get: () => ({}), save: async () => undefined })
  backends.attach([], {
    check: async () => ({ ok: true }),
    describe: async () => null,
    balance: async () => null,
    libraryCall: async () => undefined,
    generate: () => Promise.reject(new Error('not this one')),
  })
  const machine = new Machine(
    { id: 'm-aaaaaaaaaa', name: '机房', transport: CONFIG, billed: false },
    {
      backends,
      held: () => undefined,
      model: () => undefined,
      mirrors: () => 'auto',
      project: () => undefined,
      charge: async () => undefined,
      approve: async (spend) => void (await spend.spend()),
      budget: () => null,
      downloadsChanged: () => undefined,
      transport: () => t,
      changed: () => undefined,
      shown: () => undefined,
      log: () => undefined,
      retryMs: () => 20,
    },
  )
  closing.push(async () => {
    await machine.close()
    await requests.close()
  })
  machine.start()
  await vi.waitFor(() => expect(backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)?.ready).toBe(true), WAIT)
  return { backends, machine }
}

/** A picture of `steps` steps of the fake's model, prompted `prompt`, on `backends`. */
function generate(backends: Backends, prompt: string, steps: number) {
  const recipe = {
    ...defaultRecipe({ model: MODEL, tier: 'turbo', width: 64, height: 64, count: 1 }, {
      backends: [],
      models: [],
      runsOn: {},
    } as BackendInfo),
    model: MODEL,
    tier: 'turbo',
    steps,
    seed: 1,
    prompt,
  }
  const made: Made[] = []
  const phases: string[] = []
  let hand = (_: JobState) => undefined as void
  const handed = new Promise<JobState>((resolve) => (hand = resolve))
  const done = backends
    .runner(() => null)
    .generate(
      { node: 'n', recipe, inputs: [] },
      {
        signal: new AbortController().signal,
        progress: (p) => p.phase && phases.push(p.phase),
        preview: () => undefined,
        // Once it names its job: the key it is submitted under is handed over before.
        submitted: (_, state) => void ((state as { job?: string }).job && hand(state)),
        made: async (_, m) => void made.push(m),
      },
    )
  return { made, phases, handed, done }
}

/** The events job `state` names has on worker `w`, from its journal, which outlives the worker that wrote it. */
const journal = (w: Worker, state: JobState) =>
  new Promise<string[]>((resolve) => {
    const got: JobEvent[] = []
    w.kernel.jobs.events(
      (state as { job: string }).job,
      0,
      { client: 'owner', admin: true },
      (event) => got.push(event),
      () => resolve(got.map((event) => event.type)),
    )
  })

/** Has the machine find, at its next connection, that its worker is not this app's version. */
async function appUpdated(t: Swapping, machine: Machine, older = false): Promise<void> {
  t.app = 'new'
  t.worker.older = older
  await machine.stop()
  machine.start()
  await vi.waitFor(() => expect(machine.info()).toMatchObject({ state: { state: 'connected' }, update: 'waiting' }), WAIT)
}

it('leaves the idle shutdown of a worker a server’s gateway runs as the gateway set it', async () => {
  const t = await swapping()
  t.connect = async () => ({ baseUrl: `http://127.0.0.1:${t.worker.server.port}`, token: TOKEN, managed: true })
  // As the gateway sets it at the worker's start, before the owner's desktop connects with idle shutdown off.
  await t.worker.kernel.dispatch('idleSettings', [{ shutdown: true, minutes: 30 }], {})
  const { machine } = await connected(t)
  await machine.settings({ idleShutdown: false, idleMinutes: 5 })
  const { idle } = (await t.worker.kernel.dispatch('workerState', [], {})) as WorkerState
  expect(idle.shutdownAt).toBe((idle.since ?? 0) + 30 * 60_000)
})

it('marks a worker of another version 待更新, lets its running job finish, then runs the next job on the new one', async () => {
  const t = await swapping()
  const { backends, machine } = await connected(t)
  const first = generate(backends, '第一张', 40)
  const handed = await first.handed
  const old = t.worker

  await appUpdated(t, machine)
  await first.done
  await vi.waitFor(() => expect([machine.info().state, machine.info().update]).toEqual([{ state: 'connected' }, undefined]), WAIT)
  const second = generate(backends, '第二张', 2)
  await second.done

  expect(first.made).toHaveLength(1)
  expect(await journal(t.worker, handed)).toEqual(expect.arrayContaining(['done', 'acked']))
  expect(await journal(t.worker, handed)).not.toContain('interrupted')
  expect([old.submitted, t.worker.submitted]).toEqual([['第一张'], ['第二张']])
})

it('holds a new run while a worker of another protocol finishes its job, then runs it on the new worker', async () => {
  const t = await swapping()
  const { backends, machine } = await connected(t)
  const first = generate(backends, '第一张', 40)
  await first.handed
  const old = t.worker

  await appUpdated(t, machine, true)
  const second = generate(backends, '第二张', 2)
  await vi.waitFor(() => expect(second.phases).toContain('正在更新远程机器'), WAIT)
  expect(old.submitted).toEqual(['第一张'])
  await Promise.all([first.done, second.done])

  expect([first.made, second.made].map((m) => m.length)).toEqual([1, 1])
  expect([old.submitted, t.worker.submitted]).toEqual([['第一张'], ['第二张']])
})

it('fails a machine whose worker of another protocol cannot list every job, refusing the run it held', async () => {
  const t = await swapping()
  const { backends, machine } = await connected(t)
  t.worker.listsAll = false
  const first = generate(backends, '第一张', 40)
  await first.handed

  await appUpdated(t, machine, true)
  const second = generate(backends, '第二张', 2)
  await vi.waitFor(() => expect(second.phases).toContain('正在更新远程机器'), WAIT)

  await expect(second.done).rejects.toThrow('无法确认远程机器上没有任务')
  await first.done
  expect(machine.info().state).toMatchObject({ state: 'failed', reason: expect.stringContaining('无法确认远程机器上没有任务') })
  expect(t.worker.submitted).toEqual(['第一张'])
})
