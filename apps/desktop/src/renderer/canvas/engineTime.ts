import type { ProjectDocument } from '@picreation/core'
import type { BackendInfo, BackendModel } from '@picreation/kernel/shared/api'
import {
  canMake,
  fitBlocker,
  inputIssue,
  placeOf,
  PROMPT,
  runRecipe,
  runSockets,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import { compareEngines, workload, type EnginePerformance } from '@picreation/kernel/shared/performance'
import type { State } from '../store'

/** A draft has no node to look up yet. Its sockets include the pictures its settings will add. */
export interface PicturePlan {
  recipe: Recipe
  sockets: readonly Socket[]
}

/** Multi-selection and edit tools choose a place without implying a particular generation workload. */
export interface ForRun {
  node?: string | undefined
  draft?: PicturePlan | undefined
}

export function planOf(doc: ProjectDocument, info: BackendInfo, node: string, recipe: Recipe): PicturePlan {
  return { recipe: runRecipe(doc, node, recipe), sockets: runSockets(doc, node, recipe, info) }
}

/** Check each backend's own capabilities, rather than the first listing of the shared model. */
export function incompatible(info: BackendInfo, m: BackendModel, plan: PicturePlan | undefined): string | null {
  if (m.lacking?.length) return m.note || `缺少：${m.lacking.join('、')}`
  if (!plan) return null
  const { recipe, sockets } = plan
  const here = { models: [m], backends: info.backends }
  if (!canMake(here, m.id, recipe.output)) return '不支持当前输出类型'
  // An alternate file has its own id. Keep the requested settings, not the ones switching to it would fit.
  const requested = recipe.model === m.id ? recipe : { ...recipe, model: m.id }
  return fitBlocker(here, requested) ?? inputIssue(here, m.id, recipe.output, sockets)
}

/** A text wire changes the prompt, not the number of pictures sent to the engine. */
export const workOf = ({ recipe, sockets }: PicturePlan) =>
  workload(
    recipe,
    sockets.flatMap((role) => (role === PROMPT ? [] : [{ role }])),
  )

export function sourceOf({ source, samples }: EnginePerformance): string | undefined {
  if (source === 'local') return samples ? `本机实测 · ${samples} 次` : '本机实测'
  if (source === 'standard') return '标准测试'
  if (source === 'upstream') return '上游测试'
  return undefined
}

/** One result, before the card counts copies or adds edit steps. A declared time never becomes a measurement. */
export function engineTime(
  { backend, gpu }: Pick<State, 'backend' | 'gpu'>,
  model: string,
  plan: () => PicturePlan,
  checked?: number,
): { seconds?: number; timing?: string } {
  const at = placeOf(backend, model)
  const engine = backend.backends.find((b) => b.id === at)
  if (engine?.local) {
    const match = compareEngines(backend, model, gpu.devices, workOf(plan())).get(engine.id)
    if (match?.seconds !== undefined) return { seconds: match.seconds, timing: `${engine.name} · ${sourceOf(match)}` }
  }
  const seconds = checked ?? backend.models.find((m) => m.id === model && m.backend === at)?.seconds
  return seconds === undefined ? {} : { seconds }
}
