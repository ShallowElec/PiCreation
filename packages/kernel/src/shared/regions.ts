/** The project owns editable designs. An engine only sees the active parts in its execution plan. */
import { creativeInputSchema } from '@picreation/plugin-api'
import { z } from 'zod'
import type { Recipe } from './image'
import { studioSchema } from './studio'

const input = creativeInputSchema.shape
export const styleSchema = input.style.unwrap()
export type LayoutStyle = z.infer<typeof styleSchema>
const draft = input.regions.unwrap().element.extend({ hidden: z.boolean().optional() })
export type Region = z.infer<typeof draft>

const unit = z.number().min(0).max(1)
export const motionSchema = z.strictObject({
  subject: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[^\p{Cc}]+$/u),
  points: z
    .array(z.strictObject({ x: unit, y: unit, t: unit }))
    .min(2)
    .max(16)
    .refine(
      (points) => points[0]?.t === 0 && points.at(-1)?.t === 1 && points.every(({ t }, i) => !i || points[i - 1]!.t < t),
      '时间从 0 开始，到 1 结束，各点须按时间先后排列',
    ),
})
export type Motion = z.infer<typeof motionSchema>

export const creationSchema = z.strictObject({
  studio: studioSchema.optional(),
  regions: z.array(draft).optional(),
  style: input.style,
  snapback: input.snapback,
  transparent: z.boolean().optional(),
  motion: motionSchema.optional(),
})
export type Creation = z.infer<typeof creationSchema>

function problem({ label, caption, text, bbox: [left, top, right, bottom] }: Region): string | null {
  if (left >= right || top >= bottom) return '没有面积'
  if (label === 'text' && !text?.trim()) return '还没有填写框内文字'
  return caption.trim() ? null : '还没有填写区域描述'
}

/** Plans from the assistant must be complete. In the editor a hidden box can still be an unfinished sketch. */
export const regionSchema = draft.refine((r) => !problem(r), 'Use a non-empty box and caption, and supply text for lettering.')

export function regionProblem(regions: readonly Region[]): string | null {
  for (const [i, region] of regions.entries()) {
    const issue = !region.hidden && problem(region)
    if (issue) return `区域 ${i + 1} ${issue}`
  }
  return null
}

export const regionsOf = (recipe: Recipe): Region[] => recipe.creation?.regions ?? []
/** The same reading order for OCR comparisons and per-box repairs, without revealing hidden drafts. */
export function letteringOf(recipe: Recipe): { box: Region['bbox']; text: string }[] {
  return regionsOf(recipe)
    .flatMap(({ label, hidden, bbox, text }) =>
      label === 'text' && !hidden && text?.trim() && bbox[2] > bbox[0] && bbox[3] > bbox[1] ? [{ box: bbox, text: text.trim() }] : [],
    )
    .sort((a, b) => a.box[1] - b.box[1] || a.box[0] - b.box[0])
}
export const styleOf = (recipe: Recipe): LayoutStyle => recipe.creation?.style ?? {}

/** An empty object explicitly clears the group on a saved card, just like the other recipe sets. */
export function creationPatch(recipe: Recipe, patch: Partial<Creation>): Pick<Recipe, 'creation'> {
  const creation = { ...recipe.creation, ...patch }
  if (!creation.regions?.length) delete creation.regions
  if (!creation.style || !Object.keys(creation.style).length) delete creation.style
  if (!creation.transparent) delete creation.transparent
  if (!creation.snapback) delete creation.snapback
  if (!creation.motion) delete creation.motion
  if (!creation.studio) delete creation.studio
  return { creation }
}

export const regionPatch = (recipe: Recipe, regions: Region[]) => creationPatch(recipe, { regions })
export const layoutPatch = (recipe: Recipe, regions: Region[], style: LayoutStyle) => creationPatch(recipe, { regions, style })
export const snapbackPatch = (recipe: Recipe, snapback: 'on' | 'off' | undefined) => creationPatch(recipe, { snapback })
