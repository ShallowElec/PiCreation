/**
 * What an older result of a picture was made with differently from its current result, or from the picture's own recipe:
 * what the focus view's history cards and comparing mark with a chip each, and the inspector and 流程 mark on the older
 * result's settings; and what of it 用这张的参数 sets.
 */
import { equal, type ProjectDocument } from '@picreation/core'
import type { ModelField } from '@picreation/plugin-api'
import type { BackendInfo, Contribution } from '@picreation/kernel/shared/api'
import {
  currentResult,
  freshness,
  inputEdges,
  isSettingNode,
  ownCast,
  isStale,
  ownRecipe,
  readImage,
  readsDepth,
  RECIPE_TITLES,
  roleName,
  runRecipe,
  wordedRecipe,
  type Recipe,
  settingNode,
  settingsFor,
  type GenerationRecord,
  type ImageParams,
  type Result,
} from '@picreation/kernel/shared/image'
import { sentRecipe } from '@picreation/kernel/shared/promptLanguage'
import { regionsOf, styleOf, type Creation, type Motion, type Region } from '@picreation/kernel/shared/regions'
import { settingsNamed } from '@picreation/kernel/shared/shotPlaces'
import { studioSummary } from '@picreation/kernel/shared/studio'
import { tierName } from '../labels'

/** A kind of difference, which has one chip; in the order the chips stand. */
const DIFF_KINDS = ['prompt', 'model', 'seed', 'size', 'inputs', 'settings'] as const
export type DiffKind = (typeof DIFF_KINDS)[number]

export const diffName: Record<DiffKind, string> = {
  prompt: RECIPE_TITLES.prompt,
  model: RECIPE_TITLES.model,
  seed: RECIPE_TITLES.seed,
  size: '尺寸',
  inputs: '输入',
  settings: '设置',
}

/** One thing made differently: a recipe field (or the seed, the size, an input), its name, and its value then and now. */
export interface Difference {
  kind: DiffKind
  /** The recipe field, or `seed`, `size`, or `input <node>` for one input. */
  field: string
  label: string
  /** Absent for the prompt, which is too long to show twice: it only says that it differs. */
  values?: { then: string; now: string }
}

/**
 * How a recipe's model and VAE, and an input's picture, are known to the user, and the field a plugin's value in a
 * recipe is for (`recipeFieldOf`).
 */
interface Names {
  model(r: Recipe): string
  vae(r: Recipe): string
  node(id: string): string
  field(plugin: string, id: string, r: Recipe): PluginField | undefined
}

type PluginField = ModelField['field']

interface Setting {
  label: string
  show?(r: Recipe, name: Names): string
}

/**
 * How the fields `differences` counts as settings read, by recipe field, named by the recipe's field titles. The seed
 * field is the `seed` the run drew.
 */
const SETTINGS: Partial<Record<keyof Recipe, Setting>> = {
  output: { label: RECIPE_TITLES.output, show: (r) => (r.output === 'video' ? '视频' : r.output === 'audio' ? '声音' : '图片') },
  negative: { label: RECIPE_TITLES.negative, show: (r) => r.negative || '无' },
  tier: { label: RECIPE_TITLES.tier, show: (r) => tierName(r.tier) },
  loras: {
    label: RECIPE_TITLES.loras.title,
    show: (r) => (r.loras.length ? r.loras.map((l) => `${l.id} ${l.strength}`).join('、') : '无'),
  },
  sampler: { label: RECIPE_TITLES.sampler },
  scheduler: { label: RECIPE_TITLES.scheduler },
  vae: { label: RECIPE_TITLES.vae, show: (r, name) => name.vae(r) },
  steps: { label: RECIPE_TITLES.steps },
  cfg: { label: RECIPE_TITLES.cfg },
  shift: { label: RECIPE_TITLES.shift },
  count: { label: RECIPE_TITLES.count },
  duration: { label: RECIPE_TITLES.duration, show: (r) => `${r.duration} 秒` },
  fps: { label: RECIPE_TITLES.fps, show: (r) => `${r.fps} 帧/秒` },
  strength: { label: RECIPE_TITLES.strength },
  control: {
    label: RECIPE_TITLES.control.title,
    show: (r) => {
      const { kind, strength, start, end } = r.control
      return `${kind || '默认'} ${strength}${readsDepth(r) ? ' 照片' : ''} · ${pct(start)} – ${pct(end)}`
    },
  },
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

type Inputs = GenerationRecord['inputs']
type InputRoles = readonly Pick<Inputs[number], 'node' | 'role'>[]

const inputRoles = (inputs: InputRoles, node: string) =>
  inputs
    .filter((input) => input.node === node)
    .map((input) => roleName[input.role])
    .sort()
    .join('、') || '无'

/** The pictures lines bring; those of settings are told apart by the setting (`castDifferences`). */
const inputNodes = (a: InputRoles, b: InputRoles) =>
  new Set([...a, ...b].flatMap((input) => (isSettingNode(input.node) ? [] : [input.node])))

type Cast = NonNullable<GenerationRecord['cast']>

/** The settings `then` and `now` differ in: one added, taken off, or in another version. Neither is told where one is of before results kept theirs. */
function castDifferences(then: Cast | undefined, now: Cast | undefined, name: Names): Difference[] {
  if (!then || !now) return []
  return [...new Set([...then, ...now].map((one) => one.entityId))].flatMap((id): Difference[] => {
    const [was, is] = [then.find((one) => one.entityId === id), now.find((one) => one.entityId === id)]
    if (was?.revisionId === is?.revisionId && equal(was?.pictures, is?.pictures)) return []
    const values = was && is ? { then: '另一版本', now: '当前版本' } : { then: was ? '有' : '无', now: is ? '有' : '无' }
    return [{ kind: 'inputs', field: `input ${settingNode(id)}`, label: `参考「${name.node(settingNode(id))}」`, values }]
  })
}

/**
 * What result `then` was made with differently from `now`, in the order of DIFF_KINDS; none when either was not made
 * here (an imported picture). `name` reads a recipe's model and VAE and an input's picture as the user knows them.
 */
export function differences(then: Result | undefined, now: Result | undefined, name: Names): Difference[] {
  const [a, b] = [then?.made, now?.made]
  if (!a || !b) return []
  const [r, s] = [sentRecipe(a.recipe), sentRecipe(b.recipe)]
  const out: Difference[] = []
  if (r.prompt !== s.prompt) out.push({ kind: 'prompt', field: 'prompt', label: `${RECIPE_TITLES.prompt}不同` })
  if (r.model !== s.model)
    out.push({ kind: 'model', field: 'model', label: RECIPE_TITLES.model, values: { then: name.model(r), now: name.model(s) } })
  // No seed is a random one: as a recipe sets it, or a platform that draws its own and tells none.
  const seed = (n: number | undefined) => (n === undefined ? '随机' : String(n))
  if (a.seed !== b.seed)
    out.push({ kind: 'seed', field: 'seed', label: RECIPE_TITLES.seed, values: { then: seed(a.seed), now: seed(b.seed) } })
  if (r.width !== s.width || r.height !== s.height) {
    out.push({ kind: 'size', field: 'size', label: '尺寸', values: { then: `${r.width}×${r.height}`, now: `${s.width}×${s.height}` } })
  }
  // An input differs when it was added, taken away or given another role; a new picture upstream is the same input.
  for (const node of inputNodes(a.inputs, b.inputs)) {
    const [was, is] = [inputRoles(a.inputs, node), inputRoles(b.inputs, node)]
    if (was !== is)
      out.push({ kind: 'inputs', field: `input ${node}`, label: `输入「${name.node(node)}」`, values: { then: was, now: is } })
  }
  out.push(...castDifferences(a.cast, b.cast, name))
  for (const [key, setting] of Object.entries(SETTINGS) as [keyof Recipe, Setting][]) {
    if (same(r[key], s[key])) continue
    const show = setting.show ?? ((x: Recipe) => String(x[key]))
    out.push({ kind: 'settings', field: key, label: setting.label, values: { then: show(r, name), now: show(s, name) } })
  }
  if (r.creation || s.creation) creationDifferences(out, r, s)
  // The fields plugins add, and a model's own, such as the inputs a ComfyUI App marks: named as when their value was set.
  const plugins = new Set([...Object.keys(r.plugins ?? {}), ...Object.keys(s.plugins ?? {})])
  for (const plugin of plugins) {
    const [was, is] = [r.plugins?.[plugin] ?? {}, s.plugins?.[plugin] ?? {}]
    for (const id of new Set([...Object.keys(was), ...Object.keys(is)])) {
      if (equal(was[id], is[id])) continue
      const field = name.field(plugin, id, r) ?? name.field(plugin, id, s)
      const label = r.modelFields?.[plugin]?.[id]?.title ?? s.modelFields?.[plugin]?.[id]?.title ?? field?.title ?? id
      const values = { then: fieldValue(field, was[id]), now: fieldValue(field, is[id]) }
      out.push({ kind: 'settings', field: `plugins ${plugin} ${id}`, label, values })
    }
  }
  return out
}

const pct = (n: number) => `${Math.round(n * 1000) / 10}%`

/** Compare saved intent, including settings that the currently selected model cannot send. */
function creationDifferences(out: Difference[], r: Recipe, s: Recipe) {
  const add = (field: keyof Creation, label: string, show: (recipe: Recipe) => string) =>
    out.push({ kind: 'settings', field: `creation ${field}`, label, values: { then: show(r), now: show(s) } })
  const before = r.creation
  const after = s.creation
  if (!equal(before?.studio, after?.studio)) {
    const was = before?.studio
    const now = after?.studio
    const changed = was && now && !equal(was.media, now.media)
    add('studio', changed ? '创作素材与参数' : '创作参数', ({ creation }) => (creation?.studio ? studioSummary(creation.studio) : '无'))
  }
  if (!equal(before?.regions, after?.regions)) {
    const a = regionsOf(r)
    const b = regionsOf(s)
    const first = a.findIndex((region, i) => !equal(region, b[i]))
    add('regions', '画面布局', (recipe) => layoutSummary(regionsOf(recipe), first === -1 ? a.length : first))
  }
  if (!equal(before?.style, after?.style)) {
    add('style', '配色与风格', (recipe) => {
      const { palette, background, medium, lighting, aesthetics, photo } = styleOf(recipe)
      return (
        [palette?.join(' '), background, medium === 'photograph' ? '摄影' : medium, lighting, aesthetics, photo]
          .filter(Boolean)
          .join(' · ') || '默认'
      )
    })
  }
  if (before?.snapback !== after?.snapback) {
    add('snapback', '背景处理', ({ creation }) =>
      creation?.snapback === 'on' ? '保留背景' : creation?.snapback === 'off' ? '整图重绘' : '自动',
    )
  }
  if (!!before?.transparent !== !!after?.transparent)
    add('transparent', '透明背景', ({ creation }) => (creation?.transparent ? '开' : '关'))
  if (!equal(before?.motion, after?.motion)) {
    const first = before?.motion?.points.findIndex((point, i) => !equal(point, after?.motion?.points[i])) ?? 0
    add('motion', '运动提示', ({ creation }) => motionSummary(creation?.motion, first))
  }
}

function motionSummary(motion: Motion | undefined, index: number): string {
  if (!motion) return '无'
  const point = motion.points[index]
  const name = `${motion.subject} · ${motion.points.length} 个点`
  return point ? `${name}，第 ${index + 1} 点在 ${pct(point.t)} 时左 ${pct(point.x)}，上 ${pct(point.y)}` : name
}

/** A comparison tip has room for the first changed box, not a whole layout. Position and size are relative to the picture. */
function layoutSummary(regions: Region[], index: number): string {
  if (!regions.length) return '无'
  const count = `${regions.length} 个区域`
  const region = regions[index]
  if (!region) return count
  const kind = { character: '人物', object: '物体', text: '文字' }[region.label]
  const name = `${count}，${kind} ${index + 1}${region.hidden ? ' 已隐藏' : ''}`
  const content = (region.label === 'text' && region.text ? `${region.text} · ${region.caption}` : region.caption)
    .replace(/\s+/g, ' ')
    .trim()
  const words = content.length > 20 ? `${content.slice(0, 20)}…` : content
  const [left, top, right, bottom] = region.bbox
  const colors = region.palette?.length ? ' · ' + region.palette.join(' ') : ''
  return `${name}「${words}」左 ${pct(left)}，上 ${pct(top)}，${pct(right - left)} × ${pct(bottom - top)}` + colors
}

/** A plugin field's value as the user reads it: an option by its title, on or off, the words or the number; one left out is its default. */
function fieldValue(field: PluginField | undefined, value: unknown): string {
  const v = value ?? field?.default
  if (v === undefined || v === null) return '默认'
  if (typeof v === 'boolean') return v ? '开' : '关'
  if (field?.type === 'choice') return field.options.find((o) => o.value === v)?.title ?? String(v)
  return typeof v === 'object' ? JSON.stringify(v) : String(v) || '无'
}

/**
 * The field a value of recipe `r` for plugin `plugin`'s field `id` is for: its model's own (`ModelChoice.fields`) where
 * the recipe set it for one, as `models` list it, else the plugin's recipe field among `entries`; undefined while
 * neither is here any longer.
 */
export function recipeFieldOf(models: BackendInfo['models'], entries: readonly Contribution[]): Names['field'] {
  return (plugin, id, r) => {
    const model = r.modelFields?.[plugin]?.[id]?.model
    if (model !== undefined) return models.find((m) => m.id === model)?.fields?.find((f) => f.id === id)?.field
    const declared = entries.find((e): e is Contribution<'recipeFields'> => e.kind === 'recipeFields' && e.plugin === plugin && e.id === id)
    return declared?.data.field
  }
}

/** A missing group needs an explicit empty patch to remove the current values. */
const SETS: readonly (keyof Recipe)[] = ['creation', 'plugins', 'modelFields']

/**
 * What 用这张的参数 sends to give picture `id` back the recipe that result `made` of it was made with, as the picture takes
 * it back (`ownRecipe`): each field that differs, as it was then, the prompt the picture's own, which the words of a
 * text that feeds it join again rather than twice, and only where the picture's own differs: words of a text that take
 * its place leave it as it is. A settings group the result was made without goes as an empty one, which
 * `image.setRecipe` leaves out, so the recipe is the result's again and the result is up to date.
 * Empty when nothing it would set differs.
 */
export function settingsPatch(doc: ProjectDocument, id: string, made: GenerationRecord): Partial<Recipe> {
  const own = readImage(doc.nodes[id])?.recipe
  if (!own) return {}
  const then = ownRecipe(doc, id, made)
  const patch: Record<string, unknown> = {}
  for (const key of new Set([...Object.keys(own), ...Object.keys(then)] as (keyof Recipe)[])) {
    if (equal(own[key], then[key])) continue
    const none = key === 'english' ? [] : SETS.includes(key) ? {} : undefined
    const value = then[key] === undefined ? none : then[key]
    if (value !== undefined) patch[key] = value
  }
  return patch as Partial<Recipe>
}

/** What 用这张的参数 makes of picture `id`'s own settings (`ownCast`); undefined where they are as result `made` had them already. */
export function castPatch(doc: ProjectDocument, id: string, made: GenerationRecord): ReturnType<typeof ownCast> {
  const then = ownCast(doc, id, made)
  const p = readImage(doc.nodes[id])
  if (!then || !p) return undefined
  const { cast, castOut }: Pick<ImageParams, 'cast' | 'castOut'> = p
  return equal(then, { ...(cast && { cast }), ...(castOut && { castOut }) }) ? undefined : then
}

/**
 * What is left between the prompt result `made` of picture `id` was made with and the one the picture runs with once
 * 用这张的参数 has set what it sets (`settingsPatch`): the words of a text that feeds it, or fed it then, and how they
 * join, which no setting of its own brings back. Told on the prompt as the text's; undefined when nothing is left.
 */
export function snippetDifference(doc: ProjectDocument, id: string, made: GenerationRecord): Difference | undefined {
  const own = readImage(doc.nodes[id])?.recipe
  if (!own) return undefined
  // With the settings it was made with, whose words are no text's.
  const then = runRecipe(doc, id, { ...own, ...settingsPatch(doc, id, made) }, settingsNamed(doc.nodes, made.cast ?? []))
  if (then.prompt === made.recipe.prompt) return undefined
  return { kind: 'prompt', field: 'prompt', label: '提示词片段不同' }
}

/**
 * What changed of picture `id`'s recipe and inputs since the result it shows was made, by name, 「提示词、种子已更改」;
 * null while it still matches them (`freshness`).
 */
export function changedSince(doc: ProjectDocument, id: string, field: Names['field']): string | null {
  const fresh = freshness(doc, id)
  if (!isStale(fresh)) return null
  const p = readImage(doc.nodes[id])
  const result = p && currentResult(p)
  // Only the names are told, so the values are not read; how many a run makes is no part of any one result (`madeFrom`).
  const values = { model: () => '', vae: () => '', node: () => '', field }
  const found = result && p.recipe ? resultDifferences(doc, id, result, p.recipe, values).filter((d) => d.field !== 'count') : []
  const names = new Set(found.map((d) => (d.kind === 'settings' ? d.label : diffName[d.kind])))
  // The same inputs, one of which shows another picture now.
  if (fresh !== 'stale-recipe' && !names.has(diffName.inputs)) names.add('输入图片')
  return names.size ? `${[...names].join('、')}已更改` : '提示词或参数已更改'
}

/** Whether an older result's inputs differ from the picture's current input lines. */
export function inputsDiffer(doc: ProjectDocument, id: string, made: GenerationRecord): boolean {
  const now = inputEdges(doc, id).map(({ edge, role }) => ({ node: edge.from.node, role }))
  return [...inputNodes(made.inputs, now)].some((node) => inputRoles(made.inputs, node) !== inputRoles(now, node))
}

/**
 * What result `result` of picture `id` was made with differently from the picture's own recipe `recipe`: the result as
 * 用这张的参数 sets it (`asSet`) against that recipe (`asRun`), and what only the words of a text that feeds it make
 * differ (`snippetDifference`), which no setting of its own brings back. What the inspector's 这张的参数 and 流程 mark
 * on the older result a picture shows.
 */
export function resultDifferences(doc: ProjectDocument, id: string, result: Result, recipe: Recipe, name: Names): Difference[] {
  const snippet = result.made && snippetDifference(doc, id, result.made)
  return [...differences(asSet(doc, id, result), asRun(doc, id, recipe), name), ...(snippet ? [snippet] : [])]
}

/**
 * Picture `id`'s own recipe, with the inputs it would use, as a result made from it: what the older result it shows is
 * marked against (`resultDifferences`). Its prompt is the picture's own, or its shot's words it follows, not joined with
 * the words of a text that feeds it, as 用这张的参数 sets the picture's own.
 */
function asRun(doc: ProjectDocument, id: string, recipe: Recipe): Result {
  // `differences` tells inputs apart by their picture and role, not by the file each shows, which a source may lack yet.
  const inputs = inputEdges(doc, id).map(({ edge, role }) => ({ role, node: edge.from.node, asset: '' }))
  const cast = settingsFor(doc, id, recipe).map(({ entityId, revisionId, pictures }) => ({ entityId, revisionId, pictures: [...pictures] }))
  const made = { recipe: wordedRecipe(doc, id, recipe), inputs, cast, seed: recipe.seed ?? undefined }
  return { asset: '', width: recipe.width, height: recipe.height, made }
}

/**
 * Result `result` of picture `id` as 用这张的参数 sets it: its recipe as the picture takes it back (`ownRecipe`), with the
 * seed that recipe set, random or fixed, in place of the one its run drew; so what is marked against the picture's own
 * recipe (`asRun`).
 */
function asSet(doc: ProjectDocument, id: string, result: Result): Result {
  const { made } = result
  if (!made) return result
  return { ...result, made: { ...made, recipe: wordedRecipe(doc, id, ownRecipe(doc, id, made)), seed: made.recipe.seed ?? undefined } }
}

/** The chips for `diffs`: one per kind that differs, in order, at most three, the third saying how many more when they are more. */
export function diffChips(diffs: readonly Difference[]): ({ kind: DiffKind } | { more: number })[] {
  const kinds = DIFF_KINDS.filter((k) => diffs.some((d) => d.kind === k))
  return kinds.length <= 3 ? kinds.map((kind) => ({ kind })) : [{ kind: kinds[0]! }, { kind: kinds[1]! }, { more: kinds.length - 2 }]
}

/** A difference as one line: its name, and its value then → now. */
export const diffLine = (d: Difference): string => (d.values ? `${d.label}：${d.values.then} → ${d.values.now}` : d.label)
