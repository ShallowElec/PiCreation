/**
 * Makes pictures with ComfyUI: one the user runs, at the address in the plugin's credentials, else the one PiCreation
 * installed and runs itself (see managed.ts), else one at ComfyUI's usual http://127.0.0.1:8188. Each checkpoint it can
 * load is a model that runs in a built-in workflow; each workflow the user exported in API format into one of the
 * folders in the settings is a model of its own, filled in from the request.
 * A queued workflow outlives the app, so a run cut off by a restart is picked up from ComfyUI's queue or history.
 */
import { randomInt } from 'node:crypto'
import { open, readdir, readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import { basename, join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  Capability,
  GenerateRequest,
  JobContext,
  JobState,
  Library,
  LogLevel,
  Made,
  ModelChoice,
  Output,
  PluginContext,
  RequestDescription,
} from '@picreation/plugin-api'
import { Comfy, type Image, type Queued } from './client.ts'
import { ENV, Managed } from './managed.ts'
import { builtIn, capabilitiesOf, fill, isGraph, type Asked, type Graph, type Uploaded } from './workflows.ts'

const DEFAULT_URL = 'http://127.0.0.1:8188'
/** How often ComfyUI is asked what it offers, so one started or given new models after the app is noticed. */
const REFRESH_MS = 30_000
const LIST_TIMEOUT_MS = 10_000
/** An imported workflow's model id is this, then its file's path. */
const WORKFLOW = 'workflow:'
/**
 * The device types whose `torch_vram_total` in `/system_stats` is what torch reserves there; for `cpu` and `mps` it is
 * the machine's RAM, and under DirectML always 1 GiB, which measures nothing.
 */
const RESERVING = new Set(['cuda', 'mlu', 'npu', 'xpu'])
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

interface Workflow {
  path: string
  name: string
  capabilities: Capability[]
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
}

/** What the backend needs of its plugin's context. */
export type Host = Pick<PluginContext, 'credentials' | 'settings' | 'gpu'> & { log(message: string, level: LogLevel): void }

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
  readonly library: Runner | undefined
  readonly #host: Host
  readonly #listeners = new Set<() => void>()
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
    this.library = managed
    this.#freePollMs = options.freePollMs ?? FREE_POLL_MS
    this.#freeWaitMs = options.freeWaitMs ?? FREE_WAIT_MS
    host.gpu.onReclaim(() => this.#free())
  }

  catalog(): BackendCatalog {
    const offers = this.#offers
    // Another ComfyUI's folders cannot be told from here, so its files stay unnamed.
    const file = (folder: string, name: string) => {
      const path = this.#managed ? this.library?.file(folder, name) : undefined
      return path === undefined ? {} : { file: path }
    }
    const models: ModelChoice[] = [
      ...(offers?.checkpoints ?? []).map((name) => ({
        id: name,
        name: name.replace(/\.[^.]+$/, ''),
        tiers: [],
        ...file('checkpoints', name),
      })),
      ...(offers ? this.#workflows : []).map((w) => ({
        id: `${WORKFLOW}${w.path}`,
        name: w.name,
        note: '工作流',
        tiers: [],
        capabilities: w.capabilities,
      })),
    ]
    const empty = 'ComfyUI 里没有模型：请把模型放进它的 models/checkpoints，或在插件设置中添加工作流文件夹'
    return {
      ready: !this.#problem && models.length > 0,
      ...(this.#problem ? { problem: this.#problem } : models.length ? {} : { problem: empty }),
      note: `使用 ${this.#base} 上的 ComfyUI 生成图片。`,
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
    const managed = await this.library?.url(idle)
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
      if (!saved && this.library?.state().items.every((i) => i.state === 'available'))
        problem = '未找到 ComfyUI：可在「设置 › 引擎」中安装由 PiCreation 运行的 ComfyUI，或在插件设置中填写已在运行的 ComfyUI 的地址'
    }
    const workflows = await this.#readWorkflows()
    if (refresh !== this.#refreshes) return
    const before = JSON.stringify(this.catalog())
    this.#base = comfy.base
    this.#offers = offers
    this.#managed = managed
    this.#problem = problem
    this.#workflows = workflows
    if (JSON.stringify(this.catalog()) !== before) for (const listener of this.#listeners) listener()
  }

  /** The API-format workflows in the folders the settings name; files that are not one are logged and left out. */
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
        const graph = await this.#read(path).catch((error: unknown) => {
          skip(path, error instanceof Error ? error.message : String(error))
          return null
        })
        if (graph) found.push({ path, name: name.replace(/\.json$/i, ''), capabilities: capabilitiesOf(graph) })
      }
    }
    return found
  }

  async #read(path: string): Promise<Graph> {
    const graph: unknown = JSON.parse(await readFile(path, 'utf8'))
    if (!isGraph(graph)) throw new Error(`${basename(path)} 不是 API 格式的 ComfyUI 工作流：请在 ComfyUI 中用「导出（API）」保存`)
    return graph
  }

  /**
   * The workflow a request asks for: a built-in one for a checkpoint, else the imported file filled in, with its
   * pictures named as `upload` names them.
   */
  async #graph(r: GenerateRequest, seed: Asked['seed'], upload: (r: GenerateRequest) => Promise<Uploaded>): Promise<Graph> {
    const workflow = r.model.startsWith(WORKFLOW) ? this.#workflows.find((w) => `${WORKFLOW}${w.path}` === r.model) : undefined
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
    const named = async ({ init, mask }: GenerateRequest): Promise<Uploaded> => ({
      ...(init ? { image: basename(init.path) } : {}),
      ...(mask ? { mask: basename(mask) } : {}),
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
    if (r.kind !== 'image') throw new Error('ComfyUI 后端只能生成图片')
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
    // What a workflow needs is not known before ComfyUI runs it, so every runtime that used the GPU before frees its memory.
    const lease = await this.#host.gpu.acquire({ label: basename(r.model), signal: job.signal })
    let images: Image[] | null
    try {
      images = kept && !gone ? await comfy.resume(kept, follow) : null
      if (!images) {
        comfy = this.#comfy(address.url)
        const graph = await this.#graph(r, seed, async ({ init, mask }) => ({
          ...(init ? { image: await comfy.upload(init.path) } : {}),
          ...(mask ? { mask: await comfy.upload(mask) } : {}),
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
      const file = join(r.dir, `${i + 1}-${basename(image.filename)}`)
      await comfy.download(image, file)
      const output = await outputOf(file, r)
      if (output) outputs.push(output)
      else this.#host.log(`left out ${image.filename}: the app takes PNG, JPEG and WebP pictures from ComfyUI`, 'warn')
    }
    if (!outputs.length) throw new Error('工作流没有输出图片：需要一个 SaveImage 或 PreviewImage 节点')
    return { outputs, seed }
  }
}

export function activate(context: PluginContext): void {
  const log = (message: string, level: LogLevel) => context.log(message, level)
  const managed = new Managed({ ...context, log })
  const backend = new ComfyBackend({ credentials: context.credentials, settings: context.settings, gpu: context.gpu, log }, managed)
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
