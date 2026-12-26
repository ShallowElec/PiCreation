import { constants, existsSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { DownloadInfo, DownloadQueue, DownloadRequest, LibraryItem, RunSpec } from '@picreation/plugin-api'
import { expect, it, onTestFinished, vi } from 'vitest'
import { engineService } from '@picreation/kernel/testing'
import { Binaries } from './binaries.ts'

const core = 'engine:ncnn'
const item = (lib: Binaries, id: string) => lib.state().items.find((i) => i.id === id)!
function until(lib: Binaries, id: string, state: LibraryItem['state']) {
  return new Promise<LibraryItem>((resolve) => {
    const check = () => {
      const current = item(lib, id)
      if (current.state !== state) return
      off()
      resolve(current)
    }
    const off = lib.onChange(check)
    check()
  })
}

async function setup() {
  const dataDir = await mkdtemp(join(tmpdir(), 'ncnn-install-'))
  const rows = new Map<string, DownloadInfo>()
  const listeners = new Set<(d: DownloadInfo) => void>()
  const queued: DownloadInfo[] = []
  let added = Promise.withResolvers<void>()
  const set = (d: DownloadInfo, patch: Partial<DownloadInfo>) => {
    Object.assign(d, patch)
    for (const listener of listeners) listener(d)
  }
  const next = async () => {
    if (!queued.length) await added.promise
    return queued.shift()!
  }
  const deliver = async (d: DownloadInfo) => {
    await mkdir(dirname(d.file), { recursive: true })
    await writeFile(d.file, d.name)
    set(d, { state: 'done', bytes: d.size })
  }
  let serial = 0
  const enqueue = vi.fn(async (request: DownloadRequest) => {
    const file = join(dataDir, request.file)
    const old = rows.get(file)
    const row: DownloadInfo =
      old?.state === 'paused'
        ? old
        : {
            file,
            id: String(++serial),
            owner: 'ncnn',
            group: request.group!.id,
            name: request.name,
            priority: 0,
            size: request.size,
            bytes: 0,
            state: 'queued',
          }
    rows.set(file, row)
    queued.push(row)
    added.resolve()
    added = Promise.withResolvers()
    set(row, { state: 'running' })
    return row.id
  })
  const list = () => [...rows.values()]
  const cancel = vi.fn((id: string) => {
    const group = list().find((d) => d.id === id)!.group
    for (const d of rows.values()) if (d.group === group && d.state !== 'done') set(d, { state: 'cancelled' })
  })
  const downloads: DownloadQueue = {
    list,
    enqueue,
    cancel,
    onProgress(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async finished(id) {
      if (list().find((d) => d.id === id)?.state !== 'done') throw new Error('下载已取消')
    },
  }
  const extract = vi.fn(async (zip: string, stage: string) => {
    const folder = basename(await readFile(zip, 'utf8'), '.zip')
    const tool = folder.split('-')[0]
    const dir = tool === 'realesrgan' ? stage : join(stage, folder)
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `${tool}-ncnn-vulkan${process.platform === 'win32' ? '.exe' : ''}`), 'cli', { mode: 0o600 })
    if (process.platform === 'win32' && tool !== 'h3') await writeFile(join(dir, 'vcomp140.dll'), 'dll')
    if (tool === 'rife') {
      await mkdir(join(dir, 'rife-anime'))
      await mkdir(join(dir, 'rife-v4.6'))
      for (const ext of ['bin', 'param']) await writeFile(join(dir, 'rife-v4.6', `flownet.${ext}`), 'weights')
    } else if (tool === 'realesrgan') {
      await mkdir(join(dir, 'models'))
      for (const ext of ['bin', 'param']) await writeFile(join(dir, 'models', `realesrgan-x4plus.${ext}`), 'weights')
      await writeFile(join(dir, 'onepiece_demo.mp4'), 'sample')
    } else if (tool === 'realcugan') {
      await mkdir(join(dir, 'models-se'))
      for (const scale of [2, 3, 4]) {
        for (const ext of ['bin', 'param']) await writeFile(join(dir, 'models-se', `up${scale}x-conservative.${ext}`), 'weights')
      }
    }
  })
  const run = vi.fn(async ({ command, args, onLine }: RunSpec) => {
    if (args[0] === '-h') onLine?.('stderr', `Usage: ${basename(command, '.exe')} [options]`)
    return { code: 255, tail: [] }
  })
  const busy = vi.fn(() => false)
  let lib: Binaries
  const open = async () => {
    lib?.dispose()
    lib = new Binaries(
      { dataDir, process: { run }, engines: engineService({ dataDir, downloads, archive: { extract }, process: { run } }) },
      busy,
      () => false,
    )
    await lib.start()
    return lib
  }
  onTestFinished(async () => {
    lib?.dispose()
    await rm(dataDir, { force: true, recursive: true })
  })
  const startCore = async () => {
    lib.download(core)
    return [await next(), await next(), await next(), await next()] as const
  }
  return { lib: await open(), open, dataDir, enqueue, cancel, run, busy, extract, next, set, deliver, startCore }
}

it('installs four pinned CLIs together, keeps RIFE optional and never reinstalls from old ZIPs or queue history', async () => {
  const f = await setup()
  const parts = await f.startCore()
  f.lib.download(core)
  expect(f.enqueue).toHaveBeenCalledTimes(4)
  expect(new Set(parts.map((d) => d.group)).size).toBe(1)
  for (const [request] of f.enqueue.mock.calls) {
    expect(request).toMatchObject({ file: `downloads/${request.name}`, into: 'data', sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
    expect(request.urls[0]).toMatch(/^https:\/\/github\.com\/nihui\/[a-z0-9]+-ncnn-vulkan\/releases\/download\/\d{8}\//)
    expect(request.size).toBeGreaterThan(0)
  }
  for (const d of parts.slice(0, 3)) await f.deliver(d)
  expect(f.lib.command('zimage')).toBeUndefined()
  await f.deliver(parts[3])
  expect(await until(f.lib, core, 'installed')).toMatchObject({ active: true, recommended: true })
  for (const tool of ['zimage', 'qwenimage', 'h3image', 'h3'] as const) {
    const cli = f.lib.command(tool)!
    expect(basename(cli, '.exe')).toBe(`${tool}-ncnn-vulkan`)
    await access(cli, constants.X_OK)
  }
  expect(parts.some((d) => existsSync(d.file))).toBe(false)
  expect(f.lib.command('rife')).toBeUndefined()
  f.lib.download('rife')
  await f.deliver(await f.next())
  expect(await until(f.lib, 'rife', 'installed')).toMatchObject({ kind: 'model', capabilities: ['video-interpolate'] })
  const rife = dirname(f.lib.command('rife')!)
  expect(existsSync(join(rife, 'rife-anime'))).toBe(false)
  const weights = join(f.dataDir, 'models', 'ncnn', 'model.bin')
  await mkdir(dirname(weights), { recursive: true })
  await writeFile(weights, 'mine')
  const restored = await f.open()
  const cli = restored.command('h3')!
  f.busy.mockReturnValueOnce(true)
  await expect(restored.remove(core)).rejects.toThrow('正在生成')
  expect(existsSync(cli)).toBe(true)
  await restored.remove(core)
  expect(existsSync(cli)).toBe(false)
  await writeFile(parts[0].file, parts[0].name)
  const reopened = await f.open()
  expect(item(reopened, core).state).toBe('available')
  expect(await readFile(join(rife, 'rife-v4.6', 'flownet.bin'), 'utf8')).toBe('weights')
  await reopened.remove('rife')
  expect(existsSync(rife)).toBe(false)
  expect(await readFile(weights, 'utf8')).toBe('mine')
  expect(f.enqueue).toHaveBeenCalledTimes(5)
})

it('keeps the old generation bundle callable through a busy upgrade and replaces it only after all four probes pass', async () => {
  const f = await setup()
  for (const d of await f.startCore()) await f.deliver(d)
  await until(f.lib, core, 'installed')
  const cli = f.lib.command('h3')!
  const older = dirname(cli).replace(/-\d{8}-/, '-20250101-')
  await rename(dirname(cli), older)
  await f.lib.refresh()
  expect(item(f.lib, core)).toMatchObject({ state: 'update', active: true })
  expect(f.lib.command('h3')).toBe(join(older, basename(cli)))
  f.busy.mockReturnValue(true)
  for (const d of await f.startCore()) await f.deliver(d)
  expect((await until(f.lib, core, 'update')).problem).toContain('正在生成')
  await access(f.lib.command('h3')!, constants.X_OK)
  f.busy.mockReturnValue(false)
  for (const d of await f.startCore()) await f.deliver(d)
  await until(f.lib, core, 'installed')
  expect(f.lib.command('h3')).toBe(cli)
  expect(existsSync(older)).toBe(false)
})
it('installs each upscaler from its official archive layout independently of the core and the other upscaler', async () => {
  const f = await setup()
  const target = process.platform === 'linux' ? 'ubuntu' : process.platform === 'darwin' ? 'macos' : 'windows'
  f.lib.download('realesrgan')
  const photo = await f.next()
  f.lib.download('realcugan')
  const anime = await f.next()
  expect(f.enqueue.mock.calls[0]![0].urls).toEqual([
    `https://github.com/xinntao/Real-ESRGAN/releases/download/v0.2.5.0/realesrgan-ncnn-vulkan-20220424-${target}.zip`,
  ])
  expect(f.enqueue.mock.calls[1]![0].urls).toEqual([
    `https://github.com/nihui/realcugan-ncnn-vulkan/releases/download/20220728/realcugan-ncnn-vulkan-20220728-${target}.zip`,
  ])
  await f.deliver(anime)
  expect(await until(f.lib, 'realcugan', 'installed')).toMatchObject({ name: 'Real-CUGAN', capabilities: ['upscale', 'video-upscale'] })
  expect(item(f.lib, 'realesrgan').state).toBe('downloading')
  await f.deliver(photo)
  expect(await until(f.lib, 'realesrgan', 'installed')).toMatchObject({ name: 'Real-ESRGAN', capabilities: ['upscale', 'video-upscale'] })
  const restored = await f.open()
  const dir = dirname(restored.command('realesrgan')!)
  expect(dir).toBe(join(f.dataDir, 'realesrgan'))
  expect(existsSync(join(dir, 'onepiece_demo.mp4'))).toBe(false)
  await access(restored.command('realesrgan')!, constants.X_OK)
  await restored.remove('realesrgan')
  expect(existsSync(dir)).toBe(false)
  await access(restored.command('realcugan')!, constants.X_OK)
  expect(item(restored, core).state).toBe('available')
})

it('rejects a missing upscale model before probing and drops a damaged install on refresh', async () => {
  const f = await setup()
  const extract = f.extract.getMockImplementation()!
  f.extract.mockImplementationOnce(async (zip, stage) => {
    await extract(zip, stage)
    await rm(join(stage, basename(zip, '.zip'), 'models-se', 'up3x-conservative.param'))
  })
  f.lib.download('realcugan')
  await f.deliver(await f.next())
  expect((await until(f.lib, 'realcugan', 'failed')).problem).toContain('缺少程序或模型文件')
  expect(f.run).not.toHaveBeenCalled()
  expect(f.lib.command('realcugan')).toBeUndefined()
  f.lib.download('realesrgan')
  await f.deliver(await f.next())
  await until(f.lib, 'realesrgan', 'installed')
  await rm(join(f.dataDir, 'realesrgan', 'models', 'realesrgan-x4plus.bin'))
  await f.lib.refresh()
  expect(f.lib.command('realesrgan')).toBeUndefined()
  expect(item(f.lib, 'realesrgan').state).toBe('available')
})

it('keeps group pauses over two restarts and follows a retry from the shared queue without another download', async () => {
  const f = await setup()
  const parts = await f.startCore()
  for (const d of parts) f.set(d, { state: 'paused', bytes: d.size! / 2 })
  await f.open()
  const restored = await f.open()
  expect(item(restored, core)).toMatchObject({ state: 'downloading', paused: true, progress: { fraction: 0.5 } })
  expect(f.enqueue).toHaveBeenCalledTimes(4)
  expect(f.cancel).not.toHaveBeenCalled()
  restored.download(core)
  for (const d of parts) expect((await f.next()).id).toBe(d.id)
  const failed = parts[3]
  f.set(failed, { state: 'failed', problem: '下载源不可用' })
  for (const d of parts.slice(0, 3)) await f.deliver(d)
  expect(item(restored, core).problem).toBe('下载源不可用')
  f.set(failed, { state: 'queued', problem: undefined })
  await f.deliver(failed)
  await until(restored, core, 'installed')
  expect(f.enqueue).toHaveBeenCalledTimes(8)
  expect(f.extract).toHaveBeenCalledTimes(4)
})

it('rejects a completed archive changed while the app was closed before extracting or running it', async () => {
  const f = await setup()
  f.lib.download('rife')
  const row = await f.next()
  f.lib.dispose()
  await f.deliver(row)
  const restored = await f.open()
  expect((await until(restored, 'rife', 'failed')).problem).toContain('校验')
  expect(f.extract).not.toHaveBeenCalled()
  expect(f.run).not.toHaveBeenCalled()
  expect(existsSync(row.file)).toBe(false)
})

it('cancels even while the first enqueue is outstanding and never queues the remaining tools', async () => {
  const f = await setup()
  const release = Promise.withResolvers<void>()
  const enqueue = f.enqueue.getMockImplementation()!
  f.enqueue.mockImplementationOnce(async (request) => {
    const id = await enqueue(request)
    await release.promise
    return id
  })
  f.lib.download(core)
  const first = await f.next()
  f.lib.cancel(core)
  release.resolve()
  await until(f.lib, core, 'available')
  expect(f.cancel).toHaveBeenCalledWith(first.id)
  expect(f.enqueue).toHaveBeenCalledTimes(1)
  expect(item(await f.open(), core).state).toBe('available')
})

it('reports an enqueue refusal even when stopping its already accepted siblings', async () => {
  const f = await setup()
  f.enqueue.mockImplementationOnce(f.enqueue.getMockImplementation()!).mockRejectedValueOnce(new Error('下载路径不可写'))
  f.lib.download(core)
  const first = await f.next()
  expect((await until(f.lib, core, 'failed')).problem).toContain('下载路径不可写')
  expect(f.cancel).toHaveBeenCalledWith(first.id)
  expect(f.lib.command('zimage')).toBeUndefined()
})

it('discards RIFE staging if cancelled while the archive is unpacking', async () => {
  const f = await setup()
  const unpacking = Promise.withResolvers<string>()
  const release = Promise.withResolvers<void>()
  f.extract.mockImplementationOnce(async (_, stage) => {
    unpacking.resolve(stage)
    await release.promise
  })
  f.lib.download('rife')
  const row = await f.next()
  await f.deliver(row)
  const stage = await unpacking.promise
  f.lib.cancel('rife')
  release.resolve()
  await until(f.lib, 'rife', 'available')
  expect(existsSync(stage) || existsSync(row.file)).toBe(false)
  expect(f.run).not.toHaveBeenCalled()
  expect(f.lib.command('rife')).toBeUndefined()
})

it('does not publish a partial engine on a silent probe failure and allows a fresh retry', async () => {
  const f = await setup()
  f.run.mockResolvedValueOnce({ code: 1, tail: [] })
  for (const d of await f.startCore()) await f.deliver(d)
  expect((await until(f.lib, core, 'failed')).problem).toContain('无法启动')
  expect(f.lib.command('zimage')).toBeUndefined()
  expect(existsSync(f.extract.mock.calls[0]![1])).toBe(false)
  for (const d of await f.startCore()) await f.deliver(d)
  await until(f.lib, core, 'installed')
  expect(f.lib.command('h3')).toBeDefined()
})
