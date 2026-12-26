/**
 * Small models that do one task on a picture, run by ONNX Runtime on the processor, so a computer without a graphics
 * card can do it too: SAM 2.1 selects an object, BiRefNet cuts out the subject, LaMa fills in where something was
 * erased, Depth Anything V2 tells how near each part is. EdgeTAM and LivePortrait also process video frame by frame.
 * The Python environment is the manifest's `onnx` one, which the
 * kernel builds from python/uv.lock; the models come from the app's model library, which offers.ts downloads them into.
 * The server (python/server.py) starts with the first task and stops when it has had none for a while.
 */
import { rm } from 'node:fs/promises'
import os from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  GenerateRequest,
  JobContext,
  Made,
  ModelEntry,
  PluginContext,
  Supervised,
} from '@picreation/plugin-api'
import { capabilities, MODELS, RULES, type Model } from './models.ts'
import { Offers } from './offers.ts'
import { studioInput, verify } from './studio.ts'

/** The id of the Python environment the manifest declares. */
const ENV = 'onnx'
const SCRIPT = fileURLToPath(new URL('../python/server.py', import.meta.url))
/** The file a request's picture is written to, in its folder. */
const PICTURE = 'picture.png'
/** How long the server is kept after a task, as it holds a model in memory: hundreds of megabytes. */
const IDLE_MS = 5 * 60_000
const NO_MODELS = '未找到模型：在「模型库」中下载'

/**
 * Why this system has no build of ONNX Runtime, undefined where it has one: PyPI's are for macOS 14, which is Darwin 23,
 * and later, for Windows and for Linux with glibc. Elsewhere the environment would fail to install every time.
 */
function unsupported(): string | undefined {
  if (process.platform === 'darwin') return parseInt(os.release()) < 23 ? '需要 macOS 14' : undefined
  if (process.platform !== 'linux') return undefined
  // Else the report looks up the name of every connection's other end. Node's types do not have the option yet.
  Object.assign(process.report, { excludeNetwork: true })
  const { header } = process.report.getReport() as { header: { glibcVersionRuntime?: string } }
  return header.glibcVersionRuntime ? undefined : '不支持此系统'
}

export function activate(context: PluginContext): void {
  const backend = new OnnxBackend(context)
  context.backends.register(backend)
  for (const rule of RULES) context.models.classify(rule)
  context.models.onChange(() => backend.find())
  context.python.onChange(ENV, () => void backend.envChanged())
  backend.find()
  void backend.envChanged()
}

class OnnxBackend implements Backend {
  readonly id = 'onnx'
  readonly library: Offers
  /** Why it runs on no model here, whatever is installed. */
  readonly #unsupported = unsupported()
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  readonly #verified = new Map<string, string>()
  /** The models of the app's library this plugin runs, each with its row. */
  #found: { model: Model; path: string }[] = []
  /** Why the environment gives no Python, in the kernel's words, which say where to install it. */
  #unready: string | undefined = '正在检查 ONNX Runtime 运行环境'
  /** Counts the looks at the environment, so an answer that a later look overtook is dropped. */
  #looks = 0
  /** The server, running or not; none until the first task, and again once the environment gives another Python. */
  #server: Supervised | null = null
  /** The tasks not answered yet, and once there is none, what stops the server and its end once that began. */
  #asked = 0
  #idle: ReturnType<typeof setTimeout> | undefined
  #stopping: Promise<void> | undefined

  constructor(context: PluginContext) {
    this.#context = context
    this.library = new Offers(context, this.#unsupported)
  }

  /** The environment was installed, removed, repaired or rolled back, or is looked at for the first time. */
  async envChanged(): Promise<void> {
    const look = ++this.#looks
    const server = this.#server
    this.#server = null
    await server?.dispose()
    const unready = await this.#context.python.ready(ENV).then(
      () => undefined,
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    if (look !== this.#looks) return
    this.#unready = unready
    this.#changed()
  }

  /** Lists the library's models of the kinds in `MODELS`, one of each. */
  find(): void {
    this.#verified.clear()
    const entries = this.#context.models.list()
    this.#found = MODELS.flatMap((model) => {
      const entry = entries.find((m) => m.architecture === model.id)
      if (entry) this.#introduce(entry, model)
      return entry ? [{ model, path: entry.path }] : []
    })
    this.#changed()
  }

  /** Gives a folder just downloaded or imported its name and licence, as the library can tell neither from its files. */
  #introduce(entry: ModelEntry, { name, licence }: Model): void {
    if (entry.card.licence) return
    this.#context.models
      .register({ path: entry.path, card: { name, licence } })
      .catch((error: unknown) => this.#context.log(`could not name ${entry.path}: ${String(error)}`, 'warn'))
  }

  catalog(): BackendCatalog {
    const cannot = this.#unsupported ?? this.#unready
    const noModels = !cannot && !this.#found.length
    const problem = cannot ?? (noModels ? NO_MODELS : undefined)
    return {
      ready: !problem,
      ...(problem ? { problem } : {}),
      ...(noModels ? { noModels: true as const } : {}),
      local: true,
      note: '本机处理图片、视频追踪和人像表演，不需要显卡。处理视频时若缺少 FFmpeg，首次会下载该组件。',
      models: this.#found.map(({ model, path }) => ({
        id: path,
        file: path,
        name: model.name,
        ...(model.task === 'track' || model.task === 'portrait'
          ? {
              tiers: [],
              takes: [],
              creative: { studio: { kind: model.task, video: true as const, maxInputs: model.task === 'track' ? 1 : 2 } },
            }
          : { tiers: ['turbo'] }),
        capabilities: capabilities(model),
        seconds: model.seconds,
        processorOnly: true,
      })),
      capabilities: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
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

  async #prepare(r: GenerateRequest, job?: JobContext) {
    const found = this.#found.find((f) => f.path === r.model)
    if (!found) throw new Error('未找到该模型的文件，请更换模型，或在「模型库」中重新导入')
    const { model, path } = found
    const spec = await studioInput(r, model.task, !!job)
    if (spec) {
      const problem = this.#unsupported ?? this.#unready
      if (problem) throw new Error(problem)
      job?.progress({ phase: '校验本机模型', fraction: 0 })
      await verify(model, path, this.#verified, job?.signal)
    }
    return { model, path, spec }
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    try {
      const { model, spec } = await this.#prepare(r)
      const frames = spec && r.kind === 'video' ? Math.max(1, Math.round(r.duration! * r.fps!)) : 1
      return { ok: true, seconds: model.seconds * frames }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) }
    }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const { model, path, spec } = await this.#prepare(r, job)
    const parts = Object.fromEntries(model.files.flatMap((f) => (f.part ? [[f.part, join(path, f.name)]] : [])))
    const input = { ...(spec ? { spec } : r.params), media: r.media, model: parts }
    if (!spec || r.kind === 'image') {
      const file = join(r.dir, PICTURE)
      const size = await this.#ask<{ width: number; height: number }>(model, { ...input, output: file }, job)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', ...size }] }
    }
    if (job.signal.aborted) throw job.signal.reason
    job.progress({ phase: '准备 FFmpeg', fraction: 0 })
    const ffmpeg = await this.#context.components.need('ffmpeg')
    const output = join(r.dir, 'effect.webm')
    const poster = join(r.dir, 'poster.png')
    const mask = spec.kind === 'track' ? join(r.dir, 'mask.webm') : undefined
    try {
      const { trajectory, ...size } = await this.#ask<{
        width: number
        height: number
        duration: number
        fps: number
        trajectory?: Made['trajectory']
      }>(model, { ...input, output, mask, poster, ffmpeg }, job)
      const video = { kind: 'video' as const, mime: 'video/webm', ...size }
      const outputs: Made['outputs'] = [{ ...video, file: output, poster }]
      if (mask) outputs.push({ ...video, file: mask })
      return { outputs, ...(trajectory && { trajectory }) }
    } catch (error) {
      await Promise.all([output, poster, ...(mask ? [mask] : [])].map((file) => rm(file, { force: true })))
      throw error
    }
  }

  /** Has the server do `model`'s task, and stops it once it has had none for `IDLE_MS`. */
  async #ask<T>(model: Model, params: Record<string, unknown>, job: JobContext): Promise<T> {
    const { signal } = job
    clearTimeout(this.#idle)
    this.#asked++
    try {
      const server = await this.#running()
      if (signal.aborted) throw signal.reason
      const lines = server.jsonLines()
      const asked = lines.request<T>(model.task, params, ({ event, fraction, phase }) => {
        if (event === 'progress' && !signal.aborted && typeof fraction === 'number' && typeof phase === 'string')
          job.progress({ fraction, phase })
      })
      const cancel = () => void lines.request('cancel', { id: asked.id }).catch(() => undefined)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const result = await asked
        if (signal.aborted) throw signal.reason
        return result
      } catch (error) {
        if (signal.aborted) throw signal.reason
        throw inWords(error, model.name)
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    } finally {
      if (!--this.#asked) {
        this.#idle = setTimeout(() => {
          this.#stopping = this.#server?.stop()
        }, IDLE_MS).unref()
      }
    }
  }

  /** The server, started unless it runs. */
  async #running(): Promise<Supervised> {
    // Asked for each task, so one says why the environment is not ready now, not when the catalog last heard.
    const python = await this.#context.python.ready(ENV)
    this.#server ??= this.#context.process.supervise({
      name: 'ONNX Runtime',
      command: python,
      // Isolated (-I), so PYTHONPATH and PYTHONHOME cannot put other packages before the locked ones; UTF-8 (-X utf8),
      // so a path in any language crosses the pipes intact whatever the system's code page.
      args: ['-I', '-B', '-u', '-X', 'utf8', SCRIPT],
      log: { stderr: 'python' },
      // A person works on beside it.
      nice: 10,
    })
    const server = this.#server
    // Until a server being stopped is gone it still counts as ready, and would take a task with it.
    await this.#stopping
    await server.ready()
    return server
  }
}

/** The server's error with model `name` in words for the user, as its own go to the log; its end says what happened already. */
function inWords(error: unknown, name: string): unknown {
  const { code } = error as { code?: unknown }
  if (code === 'model') return new Error(`无法加载「${name}」：在「模型库」中删除后重新下载`)
  // Not `out_of_memory`, whose fixes free the graphics card's.
  if (code === 'memory') return new Error('内存不足：关闭其他程序后重试')
  if (code === 'error') return new Error('处理图片时出错：重试，仍出错时在「引擎与平台」中查看 ONNX Runtime 的日志')
  return error
}
