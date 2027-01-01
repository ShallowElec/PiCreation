import { AsyncLocalStorage } from 'node:async_hooks'
import type { BackendInfo, BackendModel, BackendSummary } from './shared/api'
import type { ComputeTarget, CreationBrief } from './shared/creation'
import { creativePlan } from './shared/creativePlan'
import {
  canMake,
  canMakeFromText,
  inputIssue,
  placeOf,
  runnableModels,
  speechBlocker,
  speechModels,
  type Offering,
  type Recipe,
  type Role,
} from './shared/image'
import { costsNothing } from './shared/models'
import { KernelError } from './shared/rpc'

/** The built-in agent can be steered while a tool awaits a price, an approval or a place in the queue. */
export type TurnLimits = Pick<CreationBrief, 'compute' | 'downloadLimit'> & {
  /** A cap on new orders, shared with continuations of the same request, never with the next commission. */
  pictures?: { ordered: number; remaining?: number; fixedSeed?: boolean; firstBatchOnly?: boolean }
}
export type ComputeScope = ComputeTarget | Readonly<TurnLimits & { reserveComponent?(bytes: number | undefined): void }>
export const targetOf = (scope: ComputeScope | undefined) => (typeof scope === 'object' ? scope.compute : scope)

/** A queued run can start in the async context of an unrelated run that freed its slot. */
export const runCompute = new AsyncLocalStorage<ComputeScope | undefined>()

export function matchesCompute(
  backend: Pick<BackendSummary, 'cloud' | 'machine'> | undefined,
  target: ComputeTarget,
  cloud = backend?.cloud,
): boolean {
  if (!backend) return false
  if (cloud) return target === 'cloud'
  return target === 'owned' || target === (backend.machine === undefined ? 'local' : 'remote')
}

export const localStudio = (model: BackendModel, backend: BackendSummary | undefined) =>
  backend?.local && !backend.machine && costsNothing(backend, model) ? model.creative?.studio : undefined

export function computeModels(info: BackendInfo, target: ComputeTarget): BackendInfo['models'] {
  return runnableModels(info, true).filter((model) => {
    const backend = info.backends.find((b) => b.id === model.backend)
    if (model.capabilities.some((c) => c.startsWith('studio-')) && !localStudio(model, backend)) return false
    return !backend?.machineOffline && !backend?.library?.unsupported && matchesCompute(backend, target)
  })
}

const locations = { local: '本机', remote: '自有远程机器', owned: '本机或自有远程机器', cloud: '云平台' }

/** Turned down for a limit the person set in words (`TurnLimits`), which a yes of theirs does not lift. */
export class LimitRefusal extends KernelError {
  /** What the person reads of it, where `message` is for the model. */
  readonly why: string
  constructor(message: string, why = message) {
    super('refused', message)
    this.why = why
  }
}

export const computeRefusal = (target: ComputeTarget) =>
  new LimitRefusal(`未执行：本次仅允许在${locations[target]}运行。请检查模型和运行位置。`)

const located = (info: Offering | undefined): info is BackendInfo => !!info && 'backends' in info && 'runsOn' in info

/** Resolve the location against the whole catalogue. Removing another offer first could silently move a model. */
export function selectedOffering(
  info: Offering | undefined,
  target: ComputeTarget,
  choice?: string | ReadonlyMap<string, string>,
): BackendInfo {
  if (!located(info)) throw computeRefusal(target)
  const allowed = computeModels(info, target)
  for (const reader of speechModels(info)) {
    const backend = info.backends.find((b) => b.id === reader.backend)
    if (!allowed.includes(reader) && !backend?.library?.unsupported && matchesCompute(backend, target)) allowed.push(reader)
  }
  const models = allowed.filter(({ id, backend }) =>
    typeof choice === 'string' ? choice === backend : (choice?.get(id) ?? placeOf(info, id)) === backend,
  )
  return { ...info, models }
}

/** Only an implicit choice may fall back to a different model, never to a different compute target. */
export function chooseModel(
  info: Offering,
  target: ComputeTarget,
  requested: Recipe | (Pick<Recipe, 'output'> & { model?: string | undefined; prompt?: string }),
  preferred?: string,
  inputs?: readonly Role[],
): string {
  if ('speech' in requested && requested.speech) {
    const problem = speechBlocker(info, requested)
    if (problem) throw new KernelError('refused', problem)
    return requested.model
  }
  // A studio recipe uses its frozen sources, never a generic model chosen by output type.
  if ('creation' in requested && requested.creation?.studio) {
    const { problem } = creativePlan(info, requested, [])
    if (problem) throw new KernelError('refused', problem)
    return requested.model
  }
  const { output, model: explicit, prompt } = requested
  const prompted = output === 'image' && (prompt === undefined ? !inputs?.length : !!prompt.trim())
  const works = (model: Offering['models'][number]) => {
    // An empty list means a new card without pictures. An existing recipe's lines are checked at run time.
    if (prompted && inputs?.length === 0) return canMakeFromText(model, output)
    if (prompted && model.takes && !model.takes.includes('prompt')) return false
    return canMake(info, model.id, output) && (!inputs || !inputIssue(info, model.id, output, inputs))
  }
  const first = explicit ?? preferred
  if (first !== undefined && info.models.some((m) => m.id === first && works(m))) return first
  const other = explicit === undefined && info.models.find(works)
  if (other) return other.id
  throw new LimitRefusal(
    `No runnable ${output} model${explicit ? ` (${explicit})` : ''} for these inputs on ${target} compute. ` +
      'Call find_models. If a backend needs choosing, use runOn via do_actions first; otherwise call prepare_compute. Do not switch compute targets.',
    computeRefusal(target).message,
  )
}
