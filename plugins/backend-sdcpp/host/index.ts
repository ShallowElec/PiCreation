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
import { copyFile, link, mkdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  GenerateRequest,
  GpuDevice,
  JobContext,
  Library,
  Made,
  ModelHeader,
  PluginContext,
  RunError,
  Supervised,
} from '@picreation/plugin-api'
import { SdClient, type Job } from './client.ts'
import { cardsOf, COMPONENTS, Engines, LibrariesMissing, supervise, type Engine, type Server } from './engine.ts'
import { CardFull, failure, unreadable, unreadableIn, unstarted } from './failure.ts'
import { atMost, GIB, holds, inUse, kleinFree, neededFor, roomOn, tooLittle, WORKING, type Room } from './memory.ts'
import { choicesFrom, lacks, wantsHeader, type Found, type Lora, type Model } from './models.ts'
import { withOffers } from './offers.ts'
import { progressOf, SAMPLER_NAMES, SCHEDULER_NAMES, submission, type Extras, type Submission } from './request.ts'

const NO_ENGINE = '未安装引擎：在「引擎与平台」中安装推荐版本'
const NO_MODELS =
  '未找到可用的模型：在「模型库」中下载或导入 SD 1.5、SDXL、SD 3、Flux、FLUX.2 klein 4B、Qwen-Image-Edit-2511 或 Wan 2.1 模型'

/**
 * What a run needs on the GPU besides the weights: sd.cpp's compute buffers for sampling and the VAE's decode, at about
 * a megapixel for a picture and for every frame of a video. Asking too much only has other runtimes free memory
 * needlessly; asking too little ends the run out of memory.
 */
const HEADROOM = { image: 3 * GIB, video: 6 * GIB }

/** The kernel numbers the roles in the approved prompt. Only the corresponding files go into ref_images. */
async function fusionIssue(r: GenerateRequest, model: Model, planning: boolean): Promise<string | undefined> {
  const spec = r.creation?.studio
  if (spec?.kind !== 'fusion' || !model.fusionInputs) return '多图角色设定需要本机 FLUX.2 klein 4B 模型'
  if (r.task || r.init || r.mask || r.control || r.references?.length || r.firstFrame || r.lastFrame)
    return '多图角色设定只接收已指定用途的参考图，请移除其他输入'
  const { media, width, height } = r
  if (!media?.length || media.length > model.fusionInputs) return `请选择 1–${model.fusionInputs} 张参考图`
  if (
    !Array.isArray(spec.roles) ||
    spec.roles.length !== media.length ||
    spec.roles.some((role) => typeof role !== 'string' || !role.trim() || role.length > 160 || /\p{Cc}/u.test(role))
  )
    return '请为每张参考图分别填写用途，每项一行，最多 160 字'
  if (!r.prompt.trim()) return '请填写生成画面的描述'
  if (![width, height].every((side) => side >= 64 && side <= 1024 && side % model.grid === 0))
    return '多图角色设定的宽高应为 64–1024 像素，且为 16 的倍数'
  if (planning) return undefined
  for (const [i, path] of media.entries()) {
    const info = isAbsolute(path) && /\.(?:png|jpe?g|webp)$/i.test(path) ? await stat(path).catch(() => undefined) : undefined
    if (!info?.isFile() || !info.size) return `无法读取第 ${i + 1} 张参考图，请重新选择 PNG、JPEG 或 WebP 图片`
    if (info.size > 64 * 2 ** 20) return `第 ${i + 1} 张参考图超过 64 MiB，请缩小后重试`
  }
  return undefined
}

interface Picture {
  images?: { b64_json: string }[]
}
interface Video {
  b64_json: string
  mime_type: string
  fps: number
  frame_count: number
}

/**
 * sd-server keeps more of the computer's own memory after every run, and gives it back only as it ends: FLUX.2 klein's
 * grew by 5.3 GB over five runs, the most measured. After so many it is started again before the next one where less than
 * another five may take is left, of what the system can give: on a Mac hardly any memory is ever free as such. Loading
 * the model again takes a while, so where memory is plenty it runs on.
 */
const RUNS_MEASURED = 5
const GROWTH = 6 * GIB

/** The sd-server that runs: of which engine folder, for which model's options and LoRAs, and how to reach it once up. */
interface Running {
  dir: string
  model: string
  /** For a model kept within what is free of the card. */
  room?: Room
  program: Supervised
  ready(): Promise<Server>
  /** How many runs it was started or used for. */
  runs: number
  /** A model file it said it could not read. */
  unreadable?: string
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
  /** The machine's GPUs, whose sizes say which models are too large for it; undefined when the driver does not answer. */
  readonly #devices: Promise<GpuDevice[] | undefined>
  readonly #listeners = new Set<() => void>()
  #found: Found = choicesFrom([])
  /** The latest look through the library, which a check or a run waits for, so a model just imported is known. */
  #finding: Promise<void> = Promise.resolve()
  #finds = 0
  /** The headers read, by path, of the file's size and time then. */
  readonly #headers = new Map<string, { size: number; modified: number; header: ModelHeader | null }>()
  #running: Running | null = null
  #started: Engine | null = null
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
    this.#devices = context.gpu.devices().catch((error: Error) => {
      context.log(`无法读取显卡信息，模型不按显存大小区分：${error.message}`, 'warn')
      return undefined
    })
    this.#engines = new Engines(context.dataDir, {
      downloads: context.downloads,
      engines: context.engines,
      devices: () => context.gpu.devices(),
      engineChanged: (waits) => {
        // Another build may run on other cards, which other models fit.
        void this.find()
        return waits ? after(this.#runs, () => this.restart()) : this.restart()
      },
      log: (message, level) => context.log(message, level),
    })
    this.library = withOffers(this.#engines, context.models, this.#devices, {
      has: (name) => this.#found.has.has(name),
      onChange: (listener) => this.onCatalog(listener),
    })
  }

  /** Works out the models from the library, reading the headers of files not read before or changed since. */
  find(): Promise<void> {
    const seen = ++this.#finds
    this.#finding = (async () => {
      const listed = this.#context.models.list()
      const headers = new Map<string, ModelHeader>()
      /** Files that have become something else since the library listed them, whose names would offer what cannot run. */
      const none = new Set<string>()
      // One file after another: a scan of a large library would otherwise hold every file's first megabytes at once.
      for (const m of listed.filter(wantsHeader)) {
        const header = await this.#header(m.path, m.format, m.size, m.modified)
        if (header) headers.set(m.path, header)
        else if (header === null) none.add(m.path)
      }
      const entries = listed.filter((m) => !none.has(m.path))
      const devices = await this.#devices
      for (const path of this.#headers.keys()) if (!listed.some((m) => m.path === path)) this.#headers.delete(path)
      if (seen !== this.#finds) return
      this.#found = choicesFrom(
        entries,
        headers,
        devices && cardsOf(this.#engines.engine()?.variant, devices),
        devices,
        (id) => this.#context.models.familyName?.(id) ?? id,
      )
      this.#changed()
    })()
    return this.#finding
  }

  /** The header of a library file; undefined for one that cannot be read, which is logged and told apart by its name. */
  async #header(path: string, format: 'gguf' | 'safetensors', size: number, modified: number): Promise<ModelHeader | null | undefined> {
    const known = this.#headers.get(path)
    if (known?.size === size && known.modified === modified) return known.header
    try {
      const header = await this.#context.models.header(path, format)
      this.#headers.set(path, { size, modified, header })
      return header
    } catch (error) {
      this.#context.log(`无法读取模型文件头 ${path}：${(error as Error).message}`, 'warn')
      return undefined
    }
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
      models: !this.#started
        ? this.#found.models.map(({ creative: _, ...model }) => model)
        : this.#started.variant === 'cpu'
          ? this.#found.models.map((m) => ({ ...m, processorOnly: true }))
          : this.#found.models,
      capabilities: ['text-to-image', 'image-to-image', 'inpaint'],
      vaes: [],
      loras: [],
      samplers: SAMPLER_NAMES,
      schedulers: SCHEDULER_NAMES,
      controls: [],
      plainInputs: true,
      ...(this.#started ? { local: true, engine: { name: 'stable-diffusion.cpp', version: this.#started.tag } } : {}),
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
    void this.find()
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
      this.#started = null
      await running?.program.dispose()
      const engine = this.#engines.engine()
      if (!engine) {
        this.#say(NO_ENGINE)
        return
      }
      this.#say(undefined, '正在启动引擎')
      try {
        await this.#begin(engine)
        if (stale()) return
        this.#started = this.#engines.engine()
        this.#say(undefined)
      } catch (error) {
        if (!stale()) this.#failed('引擎无法启动', error)
      }
    })
  }

  /** Starts `engine`, the one in use, with no model; a build put into use as it was installed gives way when it does not start. */
  async #begin(engine: Engine): Promise<void> {
    try {
      await this.#libraries(engine)
      await this.#launch()
      await this.#engines.started(engine.dir)
    } catch (error) {
      const problem = await this.#engines.back(engine.dir, error as Error)
      if (!problem) throw error
      this.#context.log(`${problem}：${(error as Error).message}`, 'error')
      // It may run on other cards, which other models fit.
      void this.find()
      await this.#launch()
    }
  }

  /** Has the shared libraries `engine` loads fetched, which its start would too, but not say that they are what failed. */
  async #libraries({ variant }: Engine): Promise<void> {
    const fetched = (COMPONENTS[variant] ?? []).map((id) => this.#context.components.need(id))
    await Promise.all(fetched).catch((error: Error) => {
      throw new LibrariesMissing(variant, error.message)
    })
  }

  /** The server of the engine in use for `model`, or for none yet: the one that runs, or a new one in its place. */
  async #launch(model?: Model, minimum = 0): Promise<Server> {
    const loras = model?.loras ?? []
    const files = await this.#present(loras)
    const engine = this.#engines.engine()
    if (!engine) throw new Error(NO_ENGINE)
    const args = model?.args ?? []
    const asked = [...args, ...loras.map((l) => l.file)].join('\0')
    const running = this.#running
    const same = running?.dir === engine.dir && running.model === asked
    const grown = same && running.runs >= RUNS_MEASURED && process.availableMemory() < GROWTH
    if (same && !grown && (await this.#fits(running, minimum))) {
      running.runs++
      return running.ready()
    }
    if (grown) this.#context.log(`sd-server 已运行 ${running.runs} 次，内存所剩不多，重新启动以释放内存`)
    this.#running = null
    await running?.program.dispose()
    if (running?.room) this.#context.gpu.holding(0)
    const room = engine.variant === 'cpu' ? undefined : await this.#room(model, minimum)
    const limit = room?.limit === undefined ? [] : ['--max-vram', String(room.limit)]
    const folder = loras.length ? ['--lora-model-dir', await this.#folderOf(loras, files)] : []
    const server = supervise(this.#context.process, engine, join(this.#context.dataDir, 'work'), [...args, ...folder, ...limit])
    const next: Running = {
      dir: engine.dir,
      model: asked,
      ...(room ? { room } : {}),
      program: server.program,
      runs: 1,
      ready: () =>
        server.ready().catch((error: Error) => {
          throw model ? unstarted(error, model.name) : error
        }),
    }
    server.program.onLine((_, line) => {
      const file = unreadableIn(line)
      if (file) next.unreadable = file
    })
    this.#running = next
    return next.ready()
  }

  /**
   * Where the files of `loras` are. Throws that one is lacking which went after the library was last looked through, as
   * sd-server, which reads them for each run, only calls the request invalid.
   */
  #present(loras: Lora[]): Promise<string[]> {
    return Promise.all(
      loras.map(({ file, name }) =>
        realpath(file).catch((error: NodeJS.ErrnoException) => {
          throw error.code === 'ENOENT' ? new Error(lacks([name]), { cause: error }) : error
        }),
      ),
    )
  }

  /**
   * The folder all of `loras`, at `files`, are in, as sd-server takes them from one, and none that is a link to a file
   * outside it: their own, else one of the plugin's with a second name for each.
   */
  async #folderOf(loras: Lora[], files: string[]): Promise<string> {
    const own = await realpath(dirname(loras[0]!.file))
    if (files.every((file, i) => file === join(own, basename(loras[i]!.file)))) return own
    const folder = join(this.#context.dataDir, 'loras')
    await rm(folder, { recursive: true, force: true })
    await mkdir(folder, { recursive: true })
    for (const [i, file] of files.entries()) {
      const to = join(folder, basename(loras[i]!.file))
      // A file on another disk cannot have one here.
      await link(file, to).catch(() => copyFile(file, to))
    }
    return folder
  }

  /** Whether the server can take another run of its model as it is: one stopped or never run may have more or less of the card now. */
  async #fits({ room, program }: Running, minimum: number): Promise<boolean> {
    return !room || (program.state() === 'ready' && holds(room, inUse(await this.#cards()), minimum))
  }

  /** The machine's GPUs that the build in use runs on. */
  async #cards(): Promise<GpuDevice[]> {
    return cardsOf(this.#engines.engine()?.variant, await this.#context.gpu.devices())
  }

  /** What the card has for `model` now, when it is one kept within what is free; throws when that is too little to start. */
  async #room(model: Model | undefined, minimum: number): Promise<Room | undefined> {
    if (!model?.least) return undefined
    const need = Math.max(minimum, model.least.free)
    const cards = await this.#cards()
    const sure = roomOn(cards, model.bytes)
    const room = sure && sure.free < need ? roomOn(atMost(cards), model.bytes) : sure
    if (room && room.free < need) throw Object.assign(new Error(tooLittle(need, room.free)), { code: 'memory_taken' })
    return room
  }

  #failed(what: string, error: unknown): void {
    const message = `${what}：${error instanceof Error ? error.message : String(error)}`
    this.#context.log(message, 'error')
    this.#say(message)
  }

  /** Notes what is in use once a run is over, by which the next one tells what others took or gave back since. */
  async #settle(): Promise<void> {
    const running = this.#running
    if (!running?.room) return
    running.room.used = await this.#cards().then(inUse, (error: Error) => {
      this.#context.log(`无法读取显存占用，下次生成时重新启动引擎：${error.message}`, 'warn')
      return undefined
    })
  }

  /**
   * A run's failure for lack of the card's memory, saying how much must be free where that is known. The server stops,
   * so the next run measures the card anew, and has more of it than one that follows another in the same server.
   */
  async #full(error: CardFull): Promise<Error> {
    const room = this.#running?.room
    if (!room) return error
    await this.free()
    return failure(error.code, tooLittle(neededFor(room, error.short), room.free), error.said)
  }

  /** `error`, a run's failure, as one of the model file the server could not read when it named one. */
  #unread(error: unknown): unknown {
    const running = this.#running
    const { said = '' } = error as Partial<RunError>
    const file = running?.unreadable ?? unreadableIn(said)
    delete running?.unreadable
    return file === undefined ? error : unreadable(file, said)
  }

  /**
   * Another runtime needs the GPU: the server stops, which frees all it held. The kernel grants a turn to one plugin at
   * a time, so no run of this one is on the GPU now.
   */
  async free(): Promise<void> {
    await this.#running?.program.stop()
    // What it had kept went with it.
    if (this.#running) this.#running.runs = 0
    this.#context.gpu.holding(0)
  }

  /** Why `r` cannot run on `model`, in words for the user. */
  async #unrunnable(r: GenerateRequest, model: Model | undefined, planning = false): Promise<string | undefined> {
    if (!model) return '未找到该模型的文件，请更换模型，或在「模型库」中重新导入'
    if (model.unfit) return model.unfit
    if (model.missing.length) return lacks(model.missing)
    if (r.kind !== model.kind) return `${model.name} 只能生成${model.kind === 'video' ? '视频' : '图片'}`
    if (r.creation?.studio) return this.#started ? fusionIssue(r, model, planning) : (this.#problem ?? this.#phase ?? NO_ENGINE)
    if (r.task !== 'camera-angle' && r.width * r.height > (model.pixels ?? Infinity))
      return '尺寸过大：该模型最多画约 100 万像素，如 1024×1024'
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
    const reason = await this.#unrunnable(r, (await this.#known()).get(r.model), !!r.planning)
    return reason ? { ok: false, reason } : { ok: true }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const model = (await this.#known()).get(r.model)
    const reason = await this.#unrunnable(r, model)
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
    const spec = r.creation?.studio
    const minimum = spec?.kind === 'fusion' ? kleinFree(spec.roles.length) : 0
    const extra = minimum ? minimum - kleinFree(1) : 0
    const bytes = model.bytes + (model.least ? WORKING : HEADROOM[model.kind]) + extra
    const lease = gpu ? await this.#context.gpu.acquire({ bytes, label: model.name, signal }) : null
    let job: Submission
    let result: unknown
    try {
      progress({ phase: '启动引擎' })
      const sd = new SdClient(await after(this.#starts, () => this.#launch(model, minimum)))
      const capabilities = await sd.capabilities()
      if (spec && capabilities.features_by_mode?.img_gen?.ref_images === false)
        throw new Error('当前引擎不支持参考图，请更新 stable-diffusion.cpp 并选择 FLUX.2 klein 4B')
      if (signal.aborted) throw signal.reason
      const preview = !!r.preview && (capabilities.preview_modes ?? []).includes('proj')
      const format = (capabilities.output_formats_by_mode?.['vid_gen'] ?? []).includes('webm') ? 'webm' : 'avi'
      job = submission(r, model, { seed, preview, format, ...(await this.#inputs(r, signal)) })
      if (signal.aborted) throw signal.reason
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
      if (gpu) this.#context.gpu.holding(Math.min(model.bytes, (this.#running?.room?.limit ?? Infinity) * GIB))
    } catch (error) {
      throw error instanceof CardFull ? await this.#full(error) : this.#unread(error)
    } finally {
      await this.#settle()
      lease?.release()
    }
    return model.kind === 'video' ? this.#video(r.dir, result as Video, ffmpeg!, seed, job) : this.#picture(r.dir, result as Picture, seed)
  }

  async #inputs(r: GenerateRequest, signal: JobContext['signal']): Promise<Pick<Extras, 'init' | 'mask' | 'references'>> {
    const read = (path: string) => readFile(path, 'base64')
    if (r.creation?.studio) {
      // Preserve each picture's proportions and position; sd.cpp handles its own VAE alignment.
      const references: string[] = []
      for (const [i, path] of r.media!.entries()) {
        if (signal.aborted) throw signal.reason
        references.push(
          await read(path).catch(() => {
            throw new Error(`无法读取第 ${i + 1} 张参考图，请重新选择图片`)
          }),
        )
      }
      return { references }
    }
    const references = await Promise.all([...(r.media ?? []), ...(r.references ?? [])].map(read))
    if (!r.init) return { references }
    return { references, init: await read(r.init.path), ...(r.mask ? { mask: await read(r.mask) } : {}) }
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
    if (code !== 0) throw failure('encode', `FFmpeg 无法${what}`, tail.join('\n') || `exit code ${code}`)
  }
}
