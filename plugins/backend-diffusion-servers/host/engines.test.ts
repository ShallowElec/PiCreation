import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
import { engineService } from '@picreation/kernel/testing'
import type { DownloadInfo, DownloadQueue, DownloadRequest, EnginePlan, LibraryItem, RunSpec } from '@picreation/plugin-api'
import { Engines, type Installation } from './engines.ts'
import { AUDIO_VERSION, TELA_VERSION, VERSION, audioBuildsFor, telaBuildsFor, type Build } from './release.ts'
import { executable } from './unpack.ts'

const asset = (name: string) => ({ name, size: name.length, sha256: createHash('sha256').update(name).digest('hex') })
const cpu: Build = { variant: 'cpu', device: 'cpu', note: 'CPU', tip: '', files: [asset('cpu')], recommended: true }
const rocm: Build = { ...cpu, variant: 'rocm', device: 'rocm:0', note: 'ROCm', files: [asset('ro'), asset('cm-part2')], recommended: false }
const cuda: Build = { ...cpu, variant: 'cuda', device: 'cuda:0', note: 'CUDA', files: [asset('cuda')], runtime: asset('libs') }

/** The queue survives the plugin. A paused file keeps its id on enqueue; cancelling a part stops its group. */
function queueAt(root: string) {
  const rows = new Map<string, DownloadInfo>()
  const listeners = new Set<(d: DownloadInfo) => void>()
  const arriving: DownloadInfo[] = []
  let added = Promise.withResolvers<void>()
  function update(d: DownloadInfo, patch: Partial<DownloadInfo>) {
    Object.assign(d, patch)
    for (const listener of listeners) listener(d)
  }
  const list = () => [...rows.values()]
  let serial = 0
  const enqueue = vi.fn(async (req: DownloadRequest) => {
    const file = join(root, req.file)
    const previous = rows.get(file)
    const d: DownloadInfo =
      previous?.state === 'paused'
        ? previous
        : {
            id: String(++serial),
            file,
            name: req.name,
            group: req.group?.id,
            owner: 'plugin',
            bytes: 0,
            size: req.size,
            priority: 0,
            state: 'queued',
          }
    rows.set(file, d)
    arriving.push(d)
    added.resolve()
    added = Promise.withResolvers()
    update(d, { state: 'running' })
    return d.id
  })
  const cancel = vi.fn((id: string) => {
    const first = list().find((d) => d.id === id)!
    for (const d of rows.values()) if (d.group === first.group) update(d, { state: 'cancelled' })
  })
  const downloads: DownloadQueue = {
    list,
    enqueue,
    cancel,
    onProgress(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    finished: (id) =>
      new Promise<void>((resolve, reject) => {
        const check = () => {
          const row = list().find((d) => d.id === id)!
          if (row.state === 'done') resolve()
          else if (row.state === 'failed' || row.state === 'cancelled') reject(new Error(row.problem ?? '下载已取消'))
          else return
          listeners.delete(check)
        }
        listeners.add(check)
        check()
      }),
  }
  const next = async () => {
    if (!arriving.length) await added.promise
    return arriving.shift()!
  }
  const deliver = async (d: DownloadInfo) => {
    await mkdir(dirname(d.file), { recursive: true })
    await writeFile(d.file, basename(d.file))
    update(d, { state: 'done', bytes: d.size })
  }
  return { downloads, enqueue, cancel, next, deliver, update }
}

async function setup(builds = [cpu, rocm]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'multimodal-engine-'))
  const queue = queueAt(dataDir)
  const extract = vi.fn(async (archive: string, dir: string) => {
    const data = await readFile(archive, 'utf8')
    const root = join(dir, 'libexec', 'multimodal')
    if (data === 'libs') {
      for (const dll of ['cudart', 'cublas', 'cublasLt']) await writeFile(join(root, 'runtime', `${dll}64_12.dll`), dll)
      return
    }
    await mkdir(dirname(executable(dir)), { recursive: true })
    await writeFile(executable(dir), data)
    await mkdir(join(root, 'runtime'), { recursive: true })
    if (data !== 'cuda') return
    await writeFile(join(root, 'runtime', 'cuda-libraries.txt'), 'cudart')
    await writeFile(join(root, 'runtime', 'cuda-runners.txt'), 'flux')
    await mkdir(join(root, 'flux'))
    await writeFile(join(root, 'flux', process.platform === 'win32' ? 'multimodal-server.exe' : 'multimodal-server'), 'runner')
  })
  const run = vi.fn(async ({ args, onLine }: RunSpec) => {
    onLine?.('stdout', 'usage: multimodal-server [options]')
    return { code: args[0] === '--check-cuda-runtime' ? 1 : 0, tail: [] }
  })
  const ctx = {
    dataDir,
    downloads: queue.downloads,
    archive: { extract },
    process: { run, supervise: vi.fn() },
    log: vi.fn(),
    engines(plan: EnginePlan) {
      return engineService(this)(plan)
    },
  }
  const change = vi.fn(async (next: Installation | undefined) => {
    if (next) await readFile(executable(next.dir))
  })
  let current: Engines
  async function open() {
    current?.dispose()
    current = new Engines(ctx, { builds }, change, 'multimodal')
    await current.start()
    return current
  }
  onTestFinished(async () => {
    current?.dispose()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { ...queue, ctx, dataDir, change, extract, run, open, engines: await open() }
}

const item = (engines: Engines, id: string) => engines.state().items.find((item) => item.id === id)!
function until(engines: Engines, id: string, state: LibraryItem['state']) {
  return new Promise<LibraryItem>((resolve) => {
    const check = () => {
      const current = item(engines, id)
      if (current.state !== state) return
      stop()
      resolve(current)
    }
    const stop = engines.onChange(check)
    check()
  })
}

it('downloads one checksum-pinned build, persists its selection and removes it without touching models or reinstalling from history', async () => {
  const f = await setup()
  const id = 'engine:cpu'
  const archive = join(f.dataDir, 'multimodal', 'downloads', 'cpu')
  await mkdir(dirname(archive), { recursive: true })
  await writeFile(archive, 'not requested')
  const lib = await f.open()
  expect(item(lib, id)).toMatchObject({ state: 'available', kind: 'engine', recommended: true, size: 3 })
  expect(f.enqueue).not.toHaveBeenCalled()
  lib.download(id)
  lib.download(id)
  const row = await f.next()
  expect(f.enqueue).toHaveBeenCalledWith(
    expect.objectContaining({
      urls: [`https://github.com/KittenML/multimodal.cpp/releases/download/${VERSION}/cpu`],
      into: 'data',
      file: 'multimodal/downloads/cpu',
      sha256: cpu.files[0]!.sha256,
      size: 3,
    }),
  )
  await f.deliver(row)
  expect(await until(lib, id, 'installed')).toMatchObject({ active: true })
  expect(existsSync(archive)).toBe(false)
  const selected = lib.current()!
  expect(await readFile(executable(selected.dir), 'utf8')).toBe('cpu')
  const again = await f.open()
  expect(again.current()).toEqual(selected)
  expect(f.change).toHaveBeenCalledTimes(1)
  const models = join(f.dataDir, 'multimodal', 'home', 'models')
  await mkdir(models, { recursive: true })
  await writeFile(join(models, 'user'), 'weights')
  await again.remove(id)
  expect(f.change).toHaveBeenLastCalledWith(undefined)
  expect(existsSync(selected.dir)).toBe(false)
  expect(await readFile(join(models, 'user'), 'utf8')).toBe('weights')
  await writeFile(archive, 'cpu')
  expect(item(await f.open(), id).state).toBe('available')
  expect(f.enqueue).toHaveBeenCalledTimes(1)
  expect(f.extract).toHaveBeenCalledTimes(1)
})

it('keeps a previous release of the same build active until its replacement starts, including across a restart', async () => {
  const f = await setup([cpu])
  const root = join(f.dataDir, 'multimodal', 'engines')
  const old = join(root, 'v0.0.1-cpu')
  await mkdir(dirname(executable(old)), { recursive: true })
  await writeFile(executable(old), 'still working')
  const id = 'engine:cpu'
  await writeFile(join(root, 'active'), id)
  await f.engines.refresh()
  expect(item(f.engines, id)).toMatchObject({ state: 'update', active: true })
  f.change.mockRejectedValueOnce(new Error('新服务无法启动'))
  f.engines.download(id)
  await f.deliver(await f.next())
  expect((await until(f.engines, id, 'installed')).problem).toContain('无法启动')
  const restored = await f.open()
  expect(restored.current()?.dir).toBe(old)
  expect(await readFile(executable(old), 'utf8')).toBe('still working')
  await restored.use(id)
  expect(restored.current()?.version).toBe(VERSION)
  expect(f.enqueue).toHaveBeenCalledTimes(1)
  expect(existsSync(old)).toBe(false)
})

it('does not put private download links or request credentials in installation failures or logs', async () => {
  const f = await setup([cpu])
  f.enqueue.mockRejectedValueOnce(new Error('下载失败：https://example.org/file?token=private-value Authorization: Bearer secret-value'))
  f.engines.download('engine:cpu')
  const failed = await until(f.engines, 'engine:cpu', 'failed')
  expect(failed.problem).toContain('下载失败')
  expect(JSON.stringify([failed, f.ctx.log.mock.calls])).not.toMatch(/private-value|secret-value/)
})
it('keeps audio.cpp separate from Multimodal.cpp and retains CPU when the Vulkan backend cannot load', async () => {
  const f = await setup([cpu])
  const id = 'engine:cpu'
  f.engines.download(id)
  await f.deliver(await f.next())
  await until(f.engines, id, 'installed')
  const multimodal = f.engines.current()
  const choices = audioBuildsFor({ platform: 'linux', arch: 'x64', glibc: '2.38' })
  const binary = process.platform === 'win32' ? 'audiocpp_cli.exe' : 'audiocpp_cli'
  f.extract.mockImplementation(async (_, dir) => writeFile(join(dir, binary), 'audio'))
  f.run.mockImplementation(async ({ args, onLine }) => {
    if (args[0] === '--help') onLine?.('stdout', 'audiocpp_cli --task <task> --family <family>')
    if (args[0] === '--list-devices') onLine?.('stdout', 'CPU:0 "CPU" [CPU]')
    return { code: 0, tail: [] }
  })
  const audio = new Engines(f.ctx, choices, vi.fn(), 'audio-cpp')
  onTestFinished(() => audio.dispose())
  await audio.start()
  audio.download(id)
  const row = await f.next()
  const archive = `audio-${AUDIO_VERSION}-bin-ubuntu-x64-cpu-portable.tar.gz`
  expect(f.enqueue).toHaveBeenLastCalledWith(
    expect.objectContaining({
      file: `audio-cpp/downloads/${archive}`,
      urls: [`https://github.com/0xShug0/audio.cpp/releases/download/${AUDIO_VERSION}/${archive}`],
      size: 81688095,
      sha256: 'a5bd44b4b24f59fd2ad04f9ae9910c53ed6212cfda90ccdf045bad4fc2ad388f',
    }),
  )
  await f.deliver(row)
  expect(await until(audio, id, 'installed')).toMatchObject({ active: true, name: `audio.cpp ${AUDIO_VERSION}` })
  const dir = join(f.dataDir, 'audio-cpp', 'engines', `${AUDIO_VERSION}-cpu`)
  expect(await readFile(executable(dir, 'audio-cpp'), 'utf8')).toBe('audio')
  audio.download('engine:vulkan')
  await f.deliver(await f.next())
  expect((await until(audio, 'engine:vulkan', 'failed')).problem).toContain('Vulkan')
  await audio.refresh()
  expect(audio.current()?.dir).toBe(dir)
  await audio.remove(id)
  expect((await f.open()).current()).toEqual(multimodal)
})

it('keeps Tela and Multimodal.cpp selections independent and preserves an installed Tela build across a driver upgrade', async () => {
  const f = await setup([cpu])
  f.engines.download('engine:cpu')
  await f.deliver(await f.next())
  await until(f.engines, 'engine:cpu', 'installed')
  const multimodal = f.engines.current()!
  const ctx = {
    ...f.ctx,
    archive: {
      async extract(archive: string, dir: string) {
        const cli = executable(dir, 'tela')
        await mkdir(dirname(cli), { recursive: true })
        await writeFile(cli, await readFile(archive))
        await mkdir(join(dir, 'presets'))
        await writeFile(join(dir, 'presets', 'recipes.json'), '{}')
      },
    },
    process: {
      ...f.ctx.process,
      async run({ onLine }: RunSpec) {
        onLine?.('stdout', `sfumato tela ${TELA_VERSION.slice(1)} (abi v1)`)
        return { code: 0, tail: [] }
      },
    },
  }
  const open = async (driver: string) => {
    const choices = telaBuildsFor({ platform: 'linux', arch: 'x64' }, [
      { name: 'RTX 4090', vendor: 'nvidia', index: 0, computeCapability: '8.9', totalBytes: 24e9, driver },
    ])
    const lib = new Engines(ctx, choices, vi.fn(), 'tela')
    onTestFinished(() => lib.dispose())
    await lib.start()
    return lib
  }
  const tela = await open('570.0')
  const id = 'engine:cu128'
  const archive = 'tela-linux-x86_64-cu128.tar.gz'
  tela.download(id)
  const row = await f.next()
  expect(f.enqueue).toHaveBeenLastCalledWith(
    expect.objectContaining({
      urls: [`https://github.com/sfumato-ai/tela/releases/download/${TELA_VERSION}/${archive}`],
      file: `tela/downloads/${archive}`,
      group: expect.objectContaining({ name: `Tela ${TELA_VERSION}（CUDA 12.8）` }),
      sha256: '45df100348c17cee1694fc9aae578643d15cd3c862dc28ba13f40101ecb194cb',
    }),
  )
  await f.deliver(row)
  expect(await until(tela, id, 'installed')).toMatchObject({ name: `Tela ${TELA_VERSION}`, active: true })
  const dir = join(f.dataDir, 'tela', 'engines', `${TELA_VERSION}-cu128`)
  expect(await readFile(executable(dir, 'tela'), 'utf8')).toBe(archive)
  tela.dispose()
  const upgraded = await open('620.85')
  expect(item(upgraded, id)).toMatchObject({ state: 'installed', active: true, recommended: false })
  expect(item(upgraded, 'engine:cu134')).toMatchObject({ state: 'available', recommended: true })
  await upgraded.remove(id)
  expect(existsSync(dir)).toBe(false)
  expect((await f.open()).current()).toEqual(multimodal)
})

it('keeps a split download paused across restarts, totals completed bytes and publishes exactly once when resumed', async () => {
  const f = await setup()
  const id = 'engine:rocm'
  f.engines.download(id)
  const a = await f.next()
  const b = await f.next()
  expect(a.group).toBe(b.group)
  await f.deliver(a)
  f.update(b, { state: 'paused', bytes: 3 })
  await f.open()
  const restored = await f.open()
  expect(item(restored, id)).toMatchObject({ state: 'downloading', paused: true, size: 10, progress: { fraction: 0.5 } })
  expect(f.enqueue).toHaveBeenCalledTimes(2)
  expect(f.cancel).not.toHaveBeenCalled()
  restored.download(id)
  expect((await f.next()).id).toBe(b.id)
  await f.deliver(b)
  await until(restored, id, 'installed')
  expect(await readFile(executable(restored.current()!.dir), 'utf8')).toBe('rocm-part2')
  expect(f.extract).toHaveBeenCalledTimes(1)
  expect(f.change).toHaveBeenCalledTimes(1)
  expect(existsSync(a.file) || existsSync(b.file)).toBe(false)
})

it('does not execute an archive changed after the queue finished while the plugin was closed', async () => {
  const f = await setup()
  f.engines.download('engine:cpu')
  const row = await f.next()
  f.engines.dispose()
  await f.deliver(row)
  await writeFile(row.file, 'bad')
  const again = await f.open()
  expect((await until(again, 'engine:cpu', 'failed')).problem).toContain('校验')
  expect(f.extract).not.toHaveBeenCalled()
  expect(f.change).not.toHaveBeenCalled()
  expect(existsSync(row.file)).toBe(false)
})

it('adds the CUDA companion only after its probe, with cancellable aggregate progress and no orphan staging', async () => {
  const f = await setup([cuda])
  const id = 'engine:cuda'
  f.engines.download(id)
  const base = await f.next()
  await f.deliver(base)
  const runtime = await f.next()
  expect(runtime.group).toBe(base.group)
  f.update(runtime, { bytes: 2 })
  expect(item(f.engines, id)).toMatchObject({ size: 8, progress: { fraction: 0.75 } })
  const stage = f.extract.mock.calls[0]![1]
  f.engines.cancel(id)
  f.engines.cancel(id)
  await until(f.engines, id, 'available')
  expect(f.cancel).toHaveBeenCalledTimes(1)
  expect(existsSync(stage) || existsSync(base.file)).toBe(false)
  expect(f.change).not.toHaveBeenCalled()
})

it('finishes an interrupted CUDA companion without fetching the base or the runtime twice', async () => {
  const f = await setup([cuda])
  const id = 'engine:cuda'
  f.engines.download(id)
  await f.deliver(await f.next())
  const runtime = await f.next()
  const restored = await f.open()
  await f.deliver(runtime)
  expect(await until(restored, id, 'installed')).toMatchObject({ active: true })
  expect(f.enqueue).toHaveBeenCalledTimes(2)
  expect(f.change).toHaveBeenCalledTimes(1)
  expect(f.cancel).not.toHaveBeenCalled()
})

it('sends an early cancellation only after the kernel accepts the request and never starts a second part', async () => {
  const f = await setup()
  const accept = Promise.withResolvers<void>()
  const enqueue = f.enqueue.getMockImplementation()!
  f.enqueue.mockImplementationOnce(async (req) => {
    const id = await enqueue(req)
    await accept.promise
    return id
  })
  const id = 'engine:rocm'
  f.engines.download(id)
  const first = await f.next()
  f.engines.cancel(id)
  expect(f.cancel).not.toHaveBeenCalled()
  accept.resolve()
  await until(f.engines, id, 'available')
  expect(f.cancel).toHaveBeenCalledWith(first.id)
  expect(f.enqueue).toHaveBeenCalledTimes(1)
  expect(f.change).not.toHaveBeenCalled()
})

it('replaces stale failures immediately when retrying a split build and its activation', async () => {
  const f = await setup()
  const id = 'engine:rocm'
  f.engines.download(id)
  const first = await f.next()
  const second = await f.next()
  f.update(first, { state: 'failed', problem: '首段下载失败' })
  f.update(second, { state: 'failed', problem: '末段下载失败' })
  expect(item(f.engines, id).state).toBe('failed')

  const seen: string[] = []
  const off = f.engines.onChange(() => seen.push(item(f.engines, id).state))
  f.engines.download(id)
  expect(item(f.engines, id).state).toBe('downloading')
  const a = await f.next()
  const b = await f.next()
  off()
  expect(seen).not.toContain('failed')

  f.change.mockRejectedValueOnce(new Error('新引擎无法启动'))
  await f.deliver(a)
  await f.deliver(b)
  expect((await until(f.engines, id, 'installed')).problem).toContain('无法启动')
  f.engines.download(id)
  expect(item(f.engines, id).state).toBe('downloading')
  expect(await until(f.engines, id, 'installed')).toMatchObject({ active: true })
  expect(f.enqueue).toHaveBeenCalledTimes(4)
})

it('honours a retry from the download manager and does not queue a second copy', async () => {
  const f = await setup()
  const id = 'engine:cpu'
  f.engines.download(id)
  const row = await f.next()
  f.update(row, { state: 'failed', problem: '下载源不可用' })
  expect((await until(f.engines, id, 'failed')).problem).toContain('下载源不可用')
  f.update(row, { state: 'queued', problem: undefined })
  await f.deliver(row)
  expect(await until(f.engines, id, 'installed')).toMatchObject({ active: true })
  expect(f.change).toHaveBeenCalledTimes(1)
  expect(f.enqueue).toHaveBeenCalledTimes(1)
})

it('reports a failed probe, cleans the incomplete build and retries via the library without activating it first', async () => {
  const f = await setup()
  const id = 'engine:cpu'
  f.run.mockResolvedValueOnce({ code: 1, tail: [] })
  f.engines.download(id)
  const row = await f.next()
  await f.deliver(row)
  expect((await until(f.engines, id, 'failed')).problem).toContain('无法启动')
  expect(existsSync(row.file) || existsSync(f.extract.mock.calls[0]![1])).toBe(false)
  expect(f.change).not.toHaveBeenCalled()
  f.engines.download(id)
  await f.deliver(await f.next())
  expect(await until(f.engines, id, 'installed')).toMatchObject({ active: true })
})

it('rolls back a service that became ready after the user cancelled installation', async () => {
  const f = await setup()
  const started = Promise.withResolvers<Installation>()
  const ready = Promise.withResolvers<void>()
  f.change.mockImplementationOnce(async (next) => {
    started.resolve(next!)
    await ready.promise
  })
  f.engines.download('engine:cpu')
  await f.deliver(await f.next())
  const candidate = await started.promise
  f.engines.cancel('engine:cpu')
  ready.resolve()
  await until(f.engines, 'engine:cpu', 'available')
  expect(f.change).toHaveBeenLastCalledWith(undefined)
  expect(existsSync(candidate.dir)).toBe(false)
  expect((await f.open()).current()).toBeUndefined()
})

it('retains the working version across a failed activation and only commits a switch or removal once the service accepts it', async () => {
  const f = await setup()
  const first = 'engine:cpu'
  const second = 'engine:rocm'
  f.engines.download(first)
  await f.deliver(await f.next())
  await until(f.engines, first, 'installed')
  const old = f.engines.current()!
  f.change.mockRejectedValueOnce(new Error('新引擎无法启动'))
  f.engines.download(second)
  await f.deliver(await f.next())
  await f.deliver(await f.next())
  expect((await until(f.engines, second, 'installed')).problem).toContain('无法启动')
  expect(item(f.engines, first).active).toBe(true)
  const restored = await f.open()
  expect(restored.current()).toEqual(old)
  expect(await readFile(executable(old.dir), 'utf8')).toBe('cpu')
  await Promise.all([restored.use(second), restored.use(second)])
  expect(f.change).toHaveBeenCalledTimes(3)
  expect(restored.current()?.build.variant).toBe('rocm')
  const active = await f.open()
  f.change.mockRejectedValueOnce(new Error('正在生成'))
  await expect(active.remove(second)).rejects.toThrow('正在生成')
  expect((await f.open()).current()?.build.variant).toBe('rocm')
  expect(f.extract).toHaveBeenCalledTimes(2)
})
