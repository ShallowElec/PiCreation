/**
 * The backends that make pictures, as the app sees them. Plugins register backends in the plugin host; this keeps what
 * each one offers, knows which one the user picked, and turns a node's run into the requests that backend takes: one
 * picture per request, each written to a temporary file that the project then stores as an asset.
 */
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendCatalog, CheckResult, GenerateRequest, LibraryState, Progress } from '@picreation/plugin-api'
import type { BackendInfo, LibraryMethod, PluginSetting } from './shared/api'
import type { Input, Recipe } from './shared/image'
import type { Size, Step } from './shared/steps'
import { runEdit, type Bitmap, type Codec, type Engine } from './edits'

/** One run: a node's recipe and inputs as they were when the run was asked for. */
export interface Job {
  node: string
  recipe: Recipe
  inputs: Input[]
}

export interface Generated {
  bytes: Uint8Array
  width: number
  height: number
  seed: number
}

/** One edit step to run: the picture it reads, and the recipe whose model and sampling its engine calls use. */
interface EditJob {
  recipe: Recipe
  step: Step
  input: Size & { asset: string }
}

/** What runs a picture's jobs. `progress` gets the share of the whole job done, `preview` each preview PNG as it comes. */
export interface Runner {
  generate(job: Job, signal: AbortSignal, progress: (progress: Progress) => void, preview: (png: Uint8Array) => void): Promise<Generated[]>
  /** The step's output; `seed` is missing when no engine drew it. */
  edit(job: EditJob, signal: AbortSignal, progress: (progress: Progress) => void): Promise<Omit<Generated, 'seed'> & { seed?: number }>
}

/** How to reach backends: the plugin host, or a stand-in in tests. */
export interface BackendCalls {
  check(backend: string, request: GenerateRequest): Promise<CheckResult>
  generate(backend: string, request: GenerateRequest, signal: AbortSignal, progress: (p: Progress) => void): Promise<{ seed: number }>
  libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void>
}

/** A backend a plugin's manifest declares. */
export interface DeclaredBackend {
  id: string
  name: string
  plugin: string
}

const nothing = (problem: string): BackendCatalog => ({
  ready: false,
  problem,
  models: [],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  inputs: { init: false, references: false, controls: [] },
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
  catalog: BackendCatalog,
  assetPath: (asset: string) => string | null,
  output: string,
): GenerateRequest {
  const r = job.recipe
  const path = (input: Input) => {
    const file = assetPath(input.asset)
    if (!file) throw new Error('一张输入的图在项目里找不到了')
    return file
  }
  const init = job.inputs.find((i) => i.role === 'init')
  const references = job.inputs.filter((i) => i.role === 'reference')
  const control = job.inputs.find((i) => i.role === 'control')
  const adapter = r.control.adapter || catalog.inputs.controls[0]?.id
  if (control && !adapter) throw new Error('这个后端没有构图用的控制适配器')
  return {
    ...sampling(r),
    seed: r.seed === null ? null : (r.seed + index) % 2 ** 32,
    width: r.width,
    height: r.height,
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
    output,
  }
}

/** How long a run waits, in ms, for a backend that is still starting before it gives up. */
const START_WAIT_MS = 20_000

export class Backends {
  readonly #catalogs = new Map<string, BackendCatalog>()
  readonly #libraries = new Map<string, LibraryState>()
  /** Runs waiting for a backend to start, woken whenever a catalog arrives. */
  readonly #waiting = new Set<() => void>()
  readonly #changed: (info: BackendInfo) => void
  readonly #settings: (plugin: string) => PluginSetting[]
  #declared: DeclaredBackend[] = []
  #calls: BackendCalls | null = null
  #active: string

  constructor(active: string, settings: (plugin: string) => PluginSetting[], changed: (info: BackendInfo) => void) {
    this.#active = active
    this.#settings = settings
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

  info(): BackendInfo {
    const declared = this.#declared.find((d) => d.id === this.#active)
    const library = this.#libraries.get(this.#active)
    const catalog =
      this.#catalogs.get(this.#active) ??
      nothing(!this.#calls ? '正在启动插件' : declared ? '后端还在启动' : `没有找到后端 ${this.#active}，请在模型面板里换一个`)
    return {
      ...catalog,
      id: this.#active,
      name: declared?.name ?? this.#active,
      backends: this.#declared.map((d) => ({ id: d.id, name: d.name, ready: this.#catalogs.get(d.id)?.ready ?? false })),
      settings: declared ? this.#settings(declared.plugin) : [],
      ...(library ? { library } : {}),
    }
  }

  /** A runner that reads input pictures from a project's assets, and decodes them with `codec` for edit steps. */
  runner(assetPath: (asset: string) => string | null, codec: Codec): Runner {
    return {
      generate: (job, signal, progress, preview) => this.#generate(job, assetPath, signal, progress, preview),
      edit: async (job, signal, progress) => {
        const read = (asset: string) => {
          const file = assetPath(asset)
          if (!file) throw new Error('要编辑的图在项目里找不到了')
          return codec.read(file)
        }
        const engine: Engine = (init, mask, o) => this.#draw(job.recipe, codec, init, mask, o, signal, progress)
        const { bitmap, seed } = await runEdit(job.step, await read(job.input.asset), {
          codec,
          asset: read,
          engine,
          prompt: job.recipe.prompt,
        })
        return { bytes: await codec.encode(bitmap), width: bitmap.width, height: bitmap.height, ...(seed === undefined ? {} : { seed }) }
      },
    }
  }

  async check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult> {
    const { backend, catalog, calls } = this.#ready()
    return calls.check(backend, requestFor(job, 0, catalog, assetPath, join(tmpdir(), 'picreation-check.png')))
  }

  #ready(): { backend: string; catalog: BackendCatalog; calls: BackendCalls } {
    const info = this.info()
    if (!info.ready || !this.#calls) throw new Error(info.problem ?? '后端还没准备好')
    return { backend: this.#active, catalog: info, calls: this.#calls }
  }

  /** Like #ready, but first waits for the backend if it has not started yet: a run asked for at launch is not lost. */
  async #started(signal: AbortSignal): Promise<{ backend: string; catalog: BackendCatalog; calls: BackendCalls }> {
    const deadline = Date.now() + START_WAIT_MS
    while (!this.#catalogs.has(this.#active) && Date.now() < deadline && !signal.aborted) {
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
    return this.#ready()
  }

  async #generate(
    job: Job,
    assetPath: (asset: string) => string | null,
    signal: AbortSignal,
    progress: (progress: Progress) => void,
    preview: (png: Uint8Array) => void,
  ): Promise<Generated[]> {
    const { backend, catalog, calls } = await this.#started(signal)
    const dir = await mkdtemp(join(tmpdir(), 'picreation-run-'))
    try {
      const count = job.recipe.count
      const pictures: Generated[] = []
      for (let i = 0; i < count; i++) {
        const output = join(dir, `${i}.png`)
        const request = { ...requestFor(job, i, catalog, assetPath, output), preview: join(dir, `${i}.preview.png`) }
        const { seed } = await calls.generate(backend, request, signal, ({ preview: rewritten, ...p }) => {
          progress({ ...p, fraction: (i + Math.max(0, Math.min(1, p.fraction))) / count })
          // Read at once, before the next preview replaces the file. A preview that cannot be read is only a missed
          // look at the picture so far; the run goes on.
          if (rewritten)
            readFile(request.preview).then(preview, (error: unknown) => console.warn(`[runs] could not read a preview: ${String(error)}`))
        })
        pictures.push({ bytes: await readFile(output), width: request.width, height: request.height, seed })
      }
      return pictures
    } finally {
      await rm(dir, { recursive: true, force: true })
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
    progress: (progress: Progress) => void,
  ): Promise<{ bitmap: Bitmap; seed: number }> {
    const { backend, catalog, calls } = await this.#started(signal)
    if (!catalog.inputs.init) throw new Error('当前后端不能重绘')
    const dir = await mkdtemp(join(tmpdir(), 'picreation-edit-'))
    try {
      const [initFile, maskFile, output] = [join(dir, 'init.png'), join(dir, 'mask.png'), join(dir, 'out.png')]
      await writeFile(initFile, await codec.encode(init))
      if (mask) await writeFile(maskFile, await codec.encode(mask))
      const request: GenerateRequest = {
        ...sampling(recipe),
        prompt: o.prompt,
        seed: o.seed,
        width: init.width,
        height: init.height,
        init: { path: initFile, strength: o.strength },
        ...(mask ? { mask: maskFile } : {}),
        output,
      }
      const { seed } = await calls.generate(backend, request, signal, progress)
      return { bitmap: await codec.read(output), seed }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }

  #emit(): void {
    this.#changed(this.info())
  }
}
