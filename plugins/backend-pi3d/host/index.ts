import { randomInt } from 'node:crypto'
import { open } from 'node:fs/promises'
import { basename, isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type { Backend, BackendCatalog, CheckResult, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { createLibrary } from './library.ts'
import { Sidecar } from './sidecar.ts'
import { problem, setups, type Setup } from './models.ts'
import { probe, run } from './run.ts'

const empty: BackendCatalog = {
  ready: false,
  local: true,
  models: [],
  capabilities: [],
  vaes: [],
  loras: [],
  controls: [],
  samplers: [],
  schedulers: [],
}
const busy = '正在检测 Pi3D 和 CUDA'
const changed = 'Pi3D 设置或建模文件已更改，请重新确认后再生成'
const unreadable = '无法读取 Pi3D 建模文件，请检查模型文件夹和读取权限'
const png = Buffer.from('89504e470d0a1a0a', 'hex')

interface Config {
  command: string
  server: boolean
  roots: string[]
  vram: string
}

function config(host: PluginContext, managed?: string): Config | string {
  const command = managed ?? host.settings.get('enginePath')
  if (typeof command !== 'string' || !command.trim()) return '请在「引擎与平台」中安装 Pi3D 或选择本机程序'
  if (process.platform !== 'linux') return 'Pi3D 需要 Linux 和支持 CUDA 的 NVIDIA 显卡'
  if (!isAbsolute(command)) return '请为 Pi3D 选择可执行文件的绝对路径'
  const roots = host.settings.get('modelRoots') ?? []
  if (!Array.isArray(roots) || !roots.every((root) => typeof root === 'string' && isAbsolute(root)))
    return '请为 Pi3D 选择模型文件夹的绝对路径'
  const vram = host.settings.get('vram') ?? 'auto'
  if (typeof vram !== 'string' || !['auto', '3072', '4096', '6144', '8192'].includes(vram)) return '请重新选择 Pi3D 的显存上限'
  return { command, server: !!managed || basename(command) === 'pi3d-server', roots, vram }
}

async function inputProblem(path: string): Promise<string | undefined> {
  if (!isAbsolute(path)) return '请重新导入建模图片'
  try {
    const file = await open(path, 'r')
    try {
      const { buffer, bytesRead } = await file.read(Buffer.alloc(8))
      if (bytesRead === 8 && (buffer.equals(png) || buffer.readUInt16BE() === 0xffd8)) return
      return 'Pi3D 只接受 PNG 或 JPEG 图片，请转换格式后重试'
    } finally {
      await file.close()
    }
  } catch {
    return '无法读取建模图片，请重新导入'
  }
}

class Pi3D implements Backend {
  readonly id = 'pi3d'
  readonly #host: PluginContext
  readonly #listeners = new Set<() => void>()
  readonly #off: (() => void)[]
  #catalog: BackendCatalog = { ...empty, busy }
  #config?: Config
  #discovery?: AbortController
  #scan?: Promise<Setup[] | undefined>
  #running = false
  #disposed = false
  #server?: Sidecar
  readonly #managed: ReturnType<typeof createLibrary>

  constructor(host: PluginContext) {
    this.#host = host
    this.#managed = createLibrary(host, {
      busy: () => this.#running,
      changed: () => this.configure(true),
    })
    this.#off = [
      host.settings.onChange(() => {
        if (!this.#running) void this.configure()
      }),
      host.models.onChange(() => void this.#rescan()),
      host.gpu.onReclaim(() => this.#stop()),
    ]
  }

  get library() {
    return this.#managed.library
  }

  async dispose(): Promise<void> {
    this.#disposed = true
    this.#config = undefined
    this.#discovery?.abort()
    for (const off of this.#off) off()
    this.library.dispose()
    await this.#stop()
  }

  async #stop() {
    const server = this.#server
    this.#server = undefined
    if (server) await server.stop()
    this.#host.gpu.holding(0)
  }

  async #start(settings: Config, signal: JobContext['signal']): Promise<Sidecar> {
    const server = await Sidecar.start(this.#host, settings.command, signal)
    if (signal.aborted || this.#disposed) {
      await server.stop()
      throw signal.reason ?? new Error(changed)
    }
    this.#server = server
    server.onExit = () => {
      if (this.#server === server) {
        this.#server = undefined
        this.#host.gpu.holding(0)
      }
    }
    return server
  }

  catalog(): BackendCatalog {
    return this.#catalog
  }

  onCatalog(listener: () => void) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #publish(next: BackendCatalog): void {
    if (isDeepStrictEqual(this.#catalog, next)) return
    this.#catalog = next
    for (const listener of this.#listeners) listener()
  }

  async configure(selecting = false): Promise<void> {
    if (this.#disposed) return
    this.#config = undefined
    this.#discovery?.abort()
    const managed = this.#managed.command()
    const settings = config(this.#host, managed)
    this.#discovery = new AbortController()
    const { signal } = this.#discovery
    this.#publish({ ...empty, busy })
    try {
      if (this.#server) await this.#stop()
      if (signal.aborted) return
      if (typeof settings === 'string') {
        if (managed && selecting) throw new Error(settings)
        return this.#publish({ ...empty, problem: settings })
      }
      if (settings.server) await this.#start(settings, signal)
      else await probe(this.#host, settings.command, signal)
    } catch (error) {
      if (!signal.aborted)
        this.#publish({ ...empty, problem: error instanceof Error ? error.message : 'Pi3D 探测失败，请检查程序和显卡驱动' })
      if (selecting && managed) throw error
      return
    }
    if (signal.aborted) return
    this.#config = settings
    await this.#rescan()
  }

  async #rescan(): Promise<Setup[] | undefined> {
    const settings = this.#config
    if (!settings) return
    // A newer library notification can overtake a job's scan. Use its result instead of failing a valid job.
    const scan = (this.#scan = setups(this.#host, settings.roots).catch(() => undefined))
    const found = await scan
    if (settings !== this.#config) return
    if (scan !== this.#scan) return this.#scan
    if (!found) {
      this.#publish({ ...empty, problem: unreadable })
      return
    }
    const ready = found.some((s) => !s.problem)
    this.#publish({
      ...empty,
      ready,
      profile: settings.vram === 'auto' ? 'CUDA · 自动' : `CUDA · ${settings.vram} MiB`,
      models: found.map((s) => s.model),
      capabilities: ready ? ['studio-image'] : [],
      ...(!ready && { noModels: true, problem: found.map((s) => s.problem).join('；') }),
    })
    return found
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    const catalog = this.#catalog
    const model = catalog.models.find((m) => m.id === r.model)
    let reason = catalog.busy ?? problem(r) ?? model?.unfit ?? catalog.problem
    if (!reason && !r.planning) reason = await inputProblem(r.media![0]!)
    return reason ? { ok: false, reason } : { ok: true }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const { signal } = job
    if (signal.aborted) throw signal.reason
    if (r.planning) throw new Error('建模图片尚未准备好，不能用计划中的素材生成')
    const spec = r.creation?.studio
    const settings = this.#config
    const check = await this.check(r)
    if (!check.ok || spec?.kind !== 'model3d') throw new Error(check.reason)
    if (signal.aborted) throw signal.reason
    const host = this.#host
    const lease = await host.gpu.acquire({ label: 'Pi3D · 图片建模', signal })
    if (this.#running) {
      lease.release()
      throw new Error('Pi3D 正在建模，请等当前任务结束')
    }
    this.#running = true
    try {
      if (signal.aborted) throw signal.reason
      if (!settings || settings !== this.#config || !isDeepStrictEqual(settings, config(host, this.#managed.command())))
        throw new Error(this.#catalog.problem ?? changed)
      // Both the program and the selected files can be replaced while the job waits for its GPU turn.
      const found = await this.#rescan()
      if (signal.aborted) throw signal.reason
      if (!found || settings !== this.#config) throw new Error(this.#catalog.problem ?? changed)
      const setup = found.find((s) => s.model.id === r.model)
      if (!setup || setup.problem) throw new Error(setup?.problem ?? changed)
      const seed = r.seed ?? randomInt(0, 2 ** 32)
      if (settings.server) {
        const server = this.#server?.alive ? this.#server : await this.#start(settings, signal)
        if (settings !== this.#config) throw new Error(changed)
        return await server.generate(setup, r, job, seed, settings.vram)
      }
      await probe(host, settings.command, signal)
      if (settings !== this.#config) throw new Error(changed)
      const file = join(r.dir, 'render.png')
      const mesh = join(r.dir, 'scene.glb')
      const args = [
        'image',
        setup.family,
        host.models.dir,
        r.media![0]!,
        mesh,
        '--preview',
        file,
        '--fill',
        String(spec.fill),
        '--resolution',
        String(spec.resolution),
        '--texture',
        String(spec.texture),
        '--seed',
        String(seed),
      ]
      if (settings.vram !== 'auto') args.push('--vram-mib', settings.vram)
      for (const weight of setup.weights) args.push('--weight', weight)
      job.progress({ phase: '加载模型' })
      await run(host, settings.command, args, signal, job)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: r.width, height: r.height }], mesh, seed }
    } finally {
      this.#running = false
      lease.release()
      if (!this.#server?.alive) host.gpu.holding(0)
      if (!this.#disposed && settings === this.#config && !isDeepStrictEqual(settings, config(host, this.#managed.command())))
        await this.configure()
    }
  }
}

let current: Pi3D | undefined

export async function activate(context: PluginContext): Promise<void> {
  const backend = (current = new Pi3D(context))
  context.backends.register(backend)
  await backend.library.start()
  await backend.configure()
}

export async function deactivate(): Promise<void> {
  const backend = current
  current = undefined
  await backend?.dispose()
}
