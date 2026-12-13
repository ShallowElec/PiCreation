import type { CheckResult, Cost } from '@picreation/plugin-api'
import type { BackendInfo, RunState } from '@picreation/kernel/shared/api'
import { currentResult, fitChange, inputEdges, placeOf, readImage, stepChain, sumCosts } from '@picreation/kernel/shared/image'
import { chain, failedStep } from '@picreation/kernel/shared/steps'
import { useEffect, useMemo, useState } from 'react'
import type * as act from '../../actions'
import { api } from '../../bridge'
import { modelName } from '../../labels'
import { useEditSteps } from '../../registry'
import { useStore, type Store } from '../../store'
import { BLOCKED, stateTip } from '../../ui/labels'
import { checkStepsOnce, stepChecksKey, useStepChecks } from '../EditLayer'
import { blockerWords, runStepOf, type RunStep } from '../stepState'

/** What a backend says about running a picture's recipe with one model: `model` is how that model is named. */
export interface ModelCheck {
  pick: act.ModelPick
  model: string
  result: CheckResult
}

/**
 * Where each of `models` runs and whether that backend can run now, as one value that changes when either does: the
 * kernel checks a run on that backend, so choosing another in 运行于, or the chosen one becoming ready, asks again.
 */
export function placesKey(info: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>, models: readonly string[]): unknown[] {
  return models.map((model) => {
    const at = placeOf(info, model)
    const b = info.backends.find((x) => x.id === at)
    return [at ?? null, b?.ready ?? false, b?.missing ?? null]
  })
}

/** How long a check waits after the last change, so typing or dragging a slider asks once. */
const CHECK_AFTER_MS = 400

/**
 * What the backends say about running the picture as it is now, with its own model and then each of `others`: why it
 * would not run, or about how long it would take and what it would cost.
 */
export function useCheck(store: Store, id: string, others: act.ModelPick[]): ModelCheck[] | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const recipe = readImage(doc.nodes[id])?.recipe
  const key = recipe
    ? JSON.stringify([
        recipe,
        others,
        inputEdges(doc, id).map((e) => [e.role, e.edge.from.node]),
        placesKey(backend, [recipe.model, ...others.map((o) => o.model)]),
      ])
    : ''
  const [result, setResult] = useState<ModelCheck[] | null>(null)
  useEffect(() => {
    if (!key || !recipe) return
    let live = true
    const timer = setTimeout(() => {
      const picks = [{ model: recipe.model, tier: recipe.tier }, ...others]
      void Promise.allSettled(picks.map((pick, i) => api.check(id, i ? fitChange(recipe, pick, backend) : undefined))).then((settled) => {
        // A check that cannot be made says why, as its model's refusal, beside the others; the picture's own check
        // alone says nothing, and the run itself reports what goes wrong.
        const checks = settled.flatMap((s, i) => {
          const pick = picks[i] ?? { model: '', tier: '' }
          const model = modelName(backend, library, { ...pick, refs: recipe.refs })
          if (s.status === 'fulfilled') return [{ pick, model, result: s.value }]
          const reason = s.reason instanceof Error ? s.reason.message : String(s.reason)
          return picks.length > 1 ? [{ pick, model, result: { ok: false, reason } }] : []
        })
        if (live) setResult(checks.length ? checks : null)
      })
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the checks depend on
  }, [key, id])
  return result
}

/**
 * What running each of pictures `ids` once, as it is, would take and cost all together, as their 全部生成 does: the
 * backends' checks summed, a picture's time and cost times how many it makes. Null until they have answered; a picture without a
 * recipe, or one its backend would not run, adds nothing, as its own run reports what keeps it from running.
 */
export function useEstimate(store: Store, ids: readonly string[]): { seconds?: number; costs: Cost[] } | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe }] : []
  })
  const key = JSON.stringify(
    recipes.map(({ id, recipe }) => [
      id,
      recipe,
      inputEdges(doc, id).map((e) => [e.role, e.edge.from.node]),
      placesKey(backend, [recipe.model]),
    ]),
  )
  const [result, setResult] = useState<{ seconds?: number; costs: Cost[] } | null>(null)
  useEffect(() => {
    if (!recipes.length) return
    let live = true
    const timer = setTimeout(() => {
      void Promise.allSettled(recipes.map(({ id }) => api.check(id))).then((settled) => {
        const fine = settled.flatMap((s, i) =>
          s.status === 'fulfilled' && s.value.ok ? [{ ...s.value, count: recipes[i]?.recipe.count ?? 1 }] : [],
        )
        const timed = fine.flatMap(({ seconds, count }) => (seconds === undefined ? [] : [seconds * count]))
        const costs = sumCosts(fine.flatMap(({ cost, count }) => (cost ? [{ ...cost, amount: cost.amount * count }] : [])))
        if (live) setResult({ ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}), costs })
      })
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the checks depend on
  }, [key])
  return result
}

/** What a picture's run button runs of its edit steps after making it: what they take and cost, and where they stop. */
export interface StepsEstimate {
  costs: Cost[]
  seconds?: number
  /** The first step that cannot run, by its name, and why, as its card says it: the run stops there. */
  stop?: { name: string; tip: string }
}

const NO_STEPS: StepsEstimate = { costs: [] }

/**
 * What picture `id`'s edit steps that are on would take and cost when its run button makes it again, which runs them
 * after it (`Session.generate`): what `checkSteps` says, up to the first that cannot run, as the kernel runs and weighs
 * them, and that step, where the run stops. They are checked from the picture they read now, which the new one
 * replaces; none while no step is on. A check that fails adds nothing, as in the kernel's estimate: the run reports
 * what goes wrong.
 */
export function useStepsCost(store: Store, id: string): StepsEstimate {
  const kinds = useEditSteps(store)
  const key = useStore(store, (s) => {
    const p = readImage(s.doc.nodes[id])
    return p?.steps.some((step) => step.on) ? stepChecksKey(p, s.backend) : null
  })
  const [estimate, setEstimate] = useState<StepsEstimate>(NO_STEPS)
  useEffect(() => {
    if (key === null) return
    let live = true
    const timer = setTimeout(() => {
      const on = readImage(store.state.doc.nodes[id])?.steps.filter((step) => step.on) ?? []
      void checkStepsOnce(store, id, key).then(
        (checks) => {
          const run = checks.filter((c) => on.some((step) => step.id === c.id))
          const until = run.findIndex((c) => c.blocker !== undefined)
          const ran = until < 0 ? run : run.slice(0, until)
          const timed = ran.flatMap((c) => c.seconds ?? [])
          const blocked = run[until]
          const words = blockerWords(blocked)
          const kind = on.find((step) => step.id === blocked?.id)?.kind ?? ''
          if (live)
            setEstimate({
              costs: sumCosts(ran.flatMap((c) => c.costs)),
              ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
              ...(words ? { stop: { name: kinds.get(kind)?.data.name ?? BLOCKED.uninstalled, tip: words.tip } } : {}),
            })
        },
        () => live && setEstimate(NO_STEPS),
      )
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [store, id, key, kinds])
  return key === null ? NO_STEPS : estimate
}

/** What a failed run of a picture says where it shows: on its card, in its focus view and in the inspector's 状态. */
export interface Failure {
  /**
   * Why it failed: when it stopped on an edit step, the step's name, with its blocker's word while that holds, and the
   * run's message, 「「放大」不支持：…」 or 「「放大」：…」; else the run's own message.
   */
  line: string
  /** The edit step it stopped on, while nothing that step reads has changed (`failedStep`). */
  step?: string
  /**
   * That step's check still has a blocker, the one the run failed on or another. The step is the first out of date, so
   * running the steps again would stop on it at once; the way on is to edit it.
   */
  stuck: boolean
  /** That step's check has not come yet, so whether it is `stuck` is not known, and no 重试 is offered until it is. */
  checking: boolean
}

/**
 * Picture `id`'s failed run `run` in words (`Failure`); undefined while it did not fail. The step is named as the edit
 * view names it, with the word its badge there gives it while the blocker holds, as the run button's tip does
 * (`useStepsCost`), so the three agree. Its steps are checked only while the run failed on one.
 */
export function useFailure(store: Store, id: string, run: RunState | undefined): Failure | undefined {
  const kinds = useEditSteps(store)
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = useMemo(() => readImage(node), [node])
  const failed = p ? failedStep(chain(currentResult(p)?.asset ?? null, p.steps, p.outputs), run) : undefined
  const { checks, checked } = useStepChecks(store, id, failed ? p : null, kinds)
  if (run?.state !== 'failed') return undefined
  if (!failed) return { line: run.message, stuck: false, checking: false }
  const check = checks.get(failed.step)
  const stuck = check?.blocker !== undefined
  const kind = p?.steps.find((s) => s.id === failed.step)?.kind ?? ''
  const name = `「${kinds.get(kind)?.data.name ?? BLOCKED.uninstalled}」`
  // Once the blocker is gone the failure is said by the 失败 badge or icon beside the line, so it gives no word of its own.
  const word = (stuck && blockerWords(check)?.word) || ''
  return { line: stateTip(name + word, failed.message), step: failed.step, stuck, checking: !checked }
}

/**
 * The edit step picture `id`'s run `run` is on, by name and place, and the time it has left (`runStepOf`), as its card,
 * its focus view and the inspector say it in place of the engine's phase. Its steps are checked, for the time the ones
 * after it take, only while it runs them.
 */
export function useRunStep(store: Store, id: string, run: RunState | undefined): RunStep | undefined {
  const kinds = useEditSteps(store)
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = useMemo(() => readImage(node), [node])
  const on = run?.state === 'running' && run.step !== undefined ? p : null
  const { checks } = useStepChecks(store, id, on, kinds)
  return on ? runStepOf(stepChain(on), run, kinds, checks) : undefined
}
