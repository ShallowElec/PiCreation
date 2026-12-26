/** Boxes belong to a recipe, not a control image. Fractions keep them in place when the output size changes. */
import { z } from 'zod'
import type { Offering, Recipe } from './image'

const MOSS = 'picreation.backend-moss'
const TELA = 'picreation.diffusion-servers'
const NCNN = 'picreation.backend-ncnn'
const palette = z.array(z.string().regex(/^#[0-9A-F]{6}$/))
const style = z.object({
  palette: palette.max(16).optional(),
  background: z.string().optional(),
  lighting: z.string().optional(),
  aesthetics: z.string().optional(),
  medium: z.string().optional(),
  photo: z.string().optional(),
})
export type IdeogramStyle = z.infer<typeof style>
const position = z.number().min(0).max(1)
const draft = z.object({
  label: z.enum(['object', 'character', 'text']),
  caption: z.string(),
  text: z.string().optional(),
  bbox: z.tuple([position, position, position, position]),
  hidden: z.boolean().optional(),
  palette: palette.max(5).optional(),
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

function capabilities(info: Offering | undefined, recipe: Recipe, backend?: string) {
  if (!info || recipe.output !== 'image') return []
  const model = info.models.find((m) => m.id === recipe.model && (backend === undefined || m.backend === backend))
  return model ? (model.capabilities ?? ('capabilities' in info ? info.capabilities : [])) : []
}

export function supportsRegions(info: Offering, recipe: Recipe, backend?: string): boolean {
  const able = capabilities(info, recipe, backend)
  return able.includes('moss-layout') || able.includes('ideogram-layout')
}

const stored = z.array(draft)

/** A damaged import can still be opened to replace its layout. The backend refuses to run the damaged value. */
export function regionsOf(recipe: Recipe): Region[] {
  const raw = recipe.plugins?.[MOSS]?.['regions']
  return raw === undefined ? [] : (stored.safeParse(raw).data ?? [])
}

export function styleOf(recipe: Recipe): IdeogramStyle {
  const value = recipe.plugins?.[TELA]?.['style']
  return value === undefined ? {} : (style.safeParse(value).data ?? {})
}

type Values = NonNullable<Recipe['plugins']>

function setValue(plugins: Recipe['plugins'], plugin: string, key: string, value: Values[string][string] | undefined): Values {
  if (value !== undefined) return { ...plugins, [plugin]: { ...plugins?.[plugin], [key]: value } }
  if (plugins?.[plugin]?.[key] === undefined) return plugins ?? {}
  const { [plugin]: own, ...others } = plugins
  const { [key]: _removed, ...rest } = own!
  if (Object.keys(rest).length) others[plugin] = rest
  return others
}

export const regionPatch = (recipe: Recipe, regions: Region[]): Pick<Recipe, 'plugins'> => ({
  plugins: setValue(recipe.plugins, MOSS, 'regions', regions.length ? regions : undefined),
})

export function layoutPatch(recipe: Recipe, regions: Region[], next: IdeogramStyle): Pick<Recipe, 'plugins'> {
  return { plugins: setValue(regionPatch(recipe, regions).plugins, TELA, 'style', Object.keys(next).length ? next : undefined) }
}

export function snapbackPatch(recipe: Recipe, value: 'on' | 'off' | undefined): Pick<Recipe, 'plugins'> {
  return { plugins: setValue(recipe.plugins, TELA, 'snapback', value) }
}

/** A single saved layout can drive both models. Only active settings are part of a request or spending decision. */
export function visibleValues(
  plugins: Recipe['plugins'],
  info: Offering | undefined,
  recipe: Recipe,
  mode: 'generate' | 'reference' | 'redraw',
  backend?: string,
): Recipe['plugins'] {
  if (!plugins) return
  const raw = plugins[MOSS]?.['regions']
  const design = plugins[TELA]
  const transparent = plugins[NCNN]?.['transparent']
  if (raw === undefined && !design && transparent === undefined) return plugins
  const able = capabilities(info, recipe, backend)
  const ideogram = able.includes('ideogram-layout')
  const compose = ideogram && mode === 'generate'
  let values = plugins
  if (raw !== undefined || design?.['regions'] !== undefined) {
    // Regions are stored once under their original key; never accept a second, unfiltered set from an import.
    values = setValue(values, TELA, 'regions', undefined)
    values = setValue(values, MOSS, 'regions', undefined)
    if (raw !== undefined && (compose || able.includes('moss-layout'))) {
      const parsed = stored.safeParse(raw)
      if (!parsed.success) throw new Error('布局数据无效，请打开「布局」重新设置区域')
      const visible = parsed.data.filter((r) => !r.hidden)
      if (visible.length) {
        if (!compose) for (const region of visible) delete region.palette
        values = setValue(values, compose ? TELA : MOSS, 'regions', visible)
      }
    }
  }
  if (design?.['style'] !== undefined) {
    const parsed = compose ? style.safeParse(design['style']) : undefined
    if (parsed && !parsed.success) throw new Error('配色或风格无效，请打开「布局」重新设置')
    values = setValue(values, TELA, 'style', parsed?.data)
  }
  if (design?.['snapback'] !== undefined) {
    if (!ideogram || mode !== 'reference') values = setValue(values, TELA, 'snapback', undefined)
    else if (design['snapback'] !== 'on' && design['snapback'] !== 'off') throw new Error('请重新选择保留背景或整图重绘')
  }
  if (transparent !== undefined && (!able.includes('transparent-image') || transparent !== true)) {
    if (able.includes('transparent-image') && typeof transparent !== 'boolean') throw new Error('请重新设置透明背景')
    values = setValue(values, NCNN, 'transparent', undefined)
  }
  return values
}
