import { z } from 'zod'

/** Tools that operate on an ordered set of local media snapshots. No asset IDs or paths in the parameters. */
export const studioToolSchema = z.strictObject({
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
  ]),
  audio: z.literal(true).optional(),
  video: z.literal(true).optional(),
  maxInputs: z.int().min(1).max(15).optional(),
})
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
const box = z.tuple([unit, unit, unit, unit]).refine(([x, y, x2, y2]) => x2 > x && y2 > y, '人脸框需要有面积')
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

/** Only structured values, never local paths. Ordered auxiliary images or sounds travel as additional outputs. */
export const studioDataSchema = z.strictObject({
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
