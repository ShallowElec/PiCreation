import { createHash } from 'node:crypto'
import { appendFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
import { Downloads } from './downloads'
import { createKernel, type Kernel, type WorkerKernel } from './kernel'
import { Ledger, type LedgerEntry } from './ledger'
import { ModelLibrary } from './modelLibrary'
import type { JobRequest, WorkerState } from './shared/calls/worker'
import { IMAGE, type ImageParams } from './shared/image'
import { NO_ROOM } from './shared/reason'
import { gguf } from './testing'

/**
 * While it `refuses` for a reason, copies and what `writeAtomic` and `appendWhole` write with fail for it, and with `cuts` false so
 * does what takes back the part that was written, its first `fits` characters; with `closes` false, a file that was written says only as it is closed
 * that it was not. Both are as on a network drive, where another may write `meanwhile`.
 */
const disk = vi.hoisted(() => ({ refuses: '', closes: true, cuts: true, fits: 5, meanwhile: () => Promise.resolve() }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  const refuse = (file?: unknown): Promise<never> =>
    Promise.reject(Object.assign(new Error(`${disk.refuses}: refused, open '${String(file)}'`), { code: disk.refuses }))
  return {
    ...fs,
    writeFile: ((...args) => (disk.refuses ? refuse(args[0]) : fs.writeFile(...args))) as typeof fs.writeFile,
    copyFile: ((...args) => (disk.refuses ? refuse(args[1]) : fs.copyFile(...args))) as typeof fs.copyFile,
    truncate: ((...args) => (disk.cuts ? fs.truncate(...args) : disk.meanwhile().then(() => refuse(args[0])))) as typeof fs.truncate,
    open: (async (...args) => {
      const handle = await fs.open(...args)
      if (!disk.closes) {
        const close = handle.close.bind(handle)
        handle.close = () => close().then(() => refuse())
      }
      if (disk.refuses)
        handle.appendFile = async (text) => {
          // The system writes what still fits.
          await handle.write(String(text).slice(0, disk.fits))
          await refuse()
        }
      return handle
    }) as typeof fs.open,
  }
})

let dir: string
let kernel: Kernel | WorkerKernel | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-full-'))
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(async () => {
  disk.refuses = ''
  disk.closes = true
  disk.cuts = true
  disk.fits = 5
  disk.meanwhile = () => Promise.resolve()
  vi.useRealTimers()
  await kernel?.close()
  kernel = undefined
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

function start(): Promise<Kernel>
function start(as: { worker: true }): Promise<WorkerKernel>
async function start(as: { worker: true } | { projectsDir: string } = { projectsDir: join(dir, 'projects') }) {
  // Only the worker draws a picture. Starting every bundled plugin can outlast the disk test itself.
  const builtInPlugins = 'worker' in as ? join(dir, 'plugins') : undefined
  if (builtInPlugins) {
    await mkdir(builtInPlugins)
    await symlink(fileURLToPath(new URL('../../../plugins/fake-backend', import.meta.url)), join(builtInPlugins, 'fake-backend'))
  }
  kernel = await createKernel({
    dataDir: join(dir, 'data'),
    ...as,
    builtInPlugins,
    version: '1.2.3',
    fakeBackend: true,
  })
  return kernel
}
/** What the fake backend is asked to draw, but for the model. */
const REQUEST: Omit<JobRequest, 'model'> = {
  kind: 'image',
  prompt: '灯塔',
  negative: '',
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
async function addPicture(to: Kernel) {
  const params: ImageParams = { name: '灯塔', recipe: null, results: [], current: 0, size: 100, steps: [], outputs: {} }
  const outcome = await to.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
}
const full = async (of: Kernel) => (await of.logs()).entries.filter((e) => e.message.startsWith(NO_ROOM))

it('stops with the disk still full, though nothing it keeps can be saved', async () => {
  const kernel = await start()
  disk.refuses = 'ENOSPC'
  await addPicture(kernel)
  await expect(kernel.close()).resolves.toBeUndefined()
})

it('makes an edit whose activity cannot be written, and says that some entries are not saved until they are', async () => {
  const kernel = await start()
  const unsaved = async () => (await kernel.activity({ limit: 1 })).unsaved
  disk.refuses = 'ENOSPC'
  await addPicture(kernel)
  await vi.waitFor(async () => expect(await unsaved()).toBe(true))
  expect(Object.keys((await kernel.session()).document.nodes)).toHaveLength(1)
  disk.refuses = ''
  await addPicture(kernel)
  await vi.waitFor(async () => expect(await unsaved()).toBe(false))
})

it('fails to bring a picture over from another project for the full disk, not as one that is missing', async () => {
  const picture = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)
  const asset = `${createHash('sha256').update(picture).digest('hex')}.png`
  await mkdir(join(dir, 'projects', 'other', 'assets'), { recursive: true })
  await writeFile(join(dir, 'projects', 'other', 'assets', asset), picture)
  const kernel = await start()
  disk.refuses = 'ENOSPC'
  await expect(kernel.adoptAssets([asset])).rejects.toMatchObject({ code: 'ENOSPC' })
  disk.refuses = ''
  expect(await kernel.adoptAssets([asset])).toEqual([])
})

it('tells a full disk once for all that could not be saved, and saves the project by itself once there is room', async () => {
  const kernel = await start()
  const { dir: project } = (await kernel.session()).project!
  const saved = async () => (await kernel.session()).saved
  const toast = vi.fn()
  kernel.on('error', toast)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  // The clock goes on only once the save under way has ended and its next try is set: else a slow disk lets a minute go by
  // without a failure, after which the next one is told again.
  const triedAgain = async () => {
    const ended = Promise.withResolvers<unknown>()
    const stop = kernel.on('save', ended.resolve)
    await vi.advanceTimersByTimeAsync(10_000)
    await ended.promise
    stop()
  }
  disk.refuses = 'ENOSPC'
  for (let n = 0; n < 5; n++) await addPicture(kernel)
  await vi.waitFor(async () => expect(await saved()).toEqual({ state: 'failed', reason: NO_ROOM }))
  await triedAgain()
  expect(await full(kernel)).toHaveLength(1)
  expect(toast.mock.calls).toEqual([[`项目保存失败：${NO_ROOM}`]])
  // What else keeps it from being saved is told as well.
  disk.refuses = 'EIO'
  await triedAgain()
  expect(toast.mock.calls.slice(1)).toEqual([['项目保存失败：磁盘读写出错，请检查这块磁盘']])
  for (let n = 0; n < 3; n++) await triedAgain()
  disk.refuses = ''
  await triedAgain()
  expect(await saved()).toEqual({ state: 'saved' })
  expect(toast).toHaveBeenCalledTimes(2)
  const { document } = JSON.parse(await readFile(join(project, 'project.json'), 'utf8')) as { document: { nodes: object } }
  expect(Object.keys(document.nodes)).toHaveLength(5)
})

it('writes down as a worker stops how long a job held the GPU that ended while the disk was full', async () => {
  const usage = join(dir, 'data', 'usage.jsonl')
  const kernel = await start({ worker: true })
  const model = await vi.waitFor(async () => {
    const { backend } = (await kernel.dispatch('workerState', [], {})) as WorkerState
    const found = backend.models.find((m) => m.backend === 'fake')
    if (!found) throw new Error('the engine is starting')
    return found.id
  }, 10_000)
  const { job } = (await kernel.dispatch('jobsSubmit', ['fake', { ...REQUEST, model }, 'k'], {})) as { job: string }
  // The queue reserves the GPU before the start reaches disk. Fail the completion, not the start.
  const running = Promise.withResolvers<void>()
  const stop = kernel.jobs.events(
    job,
    0,
    { client: 'owner', admin: true },
    (event) => {
      if (event.type === 'running') running.resolve()
    },
    () => running.reject(new Error('The job ended before it started')),
  )
  await running.promise
  stop?.()
  disk.refuses = 'ENOSPC'
  // The usage write runs separately from the job's journal. Keep the disk full until its partial line is gone.
  await vi.waitFor(async () => {
    expect(kernel.jobs.busy()).toBe(false)
    expect(await readFile(usage, 'utf8')).toBe('')
  }, 10_000)
  disk.refuses = ''
  await kernel.close()
  expect(JSON.parse(await readFile(usage, 'utf8'))).toMatchObject({ job, status: 'done', gpuSeconds: expect.any(Number) })
})

it('stops hashing models at a save that fails, and goes on at the next look through the folders', async () => {
  const failed = vi.fn()
  const file = join(dir, 'library.json')
  await mkdir(join(dir, 'models'))
  for (const name of ['a', 'b']) await writeFile(join(dir, 'models', `${name}.gguf`), gguf({ 'general.name': name }))
  const library = new ModelLibrary(file, join(dir, 'models'), () => {}, failed, new Contributions(APP_MANIFEST, () => {}))
  disk.refuses = 'ENOSPC'
  await library.load()
  await library.idle()
  expect(library.list()).toHaveLength(2)
  expect(library.list().filter((m) => m.sha256)).toHaveLength(1)
  expect(failed.mock.calls.every(([, error]) => (error as NodeJS.ErrnoException).code === 'ENOSPC')).toBe(true)
  disk.refuses = ''
  await library.rescan()
  await library.idle()
  expect(library.list().filter((m) => m.sha256)).toHaveLength(2)
  await library.close()
  const { known } = JSON.parse(await readFile(file, 'utf8')) as { known: Record<string, { sha256?: string }> }
  expect(Object.values(known).filter((k) => k.sha256)).toHaveLength(2)
})

it('goes on with a download whose list cannot be saved, and closes without failing', async () => {
  const error = vi.fn()
  const finished = vi.fn(async () => {})
  const queue = new Downloads(
    join(dir, 'downloads.json'),
    { changed: () => {}, finished, error },
    { download: async () => undefined as never },
  )
  await queue.load()
  disk.refuses = 'ENOSPC'
  queue.add('test', { urls: ['https://example.com/a'], file: join(dir, 'a'), name: 'a' })
  await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce())
  await expect(queue.close()).resolves.toBeUndefined()
  expect(error).toHaveBeenCalledWith('could not keep the download queue', expect.objectContaining({ code: 'ENOSPC' }))
})

it.each([
  ['while the disk was full, with what is spent next', () => (disk.refuses = 'ENOSPC')],
  ['though the file says as it is closed that it was not written', () => (disk.closes = false)],
])('writes down what was spent once, on its own line, %s', async (_, fail) => {
  const spent = (title: string): LedgerEntry => ({ at: 1, actor: 'user', kind: 'llm', title, cost: [], estimated: false })
  const file = join(dir, 'ledger.jsonl')
  const ledger = await Ledger.open(file, () => {})
  await ledger.add(spent('一'))
  fail()
  await ledger.add(spent('二')).catch(() => undefined)
  disk.refuses = ''
  disk.closes = true
  await ledger.add(spent('三'))
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
  expect(lines.map((line) => (JSON.parse(line) as LedgerEntry).title)).toEqual(['一', '二', '三'])
})

it('loses nothing that was spent to a line of which a part was written that cannot be taken back', async () => {
  const spent = (title: string): LedgerEntry => ({
    at: 1,
    actor: 'user',
    kind: 'run',
    title,
    cost: [{ amount: 1, currency: 'USD' }],
    estimated: false,
  })
  const file = join(dir, 'ledger.jsonl')
  const ledger = await Ledger.open(file, () => {})
  await ledger.add(spent('一'))
  Object.assign(disk, { refuses: 'ENOSPC', cuts: false })
  await expect(ledger.add(spent('二'))).rejects.toThrow('ENOSPC')
  Object.assign(disk, { refuses: '', cuts: true })
  await ledger.add(spent('三'))
  const read = await Ledger.open(file, () => {})
  expect(read.runs().map((entry) => entry.title)).toEqual(['一', '二', '三'])
})

describe('a line of the ledger that was written whole before the disk said it was not, and could not be taken back', () => {
  const spent = (title: string): LedgerEntry => ({ at: 1, actor: 'user', kind: 'llm', title, cost: [], estimated: false })
  const line = (title: string) => `${JSON.stringify(spent(title))}\n`
  const file = () => join(dir, 'ledger.jsonl')
  const titles = async () =>
    (await readFile(file(), 'utf8'))
      .trimEnd()
      .split('\n')
      .map((line) => (JSON.parse(line) as LedgerEntry).title)

  /** A ledger with 一, and with 二 in its file though it is still to be written. */
  async function torn(): Promise<Ledger> {
    const ledger = await Ledger.open(file(), () => {})
    await ledger.add(spent('一'))
    Object.assign(disk, { refuses: 'EIO', cuts: false, fits: Infinity })
    await expect(ledger.add(spent('二'))).rejects.toThrow('EIO')
    disk.refuses = ''
    return ledger
  }

  it('is there once, however often it is written again', async () => {
    const ledger = await torn()
    await ledger.saved()
    expect(await titles()).toEqual(['一', '二'])
    disk.cuts = true
    await ledger.saved()
    await ledger.add(spent('三'))
    expect(await titles()).toEqual(['一', '二', '三'])
  })

  it.each<[string, (whole: string) => string, string[]]>([
    ['longer', (whole) => `${line('海')}${line('海')}${whole}`, ['海', '海', '一', '二']],
    ['as long as before', (whole) => whole.replace('二', '海'), ['一', '海']],
  ])('takes nothing with it from a file that was changed since, and is %s', async (_, change, there) => {
    const ledger = await torn()
    disk.cuts = true
    await writeFile(file(), change(await readFile(file(), 'utf8')))
    await ledger.add(spent('三'))
    expect(await titles()).toEqual([...there, '二', '三'])
  })

  it('takes no line with it that another wrote while it was not taken back', async () => {
    disk.meanwhile = () => appendFile(file(), line('海'))
    const ledger = await torn()
    disk.cuts = true
    await ledger.add(spent('三'))
    expect(await titles()).toEqual(['一', '二', '海', '二', '三'])
  })
})
