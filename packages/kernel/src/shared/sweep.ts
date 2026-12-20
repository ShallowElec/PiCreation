/**
 * Parameter sweeps: one recipe made over every combination of the values of one or two axes, a grid with the first
 * axis across and the second down, each cell a recipe of its own named by its values. Everything but the axes stays as
 * it is, the seed included, so the grid shows what the axes change and nothing else.
 */
import type { CheckResult, Cost } from '@picreation/plugin-api'
import {
  canMake,
  fitChange,
  levelOf,
  modelBlocker,
  QUALITY_LEVELS,
  recipeSchema,
  sumCosts,
  unfitWords,
  type GridAxis,
  type Offering,
  type Recipe,
  type Role,
} from './image'

/** What an axis changes from cell to cell. */
export type Axis =
  | { kind: 'seed' | 'cfg' | 'steps'; values: number[] }
  /** Models at a tier each, with the name each shows by. */
  | { kind: 'model'; values: { model: string; tier: string; name: string }[] }
  /** One LoRA at several weights; it is added to the recipe where it is not in it yet. */
  | { kind: 'lora'; id: string; name: string; values: number[] }
  /** Every `search` in the description replaced by each value in turn, as A1111's Prompt S/R does. */
  | { kind: 'prompt'; search: string; values: string[] }
  | { kind: 'sampler'; values: string[] }
  /** 质量 levels by name (QUALITY_LEVELS), each cell at its model's tier of that level. */
  | { kind: 'quality'; values: string[] }

export type AxisKind = Axis['kind']

/** How an axis is named in a grid's title. */
export const axisName: Record<AxisKind, string> = {
  seed: '种子',
  cfg: 'CFG',
  steps: '步数',
  model: '模型',
  lora: 'LoRA',
  prompt: '提示词',
  sampler: '采样器',
  quality: '质量',
}

export interface Cell {
  recipe: Recipe
  /** Its axes' values one after another, such as 「CFG 5 种子 2」: a name, so words and no marks between them. */
  name: string
  /** What `name` was built from, for it to follow the cell's values (`cellName`); none where a word was replaced. */
  gridAxes?: GridAxis[]
  row: number
  col: number
  /**
   * Why the cell's model cannot make it as its name says, such as 「Turbo 没有质量「最高」」: fitting it would change a
   * value of its axes (`unfit`). Its recipe is then the one its name says all the same, never fitted to another cell's,
   * so it is added without being started; a run of it is refused as it stands (`fitBlocker`).
   */
  blocked?: string
}

/**
 * A sweep's cells, and the models a model axis left out with why; or why there is no sweep; or that an axis has no
 * values yet, which is no mistake: the grid waits for them.
 */
export type Sweep = { cells: Cell[]; skipped: string[] } | { refused: string } | { waiting: true }

const MAX_AXES = 2
/** More would take long and cost much for a grid too dense to read. */
const MAX_CELLS = 36

const tooMany = (count: number) => `最多 ${MAX_CELLS} 张，当前 ${count} 张`

/** An axis's name inside Chinese text, set off by spaces where it is a Latin word, as Chinese text spaces one: CFG. */
const inText = (kind: AxisKind): string => (/[A-Za-z]/.test(axisName[kind]) ? ` ${axisName[kind]} ` : axisName[kind])

/** The schema of each number an axis takes, so a value the recipe would refuse is refused before any picture is made. */
const numberSchema = {
  seed: recipeSchema.shape.seed.unwrap(),
  cfg: recipeSchema.shape.cfg,
  steps: recipeSchema.shape.steps,
  lora: recipeSchema.shape.loras.element.shape.strength,
}

/** A seed drawn as a run draws one. */
const newSeed = (random: () => number) => Math.floor(random() * 2 ** 32)

/** The words of a 「红, 蓝，绿」 list; commas of either width and 、 separate them, so a value may hold spaces. */
export const parseWords = (text: string): string[] =>
  text
    .split(/[,，、]/)
    .map((w) => w.trim())
    .filter(Boolean)

/**
 * The numbers of a 「3, 5, 7」 list for an axis of `kind`, or why they are not. A seed axis also takes 「随机 4」 for
 * four new seeds, drawn here once, so the cells that share a seed in the grid get the very same one.
 */
export function parseNumbers(kind: keyof typeof numberSchema, text: string, random: () => number = Math.random): number[] | string {
  const fresh = /^随机\s*(\d+)$/.exec(text.trim())
  if (kind === 'seed' && fresh) {
    const count = Number(fresh[1])
    return count > MAX_CELLS ? tooMany(count) : Array.from({ length: count }, () => newSeed(random))
  }
  const values: number[] = []
  for (const word of parseWords(text)) {
    const value = Number(word)
    if (!numberSchema[kind].safeParse(value).success) return `「${word}」不是可用的${inText(kind)}值`
    values.push(value)
  }
  return values
}

/** A value as a cell's name says it. */
function valueName(axis: Axis, i: number): string {
  switch (axis.kind) {
    case 'seed':
      // A seed axis has no such value; a cell set since to draw a new seed each run has none (`cellName`).
      return `种子 ${axis.values[i] ?? '随机'}`
    case 'cfg':
      return `CFG ${axis.values[i]}`
    case 'steps':
      return `${axis.values[i]} 步`
    case 'model':
      return axis.values[i]?.name ?? ''
    case 'lora':
      return `${axis.name} ${axis.values[i]}`
    case 'prompt':
    case 'sampler':
    case 'quality':
      return axis.values[i] ?? ''
  }
}

/** How the page names a model, with its 质量 as a word or without, and a LoRA among those its model takes. */
export interface Names {
  model(pick: Pick<Recipe, 'model' | 'tier' | 'refs'>, withTier: boolean): string
  lora(recipe: Recipe, id: string): string
}

/** Beside a 质量 axis a cell's name takes its level from that axis, so its model's own would say it twice. */
export const modelWithTier = (kinds: readonly (AxisKind | null)[]): boolean => !kinds.includes('quality')

/**
 * The name a grid cell of `recipe` has by the axes it was named by, built as `cellsOf` built it, with `names`; null
 * when the recipe no longer holds a value one of them names, as a LoRA taken out, or a 质量 no level has.
 */
export function cellName(recipe: Recipe, gridAxes: readonly GridAxis[], catalog: Offering, names: Names): string | null {
  const words = cellWords(recipe, gridAxes, catalog, names)
  return words.includes(null) ? null : words.join(' ')
}

/** What a grid cell of `recipe` is on each of its axes in turn, as its name says it; null for one it no longer holds a value of. */
export function cellWords(recipe: Recipe, gridAxes: readonly GridAxis[], catalog: Offering, names: Names): (string | null)[] {
  const withTier = modelWithTier(gridAxes.map((a) => a.kind))
  return gridAxes.map((a) => {
    switch (a.kind) {
      case 'seed':
        return valueName({ kind: a.kind, values: recipe.seed === null ? [] : [recipe.seed] }, 0)
      case 'cfg':
      case 'steps':
        return valueName({ kind: a.kind, values: [recipe[a.kind]] }, 0)
      case 'sampler':
        return valueName({ kind: a.kind, values: [recipe.sampler] }, 0)
      case 'model':
        return valueName({ kind: a.kind, values: [{ model: recipe.model, tier: recipe.tier, name: names.model(recipe, withTier) }] }, 0)
      case 'quality': {
        const level = levelOf(
          recipe.tier,
          catalog.models.find((m) => m.id === recipe.model),
        )
        return level ? valueName({ kind: a.kind, values: [level] }, 0) : null
      }
      case 'lora': {
        // A LoRA a server's kernel took the path from without knowing its file waits as a ref of its name, with its
        // strength, until a backend offers it (`pathFreeRecipe`).
        const ref = recipe.refs.find((r) => r.kind === 'lora' && r.name === a.id)
        const strength = recipe.loras.find((l) => l.id === a.id)?.strength ?? (ref && (ref.strength ?? 1))
        return strength === undefined ? null : valueName({ kind: a.kind, id: a.id, name: names.lora(recipe, a.id), values: [strength] }, 0)
      }
    }
  })
}

/** `recipe` with the `i`th value of `axis`, its model's tiers looked up in `catalog`. */
function apply(recipe: Recipe, axis: Axis, i: number, catalog: Offering): Recipe {
  switch (axis.kind) {
    case 'seed':
    case 'cfg':
    case 'steps':
      return { ...recipe, [axis.kind]: axis.values[i] }
    case 'model':
      return { ...recipe, ...(axis.values[i] && { model: axis.values[i].model, tier: axis.values[i].tier }) }
    case 'lora': {
      const strength = axis.values[i] ?? 1
      const loras = recipe.loras.some((l) => l.id === axis.id)
        ? recipe.loras.map((l) => (l.id === axis.id ? { ...l, strength } : l))
        : [...recipe.loras, { id: axis.id, strength }]
      return { ...recipe, loras }
    }
    case 'prompt':
      return { ...recipe, prompt: recipe.prompt.split(axis.search).join(axis.values[i] ?? '') }
    case 'sampler':
      return { ...recipe, sampler: axis.values[i] ?? recipe.sampler }
    case 'quality': {
      // A model with no tier of the level still gets the level's own id, so the cell says what it was meant to be.
      const model = catalog.models.find((m) => m.id === recipe.model)
      const level = QUALITY_LEVELS.find((l) => l.name === axis.values[i])
      const tier = model?.tiers.find((t) => levelOf(t, model) === axis.values[i]) ?? level?.id
      return tier ? { ...recipe, tier } : recipe
    }
  }
}

/** Why `axis` cannot be swept on `recipe`, or null when it can. */
function axisBlocker(recipe: Recipe, axis: Axis): string | null {
  if (axis.kind !== 'prompt') return null
  if (!axis.search) return '先写要替换的词'
  return recipe.prompt.includes(axis.search) ? null : `提示词里没有「${axis.search}」`
}

/**
 * Why cell recipe `fitted`, fitted to its model in `catalog`, does not have the `i`th value of `axis` its name says, or
 * null when it does: fitting clamps steps to the model's range and drops a sampler or LoRA its backend does not offer.
 */
function unfit(fitted: Recipe, axis: Axis, i: number, catalog: Offering): string | null {
  const name = catalog.models.find((m) => m.id === fitted.model)?.name ?? fitted.model
  switch (axis.kind) {
    case 'steps': {
      // Clamped, the fitted steps are the end of the model's range the value is past.
      const value = axis.values[i] ?? fitted.steps
      return fitted.steps === value ? null : unfitWords.steps(name, value, fitted.steps)
    }
    case 'sampler':
      return fitted.sampler === axis.values[i] ? null : unfitWords.sampler(name, axis.values[i] ?? '')
    case 'lora':
      return fitted.loras.some((l) => l.id === axis.id) ? null : unfitWords.lora(axis.name)
    case 'quality': {
      const model = catalog.models.find((m) => m.id === fitted.model)
      const has = model?.tiers.includes(fitted.tier) && levelOf(fitted.tier, model) === axis.values[i]
      return has ? null : unfitWords.tier(name, axis.values[i] ?? '')
    }
    case 'seed':
    case 'cfg':
    case 'model':
    case 'prompt':
      // Fitting keeps these as they are: a model axis holds only models that can make the output, at a tier they have.
      return null
  }
}

/** The place of 质量 level `name` in QUALITY_LEVELS, lowest first. */
const rank = (name: string) => QUALITY_LEVELS.findIndex((l) => l.name === name)

/**
 * The grid of `recipe` swept over `axes` (`cellsOf`), refused when it has fewer than two cells: one picture compares
 * nothing.
 */
export function sweep(recipe: Recipe, axes: Axis[], catalog: Offering, roles: readonly Role[], random: () => number = Math.random): Sweep {
  const made = cellsOf(recipe, axes, catalog, roles, random)
  if (!('cells' in made) || made.cells.length >= 2) return made
  // Two values picked with one left out are fewer than two cells too, and the one left out says why.
  return { refused: ['至少要有两个值', ...(made.skipped.length ? [`跳过 ${made.skipped.join('；')}`] : [])].join('；') }
}

/**
 * The cells of `recipe` swept over `axes`, each fitted to its model in `catalog`, for a picture taking inputs in
 * `roles`, however few. A model axis leaves out the models that cannot make the recipe's output or take those inputs,
 * and says which; a 质量 axis runs from the lowest level up, in whatever order they were picked. A cell whose model
 * would change one of its values, so it would not be what its name says, is still a cell, its place in the grid kept,
 * but `blocked` with why: one model lacking one 质量 leaves the rest of a grid worth making. A recipe that draws a new
 * seed each run gets one seed for all its cells unless a seed axis sets them.
 */
export function cellsOf(
  recipe: Recipe,
  axes: Axis[],
  catalog: Offering,
  roles: readonly Role[],
  random: () => number = Math.random,
): Sweep {
  if (!axes.length) return { refused: '先选一个轴' }
  if (axes.length > MAX_AXES) return { refused: `最多 ${MAX_AXES} 个轴` }
  // The second would overwrite what the first sets, so its cells would differ only in name.
  if (new Set(axes.map((a) => a.kind)).size < axes.length) return { refused: '两个轴不能是同一项' }
  if (axes.some((a) => !a.values.length)) return { waiting: true }
  const skipped: string[] = []
  const kept = axes.map((axis): Axis => {
    if (axis.kind === 'quality') return { ...axis, values: [...axis.values].sort((a, b) => rank(a) - rank(b)) }
    if (axis.kind !== 'model') return axis
    const values = axis.values.filter(({ model, name }) => {
      const reason = !catalog.models.some((m) => m.id === model)
        ? '没有这个模型'
        : !canMake(catalog, model, recipe.output)
          ? `不能生成${recipe.output === 'video' ? '视频' : '图片'}`
          : modelBlocker(catalog, model, roles)
      if (reason) skipped.push(`${name}：${reason}`)
      return !reason
    })
    return { ...axis, values }
  })
  for (const axis of kept) {
    // A model axis is empty here only when every model it had was left out.
    const reason = axis.values.length ? axisBlocker(recipe, axis) : `没有能用的模型：${skipped.join('；')}`
    if (reason) return { refused: reason }
  }
  const [across, down] = kept
  const cols = across?.values.length ?? 1
  const rows = down?.values.length ?? 1
  if (cols * rows > MAX_CELLS) return { refused: tooMany(cols * rows) }
  const base = recipe.seed === null && !kept.some((a) => a.kind === 'seed') ? { ...recipe, seed: newSeed(random) } : recipe
  const named = kept.flatMap((a): GridAxis[] =>
    a.kind === 'prompt' ? [] : [a.kind === 'lora' ? { kind: a.kind, id: a.id } : { kind: a.kind }],
  )
  const gridAxes = named.length === kept.length ? named : undefined
  const cells: Cell[] = []
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      const placed = kept.map((axis, n) => ({ axis, i: n === 0 ? col : row }))
      // A 质量 is a tier of the cell's model, so it goes on after a model axis has set that model, whichever runs across.
      const order = [...placed].sort((a, b) => Number(a.axis.kind === 'quality') - Number(b.axis.kind === 'quality'))
      const fitted = fitChange(
        base,
        order.reduce((r, { axis, i }) => apply(r, axis, i, catalog), base),
        catalog,
      )
      const unfits = order.filter(({ axis, i }) => unfit(fitted, axis, i, catalog) !== null)
      const blocked = placed.map(({ axis, i }) => unfit(fitted, axis, i, catalog)).find((reason) => reason !== null)
      const name = placed.map(({ axis, i }) => valueName(axis, i)).join(' ')
      // The values fitting changed put back, and only those: a prompt's word set again would be replaced again.
      const meant = unfits.reduce((r, { axis, i }) => apply(r, axis, i, catalog), fitted)
      cells.push({ recipe: meant, name, row, col, ...(gridAxes && { gridAxes }), ...(blocked && { blocked }) })
    }
  }
  return { cells, skipped }
}

/** What a backend says about running the source picture's recipe with one model, fitted to it. */
export interface PickCheck {
  pick: { model: string; tier: string }
  result: CheckResult
}

/**
 * About how long `cells` take and what they cost, each reckoned by the check of its own model among `checks`, each
 * cell making `count` pictures: `seconds` sums the cells whose check says, null when none does, and `partial` says some
 * cell's time is left out of it; `costs` is null until every cell's model has a check, since a model axis can hold paid
 * models beside a free one. `refused` holds the checks that refuse.
 */
export function estimateSweep<C extends PickCheck>(
  cells: Cell[],
  checks: readonly C[] | null,
  count: number,
): { seconds: number | null; partial: boolean; costs: Cost[] | null; refused: C[] } {
  const of = cells.map(({ recipe: { model, tier } }) => checks?.find(({ pick }) => pick.model === model && pick.tier === tier))
  const fine = of.flatMap((c) => (c?.result.ok ? [c.result] : []))
  const timed = fine.flatMap((r) => (r.seconds === undefined ? [] : [r.seconds * count]))
  return {
    seconds: timed.length ? timed.reduce((a, b) => a + b, 0) : null,
    partial: timed.length < cells.length,
    costs: of.every((c) => c !== undefined)
      ? sumCosts(fine.flatMap(({ cost }) => (cost ? [{ ...cost, amount: cost.amount * count }] : [])))
      : null,
    refused: [...new Set(of.flatMap((c) => (c && !c.result.ok ? [c] : [])))],
  }
}
