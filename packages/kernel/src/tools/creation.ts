/** The same editable fields for a new picture, a variant and a change to an existing recipe. */
import type { ProjectDocument } from '@picreation/core'
import { z } from 'zod'
import type { BackendInfo } from '../shared/api'
import { creativePlan, type CreativePlan } from '../shared/creativePlan'
import { creativeInputs, placeOf, type Offering, type Recipe } from '../shared/image'
import { creationPatch, motionSchema, regionSchema, styleSchema } from '../shared/regions'
import { KernelError } from '../shared/rpc'
import { asked } from './asked'
import type { ToolContext } from './registry'
import { trackedPath, trackField } from './studioMedia'

const design = z.strictObject({
  regions: asked(
    '画面布局',
    z
      .array(regionSchema.refine((r) => r.label === 'text' || r.text === undefined, 'Only lettering takes text.'))
      .nullable()
      .optional()
      .describe(
        'Replace layout boxes. bbox is [left, top, right, bottom] from 0 to 1, origin top left. For lettering give exact text and describe its style in caption. Use palette only within this model’s per-region limit. Hidden boxes stay editable but do not run. [] or null clears.',
      ),
    { count: '个区域' },
  ),
  style: asked(
    '全图风格',
    styleSchema
      .extend({
        palette: asked('全图配色', styleSchema.shape.palette),
        background: asked('背景', styleSchema.shape.background),
        lighting: asked('光照', styleSchema.shape.lighting),
        aesthetics: asked('美学风格', styleSchema.shape.aesthetics),
        medium: asked('媒介', styleSchema.shape.medium),
        photo: asked('摄影', styleSchema.shape.photo),
      })
      .refine(
        (s) => Object.values(s).every((v) => typeof v !== 'string' || v.trim()),
        'Give nonempty style descriptions or clear style with null.',
      )
      .nullable()
      .optional()
      .describe(
        'Replace the whole visual style and/or global palette (#RRGGBB). Check style and palette support separately in find_models. null clears.',
      ),
  ),
  transparent: asked('透明背景', z.boolean().nullable().optional().describe('Make a transparent image. false or null clears.')),
  snapback: asked(
    '背景处理',
    z
      .enum(['on', 'off'])
      .nullable()
      .optional()
      .describe('In reference mode: on preserves the first reference background at its original size; off redraws it. null clears.'),
    { words: { on: '保留首张参考图背景', off: '整图重绘' } },
  ),
  motion: asked(
    '运动提示',
    z
      .strictObject({
        subject: asked('运动主体', motionSchema.shape.subject),
        points: asked('运动路径', z.union([motionSchema.shape.points, trackField]), { count: '个时间点' }),
      })
      .nullable()
      .optional()
      .describe(
        'Video prompt guidance, not exact tracking. Give a subject and 2–16 normalized x,y,t points with t increasing from 0 to 1, a tracking card handle or {card,pin,result?,firstFrame?,lastFrame?} from pins (samples at most 16). For native trajectories use edit_studio with move. null clears.',
      ),
  ),
})
export const creationFields = design.shape
type Changes = z.infer<typeof design>

export function motionCard({ motion }: Pick<Changes, 'motion'>): string | undefined {
  if (!motion || Array.isArray(motion.points)) return
  return typeof motion.points === 'string' ? motion.points : motion.points.card
}

/** Keep tool-only clear markers and all creative fields out of the top level of Recipe. */
export function splitCreation<T extends Changes>({ regions, style, transparent, snapback, motion, ...fields }: T) {
  return { changes: { regions, style, transparent, snapback, motion }, fields }
}

export function withCreation(recipe: Recipe, changes: Changes, ctx: ToolContext): Recipe {
  const { motion } = changes
  if (motion && !Array.isArray(motion.points))
    changes = { ...changes, motion: { subject: motion.subject, points: trackedPath(ctx, motion.points, 16).points } }
  const entries = Object.entries(changes).filter(([, value]) => value !== undefined)
  if (!entries.length) return recipe
  const patch = Object.fromEntries(entries.map(([key, value]) => [key, value ?? undefined]))
  const { creation } = creationPatch(recipe, patch)
  if (creation && Object.keys(creation).length) return { ...recipe, creation }
  const { creation: _cleared, ...rest } = recipe
  return rest
}

/** A page's catalog includes the person's running places; a single backend's catalog needs no choice. */
export const hasPlaces = (info: Offering): info is BackendInfo => 'runsOn' in info

export function planOf(doc: ProjectDocument, id: string, recipe: Recipe, info: Offering, backend?: string, drawing = false): CreativePlan {
  const place = backend ?? (hasPlaces(info) ? placeOf(info, recipe.model) : undefined)
  if (!place && hasPlaces(info) && info.models.some((m) => m.id === recipe.model))
    return { ...creativePlan(undefined, recipe, []), problem: 'No backend chosen: pass runsOn from find_models.' }
  const inputs = creativeInputs(doc, id, recipe, info)
  if (drawing) {
    const old = inputs.find((i) => i.role === 'control')
    const source = { role: 'control', width: recipe.width, height: recipe.height, editable: true }
    if (old) Object.assign(old, source)
    else inputs.push(source)
  }
  return creativePlan(info, recipe, inputs, place)
}

/** Reject intent explicitly requested now, not intent kept for a different model or input mode. A clear is always allowed. */
export function creationNote(doc: ProjectDocument, id: string, recipe: Recipe, info: Offering, changes: Changes, backend?: string): string {
  if (!recipe.creation) return ''
  const { tools, problem, inactive } = planOf(doc, id, recipe, info, backend)
  const { regions, style, snapback, transparent, motion } = changes
  const { palette, ...look } = style ?? {}
  const styleWords = Object.keys(look).length > 0
  if (regions?.length || palette?.length || styleWords || snapback || transparent || motion) {
    if (problem) throw new KernelError('invalid', `Cannot use these settings: ${problem}`)
    const unsupported = [
      regions?.length && !tools.layout && 'regions',
      regions?.some((r) => r.palette?.length) && !tools.layout?.palette && 'region palette',
      palette?.length && !tools.layout?.palette && 'global palette',
      styleWords && !tools.layout?.style && 'style',
      snapback && !tools.background && 'snapback',
      transparent && !tools.transparent && 'transparent',
      motion && !tools.motion && 'motion',
    ].filter(Boolean)
    if (unsupported.length)
      throw new KernelError(
        'invalid',
        `This model with these inputs does not take ${unsupported.join(', ')}. Check find_models or change the inputs.`,
      )
  }
  return `${inactive.length ? ` Saved but inactive: ${inactive.join(', ')}.` : ''}${problem ? ` Cannot run: ${problem}.` : ''}`
}
