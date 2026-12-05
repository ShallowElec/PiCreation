import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Choice, ModelEntry } from '@picreation/plugin-api'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { useProxy } from './download'
import { serve, type Server } from './http'
import { createKernel, type Kernel } from './kernel'
import type { BackendInfo } from './shared/api'
import type { JobEvent, JobRequest, WorkerState } from './shared/calls/worker'
import { bootedAt, listedByWorker, lockWorker, publishWorker, sweepTakeovers, WORKER_PROTOCOL, workerRefusal } from './worker'

// A worker's machine may have no sharp that loads, so starting one must not load it.
const sharp = vi.hoisted(() => ({ loaded: false }))
vi.mock('sharp', () => {
  sharp.loaded = true
  return { default: () => undefined }
})

// Lets a test hold a removal back, to run two workers' steps in a chosen order.
const fs = vi.hoisted(() => ({ beforeRm: undefined as ((path: string) => Promise<void>) | undefined }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof FsPromises>()
  return {
    ...actual,
    rm: async (...args: Parameters<typeof actual.rm>) => {
      await fs.beforeRm?.(String(args[0]))
      return actual.rm(...args)
    },
  }
})

const TOKEN = 'client-token'
let dir: string
let worker: Kernel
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
  })
  const ready = new Promise<BackendInfo>((resolve) => worker.on('backend', (b) => b.backends.some((x) => x.ready) && resolve(b)))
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

it('starts, answers its client and keeps its files without loading sharp', async () => {
  const hello = (await worker.dispatch('workerHello', [], {})) as { protocol: number; version: string; free: number }
  expect(hello).toMatchObject({ protocol: WORKER_PROTOCOL, version: '1.2.3' })
  expect(hello.free).toBeGreaterThan(0)
  const body = Buffer.from('a picture')
  const key = createHash('sha256').update(body).digest('hex')
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', headers: bearer, body })).status).toBe(200)
  expect(sharp.loaded).toBe(false)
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

/** The events of job `job` from number `from`, sent until it ends. */
async function events(job: string, from = 0): Promise<JobEvent[]> {
  const text = await (await fetch(`${base}/jobs/${job}/events?from=${from}`, { headers: bearer })).text()
  return [...text.matchAll(/^data: (.*)$/gm)].map(([, data]) => JSON.parse(data ?? '') as JobEvent)
}

it('runs a job on a backend of its own and hands out what it made by the job and the file’s index', async () => {
  const { job } = (await worker.dispatch('jobsSubmit', ['fake', request, 'client', 'k1'], {})) as { job: string }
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
  await expect(worker.dispatch('jobsSubmit', ['fake', { ...request, references: [path] }, 'client', 'k2'], {})).rejects.toMatchObject({
    code,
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
])('lists to its client %s, among the models and the offers alike', (_, file, sha256) => {
  const library = [
    { id: `sha256:${'a'.repeat(64)}`, sha256: 'a'.repeat(64), path: '/w/a.safetensors' },
    { id: 'path:/w/b.safetensors', path: '/w/b.safetensors' },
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
        offers: { vaes: [choice], loras: [choice], controls: [], samplers: [], schedulers: [] },
      },
    ],
  } satisfies BackendInfo
  const listed = listedByWorker(info, library)
  const hashes = (choices: Choice[] = []) => choices.map((c) => c.sha256)
  const shown = sha256 === null ? [] : [sha256]
  expect([hashes(listed.models), hashes(listed.backends[0]?.offers.vaes), hashes(listed.backends[0]?.offers.loras)]).toEqual([
    shown,
    shown,
    shown,
  ])
})

it('lists to its client a choice of no file, such as a workflow, as it is', () => {
  const info = {
    models: [{ id: 'flow', name: 'flow', tiers: [], backend: 'b', capabilities: [] }],
    runsOn: {},
    backends: [],
  } satisfies BackendInfo
  expect(listedByWorker(info, []).models).toEqual(info.models)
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
  await writeFile(join(data, 'worker.pid'), String(pid))
  const unlock = await lockWorker(data)
  expect(await readFile(join(data, 'worker.pid'), 'utf8')).toBe(String(process.pid))
  await unlock()
})

it('lets one of two workers taking over a dead one’s lock at once have it', async () => {
  const data = await mkdtemp(join(dir, 'race-'))
  const { pid } = spawnSync(process.execPath, ['-e', ''])
  await writeFile(join(data, 'worker.pid'), String(pid))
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
  await writeFile(join(data, 'worker.pid'), String(first))
  await writeFile(join(data, `worker.pid.takeover-${first}`), String(second))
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
  await writeFile(join(data, 'worker.pid.takeover-1'), String(pid))
  await writeFile(join(data, 'worker.pid.takeover-2'), String(process.pid))
  await sweepTakeovers(data)
  expect(await readdir(data)).toEqual(['worker.pid.takeover-2'])
})
