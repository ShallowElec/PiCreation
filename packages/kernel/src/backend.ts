/**
 * The backends that make pictures, videos and sound, as the app sees them. Plugins register backends in the plugin
 * host; this keeps what each one offers, knows which one the user picked, and turns a node's run into the requests that
 * backend takes: one per picture asked for, each writing into a temporary folder that the project then stores from.
 */
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import type {
  BackendCatalog,
  Capability,
  CheckResult,
  Choice,
  Cost,
  Credentials,
  GenerateRequest,
  JobState,
  LibraryState,
  Made,
  MediaKind,
  ModelChoice,
  ModelEntry,
  Output,
  Progress,
  RequestDescription,
} from '@picreation/plugin-api'
import { outsideDefinition, refusedKey } from '@picreation/provider-kit'
import { capabilityVerb } from '@picreation/provider-kit/verbs'
import type { BackendInfo, CredentialInfo, KeyCheck, LibraryMethod, PipelineInfo, PluginSetting, UpdatePolicy } from './shared/api'
import { capabilitiesOf, sumCosts, type Input, type Provenance, type Recipe } from './shared/image'
import { autoV2, cloudModelId, entryFor, familyOf } from './shared/models'
import type { Box, Size } from './shared/steps'
import type { Bitmap, Codec } from './edits'
import { masked } from './masked'
import type { ProviderHealth } from './providerHealth'
import type { RequestFolders } from './requestFolders'
import {
  engineLimits,
  redraw,
  redrawPasses,
  redrawPlan,
  type Engine,
  type EngineAsk,
  instruct,
  instructPlan,
  maskBox,
  type EngineLimits,
  type InstructEngine,
  type InstructSpec,
  type Redrawn,
  type RedrawSpec,
} from './redraw'

/** One run: a node's recipe and inputs as they were when the run was asked for. */
export interface Job {
  node: string
  recipe: Recipe
  inputs: Input[]
}

/**
 * One engine task, such as cutting a picture's subject out: what to do, the files it works on and the size of what it
 * makes. `recipe` is the picture's: its model is tried for the task, and the request's sampling starts from it.
 */
export interface TaskCall {
  task: Capability
  recipe: Recipe
  /** The model the user chose for the task; left out or '', the app chooses (`Backends.task`). */
  model?: string
  /** What it makes; a picture unless said. */
  kind?: MediaKind
  media?: string[]
  /** Pictures it follows; for `instruct-edit`, the one picture it changes. */
  references?: string[]
  prompt?: string
  params?: Record<string, JobState>
  width: number
  height: number
  duration?: number
  seed?: number | null
}

/**
 * A run's progress as the queue shows it: the share done is always known, estimated when the backend did not say. A run
 * on this machine's GPU also says how much of its memory is in use.
 */
export type RunProgress = Omit<Progress, 'fraction'> & { fraction: number; vram?: Vram }

/** The memory in use on the GPU a run uses, and all it has. */
interface Vram {
  usedBytes: number
  totalBytes: number
}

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
  /** The backend's own form of `request`; null when it has none. */
  describe(backend: string, request: GenerateRequest): Promise<RequestDescription | null>
  generate(backend: string, request: GenerateRequest, call: Call): Promise<Made>
  balance(backend: string, credentials: Credentials): Promise<Cost | null>
  libraryCall(backend: string, method: LibraryMethod, args: unknown[]): Promise<void>
}

/** A backend a plugin's manifest declares. */
export interface DeclaredBackend {
  id: string
  name: string
  plugin: string
  /** The version of the plugin, which each result it makes records. */
  version: string
  /** Its plugin was written by an agent from a platform's docs, so its errors count towards a repair (providerHealth.ts). */
  generated?: boolean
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

/** A catalog that offers nothing, saying why. */
export const nothing = (problem: string): BackendCatalog => ({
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

/**
 * One engine call of an edit step at `size`: its picture, and mask if any, are files in `dir`; it writes into `dir/out`.
 * With `adapter`, the picture is also its own control image, of the kind `o.control` asks for.
 */
function editRequest(recipe: Recipe, o: EngineAsk, size: Size, mask: boolean, dir: string, adapter?: string): GenerateRequest {
  const init = join(dir, 'init.png')
  return {
    kind: 'image',
    ...sampling(recipe),
    prompt: o.prompt,
    seed: o.seed,
    width: size.width,
    height: size.height,
    init: { path: init, strength: o.strength },
    ...(mask ? { mask: join(dir, 'mask.png') } : {}),
    ...(adapter && o.control
      ? { control: { adapter, kind: o.control.kind, path: init, strength: o.control.strength, start: 0, end: 1 } }
      : {}),
    dir: join(dir, 'out'),
  }
}

/** Why `model` cannot redraw a picture, all of it or only where a mask lets through, or null when it can. */
function redrawBlocker(catalog: BackendCatalog, model: string, masked: boolean): string | null {
  const capability = masked ? 'inpaint' : 'image-to-image'
  return capabilitiesOf(catalog, model).includes(capability) ? null : `当前模型不能${capabilityVerb(capability)}`
}

/** `wanted` when the backend lists it or lists none, else the first it lists. */
const listed = (list: string[], wanted: string) => (list.length === 0 || list.includes(wanted) ? wanted : (list[0] ?? wanted))

/** The request for a task on `model` of `catalog`, writing into `dir`. */
function taskRequest(call: TaskCall, catalog: BackendCatalog, model: ModelChoice, dir: string): GenerateRequest {
  const r = call.recipe
  return {
    kind: call.kind ?? 'image',
    ...sampling(r),
    // A tier, VAE, LoRAs and sampler name things of the recipe's model and backend; another model starts from its own.
    ...(model.id === r.model
      ? {}
      : {
          negative: '',
          tier: model.tiers[0] ?? '',
          vae: '',
          loras: [],
          sampler: listed(catalog.samplers, r.sampler),
          scheduler: listed(catalog.schedulers, r.scheduler),
        }),
    model: model.id,
    task: call.task,
    prompt: call.prompt ?? '',
    seed: call.seed ?? null,
    width: call.width,
    height: call.height,
    ...(call.duration === undefined ? {} : { duration: call.duration }),
    ...(call.media ? { media: call.media } : {}),
    ...(call.references ? { references: call.references } : {}),
    ...(call.params ? { params: call.params } : {}),
    dir,
  }
}

/** A path on the kernel's machine: POSIX, in the home folder, on a Windows drive, or on a share. */
const ABSOLUTE = /^(?:\/(?!\/)|~[\\/]|[A-Za-z]:[\\/]|\\\\)/
/** An id that names a path after a prefix of its own, such as ComfyUI's `workflow:/home/…/flux.json`. */
const PREFIXED = /^([A-Za-z][\w+.-]*:)(.*)$/s

/**
 * `value` as a page may show it: every string that is a path, alone or after an id's prefix, cut to its file name,
 * which is all a page needs to tell the files apart, and every occurrence of one of `secrets` masked. A string equal to
 * one in `keep` is the user's own words, such as the description, which may well start with a slash; it is kept by
 * value, as a backend's own form of the request puts those words under keys of its own, such as ComfyUI's `text`.
 */
function redacted(value: unknown, secrets: string[], keep: ReadonlySet<string>): unknown {
  if (typeof value === 'string') {
    if (keep.has(value)) return value
    const name = (path: string) => path.split(/[\\/]/).findLast((part) => part !== '') ?? ''
    const [, prefix = '', rest = ''] = PREFIXED.exec(value) ?? []
    return masked(ABSOLUTE.test(value) ? name(value) : ABSOLUTE.test(rest) ? `${prefix}${name(rest)}` : value, secrets)
  }
  if (Array.isArray(value)) return value.map((v) => redacted(v, secrets, keep))
  if (typeof value !== 'object' || value === null) return value
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redacted(v, secrets, keep)]))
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
  /** The backends that have reported at least once; one that later drops out is not starting again. */
  readonly #reported = new Set<string>()
  /** Each backend's library as it reported it, before its update policy is applied (`#shownLibrary`). */
  readonly #libraries = new Map<string, LibraryState>()
  /** The engine builds an `auto` policy has started updating, by backend and item, so each is started once. */
  readonly #autoUpdated = new Set<string>()
  /** The last key check of each backend, with a fingerprint of the credentials it checked. */
  readonly #keyChecks = new Map<string, { of: string; check: KeyCheck }>()
  readonly #updates: (backend: string) => UpdatePolicy
  /** The app's model library, which tells the hash and family of a model whose file a backend names. */
  #files: ModelEntry[] = []
  /** Runs waiting for a backend to start, woken whenever a catalog arrives. */
  readonly #waiting = new Set<() => void>()
  readonly #changed: (info: BackendInfo) => void
  readonly #settings: (plugin: string) => PluginSetting[]
  readonly #credentials: (plugin: string) => PluginCredentials
  #declared: DeclaredBackend[] = []
  #calls: BackendCalls | null = null
  #active: string
  readonly #requests: Pick<RequestFolders, 'root' | 'folder'>
  readonly #health: Pick<ProviderHealth, 'record'> | undefined

  constructor(
    active: string,
    settings: (plugin: string) => PluginSetting[],
    credentials: (plugin: string) => PluginCredentials,
    changed: (info: BackendInfo) => void,
    requests: Pick<RequestFolders, 'root' | 'folder'>,
    health?: Pick<ProviderHealth, 'record'>,
    updates: (backend: string) => UpdatePolicy = () => 'notify',
  ) {
    this.#updates = updates
    this.#active = active
    this.#settings = settings
    this.#credentials = credentials
    this.#changed = changed
    this.#requests = requests
    this.#health = health
  }

  /** The backends the plugins declare, and how to reach them, once the plugins are found. */
  attach(declared: DeclaredBackend[], calls: BackendCalls): void {
    this.#declared = declared
    this.#calls = calls
    this.#emit()
  }

  /** A backend's catalog changed; `null` when it is gone. */
  catalog(backend: string, catalog: BackendCatalog | null): void {
    if (catalog) {
      this.#catalogs.set(backend, catalog)
      this.#reported.add(backend)
    } else this.#catalogs.delete(backend)
    for (const wake of this.#waiting) wake()
    this.#emit()
  }

  /** A backend's library changed; `null` when it is gone. Every backend's shows in the 引擎与平台 place. */
  library(backend: string, state: LibraryState | null): void {
    if (state) this.#libraries.set(backend, state)
    else this.#libraries.delete(backend)
    this.#autoUpdate(backend)
    this.#emit()
  }

  /** The user changed how `backend` takes newer engine builds; an `auto` one takes what is listed now at once. */
  updatePolicyChanged(backend: string): void {
    this.#autoUpdate(backend)
    this.#emit()
  }

  /**
   * Under `auto`, starts the update of the engine build in use once its backend lists a newer one. Only the one in use:
   * the builds kept to go back to are there as they were. Each is started once a session, so an update the user
   * cancelled or that failed is not started over and over.
   */
  #autoUpdate(backend: string): void {
    const library = this.#libraries.get(backend)
    if (!library || !this.#calls || this.#updates(backend) !== 'auto') return
    for (const item of library.items) {
      const key = `${backend}\n${item.id}`
      if (item.kind !== 'engine' || !item.active || item.state !== 'update' || this.#autoUpdated.has(key)) continue
      this.#autoUpdated.add(key)
      this.#calls.libraryCall(backend, 'download', [item.id]).catch((error: unknown) => {
        console.warn(`[backends] could not update ${item.id} of ${backend}: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  /** `backend`'s library as the page sees it: a `pinned` engine shows no newer build, only the one it has. */
  #shownLibrary(backend: string): LibraryState | undefined {
    const library = this.#libraries.get(backend)
    if (!library || this.#updates(backend) !== 'pinned') return library
    return {
      ...library,
      items: library.items.map((i) => (i.kind === 'engine' && i.state === 'update' ? { ...i, state: 'installed' as const } : i)),
    }
  }

  /** The app's model library changed. */
  libraryModels(models: ModelEntry[]): void {
    this.#files = models
    this.#emit()
  }

  /** Every backend's library, by backend id. */
  libraries(): [string, LibraryState][] {
    return [...this.#libraries]
  }

  /**
   * The models `job` runs with, as the backend that owns its model names them: the files on this machine of its model,
   * its LoRAs and its VAE, and, of a platform, its model's id in the 模型库.
   */
  uses(job: Job): { files: string[]; ids: string[] } {
    const backend = this.#ownerOf(job.recipe.model)
    const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
    if (backend === undefined || !catalog) return { files: [], ids: [] }
    const r = job.recipe
    const model = catalog.models.find((c) => c.id === r.model)
    const choices = [model, ...r.loras.map((l) => catalog.loras.find((c) => c.id === l.id)), catalog.vaes.find((c) => c.id === r.vae)]
    return {
      files: choices.flatMap((c) => (c?.file === undefined ? [] : [c.file])),
      ids: catalog.cloud && model && model.file === undefined ? [cloudModelId(backend, model.id)] : [],
    }
  }

  /** Acts on `backend`'s library, the active backend's when none is named. */
  libraryCall(method: LibraryMethod, args: unknown[], backend = this.#active): Promise<void> {
    if (!this.#calls || !this.#libraries.has(backend)) throw new Error('这个后端没有可管理的引擎和模型')
    return this.#calls.libraryCall(backend, method, args)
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
    const library = this.#shownLibrary(this.#active)
    const catalog = this.#catalogOf(this.#active)
    // The active backend's models come first and give a new picture its model; until it has reported or cannot, another
    // backend that was quicker to start must not stand in for it.
    const starting = declared !== undefined && !this.#reported.has(this.#active)
    const others = !starting ? this.#declared.filter((d) => d.id !== this.#active && this.#catalogs.get(d.id)?.ready) : []
    const models = [{ id: this.#active, catalog }, ...others.map((d) => ({ id: d.id, catalog: this.#catalogOf(d.id) }))].flatMap(
      ({ id, catalog: c }) =>
        c.models.map((m) => {
          const sha256 = m.file === undefined ? undefined : entryFor(this.#files, m.file)?.sha256
          const family = familyOf(m, this.#files)
          return {
            ...m,
            capabilities: m.capabilities ?? c.capabilities,
            backend: id,
            ...(sha256 ? { sha256 } : {}),
            ...(family ? { family } : {}),
          }
        }),
    )
    return {
      ...catalog,
      models,
      id: this.#active,
      name: declared?.name ?? this.#active,
      backends: this.#declared.map((d) => {
        const c = this.#catalogs.get(d.id)
        const { vaes, loras, samplers, schedulers, controls, problem } = this.#catalogOf(d.id)
        const { missing, values } = this.#credentials(d.plugin)
        const shown = this.#shownLibrary(d.id)
        const update = this.#updates(d.id)
        const checked = this.#keyChecks.get(d.id)
        return {
          id: d.id,
          name: d.name,
          plugin: d.plugin,
          ready: c?.ready ?? false,
          ...(c?.cloud ? { cloud: true } : {}),
          ...(!c?.ready && problem ? { problem } : {}),
          ...(!this.#reported.has(d.id) ? { starting: true as const } : {}),
          ...(c?.engine ? { engine: c.engine } : {}),
          ...(c ? { modelCount: c.models.length } : {}),
          ...(shown ? { library: shown } : {}),
          ...(update !== 'notify' ? { update } : {}),
          ...(missing ? { missing } : {}),
          ...(checked && checked.of === fingerprint(values) ? { key: checked.check } : {}),
          offers: { vaes, loras, samplers, schedulers, controls },
        }
      }),
      settings: declared ? this.#settings(declared.plugin) : [],
      credentials: declared ? this.#credentials(declared.plugin).fields : [],
      ...(library ? { library } : {}),
      ...(!this.#calls || starting ? { starting: true as const } : {}),
    }
  }

  /**
   * What `job` is run by: the backend that owns its model, its plugin and engine, and the files of the backend's catalog
   * its recipe uses, hashed when the library has them. Undefined when no ready backend offers the model any more.
   */
  provenance(job: Job): Omit<Provenance, 'app'> | undefined {
    const backend = this.#ownerOf(job.recipe.model)
    const declared = this.#declared.find((d) => d.id === backend)
    const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
    if (!declared || !catalog) return undefined
    const used = (kind: Provenance['models'][number]['kind'], choices: Choice[], id: string): Provenance['models'] => {
      const choice = choices.find((c) => c.id === id)
      if (!choice) return []
      const sha256 = choice.file === undefined ? undefined : entryFor(this.#files, choice.file)?.sha256
      return [{ kind, id, name: choice.name, ...(sha256 ? { sha256 } : {}) }]
    }
    const r = job.recipe
    // The adapter a request gets, as requestFor picks it: only a run with a layout input uses one.
    const adapter = job.inputs.some((i) => i.role === 'control') ? r.control.adapter || catalog.controls[0]?.id : undefined
    return {
      backend: { id: declared.id, plugin: declared.plugin, version: declared.version },
      ...(catalog.engine ? { engine: { name: catalog.engine.name, version: catalog.engine.version } } : {}),
      models: [
        ...used('model', catalog.models, r.model),
        ...r.loras.flatMap((l) => used('lora', catalog.loras, l.id)),
        ...used('vae', catalog.vaes, r.vae),
        ...(adapter === undefined ? [] : used('control', catalog.controls, adapter)),
      ],
    }
  }

  /**
   * What `job`'s first picture would be sent as, who would run it and with which files, and the backend's own form of
   * the request when it has one; see PipelineInfo. Paths are cut to file names and the plugin's credentials masked, as
   * the page that shows it to be copied may be on another machine.
   */
  async pipeline(
    job: Job,
    assetPath: (asset: string) => string | null,
  ): Promise<Pick<PipelineInfo, 'request' | 'backend' | 'models' | 'description'>> {
    const owner = this.#ownerOf(job.recipe.model)
    const declared = this.#declared.find((d) => d.id === owner)
    const request = requestFor(job, 0, this.#catalogOf(owner ?? this.#active), assetPath, join(this.#requests.root, 'run'))
    const made = this.provenance(job)
    const description = owner !== undefined && this.#calls ? await this.#calls.describe(owner, request) : null
    const secrets = declared ? Object.values(this.#credentials(declared.plugin).values) : []
    const info: Pick<PipelineInfo, 'request' | 'backend' | 'models' | 'description'> = {
      request,
      ...(made && declared ? { backend: { ...made.backend, name: declared.name, ...(made.engine ? { engine: made.engine } : {}) } } : {}),
      models: (made?.models ?? []).map((m) => (m.sha256 ? { ...m, autov2: autoV2(m.sha256) } : m)),
      ...(description ? { description } : {}),
    }
    // A model's id can hold a path too, such as an imported ComfyUI workflow's.
    return redacted(info, secrets, new Set([request.prompt, request.negative])) as typeof info
  }

  /**
   * Asks `backend`'s platform whether it takes the key saved for its plugin, through the balance call, which spends
   * nothing; what it found shows with the backend until the credentials change. Only the platform refusing the key
   * makes it invalid: no connection, too many requests or an empty account say nothing of the key. The reason goes to
   * every page, so the key is masked out of it, as a platform's answer can echo it.
   */
  async checkKey(backend: string): Promise<KeyCheck> {
    const declared = this.#declared.find((d) => d.id === backend)
    if (!declared || !this.#calls) throw new Error(`没有名为 ${backend} 的后端`)
    const { values, missing } = this.#credentials(declared.plugin)
    if (missing) throw new Error(`请先填写${missing}`)
    let check: KeyCheck
    try {
      const balance = await this.#calls.balance(backend, values)
      check = balance ? { state: 'valid', balance } : { state: 'unknown' }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const reason = masked(message, Object.values(values))
      check = refusedKey(message) ? { state: 'invalid', reason } : { state: 'unknown', reason }
    }
    this.#keyChecks.set(backend, { of: fingerprint(values), check })
    this.#emit()
    return check
  }

  /** A runner that reads input pictures from a project's assets. */
  runner(assetPath: (asset: string) => string | null): Runner {
    return { generate: (job, hooks) => this.#generate(job, assetPath, hooks) }
  }

  /** `spec` drawn again by `recipe`'s model, within the limits its catalog declares; see redraw.ts. */
  async redraw(
    recipe: Recipe,
    spec: RedrawSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
  ): Promise<Redrawn[]> {
    // The limits are the model's, known once its backend has started.
    await this.#started(signal, recipe.model)
    const engine: Engine = (init, mask, o, report) => this.#draw(recipe, codec, init, mask, o, signal, report)
    return redraw(spec, { codec, engine, limits: this.#limits(recipe.model), progress })
  }

  /** What `model` draws well and at most, as its catalog says. */
  #limits(model: string): EngineLimits {
    const catalog = this.#catalogs.get(this.#ownerOf(model) ?? this.#active)
    return engineLimits(catalog?.models.find((m) => m.id === model)?.limits)
  }

  async check(job: Job, assetPath: (asset: string) => string | null): Promise<CheckResult> {
    const { backend, catalog, calls, credentials } = this.#ready(job.recipe.model)
    return calls.check(backend, requestFor(job, 0, catalog, assetPath, join(this.#requests.root, 'check')), credentials)
  }

  /**
   * Whether `redraw` would draw a picture of `size` again on `recipe`'s model, through `mask` when it is given, what all
   * the engine calls that takes would cost, tiles included, and who would run them (`runs`). `mask` may be the box of
   * what a mask not written yet redraws. `masked` with no mask is a redraw through a mask not known at all, so all of
   * the picture counts as its region.
   */
  async checkRedraw(
    recipe: Recipe,
    size: Size,
    mask: Bitmap | Box | null,
    masked = mask !== null,
  ): Promise<CheckResult & { runs?: string }> {
    const { backend, catalog, calls, credentials } = this.#ready(recipe.model)
    const blocker = redrawBlocker(catalog, recipe.model, masked)
    if (blocker) return { ok: false, reason: blocker }
    const bitmap = mask && 'data' in mask ? mask : null
    if (bitmap && (bitmap.width !== size.width || bitmap.height !== size.height)) {
      return { ok: false, reason: `遮罩是 ${bitmap.width}×${bitmap.height}，图片是 ${size.width}×${size.height}` }
    }
    const limits = this.#limits(recipe.model)
    const region = mask && !('data' in mask) ? mask : masked ? { x: 0, y: 0, ...size } : null
    const plan = bitmap ? redrawPasses(size, bitmap, limits) : redrawPlan(size, region, limits)
    if (typeof plan === 'string') return { ok: false, reason: plan }
    // Calls of one size cost the same, so each size is asked once: an upscale may draw hundreds of tiles.
    const sizes = new Map<string, { size: Size; calls: number }>()
    for (const pass of plan) {
      const key = `${pass.size.width}×${pass.size.height}`
      sizes.set(key, { size: pass.size, calls: (sizes.get(key)?.calls ?? 0) + 1 })
    }
    const ask = { prompt: recipe.prompt, strength: 1, seed: null }
    const dir = join(this.#requests.root, 'check')
    const results = await Promise.all(
      [...sizes.values()].map(async ({ size: s, calls: n }) => ({
        result: await calls.check(backend, editRequest(recipe, ask, s, masked, dir), credentials),
        n,
      })),
    )
    const runs = this.#runs(backend, catalog.models.find((m) => m.id === recipe.model)?.name ?? recipe.model)
    const refused = results.find(({ result }) => !result.ok)
    if (refused) return { ...refused.result, runs }
    // One redraw's calls all go to one model, which charges in one currency.
    const [cost] = sumCosts(results.flatMap(({ result, n }) => (result.cost ? [{ ...result.cost, amount: result.cost.amount * n }] : [])))
    return { ok: true, ...(cost ? { cost } : {}), runs }
  }

  /** Who runs a call, as the user reads it: 「后端 · 模型」. */
  #runs(backend: string, model: string): string {
    return `${this.#declared.find((d) => d.id === backend)?.name ?? backend} · ${model}`
  }

  /**
   * Whether a task would run, what it would cost, and who would run it (`runs`, as 「后端 · 模型」); a task no backend
   * can do now is refused with the reason.
   */
  async checkTask(call: TaskCall): Promise<CheckResult & { runs?: string }> {
    const chosen = this.#choose(call)
    if (typeof chosen === 'string') return { ok: false, reason: chosen }
    const { ready, model } = chosen
    const request = taskRequest(call, ready.catalog, model, join(this.#requests.root, 'check'))
    return { ...(await ready.calls.check(ready.backend, request, ready.credentials)), runs: this.#runs(ready.backend, model.name) }
  }

  /**
   * `spec` edited as its prompt says, on a model that offers `instruct-edit`: `model`, or else the one a task would get
   * (see #choose). The region goes to it as its reference picture, within its limits and sizes; see redraw.ts.
   */
  async instruct(
    recipe: Recipe,
    model: string | undefined,
    spec: InstructSpec,
    codec: Codec,
    signal: AbortSignal,
    progress: (progress: RunProgress) => void,
  ): Promise<Redrawn[]> {
    const call: TaskCall = {
      task: 'instruct-edit',
      recipe,
      ...(model ? { model } : {}),
      width: spec.input.width,
      height: spec.input.height,
    }
    await this.#settled(signal, () => typeof this.#choose(call) !== 'string')
    const chosen = this.#choose(call)
    if (typeof chosen === 'string') throw new Error(chosen)
    const on = chosen.model
    const engine: InstructEngine = async (reference, size, ask, report) => {
      // The kernel's own: `task` hands the backend a copy of the reference.
      const dir = await mkdtemp(join(tmpdir(), 'picreation-instruct-'))
      try {
        const file = join(dir, 'reference.png')
        await writeFile(file, await codec.encode(reference))
        const out = join(dir, 'out')
        await mkdir(out)
        // Every call goes to the model chosen above, whose sizes the plan was made for.
        const task = { ...call, model: on.id, references: [file], prompt: ask.prompt, seed: ask.seed, ...size }
        const made = await this.task(task, out, signal, report)
        const picture = made.outputs.find((output) => output.kind === 'image')
        if (!picture) throw new Error('后端没有画出图片')
        const seed = made.seed ?? ask.seed
        return { bitmap: await codec.read(picture.file), ...(seed === null ? {} : { seed }), ...(made.cost ? { cost: made.cost } : {}) }
      } finally {
        await rm(dir, { recursive: true, force: true })
      }
    }
    const sizes = on.limits?.sizes
    return instruct(spec, { codec, engine, limits: engineLimits(on.limits), ...(sizes ? { sizes } : {}), progress })
  }

  /**
   * Whether `instruct` would edit a picture of `size`, through `mask` when given (a mask, or the box of what a mask not
   * written yet changes): what its call would cost, who would run it, and a `note` when the model draws it smaller.
   */
  async checkInstruct(
    recipe: Recipe,
    model: string | undefined,
    size: Size,
    mask: Bitmap | Box | null,
  ): Promise<CheckResult & { runs?: string; note?: string }> {
    const call: TaskCall = { task: 'instruct-edit', recipe, ...(model ? { model } : {}), width: size.width, height: size.height }
    const chosen = this.#choose(call)
    if (typeof chosen === 'string') return { ok: false, reason: chosen }
    const on = chosen.model
    const box = mask && 'data' in mask ? maskBox(mask) : mask
    // A mask that lets nothing through makes no call.
    if (mask && !box) return { ok: true }
    const plan = instructPlan(size, box, engineLimits(on.limits), on.limits?.sizes)
    if (typeof plan === 'string') return { ok: false, reason: plan }
    const reference = join(this.#requests.root, 'check', 'reference.png')
    const result = await this.checkTask({ ...call, model: on.id, references: [reference], ...plan.pass.size })
    return { ...result, ...(plan.note ? { note: plan.note } : {}) }
  }

  /**
   * Runs a task on the model `checkTask` names, into `dir`, an empty folder the caller owns and later removes. The
   * backend works in a folder of its plugin's own, with copies of the files the task names, since those may be in a
   * folder only another plugin or the kernel reaches, such as an edit step's; what it makes is moved into `dir`.
   */
  async task(call: TaskCall, dir: string, signal: AbortSignal, progress: (progress: RunProgress) => void): Promise<Made> {
    await this.#settled(signal, () => typeof this.#choose(call) !== 'string')
    const chosen = this.#choose(call)
    if (typeof chosen === 'string') throw new Error(chosen)
    const { ready, model } = chosen
    const own = await this.#folder(ready.backend, 'task')
    try {
      // A copy-on-write clone where the file system makes one, so a video is not copied byte by byte.
      const copies = (files: string[] | undefined, kind: string) =>
        files &&
        Promise.all(
          files.map(async (file, i) => {
            const copy = join(own, `${kind}-${i}-${basename(file)}`)
            await copyFile(file, copy, constants.COPYFILE_FICLONE)
            return copy
          }),
        )
      const [media, references] = await Promise.all([copies(call.media, 'media'), copies(call.references, 'reference')])
      const out = join(own, 'out')
      await mkdir(out)
      const started = Date.now()
      let last = 0
      const request = taskRequest(
        { ...call, ...(media ? { media } : {}), ...(references ? { references } : {}) },
        ready.catalog,
        model,
        out,
      )
      const made = validOutputs(
        await this.#request(ready.backend, ready.calls, request, {
          credentials: ready.credentials,
          signal,
          // A task runs again after a restart rather than being picked up, as an edit step does, so there is nothing to keep.
          submitted: () => undefined,
          progress: (p) => {
            const now = estimated(p, (Date.now() - started) / 1000, model.seconds, last)
            last = now.fraction
            progress(now)
          },
        }),
        out,
      )
      const moved = async (file: string) => {
        const to = join(dir, relative(out, file))
        await mkdir(dirname(to), { recursive: true })
        await rename(file, to)
        return to
      }
      const outputs: Output[] = []
      for (const o of made.outputs) {
        const file = await moved(o.file)
        outputs.push(o.kind === 'video' && o.poster ? { ...o, file, poster: await moved(o.poster) } : { ...o, file })
      }
      return { ...made, outputs }
    } finally {
      await rm(own, { recursive: true, force: true })
    }
  }

  /** A new folder for one call of `backend`, in its plugin's folder of calls. */
  #folder(backend: string, kind: string): Promise<string> {
    const plugin = this.#declared.find((d) => d.id === backend)?.plugin
    if (plugin === undefined) throw new Error(`没有找到后端 ${backend}`)
    return this.#requests.folder(plugin, kind)
  }

  /**
   * The model a task runs on: the one the user chose; else the recipe's, when it can do the task; else the first that
   * can on the active backend, then on a ready local one, then on a ready cloud one. A string says why there is none:
   * what a backend able to do it lacks, that backends are still starting, or that none offers it.
   */
  #choose(call: TaskCall): { ready: Ready; model: ModelChoice } | string {
    const verb = capabilityVerb(call.task)
    /** The first model of `backend` that can do the task, or model `id` when it can. */
    const able = (backend: string | undefined, id?: string) => {
      const catalog = backend === undefined ? undefined : this.#catalogs.get(backend)
      return catalog?.models.find((m) => (id === undefined || m.id === id) && capabilitiesOf(catalog, m.id).includes(call.task))
    }
    if (call.model) {
      // A model the user chose is not swapped for another behind their back: it runs the task, or its reason shows.
      const owner = this.#ownerOf(call.model)
      const model = owner === undefined ? undefined : this.#catalogs.get(owner)?.models.find((m) => m.id === call.model)
      if (owner === undefined || !model) return `找不到模型「${call.model}」`
      if (!able(owner, model.id)) return `「${model.name}」不能${verb}`
      const ready = this.#usable(owner)
      return typeof ready === 'string' ? ready : { ready, model }
    }
    const where = (cloud: boolean) => this.#declared.filter((d) => !!this.#catalogs.get(d.id)?.cloud === cloud).map((d) => d.id)
    const tries: [string | undefined, string?][] = [
      [this.#ownerOf(call.recipe.model), call.recipe.model],
      [this.#active],
      ...[...where(false), ...where(true)].map((id): [string] => [id]),
    ]
    // A backend that could do the task but cannot run now says what would let it, so the user is not left at a dead end.
    let blocked: string | undefined
    for (const [backend, id] of tries) {
      const model = able(backend, id)
      if (backend === undefined || !model) continue
      const ready = this.#usable(backend)
      if (typeof ready !== 'string') return { ready, model }
      blocked ??= `「${this.#declared.find((d) => d.id === backend)?.name ?? backend}」能${verb}，但${ready}`
    }
    if (blocked) return blocked
    if (!this.#calls || !this.#declared.every((d) => this.#catalogs.has(d.id))) return `后端还在启动，还不知道哪个能「${verb}」`
    return `没有可用的后端能「${verb}」`
  }

  /** The backend that runs `model`, ready to take a request; the active one when no backend offers it. */
  #ready(model: string): Ready {
    return this.#reach(this.#ownerOf(model) ?? this.#active)
  }

  #reach(backend: string): Ready {
    const ready = this.#usable(backend)
    if (typeof ready === 'string') throw new Error(ready)
    return ready
  }

  /** `backend` ready to take a request, or why it cannot: it has not started, or its plugin's credentials are missing. */
  #usable(backend: string): Ready | string {
    const catalog = this.#catalogOf(backend)
    if (!catalog.ready || !this.#calls) return catalog.problem ?? '后端还没准备好'
    const declared = this.#declared.find((d) => d.id === backend)
    const credentials = declared ? this.#credentials(declared.plugin) : { fields: [], values: {} }
    if (credentials.missing) return `请先在「引擎与平台」中填写「${declared?.name ?? backend}」的${credentials.missing}`
    return { backend, catalog, calls: this.#calls, credentials: credentials.values }
  }

  /** Like #ready, but first waits for the backend if it has not started yet: a run asked for at launch is not lost. */
  async #started(signal: AbortSignal, model: string): Promise<Ready> {
    await this.#settled(signal, () => !!this.#ownerOf(model))
    return this.#ready(model)
  }

  /** Waits until `found` holds or every backend has reported, for at most START_WAIT_MS. */
  async #settled(signal: AbortSignal, found: () => boolean): Promise<void> {
    const deadline = Date.now() + START_WAIT_MS
    // Until every backend has reported, the one that offers the model may still be starting.
    const waiting = () => !found() && !this.#declared.every((d) => this.#catalogs.has(d.id))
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
  }

  async #generate(job: Job, assetPath: (asset: string) => string | null, hooks: GenerateHooks): Promise<void> {
    const { signal } = hooks
    const { backend, catalog, calls, credentials } = await this.#started(signal, job.recipe.model)
    const count = job.recipe.count
    const typical = catalog.models.find((m) => m.id === job.recipe.model)?.seconds
    for (let i = hooks.from?.index ?? 0; i < count; i++) {
      const dir = await this.#folder(backend, 'run')
      try {
        const request = { ...requestFor(job, i, catalog, assetPath, dir), preview: join(dir, 'preview.png') }
        const started = Date.now()
        let last = 0
        const state = i === hooks.from?.index ? hooks.from.state : undefined
        const made = await this.#request(backend, calls, request, {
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
    o: EngineAsk,
    signal: AbortSignal,
    progress: (progress: Progress) => void,
  ): Promise<Redrawn> {
    const { backend, catalog, calls, credentials } = await this.#started(signal, recipe.model)
    const blocker = redrawBlocker(catalog, recipe.model, !!mask)
    if (blocker) throw new Error(blocker)
    const dir = await this.#folder(backend, 'edit')
    try {
      // A control the backend has no adapter for is left out: the call draws as well as it can without it.
      const adapter = o.control && catalog.controls.find((c) => c.kinds.includes(o.control?.kind ?? ''))?.id
      const request = editRequest(recipe, o, init, !!mask, dir, adapter)
      await writeFile(join(dir, 'init.png'), await codec.encode(init))
      if (mask) await writeFile(join(dir, 'mask.png'), await codec.encode(mask))
      await mkdir(request.dir)
      const made = validOutputs(
        await this.#request(backend, calls, request, {
          credentials,
          signal,
          // An edit step runs again after a restart rather than being picked up, so there is nothing to keep.
          submitted: () => undefined,
          progress,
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

  /**
   * One request to `backend`, counted towards a repair when an agent wrote its plugin. A request cancelled, refused for
   * its content, short of money or of a connection, or sent too often says nothing about the definition, so it counts
   * neither way. What the platform said is kept with the plugin's credentials masked: the page shows it, and a repair
   * hands it to the agent's model.
   */
  async #request(backend: string, calls: BackendCalls, request: GenerateRequest, call: Call): Promise<Made> {
    const declared = this.#declared.find((d) => d.id === backend)
    const record = declared?.generated ? this.#health?.record.bind(this.#health, declared.plugin, declared.version) : undefined
    try {
      const made = await calls.generate(backend, request, call)
      record?.()
      return made
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (record && !call.signal.aborted && !outsideDefinition(message)) record(masked(message, Object.values(call.credentials)))
      throw error
    }
  }

  #emit(): void {
    this.#changed(this.info())
  }
}

/** Tells sets of credentials apart without keeping them: a key check holds on to this, not to the key. */
const fingerprint = (values: Credentials): string =>
  createHash('sha256')
    .update(JSON.stringify(Object.entries(values).sort(([a], [b]) => a.localeCompare(b))))
    .digest('hex')
