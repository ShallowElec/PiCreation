import { z } from 'zod'
import { model3dSchema, scene3dSchema } from './scene3d'

/** Tools that operate on an ordered set of local media snapshots. No asset IDs or paths in the parameters. */
export const studioToolSchema = z
  .strictObject({
    kind: z.enum([
      'annotate',
      'direct',
      'reference',
      'layerd',
      'layered',
      'track',
      'relight',
      'portrait',
      'move',
      'ocr',
      'retype',
      'concept',
      'videoEdit',
      'remake',
      'separate',
      'colorize',
      'fusion',
      'retarget',
      'spatial',
      'lip',
      'ink',
      'pins',
      'vector',
      'align',
      'voice',
      'grade',
      'tryon',
      'matte',
      'clean',
      'manga',
      'tween',
      'keyer',
      'model3d',
      'scene3d',
    ]),
    audio: z.literal(true).optional(),
    video: z.literal(true).optional(),
    maxInputs: z.int().min(1).max(15).optional(),
    reconstruction: z.enum(['trellis2', 'pixal3d']).optional(),
  })
  .refine((tool) => !tool.reconstruction || tool.kind === 'model3d')
export type StudioTool = z.infer<typeof studioToolSchema>
export type StudioKind = StudioTool['kind']
const unit = z.number().min(0).max(1)
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/)
const text = (limit: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(limit)
    .regex(/^[^\0]+$/u)
const point = z.strictObject({ x: unit, y: unit })
const box = z.tuple([unit, unit, unit, unit]).refine(([x, y, x2, y2]) => x2 > x && y2 > y, '选框需要有面积')
const degrees = z.number().min(-30).max(30)
const expression = z.number().min(-1).max(1)
export const trajectorySchema = z
  .array(point.extend({ t: unit }))
  .min(2)
  .max(256)
  .refine(
    (points) => points[0]?.t === 0 && points.at(-1)?.t === 1 && points.every((p, i) => !i || p.t > points[i - 1]!.t),
    '轨迹点需按时间从 0 排列到 1',
  )
const mark = z
  .strictObject({
    shape: z.enum(['circle', 'arrow', 'brush']),
    points: z.array(point).min(1).max(1024),
    color,
    diameter: z.number().min(0.001).max(0.3),
    text: text(500),
    reference: z.int().min(1).max(9).optional(),
  })
  .refine(({ shape, points }) => {
    if (shape === 'brush') return true
    const [a, b] = points
    if (points.length !== 2 || !a || !b) return false
    return shape === 'circle' ? a.x !== b.x && a.y !== b.y : a.x !== b.x || a.y !== b.y
  }, '请在图上画出范围或方向')
const index = z.int().min(0).max(14)
const shot = z.strictObject({
  start: z.number().min(0).max(14),
  end: z.number().positive().max(14),
  camera: text(240),
  action: text(1000),
  speaker: index.optional(),
  dialogue: text(500).optional(),
})
const line = (limit: number) => text(limit).regex(/^[^\p{Cc}]+$/u)
const time = z.number().min(0).max(60)
const pixelRadius = z.int().min(0).max(64)
const target = z.strictObject({ box, text: line(120) })
const anchor = z.strictObject({ start: time, end: time, positive: z.boolean() })
const correction = point.extend({ index: z.int().min(0).max(11), color })

// Restrict a generated drawing to geometry. There is no raw markup, transform, stylesheet, URL or font to interpret.
const coordinates = { M: 2, L: 2, Q: 4, C: 6, Z: 0 }
type PathNode = { op: keyof typeof coordinates; values: number[] }
const coordinate = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const drawingLimit = 96 * 1024
function scanPath(d: string, nodes?: PathNode[]): boolean {
  if (d.length > drawingLimit || !d.startsWith('M ')) return false
  const tokens = d.split(/\s+/u)
  for (let i = 0; i < tokens.length;) {
    const op = tokens[i++]!
    if (op !== 'M' && op !== 'L' && op !== 'Q' && op !== 'C' && op !== 'Z') return false
    const values = nodes ? ([] as number[]) : undefined
    for (let j = 0; j < coordinates[op]; j++) {
      const token = tokens[i++]
      if (!token || !coordinate.test(token)) return false
      const value = Number(token)
      if (!Number.isFinite(value) || Math.abs(value) > 65536) return false
      values?.push(value)
    }
    if (values) nodes!.push({ op, values })
  }
  return true
}

/** Absolute commands from a studio drawing, in display order. */
export function pathNodes(d: string): PathNode[] {
  const nodes: PathNode[] = []
  if (!scanPath(d, nodes)) throw new Error('矢量路径的指令或坐标无效')
  return nodes
}

const side = z.number().positive().max(8192)
const paint = z.union([color, z.literal('none')])
const path = z.strictObject({
  d: z
    .string()
    .min(1)
    .max(drawingLimit)
    .refine((d) => scanPath(d), '无效的矢量路径'),
  fill: paint,
  stroke: paint,
  weight: z.number().min(0).max(1024),
  opacity: unit,
  rule: z.enum(['evenodd', 'nonzero']),
})
const art = z.strictObject({
  width: side,
  height: side,
  paths: z
    .array(path)
    .min(1)
    .max(512)
    .refine((paths) => paths.reduce((sum, p) => sum + p.d.length, 0) <= drawingLimit, '矢量路径过长'),
})
// A 17^3 red-fastest cube of RGB uint16 little-endian samples, exactly 29,478 bytes before base64.
const lut = z
  .string()
  .length(39304)
  .regex(/^[A-Za-z0-9+/]+$/)
const word = z.strictObject({
  text: line(256),
  start: z.number().min(0).max(300),
  end: z.number().positive().max(300),
  uncertain: z.boolean().optional(),
})
const page = z
  .strictObject({
    panels: z.array(box).max(128),
    dialogue: z
      .array(
        z.strictObject({
          box,
          text: z
            .string()
            .max(1000)
            .regex(/^[^\0]*$/u),
          speaker: line(80).optional(),
          panel: z.int().nonnegative().optional(),
        }),
      )
      .max(128),
    characters: z.array(z.strictObject({ box, name: line(80).optional() })).max(128),
  })
  .refine((p) => p.dialogue.every((d) => d.panel === undefined || d.panel < p.panels.length), '对白没有对应的分格')

/** Only structured values, never local paths. Ordered auxiliary images or sounds travel as additional outputs. */
export const studioDataSchema = z.strictObject({
  art: art.optional(),
  lut: lut.optional(),
  pinFrames: z
    .array(
      z
        .array(z.tuple([unit, unit, z.boolean()]))
        .min(1)
        .max(8),
    )
    .min(1)
    .max(3600)
    .refine((frames) => frames.every((frame) => frame.length === frames[0]!.length), '每帧的追踪点数量应一致')
    .optional(),
  words: z
    .array(word)
    .min(1)
    .max(12000)
    .refine((words) => words.every((w, i) => w.start < w.end && (!i || w.start >= words[i - 1]!.end)), '请检查字词时码顺序和长度')
    .optional(),
  pages: z
    .array(page)
    .min(1)
    .max(12)
    .refine((pages) => pages.reduce((sum, p) => p.dialogue.reduce((n, d) => n + d.text.length, sum), 0) <= 65536, '漫画文字过长')
    .optional(),
  lines: z
    .array(z.strictObject({ box, text: line(512), score: unit }))
    .max(256)
    .optional(),
  passes: z.int().min(1).max(3).optional(),
  instances: z
    .array(z.strictObject({ box, score: unit }))
    .min(1)
    .max(12)
    .optional(),
  /** Row-major pixel intrinsics and world-to-camera extrinsics, one pair per source. */
  cameras: z
    .array(z.strictObject({ intrinsics: z.array(z.number()).length(9), extrinsics: z.array(z.number()).length(12) }))
    .min(2)
    .max(12)
    .optional(),
})
export type StudioData = z.infer<typeof studioDataSchema>

export const studioSpecSchema = z.discriminatedUnion('kind', [
  model3dSchema,
  scene3dSchema,
  z.strictObject({ kind: z.literal('ink'), style: z.union([z.literal(0), z.literal(1)]) }),
  z.strictObject({
    kind: z.literal('pins'),
    points: z.array(point).min(1).max(8),
    mode: z.enum(['points', 'stamp', 'surface']),
    size: z.number().min(0.01).max(1),
    opacity: z.number().min(0.01).max(1),
  }),
  z.strictObject({ kind: z.literal('vector'), art: art.optional() }),
  z.strictObject({
    kind: z.literal('align'),
    transcript: text(12000),
    language: z.enum(['zh', 'yue', 'en', 'fr', 'de', 'it', 'ja', 'ko', 'pt', 'ru', 'es']),
  }),
  z.strictObject({
    kind: z.literal('voice'),
    description: text(1000),
    language: z.enum(['zh', 'en', 'fr', 'de', 'it', 'ja', 'ko', 'pt', 'ru', 'es']),
  }),
  z.strictObject({ kind: z.literal('grade'), strength: unit, lut: lut.optional() }),
  z.strictObject({
    kind: z.literal('tryon'),
    category: z.enum(['tops', 'bottoms', 'one-pieces']),
    photo: z.enum(['flat-lay', 'model']),
    steps: z.int().min(20).max(50),
    free: z.boolean(),
  }),
  z.strictObject({ kind: z.literal('matte'), background: z.enum(['transparent', 'image', 'color']), color }),
  z.strictObject({ kind: z.literal('clean'), grow: pixelRadius, window: z.int().min(10).max(80), scale: z.number().min(0.1).max(1) }),
  z.strictObject({ kind: z.literal('manga'), names: z.array(line(80)).max(6), ocr: z.boolean() }),
  z.strictObject({ kind: z.literal('tween'), count: z.int().min(1).max(12), fps: z.int().min(1).max(30) }),
  z.strictObject({ kind: z.literal('keyer'), hint: z.enum(['none', 'image', 'video']), lowMemory: z.boolean() }),
  z.strictObject({ kind: z.literal('ocr'), expected: text(4096).optional() }),
  z.strictObject({ kind: z.literal('retype'), edits: z.array(target).min(1).max(12), verify: z.boolean(), repairs: z.int().min(0).max(2) }),
  z.strictObject({ kind: z.literal('concept'), query: line(120), threshold: unit, limit: z.int().min(1).max(12) }),
  z.strictObject({
    kind: z.literal('videoEdit'),
    mode: z.enum(['paint', 'repair', 'dub']),
    invert: z.boolean(),
    grow: pixelRadius,
    feather: pixelRadius,
    strength: z.number().min(0.01).max(1),
    lock: z.tuple([time, time]).optional(),
    conform: z.boolean().optional(),
  }),
  z.strictObject({ kind: z.literal('remake'), frames: z.array(z.int().min(0).max(1439)).min(1).max(2), conform: z.boolean().optional() }),
  z.strictObject({ kind: z.literal('separate'), anchors: z.array(anchor).max(32), visual: z.enum(['none', 'image', 'video']) }),
  z.strictObject({
    kind: z.literal('colorize'),
    closeGaps: z.boolean(),
    propagate: z.boolean(),
    corrections: z.array(correction).max(128),
  }),
  z.strictObject({ kind: z.literal('fusion'), roles: z.array(line(160)).min(1).max(4) }),
  z.strictObject({ kind: z.literal('retarget'), steps: z.int().min(1).max(60) }),
  z.strictObject({
    kind: z.literal('spatial'),
    path: z.enum(['push', 'orbit', 'slide']),
    amount: z.number().min(0.01).max(1),
    seconds: z.int().min(1).max(10),
  }),
  z.strictObject({ kind: z.literal('lip'), face: box, offset: z.number().min(-10).max(10) }),
  z.strictObject({ kind: z.literal('annotate'), mode: z.enum(['guide', 'strict']), marks: z.array(mark).min(1).max(12) }),
  z.strictObject({
    kind: z.literal('direct'),
    segments: z
      .array(
        z.strictObject({
          frames: z
            .int()
            .min(22)
            .max(345)
            .refine((n) => (n - 5) % 17 === 0, '这一段需要使用 17 的倍数加 5 帧'),
          prompt: text(2000),
        }),
      )
      .min(1)
      .max(11),
    audio: z.literal(true).optional(),
  }),
  z.strictObject({
    kind: z.literal('reference'),
    subjects: z
      .array(z.strictObject({ index, role: text(240) }))
      .min(1)
      .max(15),
    shots: z.array(shot).min(1).max(12),
    seconds: z.int().min(1).max(14),
  }),
  z.strictObject({ kind: z.literal('layerd'), layers: z.int().min(2).max(12) }),
  z.strictObject({ kind: z.literal('layered'), layers: z.int().min(2).max(8), resolution: z.union([z.literal(640), z.literal(1024)]) }),
  z.strictObject({
    kind: z.literal('track'),
    points: z
      .array(point.extend({ positive: z.boolean(), frame: z.int().min(0).max(1_000_000) }))
      .min(1)
      .max(64),
    effect: z.enum(['mask', 'blur', 'spotlight', 'cutout', 'blurSubject', 'tintSubject', 'tintBackground', 'caption']),
    amount: unit,
    color: color.optional(),
    caption: text(80)
      .regex(/^[^\p{Cc}]+$/u)
      .optional(),
  }),
  z.strictObject({
    kind: z.literal('relight'),
    x: unit,
    y: unit,
    color,
    strength: z.number().min(0.05).max(1),
    mode: z.enum(['light', 'background']),
  }),
  z.strictObject({
    kind: z.literal('portrait'),
    face: box,
    driverFace: box.optional(),
    yaw: degrees,
    pitch: degrees,
    roll: degrees,
    smile: expression,
    eyes: expression,
    mouth: expression,
    gazeX: expression.optional(),
    gazeY: expression.optional(),
    motion: z.number().min(0).max(2),
  }),
  z.strictObject({
    kind: z.literal('move'),
    tracks: z
      .array(z.strictObject({ name: text(120), points: trajectorySchema, radius: z.number().min(0).max(0.25) }))
      .min(1)
      .max(8),
    steps: z.int().min(1).max(60),
  }),
])
export type StudioSpec = z.infer<typeof studioSpecSchema>
