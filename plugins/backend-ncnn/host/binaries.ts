import { createHash, randomUUID } from 'node:crypto'
import { createReadStream, lstatSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { DownloadInfo, Library, LibraryItem, LibraryState, OfferedFile, PluginContext } from '@picreation/plugin-api'
import type { Tool } from './types.ts'

type OS = 'linux' | 'macos' | 'windows'
type Release = { tag: string } & Record<OS, [size: number, sha256: string]>

// Official release archives, including the models shipped with the optional tools.
const releases: Record<Tool, Release> = {
  zimage: {
    tag: '20260626',
    linux: [5086786, '8764381e2c603e33e7df4b3e92c0d9fca81a2a3372d6f35508414b0d92d729be'],
    macos: [11238515, '84ad1d4163b9d0fe2e40b15fd1c8def7d9e11471f4014bfba8a54b057e63d5db'],
    windows: [3530921, 'c24bb4c91ecbadca0958b5524c0edef77543962b42a2e8eaee59108b61c6951a'],
  },
  qwenimage: {
    tag: '20261010',
    linux: [7305696, '8bcc171133e4fa28cec621e56ccca20e2b2f4a92739b537bf39f2e2abd551e5b'],
    macos: [13869057, 'd764ab81fa51507bd9c67613a343976323e2a33591e295b2a77943ade365c89e'],
    windows: [5075299, '0cdefdb7f14edfb9c83e8fdc96068380e9986f6420091cec6960bd4d7b11355e'],
  },
  h3image: {
    tag: '20261118',
    linux: [7737616, '7e4ff92fe767f2aac73601c2cea1113ec13ab618ff698fd188b97ead8eca860e'],
    macos: [14419714, 'c1c1f365f8c719f669c29bbf6fb9438081898438cfbcd668c2e25df0b9e46b2b'],
    windows: [5414650, 'f1f6120f14e1b70e2b8b246fa957d08c90563a2655147b53ec825f5c0d9e5aac'],
  },
  h3: {
    tag: '20261222',
    linux: [13574313, '46679b6d41847b010ad926dd465c63bd871a1fef3e47674224475faae31b6058'],
    macos: [20489380, '17ce280849db22d08711b7737b4fb4bd91326a8c6af44de252e24f1459de48ab'],
    windows: [13591316, 'b20528d369dd4dc57709665dbac0e589804d1e4d275450e578a5dc2d436641b4'],
  },
  rife: {
    tag: '20221029',
    linux: [431302796, '1e2c7ee7fa7daa326542d50622f0afedc80cf6f1858bda411d16385ffa5cdf68'],
    macos: [436537917, '4a63a1f3c9c715773c57d2ee51df1b315ed20cd6c63103e45c483ecc4400b595'],
    windows: [431540241, 'd8e4d772d26cd8006ef0ad0bc82eb191b53c68677d1ae2f42506d74cbbbea606'],
  },
  realesrgan: {
    tag: 'v0.2.5.0',
    linux: [46931474, 'e5aa6eb131234b87c0c51f82b89390f5e3e642b7b70f2b9bbe95b6a285a40c96'],
    macos: [51817124, 'e0ad05580abfeb25f8d8fb55aaf7bedf552c375b5b4d9bd3c8d59764d2cc333a'],
    windows: [45474481, 'abc02804e17982a3be33675e4d471e91ea374e65b70167abc09e31acb412802d'],
  },
  realcugan: {
    tag: '20220728',
    linux: [46704187, 'd745174bd04c0232c89d935b74799311008fda06bea4195f61be5f0f3cc087cb'],
    macos: [51934717, '0df908cbb98b480f85897221b96d37b0bdb70f82d81b2c7037fe950dd5c0fa33'],
    windows: [45977449, 'c6e08d46c11704b1e3a1ada9ddd591cb5005f52f132136c8633ba25def400e01'],
  },
}

const bundledModels: Partial<Record<Tool, string[]>> = {
  rife: ['rife-v4.6/flownet'],
  realesrgan: ['models/realesrgan-x4plus'],
  realcugan: [2, 3, 4].map((scale) => `models-se/up${scale}x-conservative`),
}

function platform(): OS | undefined {
  if (process.platform === 'darwin' && (process.arch === 'arm64' || process.arch === 'x64')) return 'macos'
  if (process.arch !== 'x64') return
  if (process.platform === 'linux') return 'linux'
  if (process.platform === 'win32') return 'windows'
}

type Host = Pick<PluginContext, 'dataDir' | 'downloads' | 'archive' | 'process' | 'log'>
interface Asset {
  tool: Tool
  cli: string
  zip: string
  request: OfferedFile
}
interface Pending {
  group: string
  ids: Map<string, string>
  verify: Set<string>
  stop: AbortController
  working?: boolean
  cancelled?: Promise<void>
}
interface Bundle {
  info: Omit<LibraryItem, 'state'>
  dir: string
  files: Asset[]
  installed: boolean
  removing?: boolean
  problem?: string
  pending?: Pending
}

function asset(dataDir: string, os: OS, tool: Tool): Asset {
  const program = `${tool}-ncnn-vulkan`
  const { tag } = releases[tool]
  const [size, sha256] = releases[tool][os]
  const esrgan = tool === 'realesrgan'
  const repo = esrgan ? 'xinntao/Real-ESRGAN' : `nihui/${program}`
  const target = os === 'linux' && (tool === 'rife' || tool === 'realcugan' || esrgan) ? 'ubuntu' : os
  const base = `${program}-${esrgan ? '20220424' : tag}-${target}`
  const name = `${base}.zip`
  const file = `downloads/${name}`
  const urls = [`https://github.com/${repo}/releases/download/${tag}/${name}`]
  return {
    tool,
    cli: join(esrgan ? '' : base, os === 'windows' ? `${program}.exe` : program),
    zip: join(dataDir, file),
    request: { urls, name, file, into: 'data', size, sha256 },
  }
}

function present(file: string, executable = false): boolean {
  const stat = lstatSync(file, { throwIfNoEntry: false })
  return !!stat?.isFile() && stat.size > 0 && (!executable || process.platform === 'win32' || !!(stat.mode & 0o100))
}

function complete(dir: string, { cli, tool }: Asset): boolean {
  const folder = join(dir, dirname(cli))
  if (!present(join(dir, cli), true)) return false
  if (process.platform === 'win32' && tool !== 'h3' && !present(join(folder, 'vcomp140.dll'))) return false
  const models = bundledModels[tool]
  return !models || models.every((model) => present(join(folder, `${model}.bin`)) && present(join(folder, `${model}.param`)))
}

const pausedOrFailed = (d: DownloadInfo) => d.state === 'paused' || d.state === 'failed'

export class Binaries implements Library {
  readonly #ctx: Host
  readonly #busy: () => boolean
  readonly #bundles: Bundle[]
  readonly #listeners = new Set<() => void>()
  readonly #stage: string
  #off?: () => void
  #disposed = false

  constructor(ctx: Host, busy: () => boolean) {
    this.#ctx = ctx
    this.#busy = busy
    this.#stage = join(ctx.dataDir, '.binary-staging')
    const os = platform()
    const files = (...tools: Tool[]) => (os ? tools.map((tool) => asset(ctx.dataDir, os, tool)) : [])
    this.#bundles = [
      {
        info: { id: 'engine:ncnn', kind: 'engine', name: 'NCNN Vulkan', recommended: true, note: '图像与视频生成' },
        dir: join(ctx.dataDir, 'engine'),
        files: files('zimage', 'qwenimage', 'h3image', 'h3'),
        installed: false,
      },
      {
        info: { id: 'rife', kind: 'model', name: 'RIFE 4.6', capabilities: ['video-interpolate'], note: '含补帧程序' },
        dir: join(ctx.dataDir, 'rife'),
        files: files('rife'),
        installed: false,
      },
      {
        info: {
          id: 'realesrgan',
          kind: 'model',
          name: 'Real-ESRGAN',
          capabilities: ['upscale', 'video-upscale'],
          note: '照片与实拍视频超分，需要 Vulkan',
        },
        dir: join(ctx.dataDir, 'realesrgan'),
        files: files('realesrgan'),
        installed: false,
      },
      {
        info: {
          id: 'realcugan',
          kind: 'model',
          name: 'Real-CUGAN',
          capabilities: ['upscale', 'video-upscale'],
          note: '插画与动画超分，支持 CPU 和 Vulkan',
        },
        dir: join(ctx.dataDir, 'realcugan'),
        files: files('realcugan'),
        installed: false,
      },
    ]
  }

  async start(): Promise<void> {
    if (this.#disposed || this.#off || !platform()) return
    await rm(this.#stage, { force: true, recursive: true })
    await this.refresh()
    // Queue history and manually cached ZIPs alone are not a request to install or reinstall anything.
    for (const b of this.#bundles) {
      const group = await readFile(`${b.dir}.pending`, 'utf8').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (!group) continue
      const parts = this.#parts(b, group)
      if (b.installed || !parts.length) {
        for (const part of parts) if (part.state === 'done') await this.#clean(part.file)
        await this.#clean(`${b.dir}.pending`)
      } else b.pending = this.#pending(group, parts)
    }
    if (this.#disposed) return
    this.#off = this.#ctx.downloads.onProgress((d) => {
      const b = d.group && this.#bundles.find((b) => b.pending?.group === d.group)
      if (b) this.#advance(b)
    })
    for (const b of this.#bundles) if (b.pending) this.#advance(b)
  }

  #pending(group: string, parts: DownloadInfo[]): Pending {
    return {
      group,
      ids: new Map(parts.map((d) => [d.file, d.id])),
      verify: new Set(parts.filter((d) => d.state === 'done').map((d) => d.file)),
      stop: new AbortController(),
    }
  }

  #parts(b: Bundle, group: string) {
    return this.#ctx.downloads.list().filter((d) => d.group === group && b.files.some((f) => f.zip === d.file))
  }

  dispose(): void {
    this.#disposed = true
    this.#off?.()
    this.#listeners.clear()
    for (const b of this.#bundles) b.pending?.stop.abort()
  }

  command(tool: Tool): string | undefined {
    if (this.#disposed) return
    for (const b of this.#bundles) {
      const file = b.installed && !b.removing && b.files.find((f) => f.tool === tool)
      if (file) return join(b.dir, file.cli)
    }
  }

  state(): LibraryState {
    const items = this.#bundles.map((b): LibraryItem => {
      if (b.installed) return { ...b.info, state: 'installed', ...(b.info.kind === 'engine' ? { active: true } : {}) }
      const size = b.files.reduce((n, f) => n + f.request.size, 0)
      const item = { ...b.info, ...(size ? { size } : {}) }
      if (b.problem) return { ...item, state: 'failed', problem: b.problem }
      if (!b.pending) return { ...item, state: 'available' }
      const parts = this.#parts(b, b.pending.group)
      const failure = parts.find((d) => d.state === 'failed')
      if (failure) return { ...item, state: 'failed', problem: failure.problem ?? '下载失败，请重试', detail: failure.detail }
      if (!b.pending.working && parts.length < b.pending.ids.size) return { ...item, state: 'failed', problem: '下载记录已清除，请重试' }
      const bytes = parts.reduce((n, d) => n + d.bytes, 0)
      const speed = parts.reduce((n, d) => n + (d.bytesPerSecond ?? 0), 0)
      return {
        ...item,
        state: 'downloading',
        ...(parts.some((d) => d.state === 'paused') ? { paused: true } : {}),
        progress: { fraction: Math.min(1, bytes / size), ...(speed ? { bytesPerSecond: speed } : {}) },
      }
    })
    return platform() ? { items } : { items, unsupported: '仅支持 Windows / Linux x64 和 macOS（Intel 或 Apple 芯片）' }
  }

  onChange(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed() {
    for (const listener of this.#listeners) listener()
  }

  async refresh(): Promise<void> {
    for (const b of this.#bundles) {
      if (!b.pending && !b.removing) b.installed = !!b.files.length && b.files.every((f) => complete(b.dir, f))
    }
    this.#changed()
  }

  download(id: string): void {
    const b = this.#bundles.find((b) => b.info.id === id)
    if (!b?.files.length || this.#disposed || b.installed || b.removing || b.pending?.working) return
    b.problem = undefined
    b.pending ??= this.#pending(randomUUID(), [])
    this.#advance(b, true)
  }

  cancel(id: string): void {
    const b = this.#bundles.find((b) => b.info.id === id)
    if (!b?.pending || b.pending.stop.signal.aborted || b.installed || this.#disposed) return
    // Extraction itself is not interruptible. A quit during it must not restore this request.
    if (b.pending.ids.size) b.pending.cancelled = this.#clean(`${b.dir}.pending`)
    b.pending.stop.abort()
    this.#advance(b)
  }

  // A paused or failed group can also be resumed from the app's shared downloads page.
  #advance(b: Bundle, resume = false) {
    const p = b.pending!
    const parts = this.#parts(b, p.group)
    if (parts.some((d) => d.state === 'cancelled')) p.stop.abort()
    const cancelled = p.stop.signal.aborted
    if (!p.working && (cancelled || resume || !parts.some(pausedOrFailed))) {
      const missing = b.files.filter((f) => {
        const part = parts.find((d) => d.file === f.zip)
        return part ? resume && pausedOrFailed(part) : resume || !p.ids.has(f.zip)
      })
      if (cancelled || missing.length || (parts.length === b.files.length && parts.every((d) => d.state === 'done'))) {
        p.working = true
        void this.#work(b, p, missing)
      }
    }
    this.#changed()
  }

  async #work(b: Bundle, p: Pending, missing: Asset[]) {
    const { signal } = p.stop
    const { downloads } = this.#ctx
    const marker = `${b.dir}.pending`
    try {
      signal.throwIfAborted()
      if (missing.length) {
        if (!p.ids.size) await writeFile(marker, p.group)
        const group = { id: p.group, name: b.info.name }
        for (const file of missing) {
          signal.throwIfAborted()
          p.ids.set(file.zip, await downloads.enqueue({ ...file.request, group }))
        }
        signal.throwIfAborted()
        p.working = false
        this.#advance(b)
        return
      }
      await this.#publish(b, p)
    } catch (error) {
      if (this.#disposed) return
      // Cancelling already accepted siblings must not hide a refusal to queue the next one.
      const cancelled = signal.aborted
      const parts = this.#parts(b, p.group)
      const first = parts[0]?.id ?? p.ids.values().next().value
      if (first && !parts.some((d) => d.state === 'cancelled') && (!parts.length || parts.some((d) => d.state !== 'done'))) {
        downloads.cancel(first)
      }
      const live = parts.filter((d) => d.state === 'running' || d.state === 'queued' || d.state === 'paused')
      await Promise.allSettled(live.map((d) => downloads.finished(d.id)))
      if (!cancelled) {
        this.#ctx.log(`${b.info.name}: ${String(error)}`, 'error')
        b.problem =
          (error as NodeJS.ErrnoException)?.code === 'ENOSPC'
            ? '磁盘空间不足，请腾出空间后重试'
            : error instanceof Error && /\p{Script=Han}/u.test(error.message)
              ? error.message
              : `${b.info.name} 安装失败，请检查系统环境和磁盘权限后重试`
      }
    }
    if (this.#disposed) return
    await (p.cancelled ?? this.#clean(marker))
    for (const zip of p.ids.keys()) await this.#clean(zip)
    b.pending = undefined
    this.#changed()
  }

  async #publish(b: Bundle, p: Pending) {
    const { signal } = p.stop
    const stage = join(this.#stage, randomUUID())
    try {
      await mkdir(stage, { recursive: true })
      for (const file of b.files) {
        signal.throwIfAborted()
        // The queue checks SHA-256 before completing. A ZIP from a previous session may have changed since then.
        if (p.verify.has(file.zip)) {
          const hash = createHash('sha256')
          for await (const chunk of createReadStream(file.zip, { signal })) hash.update(chunk)
          if (hash.digest('hex') !== file.request.sha256) throw new Error(`${file.request.name} 校验失败，请重新下载`)
        }
        await this.#ctx.archive.extract(file.zip, stage)
        signal.throwIfAborted()
        const command = join(stage, file.cli)
        const cwd = dirname(command)
        if (process.platform !== 'win32' && present(command)) await chmod(command, 0o755)
        if (!complete(stage, file)) throw new Error(`${file.request.name} 缺少程序或模型文件，请重新下载`)
        if (file.tool === 'rife') {
          for (const dir of await readdir(cwd, { withFileTypes: true })) {
            if (dir.isDirectory() && dir.name !== 'rife-v4.6') await rm(join(cwd, dir.name), { recursive: true })
          }
        } else if (file.tool === 'realesrgan') {
          for (const sample of ['input.jpg', 'input2.jpg', 'onepiece_demo.mp4']) await rm(join(cwd, sample), { force: true })
        }
        const name = `${file.tool}-ncnn-vulkan`
        let help = false
        const { code } = await this.#ctx.process.run({
          name,
          command,
          cwd,
          args: ['-h'],
          signal,
          timeoutMs: 15000,
          log: { skip: true },
          onLine: (_, line) => {
            help ||= line.startsWith(`Usage: ${name}`)
          },
        })
        // Some builds return a non-zero exit code even for -h.
        if (!help || code === null) throw new Error(`${name} 无法启动，请检查系统版本和显卡驱动后重试`)
      }
      signal.throwIfAborted()
      await rm(b.dir, { recursive: true, force: true })
      signal.throwIfAborted()
      await rename(stage, b.dir)
      if (signal.aborted && !this.#disposed) await rm(b.dir, { recursive: true })
      else b.installed = true
    } finally {
      await this.#clean(stage, true)
    }
  }

  async #clean(path: string, recursive = false) {
    await rm(path, { force: true, recursive }).catch((error: unknown) => this.#ctx.log(`NCNN cleanup: ${String(error)}`, 'warn'))
  }

  async remove(id: string): Promise<void> {
    const b = this.#bundles.find((b) => b.info.id === id)
    if (!b?.installed || b.pending || b.removing || this.#disposed) throw new Error('请选择已安装的引擎或模型')
    if (this.#busy()) throw new Error('正在生成，请稍后再卸载')
    b.removing = true
    try {
      await rm(`${b.dir}.pending`, { force: true })
      await rm(b.dir, { recursive: true, force: true })
    } finally {
      b.removing = false
      await this.refresh()
    }
  }
}
