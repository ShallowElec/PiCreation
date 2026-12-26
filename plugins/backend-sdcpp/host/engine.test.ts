import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { engineService, localProcesses } from '@picreation/kernel/testing'
import type { DownloadInfo, DownloadQueue, GpuDevice } from '@picreation/plugin-api'
import { Engines, recommend, RELEASE, supervise, type Variant } from './engine.ts'

const sh = promisify(execFile)
const FAKE_SERVER = fileURLToPath(new URL('../test/fake-server.mjs', import.meta.url))
const nvidia = (driver: string): GpuDevice => ({
  index: 0,
  name: 'RTX 4090',
  vendor: 'nvidia',
  driver,
  computeCapability: '8.9',
  totalBytes: 16e9,
})
const offered = (platform: string) => Object.keys(RELEASE.builds[platform]!) as Variant[]

it.each([
  ['an NVIDIA GPU with a new driver on Windows', [nvidia('580.97')], 'win32-x64', 'cuda12'],
  ['an NVIDIA GPU with a driver too old for CUDA 12', [nvidia('472.12')], 'win32-x64', 'vulkan'],
  ['an NVIDIA GPU on Linux, which has no CUDA build', [nvidia('580.95.05')], 'linux-x64', 'vulkan'],
  [
    'an NVIDIA GPU too small for a model an AMD one beside it runs',
    [
      { ...nvidia('580.97'), totalBytes: 4 * 2 ** 30 },
      { index: 1, name: 'Radeon RX 9070', vendor: 'other', totalBytes: 16 * 2 ** 30 },
    ],
    'win32-x64',
    'vulkan',
  ],
  ['an AMD GPU', [{ index: 0, name: 'Radeon RX 7900', vendor: 'other', totalBytes: 24e9 }], 'win32-x64', 'vulkan'],
  ['no GPU', [], 'linux-x64', 'cpu'],
  ['an Apple chip', [{ index: 0, name: 'Apple M3', vendor: 'apple', totalBytes: 24e9, unified: true }], 'darwin-arm64', 'metal'],
] satisfies [string, GpuDevice[], string, Variant][])('recommends the build for %s', (_, devices, platform, build) => {
  expect(recommend(devices, offered(platform))).toBe(build)
})

let dirs: string[] = []
let close: (() => Promise<void>) | undefined
afterEach(async () => {
  await close?.()
  close = undefined
  for (const dir of dirs) await rm(dir, { recursive: true, force: true })
  dirs = []
})

/** A queue that downloads from `files` (by name) and, as the app's does, fails a file whose SHA-256 does not match. */
function fakeQueue(dataDir: string, files: Record<string, string>): DownloadQueue {
  const downloads: (DownloadInfo & { done: Promise<void> })[] = []
  const listeners = new Set<(download: DownloadInfo) => void>()
  return {
    enqueue: async (request) => {
      const file = join(dataDir, request.file)
      const source = files[basename(request.urls[0]!)]!
      const info: DownloadInfo = {
        id: `d${downloads.length}`,
        name: request.name,
        owner: 'test',
        ...(request.group ? { group: request.group.id } : {}),
        file,
        state: 'running',
        priority: 0,
        bytes: 0,
      }
      const done = (async () => {
        const hash = createHash('sha256')
          .update(await readFile(source))
          .digest('hex')
        if (hash !== request.sha256) {
          Object.assign(info, { state: 'failed', problem: '文件校验失败' })
          throw new Error('文件校验失败')
        }
        await mkdir(dirname(file), { recursive: true })
        await copyFile(source, file)
        info.state = 'done'
      })()
      const heard = () => listeners.forEach((listener) => listener(info))
      done.then(heard, heard)
      downloads.push(Object.assign(info, { done }))
      return info.id
    },
    finished: (id) => downloads.find((d) => d.id === id)!.done,
    list: () => downloads,
    onProgress: (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    cancel: () => {},
  }
}

/**
 * An engine library over a release with one CPU build, an archive holding the fake sd-server, once it installed that or
 * failed to: listed with `sha256`, `got` by a download asked for before the app started when true, else by what it does.
 */
async function setUp(
  sha256?: string,
  got: true | ((engines: Engines, queue: DownloadQueue) => void) = (engines) => engines.download('engine:cpu'),
) {
  const root = await mkdtemp(join(tmpdir(), 'sdcpp-'))
  dirs.push(root)
  await mkdir(join(root, 'build'))
  await copyFile(FAKE_SERVER, join(root, 'build', 'sd-server'))
  const archive = join(root, 'sd-cpu.tar.gz')
  await sh('tar', ['-czf', archive, '-C', join(root, 'build'), '.'])
  const bytes = await readFile(archive)
  const release = {
    tag: 'master-2-abc1234',
    builds: {
      'test-x64': {
        cpu: { name: 'sd-cpu.tar.gz', size: bytes.length, sha256: sha256 ?? createHash('sha256').update(bytes).digest('hex') },
      },
    },
  }
  const dataDir = join(root, 'data')
  if (got === true) {
    await mkdir(join(dataDir, 'engine', '.downloads'), { recursive: true })
    await copyFile(archive, join(dataDir, 'engine', '.downloads', 'sd-cpu.tar.gz'))
  }
  let changed = 0
  const queue = fakeQueue(dataDir, { 'sd-cpu.tar.gz': archive })
  const engines = new Engines(
    dataDir,
    {
      downloads: queue,
      engines: engineService({ dataDir, downloads: queue }),
      devices: async () => [],
      engineChanged: async () => void changed++,
      log: () => {},
    },
    release,
    'test-x64',
  )
  const settled = new Promise<void>((resolve) =>
    engines.onChange(() => {
      const state = engines.state().items[0]!.state
      if (state === 'installed' || state === 'failed') resolve()
    }),
  )
  await engines.start()
  if (got !== true) got(engines, queue)
  await settled
  return { root, engines, changed: () => changed }
}

it.each<[string, Parameters<typeof setUp>[1]]>([
  ['it was asked for', undefined],
  ['a model that needs an engine was', (engines, queue) => void vi.waitFor(() => queue.enqueue(engines.needed()!))],
  ['it was, and the app stopped before unpacking it', true],
])('installs a build once its archive is there and makes it the engine in use, when %s', async (_, got) => {
  const { engines, changed } = await setUp(undefined, got)
  expect(engines.state().items).toEqual([
    expect.objectContaining({ id: 'engine:cpu', state: 'installed', active: true, recommended: true }),
  ])
  const engine = engines.engine()!
  expect(engine).toMatchObject({ tag: 'master-2-abc1234', variant: 'cpu' })
  expect((await stat(join(engine.dir, 'sd-server'))).mode & 0o111).not.toBe(0)
  expect(changed()).toBe(1)
})

describe('a machine with an engine from before the app noted what the person chose', () => {
  const radeon: GpuDevice = { index: 0, name: 'Radeon RX 7900', vendor: 'other', totalBytes: 24e9 }

  /**
   * The engine library of a machine with `device` and `build` in use, over a release of all builds; `again` reads the same
   * folder anew, as the app does at a start.
   */
  async function machine(build: Variant = 'cpu', device = radeon, tag = 'v1') {
    const root = await mkdtemp(join(tmpdir(), 'sdcpp-'))
    dirs.push(root)
    const active = `${tag}-${build}`
    await mkdir(join(root, 'engine', active), { recursive: true })
    await copyFile(FAKE_SERVER, join(root, 'engine', active, 'sd-server'))
    await writeFile(join(root, 'engine', 'engine.json'), JSON.stringify({ active }))
    const bytes = await readFile(FAKE_SERVER)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const asset = (name: string) => ({ name, size: bytes.length, sha256 })
    const builds = { cuda12: asset('sd-cuda12'), vulkan: asset('sd-vulkan'), cpu: asset('sd-cpu') }
    const release = { tag: 'v1', builds: { 'test-x64': builds } }
    const queue = fakeQueue(root, { 'sd-cuda12': FAKE_SERVER, 'sd-vulkan': FAKE_SERVER, 'sd-cpu': FAKE_SERVER })
    const waited: boolean[] = []
    const again = async (devices: GpuDevice[] = [device], changed?: (engines: Engines) => Promise<void>) => {
      const engines: Engines = new Engines(
        root,
        {
          downloads: queue,
          engines: engineService({
            dataDir: root,
            downloads: queue,
            archive: { extract: (file, into) => copyFile(file, join(into, 'sd-server')) },
          }),
          devices: async () => devices,
          engineChanged: async (waits) => {
            waited.push(waits)
            await changed?.(engines)
          },
          log: () => {},
        },
        release,
        'test-x64',
      )
      await engines.start()
      await vi.waitFor(() => expect(engines.needed()).toBeDefined())
      return engines
    }
    return { root: join(root, 'engine'), queue, waited, again }
  }

  /** How a start ends in which the program ran and ended by itself. */
  const died = Object.assign(new Error('sd-server 已退出（代码 1）'), { code: 'exited' as const })

  it('gets the build for the card with a model, which is used once the run under way has ended', async () => {
    const { queue, waited, again } = await machine()
    const engines = await again()
    expect(engines.needed()!.has!()).toBe(false)
    await queue.enqueue(engines.needed()!)
    await vi.waitFor(() => expect(engines.engine()?.variant).toBe('vulkan'))
    expect(engines.needed()!.has!()).toBe(true)
    expect(waited).toEqual([true])
  })

  it('keeps the build before the one that came with a model, over a restart too, until the new one has started', async () => {
    const { queue, again } = await machine()
    const first = await again()
    await queue.enqueue(first.needed()!)
    await vi.waitFor(() => expect(first.engine()?.variant).toBe('vulkan'))
    const { dir } = first.engine()!
    const [next, other] = [await again(), await again()]
    expect([await next.back(dir, died), next.engine()?.variant]).toEqual(['Vulkan 版引擎无法启动，已改回 CPU 版', 'cpu'])
    await other.started(dir)
    expect([await other.back(dir, died), other.engine()?.variant]).toEqual([undefined, 'vulkan'])
  })

  /** Puts build `dir` beside the others in `root`, with what `engine.json` keeps. */
  async function beside(root: string, dir: string, kept: object) {
    await mkdir(join(root, dir))
    await copyFile(FAKE_SERVER, join(root, dir, 'sd-server'))
    await writeFile(join(root, 'engine.json'), JSON.stringify(kept))
  }

  it('goes back to the build before as it was updated meanwhile', async () => {
    const { root, waited, again } = await machine()
    await beside(root, 'v0-vulkan', { active: 'v1-cpu', before: 'v0-vulkan' })
    const engines = await again()
    engines.download('engine:vulkan')
    await vi.waitFor(() => expect(waited).toEqual([true]))
    await engines.back(join(root, 'v1-cpu'), died)
    expect(engines.engine()).toMatchObject({ variant: 'vulkan', tag: 'v1' })
  })

  it('keeps a working version after an upgrade of the same variant exits, and retries the new one across a restart', async () => {
    const { root, again } = await machine('cpu', radeon, 'v0')
    const first = await again([radeon], async (engines) => {
      await engines.back(engines.engine()!.dir, died)
    })
    const cpu = (engines: Engines) => engines.state().items.find((item) => item.id === 'engine:cpu')
    expect(cpu(first)).toMatchObject({ active: true, state: 'update' })
    first.download('engine:cpu')
    await vi.waitFor(() =>
      expect(cpu(first)).toMatchObject({ active: true, state: 'installed', problem: expect.stringContaining('已改回') }),
    )
    expect(first.engine()?.tag).toBe('v0')
    const retry = await again([radeon], async (engines) => engines.started(engines.engine()!.dir))
    expect(retry.engine()?.tag).toBe('v0')
    expect(cpu(retry)?.problem).toContain('已改回')
    await retry.use('engine:cpu')
    expect(retry.engine()?.tag).toBe('v1')
    expect(cpu(retry)?.problem).toBeUndefined()
    await vi.waitFor(() => expect(stat(join(root, 'v0-cpu'))).rejects.toMatchObject({ code: 'ENOENT' }))
    expect((await again()).engine()?.tag).toBe('v1')
  })

  it('uses a build that did not start again once it is updated', async () => {
    const { root, again } = await machine('vulkan', nvidia('580.97'))
    await beside(root, 'v0-cuda12', { active: 'v1-vulkan', refused: { variant: 'cuda12', problem: 'CUDA 12 版引擎无法启动' } })
    const engines = await again()
    engines.download('engine:cuda12')
    await vi.waitFor(() => expect(engines.engine()).toMatchObject({ variant: 'cuda12', tag: 'v1' }))
  })

  it('leaves the build in use as it was when the choice of another cannot be written', async () => {
    const { root, waited, again } = await machine()
    await beside(root, 'v1-vulkan', { active: 'v1-cpu' })
    const engines = await again()
    // A folder stands where the file is to go, which fails to be replaced as a file on a full disk fails to be written.
    await rm(join(root, 'engine.json'))
    await mkdir(join(root, 'engine.json'))
    await expect(engines.use('engine:vulkan')).rejects.toThrow()
    expect([engines.engine()?.variant, waited]).toEqual(['cpu', []])
  })

  it.each<[string, Variant, boolean]>([
    ['is not replaced where it is one for a card, as the person picked it over the recommended one', 'vulkan', true],
    ['is replaced where it is the CPU’s, which may have come by itself', 'cpu', false],
  ])('the build in use beside an NVIDIA card %s', async (_, build, kept) => {
    const engines = await (await machine(build, nvidia('580.97'))).again()
    expect([engines.needed()!.name.includes('CUDA 12'), engines.needed()!.has!()]).toEqual([true, kept])
  })

  it('takes a press on the recommended build for no choice against a better one a card found later brings', async () => {
    const { again } = await machine('vulkan')
    const without = await again([])
    without.download('engine:cpu')
    await vi.waitFor(() => expect(without.engine()?.variant).toBe('cpu'))
    await without.remove('engine:vulkan')

    const engines = await again()
    expect([engines.needed()!.name, engines.needed()!.has!(), engines.slow()]).toEqual([expect.stringContaining('Vulkan'), false, false])
  })

  const small = { ...nvidia('580.97'), totalBytes: 8 * 2 ** 30 }
  it('says which build comes with a model’s download, what that may fetch as it starts, and which cards count then', async () => {
    const { again } = await machine()
    expect((await again()).brings()).toEqual({ build: 'Vulkan 版引擎' })
    const cuda = await again([small, radeon])
    expect([cuda.brings(), cuda.cards([small, radeon])]).toEqual([
      { build: 'CUDA 12 版引擎', later: expect.stringContaining('约 0.6 GB') },
      [small],
    ])
    await cuda.use('engine:cpu')
    expect([cuda.brings(), cuda.cards([small, radeon])]).toEqual([undefined, [small, radeon]])
  })

  it.each([
    ['one its driver runs, recommended then', '580.97', { build: 'Vulkan 版引擎' }],
    ['one its driver is too old for, picked by hand', '472.12', undefined],
  ])('brings the build for a larger card beside a small NVIDIA one where CUDA’s is in use from before: %s', async (_, driver, brought) => {
    const engines = await (await machine('cuda12', nvidia(driver))).again([{ ...nvidia(driver), totalBytes: 4 * 2 ** 30 }, radeon])
    expect(engines.brings()).toEqual(brought)
  })

  it('uses a build installed by hand beside the recommended one, which may not start', async () => {
    const engines = await (await machine('cuda12', nvidia('580.97'))).again()
    engines.download('engine:vulkan')
    await vi.waitFor(() => expect(engines.engine()?.variant).toBe('vulkan'))
  })

  it('keeps the CPU build the person chose by hand, after a restart too, and says so', async () => {
    const { again } = await machine()
    const engines = await again()
    expect(engines.slow()).toBe(false)
    await engines.use('engine:cpu')
    for (const at of [engines, await again()]) expect([at.needed()!.has!(), at.slow(), at.engine()?.variant]).toEqual([true, true, 'cpu'])
  })
})

it('installs nothing from an archive that does not match its SHA-256, and says why', async () => {
  const { engines, changed } = await setUp('0'.repeat(64))
  expect(engines.state().items).toEqual([expect.objectContaining({ id: 'engine:cpu', state: 'failed', problem: '文件校验失败' })])
  expect(engines.engine()).toBeNull()
  expect(changed()).toBe(0)
})

it('takes an engine.json cut short for no engine in use, and says so in the log', async () => {
  const root = await mkdtemp(join(tmpdir(), 'sdcpp-'))
  dirs.push(root)
  const engine = join(root, 'engine')
  await mkdir(join(engine, 'master-2-abc1234-cpu'), { recursive: true })
  await copyFile(FAKE_SERVER, join(engine, 'master-2-abc1234-cpu', 'sd-server'))
  await writeFile(join(engine, 'engine.json'), '{"active":"master-2-ab')
  const logged: string[] = []
  const downloads = fakeQueue(root, {})
  const engines = new Engines(root, {
    downloads,
    engines: engineService({ dataDir: root, downloads }),
    devices: async () => [],
    engineChanged: async () => {},
    log: (message, level) => logged.push(`${level} ${message}`),
  })
  await engines.start()
  expect(engines.engine()).toBeNull()
  expect(logged).toEqual([expect.stringMatching(/^warn .*engine\.json is not JSON/)])
})

it('starts sd-server on a loopback port, up once it answers, and serving its API only with its key', async () => {
  const { root, engines } = await setUp()
  const processes = localProcesses(() => {})
  close = () => processes.close()
  const work = join(root, 'work')
  const server = await supervise(processes, engines.engine()!, work).ready()
  expect(JSON.parse(await readFile(join(work, 'listening.json'), 'utf8'))).toMatchObject({ address: '127.0.0.1' })
  expect((await fetch(`${server.url}/sdcpp/v1/capabilities`, { headers: server.headers })).status).toBe(200)
  expect((await fetch(`${server.url}/sdcpp/v1/capabilities`)).status).toBe(401)
})
