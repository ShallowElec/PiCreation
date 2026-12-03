import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import type * as FsPromises from 'node:fs/promises'
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { serve, type Server } from './http'
import { createKernel, type Kernel } from './kernel'
import { lockWorker, publishWorker, WORKER_PROTOCOL, workerRefusal } from './worker'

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

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-worker-'))
  worker = await createKernel({ dataDir: join(dir, 'data'), worker: true, version: '1.2.3', token: TOKEN })
  server = await serve(worker, { host: '127.0.0.1', port: 0 })
  base = `http://127.0.0.1:${server.port}`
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

it('keeps a file sent to it and sends it back, only with the token', async () => {
  const body = Buffer.from('an input of a run')
  const key = createHash('sha256').update(body).digest('hex')
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', body })).status).toBe(401)
  expect((await fetch(`${base}/files/${key}`, { method: 'PUT', headers: bearer, body })).status).toBe(200)
  expect(await worker.dispatch('storeHas', [[key, 'f'.repeat(64)]], {})).toEqual([key])
  const got = await fetch(`${base}/files/${key}`, { headers: bearer })
  expect(Buffer.from(await got.arrayBuffer())).toEqual(body)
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
  ['--host', { host: '0.0.0.0' }],
])('refuses to start with %s', (flag, given) => {
  expect(workerRefusal({ host: '127.0.0.1', ...given })).toContain(flag.slice(2))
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
