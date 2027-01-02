import {
  type BackendCatalog,
  type Capability,
  creativeToolsSchema,
  type ModelChoice,
  type ModelField,
  type ModelStart,
  recipeFieldProblem,
  type SelectionWay,
  type StudioTool,
} from '@picreation/plugin-api'
import { QUALITY_LEVEL_IDS, unmappedTier } from '@picreation/plugin-api/quality'
import type { BackendModel } from './shared/api'
import { samplingControls } from './shared/image'

/** A catalog that offers nothing, saying why. */
export const nothing = (problem: string): BackendCatalog => ({
  ready: false,
  problem,
  models: [],
  capabilities: [],
  vaes: [],
  loras: [],
  samplers: [],
  schedulers: [],
  controls: [],
})

/**
 * Why model field `f` cannot be a recipe's beside `taken`, the ids of the fields before it, and `recipeFields`, those of
 * its plugin's recipe fields; undefined when it can.
 */
function fieldClash(f: ModelField, taken: ReadonlySet<string>, recipeFields: readonly string[]): string | undefined {
  // A plugin's host code is not held to the types, and the inspector labels the field's control with its title.
  if (typeof f.title !== 'string') return 'its title is not text'
  if (recipeFields.includes(f.id))
    return `a recipe field of the plugin has its id, and their values share recipe.plugins[<plugin>]: rename one`
  if (taken.has(f.id)) return 'another field of the model has its id: give each its own'
  return recipeFieldProblem(f.field)
}

/** What each way a model is shown a selection stands in for: a task it takes no mask for. */
const STANDS_FOR = { redraw: 'inpaint', extend: 'inpaint', erase: 'erase' } as const
type Shows = keyof typeof STANDS_FOR
const SHOWS = Object.keys(STANDS_FOR) as Shows[]

/** Why model `m` cannot be shown a selection as it says, naming the field; undefined when it can, or is shown none. */
function selectionProblem({ selection }: ModelChoice): string | undefined {
  for (const name of SHOWS) {
    // A plugin's host code is not held to the types.
    const way = selection?.[name] as Partial<Record<keyof SelectionWay, unknown>> | null | undefined
    if (way === undefined) continue
    if (way?.as !== 'fill' && way?.as !== 'outline') return `selection.${name}.as: write fill or outline`
    if (typeof way.colour !== 'string' || !/^#[0-9a-f]{6}$/i.test(way.colour)) return `selection.${name}.colour: write it as #rrggbb`
    if (typeof way.words !== 'string') return `selection.${name}.words: write a text`
  }
  return undefined
}

/** What to start from, as a plugin, a worker or a model's card may give it. */
export type SamplingSource = { [K in keyof ModelStart]?: unknown } | undefined

/**
 * `model` with what a new recipe of it starts from: of each setting the first value that `sources` give, best first, and
 * that it and the recipe can use, as a plugin or worker may report arbitrary data. The sampler and schedule are those of
 * the source whose steps are used: what suits 25 steps spoils the 4 that the card of a fast model states.
 */
export function withSampling(
  model: ModelChoice,
  catalog: Pick<BackendCatalog, 'samplers' | 'schedulers'>,
  sources: SamplingSource[],
): ModelChoice {
  if (sources.every((s) => s === undefined)) return model
  const { samplingDefaults: _, ...rest } = model
  const controls = samplingControls(model, catalog)
  const kept: ModelStart = {}
  let timed: SamplingSource
  for (const key of ['steps', 'cfg'] as const) {
    const range = controls[key]
    if (!range) continue
    for (const source of sources) {
      const value = source?.[key]
      if (typeof value !== 'number' || !Number.isFinite(value) || value < range.min || value > range.max) continue
      if (key === 'steps' && !Number.isInteger(value)) continue
      kept[key] = value
      if (key === 'steps') timed = source
      break
    }
  }
  const sampler = controls.sampler?.find((id) => id === timed?.sampler)
  const scheduler = controls.scheduler?.find((id) => id === timed?.scheduler)
  if (sampler && scheduler) Object.assign(kept, { sampler, scheduler })
  const negative = sources.map((s) => s?.negative).find((n) => typeof n === 'string' && n.length <= 500)
  // At CFG 1 the words to avoid are not read at all.
  if (
    typeof negative === 'string' &&
    controls.cfg &&
    (kept.cfg === undefined || kept.cfg > 1) &&
    model.takes?.includes('negative') !== false
  )
    kept.negative = negative
  const pixels = sources.map((s) => s?.pixels).find((n) => Number.isInteger(n) && Number(n) >= 64 ** 2 && Number(n) <= 4096 ** 2)
  if (typeof pixels === 'number' && !model.limits?.sizes?.length && model.takes?.includes('size') !== false) kept.pixels = pixels
  return Object.keys(kept).length ? { ...rest, samplingDefaults: kept } : rest
}

/** `m`, of a catalog whose models can do `all` unless they say, shown a selection only for what it cannot do itself. */
function doesItself(m: ModelChoice, all: Capability[]): ModelChoice {
  if (!m.selection) return m
  const selection = { ...m.selection }
  for (const name of SHOWS) if ((m.capabilities ?? all).includes(STANDS_FOR[name])) delete selection[name]
  return { ...m, selection }
}

/**
 * `catalog`, or, when one of its models has a tier that is no 质量 level (`unmappedTier`), a field of its own that no
 * recipe can hold (`fieldClash`) or a selection no picture can be marked with (`selectionProblem`), one that offers
 * nothing and names it: the app could neither name that tier nor compare it, nor show that field or mark, so the plugin
 * is told at once rather than its users later. A model's fields keep their values beside each other and beside its
 * plugin's `recipeFields` (by their ids, `recipeFields`), so no two may share an id. The card says what a person can do
 * about it; `fix`, for the log, tells the plugin's author what to change.
 */
export function accepted(catalog: BackendCatalog, recipeFields: readonly string[]): { kept: BackendCatalog; fix?: string } {
  const refused = (problem: string, fix: string) => ({ kept: { ...catalog, ...nothing(problem) }, fix })
  for (const control of catalog.controls) {
    if ((control.matchSize !== undefined && control.matchSize !== true) || (control.fullRange !== undefined && control.fullRange !== true))
      return refused(
        `控制模型「${control.name}」的约束无法识别，请更新插件`,
        `control ${control.name}: invalid size or schedule constraint`,
      )
  }
  for (const m of catalog.models) {
    const tier = unmappedTier(m)
    if (tier !== undefined) {
      const to = `${QUALITY_LEVEL_IDS.slice(0, -1).join(', ')} or ${QUALITY_LEVEL_IDS.at(-1)}`
      return refused(
        `模型「${m.name}」的质量「${tier}」无法识别：需要更新插件`,
        `the tier "${tier}" of model "${m.name}" is no 质量 level: map it in levels to ${to}`,
      )
    }
    const taken = new Set<string>()
    for (const f of m.fields ?? []) {
      const problem = fieldClash(f, taken, recipeFields)
      taken.add(f.id)
      // A title that is not text names nothing, so the field is named by its id.
      const title = typeof f.title === 'string' ? f.title : f.id
      if (problem !== undefined)
        return refused(`模型「${m.name}」的参数「${title}」无法识别：需要更新插件`, `the field "${f.id}" of model "${m.name}": ${problem}`)
    }
    if (m.creative !== undefined) {
      const declared = creativeToolsSchema.safeParse(m.creative)
      const allowed = m.capabilities ?? catalog.capabilities
      const supports =
        declared.success &&
        (!m.creative.layout ||
          m.creative.layout.modes.every((mode) =>
            allowed.includes(mode === 'generate' ? 'text-to-image' : mode === 'reference' ? 'references' : 'image-to-image'),
          )) &&
        (!m.creative.transparent || allowed.includes('text-to-image') || allowed.includes('image-to-image')) &&
        (!m.creative.background || allowed.includes('references')) &&
        (!m.creative.motion || allowed.includes('text-to-video') || allowed.includes('image-to-video')) &&
        (!m.creative.drawing || allowed.includes('control')) &&
        (!m.creative.studio || supportsStudio(m.creative.studio, allowed))
      if (!supports) return refused(`模型「${m.name}」的创作工具与能力不匹配，请更新插件`, `model ${m.name}: invalid creative tools`)
    }
    const problem = selectionProblem(m)
    if (problem !== undefined) return refused(`模型「${m.name}」的选区设置无法识别：需要更新插件`, `model "${m.name}": ${problem}`)
  }
  return {
    kept: {
      ...catalog,
      models: catalog.models.map((m) => doesItself(withSampling(m, catalog, [m.samplingDefaults]), catalog.capabilities)),
    },
  }
}

/** An old worker mixed its file configuration with family advice. Neither can be attributed to another copy of the file. */
export function workerModel({ rawSampling, ...model }: ModelChoice & Pick<BackendModel, 'rawSampling' | 'repo' | 'carriedBy'>) {
  if (rawSampling || model.fixed || model.opensInEngine || !(model.sha256 || model.family || model.identity || model.repo)) return { model }
  const { samplingDefaults, promptLanguages: _languages, ...known } = model
  return { model: known, merged: samplingDefaults }
}

/**
 * Of the people who brought model `m` in a file of theirs, those a server's worker names to this kernel
 * (`BackendModel.carriedBy`), which a machine's catalog carries along with the model; undefined for one no one brought.
 */
export const carriersOf = (m: ModelChoice): readonly string[] | undefined =>
  'carriedBy' in m && Array.isArray(m.carriedBy) ? m.carriedBy.filter((a): a is string => typeof a === 'string') : undefined

function supportsStudio({ kind, video, audio }: StudioTool, allowed: Capability[]) {
  if (
    video &&
    ![
      'reference',
      'portrait',
      'track',
      'videoEdit',
      'remake',
      'separate',
      'retarget',
      'lip',
      'align',
      'pins',
      'grade',
      'matte',
      'clean',
      'keyer',
      'scene3d',
    ].includes(kind)
  )
    return false
  if (audio && !['direct', 'reference', 'separate', 'lip', 'videoEdit', 'remake', 'retarget', 'align', 'voice'].includes(kind)) return false
  switch (kind) {
    case 'voice':
      return allowed.includes('studio-audio')
    case 'align':
    case 'separate':
      return !!audio && allowed.includes('studio-audio')
    case 'fusion':
    case 'annotate':
      return allowed.includes('references')
    case 'direct':
      return allowed.includes('image-to-video')
    case 'reference':
      return allowed.includes('references') && allowed.includes('text-to-video')
    case 'pins':
    case 'clean':
    case 'keyer':
    case 'matte':
    case 'tween':
    case 'videoEdit':
    case 'remake':
    case 'spatial':
    case 'retarget':
    case 'lip':
    case 'track':
    case 'move':
      return allowed.includes('studio-video')
    case 'scene3d':
    case 'grade':
    case 'portrait':
      return allowed.includes('studio-image') && allowed.includes('studio-video')
    case 'model3d':
    case 'ink':
    case 'vector':
    case 'tryon':
    case 'manga':
    case 'ocr':
    case 'retype':
    case 'concept':
    case 'colorize':
    case 'layerd':
    case 'layered':
    case 'relight':
      return allowed.includes('studio-image')
  }
}
