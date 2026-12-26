import { join } from 'node:path'
import type { GenerateRequest, Made, ModelChoice } from '@picreation/plugin-api'
import { run, videoOutput } from './run.ts'
import type { Available, Execution } from './types.ts'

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
  note: `需要 1–${MAX_REFERENCES} 张参考图，按顺序用 <Picture 1> 等指代。含立体声，时长向上取整。`,
  // The canvas's image-to-video socket means a required first frame, not a reference.
  capabilities: ['text-to-video', 'references'],
  imageInputs: { maxReferences: MAX_REFERENCES },
}

export function videoChoices(available: Available): ModelChoice[] {
  if (!available.has('h3')) return []
  return available.has('h3-ref') ? [h3, reference] : [h3]
}

export function videoProblem(r: GenerateRequest): string | undefined {
  const ref = r.model === 'h3-ref'
  if (r.kind !== 'video' || (r.task && !(ref ? reference : h3).capabilities?.includes(r.task))) return 'H3 不支持这项任务'
  if (r.init || r.mask || r.control || r.media?.length) return 'H3 视频只接受首尾帧或参考图作为图片输入'
  if (!r.prompt.trim()) return '请填写 H3 视频提示词'
  if (r.fps !== undefined && r.fps !== FPS) return 'H3 只支持每秒 24 帧'
  const seconds = r.duration ?? 5
  if (!(seconds >= 22 / FPS && seconds <= MAX_FRAMES / FPS)) return 'H3 单段视频支持 22–345 帧，请选择 1–14 秒'
  if ([r.width, r.height].some((side) => side < 32 || side > 4096 || side % 32 !== 0))
    return 'H3 视频的宽和高需为 32 的倍数，且不超过 4096 像素'
  if (ref) {
    if (r.firstFrame || r.lastFrame) return 'H3 Ref2VA 不指定首尾帧，请将图片接到参考图'
    if (!r.references?.length || r.references.length > MAX_REFERENCES) return `H3 Ref2VA 需要 1–${MAX_REFERENCES} 张参考图`
  } else {
    if (r.references?.length) return '使用参考图请选择 H3 Ref2VA'
    if (!r.firstFrame && (r.lastFrame || r.task === 'image-to-video' || r.task === 'last-frame')) return '请添加首帧'
    if (r.task === 'last-frame' && !r.lastFrame) return '请添加尾帧'
  }
  const images = ref ? r.references : [r.firstFrame, r.lastFrame]
  if (images?.some((path) => path !== undefined && !/\.(?:png|jpe?g|webp)$/i.test(path))) return 'H3 只接受 PNG、JPEG 或 WebP 图片'
}

export async function generateVideo(e: Execution): Promise<Made> {
  const { request: r, seed } = e
  const file = join(r.dir, 'video.webm')
  const workflow = r.model === 'h3-ref' ? 'ref2va' : r.firstFrame ? 'fl2va' : 't2va'
  const args = ['-m', join(e.root, 'h3'), '-t', workflow]
  if (r.firstFrame) args.push('-i', r.firstFrame)
  if (r.lastFrame) args.push('-i', r.lastFrame)
  for (const path of r.references ?? []) args.push('-i', path)
  // The H3 video VAE emits whole 17-frame clips followed by a five-frame tail.
  const wanted = (r.duration ?? 5) * FPS
  const frames = 17 * Math.ceil((wanted - 5) / 17) + 5
  args.push('-s', `${r.width},${r.height}`, '-f', String(frames), '-r', String(seed), '-p', r.prompt, '-o', file)
  await run(e, args)
  return {
    seed,
    outputs: [await videoOutput(e, file)],
    ...(frames !== wanted ? { note: `H3 将时长向上取整为 ${frames} 帧（约 ${(frames / FPS).toFixed(2)} 秒）` } : {}),
  }
}
