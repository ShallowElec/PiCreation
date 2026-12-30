import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localGpu, localProcesses, modelOffers } from '@picreation/kernel/testing'
import type { ModelEntry, ModelKind, ModelFormat } from '@picreation/plugin-api'
import { ComfyBackend } from './index.ts'
import { CHANNEL, ENV, LATEST, libraryFile, Managed, modelPaths, RELEASE, type Services } from './managed.ts'

const sh = promisify(execFile)
const entry = (path: string, kind: ModelKind, format: ModelFormat = 'safetensors', copies: string[] = []): ModelEntry => ({
  id: `path:${path}`,
  path,
  copies,
  kind,
  format,
  size: 1,
  modified: 0,
  downloaded: false,
  source: {},
  card: { name: path },
})

describe('modelPaths', () => {
  it('lists the folders of the library’s models by ComfyUI’s folder for their kind, without folders inside others or line breaks, and the node packs’ folder', () => {
    const yaml = modelPaths(
      [
        entry('/models/sdxl/base.safetensors', 'model'),
        entry('/models/sdxl/refiner/refiner.safetensors', 'model', 'safetensors', ['/backup/refiner.safetensors']),
        entry('/models/loras/detail.safetensors', 'lora'),
        entry('/models/flux-diffusers', 'model', 'folder'),
        entry('/models/misc/notes.ckpt', 'other', 'ckpt'),
        entry('/models/odd\n  vae: |\n    /etc/x.safetensors', 'lora'),
      ],
      '/data/comfyui/nodes/empty',
    )
    expect(yaml).toBe(
      [
        'picreation:',
        '  checkpoints: |',
        '    /backup',
        '    /models/sdxl',
        '  diffusion_models: |',
        '    /backup',
        '    /models/sdxl',
        '  loras: |',
        '    /models/loras',
        '  custom_nodes: |',
        '    /data/comfyui/nodes/empty',
        '',
      ].join('\n'),
    )
  })
})

describe('libraryFile', () => {
  const models = [
    entry('/models/sdxl/base.safetensors', 'model'),
    entry('/models/sdxl/refiner/refiner.safetensors', 'model', 'safetensors', ['/backup/refiner.safetensors']),
    entry('/models/loras/detail.safetensors', 'lora'),
  ]

  it.each([
    ['a file in a folder ComfyUI was given', 'checkpoints', 'base.safetensors', '/models/sdxl/base.safetensors'],
    ['a file in a subfolder', 'checkpoints', 'refiner/refiner.safetensors', '/models/sdxl/refiner/refiner.safetensors'],
    ['a copy of a file', 'checkpoints', 'refiner.safetensors', '/backup/refiner.safetensors'],
    ['a name the library does not have', 'checkpoints', 'other.safetensors', undefined],
    ['a file of another kind', 'checkpoints', 'detail.safetensors', undefined],
  ])('finds %s', (_, folder, name, file) => {
    expect(libraryFile(models, folder, name)).toBe(file)
  })
})

it('installs the release that python/pyproject.toml is locked for', async () => {
  const pyproject = await readFile(new URL('../python/pyproject.toml', import.meta.url), 'utf8')
  expect(/^\[tool\.picreation\]\ncomfyui = "(.+)"$/m.exec(pyproject)?.[1]).toBe(RELEASE.tag)
})

let managed: Managed | undefined
let processes: ReturnType<typeof localProcesses> | undefined
let dir: string | undefined
afterEach(async () => {
  vi.useRealTimers()
  await managed?.stop()
  await processes?.close()
  managed = undefined
  processes = undefined
  if (dir) await rm(dir, { recursive: true, force: true })
})

interface Setup {
  startTimeoutMs?: number
  /** Holds the release's download until it resolves. */
  downloaded?: Promise<void>
  /** The setting 版本 the user chose. */
  channel?: 'stable' | 'preview'
}

/** The newest release the fake GitHub names, and its engine in the library. */
const LATEST_TAG = 'v0.46.0'
const PREVIEW = `comfyui:${LATEST_TAG}`
const sha256 = async (file: string) =>
  createHash('sha256')
    .update(await readFile(file))
    .digest('hex')

/** Marks a release unpacked in the data folder, as an install of an earlier plugin left it. */
async function unpacked(data: string, tag: string) {
  await mkdir(join(data, 'comfyui', 'releases', tag), { recursive: true })
  await writeFile(join(data, 'comfyui', 'releases', tag, '.picreation-installed'), '')
}

/**
 * A managed ComfyUI with a fake download, a fake environment whose Python is a fake ComfyUI, and the kernel's process
 * service; not installed yet. With what a test can look at or change.
 */
async function prepared(setup: Setup = {}) {
  dir = await mkdtemp(join(tmpdir(), 'picreation-managed-'))
  const python = join(dir, 'env', 'bin', 'python')
  await mkdir(dirname(python), { recursive: true })
  await copyFile(new URL('../test/fake-python.mjs', import.meta.url), python)
  await chmod(python, 0o755)
  // The release as GitHub packs it: one top folder holding ComfyUI.
  const release = join(dir, 'release', `ComfyUI-${RELEASE.tag.slice(1)}`)
  await mkdir(release, { recursive: true })
  await writeFile(join(release, 'main.py'), '')
  const library = { models: [entry('/models/sdxl/base.safetensors', 'model')] }
  const data = join(dir, 'data')
  const asked: unknown[] = []
  const logs: string[] = []
  const env = {
    python,
    installs: [] as string[],
    problem: undefined as string | undefined,
    listeners: [] as (() => void)[],
    /** The environments asked for, and those derived. */
    asked: [] as string[],
    derived: [] as { name: string; requirements: string[]; keep?: string[]; unpin?: string[] }[],
    /** uv's reason when derived requirements cannot be resolved with the pins. */
    conflict: undefined as string | undefined,
  }
  const github = { status: 200 }
  /** The SHA-256 of each release archive downloaded, in order. */
  const archives: string[] = []
  const settings = {
    values: { channel: setup.channel } as Record<string, unknown>,
    listeners: [] as (() => void)[],
    set(key: string, value: unknown) {
      settings.values[key] = value
      for (const listener of settings.listeners) listener()
    },
  }
  // A node pack as the Registry packs it, which every download gives.
  const pack = join(dir, 'pack')
  await mkdir(pack)
  await writeFile(join(pack, '__init__.py'), '')
  await writeFile(join(pack, 'requirements.txt'), 'imageio>=2\n')
  const root = dir
  processes = localProcesses((message) => logs.push(message))
  const services: Services = {
    dataDir: data,
    log: (message) => logs.push(message),
    python: {
      ready: async (id) => {
        if (env.problem) throw new Error(env.problem)
        env.asked.push(id)
        return id === ENV || id.startsWith(`${ENV}+`) ? env.python : ''
      },
      install: async (id) => void env.installs.push(id),
      derive: async (_, extra) => (env.derived.push(extra), env.conflict ? { conflict: env.conflict } : { added: [] }),
      onChange: (_, listener) => {
        env.listeners.push(listener)
        return () => {}
      },
    },
    process: processes,
    net: {
      fetch: async (url) => {
        const latest = url === LATEST
        const answer = latest ? { tag_name: LATEST_TAG } : { downloadUrl: 'https://cdn.comfy.org/pack/node.zip' }
        const status = latest ? github.status : 200
        return { status, headers: {}, body: new Uint8Array(), text: () => JSON.stringify(answer), json: () => answer as never }
      },
      download: async (_, file) => void (await mkdir(dirname(file), { recursive: true }), await sh('tar', ['-czf', file, '-C', pack, '.'])),
      env: async () => ({}),
      resolve: async (url) => url,
    },
    settings: {
      get: (key) => settings.values[key],
      onChange: (listener) => {
        settings.listeners.push(listener)
        return () => {}
      },
    },
    downloads: {
      enqueue: async (wanted) => {
        asked.push(wanted)
        await mkdir(join(data, 'comfyui', '.downloads'), { recursive: true })
        await sh('tar', ['-czf', join(data, wanted.file), '-C', join(root, 'release'), '.'])
        archives.push(await sha256(join(data, wanted.file)))
        return 'download'
      },
      finished: async () => setup.downloaded,
      list: () => [],
      onProgress: () => () => {},
      cancel: () => {},
    },
    archive: {
      extract: async (archive, into) => void (await mkdir(into, { recursive: true }), await sh('tar', ['-xzf', archive, '-C', into])),
    },
    models: {
      dir: '',
      list: () => library.models,
      find: () => [],
      onChange: () => () => {},
      register: async () => {},
      classify: () => {},
      header: async () => null,
      offers: () => {
        throw new Error('not used here')
      },
    },
  }
  managed = new Managed(services, setup)
  const work = join(data, 'work')
  const releases = join(data, 'comfyui', 'releases')
  const target = join(releases, RELEASE.tag)
  return { managed, services, data, work, asked, logs, library, env, releases, target, release, github, archives, settings }
}

/**
 * Resolves once `holds()` is true, looking now and at each change `runner` reports: the changes come after a readiness
 * check, a process exit or a fake request, which a busy machine can delay past a poll's 1 s.
 */
function until(runner: Managed, holds: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const look = () => {
      if (!holds()) return
      off()
      resolve()
    }
    const off = runner.onChange(look)
    look()
  })
}

/** Installs the release of engine `id`, the pinned one unless said, and waits until it is the one in use. */
async function install(runner: Managed, id = 'comfyui') {
  const done = until(runner, () => runner.state().items.some((i) => i.id === id && i.state === 'installed' && i.active))
  runner.download(id)
  await done
}

/** Switches to the preview channel and waits until its release is offered. */
async function preview(ready: Awaited<ReturnType<typeof prepared>>) {
  ready.settings.set(CHANNEL, 'preview')
  await until(ready.managed, () => ready.managed.state().items.find((i) => i.id === PREVIEW)?.recommended === true)
}

/** The same, installed. */
async function installed(setup: Setup = {}) {
  const ready = await prepared(setup)
  await ready.managed.start()
  expect(ready.managed.state().items).toMatchObject([{ id: 'comfyui', kind: 'engine', state: 'available' }])
  await install(ready.managed)
  await mkdir(ready.work, { recursive: true })
  return ready
}

const MEMORY_FLAGS = ['--cache-none', '--disable-pinned-memory']

/** Run the real Python launcher; the release's main.py hands the resulting arguments to the usual test server. */
async function withMemory(total: number, supported = MEMORY_FLAGS) {
  const ready = await installed()
  const { target, env } = ready
  const comfy = join(target, 'comfy')
  await mkdir(comfy)
  await writeFile(join(comfy, '__init__.py'), '')
  await writeFile(join(comfy, 'system_memory.py'), `def virtual_memory_total(): return ${total}\n`)
  await writeFile(
    join(comfy, 'cli_args.py'),
    `import argparse
parser = argparse.ArgumentParser()
for flag in ${JSON.stringify(supported)}:
    parser.add_argument(flag, action='store_true')
`,
  )
  await writeFile(
    join(target, 'main.py'),
    `import os, sys\nserver = ${JSON.stringify(env.python)}\nos.execv(server, [server, *sys.argv])\n`,
  )
  env.python = 'python3'
  return ready
}

const argsOf = async (work: string) => JSON.parse(await readFile(join(work, 'argv.json'), 'utf8')) as string[]
const memoryFlags = async (work: string) => (await argsOf(work)).filter((arg) => MEMORY_FLAGS.includes(arg)).sort()
const starts = (work: string) => readFile(join(work, 'starts'), 'utf8').then((s) => s.length)
const pid = async (work: string) => Number(await readFile(join(work, 'pid'), 'utf8'))
const alive = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false // ESRCH: no such process
  }
}
const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
const inUse = (runner: Managed) =>
  runner
    .state()
    .items.filter((i) => i.active)
    .map((i) => i.id)
/** What the kernel says of a ComfyUI killed, but not by the system for want of memory. */
const KILLED = 'ComfyUI 被系统或其他程序结束，内存不足时也会这样（信号 SIGKILL）'
const ADDRESS = /^http:\/\/127\.0\.0\.1:\d+$/

/** A checkpoint file in a folder of its own, as the library lists it. */
const checkpoint = async (name: string) => {
  const folder = await mkdtemp(join(dir!, 'models-'))
  await writeFile(join(folder, name), '')
  return entry(join(folder, name), 'model')
}

/** The backend on a managed ComfyUI, as the plugin puts them together. */
const backendOn = (runner: Managed) => {
  const models = { dir: '', list: () => [], onChange: () => () => {} }
  const downloads = { enqueue: async () => '', list: () => [], onProgress: () => () => {}, cancel: () => {} }
  return new ComfyBackend(
    {
      credentials: { get: () => undefined, onChange: () => () => {} },
      settings: { get: () => undefined, onChange: () => () => {} },
      gpu: localGpu(),
      ask: async () => false,
      process: processes!,
      components: { need: (id) => Promise.reject(new Error(`no ${id} here`)) },
      models: { ...models, offers: (list) => modelOffers({ models, downloads, dataDir: dir!, log: () => {} }, list) },
      downloads,
      dataDir: dir!,
      log: () => {},
    },
    runner,
  )
}

describe.skipIf(process.platform === 'win32')('a managed ComfyUI', () => {
  it('installs the pinned release and its environment, and runs it from there on a free port with the library’s folders', async () => {
    const { managed, work, asked, env, target } = await installed()
    expect(asked).toMatchObject([{ urls: [RELEASE.url], sha256: RELEASE.sha256, into: 'data' }])
    expect(env.installs).toEqual([ENV])
    const url = await managed.url(true)
    expect((await fetch(`${url}/system_stats`)).status).toBe(200)
    expect(await argsOf(work)).toEqual(
      expect.arrayContaining(['main.py', '--listen', '127.0.0.1', '--port', new URL(url!).port, '--base-directory', work]),
    )
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(target)
    expect(await readFile(join(work, 'paths.yaml'), 'utf8')).toContain('/models/sdxl')
  })

  it.each([
    { memory: undefined, total: 16 * 2 ** 30, low: true },
    { memory: 'auto', total: 16 * 2 ** 30 + 1, low: false },
    { memory: 'standard', total: 13 * 2 ** 30, low: false },
    { memory: 'low', total: 32 * 2 ** 30, low: true },
  ])('starts with memory=$memory on a ComfyUI reporting $total bytes', async ({ memory, total, low }) => {
    const { managed, settings, work } = await withMemory(total)
    if (memory) settings.set('memory', memory)
    await managed.url(true)
    expect(await memoryFlags(work)).toEqual(low ? MEMORY_FLAGS : [])
  })

  it('keeps the standard arguments when a release lacks one of the low-memory options', async () => {
    const { managed, work } = await withMemory(13 * 2 ** 30, ['--cache-none'])
    await managed.url(true)
    expect(await memoryFlags(work)).toEqual([])
  })

  it('keeps a busy server on its memory setting, then replaces it only once when idle', async () => {
    const { managed, settings, work } = await withMemory(13 * 2 ** 30)
    const url = await managed.url(true)
    const before = await pid(work)
    settings.set('memory', 'auto')
    expect(await managed.url(true)).toBe(url)
    expect(await memoryFlags(work)).toEqual(MEMORY_FLAGS)
    const refreshing = managed.url(true)
    settings.set('memory', 'standard')
    expect(await managed.url(false)).toBe(url)
    expect(await refreshing).toBe(url)
    expect(alive(before)).toBe(true)
    const [first, second] = await Promise.all([managed.url(true), managed.url(true)])
    expect(second).toBe(first)
    expect(alive(before)).toBe(false)
    expect(await memoryFlags(work)).toEqual([])
    expect(await managed.url(true)).toBe(first)
    expect(await starts(work)).toBe(2)
  })

  it('starts no ComfyUI while its environment is not ready, and says why', async () => {
    const { managed, work, env } = await installed()
    env.problem = '未安装运行环境：在「引擎与平台」中安装「ComfyUI 运行环境」'
    await expect(managed.url(true)).rejects.toThrow(env.problem)
    expect(await starts(work).catch(() => 0)).toBe(0)
  })

  it('stops the running ComfyUI once its environment changed, and starts a new one on the next call', async () => {
    const { managed, work, env } = await installed()
    await managed.url(false)
    const before = await pid(work)
    for (const listener of env.listeners) listener()
    // The next call waits for the stopped ComfyUI to exit before it starts another.
    expect(await managed.url(false)).toMatch(ADDRESS)
    expect(alive(before)).toBe(false)
    expect(await starts(work)).toBe(2)
  })

  it('starts again for a library that gained a folder only while no run is under way', async () => {
    const { managed, work, library } = await installed()
    const url = await managed.url(true)
    library.models = [...library.models, entry('/more/loras/style.safetensors', 'lora')]
    expect(await managed.url(false)).toBe(url)
    const again = await managed.url(true)
    expect(again).not.toBe(url)
    expect(await readFile(join(work, 'paths.yaml'), 'utf8')).toContain('/more/loras')
    expect(await fetch(`${url}/system_stats`).catch(() => null)).toBeNull()
  })

  it('starts again with node packs added only while no run is under way, in the environment derived for them', async () => {
    const { managed, work, env, data } = await installed()
    const url = await managed.url(true)
    await managed.nodes.add({ source: 'registry', id: 'comfyui-videohelpersuite', version: '1.7.9' })
    expect(await managed.url(false)).toBe(url)
    expect(await managed.url(true)).not.toBe(url)
    const { profile } = managed.nodes.state()
    expect(env.derived).toEqual([{ name: profile, requirements: ['imageio>=2'], keep: [] }])
    expect(env.asked.at(-1)).toBe(`${ENV}+${profile}`)
    expect(await readFile(join(work, 'paths.yaml'), 'utf8')).toContain(join(data, 'comfyui', 'nodes', profile))
  })

  it('makes the folders the reviewed install script of a pack installed would make before ComfyUI starts', async () => {
    const { managed, work, data } = await installed()
    const pack = { id: 'comfyui-impact-subpack', name: 'comfyui-impact-subpack', source: 'registry', version: '1.3.6' }
    const lock = {
      schemaVersion: 1,
      comfyui: RELEASE.tag,
      packs: [{ ...pack, url: 'https://cdn.comfy.org/pack/node.zip', sha256: 'a', requirements: [] }],
    }
    await writeFile(join(data, 'comfyui', 'nodes.lock.json'), JSON.stringify(lock))
    await managed.nodes.start()
    await managed.url(true)
    expect((await readdir(join(work, 'models', 'ultralytics'))).sort()).toEqual(['bbox', 'segm'])
  })

  it('keeps the node packs and their environment a busy ComfyUI runs from through two more changes', async () => {
    const { managed, env } = await installed()
    await managed.nodes.add({ source: 'registry', id: 'comfyui-videohelpersuite', version: '1.7.9' })
    const url = await managed.url(true)
    const running = managed.nodes.folder()
    const { profile } = managed.nodes.state()
    await managed.nodes.add({ source: 'registry', id: 'comfyui-kjnodes', version: '1.1.0' })
    await managed.nodes.remove('comfyui-videohelpersuite')
    expect(await managed.url(false)).toBe(url)
    expect(await readdir(running)).toEqual(['comfyui-videohelpersuite'])
    expect(env.derived.map((d) => d.keep)).toEqual([[], [profile], [profile]])
  })

  it('offers a checkpoint put into a new folder of the library, starting ComfyUI again on a refresh', async () => {
    const { managed, library } = await installed()
    library.models = []
    const backend = backendOn(managed)
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({
      ready: false,
      problem: expect.stringContaining('ComfyUI 里没有模型') as unknown,
      noModels: true,
    })
    library.models = [await checkpoint('turbo.safetensors')]
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({
      ready: true,
      models: [
        { id: 'turbo.safetensors' },
        { id: 'studio:trellis2', unfit: expect.stringContaining('ComfyUI') },
        { id: 'studio:pixal3d', unfit: expect.stringContaining('ComfyUI') },
      ],
    })
  })

  it('shows a ComfyUI that went down as failed, and starts it again on a refresh after 30 s', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work, library } = await installed()
    library.models = [await checkpoint('base.safetensors')]
    const backend = backendOn(managed)
    await backend.refresh()
    expect(backend.catalog().ready).toBe(true)
    process.kill(await pid(work), 'SIGKILL')
    await until(managed, () => managed.state().items[0]?.state === 'failed')
    expect(managed.state().items[0]).toMatchObject({ problem: KILLED })
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining(KILLED) as unknown })
    // It lists no model only because it is down, which the card must not take for an engine without models.
    expect(backend.catalog().noModels).toBeUndefined()
    later(30_000)
    await backend.refresh()
    expect(backend.catalog().ready).toBe(true)
    expect(await starts(work)).toBe(2)
    expect(managed.state().items[0]).toMatchObject({ state: 'installed', active: true })
  })

  it('tells why it went down as soon as its port closed, and nothing of one stopped on request', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed()
    await managed.url(true)
    process.kill(await pid(work), 'SIGKILL')
    expect(await managed.ended()).toBe(KILLED)
    later(30_000)
    await managed.url(true)
    await managed.stop()
    expect(await managed.ended()).toBeUndefined()
  })

  it('tells nothing of another release that went down before', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, data, work } = await prepared()
    await unpacked(data, 'v0.1.0')
    await managed.start()
    await install(managed)
    await mkdir(work, { recursive: true })
    await managed.url(true)
    process.kill(await pid(work), 'SIGKILL')
    expect(await managed.ended()).toBe(KILLED)
    await managed.use('comfyui:v0.1.0')
    await managed.url(true)
    const ended = managed.ended()
    await managed.stop()
    expect(await ended).toBeUndefined()
  })

  it('shows why an earlier release in use failed to start while the pinned one is not installed, not that ComfyUI is missing', async () => {
    const ready = await prepared()
    await unpacked(ready.data, 'v0.1.0')
    await ready.managed.start()
    await mkdir(ready.work, { recursive: true })
    await writeFile(join(ready.work, 'exit'), '')
    const backend = backendOn(ready.managed)
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('ComfyUI 已退出（代码 3）') as unknown })
  })

  it('waits 30 s before starting again after a failed start, twice as long after each failure in a row up to 10 min', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed()
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    for (const [i, seconds] of [30, 60, 120, 240, 480, 600, 600].entries()) {
      later(seconds * 1000 - 1000)
      await expect(managed.url(true)).rejects.toThrow('秒后可以再启动')
      expect(await starts(work)).toBe(i + 1)
      later(1000)
      await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
      expect(await starts(work)).toBe(i + 2)
    }
  })

  it('waits only 30 s again after a ComfyUI that stayed up 2 min went down', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed()
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    await rm(join(work, 'exit'))
    later(30_000)
    await managed.url(true)
    later(120_000)
    process.kill(await pid(work), 'SIGKILL')
    await until(managed, () => managed.state().items[0]?.state === 'failed')
    later(30_000)
    expect(await managed.url(true)).toMatch(ADDRESS)
  })

  it('starts again at once after a failed start when the library changed', async () => {
    const { managed, work, library } = await installed()
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    await rm(join(work, 'exit'))
    await expect(managed.url(true)).rejects.toThrow('秒后可以再启动')
    library.models = [...library.models, entry('/more/sdxl/other.safetensors', 'model')]
    expect(await managed.url(true)).toMatch(ADDRESS)
    expect(await starts(work)).toBe(2)
  })

  it.each([
    ['the release this plugin pins', null, 'comfyui'],
    ['an earlier release', 'v0.1.0', 'comfyui:v0.1.0'],
  ])('starts a ComfyUI of %s that went down again at once when the user retries it, without installing', async (_, earlier, id) => {
    const { managed, work, asked, releases, target } = await installed()
    if (earlier) {
      await rename(target, join(releases, earlier))
      await managed.start()
    }
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    await rm(join(work, 'exit'))
    expect(managed.state().items.find((i) => i.id === id)).toMatchObject({ state: 'failed' })
    managed.download(id)
    expect(await managed.url(true)).toMatch(ADDRESS)
    expect(managed.state().items.find((i) => i.id === id)).toMatchObject({ state: 'installed', active: true })
    expect(asked).toHaveLength(1)
  })

  it('waits only 30 s after the first failure of a reinstalled ComfyUI', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed()
    const goesDown = async () => {
      process.kill(await pid(work), 'SIGKILL')
      await until(managed, () => managed.state().items[0]?.state === 'failed')
    }
    await managed.url(true)
    await goesDown()
    later(30_000)
    await managed.url(true)
    await goesDown()
    await managed.remove('comfyui')
    await install(managed)
    await mkdir(work, { recursive: true })
    await managed.url(true)
    await goesDown()
    later(30_000)
    expect(await managed.url(true)).toMatch(ADDRESS)
  })

  it('lets a ComfyUI being stopped exit before another starts, also when two ask for it at once', async () => {
    const { managed, work, library } = await installed()
    await managed.url(true)
    library.models = [...library.models, entry('/more/loras/style.safetensors', 'lora')]
    const [a, b] = await Promise.all([managed.url(true), managed.url(true)])
    expect(a).toBe(b)
    expect(await starts(work)).toBe(2)
    expect(await readFile(join(work, 'overlaps'), 'utf8').catch(() => '')).toBe('')
  })

  it('shows a start that failed before ComfyUI ran as failed, and logs it', async () => {
    const { managed, work, logs } = await installed()
    await rm(work, { recursive: true })
    await writeFile(work, '')
    await expect(managed.url(true)).rejects.toThrow(/ENOTDIR|EEXIST/)
    expect(managed.state().items[0]).toMatchObject({ state: 'failed', problem: expect.stringMatching(/ENOTDIR|EEXIST/) as unknown })
    expect(logs).toContainEqual(expect.stringMatching(/ENOTDIR|EEXIST/))
  })

  it('ends a ComfyUI that does not answer in time', async () => {
    const { managed, work } = await installed({ startTimeoutMs: 300 })
    await writeFile(join(work, 'silent'), '')
    await expect(managed.url(true)).rejects.toThrow('没有就绪')
    expect(alive(await pid(work))).toBe(false)
  })

  it('shows an install folder it cannot read as failed', async () => {
    const { managed, data } = await prepared()
    await mkdir(data, { recursive: true })
    await writeFile(join(data, 'comfyui'), '')
    await managed.start()
    expect(managed.state().items[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('ENOTDIR') as unknown })
  })

  it('leaves nothing installed when removed while it installs', async () => {
    let release: () => void = () => {}
    const { managed, data } = await prepared({ downloaded: new Promise<void>((resolve) => (release = resolve)) })
    await managed.start()
    managed.download('comfyui')
    const removed = managed.remove('comfyui')
    release()
    await removed
    expect(managed.state().items).toMatchObject([{ id: 'comfyui', state: 'available' }])
    expect(await readdir(data).catch(() => [])).not.toContain('comfyui')
  })

  it('keeps the release in use before a new one, and goes back to it with use() once no run is under way', async () => {
    const ready = await prepared()
    const { managed, work, releases, target } = ready
    await unpacked(ready.data, 'v0.1.0')
    await managed.start()
    await mkdir(work, { recursive: true })
    await managed.url(true)
    await install(managed)
    expect(managed.state().items).toMatchObject([
      { id: 'comfyui', state: 'installed', active: true },
      { id: 'comfyui:v0.1.0', state: 'installed' },
    ])
    await managed.url(false)
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(join(releases, 'v0.1.0'))
    await managed.url(true)
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(target)
    await managed.use('comfyui:v0.1.0')
    expect(inUse(managed)).toEqual(['comfyui:v0.1.0'])
    await managed.url(true)
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(join(releases, 'v0.1.0'))
    expect(await starts(work)).toBe(3)
  })

  it('removes the releases older than the one to go back to once a new one has started', async () => {
    const ready = await prepared()
    const { managed, releases } = ready
    await unpacked(ready.data, 'v0.1.0')
    await unpacked(ready.data, 'v0.2.0')
    await managed.start()
    await install(managed)
    await mkdir(ready.work, { recursive: true })
    await managed.url(true)
    expect((await readdir(releases)).sort()).toEqual([RELEASE.tag, 'v0.2.0'].sort())
    expect(managed.state().items.map((i) => i.id)).toEqual(['comfyui', 'comfyui:v0.2.0'])
  })

  it('remembers the release put in use across a restart', async () => {
    const ready = await prepared()
    await unpacked(ready.data, 'v0.1.0')
    await ready.managed.start()
    await install(ready.managed)
    await ready.managed.use('comfyui:v0.1.0')
    const again = new Managed(ready.services)
    await again.start()
    expect(inUse(again)).toEqual(['comfyui:v0.1.0'])
  })
})

describe.skipIf(process.platform === 'win32')('a managed ComfyUI on the preview channel', () => {
  it('installs the newest release from its tag archive, marked unverified, in an environment derived for its requirements', async () => {
    const ready = await prepared({ channel: 'preview' })
    const { managed, asked, env, releases, work } = ready
    await writeFile(join(ready.release, 'requirements.txt'), 'comfyui-frontend-package==1.60.0\ntorch\ntorchvision\nnumpy>=1.25.0\n')
    await managed.start()
    await until(managed, () => managed.state().items.find((i) => i.id === PREVIEW)?.recommended === true)
    expect(managed.state().items.find((i) => i.id === PREVIEW)).toMatchObject({ state: 'available' })
    await install(managed, PREVIEW)
    expect(asked).toEqual([expect.not.objectContaining({ sha256: expect.anything() as unknown })])
    expect(asked).toMatchObject([{ urls: [`https://github.com/Comfy-Org/ComfyUI/archive/refs/tags/${LATEST_TAG}.tar.gz`] }])
    // PyTorch stays the build ComfyUI's environment has for this machine.
    expect(env.derived).toMatchObject([
      { requirements: ['comfyui-frontend-package==1.60.0', 'numpy>=1.25.0'], unpin: ['comfyui-frontend-package', 'numpy'] },
    ])
    await mkdir(work, { recursive: true })
    await managed.url(true)
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(join(releases, LATEST_TAG))
    expect(env.asked.at(-1)).toBe(`${ENV}+${env.derived[0]!.name}`)
    expect(managed.state().items.find((i) => i.id === PREVIEW)).toMatchObject({
      state: 'installed',
      active: true,
      note: '预览版',
      tip: `${LATEST_TAG} 未经 PiCreation 验证`,
    })
  })

  it('checks a preview downloaded again against the SHA-256 its archive had the first time', async () => {
    const ready = await installed()
    await preview(ready)
    await install(ready.managed, PREVIEW)
    await ready.managed.remove(PREVIEW)
    await install(ready.managed, PREVIEW)
    expect(ready.asked.at(-1)).toMatchObject({ sha256: ready.archives[1] })
  })

  it('refuses a preview whose requirements conflict with ComfyUI’s environment with uv’s reason, keeping the release in use', async () => {
    const ready = await installed()
    const { managed, env, releases } = ready
    const url = await managed.url(true)
    await writeFile(join(ready.release, 'requirements.txt'), 'comfyui-frontend-package==1.60.0\n')
    env.conflict =
      'Because you require comfyui-frontend-package==1.60.0 and torch==2.14.1+cu130, we can conclude that your requirements are unsatisfiable.'
    await preview(ready)
    managed.download(PREVIEW)
    await until(managed, () => managed.state().items.find((i) => i.id === PREVIEW)?.state === 'failed')
    expect(managed.state().items.find((i) => i.id === PREVIEW)?.problem).toContain(env.conflict)
    expect(inUse(managed)).toEqual(['comfyui'])
    expect(await managed.url(true)).toBe(url)
    expect(await readdir(releases)).toEqual([RELEASE.tag])
  })

  it('starts the pinned release again once switched back to stable, keeping the preview to go back to', async () => {
    const ready = await installed()
    const { managed, releases, work, target } = ready
    await preview(ready)
    await install(managed, PREVIEW)
    await managed.url(true)
    ready.settings.set(CHANNEL, 'stable')
    await until(managed, () => inUse(managed).includes('comfyui'))
    expect(inUse(managed)).toEqual(['comfyui'])
    await managed.url(true)
    expect(await readFile(join(work, 'cwd'), 'utf8')).toBe(target)
    expect(await readdir(releases)).toContain(LATEST_TAG)
  })

  /** Leaves `tag` as a preview install left it: unpacked, its archive's SHA-256 and requirements recorded. */
  async function previewed(data: string, tag: string, sha256: string) {
    await unpacked(data, tag)
    const releases = { [tag]: { sha256, requirements: ['numpy>=1.25.0'] } }
    await writeFile(join(data, 'comfyui', 'previews.json'), JSON.stringify({ releases }))
  }

  it('runs a preview of the tag the plugin now pins, whose archive had the pinned SHA-256, in ComfyUI’s environment', async () => {
    const ready = await prepared()
    await previewed(ready.data, RELEASE.tag, RELEASE.sha256)
    await ready.managed.start()
    await mkdir(ready.work, { recursive: true })
    await ready.managed.url(true)
    expect(ready.env.asked.at(-1)).toBe(ENV)
    expect(ready.env.derived).toEqual([])
    expect(ready.managed.state().items).toMatchObject([{ id: 'comfyui', state: 'installed', active: true }])
  })

  it('downloads the pinned release again over a preview of its tag whose archive had another SHA-256', async () => {
    const ready = await prepared()
    await previewed(ready.data, RELEASE.tag, 'a'.repeat(64))
    await ready.managed.start()
    expect(ready.managed.state().items).toMatchObject([{ id: 'comfyui', state: 'available' }])
    await install(ready.managed)
    expect(ready.asked).toMatchObject([{ urls: [RELEASE.url], sha256: RELEASE.sha256 }])
    await mkdir(ready.work, { recursive: true })
    await ready.managed.url(true)
    expect(ready.env.asked.at(-1)).toBe(ENV)
  })

  it('says the newest release could not be looked up', async () => {
    const ready = await prepared({ channel: 'preview' })
    ready.github.status = 503
    await ready.managed.start()
    await until(ready.managed, () => ready.managed.state().problem !== undefined)
    expect(ready.managed.state().problem).toBe('无法获取 ComfyUI 最新版本，显示上次的结果')
  })
})
