import { randomUUID } from 'node:crypto'
import { mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { CancelSignal, PluginContext, ProcessSpec, Supervised } from '@picreation/plugin-api'
import { Engines, type Installation } from './engines.ts'
import { type Choices, type LocalEngine, TELA_VERSION, VERSION } from './release.ts'
import { names, object, Server, type Engine } from './server.ts'
import { localFilmOnly, TelaFilm } from './telaFilm.ts'
import { TELA_CHECKPOINT, telaModels } from './telaLibrary.ts'
import { executable } from './unpack.ts'

type Host = Pick<PluginContext, 'dataDir' | 'process' | 'gpu' | 'credentials' | 'engines' | 'components' | 'models' | 'ask'>
type ManagedEngine = LocalEngine & Engine
interface Live {
  install: Installation
  program: Supervised
  server: Server
  models?: string
  film?: TelaFilm
}

/** The user's server always wins. A key on its own belongs to the default address, never to a private port. */
export const configured = (id: Engine, get: (key: string) => string | undefined) => !!(get(`${id}Url`)?.trim() || get(`${id}Key`)?.trim())

async function launch(host: Host, id: ManagedEngine, { dir, build }: Installation): Promise<ProcessSpec> {
  const spec: ProcessSpec = {
    name: names[id],
    command: executable(dir, id),
    args: ['serve'],
    cwd: dir,
    port: true,
    ready: { http: '/health' },
    gpu: build.variant !== 'cpu',
  }
  if (id === 'tela') {
    const models = telaModels(host.models.dir)
    await mkdir(models, { recursive: true })
    const ffmpeg = await host.components.need('ffmpeg')
    // Do not let the user's shell settings expose this server, load a preset LoRA or fetch models on first render.
    spec.args.push(
      '--listen',
      '127.0.0.1:{port}',
      '--device',
      build.device.slice('cuda:'.length),
      '--models',
      models,
      '--checkpoint',
      TELA_CHECKPOINT,
      '--video-codec',
      'auto',
      '--start-free',
      '--offline',
    )
    spec.env = {
      TELA_API_KEY: randomUUID(),
      TELA_CORS_ORIGIN: '',
      TELA_WORK_DIR: '',
      TELA_LISTEN: '',
      TELA_CACHE: join(host.dataDir, id, 'cache'),
      TELA_FFMPEG: ffmpeg,
      TELA_FFPROBE: join(dirname(ffmpeg), process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe'),
    }
  } else {
    const home = join(host.dataDir, id, 'home')
    await mkdir(home, { recursive: true })
    spec.args.push('--host', '127.0.0.1', '--port', '{port}', '--no-ui', '--device', build.device)
    spec.env = { MULTIMODAL_HOME: home }
    spec.net = ['huggingface']
  }
  return spec
}

async function probe(server: Server, id: ManagedEngine, device: string) {
  const signal = AbortSignal.timeout(10_000)
  let vram: number | undefined
  // Tela can answer /health even on a system where the CUDA driver cannot create a context.
  if (id === 'tela') {
    const health = await server.json('/health', { signal })
    if (health.ready !== true || typeof health.vram_total_mb !== 'number' || health.vram_total_mb <= 0)
      throw new Error('Tela 无法使用所选显卡，请检查 NVIDIA 驱动')
    vram = health.vram_total_mb
  }
  const { data } = await server.json('/models', { signal })
  if (!Array.isArray(data)) throw new Error(`${server.name} 没有返回模型列表`)
  // Multimodal.cpp lists downloadable precisions even on first run. Tela only lists checkpoints already on disk.
  if (
    id === 'multimodal' &&
    !data.some(
      (m) =>
        object(m) &&
        (m.kind === 'image' || m.kind === 'video') &&
        m.device === device &&
        Array.isArray(m.precisions) &&
        m.precisions.some((p: unknown) => object(p) && p.available === true),
    )
  )
    throw new Error('这个版本在当前设备上没有可用的图像或视频运行库，请改用其他版本')
  return vram
}

/** One app-owned router. Changing the executable never changes the directory containing the user's weights. */
export class Managed {
  readonly engines: Engines
  readonly #id: ManagedEngine
  readonly #host: Host
  readonly #changed: () => Promise<void>
  readonly #pulling: () => boolean
  readonly #off: () => void
  #selected?: Installation
  #live?: Live
  #starting?: Supervised
  #serial: Promise<unknown> = Promise.resolve()
  #closed = false
  #runs = 0
  #rendering = false

  constructor(id: ManagedEngine, host: Host, choices: Choices, changed: () => Promise<void>, pulling: () => boolean) {
    this.#id = id
    this.#host = host
    this.#changed = changed
    this.#pulling = pulling
    this.engines = new Engines(
      host,
      choices,
      async (next) => {
        await this.#sync(async () => {
          if (this.#live && (this.#runs || this.#pulling()))
            throw new Error(`${names[id]} 正在生成或下载模型，请等任务结束再切换或删除引擎`)
          await this.#select(this.external ? undefined : next)
          this.#selected = next
        })
        await changed()
      },
      id,
    )
    this.#off = host.gpu.onReclaim(() => this.#reclaim())
  }

  async start(): Promise<void> {
    await this.engines.start()
    this.#selected = this.engines.current()
  }

  get external(): boolean {
    return configured(this.#id, (key) => this.#host.credentials.get(key))
  }

  get server(): Server | undefined {
    const live = this.#live
    return live && live.program.state() === 'ready' ? live.server : undefined
  }

  film(server: Server): TelaFilm | undefined {
    if (this.external || server !== this.server || this.#live?.models !== this.#host.models.dir) return
    return this.#live.film
  }

  get version(): string {
    return this.#live?.install.version ?? this.#selected?.version ?? (this.#id === 'tela' ? TELA_VERSION : VERSION)
  }

  get profile(): string {
    const build = this.#live!.install.build
    return `${this.version} · ${build.note} · ${build.device}`
  }

  // A credentials refresh, a new selection and the periodic probe must never start three copies.
  #sync<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.#serial.then(operation, operation)
    this.#serial = next
    return next
  }

  connect(): Promise<Server | undefined> {
    return this.#sync(() => this.#select(this.external ? undefined : this.#selected))
  }

  async #select(next: Installation | undefined): Promise<Server | undefined> {
    const id = this.#id
    const name = names[id]
    if (this.#closed) throw new Error(`${name} 已停用`)
    const old = this.#live
    // The user can change the download folder while the app is running. Tela binds that folder at launch.
    const models = id === 'tela' ? this.#host.models.dir : undefined
    if (next && old && old.install.dir === next.dir && old.models === models && this.server) return old.server
    if (old && (this.#runs || this.#pulling())) {
      if (this.external) return
      throw new Error(`${name} 正在生成或下载模型，请等任务结束再切换或删除引擎`)
    }
    if (!next) {
      this.#live = undefined
      await old?.program.dispose()
      return
    }
    const spec = await launch(this.#host, id, next)
    if (this.#closed) throw new Error(`${name} 已停用`)
    const program = this.#host.process.supervise(spec)
    this.#starting = program
    try {
      const { port } = await program.ready()
      if (!port) throw new Error('未取得本机端口')
      const server = new Server(id, (key) => (key === `${id}Url` ? `http://127.0.0.1:${port}` : spec.env?.['TELA_API_KEY']))
      const vram = await probe(server, id, next.build.device)
      if (this.#closed || program.state() !== 'ready') throw new Error('启动时引擎已停止')
      if (old && (this.#runs || this.#pulling())) throw new Error('请等生成或下载任务结束后重试')
      // The candidate has proved itself. Until here the old router, and its model list, still work.
      await old?.program.dispose()
      const film = vram !== undefined && next.version === TELA_VERSION ? new TelaFilm(this.#host, next, vram) : undefined
      this.#live = { install: next, program, server, models, film }
      return server
    } catch (cause) {
      if (!this.#closed) await program.dispose()
      const why = cause instanceof Error ? cause.message : String(cause)
      throw new Error(`${name} 启动失败：${why}。请检查驱动或在「版本与设置」中重新安装`, { cause })
    } finally {
      this.#starting = undefined
    }
  }

  async run<T>(server: Server, label: string, signal: CancelSignal, work: () => Promise<T>, render = false): Promise<T> {
    const live = this.#live
    if (render && !this.film(server)) throw new Error(localFilmOnly)
    if (!live || server !== live.server) return work()
    if (this.#rendering || (render && this.#runs)) throw new Error('Tela 正在生成，请等任务完成再编辑视频')
    this.#rendering = render
    this.#runs++
    try {
      const lease = live.install.build.variant === 'cpu' ? undefined : await this.#host.gpu.acquire({ label, signal })
      try {
        if (this.server !== server) throw new Error(`${server.name} 已重新启动，请重新生成`)
        if (render) {
          // The router and the render CLI belong to the same GPU owner; its own lease does not reclaim its weights.
          await this.#reclaim()
          if (!this.film(server)) throw new Error(localFilmOnly)
        }
        return await work()
      } finally {
        lease?.release()
      }
    } finally {
      this.#runs--
      this.#rendering = false
      if (!this.#runs && !this.#closed && (this.external || (this.#id === 'tela' && live.models !== this.#host.models.dir)))
        void this.#changed()
    }
  }

  async #reclaim(): Promise<void> {
    const server = this.server
    if (!server || this.#live?.install.build.variant === 'cpu') return
    const signal = AbortSignal.timeout(20_000)
    if (this.#id === 'tela') {
      const result = await server.json('/free', { method: 'POST', signal })
      if (result.ok !== true) throw new Error('Tela 未能释放显存')
      this.#host.gpu.holding(0)
      return
    }
    const { data } = await server.json('/models/loaded', { signal })
    if (!Array.isArray(data)) throw new Error('无法确认 Multimodal.cpp 加载了哪些模型')
    for (const model of data) {
      if (!object(model) || typeof model.id !== 'string' || model.device === 'cpu') continue
      const result = await server.json('/models/unload', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: model.id }),
        signal,
      })
      if (!Array.isArray(result.busy) || result.busy.length) throw new Error('Multimodal.cpp 未能释放显存')
    }
    this.#host.gpu.holding(0)
  }

  async dispose(): Promise<void> {
    this.#closed = true
    this.#off()
    this.engines.dispose()
    const live = this.#live
    this.#live = undefined
    await Promise.all([live?.program.dispose(), this.#starting?.dispose()])
  }
}
