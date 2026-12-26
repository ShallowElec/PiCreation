import { randomInt } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  GenerateRequest,
  JobContext,
  Library,
  Made,
  PluginContext,
} from '@picreation/plugin-api'
import { Binaries } from './binaries.ts'
import { checkControl, generateImage, imageChoices, imageProblem } from './images.ts'
import { interpolate, rifeChoice, rifeProblem } from './rife.ts'
import { superResolution } from './superResolution.ts'
import { upscale, upscaleChoices, upscaleProblem } from './upscale.ts'
import { generateVideo, videoChoices, videoProblem } from './video.ts'
import { bundled, toolFor, Weights } from './weights.ts'

const missing = '请先在「引擎与平台」安装 NCNN 本地引擎'
const fromModels = '请在「获取模型」下载对应的 NCNN 模型'

/** The four generative tools share an install. Interpolation and upscaling each come with their own weights. */
class Ncnn implements Backend {
  readonly id = 'ncnn'
  readonly library: Library
  readonly #ctx: PluginContext
  readonly #programs: Binaries
  readonly #weights: Weights
  readonly #catalogListeners = new Set<() => void>()
  readonly #libraryListeners = new Set<() => void>()
  readonly #off: (() => void)[]
  #catalog: BackendCatalog
  #running = 0
  #removing = false

  constructor(ctx: PluginContext) {
    this.#ctx = ctx
    const programs = (this.#programs = new Binaries(ctx, () => this.#running > 0))
    const weights = (this.#weights = new Weights(ctx))
    const source = (id: string) => (id.startsWith('engine:') || bundled(id) ? programs : weights)
    this.library = {
      state: () => {
        const state = programs.state()
        const engine = state.items.filter((i) => i.kind === 'engine')
        if (!programs.command('zimage')) return { ...state, items: engine }
        const cpu = this.#cpu
        const tools = state.items.filter((i) => {
          if (i.kind === 'engine') return false
          if (cpu && i.id === 'realesrgan') {
            // Keep an installed copy removable without suggesting it as a ready CPU tool.
            if (i.state === 'available') return false
            delete i.capabilities
          }
          return true
        })
        return { ...state, items: [...engine, ...weights.items(), ...tools] }
      },
      onChange: (listener) => {
        this.#libraryListeners.add(listener)
        return () => this.#libraryListeners.delete(listener)
      },
      download: (id) => {
        if (this.#removing) throw new Error('正在移除 NCNN 文件，请稍后重试')
        if (!id.startsWith('engine:') && !programs.command('zimage')) throw new Error(missing)
        source(id).download(id)
      },
      cancel: (id) => source(id).cancel(id),
      remove: async (id) => {
        if (this.#running || this.#removing) throw new Error('NCNN 正在运行或移除文件，请等任务结束后重试')
        this.#removing = true
        try {
          await source(id).remove(id)
        } finally {
          this.#removing = false
        }
      },
      refresh: async () => {
        await programs.refresh()
        weights.refresh()
      },
    }
    this.#catalog = this.#describe()
    const changed = () => {
      const next = this.#describe()
      if (!isDeepStrictEqual(this.#catalog, next)) {
        this.#catalog = next
        for (const listener of this.#catalogListeners) listener()
      }
      for (const listener of this.#libraryListeners) listener()
    }
    this.#off = [programs.onChange(changed), weights.onChange(changed), ctx.settings.onChange(changed)]
  }

  async start() {
    await this.#programs.start()
    this.#catalog = this.#describe()
  }

  dispose() {
    for (const stop of this.#off) stop()
    this.#weights.dispose()
    this.#programs.dispose()
  }

  get #cpu() {
    return this.#ctx.settings.get('device') === 'cpu'
  }

  #describe(): BackendCatalog {
    const installed = !!this.#programs.command('zimage')
    const cpu = this.#cpu
    const { models, controls } = installed ? imageChoices(this.#weights.available) : { models: [], controls: [] }
    if (installed) {
      if (!cpu) models.push(...videoChoices(this.#weights.available))
      if (this.#programs.command('rife')) models.push(rifeChoice)
      for (const model of upscaleChoices) {
        if (cpu && model.id === 'realesrgan') continue
        if (bundled(model.id) && this.#programs.command(model.id)) models.push({ ...model, plainInputs: false })
      }
    }
    return {
      ready: models.length > 0,
      local: true,
      plainInputs: true,
      profile: cpu ? 'CPU' : 'Vulkan',
      ...(installed ? { engine: { name: 'NCNN', version: '20261222' } } : { problem: missing }),
      ...(installed && !models.length ? { noModels: true, problem: fromModels } : {}),
      models: cpu ? models.map((m) => ({ ...m, processorOnly: true })) : models,
      capabilities: [...new Set(models.flatMap((m) => m.capabilities ?? []))],
      controls,
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
    }
  }

  catalog(): BackendCatalog {
    return this.#catalog
  }

  onCatalog(listener: () => void) {
    this.#catalogListeners.add(listener)
    return () => this.#catalogListeners.delete(listener)
  }

  #problem(r: GenerateRequest) {
    if (this.#removing) return '正在移除 NCNN 文件，请稍后重试'
    if (!this.#programs.command('zimage')) return missing
    const tool = toolFor(r.model)
    if (this.#cpu && tool === 'h3') return 'MiniMax-H3 视频生成需要 Vulkan，请在「引擎与平台」中切换运行设备'
    if (this.#cpu && tool === 'realesrgan') return 'Real-ESRGAN 需要 Vulkan，请切换运行设备或选择 Real-CUGAN'
    if (!tool || !this.#catalog.models.some((m) => m.id === r.model)) return fromModels
    if (r.vae || r.loras.length) return 'NCNN 使用模型配套的 VAE，请移除自选的 VAE 和 LoRA'
    if (tool === 'rife') return rifeProblem(r)
    if (tool === 'realesrgan' || tool === 'realcugan') return upscaleProblem(r)
    return tool === 'h3' ? videoProblem(r) : imageProblem(r, this.#weights.available)
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    const reason = this.#problem(r)
    if (reason) return { ok: false, reason }
    if (r.control && r.planning !== true) {
      try {
        await checkControl({ ctx: this.#ctx, request: r })
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : '无法读取控制图' }
      }
    }
    return { ok: true }
  }

  async generate(request: GenerateRequest, job: JobContext): Promise<Made> {
    if (job.signal.aborted) throw job.signal.reason
    this.#weights.refresh()
    const problem = this.#problem(request)
    if (problem) throw new Error(problem)
    const tool = toolFor(request.model)!
    const command = this.#programs.command(tool)
    if (!command) throw new Error('NCNN 程序缺失，请在「引擎与平台」重新安装')
    const ctx = this.#ctx
    const cpu = this.#cpu
    const seed = request.seed ?? randomInt(0, 2 ** 31)
    const e = { ctx, request, job, command, root: this.#weights.root, seed, cpu }
    this.#running++
    try {
      const lease = cpu ? undefined : await ctx.gpu.acquire({ label: `NCNN · ${request.model}`, signal: job.signal })
      try {
        if (job.signal.aborted) throw job.signal.reason
        if (tool === 'rife') return await interpolate(e)
        if (tool === 'realesrgan' || tool === 'realcugan') return await upscale(e)
        return await (tool === 'h3' ? generateVideo(e) : generateImage(e))
      } finally {
        // Every request owns its process. Once it exits no model remains resident.
        lease?.release()
        if (lease && this.#running === 1) ctx.gpu.holding(0)
      }
    } finally {
      this.#running--
    }
  }
}

let current: Ncnn | undefined

export async function activate(context: PluginContext): Promise<void> {
  current = new Ncnn(context)
  await current.start()
  context.backends.register(current)
  context.editSteps.register('super-resolution', superResolution)
}

export function deactivate(): void {
  current?.dispose()
  current = undefined
}
