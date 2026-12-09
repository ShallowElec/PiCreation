/**
 * The sweep fields inside a picture's recipe bar: one or two axes, each a kind and its values, how many pictures the
 * grid makes with about how long and what it would take, and 生成网格. The grid itself is `sweep` (shared/sweep.ts).
 */
import { useState, type ReactNode } from 'react'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { canMake, fitChange, money, offersFor, type Recipe, type Role } from '@picreation/kernel/shared/image'
import {
  axisName,
  estimateSweep,
  parseNumbers,
  parseWords,
  sweep,
  type Axis,
  type AxisKind,
  type Cell,
} from '@picreation/kernel/shared/sweep'
import type * as act from '../actions'
import { loraName, modelName, pickTier } from '../labels'
import type { Store } from '../store'
import { Chip as Tag } from '../ui/labels'
import { Chip, MenuItem, NameChip } from './controls'
import { useCheck, type ModelCheck } from './hooks/useCheck'

const KINDS: AxisKind[] = ['cfg', 'seed', 'steps', 'model', 'lora', 'prompt', 'sampler']

const PLACEHOLDER: Record<AxisKind, string> = {
  seed: '1, 2, 3 或 随机 4',
  cfg: '3, 5, 7',
  steps: '20, 30, 40',
  model: '',
  lora: '权重：0.4, 0.7, 1',
  prompt: '换成：蓝, 绿',
  sampler: '',
}

/** An axis as it is being written: the fields of every kind are kept, so switching kinds back and forth loses nothing. */
interface Draft {
  kind: AxisKind | null
  text: string
  search: string
  lora: string
  /** The models or samplers picked; null until changed, for the kind's own defaults. */
  picks: string[] | null
}

const empty = (kind: AxisKind | null): Draft => ({ kind, text: '', search: '', lora: '', picks: null })

/** The 质量 a model axis makes model `model`'s cells at: the recipe's own where the model has it, as fitting keeps it. */
const tierFor = (recipe: Recipe, model: string, backend: BackendInfo) => fitChange(recipe, { model }, backend).tier

/**
 * What a model or sampler axis can pick from, and what it starts with: the recipe's own model or sampler, so a model
 * axis adds another model, perhaps a paid one, only when it is picked. A model is listed once, as the 模型库 lists
 * it, however many places offer it, with the 质量 its cells are made at as a chip of its own.
 */
function options(
  kind: 'model' | 'sampler',
  recipe: Recipe,
  backend: BackendInfo,
): { all: { key: string; label: ReactNode }[]; picked: string[] } {
  if (kind === 'sampler') {
    const all = offersFor(backend, recipe.model).samplers.map((s) => ({ key: s, label: s }))
    return { all, picked: [recipe.sampler] }
  }
  const models = backend.models.filter(
    (m, i, every) => every.findIndex((o) => o.id === m.id) === i && canMake(backend, m.id, recipe.output),
  )
  const all = models.map((m) => ({
    key: m.id,
    label: <NameChip name={m.name} chip={pickTier(backend, { model: m.id, tier: tierFor(recipe, m.id, backend) })} />,
  }))
  return { all, picked: [recipe.model] }
}

/** The axis a draft says, or why it says none. */
function toAxis(draft: Draft & { kind: AxisKind }, recipe: Recipe, backend: BackendInfo, random: () => number): Axis | string {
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
      return typeof values === 'string' ? values : { kind, id, name: loraName(offers, id), values }
    }
    case 'prompt':
      return { kind, search: draft.search.trim(), values: parseWords(text) }
    case 'model': {
      const picks = draft.picks ?? options(kind, recipe, backend).picked
      const values = picks.map((model) => {
        const tier = tierFor(recipe, model, backend)
        return { model, tier, name: modelName(backend, [], { model, tier, refs: recipe.refs }) }
      })
      return { kind, values }
    }
    case 'sampler':
      return { kind, values: draft.picks ?? options(kind, recipe, backend).picked }
  }
}

/** One axis: its kind, then its values in the form the kind takes. */
function AxisFields({
  label,
  draft,
  optional,
  recipe,
  backend,
  change,
}: {
  label: string
  draft: Draft
  optional: boolean
  recipe: Recipe
  backend: BackendInfo
  change(draft: Draft): void
}) {
  const { kind } = draft
  const set = (patch: Partial<Draft>) => change({ ...draft, ...patch })
  const loras = offersFor(backend, recipe.model).loras
  const lora = draft.lora || recipe.loras[0]?.id || loras[0]?.id || ''
  const listed = kind === 'model' || kind === 'sampler' ? kind : null
  const picking = listed && options(listed, recipe, backend)
  const picks = draft.picks ?? picking?.picked ?? []
  return (
    <div className="sweep-axis">
      <span className="sweep-label">{label}</span>
      <Chip label={kind ? axisName[kind] : '无'} title={`${label}参数`}>
        {(close) =>
          [...(optional ? [null] : []), ...KINDS].map((k) => (
            <MenuItem
              key={k ?? ''}
              picked={k === kind}
              onPick={() => {
                if (k !== kind) change({ ...draft, kind: k, picks: null })
                close()
              }}
            >
              {k ? axisName[k] : '无'}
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
      {listed && picking && (
        <Chip label={`${picks.length} 个${axisName[listed]}`} title={`${label}的${axisName[listed]}`}>
          {() =>
            picking.all.map((o) => (
              <button
                key={o.key}
                className="menu-item"
                role="menuitemcheckbox"
                aria-checked={picks.includes(o.key)}
                onClick={() => set({ picks: picks.includes(o.key) ? picks.filter((p) => p !== o.key) : [...picks, o.key] })}
              >
                {o.label}
                <span className="menu-check">{picks.includes(o.key) ? '✓' : '+'}</span>
              </button>
            ))
          }
        </Chip>
      )}
      {kind && !picking && (
        <input
          className="sweep-values"
          aria-label={`${label}的值`}
          placeholder={PLACEHOLDER[kind]}
          value={draft.text}
          onChange={(e) => set({ text: e.target.value })}
        />
      )}
    </div>
  )
}

/**
 * The sweep fields of picture `id`'s bar. The estimate takes each cell's model's check, of the picture's recipe fitted
 * to that model; its pictures each make `recipe.count`, so a priced check counts that many times too.
 */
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
  create(cells: Cell[], title: string): void
}) {
  const [drafts, setDrafts] = useState<[Draft, Draft]>([empty('cfg'), empty(null)])
  const [salt] = useState(() => Math.floor(Math.random() * 2 ** 32))
  // The same draws on every render, so the seeds shown, the one a sweep fixes and those 随机 draws, are the ones made.
  let draws = 0
  const random = () => ((salt + ++draws * 0x9e3779b9) >>> 0) / 2 ** 32
  const plan = planOf(drafts, recipe, backend, roles, random)
  const change = (i: 0 | 1) => (draft: Draft) => setDrafts((d) => (i === 0 ? [draft, d[1]] : [d[0], draft]))
  const checks = useCheck(store, id, 'cells' in plan ? othersIn(plan.cells, recipe) : [])
  const status = 'refused' in plan ? { facts: [], notes: plan.refused, bad: true } : summary(plan, recipe, checks)
  return (
    <div className="sweep">
      <AxisFields label="横轴" draft={drafts[0]} optional={false} recipe={recipe} backend={backend} change={change(0)} />
      <AxisFields label="纵轴" draft={drafts[1]} optional recipe={recipe} backend={backend} change={change(1)} />
      <div className="sweep-foot">
        <span className={`bar-status${status.bad ? ' bad' : ''}`}>
          {status.facts.map((fact) => (
            <Tag key={fact}>{fact}</Tag>
          ))}
          {status.notes}
        </span>
        <button className="chip" disabled={status.bad} onClick={() => 'cells' in plan && create(plan.cells, plan.title)}>
          生成网格
        </button>
      </div>
    </div>
  )
}

type Plan = { refused: string } | { cells: Cell[]; skipped: string[]; title: string }

/** The grid the drafts make, with its title, or why they make none. */
function planOf(drafts: Draft[], recipe: Recipe, backend: BackendInfo, roles: readonly Role[], random: () => number): Plan {
  const axes: Axis[] = []
  for (const draft of drafts) {
    if (!draft.kind) continue
    const axis = toAxis({ ...draft, kind: draft.kind }, recipe, backend, random)
    if (typeof axis === 'string') return { refused: axis }
    axes.push(axis)
  }
  const made = sweep(recipe, axes, backend, roles, random)
  return 'refused' in made ? made : { ...made, title: `参数网格：${axes.map((a) => axisName[a.kind]).join(' × ')}` }
}

const samePick = (a: act.ModelPick, b: act.ModelPick) => a.model === b.model && a.tier === b.tier

/** The models other than the recipe's own that `cells` are made with, each once. */
const othersIn = (cells: Cell[], recipe: Recipe): act.ModelPick[] =>
  cells
    .map(({ recipe: { model, tier } }) => ({ model, tier }))
    .filter((pick, i, picks) => !samePick(pick, recipe) && picks.findIndex((p) => samePick(p, pick)) === i)

/**
 * How many pictures (or videos) a grid of `recipe` makes, in what shape, about how long and what they take (花费未知
 * until each cell's model has its check, rather than a figure that leaves some out), each a fact of its own; and in
 * words, how many of them cannot run and why a model's check refuses them, and which values it leaves out. It is bad
 * only when none of them can run: a grid that some can run is still worth making whole, its shape the comparison.
 */
function summary({ cells, skipped }: { cells: Cell[]; skipped: string[] }, recipe: Recipe, checks: ModelCheck[] | null) {
  const n = cells.length
  const unit = recipe.output === 'video' ? '段' : '张'
  const cols = Math.max(...cells.map((c) => c.col)) + 1
  const rows = Math.max(...cells.map((c) => c.row)) + 1
  const { seconds, costs, refused } = estimateSweep(cells, checks, recipe.count)
  const blocked = cells.filter((c) => refused.some(({ pick }) => pick.model === c.recipe.model && pick.tier === c.recipe.tier)).length
  const facts = [
    rows > 1 ? `${cols} × ${rows} = ${n} ${unit}` : `${n} ${unit}`,
    seconds !== null ? `约 ${Math.max(1, Math.round(seconds))} 秒` : '',
    !costs ? '花费未知' : costs.length ? `预计花费 ${costs.map(money).join(' + ')}` : '',
  ].filter(Boolean)
  const notes = [
    blocked ? `${blocked} ${unit}无法生成` : '',
    ...refused.map((c) => `${c.model}：${c.result.reason ?? '不支持这些参数'}`),
    skipped.length ? `跳过 ${skipped.join('；')}` : '',
  ]
    .filter(Boolean)
    .join('；')
  return { facts, notes, bad: blocked === n }
}
