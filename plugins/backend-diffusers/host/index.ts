/**
 * Makes pictures with Hugging Face diffusers on the local GPU, and with the same server cuts out a picture's subject
 * (BiRefNet), selects an object (SAM 2.1) and edits a picture as an instruction says (Qwen-Image-Edit), each when its
 * weights are in the library. The Python environment is the manifest's `diffusers` one, which the kernel builds from
 * python/uv.lock when the user installs it in settings; the models come from the app's model library. The server
 * (python/server.py) starts at the first run and keeps the last model loaded, so only a change of model loads again,
 * until another runtime needs the GPU (`context.gpu`); runs take turns with theirs.
 */
import { join } from 'node:path'
import type { Backend, BackendCatalog, Capability, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { choicesFrom, RULES, type Found } from './models.ts'
import { estimate, explain, progressOf, serverCall, type ServerCall } from './request.ts'
import { Server, ServerError } from './server.ts'

/** The id of the Python environment the manifest declares. */
const ENV = 'diffusers'
/** The file a request's picture is written to, in its folder. */
const PICTURE = 'picture.png'
const CAPABILITIES: Capability[] = ['text-to-image', 'image-to-image', 'inpaint']
const SAMPLERS = ['euler', 'euler_a', 'dpmpp_2m', 'dpmpp_2m_sde', 'ddim', 'unipc']
const SCHEDULERS = ['normal', 'karras']
/**
 * The kernel builds the environment on any system, but PyTorch has CUDA builds only for Linux and Windows: elsewhere
 * the environment installs and every run fails for want of a GPU, so the plugin says so before anything starts.
 */
const PLATFORM = 'Diffusers 本地引擎需要 Linux 或 Windows 上的 NVIDIA 显卡'
const unsupported = () => (process.platform === 'linux' || process.platform === 'win32' ? undefined : PLATFORM)

interface Hello {
  torch: string
  diffusers: string
  device: string | null
}

export function activate(context: PluginContext): void {
  const backend = new DiffusersBackend(context)
  context.backends.register(backend)
  for (const rule of RULES) context.models.classify(rule)
  context.models.onChange(() => backend.find())
  context.python.onChange(ENV, () => void backend.envChanged())
  context.gpu.onReclaim(() => backend.free())
  backend.find()
  void backend.envChanged()
}

class DiffusersBackend implements Backend {
  readonly id = 'diffusers'
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  #found: Found = choicesFrom([])
  /** Why the environment gives no Python, in the kernel's words, which say where in settings to fix it. */
  #unready: string | undefined = '正在检查 Diffusers 运行环境'
  /** Counts the looks at the environment, so an answer that a later look overtook is dropped. */
  #looks = 0
  #server: Promise<Server> | null = null

  constructor(context: PluginContext) {
    this.#context = context
  }

  /**
   * The environment was installed, removed, repaired or rolled back, or is looked at for the first time: a server
   * started with the old Python stops, so the next run starts one with the new, and the catalog says whether it is ready.
   */
  async envChanged(): Promise<void> {
    const look = ++this.#looks
    await this.#stop()
    const unready = await this.#context.python.ready(ENV).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    if (look !== this.#looks) return
    this.#unready = unready
    this.#changed()
  }

  find(): void {
    this.#found = choicesFrom(this.#context.models.list())
    this.#changed()
  }

  #problem(): string | undefined {
    const platform = unsupported()
    if (platform) return platform
    if (this.#unready) return this.#unready
    if (!this.#found.models.length)
      return '未找到可用的模型：请在「设置 › 模型」中导入 SD 1.5 或 SDXL 的模型文件，或 SD 1.5、SDXL、SD 3、Flux 的 diffusers 文件夹'
    return undefined
  }

  catalog(): BackendCatalog {
    const problem = this.#problem()
    return {
      ready: !problem,
      ...(problem ? { problem } : {}),
      note: '使用本机显卡通过 Hugging Face diffusers 生成图片，也能去背景、选择物体和按描述修改图片。',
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

  #changed(): void {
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
    const server = await Server.start(this.#context.process, python, this.#context.dataDir)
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

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    if (r.kind !== 'image') throw new Error('Diffusers 本地引擎只能生成图片')
    const file = join(r.dir, PICTURE)
    const call = serverCall(r, this.#found.sources, file)
    const label = this.#found.models.find((m) => m.id === r.model)?.name ?? r.model
    // The turn starts before the server does, as its first look at the GPU already takes memory there.
    const bytes = estimate(this.#found.sources.get(r.model)!.size, 'image')
    const lease = await this.#context.gpu.acquire({ bytes, label, signal: job.signal })
    try {
      return await this.#make(call, file, job)
    } finally {
      lease.release()
    }
  }

  async #make({ method, params }: ServerCall, file: string, { signal, progress }: JobContext): Promise<Made> {
    const server = await this.#ready()
    if (signal.aborted) throw signal.reason
    // A cut-out and a mask have no seed.
    const started = server.request<{ seed?: number; width: number; height: number; reserved: number }>(method, params, (event) =>
      progress(progressOf(event)),
    )
    const cancel = () => void server.request('cancel', { id: started.id }).catch(() => undefined)
    signal.addEventListener('abort', cancel, { once: true })
    try {
      const made = await started
      // Where the driver does not say what each process holds (Windows), this is how the kernel knows.
      this.#context.gpu.holding(made.reserved)
      return {
        outputs: [{ kind: 'image', file, mime: 'image/png', width: made.width, height: made.height }],
        ...(made.seed === undefined ? {} : { seed: made.seed }),
      }
    } catch (error) {
      if (signal.aborted) throw signal.reason
      throw error instanceof ServerError ? new Error(explain(error.code, error.message)) : error
    } finally {
      signal.removeEventListener('abort', cancel)
    }
  }
}
