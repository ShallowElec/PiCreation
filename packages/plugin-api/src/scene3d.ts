import { z } from 'zod'

const color = z.string().regex(/^#[\da-fA-F]{6}$/)
const unit = z.number().min(0).max(1)
const vector = (limit: number) => {
  const n = z.number().min(-limit).max(limit)
  return z.tuple([n, n, n])
}
const position = vector(20)
const source = z.int().min(1).max(12)
export const jointParents: readonly number[] = [-1, 0, 1, 2, 1, 4, 5, 1, 7, 8, 0, 10, 11, 12, 0, 14, 15, 16]

/** Empty joints select automatic fitting. Otherwise positions are in the upright, normalized object's local space. */
const rig = z.strictObject({
  joints: z
    .array(vector(3))
    .max(jointParents.length)
    .refine(
      (joints) =>
        !joints.length ||
        (joints.length === jointParents.length &&
          joints.every(([x, y, z], i) => {
            if (!i) return true
            const parent = joints[jointParents[i]!]!
            return Math.hypot(x - parent[0], y - parent[1], z - parent[2]) > 0.0001
          })),
      '每个关节需要与父关节分开',
    ),
  motion: source.optional(),
  strength: z.number().min(0).max(2),
  travel: z.boolean(),
  mirror: z.boolean(),
})
const item = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(60)
    .regex(/^[^\p{Cc}\p{Zl}\p{Zp}]+$/u),
  position,
  rotation: vector(360),
  scale: z.number().min(0.01).max(10),
  autoLevel: z.boolean().optional(),
  material: z
    .strictObject({
      color,
      // A missing channel retains its original factor and map. Zero is an explicit override.
      metalness: unit.optional(),
      roughness: unit.optional(),
      relief: z.number().min(0).max(2),
      texture: source.optional(),
      // Older texture edits replaced the entire surface, not just its base colour.
      replaceSurface: z.literal(true).optional(),
    })
    .refine((m) => !m.replaceSurface || (m.texture !== undefined && m.metalness !== undefined && m.roughness !== undefined)),
  rig: rig.optional(),
})
const side = z.int().min(128).max(1920).multipleOf(2)

export const model3dSchema = z.strictObject({
  kind: z.literal('model3d'),
  resolution: z.literal([96, 128, 192, 256, 1024]),
  texture: z.literal([0, 512, 1024, 2048]),
  fill: z.number().min(0.5).max(1),
  background: z.enum(['remove', 'alpha', 'keep']),
})

/** Positions are right-handed, Y up. The camera looks at the target and orbits it about world Y. */
export const scene3dSchema = z
  .strictObject({
    kind: z.literal('scene3d'),
    objects: z.array(item).min(1).max(6),
    camera: z
      .strictObject({ position, target: position, fov: z.number().min(10).max(100), orbit: z.number().min(-360).max(360) })
      .refine(({ position: p, target: t }) => Math.hypot(p[0] - t[0], p[2] - t[2]) > 0.0001, '请让相机避开目标正上方和正下方'),
    lights: z
      .array(
        z.strictObject({
          position: position.refine((v) => Math.hypot(...v) > 0.0001, '灯光方向不能为空'),
          color,
          power: z.number().min(0).max(20),
        }),
      )
      .max(3),
    ambient: z.number().min(0).max(3),
    background: color,
    floor: z.boolean(),
    width: side,
    height: side,
    output: z.enum(['image', 'video']),
    fps: z.int().min(1).max(30),
    seconds: z.int().min(1).max(12),
    frame: z.int().min(0).max(359),
  })
  .refine((s) => s.frame < s.seconds * s.fps, '当前帧超出渲染时长')
  .refine(({ objects }) => objects.filter((o) => o.rig).length <= 1, '一个场景只能新增一套角色绑定')
