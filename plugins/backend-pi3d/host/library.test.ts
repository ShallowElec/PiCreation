import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { engineService, localGpu, localProcesses } from '@picreation/kernel/testing'
import type { DownloadInfo, DownloadQueue, DownloadRequest, GpuDevice, PluginContext } from '@picreation/plugin-api'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createLibrary } from './library.ts'

const api = 'https://api.github.com/repos/AIGCPP/Pi3D.cpp/releases/latest'
const origin = 'https://github.com/AIGCPP/Pi3D.cpp/releases/download'
const id = 'engine:cu12'
const probe = { protocol: 1, cuda: true, device: 'GPU', vramMiB: 8192, freeMiB: 6144 }
const gpu = (driver: string, computeCapability: string): GpuDevice => ({
  vendor: 'nvidia',
  name: 'GPU',
  index: 0,
  totalBytes: 8 * 2 ** 30,
  driver,
  computeCapability,
})

/** Only GitHub and the queue are local substitutes. Real tar extraction and supervised probes run without a GPU. */
async function fixture(devices = [gpu('550.54.14', '8.9')]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pi3d-install-'))
  const service = localProcesses(vi.fn())
  const requests: DownloadRequest[] = []
  const rows: DownloadInfo[] = []
  const downloads: DownloadQueue = {
    list: () => rows,
    onProgress: () => () => {},
    cancel: vi.fn(),
    finished: async () => {},
    async enqueue(request) {
      requests.push(request)
      const file = join(dataDir, request.file)
      const bytes = await readFile(join(dataDir, basename(file)))
      if (request.size !== bytes.length || createHash('sha256').update(bytes).digest('hex') !== request.sha256) throw new Error('校验失败')
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, bytes)
      const id = `download-${rows.length}`
      rows.push({ id, file, name: request.name, owner: 'pi3d', bytes: bytes.length, state: 'done', priority: 0, group: request.group?.id })
      return id
    },
  }
  const github = { tag_name: 'v0.1.0', assets: [] as { name: string; browser_download_url: string; size: number; digest?: string }[] }
  const feed = { online: true, sums: '' }
  const fetch = vi.fn(async (url: string) => {
    if (feed.online && url === api) return { status: 200, json: () => github }
    if (feed.online && url === `${origin}/${github.tag_name}/SHA256SUMS`) return { status: 200, text: () => feed.sums }
    throw new Error('offline')
  })
  function asset(name: string, size: number, sha256?: string) {
    const browser_download_url = `${origin}/${github.tag_name}/${name}`
    github.assets.push({ name, browser_download_url, size, ...(sha256 && { digest: `sha256:${sha256}` }) })
    return browser_download_url
  }
  async function publish(version: string, options: { reply?: typeof probe; banner?: string; sums?: boolean; incomplete?: boolean } = {}) {
    const folder = `pi3d-${version}-linux-cu12-x86_64`
    const name = `${folder}.tar.gz`
    const bin = join(dataDir, folder, 'bin')
    const lib = join(dataDir, folder, 'lib')
    await mkdir(bin, { recursive: true })
    await mkdir(lib, { recursive: true })
    const program = (arg: string, reply: string) => `#!/bin/sh\n[ "$1" = "${arg}" ] || exit 1\necho '${reply}'\n`
    await writeFile(join(bin, 'pi3d'), program('probe', JSON.stringify(options.reply ?? probe)))
    const versionLine = options.banner ?? `pi3d-server ${version} (protocol 2, ABI 1)`
    await writeFile(join(bin, 'pi3d-server'), program('--version', versionLine))
    await writeFile(join(lib, 'libpi3d.so.1'), '')
    if (!options.incomplete) for (const file of ['cublas', 'cublasLt', 'cudart']) await writeFile(join(lib, `lib${file}.so.12`), '')
    const archive = join(dataDir, name)
    await promisify(execFile)('tar', ['-czf', archive, '-C', dataDir, folder])
    const bytes = await readFile(archive)
    const digest = createHash('sha256').update(bytes).digest('hex')
    github.tag_name = `v${version}`
    github.assets = []
    if (options.sums) {
      feed.sums = `${digest}  ${name}\n`
      asset('SHA256SUMS', feed.sums.length)
    }
    const url = asset(name, bytes.length, options.sums ? undefined : digest)
    return { name, url, digest }
  }
  const host = {
    dataDir,
    process: service,
    engines: engineService({ dataDir, downloads, process: service }),
    gpu: localGpu(devices),
    net: { fetch },
    log: vi.fn(),
  } as unknown as PluginContext
  const changed = vi.fn(async (_path?: string) => {})
  const busy = vi.fn(() => false)
  const open = async (refresh = true) => {
    const choice = createLibrary(host, { busy, changed: () => changed(choice.command()) })
    const { library } = choice
    onTestFinished(() => library.dispose())
    await library.start()
    if (refresh) await library.refresh()
    const item = () => library.state().items.find((item) => item.id === id)
    const install = async () => {
      library.download(id)
      if (library.busy(id)) {
        await new Promise<void>((resolve) => {
          const off = library.onChange(() => {
            if (library.busy(id)) return
            off()
            resolve()
          })
        })
      }
      return item()
    }
    return { ...choice, item, install }
  }
  onTestFinished(async () => {
    await service.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return { dataDir, open, publish, asset, github, requests, feed, fetch, changed, busy }
}

describe.skipIf(process.platform !== 'linux' || process.arch !== 'x64')('Pi3D official builds', () => {
  it.each([
    ['7.5', '525.60.13', 'cu12'],
    ['8.6', '580.65.05', 'cu12'],
    ['9.0', '580.65.06', 'cu13'],
    ['12.0', '570.26', 'cu12'],
  ])('offers the bundled build for compute capability %s and driver %s', async (cc, driver, expected) => {
    const f = await fixture([gpu(driver, cc)])
    for (const suffix of ['cu13-x86_64', 'cu12-x86_64', 'cu12-x86_64-system-cuda'])
      f.asset(`pi3d-0.1.0-linux-${suffix}.tar.gz`, 100, 'a'.repeat(64))
    const { library } = await f.open()
    const items = library.state().items
    expect(items.find((item) => item.recommended)?.id).toBe(`engine:${expected}`)
    expect(items.map((item) => item.id)).toEqual(expected === 'cu12' ? [id] : ['engine:cu13', id])
    expect(f.requests).toEqual([])
  })

  it.each([
    { devices: [] },
    { devices: [gpu('525.60.12', '8.9')] },
    { devices: [gpu('580.95.05', '7.0')] },
    { devices: [gpu('580.95.05', '10.0')] },
    { devices: [gpu('565.77', '12.0')] },
  ])('makes no network request or install offer for incompatible hardware: $devices', async ({ devices }) => {
    const f = await fixture(devices)
    const { library } = await f.open()
    expect(library.state()).toMatchObject({ items: [], unsupported: expect.stringContaining('NVIDIA') })
    expect(f.fetch).not.toHaveBeenCalled()
  })

  it('uses the official SHA256SUMS, makes both probes executable, and keeps the installation and offer offline', async () => {
    const f = await fixture()
    const { url, name, digest } = await f.publish('0.1.0', { sums: true })
    const first = await f.open()
    expect(first.command()).toBeUndefined()
    expect(await first.install()).toMatchObject({ state: 'installed', active: true })
    expect(f.requests).toMatchObject([{ urls: [url], into: 'data', file: `engines/.downloads/${name}`, sha256: digest }])
    const dir = join(f.dataDir, 'engines', 'v0.1.0-cu12')
    expect(first.command()).toBe(join(dir, 'bin', 'pi3d-server'))
    for (const name of ['pi3d', 'pi3d-server']) expect((await stat(join(dir, 'bin', name))).mode & 0o111).toBe(0o111)
    first.library.dispose()
    const offline = Promise.withResolvers<never>()
    f.fetch.mockImplementationOnce(() => offline.promise)
    const again = await f.open(false)
    expect(again.command()).toBe(first.command())
    expect(again.item()).toMatchObject({ active: true, state: 'installed' })
    offline.reject(new Error('offline'))
    await again.library.refresh()
    expect(again.library.state().problem).toContain('已保存')
    await again.library.remove(id)
    expect(again.command()).toBeUndefined()
    expect(again.item()?.state).toBe('available')
    await expect(stat(dir)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it.each(['missing hash', 'conflicting hash', 'foreign URL', 'invalid tag'])(
    'rejects a release with a %s before enqueue',
    async (fault) => {
      const f = await fixture()
      await f.publish('0.1.0')
      const file = f.github.assets[0]!
      if (fault === 'missing hash') delete file.digest
      if (fault === 'conflicting hash') {
        f.feed.sums = `${'a'.repeat(64)}  ${file.name}\n`
        f.asset('SHA256SUMS', f.feed.sums.length)
      }
      if (fault === 'foreign URL') file.browser_download_url = `https://example.org/${file.name}`
      if (fault === 'invalid tag') f.github.tag_name = 'v0.1.0/../other'
      const { library, install } = await f.open()
      expect(library.state().problem).toContain('Pi3D')
      await install()
      expect(f.requests).toEqual([])
    },
  )

  it.each([
    [{ reply: { ...probe, cuda: false } }, 'CUDA'],
    [{ reply: { ...probe, protocol: 2 } }, '协议'],
    [{ banner: 'pi3d-server 0.1.0 (protocol 2, ABI 1)' }, '版本'],
    [{ incomplete: true }, '运行库'],
  ] as const)('keeps the running version when the staged build fails its checks: %j', async (options, reason) => {
    const f = await fixture()
    await f.publish('0.1.0')
    const { library, command, install } = await f.open()
    await install()
    const before = command()
    await f.publish('0.2.0', options)
    await library.refresh()
    expect(await install()).toMatchObject({ state: 'update', active: true, problem: expect.stringContaining(reason) })
    expect(command()).toBe(before)
    expect(f.changed).toHaveBeenCalledTimes(1)
    await expect(stat(join(f.dataDir, 'engines', 'v0.2.0-cu12'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('does not interrupt a running job to switch or delete the engine', async () => {
    const f = await fixture()
    await f.publish('0.1.0')
    const { library, command, install } = await f.open()
    await install()
    const before = command()
    f.busy.mockReturnValue(true)
    await expect(library.use(id)).rejects.toThrow('正在建模')
    await expect(library.remove(id)).rejects.toThrow('正在建模')
    expect(command()).toBe(before)
    expect(f.changed).toHaveBeenCalledTimes(1)
  })

  async function interruptedUpdate(action: 'cancel' | 'refuse') {
    const f = await fixture()
    await f.publish('0.1.0')
    const { library, command, install } = await f.open()
    await install()
    const before = command()
    await f.publish('0.2.0')
    await library.refresh()
    f.changed.mockImplementationOnce(async () => {
      if (action === 'cancel') library.cancel(id)
      else throw new Error('引擎未能启动')
    })
    const result = await install()
    expect(command()).toBe(before)
    expect(f.changed).toHaveBeenLastCalledWith(before)
    expect(result?.active).toBe(true)
    library.dispose()
    f.feed.online = false
    const again = await f.open()
    expect(again.command()).toBe(before)
    expect(again.item()?.active).toBe(true)
    return { result, again, requests: f.requests }
  }

  it('restores the previous selection across a restart and keeps a cancelled update available', async () => {
    const { result } = await interruptedUpdate('cancel')
    expect(result?.problem).toBeUndefined()
    expect(result?.state).toBe('update')
  })

  it('reports a refused activation and can switch after a restart without downloading again', async () => {
    const { result, again, requests } = await interruptedUpdate('refuse')
    expect(result?.problem).toContain('引擎未能启动')
    await again.library.use(id)
    expect(again.command()).toContain('v0.2.0-cu12')
    expect(requests).toHaveLength(2)
  })
})
