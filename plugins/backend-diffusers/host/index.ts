/**
 * Makes pictures and videos with Hugging Face diffusers on the local GPU, and with the same server cuts out a picture's
 * subject (BiRefNet), selects an object (SAM 2.1) and edits a picture as an instruction says (Qwen-Image-Edit), each
 * when its weights are in the library. The Python environment is the manifest's `diffusers` one, which the kernel
 * builds from python/uv.lock when the user installs it in settings; the models come from the app's model library. The
 * server (python/server.py) starts at the first run and keeps the last model loaded, so only a change of model loads
 * again, until another runtime needs the GPU (`context.gpu`); runs take turns with theirs.
 */
import { join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  Capability,
  CheckResult,
  GenerateRequest,
  JobContext,
  Library,
  Made,
  PluginContext,
} from '@picreation/plugin-api'
import { runError } from './failure.ts'
import { choicesFrom, RULES, videoFolders, type Found } from './models.ts'
import { estimate, progressOf, serverCall, videoCall, vramMode, type ServerCall } from './request.ts'
import { Server, ServerError } from './server.ts'
import { checkStudio, studioCall, studioModel } from './studio.ts'
import { readFolder, videoRow, type VideoRow } from './video.ts'
import { StudioWeights } from './weights.ts'

/** The id of the Python environment the manifest declares. */
const ENV = 'diffusers'
/** The files a request's picture, or its video and the video's first frame, are written to, in its folder. */
const PICTURE = 'picture.png'
const VIDEO = 'video.mp4'
const POSTER = 'poster.png'
const CAPABILITIES: Capability[] = ['text-to-image', 'image-to-image', 'inpaint']
const SAMPLERS = ['euler', 'euler_a', 'dpmpp_2m', 'dpmpp_2m_sde', 'ddim', 'unipc']
const SCHEDULERS = ['normal', 'karras']
/**
 * The kernel builds the environment on any system, but PyTorch has CUDA builds only for Linux and Windows: elsewhere
 * the environment installs and every run fails for want of a GPU, so the plugin says so before anything starts.
 */
const PLATFORM = 'Diffusers 本地引擎需要 Linux 或 Windows 上的 NVIDIA 显卡'
const NO_MODELS = '未找到可用的模型：在「模型库」中下载 Qwen-Image-Layered 或 IC-Light，或导入 SD 1.5、SDXL 模型文件或 diffusers 文件夹'
/** The page the app offers SDXL Turbo from, which publishes 1 to 4 steps without guidance. */
const SDXL_TURBO = 'https://huggingface.co/stabilityai/sdxl-turbo'
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))
const unsupported = () => (process.platform === 'linux' || process.platform === 'win32' ? undefined : PLATFORM)

interface Hello {
  torch: string
  diffusers: string
  device: string | null
}

/** What the server answers a run with; a cut-out and a mask have no seed. */
interface Answer {
  seed?: number
  width: number
  height: number
  reserved: number
}

export function activate(context: PluginContext): void {
  const backend = new DiffusersBackend(context)
  context.backends.register(backend)
  for (const rule of RULES) context.models.classify(rule)
  context.settings.onChange(() => backend.changed())
  context.python.onChange(ENV, () => void backend.envChanged())
  context.gpu.onReclaim(() => backend.free())
  backend.find()
  void backend.envChanged()
}

class DiffusersBackend implements Backend {
  readonly id = 'diffusers'
  readonly #context: PluginContext
  readonly #studio: StudioWeights
  readonly library: Library
  readonly #listeners = new Set<() => void>()
  #found: Found = choicesFrom([])
  /** The pipelines of the library's video folders as last read, by path, with the folder's time of change then. */
  readonly #videos = new Map<string, { modified: number; row: VideoRow | null }>()
  /** Counts the looks at the library, so a read of video folders that a later look overtook shows nothing. */
  #finds = 0
  /** Why the environment gives no Python, in the kernel's words, which say where in settings to fix it. */
  #unready: string | undefined = '正在检查 Diffusers 运行环境'
  /** Counts the looks at the environment, so an answer that a later look overtook is dropped. */
  #looks = 0
  #server: Promise<Server> | null = null
  #offline = false

  constructor(context: PluginContext) {
    this.#context = context
    // Update file availability before the download library notifies its listeners.
    context.models.onChange(() => this.find())
    this.#studio = new StudioWeights(context)
    this.library = this.#studio.library
  }

  /**
   * The environment was installed, removed, repaired or rolled back, or is looked at for the first time: a server
   * started with the old Python stops, so the next run starts one with the new, and the catalog says whether it is ready.
   */
  async envChanged(): Promise<void> {
    const look = ++this.#looks
    await this.#stop()
    const unready = await this.#context.python.ready(ENV).then(() => undefined, messageOf)
    if (look !== this.#looks) return
    this.#unready = unready
    this.changed()
  }

  /**
   * Lists the library's models at once, and again once the configs of the video folders new or changed since the last
   * look are read; a folder whose configs cannot be read is not offered, and the log says why.
   */
  find(): void {
    const look = ++this.#finds
    const entries = this.#context.models.list()
    // SDXL's settings would spoil its pictures. Its card keeps them, so they go with the file to every engine.
    for (const { path } of entries.filter((m) => m.source.page === SDXL_TURBO && !m.card.settings))
      this.#context.models
        .register({ path, card: { settings: { steps: 4, cfg: 1 } } })
        .catch((error: unknown) => this.#context.log(`无法记录 SDXL Turbo 的推荐参数：${messageOf(error)}`, 'warn'))
    const folders = videoFolders(entries)
    const paths = new Set(folders.map((m) => m.path))
    for (const path of this.#videos.keys()) if (!paths.has(path)) this.#videos.delete(path)
    const unread = folders.filter((m) => this.#videos.get(m.path)?.modified !== m.modified)
    this.#show(entries)
    if (!unread.length) return
    const read = async (m: (typeof unread)[number]) => {
      const row = await readFolder(m.path).then(
        (config) => (config ? videoRow(config) : null),
        (error: unknown) => {
          this.#context.log(`无法读取视频模型 ${m.path} 的配置：${messageOf(error)}`, 'warn')
          return null
        },
      )
      this.#videos.set(m.path, { modified: m.modified, row })
    }
    void Promise.all(unread.map(read)).then(() => {
      if (look === this.#finds) this.#show(entries)
    })
  }

  #show(entries: ReturnType<PluginContext['models']['list']>): void {
    this.#found = choicesFrom(
      entries,
      new Map([...this.#videos].map(([path, { row }]) => [path, row])),
      (id) => this.#context.models.familyName?.(id) ?? id,
    )
    this.#studio.add(entries, this.#found)
    this.changed()
  }

  #problem(): string | undefined {
    const platform = unsupported()
    if (platform) return platform
    if (this.#unready) return this.#unready
    if (!this.#found.models.length) return NO_MODELS
    return undefined
  }

  catalog(): BackendCatalog {
    const problem = this.#problem()
    return {
      ready: !problem,
      local: true,
      profile: vramMode(this.#context.settings.get('vram')),
      ...(problem ? { problem } : {}),
      ...(problem === NO_MODELS ? { noModels: true } : {}),
      note: '用本机显卡生成图片和视频，也能抠图、选择物体、指令编辑、拆层和重新打光。',
      models: this.#found.models,
      capabilities: CAPABILITIES,
      vaes: [],
      loras: this.#found.loras,
      samplers: SAMPLERS,
      schedulers: SCHEDULERS,
      controls: [],
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  changed(): void {
    for (const listener of this.#listeners) listener()
  }

  /** The running server, started now if none is. */
  #ready(): Promise<Server> {
    if (this.#server) return this.#server
    const starting = this.#start()
    this.#server = starting
    const gone = () => {
      if (this.#server === starting) this.#server = null
    }
    starting.then((server) => {
      server.onExit(() => {
        gone()
        // Let go, or settings list every crashed one until the plugin stops; the next run starts another.
        void server.stop()
      })
    }, gone)
    return starting
  }

  async #start(): Promise<Server> {
    const platform = unsupported()
    if (platform) throw new Error(platform)
    // Asked at each start, so a run says why the environment is not ready now, not when the catalog last heard.
    const python = await this.#context.python.ready(ENV)
    return this.#launch(python).catch((error: unknown) => {
      throw runError('start', messageOf(error))
    })
  }

  async #launch(python: string): Promise<Server> {
    const server = await Server.start(this.#context.process, python, this.#context.dataDir, this.#offline)
    try {
      const hello = await server.request<Hello>('hello')
      this.#context.log(`diffusers ${hello.diffusers}, PyTorch ${hello.torch}, ${hello.device ?? 'no CUDA GPU'}`)
    } catch (error) {
      // A server that does not answer as one would otherwise run, unused, until the plugin stops.
      await server.stop()
      throw error
    }
    return server
  }

  async #stop(): Promise<void> {
    const server = this.#server
    this.#server = null
    await (await server?.catch(() => null))?.stop()
  }

  /** Another runtime needs the GPU: the server lets go of its model, once the run it is making, if any, has ended. */
  async free(): Promise<void> {
    const server = await this.#server?.catch(() => null)
    if (!server) return
    await server.request('unload')
    this.#context.gpu.holding(0)
  }

  async #studioCall(r: GenerateRequest): Promise<ServerCall | undefined> {
    const model = this.#found.sources.get(r.model)
    if (!r.creation?.studio && !studioModel(model)) return
    const problem = this.#problem()
    if (problem) throw new Error(problem)
    const call = studioCall(r, model, join(r.dir, PICTURE))
    await checkStudio(r, await this.#context.gpu.devices())
    return call
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    try {
      await this.#studioCall(r)
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: messageOf(error) }
    }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    if (r.planning) throw new Error('不能用规划中的占位图片直接生成')
    const studio = await this.#studioCall(r)
    if (r.kind === 'video') return this.#video(r, job)
    if (r.kind !== 'image') throw new Error('Diffusers 本地引擎只能生成图片和视频')
    const file = join(r.dir, PICTURE)
    const call = studio ?? serverCall(r, this.#found.sources, file)
    const made = await this.#run<Answer>(r, call, 'image', job)
    const files = call.method === 'layered' ? [file, ...(call.params['files'] as string[])] : [file]
    return {
      outputs: files.map((file) => ({ kind: 'image', file, mime: 'image/png', width: made.width, height: made.height })),
      ...(made.seed === undefined ? {} : { seed: made.seed }),
    }
  }

  async #video(r: GenerateRequest, job: JobContext): Promise<Made> {
    const [output, poster] = [join(r.dir, VIDEO), join(r.dir, POSTER)]
    // Made before ffmpeg is fetched, which may download it, so a request that cannot run says so first.
    const call = videoCall(r, this.#found.sources, { output, poster })
    const ffmpeg = await this.#context.components.need('ffmpeg')
    const made = await this.#run<Answer & { frames: number; fps: number }>(r, { ...call, params: { ...call.params, ffmpeg } }, 'video', job)
    const { width, height, frames, fps } = made
    return {
      outputs: [{ kind: 'video', file: output, mime: 'video/mp4', width, height, duration: frames / fps, fps, poster }],
      ...(made.seed === undefined ? {} : { seed: made.seed }),
    }
  }

  /** Runs `call` for `r` in this plugin's turn on the GPU. */
  async #run<T extends Answer>(r: GenerateRequest, call: ServerCall, kind: 'image' | 'video', job: JobContext): Promise<T> {
    const label = this.#found.models.find((m) => m.id === r.model)?.name ?? r.model
    // The turn starts before the server does, as its first look at the GPU already takes memory there.
    const model = this.#found.sources.get(r.model)
    if (!model) throw new Error('模型已移除，请重新选择模型')
    const bytes = estimate(model.size, kind)
    const lease = await this.#context.gpu.acquire({ bytes, label, signal: job.signal })
    // Read per run, so a fix that lowered it is what the run it starts gets.
    const vram = vramMode(this.#context.settings.get('vram'))
    try {
      return await this.#make<T>({ ...call, params: { ...call.params, vram } }, job)
    } finally {
      lease.release()
    }
  }

  async #make<T extends Answer>({ method, params }: ServerCall, { signal, progress }: JobContext): Promise<T> {
    let cancel: (() => void) | undefined
    let ran = false
    try {
      // Studio runs use a strictly offline process; an ordinary single checkpoint may need its first config fetch.
      const offline = method === 'layered' || method === 'relight'
      if (this.#offline !== offline) {
        await this.#stop()
        this.#offline = offline
      }
      const server = await this.#ready()
      ran = true
      if (signal.aborted) throw signal.reason
      const started = server.request<T>(method, params, (event) => progress(progressOf(event)))
      cancel = () => void server.request('cancel', { id: started.id }).catch(() => undefined)
      signal.addEventListener('abort', cancel, { once: true })
      const made = await started
      // Where the driver does not say what each process holds (Windows), this is how the kernel knows.
      this.#context.gpu.holding(made.reserved)
      return made
    } catch (error) {
      if (signal.aborted) throw signal.reason
      if (error instanceof ServerError) throw runError(error.code, error.message, error.data, params)
      // What kept a server from starting says so itself; only one that ran has exited.
      throw ran ? runError('exited', messageOf(error)) : error
    } finally {
      if (cancel) signal.removeEventListener('abort', cancel)
    }
  }
}
