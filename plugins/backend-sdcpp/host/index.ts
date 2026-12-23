/**
 * Makes pictures and Wan videos with stable-diffusion.cpp's sd-server on this machine: the build that fits its GPU,
 * installed from the plugin's library, runs under the kernel, started once it is installed and again whenever the
 * build in use changes; the models are the model library's (models.ts). sd-server's API selects a model only among
 * files under the folders it was started with, sorted into folders by kind, while the library's files stay wherever
 * the user keeps them, so a run of another model than the server has starts it again with that model's files as its
 * options, which take any path. Runs take turns, since one would otherwise restart the server under another, and take
 * turns on the GPU with the other runtimes; when another needs its memory the server is stopped, as its API has no
 * route that unloads a model, and the next run starts it again.
 */
import { randomInt } from 'node:crypto'
import { readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  GenerateRequest,
  JobContext,
  Library,
  Made,
  PluginContext,
  Supervised,
} from '@picreation/plugin-api'
import { SdClient, type Job } from './client.ts'
import { Engines, supervise, type Server } from './engine.ts'
import { readHeader, type Header } from './header.ts'
import { choicesFrom, wantsHeader, type Found, type Model } from './models.ts'
import { Offers, withOffers } from './offers.ts'
import { progressOf, SAMPLER_NAMES, SCHEDULER_NAMES, submission, type Submission } from './request.ts'

const NO_ENGINE = '未安装引擎：在「引擎与平台」中安装推荐版本'
const NO_MODELS = '未找到可用的模型：在「模型库」中导入 SD 1.5、SDXL、SD 3、Flux 或 Wan 2.1 模型'

/**
 * What a run needs on the GPU besides the weights: sd.cpp's compute buffers for sampling and the VAE's decode, at about
 * a megapixel for a picture and for every frame of a video. Asking too much only has other runtimes free memory
 * needlessly; asking too little ends the run out of memory.
 */
const HEADROOM = { image: 3 * 2 ** 30, video: 6 * 2 ** 30 }

interface Picture {
  images?: { b64_json: string }[]
}
interface Video {
  b64_json: string
  mime_type: string
  fps: number
  frame_count: number
}

/** The sd-server that runs: of which engine folder, with which options, and how to reach it once up. */
interface Running {
  dir: string
  args: string[]
  program: Supervised
  ready(): Promise<Server>
}

export function activate(context: PluginContext): void {
  const backend = new SdcppBackend(context)
  context.backends.register(backend)
  context.models.onChange(() => void backend.find())
  context.gpu.onReclaim(() => backend.free())
  void backend.find()
  void backend.start()
}

/** Runs `work` after what `chain` holds, and the chain after that, whether `work` resolved or not, which its caller hears. */
function after<T>(chain: { tail: Promise<unknown> }, work: () => Promise<T>): Promise<T> {
  const next = chain.tail.then(work)
  chain.tail = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

class SdcppBackend implements Backend {
  readonly id = 'sdcpp'
  readonly library: Library
  readonly #engines: Engines
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  #found: Found = choicesFrom([])
  /** The latest look through the library, which a check or a run waits for, so a model just imported is known. */
  #finding: Promise<void> = Promise.resolve()
  #finds = 0
  /** The headers read, by path, of the file's size and time then. */
  readonly #headers = new Map<string, { size: number; modified: number; header: Header | null }>()
  #running: Running | null = null
  #version: string | undefined
  #problem: string | undefined
  /** What it is doing while it starts its engine, which is no problem: the app shows the backend as starting. */
  #phase: string | undefined = '正在启动引擎'
  /** Bumped by every restart, so one that a newer one follows in the queue knows to leave the work to it. */
  #generation = 0
  /** Starts and stops of the server, one after another: two at once would each start a server and only one would be stopped. */
  readonly #starts = { tail: Promise.resolve() as Promise<unknown> }
  /** Runs, one after another. */
  readonly #runs = { tail: Promise.resolve() as Promise<unknown> }

  constructor(context: PluginContext) {
    this.#context = context
    this.#engines = new Engines(context.dataDir, {
      downloads: context.downloads,
      archive: context.archive,
      devices: () => context.gpu.devices(),
      engineChanged: () => this.restart(),
      log: (message, level) => context.log(message, level),
    })
    const offers = new Offers({
      downloads: context.downloads,
      models: context.models,
      devices: () => context.gpu.devices(),
      log: (message, level) => context.log(message, level),
    })
    this.library = withOffers(this.#engines, offers)
  }

  /** Works out the models from the library, reading the headers of files not read before or changed since. */
  find(): Promise<void> {
    const seen = ++this.#finds
    this.#finding = (async () => {
      const entries = this.#context.models.list()
      const headers = new Map<string, Header>()
      // One file after another: a scan of a large library would otherwise hold every file's first megabytes at once.
      for (const m of entries.filter(wantsHeader)) {
        const header = await this.#header(m.path, m.format, m.size, m.modified)
        if (header) headers.set(m.path, header)
      }
      for (const path of this.#headers.keys()) if (!entries.some((m) => m.path === path)) this.#headers.delete(path)
      if (seen !== this.#finds) return
      this.#found = choicesFrom(entries, headers)
      this.#changed()
    })()
    return this.#finding
  }

  /** The header of a library file; one that cannot be read is logged and the file told apart by its name instead. */
  async #header(path: string, format: 'gguf' | 'safetensors', size: number, modified: number): Promise<Header | null> {
    const known = this.#headers.get(path)
    if (known?.size === size && known.modified === modified) return known.header
    const header = await readHeader(path, format).catch((error: Error) => {
      this.#context.log(`无法读取模型文件头 ${path}：${error.message}`, 'warn')
      return null
    })
    this.#headers.set(path, { size, modified, header })
    return header
  }

  catalog(): BackendCatalog {
    const noModels = this.#problem === undefined && this.#phase === undefined && this.#found.models.length === 0
    const problem = this.#problem ?? (noModels ? NO_MODELS : undefined)
    return {
      ready: !problem && !this.#phase,
      ...(problem ? { problem } : {}),
      ...(noModels ? { noModels: true as const } : {}),
      ...(this.#phase ? { busy: this.#phase } : {}),
      note: '使用 stable-diffusion.cpp 在本机运行 GGUF 等量化模型，支持 NVIDIA、AMD、Intel 显卡和 Apple 芯片。',
      models: this.#found.models,
      capabilities: ['text-to-image', 'image-to-image', 'inpaint', 'text-to-video'],
      vaes: [],
      loras: [],
      samplers: SAMPLER_NAMES,
      schedulers: SCHEDULER_NAMES,
      controls: [],
      ...(this.#version ? { engine: { name: 'stable-diffusion.cpp', version: this.#version } } : {}),
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  /** Says why it cannot run, or, with `phase`, what it is doing while it starts; neither once it runs. */
  #say(problem: string | undefined, phase?: string): void {
    this.#problem = problem
    this.#phase = phase
    this.#changed()
  }

  /** Reads the installed builds, then starts the one in use; why either fails shows in the catalog. */
  async start(): Promise<void> {
    try {
      await this.#engines.start()
    } catch (error) {
      this.#failed('引擎库无法读取', error)
      return
    }
    await this.restart()
  }

  /**
   * Stops the sd-server that runs, if any, and starts the one of the engine in use with no model, after the starts
   * asked before it; when another restart is asked for meanwhile, the server it started is left for that one to stop.
   */
  restart(): Promise<void> {
    const generation = ++this.#generation
    return after(this.#starts, async () => {
      const stale = () => generation !== this.#generation
      if (stale()) return
      const running = this.#running
      this.#running = null
      this.#version = undefined
      await running?.program.dispose()
      if (!this.#engines.engine()) {
        this.#say(NO_ENGINE)
        return
      }
      this.#say(undefined, '正在启动引擎')
      try {
        await this.#launch([])
        if (stale()) return
        this.#version = this.#engines.engine()?.tag
        this.#say(undefined)
      } catch (error) {
        if (!stale()) this.#failed('引擎无法启动', error)
      }
    })
  }

  /** The server of the engine in use with `args`: the one that runs, or a new one in its place. */
  async #launch(args: string[]): Promise<Server> {
    const engine = this.#engines.engine()
    if (!engine) throw new Error(NO_ENGINE)
    const running = this.#running
    if (running?.dir === engine.dir && running.args.join('\0') === args.join('\0')) return running.ready()
    this.#running = null
    await running?.program.dispose()
    const server = supervise(this.#context.process, engine, join(this.#context.dataDir, 'work'), args)
    this.#running = { dir: engine.dir, args, program: server.program, ready: () => server.ready() }
    return server.ready()
  }

  #failed(what: string, error: unknown): void {
    const message = `${what}：${error instanceof Error ? error.message : String(error)}`
    this.#context.log(message, 'error')
    this.#say(message)
  }

  /**
   * Another runtime needs the GPU: the server stops, which frees all it held. The kernel grants a turn to one plugin at
   * a time, so no run of this one is on the GPU now.
   */
  async free(): Promise<void> {
    await this.#running?.program.stop()
    this.#context.gpu.holding(0)
  }

  /** Why `r` cannot run on `model`, in words for the user. */
  #unrunnable(r: GenerateRequest, model: Model | undefined): string | undefined {
    if (!model) return '未找到该模型的文件'
    if (model.unsupported) return `stable-diffusion.cpp 暂不支持 ${model.unsupported}`
    if (model.missing.length) return `缺少 ${model.missing.join('、')}：在「模型库」中下载或导入`
    if (r.kind !== model.kind) return `${model.name} 只能生成${model.kind === 'video' ? '视频' : '图片'}`
    if (r.loras.length) return 'stable-diffusion.cpp 暂不支持 LoRA'
    if (r.vae) return 'stable-diffusion.cpp 只能使用模型自带的 VAE'
    if (r.control) return 'stable-diffusion.cpp 暂不支持控制图'
    if (r.references?.length) return 'stable-diffusion.cpp 暂不支持参考图'
    if (model.kind === 'video') {
      if (r.task && r.task !== 'text-to-video') return '这个 Wan 模型只支持文生视频'
      if (r.firstFrame || r.lastFrame) return '这个 Wan 模型不支持首帧或尾帧'
      if (r.init || r.mask) return '这个 Wan 模型不支持图片重绘或局部重绘'
    } else {
      if (r.task && !['text-to-image', 'image-to-image', 'inpaint'].includes(r.task)) return '这个模型不支持这项任务'
      if (r.mask && !r.init) return '局部重绘需要一张要重绘的图片'
    }
    return undefined
  }

  /** The runs of the models found, once the latest look through the library has ended, or one begun while waiting. */
  async #known(): Promise<Found['runs']> {
    for (let finding = this.#finding; ; finding = this.#finding) {
      await finding
      if (finding === this.#finding) return this.#found.runs
    }
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    const reason = this.#unrunnable(r, (await this.#known()).get(r.model))
    return reason ? { ok: false, reason } : { ok: true }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const model = (await this.#known()).get(r.model)
    const reason = this.#unrunnable(r, model)
    if (reason) throw new Error(reason)
    return after(this.#runs, () => {
      if (job.signal.aborted) throw job.signal.reason
      return this.#run(r, model!, job)
    })
  }

  async #run(r: GenerateRequest, model: Model, { signal, progress }: JobContext): Promise<Made> {
    // Asked first, so a video whose FFmpeg cannot be had fails before it samples, not after.
    const ffmpeg = model.kind === 'video' ? await this.#context.components.need('ffmpeg') : undefined
    const gpu = this.#engines.engine()?.variant !== 'cpu'
    const seed = r.seed ?? randomInt(2 ** 31)
    const lease = gpu ? await this.#context.gpu.acquire({ bytes: model.bytes + HEADROOM[model.kind], label: model.name, signal }) : null
    let job: Submission
    let result: unknown
    try {
      progress({ phase: '启动引擎' })
      const sd = new SdClient(await after(this.#starts, () => this.#launch(model.args)))
      const capabilities = await sd.capabilities()
      const preview = !!r.preview && (capabilities.preview_modes ?? []).includes('proj')
      const format = (capabilities.output_formats_by_mode?.['vid_gen'] ?? []).includes('webm') ? 'webm' : 'avi'
      job = submission(r, model, { seed, preview, format, ...(await this.#inputs(r)) })
      let shown = ''
      result = await sd.run(job.route, job.body, signal, async ({ progress: p, preview: frame }: Job) => {
        // The job keeps its latest preview, so a look between two steps sees the one already written.
        const at = preview && frame ? `${frame.pass}/${frame.step}` : shown
        const fresh = at !== shown
        if (fresh) {
          shown = at
          await writeFile(r.preview!, Buffer.from(frame!.b64_json, 'base64'))
        }
        progress({ ...progressOf(p), ...(fresh ? { preview: true } : {}) })
      })
      // Where the driver does not say what each process holds (Windows), this is how the kernel knows.
      if (gpu) this.#context.gpu.holding(model.bytes)
    } finally {
      lease?.release()
    }
    return model.kind === 'video' ? this.#video(r.dir, result as Video, ffmpeg!, seed, job) : this.#picture(r.dir, result as Picture, seed)
  }

  async #inputs(r: GenerateRequest): Promise<{ init?: string; mask?: string }> {
    const read = (path: string) => readFile(path).then((bytes) => bytes.toString('base64'))
    if (!r.init) return {}
    return { init: await read(r.init.path), ...(r.mask ? { mask: await read(r.mask) } : {}) }
  }

  async #picture(dir: string, result: Picture, seed: number): Promise<Made> {
    const encoded = result.images?.[0]?.b64_json
    if (!encoded) throw new Error('stable-diffusion.cpp 没有返回图片')
    const png = Buffer.from(encoded, 'base64')
    const file = join(dir, 'picture.png')
    await writeFile(file, png)
    // A PNG's width and height are the first fields of its IHDR chunk, right after the signature.
    return { outputs: [{ kind: 'image', file, mime: 'image/png', width: png.readUInt32BE(16), height: png.readUInt32BE(20) }], seed }
  }

  async #video(dir: string, result: Video, ffmpeg: string, seed: number, job: Submission): Promise<Made> {
    const file = join(dir, 'video.webm')
    const bytes = Buffer.from(result.b64_json, 'base64')
    if (result.mime_type === 'video/webm') await writeFile(file, bytes)
    else {
      // A build without WebM gives MJPEG in AVI, which no browser plays. VP9 is what both a machine's FFmpeg and the
      // app's LGPL build encode, as the latter has no H.264.
      const avi = join(dir, 'frames.avi')
      await writeFile(avi, bytes)
      await this.#ffmpeg(ffmpeg, dir, '编码视频', [
        '-i',
        avi,
        '-c:v',
        'libvpx-vp9',
        '-crf',
        '30',
        '-b:v',
        '0',
        '-row-mt',
        '1',
        '-pix_fmt',
        'yuv420p',
        file,
      ])
      await rm(avi)
    }
    const poster = join(dir, 'poster.png')
    await this.#ffmpeg(ffmpeg, dir, '生成视频封面', ['-i', file, '-frames:v', '1', poster])
    const { width, height } = job
    const video = { kind: 'video' as const, file, mime: 'video/webm', width, height, fps: result.fps, poster }
    return { outputs: [{ ...video, duration: result.frame_count / result.fps }], seed }
  }

  async #ffmpeg(command: string, cwd: string, what: string, args: string[]): Promise<void> {
    const { code, tail } = await this.#context.process.run({
      name: 'FFmpeg',
      command,
      args: ['-hide_banner', '-loglevel', 'error', '-y', ...args],
      cwd,
    })
    if (code !== 0) throw new Error(`FFmpeg 无法${what}：${tail.join('\n') || `退出码 ${code}`}`)
  }
}
