import { randomInt } from 'node:crypto'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { totalmem } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Backend, GenerateRequest, JobContext, Made, PluginContext } from '@picreation/plugin-api'
import { MODEL, NAME, POSE_FILES, models } from './models.ts'
import { FPS, video } from './video.ts'

const ID = 'retarget'
const SCRIPT = fileURLToPath(new URL('../python/retarget.py', import.meta.url))
const GiB = 2 ** 30
const SIZES = [
  { width: 832, height: 480 },
  { width: 480, height: 832 },
]
const message = (error: unknown) => (error instanceof Error ? error.message : String(error))
const FAILURES: Record<number, string> = {
  2: '无法读取角色图片，请使用长边不超过 8192 像素、总像素不超过 4096 × 4096 的 PNG、JPEG 或 WebP 图片',
  3: '未能在角色图中识别出单人全身姿态，请选择肩、髋、手脚清晰可见的图片',
  4: '动作视频中人物不清晰、有多人或肢体遮挡太久，请换用单人全身入镜的片段',
  5: '动作迁移模型文件校验失败，请在「模型库」移除损坏的文件后重新下载完整套件',
  6: '当前 CUDA 环境不能使用原生 BF16，请检查 NVIDIA 驱动并修复 One-to-All 运行环境',
  7: '动作迁移的可用显存或内存不足，请关闭其他占用显卡和内存的程序后重试',
  8: '提示词超过 UMT5 的 512 个词元，请缩短提示词',
  9: '无法读写动作帧，请检查临时空间及视频完整性',
}

async function hardware({ gpu }: PluginContext) {
  if (process.arch !== 'x64' || !['win32', 'linux'].includes(process.platform)) return 'One-to-All 需要 Windows 或 Linux x64 和 NVIDIA 显卡'
  const device = (await gpu.devices()).find((d) => d.vendor === 'nvidia')
  if (!device || !(Number(device.computeCapability) >= 8)) return '需要支持原生 BF16 的 NVIDIA 显卡（计算能力 8.0 或更高），请检查驱动'
  // The managed cu126 build ends at Hopper. Newer GPUs need the cu130 driver floor.
  const cuda13 = Number(device.computeCapability) > 9
  const minimum = process.platform === 'win32' ? (cuda13 ? '580.88' : '528.33') : cuda13 ? '580.65.06' : '525.60.13'
  if (!device.driver || device.driver.localeCompare(minimum, 'en', { numeric: true }) < 0)
    return `请先更新 NVIDIA 驱动至 ${minimum} 或更高版本`
  if ((device.mostBytes ?? device.totalBytes) < 11.5 * GiB || totalmem() < 15 * GiB)
    return 'One-to-All 需要至少 12 GB 显存、16 GB 内存，建议配备 24 GB 以上内存'
}

async function prepare(context: PluginContext, r: GenerateRequest, planning: boolean, job?: JobContext) {
  const spec = r.creation?.studio
  if (r.model !== MODEL || r.kind !== 'video' || spec?.kind !== 'retarget' || r.task)
    throw new Error('请使用 One-to-All 的「全身动作迁移」工具')
  if (!Number.isInteger(spec.steps) || spec.steps < 1 || spec.steps > 60) throw new Error('动作迁移步数须为 1 至 60 的整数')
  const [character, donor] = r.media ?? []
  if (
    !character ||
    !donor ||
    r.media?.length !== 2 ||
    r.references?.length ||
    r.control ||
    r.mask ||
    r.init ||
    r.firstFrame ||
    r.lastFrame ||
    r.loras.length ||
    r.vae
  )
    throw new Error('动作迁移只能依次使用一张角色图和一段动作视频')
  const frames = (r.duration ?? 0) * FPS
  if (
    !SIZES.some((s) => s.width === r.width && s.height === r.height) ||
    r.fps !== FPS ||
    !Number.isInteger(frames) ||
    frames < FPS ||
    frames > 60 * FPS
  )
    throw new Error('动作迁移仅支持 832 × 480 或 480 × 832、每秒 16 帧、时长 1 至 60 秒的完整帧')
  const issue = await hardware(context)
  if (issue) throw new Error(issue)
  const { files, problem } = models(context)
  if (problem) throw new Error(problem)
  const python = await context.python.ready(ID)
  if (planning) return
  if (!isAbsolute(character) || !isAbsolute(donor) || !/(?:\.png|\.jpe?g|\.webp)$/i.test(character) || !/(?:\.mp4|\.webm)$/i.test(donor))
    throw new Error('请重新选择 PNG、JPEG 或 WebP 角色图，以及 MP4 或 WebM 动作视频')
  const [picture, clip] = await Promise.all([character, donor].map((p) => stat(p).catch(() => undefined)))
  if (!picture?.isFile() || !picture.size || picture.size > 64 * 1024 ** 2 || !clip?.isFile() || !clip.size)
    throw new Error('找不到动作素材或角色图超过 64 MiB，请重新选择')
  const media = await video(context, donor, frames, job?.signal)
  return { character, files, python, media, frames, steps: spec.steps }
}

async function generate(context: PluginContext, r: GenerateRequest, job: JobContext): Promise<Made> {
  const { signal, progress } = job
  if (signal.aborted) throw signal.reason
  const { character, files, python, media, frames, steps } = (await prepare(context, r, false, job))!
  const { width, height } = r
  const seed = r.seed ?? randomInt(2 ** 32)
  const work = await mkdtemp(join(r.dir, 'retarget-'))
  const temp = join(work, 'frames')
  const file = join(work, 'animation.mp4')
  try {
    progress({ phase: '读取动作视频', fraction: 0.01 })
    const config = join(work, 'job.json')
    await writeFile(config, JSON.stringify({ files, character, width, height, frames, steps, prompt: r.prompt, seed }), { mode: 0o600 })
    await media.decode(temp, width, height)
    const lease = await context.gpu.acquire({ label: NAME, bytes: 11 * GiB, signal })
    try {
      progress({ phase: '校验模型', fraction: 0.03 })
      const { code } = await context.process.run({
        name: NAME,
        command: python,
        args: ['-EsBu', SCRIPT, config],
        signal,
        log: { skip: true },
        env: { HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
        onLine(stream, line) {
          if (stream !== 'stdout') return
          if (line === 'text') progress({ phase: '编码提示词', fraction: 0.2 })
          const stage = /^(pose|step) (\d+) (\d+)$/.exec(line)
          if (!stage) return
          const fraction = Number(stage[2]) / Number(stage[3])
          progress(
            stage[1] === 'pose'
              ? { phase: '提取全身姿态', fraction: 0.05 + 0.14 * fraction }
              : { phase: `迁移动作 ${stage[2]} / ${stage[3]}`, fraction: 0.22 + 0.73 * fraction },
          )
        },
      })
      if (signal.aborted) throw signal.reason
      if (code !== 0)
        throw Object.assign(new Error(FAILURES[code ?? 0] ?? 'One-to-All 推理失败，请检查显存和运行环境'), {
          code: code === 7 ? 'out_of_memory' : 'retarget',
        })
    } finally {
      lease.release()
    }
    const raw = join(work, 'animation.rgb')
    if ((await stat(raw).catch(() => undefined))?.size !== width * height * 3 * frames) throw new Error('动作迁移没有生成完整的视频帧')
    progress({ phase: '合成视频和原声', fraction: 0.96 })
    await media.encode(raw, file, width, height)
    await Promise.all([raw, temp, config].map((path) => rm(path, { force: true })))
    if (signal.aborted) throw signal.reason
    progress({ phase: '完成动作迁移', fraction: 1 })
    return { seed, outputs: [{ kind: 'video', file, mime: 'video/mp4', width, height, fps: FPS, duration: frames / FPS }] }
  } catch (error) {
    await rm(work, { recursive: true, force: true })
    throw signal.aborted ? signal.reason : error
  }
}

export function activate(context: PluginContext): void {
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  const changed = () => listeners.forEach((fn) => fn())
  let unsupported: string | undefined = '正在检查 NVIDIA 显卡'
  let environment: string | undefined
  let revision = 0
  async function refresh() {
    const current = ++revision
    const [hardwareIssue, envIssue] = await Promise.all([
      hardware(context).catch(message),
      context.python.ready(ID).then(() => undefined, message),
    ])
    if (current !== revision) return
    unsupported = hardwareIssue
    environment = envIssue
    changed()
  }
  context.models.classify({ kind: 'other', architecture: 'dwpose', folder: POSE_FILES })
  const queue = context.models.offers(() => [models(context).offer])
  const backend: Backend = {
    id: ID,
    library: {
      ...queue,
      refresh,
      state() {
        const state = queue.state()
        return unsupported ? { ...state, unsupported } : state
      },
      download(id) {
        if (unsupported) throw new Error(unsupported)
        queue.download(id)
      },
      onChange(listener) {
        const off = queue.onChange(listener),
          stop = subscribe(listener)
        return () => {
          off()
          stop()
        }
      },
    },
    catalog() {
      const { files, problem: need } = models(context)
      const problem = unsupported ?? environment ?? need
      const first = files['animation1']
      return {
        local: true,
        ready: !problem,
        ...(problem && { problem }),
        ...(need && !environment && !unsupported && { noModels: true }),
        note: '使用本机 NVIDIA 显卡和 DWPose，让单人全身角色跟随动作视频。每秒 16 帧，保留原声。',
        capabilities: ['studio-video'],
        vaes: [],
        loras: [],
        samplers: [],
        schedulers: [],
        controls: [],
        models: [
          {
            id: MODEL,
            name: NAME,
            tiers: [],
            takes: ['prompt', 'seed'],
            capabilities: ['studio-video'],
            creative: { studio: { kind: ID, video: true, maxInputs: 2 } },
            limits: { fps: [FPS], sizes: SIZES },
            ...(first && { file: first.path, sha256: first.sha256 }),
            ...(need && { lacking: [NAME], note: need }),
          },
        ],
      }
    },
    onCatalog: subscribe,
    async check(r) {
      try {
        await prepare(context, r, !!r.planning)
        return { ok: true }
      } catch (error) {
        return { ok: false, reason: message(error) }
      }
    },
    generate: (r, job) => generate(context, r, job),
  }
  context.backends.register(backend)
  // The tokenizer lives outside the model index; its completion can be the last part of the kit.
  queue.onChange(changed)
  context.python.onChange(ID, () => void refresh())
  void refresh()
}
