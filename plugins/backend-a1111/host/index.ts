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
  CheckResult,
  Choice,
  ControlChoice,
  Credentials,
  GenerateRequest,
  JobContext,
  LogLevel,
  Made,
  ModelChoice,
  PluginContext,
  RunError,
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

function serverName(base: string): string {
  try {
    return new URL(base).origin
  } catch {
    return '配置的地址'
  }
}

class WebUiError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, message: string, code: string) {
    super(message)
    this.status = status
    this.code = code
  }
}

const runError = (message: string, code: string): RunError => Object.assign(new Error(message), { code })

/** A WebUI can put paths, tracebacks and extension details in its error body, which are neither safe nor actionable here. */
function failure(status: number): WebUiError {
  if (status === 401 || status === 403) return new WebUiError(status, 'WebUI 拒绝登录：在插件设置中检查「API 登录」', 'webui_auth')
  if (status === 404) return new WebUiError(status, '没有 WebUI 的 API：请确认它已用 --api 参数启动', 'webui_api_missing')
  if (status === 400 || status === 422)
    return new WebUiError(status, 'WebUI 拒绝了请求：检查模型、采样器和输入图片后重试', 'webui_invalid_request')
  if (status >= 500) return new WebUiError(status, 'WebUI 执行失败：检查模型、显存和 WebUI 日志', 'webui_execution')
  return new WebUiError(status, `WebUI 请求失败（状态码 ${status}）：请检查 WebUI 是否可用`, 'webui_request_failed')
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
    throw runError(`无法连接到 ${serverName(server.base)} 上的 WebUI：请确认它已用 --api 参数启动`, 'webui_unreachable')
  })
  if (!response.ok) throw failure(response.status)
  try {
    return (await response.json()) as T
  } catch {
    throw runError('WebUI 返回的数据格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response')
  }
}

function listOf<T>(value: unknown, name: string): T[] {
  if (!Array.isArray(value)) throw runError(`WebUI 返回的${name}格式无效：请更新 WebUI 或检查反向代理`, 'webui_invalid_response')
  return value as T[]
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
interface Vae {
  model_name: string
  filename: string
}
interface Lora {
  name: string
  alias?: string
  path?: string
}
/** What the WebUI offers, with the checkpoint title each model id is loaded by. */
interface Listed {
  models: ModelChoice[]
  titles: Map<string, string>
  samplers: Sampler[]
  schedulers: Scheduler[]
  /** `null` means this older WebUI does not have the optional endpoint. */
  vaes: Choice[] | null
  vaeNames: Set<string>
  loras: Choice[] | null
  loraNames: Map<string, string>
  controls: ControlChoice[] | null
}

/** An extra-network name is placed in `<lora:name:weight>`, whose delimiters must never come from a server response. */
const safeLoraName = (name: unknown): name is string => typeof name === 'string' && !!name && !/[<>:\r\n]/.test(name)

interface ListedLora extends Choice {
  prompt: string
}

function loraOf(lora: Lora): ListedLora | null {
  const prompt = safeLoraName(lora.alias) ? lora.alias : safeLoraName(lora.name) ? lora.name : null
  return prompt ? { id: lora.name, name: prompt, prompt, ...(lora.path ? { fileName: lora.path.replace(/^.*[\\/]/, '') } : {}) } : null
}

/** The extension tells us exactly which named model accepts each control type; file names are never inferred. */
function controlsOf(value: unknown): ControlChoice[] {
  if (!value || typeof value !== 'object' || !('control_types' in value) || !value.control_types || typeof value.control_types !== 'object')
    throw runError('ControlNet 返回的控制类型格式无效：请更新扩展或检查反向代理', 'webui_invalid_response')
  const models = new Map<string, Set<string>>()
  for (const [type, offered] of Object.entries(value.control_types as Record<string, { model_list?: unknown }>)) {
    const kind = type.toLowerCase()
    if (kind === 'all' || !/^[a-z0-9_-]+$/.test(kind)) continue
    if (!offered || !Array.isArray(offered.model_list) || offered.model_list.some((model) => typeof model !== 'string' || !model))
      throw runError('ControlNet 返回的模型列表格式无效：请更新扩展或检查反向代理', 'webui_invalid_response')
    for (const model of offered.model_list) {
      // The extension documents `None` as the no-model default, not an adapter a recipe can run.
      if (model === 'None') continue
      const kinds = models.get(model) ?? new Set<string>()
      kinds.add(kind)
      models.set(model, kinds)
    }
  }
  return [...models].map(([id, kinds]) => ({ id, name: id.replace(/^.*[\\/]/, ''), kinds: [...kinds].sort() }))
}

/** What a picture's bytes are, by their first bytes, and a PNG's size from its header. */
function pictureOf(bytes: Buffer): { mime: string; ext: string; size?: { width: number; height: number } } {
  if (bytes.subarray(1, 4).toString('latin1') === 'PNG')
    return { mime: 'image/png', ext: 'png', size: { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) } }
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return { mime: 'image/jpeg', ext: 'jpg' }
  if (bytes.subarray(8, 12).toString('latin1') === 'WEBP') return { mime: 'image/webp', ext: 'webp' }
  throw runError('WebUI 返回的图片格式无法识别：请检查 WebUI 的输出格式', 'webui_invalid_response')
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
      capabilities: ['text-to-image', 'image-to-image', 'inpaint', ...(listed?.controls?.length ? (['control'] as const) : [])],
      vaes: listed?.vaes ?? [],
      loras: listed?.loras ?? [],
      samplers: listed?.samplers.map((s) => s.name) ?? [],
      schedulers: listed?.schedulers.map((s) => s.name) ?? [],
      controls: listed?.controls ?? [],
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
      const optional = <T>(path: string) =>
        call<T>(server, path, { signal }).catch((error: unknown) => {
          if (error instanceof WebUiError && error.status === 404) return null
          throw error
        })
      const [models, samplers, schedulers, vaes, loras, controls] = await Promise.all([
        call<SdModel[]>(server, '/sdapi/v1/sd-models', { signal }),
        call<Sampler[]>(server, '/sdapi/v1/samplers', { signal }),
        // WebUIs before 1.9 have no schedulers: their samplers carry the schedule in their names.
        call<Scheduler[]>(server, '/sdapi/v1/schedulers', { signal }).catch((error: unknown) => {
          if (error instanceof WebUiError && error.status === 404) return []
          throw error
        }),
        optional<Vae[]>('/sdapi/v1/sd-vae'),
        optional<Lora[]>('/sdapi/v1/loras'),
        optional<unknown>('/controlnet/control_types'),
      ])
      const knownModels = listOf<SdModel>(models, '模型列表')
      const knownSamplers = listOf<Sampler>(samplers, '采样器列表')
      const knownSchedulers = listOf<Scheduler>(schedulers, '调度器列表')
      if (knownModels.some((m) => typeof m.title !== 'string' || typeof m.model_name !== 'string' || typeof m.filename !== 'string'))
        throw runError('WebUI 返回的模型列表格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response')
      if (knownSamplers.some((s) => typeof s.name !== 'string') || knownSchedulers.some((s) => typeof s.name !== 'string'))
        throw runError('WebUI 返回的采样器或调度器列表格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response')
      const knownVaes = vaes === null ? null : listOf<Vae>(vaes, 'VAE 列表')
      const knownLoras = loras === null ? null : listOf<Lora>(loras, 'LoRA 列表')
      if (knownVaes?.some((vae) => typeof vae.model_name !== 'string' || typeof vae.filename !== 'string'))
        throw runError('WebUI 返回的 VAE 列表格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response')
      if (
        knownLoras?.some(
          (lora) =>
            typeof lora.name !== 'string' ||
            (lora.alias !== undefined && typeof lora.alias !== 'string') ||
            (lora.path !== undefined && typeof lora.path !== 'string'),
        )
      )
        throw runError('WebUI 返回的 LoRA 列表格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response')
      // A checkpoint goes by its file's name, which is what the WebUI writes into a picture's parameters as `Model`,
      // so an imported picture finds it again; two of the same name in different folders go by their whole path.
      const named = knownModels.map((m) => ({ ...m, id: m.filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') }))
      const ids = named.map((m) => (named.filter((o) => o.id === m.id).length > 1 ? m.model_name : m.id))
      const offeredLoras =
        knownLoras?.flatMap((lora) => {
          const offered = loraOf(lora)
          return offered ? [offered] : []
        }) ?? []
      listed = {
        // The WebUI may run on another machine, so its files go by their names, which the library matches.
        models: ids.map((id, i) => ({ id, name: id, tiers: [], fileName: knownModels[i]!.filename.replace(/^.*[\\/]/, '') })),
        titles: new Map(ids.map((id, i) => [id, knownModels[i]!.title])),
        samplers: knownSamplers,
        schedulers: knownSchedulers,
        vaes:
          knownVaes?.map((vae) => ({
            id: vae.model_name,
            name: vae.model_name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, ''),
            fileName: vae.filename.replace(/^.*[\\/]/, ''),
          })) ?? null,
        vaeNames: new Set(knownVaes?.map((vae) => vae.model_name)),
        loras: knownLoras === null ? null : offeredLoras.map(({ prompt: _, ...lora }) => lora),
        loraNames: new Map(offeredLoras.map((lora) => [lora.id, lora.prompt])),
        controls: controls === null ? null : controlsOf(controls),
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

  /** Checks all request choices without reading a file or calling the server, for `check` and `generate` alike. */
  #validate(r: GenerateRequest): {
    sampler: Sampler | undefined
    scheduler: Scheduler | undefined
    loras: string[]
    control: GenerateRequest['control']
  } {
    const listed = this.#listed
    // The app names samplers as ComfyUI does (`dpmpp_2m`); the WebUI knows those as aliases with a `k_` in front.
    const sampler = listed?.samplers.find((s) => s.name === r.sampler || s.aliases?.some((a) => a === r.sampler || a === `k_${r.sampler}`))
    const scheduler = listed?.schedulers.find((s) => s.name === r.scheduler || s.label === r.scheduler)
    if (r.kind !== 'image') throw runError('WebUI 只能生成图片', 'webui_unsupported_output')
    if (r.mask && !r.init) throw runError('修补需要先提供要重绘的图片', 'webui_missing_init')
    if (listed?.models.length && !listed.titles.has(r.model)) throw runError(`WebUI 中没有模型 ${r.model}`, 'webui_model_missing')
    if (r.sampler && listed?.samplers.length && !sampler) throw runError(`WebUI 中没有采样器 ${r.sampler}`, 'webui_sampler_missing')
    // An older WebUI without this endpoint receives no scheduler and uses its own default; the kernel may retain a placeholder then.
    if (r.scheduler && listed?.schedulers.length && !scheduler)
      throw runError(`WebUI 中没有调度器 ${r.scheduler}`, 'webui_scheduler_missing')
    if (r.vae) {
      if (!listed?.vaes) throw runError('此 WebUI 未提供 VAE 列表：升级 WebUI 后重试', 'webui_vae_unavailable')
      if (!listed.vaeNames.has(r.vae)) throw runError('WebUI 中没有所选 VAE：刷新模型列表后重试', 'webui_vae_missing')
    }
    if (r.loras?.length && !listed?.loras) throw runError('此 WebUI 未提供 LoRA 列表：升级 WebUI 后重试', 'webui_lora_unavailable')
    const loras = r.loras ?? []
    const selectedLoras = loras.map((lora) => {
      const name = listed?.loraNames.get(lora.id)
      if (!name) throw runError('WebUI 中没有所选 LoRA：刷新模型列表后重试', 'webui_lora_missing')
      if (!Number.isFinite(lora.strength)) throw runError('LoRA 强度必须是有限数字', 'webui_lora_invalid_strength')
      return `<lora:${name}:${lora.strength}>`
    })
    const control = r.control
    if (control && !listed?.controls)
      throw runError('此 WebUI 未提供 ControlNet：安装并启用 ControlNet 扩展后重试', 'webui_control_unavailable')
    const adapter = control && listed?.controls?.find((offered) => offered.id === control.adapter)
    if (control && !adapter) throw runError('WebUI 中没有所选 ControlNet 模型：刷新模型列表后重试', 'webui_control_missing')
    if (control && !adapter!.kinds.includes(control.kind))
      throw runError('所选 ControlNet 模型不支持这类控制图：请选择它列出的控制类型', 'webui_control_kind_missing')
    if (
      control &&
      (![control.strength, control.start, control.end].every(Number.isFinite) ||
        control.start < 0 ||
        control.end > 1 ||
        control.start > control.end)
    )
      throw runError('ControlNet 的强度和生效范围无效', 'webui_control_invalid_settings')
    if (r.references?.length) throw runError('当前 WebUI 连接未提供参考图支持：请选择不带参考图的配方', 'webui_unsupported_input')
    return { sampler, scheduler, loras: selectedLoras, control }
  }

  async check(r: GenerateRequest, _credentials: Credentials): Promise<CheckResult> {
    try {
      this.#validate(r)
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : 'WebUI 请求无效' }
    }
  }

  /** The request in the WebUI's terms, after the same preflight validation `check` reports. */
  async #body(r: GenerateRequest): Promise<Record<string, unknown>> {
    const listed = this.#listed
    const { sampler, scheduler, loras, control } = this.#validate(r)
    const base64 = async (path: string) => (await readFile(path)).toString('base64')
    return {
      prompt: [r.prompt, ...loras].filter(Boolean).join(' '),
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
      override_settings: { sd_model_checkpoint: listed?.titles.get(r.model) ?? r.model, ...(r.vae ? { sd_vae: r.vae } : {}) },
      override_settings_restore_afterwards: false,
      ...(r.init ? { init_images: [await base64(r.init.path)], denoising_strength: r.init.strength } : {}),
      // Inpainting starts from the picture under the mask ("original") and works on the whole picture at its size.
      ...(r.mask ? { mask: await base64(r.mask), inpainting_fill: 1, inpaint_full_res: false, mask_blur: 4 } : {}),
      ...(control
        ? {
            alwayson_scripts: {
              controlnet: {
                args: [
                  {
                    enabled: true,
                    image: await base64(control.path),
                    // PiCreation gives this adapter an already-made control image, so no preprocessor is guessed.
                    module: 'none',
                    model: control.adapter,
                    weight: control.strength,
                    guidance_start: control.start,
                    guidance_end: control.end,
                  },
                ],
              },
            },
          }
        : {}),
    }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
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
      if (!Array.isArray(answer.images) || typeof answer.images[0] !== 'string')
        throw runError('WebUI 没有返回可用图片：检查模型和 WebUI 日志后重试', 'webui_invalid_response')
      const bytes = Buffer.from(answer.images[0], 'base64')
      const picture = pictureOf(bytes)
      const file = join(r.dir, `picture.${picture.ext}`)
      await writeFile(file, bytes)
      let seed: number | undefined
      if (typeof answer.info === 'string') {
        try {
          const info = JSON.parse(answer.info) as { seed?: unknown }
          seed = typeof info.seed === 'number' ? info.seed : undefined
        } catch {
          throw runError('WebUI 返回的生成信息格式无效：图片未保存，请更新 WebUI 或检查反向代理', 'webui_invalid_response')
        }
      }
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
