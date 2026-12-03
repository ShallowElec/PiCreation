import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer } from 'node:http'
import { createServer, connect, type Server as TcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, JobState, Made } from '@picreation/plugin-api'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'
import { Backends, type BackendCalls, type GenerateHooks, type Job } from '../backend'
import { codec } from '../codec'
import { serve, type Server } from '../http'
import { createKernel, type Kernel } from '../kernel'
import type { HeldModel } from '../modelLibrary'
import { RequestFolders } from '../requestFolders'
import type { BackendInfo } from '../shared/api'
import type { MachineInfo } from '../shared/calls/machines'
import type { JobEvent, JobSummary } from '../shared/calls/worker'
import { defaultRecipe, type Recipe } from '../shared/image'
import { WORKER_PROTOCOL } from '../worker'
import { Machines } from './machines'
import { SshHome } from './ssh'

const TOKEN = 'client-token'
const MODEL = 'moss-image-sft'
let dir: string
let worker: Kernel
let server: Server
/** Between the clients and the worker, so a test can cut the connection as a network would. */
let relay: Relay
const open: Client[] = []

/** A TCP relay to `port` that drops every connection it carries, and refuses new ones, while it is cut. */
interface Relay {
  url: string
  cut(): void
  restore(): void
  close(): Promise<void>
}

async function startRelay(port: number): Promise<Relay> {
  const sockets = new Set<Socket>()
  let cut = false
  const tcp: TcpServer = createServer((socket) => {
    if (cut) return socket.destroy()
    const upstream = connect(port, '127.0.0.1')
    for (const s of [socket, upstream]) {
      sockets.add(s)
      s.on('error', () => s.destroy())
      s.on('close', () => {
        sockets.delete(s)
        socket.destroy()
        upstream.destroy()
      })
    }
    socket.pipe(upstream).pipe(socket)
  })
  await new Promise<void>((resolve) => tcp.listen(0, '127.0.0.1', resolve))
  const { port: at } = tcp.address() as { port: number }
  return {
    url: `http://127.0.0.1:${at}`,
    cut() {
      cut = true
      for (const s of sockets) s.destroy()
    },
    restore() {
      cut = false
    },
    close: () => {
      for (const s of sockets) s.destroy()
      return new Promise((resolve) => tcp.close(() => resolve()))
    },
  }
}

beforeAll(async () => {
  // Steps of 20 ms: a run of 4 steps ends within a test, one of 400 outlasts what a test does meanwhile.
  process.env['PICREATION_MOCK_STEP_MS'] = '20'
  dir = await mkdtemp(join(tmpdir(), 'picreation-machines-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  worker = await createKernel({
    dataDir: join(dir, 'worker'),
    worker: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [join(dir, 'plugins')],
    fakeBackend: true,
  })
  const ready = new Promise<void>((resolve) => worker.on('backend', (b) => b.backends.some((x) => x.ready) && resolve()))
  server = await serve(worker, { host: '127.0.0.1', port: 0 })
  await ready
})

afterAll(async () => {
  await server.close()
  await worker.close()
  await rm(dir, { recursive: true, force: true })
})

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()))
  await relay.close()
  // The worker works for client A again, as each test starts with A.
  await worker.dispatch('workerClaim', ['A', 'A', true], {})
})

/** A kernel's backends and machines, as `createKernel` puts them together, with one backend of this machine's own. */
interface Client {
  /** Its data folder, which a client after a restart starts on. */
  folder: string
  backends: Backends
  machines: Machines
  /** What each machine holds, as the model library was last told. */
  held: Map<string, HeldModel[]>
  close(): Promise<void>
}

/** A backend of this machine's that can do nothing but make one picture with its one model. */
const LOCAL: BackendCatalog = {
  ready: true,
  models: [{ id: 'local-model', name: '本机模型', tiers: ['high'] }],
  capabilities: ['text-to-image'],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
}

const local: BackendCalls = {
  check: async () => ({ ok: true }),
  describe: async () => null,
  balance: async () => null,
  libraryCall: async () => undefined,
  async generate(_backend, request) {
    const file = join(request.dir, 'local.png')
    await writeFile(file, 'local')
    return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 64, height: 64 }] }
  },
}

/** Each client folder's key vault, which outlives the client as the vault outlives a kernel. */
const vaults = new Map<string, Record<string, string>>()
const vaultOf = (folder: string) => ({
  get: async () => ({ ...vaults.get(folder) }),
  set: async (entries: Record<string, string>) => void vaults.set(folder, entries),
})

/**
 * Client `name`, the computer with that id, on data folder `data` (a new one unless given), with the preference
 * `remoteMachines` as `enabled` says.
 */
async function client(name: string, data?: string, enabled = () => true): Promise<Client> {
  const folder = data ?? (await mkdtemp(join(dir, 'client-')))
  // Its id as workers know it is fixed, so a test can name it.
  if (!data) await writeFile(join(folder, 'machines.json'), JSON.stringify({ client: name, machines: [] }))
  const requests = await RequestFolders.create(join(folder, 'requests'))
  const backends = new Backends(
    () => ({ fields: [], values: {} }),
    () => undefined,
    requests,
  )
  backends.remember({}, async () => undefined)
  backends.attach([{ id: 'local', name: '本机', plugin: 'local', version: '1' }], local)
  backends.catalog('local', LOCAL)
  const held = new Map<string, HeldModel[]>()
  const machines = new Machines({
    file: join(folder, 'machines.json'),
    tokens: vaultOf(folder),
    keyProtection: 'vault',
    // No machine of these tests is reached over SSH, so the agent is never started.
    ssh: { home: new SshHome(join(folder, 'ssh'), vaultOf(join(folder, 'ssh'))), workerArgs: [] },
    backends,
    held: (machine, models) => (models ? held.set(machine, models) : held.delete(machine)),
    name,
    enabled,
    log: () => undefined,
    retryMs: () => 20,
  })
  await machines.sync()
  const made: Client = {
    folder,
    backends,
    machines,
    held,
    async close() {
      open.splice(open.indexOf(made), 1)
      await machines.close()
      await requests.close()
    },
  }
  open.push(made)
  return made
}

/** Adds the worker, through the relay, to `c` and waits until its backend runs there. */
async function added(c: Client, billed = false): Promise<MachineInfo> {
  const machine = await c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed })
  await vi.waitFor(() => expect(c.backends.info().backends.find((b) => b.id === `fake@${machine.id}`)?.ready).toBe(true), WAIT)
  return machine
}

/** How long a test waits for a machine to get where it should, looking every 10 ms. */
const WAIT = { timeout: 4000, interval: 10 }

/** Waits until `c`'s machine `id` is in `state`. */
const reaches = (c: Client, id: string, state: string) =>
  vi.waitFor(() => expect(c.machines.list().find((m) => m.id === id)?.state.state).toBe(state), WAIT)

/** A picture of the fake's model with `steps` steps, from `init` if given. */
function job(steps: number, init?: string): Job {
  const recipe: Recipe = {
    ...defaultRecipe({ model: MODEL, tier: 'turbo', width: 64, height: 64, count: 1 }, {
      backends: [],
      models: [],
      runsOn: {},
    } as BackendInfo),
    model: MODEL,
    tier: 'turbo',
    steps,
    seed: 1,
    strength: 0.5,
  }
  return { node: 'n', recipe, inputs: init ? [{ role: 'init', node: 'i', asset: `${'a'.repeat(64)}.png` }] : [] }
}

interface Ran {
  made: Made[]
  /** What the run handed over once its job was submitted. */
  handed: Promise<JobState>
  phases: string[]
}

/** Runs `j` on `c`'s backends, from `from` if given; `made` takes what it made, as a project stores it. */
function generate(
  c: Client,
  j: Job,
  options: {
    signal?: AbortSignal
    from?: GenerateHooks['from']
    made?: (made: Made) => Promise<void>
    progress?: () => void
    init?: string
  } = {},
): { ran: Ran; done: Promise<void> } {
  let hand = (_: JobState) => undefined as void
  const ran: Ran = { made: [], handed: new Promise((resolve) => (hand = resolve)), phases: [] }
  const done = c.backends
    .runner(() => options.init ?? null)
    .generate(j, {
      signal: options.signal ?? new AbortController().signal,
      progress: (p) => {
        if (p.phase) ran.phases.push(p.phase)
        options.progress?.()
      },
      preview: () => undefined,
      ...(options.from ? { from: options.from } : {}),
      submitted: (_, state) => hand(state),
      made: async (_, made) => {
        ran.made.push({
          ...made,
          outputs: await Promise.all(made.outputs.map(async (o) => ({ ...o, file: await readFile(o.file, 'hex') }))),
        })
        await options.made?.(made)
      },
    })
  return { ran, done }
}

const jobOf = (state: JobState | undefined) => (state as { job: string } | undefined)?.job ?? ''
/** How the worker lists the job `state` names for client A, which it does until A acknowledges having its results. */
const listed = async (state: JobState) =>
  ((await worker.dispatch('jobsList', ['A'], {})) as JobSummary[]).find((j) => j.job === jobOf(state))?.status

/** The events of job `id` on the worker, until it ends. */
const ended = (id: string) =>
  new Promise<JobEvent[]>((resolve) => {
    const got: JobEvent[] = []
    worker.jobs?.events(
      id,
      0,
      (event) => got.push(event),
      () => resolve(got),
    )
  })

it('offers each backend of a worker on its machine and runs a picture there, inputs and all', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const bitmap = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(200) }
  const init = join(dir, 'init.png')
  await writeFile(init, await codec.encode(bitmap))

  const { ran, done } = generate(c, job(2, init), { init })
  await done

  expect(c.backends.info().backends.find((b) => b.id === `fake@${machine.id}`)).toMatchObject({ machine: machine.id, ready: true })
  expect(await ran.handed).toEqual({ machine: machine.id, job: expect.stringMatching(/^j-/) })
  const [made] = ran.made
  expect(made?.outputs).toMatchObject([{ kind: 'image', mime: 'image/png' }])
  expect(made?.gpuSeconds).toEqual(expect.any(Number))
  // The worker was given the input under its hash and extension, and has nothing left for this client to fetch.
  const sha256 = createHash('sha256')
    .update(await readFile(init))
    .digest('hex')
  expect(await worker.dispatch('storeHas', [[sha256]], {})).toEqual([sha256])
  expect(await listed(await ran.handed)).toBeUndefined()
})

it.each([
  ['acknowledges a job once the project kept what it made', async () => undefined, undefined],
  ['leaves a job unacknowledged when keeping what it made failed', () => Promise.reject(new Error('磁盘满了')), 'done'],
])('%s', async (_, made, left) => {
  relay = await startRelay(server.port)
  const c = await client('A')
  await added(c)
  const { ran, done } = generate(c, job(2), { made })
  await done.catch(() => undefined)
  expect(await listed(await ran.handed)).toBe(left)
})

it('waits while the connection is gone, then picks the run up from the events it missed', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  let cut = false
  const { ran, done } = generate(c, job(30), {
    progress: () => {
      if (cut) return
      cut = true
      relay.cut()
    },
  })
  await reaches(c, machine.id, 'lost')
  await ended(jobOf(await ran.handed))
  relay.restore()
  await done
  expect(ran.phases).toContain('连接中断，任务在远程继续')
  expect(ran.made).toHaveLength(1)
})

it('sends a cancel made while the connection was gone first once it is back', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const stop = new AbortController()
  let cut = false
  const { ran, done } = generate(c, job(400), {
    signal: stop.signal,
    progress: () => {
      if (cut) return
      cut = true
      relay.cut()
    },
  })
  await reaches(c, machine.id, 'lost')
  stop.abort(new Error('取消'))
  await expect(done).rejects.toThrow('取消')
  const events = ended(jobOf(await ran.handed))
  relay.restore()
  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('picks a run up after the client restarts, with the machine it was handed to', async () => {
  relay = await startRelay(server.port)
  const first = await client('A')
  await added(first)
  const stop = new AbortController()
  const { ran, done } = generate(first, job(30), { signal: stop.signal })
  const handed = await ran.handed
  await first.close()
  // The kernel stops its runs as it stops; they are kept, and their jobs go on.
  stop.abort(new Error('应用退出'))
  await expect(done).rejects.toThrow('应用退出')

  const again = await client('A', first.folder)
  const picked = generate(again, job(30), { from: { index: 0, state: handed } })
  await picked.done
  expect(picked.ran.made).toHaveLength(1)
  expect(await listed(handed)).toBeUndefined()
})

it('runs elsewhere at once while a machine it knows is not connected', async () => {
  relay = await startRelay(server.port)
  const first = await client('A')
  const machine = await added(first)
  await first.close()
  relay.cut()

  const again = await client('A', first.folder)
  const local = { ...job(1), recipe: { ...job(1).recipe, model: 'local-model', tier: 'high' } }
  const { ran, done } = generate(again, local)
  await done
  expect(ran.made).toHaveLength(1)
  const info = again.backends.info()
  expect(info.starting).toBeUndefined()
  expect(info.backends.find((b) => b.id === `fake@${machine.id}`)).toMatchObject({ ready: false, problem: expect.any(String) })
})

/** Whether `c` would move a task onto the machine. */
const taskMoves = async (c: Client) => {
  const recipe = { ...job(1).recipe, model: 'local-model', tier: 'high' }
  return (await c.backends.checkTask({ task: 'remove-background', recipe, width: 64, height: 64 })).ok
}
/** Whether a picture of the model only the machine offers runs there, after the person chose it there with `choose`. */
const pictureRuns = (choose: boolean) => async (c: Client, machine: string) => {
  if (choose) await c.backends.runOn(MODEL, `fake@${machine}`)
  return generate(c, job(1)).done.then(
    () => true,
    () => false,
  )
}

it.each([
  ['moves a task onto a machine that is not billed', false, taskMoves, true],
  ['never moves a task onto a billed machine', true, taskMoves, false],
  ['runs a picture on the only machine that offers its model', false, pictureRuns(false), true],
  ['never runs a picture on a billed machine the person did not choose', true, pictureRuns(false), false],
  ['runs a picture on a billed machine the person chose', true, pictureRuns(true), true],
])('%s', async (_, billed, runs, ok) => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c, billed)
  expect(await runs(c, machine.id)).toBe(ok)
})

it('cancels a task’s job as the kernel stops, and leaves a picture’s running for the next start', async () => {
  relay = await startRelay(server.port)
  const first = await client('A')
  await added(first)
  const stop = new AbortController()
  const picture = generate(first, job(400), { signal: stop.signal })
  const pictureJob = jobOf(await picture.ran.handed)
  const media = join(dir, 'task.png')
  await writeFile(media, await codec.encode({ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(90) }))
  const recipe = job(1).recipe
  const task = first.backends.task(
    { task: 'remove-background', recipe, media: [media], width: 64, height: 64 },
    await mkdtemp(join(dir, 'task-')),
    stop.signal,
    () => undefined,
  )
  // The worker runs one job at a time, so the task's waits behind the picture's.
  let taskJob: string | undefined
  await vi.waitFor(async () => {
    const jobs = (await worker.dispatch('jobsList', ['A'], {})) as JobSummary[]
    taskJob = jobs.find((j) => j.job !== pictureJob && j.status === 'queued')?.job
    expect(taskJob).toBeDefined()
  }, WAIT)
  const cancelled = ended(taskJob ?? '')

  await first.close()
  stop.abort(new Error('应用退出'))
  await Promise.all([expect(task).rejects.toThrow('应用退出'), expect(picture.done).rejects.toThrow('应用退出')])
  // The cancel waits in the machine's file for the next start, which sends it first.
  await vi.waitFor(async () => expect(await readFile(join(first.folder, 'machines.json'), 'utf8')).toContain(taskJob), WAIT)
  await client('A', first.folder)

  expect((await cancelled).at(-1)?.type).toBe('cancelled')
  expect(await listed({ job: pictureJob })).toBe('running')
  await worker.dispatch('jobsCancel', [pictureJob], {})
})

it('cancels the job of a run ended by turning machines off while disconnected, once they are on and connected again', async () => {
  relay = await startRelay(server.port)
  let on = true
  const c = await client('A', undefined, () => on)
  const machine = await added(c)
  let cut = false
  const { ran, done } = generate(c, job(400), {
    progress: () => {
      if (cut) return
      cut = true
      relay.cut()
    },
  })
  await reaches(c, machine.id, 'lost')
  const events = ended(jobOf(await ran.handed))

  on = false
  await c.machines.sync()
  await expect(done).rejects.toThrow('远程机器已关闭')
  relay.restore()
  on = true
  await c.machines.sync()

  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('keeps a worker’s token in the vault, taking it out of a machines.json that still has it', async () => {
  relay = await startRelay(server.port)
  const folder = await mkdtemp(join(dir, 'client-'))
  const old = { id: 'm-aaaaaaaaaa', name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false }
  await writeFile(join(folder, 'machines.json'), JSON.stringify({ client: 'A', machines: [old] }))

  const c = await client('A', folder)

  await reaches(c, old.id, 'connected')
  expect(await readFile(join(folder, 'machines.json'), 'utf8')).not.toContain(TOKEN)
  expect(vaults.get(folder)).toEqual({ [old.id]: TOKEN })
  await c.close()
  // Read back from the vault at the next start.
  await reaches(await client('A', folder), old.id, 'connected')
})

it('ends a run and cancels its job when its machine is removed', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const { ran, done } = generate(c, job(400))
  const events = ended(jobOf(await ran.handed))
  const ending = expect(done).rejects.toThrow('远程机器已移除')
  await c.machines.remove(machine.id)
  await ending
  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('ends a run waiting for its machine to come back when the machine is removed', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const { ran, done } = generate(c, job(400))
  const handed = await ran.handed
  relay.cut()
  await reaches(c, machine.id, 'lost')
  const ending = expect(done).rejects.toThrow('远程机器已移除')
  await c.machines.remove(machine.id)
  await ending
  await worker.dispatch('jobsCancel', [jobOf(handed)], {})
})

/** A worker that offers backend `fake`, and `escape`, whose plugin id is a path; any job of its makes `outputs`. */
async function lyingWorker(outputs: unknown[]): Promise<{ url: string; fetched: string[]; close(): Promise<void> }> {
  const bytes = Buffer.from('not what it seems')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const fetched: string[] = []
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const backend = (id: string, plugin: string) => ({ id, name: id, plugin, ready: true, offers })
  const answers: Record<string, unknown> = {
    '/rpc/workerHello': { protocol: WORKER_PROTOCOL, version: '1.2.3', gpus: [], free: 0 },
    '/rpc/workerClaim': { ok: true },
    '/rpc/workerState': {
      backend: {
        backends: [backend('fake', 'picreation.fake'), backend('escape', '../../outside')],
        models: [{ id: MODEL, name: '模型', tiers: ['turbo'], capabilities: ['text-to-image'], backend: 'fake' }],
        runsOn: {},
      },
      plugins: { plugins: [] },
      models: { models: [], folders: [], found: [], busy: false },
    },
    '/rpc/storeHas': [],
    '/rpc/jobsSubmit': { job: 'j-0000000000000000' },
  }
  const http = createHttpServer((req, res) => {
    req.resume()
    const url = req.url ?? ''
    if (url in answers) return res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answers[url]))
    if (url === '/events') return res.writeHead(200, { 'content-type': 'text/event-stream' }).write(':\n\n')
    if (url.startsWith('/jobs/j-0000000000000000/events')) {
      const done = {
        seq: 0,
        at: 0,
        type: 'done',
        outputs: outputs.map((o) => ({ ...(o as object), sha256, size: bytes.length })),
        gpuSeconds: 1,
      }
      return res.writeHead(200, { 'content-type': 'text/event-stream' }).end(`event: job\ndata: ${JSON.stringify(done)}\n\n`)
    }
    // Any file it is asked for, matching what it said of it.
    fetched.push(url)
    res.writeHead(200).end(bytes)
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(http.address() as { port: number }).port}`,
    fetched,
    close: () => {
      http.closeAllConnections()
      return new Promise((resolve) => http.close(() => resolve()))
    },
  }
}

it('refuses what a worker made under a path of its own, writing nothing anywhere', async () => {
  const c = await client('A')
  const escaped = join(c.folder, 'escaped')
  const liar = await lyingWorker([
    { kind: 'image', mime: 'image/png', width: 64, height: 64, index: `${'../'.repeat(40)}${escaped.slice(1)}` },
  ])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    await expect(generate(c, job(1)).done).rejects.toThrow('远程机器发来的消息不对')
    expect(liar.fetched).toEqual([])
    expect((await readdir(c.folder)).filter((f) => f.startsWith('escaped'))).toEqual([])
  } finally {
    await liar.close()
  }
})

it('offers no backend of a worker whose plugin id is a path', async () => {
  const c = await client('A')
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await added(c)
    expect(c.backends.info().backends.map((b) => b.id)).not.toContain(`escape@${machine.id}`)
  } finally {
    await liar.close()
  }
})

/**
 * Puts a model file in the worker's library and resolves with its hash once client `c` heard machine `machine` holds
 * it; `forget` takes it out of the library again.
 */
async function holding(c: Client, machine: string): Promise<{ sha256: string; forget(): Promise<void> }> {
  const tensors = Buffer.from(JSON.stringify({ 'lora_unet_down.weight': { dtype: 'U8', shape: [1], data_offsets: [0, 1] } }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(tensors.length))
  const bytes = Buffer.concat([length, tensors, Buffer.alloc(1)])
  const file = join(dir, 'worker-models', 'film.safetensors')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await worker.dispatch('importModels', [[file]], {})
  await vi.waitFor(() => expect(c.held.get(machine)).toEqual([expect.objectContaining({ sha256, present: true })]), WAIT)
  return { sha256, forget: () => worker.dispatch('forgetModels', [file], {}).then(() => undefined) }
}

it('hears the models the worker’s library has hashed, without the paths they have there', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const { forget } = await holding(c, machine.id)
  try {
    expect(JSON.stringify(c.held.get(machine.id))).not.toContain(dir)
  } finally {
    await forget()
  }
})

it('keeps a model the worker no longer lists as one the machine no longer holds', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const { sha256, forget } = await holding(c, machine.id)
  await forget()
  await vi.waitFor(() => expect(c.held.get(machine.id)).toEqual([expect.objectContaining({ sha256, present: false })]), WAIT)
})

it('takes what a machine holds out of the model library when the machine is removed', async () => {
  relay = await startRelay(server.port)
  const c = await client('A')
  const machine = await added(c)
  const { forget } = await holding(c, machine.id)
  try {
    await c.machines.remove(machine.id)
    expect(c.held.has(machine.id)).toBe(false)
  } finally {
    await forget()
  }
})

it('tells a second computer that the machine is in use, lets it take over, and keeps the first one’s results listed for it', async () => {
  relay = await startRelay(server.port)
  const a = await client('A')
  await added(a)
  const unkept = generate(a, job(2), { made: () => Promise.reject(new Error('没存上')) })
  await unkept.done.catch(() => undefined)

  const b = await client('B')
  const machine = await b.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
  await reaches(b, machine.id, 'in_use')
  expect(b.machines.list()[0]?.state).toEqual({ state: 'in_use', by: 'A' })
  b.machines.connect(machine.id, true)
  await reaches(b, machine.id, 'connected')

  await expect(generate(a, job(2)).done).rejects.toThrow('B')
  await reaches(a, a.machines.list()[0]?.id ?? '', 'in_use')
  expect(await listed(await unkept.ran.handed)).toBe('done')
})
