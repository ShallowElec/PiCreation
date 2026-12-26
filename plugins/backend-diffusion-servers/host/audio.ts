import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type {
  Backend,
  BackendCatalog,
  CheckResult,
  GenerateRequest,
  JobContext,
  Library,
  Made,
  ModelChoice,
  ModelOffer,
  PluginContext,
} from '@picreation/plugin-api'
import { captionProblem, captionVideo } from './audioCaptions.ts'
import { audioProblem, generateAudio } from './audioRun.ts'
import { checkSamRuntime, samChoices, samModel, samProblem, samSetup, samUpgrade } from './audioSam.ts'
import { inspectRecording, separateAudio } from './audioSeparate.ts'
import type { AudioId } from './audioTypes.ts'
import { Engines } from './engines.ts'
import { AUDIO_VERSION, audioChoices } from './release.ts'
import { executable } from './unpack.ts'

const missing = '请先在「引擎与平台」安装或选择 audio.cpp'
const noModels = `请在「获取模型」下载配音、拟音、字幕或声音处理模型。${samSetup}`
const page = 'https://huggingface.co/audio-cpp/audio.cpp-gguf'
const revision = 'b0cc520b36ebcf0434a97184224a670677379895'
const apache = { name: 'Apache-2.0', commercial: true }

// All six are self-contained GGUFs. A matching file can be used directly from the shared library, even if renamed.
const models = [
  {
    id: 'kokoro',
    name: 'Kokoro 82M',
    task: 'text-to-speech',
    note: '轻量中文配音',
    tip: '内置中文读音。英文需要 eSpeak NG，也可以选 Qwen3-TTS。',
    path: 'Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf',
    size: 189550976,
    sha256: '9a4ca6176460cdc8c7845b804c0bbe85a4791ee3ffff568a3fdadbb708c63f47',
  },
  {
    id: 'qwen3-tts',
    name: 'Qwen3-TTS 1.7B CustomVoice',
    task: 'text-to-speech',
    note: '中英文配音',
    tip: '使用预设音色朗读，无需提供参考音频。',
    path: 'Qwen3-TTS-12Hz-1.7B-CustomVoice-GGUF/qwen3-tts-12hz-1.7b-customvoice-q8_0.gguf',
    size: 2817055200,
    sha256: 'c8ac3f94b6e73f137c0e7ecc9270bc8faec7a476ff799b87e48844d1d0987ac3',
  },
  {
    id: 'dbs-tiger',
    name: 'DBS-TIGER',
    task: 'isolate-speech',
    note: '提取人声',
    tip: '从视频的混合音轨中分离对白，输出单声道人声。',
    path: 'DBS-GGUF/dbs-tiger-dnr-f32.gguf',
    size: 4150052,
    sha256: 'e60221fd4632394fe1fe0d2bde32bfab6e3d3e31dba18494a70c031f94478182',
  },
  {
    id: 'overtone',
    name: 'Overtone Small',
    task: 'restore-audio',
    note: '修复音频',
    tip: '补全有损压缩后缺失的高频细节，不是降噪。',
    path: 'Overtone-GGUF/overtone-small-f16.gguf',
    size: 37418976,
    sha256: 'a0be3e23622b0a607193c0bcaef10d2b883c9a7c142c9a54b5892bcce60f8b3a',
  },
  {
    id: 'cohere-transcribe',
    name: 'Cohere Transcribe 2.0 Nano',
    task: 'video-caption',
    note: '自动字幕',
    tip: '识别对白，在视频副本上烧录带时间戳的字幕。',
    path: 'Cohere-Transcribe-2-GGUF/cohere-transcribe-2.0-nano-q8_0.gguf',
    size: 544394400,
    sha256: 'c2df7d2113cb12d230e04153ffc3610284f69d5eeb7b7f9735492ce5ef039fbe',
  },
  {
    id: 'controlfoley',
    name: 'ControlFoley Large 44K',
    task: 'video-to-audio',
    note: '视频拟音 · 仅限非商用',
    tip: '根据视频画面生成同步音效。模型较大，需要充足的内存或显存。',
    path: 'ControlFoley-GGUF/controlfoley-large-44k-q8_0.gguf',
    size: 12556682144,
    sha256: '45fdcf4f50a338f87c12943a45d05c35985e436e65653f87fb5d39d6b0ff0c72',
  },
] as const

const offers = models.map(({ id, name, task, note, tip, path, size, sha256 }) => {
  const licence = id === 'controlfoley' ? { name: 'CC-BY-NC-4.0', commercial: false } : apache
  const file = path.slice(path.lastIndexOf('/') + 1)
  return {
    id,
    name,
    note,
    tip,
    licence,
    capabilities: [task],
    files: [
      {
        name: file,
        file: `audio.cpp/${file}`,
        into: 'models',
        size,
        sha256,
        urls: [`${page}/resolve/${revision}/${path}`],
        model: { kind: 'other', architecture: id, card: { name, licence: licence.name }, site: 'Hugging Face', page, version: revision },
      },
    ],
  } satisfies ModelOffer & { capabilities: string[] }
})

export class AudioBackend implements Backend {
  readonly id = 'audio-cpp'
  readonly library: Library
  readonly #ctx: PluginContext
  readonly #engines: Engines
  readonly #listeners = new Set<() => void>()
  readonly #off: (() => void)[]
  #catalog: BackendCatalog
  #running = 0
  #removing = false

  constructor(ctx: PluginContext) {
    this.#ctx = ctx
    const engines = (this.#engines = new Engines(
      ctx,
      audioChoices(),
      async () => {
        if (this.#running) throw new Error('audio.cpp 正在运行，请等任务结束后再切换版本')
      },
      this.id,
    ))
    this.#catalog = this.#describe()
    const changed = () => {
      const next = this.#describe()
      if (isDeepStrictEqual(this.#catalog, next)) return
      this.#catalog = next
      for (const listener of this.#listeners) listener()
    }
    // The offers listener reads the catalog too, so publish newly indexed files to it before notifying the library.
    this.#off = [engines.onChange(changed), ctx.models.onChange(changed)]
    const weights = ctx.models.offers(() => offers)
    const source = (id: string) => (id.startsWith('engine:') ? engines : weights)
    this.library = {
      state: () => {
        const state = engines.state()
        if (!engines.current()) return state
        const items = weights.state().items
        for (const item of items) {
          if (item.state === 'installed' && !this.#catalog.models.some((m) => m.id === item.id)) {
            item.state = 'failed'
            item.problem = '同名文件与模型不匹配，请在「模型库」中移走后重新下载'
          }
        }
        return { ...state, items: [...state.items, ...items] }
      },
      onChange: (listener) => {
        const off = [engines.onChange(listener), weights.onChange(listener)]
        return () => off.forEach((stop) => stop())
      },
      download: (id) => {
        if (!id.startsWith('engine:') && !engines.current()) throw new Error(missing)
        if (samModel(id)) throw new Error(samSetup)
        source(id).download(id)
      },
      cancel: (id) => source(id).cancel(id),
      remove: async (id) => {
        if (this.#running || this.#removing) throw new Error('audio.cpp 正在运行或移除文件，请稍后重试')
        this.#removing = true
        try {
          await source(id).remove(id)
        } finally {
          this.#removing = false
        }
      },
      use: (id) => engines.use(id),
      refresh: () => engines.refresh(),
    }
  }

  start() {
    return this.#engines.start()
  }

  dispose() {
    for (const off of this.#off) off()
    this.#engines.dispose()
    this.#listeners.clear()
  }

  onCatalog(listener: () => void) {
    this.#listeners.add(listener)
    return () => this.#listeners.delete(listener)
  }

  catalog() {
    return this.#catalog
  }

  #describe(): BackendCatalog {
    const active = this.#engines.current()
    const choices: ModelChoice[] = []
    if (active) {
      const entries = this.#ctx.models.list()
      for (const [i, spec] of models.entries()) {
        const target = join(this.#ctx.models.dir, offers[i]!.files[0]!.file)
        const entry = entries.find(
          (m) => m.format === 'gguf' && m.size === spec.size && (m.sha256 ? m.sha256 === spec.sha256 : m.path === target),
        )
        if (!entry) continue
        choices.push({
          id: spec.id,
          name: spec.name,
          note: spec.note,
          file: entry.path,
          ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
          capabilities: [spec.task],
          tiers: ['standard'],
          takes: [],
          ...(active.build.variant === 'cpu' ? { processorOnly: true } : {}),
        })
      }
      choices.push(...samChoices(entries, this.#ctx.models.dir, active.build.device, active.version))
    }
    const ready = choices.some((m) => !m.lacking?.length)
    return {
      local: true,
      ready,
      models: choices,
      ...(active ? { profile: active.build.note, engine: { name: 'audio.cpp', version: active.version } } : { problem: missing }),
      ...(active && !ready ? { noModels: true, problem: active.version === AUDIO_VERSION ? noModels : samUpgrade } : {}),
      capabilities: [...new Set(choices.flatMap((m) => m.capabilities ?? []))],
      controls: [],
      vaes: [],
      loras: [],
      samplers: [],
      schedulers: [],
    }
  }

  #prepare(r: GenerateRequest, planning = false) {
    if (this.#removing) return '正在移除 audio.cpp，请稍后重试'
    const active = this.#engines.current()
    if (!active) return missing
    const model = this.#catalog.models.find((m) => m.id === r.model)?.file
    const attachments = r.init || r.mask || r.firstFrame || r.lastFrame || r.control || r.references?.length || r.vae || r.loras.length
    const engine = { command: executable(active.dir, this.id), device: active.build.device }
    if (samModel(r.model)) {
      if (active.version !== AUDIO_VERSION) return samUpgrade
      if (!model) return samSetup
      if (attachments) return '声音选区只接收原始录音或视频和可选的画面蒙版，请移除其他输入和附加模型'
      const problem = samProblem(r, planning)
      return problem ?? { id: 'sam-audio' as const, model, ...engine }
    }
    const spec = models.find((m) => m.id === r.model)
    if (!model || !spec) return noModels
    if (r.task !== spec.task || r.creation?.studio || attachments) return `请使用「${spec.note}」并移除其他图像输入和附加模型`
    const id: AudioId | 'cohere-transcribe' = spec.id
    const problem = id === 'cohere-transcribe' ? captionProblem(r) : audioProblem(id, r)
    if (problem) return problem
    return { id, model, ...engine }
  }

  async check(r: GenerateRequest): Promise<CheckResult> {
    const prepared = this.#prepare(r, !!r.planning)
    if (typeof prepared === 'string') return { ok: false, reason: prepared }
    if (prepared.id === 'sam-audio' && !r.planning) {
      try {
        const run = { ...prepared, ctx: this.#ctx, request: r }
        await checkSamRuntime(run)
        await inspectRecording(run)
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : '无法检查声音选区，请检查运行环境和输入素材' }
      }
    }
    return { ok: true }
  }

  async generate(request: GenerateRequest, job: JobContext): Promise<Made> {
    if (job.signal.aborted) throw job.signal.reason
    const prepared = this.#prepare(request)
    if (typeof prepared === 'string') throw Object.assign(new Error(prepared), { code: 'invalid_input' })
    const ctx = this.#ctx
    const { id, device } = prepared
    this.#running++
    try {
      const lease = device === 'cpu' ? undefined : await ctx.gpu.acquire({ label: `audio.cpp · ${id}`, signal: job.signal })
      try {
        if (job.signal.aborted) throw job.signal.reason
        const run = { ...prepared, ctx, request, job }
        if (id === 'sam-audio') return await separateAudio({ ...run, id })
        return await (id === 'cohere-transcribe' ? captionVideo({ ...run, id }) : generateAudio({ ...run, id }))
      } finally {
        lease?.release()
      }
    } finally {
      this.#running--
    }
  }
}
