import { z } from 'zod'
import { changedLock, lockText } from './editCut'
import { adjustmentSchema, animationSchema, blendSchema, effectsSchema, presetSchema, retimeSchema, transitionSchema } from './effects'
import { cutSchema, firstTransition, shortBy, type Cut, type FilmClip } from './timeline'

const id = z.string().min(1).max(256)
const ids = z
  .array(id)
  .min(1)
  .max(500)
  .refine((items) => items.length === new Set(items).size, '选择中有重复片段')
export const styleOpSchema = z.discriminatedUnion('action', [
  z.strictObject({
    action: z.literal('set'),
    ids,
    effects: effectsSchema.optional(),
    blend: blendSchema.optional(),
    retime: retimeSchema.nullable().optional(),
    transition: transitionSchema.optional(),
    transitionFrames: z.int().min(0).max(10_000_000).optional(),
  }),
  z.strictObject({ action: z.literal('animate'), ids, animation: animationSchema.nullable() }),
  z.strictObject({ action: z.literal('adjust'), layer: adjustmentSchema }),
  z.strictObject({ action: z.literal('removeAdjustment'), id }),
  z.strictObject({ action: z.literal('preset'), name: presetSchema.shape.name, effects: presetSchema.shape.effects.nullable() }),
  z.strictObject({
    action: z.literal('copy'),
    ids,
    from: id,
    properties: z
      .array(z.enum(['effects', 'grade', 'transform', 'transition', 'retime', 'blend']))
      .min(1)
      .max(6),
  }),
])
export type StyleOp = z.infer<typeof styleOpSchema>

function edited(cut: Cut, op: StyleOp): Cut {
  if (op.action === 'adjust' || op.action === 'removeAdjustment') {
    const id = op.action === 'adjust' ? op.layer.id : op.id
    const layers = cut.adjustments ?? []
    const index = layers.findIndex((layer) => layer.id === id)
    if (op.action === 'adjust') return { ...cut, adjustments: index < 0 ? [...layers, op.layer] : layers.with(index, op.layer) }
    if (index < 0) throw new Error('调整图层已不存在')
    return { ...cut, adjustments: layers.toSpliced(index, 1) }
  }
  if (op.action === 'preset') {
    const presets = cut.effectPresets ?? []
    const index = presets.findIndex((preset) => preset.name === op.name)
    if (op.effects === null) {
      if (index < 0) throw new Error('效果预设已不存在')
      return { ...cut, effectPresets: presets.toSpliced(index, 1) }
    }
    const preset = { name: op.name, effects: op.effects }
    return { ...cut, effectPresets: index < 0 ? [...presets, preset] : presets.with(index, preset) }
  }
  const pending = new Set(op.ids)
  const requireAll = () => {
    if (pending.size) throw new Error('请选择仍在当前剪辑中的同类片段')
  }
  if (op.action === 'animate') {
    const captions = cut.captions.map((caption) => {
      if (!pending.delete(caption.id)) return caption
      const { animation: _, ...rest } = caption
      return op.animation ? { ...rest, animation: op.animation } : rest
    })
    requireAll()
    return { ...cut, captions }
  }
  const source =
    op.action === 'copy' ? (cut.clips.find((clip) => clip.id === op.from) ?? cut.overlays?.find((clip) => clip.id === op.from)) : undefined
  if (op.action === 'copy' && !source) throw new Error('找不到要复制属性的画面')
  const apply = <T extends FilmClip>(item: T): T => {
    if (!pending.delete(item.id)) return item
    const next = { ...item }
    if (op.action === 'copy' && source) {
      for (const key of op.properties) {
        if (key === 'transition') next.transitionFrames = source.transitionFrames
        if (source[key] === undefined) delete next[key]
        else Object.assign(next, { [key]: source[key] })
      }
    } else if (op.action === 'set') {
      if (op.effects?.length) next.effects = op.effects
      else if (op.effects) delete next.effects
      if (op.blend) next.blend = op.blend
      if (op.retime === null) delete next.retime
      else if (op.retime) next.retime = op.retime
      if (op.transition) next.transition = op.transition
      if (op.transitionFrames !== undefined) next.transitionFrames = op.transitionFrames
      else if (op.transition) next.transitionFrames = firstTransition(op.transition, next, cut.fps)
    }
    if (next.transition === 'cut' || next.transition === 'match') next.transitionFrames = 0
    if (next.blend && next.blend !== 'normal' && !('lane' in item)) throw new Error('混合模式需要叠加画面')
    if (next.retime !== item.retime) {
      if (next.retime && item.source?.kind !== 'video') throw new Error('变速需要视频素材')
      if (shortBy(next, cut.fps) > shortBy(item, cut.fps)) throw new Error('变速后原片长度不足，请先缩短片段或降低速度')
    }
    return next
  }
  const clips = cut.clips.map(apply)
  const overlays = cut.overlays?.map(apply)
  const sounds =
    pending.size &&
    op.action === 'set' &&
    op.retime !== undefined &&
    !op.effects &&
    !op.transition &&
    op.transitionFrames === undefined &&
    !op.blend
      ? cut.sounds.map((item) => {
          if (!pending.delete(item.id)) return item
          if (!item.source || op.retime?.freeze) throw new Error('分离的原声跟随画面变速；独立声音不能定格')
          const { retime: _, ...rest } = item
          const next = op.retime ? { ...rest, retime: op.retime } : rest
          const window = { ...item, inFrame: item.inFrame! }
          if (shortBy({ ...window, retime: op.retime ?? undefined }, cut.fps) > shortBy(window, cut.fps))
            throw new Error('变速后声音长度不足，请先缩短片段或降低速度')
          return next
        })
      : cut.sounds
  requireAll()
  return { ...cut, clips, sounds, ...(overlays && { overlays }) }
}

/** Validate the whole selection before any change reaches the live timeline. */
export function styleCut(cut: Cut, op: StyleOp): Cut {
  const next = edited(cut, op)
  const parsed = cutSchema.safeParse(next)
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? '效果参数无效')
  const track = changedLock(cut, next)
  if (track) throw new Error(lockText(track))
  return next
}
