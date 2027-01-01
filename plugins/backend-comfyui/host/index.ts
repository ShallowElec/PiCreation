/**
 * Makes pictures and videos with ComfyUI: one the user runs, at the address in the plugin's credentials, else the one PiCreation
 * installed and runs itself (see managed.ts), else one at ComfyUI's usual http://127.0.0.1:8188. Each checkpoint it can
 * load is a model that runs in a built-in picture workflow; each workflow file in one of the folders in the settings,
 * and each workflow saved in that ComfyUI that its user made into an App, is a model of its own, converted from the
 * editor's format when saved in it and filled in from the request, which makes a video when it saves one; so is each
 * picture and video template the ComfyUI serves, whose model files the plugin's own ComfyUI downloads through the
 * app's queue. One that cannot be converted is listed as 不支持, and refused.
 * A queued workflow outlives the app, so a run cut off by a restart is picked up from ComfyUI's queue or history.
 * The node classes a workflow uses that ComfyUI lacks are named on its model; for the plugin's own ComfyUI, the Comfy
 * Registry packs that provide them are items of its library, installed once the user said yes to it. `edit` saves a
 * model's workflow into that ComfyUI's own list, for its editor. A workflow dropped onto the canvas, as a file or in a
 * picture ComfyUI made, is kept and is a model too (importer.ts).
 */
import { createHash, randomInt } from 'node:crypto'
import { lstat, open, readdir, readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { basename, extname, isAbsolute, join, posix } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CancelSignal,
  Capability,
  CheckResult,
  Credentials,
  GenerateRequest,
  ImportedSettings,
  JobContext,
  DownloadInfo,
  DownloadQueue,
  DownloadRequest,
  JobState,
  Library,
  LibraryItem,
  LogLevel,
  Made,
  ModelChoice,
  ModelEntry,
  ModelLibrary,
  ModelOffer,
  ModelRef,
  Output,
  PluginContext,
  RequestDescription,
} from '@picreation/plugin-api'
import { Comfy, type Image, type Queued, type SavedFile } from './client.ts'
import { choicesOf, isEditor, isRecord, onlyInPage, toApi, UNREADABLE, type Editor, type ObjectInfo } from './editor.ts'
import { startFailure, stopFailure, type Failure } from './failure.ts'
import { carried, Dropped, refsIn, rough, type Stored } from './importer.ts'
import { ENV, Managed } from './managed.ts'
import { imageInputsOf, marksOf, picturesLacking, type Marks } from './marks.ts'
import { inspectMeshes, isMeshModel, meshCheckpoints, meshGraph, meshProblem, type MeshSetup } from './meshGraph.ts'
import type { Nodes } from './nodes.ts'
import { stepsOf } from './packSteps.ts'
import { downloadOf, lacking, libraryKindOf, listedFiles, relocate, templatesOf, type ModelFile, type Template } from './templates.ts'
import { inspectMove, LOCAL_ONLY, MOVE, moveGraph, moveOrigin, moveProblem, NEED_MOVE, type MoveSetup } from './wanMove.ts'
import {
  builtIn,
  capabilitiesOf,
  fill,
  fixedOf,
  frameLacking,
  isGraph,
  SETTINGS,
  takesOf,
  usesOf,
  valuesIn,
  whyNotOffered,
  type Asked,
  type Graph,
  type Uploaded,
  type Use,
} from './workflows.ts'

const DEFAULT_URL = 'http://127.0.0.1:8188'
/** The plugin's id, under which a request carries the values of its models' fields (`GenerateRequest.plugins`). */
const PLUGIN = 'picreation.comfyui'
/** How often ComfyUI is asked what it offers, so one started or given new models after the app is noticed. */
const REFRESH_MS = 30_000
const LIST_TIMEOUT_MS = 10_000
const MESH_LOCAL = '三维重建只在本机运行：请安装托管的 ComfyUI，或在插件中明确填写受信任的本机回环地址（例如 http://127.0.0.1:8188）'
const NEED_MESH = '无法检查本机三维节点，请确认 ComfyUI 已启动，检查原生三维节点和模型后刷新引擎'
/**
 * An imported workflow's model id is this, then its file's name in its folder, so that no id holds a path of the
 * machine, which a server's members would see.
 */
const WORKFLOW = 'workflow:'
/** A workflow dropped onto the canvas is this, then the SHA-256 it is kept by in its folder (`identityOf` in importer.ts). */
const DROPPED = /^workflow:[0-9a-f]{64}$/
/** A workflow saved in ComfyUI is this, then its path inside ComfyUI's `workflows` folder. */
const SAVED = `${WORKFLOW}saved/`
/** Where `edit` saves a workflow, inside ComfyUI's `workflows` folder, which its editor lists as a folder of that name. */
const EDITED = 'PiCreation/'
/** The editor's list opens only the editor's format, which the checkpoints' built-in workflow and API-format files are not. */
const API_ONLY = '不支持：这个工作流是 API 格式，ComfyUI 打不开'
/** A template's model id is this, then its name. */
const TEMPLATE = 'template:'
/** A node pack's library item id is this, then its Registry id. */
const PACK = 'node:'
/** A template's model file's library item id is this, then its ComfyUI folder and name. */
const FILE = 'file:'
/**
 * The device types whose `torch_vram_total` in `/system_stats` is what torch reserves there; for `cpu` and `mps` it is
 * the machine's RAM, and under DirectML always 1 GiB, which measures nothing.
 */
const RESERVING = new Set(['cuda', 'mlu', 'npu', 'xpu'])
/** The videos the app plays, by the extension ComfyUI's video nodes give their files. */
const VIDEOS: Record<string, string> = { '.mp4': 'video/mp4', '.webm': 'video/webm' }
/** How often ComfyUI is asked what it holds while it frees its memory. */
const FREE_POLL_MS = 250
/** How long ComfyUI may take to free its memory, short of the kernel's 30 s, so the log says why it was stopped. */
const FREE_WAIT_MS = 25_000
/** At or under this ComfyUI holds no model, so it counts as freed at once, as one that had nothing loaded never drops. */
const FREED_BYTES = 256 * 2 ** 20

/** Publish no other values from a workflow, such as the prompt or seed of the file it came from. */
function samplingDefaults(values?: { steps?: unknown; cfg?: unknown }): Pick<ModelChoice, 'samplingDefaults'> {
  const { steps, cfg } = values ?? {}
  const defaults: NonNullable<ModelChoice['samplingDefaults']> = {}
  if (typeof steps === 'number' && Number.isSafeInteger(steps) && steps > 0) defaults.steps = steps
  if (typeof cfg === 'number' && Number.isFinite(cfg) && cfg >= 0) defaults.cfg = cfg
  return defaults.steps === undefined && defaults.cfg === undefined ? {} : { samplingDefaults: defaults }
}

/**
 * Whether the library knows the family of the checkpoint `name`, which is at `path` where that can be told: found as the
 * app finds a choice's entry, so by its name only when just one entry has it.
 */
function familyKnown(name: string, path: string | undefined, models: ModelEntry[]): boolean {
  const leaf = (p: string) => p.replace(/^.*[\\/]/, '')
  const held = models.filter((m) => [m.path, ...m.copies].some((p) => (path === undefined ? leaf(p) === leaf(name) : p === path)))
  return held.length === 1 && held[0]!.architecture !== undefined
}

interface Offers extends Pick<ModelChoice, 'samplingDefaults'> {
  /** ComfyUI's version, as `/system_stats` says it. */
  version: string | undefined
  checkpoints: string[]
  /** The checkpoints that start from `samplingDefaults`, KSampler's own: those of no known family, which has better ones. */
  unfamiliar: Set<string>
  samplers: string[]
  schedulers: string[]
  loras: string[]
  vaes: string[]
  move?: MoveSetup
  meshes?: MeshSetup[]
  installations?: { offers: ModelOffer[]; targets: Set<string> }
}

/**
 * A workflow file in the folders or a template, a model when it has its capabilities. One in the editor's format is
 * converted once the server says what its nodes take; a template comes with the model files it lacks.
 */
interface Workflow {
  /** Its model's id. */
  id: string
  /** The ids it went by before, which recipes may still name it by: a workflow file's was its path. */
  formerIds?: string[]
  name: string
  uses: Use[]
  capabilities?: Capability[]
  path?: string
  editor?: Editor
  /** The API format `editor` converts to. */
  graph?: Graph
  /** The inputs its author marked, which its fields and the request's values fill alone. */
  marks?: Marks
  /** It is saved in ComfyUI, so it is in the editor's list already. */
  saved?: boolean
  /** Why it cannot run (不支持：…). It is a model all the same, so that it is not hidden. */
  unsupported?: string
  template?: Template & { missing: ModelFile[]; renamed: Map<string, string> }
}

/** A model file a template lacks, as a library item, with how the queue fetches it, where to, and its download if queued. */
interface Lacking {
  item: LibraryItem
  request: DownloadRequest
  target: string
  download?: DownloadInfo
}

/** What the workflows need of the ComfyUI at `base` that it lacks, worked out again only once either changed. */
interface Needs {
  key: string
  base: string
  /** It is the plugin's own ComfyUI, which packs can be installed into. */
  managed: boolean
  /** What the server says of its node classes. */
  info: ObjectInfo
  /** By workflow id, the node classes it uses that the server has not. */
  missing: Map<string, string[]>
  /**
   * By node class missing, the Registry pack that provides it, and the version the editor recorded, else the newest; one
   * recorded is installed only if the Registry still offers it (see Nodes.listing).
   */
  packs: Map<string, { id: string; name: string; version: string }>
  /** The Registry could not be asked about some of them. */
  unreached: boolean
}

/**
 * What a run kept to be picked up after a restart: the queued workflow, the server it is on, whether that is the
 * plugin's own ComfyUI, and the seed it has.
 */
type Kept = Queued & { server: string; managed: boolean; seed: number }

/**
 * A ComfyUI the plugin installs and runs, as its library shows it, with the address it answers at once started; null
 * when none is installed. `idle` says no run uses it but the one asking, so it may be started again (see managed.ts).
 * `file` is the model library's file it loads for a name in one of its model folders, since it is given the library's
 * folders as its own.
 */
export type Runner = Library & {
  url(idle: boolean): Promise<string | null>
  file(folder: string, name: string): string | undefined
  /** Why it went down, once it stopped answering; undefined when it was stopped on request. */
  ended(): Promise<string | undefined>
  nodes: Pick<Nodes, 'state' | 'add' | 'remove' | 'find' | 'listing'>
}

/**
 * What the backend needs of its plugin's context: FFmpeg, run by the kernel, makes a video's poster; the library has,
 * and the queue fetches, the templates' model files.
 */
export type Host = Pick<PluginContext, 'credentials' | 'settings' | 'gpu' | 'ask' | 'process' | 'dataDir'> & {
  components: Pick<PluginContext['components'], 'need'>
  models: Pick<ModelLibrary, 'dir' | 'list' | 'offers'>
  downloads: Pick<DownloadQueue, 'enqueue' | 'list' | 'onProgress' | 'cancel'>
  log(message: string, level: LogLevel): void
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * `marks` of the workflow that is model `model`, each field's id led by a short hash of what the workflow is: its SHA-256
 * for one dropped, of its model id for any other. A request holds the values of all the plugin's models' fields in one
 * place (`GenerateRequest.plugins`), where two workflows' fields would otherwise share ids such as `6.text`, and a value
 * set on one would be another's.
 */
function scoped(marks: Marks | undefined, model: string): Marks | undefined {
  if (!marks) return undefined
  const scope = DROPPED.test(model)
    ? model.slice(WORKFLOW.length, WORKFLOW.length + 8)
    : createHash('sha256').update(model).digest('hex').slice(0, 8)
  return { ...marks, fields: marks.fields.map((f) => ({ ...f, field: { ...f.field, id: `${scope}.${f.field.id}` } })) }
}

/** An editor-format workflow its user made into an App, as ComfyUI marks one in `extra`. */
function isApp({ extra }: Editor): boolean {
  const inputs = (extra?.['linearData'] as { inputs?: unknown } | null | undefined)?.inputs
  return extra?.['linearMode'] === true || (Array.isArray(inputs) && inputs.length > 0)
}

/** A picture's type by its first bytes, and a PNG's size from its header; null for anything else. */
async function outputOf(file: string, r: GenerateRequest, source = false): Promise<Output | null> {
  const handle = await open(file)
  const head = Buffer.alloc(24)
  const { bytesRead } = await handle.read(head, 0, 24, 0).finally(() => handle.close())
  if (
    source &&
    (bytesRead < head.length ||
      !(
        (head.toString('hex', 0, 16) === '89504e470d0a1a0a0000000d49484452' && head.readUInt32BE(16) && head.readUInt32BE(20)) ||
        head.toString('hex', 0, 3) === 'ffd8ff' ||
        (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 15) === 'WEBPVP8')
      ))
  )
    return null
  if (head.subarray(1, 4).toString('latin1') === 'PNG')
    return { kind: 'image', file, mime: 'image/png', width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  const mime =
    head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : head.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null
  return mime && { kind: 'image', file, mime, width: r.width, height: r.height }
}

/** A plan may name a future input, but a submission always has to supply an actual still. */
async function studioSource(r: GenerateRequest): Promise<string> {
  const file = r.media![0]!
  const local = !r.planning && isAbsolute(file) && !/^[/\\]{2}/.test(file) && (await lstat(file).catch(() => null))?.isFile()
  const input = local && (await outputOf(file, r, true).catch(() => null))
  if (!input) {
    const what = isMeshModel(r.model) ? '三维重建的参考图片' : '轨迹生成的起始图片'
    throw new Error(`无法读取${what}，请选择项目内的 PNG、JPEG 或 WebP 图片`)
  }
  return input.mime
}

export class ComfyBackend implements Backend {
  readonly id = 'comfyui'
  /** The plugin's own ComfyUI's engines, the node packs its workflows need or it has, and the files its templates lack. */
  readonly library: Library | undefined
  readonly #runner: Runner | undefined
  readonly #meshLibrary: Library | undefined
  readonly #host: Host
  /** The origin last published, not what catalog() is still allowed to reveal after an address change. */
  #publishedOrigin: string | undefined
  readonly #listeners = new Set<() => void>()
  readonly #libraryListeners = new Set<() => void>()
  #needs: Needs | null = null
  /** By Registry id, the packs being installed (what is being done) or whose install failed (why). */
  readonly #installs = new Map<string, { note: string } | { problem: string }>()
  #offers: Offers | null = null
  /** The offers are the plugin's own ComfyUI's, whose model folders are the library's. */
  #managed = false
  #workflows: Workflow[] = []
  #problem: string | undefined = '正在连接 ComfyUI'
  #base = DEFAULT_URL
  /** Bumped by every refresh, so a slower earlier one does not overwrite a later one. */
  #refreshes = 0
  /** The newest refresh, which every one it replaced settles with. */
  #newest: Promise<void> = Promise.resolve()
  /** Runs under way, so the plugin's own ComfyUI is never restarted under one. */
  #runs = 0
  /** The ComfyUI the last run used, which holds the models it loaded until asked to free them. */
  #used: string | undefined
  /** Workflow files and templates already reported as unusable, so each is logged once and not every refresh. */
  readonly #skipped = new Set<string>()
  /** The workflows saved in the ComfyUI at `base` as last read, by path, so that one is read again only once it changed. */
  #saved: { base: string; files: Map<string, SavedFile & { json: unknown }> } | null = null
  /** The templates of the ComfyUI at `base`, read once, as they change only with its release. */
  #templates: { base: string; list: Template[] } | null = null
  /** What the server said, at the last refresh, of the nodes that load the templates' model files. */
  #loaders: ObjectInfo = {}
  readonly #freePollMs: number
  readonly #freeWaitMs: number
  /** The workflows dropped onto the canvas, kept in the plugin's data folder. */
  readonly #dropped: Dropped

  constructor(host: Host, managed?: Runner, options: { freePollMs?: number; freeWaitMs?: number } = {}) {
    this.#host = host
    this.#runner = managed
    this.#dropped = new Dropped(join(host.dataDir, 'workflows', 'dropped'))
    this.#freePollMs = options.freePollMs ?? FREE_POLL_MS
    this.#freeWaitMs = options.freeWaitMs ?? FREE_WAIT_MS
    host.gpu.onReclaim(() => this.#free())
    if (!managed) return

    const meshes = host.models.offers(() => this.#installations()?.offers ?? [])
    this.#meshLibrary = meshes
    const owner = (id: string) => (isMeshModel(id) ? meshes : managed)
    this.library = {
      state: () => {
        const own = managed.state()
        return { ...own, items: [...own.items, ...this.#items()] }
      },
      onChange: (listener) => {
        this.#libraryListeners.add(listener)
        const off = managed.onChange(listener)
        const offMeshes = meshes.onChange(() => {
          if (this.#installations()) listener()
        })
        return () => {
          off()
          offMeshes()
          this.#libraryListeners.delete(listener)
        }
      },
      download: (id) =>
        id.startsWith(PACK) ? void this.#install(id.slice(PACK.length)) : id.startsWith(FILE) ? this.#fetch(id) : owner(id).download(id),
      // A pack's install is called off while it is asked about, from the question; after, it is done in one go.
      cancel: (id) => {
        const download = id.startsWith(FILE) ? this.#lackingFiles().get(id)?.download : undefined
        if (download) host.downloads.cancel(download.id)
        else if (!id.startsWith(PACK) && !id.startsWith(FILE)) owner(id).cancel(id)
      },
      // A file is listed only while it is not in the library, which is where it is removed. A dropped workflow is
      // removed by its model's id.
      remove: (id) =>
        id.startsWith(PACK)
          ? this.#uninstall(id.slice(PACK.length))
          : id.startsWith(FILE)
            ? Promise.resolve()
            : DROPPED.test(id)
              ? this.#forget(id)
              : owner(id).remove(id),
      ...(managed.use ? { use: (id: string) => managed.use!(id) } : {}),
      // Asks the Registry again about the classes it could not be asked about.
      refresh: async () => {
        if (this.#needs?.unreached) this.#needs = { ...this.#needs, key: '' }
        await Promise.all([managed.refresh(), this.refresh()])
      },
    }
    host.downloads.onProgress(({ file, group, state }) => {
      // Private weights are not indexed by the model library. Cancelling a group can also remove a finished part.
      if (this.#installations()?.targets.has(file) || (group && isMeshModel(group.slice(0, group.lastIndexOf(':'))))) {
        if (this.#managed && (state === 'done' || state === 'cancelled')) void this.refresh()
        return
      }
      if (![...this.#lackingFiles().values()].some((f) => f.target === file)) return
      if (state === 'done') void this.refresh()
      else this.#libraryChanged()
    })
  }

  catalog(): BackendCatalog {
    const offers = this.#offers
    const origin = this.#studioOrigin()
    // Another ComfyUI's folders cannot be told from here, so its files go by their names, which the library matches.
    const file = (folder: string, name: string) => {
      const path = this.#managed ? this.#runner?.file(folder, name) : undefined
      return path === undefined ? { fileName: name.replace(/^.*[\\/]/, '') } : { file: path }
    }
    const models: ModelChoice[] = [
      ...(offers?.checkpoints ?? []).map((name) => ({
        id: name,
        name: name.replace(/\.[^.]+$/, ''),
        tiers: [],
        ...file('checkpoints', name),
        ...(offers?.unfamiliar.has(name) && offers.samplingDefaults && { samplingDefaults: offers.samplingDefaults }),
      })),
      ...(origin && offers?.move ? [offers.move.model] : []),
      ...(offers ? this.#workflows : []).flatMap((w) => {
        // One that cannot be converted never runs, so nothing set up would make it.
        const lacking = w.unsupported ? [] : this.#lacks(w, this.#needs)
        // A run sets only what `fill` writes, which for one not converted yet may be any of it.
        const takes = w.graph ? takesOf(w.graph, w.marks) : [...SETTINGS]
        const fixed = w.graph && fixedOf(w.graph, w.marks)
        const imageInputs = w.graph && w.marks ? imageInputsOf(w.marks, w.graph) : undefined
        return w.capabilities
          ? [
              {
                id: w.id,
                ...(w.formerIds ? { formerIds: w.formerIds } : {}),
                name: w.name,
                note: w.unsupported ? '不支持' : (this.#lacking(w, this.#needs) ?? (w.template ? 'ComfyUI 模板' : '工作流')),
                ...(w.unsupported ? { unfit: w.unsupported } : {}),
                ...(lacking.length ? { lacking } : {}),
                tiers: [],
                capabilities: w.unsupported ? [] : w.capabilities,
                ...(imageInputs ? { imageInputs } : {}),
                ...(w.marks?.fields.length ? { fields: w.marks.fields.map((f) => f.field) } : {}),
                takes,
                ...samplingDefaults(w.graph && valuesIn(w.graph, w.marks)),
                ...(fixed && Object.keys(fixed).length ? { fixed } : {}),
                // What `edit` opens: the editor's own format, or an App ComfyUI lists already.
                ...(w.editor || w.saved ? { opensInEngine: true as const } : {}),
              },
            ]
          : []
      }),
    ]
    // A stable release without these nodes still explains how to upgrade, but isn't ready just by listing that advice.
    const meshes = origin ? (offers?.meshes ?? []) : []
    const available = models.length > 0 || meshes.some(({ model }) => !model.unfit)
    for (const { model } of meshes) models.push(model)
    const empty = 'ComfyUI 里没有模型：请把模型放进它的 models/checkpoints，或在「插件」中添加「工作流文件夹」'
    const server = URL.parse(this.#base)
    const local = this.#managed || (server && ['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname))
    return {
      ready: !this.#problem && available,
      ...(local ? { local: true as const, profile: this.#managed ? 'managed' : server?.port } : {}),
      ...(this.#problem ? { problem: this.#problem } : available ? {} : { problem: empty, noModels: true }),
      note: `使用 ${this.#base} 上的 ComfyUI 生成图片和视频。`,
      models,
      capabilities: ['text-to-image', 'image-to-image', 'inpaint'],
      vaes: (offers?.vaes ?? []).map((id) => ({ id, name: id })),
      loras: (offers?.loras ?? []).map((id) => ({ id, name: id.replace(/\.[^.]+$/, ''), ...file('loras', id) })),
      samplers: offers?.samplers ?? [],
      schedulers: offers?.schedulers ?? [],
      controls: [],
      ...(offers?.version ? { engine: { name: 'ComfyUI', version: offers.version, page: `${this.#base}/` } } : {}),
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #comfy(server: string, mode?: 'studio' | 'mesh', beforeSubmit?: () => void): Comfy {
    return new Comfy(server, (message) => this.#host.log(message, 'warn'), mode, beforeSubmit)
  }

  /** Both the live setting and the credentials authorized for this call must still match the selected instance. */
  #studioOrigin(credentials?: Credentials): string | undefined {
    const origin = moveOrigin(this.#base, this.#managed, this.#host.credentials.get('url'))
    if (!credentials || moveOrigin(this.#base, this.#managed, credentials['url']) === origin) return origin
  }

  #mesh(id: string) {
    return this.#offers?.meshes?.find(({ model }) => model.id === id)
  }

  /** The ComfyUI to use: the one at the address saved, else the managed one, started if need be, else the usual one. */
  async #address(saved: string | undefined, idle: boolean): Promise<{ url: string; managed: boolean }> {
    if (saved) return { url: saved, managed: false }
    const managed = await this.#runner?.url(idle)
    return managed ? { url: managed, managed: true } : { url: DEFAULT_URL, managed: false }
  }

  /**
   * Asks ComfyUI what it offers and reads the workflow folders again; tells listeners when that changed. One that a newer
   * refresh replaced settles once that one has applied what it read, so whoever waits on it, as a save of the address
   * does, finds the catalog of the address saved last.
   */
  refresh(): Promise<void> {
    this.#newest = this.#refresh(++this.#refreshes)
    return this.#newest
  }

  async #refresh(refresh: number): Promise<void> {
    const saved = this.#host.credentials.get('url')
    let comfy = this.#comfy(saved || DEFAULT_URL)
    let offers: Offers | null = null
    let problem: string | undefined
    let managed = false
    try {
      const address = await this.#address(saved, this.#runs === 0)
      managed = address.managed
      comfy = this.#comfy(address.url)
      const signal = AbortSignal.timeout(LIST_TIMEOUT_MS)
      const [[checkpoints], sampler, [loras], [vaes], stats] = await Promise.all([
        comfy.options('CheckpointLoaderSimple', ['ckpt_name'], signal),
        comfy.objectInfo(signal, ['KSampler']),
        comfy.options('LoraLoader', ['lora_name'], signal),
        comfy.options('VAELoader', ['vae_name'], signal),
        comfy.json<{ system?: { comfyui_version?: unknown } } | null>('/system_stats', undefined, signal),
      ])
      const version = stats?.system?.comfyui_version
      const inputs = sampler['KSampler']?.input?.required
      const initial = (name: string) => {
        const options = inputs?.[name]?.[1]
        if (!isRecord(options)) return
        const { default: value, min, max } = options
        if (typeof value !== 'number' || (typeof min === 'number' && value < min) || (typeof max === 'number' && value > max)) return
        return value
      }
      const library = this.#host.models.list()
      offers = {
        version: typeof version === 'string' ? version : undefined,
        checkpoints: checkpoints!,
        unfamiliar: new Set(
          checkpoints!.filter((name) => !familyKnown(name, managed ? this.#runner?.file('checkpoints', name) : undefined, library)),
        ),
        samplers: choicesOf(inputs?.['sampler_name']) ?? [],
        schedulers: choicesOf(inputs?.['scheduler']) ?? [],
        ...samplingDefaults({ steps: initial('steps'), cfg: initial('cfg') }),
        loras: loras!,
        vaes: vaes!,
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
      if (!saved && this.#runner?.state().items.every((i) => i.state === 'available'))
        problem = '未找到 ComfyUI：在「引擎与平台」中安装，或填写「ComfyUI 地址」'
    }
    const files = [...(await this.#readWorkflows()), ...(offers ? await this.#savedApps(comfy) : [])]
    const templates = offers ? await this.#templatesOf(comfy) : []
    const made = templates.map((t) => ({
      id: `${TEMPLATE}${t.name}`,
      name: t.title,
      uses: usesOf(t.workflow) ?? [],
      editor: t.workflow,
      template: { ...t, missing: [], renamed: new Map<string, string>() },
    }))
    let needs: Needs | null = null
    let loaders: ObjectInfo = {}
    if (offers) {
      const failed = (error: unknown) => {
        problem = message(error)
        return null
      }
      needs = await this.#need(comfy, [...files, ...made], managed).catch(failed)
      // Asked every time, as a file put into ComfyUI's folders is listed by them from then on, and so is a choice that
      // a workflow's field offers.
      const loaded = [...templates.flatMap((t) => t.files), ...this.#packFiles().map(({ file }) => file)]
      const chosen = this.#workflows.flatMap((w) => w.marks?.fields.filter((f) => f.field.field.type === 'choice') ?? [])
      const classes = [...new Set([...loaded.map((f) => f.loader), ...chosen.map((f) => f.type)])]
      loaders = (await comfy.objectInfo(AbortSignal.timeout(LIST_TIMEOUT_MS), classes).catch(failed)) ?? {}
      // ComfyUI searches shared diffusion-model folders for checkpoints too. A 3D backbone is not an image checkpoint.
      const models = managed ? this.#host.models.list() : undefined
      const backbones = meshCheckpoints(models)
      offers.checkpoints = offers.checkpoints.filter((name) => !isMeshModel(name) && !backbones.has(name.replace(/^.*[\\/]/, '')))
      // Never ask the registry to supply these nodes. A workflow/template with a similar name is not proof of support.
      const local = moveOrigin(comfy.base, managed, saved)
      if (local) {
        // #need caches a node list across refreshes. Only a fresh response can tell us which weights are present now.
        const fresh = needs?.info === this.#needs?.info || local !== comfy.base ? undefined : needs?.info
        offers.meshes = await inspectMeshes(this.#comfy(local, 'mesh'), models, AbortSignal.timeout(LIST_TIMEOUT_MS), fresh).catch(() => {
          this.#skip('studio:model3d', NEED_MESH)
          return undefined
        })
        if (managed && offers.meshes) offers.installations = this.#grouped(offers.meshes)
      }
      if (local && (needs?.info['WanMoveTrackToVideo'] || needs?.info['WanMoveTracksFromCoords'])) {
        offers.move = await inspectMove(this.#comfy(local, 'studio'), models, AbortSignal.timeout(LIST_TIMEOUT_MS)).catch(
          (error: unknown) => {
            this.#skip(MOVE, message(error))
            return undefined
          },
        )
      }
    }
    if (refresh !== this.#refreshes) return this.#newest
    this.#update(() => {
      this.#base = comfy.base
      this.#offers = offers
      this.#managed = managed
      this.#problem = problem
      this.#workflows = this.#converted([...files, ...made], needs, loaders)
      this.#needs = needs
      this.#loaders = loaders
    })
  }

  /** Makes `change`, then tells the listeners of the catalog and of the library if it changed what they show. */
  #update(change: () => void): void {
    const before = JSON.stringify(this.catalog())
    const items = JSON.stringify(this.#items())
    change()
    const origin = this.#studioOrigin()
    const changed = this.#publishedOrigin !== origin
    this.#publishedOrigin = origin
    if (changed || JSON.stringify(this.catalog()) !== before) for (const listener of this.#listeners) listener()
    if (changed || JSON.stringify(this.#items()) !== items) this.#libraryChanged()
  }

  /**
   * The workflows saved in the ComfyUI `comfy` that its user made into an App, as ComfyUI marks one: opened in App Mode
   * (`extra.linearMode`) or with inputs chosen for it (`extra.linearData.inputs`). Of the others, which are many and
   * often unfinished, none is offered. Only a file new or changed since the last read is read.
   */
  async #savedApps(comfy: Comfy): Promise<Workflow[]> {
    const listed = await comfy.savedWorkflows(AbortSignal.timeout(LIST_TIMEOUT_MS)).catch((error: unknown) => {
      this.#skip(`${SAVED}*`, message(error))
      return []
    })
    const before = this.#saved?.base === comfy.base ? this.#saved.files : new Map<string, SavedFile & { json: unknown }>()
    const read = await Promise.all(
      listed
        .filter((file) => file.path.toLowerCase().endsWith('.json'))
        .map(async (file) => {
          const known = before.get(file.path)
          if (known?.modified === file.modified && known.size === file.size) return [known]
          // One that could not be read is not kept, so the next refresh reads it again rather than take it for no App.
          return comfy.savedWorkflow(file.path, AbortSignal.timeout(LIST_TIMEOUT_MS)).then(
            (json) => [{ ...file, json }],
            (error: unknown) => {
              this.#skip(`${SAVED}${file.path}`, message(error))
              return []
            },
          )
        }),
    ).then((files) => files.flat())
    this.#saved = { base: comfy.base, files: new Map(read.map((file) => [file.path, file])) }
    return read.flatMap(({ path, json }) =>
      isEditor(json) && isApp(json)
        ? [
            {
              id: `${SAVED}${path}`,
              name: posix.basename(path).replace(/(\.app)?\.json$/i, ''),
              uses: usesOf(json) ?? [],
              editor: json,
              saved: true,
            },
          ]
        : [],
    )
  }

  /** The templates of the ComfyUI `comfy`, read once for its address; ones that cannot be read are no templates of it. */
  async #templatesOf(comfy: Comfy): Promise<Template[]> {
    if (this.#templates?.base === comfy.base) return this.#templates.list
    const refused = new Map<string, string[]>()
    const refuse = (name: string, why: string) => refused.set(why, [...(refused.get(why) ?? []), name])
    try {
      const list = await templatesOf(comfy, refuse, AbortSignal.timeout(LIST_TIMEOUT_MS))
      // Most of a release's templates that are left out are for the same reason, so it is said once for them all.
      for (const [why, names] of refused) this.#host.log(`left out ${names.length} ComfyUI templates (${names.join(', ')}): ${why}`, 'info')
      this.#templates = { base: comfy.base, list }
      return list
    } catch (error) {
      this.#host.log(`could not read the templates of ${comfy.base}: ${message(error)}`, 'warn')
      return []
    }
  }

  /**
   * The workflows in the editor's format converted with what the server says of their nodes, the templates each with the
   * model files it lacks, which neither the `loaders` nor the library have. One lacking nodes is offered by the kind of
   * template it is, to name them; one that cannot be converted is 不支持. Without what the server says they are no models.
   */
  #converted(workflows: Workflow[], needs: Needs | null, loaders: ObjectInfo): Workflow[] {
    // Another ComfyUI is not given the library's folders, so it has only what it lists.
    const models = needs?.managed ? this.#host.models.list() : []
    const listed = listedFiles(loaders)
    return workflows.flatMap((workflow): Workflow[] => {
      const { editor, template } = workflow
      if (!editor) return [workflow]
      if (!needs) return template ? [] : [workflow]
      const files = template && { ...template, ...lacking(template.files, models, listed) }
      const guess: Workflow = {
        ...workflow,
        ...(files ? { template: files } : {}),
        capabilities: [files?.video ? 'text-to-video' : 'text-to-image'],
      }
      if (needs.missing.has(workflow.id)) return [guess]
      const converted = toApi(editor, needs.info)
      if ('problem' in converted) {
        const problem = converted.problem as string
        this.#skip(workflow.id, problem)
        return [{ ...guess, unsupported: problem }]
      }
      const graph = converted as Graph
      const why = whyNotOffered(graph)
      if (why) this.#skip(workflow.id, why)
      // A workflow file that is no model still says what it needs, as its packs may be installed already.
      if (why) return template ? [] : [workflow]
      const marks = scoped(marksOf(editor, graph, { ...needs.info, ...loaders }), workflow.id)
      if (marks?.skipped.length) this.#skip(`the marked inputs of ${workflow.id}`, marks.skipped.join('; '))
      return [{ ...guess, capabilities: capabilitiesOf(graph, marks), graph, ...(marks ? { marks } : {}) }]
    })
  }

  /** Logs once why workflow or template `id` is no model or cannot run, and not on every refresh. */
  #skip(id: string, why: string): void {
    if (this.#skipped.has(id)) return
    this.#skipped.add(id)
    this.#host.log(`skipped ${id}: ${why}`, 'warn')
  }

  /**
   * What `workflows` need of the ComfyUI `comfy` that it lacks: each class missing is matched to the pack the editor
   * recorded for it, else, on the plugin's own ComfyUI, where packs can be installed, to the one the Registry knows. The
   * node classes the server has are read again only while it lacks some, as a ComfyUI given the packs and started again
   * keeps its address; a class it lacked before keeps the pack found for it, so the Registry is asked once.
   */
  async #need(comfy: Comfy, workflows: Workflow[], managed: boolean): Promise<Needs> {
    const key = JSON.stringify([comfy.base, managed, workflows.map((w) => [w.id, w.uses])])
    const before = this.#needs?.key === key ? this.#needs : null
    if (before && !before.missing.size) return before
    const info = await comfy.objectInfo(AbortSignal.timeout(LIST_TIMEOUT_MS))
    return this.#needsOf(info, workflows, { key, base: comfy.base, managed }, before)
  }

  /**
   * What `workflows` need of the ComfyUI `at` is about, whose node classes `info` says, as `#need` works it out; the
   * classes `before` lacked keep the packs found for them, and are not asked about again.
   */
  async #needsOf(
    info: ObjectInfo,
    workflows: Workflow[],
    at: Pick<Needs, 'key' | 'base' | 'managed'>,
    before: Needs | null,
  ): Promise<Needs> {
    const { managed } = at
    const missing = new Map<string, string[]>()
    const packs = new Map<string, { id: string; name: string; version: string }>()
    for (const { id, uses } of workflows) {
      // A class of a pack the server loaded is one its page runs, which no install brings: conversion refuses it.
      const lacks = uses.filter((use) => !info[use.type] && !onlyInPage(use.type, use.pack?.id, info))
      if (lacks.length)
        missing.set(
          id,
          lacks.map((use) => use.type),
        )
      for (const { type, pack } of lacks) if (pack) packs.set(type, { ...pack, name: pack.id })
    }
    const asked = new Set(before ? [...before.missing.values()].flat() : [])
    for (const [type, pack] of before?.packs ?? []) if (!packs.has(type)) packs.set(type, pack)
    let unreached = !!before?.unreached
    const nodes = managed ? this.#runner?.nodes : undefined
    const unknown = new Set([...missing.values()].flat().filter((type) => !packs.has(type) && !asked.has(type)))
    await Promise.all(
      [...unknown].map(async (type) => {
        const found = await nodes?.find(type).catch((error: unknown) => {
          unreached = true
          this.#host.log(`could not ask the Comfy Registry which pack has ${type}: ${message(error)}`, 'warn')
          return null
        })
        if (found) packs.set(type, found)
      }),
    )
    return { ...at, info, missing, packs, unreached }
  }

  /**
   * Why `workflow` cannot run on the ComfyUI `needs` is about, and what to do: the node classes it lacks, else the
   * model files.
   */
  #lacking(workflow: Workflow, needs: Needs | null): string | undefined {
    const types = needs?.missing.get(workflow.id)
    const files = workflow.template?.missing.map((f) => f.name).join('、')
    if (needs && !types?.length && files)
      return needs.managed
        ? `缺少模型文件：${files}（在「引擎与平台」中下载）`
        : `缺少模型文件：${files} — 请放入 ${needs.base} 上的 ComfyUI 的模型文件夹`
    if (!needs || !types?.length) return undefined
    const unfound = types.filter((type) => !needs.packs.has(type))
    const installed = new Set(this.#runner?.nodes.state().packs.map((p) => p.id))
    const hint = !needs.managed
      ? `在 ${needs.base} 上的 ComfyUI 中安装`
      : unfound.length && needs.unreached
        ? '无法连接 Comfy Registry 查找节点包，在「引擎与平台」中点「检查更新」重试'
        : unfound.length
          ? `Comfy Registry 上找不到提供 ${unfound.join('、')} 的节点包`
          : types.every((type) => installed.has(needs.packs.get(type)!.id))
            ? '节点包已安装，ComfyUI 重新启动后可用'
            : '在「引擎与平台」中安装'
    return `缺少节点：${types.join('、')} — ${hint}`
  }

  /**
   * What `workflow` lacks on the ComfyUI `needs` is about, as the user reads each: the node packs it needs, or a node
   * class no pack was found for, and the model files of a template. Unlike `#lacking`, it names every one of them, as
   * the app counts each as something still to set up.
   */
  #lacks(workflow: Workflow, needs: Needs | null): string[] {
    if (!needs) return []
    const types = needs.missing.get(workflow.id) ?? []
    const nodes = types.map((type) => {
      const pack = needs.packs.get(type)
      return pack ? `节点包 ${pack.name}` : `节点 ${type}`
    })
    const files = (workflow.template?.missing ?? []).map((file) => `模型文件 ${basename(file.name)}`)
    return [...new Set(nodes), ...files]
  }

  #items(): LibraryItem[] {
    // A dropped workflow is a model the library holds no file of, so its row in the 模型库 is where it is removed.
    const dropped = this.#workflows.flatMap((w): LibraryItem[] =>
      DROPPED.test(w.id) ? [{ id: w.id, kind: 'model', name: w.name, note: '拖入的工作流', state: 'installed' }] : [],
    )
    const meshes = this.#meshLibrary?.state().items ?? []
    return [...this.#packItems(), ...meshes, ...[...this.#lackingFiles().values()].map(({ item }) => item), ...dropped]
  }

  #target(request: DownloadRequest) {
    return join(request.into === 'models' ? this.#host.models.dir : this.#host.dataDir, request.file)
  }

  #installations() {
    const groups = this.#offers?.installations
    if (groups?.offers.length && this.#studioOrigin()) return groups
  }

  /** Keep the complete file set for progress, resume and sharing: a finished part may still belong to a cancellable group. */
  #grouped(setups: MeshSetup[]) {
    const targets = new Set<string>()
    const offers: ModelOffer[] = []
    for (const { model, files, names, missing } of setups) {
      if (!missing.length) continue
      offers.push({
        id: model.id,
        name: model.name,
        licence: model.licence,
        note: '本机 · 图片建模',
        tip: model.note,
        files: files.map((file) => {
          const request = downloadOf(file, false)
          targets.add(this.#target(request))
          return { ...request, size: file.size, sha256: file.sha256, has: () => names.has(file.name) }
        }),
      })
    }
    return { offers, targets }
  }

  /**
   * On the plugin's own ComfyUI, by library item id, the model files its templates lack, with the templates that need
   * each, and those the reviewed install scripts of the packs installed download, which it does not list.
   */
  #lackingFiles(): Map<string, Lacking> {
    const files = new Map<string, Lacking>()
    if (!this.#needs?.managed) return files
    const downloads = this.#host.downloads.list()
    const grouped = this.#installations()?.targets
    const lack = (file: ModelFile, video: boolean, note: string, size?: number) => {
      const request = downloadOf(file, video)
      if (size) request.size = size
      const target = this.#target(request)
      // A template must not offer an unverified alternative download for a signed-off group member.
      if (grouped?.has(target)) return
      const download = downloads.find((d) => d.file === target && d.state !== 'done' && d.state !== 'cancelled')
      const item: LibraryItem = {
        id: `${FILE}${file.directory}/${file.name}`,
        kind: libraryKindOf(file),
        name: basename(file.name),
        note,
        ...(size ? { size, licence: { name: 'Apache-2.0', commercial: true } } : {}),
        state: 'available',
      }
      if (download?.state === 'failed') Object.assign(item, { state: 'failed', problem: download.problem ?? '下载失败' })
      else if (download) {
        const { bytes, size, bytesPerSecond, etaSeconds } = download
        const speed = { ...(bytesPerSecond === undefined ? {} : { bytesPerSecond }), ...(etaSeconds === undefined ? {} : { etaSeconds }) }
        Object.assign(item, { state: 'downloading', progress: { fraction: size ? bytes / size : 0, ...speed } })
      }
      files.set(item.id, { item, request, target, ...(download ? { download } : {}) })
    }
    // The native graph's immutable, hash-checked sources take precedence over a template's mutable URL.
    for (const file of this.#offers?.move?.missing ?? []) lack(file, true, '轨迹生成「Wan-Move」需要', file.size)
    for (const { template } of this.#workflows)
      for (const file of template?.missing ?? []) {
        const known = files.get(`${FILE}${file.directory}/${file.name}`)
        if (known) known.item.note = known.item.note!.replace(/需要$/, `「${template!.title}」需要`)
        else lack(file, template!.video, `模板「${template!.title}」需要`)
      }
    const packFiles = this.#packFiles()
    const { missing } = lacking(
      packFiles.map(({ file }) => file),
      this.#host.models.list(),
      listedFiles(this.#loaders),
    )
    for (const { file, pack } of packFiles)
      if (missing.includes(file) && !files.has(`${FILE}${file.directory}/${file.name}`)) lack(file, false, `节点包「${pack}」需要`)
    return files
  }

  /** The model files the reviewed install scripts of the packs installed download, with the name of the pack of each. */
  #packFiles(): { file: ModelFile; pack: string }[] {
    return (this.#runner?.nodes.state().packs ?? []).flatMap((pack) =>
      (stepsOf(pack)?.files ?? []).map((file) => ({ file, pack: pack.name })),
    )
  }

  /** Queues the download of a model file a template lacks, which lands in the library or in the ComfyUI's own folder. */
  #fetch(id: string): void {
    const file = this.#lackingFiles().get(id)
    if (!file || (file.download && file.download.state !== 'failed')) return
    this.#host.downloads.enqueue(file.request).then(
      () => this.#libraryChanged(),
      (error: unknown) => this.#host.log(`could not queue ${file.item.name}: ${message(error)}`, 'error'),
    )
  }

  /**
   * The node packs as library items: those installed, and on the plugin's own ComfyUI those its workflows need, with
   * the workflows that need each.
   */
  #packItems(): LibraryItem[] {
    const items = new Map<string, LibraryItem>()
    for (const pack of this.#runner?.nodes.state().packs ?? []) {
      const note = pack.version ?? pack.commit?.slice(0, 7)
      items.set(pack.id, { id: `${PACK}${pack.id}`, kind: 'node', name: pack.name, ...(note ? { note } : {}), state: 'installed' })
    }
    if (this.#needs?.managed)
      for (const [id, { name, workflows }] of this.#wanted())
        if (!items.has(id))
          items.set(id, {
            id: `${PACK}${id}`,
            kind: 'node',
            name,
            note: `工作流${workflows.map((w) => `「${w}」`).join('')}需要`,
            state: 'available',
          })
    for (const [id, install] of this.#installs) {
      const item = items.get(id)
      if (item)
        items.set(
          id,
          'problem' in install
            ? { ...item, state: 'failed', problem: install.problem }
            : { ...item, state: 'downloading', note: install.note },
        )
    }
    return [...items.values()]
  }

  /**
   * By Registry id, the packs the workflows need, at the version the editor recorded or the Registry's newest, with the
   * workflows' names.
   */
  #wanted(): Map<string, { name: string; version: string; workflows: string[] }> {
    const wanted = new Map<string, { name: string; version: string; workflows: string[] }>()
    const needs = this.#needs
    for (const { id, name: workflow } of this.#workflows)
      for (const type of needs?.missing.get(id) ?? []) {
        const pack = needs!.packs.get(type)
        if (!pack) continue
        const entry = wanted.get(pack.id) ?? { name: pack.name, version: pack.version, workflows: [] }
        if (!entry.workflows.includes(workflow)) entry.workflows.push(workflow)
        wanted.set(pack.id, entry)
      }
    return wanted
  }

  #libraryChanged(): void {
    for (const listener of this.#libraryListeners) listener()
  }

  /**
   * Installs the pack `id` a workflow needs once the user said yes, as it is code that runs with their rights; no
   * answer is a no. A failure shows on its item.
   */
  async #install(id: string): Promise<void> {
    const nodes = this.#runner?.nodes
    const wanted = this.#wanted().get(id)
    const under = this.#installs.get(id)
    if (!nodes || !wanted || (under && !('problem' in under))) return
    const step = (note: string) => {
      this.#installs.set(id, { note })
      this.#libraryChanged()
    }
    try {
      step('等待确认')
      const { name, version, publisher } = await nodes.listing(id, wanted.version)
      const yes = await this.#host.ask({
        title: `安装节点包「${name}」${version}？`,
        message: `节点包是 Python 代码，会以你的权限运行。来源：Comfy Registry${publisher ? `（发布者 ${publisher}）` : ''}`,
        accept: '安装',
        decline: '取消',
      })
      if (yes) {
        step('正在安装')
        await nodes.add({ source: 'registry', id, version })
      }
      this.#installs.delete(id)
    } catch (error) {
      this.#installs.set(id, { problem: message(error) })
      this.#host.log(`node pack ${id} was not installed: ${message(error)}`, 'error')
    }
    this.#libraryChanged()
    // ComfyUI loads the packs at start, so it is started again with them once no run uses it.
    await this.refresh()
  }

  async #uninstall(id: string): Promise<void> {
    await this.#runner?.nodes.remove(id)
    this.#libraryChanged()
    await this.refresh()
  }

  /**
   * The workflow files in the folders the settings name, then those dropped (see importer.ts): those in API format as
   * models, those of the editor's to be converted, and those that are neither, or cannot be read, as models that cannot
   * run.
   */
  async #readWorkflows(): Promise<Workflow[]> {
    const folders = this.#host.settings.get('workflows')
    const found: Workflow[] = []
    const ids = new Set<string>()
    for (const folder of Array.isArray(folders) ? (folders as string[]) : []) {
      const names = await readdir(folder).catch((error: unknown) => {
        this.#skip(folder, String(error))
        return []
      })
      for (const name of names.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
        const path = join(folder, name)
        const id = `${WORKFLOW}${name}`
        // A recipe names a workflow by its file's name alone, which then names one file only.
        if (ids.has(id)) {
          this.#skip(path, `a file of that name in an earlier workflow folder is the model ${id}`)
          continue
        }
        ids.add(id)
        found.push(await this.#workflowFile(path, { id, formerIds: [`${WORKFLOW}${path}`], name: name.replace(/\.json$/i, '') }))
      }
    }
    const dropped = await this.#dropped.list().catch((error: unknown) => {
      this.#skip(this.#dropped.dir, message(error))
      return []
    })
    for (const { sha, path, name } of dropped) found.push(await this.#workflowFile(path, { id: `${WORKFLOW}${sha}`, name }))
    return found
  }

  /** The workflow file at `path` as the model `model` names. */
  async #workflowFile(path: string, model: Pick<Workflow, 'id' | 'formerIds' | 'name'>): Promise<Workflow> {
    const json = await readFile(path, 'utf8')
      .then((text) => JSON.parse(text) as unknown)
      .catch((error: unknown) => {
        this.#skip(path, message(error))
        return undefined
      })
    const workflow = { ...model, path, uses: usesOf(json) ?? [] }
    if (isEditor(json)) return { ...workflow, editor: json }
    if (!isGraph(json)) return { ...workflow, capabilities: ['text-to-image'], unsupported: UNREADABLE }
    const why = whyNotOffered(json)
    if (!why) return { ...workflow, capabilities: capabilitiesOf(json) }
    this.#skip(path, why)
    // One that is no model can still have its packs installed already.
    return workflow
  }

  /**
   * The settings of the workflow the dropped file `file` of type `mime` is or carries, on that workflow as a model of its
   * own, kept first (see importer.ts) and named as kept; null when it carries none. The catalog lists it before this
   * answers, so a card made from it is not shown lacking its model meanwhile, without waiting on ComfyUI, which may still
   * be starting. Its values are read at its marked inputs from the graph that made the picture it came in, else from it as
   * converted; one that cannot be converted yet, as ComfyUI is not reached or lacks its nodes, is read at its core nodes.
   * `refs` name the checkpoint and LoRAs it runs with (`refsIn`), which a picture goes by where no ComfyUI lists its
   * workflow; a card on the workflow takes none of them. Nothing it lacks is installed or downloaded from here.
   */
  async importWorkflow(file: string, mime: string): Promise<{ settings: ImportedSettings; refs: ModelRef[] } | null> {
    const found = await carried(file, mime)
    if (!found) return null
    // A picture is passed by the name the app keeps it under, which tells nothing; a workflow file by the name it came with.
    const name = mime === 'application/json' ? basename(file).replace(/\.[^.]*$/, '') : ''
    const kept = await this.#dropped.keep(found, name || undefined)
    const id = `${WORKFLOW}${kept.sha}`
    // A refresh under way may have read the folder before the workflow was kept; this one, which it gives way to, has not.
    void this.refresh()
    await this.#adopt(id, kept)
    const workflow = this.#workflowOf(id)
    // The values are this file's, which the one kept may differ from in what a run fills in; converted as the kept one was.
    const made = workflow?.graph && isEditor(found.json) && this.#needs ? toApi(found.json, this.#needs.info) : undefined
    const converted = made && !('problem' in made) ? (made as Graph) : undefined
    // The graph a picture was made with has ComfyUI's own execution ids, which marks name, as a conversion does.
    const exact = found.ran ?? converted
    const graph = isGraph(found.json) ? found.json : (exact ?? rough(found.json))
    // Marks name the inputs of the workflow as converted, which a rough reading has not.
    const { fields, ...values } = valuesIn(graph, exact && workflow?.marks)
    const plugins = fields && Object.keys(fields).length ? { plugins: fields } : {}
    return { settings: { prompt: '', ...values, model: { backend: this.id, id, name: kept.name }, ...plugins }, refs: refsIn(graph) }
  }

  /**
   * Lists the dropped workflow `kept` as the model `id`, with what ComfyUI said of its nodes when last asked, unless a
   * refresh has listed it already. ComfyUI is not asked again here; the refresh started once it was kept does that.
   */
  async #adopt(id: string, kept: Stored): Promise<void> {
    const workflow = await this.#workflowFile(kept.path, { id, name: kept.name })
    for (;;) {
      if (this.#workflows.some((w) => w.id === id)) return
      const before = this.#needs
      const others = this.#workflows
      const needs =
        before && (await this.#needsOf(before.info, [...others, workflow], { key: '', base: before.base, managed: before.managed }, before))
      // A refresh that applied meanwhile may have listed it, or said what ComfyUI has anew.
      if (this.#needs !== before || this.#workflows !== others) continue
      this.#update(() => {
        this.#workflows = [...others, ...this.#converted([workflow], needs, this.#loaders)]
        this.#needs = needs
      })
      return
    }
  }

  /** Deletes the dropped workflow that is model `id`; a card that still names it shows it lacking. */
  async #forget(id: string): Promise<void> {
    await this.#dropped.remove(id.slice(WORKFLOW.length))
    // A refresh under way may have read the folder before; this one, which it gives way to, has not.
    void this.refresh()
    this.#update(() => {
      this.#workflows = this.#workflows.filter((w) => w.id !== id)
    })
  }

  async #read(path: string): Promise<Graph> {
    const graph: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!isGraph(graph)) throw new Error(UNREADABLE)
    return graph
  }

  /** The imported workflow or template that is model `model`, if it is one. */
  #workflowOf(model: string): Workflow | undefined {
    return this.#workflows.find((w) => w.capabilities && w.id === model)
  }

  /** The workflow or template that is model `model`; undefined for a checkpoint. It fails for one that is gone. */
  #named(model: string): Workflow | undefined {
    const workflow = this.#workflowOf(model)
    if (workflow) return workflow
    if (model.startsWith(SAVED)) throw new Error('找不到这个工作流：ComfyUI 里已没有保存它')
    if (DROPPED.test(model)) throw new Error('找不到这个工作流：拖入的工作流已被移除')
    if (model.startsWith(WORKFLOW)) throw new Error('找不到这个工作流：它的文件夹已不在「插件」的「工作流文件夹」中')
    if (model.startsWith(TEMPLATE)) throw new Error('找不到这个模板：ComfyUI 已不提供它')
    return undefined
  }

  /**
   * The API format `workflow` runs in: its file's, or the one it was converted to, a template's with its files named as
   * the server lists them.
   */
  async #apiOf(workflow: Workflow): Promise<Graph> {
    const { template, graph } = workflow
    if (workflow.unsupported) throw new Error(workflow.unsupported)
    if (!workflow.editor) return this.#read(workflow.path!)
    if (!graph) throw new Error(this.#lacking(workflow, this.#needs) ?? '这个工作流无法转换')
    return template ? relocate(graph, { ...this.#needs?.info, ...this.#loaders }, template.renamed) : graph
  }

  /**
   * The workflow a request asks for: a built-in one for a checkpoint, else the imported file filled in, with its
   * pictures named as `upload` names them.
   */
  async #graph(r: GenerateRequest, seed: Asked['seed'], upload: (r: GenerateRequest) => Promise<Uploaded>): Promise<Graph> {
    const workflow = this.#named(r.model)
    // Only a workflow with LoadImage nodes marked as references takes them; check() refuses a marked one given more.
    const taken = workflow?.marks?.pictures.filter((p) => p.picture === 'reference').length ?? 0
    const uploaded = await upload({ ...r, references: r.references?.slice(0, taken) ?? [] })
    const values = r.plugins?.[PLUGIN]
    const asked = { ...r, seed, ...(values ? { values } : {}) }
    return workflow
      ? fill(await this.#apiOf(workflow), asked, uploaded, workflow.marks)
      : builtIn(asked, uploaded, this.#offers ?? { samplers: [], schedulers: [] })
  }

  /**
   * The workflow `generate` would queue for `r`. Nothing is uploaded, so its pictures go by their own file names in the
   * folder a run uploads them to, where ComfyUI would have the uploaded copies' names, and a seed left to the run stays
   * null.
   */
  async describe(r: GenerateRequest): Promise<RequestDescription> {
    const uploaded = (path: string) => `picreation/${basename(path)}`
    if (isMeshModel(r.model) || r.model === MOVE || r.creation?.studio) {
      const refused = this.#refused(r)
      if (refused) throw new Error(refused)
      const mesh = this.#mesh(r.model)
      const image = `${uploaded(r.media![0]!)} [temp]`
      return {
        title: mesh ? `${mesh.model.name}（本机工作流）` : 'Wan-Move 轨迹生成（本机工作流）',
        format: 'comfy-api',
        body: mesh ? meshGraph(r, r.seed, image, mesh.names) : moveGraph(r, r.seed, image, this.#offers!.move!.names),
      }
    }
    const named = async ({ init, mask, firstFrame, lastFrame, references }: GenerateRequest): Promise<Uploaded> => ({
      ...(init ? { image: uploaded(init.path) } : {}),
      ...(mask ? { mask: uploaded(mask) } : {}),
      ...(firstFrame ? { first: uploaded(firstFrame) } : {}),
      ...(lastFrame ? { last: uploaded(lastFrame) } : {}),
      ...(references?.length ? { references: references.map(uploaded) } : {}),
    })
    return { title: 'ComfyUI 工作流（API 格式）', format: 'comfy-api', body: await this.#graph(r, r.seed, named) }
  }

  /**
   * Saves the workflow of `r`'s model, in the editor's format it was read in, into the ComfyUI's list as
   * `PiCreation/<name>.json`, in place of the one saved before, and resolves to that ComfyUI's page. The workflow is
   * saved as it is: the request's values are filled in only into the API format, which the editor does not open. A saved
   * App is in the list already. ComfyUI's docs name no address that opens a saved workflow, so the page opens as it is,
   * with the workflow in its list.
   */
  async edit(r: GenerateRequest): Promise<{ url: string }> {
    const workflow = this.#named(r.model)
    const comfy = this.#comfy(this.#base)
    if (workflow?.saved) return { url: `${comfy.base}/` }
    if (!workflow?.editor) throw new Error(workflow?.unsupported ?? API_ONLY)
    // The characters ComfyUI refuses in a file name, as a template's title may hold.
    await comfy.saveWorkflow(`${EDITED}${workflow.name.replace(/[\\/:*?"<>|]/g, '_')}.json`, workflow.editor)
    return { url: `${comfy.base}/` }
  }

  /**
   * Another runtime needs the GPU: the ComfyUI the runs used unloads its models and empties its cache. `/free` only
   * flags that for ComfyUI's worker, which does it on its next loop, after any workflow running there, so this answers
   * once what ComfyUI holds has dropped and stopped changing, and fails when it has not in time.
   */
  async #free(): Promise<void> {
    if (!this.#used) return
    const comfy = this.#comfy(this.#used)
    const before = await this.#reserved(comfy)
    await comfy.json('/free', { unload_models: true, free_memory: true })
    if (before === undefined) return
    const deadline = Date.now() + this.#freeWaitMs
    for (let previous = before; ; await sleep(this.#freePollMs)) {
      const now = await this.#reserved(comfy)
      if (now === undefined) return
      const freed = now <= FREED_BYTES || (now < before && now === previous)
      const late = !freed && Date.now() >= deadline
      if (freed || late) this.#host.gpu.holding(now)
      if (freed) return
      if (late)
        throw new Error(`ComfyUI still holds ${(now / 2 ** 30).toFixed(1)} GiB ${this.#freeWaitMs / 1000} s after being asked to free it`)
      previous = now
    }
  }

  /** What torch reserves on ComfyUI's first device; undefined on a device where `/system_stats` does not say that. */
  async #reserved(comfy: Comfy): Promise<number | undefined> {
    const stats = await comfy.json<{ devices?: { type?: unknown; torch_vram_total?: unknown }[] } | null>('/system_stats')
    const device = stats?.devices?.[0]
    const bytes = device?.torch_vram_total
    return typeof device?.type === 'string' && RESERVING.has(device.type) && typeof bytes === 'number' ? bytes : undefined
  }

  /** Tells the kernel what ComfyUI keeps on the GPU, for where the driver does not say what each process holds (Windows). */
  async #holding(comfy: Comfy): Promise<void> {
    const bytes = await this.#reserved(comfy).catch((error: unknown) => {
      this.#host.log(`could not read what ComfyUI holds on the GPU: ${String(error)}`, 'warn')
      return undefined
    })
    if (bytes !== undefined) this.#host.gpu.holding(bytes)
  }

  async check(r: GenerateRequest, credentials?: Credentials): Promise<CheckResult> {
    const refused = this.#refused(r, credentials)
    if (refused) return { ok: false, reason: refused }
    if ((r.model === MOVE || isMeshModel(r.model)) && !r.planning) {
      try {
        await studioSource(r)
      } catch (error) {
        return { ok: false, reason: message(error) }
      }
    }
    return { ok: true }
  }

  /**
   * Why a run of `r` cannot start, before anything is uploaded: its workflow cannot run, the request lacks a picture it
   * marks or brings more references than it marks, or a field's choice is one the server no longer lists, such as a
   * model file removed since.
   */
  #refused(r: GenerateRequest, credentials?: Credentials): string | undefined {
    if (isMeshModel(r.model) || r.creation?.studio?.kind === 'model3d') {
      const problem = meshProblem(r)
      if (problem) return problem
      if (!this.#studioOrigin(credentials)) return MESH_LOCAL
      const setup = this.#mesh(r.model)
      return setup ? setup.problem : NEED_MESH
    }
    if (r.model === MOVE || r.creation?.studio) {
      const problem = moveProblem(r)
      if (problem) return problem
      if (!this.#studioOrigin(credentials)) return LOCAL_ONLY
      return this.#offers?.move ? this.#offers.move.problem : NEED_MOVE
    }
    const workflow = this.#workflowOf(r.model)
    if (workflow?.unsupported) return workflow.unsupported
    const lacking = workflow?.marks && picturesLacking(workflow.marks, r)
    if (lacking) return lacking
    const values = r.plugins?.[PLUGIN] ?? {}
    for (const { field } of workflow?.marks?.fields ?? []) {
      const value = values[field.id]
      if (field.field.type === 'choice' && value !== undefined && !field.field.options.some((o) => o.value === value))
        return `未安装：ComfyUI 中没有 ${String(value).replace(/^.*[\\/]/, '')}`
    }
    return undefined
  }

  generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    return this.#run(r, job, null)
  }

  resume(r: GenerateRequest, state: JobState, job: JobContext): Promise<Made> {
    if (isMeshModel(r.model) || r.creation?.studio?.kind === 'model3d')
      return Promise.reject(new Error('本机三维重建不能恢复已提交的任务，请重新生成'))
    return this.#run(r, job, state as unknown as Kept)
  }

  async #run(r: GenerateRequest, job: JobContext, kept: Kept | null): Promise<Made> {
    if (r.kind === 'audio') throw new Error('ComfyUI 只能生成图片和视频')
    if (r.kind === 'video' && r.model !== MOVE && !r.model.startsWith(WORKFLOW) && !r.model.startsWith(TEMPLATE))
      throw new Error('ComfyUI 的大模型只能生成图片：视频要用保存视频的工作流或模板')
    if (r.kind === 'video' && (r.duration === undefined || r.fps === undefined)) throw new Error('视频请求缺少时长或帧率')
    const refused = this.#refused(r, job.credentials)
    if (refused) throw new Error(refused)
    this.#runs++
    try {
      return await this.#make(r, job, kept)
    } catch (error) {
      if (isMeshModel(r.model) && (error as Partial<Failure>).code === 'out_of_memory')
        throw Object.assign(error as Error, { message: '三维重建显存不足，请关闭占用显存的程序或降低贴图分辨率后重试' })
      if (r.model === MOVE && (error as Partial<Failure>).code === 'out_of_memory')
        throw Object.assign(error as Error, { message: 'Wan-Move 显存不足，请关闭占用显存的程序或换用显存更大的本机显卡' })
      const gone = ['comfy_stopped', 'comfy_unreachable'].includes((error as Partial<Failure>).code ?? '')
      const ended = gone && !job.credentials['url'] ? await this.#runner?.ended() : undefined
      throw ended === undefined ? error : stopFailure(error as Error, ended)
    } finally {
      this.#runs--
    }
  }

  async #make(r: GenerateRequest, job: JobContext, kept: Kept | null): Promise<Made> {
    const selected = this.#base
    const address = await this.#address(job.credentials['url'], this.#runs === 1).catch((error: unknown) => {
      throw startFailure(error)
    })
    const follow = { signal: job.signal, progress: job.progress, ...(r.preview ? { preview: r.preview } : {}) }
    const seed = kept?.seed ?? r.seed ?? randomInt(2 ** 32)
    const moving = r.model === MOVE
    const mesh = isMeshModel(r.model)
    const studio = moving || mesh
    const server = studio ? moveOrigin(address.url, address.managed, this.#host.credentials.get('url')) : address.url
    const changed = kept && (kept.managed !== address.managed || (!kept.managed && kept.server !== server))
    const localOnly = mesh ? MESH_LOCAL : LOCAL_ONLY
    if (!server || (studio && (address.managed !== this.#managed || changed))) throw new Error(localOnly)
    const authorize = () => {
      const origin = this.#studioOrigin(job.credentials)
      // The managed runner may have acquired a new port in #address, before a refresh advertised the new one.
      if (!origin || address.managed !== this.#managed || (origin !== server && (!address.managed || this.#base !== selected)))
        throw new Error(localOnly)
    }
    let comfy = studio ? this.#comfy(server, mesh ? 'mesh' : 'studio', authorize) : this.#comfy(kept?.server ?? server)
    // The plugin's own ComfyUI takes a new port each time it starts, so one kept from before then is gone, and its
    // queue with it. A workflow the server no longer has, because it restarted too, runs again from the start.
    const gone = kept?.managed && kept.server !== address.url
    if (gone) this.#host.log(`the ComfyUI ${kept.prompt} was queued on has started again since; running it again`, 'info')
    const workflow = this.#workflowOf(r.model)
    // Checked against the server it is about to go to: one started again since has the packs installed meanwhile.
    if (workflow && (!kept || gone)) {
      const lacking = this.#lacking(workflow, await this.#need(this.#comfy(address.url), this.#workflows, address.managed))
      if (lacking) throw new Error(lacking)
    }
    // A workflow with marks has its frames checked by #refused, by the LoadImage nodes marked: one its author left
    // unmarked keeps the picture it was saved with.
    const lacksFrame = workflow && !workflow.marks && r.kind === 'video' ? frameLacking(await this.#apiOf(workflow), r) : undefined
    if (lacksFrame) throw new Error(lacksFrame)
    // What a workflow needs is not known before ComfyUI runs it, so every runtime that used the GPU before frees its memory.
    const lease = await this.#host.gpu.acquire({ label: basename(r.model), signal: job.signal })
    let images: Image[] | null
    try {
      images = kept && !gone ? await comfy.resume(kept, follow) : null
      if (!images) {
        let graph: Graph
        if (studio) {
          job.progress({ phase: mesh ? '检查本机三维节点、模型、内存和显存' : '检查本机 Wan-Move 轨迹节点、模型和显存' })
          const signal = AbortSignal.any([job.signal as AbortSignal, AbortSignal.timeout(LIST_TIMEOUT_MS)])
          const models = address.managed ? this.#host.models.list() : undefined
          const setup = mesh
            ? (await inspectMeshes(comfy, models, signal, 'run')).find(({ model }) => model.id === r.model)
            : await inspectMove(comfy, models, signal)
          if (!setup) throw new Error(NEED_MESH)
          if (setup.problem) throw new Error(setup.problem)
          const type = await studioSource(r)
          const image = await comfy.upload(r.media![0]!, job.signal, type)
          graph = mesh ? meshGraph(r, seed, image, setup.names) : moveGraph(r, seed, image, setup.names)
        } else {
          comfy = this.#comfy(server)
          const upload = (file: string) => comfy.upload(file, job.signal)
          graph = await this.#graph(r, seed, async ({ init, mask, firstFrame, lastFrame, references }) => ({
            ...(init ? { image: await upload(init.path) } : {}),
            ...(mask ? { mask: await upload(mask) } : {}),
            ...(firstFrame ? { first: await upload(firstFrame) } : {}),
            ...(lastFrame ? { last: await upload(lastFrame) } : {}),
            ...(references?.length ? { references: await Promise.all(references.map(upload)) } : {}),
          }))
        }
        // A local reconstruction and its GLB cannot be persisted as a resumable provider job.
        images = mesh
          ? await comfy.run(graph, follow)
          : await comfy.run(graph, follow, (queued) => job.submitted({ ...queued, server, managed: address.managed, seed }))
      }
      await this.#holding(comfy)
    } finally {
      this.#used = comfy.base
      lease.release()
    }
    job.progress({ phase: '取回结果', fraction: 1 })
    if (mesh) {
      const file = join(r.dir, 'render.png')
      const model = join(r.dir, 'scene.glb')
      await comfy.download(images[0]!, file, job)
      await comfy.download(images[1]!, model, job)
      return { outputs: [{ kind: 'image', file, mime: 'image/png', width: 768, height: 768 }], mesh: model, seed }
    }
    const outputs: Output[] = []
    for (const [i, image] of images.entries()) {
      const mime = VIDEOS[extname(image.filename).toLowerCase()]
      // A video run's pictures, such as frames a workflow also saves, are not what was asked for, nor a picture run's videos.
      if ((r.kind === 'video') !== !!mime) {
        this.#host.log(
          `left out ${image.filename}: ${mime ? 'a picture run takes pictures' : 'a video run takes MP4 and WebM videos'}`,
          'info',
        )
        continue
      }
      const file = join(r.dir, `${i + 1}-${basename(image.filename)}`)
      await comfy.download(image, file, job)
      if (mime) {
        const poster = await this.#poster(file, job.signal)
        outputs.push({ kind: 'video', file, mime, width: r.width, height: r.height, duration: r.duration!, fps: r.fps!, ...poster })
        continue
      }
      const output = await outputOf(file, r)
      if (output) outputs.push(output)
      else this.#host.log(`left out ${image.filename}: the app takes PNG, JPEG and WebP pictures from ComfyUI`, 'warn')
    }
    if (!outputs.length)
      throw new Error(
        r.kind === 'video'
          ? '工作流没有输出视频：需要一个保存 MP4 或 WebM 的节点，如 SaveVideo、SaveWEBM 或 VHS_VideoCombine'
          : '工作流没有输出图片：需要一个 SaveImage 或 PreviewImage 节点',
      )
    return { outputs, seed }
  }

  /**
   * The first frame of `video` as a JPEG beside it. Without one the video still plays and the canvas shows an empty
   * frame until it does, so a poster FFmpeg could not make is logged, not a failed run.
   */
  async #poster(video: string, signal: CancelSignal): Promise<{ poster?: string }> {
    const poster = video.replace(/\.[^.]+$/, '.jpg')
    try {
      const command = await this.#host.components.need('ffmpeg')
      const args = ['-v', 'error', '-y', '-i', video, '-frames:v', '1', '-q:v', '2', poster]
      const { code, tail } = await this.#host.process.run({ name: 'FFmpeg', command, args, signal })
      if (code === 0) return { poster }
      this.#host.log(`FFmpeg made no poster of ${basename(video)} (exit ${code}): ${tail.join(' ')}`, 'warn')
    } catch (error) {
      if (signal.aborted) throw error
      this.#host.log(`could not make a poster of ${basename(video)}: ${message(error)}`, 'warn')
    }
    return {}
  }
}

export function activate(context: PluginContext): void {
  const log = (message: string, level: LogLevel) => context.log(message, level)
  const managed = new Managed({ ...context, log })
  const backend = new ComfyBackend(
    {
      credentials: context.credentials,
      settings: context.settings,
      gpu: context.gpu,
      ask: (question) => context.ask(question),
      process: context.process,
      components: context.components,
      models: context.models,
      downloads: context.downloads,
      dataDir: context.dataDir,
      log,
    },
    managed,
  )
  context.backends.register(backend)
  context.importers.register('comfyui-workflow', { read: (file, mime) => backend.importWorkflow(file, mime) })
  context.credentials.onChange(() => backend.refresh())
  context.settings.onChange(() => void backend.refresh())
  // A template's model file that landed in the library is no longer lacking.
  context.models.onChange(() => void backend.refresh())
  // An install that finished or was removed, or another release put in use, changes which ComfyUI there is; its
  // progress does not.
  let installed = ''
  managed.onChange(() => {
    const now = JSON.stringify(managed.state().items.map((i) => [i.id, i.state === 'installed', !!i.active]))
    if (now === installed) return
    installed = now
    void backend.refresh()
  })
  // Managed stops a ComfyUI of the Python replaced first, as it listens from before.
  context.python.onChange(ENV, () => void backend.refresh())
  // Reading the install fails only into the engine's state, which says why.
  void managed.start()
  setInterval(() => void backend.refresh(), REFRESH_MS).unref()
}
