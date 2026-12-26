import { mkdtemp, rm, stat } from 'node:fs/promises'
import { release, totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, ModelEntry, ModelOffer, PluginContext } from '@picreation/plugin-api'
import auxiliary from '../auxiliary.json' with { type: 'json' }
import manifest from '../manifest.json' with { type: 'json' }

const ID = 'lipsync'
const MODEL = manifest.contributes.backends[0]!.variants[0]!
const SCRIPT = fileURLToPath(new URL('../python/lip.py', import.meta.url))
const VRAM = 4 * 1024 ** 3
const IMPORT = '请在「模型库」手动导入 Hugging Face 上 TMElyralab/MuseTalk 的 musetalkV15/unet.pth，商用前请向 HDTF 确认授权'
const INPUT = '请按顺序提供一个 MP4 或 WebM 视频和一条 WAV 或 MP3 配音'
const FRAME = '偏移后需要至少一帧配音与视频重叠'
const ENCODE = '未能生成完整视频，请检查剩余磁盘空间及 FFmpeg 的 VP9 和 Opus 编码支持'

// The HDTF-trained U-Net is never offered, even as part of the auxiliary download.
const offer: ModelOffer = {
  id: 'musetalk-auxiliary',
  name: 'MuseTalk 辅助模型',
  note: 'SD VAE FT-MSE + Whisper Tiny',
  tip: `仅含图像和语音编解码器，不含主模型。${IMPORT}。`,
  licence: { name: 'MIT + Apache-2.0', commercial: true },
  files: Object.values(auxiliary).map(({ repo, revision, filename, name, licence, sha256, size }) => {
    const page = `https://huggingface.co/${repo}`
    return {
      name,
      size,
      sha256,
      into: 'models',
      urls: [`${page}/resolve/${revision}/${filename}`],
      file: `${repo.replace('/', '--')}/${filename}`,
      model: { kind: 'other', site: 'Hugging Face', page, card: { name, licence } },
    }
  }),
}

function weights(entries: ModelEntry[]) {
  const find = (sha: string, format: ModelEntry['format']) => entries.find((m) => m.format === format && m.sha256 === sha)?.path
  const unet = find(MODEL.sha256, 'ckpt')
  const vae = find(auxiliary.vae.sha256, 'safetensors')
  const whisper = find(auxiliary.whisper.sha256, 'safetensors')
  const missing = [!unet && IMPORT, !(vae && whisper) && '请在「模型库」下载「MuseTalk 辅助模型」或导入对应的两个官方 safetensors 文件']
  return { unet, vae, whisper, need: missing.filter(Boolean).join('；') }
}

function unsupported(): string | undefined {
  if (process.platform === 'darwin') {
    if (process.arch !== 'arm64' || parseInt(release()) < 23) return 'MuseTalk 需要 Apple 芯片和 macOS 14 或更高版本'
  } else if (
    process.platform === 'win32' ? process.arch !== 'x64' : process.platform !== 'linux' || !['x64', 'arm64'].includes(process.arch)
  ) {
    return '此系统没有可用的 MuseTalk 运行环境'
  }
  if (totalmem() < 8e9) return 'MuseTalk 需要至少 8 GB 内存'
  return undefined
}

const readable = async (path: string) => {
  const info = await stat(path).catch(() => undefined)
  return info?.isFile() && info.size > 0
}

async function prepare(context: PluginContext, r: GenerateRequest, executing: boolean) {
  const spec = r.creation?.studio
  if (r.kind !== 'video' || r.model !== MODEL.model || spec?.kind !== 'lip' || Object.keys(r.creation!).length !== 1 || r.task || r.params)
    throw new Error('请使用 MuseTalk 1.5 的「配音对口型」工具')
  if (r.planning && executing) throw new Error('不能用规划中的占位素材生成视频')
  const [video, audio] = r.media ?? []
  if (!video || !audio || r.media?.length !== 2 || r.references?.length || r.init || r.control || r.mask || r.firstFrame || r.lastFrame)
    throw new Error(INPUT)
  const { fps, duration, width, height } = r
  if (!(fps && fps >= 1 && fps <= 60 && duration && duration > 0 && duration <= 60))
    throw new Error('请选择 60 秒内、每秒 1 到 60 帧的视频')
  if (![width, height].every((v) => Number.isSafeInteger(v) && v >= 64 && v <= 4096))
    throw new Error('视频输出宽高需在 64 到 4096 像素之间')
  const { face, offset } = spec
  if (
    !Array.isArray(face) ||
    face.length !== 4 ||
    !face.every((n) => Number.isFinite(n) && n >= 0 && n <= 1) ||
    (face[2] - face[0]) * width < 64 ||
    (face[3] - face[1]) * height < 64
  )
    throw new Error('请在画面内框选正脸，宽和高需至少为 64 像素')
  if (!Number.isFinite(offset) || Math.abs(offset) > 10) throw new Error('配音偏移应在 -10 到 10 秒之间')
  if ((duration - Math.max(0, offset)) * fps < 1 - 1e-8) throw new Error(FRAME)
  const found = weights(context.models.list())
  const problem = unsupported() ?? found.need
  if (problem) throw new Error(problem)
  if (
    !r.planning &&
    (!isAbsolute(video) ||
      !/\.(mp4|webm)$/i.test(video) ||
      !isAbsolute(audio) ||
      !/\.(wav|mp3)$/i.test(audio) ||
      !(await readable(video)) ||
      !(await readable(audio)))
  )
    throw new Error(INPUT)
  const python = await context.python.ready(ID)
  return {
    python,
    source: { video, audio, width, height, face, offset },
    models: { unet: found.unet, vae: found.vae, whisper: found.whisper },
  }
}

type Prepared = Awaited<ReturnType<typeof prepare>>
interface Run {
  dir: string
  device: string
  job: JobContext
}

/** Checking probes real streams, including the decoded dub's sample count, without importing PyTorch. */
async function worker(context: PluginContext, { python, source, models }: Prepared, run?: Run) {
  const ffmpeg = await context.components.need('ffmpeg')
  const signal = run?.job.signal
  if (signal?.aborted) throw signal.reason
  const request = { ...source, ffmpeg, ...(run && { dir: run.dir, device: run.device, models }) }
  let frames = 0,
    fps = 0,
    problem: string | undefined,
    diagnostic: string | undefined
  const { code } = await context.process
    .run({
      command: python,
      args: ['-IBu', '-X', 'utf8', SCRIPT, JSON.stringify(request)],
      name: 'MuseTalk 1.5',
      signal,
      env: { HF_HUB_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1', TRANSFORMERS_OFFLINE: '1' },
      nice: 10,
      log: { skip: true },
      onLine(stream, line) {
        if (stream !== 'stdout') return
        if (line.startsWith('error ')) problem = line.slice(6)
        if (/^failed [A-Za-z0-9_]+$/.test(line)) diagnostic = line.slice(7)
        if (line === 'weights') run?.job.progress({ phase: '校验 MuseTalk 本机权重', fraction: 0.02 })
        if (line === 'speech') run?.job.progress({ phase: '分析配音', fraction: 0.08 })
        const step = /^frame (\d+) (\d+)$/.exec(line)
        if (step)
          run?.job.progress({
            phase: `同步口型 · 第 ${step[1]} 帧`,
            fraction: Math.min(0.98, 0.1 + (0.88 * Number(step[1])) / Number(step[2])),
          })
        const done = /^done (\d+) ([\d.]+)$/.exec(line)
        if (done) [frames, fps] = [Number(done[1]), Number(done[2])]
      },
    })
    .catch(() => {
      if (signal?.aborted) throw signal.reason
      throw new Error('无法启动 MuseTalk，请在设置中修复运行环境')
    })
  if (signal?.aborted) throw signal.reason
  if (problem || code !== 0)
    throw Object.assign(new Error(problem ?? 'MuseTalk 推理失败，请检查可用内存或修复运行环境'), { code: ID, said: diagnostic })
  if (!(frames > 0 && fps >= 1 && fps <= 60 && frames / fps <= 60)) throw new Error(ENCODE)
  return { width: source.width, height: source.height, duration: frames / fps, fps }
}

async function generate(context: PluginContext, r: GenerateRequest, job: JobContext, device: string): Promise<Made> {
  if (job.signal.aborted) throw job.signal.reason
  const input = await prepare(context, r, true)
  const dir = await mkdtemp(join(r.dir, 'lip-'))
  const file = join(dir, 'dub.webm'),
    poster = join(dir, 'poster.png')
  try {
    const lease = device !== 'cpu' ? await context.gpu.acquire({ bytes: VRAM, label: MODEL.name, signal: job.signal }) : undefined
    try {
      job.progress({ phase: '对齐配音', fraction: 0 })
      const size = await worker(context, input, { job, dir, device })
      if (!(await readable(file)) || !(await readable(poster))) throw new Error(ENCODE)
      if (job.signal.aborted) throw job.signal.reason
      job.progress({ phase: '完成配音', fraction: 1 })
      return { outputs: [{ kind: 'video', mime: 'video/webm', file, poster, ...size }] }
    } finally {
      lease?.release()
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw job.signal.aborted ? job.signal.reason : error
  }
}

export function activate(context: PluginContext): void {
  const listeners = new Set<() => void>()
  const changed = () => listeners.forEach((listener) => listener())
  const platform = unsupported()
  let device = 'cpu',
    revision = 0
  let environment: string | undefined = '正在检查 MuseTalk 运行环境'
  async function inspect() {
    const current = ++revision
    const [devices, reason] = await Promise.all([
      context.gpu.devices().catch(() => []),
      context.python.ready(ID).then(
        () => undefined,
        (e: unknown) => (e instanceof Error ? e.message : '请在设置中安装 MuseTalk 运行环境'),
      ),
    ])
    if (current !== revision) return
    const gpu = devices.find((d) => d.vendor === 'nvidia' && d.driver && d.totalBytes >= VRAM)
    device = gpu ? `cuda:${gpu.index}` : 'cpu'
    environment = reason
    changed()
  }
  const backend: Backend = {
    id: ID,
    library: context.models.offers(() => (platform ? [] : [offer])),
    catalog() {
      const { need, unet } = weights(context.models.list())
      const problem = platform ?? environment ?? need
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(need && !environment && !platform && { noModels: true }),
        note: `仅修改固定框内的嘴部，不跟随移动。${device === 'cpu' ? '当前使用处理器，速度较慢。' : '使用 NVIDIA 显卡。'}商用前请向 HDTF 确认授权。`,
        models: [
          {
            id: MODEL.model,
            name: MODEL.name,
            tiers: [],
            takes: [],
            capabilities: ['studio-video'],
            creative: { studio: { kind: 'lip', video: true, audio: true, maxInputs: 2 } },
            ...(device === 'cpu' && { processorOnly: true }),
            ...(unet && { file: unet, sha256: MODEL.sha256 }),
            ...(need && { lacking: [unet ? offer.name : MODEL.name], note: need }),
          },
        ],
        capabilities: ['studio-video'],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
      }
    },
    onCatalog(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    async check(r) {
      try {
        const input = await prepare(context, r, false)
        if (!r.planning) await worker(context, input)
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : '无法检查 MuseTalk 运行环境' }
      }
    },
    generate: (r, job) => generate(context, r, job, device),
  }
  context.backends.register(backend)
  context.models.onChange(changed)
  context.python.onChange(ID, () => void inspect())
  void inspect()
}
