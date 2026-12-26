import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { GenerateRequest, Made, ModelChoice, StudioSpec, StudioTool } from '@picreation/plugin-api'
import { mediaSource } from './frames.ts'
import { ffmpeg, run, videoOutput, type Estimate } from './run.ts'
import type { Available, Execution, H3Features } from './types.ts'

const FPS = 24
const MAX_FRAMES = 345
const MAX_REFERENCES = 9

const h3: ModelChoice = {
  id: 'h3',
  name: 'MiniMax H3',
  note: '文生视频或指定首尾帧，含立体声。时长按模型支持的帧数向上取整。',
  tiers: ['standard'],
  capabilities: ['text-to-video', 'image-to-video', 'last-frame'],
  creative: { motion: { mode: 'prompt' } },
  takes: ['prompt', 'seed', 'size', 'duration'],
  limits: { grid: 32, side: 4096, fps: [FPS], durations: Array.from({ length: Math.floor(MAX_FRAMES / FPS) }, (_, i) => i + 1) },
}

const reference: ModelChoice = {
  ...h3,
  id: 'h3-ref',
  name: 'MiniMax H3 Ref2VA',
  note: `普通生成需要 1–${MAX_REFERENCES} 张参考图，按顺序用 <Picture 1> 等指代。含立体声，时长向上取整。`,
  // The canvas's image-to-video socket means a required first frame, not a reference.
  capabilities: ['text-to-video', 'references'],
  imageInputs: { maxReferences: MAX_REFERENCES },
}

export function videoChoices(available: Available, features: H3Features): ModelChoice[] {
  if (features.problem) return []
  const choices: ModelChoice[] = []
  for (const model of [h3, reference]) {
    const ref = model === reference
    if (!available.has(ref ? 'h3-ref' : 'h3')) continue
    const kind = ref ? 'reference' : 'direct'
    if (!features[kind]) {
      choices.push(model)
      continue
    }
    const audio = features.audio && available.has(ref ? 'h3-ref-audio' : 'h3-direct-audio')
    const video = ref && features.video && available.has('h3-ref-video')
    const studio: StudioTool = { kind, maxInputs: ref ? MAX_REFERENCES + (video ? 3 : 0) + (audio ? 3 : 0) : 12 + Number(audio) }
    if (audio) studio.audio = true
    if (video) studio.video = true
    choices.push({ ...model, creative: { ...model.creative, studio } })
  }
  return choices
}

function mediaKind(file: string) {
  if (/\.(?:png|jpe?g|webp)$/i.test(file)) return 'image'
  if (/\.(?:wav|mp3)$/i.test(file)) return 'audio'
  if (/\.(?:webm|mp4)$/i.test(file)) return 'video'
}

type Direct = Extract<StudioSpec, { kind: 'direct' }>
const totalFrames = (spec: Direct) => spec.segments.reduce((n, part) => n + part.frames - 1, 1)

function directorProblem(r: GenerateRequest, spec: StudioSpec, tool?: StudioTool) {
  const ref = r.model === 'h3-ref'
  if (spec.kind !== 'direct' && spec.kind !== 'reference') return 'H3 不支持此创作工具'
  if (spec.kind !== (ref ? 'reference' : 'direct') || tool?.kind !== spec.kind) return '请为导演工具选择配套的 H3 模型并更新 NCNN 引擎'
  if (r.task || r.firstFrame || r.lastFrame || r.references?.length) return '导演工具不能混用普通首尾帧或参考图输入'
  const media = r.media ?? []
  if (!media.length || media.some((file) => file.includes('\0') || !mediaKind(file)))
    return '请添加 PNG、JPEG、WebP 图片，MP4、WebM 视频或 WAV、MP3 音频'
  const images = media.filter((file) => mediaKind(file) === 'image').length
  const videos = media.filter((file) => mediaKind(file) === 'video').length
  const audio = media.length - images - videos
  if (media.some((file, i) => mediaKind(file) !== (i < images ? 'image' : i < images + videos ? 'video' : 'audio')))
    return '请依次添加图片、视频和声音参考'
  if (spec.kind === 'direct') {
    if (images < 2 || images > 12 || videos || audio !== Number(!!spec.audio) || spec.segments.length !== images - 1)
      return '关键帧导演需要 2–12 张图片，相邻图片之间一段动作，末尾可加一段音频'
    if (spec.segments.some((s) => !s.prompt.trim() || s.prompt.includes('\0'))) return '请填写每段镜头的动作说明，不要包含空字符'
    if (spec.segments.some((s) => !Number.isInteger(s.frames) || s.frames < 22 || s.frames > MAX_FRAMES || (s.frames - 5) % 17))
      return '每段需 22–345 帧，按 17 帧递增'
    const frames = totalFrames(spec)
    if (frames > FPS * 60) return '关键帧导演合计时长不能超过 60 秒'
    if (r.duration !== undefined && !(Math.abs(r.duration * FPS - frames) < 0.001)) return '关键帧导演时长与分段帧数不符'
    if (audio && !tool.audio) return '请先在「获取模型」安装「H3 关键帧音频」'
  } else {
    if (!r.prompt.trim()) return '请填写 H3 参考导演提示词'
    if (images > MAX_REFERENCES || videos > 3 || audio > 3) return '参考导演最多使用 9 张图片、3 段视频和 3 段音频'
    if (videos && !tool.video) return '请先在「获取模型」安装「H3 参考视频」'
    if (audio && !tool.audio) return '请先在「获取模型」安装「H3 参考音频」'
    if (
      !Number.isInteger(spec.seconds) ||
      spec.seconds < 1 ||
      spec.seconds > 14 ||
      (r.duration !== undefined && r.duration !== spec.seconds)
    )
      return '参考导演时长应为 1–14 整秒，与镜头设置一致'
    const subjects = new Set(spec.subjects.map((s) => s.index))
    if (spec.subjects.length !== media.length || media.some((_, i) => !subjects.has(i)) || spec.subjects.some((s) => !s.role.trim()))
      return '请分别指定每份参考素材的用途'
    if (!spec.shots.length || spec.shots.length > 12) return '参考导演需要 1–12 个镜头'
    let end = 0
    for (const shot of spec.shots) {
      if (!(shot.start >= end && shot.start < shot.end && shot.end <= spec.seconds)) return '镜头时间不能重叠或超过片长'
      if (
        shot.speaker !== undefined &&
        (!Number.isInteger(shot.speaker) || shot.speaker < 0 || shot.speaker >= images || !shot.dialogue?.trim())
      )
        return '请为发言角色选择参考图并填写台词'
      end = shot.end
    }
  }
}

export function videoProblem(r: GenerateRequest, tool?: StudioTool): string | undefined {
  const ref = r.model === 'h3-ref'
  const studio = r.creation?.studio
  if (r.kind !== 'video' || (r.task && !(ref ? reference : h3).capabilities?.includes(r.task))) return 'H3 不支持这项任务'
  if (r.init || r.mask || r.control || (!studio && r.media?.length)) return 'H3 视频只接受首尾帧或参考图作为图片输入'
  if (r.prompt.includes('\0')) return '提示词不能包含空字符'
  if (r.fps !== undefined && r.fps !== FPS) return 'H3 只支持每秒 24 帧'
  if ([r.width, r.height].some((side) => side < 32 || side > 4096 || side % 32 !== 0))
    return 'H3 视频的宽和高需为 32 的倍数，且不超过 4096 像素'
  if (studio) return directorProblem(r, studio, tool)
  if (!r.prompt.trim()) return '请填写 H3 视频提示词'
  const seconds = r.duration ?? 5
  if (!(seconds >= 22 / FPS && seconds <= MAX_FRAMES / FPS)) return 'H3 单段视频支持 22–345 帧，请选择 1–14 秒'
  if (ref) {
    if (r.firstFrame || r.lastFrame) return 'H3 Ref2VA 不指定首尾帧，请将图片接到参考图'
    if (!r.references?.length || r.references.length > MAX_REFERENCES) return `H3 Ref2VA 需要 1–${MAX_REFERENCES} 张参考图`
  } else {
    if (r.references?.length) return '使用参考图请选择 H3 Ref2VA'
    if (!r.firstFrame && (r.lastFrame || r.task === 'image-to-video' || r.task === 'last-frame')) return '请添加首帧'
    if (r.task === 'last-frame' && !r.lastFrame) return '请添加尾帧'
  }
  const images = ref ? r.references : [r.firstFrame, r.lastFrame]
  if (images?.some((path) => path !== undefined && mediaKind(path) !== 'image')) return 'H3 只接受 PNG、JPEG 或 WebP 图片'
}

/** Ref2VA tokenizes one pair of 2 fps samples per block. Leave room for text in its 32768-token context,
 * even at the supported 4:1 aspect ratio. The CLI default of 2048 can exhaust it on just two images. */
function referenceEdge(media: string[], frames: number) {
  let blocks = 0
  for (const file of media) {
    if (mediaKind(file) === 'image') blocks++
    if (mediaKind(file) === 'video') blocks += Math.ceil(frames / FPS)
  }
  return Math.min(768, 32 * Math.floor(Math.sqrt(24576 / (4 * Math.max(1, blocks)))))
}

async function addMedia(e: Execution | Estimate, args: string[], work: string, frames: number) {
  const media = e.request.media!
  const edge = referenceEdge(media, frames)
  if (e.request.model === 'h3-ref') args.push('--reference-short-edge', String(edge))
  if (media.some((f) => mediaKind(f) === 'video')) args.push('--reference-video-short-edge', String(edge))
  for (const [index, input] of media.entries()) {
    if (e.job?.signal.aborted) throw e.job.signal.reason
    const kind = mediaKind(input)
    if (kind === 'image') {
      args.push('-i', input)
      continue
    }
    const source = ['-v', 'error', '-nostdin', '-xerror', '-protocol_whitelist', 'file', '-i', input]
    if (kind === 'audio') {
      const wav = join(work, `${index}.wav`)
      await ffmpeg(e, [...source, '-map', '0:a:0', '-t', String(frames / FPS), '-c:a', 'pcm_s16le', '-ac', '2', '-ar', '32000', wav])
      args.push('--reference-audio', wav)
      continue
    }
    // The native reader numbers every embedded soundtrack as an extra <Audio N>. Keep only the selected
    // picture stream so that the explicit audio references still match the approved subject labels.
    const { width, height, codec, rotation, audio } = await mediaSource(e, input)
    if (Math.max(width, height) > 4 * Math.min(width, height)) throw new Error('H3 参考视频的长边不能超过短边的 4 倍')
    const native = /\.webm$/i.test(input) && !rotation && (codec === 'vp8' || codec === 'vp9')
    if (native && !audio) {
      args.push('--reference-video', input)
      continue
    }
    const video = join(work, `${index}.webm`)
    const scale = Math.min(width, height) <= edge ? '' : width >= height ? `,scale=-1:${edge}` : `,scale=${edge}:-1`
    const options = native
      ? ['-c:v', 'copy', '-t', String(frames / FPS)]
      : [
          '-vf',
          `fps=${FPS}${scale}`,
          '-frames:v',
          String(frames),
          '-c:v',
          'libvpx-vp9',
          '-crf',
          '20',
          '-b:v',
          '0',
          '-deadline',
          'realtime',
          '-row-mt',
          '1',
          '-cpu-used',
          '6',
          '-pix_fmt',
          'yuv420p',
        ]
    await ffmpeg(e, [...source, '-map', '0:V:0', '-an', ...options, video])
    args.push('--reference-video', video)
  }
}

/** Planning and sampling have identical inputs. H3 itself repeats the hardware admission check at every stage. */
export async function runVideo(e: Execution | Estimate) {
  const { request: r } = e
  const spec = r.creation?.studio
  const direct = spec?.kind === 'direct' ? spec : undefined
  const workflow = r.model === 'h3-ref' ? 'ref2va' : direct || r.firstFrame ? 'fl2va' : 't2va'
  const args = ['-m', join(e.root, 'h3'), '-t', workflow, '-s', `${r.width},${r.height}`, '-r', String(e.seed ?? r.seed ?? 0)]
  const wanted = direct ? totalFrames(direct) : (spec?.kind === 'reference' ? spec.seconds : (r.duration ?? 5)) * FPS
  const frames = direct ? wanted : 17 * Math.ceil((wanted - 5) / 17) + 5
  const work = spec ? await mkdtemp(join(process.env.H3_WEIGHT_TMPDIR || e.root, '.h3-')) : undefined
  const file = join(e.job ? r.dir : (work ?? r.dir), 'video.webm')
  try {
    if (work) {
      e.job?.progress({ phase: '准备导演素材' })
      const limit = direct ? Math.max(...direct.segments.map((s) => s.frames)) : frames
      await addMedia(e, args, work, limit)
    } else {
      if (r.firstFrame) args.push('-i', r.firstFrame)
      if (r.lastFrame) args.push('-i', r.lastFrame)
      for (const path of r.references ?? []) args.push('-i', path)
    }
    if (direct) {
      for (const s of direct.segments) args.push('-f', String(s.frames), '-p', s.prompt)
    } else args.push('-f', String(frames), '-p', r.prompt)
    args.push('-o', file)
    await run(e, args, e.root, work ? { H3_WEIGHT_TMPDIR: work } : undefined)
    return { file, frames, wanted }
  } finally {
    if (work) await rm(work, { recursive: true, force: true })
  }
}

export async function generateVideo(e: Execution): Promise<Made> {
  const { request: r, seed } = e
  try {
    const { file, frames, wanted } = await runVideo(e)
    const output = await videoOutput(e, file)
    if (
      r.creation?.studio &&
      (output.width !== r.width ||
        output.height !== r.height ||
        Math.abs(output.fps - FPS) > 0.01 ||
        Math.abs(output.duration * FPS - frames) > 1)
    )
      throw new Error('H3 输出的尺寸、帧率或片长与导演设置不符，请检查模型文件和磁盘空间')
    return {
      seed,
      outputs: [output],
      ...(frames !== wanted ? { note: `H3 将时长向上取整为 ${frames} 帧（约 ${(frames / FPS).toFixed(2)} 秒）` } : {}),
    }
  } catch (error) {
    await rm(join(r.dir, 'video.webm'), { force: true })
    await rm(join(r.dir, 'poster.png'), { force: true })
    throw error
  }
}
