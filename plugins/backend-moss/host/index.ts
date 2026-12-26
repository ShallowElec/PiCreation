/**
 * Makes pictures with MossInfer's moss-server on the local GPU. One server runs while the plugin is active: it is
 * started once an engine is found, asked what it can do (`hello`), and keeps the model loaded between runs; it is
 * loaded again only when the model, tier or VAE changes. The engine comes from the plugin's library; the models from
 * the app's model library, whatever folder or plugin they came from, of which it offers what the engine can load.
 */
import { access, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  Capability,
  CheckResult,
  ComponentId,
  CreativeTools,
  GenerateRequest,
  JobContext,
  Made,
  ModelKind,
  PluginContext,
  Progress,
} from '@picreation/plugin-api'
import { Engine, EngineError, type EngineEvent } from './engine.ts'
import { explain, REFUSED, told, unsupportedCard } from './failure.ts'
import { MossLibrary } from './library.ts'
import { BUNDLE, choicesFrom, fromLibrary, type Found, type Inspected } from './models.ts'
import { engineParams, LayoutError, phaseName, type EngineParams } from './request.ts'

/** The protocol this plugin speaks (MossInfer's docs/server-protocol.md). */
const PROTOCOL = 2
/** The engine runs at most two inspects at once. */
const INSPECTS = 2
/** What the library should call a file the engine can load, by what the engine says it is. */
const KINDS: Record<Inspected['kind'], { kind: ModelKind; architecture?: string } | null> = {
  dit: { kind: 'model', architecture: 'moss-image' },
  lora: { kind: 'lora', architecture: 'moss-image' },
  control_adapter: { kind: 'control', architecture: 'moss-image' },
  text_encoder: { kind: 'text-encoder' },
  vae: { kind: 'vae' },
  unknown: null,
}
/** The file a request's picture is written to, in its folder. */
const PICTURE = 'picture.png'

interface Hello {
  version: string
  capabilities: Record<string, boolean>
  values: Record<string, string[]>
  /** The cards of this computer, the one it loads models on first; left out by an engine that cannot list them. */
  probe?: { devices?: { compute_capability?: string; supported?: boolean; unsupported_reason?: string }[] }
}

/** These check refusals depend on the final request or files, unlike momentary GPU availability. */
const blocksRun = (code: string): boolean => ['invalid_params', 'invalid_argument', 'not_supported', 'model'].includes(code)

const exists = (path: string) =>
  access(path).then(
    () => true,
    () => false,
  )

/** The engine to run: the installed one in use, else the user's file, else $MOSS_SERVER, else the first moss-server on PATH. */
async function findEngine(installed: string | null, chosen: unknown): Promise<string | null> {
  if (installed) return installed
  if (typeof chosen === 'string' && chosen) return chosen
  const fromEnv = process.env['MOSS_SERVER']
  if (fromEnv) return fromEnv
  const name = process.platform === 'win32' ? 'moss-server.exe' : 'moss-server'
  for (const dir of (process.env['PATH'] ?? '').split(delimiter).filter(Boolean)) {
    if (await exists(join(dir, name))) return join(dir, name)
  }
  return null
}

/**
 * The shared libraries a moss-server loads. A `-system-cuda` build loads cuBLASLt from the machine, which the app
 * provides (found there, or downloaded once) and puts where the engine looks (MossInfer docs/integration.md, CUDA
 * libraries).
 */
function engineComponents(server: string): ComponentId[] {
  const major = /cu(12|13)[^\\/]*-system-cuda[\\/]bin[\\/]moss-server(\.exe)?$/.exec(server)?.[1]
  return major ? [major === '12' ? 'cuda-12' : 'cuda-13'] : []
}

/** Starts the moss-server at `path` for the plugin, logging under its name. */
const startEngine = (context: PluginContext, path: string) =>
  Engine.start(context.process, path, (line, level) => context.log(line, level), engineComponents(path))

/** Asks a started server what it is, and refuses one that speaks another protocol version. */
async function hello(engine: Engine): Promise<Hello> {
  const hello = await engine.request<Hello & { protocol_version: number }>('hello', {
    client: 'PiCreation',
    protocol_version: PROTOCOL,
    devices: true,
  })
  if (hello.protocol_version !== PROTOCOL) throw new Error(`引擎协议版本为 ${hello.protocol_version}，需要版本 ${PROTOCOL}`)
  return hello
}

export function activate(context: PluginContext): void {
  const backend = new MossBackend(context)
  context.backends.register(backend)
  let enginePath = context.settings.get('enginePath')
  context.settings.onChange(() => {
    if (context.settings.get('enginePath') === enginePath) return
    enginePath = context.settings.get('enginePath')
    void backend.restart()
  })
  context.models.classify(BUNDLE)
  // Files the library lists change on every hash it works out; only what decides the choices calls for a new look.
  let listed = ''
  context.models.onChange(() => {
    const now = JSON.stringify(context.models.list().map((m) => [m.path, m.size, m.modified, m.kind, m.architecture]))
    if (now === listed) return
    listed = now
    void backend.rescan()
  })
  void backend.library
    .start()
    .then(() => backend.restart())
    .catch((error: unknown) => context.log(`the library did not start: ${String(error)}`, 'error'))
}

class MossBackend implements Backend {
  readonly id = 'moss'
  readonly library: MossLibrary
  readonly #context: PluginContext
  readonly #listeners = new Set<() => void>()
  /** The engine started last; one that crashed stays, listed in settings with why, until the next one replaces it. */
  #engine: Engine | null = null
  /** The engine being started in its place, which every caller that finds it dead waits for. */
  #starting: Promise<Engine> | null = null
  #hello: Hello | null = null
  /** What its engine is doing while it starts, which is no problem: the app shows the backend as starting. */
  #phase: string | undefined = '正在启动引擎'
  #problem: string | undefined
  #busy: string | undefined
  #found: Found = choicesFrom([], [])
  /** The `load` the engine has now, so a run with the same one does not load again. */
  #loaded: string | null = null
  /** Bumped by every restart, so a slower earlier one stops when it notices. */
  #generation = 0
  /** Bumped by every scan, so a scan started after another wins. */
  #scans = 0
  /** What the engine said to the last check it refused. */
  #refusal = ''
  /** Settles when the run under way has ended, however it ended. */
  #run: Promise<void> = Promise.resolve()

  constructor(context: PluginContext) {
    this.#context = context
    this.library = new MossLibrary(context.dataDir, {
      downloads: context.downloads,
      models: context.models,
      engines: context.engines,
      gpu: context.gpu,
      net: context.net,
      test: async (server) => {
        const engine = await startEngine(context, server)
        try {
          await hello(engine)
        } finally {
          await engine.stop()
        }
      },
      engineChanged: async (signal) => {
        const path = this.library.engine()
        if (path && this.#engine?.path === path && this.#engine.alive && !this.#problem) return
        // Do not stop a server mid-picture, even if another run started while the previous one was finishing.
        let running: Promise<void>
        do {
          running = this.#run
          await running
        } while (running !== this.#run)
        signal?.throwIfAborted()
        await this.restart()
        // A missing model is a catalog condition, not a failed engine activation. Removing the last engine is valid too.
        if (path && this.#problem) throw new Error(this.#problem)
      },
      log: (message, level) => context.log(message, level),
    })
    context.gpu.onReclaim(() => this.#free())
  }

  /**
   * Another runtime needs the GPU: the engine frees its memory once the run under way, which it would not free during,
   * has ended. With `release` it keeps the model it loaded, whose weights it then uploads again from RAM; else it
   * unloads it, and the next run loads it again.
   */
  async #free(): Promise<void> {
    await this.#run
    const engine = this.#engine
    if (!engine?.alive) return
    if (this.#loaded !== null && this.#hello?.capabilities['release']) {
      await engine.request('release')
      return
    }
    this.#loaded = null
    await engine.request('unload')
  }

  catalog(): BackendCatalog {
    const caps = this.#hello?.capabilities ?? {}
    const values = this.#hello?.values ?? {}
    const f = this.#found
    // One that only lacks a part is told on the model (`lacking`), as an engine that is not ready would hide it.
    const offers = f.models.some((m) => m.unfit === undefined)
    const noModels = this.#hello && !this.#busy && !offers
    const busy = this.#phase ?? this.#busy
    const capabilities: Capability[] = ['text-to-image']
    const layout: NonNullable<CreativeTools['layout']> = { modes: ['generate'] }
    if (caps['references'] && f.edits.length) {
      capabilities.push('references')
      layout.modes.push('reference')
    }
    if (caps['image_input']) {
      capabilities.push('image-to-image', 'inpaint')
      layout.modes.push('redraw')
    }
    if (caps['control'] && f.controls.length) capabilities.push('control')
    return {
      ready: !this.#problem && !this.#phase && !noModels && offers,
      local: true,
      ...(this.#hello ? { engine: { name: 'moss-server', version: this.#hello.version } } : {}),
      ...(this.#problem
        ? { problem: this.#problem }
        : noModels
          ? { problem: '未找到模型：在「模型库」中下载推荐模型或导入', noModels: true }
          : {}),
      ...(busy ? { busy } : {}),
      note: this.#hello ? `moss-server ${this.#hello.version}，使用本机显卡生成图片。` : '使用本机显卡通过 moss-server 生成图片。',
      models: f.models.map((model) => (f.sources.has(model.id) ? { ...model, creative: { layout } } : model)),
      capabilities,
      vaes: f.vaes,
      loras: caps['lora'] ? f.loras : [],
      // The dataspace sampler needs a distill bundle's own file, which the app does not offer yet.
      samplers: (values['sampler'] ?? []).filter((s) => s !== 'dataspace'),
      schedulers: values['scheduler'] ?? [],
      controls: caps['control'] ? f.controls : [],
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #changed(): void {
    for (const listener of this.#listeners) listener()
  }

  /** (Re)starts the engine the settings name, then finds the models; runs again when the settings change. */
  async restart(): Promise<void> {
    const generation = ++this.#generation
    const stale = () => generation !== this.#generation
    // Starting from now, not once the old engine has stopped, which takes a while: a rescan or a run meanwhile would
    // take the engine being stopped for the one that runs, and a scan's failure on it for a problem of the engine's.
    this.#hello = null
    this.#loaded = null
    this.#problem = undefined
    this.#phase = '正在启动引擎'
    this.#changed()
    await this.#engine?.stop()
    this.#engine = null
    const path = await findEngine(this.library.engine(), this.#context.settings.get('enginePath'))
    if (stale()) return
    if (!path) {
      this.#phase = undefined
      this.#problem = '未安装引擎：在「引擎与平台」中安装推荐版本'
      this.#changed()
      return
    }
    if (/-system-cuda[\\/]/.test(path)) {
      this.#phase = '正在下载 CUDA 运行库：进度见「引擎与平台」'
      this.#changed()
    }
    try {
      await this.#start(path)
    } catch (error) {
      if (stale()) return
      this.#phase = undefined
      this.#problem = `引擎无法启动：${error instanceof Error ? error.message : String(error)}`
      this.#context.log(this.#problem, 'error')
      this.#changed()
      return
    }
    if (stale()) return
    this.#phase = undefined
    const card = this.#card
    if (card?.supported === false) {
      const said = card.unsupported_reason ?? ''
      this.#problem = unsupportedCard(said) ?? 'MOSS 本地引擎不支持这张显卡'
      this.#context.log(`moss-server: ${said}`, 'error')
      this.#changed()
      return
    }
    await this.#scan(stale)
  }

  /** The card the engine loads models on, as it names it. */
  get #card() {
    return this.#hello?.probe?.devices?.[0]
  }

  async #start(path: string): Promise<Engine> {
    const engine = await startEngine(this.#context, path)
    // The kernel logs why it went down, with its last lines of stderr; the next one starts with nothing loaded.
    engine.onExit = () => {
      if (this.#engine === engine) this.#loaded = null
    }
    try {
      this.#hello = await hello(engine)
    } catch (error) {
      // A server that does not answer as one would otherwise run, unused, until the plugin stops.
      await engine.stop()
      throw error
    }
    this.#engine = engine
    return engine
  }

  /** The running engine, started again if it died since. */
  async #ready(): Promise<Engine> {
    const unready = this.#problem ?? this.#phase
    if (unready) throw new Error(unready)
    if (this.#engine?.alive) return this.#engine
    // Two inspects that find it dead at once would otherwise start two, one of which nothing stops.
    return (this.#starting ??= this.#replace().finally(() => (this.#starting = null)))
  }

  async #replace(): Promise<Engine> {
    // A program a new supervise() replaces is let go, or settings list every crashed one until the plugin stops.
    await this.#engine?.stop()
    this.#engine = null
    const path = await findEngine(this.library.engine(), this.#context.settings.get('enginePath'))
    if (!path) throw new Error('未找到引擎 moss-server')
    return this.#start(path).catch((error: unknown) => {
      throw new EngineError('start', error instanceof Error ? error.message : String(error))
    })
  }

  /** Finds the models again after files came or went, with the engine that runs now. */
  async rescan(): Promise<void> {
    const generation = this.#generation
    if (this.#hello) await this.#scan(() => generation !== this.#generation)
  }

  async #scan(restarted: () => boolean): Promise<void> {
    const scan = ++this.#scans
    const stale = () => restarted() || scan !== this.#scans
    const { bundles, files } = await fromLibrary(this.#context.models.list())
    const cacheFile = join(this.#context.dataDir, 'inspect.json')
    const cache = await readFile(cacheFile, 'utf8')
      .then((text) => JSON.parse(text) as Record<string, Inspected>)
      .catch(() => ({}) as Record<string, Inspected>)
    // What a file is depends only on its content and the engine, so the answer is kept per file and engine version.
    const key = (f: { path: string; size: number; mtime: number }) => `${this.#hello?.version}|${f.path}|${f.size}|${f.mtime}`
    const todo = files.filter((f) => !cache[key(f)])
    let done = 0
    const report = () => {
      this.#busy = todo.length && done < todo.length ? `正在识别模型文件（${done}/${todo.length}）` : undefined
      this.#changed()
    }
    report()
    const queue = [...todo]
    const worker = async () => {
      for (let f = queue.shift(); f; f = queue.shift()) {
        if (stale()) return
        const engine = await this.#ready()
        // Only an answer is kept: an engine too busy to read the file, or stopped or dead before it answered, said
        // nothing of it, and kept as unknown the file would stay out of the models until the engine changes.
        const inspected = await engine
          .request<Inspected>('inspect', { path: f.path })
          .catch((error: unknown): Inspected | undefined =>
            error instanceof EngineError && error.code !== 'busy' && error.code !== 'exited'
              ? { path: f.path, kind: 'unknown', loadable: false, note: String(error) }
              : undefined,
          )
        if (inspected) cache[key(f)] = inspected
        done++
        report()
      }
    }
    try {
      await Promise.all(Array.from({ length: INSPECTS }, worker))
      if (stale()) return
      await writeFile(cacheFile, JSON.stringify(cache)).catch((error: unknown) =>
        this.#context.log(`could not keep the inspect cache: ${String(error)}`, 'warn'),
      )
      const capability = await this.#capability()
      if (stale()) return
      this.#found = choicesFrom(
        bundles,
        files.flatMap((f) => {
          const inspected = cache[key(f)]
          return inspected ? [{ ...inspected, size: f.size }] : []
        }),
        capability,
      )
      for (const [file, why] of this.#found.skipped) this.#context.log(`skipped ${file}: ${why}`)
    } catch (error) {
      // The engine died while it read the files and did not start again; a problem it had already is why, logged when
      // it was found, not again at each rescan that runs into it.
      if (stale() || this.#problem !== undefined) return
      this.#problem = `引擎无法启动：${error instanceof Error ? error.message : String(error)}`
      this.#context.log(this.#problem, 'error')
      return
    } finally {
      // Left busy, it would read as starting for good. A newer scan, or a restart, tells what it is busy with itself.
      if (!stale()) {
        this.#busy = undefined
        this.#changed()
      }
    }
    this.#tell(files.flatMap((f) => (cache[key(f)]?.loadable ? [cache[key(f)]!] : [])))
  }

  /**
   * The compute capability of the card the engine loads models on (8.9 of an RTX 40), which decides the tiers they run
   * at: as the engine names it, or for one that does not, as the driver does.
   */
  async #capability(): Promise<number | undefined> {
    const named = this.#card?.compute_capability ?? (await this.#context.gpu.devices())[0]?.computeCapability
    return named === undefined ? undefined : Number(named)
  }

  /** Tells the library what the engine found the files it can load to be, where the library had it otherwise. */
  #tell(loadable: Inspected[]): void {
    const listed = new Map(this.#context.models.list().map((m) => [m.path, m]))
    for (const file of loadable) {
      const is = KINDS[file.kind]
      const entry = listed.get(file.path)
      if (!is || !entry || (entry.kind === is.kind && (!is.architecture || entry.architecture === is.architecture))) continue
      this.#context.models
        .register({ path: file.path, ...is })
        .catch((error: unknown) => this.#context.log(`could not tell the library about ${file.path}: ${String(error)}`, 'warn'))
    }
  }

  #params(r: GenerateRequest) {
    const source = this.#found.sources.get(r.model)
    const lacks = this.#found.models.find((m) => m.id === r.model && m.lacking)?.note
    if (!source) throw new Error(lacks ?? '未找到该模型的文件，请更换模型，或在「模型库」中重新导入')
    if (r.kind !== 'image') throw new Error('MOSS 本地引擎只能生成图片')
    return engineParams(r, source, this.#found.edits[0], join(r.dir, PICTURE))
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    const engine = await this.#ready()
    let params: EngineParams
    try {
      params = this.#params(r)
    } catch (error) {
      if (error instanceof LayoutError) return { ok: false, reason: error.message }
      throw error
    }
    // Older protocol-compatible engines do not provide a dry run. They retain their own validation at load/generate.
    if (!this.#hello?.capabilities['check']) return { ok: true }
    // The engine checks one request at a time; a check asked while another runs waits its turn.
    for (let attempt = 0; ; attempt++) {
      try {
        const result = await engine.request<{
          ok: boolean
          error: { code: string; message: string } | null
          plan: { estimate?: { total_s?: number } } | null
        }>('check', { load: params.load, generate: params.generate })
        const { code, message: said } = result.error ?? { code: 'not_supported', message: '' }
        // A check counts what the engine's own loaded model holds as taken, which the run itself has the use of.
        if (!result.ok && code !== 'out_of_memory') {
          this.#logRefusal(said)
          return { ok: false, reason: explain(code, said, params, REFUSED).message }
        }
        const seconds = result.plan?.estimate?.total_s
        return { ok: true, ...(seconds !== undefined ? { seconds } : {}) }
      } catch (error) {
        if (!(error instanceof EngineError && error.code === 'busy') || attempt >= 5) throw told(error, params)
        await new Promise((resolve) => setTimeout(resolve, 300))
      }
    }
  }

  /** Keeps what the engine said to a check in the log, once for a card that is checked again at each change of it. */
  #logRefusal(said: string): void {
    if (said && said !== this.#refusal) this.#context.log(`moss-server: ${said}`)
    this.#refusal = said
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const params = this.#params(r)
    const label = this.#found.models.find((m) => m.id === r.model)?.name ?? r.model
    const lease = await this.#context.gpu.acquire({ label, signal: job.signal })
    const made = this.#make(r, params, job).catch((error: unknown) => {
      throw told(error, params)
    })
    // Only waited on: how the run ended is its caller's to hear.
    this.#run = made.then(
      () => {},
      () => {},
    )
    try {
      return await made
    } finally {
      lease.release()
    }
  }

  async #make(r: GenerateRequest, { load, generate }: EngineParams, { signal, progress }: JobContext): Promise<Made> {
    const engine = await this.#ready()
    const output = { kind: 'image', file: join(r.dir, PICTURE), mime: 'image/png', width: r.width, height: r.height } as const
    if (signal.aborted) throw signal.reason as Error
    await this.#checkRun(engine, load, generate)
    if (signal.aborted) throw signal.reason as Error
    const loadKey = JSON.stringify(load)
    if (this.#loaded !== loadKey) {
      this.#loaded = null
      await engine.request('load', load).catch((error: unknown) => {
        if (error instanceof EngineError) this.#distrust(engine, error.code)
        throw error
      })
      this.#loaded = loadKey
      if (signal.aborted) throw signal.reason as Error
    }
    return new Promise((resolve, reject) => {
      let last: Progress = { fraction: 0 }
      const onEvent = (event: EngineEvent) => {
        if (event.event === 'progress') {
          const fraction = typeof event['fraction'] === 'number' ? event['fraction'] : 0
          const phase = phaseName(event['phase'])
          const eta = event['eta_seconds']
          last = { fraction, ...(phase ? { phase } : {}), ...(typeof eta === 'number' ? { etaSeconds: eta } : {}) }
          progress(last)
        } else if (event.event === 'preview') progress({ ...last, preview: true })
        else if (event.event === 'done') {
          signal.removeEventListener('abort', cancel)
          const status = event['status']
          if (status === 'ok') {
            const report = event['report'] as { seed_used?: number } | undefined
            resolve({ outputs: [output], seed: report?.seed_used ?? r.seed ?? 0 })
          } else if (status === 'cancelled') reject(signal.reason ?? new Error('cancelled'))
          else {
            const error = event['error'] as { code?: string; message?: string } | undefined
            const code = error?.code ?? 'error'
            this.#distrust(engine, code)
            reject(new EngineError(code, error?.message ?? '生成失败'))
          }
        }
      }
      // The start of the description names the picture in the log; the whole of it can run to paragraphs.
      const about = `"${r.prompt.length > 30 ? `${r.prompt.slice(0, 30)}…` : r.prompt}"`
      const started = engine.request('generate', generate, onEvent, about)
      const cancel = () => void engine.request('cancel', { id: started.id }).catch(() => undefined)
      signal.addEventListener('abort', cancel, { once: true })
      started.catch((error: unknown) => {
        engine.stopListening(started.id)
        signal.removeEventListener('abort', cancel)
        reject(error)
      })
    })
  }

  /** After a CUDA error the engine cannot be trusted: the next run starts a fresh one. */
  #distrust(engine: Engine, code: string): void {
    if (code === 'cuda') void engine.stop()
  }

  /**
   * The final request can differ from the UI preview (for example after adding the edit LoRA), so check this exact
   * load/generate pair on the engine that will run it. Only documented request, model, and compatibility refusals are
   * stable enough to reject here: a busy check, an old engine, or a temporary memory estimate still gets the engine's
   * normal run.
   */
  async #checkRun(engine: Engine, load: Record<string, unknown>, generate: Record<string, unknown>): Promise<void> {
    if (!this.#hello?.capabilities['check']) return
    try {
      const result = await engine.request<{ ok: boolean; error: { code: string; message: string } | null }>('check', { load, generate })
      if (result.ok || !result.error) return
      const { code, message } = result.error
      if (blocksRun(code)) throw new EngineError(code, message)
    } catch (error) {
      // Some older builds advertise the method but reject it at the protocol level.
      if (error instanceof EngineError && ['busy', 'method_not_found', 'out_of_memory'].includes(error.code)) return
      throw error
    }
  }
}
