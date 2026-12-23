import type { CheckResult, Cost } from '@picreation/plugin-api'
import type { ProjectDocument } from '@picreation/core'
import { leftOf, type BackendInfo, type RunState } from '@picreation/kernel/shared/api'
import {
  currentInputs,
  fitChange,
  inputEdges,
  pictureToCome,
  placeOf,
  readImage,
  readsDepth,
  remakesSame,
  runRecipe,
  stepChain,
  sumCosts,
  type Recipe,
} from '@picreation/kernel/shared/image'
import { failedStep } from '@picreation/kernel/shared/steps'
import { useEffect, useMemo, useState } from 'react'
import type * as act from '../../actions'
import { wordsOf } from '../../../shared/failure'
import { api } from '../../bridge'
import { modelName } from '../../labels'
import { useEditSteps } from '../../registry'
import { lostJob, useStore, type Store } from '../../store'
import { stateTip } from '../../ui/labels'
import { useStepChecks } from '../EditLayer'
import { unpricedRun } from '../RecipeBar'
import {
  blockerWords,
  checkStepsOnce,
  noteStepChecks,
  runStepOf,
  staleCosts,
  stepChecksKey,
  stepName,
  sumSteps,
  type RunStep,
  type StepsSum,
} from '../stepState'

/** What a backend says about running a picture's recipe with one model: `model` is how that model is named. */
export interface ModelCheck {
  pick: act.ModelPick
  model: string
  result: CheckResult
  /** The call failed before the backend could give a verdict; the result's reason says why where that is in words. */
  unavailable?: true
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

/**
 * What the check of picture `id` reads besides where a layout input is a photo (`readsDepth`): which photo, as its depth
 * map may be there already, and the engines that can read one now, as one just installed.
 */
const depthKey = (doc: ProjectDocument, info: BackendInfo, id: string, recipe: Recipe): unknown[] =>
  readsDepth(recipe)
    ? [
        currentInputs(doc, id).find((i) => i.role === 'control')?.asset ?? null,
        placesKey(
          info,
          info.models.filter((m) => m.capabilities.includes('depth')).map((m) => m.id),
        ),
      ]
    : []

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
  const own = readImage(doc.nodes[id])?.recipe
  // As it runs, with the words of its shot or of a text: a check of another model is sent the whole recipe.
  const recipe = own && runRecipe(doc, id, own)
  const key = recipe
    ? JSON.stringify([
        id,
        recipe,
        others,
        inputEdges(doc, id).map((e) => [e.role, e.edge.from.node]),
        placesKey(backend, [recipe.model, ...others.map((o) => o.model)]),
        depthKey(doc, backend, id, recipe),
      ])
    : ''
  const [result, setResult] = useState<{ key: string; checks: ModelCheck[] } | null>(null)
  useEffect(() => {
    if (!key || !recipe) return
    let live = true
    const timer = setTimeout(() => {
      const picks = [{ model: recipe.model, tier: recipe.tier }, ...others]
      void Promise.allSettled(picks.map((pick, i) => api.check(id, i ? fitChange(recipe, pick, backend) : undefined))).then((settled) => {
        if (!live) return
        const checks = settled.map((s, i): ModelCheck => {
          const pick = picks[i]!
          const model = modelName(backend, library, { ...pick, refs: recipe.refs })
          if (s.status === 'fulfilled') return { pick, model, result: s.value }
          // Only the kernel's own words tell more than that it could not be asked, which its button says with what to do.
          const said = s.reason instanceof Error && /\p{Script=Han}/u.test(s.reason.message)
          const why = said ? { reason: wordsOf(s.reason).message } : {}
          return { pick, model, result: { ok: false, ...why }, unavailable: true }
        })
        setResult({ key, checks })
      })
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the checks depend on
  }, [key, id])
  return result?.key === key ? result.checks : null
}

/**
 * What running each of pictures `ids` once, as it is, would take and cost all together, as their 全部生成 does: the
 * backends' checks summed, a picture's time and cost times how many it is still to make (`leftOf`), with what its edit
 * steps that the run comes to after take and cost (`stepsCost`). Null until they have answered, and when none is to be
 * made; a picture without a recipe, or one its backend would not run, adds nothing, as its own run reports what keeps it
 * from running, and nor does one whose run only waits for a job that was lost (`lostJob`).
 */
export function useEstimate(store: Store, ids: readonly string[]): { seconds?: number; costs: Cost[]; unpriced?: boolean } | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const kinds = useEditSteps(store)
  const requests = useStore(store, (s) => s.openRequests)
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && !lostJob({ openRequests: requests }, id) ? [{ id, recipe }] : []
  })
  const stepsKeys = useStore(store, (s) => JSON.stringify(recipes.map(({ id }) => stepsCostKey(s, id))))
  const left = useStore(store, (s) => recipes.map(({ id, recipe }) => leftOf(s.runs.get(id), recipe.count)).join())
  const key = JSON.stringify([
    left,
    recipes.map(({ id, recipe }) => [
      id,
      recipe,
      inputEdges(doc, id).map((e) => [e.role, e.edge.from.node]),
      placesKey(backend, [recipe.model]),
      depthKey(doc, backend, id, recipe),
    ]),
    stepsKeys,
  ])
  const [result, setResult] = useState<{ seconds?: number; costs: Cost[]; unpriced?: boolean } | null>(null)
  useEffect(() => {
    if (!recipes.length) return
    let live = true
    const timer = setTimeout(() => {
      // Each run makes its picture and then runs its edit steps that are on, as one picture's run button says.
      const steps = recipes.map(({ id }) => {
        const at = stepsCostKey(store.state, id)
        return at === null ? Promise.resolve(NO_STEPS) : stepsCost(store, id, at, kinds).catch(() => NO_STEPS)
      })
      void Promise.all([Promise.allSettled(recipes.map(({ id }) => api.check(id))), Promise.all(steps)]).then(([settled, after]) => {
        const fine = settled.flatMap((s, i) => {
          const [model, count] = [recipes[i]?.recipe.model ?? '', Number(left.split(',')[i])]
          return s.status === 'fulfilled' && s.value.ok ? [{ ...s.value, model, count, steps: after[i] ?? NO_STEPS }] : []
        })
        const timed = fine.flatMap(({ seconds, count, steps }) => (seconds === undefined ? [] : [seconds * count + (steps.seconds ?? 0)]))
        const costs = sumCosts(
          fine.flatMap(({ cost, count, steps }) => [...(cost ? [{ ...cost, amount: cost.amount * count }] : []), ...steps.costs]),
        )
        const unpriced = fine.some(({ steps, model, cost }) => steps.unpriced || unpricedRun(store.state.backend, model, cost))
        if (live) setResult({ ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}), costs, unpriced })
      })
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the checks depend on
  }, [key])
  return recipes.length ? result : null
}

/**
 * Checks the edit steps of each picture whose run is in the queue, whether its card is drawn or not, so that the wait
 * of the runs behind it counts them (`useQueuePlace`). A check that fails adds nothing to a wait: the picture's own
 * run reports what goes wrong.
 */
export function useQueuedStepChecks(store: Store): void {
  const asked = useStore(store, (s) =>
    JSON.stringify(
      [...s.runs.values()].flatMap((r) => {
        const p = r.state === 'queued' || r.state === 'running' ? readImage(s.doc.nodes[r.node]) : undefined
        return p?.steps.some((step) => step.on) ? [[r.node, stepChecksKey(p, s)]] : []
      }),
    ),
  )
  useEffect(() => {
    const timer = setTimeout(() => {
      for (const [id, key] of JSON.parse(asked) as [string, string][]) void checkStepsOnce(store, id, key).catch(() => undefined)
    }, CHECK_AFTER_MS)
    return () => clearTimeout(timer)
  }, [store, asked])
}

/** What a picture's run button runs of its edit steps after making it: what they take and cost, and where they stop. */
export interface StepsEstimate {
  costs: Cost[]
  /** One of them goes to a platform at a price nobody knows, which `costs` leaves out. */
  unpriced?: boolean
  seconds?: number
  /** The first step that cannot run, by its name, and why, as its card says it: the run stops there. */
  stop?: { name: string; tip: string }
}

const NO_STEPS: StepsEstimate = { costs: [] }

/**
 * What picture `id`'s edit steps that are on would take and cost when its run button makes it again, which runs them
 * after it (`Session.generate`): what `checkSteps` says, up to the first that cannot run, as the kernel runs and weighs
 * them, and that step, where the run stops. They are checked from the picture the run makes; none while no step is on.
 * A check that fails adds nothing, as in the kernel's estimate: the run reports what goes wrong.
 */
export function useStepsCost(store: Store, id: string): StepsEstimate {
  const kinds = useEditSteps(store)
  const key = useStore(store, (s) => stepsCostKey(s, id))
  const [estimate, setEstimate] = useState<StepsEstimate>(NO_STEPS)
  useEffect(() => {
    if (key === null) return
    let live = true
    const timer = setTimeout(() => {
      void stepsCost(store, id, key, kinds).then(
        (cost) => live && setEstimate(cost),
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

/**
 * What `stepsCost` of picture `id` is worked out from, which changes as it does; null while no step is on. Whether the
 * run makes the picture it has again counts too (`remakesSame`).
 */
function stepsCostKey(s: Store['state'], id: string): string | null {
  const p = readImage(s.doc.nodes[id])
  return p?.steps.some((step) => step.on) ? `${remakesSame(s.doc, id)}\n${stepChecksKey(p, s)}` : null
}

/**
 * What picture `id`'s edit steps that a run making it again comes to would take and cost (`useStepsCost`), by the
 * checks `key` names (`stepChecksKey`): every step that is on, as the new picture puts each out of date, or, when the run
 * makes the same picture again (`remakesSame`), only those out of date now, as the kernel runs no step on a picture it
 * has run it on.
 */
async function stepsCost(store: Store, id: string, key: string, kinds: ReturnType<typeof useEditSteps>): Promise<StepsEstimate> {
  const { doc } = store.state
  const p = readImage(doc.nodes[id])
  const same = remakesSame(doc, id)
  const fresh = new Set(p ? stepChain(p).flatMap((l) => (l.fresh ? [l.step.id] : [])) : [])
  const on = p?.steps.filter((step) => step.on && !(same && fresh.has(step.id))) ?? []
  const { entries } = store.state.contributions
  const steps = key.slice(key.indexOf('\n') + 1)
  const toCome = p && pictureToCome(p) ? true : undefined
  const checks = await checkStepsOnce(store, id, steps, toCome)
  // What the run button says is what a press of it agrees to (`shownSteps`).
  if (!toCome) noteStepChecks(entries, id, steps, checks, true)
  const run = checks.filter((c) => on.some((step) => step.id === c.id))
  const until = run.findIndex((c) => c.blocker !== undefined)
  const ran = until < 0 ? run : run.slice(0, until)
  const timed = ran.flatMap((c) => c.seconds ?? [])
  const blocked = run[until]
  const words = blockerWords(blocked)
  const kind = on.find((step) => step.id === blocked?.id)?.kind ?? ''
  return {
    ...sumSteps(ran),
    ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
    ...(words ? { stop: { name: stepName(kinds, kind), tip: words.tip } } : {}),
  }
}

/** What a failed run of a picture says where it shows: on its card, on its page and in the inspector's 状态. */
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
  /** What the edit steps that running it again goes through cost together. */
  costs: StepsSum
}

/**
 * Picture `id`'s failed run `run` in words (`Failure`); undefined while it did not fail. The step is named as the edit
 * view names it, with the word its badge there gives it while the blocker holds, as the run button's tip does
 * (`useStepsCost`), so the three agree. Its steps are checked only while a run of them failed.
 */
export function useFailure(store: Store, id: string, run: RunState | undefined): Failure | undefined {
  const kinds = useEditSteps(store)
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = useMemo(() => readImage(node), [node])
  const links = p ? stepChain(p) : []
  const failed = failedStep(links, run)
  const { checks, checked } = useStepChecks(store, id, run?.state === 'failed' && run.kind === 'steps' ? p : null, kinds)
  if (run?.state !== 'failed') return undefined
  // Steps added or moved since are run too, so the button that does names what they all cost.
  const costs = staleCosts(links, checks, { ...(run.until === undefined ? {} : { until: run.until }), again: true })
  if (!failed) return { line: run.message, stuck: false, checking: false, costs }
  const check = checks.get(failed.step)
  const stuck = check?.blocker !== undefined
  const kind = p?.steps.find((s) => s.id === failed.step)?.kind ?? ''
  const name = `「${stepName(kinds, kind)}」`
  // Once the blocker is gone the failure is said by the 失败 badge or icon beside the line, so it gives no word of its own.
  const word = (stuck && blockerWords(check)?.word) || ''
  return { line: stateTip(name + word, failed.message), step: failed.step, stuck, checking: !checked, costs }
}

/**
 * The edit step picture `id`'s run `run` is on, by name and pass, and the time it has left (`runStepOf`), as its card,
 * its page and the inspector say it in place of the engine's phase. Its steps are checked, for the time the ones
 * after it take, only while it runs them or makes the picture they come after.
 */
export function useRunStep(store: Store, id: string, run: RunState | undefined): RunStep | undefined {
  const kinds = useEditSteps(store)
  const node = useStore(store, (s) => s.doc.nodes[id])
  const p = useMemo(() => readImage(node), [node])
  const same = useStore(store, (s) => remakesSame(s.doc, id))
  // While it makes the picture too, as the steps that come after count in its passes and its time.
  const chained = run?.state === 'running' && (run.step !== undefined || (run.kind === 'generate' && !!p?.steps.some((s) => s.on)))
  const on = chained ? p : null
  const { checks } = useStepChecks(store, id, on, kinds)
  return on ? runStepOf(stepChain(on), run, kinds, checks, same) : undefined
}
