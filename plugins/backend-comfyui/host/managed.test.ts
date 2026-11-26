import { execFile } from 'node:child_process'
import { chmod, copyFile, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ModelEntry, ModelKind, ModelFormat } from '@picreation/plugin-api'
import { ComfyBackend } from './index.ts'
import { libraryFile, Managed, modelPaths, RELEASE, torchIndex } from './managed.ts'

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
  it('lists the folders of the library’s models by ComfyUI’s folder for their kind, without folders inside others or line breaks', () => {
    const yaml = modelPaths([
      entry('/models/sdxl/base.safetensors', 'model'),
      entry('/models/sdxl/refiner/refiner.safetensors', 'model', 'safetensors', ['/backup/refiner.safetensors']),
      entry('/models/loras/detail.safetensors', 'lora'),
      entry('/models/flux-diffusers', 'model', 'folder'),
      entry('/models/misc/notes.ckpt', 'other', 'ckpt'),
      entry('/models/odd\n  vae: |\n    /etc/x.safetensors', 'lora'),
    ])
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

describe('torchIndex', () => {
  it.each([
    ['620.73.04', 'linux', 'https://download.pytorch.org/whl/cu130'],
    ['575.51', 'win32', 'https://download.pytorch.org/whl/cu128'],
    ['535.104.05', 'linux', 'https://download.pytorch.org/whl/cu126'],
    ['470.82', 'linux', 'https://download.pytorch.org/whl/cpu'],
    [null, 'linux', 'https://download.pytorch.org/whl/cpu'],
    [null, 'darwin', null],
  ] as const)('takes PyTorch for driver %s on %s from %s', (driver, platform, index) => {
    expect(torchIndex(driver, platform)).toBe(index)
  })
})

let managed: Managed | undefined
let dir: string | undefined
afterEach(async () => {
  vi.useRealTimers()
  await managed?.stop()
  managed = undefined
  if (dir) await rm(dir, { recursive: true, force: true })
})

interface Setup {
  startTimeoutMs?: number
  retryMs?: number
  /** Holds the release's download until it resolves. */
  downloaded?: Promise<void>
}

/** A managed ComfyUI with fake uv, python and download, not installed yet, and what a test can look at or change. */
async function prepared(setup: Setup = {}) {
  dir = await mkdtemp(join(tmpdir(), 'picreation-managed-'))
  const bin = join(dir, 'bin')
  await mkdir(bin)
  for (const script of ['fake-uv.mjs', 'fake-python.mjs']) {
    await copyFile(new URL(`../test/${script}`, import.meta.url), join(bin, script))
    await chmod(join(bin, script), 0o755)
  }
  // The release as GitHub packs it: one top folder holding ComfyUI.
  const release = join(dir, 'release', `ComfyUI-${RELEASE.tag.slice(1)}`)
  await mkdir(release, { recursive: true })
  await writeFile(join(release, 'requirements.txt'), 'torch\n')
  const library = { models: [entry('/models/sdxl/base.safetensors', 'model')] }
  const data = join(dir, 'data')
  const asked: unknown[] = []
  const logs: string[] = []
  const root = dir
  managed = new Managed(
    {
      dataDir: data,
      log: (message) => logs.push(message),
      components: { need: async (id) => (id === 'uv' ? join(bin, 'fake-uv.mjs') : '/opt/python3.12'), env: async () => ({}) },
      downloads: {
        enqueue: async (wanted) => {
          asked.push(wanted)
          await mkdir(join(data, 'comfyui', '.downloads'), { recursive: true })
          await sh('tar', ['-czf', join(data, wanted.file), '-C', join(root, 'release'), '.'])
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
      },
    },
    setup,
  )
  const work = join(data, 'work')
  return { managed, bin, data, work, asked, logs, library, target: join(data, 'comfyui', RELEASE.tag) }
}

/** The same, installed. */
async function installed(setup: Setup = {}) {
  const ready = await prepared(setup)
  await ready.managed.start()
  expect(ready.managed.state().items).toMatchObject([{ id: 'comfyui', kind: 'engine', state: 'available' }])
  const done = new Promise<void>((resolve) =>
    ready.managed.onChange(() => ready.managed.state().items[0]?.state === 'installed' && resolve()),
  )
  ready.managed.download()
  await done
  await mkdir(ready.work, { recursive: true })
  return ready
}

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

/** A checkpoint file in a folder of its own, as the library lists it. */
const checkpoint = async (name: string) => {
  const folder = await mkdtemp(join(dir!, 'models-'))
  await writeFile(join(folder, name), '')
  return entry(join(folder, name), 'model')
}

/** The backend on a managed ComfyUI, as the plugin puts them together. */
const backendOn = (runner: Managed) =>
  new ComfyBackend(
    {
      credentials: { get: () => undefined, onChange: () => () => {} },
      settings: { get: () => undefined, onChange: () => () => {} },
      log: () => {},
    },
    runner,
  )

describe.skipIf(process.platform === 'win32')('a managed ComfyUI', () => {
  it('installs the pinned release with uv and runs it on a free port with the library’s folders', async () => {
    const { managed, bin, work, asked, target } = await installed()
    expect(asked).toMatchObject([{ urls: [RELEASE.url], sha256: RELEASE.sha256, into: 'data' }])
    const python = join(target, '.venv', 'bin', 'python')
    const commands = (await readFile(join(bin, 'uv.log'), 'utf8'))
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as string[])
    expect(commands[0]).toEqual(['venv', '--python', '/opt/python3.12', join(target, '.venv')])
    expect(commands[1]).toEqual(expect.arrayContaining(['pip', 'install', '--python', python, 'torch', 'torchvision', 'torchaudio']))
    expect(commands[2]).toEqual(['pip', 'install', '--python', python, '-r', join(target, 'requirements.txt')])

    const url = await managed.url(true)
    expect((await fetch(`${url}/system_stats`)).status).toBe(200)
    const argv = JSON.parse(await readFile(join(work, 'argv.json'), 'utf8')) as string[]
    expect(argv).toEqual(expect.arrayContaining(['--listen', '127.0.0.1', '--port', new URL(url!).port, '--base-directory', work]))
    expect(await readFile(join(work, 'paths.yaml'), 'utf8')).toContain('/models/sdxl')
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

  it('offers a checkpoint put into a new folder of the library, starting ComfyUI again on a refresh', async () => {
    const { managed, library } = await installed()
    library.models = []
    const backend = backendOn(managed)
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: expect.stringContaining('ComfyUI 里没有模型') as unknown })
    library.models = [await checkpoint('turbo.safetensors')]
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: true, models: [{ id: 'turbo.safetensors' }] })
  })

  it('shows a ComfyUI that went down as failed, and starts it again on a refresh after a wait', async () => {
    const { managed, work, library } = await installed({ retryMs: 200 })
    library.models = [await checkpoint('base.safetensors')]
    const backend = backendOn(managed)
    await backend.refresh()
    expect(backend.catalog().ready).toBe(true)
    process.kill(await pid(work), 'SIGKILL')
    await expect.poll(() => managed.state().items[0]).toMatchObject({ state: 'failed', problem: 'ComfyUI 已退出（SIGKILL）' })
    await backend.refresh()
    expect(backend.catalog()).toMatchObject({ ready: false, problem: 'ComfyUI 已退出（SIGKILL）' })
    expect(await starts(work)).toBe(1)
    await expect.poll(async () => (await backend.refresh(), backend.catalog().ready), { timeout: 5000, interval: 100 }).toBe(true)
    expect(await starts(work)).toBe(2)
    expect(managed.state().items[0]).toMatchObject({ state: 'installed' })
  })

  it('says it cannot start a ComfyUI whose Python is gone, without ending the plugin host', async () => {
    const { managed, target } = await installed()
    await rm(join(target, '.venv', 'bin', 'python'))
    await expect(managed.url(true)).rejects.toThrow(/ComfyUI 无法启动（spawn .* ENOENT）/)
  })

  it('waits before starting again after a start failed, unless the library changed', async () => {
    const { managed, work, library } = await installed()
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    await rm(join(work, 'exit'))
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    expect(await starts(work)).toBe(1)
    library.models = [...library.models, entry('/more/sdxl/other.safetensors', 'model')]
    expect(await managed.url(true)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(await starts(work)).toBe(2)
  })

  it.each([
    ['the release this plugin pins', null, 'installed'],
    ['an older release', 'v0.1.0', 'update'],
  ])('starts a ComfyUI of %s that went down again at once when the user retries it, without installing', async (_, older, state) => {
    const { managed, work, asked, data, target } = await installed()
    if (older) {
      await rename(target, join(data, 'comfyui', older))
      await managed.start()
    }
    await writeFile(join(work, 'exit'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（代码 3）')
    await rm(join(work, 'exit'))
    managed.download()
    expect(managed.state().items[0]).toMatchObject({ state })
    expect(await managed.url(true)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(asked).toHaveLength(1)
  })

  it('keeps doubling the wait for a ComfyUI that goes down soon after it started, until one stays up 2 min', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed({ retryMs: 1000 })
    const goesDown = async () => {
      process.kill(await pid(work), 'SIGKILL')
      await expect.poll(() => managed.state().items[0]?.state).toBe('failed')
    }
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
    await managed.url(true)
    await goesDown()
    later(1100)
    await managed.url(true)
    await goesDown()
    later(1100)
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 已退出（SIGKILL）')
    later(1000)
    await managed.url(true)
    later(120_000)
    await goesDown()
    later(1100)
    expect(await managed.url(true)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
  })

  it('waits only the base time after the first failure of a reinstalled ComfyUI', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const { managed, work } = await installed({ retryMs: 1000 })
    const goesDown = async () => {
      process.kill(await pid(work), 'SIGKILL')
      await expect.poll(() => managed.state().items[0]?.state).toBe('failed')
    }
    const later = (ms: number) => vi.setSystemTime(Date.now() + ms)
    await managed.url(true)
    await goesDown()
    later(1100)
    await managed.url(true)
    await goesDown()
    await managed.remove()
    const reinstalled = new Promise<void>((resolve) => managed.onChange(() => managed.state().items[0]?.state === 'installed' && resolve()))
    managed.download()
    await reinstalled
    await managed.url(true)
    await goesDown()
    later(1100)
    expect(await managed.url(true)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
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
    await expect(managed.url(true)).rejects.toThrow(/ENOTDIR/)
    expect(managed.state().items[0]).toMatchObject({ state: 'failed', problem: expect.stringContaining('ENOTDIR') as unknown })
    expect(logs).toContainEqual(expect.stringContaining('ENOTDIR'))
  })

  it('ends a ComfyUI that does not answer in time', async () => {
    const { managed, work } = await installed({ startTimeoutMs: 300 })
    await writeFile(join(work, 'silent'), '')
    await expect(managed.url(true)).rejects.toThrow('ComfyUI 启动超时')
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
    managed.download()
    const removed = managed.remove()
    release()
    await removed
    expect(managed.state().items[0]).toMatchObject({ state: 'available' })
    expect(await readdir(data).catch(() => [])).not.toContain('comfyui')
  })
})
