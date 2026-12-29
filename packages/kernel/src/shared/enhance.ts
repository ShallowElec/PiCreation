import { z } from 'zod'
import { itemId } from './productionFields'
import { intoClip, tied, type Cut, type FilmClip } from './timeline'

const target = { type: z.literal('enhance'), id: itemId.describe('Playing video clip or overlay ID, not a shot or asset ID.') }

export const enhanceSchema = z.union([
  z.strictObject({
    ...target,
    action: z.enum(['stabilize', 'deflicker', 'denoise', 'sharpen']),
    strength: z.int().min(1).max(5).optional().describe('1 gentle to 5 strong. Default 3.'),
  }),
  z.strictObject({
    ...target,
    action: z.literal('interpolate'),
    fps: z
      .int()
      .min(1)
      .max(120)
      .optional()
      .describe('Motion-compensated asset fps, above cut fps unless slowing. Cut fps stays unchanged.'),
    slow: z
      .union([z.literal(2), z.literal(4)])
      .optional()
      .describe('Stretch picture and original sound to 2x or 4x duration; ripple linked items.'),
  }),
  z.strictObject({
    ...target,
    action: z.literal('upscale'),
    scale: z
      .union([z.literal(2), z.literal(4)])
      .describe('Real-ESRGAN enlargement. Requires the optional local NCNN executable and weights.'),
  }),
  z.strictObject({
    ...target,
    action: z.literal('bridge'),
    next: itemId.describe('The immediately following main video clip at a hard cut.'),
    frames: z
      .int()
      .min(2)
      .max(48)
      .describe('Total frames across the cut to replace with motion interpolation. Length and audio stay unchanged.'),
  }),
])
export type EnhanceOp = z.infer<typeof enhanceSchema>

/** These files contain only the visible window. A J/L edit may need sound outside it. */
export function workingPictureProblem(cut: Cut, clip: FilmClip): string | undefined {
  if (clip.protected || cut.locked.includes('picture')) return '请先解锁画面轨或解除镜头保护'
  if (clip.frames > 300 * cut.fps) return '单次最多处理 5 分钟，请先拆分片段'
  for (const sound of cut.sounds) {
    const link = tied(sound.start)
    if (sound.source || !link || link[0] !== clip.id) continue
    if (cut.locked.includes(sound.track)) return '分离原声所在的轨道已锁定'
    const start = intoClip(link, clip)
    if (start < 0 || start + sound.frames > clip.frames) return '分离原声跨越剪辑点，请先把原声修剪到画面范围内'
  }
}

export function enhanceSizeProblem(action: EnhanceOp['action'], width: number, height: number): string | undefined {
  if (action === 'upscale' && (Math.max(width, height) > 4096 || width * height > 4 * 1024 ** 2))
    return 'Real-ESRGAN 先放大 4 倍，输入画面不能超过 4096 像素单边或 4 MP'
  if ((action === 'interpolate' || action === 'bridge' || action === 'stabilize') && Math.min(width, height) < 32)
    return '运动估计需要至少 32 × 32 的画面'
}

/** Frame and lock checks shared by the inspector and the job. File dimensions are checked again after decoding. */
export function enhanceProblem(cut: Cut, op: EnhanceOp): string | undefined {
  const i = cut.clips.findIndex((item) => item.id === op.id)
  const clip = cut.clips[i] ?? cut.overlays?.find((item) => item.id === op.id)
  if (!clip || clip.excluded || clip.source?.kind !== 'video') return '请选择剪辑中正在使用的视频片段'
  const problem = workingPictureProblem(cut, clip)
  if (problem) return problem
  const { width, height } = clip.source
  const size = width && height && enhanceSizeProblem(op.action, width, height)
  if (size) return size
  if (['interpolate', 'bridge', 'stabilize', 'deflicker'].includes(op.action) && (clip.frames < 2 || clip.retime?.freeze))
    return '请选择至少两帧的非定格视频'
  if (op.action === 'interpolate') {
    const fps = op.fps ?? (op.slow ? cut.fps : Math.min(cut.fps * 2, 120))
    if (fps < cut.fps || (fps === cut.fps && !op.slow)) return '目标帧率须高于剪辑帧率；慢动作可与剪辑帧率相同'
    if (op.slow && i !== -1 && cut.clips.some((item, j) => j > i && item.protected)) return '慢动作会移动后续受保护的镜头，请先解除保护'
  }
  if (op.action === 'bridge') {
    const next = i < 0 ? undefined : cut.clips.find((item, j) => j > i && !item.excluded)
    if (!next || next.id !== op.next || next.source?.kind !== 'video' || next.retime?.freeze) return '请选择主轨上前后相邻的两段非定格视频'
    if (next.transition !== 'cut' && next.transition !== 'match') return '请先移除两段视频之间的转场'
    const right = next.source
    if (right.width && right.height) {
      const issue = enhanceSizeProblem('bridge', right.width, right.height)
      if (issue) return issue
      if (width && height && (width !== right.width || height !== right.height)) return '两段视频的原始画面尺寸须一致'
    }
    if (Math.floor(op.frames / 2) >= clip.frames || Math.ceil(op.frames / 2) >= next.frames)
      return '衔接区间前后各需保留至少一帧，请减少补帧数'
    return workingPictureProblem(cut, next)
  }
}
