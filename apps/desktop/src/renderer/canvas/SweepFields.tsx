/**
 * The sweep fields at the top of the inspector: one or two axes, each a kind and its values, how many pictures the
 * grid makes with about how long and what it would take, and 生成网格. The grid itself is `sweep` (shared/sweep.ts).
 */
import { useState, type ReactNode } from 'react'
import type { Cost } from '@picreation/plugin-api'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import {
  canMake,
  fitChange,
  levelOf,
  money,
  offersFor,
  QUALITY_LEVELS,
  takes,
  wordsBlocker,
  type Recipe,
  type Role,
} from '@picreation/kernel/shared/image'
import { priceOf, type ShownPrice } from '@picreation/kernel/shared/places'
import {
  axisName,
  cellsOf,
  estimateSweep,
  modelWithTier,
  parseNumbers,
  parseWords,
  sweep,
  type Axis,
  type AxisKind,
  type Cell,
} from '@picreation/kernel/shared/sweep'
import * as act from '../actions'
import { Key, Off } from '../icons'
import { gridNames, loraName, modelName, pickTier } from '../labels'
import { useStore, type Store } from '../store'
import { type BLOCKED, blockedTip, Chip as Tag, StateBadge } from '../ui/labels'
import { recipeStop } from './CardControls'
import { Chip, MenuItem, NameChip } from './controls'
import { useCheck, type ModelCheck } from './hooks/useCheck'
import { keyWanted } from './ModelPicker'
import { mayCharge, runsFree, useServerRate } from './RecipeBar'

const KINDS: AxisKind[] = ['cfg', 'seed', 'steps', 'model', 'quality', 'lora', 'prompt', 'sampler']

/**
 * The kinds a grid of `recipe` sweeps, in KINDS's order: only the settings its model takes, as the inspector shows them
 * (`takes`), with LoRA where its backend offers any. A cloud platform's model is offered no CFG, steps, sampler or LoRA,
 * nor a workflow what it does not map, whose cells would all be the same run, each paid for.
 */
function kindsOf(recipe: Recipe, backend: BackendInfo): AxisKind[] {
  const taken = takes(backend, recipe)
  const loras = taken.loras && offersFor(backend, recipe.model).loras.length > 0
  const offered: Partial<Record<AxisKind, boolean>> = {
    cfg: taken.cfg,
    sampler: taken.sampler,
    steps: taken.steps,
    lora: loras,
    seed: taken.seed,
    prompt: taken.prompt,
  }
  return KINDS.filter((k) => offered[k] ?? true)
}

/**
 * The drafts as the model takes them: a kind it no longer takes, after the picture's model changed, gives way, on the
 * first axis to the first kind it takes that the second has not, on the second to none.
 */
function fitDrafts([first, second]: [Draft, Draft], kinds: AxisKind[]): [Draft, Draft] {
  const down = second.kind && !kinds.includes(second.kind) ? empty(null) : second
  const across = first.kind && kinds.includes(first.kind) ? first : empty(kinds.find((k) => k !== down.kind) ?? null)
  return [across, down]
}

// The compact names stay on the resulting cards, whose columns need to line up.
const PARAMETER = { ...axisName, cfg: '提示词强度（CFG）' }
const HELP: Partial<Record<AxisKind, string>> = {
  cfg: '数值越大，画面通常越贴近提示词。',
  seed: '换个种子，试试不同的构图和细节。',
  steps: '步数越多，细化画面的时间通常越长。',
  lora: '权重越大，LoRA 对画面的影响越强。',
  sampler: '用不同的方法逐步生成画面，比较纹理和细节。',
  prompt: '每次用一个新词替换提示词里的原词。',
}

// A hint opens with 「例如」, so an empty field never reads as values already set.
const PLACEHOLDER: Record<AxisKind, string> = {
  seed: '例如 1, 2, 3 或 随机 4',
  cfg: '例如 3, 5, 7',
  steps: '例如 20, 30, 40',
  model: '',
  lora: '权重：0.4, 0.7, 1',
  prompt: '换成：蓝, 绿',
  sampler: '',
  quality: '',
}

/** An axis as it is being written: the fields of every kind are kept, so switching kinds back and forth loses nothing. */
interface Draft {
  kind: AxisKind | null
  text: string
  search: string
  lora: string
  /** The models, samplers or 质量 levels picked; null until changed, for the kind's own defaults. */
  picks: string[] | null
}

const empty = (kind: AxisKind | null): Draft => ({ kind, text: '', search: '', lora: '', picks: null })

/**
 * A model, sampler or 质量 axis nothing has been picked on yet: it shows the recipe's own value, one, which compares
 * nothing, so the grid waits for the second rather than calling the one a mistake.
 */
const untouched = ({ kind, picks }: Draft) => (kind === 'model' || kind === 'sampler' || kind === 'quality') && !picks?.length

const MORE_VALUES = '至少选两个值，输入时用逗号隔开'
const WAITING = blockedTip('unset', MORE_VALUES)

/** The 质量 a model axis makes model `model`'s cells at: the recipe's own where the model has it, as fitting keeps it. */
const tierFor = (recipe: Recipe, model: string, backend: BackendInfo) => fitChange(recipe, { model }, backend).tier

type Listed = 'model' | 'sampler' | 'quality'

/** Why an option cannot be picked, as a state of the app's set: a 质量 a model lacks, or a model no key here runs. */
interface Blocked {
  state: keyof typeof BLOCKED
  why: string
}

/**
 * What a model, sampler or 质量 axis starts with: the recipe's own model, sampler or level, so a model axis adds
 * another model, perhaps a paid one, only when it is picked.
 */
function ownPicks(kind: Listed, recipe: Recipe, backend: BackendInfo): string[] {
  if (kind === 'model') return [recipe.model]
  if (kind === 'sampler') return [recipe.sampler]
  const model = backend.models.find((m) => m.id === recipe.model)
  const own = levelOf(recipe.tier, model)
  return own ? [own] : []
}

/** The grid around one value: the axis `value` holds beside the grid's other axis, `beside`, as it stands. */
interface Around {
  recipe: Recipe
  backend: BackendInfo
  roles: readonly Role[]
  beside: Axis | null
}

/**
 * Why none of the cells of axis `value` beside the other axis can be what its name says (`sweep` blocks each), or
 * null when one can: a menu greys only what goes with nothing picked on the other axis, as one model lacking a level
 * leaves the rest of a grid of that level worth making.
 */
function unfitWithAll(value: Axis, { recipe, backend, roles, beside }: Around): string | null {
  // Seeds do not decide whether a cell fits, so a fixed draw keeps the grid's own draws as they are. The cells of one
  // value may be a single cell, which a grid to make would refuse.
  const made = cellsOf(recipe, beside?.values.length ? [value, beside] : [value], backend, roles, () => 0)
  if (!('cells' in made) || made.cells.some((c) => !c.blocked)) return null
  return [...new Set(made.cells.map((c) => c.blocked))].join('；')
}

/** An option blocked as unsupported with `why`, when there is a why. */
const unsupported = (why: string | null) => (why ? { blocked: { state: 'unsupported' as const, why } } : {})

/**
 * What a model, sampler or 质量 axis can pick from. A model is listed once, as the 模型库 lists it, however many places
 * offer it, with the 质量 its cells are made at as a chip of its own, unless the grid's `other` axis sets the 质量. An
 * option no value picked on the other axis goes with says why (`blocked`), such as a level the grid's models cannot
 * run where they run: a model's tiers are those of the place it runs on. So does a model whose every place wants a key
 * first, as a platform's does before its key is filled in.
 */
function options(
  kind: Listed,
  self: Draft,
  other: Draft,
  around: Omit<Around, 'beside'>,
): { key: string; label: ReactNode; blocked?: Blocked }[] {
  const { recipe, backend } = around
  const beside = other.kind ? toAxis({ ...other, kind: other.kind }, self, recipe, backend, () => 0) : null
  const grid = { ...around, beside: typeof beside === 'string' ? null : beside }
  if (kind === 'sampler')
    return offersFor(backend, recipe.model).samplers.map((s) => ({
      key: s,
      label: s,
      ...unsupported(unfitWithAll({ kind, values: [s] }, grid)),
    }))
  if (kind === 'quality')
    return QUALITY_LEVELS.map(({ name }) => ({ key: name, label: name, ...unsupported(unfitWithAll({ kind, values: [name] }, grid)) }))
  const models = backend.models.filter(
    (m, i, every) => every.findIndex((o) => o.id === m.id) === i && canMake(backend, m.id, recipe.output),
  )
  const tiered = other.kind !== 'quality'
  return models.map((m) => {
    const tier = tierFor(recipe, m.id, backend)
    const want = keyWanted(backend, m.id)
    return {
      key: m.id,
      label: <NameChip name={m.name} chip={tiered ? pickTier(backend, { model: m.id, tier }) : undefined} />,
      ...(want
        ? { blocked: { state: 'key' as const, why: want } }
        : unsupported(unfitWithAll({ kind, values: [{ model: m.id, tier, name: m.name }] }, grid))),
    }
  })
}

/** The axis a draft says, beside the grid's `other` axis, or why it says none. */
function toAxis(
  draft: Draft & { kind: AxisKind },
  other: Draft,
  recipe: Recipe,
  backend: BackendInfo,
  random: () => number,
): Axis | string {
  const { kind, text } = draft
  switch (kind) {
    case 'seed':
    case 'cfg':
    case 'steps': {
      const values = parseNumbers(kind, text, random)
      return typeof values === 'string' ? values : { kind, values }
    }
    case 'lora': {
      const offers = offersFor(backend, recipe.model)
      const id = draft.lora || recipe.loras[0]?.id || offers.loras[0]?.id
      if (!id) return '这个模型没有可用的 LoRA'
      const values = parseNumbers('lora', text)
      return typeof values === 'string' ? values : { kind, id, name: gridNames(backend).lora(recipe, id), values }
    }
    case 'prompt':
      return { kind, search: draft.search.trim(), values: parseWords(text) }
    case 'model': {
      const picks = draft.picks ?? ownPicks(kind, recipe, backend)
      const withTier = modelWithTier([other.kind])
      const values = picks.map((model) => {
        const tier = tierFor(recipe, model, backend)
        return { model, tier, name: gridNames(backend).model({ model, tier, refs: recipe.refs }, withTier) }
      })
      return { kind, values }
    }
    case 'sampler':
    case 'quality':
      return { kind, values: draft.picks ?? ownPicks(kind, recipe, backend) }
  }
}

/**
 * One axis: its kind, then its values in the form the kind takes, which may hang on the grid's `other` axis, named
 * `otherLabel`; the kind that axis has is greyed, as a grid of one kind twice is refused.
 */
function AxisFields({
  label,
  otherLabel,
  draft,
  other,
  optional,
  kinds,
  recipe,
  backend,
  roles,
  change,
}: {
  label: string
  otherLabel: string
  draft: Draft
  other: Draft
  optional: boolean
  kinds: AxisKind[]
  recipe: Recipe
  backend: BackendInfo
  roles: readonly Role[]
  change(draft: Draft): void
}) {
  const { kind } = draft
  const set = (patch: Partial<Draft>) => change({ ...draft, ...patch })
  const loras = offersFor(backend, recipe.model).loras
  const lora = draft.lora || recipe.loras[0]?.id || loras[0]?.id || ''
  const listed = kind === 'model' || kind === 'sampler' || kind === 'quality' ? kind : null
  const picks = draft.picks ?? (listed ? ownPicks(listed, recipe, backend) : [])
  const help = kind ? HELP[kind] : undefined
  return (
    <div className="sweep-axis" role="group" aria-label={label} aria-description={help}>
      <span className="sweep-label">{label}</span>
      <Chip label={kind ? PARAMETER[kind] : '无'} title={`${label}参数`}>
        {(close) =>
          [...(optional ? [null] : []), ...kinds].map((k) => (
            <MenuItem
              key={k ?? ''}
              picked={k === kind}
              onPick={() => {
                if (k !== kind) change({ ...draft, kind: k, picks: null })
                close()
              }}
              {...(k && k !== kind && k === other.kind && { taken: `已用于${otherLabel}` })}
            >
              {k ? PARAMETER[k] : '无'}
            </MenuItem>
          ))
        }
      </Chip>
      {kind === 'lora' && (
        <Chip label={loraName({ loras }, lora) || '选 LoRA'} title="LoRA 权重">
          {(close) =>
            loras.map((l) => (
              <MenuItem
                key={l.id}
                picked={l.id === lora}
                onPick={() => {
                  set({ lora: l.id })
                  close()
                }}
              >
                {l.name}
              </MenuItem>
            ))
          }
        </Chip>
      )}
      {kind === 'prompt' && (
        <input
          className="sweep-values"
          aria-label={`${label}要替换的词`}
          placeholder="提示词中要替换的词"
          value={draft.search}
          onChange={(e) => set({ search: e.target.value })}
        />
      )}
      {listed && (
        <Chip label={`${picks.length} 个${axisName[listed]}`} title={`${label}的${axisName[listed]}`}>
          {() =>
            options(listed, draft, other, { recipe, backend, roles }).map((o) => {
              const picked = picks.includes(o.key)
              // One already picked can still be taken out; aria-disabled keeps the tip of why in reach.
              const greyed = !!o.blocked && !picked
              const why = o.blocked && blockedTip(o.blocked.state, o.blocked.why)
              return (
                <button
                  key={o.key}
                  className="menu-item"
                  role="menuitemcheckbox"
                  aria-checked={picked}
                  aria-disabled={greyed ? 'true' : undefined}
                  aria-description={why || undefined}
                  data-tip={why || undefined}
                  onClick={greyed ? undefined : () => set({ picks: picked ? picks.filter((p) => p !== o.key) : [...picks, o.key] })}
                >
                  {o.label}
                  {o.blocked && (
                    <StateBadge state={o.blocked.state} why={o.blocked.why} icon={o.blocked.state === 'key' ? <Key /> : <Off />} />
                  )}
                  <span className="menu-check">{picked ? '✓' : '+'}</span>
                </button>
              )
            })
          }
        </Chip>
      )}
      {kind && !listed && (
        <input
          className="sweep-values"
          aria-label={`${label}的值`}
          placeholder={PLACEHOLDER[kind]}
          value={draft.text}
          onChange={(e) => set({ text: e.target.value })}
        />
      )}
      {help && <span className="sweep-help">{help}</span>}
    </div>
  )
}

/**
 * The sweep fields of picture `id`'s bar. The estimate takes each cell's model's check, of the picture's recipe fitted
 * to that model, for the cells that are what their names say; each cell makes `recipe.count` pictures, as the source
 * does, so the count and a priced check count that many times too.
 */
/** What the seeds of the grid last ordered of each picture were drawn from. */
const salts = new Map<string, number>()

export function SweepFields({
  store,
  id,
  recipe,
  backend,
  roles,
  create,
}: {
  store: Store
  id: string
  recipe: Recipe
  backend: BackendInfo
  roles: readonly Role[]
  /** `prices` are what the form says that each of `cells` costs, none while it says 花费未知. */
  create(cells: Cell[], title: string, prices: readonly (ShownPrice | undefined)[]): void
}) {
  const kinds = kindsOf(recipe, backend)
  const [own, setDrafts] = useState<[Draft, Draft]>(() => [empty(kinds[0] ?? null), empty(null)])
  const drafts = fitDrafts(own, kinds)
  // A grid whose answer was lost closes this form: opened again, it draws the same, to ask for that grid and no other.
  const [salt] = useState(() => (act.unansweredSet(store, act.gridOf(id)) && salts.get(id)) ?? Math.floor(Math.random() * 2 ** 32))
  // The same draws on every render, so the seeds shown, the one a sweep fixes and those 随机 draws, are the ones made.
  let draws = 0
  const random = () => ((salt + ++draws * 0x9e3779b9) >>> 0) / 2 ** 32
  const plan = planOf(drafts, recipe, backend, roles, random)
  const change = (i: 0 | 1) => (draft: Draft) =>
    setDrafts((d) => {
      const [first, second] = fitDrafts(d, kinds)
      return i === 0 ? [draft, second] : [first, draft]
    })
  const checks = useCheck(store, id, 'cells' in plan ? othersIn(plan.runs, recipe) : [])
  const library = useStore(store, (s) => s.models)
  const plugins = useStore(store, (s) => s.plugins)
  const envs = useStore(store, (s) => s.envs)
  const ordering = useStore(store, (s) => s.starting.has(act.gridOf(id)))
  const principal = useStore(store, (s) => s.principal)
  // What keeps a cell from running here, as a card says it, which the grid then adds without starting.
  const stop = (r: Recipe) => {
    const why = recipeStop({ backend, models: library, plugins, envs, principal }, r)
    return why === 'lacking' ? '缺少的模型和插件' : (why?.reason ?? null)
  }
  const models = 'cells' in plan ? plan.runs.map((c) => c.recipe.model) : []
  const rate = useServerRate(store, models)
  // The picture's own lack, not a model's: with no words none of its cells would be made.
  const wordless = useStore(store, (s) => wordsBlocker(s.doc, id, s.backend))
  const unit = recipe.output === 'video' ? '段' : '张'
  const status =
    'cells' in plan
      ? summary(plan, recipe.count, unit, { backend, rate, wordless, models }, checks, stop, (r) => modelName(backend, library.models, r))
      : {
          facts: [],
          prices: [],
          lacks: null,
          unsupported: null,
          notes: 'refused' in plan ? plan.refused : MORE_VALUES,
          bad: 'refused' in plan,
        }
  return (
    <div className="sweep">
      <span>{`选 1–2 项参数，每种组合生成 ${recipe.count} ${unit}。`}</span>
      <AxisFields
        label="横轴"
        otherLabel="纵轴"
        draft={drafts[0]}
        other={drafts[1]}
        optional={false}
        {...{ kinds, recipe, backend, roles }}
        change={change(0)}
      />
      <AxisFields
        label="纵轴"
        otherLabel="横轴"
        draft={drafts[1]}
        other={drafts[0]}
        optional
        {...{ kinds, recipe, backend, roles }}
        change={change(1)}
      />
      <div className="sweep-foot">
        <span className={`bar-status${status.bad ? ' bad' : ''}`} aria-live="polite" aria-atomic="true">
          {status.facts.map(({ text, tip }) => (
            <Tag key={text} tip={tip}>
              {text}
            </Tag>
          ))}
          {status.lacks && (
            <Tag tone="warn" tip={status.lacks.tip}>
              缺 {status.lacks.count} 项
            </Tag>
          )}
          {status.unsupported && <StateBadge state="unsupported" why={status.unsupported} icon={<Off />} />}
          {status.notes}
        </span>
        {/* Waiting is no mistake: aria-disabled keeps the tip of what is left to set in reach. */}
        <button
          className="chip"
          disabled={status.bad || ordering}
          aria-disabled={'waiting' in plan ? 'true' : undefined}
          aria-description={'waiting' in plan ? WAITING : undefined}
          data-tip={'waiting' in plan ? WAITING : undefined}
          onClick={() => {
            if (!('cells' in plan)) return
            salts.set(id, salt)
            create(plan.cells, plan.title, status.prices)
          }}
        >
          {ordering ? '生成中' : '生成网格'}
        </button>
      </div>
    </div>
  )
}

type Grid = { cells: Cell[]; runs: Cell[]; skipped: string[]; title: string }
type Plan = { refused: string } | { waiting: true } | Grid

/** The grid the drafts make, with its title; or that an axis has no values yet, or why they make none. */
function planOf(drafts: [Draft, Draft], recipe: Recipe, backend: BackendInfo, roles: readonly Role[], random: () => number): Plan {
  const axes: Axis[] = []
  const pairs: [Draft, Draft][] = [drafts, [drafts[1], drafts[0]]]
  for (const [draft, other] of pairs) {
    if (!draft.kind) continue
    const axis = toAxis({ ...draft, kind: draft.kind }, other, recipe, backend, random)
    if (typeof axis === 'string') return { refused: axis }
    axes.push(axis)
  }
  // An untouched axis waits only while the grid lacks the second cell it would give; beside two values it is the grid.
  if (drafts.some(untouched) && axes.reduce((n, a) => n * a.values.length, 1) < 2) return { waiting: true }
  const made = sweep(recipe, axes, backend, roles, random)
  if (!('cells' in made)) return made
  const runs = made.cells.filter((c) => !c.blocked)
  return { ...made, runs, title: `对比参数：${axes.map((a) => axisName[a.kind]).join(' × ')}` }
}

const samePick = (a: act.ModelPick, b: act.ModelPick) => a.model === b.model && a.tier === b.tier

/** The models other than the recipe's own that `cells` are made with, each once. */
const othersIn = (cells: Cell[], recipe: Recipe): act.ModelPick[] =>
  cells
    .map(({ recipe: { model, tier } }) => ({ model, tier }))
    .filter((pick, i, picks) => !samePick(pick, recipe) && picks.findIndex((p) => samePick(p, pick)) === i)

/**
 * How many pictures (or videos) a grid of `recipe` makes, in what shape, about how long and what they take (花费未知
 * until each cell's model has its check, or where one may charge and names no price, rather than a figure that leaves
 * some out; a time that leaves out the cells whose check tells none says so) and the `rate` of the server's GPU for a
 * member, each a fact of its own; what of that each cell costs (`prices`); the models that cannot run here (`stop`), as 缺 N 项 with
 * each one's reason in its tip, and so those their check refuses; the cells their model cannot make as named
 * (`blocked`), as 不支持 with why; and in a line, whose cells will not be made and which values it leaves out. It is bad only when none
 * of them can run: a grid that some can run is still worth making, its shape the comparison, a cell its model cannot
 * make added unstarted in its place, and one that cannot run here left to run once fixed.
 */
function summary(
  { cells, skipped, runs }: Grid,
  count: number,
  unit: string,
  { backend, rate, wordless, models }: { backend: BackendInfo; rate: Cost | null; wordless: string | null; models: string[] },
  checks: ModelCheck[] | null,
  stop: (r: Recipe) => string | null,
  nameOf: (r: Recipe) => string,
) {
  const cols = Math.max(...cells.map((c) => c.col)) + 1
  const rows = Math.max(...cells.map((c) => c.row)) + 1
  // Each cell makes the source's count, so a grid of 2 × 1 at 3 each is 2 × 1 × 3 = 6, as many as the budget weighs.
  const shape = count > 1 ? [cols, rows, count] : rows > 1 ? [cols, rows] : []
  const total = `${cells.length * count} ${unit}`
  const answers = checks?.filter((c) => !c.unavailable) ?? null
  const { seconds, partial, costs: sum, refused } = estimateSweep(runs, answers, count)
  const answerOf = (r: Recipe) => answers?.find(({ pick, result }) => samePick(pick, r) && result.ok)?.result
  const unpriced = runs.some(({ recipe: r }) => {
    const answer = answerOf(r)
    return answer && !answer.cost && !answer.rate && mayCharge(backend, r.model)
  })
  const costs = unpriced ? null : sum
  const prices = cells.map((c) => {
    const answer = costs && !c.blocked && answerOf(c.recipe)
    return answer ? priceOf(c.recipe, count, answer) : undefined
  })
  const whys = cells.map((c) => {
    if (c.blocked) return null
    const no = refused.find(({ pick }) => pick.model === c.recipe.model && pick.tier === c.recipe.tier)
    return stop(c.recipe) ?? (no ? (no.result.reason ?? '不支持这些参数') : null)
  })
  // Each model that cannot run once, by its name, with why.
  const lacks = new Map(cells.flatMap((c, i) => (whys[i] ? [[nameOf(c.recipe), whys[i]] as const] : [])))
  const unfit = [...new Set(cells.flatMap((c) => c.blocked ?? []))]
  const out = cells.filter((c, i) => c.blocked || whys[i])
  // A cell its model cannot make is named by its values, one its model cannot run by that model, each once.
  const outNames = [...new Set(out.map((c) => (c.blocked ? c.name : nameOf(c.recipe))))]
  const time = seconds === null ? null : Math.max(1, Math.round(seconds))
  // No amount alone does not mean free: a metered machine or a platform may not have quoted a total.
  let price = '花费未知'
  if (costs?.length) price = `预计花费 ${costs.map(money).join(' + ')}`
  else if (costs && (rate || out.length === cells.length)) price = ''
  else if (costs && runsFree(backend, models)) price = '免费'
  const facts = [
    { text: shape.length ? `${shape.join(' × ')} = ${total}` : total },
    ...(time === null ? [] : [partial ? { text: `至少 ${time} 秒`, tip: '部分格子没有预计时间，未计入' } : { text: `约 ${time} 秒` }]),
    ...(price ? [{ text: price }] : []),
    ...(rate ? [{ text: `${money(rate)}/显卡小时` }] : []),
  ]
  const notes = [
    wordless,
    out.length ? `${outNames.map((name) => `「${name}」`).join('')}的 ${out.length * count} ${unit}无法生成` : '',
    skipped.length ? `跳过 ${skipped.join('；')}` : '',
  ]
    .filter(Boolean)
    .join('；')
  return {
    facts,
    prices,
    lacks: lacks.size ? { count: lacks.size, tip: [...lacks].map(([name, why]) => `${name}：${why}`).join('\n') } : null,
    unsupported: unfit.length ? unfit.join('；') : null,
    notes,
    bad: wordless !== null || out.length === cells.length,
  }
}
