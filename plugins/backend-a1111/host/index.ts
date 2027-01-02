/**
 * Makes pictures with an AUTOMATIC1111 or Forge WebUI the user runs with `--api`, through its HTTP API: the models,
 * samplers and schedulers it lists, txt2img, and img2img with a mask for inpainting, while its progress and live
 * preview are polled; cancelling interrupts it. The WebUI answers a request only once the picture is made and keeps
 * nothing of it after a restart, so a run is never resumed: the app runs it again.
 */
import { readFile, writeFile } from 'node:fs/promises'
import * as http from 'node:http'
import * as https from 'node:https'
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
  ModelEntry,
  PluginContext,
  RunError,
} from '@picreation/plugin-api'
import { answerOf, explain, type Answer } from './failure.ts'

const DEFAULT_URL = 'http://127.0.0.1:7860'
/** How often the WebUI is asked what it offers, so one started or changed after the app is noticed. */
const REFRESH_MS = 30_000
const LIST_TIMEOUT_MS = 10_000
/**
 * The ControlNet extension's types that do nothing with a control picture as it is: they take what a preprocessor makes
 * of it (CLIP or face embeddings, the picture with its mask cut out), which is no picture a card can bring. A T2I
 * adapter for depth, canny or pose maps is listed under those types too.
 */
const NEEDS_PREPROCESSOR = new Set(['ip-adapter', 'instant-id', 'inpaint', 'reference', 'revision', 't2i-adapter'])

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

/** The WebUI answered with an error of `status`; `answer` is its own words. */
class WebUiError extends Error {
  readonly status: number
  readonly code: string
  readonly answer: Answer
  constructor(status: number, message: string, code: string, answer: Answer) {
    super(message)
    this.status = status
    this.code = code
    this.answer = answer
  }

  get said(): string {
    return this.answer.said
  }
}

const runError = (message: string, code: string): RunError => Object.assign(new Error(message), { code })

/**
 * What an error answer to any call means; one to a run is told from its words (`explain`). A 404 is a route the WebUI
 * does not have, unless it names what was not found on one it has (`Init image not found`).
 */
function failure(status: number, answer: Answer): WebUiError {
  const [message, code] =
    status === 401 || status === 403
      ? ['WebUI 拒绝登录：在「引擎与平台」中检查「API 登录」', 'webui_auth']
      : status === 404 && !answer.said.includes(' not found')
        ? ['没有 WebUI 的 API：请确认它已用 --api 参数启动', 'webui_api_missing']
        : ['WebUI 出错，没有完成请求', 'webui_request_failed']
  return new WebUiError(status, message, code, answer)
}

/** What the system and Node's `fetch` call a connection that was made and then ended early. */
const BROKEN = new Set(['ECONNRESET', 'EPIPE', 'UND_ERR_SOCKET'])

/** `error` of a call whose connection broke before the whole answer was in, as when the WebUI dies; undefined for any other. */
function broken(error: unknown): RunError | undefined {
  // `fetch` keeps the system's error as its own one's cause.
  const { cause = error } = error as { cause?: unknown }
  const { code, message } = cause as { code?: string; message?: string }
  if (code === undefined || !BROKEN.has(code)) return undefined
  return Object.assign(runError('WebUI 在响应过程中断开了连接，请确认它仍在运行后重试', 'webui_disconnected'), {
    said: `${code}: ${message}`,
  })
}

/** `error` of a run on `model` as the app shows it: the exception that ended it, in words. */
function told(error: unknown, model: string, vae: boolean): unknown {
  if (!(error instanceof WebUiError) || error.code !== 'webui_request_failed') return error
  const { code, message } = explain(error.answer, model, vae)
  return Object.assign(new Error(message), { code, said: error.said })
}

/**
 * Posts as `fetch` does, but waits for the answer without end: `fetch` gives up on an answer that has not begun after
 * 5 minutes, and the WebUI begins one only once the picture is made. A computer that is gone still ends the wait, as
 * Node's agent has TCP ask after it. A connection of its own, as the WebUI may be closing one it was asked on before.
 */
async function post(
  url: string,
  { headers, ...init }: { headers: Record<string, string>; body: string; signal?: AbortSignal },
  moved = false,
) {
  const { body, signal } = init
  const response = await new Promise<Response>((resolve, reject) => {
    const { request } = url.startsWith('https:') ? https : http
    request(url, { method: 'POST', headers: { ...headers, connection: 'close' }, ...(signal ? { signal } : {}) }, (answer) => {
      const chunks: Buffer[] = []
      answer.on('error', reject)
      answer.on('data', (chunk: Buffer) => chunks.push(chunk))
      answer.on('end', () => {
        const { location } = answer.headers
        const status = answer.statusCode!
        const body = Buffer.concat(chunks)
        try {
          resolve(new Response(body.length ? body : null, { status, headers: location ? { location } : {} }))
        } catch {
          // A status no `Response` has, as over 599. Thrown here, outside the promise, it would end the plugin's process.
          reject(failure(status, answerOf(status, body.toString())))
        }
      })
    })
      .on('error', reject)
      .end(body)
  })
  // The two that keep a POST one, which a proxy in front of the WebUI may answer with; the login stays with its host.
  const location = response.status === 307 || response.status === 308 ? response.headers.get('location') : null
  if (!location || moved) return response
  const next = new URL(location, url)
  const { authorization: _, ...open } = headers
  return post(next.href, { ...init, headers: next.origin === new URL(url).origin ? headers : open }, true)
}

/**
 * Calls the API and reads its JSON answer; a failure says what went wrong in words for the user. `long` is for a run,
 * which is answered once the picture is made.
 */
async function call<T>(server: Server, path: string, options: { body?: unknown; signal?: AbortSignal; long?: boolean } = {}): Promise<T> {
  const { body, signal, long } = options
  const late = () => (signal?.reason as Error | undefined)?.name === 'TimeoutError'
  const timeout = () => runError(`WebUI 在 ${LIST_TIMEOUT_MS / 1000} 秒内没有响应，将自动重试`, 'webui_timeout')
  const url = `${server.base}${path}`
  const sent = {
    headers: { ...server.headers, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    ...(signal ? { signal } : {}),
  }
  const response = await (
    long
      ? post(url, { ...sent, body: JSON.stringify(body) })
      : fetch(url, { ...sent, ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }) })
  ).catch((error: unknown) => {
    if (late()) throw timeout()
    if (signal?.aborted || error instanceof WebUiError) throw error
    throw broken(error) ?? runError(`无法连接到 ${serverName(server.base)} 上的 WebUI：请确认它已用 --api 参数启动`, 'webui_unreachable')
  })
  try {
    if (!response.ok) throw failure(response.status, answerOf(response.status, await response.text()))
    return (await response.json()) as T
  } catch (error) {
    if (error instanceof WebUiError) throw error
    throw late()
      ? timeout()
      : (broken(error) ?? runError('WebUI 返回的数据格式无效：请更新 WebUI 或检查反向代理', 'webui_invalid_response'))
  }
}

/** `value` as the list `name`, whose entries all have the texts `keys`. */
function listOf<T>(value: unknown, name: string, keys: (keyof T)[]): T[] {
  if (!Array.isArray(value) || value.some((entry: T) => keys.some((key) => typeof entry?.[key] !== 'string')))
    throw runError(`WebUI 返回的${name}格式无效：请更新 WebUI 或检查反向代理`, 'webui_invalid_response')
  return value as T[]
}

interface SdModel {
  title: string
  model_name: string
  filename: string
  sha256?: unknown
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
  path?: string
}
/** What the WebUI offers, with the checkpoint title each model id is loaded by. */
interface Listed {
  models: ModelChoice[]
  titles: Map<string, string>
  samplers: Sampler[]
  schedulers: Scheduler[]
  /** `null` means this WebUI does not have the optional endpoint, or it failed. */
  vaes: Choice[] | null
  loras: Choice[] | null
  controls: Controls | null
}
interface Controls {
  adapters: ControlChoice[]
  /** The preprocessor that leaves a control picture as it is, as this WebUI spells it: `none`, or on Forge `None`. */
  noop: string
}

const vaesOf = (answer: unknown): Choice[] =>
  listOf<Vae>(answer, 'VAE 列表', ['model_name', 'filename']).map((vae) => ({
    id: vae.model_name,
    name: vae.model_name.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, ''),
    fileName: vae.filename.replace(/^.*[\\/]/, ''),
  }))

/**
 * A LoRA goes by its file's name, which the WebUI finds one file by. The alias it also lists is the name it was trained
 * under, which several files may share: one of them, or none, would be loaded. The name is placed in `<lora:name:weight>`,
 * whose delimiters must never come from a server response.
 */
const lorasOf = (answer: unknown): Choice[] =>
  listOf<Lora>(answer, 'LoRA 列表', ['name'])
    .filter(({ name }) => name && !/[<>:\r\n]/.test(name))
    .map(({ name, path }) => ({ id: name, name, ...(typeof path === 'string' ? { fileName: path.replace(/^.*[\\/]/, '') } : {}) }))

/**
 * The base model the ControlNet model called `name` is for, as the extension reads it from there too
 * (`StableDiffusionVersion.detect_from_model_name`), but for its `2.1`, which as often is a file's own version;
 * undefined when the name does not tell. A checkpoint's name is never read so: many of SD 1.5 have an `XL` in it.
 */
function familyIn(name: string): string | undefined {
  if (/sd1[456]/i.test(name)) return 'sd1'
  if (/sd21/i.test(name)) return 'sd2'
  if (/xl/i.test(name)) return 'sdxl'
}
/** The base models the extension has ControlNet models for, by the library's families. */
const BASES = new Set(['sd1', 'sd2', 'sdxl'])

/** The extension tells which named model accepts each control type; only the base model is read from a name. */
function controlsOf(value: unknown): Controls {
  if (!value || typeof value !== 'object' || !('control_types' in value) || !value.control_types || typeof value.control_types !== 'object')
    throw runError('ControlNet 返回的控制类型格式无效：请更新扩展或检查反向代理', 'webui_invalid_response')
  const models = new Map<string, Set<string>>()
  let noop = 'none'
  for (const [type, offered] of Object.entries(value.control_types as Record<string, { model_list?: unknown; module_list?: unknown }>)) {
    const kind = type.toLowerCase()
    if (Array.isArray(offered?.module_list)) noop = offered.module_list.find((m) => String(m).toLowerCase() === 'none') ?? noop
    if (kind === 'all' || NEEDS_PREPROCESSOR.has(kind) || !/^[a-z0-9_-]+$/.test(kind)) continue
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
  const adapters = [...models].map(([id, kinds]) => {
    const family = familyIn(id)
    return { id, name: id.replace(/^.*[\\/]/, ''), kinds: [...kinds].sort(), ...(family ? { family } : {}) }
  })
  return { adapters, noop }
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
  /** The app's model library, which may hold the files the WebUI lists. */
  library?(): ModelEntry[]
  /** What people call a model family of the library's. */
  familyName?(id: string): string | undefined
}

export class WebUiBackend implements Backend {
  readonly id = 'a1111'
  readonly #credentials: PluginContext['credentials']
  readonly #listeners = new Set<() => void>()
  readonly #pollMs: number
  readonly #log: (message: string, level: LogLevel) => void
  readonly #library: () => ModelEntry[]
  readonly #familyName: (id: string) => string
  #listed: Listed | null = null
  #problem: string | undefined = '正在连接 WebUI'
  #base = DEFAULT_URL
  /** Bumped by every refresh, so a slower earlier one does not overwrite a later one. */
  #refreshes = 0
  /** What each route that failed said last. */
  readonly #noted = new Map<string, string>()
  /** The newest refresh, which every one it replaced settles with. */
  #newest: Promise<void> = Promise.resolve()

  constructor(credentials: PluginContext['credentials'], options: Options = {}) {
    this.#credentials = credentials
    this.#pollMs = options.pollMs ?? 1000
    this.#log = options.log ?? (() => {})
    this.#library = options.library ?? (() => [])
    this.#familyName = (id) => options.familyName?.(id) ?? id
  }

  catalog(): BackendCatalog {
    const listed = this.#listed
    const server = URL.parse(this.#base)
    const local = server && ['127.0.0.1', 'localhost', '[::1]'].includes(server.hostname)
    return {
      ready: !this.#problem && !!listed?.models.length,
      ...(local ? { local: true as const, profile: server.port } : {}),
      ...(this.#problem ? { problem: this.#problem } : listed?.models.length ? {} : { problem: 'WebUI 里没有模型' }),
      note: `使用 ${this.#base} 上的 AUTOMATIC1111 或 Forge WebUI 生成图片。`,
      models: listed?.models ?? [],
      capabilities: ['text-to-image', 'image-to-image', 'inpaint', ...(listed?.controls?.adapters.length ? (['control'] as const) : [])],
      vaes: listed?.vaes ?? [],
      loras: listed?.loras ?? [],
      samplers: listed?.samplers.map((s) => s.name) ?? [],
      schedulers: listed?.schedulers.map((s) => s.name) ?? [],
      controls: listed?.controls?.adapters ?? [],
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
      /** What an optional route answered, as `read` takes it: one that fails takes only its own choices with it. */
      const optional = async <T>(path: string, read: (answer: unknown) => T): Promise<T | null> => {
        try {
          return read(await call(server, path, { signal }))
        } catch (error) {
          if (!(error instanceof WebUiError && error.status === 404)) this.#note(path, error)
          return null
        }
      }
      const [models, samplers, schedulers, vaes, loras, controls] = await Promise.all([
        call(server, '/sdapi/v1/sd-models', { signal }),
        call(server, '/sdapi/v1/samplers', { signal }),
        // WebUIs before 1.9 have no schedulers: their samplers carry the schedule in their names.
        optional('/sdapi/v1/schedulers', (answer) => listOf<Scheduler>(answer, '调度器列表', ['name'])),
        optional('/sdapi/v1/sd-vae', vaesOf),
        optional('/sdapi/v1/loras', lorasOf),
        optional('/controlnet/control_types', controlsOf),
      ])
      const knownModels = listOf<SdModel>(models, '模型列表', ['title', 'model_name', 'filename'])
      const knownSamplers = listOf<Sampler>(samplers, '采样器列表', ['name'])
      // A checkpoint goes by its file's name, which is what the WebUI writes into a picture's parameters as `Model`,
      // so an imported picture finds it again; two of the same name in different folders go by their whole path.
      const named = knownModels.map((m) => ({ ...m, id: m.filename.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') }))
      const ids = named.map((m) => (named.filter((o) => o.id === m.id).length > 1 ? m.model_name : m.id))
      listed = {
        // The WebUI may be on another machine. Its full digest lets the library recognize a renamed checkpoint's family.
        models: ids.map((id, i) => {
          const { filename, sha256 } = knownModels[i]!
          return {
            id,
            name: id,
            tiers: [],
            fileName: filename.replace(/^.*[\\/]/, ''),
            ...(typeof sha256 === 'string' && /^[0-9a-f]{64}$/i.test(sha256) ? { sha256: sha256.toLowerCase() } : {}),
          }
        }),
        titles: new Map(ids.map((id, i) => [id, knownModels[i]!.title])),
        samplers: knownSamplers,
        schedulers: schedulers ?? [],
        vaes,
        loras,
        controls,
      }
    } catch (error) {
      problem = error instanceof Error ? error.message : String(error)
      this.#note('/sdapi/v1/sd-models', error)
    }
    if (refresh !== this.#refreshes) return this.#newest
    const before = JSON.stringify(this.catalog())
    this.#base = server.base
    this.#listed = listed
    this.#problem = problem
    if (JSON.stringify(this.catalog()) !== before) for (const listener of this.#listeners) listener()
  }

  /** Logs what the WebUI said when `path` failed, once for a route asked again every REFRESH_MS that fails alike. */
  #note(path: string, error: unknown): void {
    const said = error instanceof WebUiError ? error.said : String(error)
    if (this.#noted.get(path) === said) return
    this.#noted.set(path, said)
    this.#log(`${path}: ${said}`, 'warn')
  }

  /** Use the same checkpoint identity as the library uses for sampling defaults. */
  #architecture(id: string): string | undefined {
    const model = this.#listed?.models.find((m) => m.id === id)
    if (!model) return undefined
    if (model.sha256) return this.#library().find((m) => m.kind === 'model' && m.sha256 === model.sha256)?.architecture
    const [entry, another] = this.#library().filter(
      (m) => m.kind === 'model' && [m.path, ...m.copies].some((path) => path.replace(/^.*[\\/]/, '') === model.fileName),
    )
    return another ? undefined : entry?.architecture
  }

  /**
   * Whether the ControlNet extension skipped a run it was asked to take part in: AUTOMATIC1111's returns the control map
   * after the picture once it ran, and when it fails, as for a model of another family, only prints why while the run
   * goes on. There is no telling when the WebUI is set to return no control map (`control_net_no_detectmap`, which Forge
   * ignores) or does not say, nor on Forge when it cannot load the adapter: it returns the map before it tries, and only
   * prints that it failed.
   */
  async #skippedControl(server: Server, images: string[]): Promise<boolean> {
    if (images.length > 1) return false
    try {
      const options = await call<Record<string, unknown> | null>(server, '/sdapi/v1/options', {
        signal: AbortSignal.timeout(LIST_TIMEOUT_MS),
      })
      return !options?.['control_net_no_detectmap']
    } catch (error) {
      this.#note('/sdapi/v1/options', error)
      return false
    }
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
    // Older WebUI versions lack the scheduler endpoint and choose their own default when the field is absent.
    if (r.scheduler && listed?.schedulers.length && !scheduler)
      throw runError(`WebUI 中没有调度器 ${r.scheduler}`, 'webui_scheduler_missing')
    if (r.vae) {
      if (!listed?.vaes) throw runError('WebUI 没有提供 VAE 列表，请移除 VAE 或更新 WebUI', 'webui_vae_unavailable')
      if (!listed.vaes.some((vae) => vae.id === r.vae)) throw runError('WebUI 中没有所选 VAE：请重新选择 VAE', 'webui_vae_missing')
    }
    if (r.loras?.length && !listed?.loras) throw runError('WebUI 没有提供 LoRA 列表，请移除 LoRA 或更新 WebUI', 'webui_lora_unavailable')
    const loras = r.loras ?? []
    const selectedLoras = loras.map((lora) => {
      if (!listed?.loras?.some((offered) => offered.id === lora.id)) throw runError(`WebUI 中没有 LoRA「${lora.id}」`, 'webui_lora_missing')
      if (!Number.isFinite(lora.strength)) throw runError('LoRA 强度必须是有限数字', 'webui_lora_invalid_strength')
      return `<lora:${lora.id}:${lora.strength}>`
    })
    const control = r.control
    if (control && !listed?.controls) throw runError('WebUI 没有提供 ControlNet，请安装并启用 ControlNet 扩展', 'webui_control_unavailable')
    const adapter = control && listed?.controls?.adapters.find((offered) => offered.id === control.adapter)
    if (control && !adapter) throw runError('WebUI 中没有所选 ControlNet 模型：请重新选择 ControlNet 模型', 'webui_control_missing')
    if (control && !adapter!.kinds.includes(control.kind))
      throw runError('所选 ControlNet 模型不支持这类控制图：请选择它列出的控制类型', 'webui_control_kind_missing')
    // The extension refuses one of SDXL with a model that is not, or the other way about, inside the run, which goes on
    // without it (`#skippedControl`); told before the run where the files say so.
    const [made, base] = [adapter?.family, control && this.#architecture(r.model)]
    if (made && base && BASES.has(base) && (made === 'sdxl') !== (base === 'sdxl'))
      throw runError(
        `ControlNet「${adapter!.name}」用于 ${this.#familyName(made)}，不适用于 ${this.#familyName(base)} 模型`,
        'webui_control_family',
      )
    if (
      control &&
      (![control.strength, control.start, control.end].every(Number.isFinite) ||
        control.start < 0 ||
        control.end > 1 ||
        control.start > control.end)
    )
      throw runError('ControlNet 的强度和生效范围无效', 'webui_control_invalid_settings')
    if (r.references?.length) throw runError('当前 WebUI 不支持参考图：请移除参考图', 'webui_unsupported_input')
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
      // A VAE is put back: left set, it would go into every later picture that names none, here and in the WebUI. That
      // sets the checkpoint back too, but only by name; the one loaded stays.
      override_settings_restore_afterwards: !!r.vae,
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
                    module: listed?.controls?.noop,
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
      // A WebUI that is stuck takes the connection and never answers.
      call(server, '/sdapi/v1/interrupt', { body: {}, signal: AbortSignal.timeout(LIST_TIMEOUT_MS) }).then(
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
        long: true,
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
      const skipped = r.control && (await this.#skippedControl(server, answer.images))
      return {
        outputs: [{ kind: 'image', file, mime: picture.mime, ...size }],
        ...(seed === undefined ? {} : { seed }),
        ...(skipped ? { note: 'ControlNet 没有生效：它可能不适用于这个模型' } : {}),
      }
    } catch (error) {
      if (job.signal.aborted) throw job.signal.reason
      throw told(error, this.#listed?.models.find((m) => m.id === r.model)?.fileName ?? r.model, !!r.vae)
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
  const backend = new WebUiBackend(context.credentials, {
    log: (message, level) => context.log(message, level),
    library: () => context.models.list(),
    familyName: (id) => context.models.familyName?.(id),
  })
  context.backends.register(backend)
  context.credentials.onChange(() => backend.refresh())
  void backend.refresh()
  setInterval(() => void backend.refresh(), REFRESH_MS).unref()
}
