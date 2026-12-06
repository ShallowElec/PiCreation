/**
 * What an older result of a picture was made with differently from its current result: what the focus view's history
 * cards mark with a chip each, and the inspector marks on the older result's recipe.
 */
import { roleName, type Recipe, type Result } from '@picreation/kernel/shared/image'
import { tierName } from '../labels'

/** A kind of difference, which has one chip; in the order the chips stand. */
const DIFF_KINDS = ['prompt', 'model', 'seed', 'size', 'inputs', 'settings'] as const
export type DiffKind = (typeof DIFF_KINDS)[number]

export const diffName: Record<DiffKind, string> = {
  prompt: '描述',
  model: '模型',
  seed: '种子',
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
  /** Absent for the description, which is too long to show twice: it only says that it differs. */
  values?: { then: string; now: string }
}

/** How the fields `differences` counts as settings read, by recipe field. The seed field is the `seed` the run drew. */
const SETTINGS: Partial<Record<keyof Recipe, { label: string; show?(r: Recipe): string }>> = {
  output: { label: '生成', show: (r) => (r.output === 'video' ? '视频' : r.output === 'audio' ? '声音' : '图片') },
  negative: { label: '不要出现', show: (r) => r.negative || '无' },
  tier: { label: '档位', show: (r) => tierName(r.tier) },
  loras: { label: 'LoRA', show: (r) => (r.loras.length ? r.loras.map((l) => `${l.id} ${l.strength}`).join('、') : '无') },
  sampler: { label: '采样器' },
  scheduler: { label: '调度器' },
  vae: { label: 'VAE', show: (r) => r.vae || '模型自带' },
  steps: { label: '步数' },
  cfg: { label: '引导' },
  shift: { label: '偏移' },
  count: { label: '张数' },
  duration: { label: '时长', show: (r) => `${r.duration} 秒` },
  fps: { label: '帧率', show: (r) => `${r.fps} 帧/秒` },
  strength: { label: '重绘强度' },
  control: { label: '构图控制', show: (r) => `${r.control.kind || '默认'} ${r.control.strength}` },
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

/**
 * What result `then` was made with differently from `now`, in the order of DIFF_KINDS; none when either was not made
 * here (an imported picture). `name` reads a recipe's model and an input's picture as the user knows them.
 */
export function differences(
  then: Result | undefined,
  now: Result | undefined,
  name: { model(r: Recipe): string; node(id: string): string },
): Difference[] {
  const [a, b] = [then?.made, now?.made]
  if (!a || !b) return []
  const [r, s] = [a.recipe, b.recipe]
  const out: Difference[] = []
  if (r.prompt !== s.prompt) out.push({ kind: 'prompt', field: 'prompt', label: '描述不同' })
  if (r.model !== s.model) out.push({ kind: 'model', field: 'model', label: '模型', values: { then: name.model(r), now: name.model(s) } })
  if (a.seed !== b.seed) out.push({ kind: 'seed', field: 'seed', label: '种子', values: { then: String(a.seed), now: String(b.seed) } })
  if (r.width !== s.width || r.height !== s.height) {
    out.push({ kind: 'size', field: 'size', label: '尺寸', values: { then: `${r.width}×${r.height}`, now: `${s.width}×${s.height}` } })
  }
  // An input differs when it was added, taken away or given another role; a new picture upstream is the same input.
  const roles = (inputs: typeof a.inputs, node: string) =>
    inputs
      .filter((i) => i.node === node)
      .map((i) => roleName[i.role])
      .sort()
      .join('、') || '无'
  for (const node of new Set([...a.inputs, ...b.inputs].map((i) => i.node))) {
    const [was, is] = [roles(a.inputs, node), roles(b.inputs, node)]
    if (was !== is)
      out.push({ kind: 'inputs', field: `input ${node}`, label: `输入「${name.node(node)}」`, values: { then: was, now: is } })
  }
  for (const [key, setting] of Object.entries(SETTINGS) as [keyof Recipe, { label: string; show?(r: Recipe): string }][]) {
    if (same(r[key], s[key])) continue
    const show = setting.show ?? ((x: Recipe) => String(x[key]))
    out.push({ kind: 'settings', field: key, label: setting.label, values: { then: show(r), now: show(s) } })
  }
  return out
}

/** The chips for `diffs`: one per kind that differs, in order, at most three, the third saying how many more when they are more. */
export function diffChips(diffs: readonly Difference[]): ({ kind: DiffKind } | { more: number })[] {
  const kinds = DIFF_KINDS.filter((k) => diffs.some((d) => d.kind === k))
  return kinds.length <= 3 ? kinds.map((kind) => ({ kind })) : [{ kind: kinds[0]! }, { kind: kinds[1]! }, { more: kinds.length - 2 }]
}

/** A difference as one line: its name, and its value then → now. */
export const diffLine = (d: Difference): string => (d.values ? `${d.label}：${d.values.then} → ${d.values.now}` : d.label)
