import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer as createHttpServer, type ServerResponse } from 'node:http'
import { createServer, connect, type Server as TcpServer, type Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { BackendCatalog, Cost, JobState, Made } from '@picreation/plugin-api'
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { APP_NODE_TYPES } from '../appManifest'
import { OWNER } from '../auth'
import { Backends, Starting, Unsubmitted, type BackendCalls, type GenerateHooks, type Job, type RunProgress } from '../backend'
import { gpuRunner } from '../gpu/fixes'
import { codec } from '../codec'
import { serve, type Server } from '../http'
import { createKernel, type WorkerKernel } from '../kernel'
import type { HeldModel } from '../modelLibrary'
import { RequestFolders } from '../requestFolders'
import type { BackendInfo } from '../shared/api'
import type { AskAnswer, AskRequest } from '../shared/ask'
import { AWAY, AWAY_SUBMITTING, canConfirmStopped, staysBilling, type MachineInfo, type MachinesState } from '../shared/calls/machines'
import { OWNER as OWNER_ACCOUNT, type Account, type JobEvent, type JobList, type UsageTotal } from '../shared/calls/worker'
import type { DownloadsState, LibraryEntry, NetSettings } from '../shared/models'
import { DEFAULT_NET } from '../shared/prefs'
import { KernelError } from '../shared/rpc'
import { SpendGate, type Spend, type SpendRequest } from '../spend'
import { defaultRecipe, IMAGE, readImage, type Recipe } from '../shared/image'
import { priceOf } from '../shared/places'
import { engineState } from '../shared/standing'
import { KeptRuns } from '../keptRuns'
import { Ledger } from '../ledger'
import { NodeTypes } from '../nodeTypes'
import { Grants } from '../permissions'
import { Project } from '../project'
import { Session } from '../session'
import { WORKER_PROTOCOL } from '../worker'
import { WorkerClients } from '../workerClients'
import { INCREMENT_MS } from './billing'
import type { MachineCaller, MachineRecord } from './machine'
import { Machines } from './machines'
import { MachineModels } from './models'
import { SshHome } from './ssh'
import { LOCAL_LANE, RunFailure } from '../runs'

const TOKEN = 'client-token'
const MODEL = 'moss-image-sft'
let dir: string
let worker: WorkerKernel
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
  vi.restoreAllMocks()
  await Promise.all(open.splice(0).map((c) => c.close()))
  await relay.close()
  // Every test shares the worker, which runs one job at a time: a job a failed test left behind would hold it for
  // seconds, and the next tests' jobs would wait their whole time out behind it. Cancelling a running job only asks its
  // backend, in the plugin host, to stop, and the job runs until it has; the next test would still find it there, and
  // a job queued behind it could start meanwhile. So this cancels until no job is left.
  await vi.waitFor(async () => {
    const { queue = [] } = (await worker.dispatch('jobsList', [], {})) as JobList
    for (const { id } of queue) await worker.dispatch('jobsCancel', [id], {})
    expect(queue).toEqual([])
  }, WAIT)
})

/** A kernel's backends and machines, as `createKernel` puts them together, with one backend of this machine's own. */
interface Client {
  /** Its data folder, which a client after a restart starts on. */
  folder: string
  backends: Backends
  machines: Machines
  /** What each machine holds, as the model library was last told. */
  held: Map<string, HeldModel[]>
  /** Its model library's models, which a test fills. */
  library: LibraryEntry[]
  /** Getting those models onto its machines. */
  models: MachineModels
  /** The questions it put to the person, and how the person answers the next ones. */
  asked: AskRequest[]
  answer: AskAnswer
  /** Whether its downloads go through mirrors. */
  mirrors: NetSettings['mirrors']
  /** The machines as pages were last told them. */
  told: () => MachinesState | undefined
  /** The project open, which runs ending now are part of; what each spend asked of the gate cost; and whether it refuses. */
  project: string | undefined
  weighed: Cost[][]
  /** Who each spend was put through the gate for. */
  by: (MachineCaller | undefined)[]
  /** What each spend said its estimate is made of. */
  parts: Spend['parts'][]
  refuse: boolean
  /** Holds each answer of the spend gate until it settles, and how many it let through. */
  hold: Promise<void> | undefined
  /** What each of its charges waits for before it is in the ledger. */
  slow: Promise<void> | undefined
  approved: number
  /** The standing time charged, to which project. */
  charged: { project: string | undefined; title: string; cost: Cost[] }[]
  /** Whether nothing can be charged, as with the disk full. */
  full: boolean
  budget: Cost | null
  /** What it wrote to its log, and each reconnect's attempt in a row its wait was asked for. */
  logs: string[]
  warnings: string[]
  attempts: number[]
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
 * `remoteMachines` as `enabled` says; a kernel on a server whose worker it reaches as `server` says, if given.
 */
async function client(data?: string, enabled = () => true, server?: { url: string; token: string }): Promise<Client> {
  const folder = data ?? (await mkdtemp(join(dir, 'client-')))
  const requests = await RequestFolders.create(join(folder, 'requests'))
  const backends = new Backends(
    () => ({ fields: [], values: {} }),
    () => undefined,
    requests,
  )
  backends.remember({ get: () => ({}), save: async () => undefined })
  backends.attach([{ id: 'local', name: '本机', plugin: 'local', version: '1' }], local)
  backends.catalog('local', LOCAL)
  const held = new Map<string, HeldModel[]>()
  const library: LibraryEntry[] = []
  let told: MachinesState | undefined
  const machines = new Machines({
    file: join(folder, 'machines.json'),
    tokens: vaultOf(folder),
    keyProtection: 'vault',
    // No machine of these tests is reached over SSH, so the agent is never started.
    ssh: { home: new SshHome(join(folder, 'ssh'), vaultOf(join(folder, 'ssh')), () => undefined), workerArgs: [] },
    backends,
    held: (machine, models) => (models ? held.set(machine, models) : held.delete(machine)),
    model: (id) => library.find((m) => m.id === id),
    mirrors: () => made.mirrors,
    project: () => made.project,
    charge: async (project, spend) => {
      await made.slow
      if (made.full) throw new Error('ENOSPC')
      made.charged.push({ project, title: spend.title, cost: (await spend.spend()) ?? [] })
    },
    approve: async (spend, by) => {
      made.by.push(by)
      made.weighed.push(await spend.estimate())
      made.parts.push(spend.parts)
      await made.hold
      if (made.refuse) throw new KernelError('refused', '没有连接：没有同意这笔花费')
      await spend.spend()
      made.approved++
    },
    budget: () => made.budget,
    downloadsChanged: () => undefined,
    enabled,
    ...(server ? { server: { ...server, changed: () => undefined, plugins: async () => undefined } } : {}),
    emit: (state) => (told = state),
    log: (message) => void made.logs.push(message),
    warn: (message) => void made.warnings.push(message),
    retryMs: (attempt) => {
      made.attempts.push(attempt)
      return 20
    },
  })
  const models = new MachineModels({
    machine: (id) => machines.machine(id),
    models: () => library,
    dir: () => join(folder, 'models'),
    // Site `hub` has a token saved, which signs a download from it in.
    login: async (site) => (site === 'hub' ? { site: 'Hub', headers: { authorization: 'Bearer hub-token' } } : null),
    ask: async (request) => {
      made.asked.push(request)
      return made.answer
    },
  })
  const made: Client = {
    folder,
    backends,
    machines,
    held,
    library,
    models,
    asked: [],
    answer: { action: 'accept', values: {} },
    mirrors: 'auto',
    told: () => told,
    project: undefined,
    weighed: [],
    by: [],
    parts: [],
    refuse: false,
    hold: undefined,
    slow: undefined,
    approved: 0,
    charged: [],
    full: false,
    budget: null,
    logs: [],
    warnings: [],
    attempts: [],
    async close() {
      open.splice(open.indexOf(made), 1)
      await machines.close()
      await requests.close()
    },
  }
  open.push(made)
  await machines.sync()
  return made
}

/** Adds the worker, through the relay, to `c` and waits until its backend runs there. */
async function added(c: Client, billed = false): Promise<MachineInfo> {
  const machine = await c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed })
  await vi.waitFor(() => expect(c.backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)?.ready).toBe(true), WAIT)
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

/** A video of the fake's video model, which reports no share of its own and says how long its jobs typically take. */
function video(): Job {
  const { recipe } = job(1)
  return {
    node: 'n',
    recipe: { ...recipe, output: 'video', model: 'fake-video', width: 240, height: 240, duration: 2, fps: 8 },
    inputs: [],
  }
}

interface Ran {
  made: Made[]
  /** What the run handed over once its job was submitted, its key handed over before not counted. */
  handed: Promise<JobState>
  /** Everything it handed over, in order. */
  states: JobState[]
  phases: string[]
  /** The phase shown as the run handed its job over; the job's own progress comes after. */
  phaseHanded?: string
  /** Everything it reported, in order. */
  progress: RunProgress[]
}

/** Runs `j` on `c`'s backends, from `from` if given; `made` takes what it made, as a project stores it. */
function generate(
  c: Client,
  j: Job,
  options: {
    signal?: AbortSignal
    from?: GenerateHooks['from']
    account?: Account
    serverRate?: Cost | null
    verifyVideo?: GenerateHooks['verifyVideo']
    agreed?: GenerateHooks['agreed']
    made?: (made: Made) => Promise<void>
    progress?: () => void
    init?: string
  } = {},
): { ran: Ran; done: Promise<void> } {
  let hand = (_: JobState) => undefined as void
  const ran: Ran = { made: [], handed: new Promise((resolve) => (hand = resolve)), states: [], phases: [], progress: [] }
  let phase: string | undefined
  const done = c.backends
    .runner(() => options.init ?? null)
    .generate(j, {
      signal: options.signal ?? new AbortController().signal,
      progress: (p) => {
        phase = p.phase
        ran.progress.push(p)
        if (p.phase) ran.phases.push(p.phase)
        options.progress?.()
      },
      preview: () => undefined,
      ...(options.from ? { from: options.from } : {}),
      ...(options.account ? { account: options.account } : {}),
      ...(options.serverRate !== undefined && { serverRate: options.serverRate }),
      ...(options.verifyVideo && { verifyVideo: options.verifyVideo }),
      ...(options.agreed && { agreed: options.agreed }),
      submitted: (_, state) => {
        ran.states.push(state)
        if (jobOf(state)) {
          ran.phaseHanded = phase
          hand(state)
        }
      },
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
/** How the worker lists the job `state` names to its client, which it does until the client acknowledges having its results. */
const listed = async (state: JobState) =>
  ((await worker.dispatch('jobsList', [], {})) as JobList).jobs.find((j) => j.job === jobOf(state))?.status

/** The events of job `id` on the worker, until it ends. */
const ended = (id: string) =>
  new Promise<JobEvent[]>((resolve) => {
    const got: JobEvent[] = []
    worker.jobs.events(
      id,
      0,
      { client: 'owner', admin: true },
      (event) => got.push(event),
      () => resolve(got),
    )
  })

/** A client of the worker as a kernel on its server is, through the relay, for accounts `accounts`. */
async function onServer(accounts: string[]): Promise<Client> {
  relay = await startRelay(server.port)
  const clients = new WorkerClients(join(dir, 'worker'))
  const { client: kernel, token } = await clients.add('kernel', accounts.join(' '))
  await clients.setAccounts(kernel.id, accounts)
  const c = await client(undefined, () => false, { url: relay.url, token })
  await vi.waitFor(() => expect(c.backends.info(OWNER).backends.find((b) => b.id === 'fake@server')?.ready).toBe(true), WAIT)
  return c
}

/** The worker's jobs and GPU time of account `account` so far. */
const usageOf = async (account: string) =>
  ((await worker.dispatch('usage', [{}], {})) as UsageTotal[]).find((u) => u.account === account)?.jobs ?? 0

it('runs a picture on 服务器 for the account of the run’s origin', async () => {
  const c = await onServer(['carol'])
  const { done } = generate(c, job(2), { account: { id: 'carol', name: '丙' } })
  await done
  expect(await usageOf('carol')).toBe(1)
})

describe.each<[string, () => Promise<Client>, string]>([
  [
    'a machine, which it names',
    async () => {
      relay = await startRelay(server.port)
      const c = await client()
      await added(c)
      return c
    },
    '「机房」磁盘空间不足，腾出空间后重试',
  ],
  ['服务器, whose owner has to make room', () => onServer(['carol']), '服务器磁盘空间不足，请所有者腾出空间'],
])('a full disk of %s', (_, connected, said) => {
  const full = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' })

  it('is told as the machine refuses a job for it', async () => {
    const c = await connected()
    const dispatch = worker.dispatch.bind(worker)
    vi.spyOn(console, 'error').mockReturnValue()
    vi.spyOn(worker, 'dispatch').mockImplementation((name, args, ctx) =>
      name === 'jobsSubmit' ? Promise.reject(full) : dispatch(name, args, ctx),
    )
    await expect(generate(c, job(2), { account: { id: 'carol', name: '丙' } }).done).rejects.toMatchObject({
      message: said,
      detail: full.message,
    })
  })

  it('is told as a job fails for it', async () => {
    const c = await connected()
    vi.spyOn(worker.files, 'keep').mockRejectedValue(full)
    await expect(generate(c, job(2), { account: { id: 'carol', name: '丙' } }).done).rejects.toThrow(said)
  })
})

it('runs a task on 服务器 for the account it names', async () => {
  const c = await onServer(['erin'])
  const media = join(dir, 'task.png')
  await writeFile(media, await codec.encode({ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(90) }))
  await c.backends.task(
    { task: 'remove-background', recipe: job(1).recipe, media: [media], width: 64, height: 64, account: 'erin', accountName: '戊' },
    await mkdtemp(join(dir, 'task-')),
    new AbortController().signal,
    () => undefined,
  )
  expect(await usageOf('erin')).toBe(1)
})

it('submits no run to 服务器 that names no account', async () => {
  const c = await onServer(['dave'])
  const before = ((await worker.dispatch('jobsList', [], {})) as JobList).queue?.length ?? 0
  const { done } = generate(c, job(2))
  await expect(done).rejects.toMatchObject({ code: 'invalid' })
  expect(((await worker.dispatch('jobsList', [], {})) as JobList).queue?.length ?? 0).toBe(before)
  expect(await usageOf('dave')).toBe(0)
})

/** Runs `use` while the test's worker charges `rate` for a GPU hour, which other tests' runs must not pay. */
async function charging(rate: Cost, use: () => Promise<void>): Promise<void> {
  await worker.dispatch('setGpuRate', [rate], {})
  try {
    await use()
  } finally {
    await worker.dispatch('setGpuRate', [null], {})
  }
}

it.each([
  ['before the kernel connects', true],
  ['while the kernel is connected', false],
])(
  'prices a picture on 服务器 at the GPU rate its owner set %s: weighed at its model’s usual time, charged at its own',
  async (_, first) => {
    const rate = { amount: 4, currency: 'CNY' }
    const priced = async (c: Client) => {
      const model = () => c.backends.info(OWNER).models.find((m) => m.id === MODEL && m.backend === 'fake@server')
      await vi.waitFor(() => expect(model()?.prices).toContainEqual({ tier: 'turbo', per: 'hour', ...rate }), WAIT)
      const usual = (await worker.dispatch('estimateGpuSeconds', [MODEL], {})) as number
      expect((await c.backends.check(job(2), () => null)).cost).toEqual({ amount: (4 * usual) / 3600, currency: 'CNY' })
      const { ran, done } = generate(c, job(2), { account: { id: 'frank', name: '己' } })
      await done
      const [made] = ran.made
      expect(made?.cost).toEqual({ amount: (4 * (made?.gpuSeconds ?? NaN)) / 3600, currency: 'CNY' })
      // The server's own time, connecting, idle or otherwise, is its owner's.
      expect([c.weighed, c.charged]).toEqual([[], []])
    }
    if (first) return charging(rate, async () => priced(await onServer(['frank'])))
    const c = await onServer(['frank'])
    await charging(rate, () => priced(c))
  },
)

it.each([
  ['a free GPU becomes paid', null],
  ['the hourly rate rises', { amount: 3.99, currency: 'CNY' }],
  ['the currency changes', { amount: 4, currency: 'USD' }],
] as const)('submits no clip when %s during the upload', async (_, serverRate) => {
  const account = { id: 'before-clip', name: '甲' }
  const c = await onServer([account.id])
  const dispatch = worker.dispatch.bind(worker)
  const calls = vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    const reply = await dispatch(name, args, ctx)
    if (name === 'storeHas') await dispatch('setGpuRate', [{ amount: 4, currency: 'CNY' }], {})
    return reply
  })
  try {
    await expect(generate(c, video(), { account, serverRate }).done).rejects.toThrow('显卡费率已变')
    expect(calls.mock.calls.map(([name]) => name)).not.toContain('jobsSubmit')
  } finally {
    calls.mockRestore()
    await dispatch('setGpuRate', [null], {})
  }
})

it('places no remote order if the selected frame changes during the upload', async () => {
  const account = { id: 'changed-clip', name: '丁' }
  const c = await onServer([account.id])
  const calls = vi.spyOn(worker, 'dispatch')
  const verifyVideo = () => {
    if (calls.mock.calls.some(([name]) => name === 'storeHas')) throw new Error('镜头画面已更改')
  }
  try {
    await expect(generate(c, video(), { account, serverRate: null, verifyVideo }).done).rejects.toThrow('镜头画面已更改')
    expect(calls.mock.calls.map(([name]) => name)).not.toContain('jobsSubmit')
  } finally {
    calls.mockRestore()
  }
})

it('charges the lower rate at clip submission even if the owner raises it before delivery', async () => {
  const account = { id: 'after-clip', name: '乙' }
  const currency = 'CNY'
  await charging({ amount: 2, currency }, async () => {
    const c = await onServer([account.id])
    const { ran, done } = generate(c, video(), { account, serverRate: { amount: 4, currency } })
    await ran.handed
    await worker.dispatch('setGpuRate', [{ amount: 8, currency }], {})
    await done
    const [made] = ran.made
    expect(made?.cost).toEqual({ amount: (2 * (made?.gpuSeconds ?? NaN)) / 3600, currency })
  })
})

it('prices no picture of a model that runs on the processor of 服务器 alone, whatever its owner charges for the GPU', async () => {
  const dispatch = worker.dispatch.bind(worker)
  const told = vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    const answer = await dispatch(name, args, ctx)
    if (name !== 'serverState') return answer
    const { backend, ...state } = answer as { backend: BackendInfo }
    const models = backend.models.map((m) => (m.id === MODEL ? { ...m, processorOnly: true as const } : m))
    return { ...state, backend: { ...backend, models } }
  })
  await charging({ amount: 4, currency: 'CNY' }, async () => {
    const c = await onServer(['ivan'])
    const pricesOf = (id: string) => c.backends.info(OWNER).models.find((m) => m.id === id && m.backend === 'fake@server')?.prices
    await vi.waitFor(() => expect(pricesOf('moss-image-base')?.length).toBeGreaterThan(0), WAIT)
    expect([pricesOf(MODEL), (await c.backends.check(job(2), () => null)).cost]).toEqual([undefined, undefined])
  })
  told.mockRestore()
})

it('prices nothing on 服务器 while its owner charges nothing for the GPU', async () => {
  const c = await onServer(['grace'])
  expect(c.backends.info(OWNER).models.find((m) => m.backend === 'fake@server')?.prices).toBeUndefined()
  expect((await c.backends.check(job(2), () => null)).cost).toBeUndefined()
  const { ran, done } = generate(c, job(2), { account: { id: 'grace', name: '庚' } })
  await done
  expect(ran.made[0]?.cost).toBeUndefined()
})

it.each([
  ['alone', false],
  ['beside a free backend of the owner’s that offers the same model, listed first', true],
])(
  'asks a person about a picture on 服务器, weighed at its rate against their budget, before the job reaches the worker, %s',
  async (_, free) => {
    const c = await onServer(['heidi'])
    if (free) {
      c.backends.attach([{ id: 'free', name: '本机', plugin: 'free', version: '1' }], local)
      c.backends.catalog('free', { ...LOCAL, models: [{ id: MODEL, name: '同名模型', tiers: ['turbo'] }] })
      await c.backends.runOn(MODEL, 'free', OWNER)
    }
    await c.backends.runOn(MODEL, 'fake@server', 'heidi')
    // What the owner lists first is what a lookup by the model's id alone finds.
    expect(c.backends.info(OWNER).models.find((m) => m.id === MODEL)?.backend).toBe(free ? 'free' : 'fake@server')
    const gate = async () => {
      const root = join(dir, `session-${free}`)
      await mkdir(root, { recursive: true })
      const session = new Session(
        await Project.open(root, 'p', '0.1.0'),
        {
          runner: (assetPath) => c.backends.runner(assetPath),
          current: (kind, id) => c.backends.current(kind, id),
          starting: () => c.backends.starting(),
          check: (j, assetPath) => c.backends.check(j, assetPath),
          listed: (j) => c.backends.listed(j),
          unpriced: (j) => c.backends.unpriced(j),
          priceable: (j, signal) => c.backends.priceable(j, signal),
          blocked: (recipe, account) => c.backends.blocked(recipe, account),
          keepPlace: (model, account) => c.backends.keepPlace(model, account),
          offering: (account) => c.backends.info(account),
          laneOf: () => LOCAL_LANE,
          platforms: { platformOf: () => null, holds: () => false, query: async () => 'unknown' },
          running: () => true,
          steps: { contribution: () => null, settingsProblem: () => null, check: async () => [], run: async () => undefined },
          task: () => Promise.reject(new Error('no task here')),
          checkTask: () => Promise.reject(new Error('no task here')),
          named: () => ({}),
          quoted: async (named) => named,
          newRecipe: () => job(2).recipe,
          provenance: () => undefined,
          used: () => undefined,
          pipeline: () => Promise.reject(new Error('no pipeline here')),
          embed: async () => undefined,
        },
        {
          update: () => undefined,
          runs: () => undefined,
          llmSpent: () => undefined,
          spent: () => undefined,
          save: () => undefined,
          openRequests: () => undefined,
          error: (e) => expect.fail(String(e)),
        },
        () => 'n1',
        await KeptRuns.open(join(root, 'runs.json'), (e) => expect.fail(String(e))),
        new Grants(),
        new NodeTypes(APP_NODE_TYPES),
        await Ledger.open(join(root, 'ledger.jsonl'), (m) => expect.fail(m)),
        true,
      )
      return session
    }
    const session = await gate()
    const outcome = session.execute(
      {
        command: 'node.create',
        args: {
          type: IMAGE,
          position: { x: 0, y: 0 },
          params: { name: 'a', recipe: { ...job(2).recipe, prompt: '灯塔' }, results: [], current: 0, size: 260, steps: [], outputs: {} },
        },
      },
      undefined,
    )
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { id: string }).id
    const asks: AskRequest[] = []
    const spend = new SpendGate({
      session: () => session,
      // Less than a picture costs at the rate below, for the half minute the worker says it takes.
      budget: () => ({ amount: 0.01, currency: 'CNY' }),
      accountNeeded: true,
      ask: async (request) => {
        asks.push(request)
        return { action: 'decline' }
      },
      warn: (m) => expect.fail(m),
    })
    // The fake's pictures take no time, which would make them cost nothing.
    const dispatch = worker.dispatch.bind(worker)
    const usual = vi
      .spyOn(worker, 'dispatch')
      .mockImplementation(async (name, args, ctx) => (name === 'estimateGpuSeconds' ? 30 : dispatch(name, args, ctx)))
    await charging({ amount: 4, currency: 'CNY' }, async () => {
      const model = () => c.backends.info(OWNER).models.find((m) => m.id === MODEL && m.backend === 'fake@server')
      await vi.waitFor(() => expect(model()?.prices?.length).toBeGreaterThan(0), WAIT)
      const press: SpendRequest = { actor: 'user', kind: 'generate', nodes: [id], account: 'heidi', accountName: '辛' }
      // One that was shown no price stops by itself before anything reaches the worker, so there is nothing to ask of.
      await spend.run(press)
      await vi.waitFor(() => expect(session.runs.states()).toMatchObject([{ state: 'failed', retry: { cost: { currency: 'CNY' } } }]), WAIT)
      expect(asks).toHaveLength(0)
      // As her page's button says it.
      const { recipe } = readImage(session.bus.document.nodes[id])!
      const price = priceOf(recipe!, recipe!.count, await session.check(id, 'heidi'))
      await expect(spend.run({ ...press, prices: { [id]: price } })).rejects.toMatchObject({ code: 'refused' })
    })
    usual.mockRestore()
    expect(asks).toHaveLength(1)
    expect(await usageOf('heidi')).toBe(0)
    await session.close(true)
  },
)

it('offers each backend of a worker on its machine and runs a picture there, inputs and all', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const bitmap = { width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(200) }
  const init = join(dir, 'init.png')
  await writeFile(init, await codec.encode(bitmap))

  const { ran, done } = generate(c, job(2, init), { init })
  await done

  expect(c.backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)).toMatchObject({ machine: machine.id, ready: true })
  expect(await ran.handed).toEqual({ machine: machine.id, key: expect.any(String), job: expect.stringMatching(/^j-/) })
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

// The page shows 在 ComfyUI 中打开 greyed for it, as 仅本机, from `edits`; the kernel puts nothing there either.
it('offers a worker’s engine as one that edits, and refuses to put a picture into its editor', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  await c.backends.runOn(MODEL, `fake@${machine.id}`, OWNER)
  expect(c.backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)).toMatchObject({
    edits: true,
    engine: { page: 'http://127.0.0.1:8188/' },
  })
  await expect(c.backends.edit(job(2), () => null)).rejects.toThrow('仅本机：')
})

it.each([
  ['acknowledges a job once the project kept what it made', async () => undefined, undefined],
  ['leaves a job unacknowledged when keeping what it made failed', () => Promise.reject(new Error('磁盘满了')), 'done'],
])('%s', async (_, made, left) => {
  relay = await startRelay(server.port)
  const c = await client()
  await added(c)
  const { ran, done } = generate(c, job(2), { made })
  await done.catch(() => undefined)
  expect(await listed(await ran.handed)).toBe(left)
})

/** Adds the worker to `c` as a machine billed at ¥6 an hour, with `more` of its settings, as the add flow does. */
function billedMachine(c: Client, more: Pick<MachineInfo, 'cap' | 'idleMinutes' | 'idleShutdown'> = {}): Promise<MachineInfo> {
  const rate = { amount: 6, currency: 'CNY' }
  return c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: true, rate, ...more })
}

it('prices a run on a billed machine at its rate for the time the run held the GPU', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await billedMachine(c)
  await reaches(c, machine.id, 'connected')
  await c.backends.runOn(MODEL, `fake@${machine.id}`, OWNER)
  const { ran, done } = generate(c, job(2))
  await done
  const [made] = ran.made
  expect(made?.cost).toEqual({ amount: (6 * (made?.gpuSeconds ?? NaN)) / 3600, currency: 'CNY' })
})

it('connects a billed machine only once the spend gate let it, weighed at its start and idle time, each a part', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  c.refuse = true
  const machine = await billedMachine(c, { idleMinutes: 10 })
  await expect(c.machines.connect(machine.id)).rejects.toThrow('没有同意这笔花费')
  expect(c.machines.list()[0]?.state).toEqual({ state: 'disconnected' })
  // ¥6 an hour, for the 2 minutes a start takes and the 10 idle ones before shutdown.
  expect(c.weighed).toEqual([[{ amount: 1.2, currency: 'CNY' }], [{ amount: 1.2, currency: 'CNY' }]])
  expect(c.parts[0]).toEqual([
    { label: '连接（约 2 分钟）', cost: [{ amount: 0.2, currency: 'CNY' }] },
    { label: '空闲等待（10 分钟）', cost: [{ amount: 1, currency: 'CNY' }] },
  ])
})

it('keeps remote machines off across a restart while an agent waits, and weighs every start before saving the preference', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  first.refuse = true
  const { id } = await billedMachine(first, { idleMinutes: 10 })
  await billedMachine(first, { idleMinutes: 20 })
  await first.close()
  let on = false
  const enable = async () => {
    on = true
  }
  const waiting = await client(first.folder, () => on)
  const offers: Cost[][] = []
  const price = async (request: Spend) => {
    offers.push(await request.estimate())
    if (offers.length === 1) throw new KernelError('refused', 'waiting')
    await request.spend()
  }
  await expect(waiting.machines.enable({ spend: price }, enable)).rejects.toThrow('waiting')
  expect(on).toBe(false)
  expect(() => waiting.machines.list()).toThrow('远程机器没有打开')
  await waiting.close()
  const again = await client(first.folder, () => on)
  expect(again.weighed).toEqual([])
  await again.machines.enable({ spend: price }, enable)
  expect(on).toBe(true)
  expect(offers).toHaveLength(2)
  for (const cost of offers) expect(cost.reduce((sum, item) => sum + item.amount, 0)).toBeCloseTo(3.4)
  expect(again.weighed).toEqual([])
  await reaches(again, id, 'connected')
})
it('weighs connecting a billed machine as the spend of the person who asked, at their page', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  c.refuse = true
  const machine = await billedMachine(c)
  const ann = { actor: 'user:ann', account: 'ann', accountName: 'Ann', client: 'tab' } as const
  await expect(c.machines.connect(machine.id, ann)).rejects.toThrow('没有同意这笔花费')
  expect(c.by.at(-1)).toEqual(ann)
})

it('refuses a new run on a machine at its cap, offering to raise the cap on its card', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await billedMachine(c, { cap: { amount: 0, currency: 'CNY' } })
  await reaches(c, machine.id, 'connected')
  await c.backends.runOn(MODEL, `fake@${machine.id}`, OWNER)
  const refused = generate(c, job(2)).done
  await expect(refused).rejects.toThrow('机房 已到花费上限（¥0.00）')
  await expect(refused).rejects.toMatchObject({ fixes: [{ label: '提高上限', action: { kind: 'machineCard', machine: machine.id } }] })
})

it('calls a machine its worker began to shut down at its cap stopped once the connection goes, keeping its session', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await billedMachine(c, { cap: { amount: 0, currency: 'CNY' }, idleShutdown: true })
  await vi.waitFor(() => expect(c.machines.list()[0]?.idle?.shutdown).toBeDefined(), WAIT)
  relay.cut()
  await reaches(c, machine.id, 'stopped')
  expect(c.machines.list()[0]?.session).toBeDefined()
})

it.each<[string, (c: Client, liar: Liar, machine: string) => Promise<void>]>([
  [
    'its worker said it was shutting the machine down',
    async (c, liar) => {
      liar.send('idle', { since: 0, shutdownAt: 0, shutdown: { at: 1 } })
      await vi.waitFor(() => expect(c.machines.list()[0]?.idle?.shutdown?.at).toBe(1), WAIT)
    },
  ],
  ['the person had it shut down', (c, _, machine) => c.machines.shutdown(machine)],
])(
  'calls a machine stopped once the connection goes after %s, counting it up to then and trying it at the longest wait',
  async (_, halt) => {
    const c = await client()
    const liar = await lyingWorker([])
    relay = await startRelay(Number(new URL(liar.url).port))
    try {
      const machine = await billedMachine(c)
      await reaches(c, machine.id, 'connected')
      await halt(c, liar, machine.id)
      relay.cut()
      await reaches(c, machine.id, 'stopped')
      expect(c.attempts).toContain(Infinity)
      vi.useFakeTimers({ toFake: ['Date'], now: Date.now() })
      const cost = c.machines.list()[0]?.session?.cost
      vi.setSystemTime(Date.now() + 60 * 60_000)
      expect(c.machines.list()[0]?.session?.cost).toEqual(cost)
      vi.useRealTimers()
      // Started again on its platform, it is connected again as any machine is.
      relay.restore()
      await reaches(c, machine.id, 'connected')
    } finally {
      vi.useRealTimers()
      await liar.close()
    }
  },
)

it('calls a machine lost, not stopped, when the connection goes after its worker told only a shutdown it outlived', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  const state = liar.answers['/rpc/workerState'] as object
  // It tried before this connection was made, and still answers, as when the command did nothing.
  liar.answers['/rpc/workerState'] = { ...state, idle: { since: 0, shutdownAt: 0, shutdown: { at: 1 } } }
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await billedMachine(c)
    await vi.waitFor(() => expect(c.machines.list()[0]?.state.state).toBe('connected'), WAIT)
    relay.cut()
    await vi.waitFor(() => expect(c.machines.list()[0]?.state.state).toBe('lost'), WAIT)
  } finally {
    await liar.close()
  }
})

it('starts the waits again from the shortest once a connection that went was made again', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  relay.cut()
  await vi.waitFor(() => expect(c.attempts.length).toBeGreaterThanOrEqual(3), WAIT)
  relay.restore()
  await reaches(c, machine.id, 'connected')
  const before = c.attempts.length
  relay.cut()
  await vi.waitFor(() => expect(c.attempts.length).toBeGreaterThan(before), WAIT)
  expect(c.attempts[before]).toBe(1)
})

it('writes each connect, drop, reconnect and stop of a machine to the log once, naming it and not its address', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
    await reaches(c, machine.id, 'connected')
    relay.cut()
    await reaches(c, machine.id, 'lost')
    relay.restore()
    await reaches(c, machine.id, 'connected')
    liar.send('idle', { since: 0, shutdownAt: 0, shutdown: { at: 1 } })
    await vi.waitFor(() => expect(c.machines.list()[0]?.idle?.shutdown?.at).toBe(1), WAIT)
    relay.cut()
    await reaches(c, machine.id, 'stopped')
    const named = `machine 机房 (${machine.id}): `
    expect(c.logs).toEqual([
      `${named}connected`,
      expect.stringContaining(`${named}the connection went: `),
      `${named}reconnected`,
      `${named}the connection went as its worker was shutting the machine down: stopped`,
    ])
    expect(c.logs.join('\n')).not.toContain(new URL(relay.url).host)
  } finally {
    await liar.close()
  }
})

it.each([
  ['the user and host', 'root@gpu.example.com: Permission denied (publickey).', ['root', 'gpu.example.com']],
  ['the address and port', 'ssh: connect to host 203.0.113.7 port 2222: Connection timed out', ['203.0.113.7', '2222']],
])('logs a failure without %s the ssh message quotes', async (_, reason, hidden) => {
  // A worker that refuses everything with an ssh failure's words, as a transport's failure reads.
  const refusing = createHttpServer((req, res) => {
    req.resume()
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ code: 'forbidden', error: reason }))
  })
  await new Promise<void>((resolve) => refusing.listen(0, '127.0.0.1', resolve))
  const { port } = refusing.address() as { port: number }
  relay = await startRelay(port)
  try {
    const c = await client()
    const machine = await c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
    await reaches(c, machine.id, 'failed')
    expect(c.logs).toEqual([expect.stringContaining(`machine 机房 (${machine.id}): failed: `)])
    for (const part of [...hidden, new URL(relay.url).hostname]) expect(c.logs[0]).not.toContain(part)
    expect(c.machines.machine(machine.id).info().state).toEqual({ state: 'failed', reason: '无法连接这台机器' })
  } finally {
    await new Promise((resolve) => refusing.close(resolve))
  }
})

it('keeps the time a billed machine was counted while connected once its connection goes', async () => {
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const c = await client()
    const machine = await billedMachine(c)
    await reaches(c, machine.id, 'connected')
    // A minute on at ¥6 an hour, without a word from the worker meanwhile, as between two keepalives.
    vi.setSystemTime(60_000)
    expect(c.machines.list()[0]?.session?.cost?.amount).toBeCloseTo(0.1)
    relay.cut()
    await reaches(c, machine.id, 'lost')
    expect(c.machines.list()[0]?.session?.cost?.amount).toBeCloseTo(0.1)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('tells the worker of the cap again after its settings change while the machine is still at its cap', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await billedMachine(c, { cap: { amount: 0, currency: 'CNY' }, idleShutdown: true })
    await reaches(c, machine.id, 'connected')
    // Setting the idle settings undoes a shutdown at the cap on the worker, so each is followed by the cap again.
    const told = () => liar.calls.filter((call) => call === '/rpc/idleSettings' || call === '/rpc/idleShutdown')
    await vi.waitFor(() => expect(told()).toEqual(['/rpc/idleSettings', '/rpc/idleShutdown']), WAIT)
    await c.machines.settings(machine.id, { idleMinutes: 20 })
    await vi.waitFor(() => expect(told().slice(2)).toEqual(['/rpc/idleSettings', '/rpc/idleShutdown']), WAIT)
  } finally {
    await liar.close()
  }
})

it('refuses to change the billing of a machine opened to several people, as its gateway keeps the billing it was opened with', async () => {
  relay = await startRelay(server.port)
  const folder = await mkdtemp(join(dir, 'client-'))
  const served = {
    id: 'm-aaaaaaaaaa',
    name: '机房',
    transport: {
      kind: 'ssh',
      host: '127.0.0.1',
      port: 22,
      user: 'root',
      dataDir: '/srv/p',
      node: '/srv/p/node',
      worker: '/srv/p/w',
      server: { install: '/srv/p/server', root: '/srv/p/server-root', port: 47610, tls: { mode: 'ssh' }, name: '机房' },
    },
    billed: true,
    rate: { amount: 6, currency: 'CNY' },
  }
  await writeFile(join(folder, 'machines.json'), JSON.stringify({ machines: [served] }))
  let on = false
  const c = await client(folder, () => on)
  // A billed machine connects once the spend gate lets it, which it never does here: nothing is reached over SSH.
  c.refuse = true
  on = true
  await c.machines.sync()
  await vi.waitFor(() => expect(c.weighed).toHaveLength(1), WAIT)

  await expect(c.machines.settings(served.id, { idleShutdown: true })).rejects.toThrow('不能再改')
  expect(c.machines.list()[0]?.idleShutdown).toBeUndefined()
})

it('sends the worker idle settings the person set while the first were still on their way', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  let release = () => {}
  liar.hold['/rpc/idleSettings'] = new Promise<void>((resolve) => (release = resolve))
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await billedMachine(c)
    await vi.waitFor(() => expect(liar.calls).toContain('/rpc/idleSettings'), WAIT)
    // Not connected yet, so nothing is sent from here; the connection must send what is set now.
    await c.machines.settings(machine.id, { idleShutdown: true })
    delete liar.hold['/rpc/idleSettings']
    release()
    await vi.waitFor(() => expect(liar.calls.filter((call) => call === '/rpc/idleSettings')).toHaveLength(2), WAIT)
  } finally {
    await liar.close()
  }
})

it('sends the worker a mirror choice made while the first was still on its way', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  let release = () => {}
  liar.hold['/rpc/saveNetSettings'] = new Promise<void>((resolve) => (release = resolve))
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    c.mirrors = 'off'
    const machine = await c.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
    await vi.waitFor(() => expect(liar.calls).toContain('/rpc/saveNetSettings'), WAIT)
    // Not connected yet, so nothing is sent from here; the connection must send what is chosen now.
    c.mirrors = 'auto'
    await c.machines.mirrorsChanged()
    delete liar.hold['/rpc/saveNetSettings']
    release()
    await reaches(c, machine.id, 'connected')
    expect(liar.calls.filter((call) => call === '/rpc/saveNetSettings')).toHaveLength(2)
  } finally {
    await liar.close()
  }
})

it('keeps the session of a machine whose shutdown never happened once the connection is back, showing why', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await billedMachine(c)
    await reaches(c, machine.id, 'connected')
    const { startedAt } = c.machines.list()[0]?.session ?? {}
    liar.send('idle', { since: 0, shutdownAt: 0, shutdown: { at: 1 } })
    await vi.waitFor(() => expect(c.machines.list()[0]?.idle?.shutdown?.at).toBe(1), WAIT)
    relay.cut()
    await reaches(c, machine.id, 'stopped')
    const state = liar.answers['/rpc/workerState'] as object
    liar.answers['/rpc/workerState'] = { ...state, idle: { since: 0, shutdownAt: 2, shutdown: { at: 1, failed: 'Access denied' } } }
    relay.restore()
    await reaches(c, machine.id, 'connected')
    expect(c.machines.list()[0]?.session?.startedAt).toBe(startedAt)
    expect(c.machines.list()[0]?.idle?.shutdown?.failed).toBe('Access denied')
  } finally {
    await liar.close()
  }
})

it('does not connect a billed machine whose spend gate is answered after the preference was turned off', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  await billedMachine(first)
  await first.close()
  let on = false
  const again = await client(first.folder, () => on)
  let release = () => {}
  again.hold = new Promise<void>((resolve) => (release = resolve))
  on = true
  await again.machines.sync()
  const [machine] = again.machines.list()
  const held = again.machines.machine(machine?.id ?? '')
  await vi.waitFor(() => expect(again.weighed).toHaveLength(1), WAIT)
  on = false
  await again.machines.sync()
  release()
  await vi.waitFor(() => expect(again.approved).toBe(1), WAIT)
  expect(held.info().state).toEqual({ state: 'disconnected' })
})

it('only lets the local owner confirm an external stop and never while the worker is connected', async () => {
  relay = await startRelay(server.port)
  const folder = await mkdtemp(join(dir, 'client-'))
  const kernel = await createKernel({
    dataDir: join(folder, 'data'),
    projectsDir: join(folder, 'projects'),
    version: '1.2.3',
    fakeBackend: true,
  })
  try {
    const { id } = await kernel.machinesAdd({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: true })
    const current = async () => (await kernel.machinesList()).machines[0]!
    await vi.waitFor(async () => expect((await current()).state.state).toBe('connected'), WAIT)
    const { startedAt } = (await current()).session!
    await expect(kernel.machineConfirmStopped(id, startedAt)).rejects.toMatchObject({ code: 'conflict' })
    await kernel.machinesDisconnect(id)
    const owner = { id: OWNER, name: '所有者', createdAt: 0, expiresAt: null }
    for (const kind of ['owner', 'agent'] as const) {
      const request = kernel.dispatch('machineConfirmStopped', [id, startedAt], {
        principal: { ...owner, kind, scopes: ['admin'] },
        ...(kind === 'owner' && { remote: true }),
      })
      await expect(request).rejects.toMatchObject({ code: 'forbidden' })
    }
    expect(staysBilling(await current())).toBe(true)
    await kernel.machineConfirmStopped(id, startedAt)
    expect(staysBilling(await current())).toBe(false)
    expect(await current()).toMatchObject({ id, billed: true, state: { state: 'disconnected' } })
  } finally {
    await kernel.close()
  }
})

it('keeps an unconfirmed rental through disconnect and restart, then waits for a fresh connection after confirmation', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const { id } = await billedMachine(first)
    await reaches(first, id, 'connected')
    const { startedAt } = first.machines.list()[0]!.session!
    vi.setSystemTime(60_000)
    await first.machines.disconnect(id)
    expect(first.charged.map((s) => s.cost[0]?.amount)).toEqual([expect.closeTo(0.1)])
    first.refuse = true
    await expect(first.machines.connect(id)).rejects.toMatchObject({ code: 'refused' })
    expect(staysBilling(first.machines.list()[0]!)).toBe(true)
    await first.close()

    vi.setSystemTime(120_000)
    const again = await client(first.folder)
    await reaches(again, id, 'connected')
    expect(again.machines.list()[0]!.session?.startedAt).toBe(startedAt)
    relay.cut()
    await reaches(again, id, 'lost')
    expect(canConfirmStopped(again.machines.list()[0]!)).toBe(true)
    await again.machines.confirmStopped(id, startedAt)
    expect(again.told()?.machines[0]).toMatchObject({ id, state: { state: 'disconnected' } })
    expect(again.told()!.machines[0]!.session).toBeUndefined()
    expect(again.charged.reduce((sum, s) => sum + s.cost[0]!.amount, 0)).toBeCloseTo(0.1)
    expect(liar.calls).not.toContain('/rpc/idleShutdown')
    await again.close()

    relay.restore()
    const closed = await client(first.folder)
    expect(closed.weighed).toEqual([])
    expect(closed.machines.list()).toMatchObject([{ id, billed: true, state: { state: 'disconnected' } }])
    expect(staysBilling(closed.machines.list()[0]!)).toBe(false)
    await closed.close()
    let enabled = false
    const next = await client(first.folder, () => enabled)
    await next.machines.enable({ spend: () => Promise.reject(new Error('unexpected connection')) }, async () => {
      enabled = true
    })
    expect(next.machines.list()[0]!.state.state).toBe('disconnected')
    vi.setSystemTime(180_000)
    await next.machines.connect(id)
    await reaches(next, id, 'connected')
    expect(next.weighed).toHaveLength(1)
    await next.machines.disconnect(id)
    await expect(next.machines.confirmStopped(id, startedAt)).rejects.toMatchObject({ code: 'conflict' })
    expect(next.machines.list()[0]!.session?.startedAt).toBeGreaterThanOrEqual(180_000)
    await next.close()
    const reconnected = await client(first.folder)
    await reaches(reconnected, id, 'connected')
    expect(staysBilling(reconnected.machines.list()[0]!)).toBe(true)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it.each(['protocol', 'workerState'])('keeps the old rental at its last known cost when a new boot fails %s validation', async (bad) => {
  const HOUR = 3_600_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const c = await client()
    const { id } = await billedMachine(c)
    await reaches(c, id, 'connected')
    vi.setSystemTime(60_000)
    relay.cut()
    await reaches(c, id, 'lost')
    const session = c.machines.list()[0]!.session!
    vi.setSystemTime(5 * HOUR)
    const hello = liar.answers['/rpc/workerHello'] as object
    liar.answers['/rpc/workerHello'] = { ...hello, bootedAt: 4 * HOUR, now: Date.now(), ...(bad === 'protocol' && { protocol: -1 }) }
    if (bad === 'workerState') {
      const state = liar.answers['/rpc/workerState'] as object
      liar.answers['/rpc/workerState'] = { ...state, idle: { since: 4 * HOUR, shutdownAt: 5 * HOUR }, unanswered: 'invalid' }
    }
    relay.restore()
    await reaches(c, id, 'failed')
    const failed = c.machines.list()[0]!
    expect(staysBilling(failed)).toBe(true)
    expect(failed.session).toEqual(session)
    await c.machines.confirmStopped(id, session.startedAt)
    expect(c.machines.list()[0]!.session).toBeUndefined()
    expect(c.charged.map((s) => s.cost[0]?.amount)).toEqual([expect.closeTo(0.1)])
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('continues the session of a machine left on while the kernel was stopped, charging the gap to its project', async () => {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const machine = await billedMachine(first)
    await reaches(first, machine.id, 'connected')
    const { startedAt } = first.machines.list()[0]?.session ?? {}
    await first.close()
    // The project that last ran something there, as a run on it would have noted.
    const file = join(first.folder, 'machines.json')
    const saved = JSON.parse(await readFile(file, 'utf8')) as { machines: object[] }
    await writeFile(file, JSON.stringify({ ...saved, machines: saved.machines.map((m) => ({ ...m, lastProject: '/proj' })) }))
    vi.setSystemTime(3 * HOUR)
    const again = await client(first.folder)
    expect(again.machines.list()[0]?.session?.startedAt).toBe(startedAt)
    await reaches(again, machine.id, 'connected')
    // ¥6 an hour for the 3 hours, as the machine stayed up the whole time.
    await vi.waitFor(() => expect(again.charged).toEqual([expect.objectContaining({ project: '/proj' })]), WAIT)
    expect(again.charged[0]?.cost[0]?.amount).toBeCloseTo(18, 1)
    expect(again.machines.list()[0]?.session?.startedAt).toBe(startedAt)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('charges what a disconnected rental owes once the next kernel connects the machine, at the price it had', async () => {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const machine = await billedMachine(first)
    await reaches(first, machine.id, 'connected')
    // Heard from a minute before it is disconnected, so the machine is known up until then.
    vi.setSystemTime(HOUR - 60_000)
    liar.send('idle', { since: 1, shutdownAt: null })
    await vi.waitFor(() => expect(first.machines.list()[0]?.idle?.since).toBe(1), WAIT)
    vi.setSystemTime(HOUR)
    first.full = true
    await first.machines.disconnect(machine.id)
    await first.machines.settings(machine.id, { rate: { amount: 12, currency: 'CNY' } })
    // The kernel crashes: the next starts on what the file held then, not after `close`.
    const crashed = await mkdtemp(join(dir, 'client-'))
    await writeFile(join(crashed, 'machines.json'), await readFile(join(first.folder, 'machines.json')))
    vaults.set(crashed, vaults.get(first.folder) ?? {})
    const again = await client(crashed)
    await reaches(again, machine.id, 'connected')
    await vi.waitFor(() => expect(again.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(6, 1)]), WAIT)
    // Not once more by the kernel after it.
    await again.close()
    const { machines } = JSON.parse(await readFile(join(crashed, 'machines.json'), 'utf8')) as { machines: MachineRecord[] }
    expect(machines[0]?.owed).toBeUndefined()
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

/** A client with a machine it owes an hour's standing time of, ¥6, on a disk full as it was disconnected. */
async function owing(): Promise<{ first: Client; id: string }> {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  onTestFinished(async () => {
    vi.useRealTimers()
    await liar.close()
  })
  relay = await startRelay(Number(new URL(liar.url).port))
  const first = await client()
  const { id } = await billedMachine(first)
  await reaches(first, id, 'connected')
  vi.setSystemTime(HOUR)
  liar.send('idle', { since: 1, shutdownAt: null })
  await vi.waitFor(() => expect(first.machines.list()[0]?.idle?.since).toBe(1), WAIT)
  first.full = true
  await first.machines.disconnect(id)
  return { first, id }
}

/** What the file of `c` says it owes for its first machine. */
const owedIn = async (c: Client) =>
  (JSON.parse(await readFile(join(c.folder, 'machines.json'), 'utf8')) as { machines: MachineRecord[] }).machines[0]?.owed?.map(
    ({ cost }) => cost.amount,
  )

it('no longer has what a machine owes in its file while that is charged, as a crash then would charge it again', async () => {
  const { first } = await owing()
  await vi.waitFor(async () => expect(await owedIn(first)).toEqual([expect.closeTo(6, 1)]), WAIT)
  const { promise, resolve } = Promise.withResolvers<void>()
  Object.assign(first, { full: false, slow: promise })
  const charged = first.machines.settleOwed()
  await vi.waitFor(async () => expect(await owedIn(first)).toBeUndefined(), WAIT)
  expect(first.charged).toEqual([])
  resolve()
  await charged
  expect(first.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(6, 1)])
})

it('keeps a failed stop confirmation visible for retry without losing a concurrent rename or charging twice', async () => {
  const { first: c, id } = await owing()
  const session = c.machines.list()[0]!.session!
  const file = join(c.folder, 'machines.json')
  // Drain earlier saves before making the next atomic replacement fail.
  await c.machines.rename(id, '原机房')
  await rm(file)
  await mkdir(file)
  c.full = false
  const confirmation = c.machines.confirmStopped(id, session.startedAt)
  expect(c.machines.list()[0]!.session).toEqual(session)
  await Promise.all([
    expect(confirmation).rejects.toMatchObject({ code: 'unavailable' }),
    expect(c.machines.connect(id)).rejects.toMatchObject({ code: 'conflict' }),
    c.machines.rename(id, '新机房'),
  ])
  const shown = c.told()!.machines[0]!
  expect(shown).toMatchObject({ name: '新机房', session })
  expect(canConfirmStopped(shown)).toBe(true)

  await rm(file, { recursive: true })
  await c.machines.confirmStopped(id, session.startedAt)
  expect(c.told()!.machines[0]!.session).toBeUndefined()
  expect(c.charged.map((s) => s.cost[0]?.amount)).toEqual([expect.closeTo(6, 1)])
  const { machines } = JSON.parse(await readFile(file, 'utf8')) as { machines: MachineRecord[] }
  expect(machines[0]).toMatchObject({ name: '新机房', confirmedStopped: true })
  expect(machines[0]?.session).toBeUndefined()
})

it('charges what a machine that was given back owes as it is removed', async () => {
  const { first, id } = await owing()
  first.full = false
  await first.machines.remove(id)
  expect(first.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(6, 1)])
})

it('continues the session of a machine after the kernel crashed, charging only the time since its last increment', async () => {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const machine = await billedMachine(first)
    await reaches(first, machine.id, 'connected')
    const { startedAt } = first.machines.list()[0]?.session ?? {}
    // Heard from a minute before the increment, so the machine is known up as it is charged.
    vi.advanceTimersByTime(INCREMENT_MS - 60_000)
    liar.send('idle', { since: 1, shutdownAt: null })
    await vi.waitFor(() => expect(first.machines.list()[0]?.idle?.since).toBe(1), WAIT)
    vi.advanceTimersByTime(60_000)
    await vi.waitFor(() => expect(first.charged).toHaveLength(1), WAIT)
    // The kernel crashes once that increment is saved: a new one starts on what the file held then, not after `close`.
    const file = join(first.folder, 'machines.json')
    const savedCharge = async () =>
      (JSON.parse(await readFile(file, 'utf8')) as { machines: MachineRecord[] }).machines[0]?.session?.charged
    await vi.waitFor(async () => expect(await savedCharge()).toBeGreaterThan(0), WAIT)
    const crashed = await mkdtemp(join(dir, 'client-'))
    await writeFile(join(crashed, 'machines.json'), await readFile(file))
    vaults.set(crashed, vaults.get(first.folder) ?? {})
    vi.setSystemTime(HOUR)
    const again = await client(crashed)
    await reaches(again, machine.id, 'connected')
    // ¥6 an hour for the 45 minutes after the 15 the first kernel charged.
    await vi.waitFor(() => expect(again.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(4.5, 1)]), WAIT)
    expect(again.machines.list()[0]?.session?.startedAt).toBe(startedAt)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('continues the session of a machine after the kernel crashed, charging none of the GPU time of a run that ended before', async () => {
  const MINUTE = 60_000
  vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: 0 })
  const liar = await lyingWorker([{ kind: 'image', mime: 'image/png', width: 64, height: 64, index: 0 }], 12 * 60)
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const machine = await billedMachine(first)
    await reaches(first, machine.id, 'connected')
    await first.backends.runOn(MODEL, `fake@${machine.id}`, OWNER)
    // Heard from a minute before the increment, so the machine is known up as it is charged.
    vi.advanceTimersByTime(INCREMENT_MS - MINUTE)
    liar.send('idle', { since: 1, shutdownAt: null })
    await vi.waitFor(() => expect(first.machines.list()[0]?.idle?.since).toBe(1), WAIT)
    vi.advanceTimersByTime(MINUTE)
    await vi.waitFor(() => expect(first.charged).toHaveLength(1), WAIT)
    // A run of 12 minutes on the GPU ends; the kernel crashes once the file holds what the session was then.
    vi.setSystemTime(28 * MINUTE)
    await generate(first, job(1)).done
    const file = join(first.folder, 'machines.json')
    const saved = async () => (JSON.parse(await readFile(file, 'utf8')) as { machines: MachineRecord[] }).machines[0]?.session
    await vi.waitFor(async () => expect(await saved()).toMatchObject({ runSeconds: 12 * 60 }), WAIT)
    const crashed = await mkdtemp(join(dir, 'client-'))
    await writeFile(join(crashed, 'machines.json'), await readFile(file))
    vaults.set(crashed, vaults.get(first.folder) ?? {})
    vi.setSystemTime(30 * MINUTE)
    const again = await client(crashed)
    await reaches(again, machine.id, 'connected')
    // ¥6 an hour for the 3 of the 30 minutes that were neither charged at 15 nor the run's.
    await vi.waitFor(() => expect(again.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(0.3, 2)]), WAIT)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('ends the session of a machine that started again while the kernel was stopped where it was last known up, and begins a new one', async () => {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const first = await client()
    const machine = await billedMachine(first)
    await reaches(first, machine.id, 'connected')
    const { startedAt } = first.machines.list()[0]?.session ?? {}
    vi.setSystemTime(HOUR / 4)
    liar.send('idle', { since: 1, shutdownAt: null })
    await vi.waitFor(() => expect(first.machines.list()[0]?.idle?.since).toBe(1), WAIT)
    vi.setSystemTime(HOUR)
    relay.cut()
    await first.close()
    const again = await client(first.folder)
    // Kept while it is not known whether the machine ran on, as far as it was known up: ¥6 an hour for the 15 minutes
    // it was heard, and the 90 s its connection was counted on for without a word from it.
    expect(again.machines.list()[0]?.session?.startedAt).toBe(startedAt)
    expect(again.machines.list()[0]?.session?.cost?.amount).toBeCloseTo(1.65)
    vi.setSystemTime(5 * HOUR)
    const hello = liar.answers['/rpc/workerHello'] as object
    liar.answers['/rpc/workerHello'] = { ...hello, bootedAt: 4 * HOUR, now: 5 * HOUR }
    relay.restore()
    await reaches(again, machine.id, 'connected')
    expect(again.machines.list()[0]?.session?.startedAt).toBeGreaterThanOrEqual(5 * HOUR)
    expect(again.charged.every((charge) => (charge.cost[0]?.amount ?? 0) < 0.01)).toBe(true)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it('keeps the session of a machine its worker could not shut down', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await billedMachine(c)
    await reaches(c, machine.id, 'connected')
    liar.send('idle', { since: 0, shutdownAt: 0, shutdown: { at: 1 } })
    liar.send('idle', { since: 0, shutdownAt: 2, shutdown: { at: 1, failed: 'Access denied' } })
    await vi.waitFor(() => expect(c.machines.list()[0]?.idle?.shutdown?.failed).toBe('Access denied'), WAIT)
    relay.cut()
    await reaches(c, machine.id, 'lost')
    expect(c.machines.list()[0]?.session).toBeDefined()
    expect(c.charged).toEqual([])
  } finally {
    await liar.close()
  }
})

it('counts a lost machine’s time up to its idle shutdown, and ends that session once it is back having started again', async () => {
  const HOUR = 60 * 60_000
  vi.useFakeTimers({ toFake: ['Date'], now: 0 })
  const c = await client()
  const liar = await lyingWorker([])
  const state = liar.answers['/rpc/workerState'] as object
  liar.answers['/rpc/workerState'] = { ...state, idle: { since: 0, shutdownAt: HOUR / 4 } }
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await billedMachine(c)
    await reaches(c, machine.id, 'connected')
    relay.cut()
    await reaches(c, machine.id, 'lost')
    vi.setSystemTime(5 * HOUR)
    // ¥6 an hour for the 15 minutes until it shut itself down, not the 5 hours it was not heard from.
    expect(c.machines.list()[0]?.session?.cost?.amount).toBeCloseTo(1.5)
    const hello = liar.answers['/rpc/workerHello'] as object
    liar.answers['/rpc/workerHello'] = { ...hello, bootedAt: 4 * HOUR, now: 5 * HOUR }
    liar.answers['/rpc/workerState'] = { ...state, idle: { since: 5 * HOUR, shutdownAt: null } }
    relay.restore()
    await reaches(c, machine.id, 'connected')
    await vi.waitFor(() => expect(c.charged.map((charge) => charge.cost[0]?.amount)).toEqual([expect.closeTo(1.5)]), WAIT)
    expect(c.machines.list()[0]?.session?.startedAt).toBeGreaterThanOrEqual(5 * HOUR)
  } finally {
    vi.useRealTimers()
    await liar.close()
  }
})

it.each([
  ['a cap in money of another currency', { cap: { amount: 3, currency: 'USD' } }],
  ['a rate in another currency than the cap’s', { rate: { amount: 1, currency: 'USD' } }],
])('refuses %s', async (_, changes) => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await billedMachine(c, { cap: { amount: 3, currency: 'CNY' } })
  await expect(c.machines.settings(machine.id, changes)).rejects.toThrow('花费上限的币种（')
  expect(c.machines.list()[0]).toMatchObject({ rate: { amount: 6, currency: 'CNY' }, cap: { amount: 3, currency: 'CNY' } })
})

it('reconnects a billed machine as the kernel starts only once the spend gate let it', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  const machine = await billedMachine(first)
  await reaches(first, machine.id, 'connected')
  await first.close()
  let on = false
  const again = await client(first.folder, () => on)
  again.refuse = true
  on = true
  await again.machines.sync()
  await vi.waitFor(() => expect(again.weighed).toHaveLength(1), WAIT)
  expect(again.machines.list()[0]?.state).toEqual({ state: 'disconnected' })
})

it.each([
  ['counts', 'CNY', undefined],
  ['does not count', 'USD', false],
])('%s a rate in the currency %s toward the budget in CNY', async (_, currency, counted) => {
  relay = await startRelay(server.port)
  const c = await client()
  c.budget = { amount: 100, currency: 'CNY' }
  await c.machines.add({
    name: '机房',
    transport: { kind: 'direct', url: relay.url, token: TOKEN },
    billed: true,
    rate: { amount: 1, currency },
  })
  expect(c.machines.list()[0]?.budgetCounted).toBe(counted)
})

it('waits while the connection is gone, then picks the run up from the events it missed', async () => {
  relay = await startRelay(server.port)
  const c = await client()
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
  expect(ran.phases).toContain(AWAY)
  expect(ran.made).toHaveLength(1)
})

it('stops saying the connection is gone once it is back, for a job still queued on the worker, keeping its share done', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const stop = new AbortController()
  // A long run holds the worker's GPU, so the next job waits in its queue and sends no progress of its own.
  const ahead = generate(c, job(400), { signal: stop.signal })
  const runs = [ahead.done]
  try {
    await ahead.ran.handed
    // A model with a typical time, whose share would otherwise be estimated from the time gone by.
    const { ran, done } = generate(c, video(), { signal: stop.signal })
    runs.push(done)
    const state = await ran.handed
    expect(await listed(state)).toBe('queued')
    const share = ran.progress.at(-1)?.fraction
    const cut = ran.progress.length
    relay.cut()
    await vi.waitFor(() => expect(ran.progress.at(-1)?.phase).toBe(AWAY), WAIT)
    relay.restore()
    await reaches(c, machine.id, 'connected')
    await vi.waitFor(() => expect(ran.progress.at(-1)?.phase).toBeUndefined(), WAIT)
    const since = ran.progress.slice(cut)
    expect(since.map((p) => p.fraction)).toEqual(since.map(() => share))
    expect(await listed(state)).toBe('queued')
  } finally {
    stop.abort(new Error('取消'))
    await Promise.allSettled(runs)
  }
})

it('keeps the share a running job reached, estimated from its time, while the connection is gone', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  await added(c)
  let cut = -1
  const { ran, done } = generate(c, video(), {
    progress: () => {
      // The job's own first report, which has no share, so the share shown is estimated from the time gone by.
      if (cut >= 0 || ran.progress.at(-1)?.phase !== '排队中') return
      cut = ran.progress.length
      relay.cut()
    },
  })
  await vi.waitFor(() => expect(ran.phases).toContain(AWAY), WAIT)
  relay.restore()
  await done
  const share = ran.progress[cut - 1]?.fraction ?? 0
  expect(share).toBeGreaterThan(0)
  expect(Math.min(...ran.progress.slice(cut).map((p) => p.fraction))).toBeGreaterThanOrEqual(share)
})

/**
 * The jobs the worker's submits answered, in order: the connection is cut once the first one's job is made, so its
 * answer is lost.
 */
function firstSubmitAnswerLost(): string[] {
  const jobs: string[] = []
  const dispatch = worker.dispatch.bind(worker)
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    const answer = await dispatch(name, args, ctx)
    if (name !== 'jobsSubmit') return answer
    jobs.push((answer as { job: string }).job)
    if (jobs.length === 1) relay.cut()
    return answer
  })
  return jobs
}

it('submits again once the connection is back when it went with the answer to a submit, ending with the one job', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const jobs = firstSubmitAnswerLost()
  const { ran, done } = generate(c, job(2))
  await reaches(c, machine.id, 'lost')
  relay.restore()
  await done
  expect(ran.phases).toContain(AWAY_SUBMITTING)
  expect(ran.phaseHanded).toBeUndefined()
  expect(ran.made).toHaveLength(1)
  expect(new Set(jobs)).toEqual(new Set([jobOf(await ran.handed)]))
})

it('recovers an accepted clip at its submitted rate after losing the receipt, without another order', async () => {
  const account = { id: 'lost-clip', name: '辰' }
  const serverRate = { amount: 2, currency: 'CNY' }
  await charging(serverRate, async () => {
    const c = await onServer([account.id])
    const jobs = firstSubmitAnswerLost()
    const { ran, done } = generate(c, video(), { account, serverRate })
    await vi.waitFor(() => expect(jobs).toHaveLength(1), WAIT)
    await worker.dispatch('setGpuRate', [{ amount: 8, currency: 'USD' }], {})
    relay.restore()
    await done
    expect(jobs).toEqual([jobOf(await ran.handed)])
    const [made] = ran.made
    expect(made?.cost).toEqual({ amount: (2 * (made?.gpuSeconds ?? NaN)) / 3600, currency: 'CNY' })
  })
})

/** Stop the client during upload, with the submit still in flight, or after the worker accepted the clip. */
async function interruptedClip(cut: 'upload' | 'late' | 'receipt') {
  relay = await startRelay(server.port)
  const first = await client()
  const machine = await billedMachine(first)
  await reaches(first, machine.id, 'connected')
  const on = `fake@${machine.id}`
  await first.backends.runOn('fake-video', on, OWNER)
  const init = join(dir, `${machine.id}.png`)
  const data = new Uint8Array(64 * 64 * 4).fill(cut === 'upload' ? 94 : 93)
  await writeFile(init, await codec.encode({ width: 64, height: 64, data }))
  const clip: Job = { ...video(), inputs: [{ role: 'first', node: 'still', asset: `${'a'.repeat(64)}.png` }] }
  const put = worker.files.put.bind(worker.files)
  const upload = vi.spyOn(worker.files, 'put').mockImplementationOnce((...args) => {
    if (cut === 'upload') relay.cut()
    return put(...args)
  })
  const dispatch = worker.dispatch.bind(worker)
  const submits: unknown[] = []
  const arriving = Promise.withResolvers<() => Promise<{ job: string }>>()
  const calls = vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name === 'jobsSubmit') submits.push((args as unknown[])[2])
    if (name === 'jobsSubmit' && cut === 'late') {
      arriving.resolve(() => dispatch(name, args, ctx) as Promise<{ job: string }>)
      relay.cut()
      return
    }
    const answer = await dispatch(name, args, ctx)
    if (cut === 'receipt' && name === 'jobsSubmit') relay.cut()
    return answer
  })
  const stop = new AbortController()
  const { ran, done } = generate(first, clip, { init, serverRate: null, signal: stop.signal })
  await reaches(first, machine.id, 'lost')
  // Even if only the initial handover made it to disk, the key still identifies an accepted job.
  const state = ran.states[0]!
  const key = (state as { key: string }).key
  await first.close()
  stop.abort(new Error('应用退出'))
  await expect(done).rejects.toThrow('应用退出')
  calls.mockRestore()
  upload.mockRestore()
  relay.restore()

  const next = await client(first.folder)
  await reaches(next, machine.id, 'connected')
  let dropLookup = cut === 'receipt'
  const lookups = vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    const result = await dispatch(name, args, ctx)
    if (dropLookup && name === 'jobsList') {
      dropLookup = false
      relay.cut()
    }
    return result
  })
  const from = { index: 0, state, machine: { id: machine.id, on, collect: true } }
  const orders = () => [
    ...submits,
    ...lookups.mock.calls.flatMap(([name, args]) => (name === 'jobsSubmit' ? [(args as unknown[])[2]] : [])),
  ]
  const heard = () => lookups.mock.calls.map(([name]) => name)
  return { next, clip, from, on, init, heard, orders, key, machine, arriving: arriving.promise }
}

it('finds and cancels an order accepted after recovery had already held the clip', async () => {
  const { next, clip, from, on, orders, key, arriving } = await interruptedClip('late')
  await expect(generate(next, clip, { from, serverRate: null }).done).rejects.toBeInstanceOf(Unsubmitted)
  worker.jobs.pause()
  try {
    const { job } = await (await arriving)()
    const events = ended(job)
    await next.backends.runner(() => null).cancelMachine!(on, from.state)
    expect((await events).map((event) => event.type)).toEqual(['queued', 'cancelled'])
    expect(orders()).toEqual([key])
  } finally {
    worker.jobs.resume()
  }
})

it('collects an accepted clip by its saved key after restart and a second disconnect without uploading or submitting again', async () => {
  const { next, clip, from, heard, orders, key, machine } = await interruptedClip('receipt')
  await next.machines.settings(machine.id, { cap: { amount: 0, currency: 'CNY' } })
  const found = generate(next, clip, { from, serverRate: null })
  await reaches(next, machine.id, 'lost')
  relay.restore()
  await found.done
  expect(found.ran.made.map((made) => made.outputs[0]?.kind)).toEqual(['video'])
  expect(heard().filter((name) => name === 'jobsList').length).toBeGreaterThanOrEqual(2)
  expect(heard()).not.toContain('storeHas')
  expect(orders()).toEqual([key])
})

it('holds a restarted upload with no receipt and reprices before explicit continuation under the original key', async () => {
  const { next, clip, from, on, init, heard, orders, key } = await interruptedClip('upload')
  await expect(generate(next, clip, { from, serverRate: null }).done).rejects.toBeInstanceOf(Unsubmitted)
  expect(heard()).toContain('jobsList')
  expect(heard()).not.toContain('storeHas')
  expect(orders()).toEqual([])
  const resume = { ...from, machine: { ...from.machine, collect: false } }
  const verifyVideo = (job: Job, backend: string) => {
    if (job.inputs[0]?.asset !== clip.inputs[0]?.asset || backend !== on) throw new RunFailure('视频输入已变')
  }
  const continueAt = (limit: number) =>
    generate(next, clip, {
      init,
      from: resume,
      serverRate: null,
      verifyVideo,
      agreed: async (_, check) => {
        const quote = await check(clip.recipe)
        if (!quote.cost || quote.cost.amount > limit) throw new RunFailure('视频价格已变')
      },
    })
  const { id } = from.machine
  await next.machines.settings(id, { cap: { amount: 0, currency: 'CNY' } })
  await expect(continueAt(1).done).rejects.toMatchObject({
    message: '机房 已到花费上限（¥0.00）',
    fixes: [{ label: '提高上限', action: { kind: 'machineCard', machine: id } }],
  })
  expect(orders()).toEqual([])
  await next.machines.settings(id, { cap: null })
  await expect(continueAt(0).done).rejects.toThrow('视频价格已变')
  expect(orders()).toEqual([])
  const confirmed = continueAt(1)
  await confirmed.done
  expect(confirmed.ran.made[0]?.outputs[0]?.kind).toBe('video')
  expect(orders()).toEqual([key])
})

it('waits to submit while the connection went during an upload, then submits and runs', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const init = join(dir, 'upload.png')
  await writeFile(init, await codec.encode({ width: 64, height: 64, data: new Uint8Array(64 * 64 * 4).fill(37) }))
  const files = worker.files
  if (!files) throw new Error('the worker has no file store')
  const put = files.put.bind(files)
  vi.spyOn(files, 'put').mockImplementationOnce((...args) => {
    relay.cut()
    return put(...args)
  })
  const { ran, done } = generate(c, job(2, init), { init })
  await reaches(c, machine.id, 'lost')
  relay.restore()
  await done
  expect(ran.phases).toContain(AWAY_SUBMITTING)
  expect(ran.made).toHaveLength(1)
})

it('cancels an accepted order by its saved key through the GPU runner before receipt collection gets a turn', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  const machine = await added(first)
  const jobs = firstSubmitAnswerLost()
  const stop = new AbortController()
  const { ran, done } = generate(first, job(400), { signal: stop.signal })
  await reaches(first, machine.id, 'lost')
  const events = ended(jobs[0]!)
  await first.close()
  stop.abort(new Error('应用退出'))
  await expect(done).rejects.toThrow('应用退出')
  relay.restore()
  const next = await client(first.folder)
  await reaches(next, machine.id, 'connected')
  const runner = gpuRunner(
    next.backends.runner(() => null),
    {
      model: () => ({ cloud: false }),
      settings: () => [],
      gpu: () => ({ pressure: 'ok', devices: [], holders: [], others: [] }),
    },
  )
  await runner.cancelMachine!(`fake@${machine.id}`, ran.states[0]!)
  expect((await events).at(-1)?.type).toBe('cancelled')
  expect((await ended(jobs[0]!)).at(-1)?.type).toBe('acked')
  expect(jobs).toHaveLength(1)
})

it('cancels the job made by a submit whose answer was lost when the run is cancelled while it waits to submit again', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const jobs = firstSubmitAnswerLost()
  const stop = new AbortController()
  const { ran, done } = generate(c, job(400), { signal: stop.signal })
  await reaches(c, machine.id, 'lost')
  await vi.waitFor(() => expect(ran.phases).toContain(AWAY_SUBMITTING), WAIT)
  const events = ended(jobs[0] ?? '')
  stop.abort(new Error('取消'))
  await expect(done).rejects.toThrow('取消')
  relay.restore()
  expect((await events).at(-1)?.type).toBe('cancelled')
  expect(jobs).toHaveLength(1)
})

it('picks a run up after the client restarts before the answer to its submit came, getting the job its key made', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  const machine = await added(first)
  const jobs = firstSubmitAnswerLost()
  const stop = new AbortController()
  const { ran, done } = generate(first, job(2), { signal: stop.signal })
  await reaches(first, machine.id, 'lost')
  const [keyed] = ran.states
  await first.close()
  stop.abort(new Error('应用退出'))
  await expect(done).rejects.toThrow('应用退出')
  relay.restore()

  const picked = generate(await client(first.folder), job(2), { from: { index: 0, state: keyed } })
  await picked.done
  expect(picked.ran.made).toHaveLength(1)
  expect(new Set(jobs)).toEqual(new Set([jobOf(await picked.ran.handed)]))
})

it('tells pages a connected machine with its engine, GPU, disk and models', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  await vi.waitFor(() => expect(c.told()?.machines[0]?.state).toEqual({ state: 'connected' }), WAIT)
  const told = c.told()?.machines[0]
  expect(told).toMatchObject({ id: machine.id, name: '机房', engines: [{ id: `fake@${machine.id}`, name: '演示引擎', ready: true }] })
  expect(told?.gpus).toEqual(expect.any(Array))
  expect(told?.disk?.size).toBeGreaterThanOrEqual(told?.disk?.free ?? Infinity)
  expect(told?.models).toEqual(expect.any(Number))
})

it('tells pages how often a lost connection was tried again and when it is tried next', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  relay.cut()
  await vi.waitFor(() => {
    const state = c.told()?.machines[0]?.state
    expect(state).toMatchObject({ state: 'lost', retries: expect.any(Number), retryAt: expect.any(Number) })
    expect(state?.state === 'lost' && state.retries).toBeGreaterThan(0)
  }, WAIT)
  // While it is away, its engine is offered as not ready, as last heard.
  expect(c.told()?.machines[0]?.engines).toEqual([expect.objectContaining({ id: `fake@${machine.id}`, ready: false })])
  relay.restore()
  await vi.waitFor(() => expect(c.told()?.machines[0]?.state).toEqual({ state: 'connected' }), WAIT)
})

it('tells pages no machine once the preference is turned off', async () => {
  relay = await startRelay(server.port)
  let on = true
  const c = await client(undefined, () => on)
  await added(c)
  on = false
  await c.machines.sync()
  await vi.waitFor(() => expect(c.told()?.machines).toEqual([]), WAIT)
})

it.each(['machine', 'server'])('keeps an unconfirmed %s cancellation across restart until the worker can record it', async (where) => {
  const account = { id: 'cass', name: '甲' }
  const first = where === 'server' ? await onServer([account.id]) : await client()
  if (where === 'machine') {
    relay = await startRelay(server.port)
    await added(first)
  }
  const { id } = first.machines.list()[0]!
  const { transport } = first.machines.machine(id).record
  if (transport.kind !== 'direct') throw new Error('Expected a direct worker')
  const reopen = () => client(first.folder, () => true, where === 'server' ? transport : undefined)
  let refuse = 'jobsCancel'
  const dispatch = worker.dispatch.bind(worker)
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name === refuse) throw new KernelError('unavailable', 'private /worker/jobs/order.jsonl')
    return dispatch(name, args, ctx)
  })
  worker.jobs.pause()
  try {
    const stop = new AbortController()
    const { ran, done } = generate(first, job(1), { account, signal: stop.signal })
    const remote = jobOf(await ran.handed)
    stop.abort(new Error('取消'))
    await expect(done).rejects.toThrow('取消')
    await vi.waitFor(() => expect(first.warnings).toContainEqual(expect.stringContaining('尚未确认取消')), WAIT)
    expect(first.warnings.join('')).not.toMatch(/private|worker\/jobs|order\.jsonl/)
    const pending = [{ op: 'cancel', job: remote }]
    expect(first.machines.machine(id).record.pending).toEqual(pending)
    await first.close()
    const files = await readdir(first.folder)
    expect(files.includes('machines.json')).toBe(where === 'machine')
    expect(files.includes('worker-pending.json')).toBe(where === 'server')
    const saved =
      where === 'server'
        ? (JSON.parse(await readFile(join(first.folder, 'worker-pending.json'), 'utf8')) as unknown)
        : (JSON.parse(await readFile(join(first.folder, 'machines.json'), 'utf8')) as { machines: MachineRecord[] }).machines[0]?.pending
    expect(saved).toEqual(pending)

    const next = await reopen()
    await reaches(next, id, 'connected')
    expect(next.machines.machine(id).record.pending).toEqual(pending)
    expect(next.warnings).toContainEqual(expect.stringContaining('尚未确认取消'))
    expect(worker.jobs.list({ client: 'owner', admin: true }).queue).toContainEqual(
      expect.objectContaining({ id: remote, state: 'queued' }),
    )
    refuse = 'jobsAck'
    await next.machines.connect(id)
    await vi.waitFor(() => expect(next.machines.machine(id).record.pending).toEqual([{ op: 'ack', job: remote }]), WAIT)
    expect((await ended(remote)).at(-1)?.type).toBe('cancelled')
    await next.close()

    // Only the acknowledgement is left. A second cancellation would still be refused.
    refuse = 'jobsCancel'
    const last = await reopen()
    await reaches(last, id, 'connected')
    expect(last.machines.machine(id).record.pending).toEqual([])
    expect((await ended(remote)).map((event) => event.type)).toEqual(['queued', 'cancelled', 'acked'])
    await last.close()
    expect(await readdir(first.folder)).not.toContain('worker-pending.json')
  } finally {
    worker.jobs.resume()
  }
})

it('does not acknowledge a result that finished before the cancellation reached the worker', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const { id } = await added(c)
  const storing = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const { ran, done } = generate(c, job(1), {
    made: () => {
      storing.resolve()
      return release.promise
    },
  })
  const state = await ran.handed
  await storing.promise
  try {
    await c.machines.machine(id).calls.cancelMachine!(state)
    expect(await listed(state)).toBe('done')
  } finally {
    release.resolve()
    await done
  }
  expect(await listed(state)).toBeUndefined()
})

it('sends a cancel made while the connection was gone first once it is back', async () => {
  relay = await startRelay(server.port)
  const c = await client()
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

it('sends a cancel made while the machine is asked how it stands, before it counts as connected', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const stop = new AbortController()
  const { ran, done } = generate(c, job(400), { signal: stop.signal })
  const events = ended(jobOf(await ran.handed))
  const dispatch = worker.dispatch.bind(worker)
  const asked = Promise.withResolvers<void>()
  const answer = Promise.withResolvers<void>()
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name === 'workerState') {
      asked.resolve()
      await answer.promise
    }
    return dispatch(name, args, ctx)
  })
  await c.machines.connect(machine.id)
  await asked.promise
  stop.abort(new Error('取消'))
  await expect(done).rejects.toThrow('取消')
  answer.resolve()
  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('sends a cancel again whose answer went as the person connected the machine anew', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const stop = new AbortController()
  const { ran, done } = generate(c, job(400), { signal: stop.signal })
  const events = ended(jobOf(await ran.handed))
  const dispatch = worker.dispatch.bind(worker)
  const asked = Promise.withResolvers<void>()
  let cancels = 0
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    if (name !== 'jobsCancel' || ++cancels > 1) return dispatch(name, args, ctx)
    asked.resolve()
    return new Promise(() => undefined)
  })
  stop.abort(new Error('取消'))
  await expect(done).rejects.toThrow('取消')
  await asked.promise
  await c.machines.connect(machine.id)
  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('picks a run up after the client restarts, with the machine it was handed to', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  await added(first)
  const stop = new AbortController()
  const { ran, done } = generate(first, job(30), { signal: stop.signal })
  const handed = await ran.handed
  await first.close()
  // The kernel stops its runs as it stops; they are kept, and their jobs go on.
  stop.abort(new Error('应用退出'))
  await expect(done).rejects.toThrow('应用退出')

  const again = await client(first.folder)
  const picked = generate(again, job(30), { from: { index: 0, state: handed } })
  await picked.done
  expect(picked.ran.made).toHaveLength(1)
  expect(await listed(handed)).toBeUndefined()
})

it('runs elsewhere at once while a machine it knows is not connected', async () => {
  relay = await startRelay(server.port)
  const first = await client()
  const machine = await added(first)
  await first.close()
  relay.cut()

  const again = await client(first.folder)
  const local = { ...job(1), recipe: { ...job(1).recipe, model: 'local-model', tier: 'high' } }
  const { ran, done } = generate(again, local)
  await done
  expect(ran.made).toHaveLength(1)
  const info = again.backends.info(OWNER)
  expect(info.starting).toBeUndefined()
  expect(info.backends.find((b) => b.id === `fake@${machine.id}`)).toMatchObject({
    ready: false,
    problem: expect.any(String),
    machineOffline: true,
  })
  relay.restore()
  await reaches(again, machine.id, 'connected')
  expect(again.backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)?.machineOffline).toBeUndefined()
})

/** Whether `c` would move a task onto the machine. */
const taskMoves = async (c: Client) => {
  const recipe = { ...job(1).recipe, model: 'local-model', tier: 'high' }
  return (await c.backends.checkTask({ task: 'remove-background', recipe, width: 64, height: 64 })).ok
}
/** Whether a picture of the model only the machine offers runs there, after the person chose it there with `choose`. */
const pictureRuns = (choose: boolean) => async (c: Client, machine: string) => {
  if (choose) await c.backends.runOn(MODEL, `fake@${machine}`, OWNER)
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
  const c = await client()
  const machine = await added(c, billed)
  expect(await runs(c, machine.id)).toBe(ok)
})

it('cancels a task’s job as the kernel stops, and leaves a picture’s running for the next start', async () => {
  relay = await startRelay(server.port)
  const first = await client()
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
    const { jobs } = (await worker.dispatch('jobsList', [], {})) as JobList
    taskJob = jobs.find((j) => j.job !== pictureJob && j.status === 'queued')?.job
    expect(taskJob).toBeDefined()
  }, WAIT)
  const cancelled = ended(taskJob ?? '')

  await first.close()
  stop.abort(new Error('应用退出'))
  await Promise.all([expect(task).rejects.toThrow('应用退出'), expect(picture.done).rejects.toThrow('应用退出')])
  // The cancel waits in the machine's file for the next start, which sends it first. It names the job,
  // or only the key it was submitted under when the kernel stopped before the worker's answer came: the next start
  // finds the job by that key, which the cancelled event below shows.
  await vi.waitFor(async () => expect(await readFile(join(first.folder, 'machines.json'), 'utf8')).toMatch(/"op":\s*"cancel"/), WAIT)
  await client(first.folder)

  expect((await cancelled).at(-1)?.type).toBe('cancelled')
  expect(await listed({ job: pictureJob })).toBe('running')
})

it('cancels the job of a run ended by turning machines off while disconnected, once they are on and connected again', async () => {
  relay = await startRelay(server.port)
  let on = true
  const c = await client(undefined, () => on)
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
  await writeFile(join(folder, 'machines.json'), JSON.stringify({ machines: [old] }))

  const c = await client(folder)

  await reaches(c, old.id, 'connected')
  expect(await readFile(join(folder, 'machines.json'), 'utf8')).not.toContain(TOKEN)
  expect(vaults.get(folder)).toEqual({ [old.id]: TOKEN })
  await c.close()
  // Read back from the vault at the next start.
  await reaches(await client(folder), old.id, 'connected')
})

it('removes a machine only after cancelling its sole accepted job even when its submit receipt has not arrived', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const accepted = Promise.withResolvers<string>()
  const receipt = Promise.withResolvers<void>()
  const dispatch = worker.dispatch.bind(worker)
  vi.spyOn(worker, 'dispatch').mockImplementation(async (name, args, ctx) => {
    const answer = await dispatch(name, args, ctx)
    if (name === 'jobsSubmit') {
      accepted.resolve((answer as { job: string }).job)
      await receipt.promise
    }
    return answer
  })
  const { done } = generate(c, job(400))
  const ending = expect(done).rejects.toThrow('远程机器已移除')
  try {
    const events = ended(await accepted.promise)
    await c.machines.remove(machine.id)
    expect((await events).at(-1)?.type).toBe('cancelled')
  } finally {
    receipt.resolve()
  }
  await ending
})

it('keeps the cancellation key when a machine loses the submission reply and is removed while offline', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const jobs = firstSubmitAnswerLost()
  const { done } = generate(c, job(400))
  await reaches(c, machine.id, 'lost')
  const events = ended(jobs[0]!)
  const ending = expect(done).rejects.toThrow('尚未确认在途任务已取消')
  await expect(c.machines.remove(machine.id)).rejects.toThrow('请重新连接后再移除')
  await ending
  relay.restore()
  await c.machines.connect(machine.id)
  await reaches(c, machine.id, 'connected')
  expect((await events).at(-1)?.type).toBe('cancelled')
  await c.machines.remove(machine.id)
  expect(c.machines.list()).toEqual([])
})

it('ends a run and cancels its job when its machine is removed', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const { ran, done } = generate(c, job(400))
  const events = ended(jobOf(await ran.handed))
  const ending = expect(done).rejects.toThrow('远程机器已移除')
  await c.machines.remove(machine.id)
  await ending
  expect((await events).at(-1)?.type).toBe('cancelled')
})

it('keeps an offline machine until its known job can be cancelled before removal', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const { ran, done } = generate(c, job(400))
  const remote = jobOf(await ran.handed)
  const events = ended(remote)
  relay.cut()
  await reaches(c, machine.id, 'lost')
  const ending = expect(done).rejects.toThrow('尚未确认在途任务已取消')
  await expect(c.machines.remove(machine.id)).rejects.toThrow('请重新连接后再移除')
  await ending
  expect(c.machines.machine(machine.id).record.pending).toContainEqual({ op: 'cancel', job: remote })
  relay.restore()
  await c.machines.connect(machine.id)
  await reaches(c, machine.id, 'connected')
  expect((await events).at(-1)?.type).toBe('cancelled')
  await c.machines.remove(machine.id)
  expect(c.machines.list()).toEqual([])
})

type Liar = Awaited<ReturnType<typeof lyingWorker>>

/**
 * A worker that offers backend `fake`, and `escape`, whose plugin id is a path; any job of its makes `outputs`, having
 * held the GPU `gpuSeconds`. A test may change its `answers`, and `send` it an event.
 */
async function lyingWorker(
  outputs: unknown[],
  gpuSeconds = 1,
  terminal?: Record<string, unknown>,
): Promise<{
  url: string
  fetched: string[]
  /** The calls made to it, in order. */
  calls: string[]
  /** A call answered only once its promise is settled. */
  hold: Record<string, Promise<void>>
  /** The events of its job while that goes on; with none, it is done at once. */
  going: unknown[]
  answers: Record<string, unknown>
  send(type: string, data: unknown): void
  close(): Promise<void>
}> {
  const bytes = Buffer.from('not what it seems')
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  const fetched: string[] = []
  const calls: string[] = []
  const hold: Record<string, Promise<void>> = {}
  const going: unknown[] = []
  const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
  const backend = (id: string, plugin: string) => ({ id, name: id, plugin, ready: true, offers })
  const answers: Record<string, unknown> = {
    '/rpc/workerHello': { protocol: WORKER_PROTOCOL, version: '1.2.3', gpus: [], free: 0, size: 0, bootedAt: 0, now: Date.now() },
    '/rpc/workerState': {
      backend: {
        backends: [backend('fake', 'picreation.fake'), backend('escape', '../../outside')],
        models: [{ id: MODEL, name: '模型', tiers: ['turbo'], capabilities: ['text-to-image'], backend: 'fake' }],
        runsOn: {},
      },
      plugins: { plugins: [] },
      models: { models: [], folders: [], found: [], busy: false },
      downloads: { downloads: [], net: DEFAULT_NET, upstreams: [] },
      gpu: { devices: [], holders: [], others: [], pressure: 'ok' },
      idle: { since: 0, shutdownAt: null },
    },
    '/rpc/idleSettings': null,
    '/rpc/idleShutdown': null,
    '/rpc/saveNetSettings': null,
    '/rpc/storeHas': [],
    '/rpc/jobsSubmit': { job: 'j-0000000000000000' },
    '/rpc/jobsAck': null,
  }
  const streams = new Set<ServerResponse>()
  const http = createHttpServer((req, res) => {
    req.resume()
    const url = req.url ?? ''
    if (url.startsWith('/rpc/')) calls.push(url)
    if (url in answers) {
      const answer = () => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answers[url]))
      const held = hold[url]
      return held ? void held.then(answer) : answer()
    }
    if (url === '/events') {
      streams.add(res.writeHead(200, { 'content-type': 'text/event-stream' }))
      res.on('close', () => streams.delete(res))
      return res.write(':\n\n')
    }
    if (url.startsWith('/jobs/j-0000000000000000/events')) {
      if (going.length) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        return res.write(going.map((event) => `event: job\ndata: ${JSON.stringify(event)}\n\n`).join(''))
      }
      const done = {
        seq: 0,
        at: 0,
        type: 'done',
        outputs: outputs.map((o) => ({ ...(o as object), sha256, size: bytes.length })),
        gpuSeconds,
        ...terminal,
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
    calls,
    hold,
    going,
    answers,
    send: (type, data) => {
      for (const res of streams) res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`)
    },
    close: () => {
      http.closeAllConnections()
      return new Promise((resolve) => http.close(() => resolve()))
    },
  }
}

it.each([
  ['out_of_memory', 'out_of_memory'],
  ['new_worker_code', 'engine_error'],
])('keeps a worker failure with category %s readable without local GPU fixes', async (code, expected) => {
  const c = await client()
  const liar = await lyingWorker([], 1, { seq: 0, at: 0, type: 'failed', reason: '显存不足', code, detail: 'CUDA oom', gpuSeconds: 1 })
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    const error = await generate(c, job(1)).done.catch((error: unknown) => error)
    expect(error).toBeInstanceOf(RunFailure)
    expect(error).toMatchObject({ message: '显存不足', code: expected, detail: 'CUDA oom', fixes: [] })
  } finally {
    await liar.close()
  }
})

it('hands on what a picture made on a machine did not follow of its request', async () => {
  const c = await client()
  const liar = await lyingWorker([{ kind: 'image', mime: 'image/png', width: 64, height: 64, index: 0 }], 1, {
    note: 'ControlNet 没有生效',
  })
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    const { ran, done } = generate(c, job(1))
    await done
    expect(ran.made).toMatchObject([{ note: 'ControlNet 没有生效' }])
  } finally {
    await liar.close()
  }
})

it('never fetches a worker’s model file as picture output', async () => {
  const c = await client()
  const liar = await lyingWorker([{ kind: 'image', mime: 'model/gltf-binary', width: 64, height: 64, index: 0 }])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    await expect(generate(c, job(1)).done).rejects.toThrow('远程机器发来的消息不对')
    expect(liar.fetched).toEqual([])
  } finally {
    await liar.close()
  }
})

it('refuses what a worker made under a path of its own, writing nothing anywhere', async () => {
  const c = await client()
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

it('publishes a refreshed catalogue before events arrive without rolling back a newer hash from the stream', async () => {
  const c = await client()
  const source = await lyingWorker([])
  relay = await startRelay(Number(new URL(source.url).port))
  try {
    const machine = await added(c)
    const here = `fake@${machine.id}`
    const listed = () => c.backends.info(OWNER).models.filter((m) => m.backend === here)
    const state = source.answers['/rpc/workerState'] as { backend: BackendInfo }
    source.answers['/rpc/rescanModels'] = null
    source.answers['/rpc/workerState'] = { ...state, backend: { ...state.backend, models: [], revision: 2 } }
    const refresh = () => c.machines.machine(machine.id).refreshModels([], new AbortController().signal)
    await refresh()
    expect(listed()).toEqual([])
    const id = `sha256:${'a'.repeat(64)}`
    source.send('backend', { ...state.backend, models: [{ ...state.backend.models[0], id }], revision: 3 })
    await vi.waitFor(() => expect(listed()).toMatchObject([{ id }]), WAIT)
    await refresh()
    expect(listed()).toMatchObject([{ id }])
  } finally {
    await source.close()
  }
})

it('ends a catalogue wait when the worker disconnects instead of following another connection', async () => {
  const c = await client()
  const source = await lyingWorker([])
  relay = await startRelay(Number(new URL(source.url).port))
  try {
    const machine = c.machines.machine((await added(c)).id)
    const waiting = expect(machine.catalogueChanged(new AbortController().signal)).rejects.toThrow(/断开/)
    await machine.stop()
    await waiting
  } finally {
    await source.close()
  }
})

it('offers no backend of a worker whose plugin id is a path', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await added(c)
    expect(c.backends.info(OWNER).backends.map((b) => b.id)).not.toContain(`escape@${machine.id}`)
  } finally {
    await liar.close()
  }
})

// The server's worker is a machine too, and its owner's cards read its engines as offered here: 启动中 and the words.
it.each([
  ['busy starting', { busy: '正在启动引擎' }, '正在启动引擎'],
  // As a worker tells one it has no catalog of yet: with its word for that as a problem (`Backends.info`).
  ['that has not reported yet', { problem: '引擎启动中', starting: true }, '引擎启动中'],
])('offers a worker’s engine %s as starting, saying what it is busy with', async (_, how, words) => {
  const c = await client()
  const liar = await lyingWorker([])
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    const machine = await added(c)
    const offers = { vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }
    const library = { items: [{ id: 'engine:v1', kind: 'engine', name: 'v1', state: 'installed' }] }
    const engine = { id: 'fake', name: 'fake', plugin: 'picreation.fake', ready: false, offers, library, ...how }
    liar.send('backend', { backends: [engine], models: [], runsOn: {} })
    const offered = () => c.backends.info(OWNER).backends.find((b) => b.id === `fake@${machine.id}`)
    await vi.waitFor(() => expect(offered()?.ready).toBe(false), WAIT)
    const b = offered()
    expect(b && { state: engineState(b), busy: b.busy }).toEqual({ state: 'starting', busy: words })
  } finally {
    await liar.close()
  }
})

it('says that a worker’s engine is starting when a check of a run there finds it so', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  liar.answers['/rpc/backendCheck'] = { ok: false, reason: '正在加载模型', starting: true }
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    const failure = await c.backends.check(job(2), () => null).catch((error: unknown) => error)
    expect(failure).toBeInstanceOf(Starting)
    expect(failure).toHaveProperty('message', '正在加载模型')
  } finally {
    await liar.close()
  }
})

/** A LoRA file the worker's library knows as one, its bytes told apart by `n`. */
function lora(n: number): Buffer {
  const tensors = Buffer.from(JSON.stringify({ 'lora_unet_down.weight': { dtype: 'U8', shape: [1], data_offsets: [0, 1] } }))
  const length = Buffer.alloc(8)
  length.writeBigUInt64LE(BigInt(tensors.length))
  return Buffer.concat([length, tensors, Buffer.from([n])])
}

/**
 * Puts a model file in the worker's library and resolves with its hash once client `c` heard machine `machine` holds
 * it; `forget` takes it out of the library again.
 */
async function holding(c: Client, machine: string): Promise<{ sha256: string; forget(): Promise<void> }> {
  const bytes = lora(0)
  const file = join(dir, 'worker-models', 'film.safetensors')
  await mkdir(join(file, '..'), { recursive: true })
  await writeFile(file, bytes)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  await worker.dispatch('importModels', [[file]], {})
  await vi.waitFor(() => expect(c.held.get(machine)).toContainEqual(expect.objectContaining({ sha256, present: true })), WAIT)
  return { sha256, forget: () => worker.dispatch('forgetModels', [file], {}).then(() => undefined) }
}

it('hears the models the worker’s library has hashed, without the paths they have there', async () => {
  relay = await startRelay(server.port)
  const c = await client()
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
  const c = await client()
  const machine = await added(c)
  const { sha256, forget } = await holding(c, machine.id)
  await forget()
  await vi.waitFor(() => expect(c.held.get(machine.id)).toEqual([expect.objectContaining({ sha256, present: false })]), WAIT)
})

it('takes what a machine holds out of the model library when the machine is removed', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const { forget } = await holding(c, machine.id)
  try {
    await c.machines.remove(machine.id)
    expect(c.held.has(machine.id)).toBe(false)
  } finally {
    await forget()
  }
})

it('runs the pictures of a second computer on the machine beside the first one’s', async () => {
  relay = await startRelay(server.port)
  const a = await client()
  await added(a)
  const b = await client()
  const machine = await b.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
  await reaches(b, machine.id, 'connected')

  const [first, second] = [generate(a, job(2)), generate(b, job(2))]
  await Promise.all([first.done, second.done])
  expect(a.machines.list()[0]?.state).toEqual({ state: 'connected' })
})

it('refuses to change how a machine is reached while a job of another computer’s runs there, staying connected', async () => {
  relay = await startRelay(server.port)
  const a = await client()
  await added(a)
  const b = await client()
  const machine = await b.machines.add({ name: '机房', transport: { kind: 'direct', url: relay.url, token: TOKEN }, billed: false })
  await reaches(b, machine.id, 'connected')
  const cancel = new AbortController()
  const { ran, done } = generate(a, job(400), { signal: cancel.signal })
  await ran.handed
  const change = vi.fn(async () => ({ kind: 'direct' as const, url: relay.url, token: TOKEN }))

  await expect(b.machines.machine(machine.id).rework(change)).rejects.toMatchObject({ code: 'conflict' })
  expect(change).not.toHaveBeenCalled()
  expect(b.machines.list()[0]?.state).toEqual({ state: 'connected' })
  cancel.abort()
  await done.catch(() => undefined)
})

it('connects a machine again as it was reached when changing that fails, disconnected meanwhile', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  let meanwhile: unknown

  await expect(
    c.machines.machine(machine.id).rework(async () => {
      meanwhile = c.machines.list()[0]?.state
      throw new Error('the server did not start')
    }),
  ).rejects.toThrow('the server did not start')

  expect(meanwhile).toEqual({ state: 'disconnected' })
  await reaches(c, machine.id, 'connected')
  expect(c.machines.list()[0]?.transport).toEqual({ kind: 'direct', url: relay.url })
})

/** A web server of model files by path; any other path answers slowly, a byte at a time, so its download stays under way. */
async function fileServer(files: Record<string, Buffer>) {
  const gets: { path: string; authorization?: string }[] = []
  const http = createHttpServer((req, res) => {
    const path = req.url ?? ''
    const bytes = files[path]
    if (req.method === 'GET') gets.push({ path, ...(req.headers.authorization ? { authorization: req.headers.authorization } : {}) })
    if (bytes) return res.writeHead(200, { 'content-length': bytes.length }).end(bytes)
    res.writeHead(200, { 'content-length': 1_000_000 })
    if (req.method === 'GET') res.write('x')
    else res.end()
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(http.address() as { port: number }).port}`,
    gets,
    close: () => {
      http.closeAllConnections()
      return new Promise<void>((resolve) => http.close(() => resolve()))
    },
  }
}

/** Model `n` of a client's library, the file `lora(n)`, from where `source` says. */
function entry(n: number, source: LibraryEntry['source'], extra: Partial<LibraryEntry> = {}): LibraryEntry {
  const bytes = lora(n)
  const sha256 = createHash('sha256').update(bytes).digest('hex')
  return {
    id: `sha256:${sha256}`,
    sha256,
    copies: [],
    kind: 'lora',
    format: 'safetensors',
    size: bytes.length,
    modified: 0,
    downloaded: true,
    source,
    card: { name: `Film ${n}` },
    ...extra,
  }
}

/** The downloads of machine `machine` as client `c` lists them. */
const downloadsOn = (c: Client, machine: string) => c.machines.downloads().filter((d) => d.machine === machine)

it.each([
  ['lists it on the machine once its bytes match its hash', 1, lora(1), 'done'],
  ['fails it when the bytes served are not the model', 2, lora(102), 'failed'],
])('has a machine download a model from where it came from through its own queue, and %s', async (_, n, served, state) => {
  relay = await startRelay(server.port)
  const files = await fileServer({ [`/m${n}.safetensors`]: served })
  try {
    const c = await client()
    const machine = await added(c)
    const model = entry(n, { url: `${files.url}/m${n}.safetensors` })
    c.library.push(model)
    const id = await c.models.download(machine.id, model.id, OWNER_ACCOUNT)
    await vi.waitFor(() => expect(downloadsOn(c, machine.id).find((d) => d.id === id)?.state).toBe(state), WAIT)
    // What the client lists of it says nothing of where it is on the worker.
    expect(downloadsOn(c, machine.id).find((d) => d.id === id)).not.toHaveProperty('path')
    const held = () => c.held.get(machine.id)?.some((m) => m.sha256 === model.sha256 && m.present) ?? false
    await vi.waitFor(() => expect(held()).toBe(state === 'done'), WAIT)
  } finally {
    await files.close()
  }
})

it.each([
  ['download', 3, (url: string) => ({ url })],
  ['upload', 4, () => ({})],
] as const)('refuses to %s a model that would not fit the machine’s disk, before anything is sent or asked', async (how, n, source) => {
  relay = await startRelay(server.port)
  const files = await fileServer({})
  try {
    const c = await client()
    const machine = await added(c)
    const file = join(c.folder, `film${n}.safetensors`)
    await writeFile(file, lora(n))
    const model = entry(n, source(`${files.url}/m${n}.safetensors`), { path: file, size: 2 ** 60 })
    c.library.push(model)
    const asked =
      how === 'download' ? c.models.download(machine.id, model.id, OWNER_ACCOUNT) : c.models.upload(machine.id, model.id, 'owner')
    await expect(asked).rejects.toMatchObject({
      code: 'refused',
      message: expect.stringContaining('磁盘空间不够'),
    })
    expect([files.gets, c.asked]).toEqual([[], []])
    expect(await worker.dispatch('storeHas', [[model.sha256]], {})).toEqual([])
  } finally {
    await files.close()
  }
})

it('a transfer uses the quoted connection, does not ask as a person, and never gives standing permission for a login', async () => {
  relay = await startRelay(server.port)
  const files = await fileServer({ '/model.safetensors': lora(81) })
  try {
    const c = await client()
    c.refuse = true
    const { id } = await billedMachine(c, { idleMinutes: 10 })
    const on = c.machines.machine(id)
    const { price, connect } = on.connection()
    expect(await price?.estimate()).toEqual([{ amount: 1.2, currency: 'CNY' }])
    const model = entry(81, { url: `${files.url}/model.safetensors`, siteId: 'hub' })
    const path = join(c.folder, 'other.safetensors')
    await writeFile(path, lora(82))
    const other = entry(82, {}, { path })
    c.library.push(model, other)
    const { signal } = new AbortController()
    const download = await c.models.download(id, model.id, OWNER_ACCOUNT, { signal, connect, model: model.id })
    await vi.waitFor(() => expect(downloadsOn(c, id).find((d) => d.id === download)?.state).toBe('done'), WAIT)
    expect(files.gets[0]?.authorization).toBe('Bearer hub-token')
    expect(on.login('hub')).toBeUndefined()
    const upload = await c.models.upload(id, other.id, 'owner', { signal, connect, model: other.id })
    await vi.waitFor(() => expect(downloadsOn(c, id).find((d) => d.id === upload)?.state).toBe('done'), WAIT)
    expect(c.asked).toEqual([])
    expect(c.weighed).toEqual([[{ amount: 1.2, currency: 'CNY' }]])
  } finally {
    await files.close()
  }
})

it('an approval for a transfer does not start a connection stopped or repriced since', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  c.refuse = true
  const { id } = await billedMachine(c)
  const on = c.machines.machine(id)
  const quoted = on.connection()
  await c.machines.settings(id, { idleMinutes: 45 })
  expect(() => quoted.connect(on)).toThrow()
  const again = on.connection()
  await c.machines.disconnect(id)
  expect(() => again.connect(on)).toThrow()
  expect(on.info().state).toEqual({ state: 'disconnected' })
})
it.each([
  ['sends it once the person agreed', 'accept', 'Bearer hub-token'],
  ['downloads without it once the person said no', 'decline', undefined],
] as const)('asks once per machine before sending a site’s login there, and %s', async (_, action, authorization) => {
  relay = await startRelay(server.port)
  const [first, second] = action === 'accept' ? [5, 6] : [7, 8]
  const files = await fileServer({ [`/m${first}.safetensors`]: lora(first), [`/m${second}.safetensors`]: lora(second) })
  try {
    const c = await client()
    c.answer = action === 'accept' ? { action, values: {} } : { action }
    const machine = await added(c)
    for (const n of [first, second]) {
      const model = entry(n, { url: `${files.url}/m${n}.safetensors`, siteId: 'hub' })
      c.library.push(model)
      const id = await c.models.download(machine.id, model.id, OWNER_ACCOUNT)
      await vi.waitFor(() => expect(downloadsOn(c, machine.id).find((d) => d.id === id)?.state).toBe('done'), WAIT)
    }
    expect(c.asked.map((a) => a.title)).toEqual(['把 Hub 的登录凭据发给 机房？'])
    expect(new Set(files.gets.map((g) => g.authorization))).toEqual(new Set([authorization]))
  } finally {
    await files.close()
  }
})

it('pauses and cancels a machine’s download on its worker, and leaves a download it does not have to this machine', async () => {
  relay = await startRelay(server.port)
  const files = await fileServer({})
  try {
    const c = await client()
    const machine = await added(c)
    const model = entry(9, { url: `${files.url}/slow.safetensors` }, { size: 1_000_000 })
    c.library.push(model)
    const id = (await c.models.download(machine.id, model.id, OWNER_ACCOUNT)) ?? ''
    const state = () => downloadsOn(c, machine.id).find((d) => d.id === id)?.state
    await vi.waitFor(() => expect(state()).toBe('running'), WAIT)
    expect(await c.machines.forward('pauseDownload', id)).toBe(true)
    await vi.waitFor(() => expect(state()).toBe('paused'), WAIT)
    expect(await c.machines.forward('cancelDownload', id)).toBe(true)
    await vi.waitFor(() => expect(state()).toBe('cancelled'), WAIT)
    expect(await c.machines.forward('cancelDownload', 'a download of this machine')).toBe(false)
  } finally {
    await files.close()
  }
})

it.each([
  ['在 机房 上下载（2.5 GB）', true],
  ['连接并下载', false],
])('refuses a run on a machine that lacks its model with one action that gets it there: %s', async (label, connected) => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const model = entry(10, { url: 'https://example.com/m10.safetensors' }, { size: 2_500_000_000 })
  c.library.push(model)
  c.backends.remember({ get: () => ({ [model.id]: `fake@${machine.id}` }), save: async () => undefined })
  if (!connected) {
    await c.machines.disconnect(machine.id)
    await reaches(c, machine.id, 'disconnected')
  }
  const base = job(1)
  const refused = await generate(c, { ...base, recipe: { ...base.recipe, model: model.id } }).done.catch((error: unknown) => error)
  expect(refused).toMatchObject({
    message: '「机房」上没有模型「Film 10」',
    fixes: [{ label, action: { kind: 'machineDownload', machine: machine.id, model: model.id, size: 2_500_000_000 } }],
  })
})

it.each([
  ['lists it on the machine once the person agreed to its size', { action: 'accept', values: {} } as const, true],
  ['sends nothing when the person said no', { action: 'decline' } as const, false],
])('uploads a model with no address to download it from: %s', async (_, answer, sent) => {
  relay = await startRelay(server.port)
  const n = sent ? 11 : 12
  const c = await client()
  c.answer = answer
  const machine = await added(c)
  const file = join(c.folder, `film${n}.safetensors`)
  await writeFile(file, lora(n))
  const model = entry(n, {}, { path: file })
  c.library.push(model)
  const outcome = await c.models.upload(machine.id, model.id, 'a').then(
    (id) => id,
    (error: unknown) => (error as { code?: string }).code,
  )
  expect(c.asked).toEqual([
    expect.objectContaining({ title: `把「Film ${n}」上传到 机房？`, account: 'a', message: expect.stringMatching(/^\d+ KB，预计/) }),
  ])
  const held = () => c.held.get(machine.id)?.some((m) => m.sha256 === model.sha256 && m.present) ?? false
  await vi.waitFor(() => expect(held()).toBe(sent), WAIT)
  expect(await worker.dispatch('storeHas', [[model.sha256]], {})).toEqual(sent ? [model.sha256] : [])
  expect(outcome === 'refused').toBe(!sent)
  // Listed with the machine's downloads by the id answered, all its bytes sent.
  const listed = downloadsOn(c, machine.id)
    .filter((d) => d.name === `Film ${n}`)
    .map((d) => [d.id, d.state, d.bytes])
  expect(listed).toEqual(sent ? [[outcome, 'done', model.size]] : [])
})

it('cancels an upload from the downloads list, and sends none twice that is still on its way', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const file = join(c.folder, 'film13.safetensors')
  await writeFile(file, lora(13))
  const model = entry(13, {}, { path: file })
  c.library.push(model)
  const stored = vi.fn(async () => undefined)
  const on = c.machines.machine(machine.id)
  const id = on.upload({ sha256: model.sha256 ?? '', file, size: model.size, name: 'Film 13' }, stored)
  expect(on.upload({ sha256: model.sha256 ?? '', file, size: model.size, name: 'Film 13' }, stored)).toBe(id)
  // Cancelled before a byte could go: nothing reaches the worker.
  expect(await c.machines.forward('cancelDownload', id)).toBe(true)
  const listed = () => downloadsOn(c, machine.id).filter((d) => d.name === 'Film 13')
  await vi.waitFor(() => expect(listed()).toEqual([expect.objectContaining({ id, state: 'cancelled' })]), WAIT)
  expect(stored).not.toHaveBeenCalled()
  expect(await worker.dispatch('storeHas', [[model.sha256]], {})).toEqual([])
})

it('keeps a cancelled upload cancelled when progress arrives late, and sends the file again under a new id', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const file = join(c.folder, 'film15.safetensors')
  const model = entry(15, {}, { path: file })
  const on = c.machines.machine(machine.id)
  let late: ((bytes: number) => void) | undefined
  vi.spyOn(on, 'put').mockImplementation((_client, _sha256, _file, _size, signal, sent) => {
    late = sent
    return new Promise((_, reject) => signal?.addEventListener('abort', () => reject(new Error('stopped'))))
  })
  const send = () => on.upload({ sha256: model.sha256 ?? '', file, size: model.size, name: 'Film 15' }, async () => undefined)
  const id = send()
  const state = () => downloadsOn(c, machine.id).find((d) => d.id === id)?.state
  await c.machines.forward('cancelDownload', id)
  await vi.waitFor(() => expect(state()).toBe('cancelled'), WAIT)
  late?.(1)
  expect(state()).toBe('cancelled')
  expect(send()).not.toBe(id)
})

it('sends an upload that failed again once it is resumed', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const file = join(c.folder, 'film14.safetensors')
  const model = entry(14, {}, { path: file })
  const on = c.machines.machine(machine.id)
  // The file is not there yet, so the first try fails.
  const id = on.upload({ sha256: model.sha256 ?? '', file, size: model.size, name: 'Film 14' }, async () => undefined)
  const state = () => downloadsOn(c, machine.id).find((d) => d.id === id)?.state
  await vi.waitFor(() => expect(state()).toBe('failed'), WAIT)
  await writeFile(file, lora(14))
  await c.machines.forward('resumeDownload', id)
  await vi.waitFor(() => expect(state()).toBe('done'), WAIT)
  expect(await worker.dispatch('storeHas', [[model.sha256]], {})).toEqual([model.sha256])
})

it.each([
  ['into the plugins’ data', { file: 'x.safetensors', into: 'data' }],
  ['outside the models folder', { file: '../../escaped.safetensors', into: 'models' }],
])('refuses a download a client asks for %s', async (_, where) => {
  const state = async () => (await worker.dispatch('workerState', [], {})) as { downloads: DownloadsState }
  const asked = worker.dispatch('downloadsStart', [{ urls: ['https://example.com/x.safetensors'], name: 'escape', ...where }], {})
  await expect(asked).rejects.toThrow()
  expect((await state()).downloads.downloads.map((d) => d.name)).not.toContain('escape')
})

it('has the worker’s downloads go through mirrors only while this machine’s do', async () => {
  relay = await startRelay(server.port)
  const mirrors = async () => ((await worker.dispatch('workerState', [], {})) as { downloads: DownloadsState }).downloads.net.mirrors
  const c = await client()
  c.mirrors = 'off'
  await added(c)
  expect(await mirrors()).toBe('off')
  c.mirrors = 'auto'
  await c.machines.mirrorsChanged()
  expect(await mirrors()).toBe('auto')
})

it.each([
  ['a changed mirror choice', (c: Client) => c.machines.mirrorsChanged()],
  ['clearing the ended downloads', (c: Client) => c.machines.clearDownloads()],
])('takes %s as done here while a connected machine stops answering', async (_, act) => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  c.mirrors = 'off'
  // Cut before the client has heard the connection go: the call goes out, and fails to reach the worker.
  relay.cut()
  expect(c.machines.list().find((m) => m.id === machine.id)?.state.state).toBe('connected')
  await expect(act(c)).resolves.toBeUndefined()
})

it('forgets a model the worker no longer lists once the machine connects again', async () => {
  relay = await startRelay(server.port)
  const c = await client()
  const machine = await added(c)
  const { sha256, forget } = await holding(c, machine.id)
  await forget()
  await vi.waitFor(() => expect(c.held.get(machine.id)).toContainEqual(expect.objectContaining({ sha256, present: false })), WAIT)
  await c.machines.disconnect(machine.id)
  await c.machines.connect(machine.id)
  await reaches(c, machine.id, 'connected')
  expect(c.held.get(machine.id)?.map((m) => m.sha256)).not.toContain(sha256)
})

it('cancels a job whose submit is answered while its machine is being removed', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  const [submitted, cancelled] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]
  Object.assign(liar.answers, { '/rpc/jobsCancel': null, '/rpc/jobsList': { jobs: [] } })
  liar.going.push({ seq: 0, at: 0, type: 'running' })
  relay = await startRelay(Number(new URL(liar.url).port))
  const calls = (name: string) => liar.calls.filter((url) => url === `/rpc/${name}`).length
  try {
    const machine = await added(c)
    const first = generate(c, job(1))
    await first.ran.handed
    liar.hold['/rpc/jobsSubmit'] = submitted.promise
    liar.hold['/rpc/jobsCancel'] = cancelled.promise
    const ending = [first, generate(c, job(1))].map(({ done }) => expect(done).rejects.toThrow('远程机器已移除'))
    await vi.waitFor(() => expect(calls('jobsSubmit')).toBe(2), WAIT)
    const removed = c.machines.remove(machine.id)
    await vi.waitFor(() => expect(calls('jobsCancel')).toBe(1), WAIT)
    submitted.resolve()
    await vi.waitFor(() => expect(calls('jobsCancel')).toBe(2), WAIT)
    cancelled.resolve()
    await removed
    await Promise.all(ending)
  } finally {
    submitted.resolve()
    cancelled.resolve()
    await liar.close()
  }
})

it('says on a run whose job the server’s owner cancelled there that the engine has not stopped, until it has', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  const stop = new AbortController()
  Object.assign(liar.answers, { '/rpc/jobsCancel': null })
  liar.going.push({ seq: 0, at: 0, type: 'running' }, { seq: 1, at: 0, type: 'progress', fraction: 0.5, phase: '采样' })
  relay = await startRelay(Number(new URL(liar.url).port))
  try {
    await added(c)
    const { ran, done } = generate(c, job(1), { signal: stop.signal })
    const ending = expect(done).rejects.toThrow('已取消')
    const says = (phase: string) => vi.waitFor(() => expect(ran.progress.at(-1)).toMatchObject({ fraction: 0.5, phase }), WAIT)
    await says('采样')
    liar.send('server', { online: true, view: { unanswered: 'gpu' } })
    await says('引擎还没有停止')
    liar.send('server', { online: true, view: {} })
    await says('采样')
    stop.abort(new Error('已取消'))
    await ending
  } finally {
    await liar.close()
  }
})

it('says on a run waiting on a machine, and on the machine, that the engine of the job ahead has not stopped, and restarts it', async () => {
  const c = await client()
  const liar = await lyingWorker([])
  const events = '/jobs/j-0000000000000000/events?from=0'
  const never = Promise.withResolvers<void>()
  Object.assign(liar.answers, { [events]: null, '/rpc/jobsCancel': null, '/rpc/jobsRestartEngine': null })
  liar.hold[events] = never.promise
  relay = await startRelay(Number(new URL(liar.url).port))
  const stop = new AbortController()
  try {
    const machine = await added(c)
    const { ran, done } = generate(c, job(1), { signal: stop.signal })
    const ending = expect(done).rejects.toThrow('已取消')
    await ran.handed
    const seen = () => [c.machines.list().find((m) => m.id === machine.id)?.unanswered, ran.progress.at(-1)?.phase]
    const news = (unanswered?: string) => liar.send('server', { online: true, view: { unanswered } })
    // The line of the processor alone holds up no picture, which waits for the GPU.
    news('processor')
    await vi.waitFor(() => expect(seen()).toEqual([true, undefined]), WAIT)
    news('gpu')
    await vi.waitFor(() => expect(seen()).toEqual([true, '前一个任务还没有停止']), WAIT)
    await c.machines.machine(machine.id).restartEngine()
    expect(liar.calls).toContain('/rpc/jobsRestartEngine')
    news()
    await vi.waitFor(() => expect(seen()).toEqual([undefined, undefined]), WAIT)
    stop.abort(new Error('已取消'))
    await ending
  } finally {
    never.resolve()
    await liar.close()
  }
})
