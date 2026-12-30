import { studioSpecSchema, trajectorySchema, type StudioTool, type StudioKind, type StudioSpec } from '@picreation/plugin-api'
import { z } from 'zod'
import { mediaAssetSchema, kindOf, type MediaAsset } from './media'
import { PICTURE_ID, MESH_ID, mediaKindOf } from './mediaId'
import { newScene, sceneProblem } from './scene3d'

/** Frozen media references belong to the project, never to a plugin's parameter bag. */
const source = mediaAssetSchema
  .required({ kind: true })
  .extend({ poster: z.string().regex(PICTURE_ID).optional(), mesh: z.string().regex(MESH_ID).optional() })
  .strict()
  .refine((m) => mediaKindOf(m.asset) === m.kind || (m.kind === 'audio' && m.asset.endsWith('.mp4')), '素材格式与类型不符')
export type StudioMedia = z.infer<typeof source>
const flat = source.refine((m) => m.mesh === undefined, '附加媒体不能携带三维模型')
export const extrasSchema = z.array(flat).min(1).max(12)
export function studioMedia(m: MediaAsset & { mesh?: string | undefined }): StudioMedia {
  const { asset, width, height, poster, duration, fps, mesh } = m
  return {
    kind: kindOf(m),
    asset,
    width,
    height,
    ...(poster && { poster }),
    ...(duration && { duration }),
    ...(fps && { fps }),
    ...(mesh && { mesh }),
  }
}
export const studioSchema = z
  .strictObject({ spec: studioSpecSchema, media: z.array(source).max(15) })
  .refine(({ spec, media }) => {
    const objects = spec.kind === 'scene3d' ? spec.objects.length : 0
    return media.length >= objects && media.every((m, i) => (i < objects ? !!m.mesh && m.kind !== 'audio' : !m.mesh))
  }, '三维模型只能放在场景物体对应的素材位')
  .refine(
    ({ spec, media }) => (spec.kind === 'voice' ? media.length === 0 : media.length > 0),
    '声音设计只需台词和描述，其余工具请先选择素材',
  )
  .refine(
    ({ spec, media }) =>
      spec.kind !== 'reference' ||
      (spec.subjects.length === media.length && media.every((_, i) => spec.subjects.some((s) => s.index === i))),
    '请给每份素材分别指定用途',
  )
export type Studio = z.infer<typeof studioSchema>

/** Reusing the render as an ordinary picture or movie does not copy the attached model into the new recipe. */
export function cleanStudioMedia(studio: Studio): Studio {
  const count = studio.spec.kind === 'scene3d' ? studio.spec.objects.length : 0
  if (!studio.media.some((m, i) => i >= count && m.mesh !== undefined)) return studio
  return {
    ...studio,
    media: studio.media.map((m, i) => {
      if (i < count || !m.mesh) return m
      const { mesh: _, ...preview } = m
      return preview
    }),
  }
}
export type TimedPoint = z.infer<typeof trajectorySchema>[number]
const offset = z.number().min(-2).max(2)
export const MAX_LAYERS = 32
export const layerSchema = z.strictObject({
  asset: z.string().regex(PICTURE_ID),
  name: z.string().trim().min(1).max(240),
  x: offset,
  y: offset,
  scale: z.number().min(0.01).max(4),
  opacity: z.number().min(0).max(1),
  visible: z.boolean(),
})
export type Layer = z.infer<typeof layerSchema>
export const layersSchema = z.array(layerSchema).min(1).max(MAX_LAYERS)
export const trackingSchema = z.strictObject({ mask: flat.refine((m) => m.kind === 'video'), points: trajectorySchema })

export const studioTitle: Record<StudioKind, string> = {
  annotate: '批注改图',
  direct: '关键帧导演',
  reference: '参考导演',
  layerd: '设计稿拆层',
  layered: '生成式拆层',
  track: '视频追踪',
  relight: '重新打光',
  portrait: '人像表演',
  move: '轨迹生成',
  ocr: '文字校对',
  retype: '精准改字',
  concept: '语义选区',
  videoEdit: '视频局部重绘',
  remake: '关键帧改片',
  separate: '声音选区',
  colorize: '线稿上色',
  fusion: '多图角色设定',
  retarget: '全身动作迁移',
  spatial: '多视角运镜',
  lip: '配音对口型',
  ink: '智能提线',
  pins: '多点追踪',
  vector: '矢量化',
  align: '台词对齐',
  voice: '声音设计',
  grade: '参考调色',
  tryon: '虚拟试衣',
  matte: '人像精抠',
  clean: '视频消除',
  manga: '漫画拆解',
  tween: '线稿补间',
  keyer: '绿幕抠像',
  model3d: '图片建模',
  scene3d: '三维场景',
}

export const studioNeedsPrompt = (kind: StudioKind): boolean =>
  ['reference', 'move', 'videoEdit', 'remake', 'separate', 'fusion', 'voice'].includes(kind)

/** A clip in the chooser can be either the visual subject or the recording a sound is taken from. */
export function studioAccepts(tool: StudioTool, media?: StudioMedia): boolean {
  const { kind } = tool
  if (kind === 'voice') return true
  if (!media) return false
  if (kind === 'scene3d') return !!media.mesh && media.kind !== 'audio'
  if (kind === 'reference') return media.kind === 'image' || !!tool[media.kind]
  if (kind === 'separate' || kind === 'align') return media.kind !== 'image' && !!tool[media.kind]
  if (kind === 'grade') return media.kind !== 'audio'
  if (['track', 'videoEdit', 'remake', 'lip', 'pins', 'matte', 'clean', 'keyer'].includes(kind)) return media.kind === 'video'
  return media.kind === 'image'
}

/** Inputs can be incomplete while editing; the stored recipe is validated separately on apply. */
export function studioDefault(kind: StudioKind, first?: StudioMedia, reconstruction?: StudioTool['reconstruction']): Studio {
  if (kind === 'voice') return { media: [], spec: { kind, description: '', language: 'zh' } }
  if (!first) throw new Error('请先选择创作素材')
  const media = [first]
  switch (kind) {
    case 'model3d':
      if (reconstruction) return { media, spec: { kind, resolution: 1024, texture: 2048, fill: 1 / 1.1, background: 'remove' } }
      return { media, spec: { kind, resolution: 128, texture: 1024, fill: 0.85, background: 'remove' } }
    case 'scene3d':
      return { media, spec: newScene() }
    case 'ink':
      return { media, spec: { kind, style: 0 } }
    case 'pins':
      return { media, spec: { kind, points: [], mode: 'points', size: 0.25, opacity: 1 } }
    case 'vector':
      return { media, spec: { kind } }
    case 'align':
      return { media, spec: { kind, transcript: '', language: 'zh' } }
    case 'grade':
      return { media, spec: { kind, strength: 1 } }
    case 'tryon':
      return { media, spec: { kind, category: 'tops', photo: 'flat-lay', steps: 30, free: true } }
    case 'matte':
      return { media, spec: { kind, background: 'transparent', color: '#ffffff' } }
    case 'clean':
      return { media, spec: { kind, grow: 4, window: 30, scale: 0.5 } }
    case 'manga':
      return { media, spec: { kind, names: [], ocr: true } }
    case 'tween':
      return { media, spec: { kind, count: 5, fps: 12 } }
    case 'keyer':
      return { media, spec: { kind, hint: 'none', lowMemory: true } }
    case 'ocr':
      return { media, spec: { kind } }
    case 'retype':
      return { media, spec: { kind, edits: [], verify: true, repairs: 1 } }
    case 'concept':
      return { media, spec: { kind, query: '', threshold: 0.5, limit: 8 } }
    case 'videoEdit':
      return { media, spec: { kind, mode: 'paint', invert: false, grow: 8, feather: 12, strength: 0.85 } }
    case 'remake':
      return { media, spec: { kind, frames: [] } }
    case 'separate':
      return { media, spec: { kind, anchors: [], visual: 'none' } }
    case 'colorize':
      return { media, spec: { kind, closeGaps: true, propagate: true, corrections: [] } }
    case 'fusion':
      return { media, spec: { kind, roles: ['人物外貌'] } }
    case 'retarget':
      return { media, spec: { kind, steps: 30 } }
    case 'spatial':
      return { media, spec: { kind, path: 'slide', amount: 0.3, seconds: 3 } }
    case 'lip':
      return { media, spec: { kind, face: [0.2, 0.1, 0.8, 0.9], offset: 0 } }
    case 'annotate':
      return { media, spec: { kind, mode: 'guide', marks: [] } }
    case 'direct':
      return { media, spec: { kind, segments: [] } }
    case 'reference':
      return {
        media,
        spec: {
          kind,
          seconds: 5,
          subjects: [{ index: 0, role: first.kind === 'image' ? '人物' : first.kind === 'video' ? '动作' : '声音' }],
          shots: [{ start: 0, end: 5, camera: '固定机位', action: '' }],
        },
      }
    case 'layerd':
      return { media, spec: { kind, layers: 6 } }
    case 'layered':
      return { media, spec: { kind, layers: 4, resolution: 640 } }
    case 'track':
      return { media, spec: { kind, effect: 'mask', amount: 0.7, points: [] } }
    case 'relight':
      return { media, spec: { kind, x: 0.15, y: 0.2, color: '#FFE5BF', strength: 0.8, mode: 'light' } }
    case 'portrait':
      return {
        media,
        spec: { kind, face: [0.2, 0.1, 0.8, 0.85], yaw: 0, pitch: 0, roll: 0, eyes: 0, mouth: 0, smile: 0, gazeX: 0, gazeY: 0, motion: 1 },
      }
    case 'move':
      return { media, spec: { kind, tracks: [], steps: 30 } }
  }
}

export function studioOutput({ spec, media }: Studio): 'image' | 'video' | 'audio' {
  switch (spec.kind) {
    case 'grade':
      return media[0]?.kind === 'video' ? 'video' : 'image'
    case 'voice':
    case 'align':
    case 'separate':
      return 'audio'
    case 'scene3d':
      return spec.output
    case 'model3d':
      return 'image'
    case 'ink':
    case 'vector':
    case 'manga':
    case 'tryon':
    case 'ocr':
    case 'retype':
    case 'concept':
    case 'colorize':
    case 'fusion':
      return 'image'
    case 'pins':
    case 'matte':
    case 'clean':
    case 'keyer':
    case 'tween':
    case 'videoEdit':
    case 'remake':
    case 'retarget':
    case 'spatial':
    case 'lip':
    case 'track':
    case 'move':
    case 'direct':
    case 'reference':
      return 'video'
    case 'portrait':
      return media.length > 1 ? 'video' : 'image'
    case 'annotate':
    case 'layerd':
    case 'layered':
    case 'relight':
      return 'image'
  }
}
export const directorFrames = (s: Extract<StudioSpec, { kind: 'direct' }>) => s.segments.reduce((sum, p) => sum + p.frames - 1, 1)

const unit = (value: number) => Math.max(0, Math.min(1, value))

/** Masks and motion hints refer to the uncropped frame. Native tracks are already in output space. */
export function projectTrack(points: TimedPoint[], aspect: number | undefined, output: number): { points: TimedPoint[]; clipped: number } {
  if (!aspect || aspect === output) return { points, clipped: 0 }
  const scaleX = Math.max(1, aspect / output)
  const scaleY = Math.max(1, output / aspect)
  let clipped = 0
  const projected = points.map((p) => {
    const x = scaleX === 1 ? p.x : 0.5 + (p.x - 0.5) * scaleX
    const y = scaleY === 1 ? p.y : 0.5 + (p.y - 0.5) * scaleY
    if (x < 0 || x > 1 || y < 0 || y > 1) clipped++
    return { x: unit(x), y: unit(y), t: p.t }
  })
  return { points: projected, clipped }
}

const firstVisual = (media: Studio['media']) => media.find((m) => m.kind !== 'audio')

export function moveSize(media: Studio['media']) {
  const first = firstVisual(media)
  const portrait = first && first.width < first.height
  return { width: portrait ? 480 : 832, height: portrait ? 832 : 480, duration: 81 / 16, fps: 16 }
}

export function studioSize({ spec, media }: Studio): { width: number; height: number; duration?: number; fps?: number } {
  if (spec.kind === 'move') return moveSize(media)
  const first = (spec.kind === 'colorize' ? media[2] : undefined) ?? firstVisual(media)
  const width = first?.width ?? 832,
    height = first?.height ?? 480
  const seconds = (m?: StudioMedia) => Math.max(1, Math.min(60, m?.duration ?? 1))
  if (spec.kind === 'model3d') return { width: 768, height: 768 }
  if (spec.kind === 'scene3d')
    return { width: spec.width, height: spec.height, ...(spec.output === 'video' && { duration: spec.seconds, fps: spec.fps }) }
  if (spec.kind === 'tryon') return { width: 576, height: 864 }
  if (spec.kind === 'voice') return { width: 1024, height: 256 }
  if (spec.kind === 'separate' || spec.kind === 'align') return { width: 1024, height: 256, duration: seconds(media[0]) }
  if (spec.kind === 'retarget')
    return {
      width: width >= height ? 832 : 480,
      height: width >= height ? 480 : 832,
      duration: Math.round(seconds(media[1]) * 16) / 16,
      fps: 16,
    }
  const clip = spec.kind === 'direct' || spec.kind === 'reference'
  const step = clip || spec.kind === 'annotate' ? 32 : spec.kind === 'fusion' ? 16 : 1
  const factor = Math.min(1, (clip ? 832 : spec.kind === 'fusion' ? 1024 : spec.kind === 'spatial' ? 960 : 4096) / Math.max(width, height))
  const side = (n: number) => Math.max(64, step * Math.round((n * factor) / step))
  const size = { width: side(width), height: side(height) }
  if (clip) return { ...size, fps: 24, duration: spec.kind === 'direct' ? Math.max(1, directorFrames(spec) / 24) : spec.seconds }
  if (spec.kind === 'spatial') return { ...size, fps: 24, duration: spec.seconds }
  if (spec.kind === 'videoEdit' || spec.kind === 'remake') return { ...size, fps: 24, duration: seconds(first) }
  if (spec.kind === 'tween') return { ...size, fps: spec.fps, duration: Math.max(1, (spec.count + 2) / spec.fps) }
  const video = spec.kind === 'portrait' ? media[1] : first?.kind === 'video' ? first : undefined
  return video
    ? { ...size, duration: Math.max(1, Math.min(60, video.duration ?? 1)), fps: Math.max(1, Math.min(60, Math.round(video.fps ?? 24))) }
    : size
}

/** Recipe controls round frame rates, clamp duration to 1–60 s and limit canvas dimensions. A recording must not be retimed to those controls. */
export function studioNativeSize(studio: Studio): ReturnType<typeof studioSize> {
  const { spec, media } = studio
  const source = media[0]
  const { kind } = spec
  if (source && (kind === 'ink' || kind === 'manga' || kind === 'vector')) return { width: source.width, height: source.height }
  if (source && (kind === 'grade' || kind === 'pins' || kind === 'keyer' || kind === 'matte' || kind === 'clean' || kind === 'lip')) {
    return { width: source.width, height: source.height, ...(source.kind === 'video' && { duration: source.duration!, fps: source.fps! }) }
  }
  const size = studioSize(studio)
  if (source && (kind === 'align' || kind === 'separate' || kind === 'videoEdit' || kind === 'remake')) size.duration = source.duration!
  if (spec.kind === 'tween') size.duration = (spec.count + 2) / spec.fps
  if (spec.kind === 'direct') size.duration = directorFrames(spec) / 24
  return size
}

function videoIssue(m: StudioMedia) {
  if (m.kind !== 'video' || !m.duration || !m.fps) return '请选择时长和帧率已知的视频'
  if (m.duration > 60 || m.fps > 60) return '请先裁到 60 秒内、每秒不超过 60 帧'
  return null
}

function sameFrame(a: StudioMedia, b: Pick<StudioMedia, 'width' | 'height'>) {
  return a.width === b.width && a.height === b.height
}

export function maskIssue(clip: StudioMedia, mask: StudioMedia, exact = false) {
  if (!sameFrame(clip, mask)) return '蒙版宽高应与视频一致'
  if (mask.kind === 'image') return null
  if (mask.kind !== 'video' || !mask.fps || !mask.duration || !clip.fps || !clip.duration) return '请选择静态图片或逐帧蒙版视频'
  const tolerance = exact ? Math.max(0.001, clip.fps * 0.0001) : 0.01
  if (
    Math.abs(clip.fps - mask.fps) > tolerance ||
    Math.abs(clip.duration - mask.duration) > 0.5 / clip.fps ||
    (exact && Math.round(clip.duration * clip.fps) !== Math.round(mask.duration * mask.fps))
  )
    return '蒙版视频应与原片逐帧对齐'
  return null
}

/** ffprobe reports seconds to six decimals. The end of a fractional frame still needs a mask. */
export const editFrames = (duration: number, conform = false) =>
  conform ? Math.ceil((duration - 0.000001) * 24) : Math.round(duration * 24)

/** Native H3 uses a fixed temporal grid; changing a clip to fit it is an explicit choice. */
function editIssue({ spec, media }: Studio) {
  if (spec.kind !== 'videoEdit' && spec.kind !== 'remake') return null
  const first = media[0]!
  const invalid = videoIssue(first)
  if (invalid) return invalid
  const { width, height } = first
  const seconds = first.duration!
  const frames = editFrames(seconds, spec.conform)
  if (Math.min(width, height) < 64 || Math.max(width, height) > 4096) return '视频宽高需在 64 到 4096 像素之间'
  if (frames > 651 || frames < 1) return '请先裁到 27.125 秒以内，且至少保留一帧'
  if (!spec.conform && (width % 32 || height % 32 || first.fps !== 24 || frames < 5 || (frames - 5) % 17 !== 0))
    return '原片需要 24 帧/秒、宽高为 32 的倍数、总帧数为 17 的倍数加 5；可选择适配规格'
  if (spec.kind === 'remake') {
    if (media.length !== spec.frames.length + 1 || media.slice(1).some((m) => m.kind !== 'image' || !sameFrame(first, m)))
      return '每个关键帧都需要一张与原片同尺寸的修改图'
    if (spec.frames.some((n, i) => n >= frames || (i > 0 && n <= spec.frames[i - 1]!))) return '关键帧需按时间先后排列，不能重复或超出原片'
    return null
  }
  if (spec.mode === 'dub') {
    if (media.length !== 1) return '重建声音不使用蒙版，请移除蒙版'
    const span = spec.lock
    if (span && (span[0] >= span[1] || span[1] > seconds || span[1] - span[0] >= seconds))
      return '请在原片中选取一段要保留的对白，不可锁定整段'
    return null
  }
  if (spec.lock) return '只有重建声音时才能锁定对白'
  if (media.length !== 2) return '请添加静态或逐帧蒙版'
  return maskIssue(first, media[1]!)
}

function pinIssue(spec: Extract<StudioSpec, { kind: 'pins' }>, media: StudioMedia[]) {
  const { points, mode } = spec
  if (new Set(points.map(({ x, y }) => `${x}:${y}`)).size !== points.length) return '请在第一帧选择不同的追踪点'
  if (mode === 'points') return media.length === 1 ? null : '仅追踪点时请移除贴图'
  if (media.length !== 2 || media[1]!.kind !== 'image') return '请选择一张贴图'
  if (mode === 'stamp') return points.length === 1 ? null : '贴纸需要一个追踪点'
  if (points.length !== 4) return '请从左上角开始，顺时针选择平面的四个角'
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % 4]!,
      c = points[(i + 2) % 4]!
    if ((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x) <= 0) return '请顺时针选择不交叉、不凹陷的四边形'
  }
  return null
}

/** Runs, approvals and the inspector use the same validation. A saved operation never falls through to text-only generation. */
export function studioProblem(studio: Studio, tool: StudioTool, output: 'image' | 'video' | 'audio'): string | null {
  const { spec, media } = studio
  if (spec.kind !== tool.kind) return `当前模型不支持「${studioTitle[spec.kind]}」，请重新选择本机模型`
  if (!media.length && spec.kind !== 'voice') return '请选择素材'
  if (tool.maxInputs && media.length > tool.maxInputs) return `最多使用 ${tool.maxInputs} 份素材`
  const checked = studioSchema.safeParse(cleanStudioMedia(studio))
  if (!checked.success)
    return spec.kind === 'scene3d'
      ? (checked.error.issues[0]?.message ?? '请检查场景参数')
      : `请检查${studioTitle[spec.kind]}的素材、数量或参数范围`
  if (studioOutput(studio) !== output) return '输出类型与创作工具不符，请重新保存创作设置'
  if (spec.kind === 'voice') return null
  const first = media[0]!
  if (!studioAccepts(tool, first)) return spec.kind === 'track' ? '请添加要追踪的视频' : `「${studioTitle[spec.kind]}」不支持这种原始素材`
  for (const [i, m] of media.entries()) {
    if (m.kind !== 'image' && !m.duration) return `素材 ${i + 1} 缺少时长，请重新导入`
    if (m.kind === 'audio' && m.asset.endsWith('.mp4')) return '声音参考仅支持 WAV、MP3，请先转换音频格式'
    if (m.kind === 'audio' && !tool.audio) return '本机模型缺少音频参考组件，请先安装或移除声音'
    if (m.kind === 'video' && spec.kind === 'reference' && !tool.video) return '本机模型缺少视频参考组件，请先安装或移除视频'
  }
  const images = media.filter((m) => m.kind === 'image').length
  if (['ink', 'pins', 'vector', 'grade', 'tryon', 'matte', 'clean', 'manga', 'tween', 'keyer'].includes(spec.kind)) {
    for (const m of media) {
      if (m.kind === 'video') {
        const problem = videoIssue(m)
        if (problem) return problem
        if (m.fps! < 1 || Math.min(m.width, m.height) < 64 || Math.max(m.width, m.height) > 4096)
          return '请使用每秒 1–60 帧、宽高各 64–4096 像素的视频'
      } else if (m.kind === 'image' && (Math.max(m.width, m.height) > 8192 || m.width * m.height > 4096 ** 2))
        return '图片长边不能超过 8192 像素，总像素不能超过 4096 × 4096'
    }
  }
  switch (spec.kind) {
    case 'model3d':
      if (media.length !== 1 || first.kind !== 'image') return '请使用一张主体清晰的图片建模'
      if (tool.reconstruction) {
        if (spec.resolution !== 1024 || spec.texture < 1024 || spec.background !== 'remove')
          return '此模型需要 1024 网格、1024 或 2048 像素贴图和自动去背景'
      } else if (spec.resolution === 1024) return '此模型只支持 96、128、192 或 256 网格，请重新选择建模精度'
      return Math.min(first.width, first.height) < 32 ||
        Math.max(first.width, first.height) > 8192 ||
        first.width * first.height > 4096 ** 2
        ? '建模需要宽高各 32–8192 像素且总像素不超过 4096 × 4096 的图片'
        : null
    case 'scene3d':
      return sceneProblem(spec, media)
    case 'ink':
      return images === media.length && images <= 12 ? null : '请添加 1–12 张插画'
    case 'vector':
      if (spec.art && !sameFrame(first, spec.art)) return '矢量画板大小与原图不一致，请重新矢量化'
      return media.length === 1 ? null : '矢量化一次只处理一张图'
    case 'pins':
      return pinIssue(spec, media)
    case 'align':
      if (media.length !== 1 || first.duration! > 300) return '请选择一段不超过 5 分钟的录音或视频'
      return null
    case 'grade':
      if (spec.lut) return media.length === 1 ? null : '使用已存调色表时请移除参考图'
      return media.length === 2 && media[1]!.kind === 'image' ? null : '请添加一张色调参考图或选择已存调色表'
    case 'tryon':
      return media.length === 2 && images === 2 ? null : '请分别选择一张人物照和一张服装照'
    case 'manga': {
      const count = media.length - spec.names.length
      if (count < 1 || count > 12 || images !== media.length) return '请先添加 1–12 页漫画，再为每个角色选择一张样图'
      if (media.some((m) => Math.min(m.width, m.height) < 10)) return '漫画页和人物样照的宽高不能少于 10 像素'
      if (new Set(spec.names.map((name) => name.trim())).size !== spec.names.length) return '不同角色请使用不同的名字'
      return null
    }
    case 'tween':
      if (media.length !== 2 || images !== 2 || !sameFrame(first, media[1]!)) return '请添加两张同尺寸的起止线稿'
      if (Math.min(first.width, first.height) < 64 || Math.max(first.width, first.height) > 4096) return '线稿宽高需在 64–4096 像素之间'
      return null
    case 'matte':
      if (media.length !== (spec.background === 'image' ? 3 : 2) || (media[2] && media[2].kind !== 'image'))
        return '需要原片和首帧蒙版，图片背景模式还需一张背景图'
      if (media[1]!.kind === 'audio' || !sameFrame(first, media[1]!)) return '首帧蒙版需要与视频同尺寸'
      return null
    case 'clean':
      if (Math.round(first.duration! * first.fps!) < 2) return '视频消除需要至少两帧画面'
      return media.length === 2 ? maskIssue(first, media[1]!, true) : '请添加一份静态或逐帧消除蒙版'
    case 'keyer':
      if (spec.hint === 'none') return media.length === 1 ? null : '无提示模式不需要蒙版'
      if (media.length !== 2 || media[1]!.kind !== spec.hint) return '请选择与提示模式相符的蒙版'
      return maskIssue(first, media[1]!)
    case 'videoEdit':
    case 'remake':
      return editIssue(studio)
    case 'separate': {
      const span = first.duration!
      if (span > 60) return '请先将要分离的片段裁到 60 秒内'
      if (spec.anchors.some((a) => a.start >= a.end || a.end > span)) return '每个声音标记都应在录音范围内且开始早于结束'
      if (spec.visual === 'none') return media.length === 1 ? null : '未启用画面引导，请移除多余的素材'
      if (first.kind !== 'video' || media.length !== 2 || media[1]!.kind !== spec.visual) return '画面引导需要原视频及对应的黑白蒙版'
      return videoIssue(first) ?? maskIssue(first, media[1]!)
    }
    case 'colorize':
      if (media.length < 3 || media.length > 14 || images !== media.length) return '需要上色参考、对应线稿和 1–12 张目标线稿'
      if (!sameFrame(first, media[1]!)) return '参考图需要与它的线稿同尺寸'
      if (media.some((m) => Math.max(m.width, m.height) > 8192 || m.width * m.height > 4096 ** 2))
        return '每张图长边不能超过 8192 像素，总像素不能超过 4096 × 4096'
      if (spec.corrections.some((c) => c.index >= media.length - 2)) return '修正点对应的线稿不存在'
      break
    case 'fusion':
      if (images !== media.length || spec.roles.length !== images) return '每张参考图都需要指定用途，最多 4 张'
      break
    case 'spatial':
      if (images !== media.length || images < 2 || images > 12) return '请添加同一场景的 2–12 张不同视角照片'
      if (new Set(media.map((m) => m.asset)).size !== images) return '重复的照片不能提供额外视角'
      if (media.some(({ width: w, height: h }) => Math.min(w, h) < 64 || Math.max(w, h) > 8192 || Math.max(w, h) > 4 * Math.min(w, h)))
        return '照片宽高需在 64–8192 像素之间，长宽比不超过 4:1'
      if (media.some((m) => Math.abs((m.width * first.height) / (m.height * first.width) - 1) > 0.02))
        return '请使用宽高比相近的照片，差异不能超过 2%'
      break
    case 'retarget':
      if (media.length !== 2 || media[1]!.kind !== 'video' || (media[1]!.duration ?? 0) < 1) return '请添加一段至少 1 秒的全身动作视频'
      return videoIssue(media[1]!)
    case 'lip':
      if (media.length !== 2 || media[1]!.kind !== 'audio') return '请为视频添加一条配音音轨'
      if (!first.fps || first.fps < 1) return '口型视频帧率需在 1–60 帧/秒之间'
      if ((spec.face[2] - spec.face[0]) * first.width < 64 || (spec.face[3] - spec.face[1]) * first.height < 64)
        return '人脸框的宽和高应至少为 64 像素'
      if (Math.min(first.duration!, media[1]!.duration! + spec.offset) - Math.max(0, spec.offset) < 1 / first.fps)
        return '偏移后需要至少一帧配音与视频重叠'
      return videoIssue(first)
    case 'retype':
    case 'ocr':
      if (spec.kind === 'retype' && !spec.verify && spec.repairs) return '关闭复检时请将自动修复次数设为 0'
      if (media.length !== 1) return '此工具只接收一张原图'
      if (Math.min(first.width, first.height) < 64 || Math.max(first.width, first.height) > 4096)
        return '文字工具需要宽高在 64–4096 像素之间的原图'
      break
    case 'concept':
      if (!/^[ -~]+$/u.test(spec.query) || !/[a-z]/iu.test(spec.query)) return '请使用简短的英文选区词，如 red car；也可交给小派翻译'
      if (media.length !== 1) return '此工具只接收一张原图'
      break
    case 'annotate': {
      if (media.length > 10 || media.length !== images) return '批注仅支持原图和最多 9 张参考图'
      const seen = new Set<string>()
      for (const m of spec.marks) {
        if (m.shape === 'arrow' && spec.mode === 'strict') return '严格保留区域外像素时请用圈或笔刷，箭头只适用于引导'
        if (m.reference !== undefined && m.reference >= images) return '批注引用的图片已移除，请重新选择'
        if (seen.has(m.color.toUpperCase())) return '请为每个批注选择不同的颜色'
        seen.add(m.color.toUpperCase())
      }
      break
    }
    case 'direct': {
      if (
        images !== spec.segments.length + 1 ||
        media.length !== images + Number(!!spec.audio) ||
        (spec.audio && media.at(-1)?.kind !== 'audio')
      )
        return '每两个相邻关键帧之间需要一段动作，音频需放在最后'
      if (directorFrames(spec) > 60 * 24) return '合计时长不能超过 60 秒，请减少镜头或缩短分段'
      break
    }
    case 'reference': {
      const videos = media.filter((m) => m.kind === 'video').length
      if (images > 9 || videos > 3 || media.length - images - videos > 3) return '最多 9 张图片、3 段视频和 3 段音频'
      for (const [i, m] of media.entries()) {
        if (m.kind !== (i < images ? 'image' : i < images + videos ? 'video' : 'audio')) return '参考素材请按图片、视频、声音排序'
        if (m.kind !== 'audio' && Math.max(m.width, m.height) > 4 * Math.min(m.width, m.height))
          return '参考图和视频的长边不能超过短边的 4 倍'
        if (m.kind === 'video' && Math.round(m.duration! * 24) < 13) return '参考视频需至少 13 帧（按 24 帧/秒）'
      }
      let previous = 0
      for (const shot of spec.shots) {
        if (shot.start < previous || shot.end <= shot.start || shot.end > spec.seconds) return '镜头时间不能重叠或超过片长'
        if (shot.speaker !== undefined && (!shot.dialogue || shot.speaker >= images)) return '请为发言角色选择图片并填写台词'
        previous = shot.end
      }
      break
    }
    case 'track': {
      if (media.length !== 1 || !first.fps) return '请选择可读取帧率的单个视频'
      if (first.duration! > 60 || first.fps > 60) return '请先裁到 60 秒内、每秒不超过 60 帧'
      if (spec.points[0]?.frame !== 0 || !spec.points[0].positive) return '请先在第一帧点选追踪目标'
      if (spec.effect === 'caption' && !spec.caption?.trim()) return '请输入要跟随目标的文字'
      if (spec.effect !== 'caption' && spec.caption !== undefined) return '请先选择跟随文字效果'
      const frames = Math.max(1, Math.round(first.duration! * first.fps))
      if (spec.points.some((p) => p.frame >= frames)) return '修正点超出视频范围'
      break
    }
    case 'relight':
      if (images !== media.length || images !== (spec.mode === 'light' ? 1 : 2)) return '灯光模式只用一张前景图，背景模式需再选一张背景图'
      break
    case 'portrait': {
      if (media.length !== (spec.driverFace ? 2 : 1) || (media[1] && media[1].kind !== 'video'))
        return '请为驱动视频标记人脸范围，或移除视频'
      if (media[1] && (!media[1].fps || media[1].duration! > 60 || media[1].fps > 60))
        return '请使用帧率已知、60 秒内且不超过每秒 60 帧的驱动视频'
      break
    }
    case 'move':
    case 'layerd':
    case 'layered':
      if (media.length !== 1) return '此工具只接收一张原图'
  }
  return null
}

/** Translate indexed controls once, before review and execution. No asset identity is put in prompts. */
export function studioInstructions({ spec, media }: Studio, prompt: string): { spec: StudioSpec; prompt: string } {
  if (spec.kind === 'fusion') return { spec, prompt: [...spec.roles.map((role, i) => `Image ${i + 1}: ${role}`), prompt].join('\n') }
  if (spec.kind === 'direct') {
    const segments = spec.segments.map((part) => {
      const words = [prompt.trim(), part.prompt].filter(Boolean).join('\n')
      return { ...part, prompt: spec.audio && !words.includes('<Audio 1>') ? words + '\nUse <Audio 1> as the reference voice.' : words }
    })
    return { spec: { ...spec, segments }, prompt: segments[0]!.prompt }
  }
  if (spec.kind === 'annotate') {
    const shape = { circle: '圈内', arrow: '箭头指向处', brush: '涂抹处' }
    const marks = spec.marks.map(
      (m) => m.color + ' ' + shape[m.shape] + (m.reference ? '（参考图 ' + (m.reference + 1) + '）' : '') + '：' + m.text,
    )
    return { spec, prompt: [prompt, '编辑图 1，彩色标记只用于指示位置，成图中移除所有标记。', ...marks].filter(Boolean).join('\n') }
  }
  if (spec.kind !== 'reference') return { spec, prompt }
  const counts = { image: 0, video: 0, audio: 0 }
  const definitions = media.map(({ kind }, i) => {
    const n = ++counts[kind]
    const ref = kind === 'image' ? `<Subject ${n}> from <Picture ${n}>` : kind === 'video' ? `<Video ${n}>` : `<Audio ${n}>`
    return ref + ': ' + spec.subjects.find((s) => s.index === i)!.role
  })
  const shots = spec.shots.map(({ start, end, camera, action, speaker, dialogue }, i) => {
    const actor = speaker === undefined ? 'Voice-over' : `<Subject ${speaker + 1}> (S${speaker + 1})`
    return `[Shot ${i + 1}] ${start}–${end}s. Camera: ${camera}. ${action}${dialogue ? ' ' + actor + ' <d>' + dialogue + '</d>' : ''}`
  })
  const audio = definitions.slice(definitions.length - counts.audio)
  return {
    spec,
    prompt: [
      'subject_definitions:',
      ...definitions,
      'summary:',
      prompt,
      'retention_analysis:',
      ...definitions,
      'detailed_description:',
      ...shots,
      'overall_soundscape:',
      ...audio,
      'Match the action and dialogue of each shot.',
      'non_diegetic_music: None.',
    ].join('\n'),
  }
}
export function studioSummary({ spec, media }: Studio): string {
  const title = studioTitle[spec.kind]
  switch (spec.kind) {
    case 'model3d':
      return `${title} · 网格 ${spec.resolution} · ${spec.texture ? `${spec.texture} 像素${spec.resolution === 1024 ? ' PBR ' : ''}贴图` : '顶点色'}`
    case 'scene3d': {
      const rig = spec.objects.find((o) => o.rig)?.rig
      return `${title} · ${spec.objects.length} 个物体 · ${spec.lights.length} 盏灯${rig ? (rig.motion !== undefined ? ' · 动作迁移' : ' · 骨骼绑定') : ''} · ${spec.width}×${spec.height} · ${spec.output === 'video' ? `${spec.seconds} 秒 · ${spec.fps} 帧/秒` : `第 ${spec.frame + 1} 帧`}`
    }
    case 'ink':
      return `${title} · ${spec.style ? '细节' : '轮廓'} · ${media.length} 张`
    case 'vector':
      return `${title} · ${spec.art ? `${spec.art.paths.length} 条路径` : '提取路径'}`
    case 'pins':
      return `${title} · ${spec.points.length} 个点 · ${{ points: '轨迹', stamp: '贴纸', surface: '透视贴图' }[spec.mode]}`
    case 'align':
      return `${title} · ${spec.language} · ${spec.transcript.length} 字符`
    case 'voice':
      return `${title} · ${spec.language} · ${spec.description.length} 字符描述`
    case 'grade':
      return `${title} · ${spec.lut ? '复用调色表' : '参考图'} · ${+(spec.strength * 100).toFixed(1)}%`
    case 'tryon':
      return `${title} · ${{ tops: '上装', bottoms: '下装', 'one-pieces': '连体装' }[spec.category]} · ${spec.steps} 步`
    case 'matte':
      return `${title} · ${{ transparent: '透明', color: '纯色', image: '图片' }[spec.background]}背景`
    case 'clean':
      return `${title} · 窗口 ${spec.window} 帧 · ${Math.round(spec.scale * 100)}%`
    case 'keyer':
      return `${title} · ${{ none: '无提示', image: '首帧蒙版', video: '逐帧蒙版' }[spec.hint]}${spec.lowMemory ? ' · 低显存' : ''}`
    case 'manga':
      return `${title} · ${media.length - spec.names.length} 页 · ${spec.names.length} 个角色`
    case 'tween':
      return `${title} · ${spec.count} 张中间帧 · ${spec.fps} 帧/秒`
    case 'ocr':
      return `${title} · ${spec.expected ? '比对原文' : '识别文字'}`
    case 'retype':
      return `${title} · ${spec.edits.length} 处 · ${spec.verify ? `复检，最多再修 ${spec.repairs} 次` : '不复检'}`
    case 'concept':
      return `${title} · 最多 ${spec.limit} 个对象`
    case 'videoEdit':
      return `${title} · ${{ paint: '蒙版重绘', repair: '局部修复', dub: '重建声音' }[spec.mode]}${spec.lock ? ' · 锁定对白' : ''}${spec.conform ? ' · 适配规格' : ''}`
    case 'remake':
      return `${title} · ${spec.frames.length} 张修改图${spec.conform ? ' · 适配规格' : ''}`
    case 'separate':
      return `${title} · ${spec.anchors.length} 段标记${spec.visual === 'none' ? '' : ' · 画面引导'}`
    case 'colorize':
      return `${title} · ${media.length - 2} 张目标线稿${spec.propagate ? ' · 逐张传色' : ''}`
    case 'fusion':
      return `${title} · ${spec.roles.length} 份参考`
    case 'retarget':
      return `${title} · ${spec.steps} 步`
    case 'spatial':
      return `${title} · ${media.length} 个视角 · ${spec.seconds} 秒`
    case 'lip':
      return `${title} · 配音偏移 ${spec.offset} 秒`
    case 'annotate':
      return `${title} · ${spec.marks.length} 处 · ${spec.mode === 'strict' ? '区域外保留原像素' : '标记引导'}`
    case 'direct':
      return `${title} · ${spec.segments.length + 1} 张关键帧 · ${directorFrames(spec)} 帧${spec.audio ? ' · 有参考音频' : ''}`
    case 'reference':
      return `${title} · ${spec.shots.length} 镜头 · ${media.length} 份参考素材`
    case 'layerd':
    case 'layered':
      return `${title} · 目标 ${spec.layers} 层`
    case 'move':
      return `${title} · ${spec.tracks.length} 条原生路径`
    case 'track':
      return `${title} · ${{ mask: '蒙版', blur: '背景模糊', spotlight: '聚光', cutout: '透明抠像', blurSubject: '主体模糊', tintSubject: '主体调色', tintBackground: '背景调色', caption: '文字跟随' }[spec.effect]} · ${spec.points.length} 个点`
    case 'portrait':
      return `${title} · ${spec.driverFace ? '视频驱动' : '表情与角度'}`
    case 'relight':
      return `${title} · ${spec.mode === 'light' ? spec.color : '参考背景'}`
  }
}
