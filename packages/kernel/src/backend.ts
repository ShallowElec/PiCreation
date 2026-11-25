/**
 * The backends that make pictures, videos and sound, as the app sees them. Plugins register backends in the plugin
 * host; this keeps what each one offers, knows which one the user picked, and turns a node's run into the requests that
 * backend takes: one per picture asked for, each writing into a temporary folder that the project then stores from.
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import type {
  BackendCatalog,
  CheckResult,
  Cost,
  Credentials,
  GenerateRequest,
  JobState,
  LibraryState,
  Made,
  Output,
  Progress,
} from '@picreation/plugin-api'
import type { BackendInfo, CredentialInfo, LibraryMethod, PluginSetting } from './shared/api'
import type { Input, Recipe } from './shared/image'
import type { Size, Step } from './shared/steps'
import { engineAsk, runEdit, type Bitmap, type Codec, type Engine, type Redraw } from './edits'

/** One run: a node's recipe and inputs as they were when the run was asked for. */
export interface Job {
  node: string
  recipe: Recipe
  inputs: Input[]
}

/** One edit step to run: the picture it reads, and the recipe whose model and sampling its engine calls use. */
interface EditJob {
  recipe: Recipe
  step: Step
  input: Size & { asset: string }
}

/** A run's progress as the queue shows it: the share done is always known, estimated when the backend did not say. */
export type RunProgress = Omit<Progress, 'fraction'> & { fraction: number }

/** What a run of a job reports, and where it starts. */
export interface GenerateHooks {
  signal: AbortSignal
  progress(progress: RunProgress): void
  /** Each preview PNG as it comes. */
  preview(png: Uint8Array): void
  /** Where to start after a restart: the first request not finished, and the state its backend handed over, if any. */
  from?: { index: number; state?: JobState }
  /** Request `index` was handed to a provider; `state` finds it again. */
  submitted(index: number, state: JobState): void
  /** Takes what request `index` made, with the seed it used, before its files are deleted. */
  made(index: number, made: Made & { seed: number }): Promise<void>
}

/** What runs a picture's jobs. */
export interface Runner {
  generate(job: Job, hooks: GenerateHooks): Promise<void>
  /** The step's output as PNG; `seed` is missing when no engine drew it, `cost` when that was free. */
  edit(
    job: EditJob,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
  ): Promise<{ bytes: Uint8Array; width: number; height: number; seed?: number; cost?: Cost }>
}

/** One call to a backend's `generate` (or its `resume`, with `state`). */
export interface Call {
  credentials: Credentials
  signal: AbortSignal
  progress(progress: Progress): void
  submitted(state: JobState): void
  state?: JobState
}

/** How to reach backends: the plugin host, or a stand-in in tests. */
export interface BackendCalls {
  check(backend: string, request: GenerateRequest, credentials: Credentials): Promise<CheckResult>
  generate(backend: string, request: GenerateRequest, call: Call): Promise<Made>
  balance(backend: string, credentials: Credentials): Promise<Cost | null>
  libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void>
}

/** A backend a plugin's manifest declares. */
export interface DeclaredBackend {
  id: string
  name: string
  plugin: string
}

/** The active backend, ready to take a request. */
interface Ready {
  backend: string
  catalog: BackendCatalog
  calls: BackendCalls
  credentials: Credentials
}

/** A plugin's credentials as the page sees them, their values, and the title of the first one it needs that is missing. */
export interface PluginCredentials {
  fields: CredentialInfo[]
  values: Credentials
  missing?: string
}

const nothing = (problem: string): BackendCatalog => ({
  ready: false,
  problem,
  models: [],
  capabilities: [],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
})

/** A recipe's model and sampling in a request's terms. */
const sampling = (r: Recipe) => ({
  prompt: r.prompt,
  negative: r.negative,
  model: r.model,
  tier: r.tier,
  vae: r.vae,
  loras: r.loras,
  sampler: r.sampler,
  scheduler: r.scheduler,
  steps: r.steps,
  cfg: r.cfg,
  shift: r.shift,
})

/**
 * The request for picture `index` of a job: the recipe in the backend's terms, and the input pictures as files.
 * A fixed seed counts up from picture to picture, so a run of several gives different pictures that can be made again.
 */
export function requestFor(
  job: Job,
  index: number,
  catalog: Pick<BackendCatalog, 'controls'>,
  assetPath: (asset: string) => string | null,
  dir: string,
): GenerateRequest {
  const r = job.recipe
  const path = (input: Input) => {
    const file = assetPath(input.asset)
    if (!file) throw new Error('一张输入的图在项目里找不到了')
    return file
  }
  const role = (name: Input['role']) => job.inputs.find((i) => i.role === name)
  const [init, control, first, last] = [role('init'), role('control'), role('first'), role('last')]
  const references = job.inputs.filter((i) => i.role === 'reference')
  const adapter = r.control.adapter || catalog.controls[0]?.id
  if (control && !adapter) throw new Error('这个后端没有构图用的控制适配器')
  return {
    kind: r.output,
    ...sampling(r),
    seed: r.seed === null ? null : (r.seed + index) % 2 ** 32,
    width: r.width,
    height: r.height,
    ...(r.output === 'image' ? {} : { duration: r.duration }),
    ...(r.output === 'video' ? { fps: r.fps } : {}),
    ...(init ? { init: { path: path(init), strength: r.strength } } : {}),
    ...(references.length ? { references: references.map(path) } : {}),
    ...(control && adapter
      ? {
          control: {
            adapter,
            kind: r.control.kind,
            path: path(control),
            strength: r.control.strength,
            start: r.control.start,
            end: r.control.end,
          },
        }
      : {}),
    ...(first ? { firstFrame: path(first) } : {}),
    ...(last ? { lastFrame: path(last) } : {}),
    dir,
  }
}

/** One engine call of an edit step at `size`: its picture, and mask if any, are files in `dir`; it writes into `dir/out`. */
function editRequest(recipe: Recipe, o: Parameters<Engine>[2], size: Size, mask: boolean, dir: string): GenerateRequest {
  return {
    kind: 'image',
    ...sampling(recipe),
    prompt: o.prompt,
    seed: o.seed,
    width: size.width,
    height: size.height,
    init: { path: join(dir, 'init.png'), strength: o.strength },
    ...(mask ? { mask: join(dir, 'mask.png') } : {}),
    dir: join(dir, 'out'),
  }
}

/** Why `model` cannot redraw a picture, all of it or only where a mask lets through, or null when it can. */
function redrawBlocker(catalog: BackendCatalog, model: string, masked: boolean): string | null {
  const can = catalog.models.find((m) => m.id === model)?.capabilities ?? catalog.capabilities
  if (can.includes(masked ? 'inpaint' : 'image-to-image')) return null
  return masked ? '当前模型不能局部重绘' : '当前模型不能重绘'
}

/** How long a run waits, in ms, for a backend that is still starting before it gives up. */
const START_WAIT_MS = 20_000
/** An estimate stops short of done: a run that takes longer than usual should not sit at 100 %. */
const ESTIMATE_CAP = 0.95

/**
 * Progress for a request that reports none of its own share: estimated from the time since it started against how
 * long the model usually takes, when the model says.
 */
export function estimated(p: Progress, elapsedSeconds: number, typicalSeconds: number | undefined, last: number): RunProgress {
  if (p.fraction !== undefined) return { ...p, fraction: p.fraction }
  if (!typicalSeconds) return { ...p, fraction: last }
  return {
    ...p,
    fraction: Math.max(last, Math.min(ESTIMATE_CAP, elapsedSeconds / typicalSeconds)),
    ...(p.etaSeconds === undefined ? { etaSeconds: Math.max(0, typicalSeconds - elapsedSeconds) } : {}),
  }
}

/** What a request made, refused when it made nothing or wrote outside its folder, which the app would then read. */
function validOutputs(made: Made, dir: string): Made {
  if (!made.outputs.length) throw new Error('后端没有给出结果')
  const inside = (file: string | undefined) => file === undefined || resolve(file).startsWith(resolve(dir) + sep)
  if (!made.outputs.every((o: Output) => inside(o.file) && inside(o.kind === 'video' ? o.poster : undefined))) {
    throw new Error('后端把结果写到了它的文件夹之外')
  }
  return made
}

export class Backends {
  readonly #catalogs = new Map<string, BackendCatalog>()
  readonly #libraries = new Map<string, LibraryState>()
  /** Runs waiting for a backend to start, woken whenever a catalog arrives. */
  readonly #waiting = new Set<() => void>()
  readonly #changed: (info: BackendInfo) => void
  readonly #settings: (plugin: string) => PluginSetting[]
  readonly #credentials: (plugin: string) => PluginCredentials
  #declared: DeclaredBackend[] = []
  #calls: BackendCalls | null = null
  #active: string

  constructor(
    active: string,
    settings: (plugin: string) => PluginSetting[],
    credentials: (plugin: string) => PluginCredentials,
    changed: (info: BackendInfo) => void,
  ) {
    this.#active = active
    this.#settings = settings
    this.#credentials = credentials
    this.#changed = changed
  }

  /** The backends the plugins declare, and how to reach them, once the plugins are found. */
  attach(declared: DeclaredBackend[], calls: BackendCalls): void {
    this.#declared = declared
    this.#calls = calls
    this.#emit()
  }

  /** A backend's catalog changed; `null` when it is gone. */
  catalog(backend: string, catalog: BackendCatalog | null): void {
    if (catalog) this.#catalogs.set(backend, catalog)
    else this.#catalogs.delete(backend)
    for (const wake of this.#waiting) wake()
    this.#emit()
  }

  /** A backend's library changed; `null` when it is gone. */
  library(backend: string, state: LibraryState | null): void {
    if (state) this.#libraries.set(backend, state)
    else this.#libraries.delete(backend)
    if (backend === this.#active) this.#emit()
  }

  /** Acts on the active backend's library. */
  libraryCall(method: LibraryMethod, args: unknown[]): Promise<void> {
    if (!this.#calls || !this.#libraries.has(this.#active)) throw new Error('这个后端没有可管理的引擎和模型')
    return this.#calls.libraryCall(this.#active, method, args)
  }

  /** Makes `backend` the one that runs pictures. Before the plugins are found any id is taken, and checked by `info`. */
  use(backend: string): void {
    if (this.#calls && !this.#declared.some((d) => d.id === backend)) throw new Error(`没有名为 ${backend} 的后端`)
    this.#active = backend
    this.#emit()
  }

  /** Re-reads the active backend's plugin settings, after the user changed one. */
  refresh(): void {
    this.#emit()
  }

  /** A backend's catalog, or an empty one saying why there is none. */
  #catalogOf(backend: string): BackendCatalog {
    const declared = this.#declared.some((d) => d.id === backend)
    return (
      this.#catalogs.get(backend) ??
      nothing(!this.#calls ? '正在启动插件' : declared ? '后端还在启动' : `没有找到后端 ${backend}，请在模型面板里换一个`)
    )
  }

  /** The backend that offers `model`: the active one when it does, else the first other that is ready and does. */
  #ownerOf(model: string): string | undefined {
    const offers = (id: string) => this.#catalogs.get(id)?.models.some((m) => m.id === model)
    if (offers(this.#active)) return this.#active
    return this.#declared.find((d) => this.#catalogs.get(d.id)?.ready && offers(d.id))?.id
  }

  info(): BackendInfo {
    const declared = this.#declared.find((d) => d.id === this.#active)
    const library = this.#libraries.get(this.#active)
    const catalog = this.#catalogOf(this.#active)
    const others = this.#declared.filter((d) => d.id !== this.#active && this.#catalogs.get(d.id)?.ready)
    const models = [{ id: this.#active, catalog }, ...others.map((d) => ({ id: d.id, catalog: this.#catalogOf(d.id) }))].flatMap(
      ({ id, catalog: c }) => c.models.map((m) => ({ ...m, capabilities: m.capabilities ?? c.capabilities, backend: id })),
    )
    return {
      ...catalog,
      models,
      id: this.#active,
      name: declared?.name ?? this.#active,
      backends: this.#declared.map((d) => {
        const c = this.#catalogs.get(d.id)
        const missing = this.#credentials(d.plugin).missing
        return {
          id: d.id,
          name: d.name,
          plugin: d.plugin,
          ready: c?.ready ?? false,
          ...(c?.cloud ? { cloud: true } : {}),
          ...(missing ? { missing } : {}),
        }
      }),
      settings: declared ? this.#settings(declared.plugin) : [],
      credentials: declared ? this.#credentials(declared.plugin).fields : [],
      ...(library ? { library } : {}),
    }
  }

  /** What is left on the active backend's account; null when it does not tell. */
  async balance(): Promise<Cost | null> {
    const { backend, calls, credentials } = this.#reach(this.#active)
    return calls.balance(backend, credentials)
  }

  /** A runner that reads input pictures from a project's assets, and decodes them with `codec` for edit steps. */
  runner(assetPath: (asset: string) => string | null, codec: Codec): Runner {
    return {
      generate: (job, hooks) => this.#generate(job, assetPath, hooks),
      edit: async (job, signal, progress) => {
        const read = (asset: string) => {
          const file = assetPath(asset)
          if (!file) throw new Error('要编辑的图在项目里找不到了')
          return codec.read(file)
        }
        const engine: Engine = (init, mask, o) => this.#draw(job.recipe, codec, init, mask, o, signal, progress)
        const { bitmap, seed, cost } = await runEdit(job.step, await read(job.input.asset), {
          codec,
          asset: read,
          engine,
          prompt: job.recipe.prompt,
        })
        return {
          bytes: await codec.encode(bitmap),
          width: bitmap.width,
          height: bitmap.height,
          ...(seed === undefined ? {} : { seed }),
          ...(cost ? { cost } : {}),
        }
      },
    }
  }

  async check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult> {
    const { backend, catalog, calls, credentials } = this.#ready(job.recipe.model)
    return calls.check(backend, requestFor(job, 0, catalog, assetPath, join(tmpdir(), 'picreation-check')), credentials)
  }

  /** Whether the engine call of edit `step` drawing a picture of `size` would run, and what it would cost. */
  async checkEdit(recipe: Recipe, step: Redraw, size: Size): Promise<CheckResult> {
    const { backend, catalog, calls, credentials } = this.#ready(recipe.model)
    const ask = engineAsk(step, recipe.prompt)
    const blocker = redrawBlocker(catalog, recipe.model, ask.masked)
    if (blocker) return { ok: false, reason: blocker }
    return calls.check(backend, editRequest(recipe, ask, size, ask.masked, join(tmpdir(), 'picreation-check')), credentials)
  }

  /** The backend that runs `model`, ready to take a request; the active one when no backend offers it. */
  #ready(model: string): Ready {
    return this.#reach(this.#ownerOf(model) ?? this.#active)
  }

  #reach(backend: string): Ready {
    const catalog = this.#catalogOf(backend)
    if (!catalog.ready || !this.#calls) throw new Error(catalog.problem ?? '后端还没准备好')
    const declared = this.#declared.find((d) => d.id === backend)
    const credentials = declared ? this.#credentials(declared.plugin) : { fields: [], values: {} }
    if (credentials.missing) throw new Error(`请先在「设置 › 插件」中填写「${declared?.name ?? backend}」的${credentials.missing}`)
    return { backend, catalog, calls: this.#calls, credentials: credentials.values }
  }

  /** Like #ready, but first waits for the backend if it has not started yet: a run asked for at launch is not lost. */
  async #started(signal: AbortSignal, model: string): Promise<Ready> {
    const deadline = Date.now() + START_WAIT_MS
    // Until every backend has reported, the one that offers the model may still be starting.
    const waiting = () => !this.#ownerOf(model) && !this.#declared.every((d) => this.#catalogs.has(d.id))
    while ((!this.#calls || waiting()) && Date.now() < deadline && !signal.aborted) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer)
          this.#waiting.delete(wake)
          resolve()
        }
        const timer = setTimeout(wake, deadline - Date.now())
        this.#waiting.add(wake)
        signal.addEventListener('abort', wake, { once: true })
      })
    }
    if (signal.aborted) throw signal.reason as Error
    return this.#ready(model)
  }

  async #generate(job: Job, assetPath: (asset: string) => string | null, hooks: GenerateHooks): Promise<void> {
    const { signal } = hooks
    const { backend, catalog, calls, credentials } = await this.#started(signal, job.recipe.model)
    const count = job.recipe.count
    const typical = catalog.models.find((m) => m.id === job.recipe.model)?.seconds
    for (let i = hooks.from?.index ?? 0; i < count; i++) {
      const dir = await mkdtemp(join(tmpdir(), 'picreation-run-'))
      try {
        const request = { ...requestFor(job, i, catalog, assetPath, dir), preview: join(dir, 'preview.png') }
        const started = Date.now()
        let last = 0
        const state = i === hooks.from?.index ? hooks.from.state : undefined
        const made = await calls.generate(backend, request, {
          credentials,
          signal,
          ...(state === undefined ? {} : { state }),
          submitted: (s) => hooks.submitted(i, s),
          progress: ({ preview: rewritten, ...p }) => {
            const now = estimated(p, (Date.now() - started) / 1000, typical, last)
            last = Math.max(0, Math.min(1, now.fraction))
            hooks.progress({ ...now, fraction: (i + last) / count })
            // Read at once, before the next preview replaces the file. A preview that cannot be read is only a missed
            // look at the picture so far; the run goes on.
            if (rewritten)
              readFile(request.preview).then(hooks.preview, (error: unknown) =>
                console.warn(`[runs] could not read a preview: ${String(error)}`),
              )
          },
        })
        await hooks.made(i, { ...validOutputs(made, dir), seed: made.seed ?? request.seed ?? 0 })
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
  }

  /** One engine call of an edit step, with its pictures as files in a folder of its own. */
  async #draw(
    recipe: Recipe,
    codec: Codec,
    init: Bitmap,
    mask: Bitmap | null,
    o: Parameters<Engine>[2],
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
  ): Promise<{ bitmap: Bitmap; seed: number; cost?: Cost }> {
    const { backend, catalog, calls, credentials } = await this.#started(signal, recipe.model)
    const blocker = redrawBlocker(catalog, recipe.model, !!mask)
    if (blocker) throw new Error(blocker)
    const dir = await mkdtemp(join(tmpdir(), 'picreation-edit-'))
    try {
      const request = editRequest(recipe, o, init, !!mask, dir)
      await writeFile(join(dir, 'init.png'), await codec.encode(init))
      if (mask) await writeFile(join(dir, 'mask.png'), await codec.encode(mask))
      await mkdir(request.dir)
      let last = 0
      const made = validOutputs(
        await calls.generate(backend, request, {
          credentials,
          signal,
          // An edit step runs again after a restart rather than being picked up, so there is nothing to keep.
          submitted: () => undefined,
          progress: (p) => {
            last = p.fraction ?? last
            progress({ ...p, fraction: last })
          },
        }),
        request.dir,
      )
      const picture = made.outputs.find((output) => output.kind === 'image')
      if (!picture) throw new Error('后端没有画出图片')
      return { bitmap: await codec.read(picture.file), seed: made.seed ?? o.seed ?? 0, ...(made.cost ? { cost: made.cost } : {}) }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  #emit(): void {
    this.#changed(this.info())
  }
}
