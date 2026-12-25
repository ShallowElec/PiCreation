import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createKernel, type Kernel } from './kernel'
import type { BackendInfo, RunState } from './shared/api'
import { defaultRecipe, fitRecipe, IMAGE, readImage, type ImageParams } from './shared/image'

let dir = ''
const open: Kernel[] = []

beforeAll(() => {
  // The fake's video jobs take 30 steps, and none is to be done before a test stops the app: a list of runs that only
  // tells of a phase is held back, so a short one could come and go unseen on a slow computer.
  process.env['PICREATION_MOCK_STEP_MS'] = '2000'
})

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-jobs-'))
  await mkdir(join(dir, 'plugins'))
  await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(dir, 'plugins', 'fake-backend'))
})

afterEach(async () => {
  await Promise.all(open.splice(0).map((k) => k.close()))
  await rm(dir, { recursive: true, force: true })
})

/** A kernel on the test's folders with the fake backend, once the backend is ready. */
async function start(): Promise<{ kernel: Kernel; backend: BackendInfo }> {
  const kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    pluginDirs: [join(dir, 'plugins')],
    version: '1.2.3',
    fakeBackend: true,
  })
  open.push(kernel)
  const backend = await new Promise<BackendInfo>((resolve) => kernel.on('backend', (b) => b.backends.some((x) => x.ready) && resolve(b)))
  return { kernel, backend }
}

const stop = async (kernel: Kernel) => {
  open.splice(open.indexOf(kernel), 1)
  await kernel.close()
}

/** Adds a picture that makes a 2-second video and returns its id. */
async function video(kernel: Kernel, backend: BackendInfo): Promise<string> {
  const recipe = fitRecipe(
    { ...defaultRecipe({ model: '', tier: '', width: 320, height: 180, count: 1 }, backend, '海浪'), output: 'video', duration: 2, fps: 8 },
    backend,
  )
  const params: ImageParams = { name: '海浪', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} }
  const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
  return (outcome.result as { id: string }).id
}

/** Resolves with the runs once `match` takes them. */
const runs = (kernel: Kernel, match: (runs: RunState[]) => boolean) =>
  new Promise<RunState[]>((resolve) => kernel.on('runs', (r) => match(r) && resolve(r)))

/** The state the fake handed over for the job it was given, as the kernel keeps it. */
function keptJob(): Promise<string> {
  const folder = join(dir, 'data', 'runs')
  // Told of before it is on disk, where a next state may be on its way in a file that takes the kept one's name.
  return vi.waitFor(async () => {
    const file = (await readdir(folder)).find((name) => name.endsWith('.json'))
    const kept = file && (JSON.parse(await readFile(join(folder, file), 'utf8')) as { state?: { id: string } }[])
    const id = kept && kept[0]?.state?.id
    if (!id) throw new Error('no job is kept yet')
    return id
  })
}

/** Has the job the kernel keeps be done at the provider by now, as after hours with the app closed. */
async function doneMeanwhile(): Promise<void> {
  const folder = join(dir, 'data', 'runs')
  const file = join(
    folder,
    (await readdir(folder)).find((name) => name.endsWith('.json'))!,
  )
  await writeFile(file, (await readFile(file, 'utf8')).replaceAll(/"ready":\d+/g, `"ready":${Date.now()}`))
}

/** What the fake asks for a video, as the button that makes one says. */
const PRICE = { cost: { amount: 0.5, currency: 'CNY' } }

describe('long jobs', () => {
  it('picks up a video job after a restart and adds the video it made, with what it cost', { timeout: 20_000 }, async () => {
    const first = await start()
    const id = await video(first.kernel, first.backend)
    const queued = runs(first.kernel, (r) => r.some((s) => s.state === 'running' && s.phase === '排队中'))
    await first.kernel.run([id], { prices: { [id]: PRICE } })
    await queued
    const job = await keptJob()
    await stop(first.kernel)
    await doneMeanwhile()

    const { kernel } = await start()
    const made = await new Promise<NonNullable<ReturnType<typeof readImage>>>((resolve) =>
      kernel.on('update', () => {
        void kernel.session().then(({ document }) => {
          const p = readImage(document.nodes[id])
          if (p?.results.length) resolve(p)
        })
      }),
    )
    expect(made.results).toMatchObject([
      { kind: 'video', width: 320, height: 180, duration: 2, fps: 8, made: { cost: { amount: 0.5, currency: 'CNY' } } },
    ])
    expect(made.results[0]?.poster).toMatch(/\.png$/)
    expect((await kernel.logs()).entries.some((e) => e.message.includes(`job ${job}`))).toBe(true)
  })

  it('cancels a video job, and does not pick it up after a restart', { timeout: 20_000 }, async () => {
    const first = await start()
    const id = await video(first.kernel, first.backend)
    const running = runs(first.kernel, (r) => r.some((s) => s.state === 'running'))
    await first.kernel.run([id], { prices: { [id]: PRICE } })
    await running
    const ended = runs(first.kernel, (r) => r.length === 0)
    await first.kernel.cancel(id)
    await ended
    await stop(first.kernel)

    const { kernel } = await start()
    const session = await kernel.session()
    expect(session.runs).toEqual([])
    expect(readImage(session.document.nodes[id])?.results).toEqual([])
  })
})

describe('failures', () => {
  /** Adds a picture past the fake's memory, which it refuses as an engine out of memory does, and returns its id. */
  async function tooBig(kernel: Kernel, backend: BackendInfo): Promise<string> {
    const recipe = {
      ...fitRecipe(defaultRecipe({ model: '', tier: '', width: 512, height: 512, count: 1 }, backend, '海浪'), backend),
      width: 2560,
      height: 2048,
    }
    const params: ImageParams = { name: '海浪', recipe, results: [], current: 0, size: 260, steps: [], outputs: {} }
    const outcome = await kernel.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
    if (!outcome.ok) throw new Error(outcome.message)
    return (outcome.result as { id: string }).id
  }

  it('logs a failed run in the words its card uses, naming the picture', { timeout: 20_000 }, async () => {
    const { kernel, backend } = await start()
    const failed = runs(kernel, (r) => r.some((s) => s.state === 'failed'))
    await kernel.run([await tooBig(kernel, backend)])
    await failed
    const lines = (await kernel.logs()).entries.filter((e) => e.source === 'kernel' && e.level === 'error')
    expect(lines.map((e) => e.message.split('：')[0])).toEqual(['「海浪」生成失败'])
  })

  it('does not log the failures kept from before a restart again', { timeout: 20_000 }, async () => {
    const first = await start()
    const a = await tooBig(first.kernel, first.backend)
    const b = await tooBig(first.kernel, first.backend)
    const failed = runs(first.kernel, (r) => r.filter((s) => s.state === 'failed').length === 2)
    await first.kernel.run([a, b])
    await failed
    // A run picked up after the restart changes the runs before the failures are listed again.
    const long = await video(first.kernel, first.backend)
    const queued = runs(first.kernel, (r) => r.some((s) => s.state === 'running' && s.phase === '排队中'))
    await first.kernel.run([long], { prices: { [long]: PRICE } })
    await queued
    await stop(first.kernel)

    const { kernel } = await start()
    const kept = (await kernel.session()).runs.filter((r) => r.state === 'failed')
    expect(kept.map((r) => r.node).sort()).toEqual([a, b].sort())
    const logs = await kernel.logs()
    expect(logs.entries.filter((e) => e.level === 'error')).toEqual([])
    expect(logs.unseen).toBe(0)
  })
})

describe('checks', () => {
  it('prices a picture with the recipe it is given instead of its own', async () => {
    const { kernel, backend } = await start()
    const id = await video(kernel, backend)
    const recipe = readImage((await kernel.session()).document.nodes[id])?.recipe
    if (!recipe) throw new Error('the picture has no recipe')
    expect(await kernel.check(id)).toMatchObject({ ok: true, cost: { amount: 0.5, currency: 'CNY' } })
    expect(await kernel.check(id, { ...recipe, duration: 4 })).toMatchObject({ ok: true, cost: { amount: 1, currency: 'CNY' } })
  })
})
