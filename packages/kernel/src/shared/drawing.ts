import { z } from 'zod'
import { PICTURE_ID } from './mediaId'

// COCO-18 in a frontal view, with standing offsets in hundredths of the figure's frame.
export const joints: [string, number, number][] = [
  ['鼻尖', 0, -38],
  ['颈部', 0, -28],
  ['右肩', -10, -27],
  ['右肘', -16, -12],
  ['右手腕', -20, 1],
  ['左肩', 10, -27],
  ['左肘', 16, -12],
  ['左手腕', 20, 1],
  ['右髋', -7, 2],
  ['右膝', -9, 22],
  ['右脚踝', -11, 43],
  ['左髋', 7, 2],
  ['左膝', 9, 22],
  ['左脚踝', 11, 43],
  ['右眼', -2, -40],
  ['左眼', 2, -40],
  ['右耳', -5, -38],
  ['左耳', 5, -38],
]
export const jointNames = joints.map(([name]) => name)

// The model reads limb colours by connection order, not by either endpoint.
export const limbs: [number, number][] = [
  [1, 2],
  [1, 5],
  [2, 3],
  [3, 4],
  [5, 6],
  [6, 7],
  [1, 8],
  [8, 9],
  [9, 10],
  [1, 11],
  [11, 12],
  [12, 13],
  [1, 0],
  [0, 14],
  [14, 16],
  [0, 15],
  [15, 17],
]
export const colors: string[] = [
  '#ff0000',
  '#ff5500',
  '#ffaa00',
  '#ffff00',
  '#aaff00',
  '#55ff00',
  '#00ff00',
  '#00ff55',
  '#00ffaa',
  '#00ffff',
  '#00aaff',
  '#0055ff',
  '#0000ff',
  '#5500ff',
  '#aa00ff',
  '#ff00ff',
  '#ff00aa',
  '#ff0055',
]
export const poseRadius = (width: number, height: number) => Math.max(1, Math.min(width, height) / 128)

export const MAX_STROKES = 512
export const MAX_POINTS = 16384
const unit = z.number().min(0).max(1)
const point = z.strictObject({ x: unit, y: unit })
const stroke = z.strictObject({
  points: z.array(point).min(1).max(MAX_POINTS),
  // A fraction of the shorter side, so a round brush stays round when the aspect ratio changes.
  diameter: unit.positive(),
  erase: z.boolean(),
})

// Bound work before parsing or copying any point arrays, including malformed project imports.
export const strokesSchema = z.preprocess((value, ctx) => {
  if (!Array.isArray(value)) return value
  let total = 0
  if (value.length <= MAX_STROKES) {
    for (const entry of value) {
      if (Array.isArray(entry?.points)) total += entry.points.length
      if (total > MAX_POINTS) break
    }
    if (total <= MAX_POINTS) return value
  }
  ctx.addIssue({ code: 'custom', message: `控制图最多支持 ${MAX_STROKES} 笔、共 ${MAX_POINTS} 个点` })
  return z.NEVER
}, z.array(stroke).max(MAX_STROKES))

export const peopleSchema = z.preprocess(
  (value, ctx) => {
    if (!Array.isArray(value) || (value.length <= 2 && value.every((p) => Array.isArray(p) && p.length === joints.length))) return value
    ctx.addIssue({ code: 'custom', message: '姿势需要 1 至 2 人，每人 18 个关节' })
    return z.NEVER
  },
  z.array(z.array(point).length(joints.length)).min(1).max(2),
)

/** Normalized control-map source. Only a processed, stroke-free PNG can be a base; tracing sheets are never project data. */
export const drawingSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('pose'), people: peopleSchema }),
  z
    .strictObject({
      kind: z.enum(['lineart', 'scribble']),
      strokes: strokesSchema,
      base: z.string().regex(PICTURE_ID).endsWith('.png').optional(),
    })
    .refine((d) => d.base || d.strokes.some((s) => !s.erase), { error: '控制图没有线稿或笔迹' }),
])
export type Drawing = z.infer<typeof drawingSchema>
