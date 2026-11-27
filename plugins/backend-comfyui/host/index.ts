/**
 * Makes pictures and videos with ComfyUI: one the user runs, at the address in the plugin's credentials, else the one PiCreation
 * installed and runs itself (see managed.ts), else one at ComfyUI's usual http://127.0.0.1:8188. Each checkpoint it can
 * load is a model that runs in a built-in picture workflow; each workflow the user exported in API format into one of
 * the folders in the settings is a model of its own, filled in from the request, which makes a video when it saves one.
 * A queued workflow outlives the app, so a run cut off by a restart is picked up from ComfyUI's queue or history.
 * The node classes a workflow uses that ComfyUI lacks are named on its model; for the plugin's own ComfyUI, the Comfy
 * Registry packs that provide them are items of its library, installed once the user said yes to it.
 */
import { randomInt } from 'node:crypto'
import { open, readdir, readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { basename, extname, join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  CancelSignal,
  Capability,
  GenerateRequest,
  JobContext,
  JobState,
  Library,
  LibraryItem,
  LogLevel,
  Made,
  ModelChoice,
  Output,
  PluginContext,
  RequestDescription,
} from '@picreation/plugin-api'
import { Comfy, type Image, type Queued } from './client.ts'
import { ENV, Managed } from './managed.ts'
import type { Nodes } from './nodes.ts'
import {
  builtIn,
  capabilitiesOf,
  fill,
  frameLacking,
  isGraph,
  usesOf,
  whyNotOffered,
  type Asked,
  type Graph,
  type Uploaded,
  type Use,
} from './workflows.ts'

const DEFAULT_URL = 'http://127.0.0.1:8188'
/** How often ComfyUI is asked what it offers, so one started or given new models after the app is noticed. */
const REFRESH_MS = 30_000
const LIST_TIMEOUT_MS = 10_000
/** An imported workflow's model id is this, then its file's path. */
const WORKFLOW = 'workflow:'
/** A node pack's library item id is this, then its Registry id. */
const PACK = 'node:'
const notApi = (path: string) => `${basename(path)} 不是 API 格式的 ComfyUI 工作流：请在 ComfyUI 中用「导出（API）」保存`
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

interface Offers {
  checkpoints: string[]
  samplers: string[]
  schedulers: string[]
  loras: string[]
  vaes: string[]
}

/** A workflow file in the folders: a model when it is in API format (with its capabilities), else only what it needs. */
interface Workflow {
  path: string
  name: string
  uses: Use[]
  capabilities?: Capability[]
}

/** What the workflows need of the ComfyUI at `base` that it lacks, worked out again only once either changed. */
interface Needs {
  key: string
  base: string
  /** It is the plugin's own ComfyUI, which packs can be installed into. */
  managed: boolean
  /** By workflow path, the node classes it uses that the server has not. */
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
  nodes: Pick<Nodes, 'state' | 'add' | 'remove' | 'find' | 'listing'>
}

/** What the backend needs of its plugin's context: FFmpeg, run by the kernel, makes a video's poster. */
export type Host = Pick<PluginContext, 'credentials' | 'settings' | 'gpu' | 'ask' | 'process'> & {
  components: Pick<PluginContext['components'], 'need'>
  log(message: string, level: LogLevel): void
}

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** A picture's type by its first bytes, and a PNG's size from its header; null for anything else. */
async function outputOf(file: string, r: GenerateRequest): Promise<Output | null> {
  const handle = await open(file)
  const head = Buffer.alloc(24)
  await handle.read(head, 0, 24, 0).finally(() => handle.close())
  if (head.subarray(1, 4).toString('latin1') === 'PNG')
    return { kind: 'image', file, mime: 'image/png', width: head.readUInt32BE(16), height: head.readUInt32BE(20) }
  const mime =
    head[0] === 0xff && head[1] === 0xd8 ? 'image/jpeg' : head.subarray(8, 12).toString('latin1') === 'WEBP' ? 'image/webp' : null
  return mime && { kind: 'image', file, mime, width: r.width, height: r.height }
}

export class ComfyBackend implements Backend {
  readonly id = 'comfyui'
  /** The plugin's own ComfyUI's engines, and the node packs its workflows need or it has. */
  readonly library: Library | undefined
  readonly #runner: Runner | undefined
  readonly #host: Host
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
  /** Runs under way, so the plugin's own ComfyUI is never restarted under one. */
  #runs = 0
  /** The ComfyUI the last run used, which holds the models it loaded until asked to free them. */
  #used: string | undefined
  /** Workflow files already reported as unusable, so each is logged once and not every refresh. */
  readonly #skipped = new Set<string>()
  readonly #freePollMs: number
  readonly #freeWaitMs: number

  constructor(host: Host, managed?: Runner, options: { freePollMs?: number; freeWaitMs?: number } = {}) {
    this.#host = host
    this.#runner = managed
    this.library = managed && {
      state: () => {
        const own = managed.state()
        return { ...own, items: [...own.items, ...this.#packItems()] }
      },
      onChange: (listener) => {
        this.#libraryListeners.add(listener)
        const off = managed.onChange(listener)
        return () => {
          off()
          this.#libraryListeners.delete(listener)
        }
      },
      download: (id) => (id.startsWith(PACK) ? void this.#install(id.slice(PACK.length)) : managed.download(id)),
      // A pack's install is called off while it is asked about, from the question; after, it is done in one go.
      cancel: (id) => {
        if (!id.startsWith(PACK)) managed.cancel(id)
      },
      remove: (id) => (id.startsWith(PACK) ? this.#uninstall(id.slice(PACK.length)) : managed.remove(id)),
      ...(managed.use ? { use: (id: string) => managed.use!(id) } : {}),
      // Asks the Registry again about the classes it could not be asked about.
      refresh: async () => {
        if (this.#needs?.unreached) this.#needs = { ...this.#needs, key: '' }
        await Promise.all([managed.refresh(), this.refresh()])
      },
    }
    this.#freePollMs = options.freePollMs ?? FREE_POLL_MS
    this.#freeWaitMs = options.freeWaitMs ?? FREE_WAIT_MS
    host.gpu.onReclaim(() => this.#free())
  }

  catalog(): BackendCatalog {
    const offers = this.#offers
    // Another ComfyUI's folders cannot be told from here, so its files stay unnamed.
    const file = (folder: string, name: string) => {
      const path = this.#managed ? this.#runner?.file(folder, name) : undefined
      return path === undefined ? {} : { file: path }
    }
    const models: ModelChoice[] = [
      ...(offers?.checkpoints ?? []).map((name) => ({
        id: name,
        name: name.replace(/\.[^.]+$/, ''),
        tiers: [],
        ...file('checkpoints', name),
      })),
      ...(offers ? this.#workflows : []).flatMap(({ path, name, capabilities }) =>
        capabilities
          ? [{ id: `${WORKFLOW}${path}`, name, note: this.#lacking(path, this.#needs) ?? '工作流', tiers: [], capabilities }]
          : [],
      ),
    ]
    const empty = 'ComfyUI 里没有模型：请把模型放进它的 models/checkpoints，或在插件设置中添加工作流文件夹'
    return {
      ready: !this.#problem && models.length > 0,
      ...(this.#problem ? { problem: this.#problem } : models.length ? {} : { problem: empty }),
      note: `使用 ${this.#base} 上的 ComfyUI 生成图片和视频。`,
      models,
      capabilities: ['text-to-image', 'image-to-image', 'inpaint'],
      vaes: (offers?.vaes ?? []).map((id) => ({ id, name: id })),
      loras: (offers?.loras ?? []).map((id) => ({ id, name: id.replace(/\.[^.]+$/, ''), ...file('loras', id) })),
      samplers: offers?.samplers ?? [],
      schedulers: offers?.schedulers ?? [],
      controls: [],
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  #comfy(server: string): Comfy {
    return new Comfy(server, (message) => this.#host.log(message, 'warn'))
  }

  /** The ComfyUI to use: the one at the address saved, else the managed one, started if need be, else the usual one. */
  async #address(saved: string | undefined, idle: boolean): Promise<{ url: string; managed: boolean }> {
    if (saved) return { url: saved, managed: false }
    const managed = await this.#runner?.url(idle)
    return managed ? { url: managed, managed: true } : { url: DEFAULT_URL, managed: false }
  }

  /** Asks ComfyUI what it offers and reads the workflow folders again; tells listeners when that changed. */
  async refresh(): Promise<void> {
    const refresh = ++this.#refreshes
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
      const [[checkpoints], [samplers, schedulers], [loras], [vaes]] = await Promise.all([
        comfy.options('CheckpointLoaderSimple', ['ckpt_name'], signal),
        comfy.options('KSampler', ['sampler_name', 'scheduler'], signal),
        comfy.options('LoraLoader', ['lora_name'], signal),
        comfy.options('VAELoader', ['vae_name'], signal),
      ])
      offers = { checkpoints: checkpoints!, samplers: samplers!, schedulers: schedulers!, loras: loras!, vaes: vaes! }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
      if (!saved && this.#runner?.state().items.every((i) => i.state === 'available'))
        problem = '未找到 ComfyUI：可在「设置 › 引擎」中安装由 PiCreation 运行的 ComfyUI，或在插件设置中填写已在运行的 ComfyUI 的地址'
    }
    const workflows = await this.#readWorkflows()
    let needs: Needs | null = null
    if (offers)
      needs = await this.#need(comfy, workflows, managed).catch((error: unknown) => {
        problem = message(error)
        return null
      })
    if (refresh !== this.#refreshes) return
    const before = JSON.stringify(this.catalog())
    const packs = JSON.stringify(this.#packItems())
    this.#base = comfy.base
    this.#offers = offers
    this.#managed = managed
    this.#problem = problem
    this.#workflows = workflows
    this.#needs = needs
    if (JSON.stringify(this.catalog()) !== before) for (const listener of this.#listeners) listener()
    if (JSON.stringify(this.#packItems()) !== packs) this.#libraryChanged()
  }

  /**
   * What `workflows` need of the ComfyUI `comfy` that it lacks: each class missing is matched to the pack the editor
   * recorded for it, else, on the plugin's own ComfyUI, where packs can be installed, to the one the Registry knows. The
   * node classes the server has are read again only while it lacks some, as a ComfyUI given the packs and started again
   * keeps its address; a class it lacked before keeps the pack found for it, so the Registry is asked once.
   */
  async #need(comfy: Comfy, workflows: Workflow[], managed: boolean): Promise<Needs> {
    const key = JSON.stringify([comfy.base, managed, workflows.map((w) => [w.path, w.uses])])
    const before = this.#needs?.key === key ? this.#needs : null
    if (before && !before.missing.size) return before
    const classes = await comfy.classes(AbortSignal.timeout(LIST_TIMEOUT_MS))
    const missing = new Map<string, string[]>()
    const packs = new Map<string, { id: string; name: string; version: string }>()
    for (const { path, uses } of workflows) {
      const lacks = uses.filter((use) => !classes.has(use.type))
      if (lacks.length)
        missing.set(
          path,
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
    return { key, base: comfy.base, managed, missing, packs, unreached }
  }

  /** Why workflow `path` cannot run on the ComfyUI `needs` is about, and what to do: the node classes it lacks. */
  #lacking(path: string, needs: Needs | null): string | undefined {
    const types = needs?.missing.get(path)
    if (!needs || !types?.length) return undefined
    const unfound = types.filter((type) => !needs.packs.has(type))
    const installed = new Set(this.#runner?.nodes.state().packs.map((p) => p.id))
    const hint = !needs.managed
      ? `请在 ${needs.base} 上的 ComfyUI 中安装`
      : unfound.length && needs.unreached
        ? '没能连上 Comfy Registry 查找节点包，可在「设置 › 引擎」中点「检查更新」重试'
        : unfound.length
          ? `Comfy Registry 上找不到提供 ${unfound.join('、')} 的节点包`
          : types.every((type) => installed.has(needs.packs.get(type)!.id))
            ? '节点包已安装，ComfyUI 重新启动后可用'
            : '在「设置 › 引擎」中安装'
    return `缺少节点：${types.join('、')} — ${hint}`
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
    for (const { path, name: workflow } of this.#workflows)
      for (const type of needs?.missing.get(path) ?? []) {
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
   * The workflow files in the folders the settings name: those in API format as models, those of the editor's for what
   * they need only, which is logged; files that are neither are logged and left out.
   */
  async #readWorkflows(): Promise<Workflow[]> {
    const skip = (path: string, why: string) => {
      if (this.#skipped.has(path)) return
      this.#skipped.add(path)
      this.#host.log(`skipped workflow ${path}: ${why}`, 'warn')
    }
    const folders = this.#host.settings.get('workflows')
    const found: Workflow[] = []
    for (const folder of Array.isArray(folders) ? (folders as string[]) : []) {
      const names = await readdir(folder).catch((error: unknown) => {
        skip(folder, String(error))
        return []
      })
      for (const name of names.filter((n) => n.toLowerCase().endsWith('.json')).sort()) {
        const path = join(folder, name)
        const json = await readFile(path, 'utf8')
          .then((text) => JSON.parse(text) as unknown)
          .catch((error: unknown) => {
            skip(path, message(error))
            return undefined
          })
        if (json === undefined) continue
        const workflow = { path, name: name.replace(/\.json$/i, ''), uses: usesOf(json) ?? [] }
        const why = isGraph(json) ? whyNotOffered(json) : notApi(path)
        if (isGraph(json) && !why) {
          found.push({ ...workflow, capabilities: capabilitiesOf(json) })
          continue
        }
        skip(path, why!)
        // One that is no model, such as one saved from the editor, can still have its packs installed already.
        if (workflow.uses.length) found.push(workflow)
      }
    }
    return found
  }

  async #read(path: string): Promise<Graph> {
    const graph: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!isGraph(graph)) throw new Error(notApi(path))
    return graph
  }

  /** The imported workflow that is model `model`, if it is one. */
  #workflowOf(model: string): Workflow | undefined {
    return model.startsWith(WORKFLOW) ? this.#workflows.find((w) => w.capabilities && `${WORKFLOW}${w.path}` === model) : undefined
  }

  /**
   * The workflow a request asks for: a built-in one for a checkpoint, else the imported file filled in, with its
   * pictures named as `upload` names them.
   */
  async #graph(r: GenerateRequest, seed: Asked['seed'], upload: (r: GenerateRequest) => Promise<Uploaded>): Promise<Graph> {
    const workflow = this.#workflowOf(r.model)
    if (r.model.startsWith(WORKFLOW) && !workflow) throw new Error('找不到这个工作流：它的文件夹已不在插件设置中')
    const uploaded = await upload(r)
    const asked = { ...r, seed }
    return workflow
      ? fill(await this.#read(workflow.path), asked, uploaded)
      : builtIn(asked, uploaded, this.#offers ?? { samplers: [], schedulers: [] })
  }

  /**
   * The workflow `generate` would queue for `r`. Nothing is uploaded, so its pictures go by their own file names where
   * ComfyUI would have the uploaded copies' names, and a seed left to the run stays null.
   */
  async describe(r: GenerateRequest): Promise<RequestDescription> {
    const named = async ({ init, mask, firstFrame, lastFrame }: GenerateRequest): Promise<Uploaded> => ({
      ...(init ? { image: basename(init.path) } : {}),
      ...(mask ? { mask: basename(mask) } : {}),
      ...(firstFrame ? { first: basename(firstFrame) } : {}),
      ...(lastFrame ? { last: basename(lastFrame) } : {}),
    })
    return { title: 'ComfyUI 工作流（API 格式）', format: 'comfy-api', body: await this.#graph(r, r.seed, named) }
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

  generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    return this.#run(r, job, null)
  }

  resume(r: GenerateRequest, state: JobState, job: JobContext): Promise<Made> {
    return this.#run(r, job, state as unknown as Kept)
  }

  async #run(r: GenerateRequest, job: JobContext, kept: Kept | null): Promise<Made> {
    if (r.kind === 'audio') throw new Error('ComfyUI 后端只能生成图片和视频')
    if (r.kind === 'video' && !r.model.startsWith(WORKFLOW)) throw new Error('ComfyUI 的检查点只能生成图片：视频要用保存视频的工作流')
    if (r.kind === 'video' && (r.duration === undefined || r.fps === undefined)) throw new Error('视频请求缺少时长或帧率')
    this.#runs++
    try {
      return await this.#make(r, job, kept)
    } finally {
      this.#runs--
    }
  }

  async #make(r: GenerateRequest, job: JobContext, kept: Kept | null): Promise<Made> {
    const address = await this.#address(job.credentials['url'], this.#runs === 1)
    const follow = { signal: job.signal, progress: job.progress, ...(r.preview ? { preview: r.preview } : {}) }
    const seed = kept?.seed ?? r.seed ?? randomInt(2 ** 32)
    let comfy = this.#comfy(kept?.server ?? address.url)
    // The plugin's own ComfyUI takes a new port each time it starts, so one kept from before then is gone, and its
    // queue with it. A workflow the server no longer has, because it restarted too, runs again from the start.
    const gone = kept?.managed && kept.server !== address.url
    if (gone) this.#host.log(`the ComfyUI ${kept.prompt} was queued on has started again since; running it again`, 'info')
    const workflow = this.#workflowOf(r.model)
    const lacksFrame = workflow && r.kind === 'video' ? frameLacking(await this.#read(workflow.path), r) : undefined
    if (lacksFrame) throw new Error(lacksFrame)
    // Checked against the server it is about to go to: one started again since has the packs installed meanwhile.
    if (workflow && (!kept || gone)) {
      const lacking = this.#lacking(workflow.path, await this.#need(this.#comfy(address.url), this.#workflows, address.managed))
      if (lacking) throw new Error(lacking)
    }
    // What a workflow needs is not known before ComfyUI runs it, so every runtime that used the GPU before frees its memory.
    const lease = await this.#host.gpu.acquire({ label: basename(r.model), signal: job.signal })
    let images: Image[] | null
    try {
      images = kept && !gone ? await comfy.resume(kept, follow) : null
      if (!images) {
        comfy = this.#comfy(address.url)
        const graph = await this.#graph(r, seed, async ({ init, mask, firstFrame, lastFrame }) => ({
          ...(init ? { image: await comfy.upload(init.path) } : {}),
          ...(mask ? { mask: await comfy.upload(mask) } : {}),
          ...(firstFrame ? { first: await comfy.upload(firstFrame) } : {}),
          ...(lastFrame ? { last: await comfy.upload(lastFrame) } : {}),
        }))
        images = await comfy.run(graph, follow, (queued) =>
          job.submitted({ ...queued, server: address.url, managed: address.managed, seed }),
        )
      }
      await this.#holding(comfy)
    } finally {
      this.#used = comfy.base
      lease.release()
    }
    job.progress({ phase: '取回结果', fraction: 1 })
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
      await comfy.download(image, file)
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
      log,
    },
    managed,
  )
  context.backends.register(backend)
  context.credentials.onChange(() => void backend.refresh())
  context.settings.onChange(() => void backend.refresh())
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
