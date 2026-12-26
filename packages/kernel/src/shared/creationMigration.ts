/** Format 6 kept designs in otherwise ordinary plugin fields. Only storage and recovery boundaries interpret them. */
import { creativeInputSchema } from '@picreation/plugin-api'
import type { Recipe } from './image'
import { creationSchema, regionProblem } from './regions'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

const TELA = 'picreation.diffusion-servers'
const stored = [
  ['picreation.backend-moss', 'regions'],
  [TELA, 'style'],
  [TELA, 'snapback'],
  ['picreation.backend-ncnn', 'transparent'],
] as const
// Only a submitted request ever held boxes under the second id. Never take them from there in a recipe.
const reserved = [...stored, [TELA, 'regions']] as const

type Field = (typeof stored)[number][1]

/** Larger palettes were invalid in format 6. Going down, keep what fits rather than disabling the entire layout. */
function oldPalette(item: unknown, kind: '区域' | '全图', lose?: (what: string) => void): unknown {
  const limit = kind === '区域' ? 5 : 16
  if (!isObject(item) || !Array.isArray(item['palette']) || item['palette'].length <= limit) return item
  if (!lose) return undefined
  for (let i = limit; i < item['palette'].length; i++) lose(`个超出上限的${kind}颜色`)
  return { ...item, palette: item['palette'].slice(0, limit) }
}

function oldValue(key: Field, value: unknown, lose?: (what: string) => void): unknown {
  if (key === 'style') return oldPalette(value, '全图', lose)
  if (key !== 'regions' || !Array.isArray(value)) return value
  if (!lose) return value.every((box: unknown) => oldPalette(box, '区域') !== undefined) ? value : undefined
  return value.map((box: unknown) => oldPalette(box, '区域', lose))
}

/** Removes only the fields taken, not their siblings. A malformed plugin entry cannot be a bag of fields. */
function consume(plugins: Json, take?: (plugin: string, key: Field, value: unknown) => boolean): Json | undefined {
  let left = plugins
  for (const [plugin, key] of reserved) {
    const own = left[plugin]
    if (own === undefined) continue
    if (isObject(own) && (own[key] === undefined || take?.(plugin, key, own[key]) === false)) continue
    if (left === plugins) left = { ...plugins }
    const { [key]: _used, ...others } = isObject(own) ? own : {}
    if (Object.keys(others).length) left[plugin] = others
    else delete left[plugin]
  }
  return left === plugins || Object.keys(left).length ? left : undefined
}

/** A raw plugin patch or damaged old field is never an alternate way to pass a design to an engine. */
export function withoutLegacyDesign(plugins: Recipe['plugins']): Recipe['plugins'] {
  return plugins && (consume(plugins) as Recipe['plugins'])
}

function move(value: unknown, sent: boolean): unknown {
  if (!isObject(value) || !isObject(value['plugins'])) return value
  const original = value['plugins']
  let creation: Json | undefined
  const explicit = isObject(value['creation']) ? value['creation'] : {}
  const plugins = consume(original, (id, key, raw) => {
    if ((!sent && id === TELA && key === 'regions') || key in explicit || creation?.[key] !== undefined) return true
    const read = creationSchema.shape[key].safeParse(raw)
    // Keep damage recoverable on disk, never in a request. Other fields may still be sound.
    if (!read.success || oldValue(key, read.data) === undefined) return sent
    creation ??= { ...explicit }
    creation[key] = read.data
    return true
  })
  if (original === plugins) return value
  const { plugins: _old, ...rest } = value
  if (plugins) rest['plugins'] = plugins
  if (creation) rest['creation'] = creation
  return rest
}

/** Project recipes, recipe files, embedded pictures and the unversioned runs journal all used this shape. */
export const migrateCreation = (recipe: unknown): unknown => move(recipe, false)

/** Recovery fetches an existing order with the active values it was sent with, not the card's editable drafts. */
export function migrateSubmitted(request: unknown): unknown {
  const moved = move(request, true)
  if (!isObject(moved) || moved['creation'] === undefined) return moved
  const { creation, ...rest } = moved
  // Studio requests carry the submitted spec, not the project's {spec, media} snapshot. Never drop the spec and
  // reinterpret its inputs as an ordinary request, even when the journal is damaged.
  if (isObject(creation) && creation['studio'] !== undefined) {
    const input = creativeInputSchema.safeParse(creation)
    return input.success ? { ...rest, creation: input.data } : null
  }
  const read = creationSchema.safeParse(creation)
  if (!read.success) return rest
  const { regions, ...design } = read.data
  const visible = regions?.filter((r) => !r.hidden).map(({ hidden: _hidden, ...box }) => box)
  const input = creativeInputSchema.safeParse(visible?.length && !regionProblem(visible) ? { ...design, regions: visible } : design)
  return input.success && Object.keys(input.data).length ? { ...rest, creation: input.data } : rest
}

/** Format 7 → 6: put each setting back where that app read it, without disturbing other plugin settings. */
export function oldCreation(recipe: Json, lose: (what: string) => void): Json {
  if (recipe['creation'] === undefined) return recipe
  const { creation, ...rest } = recipe
  if (!isObject(creation)) {
    lose('组损坏的创作参数')
    return rest
  }
  if (creation['motion'] !== undefined) lose('组参数的运动路径')
  let plugins: Json | undefined
  for (const [plugin, key] of stored) {
    if (creation[key] === undefined) continue
    plugins ??= isObject(rest['plugins']) ? { ...rest['plugins'] } : {}
    const own = plugins[plugin]
    plugins[plugin] = { ...(isObject(own) ? own : {}), [key]: oldValue(key, creation[key], lose) }
  }
  if (plugins) rest['plugins'] = plugins
  return rest
}
