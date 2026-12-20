/**
 * Makes pictures with an AUTOMATIC1111 or Forge WebUI the user runs with `--api`, through its HTTP API: the models,
 * samplers and schedulers it lists, txt2img, and img2img with a mask for inpainting, while its progress and live
 * preview are polled; cancelling interrupts it. The WebUI answers a request only once the picture is made and keeps
 * nothing of it after a restart, so a run is never resumed: the app runs it again.
 */
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  Backend,
  BackendCatalog,
  GenerateRequest,
  JobContext,
  LogLevel,
  Made,
  ModelChoice,
  PluginContext,
} from '@picreation/plugin-api'

const DEFAULT_URL = 'http://127.0.0.1:7860'
/** How often the WebUI is asked what it offers, so one started or changed after the app is noticed. */
const REFRESH_MS = 30_000
const LIST_TIMEOUT_MS = 10_000

interface Server {
  base: string
  headers: Record<string, string>
}

/** Where the WebUI is and how to sign in to it, from the plugin's credentials. */
const serverOf = (credential: (key: string) => string | undefined): Server => {
  const auth = credential('auth')
  return {
    base: (credential('url') || DEFAULT_URL).replace(/\/+$/, ''),
    headers: auth ? { authorization: `Basic ${Buffer.from(auth).toString('base64')}` } : {},
  }
}

class WebUiError extends Error {
  readonly status: number
  constructor(status: number, message: string) {
    super(message)
    this.status = status
  }
}

/** Calls the API and reads its JSON answer; a failure says what went wrong in words for the user. */
async function call<T>(server: Server, path: string, options: { body?: unknown; signal?: AbortSignal } = {}): Promise<T> {
  const { body, signal } = options
  const response = await fetch(`${server.base}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { ...server.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    ...(signal ? { signal } : {}),
  }).catch((error: unknown) => {
    if (signal?.aborted) throw error
    throw new Error(`无法连接到 ${server.base} 上的 WebUI：请确认它已用 --api 参数启动`)
  })
  if (response.ok) return (await response.json()) as T
  if (response.status === 401) throw new WebUiError(401, 'WebUI 拒绝登录：在插件设置中检查「API 登录」')
  if (response.status === 404) throw new WebUiError(404, `${server.base} 上没有 WebUI 的 API：请用 --api 参数启动 WebUI`)
  const text = await response.text()
  const detail = (() => {
    try {
      const json = JSON.parse(text) as { detail?: unknown; error?: unknown; errors?: unknown }
      return String(json.errors ?? json.detail ?? json.error ?? text)
    } catch {
      return text // not JSON: the WebUI or a proxy in front of it answered in plain text or HTML
    }
  })()
  throw new WebUiError(response.status, `WebUI 出错：${detail.slice(0, 300)}（状态码 ${response.status}）`)
}

interface SdModel {
  title: string
  model_name: string
  filename: string
}
interface Sampler {
  name: string
  aliases?: string[]
}
interface Scheduler {
  name: string
  label?: string
}
/** What the WebUI offers, with the checkpoint title each model id is loaded by. */
interface Listed {
  models: ModelChoice[]
  titles: Map<string, string>
  samplers: Sampler[]
  schedulers: Scheduler[]
}

/** What a picture's bytes are, by their first bytes, and a PNG's size from its header. */
function pictureOf(bytes: Buffer): { mime: string; ext: string; size?: { width: number; height: number } } {
  if (bytes.subarray(1, 4).toString('latin1') === 'PNG')
    return { mime: 'image/png', ext: 'png', size: { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { mime: 'image/jpeg', ext: 'jpg' }
  if (bytes.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  throw new Error('WebUI 返回的图片格式无法识别')
}

export interface Options {
  /** How often a run asks for its progress, in ms. */
  pollMs?: number
  log?(message: string, level: LogLevel): void
}

export class WebUiBackend implements Backend {
  readonly id = 'a1111'
  readonly #credentials: PluginContext['credentials']
  readonly #listeners = new Set<() => void>()
  readonly #pollMs: number
  readonly #log: (message: string, level: LogLevel) => void
  #listed: Listed | null = null
  #problem: string | undefined = '正在连接 WebUI'
  #base = DEFAULT_URL
  /** Bumped by every refresh, so a slower earlier one does not overwrite a later one. */
  #refreshes = 0
  /** The newest refresh, which every one it replaced settles with. */
  #newest: Promise<void> = Promise.resolve()

  constructor(credentials: PluginContext['credentials'], options: Options = {}) {
    this.#credentials = credentials
    this.#pollMs = options.pollMs ?? 1000
    this.#log = options.log ?? (() => {})
  }

  catalog(): BackendCatalog {
    const listed = this.#listed
    return {
      ready: !this.#problem && !!listed?.models.length,
      ...(this.#problem ? { problem: this.#problem } : listed?.models.length ? {} : { problem: 'WebUI 里没有模型' }),
      note: `使用 ${this.#base} 上的 AUTOMATIC1111 或 Forge WebUI 生成图片。`,
      models: listed?.models ?? [],
      capabilities: ['text-to-image', 'image-to-image', 'inpaint'],
      vaes: [],
      loras: [],
      samplers: listed?.samplers.map((s) => s.name) ?? [],
      schedulers: listed?.schedulers.map((s) => s.name) ?? [],
      controls: [],
    }
  }

  onCatalog(listener: () => void): () => void {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  /**
   * Asks the WebUI what it offers now, and tells listeners when that changed. One that a newer refresh replaced settles
   * once that one has applied what it read, so whoever waits on it, as a save of the address does, finds the catalog
   * of the address saved last.
   */
  refresh(): Promise<void> {
    this.#newest = this.#refresh(++this.#refreshes)
    return this.#newest
  }

  async #refresh(refresh: number): Promise<void> {
    const server = serverOf((key) => this.#credentials.get(key))
    const signal = AbortSignal.timeout(LIST_TIMEOUT_MS)
    let listed: Listed | null = null
    let problem: string | undefined
    try {
      const [models, samplers, schedulers] = await Promise.all([
        call<SdModel[]>(server, '/sdapi/v1/sd-models', { signal }),
        call<Sampler[]>(server, '/sdapi/v1/samplers', { signal }),
        // WebUIs before 1.9 have no schedulers: their samplers carry the schedule in their names.
        call<Scheduler[]>(server, '/sdapi/v1/schedulers', { signal }).catch((error: unknown) => {
          if (error instanceof WebUiError && error.status === 404) return []
          throw error
        }),
      ])
      // A checkpoint goes by its file's name, which is what the WebUI writes into a picture's parameters as `Model`,
      // so an imported picture finds it again; two of the same name in different folders go by their whole path.
      const named = models.map((m) => ({ ...m, id: m.filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') }))
      const ids = named.map((m) => (named.filter((o) => o.id === m.id).length > 1 ? m.model_name : m.id))
      listed = {
        // The WebUI may run on another machine, so its files go by their names, which the library matches.
        models: ids.map((id, i) => ({ id, name: id, tiers: [], fileName: models[i]!.filename.replace(/^.*[\\/]/, '') })),
        titles: new Map(ids.map((id, i) => [id, models[i]!.title])),
        samplers,
        schedulers,
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
    }
    if (refresh !== this.#refreshes) return this.#newest
    const before = JSON.stringify(this.catalog())
    this.#base = server.base
    this.#listed = listed
    this.#problem = problem
    if (JSON.stringify(this.catalog()) !== before) for (const listener of this.#listeners) listener()
  }

  /** The request in the WebUI's terms; a sampler or scheduler it does not know is left to its default. */
  async #body(r: GenerateRequest): Promise<Record<string, unknown>> {
    const listed = this.#listed
    // The app names samplers as ComfyUI does (`dpmpp_2m`); the WebUI knows those as aliases with a `k_` in front.
    const sampler = listed?.samplers.find((s) => s.name === r.sampler || s.aliases?.some((a) => a === r.sampler || a === `k_${r.sampler}`))
    const scheduler = listed?.schedulers.find((s) => s.name === r.scheduler || s.label === r.scheduler)
    const base64 = async (path: string) => (await readFile(path)).toString('base64')
    return {
      prompt: r.prompt,
      negative_prompt: r.negative,
      seed: r.seed ?? -1,
      steps: r.steps,
      cfg_scale: r.cfg,
      width: r.width,
      height: r.height,
      ...(sampler ? { sampler_name: sampler.name } : {}),
      ...(scheduler ? { scheduler: scheduler.name } : {}),
      batch_size: 1,
      n_iter: 1,
      send_images: true,
      save_images: false,
      // Kept loaded afterwards: loading a checkpoint takes longer than most runs.
      override_settings: { sd_model_checkpoint: listed?.titles.get(r.model) ?? r.model },
      override_settings_restore_afterwards: false,
      ...(r.init ? { init_images: [await base64(r.init.path)], denoising_strength: r.init.strength } : {}),
      // Inpainting starts from the picture under the mask ("original") and works on the whole picture at its size.
      ...(r.mask ? { mask: await base64(r.mask), inpainting_fill: 1, inpaint_full_res: false, mask_blur: 4 } : {}),
    }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    if (r.kind !== 'image') throw new Error('WebUI 只能生成图片')
    const server = serverOf((key) => job.credentials[key])
    const body = await this.#body(r)
    const request = new AbortController()
    const interrupt = () => {
      call(server, '/sdapi/v1/interrupt', { body: {} }).then(
        () => request.abort(job.signal.reason),
        (error: unknown) => {
          this.#log(`could not interrupt the WebUI: ${String(error)}`, 'warn')
          request.abort(job.signal.reason)
        },
      )
    }
    if (job.signal.aborted) throw job.signal.reason
    job.signal.addEventListener('abort', interrupt, { once: true })
    let settled = false
    try {
      const made = call<{ images: string[]; info: string }>(server, `/sdapi/v1/${r.init ? 'img2img' : 'txt2img'}`, {
        body,
        signal: request.signal,
      }).finally(() => (settled = true))
      const [answer] = await Promise.all([made, this.#watch(server, r, job, () => settled)])
      const bytes = Buffer.from(answer.images[0] ?? '', 'base64')
      const picture = pictureOf(bytes)
      const file = join(r.dir, `picture.${picture.ext}`)
      await writeFile(file, bytes)
      const seed = (JSON.parse(answer.info) as { seed?: number }).seed
      const size = picture.size ?? { width: r.width, height: r.height }
      return { outputs: [{ kind: 'image', file, mime: picture.mime, ...size }], ...(seed === undefined ? {} : { seed }) }
    } catch (error) {
      if (job.signal.aborted) throw job.signal.reason
      throw error
    } finally {
      job.signal.removeEventListener('abort', interrupt)
    }
  }

  /** Reports the WebUI's progress and live preview until the run's answer is in. */
  async #watch(server: Server, r: GenerateRequest, job: JobContext, settled: () => boolean): Promise<void> {
    let shown = ''
    while (!settled()) {
      await new Promise((resolve) => setTimeout(resolve, this.#pollMs))
      if (settled()) return
      // A poll that fails only misses one look at the progress; the run's own answer says whether it worked.
      const p = await call<{ progress: number; eta_relative: number; current_image: string | null }>(
        server,
        '/sdapi/v1/progress?skip_current_image=false',
      ).catch(() => null)
      if (!p || settled()) continue
      const preview = !!r.preview && !!p.current_image && p.current_image !== shown
      if (preview) {
        shown = p.current_image!
        await writeFile(r.preview!, Buffer.from(shown, 'base64'))
      }
      job.progress({ fraction: p.progress, ...(p.eta_relative > 0 ? { etaSeconds: p.eta_relative } : {}), ...(preview ? { preview } : {}) })
    }
  }
}

export function activate(context: PluginContext): void {
  const backend = new WebUiBackend(context.credentials, { log: (message, level) => context.log(message, level) })
  context.backends.register(backend)
  context.credentials.onChange(() => backend.refresh())
  void backend.refresh()
  setInterval(() => void backend.refresh(), REFRESH_MS).unref()
}
