import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import type * as FsPromises from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { APP_MANIFEST } from './appManifest'
import { Contributions } from './contributions'
import { NO_ROOM } from './diskFloor'
import { Downloads } from './downloads'
import { createKernel, type Kernel } from './kernel'
import { Ledger, type LedgerEntry } from './ledger'
import { ModelLibrary } from './modelLibrary'
import { IMAGE, type ImageParams } from './shared/image'
import { defaultPreferences } from './shared/prefs'

/** While `isFull`, what `writeAtomic` and `appendWhole` write with fails as on a full disk. */
const disk = vi.hoisted(() => ({ isFull: false }))
vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>()
  const refuse = (): Promise<never> =>
    Promise.reject(Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }))
  return {
    ...fs,
    writeFile: ((...args) => (disk.isFull ? refuse() : fs.writeFile(...args))) as typeof fs.writeFile,
    open: (async (...args) => {
      const handle = await fs.open(...args)
      if (disk.isFull)
        handle.appendFile = async (text) => {
          // The system writes what still fits.
          await handle.write(String(text).slice(0, 5))
          await refuse()
        }
      return handle
    }) as typeof fs.open,
  }
})

let dir: string
let kernel: Kernel | undefined
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'picreation-full-'))
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {})
})
afterEach(async () => {
  disk.isFull = false
  await kernel?.close()
  kernel = undefined
  vi.restoreAllMocks()
  await rm(dir, { recursive: true, force: true })
})

const start = async () =>
  (kernel = await createKernel({
    dataDir: join(dir, 'data'),
    projectsDir: join(dir, 'projects'),
    builtInPlugins: fileURLToPath(new URL('../../../plugins', import.meta.url)),
    version: '1.2.3',
    fakeBackend: true,
  }))
async function addPicture(to: Kernel) {
  const params: ImageParams = { name: '灯塔', recipe: null, results: [], current: 0, size: 100, steps: [], outputs: {} }
  const outcome = await to.execute({ command: 'node.create', args: { type: IMAGE, position: { x: 0, y: 0 }, params } })
  if (!outcome.ok) throw new Error(outcome.message)
}
const full = async (of: Kernel) => (await of.logs()).entries.filter((e) => e.message.startsWith(NO_ROOM))

it.each<[string, (kernel: Kernel) => Promise<unknown>, string?]>([
  ['the project', addPicture],
  // Whoever asked hears of a save they wait for.
  ['the preferences', (to) => to.savePreferences(defaultPreferences('1.2.3')), 'ENOSPC'],
  ['the network settings', (to) => to.saveNetSettings({ proxy: '', bandwidth: 1000, parallel: 2 }), 'ENOSPC'],
  ['the model library', (to) => to.importModels([join(dir, 'mine')]), 'ENOSPC'],
])('answers the next call after it could not save %s, and stops with the disk still full', async (_, save, refused) => {
  const kernel = await start()
  await mkdir(join(dir, 'mine'))
  disk.isFull = true
  const answer = save(kernel).then(
    () => undefined,
    (error: NodeJS.ErrnoException) => error.code,
  )
  expect(await answer).toBe(refused)
  expect((await kernel.session()).plugins.plugins.length).toBeGreaterThan(0)
  await expect(kernel.close()).resolves.toBeUndefined()
})

it('tells a full disk once for all that could not be saved, and saves the project once there is room', async () => {
  const kernel = await start()
  const { dir: project } = (await kernel.session()).project!
  const toast = vi.fn()
  kernel.on('error', toast)
  disk.isFull = true
  for (let n = 0; n < 5; n++) await addPicture(kernel)
  await vi.waitFor(async () => expect((await kernel.session()).saved).toEqual({ state: 'failed', reason: NO_ROOM }))
  expect(await full(kernel)).toHaveLength(1)
  expect(toast.mock.calls).toEqual([[`项目保存失败：${NO_ROOM}`]])
  disk.isFull = false
  await kernel.saved()
  const { document } = JSON.parse(await readFile(join(project, 'project.json'), 'utf8')) as { document: { nodes: object } }
  expect(Object.keys(document.nodes)).toHaveLength(5)
})

it('stops hashing models at a save that fails, and goes on at the next look through the folders', async () => {
  const failed = vi.fn()
  const file = join(dir, 'library.json')
  await mkdir(join(dir, 'models'))
  for (const name of ['a', 'b']) await writeFile(join(dir, 'models', `${name}.gguf`), name)
  const library = new ModelLibrary(file, join(dir, 'models'), () => {}, failed, new Contributions(APP_MANIFEST, () => {}))
  disk.isFull = true
  await library.load()
  await library.idle()
  expect(library.list()).toHaveLength(2)
  expect(library.list().filter((m) => m.sha256)).toHaveLength(1)
  expect(failed.mock.calls.every(([, error]) => (error as NodeJS.ErrnoException).code === 'ENOSPC')).toBe(true)
  disk.isFull = false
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
  disk.isFull = true
  queue.add('test', { urls: ['https://example.com/a'], file: join(dir, 'a'), name: 'a' })
  await vi.waitFor(() => expect(finished).toHaveBeenCalledOnce())
  await expect(queue.close()).resolves.toBeUndefined()
  expect(error).toHaveBeenCalledWith('could not keep the download queue', expect.objectContaining({ code: 'ENOSPC' }))
})

it('writes down what was spent while the disk was full with what is spent next, each on its own line', async () => {
  const spent = (title: string): LedgerEntry => ({ at: 1, actor: 'user', kind: 'llm', title, cost: [], estimated: false })
  const file = join(dir, 'ledger.jsonl')
  const ledger = await Ledger.open(file, () => {})
  await ledger.add(spent('一'))
  disk.isFull = true
  await expect(ledger.add(spent('二'))).rejects.toThrow('ENOSPC')
  disk.isFull = false
  await ledger.add(spent('三'))
  const lines = (await readFile(file, 'utf8')).trimEnd().split('\n')
  expect(lines.map((line) => (JSON.parse(line) as LedgerEntry).title)).toEqual(['一', '二', '三'])
})
