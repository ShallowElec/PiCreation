import { createHash, randomUUID } from 'node:crypto'
import { execFileSync, spawnSync } from 'node:child_process'
import { createReadStream } from 'node:fs'
import type * as FsPromises from 'node:fs/promises'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { homedir, tmpdir, uptime } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { crc32 } from 'node:zlib'
import type { CheckResult, Choice, ModelChoice, ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import type { ShellMessage } from './cli'
import * as disk from './diskFloor'
import { useProxy } from './download'
import { workUnderWay } from './downloadWork'
import { GatewayLink, type WorkerAsk, type WorkerLink } from './gatewayLink'
import { WorkerAdmin } from './gateway/workerAdmin'
import { serve, type Server } from './http'
import { createKernel, type Kernel, type WorkerKernel } from './kernel'
import { WorkerClient } from './machines/client'
import { agent, modern } from './mcp/testing'
import { extract } from './extract'
import { FORMAT } from './formats'
import { ownFolder, shownEvent } from './ownFolder'
import { isFor, isPersonChannel } from './personal'
import {
  CHANNELS,
  EVENTS,
  type BackendInfo,
  type BackendModel,
  type FoundRecipe,
  type PictureInfo,
  type ServerInfo,
  type Session,
} from './shared/api'
import { defaultRecipe, IMAGE, readImage, type ImageParams, type Recipe } from './shared/image'
import type { PendingAsk } from './shared/ask'
import type { FirstRunInfo } from './shared/firstRun'
import type { ModelDownloadResult, SiteOffer, SiteStep } from './shared/sites'
import type { ModelsPage, ModelsState } from './shared/models'
import { ROLES, type Principal } from './shared/auth'
import { KernelError, type CallContext } from './shared/rpc'
import { weights } from './testing'
import {
  ACCOUNT_HEADER,
  itemOffered,
  type Account,
  type ImporterRead,
  type JobEvent,
  type JobList,
  type JobRequest,
  type RequestedDownload,
  type ServerState,
  type WorkerState,
} from './shared/calls/worker'
import { API_VERSION } from '@picreation/plugin-api'
import {
  atMostEvery,
  bootedAt,
  idsKey,
  listedByWorker,
  lockWorker,
  personPlugins,
  publishWorker,
  sweepTakeovers,
  WORKER_PROTOCOL,
  workerRefusal,
} from './worker'
import { WorkerClients } from './workerClients'
import { withoutPaths } from './withoutPaths'

// A worker's machine may have no sharp that loads, so starting one must not load it; a kernel on a server reads pictures with it.
const sharp = vi.hoisted(() => ({ loaded: false }))
vi.mock('sharp', async (importOriginal) => {
  sharp.loaded = true
  return importOriginal()
})

// Lets a test hold a removal back, to run two workers' steps in a chosen order, and stand in for a write or a link.
const fs = vi.hoisted(() => ({
  beforeRm: undefined as ((path: string) => Promise<void>) | undefined,
  writeFile: undefined as
    ((write: typeof FsPromises.writeFile, ...args: Parameters<typeof FsPromises.writeFile>) => Promise<void>) | undefined,
  link: undefined as (() => Promise<void>) | undefined,
  /** Why syncing the folder at this path fails. */
  syncFails: undefined as { path: string; code: string } | undefined,
}))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await fs.beforeRm?.(String(args[0]))
      return actual.rm(...args)
    },
    writeFile: (...args: Parameters<typeof actual.writeFile>) =>
      fs.writeFile ? fs.writeFile(actual.writeFile, ...args) : actual.writeFile(...args),
    link: (...args: Parameters<typeof actual.link>) => (fs.link ? fs.link() : actual.link(...args)),
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args)
      const fails = fs.syncFails
      if (fails?.path === String(args[0]))
        handle.sync = () => Promise.reject(Object.assign(new Error(`sync failed: ${fails.code}`), { code: fails.code }))
      return handle
    },
  }
})

const TOKEN = 'client-token'
let dir: string
let worker: WorkerKernel
let server: Server
let base: string
/** What the fake backend is asked to draw. */
let request: JobRequest

beforeAll(async () => {
  // Short steps, so a job ends within the test.
  process.env['PICREATION_MOCK_STEP_MS'] = '5'
  dir = await mkdtemp(join(tmpdir(), 'picreation-worker-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
  worker = await createKernel({
    dataDir: join(dir, 'data'),
    worker: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [join(dir, 'plugins')],
    fakeBackend: true,
    allowUnlistedPlugins: true,
  })
  // The fake backend may have started before `createKernel` resolved, with nothing more to tell: look as well as listen.
  const ready = new Promise<BackendInfo>((resolve, reject) => {
    const check = (backend: BackendInfo) => backend.backends.some((x) => x.ready) && resolve(backend)
    worker.on('backend', check)
    worker.dispatch('workerState', [], {}).then((state) => check((state as WorkerState).backend), reject)
  })
  server = await serve(worker, { host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${server.port}`
  const model = (await ready).models.find((m) => m.backend === 'fake')?.id ?? ''
  request = {
    kind: 'image',
    prompt: '灯塔',
    negative: '',
    model,
    tier: 'turbo',
    vae: '',
    loras: [],
    sampler: '',
    scheduler: '',
    steps: 4,
    cfg: 1,
    shift: 0,
    seed: 1,
    width: 64,
    height: 64,
  }
})

afterAll(async () => {
  await server.close()
  await worker.close()
  await rm(dir, { recursive: true, force: true })
})

const bearer = { authorization: `Bearer ${TOKEN}` }
const ALICE: Account = { id: 'alice', name: '甲' }
const BOB: Account = { id: 'bob', name: '乙' }

/** The test's worker's clients, as `worker-client` at its machine changes them. */
let clients: WorkerClients | undefined

/** Makes a kernel client of the test's worker, at its machine, that may name `accounts`; answers its token. */
async function kernelClient(accounts: string[]): Promise<string> {
  clients ??= new WorkerClients(join(dir, 'data'))
  const { client, token } = await clients.add('kernel', accounts.join(' '))
  await clients.setAccounts(client.id, accounts)
  return token
}

/** Makes call `name` of the worker's over HTTP with `token`; a refusal rejects with its code. */
async function call<T>(token: string, name: string, ...args: unknown[]): Promise<T> {
  const res = await fetch(`${base}/rpc/${name}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(args),
  })
  const answer = (await res.json()) as unknown
  if (!res.ok) throw Object.assign(new Error((answer as { error: string }).error), answer)
  return answer as T
}

/** A download into the models nobody serves, which fails at once once started. */
const DOWNLOAD = { urls: ['http://127.0.0.1:1/asked.safetensors'], file: 'asked.safetensors', into: 'models', name: 'asked' }
/** The ids of the worker's download queue. */
const queued = async () => ((await worker.dispatch('workerState', [], {})) as WorkerState).downloads.downloads.map((d) => d.id)

it('starts, answers its client and keeps its files without loading sharp', async () => {
  const hello = (await worker.dispatch('workerHello', [], {})) as { protocol: number; version: string; free: number }
  expect(hello).toMatchObject({ protocol: WORKER_PROTOCOL, version: '1.2.3' })
  expect(hello.free).toBeGreaterThan(0)
  const body = Buffer.from('a picture')
  const key = createHash('sha256').update(body).digest('hex')
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', headers: bearer, body })).status).toBe(200)
  expect(sharp.loaded).toBe(false)
})

it('starts and serves jobs despite a damaged record of the models carried by projects', async () => {
  const dataDir = join(dir, 'damaged-project-record')
  await mkdir(dataDir)
  const record = join(dataDir, 'carried.json')
  await writeFile(record, '{')
  const running = await createKernel({ dataDir, worker: true, noHalt: true, version: '1.2.3', fakeBackend: true })
  try {
    expect(await running.dispatch('jobsList', [], {})).toMatchObject({ jobs: [] })
  } finally {
    await running.close()
  }
  expect(await readFile(record, 'utf8')).toBe('{')
})

it.each([
  ['project', 'newProject'],
  ['document', 'session'],
  ['view', 'reportView'],
  ['delivery', 'exportPictures'],
  ['share', 'createShare'],
  ['agent', 'agentState'],
  ['sites', 'siteRules'],
  ['ask', 'answerAsk'],
  ['runtimes fix of a project picture', 'applyFix'],
  ['plugin command on a project', 'runPluginCommand'],
  ['project setup', 'openSampleBoard'],
  ['prototype property', 'constructor'],
])('answers a %s call as no call at all', async (_, name) => {
  await expect(worker.dispatch(name, [], {})).rejects.toMatchObject({ code: 'not-found' })
})

it('answers the calls on its machine', async () => {
  await expect(worker.dispatch('libraryDisk', [], {})).resolves.toMatchObject({ free: expect.any(Number) })
})

it('keeps a file sent to it only with the token, and sends none back by its hash', async () => {
  const body = Buffer.from('an input of a run')
  const key = createHash('sha256').update(body).digest('hex')
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', body })).status).toBe(401)
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', headers: bearer, body })).status).toBe(200)
  expect(await worker.dispatch('storeHas', [[key, 'f'.repeat(64)]], {})).toEqual([key])
  expect((await fetch(`${base}/files/${key}`, { headers: bearer })).status).toBe(405)
})

it.each<[string, string | undefined, number]>([
  ['one of its accounts', 'alice', 200],
  ['an account it may not name', 'bob', 403],
  ['no account', undefined, 403],
])('takes a file from a kernel client only for an account it may name: %s', async (_, account, status) => {
  const a = await kernelClient(['alice'])
  const body = Buffer.from(`a file sent for ${account}`)
  const key = createHash('sha256').update(body).digest('hex')
  const headers = { authorization: `Bearer ${a}`, ...(account === undefined ? {} : { [ACCOUNT_HEADER]: account }) }
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', headers, body })).status).toBe(status)
})

/** The events of job `job` from number `from`, sent until it ends, as the client of `token` hears them from `at`. */
async function events(job: string, from = 0, token = TOKEN, at = base): Promise<JobEvent[]> {
  const text = await (await fetch(`${at}/jobs/${job}/events?from=${from}`, { headers: { authorization: `Bearer ${token}` } })).text()
  return [...text.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data ?? '') as JobEvent)
}

it.each(['disk space', 'inputs'])('recovers a receipt by key when jobsList arrives while checking %s', async (step) => {
  const checking = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const hold = () => {
    checking.resolve()
    return release.promise
  }
  const floor = disk.belowFloor
  const has = worker.files.has.bind(worker.files)
  const check =
    step === 'disk space'
      ? vi.spyOn(disk, 'belowFloor').mockImplementationOnce((...args) => hold().then(() => floor(...args)))
      : vi.spyOn(worker.files, 'has').mockImplementationOnce((inputs) => hold().then(() => has(inputs)))
  worker.jobs.pause()
  try {
    const key = randomUUID()
    const submitting = worker.dispatch('jobsSubmit', ['fake', request, key], {})
    await checking.promise
    const recovered = worker.dispatch('jobsList', [], {})
    const retry = worker.dispatch('jobsSubmit', ['fake', request, key], {})
    release.resolve()
    const { job } = (await submitting) as { job: string }
    const listed = (await recovered) as JobList
    await worker.dispatch('jobsCancel', [job], {})
    await worker.dispatch('jobsAck', [job], {})
    expect(await retry).toEqual({ job })
    expect(listed.jobs).toContainEqual(expect.objectContaining({ key, job, seq: 0 }))
  } finally {
    check.mockRestore()
    worker.jobs.resume()
  }
})

it('runs a job on a backend of its own and hands out what it made by the job and the file’s index', async () => {
  const { job } = (await worker.dispatch('jobsSubmit', ['fake', request, 'k1'], {})) as { job: string }
  const done = (await events(job)).at(-1)
  if (done?.type !== 'done') throw new Error(`the job ended ${JSON.stringify(done)}`)
  const [made] = done.outputs
  const got = Buffer.from(await (await fetch(`${base}/jobs/${job}/0`, { headers: bearer })).arrayBuffer())
  expect(createHash('sha256').update(got).digest('hex')).toBe(made?.sha256)
  expect(got.byteLength).toBe(made?.size)
  expect((await fetch(`${base}/jobs/${job}/1`, { headers: bearer })).status).toBe(404)
})

it.each([
  ['a path on the worker', '/etc/passwd', 'invalid'],
  ['a file its store does not hold', `store:${'f'.repeat(64)}`, 'refused'],
])('refuses a job whose input is %s', async (_, path, code) => {
  await expect(worker.dispatch('jobsSubmit', ['fake', { ...request, references: [path] }, 'k2'], {})).rejects.toMatchObject({
    code,
  })
})

it.each([
  ['a simulated check', { planning: true }],
  ['a planned input count instead of the files', { inputPictures: 2 }],
  ['a private draft', { creation: { regions: [{ label: 'object', caption: '海鸥', bbox: [0, 0, 1, 1], hidden: true }] } }],
  ['a drawing source', { creation: { drawing: { kind: 'pose', people: [] } } }],
  ['a retired plugin setting', { plugins: { 'picreation.backend-ncnn': { transparent: true } } }],
])('refuses to queue %s as a generation request', async (_, fields) => {
  await expect(worker.dispatch('jobsSubmit', ['fake', { ...request, ...fields }, 'not-an-order'], {})).rejects.toMatchObject({
    code: 'invalid',
  })
})
it('runs the jobs two kernel clients submit at once, each for its account', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const [ja, jb] = await Promise.all([
    call<{ job: string }>(a, 'jobsSubmit', 'fake', request, 'ka', ALICE),
    call<{ job: string }>(b, 'jobsSubmit', 'fake', request, 'kb', BOB),
  ])
  expect((await events(ja.job, 0, a)).at(-1)).toMatchObject({ type: 'done' })
  expect((await events(jb.job, 0, b)).at(-1)).toMatchObject({ type: 'done' })
  expect((await call<JobList>(b, 'jobsList')).jobs.map((j) => j.job)).toEqual([jb.job])
})

it.each(['jobsCancel', 'jobsAck'])('answers a kernel client’s %s of another’s job as of no job', async (name) => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const { job } = await call<{ job: string }>(a, 'jobsSubmit', 'fake', request, 'k', ALICE)
  await events(job, 0, a)
  await expect(call(b, name, job)).rejects.toMatchObject({ code: 'not-found' })
})

it.each(['events', '0', 'preview'])('sends a kernel client nothing of another’s job at /jobs/<job>/%s', async (what) => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const { job } = await call<{ job: string }>(a, 'jobsSubmit', 'fake', request, 'k', ALICE)
  await events(job, 0, a)
  expect((await fetch(`${base}/jobs/${job}/${what}`, { headers: { authorization: `Bearer ${b}` } })).status).toBe(404)
})

it('ends the event stream of a kernel client revoked at the worker’s machine', async () => {
  // Only the server's sweep of its streams is faked; the sockets run as they do.
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const own = await serve(worker, { host: '127.0.0.1', port: 0 })
  try {
    const a = await kernelClient(['alice'])
    const res = await fetch(`http://127.0.0.1:${own.port}/events`, { headers: { authorization: `Bearer ${a}` } })
    const reader = res.body?.getReader()
    await reader?.read()
    // As `worker-client revoke` does, from another process.
    await new WorkerClients(join(dir, 'data')).revoke(clients?.verify(a)?.id ?? '')
    vi.advanceTimersByTime(60_000)
    let done = false
    // Read to its end, whether the worker ends it cleanly or drops the connection.
    while (!done) done = (await reader?.read().catch(() => ({ done: true })))?.done ?? true
    expect(done).toBe(true)
  } finally {
    await own.close()
    vi.useRealTimers()
  }
})

it.each<[string, Account | undefined]>([
  ['an account it may not name', BOB],
  ['no account', undefined],
])('refuses a kernel client a job for %s', async (_, account) => {
  const a = await kernelClient(['alice'])
  await expect(call(a, 'jobsSubmit', 'fake', request, 'k', ...(account ? [account] : []))).rejects.toMatchObject({ code: 'forbidden' })
})

it.each([
  'saveCredential',
  'savePluginSetting',
  'enablePlugin',
  'idleSettings',
  'idleShutdown',
  'workerState',
  'cancelAccount',
  'jobsRestartEngine',
  'downloadsApprove',
  'clientAdd',
  'clientRevoke',
])('refuses a kernel client %s, which only the admin may make', async (name) => {
  const a = await kernelClient(['alice'])
  await expect(call(a, name)).rejects.toMatchObject({ code: 'forbidden' })
})

it('starts a download a kernel client asked for only once the admin approves it', async () => {
  const a = await kernelClient(['alice'])
  const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
  expect(await call<RequestedDownload[]>(a, 'downloadsRequested')).toEqual([expect.objectContaining({ id, account: ALICE, name: 'asked' })])
  expect(await queued()).not.toContain(id)
  await call(TOKEN, 'downloadsApprove', id)
  expect(await queued()).toContain(id)
  expect(await call(a, 'downloadsRequested')).toEqual([])
  await worker.dispatch('cancelDownload', [id], {})
})

it('withdraws a stopped agent’s download from the approval queue, only in the kernel that asked', async () => {
  const a = await kernelClient(['alice'])
  const b = await kernelClient(['alice'])
  const ref = { agent: randomUUID(), key: randomUUID() }
  const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE, ref)
  expect(await call(a, 'downloadTask', ref.key)).toMatchObject({ state: 'waiting' })
  await expect(call(b, 'downloadTask', ref.key, true)).rejects.toMatchObject({ code: 'not-found' })
  expect(await call(a, 'downloadTask', ref.key, true)).toMatchObject({ state: 'cancelled' })
  expect(await call(a, 'downloadsRequested')).toEqual([])
  await expect(call(TOKEN, 'downloadsApprove', id)).rejects.toMatchObject({ code: 'not-found' })
})

it.each([true, false])('stops the worker’s queued file as well as the initial request (approval required: %s)', async (approve) => {
  const a = await kernelClient(['alice'])
  const ref = { agent: randomUUID(), key: randomUUID() }
  const source = createServer()
  await new Promise<void>((resolve) => source.listen(0, '127.0.0.1', resolve))
  const file = `${ref.key}.safetensors`
  const urls = [`http://127.0.0.1:${(source.address() as AddressInfo).port}/${file}`]
  try {
    if (!approve) await call(TOKEN, 'downloadsAnyone', true)
    const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, file, urls }, ALICE, ref)
    if (approve) await call(TOKEN, 'downloadsApprove', id)
    expect((await call<{ state: string }>(a, 'downloadTask', ref.key)).state).toMatch(/queued|running/)
    expect(await call(a, 'downloadTask', ref.key, true)).toMatchObject({ state: 'cancelled' })
    const state = async () => (await call<ServerState>(a, 'serverState')).view.downloads.find((d) => d.id === id)?.state
    await expect.poll(state).toBe('cancelled')
  } finally {
    if (!approve) await call(TOKEN, 'downloadsAnyone', false)
    source.closeAllConnections()
    await new Promise((resolve) => source.close(resolve))
  }
})

it.each([true, false])('does not withdraw a download also requested by a page (page first: %s)', async (first) => {
  const a = await kernelClient(['alice'])
  const ref = { agent: randomUUID(), key: randomUUID() }
  if (first) await call(a, 'downloadsStart', DOWNLOAD, ALICE)
  const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE, ref)
  if (!first) await call(a, 'downloadsStart', DOWNLOAD, ALICE)
  expect(await call(a, 'downloadTask', ref.key, true)).toMatchObject({ state: 'shared' })
  expect(await call(a, 'downloadsRequested')).toMatchObject([{ id }])
  await call(a, 'cancelDownload', id)
})

it('keeps both of two downloads kernel clients ask for at once', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const as = (token: string) => ({ principal: clients?.verify(token) ?? undefined })
  // In-process, so both reach the requests before either is saved.
  const ids = (await Promise.all([
    worker.dispatch('downloadsStart', [DOWNLOAD, ALICE], as(a)),
    worker.dispatch('downloadsStart', [DOWNLOAD, BOB], as(b)),
  ])) as string[]
  expect((await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).map((r) => r.id).sort()).toEqual([...ids].sort())
  for (const id of ids) await call(TOKEN, 'downloadsDecline', id)
})

it('keeps one request of a person who asks for the same file twice, and a new one once the admin declined it', async () => {
  const a = await kernelClient(['alice'])
  const first = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
  expect(await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)).toBe(first)
  expect((await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).map((r) => r.id)).toEqual([first])
  // How many wait is what the owner's page counts on 成员.
  expect((await call<ServerState>(a, 'serverState')).view.waiting).toBe(1)
  await call(TOKEN, 'downloadsDecline', first)
  expect(await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)).not.toBe(first)
  await call(TOKEN, 'cancelAccount', 'alice')
})

it('shows the admin where a requested download comes from, with no login', async () => {
  const a = await kernelClient(['alice'])
  const urls = ['http://user:secret@127.0.0.1:1/asked.safetensors?token=secret#part']
  const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, urls, model: { site: 'Hugging Face' } }, ALICE)
  try {
    const [shown] = await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')
    expect(shown).toMatchObject({ id, sources: ['http://127.0.0.1:1/asked.safetensors'], site: 'Hugging Face' })
    expect(JSON.stringify(shown)).not.toContain('secret')
  } finally {
    await call(TOKEN, 'downloadsDecline', id)
  }
})

it('starts a kernel client’s download at once while the admin lets anyone download, and tells the admin so', async () => {
  const a = await kernelClient(['alice'])
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    expect(await call(TOKEN, 'downloadsAnyone')).toBe(true)
    const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
    expect(await queued()).toContain(id)
    await call(a, 'cancelDownload', id)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('tells a kernel client in the server’s view whether a download of theirs starts at once, as its pages say 下载 or 请求下载', async () => {
  const a = await kernelClient(['alice'])
  expect((await call<ServerState>(a, 'serverState')).view.anyone).toBe(false)
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    expect((await call<ServerState>(a, 'serverState')).view.anyone).toBe(true)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('shows a kernel client the server’s downloads and whose they are, where from only to the asker, and never with which login', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const urls = ['http://user:secret@127.0.0.1:1/asked.safetensors?token=secret']
  const headers = { 'http://127.0.0.1:1': { authorization: 'Bearer secret' } }
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, urls, headers }, ALICE)
    const [mine, theirs] = await Promise.all([call<ServerState>(a, 'serverState'), call<ServerState>(b, 'serverState')])
    expect(theirs.view.downloads).toContainEqual(expect.objectContaining({ id, name: 'asked', account: '甲' }))
    expect(JSON.stringify(theirs.view)).not.toMatch(/secret|127\.0\.0\.1|"mine"/)
    expect(mine.view.downloads.find((d) => d.id === id)?.mine).toMatchObject({ account: 'alice' })
    expect(JSON.stringify(mine.view)).not.toContain('secret')
    await call(a, 'cancelDownload', id)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('tells the asker that the admin cancelled their download, and names no one on the owner’s own', async () => {
  const a = await kernelClient(['alice'])
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    // A file of its own: one another test left queued would go on for that test's asker once this one is cancelled.
    const wanted = { ...DOWNLOAD, urls: ['http://127.0.0.1:1/stopped.safetensors'], file: 'stopped.safetensors', name: 'stopped' }
    const id = await call<string>(a, 'downloadsStart', wanted, ALICE)
    await call(TOKEN, 'cancelDownload', id)
    // One under way ends once its transfer stops.
    await vi.waitFor(async () =>
      expect((await call<ServerState>(a, 'serverState')).view.downloads.find((d) => d.id === id)).toMatchObject({
        state: 'cancelled',
        mine: { cancelledByOwner: true },
      }),
    )
    const owners = await call<string>(TOKEN, 'downloadsStart', {
      ...DOWNLOAD,
      urls: ['http://127.0.0.1:1/owners.safetensors'],
      file: 'owners.safetensors',
      name: 'owners',
    })
    const { view } = await call<ServerState>(a, 'serverState')
    expect(view.downloads.find((d) => d.id === owners)).toMatchObject({ name: 'owners' })
    expect(view.downloads.find((d) => d.id === owners)?.account).toBeUndefined()
    await call(TOKEN, 'cancelDownload', owners)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('does not let a member restore a download the admin cancelled', async () => {
  const alice = await kernelClient(['alice'])
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    const id = await call<string>(alice, 'downloadsStart', { ...DOWNLOAD, file: 'admin-cancelled.safetensors' }, ALICE)
    await call(TOKEN, 'cancelSoonDownload', id)
    await expect(call(alice, 'undoCancelSoonDownload', id)).rejects.toMatchObject({ code: 'not-found' })
    await call(TOKEN, 'undoCancelSoonDownload', id)
    await call(alice, 'cancelSoonDownload', id)
    await call(alice, 'undoCancelSoonDownload', id)
    await call(TOKEN, 'cancelDownload', id)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('tells a kernel client where its own accounts’ jobs wait in line, and of others’ only how many', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  await call(TOKEN, 'queuePause')
  try {
    const ja = await call<{ job: string }>(a, 'jobsSubmit', 'fake', request, 'wa', ALICE)
    const jb = await call<{ job: string }>(b, 'jobsSubmit', 'fake', request, 'wb', BOB)
    const { view } = await call<ServerState>(a, 'serverState')
    expect(view).toMatchObject({ busy: false, queued: 2, positions: [{ account: 'alice', position: expect.any(Number) }] })
    await call(a, 'jobsCancel', ja.job)
    await call(b, 'jobsCancel', jb.job)
  } finally {
    await call(TOKEN, 'queueResume')
  }
})

it('tells at once, then once at the end of the wait however often told meanwhile', () => {
  vi.useFakeTimers()
  try {
    let told = 0
    const news = atMostEvery(
      1000,
      async () => void told++,
      () => undefined,
    )
    news.changed()
    news.changed()
    news.changed()
    expect(told).toBe(1)
    vi.advanceTimersByTime(1000)
    expect(told).toBe(2)
    vi.advanceTimersByTime(1000)
    expect(told).toBe(2)
  } finally {
    vi.useRealTimers()
  }
})

it('lets only the account that asked for a download cancel its request', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
  await expect(call(b, 'cancelDownload', id)).rejects.toMatchObject({ code: 'not-found' })
  await call(a, 'cancelDownload', id)
  expect(await call(TOKEN, 'downloadsRequested')).toEqual([])
})

it('lets only the account that asked for a download clear its request once the admin declined it', async () => {
  const [a, b] = await Promise.all([kernelClient(['alice']), kernelClient(['bob'])])
  const id = await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
  await call(TOKEN, 'downloadsDecline', id)
  await expect(call(b, 'cancelDownload', id)).rejects.toMatchObject({ code: 'not-found' })
  await call(a, 'cancelDownload', id)
  expect((await call<ServerState>(a, 'serverState')).view.requests.map((r) => r.id)).not.toContain(id)
})

it('starts a requested file that may run code only when the admin approves it knowing so', async () => {
  const a = await kernelClient(['alice'])
  const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, file: 'asked.ckpt' }, ALICE)
  expect(await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).toEqual([expect.objectContaining({ id, pickle: true })])
  await expect(call(TOKEN, 'downloadsApprove', id)).rejects.toMatchObject({ code: 'refused' })
  expect(await queued()).not.toContain(id)
  await call(TOKEN, 'downloadsApprove', id, { pickle: true })
  expect(await queued()).toContain(id)
  await worker.dispatch('cancelDownload', [id], {})
})

it('keeps a file that may run code a request while the admin lets anyone download', async () => {
  const a = await kernelClient(['alice'])
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, file: 'asked.pt' }, ALICE)
    expect(await queued()).not.toContain(id)
    expect((await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).map((r) => r.id)).toEqual([id])
    await call(a, 'cancelDownload', id)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
  }
})

it('shows a kernel client its accounts’ requests in the server’s view, one the admin declined as declined', async () => {
  const carol = { id: 'carol', name: '丙' }
  const [c, d] = await Promise.all([kernelClient(['carol']), kernelClient(['dave'])])
  const id = await call<string>(c, 'downloadsStart', DOWNLOAD, carol)
  await call(TOKEN, 'downloadsDecline', id)
  expect(await call(TOKEN, 'downloadsRequested')).toEqual([])
  expect((await call<ServerState>(c, 'serverState')).view.requests).toEqual([
    expect.objectContaining({ id, declinedAt: expect.any(Number) }),
  ])
  expect((await call<ServerState>(d, 'serverState')).view.requests).toEqual([])
  await call(TOKEN, 'cancelAccount', 'carol')
})

it('keeps no login or address of a request the admin declines', async () => {
  const a = await kernelClient(['alice'])
  const urls = ['http://user:secret@127.0.0.1:1/asked.safetensors?token=secret']
  const headers = { 'http://127.0.0.1:1': { cookie: 'session=secret' } }
  const id = await call<string>(a, 'downloadsStart', { ...DOWNLOAD, urls, headers }, ALICE)
  await call(TOKEN, 'downloadsDecline', id)
  const { waiting } = JSON.parse(await readFile(join(dir, 'data', 'download-requests.json'), 'utf8')) as { waiting: { id: string }[] }
  const declined = waiting.find((w) => w.id === id)
  expect(declined).toMatchObject({ declinedAt: expect.any(Number) })
  expect(JSON.stringify(declined)).not.toMatch(/secret|127\.0\.0\.1/)
  await call(TOKEN, 'cancelAccount', 'alice')
})

it('drops the requested downloads of an account the admin cancels', async () => {
  const a = await kernelClient(['alice'])
  await call<string>(a, 'downloadsStart', DOWNLOAD, ALICE)
  await call(TOKEN, 'cancelAccount', 'alice')
  expect(await call(a, 'downloadsRequested')).toEqual([])
})

it('refuses turning on idle shutdown when started never to halt its machine', async () => {
  // The fake backend's halt, which the option must leave out too, keeps this test from ever wiring the real one.
  const kept = await createKernel({
    dataDir: join(dir, 'no-halt'),
    worker: true,
    noHalt: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [],
    fakeBackend: true,
  })
  try {
    await expect(kept.dispatch('idleSettings', [{ shutdown: true, minutes: 5 }], {})).rejects.toMatchObject({ code: 'refused' })
  } finally {
    await kept.close()
  }
})

it('takes no new job once its queue is closed, and shuts its machine down at the cap though a job waits there', async () => {
  // The fake backend's halt only logs, so nothing here can shut anything down; the worker says when it would.
  const closing = await createKernel({
    dataDir: join(dir, 'closing'),
    worker: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [],
    fakeBackend: true,
  })
  const halted: number[] = []
  closing.on('idle', (state) => state.shutdown && halted.push(state.shutdown.at))
  try {
    await closing.dispatch('queuePause', [], {})
    await closing.dispatch('jobsSubmit', ['fake', request, 'waits'], {})
    await closing.dispatch('queueClose', [], {})
    await expect(closing.dispatch('jobsSubmit', ['fake', request, 'late'], {})).rejects.toMatchObject({
      code: 'refused',
      message: '服务器即将关闭，不再接受新任务',
    })
    await closing.dispatch('idleShutdown', [], {})
    await vi.waitFor(() => expect(halted).toHaveLength(1))
  } finally {
    await closing.close()
  }
})

it('lets in a client the admin makes through its calls, for the accounts the admin names, until the admin revokes it', async () => {
  const { id, token } = await call<{ id: string; token: string }>(TOKEN, 'clientAdd', 'kernel', '项目')
  await call(TOKEN, 'clientAccounts', id, ['alice'])
  await expect(call(token, 'jobsSubmit', 'fake', request, 'by-added', BOB)).rejects.toMatchObject({ code: 'forbidden' })
  expect(await call(token, 'workerHello')).toMatchObject({ protocol: WORKER_PROTOCOL })
  await call(TOKEN, 'clientRevoke', id)
  await expect(call(token, 'workerHello')).rejects.toThrow('访问链接已过期或无效')
})

it('takes no new job, nor a download a kernel client asks for, while its disk is below its floor', async () => {
  const data = join(dir, 'full-disk')
  const full = await createKernel({
    dataDir: data,
    worker: true,
    diskFloor: Number.MAX_SAFE_INTEGER,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [],
    fakeBackend: true,
  })
  try {
    const clients = new WorkerClients(data)
    const { client, token } = await clients.add('kernel', '项目')
    await clients.setAccounts(client.id, ['alice'])
    const asClient = { principal: clients.verify(token) ?? undefined }
    const refused = { code: 'refused', message: '服务器磁盘空间不足，请所有者腾出空间' }
    await expect(full.dispatch('jobsSubmit', ['fake', request, 'full', ALICE], asClient)).rejects.toMatchObject(refused)
    await expect(full.dispatch('jobsSubmit', ['fake', request, 'full'], {})).rejects.toMatchObject(refused)
    await expect(full.dispatch('downloadsStart', [DOWNLOAD, ALICE], asClient)).rejects.toMatchObject(refused)
  } finally {
    await full.close()
  }
})

it('keeps the GPU rate its owner sets across a restart, telling it to its clients', async () => {
  const start = () =>
    createKernel({ dataDir: join(dir, 'rated'), worker: true, version: '1.2.3', token: TOKEN, pluginDirs: [], fakeBackend: true })
  const first = await start()
  await first.dispatch('setGpuRate', [{ amount: 3.5, currency: 'CNY' }], {}).finally(() => first.close())
  const again = await start()
  try {
    expect(await again.dispatch('workerHello', [], {})).toMatchObject({ rate: { amount: 3.5, currency: 'CNY' } })
    expect(await again.dispatch('serverState', [], {})).toMatchObject({ rate: { amount: 3.5, currency: 'CNY' } })
  } finally {
    await again.close()
  }
})

it.each([
  ['not JSON', '{'],
  ['a rate with no currency', '{"amount":3}'],
  ['a rate of no money', '{"amount":0,"currency":"CNY"}'],
])('refuses to start with a gpu-rate.json that holds %s, naming the file', async (_, text) => {
  const data = join(dir, 'bad-rate')
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'gpu-rate.json'), text)
  await expect(
    createKernel({ dataDir: data, worker: true, version: '1.2.3', token: TOKEN, pluginDirs: [], fakeBackend: true }),
  ).rejects.toThrow(join(data, 'gpu-rate.json'))
})

/**
 * A worker on `data` whose one engine offers a workflow by its path (or as `flow` says it), says `failure` of a run and
 * its check (by default naming a file of `data`) and names one in the home folder in its run's phase, once that engine
 * is listed; and the workflow's id as the worker lists it.
 */
async function pathsWorker(
  data: string,
  failure = (_plugin: string) => `cannot open ${join(data, 'models', 'x.safetensors')}`,
  flow: Pick<ModelChoice, 'id' | 'formerIds' | 'processorOnly' | 'fileName' | 'opensInEngine' | 'lacking'> = {
    id: `workflow:${data}/flows/a.json`,
  },
  state: { ready: boolean; busy?: string } = { ready: true },
  engineFile?: string,
): Promise<{ kernel: WorkerKernel; flow: string }> {
  const plugins = join(dir, `plugins-${basename(data)}`)
  await mkdir(join(plugins, 'paths'), { recursive: true })
  const manifest = {
    schemaVersion: 2,
    id: 'test.paths',
    version: '0.1.0',
    name: 'paths',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: { backends: [{ id: 'paths', name: 'paths' }] },
  }
  const said = JSON.stringify(failure(join(plugins, 'paths')))
  await writeFile(join(plugins, 'paths', 'manifest.json'), JSON.stringify(manifest))
  await writeFile(
    join(plugins, 'paths', 'host.mjs'),
    `import { readFile, writeFile } from 'node:fs/promises'
    export function activate(context) {
      const initial = { ...${JSON.stringify(flow)}, name: 'a', tiers: ['standard'] }
      const engine = ${JSON.stringify(engineFile)}
      const listeners = new Set()
      let models = [initial]
      context.backends.register({
        id: 'paths',
        catalog: () => ({ ...${JSON.stringify(state)}, models,
          capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
        onCatalog: f => { listeners.add(f); return () => listeners.delete(f) },
        library: engine && {
          state: () => ({ items: [] }), onChange: () => () => {},
          async refresh() {
            models = [initial, ...JSON.parse(await readFile(engine, 'utf8'))]
            for (const f of listeners) f()
          },
        },
        check: async () => ({ ok: false, reason: ${said} }),
        edit: async () => {
          await writeFile(${JSON.stringify(join(data, 'edited.json'))}, '{}')
          return { url: 'http://127.0.0.1:8188/' }
        },
        generate: async (request, job) => {
          job.progress({ phase: ${JSON.stringify(`loading ${join(homedir(), 'flows', 'a.json')}`)} })
          throw Object.assign(new Error(${said}), { said: 'raw: ' + ${said} })
        },
      })
    }`,
  )
  const kernel = await createKernel({
    dataDir: data,
    worker: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [plugins],
    fakeBackend: true,
    allowUnlistedPlugins: true,
  })
  const listed = await new Promise<BackendInfo>((resolve, reject) => {
    const check = (backend: BackendInfo) =>
      (backend.models.some((m) => m.backend === 'paths') || backend.backends.some((b) => b.id === 'paths' && b.unindexed)) &&
      resolve(backend)
    kernel.on('backend', check)
    kernel.dispatch('workerState', [], {}).then((state) => check((state as WorkerState).backend), reject)
  })
  return { kernel, flow: listed.models.find((m) => m.backend === 'paths')?.id ?? '' }
}

it('refreshes a template-only remote engine on the first preflight and offers its new file only once the worker hashes it', async () => {
  const data = join(dir, 'index-worker')
  const fileName = 'a.safetensors'
  const engine = join(data, 'engine.json')
  const template = { id: 'template:scene', opensInEngine: true as const, lacking: ['模型文件 scene'] }
  const { kernel: remote } = await pathsWorker(data, undefined, template, undefined, engine)
  const publish = Promise.withResolvers<void>()
  const endpoint = await serve(remote, { host: '127.0.0.1', port: 0 })
  const local = await createKernel({ dataDir: join(dir, 'index-client'), projectsDir: join(dir, 'index-projects'), version: '1.2.3' })
  try {
    const folder = await mkdtemp(join(dir, 'custom-library-'))
    await remote.dispatch('setDownloadFolder', [folder], {})
    const machine = await local.machinesAdd({
      name: '图像',
      transport: { kind: 'direct', url: `http://127.0.0.1:${endpoint.port}`, token: TOKEN },
      billed: false,
    })
    const id = `paths@${machine.id}`
    const offered = async () => (await local.session()).backend
    await vi.waitFor(async () =>
      expect((await offered()).backends.find((b) => b.id === id)).toMatchObject({ ready: true, modelCount: 1, library: { items: [] } }),
    )
    expect((await offered()).backends.find((b) => b.id === id)?.unindexed).toBeUndefined()
    const grade = { id: 'template:grade', name: '色彩调整蓝图展示', tiers: [], opensInEngine: true, takes: [] }
    await writeFile(engine, JSON.stringify([grade, { id: `private/${fileName}`, name: 'a', fileName, tiers: ['standard'] }]))
    const call = async (name: string, args: object) => {
      const { body } = await modern({ fetch: local.mcp }, agent([...ROLES.owner]), 'tools/call', { name, arguments: args })
      return (body.result?.['content'] as { text: string }[])[0]!.text
    }
    const inspect = (model?: string, task?: string) => call('prepare_compute', { machine: machine.id, capability: 'image', model, task })
    const discovered = JSON.parse(await inspect())
    expect(discovered.ready).toEqual([])
    expect(discovered.blockers[0]).toMatch(/模板.*未索引/)
    expect(JSON.parse(await inspect(fileName))).toMatchObject({
      ready: [],
      blockers: [expect.stringMatching(/模板.*1 个文件.*未索引/)],
      guidance: expect.stringContaining('Worker 的模型库'),
    })
    expect((await offered()).backends.find((b) => b.id === id)).toMatchObject({ unindexed: 1, modelCount: 2 })
    const bytes = weights('late arrival')
    const hash = createHash('sha256').update(bytes).digest('hex')
    // Hold publication of the hash, not the scan or the engine's reply. Preflight must not wait for a multi-GB file.
    fs.writeFile = async (write, path, content, options) => {
      if (String(path).startsWith(join(data, 'library.json.')) && String(content).includes(hash)) await publish.promise
      await write(path, content, options)
    }
    await writeFile(join(folder, fileName), bytes)
    const task = /\bt\d+\b/.exec(await call('start_task', { title: '复查远程模型' }))?.[0]
    expect(task).toBeDefined()
    const target = { machine: machine.id, capability: 'image', model: fileName, waitForHash: true }
    expect(JSON.parse(await inspect(fileName, task))).toMatchObject({
      ready: [],
      guidance: expect.stringMatching(/等待.*SHA-256.*重新检查/),
      wait: { tool: 'prepare_compute', args: target },
    })
    const pending = ((await remote.dispatch('workerState', [], {})) as WorkerState).backend
    expect(JSON.stringify(pending)).not.toContain(fileName)
    expect(remote.personal('backend', pending, { principal: agent([...ROLES.member]), client: undefined })).not.toHaveProperty(
      'hashTargets',
    )
    const waiting = modern({ fetch: local.mcp }, agent([...ROLES.owner]), 'tools/call', {
      name: 'prepare_compute',
      arguments: { ...target, task },
      _meta: { progressToken: 'verify' },
    })
    for (const other of [{ model: 'a.gguf' }, { model: 'missing' }, { capability: 'video' }]) {
      const answer = JSON.parse(await call('prepare_compute', { ...target, task, ...other }))
      expect(answer.ready).toEqual([])
      expect(answer).not.toHaveProperty('wait')
      expect(answer.guidance).not.toContain('无需重复添加')
    }
    publish.resolve()
    const { notifications, body } = await waiting
    expect(notifications).toContainEqual(
      expect.objectContaining({ params: expect.objectContaining({ message: expect.stringMatching(/SHA-256/) }) }),
    )
    const result = (body.result?.['content'] as { text: string }[])[0]!.text
    expect(JSON.parse(result)).toMatchObject({ ready: [{ runsOn: id, model: `sha256:${hash}` }] })
    await vi.waitFor(async () => {
      const info = await offered()
      expect(info.models.filter((m) => m.backend === id && !m.lacking?.length)).toMatchObject([
        { name: grade.name, takes: [] },
        { id: `sha256:${hash}`, sha256: hash },
      ])
      expect(info.backends.find((b) => b.id === id)?.unindexed).toBeUndefined()
      expect(JSON.stringify(info)).not.toMatch(/private\/a\.safetensors|custom-library-/)
    })
    expect(JSON.parse(await inspect(fileName, task))).toMatchObject({ ready: [{ runsOn: id, model: `sha256:${hash}` }] })
    expect(JSON.parse(await inspect('a.gguf', task))).toMatchObject({ ready: [] })
    expect(await call('find_models', { text: fileName, ready: true })).toContain(`sha256:${hash}`)
    expect(JSON.parse(await inspect())).toMatchObject({ ready: [{ runsOn: id, model: `sha256:${hash}`, fromText: true }] })
  } finally {
    publish.resolve()
    fs.writeFile = undefined
    await local.close()
    await endpoint.close()
    await remote.close()
  }
})

it('tells a check that its engine is still starting, apart from one that cannot run it', async () => {
  const data = join(dir, 'starts')
  const { kernel } = await pathsWorker(data, undefined, undefined, { ready: false, busy: '正在加载模型' })
  try {
    const checked = await kernel.dispatch('backendCheck', ['paths', { ...request, model: 'any', inputPictures: 2 }], {})
    expect(checked).toEqual({ ok: false, reason: '正在加载模型', starting: true })
  } finally {
    await kernel.close()
  }
})

it('lists a workflow under the same id of no path when started again on its data folder', async () => {
  const data = join(dir, 'named')
  const flows: string[] = []
  for (const _ of [1, 2]) {
    const { kernel, flow } = await pathsWorker(data)
    flows.push(flow)
    await kernel.close()
  }
  expect(flows[0]).toMatch(/^worker:[0-9a-f]{24}$/)
  expect(flows[1]).toBe(flows[0])
})

it('renames on open a server recipe naming a workflow by the id the worker listed it by while its own id held a path', async () => {
  const data = join(dir, 'path-free')
  const before = await pathsWorker(data)
  await before.kernel.close()
  // The engine now names the workflow by its file's name, and by its path before.
  const { kernel: now, flow } = await pathsWorker(data, undefined, { id: 'workflow:a.json', formerIds: [`workflow:${data}/flows/a.json`] })
  const served = await serve(now, { host: '127.0.0.1', port: 0 })
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const { token } = await new WorkerClients(data).add('kernel', '项目')
  let kernel: Kernel | undefined
  try {
    kernel = await createKernel({
      dataDir: join(other, 'data'),
      projectsDir: join(other, 'projects'),
      version: '1.2.3',
      principalHeader: true,
      clientOf: { url: `http://127.0.0.1:${served.port}`, token },
    })
    const on = kernel
    const { backend, project } = await vi.waitFor(
      async () => {
        const session = await on.session()
        if (!session.backend.models.some((m) => m.id === flow)) throw new Error('the workflow is not listed yet')
        return session
      },
      { timeout: 20_000 },
    )
    const settings = { model: flow, tier: 'standard', width: 64, height: 64, count: 1 }
    const recipe = { ...defaultRecipe(settings, backend, '灯塔'), model: before.flow }
    const params = { name: '灯塔', recipe, results: [], current: 0, size: 100, steps: [], outputs: {} }
    const outcome = await on.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    const id = (outcome.result as { id: string }).id
    await on.newProject()
    await on.openProject(project.dir)
    expect([flow, readImage((await on.session()).document.nodes[id])?.recipe?.model]).toEqual(['workflow:a.json', 'workflow:a.json'])
  } finally {
    await kernel?.close()
    await served.close()
    await now.close()
    await rm(other, { recursive: true, force: true })
  }
})

it.each<
  [string, (kernel: WorkerKernel, request: JobRequest, client: { principal?: Principal }, at: string, token: string) => Promise<unknown>]
>([
  [
    'a job’s failure',
    async (kernel, request, client, at, token) => {
      const { job } = (await kernel.dispatch('jobsSubmit', ['paths', request, 'fails', ALICE], client)) as { job: string }
      const ended = (await events(job, 0, token, at)).at(-1)
      return ended?.type === 'failed' ? ended.reason : ended
    },
  ],
  [
    'a check’s reason',
    async (kernel, request, client) => ((await kernel.dispatch('backendCheck', ['paths', request], client)) as { reason?: string }).reason,
  ],
])('tells a kernel client %s with the worker’s files by their names', async (_, said) => {
  const data = join(dir, 'says-paths')
  const { kernel, flow } = await pathsWorker(data)
  const served = await serve(kernel, { host: '127.0.0.1', port: 0 })
  try {
    const clients = new WorkerClients(data)
    const { client, token } = await clients.add('kernel', '项目')
    await clients.setAccounts(client.id, ['alice'])
    const principal = clients.verify(token) ?? undefined
    const told = await said(kernel, { ...request, model: flow }, { principal }, `http://127.0.0.1:${served.port}`, token)
    expect(told).toBe('cannot open x.safetensors')
  } finally {
    await served.close()
    await kernel.close()
  }
})

// What a worker's engine is handed into its editor, such as a workflow saved into ComfyUI's list, every person using
// the worker sees; none of its clients may put anything there.
it('puts nothing into an engine’s editor for a kernel client', async () => {
  const data = join(dir, 'no-edit')
  const { kernel, flow } = await pathsWorker(data)
  try {
    const clients = new WorkerClients(data)
    const { client, token } = await clients.add('kernel', '项目')
    await clients.setAccounts(client.id, ['alice'])
    const principal = clients.verify(token) ?? undefined
    const edited = await kernel.dispatch('backendEdit', ['paths', { ...request, model: flow }], { principal }).then(
      () => true,
      () => false,
    )
    const written = await stat(join(data, 'edited.json')).then(
      () => true,
      () => false,
    )
    expect({ edited, written }).toEqual({ edited: false, written: false })
  } finally {
    await kernel.close()
  }
})

/**
 * A worker whose engine `flows` lists a workflow once its importer read a file naming it, `{ "flow": "<name>" }`, or a
 * PNG with that JSON in its tEXt chunk `flow` (`flowPicture`), as `flow:<name>`, in its models and its library, with a field whose default is the value in that file, as an engine's
 * dropped workflows are. A file with `"hold": "<key>"` is answered only once one with `"release": "<key>"` is read.
 * Its plugin `test.notes`, with no engine, which a kernel on its server runs itself, reads such a file after it as
 * parameters alone, its name the prompt, as a picture's parameters are read where no engine keeps its workflow.
 */
async function flowsWorker(data: string) {
  const plugins = join(dir, `plugins-${basename(data)}`)
  await mkdir(join(plugins, 'flows'), { recursive: true })
  const manifest = {
    schemaVersion: 2,
    id: 'test.flows',
    version: '0.1.0',
    name: 'flows',
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    host: 'host.mjs',
    contributes: {
      backends: [{ id: 'flows', name: 'flows' }],
      importers: [{ id: 'flows-file', name: '工作流文件', mime: ['application/json', 'image/png'], order: 1 }],
    },
  }
  await writeFile(join(plugins, 'flows', 'manifest.json'), JSON.stringify(manifest))
  await mkdir(join(plugins, 'notes'), { recursive: true })
  const notes = {
    ...manifest,
    id: 'test.notes',
    name: 'notes',
    contributes: { importers: [{ id: 'notes-file', name: '参数文件', mime: ['application/json'], order: 2 }] },
  }
  await writeFile(join(plugins, 'notes', 'manifest.json'), JSON.stringify(notes))
  await writeFile(
    join(plugins, 'notes', 'host.mjs'),
    `import { readFile } from 'node:fs/promises'
    export function activate(context) {
      context.importers.register('notes-file', { read: async (file) => {
        const { flow } = JSON.parse(await readFile(file, 'utf8'))
        return { settings: { prompt: flow }, refs: [] }
      } })
    }`,
  )
  await writeFile(
    join(plugins, 'flows', 'host.mjs'),
    `import { readFile } from 'node:fs/promises'
    export function activate(context) {
      const flows = new Map()
      const listeners = new Set()
      const changed = () => listeners.forEach((listener) => listener())
      context.backends.register({
        id: 'flows',
        catalog: () => ({ ready: true, capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
          models: [...flows].map(([id, mood]) => ({ id, name: id, tiers: ['standard'],
            takes: ['prompt', 'steps', 'cfg'], samplingDefaults: { steps: 19, cfg: 4.5 },
            fields: [{ id: 'mood', title: '气氛', field: { type: 'text', title: '气氛', default: mood } }] })) }),
        onCatalog: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
        library: { state: () => ({ items: [...flows.keys()].map((id) => ({ id, kind: 'model', name: id, state: 'installed' })) }),
          onChange: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
          download() {}, cancel() {}, async refresh() {}, async remove(id) { flows.delete(id); changed() } },
        check: async () => ({ ok: true }),
        generate: async () => { throw new Error('nothing to draw') },
      })
      const holds = new Map()
      context.importers.register('flows-file', { read: async (file, mime) => {
        const bytes = await readFile(file)
        const at = mime === 'image/png' ? bytes.indexOf('tEXtflow\\0') : -1
        const text = at < 0 ? bytes.toString('utf8') : bytes.subarray(at + 9, at + 4 + bytes.readUInt32BE(at - 4)).toString('latin1')
        const { flow, mood, hold, release, fail } = JSON.parse(text)
        if (release !== undefined) {
          holds.get(release)()
          return { settings: { prompt: '' }, refs: [] }
        }
        flows.set('flow:' + flow, mood)
        changed()
        if (hold !== undefined) await new Promise((resolve) => holds.set(hold, resolve))
        if (fail) throw new Error('cannot read it again')
        return { settings: { prompt: '', model: { backend: 'flows', id: 'flow:' + flow } }, refs: [] }
      } })
    }`,
  )
  const kernel = await createKernel({
    dataDir: data,
    worker: true,
    version: '1.2.3',
    token: TOKEN,
    pluginDirs: [plugins],
    fakeBackend: true,
    allowUnlistedPlugins: true,
  })
  // Its importer is registered once its plugin's process started, which its engine reporting tells.
  await vi.waitFor(async () => {
    const { backend } = (await kernel.dispatch('workerState', [], {})) as WorkerState
    if (!backend.backends.some((b) => b.id === 'flows' && b.ready)) throw new Error('the engine has not reported yet')
  })
  const served = await serve(kernel, { host: '127.0.0.1', port: 0 })
  const clients = new WorkerClients(data)
  /** A new kernel client's token, which may name `accounts`, of which `owner` is the server's owner's. */
  const token = async (accounts: string[], owner?: string) => {
    const { client, token } = await clients.add('kernel', accounts.join(' '))
    await clients.setAccounts(client.id, accounts, owner)
    return token
  }
  return {
    kernel,
    plugins,
    url: `http://127.0.0.1:${served.port}`,
    token,
    /** The context of a call by a kernel client that may name `accounts`, of which `owner` is the server's owner's. */
    async as(accounts: string[], owner?: string): Promise<CallContext> {
      return { principal: clients.verify(await token(accounts, owner)) ?? undefined }
    },
    /**
     * Sends the file of workflow `flow` to the store, with `more` in it, and has the client of `ctx` read it for
     * `account`.
     */
    async read(
      ctx: CallContext,
      account: Account | undefined,
      flow: string,
      again?: { model: string },
      more: { hold?: string; release?: string; fail?: true } = {},
    ): Promise<ImporterRead> {
      const body = Buffer.from(JSON.stringify({ flow, mood: `${account?.name ?? '主'}的晴天`, ...more }))
      const sha256 = createHash('sha256').update(body).digest('hex')
      await fetch(`http://127.0.0.1:${served.port}/files/${sha256}`, { method: 'PUT', headers: bearer, body })
      const args = [`store:${sha256}.json`, 'application/json', `${flow}.json`, account, ...(again ? [again] : [])]
      return (await kernel.dispatch('importerRead', ['test.flows', 'flows-file', ...args], ctx)) as ImporterRead
    },
    /**
     * Model `flow:<flow>` as the client of `ctx` is listed it, once the worker lists it in its models and its library;
     * undefined when it is not listed to it.
     */
    async listed(ctx: CallContext, flow: string): Promise<BackendModel | undefined> {
      await vi.waitFor(async () => {
        const { backend } = (await kernel.dispatch('workerState', [], {})) as WorkerState
        const rows = backend.backends.find((b) => b.id === 'flows')?.library?.items ?? []
        if (!backend.models.some((m) => m.id === `flow:${flow}`) || !rows.some((item) => item.id === `flow:${flow}`))
          throw new Error('the workflow is not listed yet')
      })
      const { backend } = (await kernel.dispatch('serverState', [], ctx)) as ServerState
      return backend.models.find((m) => m.id === `flow:${flow}`)
    },
    /** The last event of job `job`, once it ended. */
    ended: async (job: string) => (await events(job, 0, TOKEN, `http://127.0.0.1:${served.port}`)).at(-1),
    async close() {
      await served.close()
      await kernel.close()
    },
  }
}

let flows: Awaited<ReturnType<typeof flowsWorker>>

describe('a workflow a kernel client brings', () => {
  beforeAll(async () => {
    flows = await flowsWorker(join(dir, 'flows'))
  })
  afterAll(() => flows.close())

  const job = (ctx: CallContext, flow: string, key: string, account = ALICE) =>
    flows.kernel.dispatch('jobsSubmit', ['flows', { ...request, model: `flow:${flow}`, tier: 'standard' }, key, account], ctx) as Promise<{
      job: string
    }>
  /** The owner's request of workflow `flow`. */
  const askedFor = async (flow: string) =>
    ((await flows.kernel.dispatch('downloadsRequested', [], {})) as RequestedDownload[]).find(
      (r) => r.workflow && r.name === `flow:${flow}`,
    )
  const submit = (ctx: CallContext, flow: string, key: string, account = ALICE) =>
    job(ctx, flow, key, account).then(
      () => 'queued',
      (error: Error) => error.message,
    )

  it('is refused before it is queued until the owner approves it', async () => {
    const alice = await flows.as(['alice'])
    await flows.read(alice, ALICE, 'mill')
    const waiting = await submit(alice, 'mill', 'mill-1')
    const asked = await askedFor('mill')
    await flows.kernel.dispatch('downloadsApprove', [asked?.id], {})
    expect([waiting, await submit(alice, 'mill', 'mill-2')]).toEqual(['待批准：所有者批准这个工作流后才能生成', 'queued'])
  })

  it('refuses its member withdrawing its request, which stays for the owner', async () => {
    const alice = await flows.as(['alice'])
    await flows.read(alice, ALICE, 'pier')
    const asked = await askedFor('pier')
    const withdrawn = await flows.kernel.dispatch('cancelDownload', [asked?.id], alice).then(
      () => 'withdrawn',
      (error: Error) => error.message,
    )
    expect([withdrawn, (await askedFor('pier'))?.id]).toEqual(['无法撤回：工作流请求只能由所有者批准或拒绝', asked?.id])
  })

  it('fails a job queued before its workflow was brought as the job starts, while the owner has not approved it', async () => {
    const alice = await flows.as(['alice'])
    await flows.kernel.dispatch('queuePause', [], {})
    const queued = await (async () => {
      try {
        const { job: queued } = await job(alice, 'canal', 'canal-1')
        await flows.read(alice, ALICE, 'canal')
        return queued
      } finally {
        await flows.kernel.dispatch('queueResume', [], {})
      }
    })()
    expect(await flows.ended(queued)).toMatchObject({ type: 'failed', reason: '待批准：所有者批准这个工作流后才能生成' })
  })

  it('is listed to no kernel client and run by none while the read that brings it is under way', async () => {
    const alice = await flows.as(['alice'])
    const reading = flows.read(alice, ALICE, 'gate', undefined, { hold: 'gate' })
    const listed = await flows.listed(alice, 'gate')
    const refused = await submit(alice, 'gate', 'gate-1')
    await flows.read(alice, ALICE, 'key', undefined, { release: 'gate' })
    await reading
    expect([listed, refused]).toEqual([undefined, '待批准：所有者批准这个工作流后才能生成'])
  })

  it('is listed to no kernel client and run by none once its record could not be kept', async () => {
    const alice = await flows.as(['alice'])
    // A folder where the record goes, which no file can replace.
    const file = join(dir, 'flows', 'carried-models.json')
    await rm(file, { force: true })
    await mkdir(file)
    const read = await flows.read(alice, ALICE, 'leak').then(
      () => 'read',
      () => 'failed',
    )
    await rm(file, { recursive: true })
    expect([read, await flows.listed(alice, 'leak'), await submit(alice, 'leak', 'leak-1')]).toEqual([
      'failed',
      undefined,
      '待批准：所有者批准这个工作流后才能生成',
    ])
  })

  it('is listed to no kernel client and run by none once the read that listed it failed', async () => {
    const alice = await flows.as(['alice'])
    const read = await flows.read(alice, ALICE, 'spill', undefined, { fail: true }).then(
      () => 'read',
      (error: { code: string }) => error.code,
    )
    expect([read, await flows.listed(alice, 'spill'), await submit(alice, 'spill', 'spill-1')]).toEqual([
      'invalid',
      undefined,
      '待批准：所有者批准这个工作流后才能生成',
    ])
  })

  it('runs at once when the server’s owner brings it through a project kernel of theirs', async () => {
    const boss: Account = { id: 'boss', name: '主' }
    const own = await flows.as(['boss', 'alice'], 'boss')
    await flows.read(own, boss, 'lock')
    expect([(await flows.listed(own, 'lock'))?.approval, await submit(own, 'lock', 'lock-1', boss)]).toEqual([undefined, 'queued'])
  })

  it('shows its member the owner declined it, and refuses its check', async () => {
    const alice = await flows.as(['alice'])
    await flows.read(alice, ALICE, 'weir')
    const asked = await askedFor('weir')
    await flows.kernel.dispatch('downloadsDecline', [asked?.id], {})
    const checked = (await flows.kernel.dispatch('backendCheck', ['flows', { ...request, model: 'flow:weir' }], alice)) as CheckResult
    expect([(await flows.listed(alice, 'weir'))?.approval, checked]).toEqual([
      'declined',
      { ok: false, reason: '无权限：所有者拒绝了这个工作流' },
    ])
  })

  it('runs at once while the owner lets anyone’s run', async () => {
    const alice = await flows.as(['alice'])
    await flows.kernel.dispatch('carriedAnyone', [true], {})
    try {
      await flows.read(alice, ALICE, 'sluice')
      expect([(await flows.listed(alice, 'sluice'))?.approval, await submit(alice, 'sluice', 'sluice-1')]).toEqual([undefined, 'queued'])
    } finally {
      await flows.kernel.dispatch('carriedAnyone', [false], {})
    }
  })

  it('is not listed to a client that cannot name an account of those who brought it', async () => {
    const alice = await flows.as(['alice'])
    const bob = await flows.as(['bob'])
    await flows.read(alice, ALICE, 'race')
    const told = flows.kernel.personal('backend', ((await flows.kernel.dispatch('workerState', [], {})) as WorkerState).backend, {
      principal: bob.principal,
      client: undefined,
    })
    const alicesOwn = (await flows.listed(alice, 'race'))?.carriedBy
    const shown = ((await flows.kernel.dispatch('serverState', [], bob)) as ServerState).backend
    const engine = shown.backends.find((b) => b.id === 'flows')
    expect({
      alice: alicesOwn,
      bob: shown.models.some((m) => m.id === 'flow:race'),
      heard: told.models.some((m) => m.id === 'flow:race'),
      row: engine?.library?.items.some((item) => item.id === 'flow:race'),
      counted: engine?.modelCount === shown.models.filter((m) => m.backend === 'flows').length,
    }).toEqual({ alice: ['alice'], bob: false, heard: false, row: false, counted: true })
  })

  it('reaches a kernel client without its fields’ defaults, which are the values in the file of whoever brought it first', async () => {
    const alice = await flows.as(['alice'])
    await flows.read({}, undefined, 'flume')
    await flows.read(alice, ALICE, 'flume')
    const listed = await flows.listed(alice, 'flume')
    expect(listed?.fields?.map((f) => f.field)).toEqual([{ type: 'text', title: '气氛' }])
    expect(listed?.samplingDefaults).toBeUndefined()
    const { backend } = (await flows.kernel.dispatch('workerState', [], {})) as WorkerState
    expect(backend.models.find((m) => m.id === 'flow:flume')?.samplingDefaults).toEqual({ steps: 19, cfg: 4.5 })
  })

  it('stays removed for a project that carries it once the owner removed it, until someone drops it again', async () => {
    const alice = await flows.as(['alice'])
    await flows.read({}, undefined, 'dam')
    await flows.listed(alice, 'dam')
    await flows.kernel.dispatch('libraryCall', ['remove', ['flow:dam'], 'flows'], {})
    const again = await flows.read(alice, ALICE, 'dam', { model: 'flow:dam' })
    const gone = ((await flows.kernel.dispatch('serverState', [], alice)) as ServerState).backend.models.some((m) => m.id === 'flow:dam')
    await flows.read(alice, ALICE, 'dam')
    expect([again.found, gone, (await flows.listed(alice, 'dam'))?.approval]).toEqual([null, false, 'waiting'])
  })
})

describe('a workflow dropped on a kernel that runs on a server, or carried to a remote machine', () => {
  const MEMBER: Principal = {
    id: 'alice',
    name: '甲',
    kind: 'person',
    scopes: ['view', 'edit', 'run'],
    account: 'alice',
    createdAt: 0,
    expiresAt: null,
  }
  const kernels: Kernel[] = []
  let engine: Awaited<ReturnType<typeof flowsWorker>>

  beforeAll(async () => {
    engine = await flowsWorker(join(dir, 'flows-drop'))
  })
  afterAll(async () => {
    await Promise.all(kernels.splice(0).map((k) => k.close()))
    await engine.close()
  })

  /**
   * A kernel on the server of the flows worker, as a project of alice's, or of the people `accounts` of whom `owner` is
   * the server's owner, which runs the plugins its worker lists for it, once the worker told it its engine. With
   * `project`, the kernel serves that project alone.
   */
  async function onServer(
    name: string,
    { accounts = ['alice'], owner, project }: { accounts?: string[]; owner?: string; project?: string } = {},
  ) {
    const kernel = await createKernel({
      dataDir: join(dir, name, 'data'),
      projectsDir: join(dir, name, 'projects'),
      version: '1.2.3',
      principalHeader: true,
      pluginDirs: [engine.plugins],
      allowUnlistedPlugins: true,
      clientOf: { url: engine.url, token: await engine.token(accounts, owner) },
      // Each person's own folder, as a server's gateway keeps them.
      people: join(dir, name, 'people'),
      ...(project === undefined ? {} : { project }),
    })
    kernels.push(kernel)
    await vi.waitFor(async () => {
      const { serverState, backend } = await kernel.session()
      expect({ online: serverState?.online, flows: backend.backends.some((b) => b.id === 'flows@server') }).toEqual({
        online: true,
        flows: true,
      })
    })
    return kernel
  }

  /** A kernel of a computer of its own, which runs the flows engine too, once that engine reported. */
  async function desktop(name: string): Promise<Kernel> {
    const kernel = await createKernel({
      dataDir: join(dir, name, 'data'),
      projectsDir: join(dir, name, 'projects'),
      version: '1.2.3',
      pluginDirs: [engine.plugins],
      allowUnlistedPlugins: true,
    })
    kernels.push(kernel)
    await vi.waitFor(async () => expect((await kernel.session()).backend.backends.find((b) => b.id === 'flows')?.ready).toBe(true))
    return kernel
  }

  /** The recipe `kernel` reads of the file of workflow `flow` dropped by the person of `ctx`. */
  const drop = async (kernel: Kernel, flow: string, ctx: CallContext = {}) =>
    (await kernel.dispatch('jsonRecipe', [`${flow}.json`, JSON.stringify({ flow, mood: '雾' })], ctx)) as FoundRecipe | null

  /** Makes a card of `recipe` on `kernel`'s open project, as a page does. */
  async function card(kernel: Kernel, name: string, recipe: Recipe): Promise<void> {
    const params: ImageParams = { name, recipe, results: [], current: 0, size: 200, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
  }

  /** Drops the file of workflow `flow` on `kernel`'s open project and makes a card of it; answers its recipe. */
  async function dropped(kernel: Kernel, flow: string): Promise<Recipe> {
    const found = await drop(kernel, flow)
    if (!found) throw new Error('no importer read the workflow')
    await card(kernel, flow, found.recipe)
    return found.recipe
  }

  /** Whether backend `backend` of `kernel` lists model `flow:<flow>`, to person `principal` when given. */
  async function lists(kernel: Kernel, backend: string, flow: string, principal?: Principal): Promise<boolean> {
    const { backend: info } = principal ? ((await kernel.dispatch('session', [], { principal })) as Session) : await kernel.session()
    return info.models.some((m) => m.id === `flow:${flow}` && m.backend === backend)
  }

  /**
   * The folder of a project made on a computer of its own, which carries the files of workflows `flows`, each with a card
   * of it unless `cards` is false, and their recipes; the server's worker never read them.
   */
  async function madeElsewhere(name: string, flows: string[], cards = true): Promise<{ project: string; recipes: Recipe[] }> {
    const kernel = await desktop(name)
    try {
      const recipes: Recipe[] = []
      for (const flow of flows) {
        const found = await drop(kernel, flow)
        if (!found) throw new Error('no importer read the workflow')
        if (cards) await card(kernel, flow, found.recipe)
        recipes.push(found.recipe)
      }
      return { project: (await kernel.session()).project.dir, recipes }
    } finally {
      kernels.splice(kernels.indexOf(kernel), 1)
      await kernel.close()
    }
  }

  /** The accounts the worker is asked to read files for (`importerRead`), in the order asked, until `stop`. */
  function readsOnWorker(): { accounts: (string | undefined)[]; stop(): void } {
    const answer = engine.kernel.dispatch.bind(engine.kernel)
    const accounts: (string | undefined)[] = []
    const spy = vi.spyOn(engine.kernel, 'dispatch').mockImplementation((name, args, ctx) => {
      if (name === 'importerRead') accounts.push((args as unknown[])[5] === undefined ? undefined : ((args as unknown[])[5] as Account).id)
      return answer(name, args, ctx)
    })
    return { accounts, stop: () => spy.mockRestore() }
  }

  /** The worker's request to its owner for workflow `flow:<flow>`, once it is there. */
  const requested = (flow: string) =>
    vi.waitFor(async () => {
      const found = ((await engine.kernel.dispatch('downloadsRequested', [], {})) as RequestedDownload[]).find(
        (r) => r.workflow && r.name === `flow:${flow}`,
      )
      if (!found) throw new Error('the worker has no request for the workflow')
      return found
    })

  /** A PNG with `{ "flow": "<flow>" }` in its tEXt chunk `flow`, which the flows engine reads as that workflow. */
  async function flowPicture(flow: string): Promise<Uint8Array> {
    const { default: sharpOf } = await import('sharp')
    const png = await sharpOf({ create: { width: 96, height: 64, channels: 3, background: '#3a60c0' } })
      .png()
      .toBuffer()
    const body = Buffer.from(`tEXtflow\0${JSON.stringify({ flow, mood: 'mist' })}`, 'latin1')
    const head = Buffer.alloc(4)
    head.writeUInt32BE(body.length - 4, 0)
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(crc32(body), 0)
    // Before IEND, its last 12 bytes.
    return new Uint8Array(Buffer.concat([png.subarray(0, -12), head, body, crc, png.subarray(-12)]))
  }

  /** Adds the flows worker to `kernel` as a remote machine; answers its id once it is connected. */
  async function machine(kernel: Kernel): Promise<string> {
    const { id } = await kernel.machinesAdd({ name: '机房', transport: { kind: 'direct', url: engine.url, token: TOKEN }, billed: false })
    await vi.waitFor(async () => expect((await kernel.machinesList()).machines.find((m) => m.id === id)?.state.state).toBe('connected'))
    return id
  }

  it('makes a card on the model the server’s engine lists for it by the time the drop is answered', async () => {
    // The worker's news of its backends is held back, as it may come after the answer on a network.
    let holding = false
    const held: (() => void)[] = []
    const on = engine.kernel.on.bind(engine.kernel) as (
      channel: string,
      listener: (payload: unknown) => void,
      ...rest: unknown[]
    ) => () => void
    vi.spyOn(engine.kernel, 'on').mockImplementation(((channel: string, listener: (payload: unknown) => void, ...rest: unknown[]) =>
      on(
        channel,
        (payload) => (holding && channel === 'backend' ? held.push(() => listener(payload)) : listener(payload)),
        ...rest,
      )) as never)
    try {
      const kernel = await onServer('drop-server')
      holding = true
      const found = await drop(kernel, 'mill', { principal: MEMBER })
      // To the person who dropped it: someone else in the project is offered it once a card there carries its file.
      const listed = await lists(kernel, 'flows@server', 'mill', MEMBER)
      expect({ model: found?.recipe.model, source: found?.recipe.source?.model, refs: found?.recipe.refs, listed }).toEqual({
        model: 'flow:mill',
        source: 'flow:mill',
        refs: [],
        listed: true,
      })
    } finally {
      holding = false
      for (const send of held.splice(0)) send()
      vi.mocked(engine.kernel.on).mockRestore()
    }
  })

  it('has a connected remote machine read the workflows of the open project, so it lists them', async () => {
    const kernel = await desktop('drop-machine')
    await dropped(kernel, 'weir')
    const id = await machine(kernel)
    await vi.waitFor(async () => expect(await lists(kernel, `flows@${id}`, 'weir')).toBe(true))
  })

  it('does not connect a machine that is not connected to read a workflow there', async () => {
    const kernel = await desktop('drop-away')
    const id = await machine(kernel)
    await kernel.machinesDisconnect(id)
    const states: string[] = []
    kernel.on('machines', ({ machines }) => states.push(...machines.flatMap((m) => (m.id === id ? [m.state.state] : []))))
    const recipe = await dropped(kernel, 'lock')
    // A card after it names a model its file is not of, which no backend lists, so the same pass reads that file on this
    // computer once it is past the machine for the first card, and logs what it read.
    await card(kernel, 'mark', { ...recipe, model: 'flow:mark', source: { ...recipe.source!, model: 'flow:mark' } })
    await vi.waitFor(async () => expect((await kernel.logs()).entries.some((e) => e.message.includes('not as flow:mark'))).toBe(true))
    const { machines } = await kernel.machinesList()
    expect({ now: machines.find((m) => m.id === id)?.state.state, connecting: states.includes('connecting') }).toEqual({
      now: 'disconnected',
      connecting: false,
    })
  })

  it('leaves a workflow dropped on a server whose worker is older, without importerRead, as its parameters, and logs why', async () => {
    const answer = engine.kernel.dispatch.bind(engine.kernel)
    // A worker of the version before tells no importers in its state, and knows no importerRead.
    vi.spyOn(engine.kernel, 'dispatch').mockImplementation(async (name, args, ctx) => {
      if (name === 'importerRead') throw new KernelError('not-found', 'no call importerRead')
      const answered = await answer(name, args, ctx)
      if (name !== 'serverState') return answered
      const { importers: _importers, ...older } = answered as ServerState
      return older
    })
    try {
      const kernel = await onServer('drop-older')
      const found = await vi.waitFor(async () => {
        const read = await drop(kernel, 'sluice', { principal: MEMBER })
        if (!read) throw new Error('the plugin that reads parameters has not started yet')
        return read
      })
      const { entries } = await kernel.logs()
      expect({
        prompt: found.recipe.prompt,
        source: found.recipe.source,
        logged: entries.some((e) => e.message.includes('reads no file brought here')),
      }).toEqual({ prompt: 'sluice', source: undefined, logged: true })
    } finally {
      vi.mocked(engine.kernel.dispatch).mockRestore()
    }
  })

  it('makes a card of a picture dropped on a server on the workflow the server’s engine reads in it', async () => {
    const kernel = await onServer('picture-server')
    const asset = await kernel.importImage(await flowPicture('ford'))
    const info = (await kernel.dispatch('pictureInfo', [asset], { principal: MEMBER })) as PictureInfo
    expect({ model: info.recipe?.model, source: info.recipe?.source?.model }).toEqual({ model: 'flow:ford', source: 'flow:ford' })
  })

  it('offers a workflow a member dropped to someone else in the project while a card there carries its file, and tells them', async () => {
    const other: Principal = { ...MEMBER, id: 'bob', name: '乙', account: 'bob' }
    const kernel = await onServer('drop-shared', { accounts: ['alice', 'bob'] })
    const found = await drop(kernel, 'ash', { principal: MEMBER })
    const offered = (backend: BackendInfo) => backend.models.some((m) => m.id === 'flow:ash')
    const seen = (principal: Principal) => lists(kernel, 'flows@server', 'ash', principal)
    const before = { alice: await seen(MEMBER), bob: await seen(other) }
    /** Once the other person's stream says the workflow is offered to them, or that it is not. */
    const heard = (now: boolean) =>
      new Promise<void>((resolve) => {
        const stop = kernel.on('backend', (info) => {
          if (offered(kernel.personal('backend', info, { principal: other, client: undefined })) !== now) return
          stop()
          resolve()
        })
      })
    const carrying = heard(true)
    const params: ImageParams = { name: 'ash', recipe: found!.recipe, results: [], current: 0, size: 200, steps: [], outputs: {} }
    const made = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!made.ok) throw new Error(made.message)
    await carrying
    const shown = await seen(other)
    const gone = heard(false)
    await kernel.execute({ command: 'node.delete', args: { ids: [(made.result as { id: string }).id] } })
    await gone
    expect({ ...before, carried: shown, deleted: await seen(other) }).toEqual({ alice: true, bob: false, carried: true, deleted: false })
  })

  it('offers a workflow a member picked for a card to someone else in the project, who may run it once it is approved', async () => {
    const other: Principal = { ...MEMBER, id: 'bob', name: '乙', account: 'bob' }
    const kernel = await onServer('picked-shared', { accounts: ['alice', 'bob'] })
    const found = await drop(kernel, 'elm', { principal: MEMBER })
    // A card on another model, which alice then sets to the workflow from the model picker.
    const { source: _source, ...recipe } = found!.recipe
    await card(kernel, 'elm', { ...recipe, prompt: '榆树', model: 'flow:none', tier: 'standard' })
    const id = Object.keys((await kernel.session()).document.nodes)[0]!
    const request = { command: 'image.setRecipe', args: { id, recipe: { model: 'flow:elm' } } }
    expect(await kernel.dispatch('execute', [request], { principal: MEMBER })).toMatchObject({ ok: true })
    await vi.waitFor(async () => expect(await lists(kernel, 'flows@server', 'elm', other)).toBe(true))
    await engine.kernel.dispatch('downloadsApprove', [(await requested('elm')).id], {})
    expect(await kernel.dispatch('check', [id], { principal: other })).toEqual({ ok: true })
  })

  it('does not read a picture on the server’s worker for a person who may only view the project', async () => {
    const kernel = await onServer('picture-viewer')
    const asset = await kernel.importImage(await flowPicture('shoal'))
    const reads = readsOnWorker()
    try {
      const info = (await kernel.dispatch('pictureInfo', [asset], { principal: { ...MEMBER, scopes: ['view'] } })) as PictureInfo
      expect({ recipe: info.recipe, reads: reads.accounts }).toEqual({ recipe: null, reads: [] })
    } finally {
      reads.stop()
    }
  })

  it('reads the workflows of a project on the server’s worker for the first person whose page connects, not before', async () => {
    const { project } = await madeElsewhere('opened-elsewhere', ['dam'])
    const reads = readsOnWorker()
    try {
      const kernel = await onServer('opened-server', { project })
      const before = [...reads.accounts]
      const page = kernel.connect('alice-page', MEMBER)
      try {
        const asked = await requested('dam')
        expect({ before, by: asked.account.id, reads: reads.accounts }).toEqual({ before: [], by: 'alice', reads: ['alice'] })
      } finally {
        page()
      }
    } finally {
      reads.stop()
    }
  })

  it('reads the workflows of a project on the server’s worker for no one whose page may only view it', async () => {
    const { project } = await madeElsewhere('viewed-elsewhere', ['reed'])
    const reads = readsOnWorker()
    const pages: (() => void)[] = []
    try {
      const kernel = await onServer('viewed-server', { project, accounts: ['alice', 'bob'] })
      const viewer: Principal = { ...MEMBER, id: 'bob', name: '乙', scopes: ['view'], account: 'bob' }
      pages.push(kernel.connect('bob-page', viewer), kernel.connect('alice-page', MEMBER))
      const asked = await requested('reed')
      expect({ by: asked.account.id, reads: reads.accounts }).toEqual({ by: 'alice', reads: ['alice'] })
    } finally {
      for (const leave of pages) leave()
      reads.stop()
    }
  })

  it('connects to a server whose worker tells an importer of a name longer than it takes, leaving that importer out', async () => {
    const answer = engine.kernel.dispatch.bind(engine.kernel)
    // A manifest sets no length for an importer's name.
    vi.spyOn(engine.kernel, 'dispatch').mockImplementation(async (name, args, ctx) => {
      const answered = await answer(name, args, ctx)
      if (name !== 'serverState') return answered
      const state = answered as ServerState
      const long = { plugin: 'test.long', id: 'long', name: '长'.repeat(201), mime: ['application/json'] }
      return { ...state, importers: [...(state.importers ?? []), long] }
    })
    try {
      const kernel = await onServer('importer-long')
      const found = await drop(kernel, 'quay', { principal: MEMBER })
      const { entries } = await kernel.logs()
      expect({ source: found?.recipe.source?.model, logged: entries.some((e) => e.message.includes('cannot take')) }).toEqual({
        source: 'flow:quay',
        logged: true,
      })
    } finally {
      vi.mocked(engine.kernel.dispatch).mockRestore()
    }
  })

  it('reads a card a member pastes on a server for them, not for the person whose page connected last', async () => {
    const { project, recipes } = await madeElsewhere('pasted-elsewhere', ['pond'], false)
    const kernel = await onServer('pasted-server', { project, accounts: ['alice', 'boss'], owner: 'boss' })
    const boss: Principal = { ...MEMBER, id: 'boss', name: '主', scopes: [...ROLES.owner], account: 'boss', serverOwner: true }
    const pages = [kernel.connect('alice-page', MEMBER), kernel.connect('boss-page', boss)]
    try {
      const params: ImageParams = { name: 'pond', recipe: recipes[0]!, results: [], current: 0, size: 200, steps: [], outputs: {} }
      const create = { command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } }
      expect(await kernel.dispatch('execute', [create], { principal: MEMBER })).toMatchObject({ ok: true })
      expect((await requested('pond')).account.id).toBe('alice')
    } finally {
      for (const leave of pages) leave()
    }
  })
})

it('tells a kernel client a job’s phase with the worker’s files by their names', async () => {
  const data = join(dir, 'phase-paths')
  const { kernel, flow } = await pathsWorker(data)
  const served = await serve(kernel, { host: '127.0.0.1', port: 0 })
  try {
    const clients = new WorkerClients(data)
    const { client, token } = await clients.add('kernel', '项目')
    await clients.setAccounts(client.id, ['alice'])
    const principal = clients.verify(token) ?? undefined
    const { job } = (await kernel.dispatch('jobsSubmit', ['paths', { ...request, model: flow }, 'phase', ALICE], { principal })) as {
      job: string
    }
    const heard = await events(job, 0, token, `http://127.0.0.1:${served.port}`)
    expect(heard.flatMap((event) => (event.type === 'progress' ? [event.phase] : []))).toEqual(['loading a.json'])
  } finally {
    await served.close()
    await kernel.close()
  }
})

it('runs a job of a model it lists as on the processor alone while another holds the GPU', async () => {
  const data = join(dir, 'beside')
  await mkdir(join(dir, 'plugins-beside'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins-beside', 'fake-backend'))
  const { kernel, flow } = await pathsWorker(data, undefined, { id: `workflow:${data}/sam.onnx`, processorOnly: true })
  const served = await serve(kernel, { host: '127.0.0.1', port: 0 })
  try {
    const submit = async (backend: string, asked: JobRequest) =>
      ((await kernel.dispatch('jobsSubmit', [backend, asked, backend], {})) as { job: string }).job
    const picture = await submit('fake', { ...request, steps: 100_000 })
    const click = await submit('paths', { ...request, model: flow })
    expect((await events(click, 0, TOKEN, `http://127.0.0.1:${served.port}`)).at(-1)).toMatchObject({ type: 'failed' })
    expect(((await kernel.dispatch('jobsList', [], {})) as JobList).queue).toMatchObject([{ id: picture, state: 'running' }])
    await kernel.dispatch('jobsCancel', [picture], {})
  } finally {
    await served.close()
    await kernel.close()
  }
})

it.each<[string, (plugin: string, temp: string) => string]>([
  ['its plugin’s folder', (plugin) => plugin],
  ['its temp folder', (_, temp) => temp],
])('tells a job’s failure naming %s as no folder of a name', async (where, folder) => {
  const temp = join(dir, 'own-temp')
  await mkdir(temp, { recursive: true })
  const before = process.env.TMPDIR
  process.env.TMPDIR = temp
  const { kernel, flow } = await pathsWorker(
    join(dir, `fails-in-${where.replace(/\W/g, '-')}`),
    (plugin) => `cannot list ${folder(plugin, temp)}`,
  )
  const served = await serve(kernel, { host: '127.0.0.1', port: 0 })
  try {
    const { job } = (await kernel.dispatch('jobsSubmit', ['paths', { ...request, model: flow }, 'k'], {})) as { job: string }
    const ended = (await events(job, 0, TOKEN, `http://127.0.0.1:${served.port}`)).at(-1)
    expect(ended).toMatchObject({ type: 'failed', reason: 'cannot list <folder>', detail: 'raw: cannot list <folder>' })
  } finally {
    if (before === undefined) delete process.env.TMPDIR
    else process.env.TMPDIR = before
    await served.close()
    await kernel.close()
  }
})

it('makes a whole ids.key after a start that died writing one', async () => {
  const data = join(dir, 'died-ids-key')
  // A start killed mid-write leaves what it wrote so far.
  fs.writeFile = async (write, file, bytes) => {
    await write(file, (bytes as Uint8Array).subarray(0, 5))
    throw new Error('killed')
  }
  try {
    await expect(idsKey(data)).rejects.toThrow('killed')
  } finally {
    fs.writeFile = undefined
  }
  expect((await readdir(data)).filter((name) => name.endsWith('.tmp'))).toEqual([])
  expect(await idsKey(data)).toHaveLength(32)
})

it.each([
  // A file system that cannot sync a folder still gets a key.
  ['EINVAL', 32],
  // A disk that failed to write it does not.
  ['EIO', 'EIO'],
])('answers a folder sync that fails with %s with %j', async (code, answer) => {
  const data = join(dir, `sync-${code}`)
  await mkdir(data, { recursive: true })
  fs.syncFails = { path: data, code }
  try {
    const got = await idsKey(data).then(
      (key) => key.length,
      (error: NodeJS.ErrnoException) => error.code,
    )
    expect(got).toBe(answer)
  } finally {
    fs.syncFails = undefined
  }
})

it('makes ids.key where the file system has no links', async () => {
  const data = join(dir, 'no-links-ids-key')
  fs.link = () => Promise.reject(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }))
  try {
    const key = await idsKey(data)
    expect(await readFile(join(data, 'ids.key'))).toEqual(key)
  } finally {
    fs.link = undefined
  }
})

it('refuses to start with an ids.key that is no key, naming the file and saying to delete it', async () => {
  const data = join(dir, 'bad-ids-key')
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'ids.key'), 'short')
  await expect(
    createKernel({ dataDir: data, worker: true, version: '1.2.3', token: TOKEN, pluginDirs: [], fakeBackend: true }),
  ).rejects.toThrow(`${join(data, 'ids.key')} holds 5 bytes, not a key of 32. Delete it`)
})

it.each(['cny', '¥', 'RMB1', 'CN', ''])('refuses a GPU rate in the currency %j, which is no ISO 4217 code', async (currency) => {
  await expect(worker.dispatch('setGpuRate', [{ amount: 1, currency }], {})).rejects.toMatchObject({ code: 'invalid' })
})

it('lets no kernel client set the GPU rate its people pay', async () => {
  await expect(call(await kernelClient(['alice']), 'setGpuRate', { amount: 0.01, currency: 'CNY' })).rejects.toMatchObject({
    code: 'forbidden',
  })
})

it('tells its client its backends, library, downloads, runtimes and GPU in one answer', async () => {
  const state = (await worker.dispatch('workerState', [], {})) as WorkerState
  expect(state.backend.backends.map((b) => b.id)).toContain('fake')
  expect(state).toMatchObject({
    models: expect.any(Object),
    downloads: expect.any(Object),
    components: expect.any(Array),
    gpu: expect.any(Object),
  })
})

it.each<[string, Pick<Choice, 'file' | 'fileName'>, string | null]>([
  ['a choice of a hashed file with its SHA-256', { file: '/w/a.safetensors' }, 'a'.repeat(64)],
  ['a choice known by its file’s name only with the SHA-256 of the one file of that name', { fileName: 'a.safetensors' }, 'a'.repeat(64)],
  ['no choice of a file not hashed yet', { file: '/w/b.safetensors' }, null],
  ['no choice of a file its library does not hold', { file: '/w/elsewhere.safetensors' }, null],
  ['no choice of an ambiguous file name', { fileName: 'same.safetensors' }, null],
])('lists to its client %s and not its file, among the models and the offers alike', (_, file, sha256) => {
  const library = [
    { id: `sha256:${'a'.repeat(64)}`, sha256: 'a'.repeat(64), path: '/w/a.safetensors' },
    { id: 'path:/w/b.safetensors', path: '/w/b.safetensors' },
    { id: `sha256:${'c'.repeat(64)}`, sha256: 'c'.repeat(64), path: '/w/one/same.safetensors' },
    { id: `sha256:${'d'.repeat(64)}`, sha256: 'd'.repeat(64), path: '/w/two/same.safetensors' },
  ].map((e): ModelEntry => ({
    ...e,
    copies: [],
    kind: 'lora',
    format: 'safetensors',
    size: 1,
    modified: 0,
    downloaded: false,
    source: {},
    card: { name: 'x' },
  }))
  const choice = { id: 'x', name: 'x', ...file }
  const info = {
    models: [{ ...choice, tiers: [], backend: 'b', capabilities: [] }],
    runsOn: {},
    backends: [
      {
        id: 'b',
        name: 'b',
        plugin: 'p',
        ready: true,
        offers: { vaes: [choice], loras: [choice], controls: [{ ...choice, kinds: ['depth'] }], samplers: [], schedulers: [] },
      },
    ],
  } satisfies BackendInfo
  const listed = listedByWorker(info, library, String)
  const offers = listed.backends[0]?.offers
  const seen = (choices: Choice[] = []) => choices.map((c) => [c.sha256, c.file, c.fileName])
  const shown = sha256 === null ? [] : [[sha256, undefined, undefined]]
  expect([seen(listed.models), seen(offers?.vaes), seen(offers?.loras), seen(offers?.controls)]).toEqual([shown, shown, shown, shown])
  expect(listed.backends[0]?.unindexed).toBe(sha256 === null ? 1 : undefined)
})

it('a worker lists of a choice’s former ids only those that hold no path', () => {
  const choice = { id: 'flow', name: 'flow', formerIds: ['workflow:/w/flows/flow.json', 'worker:0123456789abcdef01234567'] }
  const info = {
    models: [{ ...choice, tiers: [], backend: 'b', capabilities: [] }],
    runsOn: {},
    backends: [
      {
        id: 'b',
        name: 'b',
        plugin: 'p',
        ready: true,
        offers: { vaes: [choice], loras: [choice], controls: [{ ...choice, kinds: ['depth'] }], samplers: [], schedulers: [] },
      },
    ],
  } satisfies BackendInfo
  const listed = listedByWorker(info, [], String)
  const offers = listed.backends[0]?.offers
  const former = (choices: Choice[] = []) => choices.map((c) => c.formerIds)
  const kept = [['worker:0123456789abcdef01234567']]
  expect([former(listed.models), former(offers?.vaes), former(offers?.loras), former(offers?.controls)]).toEqual([kept, kept, kept, kept])
})

it('lists to its client a choice of no file, such as a workflow, as it is', () => {
  const info = {
    models: [{ id: 'flow', name: 'flow', tiers: [], backend: 'b', capabilities: [] }],
    runsOn: {},
    backends: [],
  } satisfies BackendInfo
  expect(listedByWorker(info, [], String).models).toEqual(info.models)
})

it('lists what a model still lacks to its client without the worker’s paths', () => {
  const lacking = ['模型文件 /home/ann/ComfyUI/models/text_encoders/umt5_xxl_fp8.safetensors', '节点包 ComfyUI-KJNodes']
  const info = {
    models: [{ id: 'flow', name: 'flow', tiers: [], backend: 'b', capabilities: [], lacking }],
    runsOn: {},
    backends: [],
  } satisfies BackendInfo
  const listed = listedByWorker(info, [], (text) => withoutPaths(text, ['/home/ann']))
  expect(listed.models[0]?.lacking).toEqual(['模型文件 umt5_xxl_fp8.safetensors', '节点包 ComfyUI-KJNodes'])
})

it('lists why a backend cannot run, what it is busy with and its other words to its client without the worker’s paths', () => {
  // A file in its data folder, one in a folder it does not know, and the data folder itself.
  const said = '找不到 /srv/worker/engines/v1/main.py 和 /opt/x/y.bin，数据文件夹 /srv/worker'
  const choice = { id: 'v', name: 'v', note: said }
  const offers = { vaes: [choice], loras: [choice], controls: [{ ...choice, kinds: ['depth'] }], samplers: [], schedulers: [] }
  const info = {
    models: [{ id: 'm', name: 'm', tiers: [], backend: 'failed', capabilities: [], note: said }],
    runsOn: {},
    backends: [
      {
        id: 'failed',
        name: 'failed',
        plugin: 'p',
        ready: false,
        problem: said,
        key: { state: 'invalid', reason: said },
        library: {
          items: [{ id: 'v1', kind: 'engine', name: 'v1', state: 'failed', problem: said, detail: said, note: said, tip: said }],
          problem: said,
          unsupported: said,
        },
        offers,
      },
      { id: 'busy', name: 'busy', plugin: 'p', ready: false, busy: said, offers: { ...offers, vaes: [], loras: [], controls: [] } },
    ],
  } satisfies BackendInfo
  const listed = listedByWorker(info, [], (text) => withoutPaths(text, ['/srv/worker']))
  expect(listed).toEqual(JSON.parse(JSON.stringify(info).replaceAll(said, '找不到 main.py 和 y.bin，数据文件夹 <folder>')))
})

it.each(['/', '/s/share?k=key', '/mcp', '/thumbs/64/a.png'])('serves nothing at %s', async (path) => {
  expect((await fetch(`${base}${path}`, { headers: bearer })).status).toBe(404)
})

it('is not answered by a kernel that is not a worker', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(other, 'data'), projectsDir: join(other, 'projects'), version: '1.2.3' })
  try {
    await expect(kernel.dispatch('workerHello', [], {})).rejects.toMatchObject({ code: 'not-found' })
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

it('logs a machine connecting as news, which leaves the count of unseen warnings as it was', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({ dataDir: join(other, 'data'), projectsDir: join(other, 'projects'), version: '1.2.3' })
  try {
    const { unseen } = await kernel.logs()
    const machine = await kernel.machinesAdd({ name: '机房', transport: { kind: 'direct', url: base, token: TOKEN }, billed: false })
    await vi.waitFor(async () => {
      const { machines } = await kernel.machinesList()
      expect(machines.find((m) => m.id === machine.id)?.state.state).toBe('connected')
    })
    const logs = await kernel.logs()
    expect(logs.entries.filter((e) => e.message.includes('机房')).map((e) => [e.level, e.message])).toEqual([
      ['info', `machine 机房 (${machine.id}): connected`],
    ])
    expect(logs.unseen).toBe(unseen)
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

it('runs a kernel on a server’s worker with nothing of its own machine: no machine but 服务器, no runtimes, no model scan, no 素材库', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  // A model the kernel would list from its own folder, were it to look through it.
  await mkdir(join(other, 'data', 'models'), { recursive: true })
  await writeFile(join(other, 'data', 'models', 'here.safetensors'), 'weights')
  const kernel = await createKernel({
    dataDir: join(other, 'data'),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    clientOf: { url: base, token: await kernelClient(['alice']) },
  })
  try {
    await vi.waitFor(() => expect(kernel.machinesList()).resolves.toMatchObject({ machines: [{ id: 'server', name: '服务器' }] }))
    await vi.waitFor(async () => expect((await kernel.session()).serverState).toMatchObject({ online: true }))
    for (const [name, args] of [
      ['machinesRemove', ['server']],
      ['machinesRename', ['server', '我的']],
      ['machinesAdd', [{ name: '机房', transport: { kind: 'direct', url: base, token: 't' }, billed: false }]],
      ['componentCheck', []],
      ['openMaterials', []],
    ] as const)
      await expect(kernel.dispatch(name, args, {})).rejects.toMatchObject({ code: 'unavailable' })
    // The server still checks scopes and argument schemas before saying who manages a runtime.
    await expect(kernel.dispatch('envInstall', ['plugin', 'torch'], { principal: MEMBER_PAGE })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await expect(kernel.dispatch('envInstall', [], {})).rejects.toMatchObject({ code: 'invalid' })
    await expect(kernel.dispatch('envInstall', ['plugin', 'torch'], {})).rejects.toMatchObject({
      code: 'unavailable',
      message: '服务器的运行环境由所有者管理',
    })
    expect((await kernel.session()).models.models.map((m) => m.card.name)).not.toContain('here')
    expect((await kernel.session()).components).toEqual([])
    for (const name of ['machines.json', 'materials'])
      await expect(stat(join(other, 'data', name))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

it('tells the pages of a kernel on the server when its gateway says the machine shuts down at the cost cap', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const listeners: ((message: ShellMessage) => void)[] = []
  const gateway = new GatewayLink(
    () => undefined,
    (listener) => listeners.push(listener),
  )
  const project = join(other, 'projects', '海边')
  await mkdir(project, { recursive: true })
  await writeFile(join(project, 'project.json'), JSON.stringify({ version: FORMAT, name: '海边', document: { nodes: {}, edges: {} } }))
  const kernel = await createKernel({
    dataDir: join(other, 'data'),
    projectsDir: join(other, 'projects'),
    project,
    version: '1.2.3',
    principalHeader: true,
    gateway,
    clientOf: { url: base, token: await kernelClient(['alice']) },
  })
  try {
    await vi.waitFor(async () => expect((await kernel.session()).serverState).toMatchObject({ online: true }))
    const told = new Promise<ServerInfo>((resolve) => kernel.on('server', (info) => info.closing && resolve(info)))
    for (const listener of listeners) listener({ type: 'server-closing', at: 1_765_000_000_000, reason: 'cap' })

    expect((await told).closing).toEqual({ at: 1_765_000_000_000, reason: 'cap' })
    expect((await kernel.session()).serverState?.closing).toEqual({ at: 1_765_000_000_000, reason: 'cap' })
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

it('gives a page that may only look the server’s state and not the downloads of the kernel’s machine', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const kernel = await createKernel({
    dataDir: join(other, 'data'),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    clientOf: { url: base, token: await kernelClient(['alice']) },
  })
  const viewer: Principal = { id: 'alice', name: '甲', kind: 'person', scopes: ['view'], account: 'alice', createdAt: 0, expiresAt: null }
  try {
    await vi.waitFor(async () => expect((await kernel.session()).serverState).toMatchObject({ online: true }))
    const session = (await kernel.dispatch('session', [], { principal: viewer })) as Session
    expect(session.serverState).toMatchObject({ online: true, view: { disk: { size: expect.any(Number) } } })
    expect(session.downloads.downloads).toEqual([])
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

/** A page of the server's owner, and one of a member, as the gateway names them to a kernel on the server. */
const OWNER_PAGE: Principal = { id: 'o', name: '主', kind: 'person', scopes: [...ROLES.owner], account: 'o', createdAt: 0, expiresAt: null }
const MEMBER_PAGE: Principal = { ...OWNER_PAGE, id: 'm', name: '成员', scopes: [...ROLES.member], account: 'm' }

it('lets a member withdraw their own download request from their page, and no one else on the same project’s kernel', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const token = await kernelClient(['m', 'n'])
  const kernel = await createKernel({
    dataDir: join(other, 'data'),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    clientOf: { url: base, token },
  })
  const sharedWith: Principal = { ...MEMBER_PAGE, id: 'n', name: '乙', account: 'n' }
  try {
    const id = await call<string>(token, 'downloadsStart', DOWNLOAD, { id: 'm', name: '成员' })
    await vi.waitFor(async () => expect((await kernel.session()).serverState?.view?.requests.map((r) => r.id)).toEqual([id]))
    await expect(kernel.dispatch('cancelDownload', [id], { principal: sharedWith })).rejects.toMatchObject({ code: 'not-found' })
    await kernel.dispatch('cancelDownload', [id], { principal: MEMBER_PAGE })
    expect(await call(TOKEN, 'downloadsRequested')).toEqual([])
  } finally {
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

it('gives each page of a shared project’s kernel only its own person’s download speeds and sources', async () => {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const token = await kernelClient(['m', 'n'])
  const kernel = await createKernel({
    dataDir: join(other, 'data'),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    clientOf: { url: base, token },
  })
  const sharedWith: Principal = { ...MEMBER_PAGE, id: 'n', name: '乙', account: 'n' }
  const wanted = { ...DOWNLOAD, urls: ['http://127.0.0.1:1/shared.safetensors'], file: 'shared.safetensors', name: 'shared' }
  const downloadOf = async (principal: Principal, id: string) =>
    ((await kernel.dispatch('session', [], { principal })) as Session).serverState?.view?.downloads.find((d) => d.id === id)
  await call(TOKEN, 'downloadsAnyone', true)
  try {
    const id = await call<string>(token, 'downloadsStart', wanted, { id: 'm', name: '成员' })
    await vi.waitFor(async () => expect((await downloadOf(MEMBER_PAGE, id))?.mine).toMatchObject({ account: 'm' }))
    expect(await downloadOf(sharedWith, id)).not.toHaveProperty('mine')
    await call(TOKEN, 'cancelDownload', id)
  } finally {
    await call(TOKEN, 'downloadsAnyone', false)
    await kernel.close()
    await rm(other, { recursive: true, force: true })
  }
})

/**
 * Plugin `id` at `version` packed as an archive, with a choice setting `quality` of `low` or `high`, what `more`
 * declares, `files` by their paths in it and the manifest's fields `top`; answers its file.
 */
async function pluginArchive(
  id: string,
  version = '1.0.0',
  more: Record<string, unknown> = {},
  files: Record<string, string> = {},
  top: Record<string, unknown> = {},
): Promise<string> {
  const folder = await mkdtemp(join(dir, 'archive-'))
  await mkdir(join(folder, 'plugin'))
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(folder, 'plugin', name)), { recursive: true })
    await writeFile(join(folder, 'plugin', name), text)
  }
  const manifest = {
    schemaVersion: 2,
    id,
    version,
    name: id,
    engines: { '@picreation/plugin-api': `^${API_VERSION}` },
    ...top,
    contributes: {
      settings: {
        quality: {
          type: 'choice',
          title: '质量',
          options: [
            { value: 'low', title: '低' },
            { value: 'high', title: '高' },
          ],
        },
      },
      ...more,
    },
  }
  await writeFile(join(folder, 'plugin', 'manifest.json'), JSON.stringify(manifest))
  execFileSync('tar', ['-czf', join(folder, 'plugin.tar.gz'), '-C', folder, 'plugin'])
  return join(folder, 'plugin.tar.gz')
}

/** The project a test's kernel on a server serves, whose data folder is `<root>/kernels/<it>`. */
const PROJECT = 'p'

/** A call as the gateway forwards a person's request to a kernel: in the request it gave an id. */
type Forwarded = CallContext & { principal: Principal; request: string }

/**
 * The server's gateway under `root` as a kernel on it reaches it to act on the worker at `url` as its admin, with
 * `token`: the gateway's own registry of the requests it forwards (`WorkerAdmin`) behind the kernel's line to it, in
 * place of the IPC channel. `as` forwards a person's request, open until the test ends; `asked` is what the kernel
 * asked of the gateway, by op and call, `told` what the gateway told the kernel, and `heard` the worker's events the
 * gateway heard (`hear`).
 */
function gatewayOf(root: string, url: string, token: string) {
  const listeners = new Set<(message: ShellMessage) => void>()
  const asked: string[] = []
  const told: ShellMessage[] = []
  const heard: { type: string; data: string }[] = []
  const admin = new WorkerAdmin({
    root,
    call: (name, args) => new WorkerClient(url, token, new AbortController().signal).call(name, args),
    put: (sha256, file, size) => new WorkerClient(url, token, new AbortController().signal).put(sha256, file, size),
    tell: (message) => {
      told.push(message)
      for (const listener of listeners) listener(message)
    },
  })
  const ask = (op: WorkerAsk['op'], given: Omit<WorkerAsk, 'op'>) => {
    asked.push('name' in given ? `${op}:${given.name}` : op)
    return admin.answer(PROJECT, { op, ...given } as WorkerAsk)
  }
  const link: WorkerLink = {
    ask: ask as WorkerLink['ask'],
    on: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
  const as = (principal: Principal, events = false): Forwarded => ({ principal, request: admin.open(PROJECT, principal, events).id })
  const hear = (type: string, data: string) => {
    heard.push({ type, data })
    admin.heard(type, data)
  }
  return { admin, link, as, asked, told, heard, hear }
}

/**
 * Runs `use` with a kernel on a server whose worker is the test's, which its owner administers through the gateway,
 * which hears the worker's events as it does.
 */
async function onServer(
  use: (kernel: Kernel, gateway: ReturnType<typeof gatewayOf>) => Promise<void>,
  pluginDirs: string[] = [],
): Promise<void> {
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const gateway = gatewayOf(other, base, TOKEN)
  const hearing = new AbortController()
  const events = await new WorkerClient(base, TOKEN, hearing.signal).stream('/events')
  const heard = (async () => {
    for await (const { type, data } of events) gateway.hear(type, data)
  })().catch(() => undefined)
  const kernel = await createKernel({
    dataDir: join(other, 'kernels', PROJECT),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    pluginDirs,
    principalHeader: true,
    clientOf: { url: base, token: await kernelClient(['o', 'm']), admin: gateway.link },
  })
  try {
    await use(kernel, gateway)
  } finally {
    await kernel.close()
    hearing.abort()
    await heard
    await rm(other, { recursive: true, force: true })
  }
}

/** Opens `kernel`'s page `client` of `principal` and answers `accept` to the next question put to it; resolves with the question. */
function answerNext(kernel: Kernel, principal: Principal, client: string): Promise<PendingAsk> {
  const leave = kernel.connect(client, principal)
  return new Promise((resolve) => {
    const stop = kernel.on(
      'asks',
      (asks) => {
        const [ask] = asks
        if (!ask) return
        stop()
        void kernel.dispatch('answerAsk', [ask.id, { action: 'accept', values: {} }], { principal, client }).then(() => {
          leave()
          resolve(ask)
        })
      },
      principal,
    )
  })
}

/** Where the worker keeps a plugin installed on it. */
const onWorker = (id: string) => join(dir, 'data', 'installed-plugins', id, 'manifest.json')

it('installs the plugin archive an owner’s page sends among the server worker’s plugins', async () => {
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const source = await kernel.uploadPluginArchive(createReadStream(await pluginArchive('test.owned')), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
    await expect(stat(onWorker('test.owned'))).resolves.toBeTruthy()
  })
})

it('sets the GPU rate an owner’s page saves on the server’s worker, and refuses a member’s', async () => {
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const rate = { amount: 2, currency: 'CNY' }
    await expect(kernel.dispatch('serverWorker', ['setGpuRate', [rate]], { principal: MEMBER_PAGE })).rejects.toMatchObject({
      code: 'forbidden',
    })
    await kernel.dispatch('serverWorker', ['setGpuRate', [rate]], asOwner)
    try {
      expect(await worker.dispatch('workerHello', [], {})).toMatchObject({ rate })
    } finally {
      await worker.dispatch('setGpuRate', [null], {})
    }
  })
})

it('asks the gateway nothing of the server’s worker for a member’s pages, which hear the kernel’s own channels', async () => {
  await onServer(async (kernel, { as, asked }) => {
    for (const channel of ['plugins', 'components', 'envs', 'downloads', 'models', 'gpu'] as const)
      kernel.on(channel, () => undefined, MEMBER_PAGE, as(MEMBER_PAGE, true).request)
    await kernel.dispatch('session', [], as(MEMBER_PAGE))
    await kernel.dispatch('firstRun', [], as(MEMBER_PAGE))
    expect(asked).toEqual([])
  })
})

it('refuses an owner’s call on the server’s worker made in no request of theirs, as an agent’s tool would make it', async () => {
  await onServer(async (kernel, { asked }) => {
    const rate = { amount: 2, currency: 'CNY' }
    await expect(kernel.dispatch('serverWorker', ['setGpuRate', [rate]], { principal: OWNER_PAGE })).rejects.toMatchObject({
      code: 'unavailable',
    })
    expect(asked).toEqual([])
  })
})

it('tells an owner’s page of the worker’s channels while its stream is open, and the gateway tells the kernel none once it closes', async () => {
  const elsewhere = await mkdtemp(join(dir, 'models-'))
  await writeFile(join(elsewhere, 'before.safetensors'), 'weights heard')
  await writeFile(join(elsewhere, 'after.safetensors'), 'weights not heard')
  await onServer(async (kernel, { as, admin, told, heard }) => {
    const stream = admin.open(PROJECT, OWNER_PAGE, true)
    const paths: unknown[] = []
    const stop = kernel.on('models', (models) => paths.push(...models.models.map((m) => m.path)), OWNER_PAGE, stream.id)
    await kernel.dispatch('importModels', [[join(elsewhere, 'before.safetensors')]], as(OWNER_PAGE))
    await vi.waitFor(() => expect(paths).toContain(join(elsewhere, 'before.safetensors')))
    stop()
    stream.close()
    const since = told.length
    await kernel.dispatch('importModels', [[join(elsewhere, 'after.safetensors')]], as(OWNER_PAGE))
    await vi.waitFor(() => expect(heard.some((e) => e.type === 'models' && e.data.includes('after.safetensors'))).toBe(true))
    expect(told.slice(since)).toEqual([])
  })
})

it('reads the worker’s channels anew for an owner’s open page once the worker started again', async () => {
  await onServer(async (kernel, { as, admin }) => {
    let read = 0
    kernel.on('envs', () => read++, OWNER_PAGE, as(OWNER_PAGE, true).request)
    await vi.waitFor(() => expect(read).toBe(1))
    admin.started()
    await vi.waitFor(() => expect(read).toBe(2))
  })
})

it('reads the worker’s channels anew through another owner’s stream when the first one’s request has just ended', async () => {
  await onServer(async (kernel, { admin, asked, hear }) => {
    const first = admin.open(PROJECT, OWNER_PAGE, true)
    const second = admin.open(PROJECT, OWNER_PAGE, true)
    const envs: unknown[] = []
    kernel.on('envs', (payload) => envs.push(payload), OWNER_PAGE, first.id)
    await vi.waitFor(() => expect(envs).toHaveLength(1))
    kernel.on('envs', () => undefined, OWNER_PAGE, second.id)
    // The second stream's follow waits on no I/O, so it is done by the next turn, and found the worker read already.
    await new Promise((resolve) => setImmediate(resolve))
    expect(asked.filter((ask) => ask === 'worker:workerState')).toHaveLength(1)
    // The gateway ends a request as its answer ends, a moment before the kernel lets go of the stream.
    first.close()
    admin.started()
    const after = [{ id: 'after-restart' }]
    // Heard only once the kernel read the worker anew, which it can through the second stream alone.
    await vi.waitFor(() => {
      hear('envs', JSON.stringify(after))
      expect(envs).toContainEqual(after)
    })
  })
})

it('gives an owner’s page the server’s queue with another person’s job but not what it draws, and cancels it', async () => {
  const a = await kernelClient(['alice'])
  await call(TOKEN, 'queuePause')
  try {
    const { job } = await call<{ job: string }>(a, 'jobsSubmit', 'fake', request, 'listed', ALICE)
    await onServer(async (kernel, { as }) => {
      const asOwner = as(OWNER_PAGE)
      const list = (await kernel.dispatch('serverWorker', ['jobsList', []], asOwner)) as JobList
      expect(list).toMatchObject({ paused: true, queue: [{ id: job, account: ALICE, model: request.model, state: 'queued' }] })
      expect(JSON.stringify(list)).not.toContain(request.prompt)
      await kernel.dispatch('serverWorker', ['jobsCancel', [job]], asOwner)
      expect(((await worker.dispatch('jobsList', [], {})) as JobList).queue).toEqual([])
    })
  } finally {
    await call(TOKEN, 'queueResume')
  }
})

it('asks the owner’s page before approving a member’s download of a file that may run code', async () => {
  const m = await kernelClient(['m'])
  const id = await call<string>(m, 'downloadsStart', { ...DOWNLOAD, file: 'asked.ckpt' }, { id: 'm', name: '成员' })
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const asked = answerNext(kernel, OWNER_PAGE, 'tab-o')
    await kernel.dispatch('serverWorker', ['downloadsApprove', [id]], { ...asOwner, client: 'tab-o' })
    expect((await asked).title).toBe('「asked.ckpt」是 CKPT 格式，可能含有可执行代码')
    expect(await queued()).toContain(id)
  })
  await worker.dispatch('cancelDownload', [id], {})
})

/**
 * Site `hub` of plugin `test.hub`, whose page `https://hub.example/m/<id>` offers the model 像素 with its file
 * `pixel.safetensors`, served from a port nothing listens on, so a download started fails at once, on this machine.
 */
const HUB = {
  schemaVersion: 1,
  id: 'hub',
  name: 'Hub',
  home: 'https://hub.example/',
  hosts: ['hub.example', '127.0.0.1'],
  pages: [
    {
      id: 'model',
      match: { hostname: 'hub.example', pathname: '/m/:id' },
      requests: { model: { url: 'https://hub.example/api/{{params.id}}' } },
      offer: {
        card: { name: '{{model.name}}' },
        files: { each: 'model.files[]', as: 'f', name: '{{f}}', path: '{{params.id}}/{{f}}', url: 'https://127.0.0.1:1/files/{{f}}' },
      },
    },
  ],
}

/**
 * Installs `HUB` on the server as the owner, in their request `asOwner`, reads its model page and, after `asking` if
 * given, downloads the file in the request `as`, then has `after` read the page again as they do, if given, and removes it.
 */
async function hubDownload(
  kernel: Kernel,
  asOwner: Forwarded,
  as: Forwarded,
  { asking, after }: { asking?: () => Promise<unknown>; after?: (read: () => Promise<SiteOffer>) => Promise<void> } = {},
): Promise<ModelDownloadResult> {
  const archive = await pluginArchive('test.hub', '1.0.0', { sites: ['sites/hub.json'] }, { 'sites/hub.json': JSON.stringify(HUB) })
  const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
  await kernel.dispatch('installPlugin', [source], asOwner)
  try {
    const answers = { model: { status: 200, body: { name: '像素', files: ['pixel.safetensors'] } } }
    const read = async () => {
      const next = (await kernel.dispatch('siteStep', ['hub', 'https://hub.example/m/1', answers], as)) as SiteStep
      if (!('offer' in next)) throw new Error('no offer yet')
      return next.offer
    }
    const offer = await vi.waitFor(read)
    const files = [offer.files[0]!.id]
    await asking?.()
    const result = (await kernel.dispatch('downloadModel', [{ offer: offer.id, files }], as)) as ModelDownloadResult
    await after?.(read)
    return result
  } finally {
    await kernel.dispatch('removePlugin', ['test.hub'], asOwner)
  }
}

it('stops a download on the server through the initiating project kernel after the page call has ended', async () => {
  await onServer(
    async (kernel, { as }) => {
      const stop = new AbortController()
      const finished: Promise<unknown>[] = []
      let cancelled = 0
      try {
        const result = await workUnderWay.run(
          {
            signal: stop.signal,
            agent: randomUUID(),
            file: () => expect.fail('No download belongs on the project kernel.'),
            follow: (done) => finished.push(done),
            stopped: () => cancelled++,
          },
          () => hubDownload(kernel, as(OWNER_PAGE), as(MEMBER_PAGE)),
        )
        expect(result.requested).toEqual([expect.any(String)])
        const outcome = Promise.allSettled(finished)
        stop.abort()
        expect(await outcome).toMatchObject([{ status: 'rejected' }])
        expect(cancelled).toBe(1)
        expect(await call(TOKEN, 'downloadsRequested')).toEqual([])
      } finally {
        await call(TOKEN, 'cancelAccount', 'm')
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('reads a site’s model page for a member’s page, and sends their download of it to the server’s worker as a request, with no download started', async () => {
  await onServer(
    async (kernel, { as }) => {
      try {
        const result = await hubDownload(kernel, as(OWNER_PAGE), as(MEMBER_PAGE))
        expect(result).toMatchObject({ queued: [], requested: [expect.any(String)] })
        const [id] = result.requested ?? []
        expect(await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).toEqual([
          expect.objectContaining({ id, account: { id: 'm', name: '成员' }, file: 'hub/1/pixel.safetensors' }),
        ])
        expect(await queued()).not.toContain(id)
      } finally {
        await call(TOKEN, 'cancelAccount', 'm')
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('marks the file of a model page a member asked for 等待批准 when they read the page again at once, by what their request is of', async () => {
  const other = await kernelClient(['n'])
  await onServer(
    async (kernel, { as }) => {
      try {
        await hubDownload(kernel, as(OWNER_PAGE), as(MEMBER_PAGE), {
          // Another person's request a moment before holds back the worker's news of the member's (`atMostEvery`).
          asking: () => call(other, 'downloadsStart', DOWNLOAD, { id: 'n', name: '另一位' }),
          after: async (read) => {
            const request = (await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).find((r) => r.account.id === 'm')
            expect((await read()).files[0]).toMatchObject({ request: request!.offered, asked: 'waiting' })
          },
        })
      } finally {
        await call(TOKEN, 'cancelAccount', 'm')
        await call(TOKEN, 'cancelAccount', 'n')
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('shows the file of a model page as no longer asked for when a member who withdrew their request reads the page again at once', async () => {
  const other = await kernelClient(['n'])
  await onServer(
    async (kernel, { as }) => {
      try {
        await hubDownload(kernel, as(OWNER_PAGE), as(MEMBER_PAGE), {
          after: async (read) => {
            const request = (await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).find((r) => r.account.id === 'm')
            // Another person's request a moment before holds back the worker's news of the withdrawal (`atMostEvery`).
            await call(other, 'downloadsStart', DOWNLOAD, { id: 'n', name: '另一位' })
            await kernel.dispatch('cancelDownload', [request!.id], as(MEMBER_PAGE))
            expect((await read()).files[0]).not.toHaveProperty('asked')
          },
        })
      } finally {
        await call(TOKEN, 'cancelAccount', 'm')
        await call(TOKEN, 'cancelAccount', 'n')
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

/** A browser extension paired to `page`'s person, as the gateway names it: `sites` alone, and whether it is the owner's. */
const extensionOf = (page: Principal, serverOwner: boolean): Principal => ({
  ...page,
  scopes: ['sites'],
  device: { id: `${page.id}-ext`, name: '扩展', kind: 'extension' },
  ...(serverOwner ? { serverOwner: true } : {}),
})

it.each([
  // The owner's own, which they would otherwise have to approve themselves.
  ['the owner’s', extensionOf(OWNER_PAGE, true), { started: true, requests: 0 }],
  ['a member’s', extensionOf(MEMBER_PAGE, false), { started: false, requests: 1 }],
])('starts a download from %s browser extension at once only when it is the owner’s', async (_, extension, expected) => {
  await onServer(
    async (kernel, { as }) => {
      const result = await hubDownload(kernel, as(OWNER_PAGE), as(extension))
      try {
        const [id] = result.queued
        const started = id !== undefined && (await queued()).includes(id)
        const requests = (await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')).length
        expect({ started, requests }).toEqual(expected)
      } finally {
        for (const id of result.queued) await worker.dispatch('cancelDownload', [id], {})
        await call(TOKEN, 'cancelAccount', extension.account)
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

/**
 * Backend `shelf` (书架) of plugin `test.shelf`, whose library offers the model 甲模型 and an engine build; downloading
 * one only marks it 下载中.
 */
const SHELF = `export function activate(context) {
  const items = [
    { id: 'model:a', kind: 'model', name: '甲模型', size: 7, state: 'available' },
    { id: 'engine:x', kind: 'engine', name: '引擎', state: 'available' },
  ]
  const listeners = new Set()
  context.backends.register({
    id: 'shelf',
    catalog: () => ({ ready: true, models: [], capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
    onCatalog: () => () => {},
    check: async () => ({ ok: true }),
    generate: async () => ({}),
    library: {
      state: () => ({ items: items.map((i) => ({ ...i })) }),
      onChange: (listener) => {
        listeners.add(listener)
        return () => listeners.delete(listener)
      },
      download: (id) => {
        items.find((i) => i.id === id).state = 'downloading'
        for (const listener of listeners) listener()
      },
      cancel: () => {},
      remove: async () => {},
      refresh: async () => {},
    },
  })
}`

it('keeps a member’s download of a model of the server engine’s library as a request, started only once the owner approves it', async () => {
  const archive = await pluginArchive(
    'test.shelf',
    '1.0.0',
    { backends: [{ id: 'shelf', name: '书架' }] },
    { 'host.mjs': SHELF },
    { host: 'host.mjs' },
  )
  const shelf = async () =>
    ((await worker.dispatch('workerState', [], {})) as WorkerState).backend.backends.find((b) => b.id === 'shelf')?.library?.items ?? []
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
    try {
      await vi.waitFor(async () => expect(await shelf()).not.toEqual([]))
      // Asked twice, as by a second click before the owner decides: one request.
      await kernel.dispatch('libraryCall', ['download', ['model:a'], 'shelf@server'], { principal: MEMBER_PAGE })
      await kernel.dispatch('libraryCall', ['download', ['model:a'], 'shelf@server'], { principal: MEMBER_PAGE })
      const requested = await call<RequestedDownload[]>(TOKEN, 'downloadsRequested')
      const [asked] = requested
      expect(requested).toHaveLength(1)
      expect(asked).toMatchObject({
        account: { id: 'm', name: '成员' },
        name: '甲模型',
        size: 7,
        engine: '书架',
        sources: [],
        offered: itemOffered('shelf', 'model:a'),
      })
      expect((await shelf()).find((i) => i.id === 'model:a')?.state).toBe('available')
      await kernel.dispatch('serverWorker', ['downloadsApprove', [asked!.id]], asOwner)
      await vi.waitFor(async () => expect((await shelf()).find((i) => i.id === 'model:a')?.state).toBe('downloading'))
      expect(await call(TOKEN, 'downloadsRequested')).toEqual([])
    } finally {
      await kernel.dispatch('removePlugin', ['test.shelf'], asOwner)
    }
  })
})

it('refuses a kernel client’s download of an engine build of a backend’s library, which is code the admin installs', async () => {
  const archive = await pluginArchive(
    'test.shelf',
    '1.0.0',
    { backends: [{ id: 'shelf', name: '书架' }] },
    { 'host.mjs': SHELF },
    { host: 'host.mjs' },
  )
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
    try {
      const a = await kernelClient(['alice'])
      await vi.waitFor(async () => expect(await call(a, 'libraryRequest', 'shelf', 'model:a', ALICE)).toEqual(expect.any(String)))
      await expect(call(a, 'libraryRequest', 'shelf', 'engine:x', ALICE)).rejects.toMatchObject({ code: 'forbidden' })
      await call(TOKEN, 'cancelAccount', 'alice')
    } finally {
      await kernel.dispatch('removePlugin', ['test.shelf'], asOwner)
    }
  })
})

it('refuses a member’s plugin install before it reaches the worker', async () => {
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const archive = await pluginArchive('test.members')
    await expect(kernel.uploadPluginArchive(createReadStream(archive), as(MEMBER_PAGE))).rejects.toMatchObject({ code: 'forbidden' })
    const sent = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
    await expect(kernel.dispatch('installPlugin', [sent], { principal: MEMBER_PAGE })).rejects.toMatchObject({ code: 'forbidden' })
    await expect(stat(onWorker('test.members'))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

it('saves the setting an owner’s page gives a plugin on the server’s worker', async () => {
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const source = await kernel.uploadPluginArchive(createReadStream(await pluginArchive('test.tuned')), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
    await kernel.dispatch('savePluginSetting', ['test.tuned', 'quality', 'high'], asOwner)
    const { plugins } = (await worker.dispatch('workerState', [], {})) as WorkerState
    expect(plugins.plugins.find((p) => p.id === 'test.tuned')?.settings[0]?.value).toBe('high')
  })
})

it('imports a model at the path an owner’s page names on the server, outside their own folder', async () => {
  const elsewhere = await mkdtemp(join(dir, 'models-'))
  await writeFile(join(elsewhere, 'shared.safetensors'), 'weights')
  await onServer(async (kernel, { as }) => {
    const owner = { ...OWNER_PAGE, root: await mkdtemp(join(dir, 'people-')) }
    await kernel.dispatch('importModels', [[join(elsewhere, 'shared.safetensors')]], as(owner))
    await vi.waitFor(async () =>
      expect(((await worker.dispatch('workerState', [], {})) as WorkerState).models.models.map((m) => m.path)).toContain(
        join(elsewhere, 'shared.safetensors'),
      ),
    )
  })
})

it('tells an owner’s page of the worker’s models as they change, and a member’s page of the kernel’s', async () => {
  const elsewhere = await mkdtemp(join(dir, 'models-'))
  await writeFile(join(elsewhere, 'told.safetensors'), 'weights')
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const owner: unknown[] = []
    const member: unknown[] = []
    kernel.on('models', (models) => owner.push(...models.models.map((m) => m.path)), OWNER_PAGE, as(OWNER_PAGE, true).request)
    kernel.on('models', (models) => member.push(...models.models.map((m) => m.path)), MEMBER_PAGE, as(MEMBER_PAGE, true).request)
    await kernel.dispatch('importModels', [[join(elsewhere, 'told.safetensors')]], asOwner)
    await vi.waitFor(() => expect(owner).toContain(join(elsewhere, 'told.safetensors')))
    expect(member).not.toContain(join(elsewhere, 'told.safetensors'))
  })
})

it('names the engines an owner’s page finds the worker’s models by as the page lists them, and finds a model by one of them', async () => {
  const elsewhere = await mkdtemp(join(dir, 'models-'))
  const file = join(elsewhere, 'named.safetensors')
  await writeFile(file, weights('run on the server'))
  // Backend `runner` of plugin `test.runner`, which runs that file.
  const runner = `export function activate(context) {
    context.backends.register({
      id: 'runner',
      catalog: () => ({ ready: true, models: [{ id: 'named', name: 'named', fileName: 'named.safetensors', tiers: ['high'] }], capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [] }),
      onCatalog: () => () => {},
      check: async () => ({ ok: true }),
      generate: async () => ({}),
    })
  }`
  const archive = await pluginArchive(
    'test.runner',
    '1.0.0',
    { backends: [{ id: 'runner', name: '跑步机' }] },
    { 'host.mjs': runner },
    { host: 'host.mjs' },
  )
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
    try {
      await kernel.dispatch('importModels', [[file]], asOwner)
      const named = (page: ModelsPage) => page.models.find((m) => m.entry?.path === file)
      const model = await vi.waitFor(async () => {
        const found = named((await kernel.dispatch('queryModels', [{}], asOwner)) as ModelsPage)
        expect(found?.runsOn).toHaveLength(1)
        return found!
      })
      const listed = ((await kernel.dispatch('session', [], asOwner)) as Session).backend.backends.map((b) => b.id)
      const page = (await kernel.dispatch('queryModels', [{ facets: { runsOn: model.runsOn } }], asOwner)) as ModelsPage
      expect({ runsOn: model.runsOn, facets: Object.keys(page.facets.runsOn), found: named(page) !== undefined }).toEqual({
        runsOn: ['runner@server'],
        facets: ['runner@server'],
        found: true,
      })
      expect(listed).toContain('runner@server')
    } finally {
      await kernel.dispatch('removePlugin', ['test.runner'], asOwner)
    }
  })
})

it('tells a member’s page of no model folder, though the kernel has a data folder on the server, and an owner’s page of the worker’s', async () => {
  const elsewhere = await mkdtemp(join(dir, 'models-'))
  await writeFile(join(elsewhere, 'foldered.safetensors'), 'weights of a folder')
  await onServer(async (kernel, { as }) => {
    const asOwner = as(OWNER_PAGE)
    const heard: ModelsState[] = []
    kernel.on('models', (models) => heard.push(models), MEMBER_PAGE)
    await kernel.dispatch('importModels', [[join(elsewhere, 'foldered.safetensors')]], asOwner)
    await vi.waitFor(() => expect(heard.length).toBeGreaterThan(0))
    const { models } = (await kernel.dispatch('session', [], { principal: MEMBER_PAGE })) as Session
    const page = (await kernel.dispatch('queryModels', [{}], { principal: MEMBER_PAGE })) as ModelsPage
    expect([...heard, models].map(({ folders, found }) => ({ folders, found }))).toEqual(
      [...heard, models].map(() => ({ folders: [], found: [] })),
    )
    expect(page.disk.folders).toEqual({})
    await vi.waitFor(async () =>
      expect(((await kernel.dispatch('session', [], asOwner)) as Session).models.folders.map((f) => f.path)).toContain(
        join(elsewhere, 'foldered.safetensors'),
      ),
    )
  })
})

it(
  'lets no path of the server’s reach a member’s page that runs a workflow with a VAE and a ControlNet, nor an export of theirs, not even of their own folder',
  // A worker, its plugin's process and a kernel on it start one after the other.
  { timeout: 30_000 },
  async () => {
    // Where a server keeps its data, often in its owner's home folder: nothing a member gets may say where.
    const root = await mkdtemp(join(tmpdir(), 'home-owner-'))
    // A copy, not a link: the kernel resolves links, and the plugin's own path must lie under the root too.
    const plugins = join(root, 'plugins')
    await cp(fileURLToPath(new URL('../test/fixtures/library-engine', import.meta.url)), join(plugins, 'library-engine'), {
      recursive: true,
    })
    const data = join(root, 'worker')
    await mkdir(join(data, 'models'), { recursive: true })
    await writeFile(join(data, 'models', 'owned.safetensors'), weights('the owner’s'))
    const owned = await createKernel({
      dataDir: data,
      worker: true,
      version: '1.2.3',
      token: TOKEN,
      pluginDirs: [plugins],
      fakeBackend: true,
      allowUnlistedPlugins: true,
    })
    const served = await serve(owned, { host: '127.0.0.1', port: 0 })
    const stops: (() => void)[] = []
    let kernel: Kernel | undefined
    try {
      const { client, token } = await new WorkerClients(data).add('kernel', '项目')
      await new WorkerClients(data).setAccounts(client.id, ['m'])
      const own = join(root, 'people', 'm')
      const member: Principal = { ...MEMBER_PAGE, root: own }
      await mkdir(own, { recursive: true })
      kernel = await createKernel({
        dataDir: join(root, 'kernels', 'k'),
        projectsDir: join(own, 'projects'),
        version: '1.2.3',
        principalHeader: true,
        clientOf: { url: `http://127.0.0.1:${served.port}`, token },
      })
      const on = kernel
      const as = { principal: member, client: 'tab-m' }
      // Each channel as the member's event stream sends it (`http.ts`).
      const heard: unknown[] = []
      const folder = ownFolder(member)
      for (const channel of CHANNELS.filter((c) => member.scopes.includes(EVENTS[c].scope)))
        stops.push(
          on.on(
            channel,
            (payload) => {
              if (!isFor(channel, payload, member)) return
              const shown = isPersonChannel(channel) ? on.personal(channel, payload as never, as) : payload
              heard.push(folder ? shownEvent(folder, channel, shown) : shown)
            },
            member,
          ),
        )
      const session = async () => (await on.dispatch('session', [], as)) as Session
      const execute = async (command: string, args: unknown) => {
        const outcome = (await on.dispatch('execute', [{ command, args }], as)) as { ok: boolean; message?: string; result?: unknown }
        if (!outcome.ok) throw new Error(outcome.message)
        return outcome.result as { id: string }
      }
      const { backend, flow, vae, control } = await vi.waitFor(
        async () => {
          const { backend } = await session()
          const flow = backend.models.find((m) => m.name === 'a')
          const offers = backend.backends.find((b) => b.id === flow?.backend)?.offers
          const [vae, control] = [offers?.vaes[0], offers?.controls[0]]
          if (!flow || !vae || !control) throw new Error('the engine’s choices are not listed yet')
          return { backend, flow, vae, control }
        },
        { timeout: 20_000 },
      )
      const asset = await on.importImage(
        await readFile(fileURLToPath(new URL('../test/fixtures/library-engine/picture.png', import.meta.url))),
      )
      const results = [{ asset, width: 1, height: 1 }]
      const layout = await execute('node.create', {
        type: IMAGE,
        position: { x: 0, y: 0 },
        params: { name: '构图', recipe: null, results, current: 0, size: 100, steps: [], outputs: {} },
      })
      const recipe = {
        ...defaultRecipe({ model: flow.id, tier: 'standard', width: 64, height: 64, count: 1 }, backend, '灯塔'),
        vae: vae.id,
        control: { adapter: control.id, kind: 'depth', strength: 1, start: 0, end: 1 },
      }
      const picture = await execute('node.create', {
        type: IMAGE,
        position: { x: 400, y: 0 },
        params: { name: '灯塔', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} },
      })
      await execute('edge.connect', { from: { node: layout.id, port: 'image' }, to: { node: picture.id, port: 'control' } })
      await on.dispatch('run', [[picture.id]], as)
      await vi.waitFor(
        async () => {
          const now = await session()
          const failed = now.runs.find((r) => r.state === 'failed')
          if (failed) throw new Error(`the run failed: ${failed.message}`)
          expect(readImage(now.document.nodes[picture.id])?.results).toHaveLength(1)
        },
        { timeout: 20_000 },
      )
      // The member names their own folder, and hears where the bundle went, from it.
      const { path } = (await on.dispatch('exportProject', [{ folder: '.' }], as)) as { path: string }
      await extract(join(own, path), join(own, 'unpacked'))
      const manifest = JSON.parse(await readFile(join(own, 'unpacked', 'picreation-project.json'), 'utf8')) as {
        models: unknown
      }
      const after = await session()
      const told = JSON.stringify({
        session: after,
        heard,
        models: await on.dispatch('queryModels', [{}], as),
        document: await readFile(join(own, after.project.dir, 'project.json'), 'utf8'),
        exported: manifest.models,
        exportedTo: path,
        projects: await on.dispatch('listProjects', [], as),
        roots: await on.dispatch('folderRoots', [], as),
        folder: await on.dispatch('listFolder', ['./projects'], as),
      })
      expect([told.includes(root), told.includes('/flows/')]).toEqual([false, false])
    } finally {
      for (const stop of stops) stop()
      await kernel?.close()
      await served.close()
      await owned.close()
      await rm(root, { recursive: true, force: true })
    }
  },
)

it('gives an owner’s page the worker’s plugins and a member’s only those they key themselves, unkeyed', async () => {
  const credentials = { apiKey: { type: 'secret', title: '密钥' } }
  const archive = await pluginArchive('test.keyed', '1.0.0', { sites: ['sites/test.json'], credentials })
  await onServer(
    async (kernel, { as }) => {
      const asOwner = as(OWNER_PAGE)
      const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
      await kernel.dispatch('installPlugin', [source], asOwner)
      await worker.dispatch('saveCredential', ['test.keyed', 'apiKey', 'the-machine’s'], {})
      await vi.waitFor(async () => expect((await kernel.session()).plugins.plugins.map((p) => p.id)).toContain('test.keyed'))
      const owner = (await kernel.dispatch('session', [], asOwner)) as Session
      expect(owner.plugins.plugins.map((p) => p.id)).toContain('picreation.fake-backend')
      const member = (await kernel.dispatch('session', [], { principal: MEMBER_PAGE })) as Session
      // Plugins other tests installed on the worker may be listed too.
      const listed = member.plugins.plugins
      expect(listed.find((p) => p.id === 'test.keyed')).toMatchObject({ dir: '', credentials: [{ key: 'apiKey', saved: false }] })
      expect(listed.map((p) => p.id)).not.toContain('picreation.fake-backend')
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('shows an owner’s page their own keys of a plugin whose keys are each person’s, not those the worker holds', async () => {
  const credentials = { token: { type: 'text', title: '令牌' } }
  const archive = await pluginArchive('test.personal', '1.0.0', { sites: ['sites/test.json'], credentials })
  await onServer(
    async (kernel, { as }) => {
      const asOwner = as(OWNER_PAGE)
      let heard = false
      kernel.on(
        'plugins',
        ({ plugins }) => (heard ||= !!plugins.find((p) => p.id === 'test.personal')?.credentials.some((c) => c.saved)),
        OWNER_PAGE,
        as(OWNER_PAGE, true).request,
      )
      const source = await kernel.uploadPluginArchive(createReadStream(archive), asOwner)
      await kernel.dispatch('installPlugin', [source], asOwner)
      await worker.dispatch('saveCredential', ['test.personal', 'token', 'kept-on-the-worker'], {})
      // The kernel has the worker's plugins, its owner's key among them, and loaded the plugin itself.
      await vi.waitFor(() => expect(heard).toBe(true))
      await vi.waitFor(async () => expect((await kernel.session()).plugins.plugins.map((p) => p.id)).toContain('test.personal'))
      const { plugins } = (await kernel.dispatch('session', [], asOwner)) as Session
      expect(plugins.plugins.find((p) => p.id === 'test.personal')?.credentials).toMatchObject([{ key: 'token', saved: false }])
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('applies a worker engine’s sheets in the project only while enabled, without running its code there', async () => {
  const archive = await pluginArchive(
    'test.ink',
    '1.0.0',
    {
      backends: [{ id: 'ink', name: 'Ink' }],
      modelFamilies: [{ id: 'ink', name: 'Ink', kind: 'image', promptLanguages: ['en'], samplingDefaults: { steps: 30, cfg: 7 } }],
      modelSheets: [
        {
          id: 'quick',
          of: [{ identity: 'ink-quick' }],
          promptLanguages: ['zh'],
          samplingDefaults: { steps: 4, cfg: 2 },
          facts: [{ topic: 'parameters', text: 'Quick', source: 'official', url: 'https://example.org/', checked: '2027-01-01' }],
        },
      ],
    },
    {
      'host.mjs': `export function activate(context) {
        context.backends.register({
          id: 'ink',
          catalog: () => ({ ready: true, capabilities: ['text-to-image'], vaes: [], loras: [], samplers: [], schedulers: [], controls: [],
            models: [{ id: 'quick', name: 'Quick', family: 'ink', identity: 'ink-quick', tiers: [],
              takes: ['steps', 'cfg'], samplingDefaults: { steps: 11 } }] }),
          onCatalog: () => () => {}, check: async () => ({ ok: true }), generate: async () => ({}),
        })
      }`,
    },
    { host: 'host.mjs' },
  )
  await onServer(
    async (kernel, { as }) => {
      const owner = as(OWNER_PAGE)
      const source = await kernel.uploadPluginArchive(createReadStream(archive), owner)
      await kernel.dispatch('installPlugin', [source], owner)
      try {
        await vi.waitFor(async () => {
          const { backend } = await kernel.session()
          expect(backend.models.filter((m) => m.identity === 'ink-quick')).toMatchObject([
            { backend: 'ink@server', samplingDefaults: { steps: 11, cfg: 2 }, promptLanguages: ['zh'] },
          ])
        })
        const { backend } = (await worker.dispatch('workerState', [], {})) as WorkerState
        const raw = backend.models.find((m) => m.identity === 'ink-quick')
        expect([raw?.samplingDefaults, raw?.promptLanguages]).toEqual([{ steps: 11 }, undefined])
        const declares = async () => (await kernel.session()).contributions.entries.filter((e) => e.plugin === 'test.ink' && e.enabled)
        expect((await declares()).map((e) => e.kind).sort()).toEqual(['modelFamilies', 'modelSheets'])
        await kernel.dispatch('enablePlugin', ['test.ink', false], owner)
        await vi.waitFor(async () => expect((await declares()).map((e) => e.kind)).toEqual(['modelFamilies']))
      } finally {
        await kernel.dispatch('removePlugin', ['test.ink'], owner)
      }
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('tells the pages of a kernel on the server when its owner updated a plugin the kernel runs', async () => {
  const install = async (kernel: Kernel, asOwner: Forwarded, version: string) => {
    const source = await kernel.uploadPluginArchive(createReadStream(await pluginArchive('test.updated', version)), asOwner)
    await kernel.dispatch('installPlugin', [source], asOwner)
  }
  await onServer(
    async (kernel, { as }) => {
      const asOwner = as(OWNER_PAGE)
      await install(kernel, asOwner, '1.0.0')
      // Runs it once the worker lists it, at its first call.
      await vi.waitFor(async () =>
        expect((await kernel.session()).plugins.plugins.find((p) => p.id === 'test.updated')?.state).toBe('idle'),
      )
      const told = new Promise((resolve) => kernel.on('pluginsChanged', resolve))
      await install(kernel, asOwner, '1.1.0')
      await expect(told).resolves.toBeNull()
    },
    [join(dir, 'data', 'installed-plugins')],
  )
})

it('refuses to install a plugin from a path, as only its catalog and its store are trusted', async () => {
  await expect(call(TOKEN, 'installPlugin', await pluginArchive('test.path'))).rejects.toMatchObject({ code: 'invalid' })
  await expect(stat(onWorker('test.path'))).rejects.toMatchObject({ code: 'ENOENT' })
})

it('browses its folders for the admin only', async () => {
  expect(await call(TOKEN, 'folderRoots', 'machine')).not.toEqual([])
  await expect(call(await kernelClient(['alice']), 'listFolder', dir, 'machine')).rejects.toMatchObject({ code: 'forbidden' })
})

it('answers its machine’s first run to the admin and to no kernel client', async () => {
  await expect(call(TOKEN, 'firstRun')).resolves.toMatchObject({ plans: [], disk: { path: join(dir, 'data', 'models') } })
  const a = await kernelClient(['alice'])
  for (const [name, ...args] of [['firstRun'], ['starterSize', 'p/plan']])
    await expect(call(a, name!, ...args)).rejects.toMatchObject({ code: 'forbidden' })
})

/** What a server's worker on a machine with an RTX 4090 tells its admin of its first run: the plan that fits it. */
const SERVER_FIRST_RUN: FirstRunInfo = {
  gpu: { name: 'NVIDIA GeForce RTX 4090', vramBytes: 24 * 2 ** 30 },
  plans: [
    {
      id: 'acme.moss/sdxl',
      vramGb: 12,
      licence: { id: 'openrail++', name: 'OpenRAIL++', commercial: true },
      engine: { plugin: 'acme.moss', backend: 'moss', env: 'torch', name: 'MOSS' },
      model: { name: 'SDXL', page: 'https://huggingface.co/acme/sdxl' },
    },
  ],
  found: [],
  disk: { path: '/srv/picreation/worker/models', freeBytes: 1, totalBytes: 2 },
  sampleBoard: false,
}

it('answers an owner’s first run on a server with its worker’s GPU and plans, and a member’s with neither', async () => {
  // A worker that has its admin's first run and no other call, so the GPU it tells is the one the test names.
  const fake = createServer((req, res) => {
    const answer = req.url === '/rpc/firstRun' && req.headers.authorization === 'Bearer admin-token' ? SERVER_FIRST_RUN : null
    res
      .writeHead(answer ? 200 : 404, { 'content-type': 'application/json' })
      .end(JSON.stringify(answer ?? { code: 'not-found', error: '' }))
  })
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve))
  const other = await mkdtemp(join(tmpdir(), 'picreation-kernel-'))
  const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`
  const gateway = gatewayOf(other, url, 'admin-token')
  const kernel = await createKernel({
    dataDir: join(other, 'kernels', PROJECT),
    projectsDir: join(other, 'projects'),
    version: '1.2.3',
    principalHeader: true,
    sampleBoard: join(other, 'sample.picreation'),
    clientOf: { url, token: 'client-token', admin: gateway.link },
  })
  try {
    const owner = (await kernel.dispatch('firstRun', [], gateway.as(OWNER_PAGE))) as FirstRunInfo
    const member = (await kernel.dispatch('firstRun', [], { principal: MEMBER_PAGE })) as FirstRunInfo
    // The sample is the project kernel's own.
    expect(owner).toMatchObject({
      gpu: SERVER_FIRST_RUN.gpu,
      plans: SERVER_FIRST_RUN.plans,
      disk: SERVER_FIRST_RUN.disk,
      sampleBoard: true,
    })
    expect([member.gpu, member.plans, member.sampleBoard]).toEqual([undefined, [], true])
  } finally {
    await kernel.close()
    fake.closeAllConnections()
    await new Promise((resolve) => fake.close(resolve))
    await rm(other, { recursive: true, force: true })
  }
})

it.each<[string, Record<string, string[]>, string[], boolean]>([
  ['a plugin whose backends all run in the cloud', { backends: ['c'] }, ['c'], true],
  ['a plugin with a local backend among its cloud ones', { backends: ['c', 'l'] }, ['c'], false],
  ['a plugin with no backends that declares nothing of the machine’s', { editSteps: ['s'] }, [], true],
  ['a plugin with no backends that brings a Python environment', { pythonEnvs: ['e'] }, [], false],
])('lists to its server’s kernels %s: %s', (_, declares, cloud, listed) => {
  const entries = Object.entries(declares).flatMap(([kind, ids]) => ids.map((id) => ({ kind, id, plugin: 'p', enabled: true })))
  const listedNow = personPlugins({
    plugins: [{ id: 'p', version: '1.0.0', enabled: true, state: 'active' }],
    contributions: { list: (kind: string) => entries.filter((e) => e.kind === kind) } as never,
    backends: { inCloud: (_plugin, backend) => cloud.includes(backend), reported: () => undefined },
    settings: () => ({}),
  })
  expect(listedNow.map((p) => p.id)).toEqual(listed ? ['p'] : [])
})

it.each([
  ['--projects', { projects: '/p' }],
  ['--web', { web: '/w' }],
  ['--sample-board', { 'sample-board': '/b.picreation' }],
  ['--base', { base: '/p/x/' }],
  ['--host', { host: '0.0.0.0' }],
])('refuses to start with %s', (flag, given) => {
  expect(workerRefusal({ host: '127.0.0.1', ...given })).toContain(flag.slice(2))
})

/** `/proc/1/stat` of an init named `name` that started `ticks` clock ticks after the boot (field 22). */
const initStat = (name: string, ticks: number) =>
  `1 (${name}) S ${Array.from({ length: 49 }, (_, i) => (i === 22 - 4 ? ticks : 0)).join(' ')}\n`
const PROC_STAT = 'cpu  1 2 3 4\nintr 5\nbtime 1733000000\nprocesses 9\n'

it.each<[string, string | null, number]>([
  ['a VM, from its init’s start just after the boot', initStat('systemd', 150), 1_733_000_001_500],
  // An init whose name holds the separators, as a container's command may.
  ['a container, from its init’s start, which a restart moves on', initStat('sh -c (start) x', 864_000), 1_733_008_640_000],
  ['a machine whose /proc/1/stat cannot be read, from the uptime', null, 1_733_100_000_000 - 3_600_000],
])('tells when %s started', async (_, init, booted) => {
  const files: Record<string, string | null> = { '/proc/1/stat': init, '/proc/stat': PROC_STAT }
  const clock = {
    read: async (file: string) => files[file] ?? Promise.reject(new Error(`EACCES: ${file}`)),
    ticksPerSecond: async () => 100,
    uptime: () => 3600,
    now: () => 1_733_100_000_000,
  }
  expect(await bootedAt(clock)).toBe(booted)
})

it('downloads through the proxy its environment names when none is set, as a rented machine names its own', async () => {
  const asked: string[] = []
  const proxy = createServer((req, res) => {
    asked.push(req.url ?? '')
    res.end('weights')
  })
  await new Promise<void>((resolve) => proxy.listen(0, '127.0.0.1', resolve))
  vi.stubEnv('HTTP_PROXY', `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`)
  const data = join(dir, 'proxied')
  // The fake backend keeps this worker from ever wiring the real shutdown.
  const proxied = await createKernel({ dataDir: data, worker: true, version: '1.2.3', token: TOKEN, pluginDirs: [], fakeBackend: true })
  try {
    const url = 'http://models.example/lora.safetensors'
    await proxied.dispatch('downloadsStart', [{ urls: [url], file: 'lora.safetensors', into: 'models', name: 'lora' }], {})

    await vi.waitFor(async () => expect(await readFile(join(data, 'models', 'lora.safetensors'), 'utf8')).toBe('weights'), 5000)
    expect(asked).toContain(url)
  } finally {
    await proxied.close()
    useProxy('')
    vi.unstubAllEnvs()
    proxy.close()
  }
})

it('saves no proxy from its environment when its client changes the mirror choice', async () => {
  vi.stubEnv('HTTP_PROXY', 'http://127.0.0.1:9')
  const data = join(dir, 'unsaved-proxy')
  const proxied = await createKernel({ dataDir: data, worker: true, version: '1.2.3', token: TOKEN, pluginDirs: [], fakeBackend: true })
  try {
    // As a client does: it sends back the settings it heard, with only the mirror choice changed.
    const { downloads } = (await proxied.dispatch('workerState', [], {})) as WorkerState
    await proxied.dispatch('saveNetSettings', [{ ...downloads.net, mirrors: 'off' }], {})

    const saved = JSON.parse(await readFile(join(data, 'prefs.json'), 'utf8')) as { net: { proxy: string; mirrors: string } }
    expect(saved.net).toMatchObject({ proxy: '', mirrors: 'off' })
  } finally {
    await proxied.close()
    useProxy('')
    vi.unstubAllEnvs()
  }
})

it('starts with no option it refuses', () => {
  expect(workerRefusal({ host: '127.0.0.1' })).toBeNull()
})

it('tells its client its port, token and protocol in a file only its user can read, until it stops', async () => {
  const data = await mkdtemp(join(dir, 'published-'))
  const unpublish = await publishWorker(data, 47123, TOKEN, '1.2.3')
  const file = join(data, 'worker.json')
  expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({
    port: 47123,
    token: TOKEN,
    protocol: WORKER_PROTOCOL,
    version: '1.2.3',
    pid: process.pid,
  })
  expect((await stat(file)).mode & 0o777).toBe(0o600)
  await unpublish()
  await expect(stat(file)).rejects.toMatchObject({ code: 'ENOENT' })
})

/** A lock as worker `pid` on this machine would write it (see `lock.ts`). */
const lockOf = (pid: number) => `${pid}\nmachine\n${Math.round(Date.now() - uptime() * 1000)}\nhost\n`

it('refuses a second worker on its data folder, naming the first one’s pid', async () => {
  const data = await mkdtemp(join(dir, 'locked-'))
  const unlock = await lockWorker(data)
  await expect(lockWorker(data)).rejects.toThrow(`pid ${process.pid}`)
  await unlock()
  const again = await lockWorker(data)
  await again()
})

it('takes over the lock of a worker that died', async () => {
  const data = await mkdtemp(join(dir, 'stale-'))
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  await writeFile(join(data, 'worker.pid'), lockOf(pid))
  const unlock = await lockWorker(data)
  expect((await readFile(join(data, 'worker.pid'), 'utf8')).split('\n')[0]).toBe(String(process.pid))
  await unlock()
})

it('lets one of two workers taking over a dead one’s lock at once have it', async () => {
  const data = await mkdtemp(join(dir, 'race-'))
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  await writeFile(join(data, 'worker.pid'), lockOf(pid))
  // The lock's second removal waits until one worker has it: a worker that read the dead pid and removes the lock
  // only then would take it from that worker.
  let locked = (): void => undefined
  const gate = new Promise<void>((resolve) => (locked = resolve))
  let removals = 0
  fs.beforeRm = async (path) => {
    if (path.endsWith('worker.pid') && ++removals === 2) await gate
  }
  const attempts = [lockWorker(data), lockWorker(data)]
  void Promise.race(attempts).then(locked, locked)
  const results = await Promise.allSettled(attempts)
  fs.beforeRm = undefined
  const won = results.filter((result) => result.status === 'fulfilled')
  expect(won).toHaveLength(1)
  expect(results.find((result) => result.status === 'rejected')?.reason).toMatchObject({
    message: expect.stringContaining(`pid ${process.pid}`),
  })
  expect(await readdir(data)).toEqual(['worker.pid'])
  await won[0]?.value()
})

it('takes over the lock of a worker that died while taking over a dead one’s', async () => {
  const data = await mkdtemp(join(dir, 'stale-takeover-'))
  const [first, second] = [spawnSync(process.execPath, ['-e', '']).pid, spawnSync(process.execPath, ['-e', '']).pid]
  await writeFile(join(data, 'worker.pid'), lockOf(first))
  await writeFile(join(data, `worker.pid.takeover-${first}`), lockOf(second))
  const unlock = await lockWorker(data)
  expect(await readdir(data)).toEqual(['worker.pid'])
  await unlock()
})

it('leaves a lock another worker took when it unlocks', async () => {
  const data = await mkdtemp(join(dir, 'taken-'))
  const unlock = await lockWorker(data)
  await writeFile(join(data, 'worker.pid'), String(process.ppid))
  await unlock()
  expect(await readFile(join(data, 'worker.pid'), 'utf8')).toBe(String(process.ppid))
})

it('removes the second locks of workers that died taking over a lock, and keeps a live one’s', async () => {
  const data = await mkdtemp(join(dir, 'takeovers-'))
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  await writeFile(join(data, 'worker.pid.takeover-1'), lockOf(pid))
  await writeFile(join(data, 'worker.pid.takeover-2'), lockOf(process.ppid))
  await sweepTakeovers(data)
  expect(await readdir(data)).toEqual(['worker.pid.takeover-2'])
})
