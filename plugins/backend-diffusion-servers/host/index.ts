import { randomInt } from 'node:crypto'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  Credentials,
  GenerateRequest,
  JobContext,
  JobState,
  JobStatus,
  Made,
  ModelChoice,
  PluginContext,
} from '@picreation/plugin-api'
import { AudioBackend } from './audio.ts'
import { configured, Managed } from './managed.ts'
import { saveImage } from './media.ts'
import { discover } from './multimodal.ts'
import { MultimodalLibrary } from './multimodalLibrary.ts'
import * as multimodal from './multimodalMedia.ts'
import { isSpeech, speak, speechProblem } from './multimodalSpeech.ts'
import { choices, telaChoices, type Choices } from './release.ts'
import { names, object, Server, type Engine, type Json } from './server.ts'
import * as sglang from './sglang.ts'
import * as tela from './tela.ts'
import { localFilmOnly } from './telaFilm.ts'
import { TelaLibrary } from './telaLibrary.ts'
import * as video from './video.ts'

const dialects = { tela, sglang }
type Card = Json & { id: string }
type Status = Pick<BackendCatalog, 'problem' | 'busy' | 'noModels' | 'local' | 'profile' | 'note' | 'engine'>
interface Listed {
  card: Card
  model: ModelChoice
}

/** A model name alone is not evidence of a diffusion pipeline: the same port can serve a chat model. */
function modelsOf(id: keyof typeof dialects, entries: unknown[]): Map<string, Listed> {
  const models = new Map<string, Listed>()
  for (const entry of entries) {
    if (!object(entry) || typeof entry.id !== 'string' || !entry.id.trim()) continue
    const card = entry as Card
    const model = dialects[id].model(card)
    if (model) models.set(model.id, { card, model })
  }
  return models
}

/** Checks and runs use the same input contract, including recipes saved before the service changed models. */
function problem(id: Engine, { card, model }: Listed, r: GenerateRequest): string | undefined {
  const supports = (task: string) => model.capabilities?.includes(task)
  const references = r.references?.length ?? 0
  const count = references + Number(!!r.init) + Number(!!r.firstFrame) + Number(!!r.lastFrame)
  const { imageInputs, limits } = model
  if (r.vae || r.loras.length || r.control) return '请移除 VAE、LoRA 或 ControlNet，改在服务端配置'
  if (r.media?.length || (r.task && !supports(r.task))) return '当前模型不支持这项操作'
  if (id === 'multimodal' && isSpeech(card)) return speechProblem(model, r)
  if (imageInputs?.maxImages !== undefined && count > imageInputs.maxImages) return `当前模型最多接收 ${imageInputs.maxImages} 张图片`
  if (imageInputs?.maxReferences !== undefined && references > imageInputs.maxReferences)
    return `当前模型最多接收 ${imageInputs.maxReferences} 张参考图`
  if (r.kind === 'image') {
    if (r.firstFrame || r.lastFrame) return '生成图片不能使用首尾帧'
    if (r.mask && !r.init) return '局部重绘需要底图'
    if (r.mask && !supports('inpaint')) return '当前模型不支持蒙版重绘'
    if (r.init && !supports('image-to-image')) return '当前模型不支持底图'
    if (references && (!supports('references') || !supports('image-to-image'))) return '当前模型不能用参考图生成图片'
    if (!count && (r.task === 'instruct-edit' || !supports('text-to-image'))) return '当前模型不能仅凭文字生成图片，请添加图片或更换模型'
  } else if (r.kind === 'video') {
    if (r.init || r.mask) return '视频请使用首帧，不支持底图或蒙版'
    if (r.lastFrame && !r.firstFrame) return '请先添加首帧'
    if (r.lastFrame && !supports('last-frame')) return '当前模型不支持尾帧'
    if (r.firstFrame && !supports('image-to-video')) return '当前模型不支持首帧'
    if (!r.firstFrame && !supports('text-to-video')) return '当前模型不能仅凭文字生成视频，请添加首帧或更换模型'
    if (references && (id !== 'tela' || !supports('references'))) return '当前模型不支持视频参考图'
    const fps = r.fps ?? 24
    const seconds = r.duration ?? 4
    if (!Number.isInteger(fps) || fps <= 0 || (limits?.fps && !limits.fps.includes(fps))) return '当前模型不支持所选帧率'
    if (!(seconds > 0) || (id === 'sglang' && !Number.isInteger(seconds))) return '请设置有效的视频时长，SGLang 需要整秒'
  } else return '请选择图片或视频作为输出'
  const { width, height } = r
  if (limits?.grid && (width % limits.grid || height % limits.grid)) return `宽高须为 ${limits.grid} 的倍数`
  if ((limits?.side && Math.max(width, height) > limits.side) || (limits?.pixels && width * height > limits.pixels.max))
    return '尺寸超出当前模型的限制，请减小宽高'
  if (limits?.steps && (r.steps < limits.steps.min || r.steps > limits.steps.max))
    return `请将步数设在 ${limits.steps.min} 到 ${limits.steps.max} 之间`
  if (id === 'multimodal') return multimodal.problem(card, r)
}

export class DiffusionBackend implements Backend {
  readonly id: Engine
  readonly library?: MultimodalLibrary | TelaLibrary
  readonly #managed?: Managed
  #opening?: Promise<void>
  readonly #credentials: Pick<PluginContext['credentials'], 'get'>
  readonly #listeners = new Set<() => void>()
  #models = new Map<string, Listed>()
  #server?: Server
  #pending?: AbortController
  #catalog: BackendCatalog
  #version = 0
  #latest = Promise.resolve()

  constructor(id: Engine, credentials: Pick<PluginContext['credentials'], 'get'>, local?: { context: PluginContext; choices: Choices }) {
    this.id = id
    this.#credentials = credentials
    const refresh = () => this.refresh()
    if (local && id !== 'sglang') {
      this.#managed = new Managed(
        id,
        local.context,
        local.choices,
        refresh,
        () => this.library instanceof MultimodalLibrary && this.library.pulling,
      )
      this.#opening = this.#managed.start()
      if (id === 'tela') this.library = new TelaLibrary(local.context, this.#managed.engines, refresh)
    }
    if (id === 'multimodal') this.library = new MultimodalLibrary(refresh, this.#managed?.engines)
    this.#catalog = this.#offers({ busy: `正在连接 ${names[id]}` })
  }

  #offers(state: Status): BackendCatalog {
    const models = Array.from(this.#models.values(), ({ model }) => model)
    return {
      ...state,
      ready: models.some((model) => !model.lacking?.length),
      models,
      capabilities: [...new Set(models.flatMap((model) => model.capabilities ?? []))],
      plainInputs: true,
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
      controls: [],
    }
  }

  catalog(): BackendCatalog {
    return this.#catalog
  }

  onCatalog(listener: () => void) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  refresh(): Promise<void> {
    this.#latest = this.#refresh(++this.#version)
    return this.#latest
  }

  async #refresh(version: number): Promise<void> {
    this.#pending?.abort()
    this.#pending = new AbortController()
    const pending = this.#pending.signal
    let external = this.#managed?.external ?? false
    let server: Server | undefined
    let models: Map<string, Listed>
    let discovery: Awaited<ReturnType<typeof discover>> | undefined
    let state: Status = {}
    try {
      if (this.#opening) await this.#opening
      const owned = this.#managed && (await this.#managed.connect())
      pending.throwIfAborted()
      server = owned ?? new Server(this.id, (key) => this.#credentials.get(key))
      if (this.#server && !server.sameConnection(this.#server) && this.library instanceof MultimodalLibrary)
        this.library.update(undefined, [], external)
      const signal = AbortSignal.any([pending, AbortSignal.timeout(10_000)])
      const { data } = await server.json('/models', { signal })
      if (!Array.isArray(data)) throw new Error(`${server.name} 没有返回模型列表，请检查服务地址和版本`)
      if (owned && this.#managed) state.engine = { name: server.name, version: this.#managed.version }
      if (this.id === 'multimodal') {
        discovery = await discover(server, data, signal, state.engine?.version)
        external ||= !owned && (discovery.models.size > 0 || discovery.items.length > 0)
        models = discovery.models
        if (discovery.note) state.note = discovery.note
        if (!models.size) {
          // Only a verified local device contributes offers. Show them before the first set of weights is pulled.
          if (discovery.items.length) state.local = true
          state.noModels = true
          state.problem = [discovery.problem, discovery.note].filter(Boolean).join('；')
        } else if (discovery.profile) {
          state.local = true
          state.profile = discovery.profile
        }
      } else {
        models = modelsOf(this.id, data)
        if (owned && this.library instanceof TelaLibrary) {
          for (const id of models.keys()) if (!this.library.complete(id)) models.delete(id)
          const film = this.#managed?.film(owned)
          if (film) {
            for (const model of film.models()) models.set(model.id, { card: { id: model.id }, model })
            state.note = '视频重绘和关键帧改片需要另行导入获授权的 INT4 权重，普通视频模型的下载不代表许可确认'
          } else state.note = localFilmOnly
        }
        external ||= !owned && (models.size > 0 || data.some((m) => object(m) && m['owned_by'] === 'tela'))
        if (![...models.values()].some(({ model }) => !model.lacking?.length)) {
          state.noModels = true
          state.problem = owned
            ? '普通生成请在「获取模型」中下载 Tela 模型，视频重绘和关键帧改片请按各模型说明在「模型库」导入获授权的文件夹'
            : `未找到可用的图像或视频模型，请在 ${server.name} 上加载模型`
        }
        if (owned || (models.size && server.local)) {
          state.local = true
          state.profile = owned && this.#managed ? this.#managed.profile : server.fingerprint
        }
      }
    } catch (error) {
      state = { problem: error instanceof Error ? error.message : `无法连接 ${names[this.id]}` }
      models = new Map()
      server = undefined
    }
    // A previous address may answer after the user has saved a new one.
    if (version !== this.#version) return this.#latest
    this.#pending = undefined
    const previous = this.#catalog
    this.#models = models
    this.#server = server
    this.#catalog = this.#offers(state)
    if (this.library instanceof TelaLibrary) this.library.update(!!state.engine, external)
    else this.library?.update(discovery?.managed ? server : undefined, discovery?.items ?? [], external)
    if (JSON.stringify(previous) !== JSON.stringify(this.#catalog)) for (const listener of this.#listeners) listener()
  }

  async dispose(): Promise<void> {
    this.#version++
    this.#latest = Promise.resolve()
    this.#pending?.abort()
    this.library?.dispose()
    await this.#managed?.dispose()
  }

  #connection(credentials: Credentials): Server {
    const get = (key: string) => credentials[key]
    return (this.#managed && !configured(this.id, get) && this.#managed.server) || new Server(this.id, get)
  }

  #prepare(r: GenerateRequest, credentials: Credentials) {
    const server = this.#connection(credentials)
    if (!this.#server || !server.sameConnection(this.#server))
      throw new Error(this.#catalog.problem ?? `正在连接 ${server.name}，请稍后重试`)
    const listed = this.#models.get(r.model)
    if (r.creation?.studio || listed?.model.creative?.studio) {
      const film = this.#managed?.film(server)
      if (!film || !listed?.model.creative?.studio) throw new Error(localFilmOnly)
      return { server, card: listed.card, request: r, film }
    }
    if (!listed) throw new Error(`${server.name} 没有列出所选模型，请重新选择`)
    const reason = problem(this.id, listed, r)
    if (reason) throw new Error(reason)
    const request = this.id === 'tela' ? tela.prepare(listed.card, r) : r
    return { server, card: listed.card, request }
  }

  async check(r: GenerateRequest, credentials: Credentials): Promise<CheckResult> {
    try {
      const { card, request, film } = this.#prepare(r, credentials)
      if (film) await film.check(request)
      else if (this.id === 'tela') await tela.checkReference(card, request)
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : '生成参数无效' }
    }
  }

  async generate(r: GenerateRequest, job: JobContext): Promise<Made> {
    const signal = job.signal as AbortSignal
    signal.throwIfAborted()
    const { server, card, request, film } = this.#prepare(r, job.credentials)
    // Tela treats 0 as random. Choose it here so the saved result has a reproducible seed.
    const seed = r.seed === null || (this.id === 'tela' && r.seed === 0) ? randomInt(1, 2 ** 32) : r.seed
    if (film) {
      const render = await film.prepare(request, job, seed)
      return this.#managed!.run(server, r.model, signal, render, true)
    }
    const generate = () => this.#generate(server, card, request, job, seed)
    return this.#managed ? this.#managed.run(server, r.model, signal, generate) : generate()
  }

  async #generate(server: Server, card: Card, r: GenerateRequest, job: JobContext, seed: number): Promise<Made> {
    if (this.id === 'multimodal') return isSpeech(card) ? speak(server, card, r, job) : multimodal.generate(server, card, r, job, seed)
    const signal = job.signal as AbortSignal
    const body = await dialects[this.id].body(card, r, seed)
    signal.throwIfAborted()
    if (r.kind === 'video') {
      // Even a cancellation needs the id to stop the accepted job on the server.
      const answer = await server.submit('/videos', body, r, AbortSignal.timeout(60_000))
      return video.submitted(server, r, job, answer, seed)
    }
    const path = r.init || r.references?.length ? '/images/edits' : '/images/generations'
    const answer = await server.submit(path, body, r, signal)
    return { outputs: [await saveImage(r.dir, answer)], seed }
  }

  async resume(r: GenerateRequest, state: JobState, job: JobContext): Promise<Made> {
    if (r.creation?.studio || this.#models.get(r.model)?.model.creative?.studio) throw new Error('本机视频编辑不通过服务续取，请重新生成')
    const server = this.#connection(job.credentials)
    const collect = () => video.resume(server, r, job, state)
    return this.#managed ? this.#managed.run(server, r.model, job.signal, collect) : collect()
  }

  async query(state: JobState, credentials: Credentials): Promise<JobStatus> {
    return video.query(this.#connection(credentials), state)
  }
}

const stops: (() => Promise<void>)[] = []

export async function activate(context: PluginContext): Promise<void> {
  const audio = new AudioBackend(context)
  await audio.start()
  context.backends.register(audio)
  stops.push(async () => audio.dispose())
  let cards: ReturnType<typeof context.gpu.devices> | undefined
  const gpu = { devices: () => (cards ??= context.gpu.devices()) }
  for (const id of ['tela', 'sglang', 'multimodal'] as const) {
    const local = id === 'sglang' ? undefined : { context, choices: await (id === 'tela' ? telaChoices : choices)(gpu) }
    const backend = new DiffusionBackend(id, context.credentials, local)
    context.backends.register(backend)
    const refresh = () => backend.refresh()
    const timer = setInterval(() => void refresh(), 30_000).unref()
    const off = context.credentials.onChange(refresh)
    stops.push(() => {
      off()
      clearInterval(timer)
      return backend.dispose()
    })
    void refresh()
  }
}

export async function deactivate(): Promise<void> {
  await Promise.all(stops.splice(0).map((stop) => stop()))
}
