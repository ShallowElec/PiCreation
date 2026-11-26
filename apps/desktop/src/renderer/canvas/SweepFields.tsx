/**
 * The sweep fields inside a picture's recipe bar: one or two axes, each a kind and its values, how many pictures the
 * grid makes with about how long and what it would take, and 生成网格. The grid itself is `sweep` (shared/sweep.ts).
 */
import type { CheckResult } from '@picreation/plugin-api'
import { useState } from 'react'
import type { BackendInfo } from '@picreation/kernel/shared/api'
import { canMake, money, offersFor, type Recipe, type Role } from '@picreation/kernel/shared/image'
import { axisName, parseNumbers, parseWords, sweep, type Axis, type AxisKind, type Cell } from '@picreation/kernel/shared/sweep'
import { loraName, modelName } from '../labels'
import { Chip, MenuItem } from './controls'

const KINDS: AxisKind[] = ['cfg', 'seed', 'steps', 'model', 'lora', 'prompt', 'sampler']

const PLACEHOLDER: Record<AxisKind, string> = {
  seed: '1, 2, 3 或 随机 4',
  cfg: '3, 5, 7',
  steps: '20, 30, 40',
  model: '',
  lora: '强度：0.4, 0.7, 1',
  prompt: '换成：蓝, 绿',
  sampler: '',
}

/** An axis as it is being written: the fields of every kind are kept, so switching kinds back and forth loses nothing. */
interface Draft {
  kind: AxisKind | null
  text: string
  search: string
  lora: string
  /** The models (as `model/tier`) or samplers picked; null until changed, for the kind's own defaults. */
  picks: string[] | null
}

const empty = (kind: AxisKind | null): Draft => ({ kind, text: '', search: '', lora: '', picks: null })

const pickKey = (model: string, tier: string) => `${model}\n${tier}`

/** What a model or sampler axis can pick from, and what it starts with: every model that can make the output, and the recipe's sampler. */
function options(kind: 'model' | 'sampler', recipe: Recipe, backend: BackendInfo) {
  if (kind === 'sampler') {
    const all = offersFor(backend, recipe.model).samplers.map((s) => ({ key: s, label: s }))
    return { all, picked: [recipe.sampler] }
  }
  const models = backend.models.filter((m) => canMake(backend, m.id, recipe.output))
  const all = models.flatMap((m) => m.tiers.map((tier) => ({ key: pickKey(m.id, tier), label: modelName(backend, m.id, tier) })))
  const picked = models.flatMap((m) => {
    const tier = m.tiers.includes(recipe.tier) ? recipe.tier : m.tiers[0]
    return tier === undefined ? [] : [pickKey(m.id, tier)]
  })
  return { all, picked }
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
      const values = picks.map((key) => {
        const [model = '', tier = ''] = key.split('\n')
        return { model, tier, name: modelName(backend, model, tier) }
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
      <Chip label={kind ? axisName[kind] : '无'} title={`${label}扫描什么`}>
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
        <Chip label={loraName({ loras }, lora) || '选 LoRA'} title="扫描哪个 LoRA 的强度">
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
          placeholder="描述里要替换的词"
          value={draft.search}
          onChange={(e) => set({ search: e.target.value })}
        />
      )}
      {listed && picking && (
        <Chip label={`${picks.length} 个${axisName[listed]}`} title={`${label}的${axisName[listed]}`}>
          {() =>
            picking.all.map((o) => (
              <MenuItem
                key={o.key}
                picked={picks.includes(o.key)}
                onPick={() => set({ picks: picks.includes(o.key) ? picks.filter((p) => p !== o.key) : [...picks, o.key] })}
              >
                {o.label}
              </MenuItem>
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
 * The sweep fields of a picture's bar. `check` is the picture's own check, which the estimate takes once per cell; its
 * pictures each make `recipe.count`, so a priced check counts that many times too.
 */
export function SweepFields({
  recipe,
  backend,
  roles,
  check,
  create,
}: {
  recipe: Recipe
  backend: BackendInfo
  roles: readonly Role[]
  check: CheckResult | undefined
  create(cells: Cell[], title: string): void
}) {
  const [drafts, setDrafts] = useState<[Draft, Draft]>([empty('cfg'), empty(null)])
  const [salt] = useState(() => Math.floor(Math.random() * 2 ** 32))
  // The same draws on every render, so the seeds shown, the one a sweep fixes and those 随机 draws, are the ones made.
  let draws = 0
  const random = () => ((salt + ++draws * 0x9e3779b9) >>> 0) / 2 ** 32
  const plan = planOf(drafts, recipe, backend, roles, random)
  const change = (i: 0 | 1) => (draft: Draft) => setDrafts((d) => (i === 0 ? [draft, d[1]] : [d[0], draft]))
  const status = 'refused' in plan ? { text: plan.refused, bad: true } : { text: summary(plan, recipe.count, check), bad: false }
  return (
    <div className="sweep">
      <AxisFields label="横轴" draft={drafts[0]} optional={false} recipe={recipe} backend={backend} change={change(0)} />
      <AxisFields label="纵轴" draft={drafts[1]} optional recipe={recipe} backend={backend} change={change(1)} />
      <div className="sweep-foot">
        <span className={`bar-status${status.bad ? ' bad' : ''}`}>{status.text}</span>
        <button className="chip" disabled={'refused' in plan} onClick={() => 'cells' in plan && create(plan.cells, plan.title)}>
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
  return 'refused' in made ? made : { ...made, title: `扫描：${axes.map((a) => axisName[a.kind]).join(' × ')}` }
}

/** How many pictures a grid makes, in what shape, about how long and what they take, and which models it leaves out. */
function summary({ cells, skipped }: { cells: Cell[]; skipped: string[] }, count: number, check: CheckResult | undefined): string {
  const n = cells.length
  const cols = Math.max(...cells.map((c) => c.col)) + 1
  const rows = Math.max(...cells.map((c) => c.row)) + 1
  const ok = check?.ok ? check : undefined
  const cost = ok?.cost ? `预计花费 ${money({ ...ok.cost, amount: ok.cost.amount * count * n })}` : ''
  return [
    rows > 1 ? `${cols} × ${rows} = ${n} 张` : `${n} 张`,
    ok?.seconds !== undefined ? `约 ${Math.max(1, Math.round(ok.seconds * n))} 秒` : '',
    cost,
    skipped.length ? `跳过 ${skipped.join('；')}` : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
