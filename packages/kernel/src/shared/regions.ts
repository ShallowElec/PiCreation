/** Boxes belong to a recipe, not a control image. Fractions keep them in place when the output size changes. */
import { z } from 'zod'
import type { Offering, Recipe } from './image'

const MOSS = 'picreation.backend-moss'
const position = z.number().min(0).max(1)
const draft = z.object({
  label: z.enum(['object', 'character', 'text']),
  caption: z.string(),
  text: z.string().optional(),
  bbox: z.tuple([position, position, position, position]),
  hidden: z.boolean().optional(),
})
export type Region = z.infer<typeof draft>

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

export function supportsRegions(info: Offering, recipe: Recipe, backend?: string): boolean {
  if (recipe.output !== 'image') return false
  const model = info.models.find((m) => m.id === recipe.model && (backend === undefined || m.backend === backend))
  return !!model && (model.capabilities ?? ('capabilities' in info ? info.capabilities : [])).includes('moss-layout')
}

const stored = z.array(draft)

/** A damaged import can still be opened to replace its layout. The backend refuses to run the damaged value. */
export function regionsOf(recipe: Recipe): Region[] {
  const raw = recipe.plugins?.[MOSS]?.['regions']
  return raw === undefined ? [] : (stored.safeParse(raw).data ?? [])
}

function withRegions(plugins: Recipe['plugins'], regions: Region[]) {
  if (regions.length) return { ...plugins, [MOSS]: { ...plugins?.[MOSS], regions } }
  const { [MOSS]: moss, ...others } = plugins ?? {}
  const { regions: _removed, ...rest } = moss ?? {}
  return Object.keys(rest).length ? { ...others, [MOSS]: rest } : others
}

export const regionPatch = (recipe: Recipe, regions: Region[]): Pick<Recipe, 'plugins'> => ({
  plugins: withRegions(recipe.plugins, regions),
})

/** The stored layout survives model changes. Neither inactive nor hidden boxes go to another engine or worker. */
export function visibleValues(plugins: Recipe['plugins'], info: Offering | undefined, recipe: Recipe, backend?: string): Recipe['plugins'] {
  const raw = plugins?.[MOSS]?.['regions']
  if (raw === undefined) return plugins
  if (!info || !supportsRegions(info, recipe, 'backends' in info ? backend : undefined)) return withRegions(plugins, [])
  const parsed = stored.safeParse(raw)
  if (!parsed.success) throw new Error('布局数据无效，请打开「布局」重新设置区域')
  return withRegions(
    plugins,
    parsed.data.filter((r) => !r.hidden),
  )
}
