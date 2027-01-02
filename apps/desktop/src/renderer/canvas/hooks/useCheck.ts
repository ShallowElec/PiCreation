import type { ProjectDocument } from '@picreation/core'
import { leftOf, type BackendInfo, type RunState } from '@picreation/kernel/shared/api'
import {
  castAmong,
  currentInputs,
  fitChange,
  inputEdges,
  pictureToCome,
  placeOf,
  promptSource,
  readImage,
  readsDepth,
  remakesSame,
  runRecipe,
  runSockets,
  settingsFor,
  shownAsset,
  stepChain,
  sumCosts,
  type ImageParams,
  type Input,
  type Recipe,
  type Socket,
} from '@picreation/kernel/shared/image'
import { sentRecipe } from '@picreation/kernel/shared/promptLanguage'
import { priceOf, stepsShown, type JobCheck } from '@picreation/kernel/shared/places'
import { goesByFilm, type ShotSetting } from '@picreation/kernel/shared/shotPlaces'
import { failedStep } from '@picreation/kernel/shared/steps'
import { useEffect, useMemo, useState } from 'react'
import * as act from '../../actions'
import { wordsOf } from '../../../shared/failure'
import { api } from '../../bridge'
import { cardsSaved } from '../../film/project'
import { modelName } from '../../labels'
import { useEditSteps } from '../../registry'
import { lostJob, useStore, type Store } from '../../store'
import { stateTip } from '../../ui/labels'
import { useStepChecks } from '../EditLayer'
import { engineTime } from '../engineTime'
import { offered, useDrawn, variantOf, type SaidCost } from '../prices'
import { checked, mayCharge, unpricedRun, type RunCost } from '../RecipeBar'
import {
  blockerWords,
  checkStepsOnce,
  countSteps,
  noteStepChecks,
  runStepOf,
  stepChecksKey,
  stepName,
  sumSteps,
  type RunStep,
  type StepsCount,
} from '../stepState'

/** What a backend says about running a picture's recipe with one model: `model` is how that model is named. */
export interface ModelCheck {
  pick: act.ModelPick
  model: string
  result: JobCheck & { timing?: string }
  /** The call failed before the backend could give a verdict; the result's reason says why where that is in words. */
  unavailable?: true
}

/**
 * Where each of `models` runs, what it asks there and whether that backend can run now, as one value that changes when
 * any of them does: the kernel checks a run on that backend, so choosing another in 运行于, the chosen one becoming ready
 * or its price changing, as when a server's owner sets another, asks again.
 */
export function placesKey(info: Pick<BackendInfo, 'models' | 'runsOn' | 'backends'>, models: readonly string[]): unknown[] {
  return models.map((model) => {
    const at = placeOf(info, model)
    const b = info.backends.find((x) => x.id === at)
    const prices = info.models.find((m) => m.id === model && m.backend === at)?.prices
    // A check may carry the local median. Never keep it after a change of runtime or deletion of the history.
    return [at ?? null, b?.ready ?? false, b?.missing ?? null, prices ?? null, b?.build, b?.history?.at(-1)?.at]
  })
}

/**
 * `recipe` as a check of it is asked again for: what it costs does not depend on its words, so its price stays while they
 * are typed, and as leaving their field or a press writes them. One that was refused is asked again for (`useAnswers`).
 */
export const butWords = ({ english: _, ...recipe }: Recipe): Recipe => ({ ...recipe, prompt: '', negative: '' })

/** The pictures `settings` can send along, for the key of a check. */
export const picturesOf = (settings: readonly ShotSetting[]) => settings.map(({ entityId, pictures }) => [entityId, pictures])

/** What feeds picture `id`, as its check reads it: each picture with what it shows, whether a text does, and its settings' pictures. */
export const fedBy = (doc: ProjectDocument, id: string, recipe: Recipe): unknown[] => [
  inputEdges(doc, id).map((e) => [e.role, e.edge.from.node, shownAsset(doc, e.edge.from.node)]),
  promptSource(doc, id) !== null,
  picturesOf(settingsFor(doc, id, recipe)),
]

/**
 * What the check of picture `id` reads besides where a layout input is a photo (`readsDepth`): which photo, as its depth
 * map may be there already, and the engines that can read one now, as one just installed.
 */
export const depthKey = (doc: ProjectDocument, info: BackendInfo, id: string, recipe: Recipe): unknown[] =>
  readsDepth(recipe)
    ? [
        currentInputs(doc, id).find((i) => i.role === 'control')?.asset ?? null,
        placesKey(
          info,
          info.models.filter((m) => m.capabilities.includes('depth')).map((m) => m.id),
        ),
      ]
    : []

/** The first GPU reading can arrive after the backend catalog. Its continually changing free memory is not a change of device. */
export const useDeviceKey = (store: Store) =>
  useStore(store, ({ gpu }) => {
    const device = gpu?.devices.length === 1 && gpu.devices[0]
    return device ? `${device.name}:${device.totalBytes}` : ''
  })

/** How long a check waits after the last change, so typing or dragging a slider asks once. */
const CHECK_AFTER_MS = 400
/** How long, at most, one that could not be made waits to be asked again. */
const CHECK_AGAIN_MAX_MS = 15_000

/**
 * Asks `ask` once nothing has changed for a while and hands its answers to `tell`, again, after a wait that doubles each
 * time, while one of them could not be had: a plugin that restarts or a lost connection comes back, and no change of the
 * picture would ask again. Returns what calls it off.
 */
export function untilAnswered<T>(ask: () => Promise<T>[], tell: (answers: PromiseSettledResult<T>[]) => void): () => void {
  let live = true
  let timer: ReturnType<typeof setTimeout>
  const askAfter = (ms: number) => {
    timer = setTimeout(() => {
      void Promise.allSettled(ask()).then((answers) => {
        if (!live) return
        tell(answers)
        if (answers.some((a) => a.status === 'rejected')) askAfter(Math.min(ms * 2, CHECK_AGAIN_MAX_MS))
      })
    }, ms)
  }
  askAfter(CHECK_AFTER_MS)
  return () => {
    live = false
    clearTimeout(timer)
  }
}

/**
 * What `ask` was answered as last asked for `key`, by which it is asked (`untilAnswered`); null until it is, and nothing
 * is asked for ''. An answer stands while the `words` of what is checked, which are not in `key` (`butWords`), change,
 * but for a refusal, which may be of them, as of a prompt too long for its model.
 */
function useAnswers(key: string, words: string, ask: () => Promise<JobCheck>[]): PromiseSettledResult<JobCheck>[] | null {
  const [last, setLast] = useState<{ key: string; words: string; answers: PromiseSettledResult<JobCheck>[] } | null>(null)
  const isRefused = last?.key === key && last.answers.some((a) => a.status === 'fulfilled' && !a.value.ok)
  const answers = last?.key === key && (last.words === words || !isRefused) ? last.answers : null
  useEffect(() => {
    // Asked already, where this runs as the words begin or end to count.
    if (!key || answers?.every((a) => a.status === 'fulfilled')) return
    return untilAnswered(ask, (told) => setLast({ key, words, answers: told }))
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the answers depend on, and `words` do once refused
  }, [key, isRefused && words])
  return answers
}
/** The words of `recipe`, for `useAnswers`. */
export function wordsIn(recipe: Recipe): string {
  const { prompt, negative } = sentRecipe(recipe)
  return JSON.stringify([prompt, negative])
}

/**
 * What the backends say about running the picture as it is now, with its own model and then each of `others`: why it
 * would not run, or about how long it would take and what it would cost, whether or not it has its words yet.
 */
export function useCheck(store: Store, id: string, others: act.ModelPick[]): ModelCheck[] | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const library = useStore(store, (s) => s.models.models)
  const own = readImage(doc.nodes[id])?.recipe
  // A run that stopped as it costs something other than was said: asked again, the button says what it costs now.
  const stopped = useStore(store, (s) => offered(s.runs.get(id)))
  // As it runs, with the words of its shot or of a text: a check of another model is sent the whole recipe.
  const recipe = own && runRecipe(doc, id, own)
  const device = useDeviceKey(store)
  const key = recipe
    ? JSON.stringify([
        id,
        butWords(recipe),
        others,
        fedBy(doc, id, own),
        placesKey(backend, [recipe.model, ...others.map((o) => o.model)]),
        device,
        depthKey(doc, backend, id, recipe),
        stopped,
      ])
    : ''
  const picks = recipe ? [{ model: recipe.model, tier: recipe.tier }, ...others] : []
  const answers = useAnswers(key, recipe ? wordsIn(recipe) : '', () =>
    picks.map((pick, i) =>
      cardsSaved(store, [id], goesByFilm(readImage(doc.nodes[id]))).then(() =>
        api.check(id, i && recipe ? fitChange(recipe, pick, backend) : undefined),
      ),
    ),
  )
  return useMemo(() => {
    if (!answers || !recipe) return null
    return answers.map((s, i): ModelCheck => {
      const pick = picks[i]!
      const model = modelName(backend, library, { ...pick, refs: recipe.refs })
      if (s.status === 'fulfilled') {
        if (!s.value.ok) return { pick, model, result: s.value }
        const plan = () => {
          const sent = i ? fitChange(recipe, pick, backend) : recipe
          return { recipe: sent, sockets: runSockets(doc, id, sent, backend) }
        }
        const time = engineTime(store.state, pick.model, plan, s.value.seconds)
        return { pick, model, result: { ...s.value, ...time } }
      }
      // Only the kernel's own words tell more than that it could not be asked, which its button says with what to do.
      const said = s.reason instanceof Error && /\p{Script=Han}/u.test(s.reason.message)
      const why = said ? { reason: wordsOf(s.reason).message } : {}
      return { pick, model, result: { ok: false, ...why }, unavailable: true }
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the answers are of the picks as they are now; a new sample changes the estimate
  }, [answers, backend])
}

/** What another picture of `recipe` with none of its edit steps, as 变体 makes, costs by `check`; null while that says none. */
export const variantCost = (recipe: Recipe, check: readonly Pick<ModelCheck, 'result'>[] | null, backend: BackendInfo) =>
  check?.[0]?.result.ok ? pressCost(recipe, recipe.count, [], check, NO_STEPS, backend) : null

/**
 * The check of the one picture `id` for its actions (`cardActions`), whose 变体 costs what it says while they are `seen`:
 * its key pays that and no more (`act.createVariant`). Without an answer that names one, its run is what says why.
 */
export function useActionsCheck(store: Store, id: string | undefined, seen = true): ModelCheck[] | null {
  const check = useCheck(store, id ?? '', NO_OTHERS)
  const doc = useStore(store, (s) => s.doc)
  const recipe = id === undefined ? undefined : readImage(doc.nodes[id])?.recipe
  const backend = useStore(store, (s) => s.backend)
  // Whether 重新生成 is among them changes with it.
  useStore(store, (s) => id !== undefined && lostJob(s, id))
  const refused = check?.[0]?.result.ok === false
  const said = refused ? { steps: {} } : recipe && variantCost(recipe, check, backend)?.said
  useDrawn(store, seen && id !== undefined && said ? { [variantOf(id)]: said } : null)
  return check
}
const NO_OTHERS: act.ModelPick[] = []

/** Whether `model`, checked as `one`, goes at a price nobody knows, which its button says (价格未知): it names neither a cost nor an hour's. */
const isUnpriced = (backend: BackendInfo, model: string, one: JobCheck): boolean => !one.rate && unpricedRun(backend, model, one.cost)

/**
 * What a button that makes `count` of `recipe` says that they cost, where the backend checked it as `one`. A price that
 * is not known is told only where the button says so, or names none at all (`told`).
 */
const saidPrice = (recipe: Recipe, count: number, one: JobCheck, told: boolean): Pick<SaidCost, 'price'> =>
  one.cost || one.rate || told ? { price: priceOf(recipe, count, one) } : {}

/**
 * What the run button of a picture of `recipe` says that its press costs: `count` of it, checked as the first of `checks`,
 * and a whole copy with each of `others`, checked as the rest are; `after` is what the edit steps that run after it come
 * to. Null while one of the checks has not answered.
 */
export function pressCost(
  recipe: Recipe,
  count: number,
  others: readonly act.ModelPick[],
  checks: readonly Pick<ModelCheck, 'result'>[] | null,
  after: StepsCount,
  backend: BackendInfo,
): (Omit<RunCost, 'said'> & { said: SaidCost }) | null {
  const [own, ...copies] = checks ?? []
  if (!checks || !own) return null
  const making = checked(checks, [count, ...others.map(() => recipe.count)])
  const costs = sumCosts([...making.costs, ...after.costs])
  const unknown = [recipe, ...others].map(({ model }, i) => isUnpriced(backend, model, checks[i]?.result ?? { ok: false }))
  const each = others.map((pick, i) => {
    const one = copies[i]?.result
    return { ...pick, ...(one && saidPrice(fitChange(recipe, pick, backend), recipe.count, one, unknown[i + 1] || !costs.length)) }
  })
  return {
    ...making,
    costs,
    unpriced: after.unpriced || unknown.includes(true),
    said: {
      ...saidPrice(recipe, count, own.result, unknown[0] || !costs.length),
      steps: after.places,
      ...(each.length && { copies: each }),
    },
  }
}

/**
 * What the button of a picture that is only being written says that it costs, by the checks of the places it runs on, as
 * its card's will: `recipe`, a copy with each of `others`, the pictures `inputs` feed them, and the settings `of` says
 * they go by. Null until all that may charge have answered as the recipe is now, and where one of those would refuse it.
 */
export function useNewCost(
  store: Store,
  recipe: Recipe,
  others: readonly act.ModelPick[],
  inputs: readonly Omit<Input, 'asset'>[],
  of: Pick<ImageParams, 'shotId' | 'cast' | 'castOut'>,
  sent?: readonly Socket[],
): (Omit<RunCost, 'said'> & { said: SaidCost }) | null {
  const backend = useStore(store, (s) => s.backend)
  const recipes = [recipe, ...others.map((pick) => fitChange(recipe, pick, backend))]
  const models = recipes.map((r) => r.model)
  const paid = models.map((model) => mayCharge(backend, model))
  // One of them may still be being made, and a check reads what they show.
  const shown = useStore(store, (s) => JSON.stringify(inputs.map((i) => shownAsset(s.doc, i.node))))
  const cast = useStore(store, (s) => JSON.stringify(picturesOf(act.newSettings(s.doc, of, recipe))))
  const device = useDeviceKey(store)
  const key = JSON.stringify([recipes.map(butWords), inputs, shown, cast, placesKey(backend, models), device])
  const answers = useAnswers(key, wordsIn(recipe), () =>
    recipes.map((r) => cardsSaved(store, [], goesByFilm(of)).then(() => api.checkNew(r, [...inputs], of))),
  )
  // A place that charges nothing is asked for the time alone, which the button does not wait for.
  const checks = recipes.flatMap((_, i): JobCheck[] => {
    const answer = answers?.[i]
    return answer?.status === 'fulfilled' && answer.value.ok ? [answer.value] : paid[i] ? [] : [{ ok: true }]
  })
  // Without all of them there is no price, so it is not made, and its run says what is wrong there.
  if (checks.length < recipes.length) return null
  return pressCost(
    recipe,
    recipe.count,
    others,
    checks.map((c, i) => {
      const r = recipes[i]!
      const plan = () => {
        if (!i && sent) return { recipe: r, sockets: sent }
        // Copies on other models may accept a different number of pictures from the shot.
        const { doc } = store.state
        const lines = inputs.map(({ role, node }) => ({ role, asset: shownAsset(doc, node) }))
        const members = castAmong(act.newSettings(doc, of, r), lines, r, backend)
        const sockets = lines.map(({ role }) => role)
        for (const { adds } of members) for (let j = 0; j < adds.length; j++) sockets.push('reference')
        return { recipe: r, sockets }
      }
      const time = engineTime(store.state, r.model, plan, c.seconds)
      return { result: { ...c, ...time } }
    }),
    NO_STEPS,
    backend,
  )
}

/**
 * What running each of pictures `ids` once, as it is, would take and cost all together, as their 全部生成 does: the
 * backends' checks summed, a picture's time and cost times how many it is still to make (`leftOf`), or the `whole` of
 * them, with what its edit steps that the run comes to after take and cost (`stepsCost`). Null until they have answered,
 * and when none is to be made; a picture without a recipe, or one its backend would not run, adds nothing, as its own run
 * reports what keeps it from running, and nor does one whose run only waits for a job that was lost (`lostJob`).
 */
export function useEstimate(store: Store, ids: readonly string[], whole = false): RunCost | null {
  const doc = useStore(store, (s) => s.doc)
  const backend = useStore(store, (s) => s.backend)
  const kinds = useEditSteps(store)
  const requests = useStore(store, (s) => s.openRequests)
  const recipes = ids.flatMap((id) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && !lostJob({ openRequests: requests }, id) ? [{ id, recipe }] : []
  })
  const stepsKeys = useStore(store, (s) => JSON.stringify(recipes.map(({ id }) => stepsCostKey(s, id))))
  const left = useStore(store, (s) => recipes.map(({ id, recipe }) => (whole ? recipe.count : leftOf(s.runs.get(id), recipe.count))).join())
  const stopped = useStore(store, (s) => recipes.map(({ id }) => offered(s.runs.get(id))).join('\n'))
  const device = useDeviceKey(store)
  const key = JSON.stringify([
    left,
    stopped,
    device,
    recipes.map(({ id, recipe }) => [
      id,
      recipe,
      fedBy(doc, id, recipe),
      placesKey(backend, [recipe.model]),
      depthKey(doc, backend, id, recipe),
    ]),
    stepsKeys,
  ])
  const [result, setResult] = useState<RunCost | null>(null)
  useEffect(() => {
    if (!recipes.length) return
    // Each run makes its picture and then runs its edit steps that are on, as one picture's run button says.
    const ask = async (id: string) => {
      const on = stepsCostKey(store.state, id) !== null
      const steps = on ? stepsCost(store, id, kinds).catch(() => NO_STEPS) : NO_STEPS
      const one = await cardsSaved(store, [id], goesByFilm(readImage(store.state.doc.nodes[id]))).then(() => api.check(id))
      return { one, steps: await steps }
    }
    return untilAnswered(
      () => recipes.map(({ id }) => ask(id)),
      (settled) => {
        const fine = recipes.flatMap(({ id, recipe }, i) => {
          const answer = settled[i]
          if (answer?.status !== 'fulfilled' || !answer.value.one.ok) return []
          const { one, steps } = answer.value
          const unpriced = isUnpriced(store.state.backend, recipe.model, one)
          return [{ ...one, id, recipe, one, unpriced, count: Number(left.split(',')[i]), steps }]
        })
        const timed = fine.flatMap(({ seconds, count, steps }) => (seconds === undefined ? [] : [seconds * count + (steps.seconds ?? 0)]))
        const costs = sumCosts(
          fine.flatMap(({ cost, count, steps }) => [...(cost ? [{ ...cost, amount: cost.amount * count }] : []), ...steps.costs]),
        )
        const said = Object.fromEntries(
          fine.map(({ id, recipe, count, one, steps, unpriced }) => [
            id,
            { ...saidPrice(recipe, count, one, unpriced || !costs.length), steps: steps.places },
          ]),
        )
        const unpriced = fine.some((f) => f.unpriced || f.steps.unpriced)
        setResult({ ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}), costs, unpriced, said })
      },
    )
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

/** What a picture's run button runs of its edit steps after making it: what they take and cost, where they go and where they stop. */
export interface StepsEstimate extends StepsCount {
  seconds?: number
  /** The first step that cannot run, by its name, and why, as its card says it: the run stops there. */
  stop?: { name: string; tip: string }
}

export const NO_STEPS: StepsEstimate = { costs: [], unpriced: false, places: {} }

/**
 * What picture `id`'s edit steps that are on would take and cost when its run button makes it again, which runs them
 * after it (`Session.generate`): what `checkSteps` says, up to the first that cannot run, as the kernel runs and weighs
 * them, and that step, where the run stops. They are checked from the picture the run makes; none while no step is on.
 * A check that fails adds nothing, as in the kernel's estimate: the run reports what goes wrong. Null until they are
 * checked as they are now; what they said before the picture got its first words stays until they say it again, unless
 * one of them could not run, as it may have needed those.
 */
export function useStepsCost(store: Store, id: string): StepsEstimate | null {
  const kinds = useEditSteps(store)
  const key = useStore(store, (s) => stepsCostKey(s, id))
  const worded = useStore(store, ({ doc }) => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return !!recipe && !!runRecipe(doc, id, recipe).prompt.trim()
  })
  const [result, setResult] = useState<{ key: string; worded: boolean; estimate: StepsEstimate } | null>(null)
  useEffect(() => {
    if (key === null) return
    let live = true
    const timer = setTimeout(() => {
      void stepsCost(store, id, kinds).then(
        (estimate) => live && setResult({ key, worded, estimate }),
        () => live && setResult({ key, worded, estimate: NO_STEPS }),
      )
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [store, id, key, worded, kinds])
  if (key === null) return NO_STEPS
  return result?.key === key && (result.worded === worded || !result.estimate.stop) ? result.estimate : null
}

/**
 * What `stepsCost` of picture `id` is worked out from but its words (`butWords`), which changes as it does; null while no
 * step is on. Whether the run makes the picture it has again counts too (`remakesSame`).
 */
export function stepsCostKey(s: Store['state'], id: string): string | null {
  const p = readImage(s.doc.nodes[id])
  if (!p?.steps.some((step) => step.on)) return null
  return `${remakesSame(s.doc, id)}\n${stepChecksKey({ ...p, recipe: p.recipe && butWords(p.recipe) }, s)}`
}

/**
 * What picture `id`'s edit steps that a run making it again comes to would take and cost (`useStepsCost`), by their
 * checks: every step that is on, as the new picture puts each out of date, or, when the run makes the same picture again
 * (`remakesSame`), only those out of date now, as the kernel runs no step on a picture it has run it on.
 */
export async function stepsCost(store: Store, id: string, kinds: ReturnType<typeof useEditSteps>, newSeed = false): Promise<StepsEstimate> {
  const { doc } = store.state
  const p = readImage(doc.nodes[id])
  const same = !newSeed && remakesSame(doc, id)
  const fresh = new Set(p ? stepChain(p).flatMap((l) => (l.fresh ? [l.step.id] : [])) : [])
  const on = p?.steps.filter((step) => step.on && !(same && fresh.has(step.id))) ?? []
  const { entries } = store.state.contributions
  const steps = p ? stepChecksKey(p, store.state) : ''
  // As the picture is, the checks read what steps made that ran on it, which a new picture has them make again.
  const toCome = p && (pictureToCome(p) || (!same && fresh.size)) ? true : undefined
  const checks = await checkStepsOnce(store, id, steps, toCome)
  const run = checks.filter((c) => on.some((step) => step.id === c.id))
  const until = run.findIndex((c) => c.blocker !== undefined)
  const ran = until < 0 ? run : run.slice(0, until)
  // For the menu's 重新生成, which counts its steps from this (`cardActions`).
  noteStepChecks(entries, id, steps, ran, true)
  const timed = ran.flatMap((c) => c.seconds ?? [])
  const blocked = run[until]
  const words = blockerWords(blocked)
  const kind = on.find((step) => step.id === blocked?.id)?.kind ?? ''
  return {
    ...sumSteps(ran),
    // Not the steps it leaves out, as the picture comes out the same or one before them cannot run: where that is no
    // longer so and they run after all, the person was not told of them.
    places: stepsShown(ran),
    ...(timed.length ? { seconds: timed.reduce((a, b) => a + b, 0) } : {}),
    ...(words ? { stop: { name: stepName(kinds, kind), tip: words.tip } } : {}),
  }
}

/**
 * What running again what failed as `run` costs together, as the button that does it names (`againWords`): the edit
 * steps it goes through (`Failure`), or, where making the picture failed, the picture and the steps after, with what of
 * that its press sends (`said`), which is nothing where it names no price. Of several pictures, those the run did not
 * come to, or the `whole` of them for a button that makes them all.
 */
export function useAgainCosts(
  store: Store,
  run: RunState | undefined,
  failure: Failure | undefined,
  whole = false,
): Pick<RunCost, 'costs' | 'unpriced' | 'said'> | undefined {
  const making = run?.kind === 'generate'
  const estimate = useEstimate(store, making ? [run.node] : [], whole)
  if (!making) return failure && { costs: failure.costs, unpriced: failure.unpriced, said: {} }
  return estimate?.costs.length || estimate?.unpriced ? estimate : undefined
}

/**
 * What a failed run of a picture says where it shows: on its card, on its page and in the inspector's 状态, and what the
 * edit steps that running a failed run of them again goes through come to.
 */
export interface Failure extends StepsCount {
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
  const count = countSteps(links, checks, { ...(run.until === undefined ? {} : { until: run.until }), again: true })
  if (!failed) return { line: run.message, stuck: false, checking: false, ...count }
  const check = checks.get(failed.step)
  const stuck = check?.blocker !== undefined
  const kind = p?.steps.find((s) => s.id === failed.step)?.kind ?? ''
  const name = `「${stepName(kinds, kind)}」`
  // Once the blocker is gone the failure is said by the 失败 badge or icon beside the line, so it gives no word of its own.
  const word = (stuck && blockerWords(check)?.word) || ''
  return { line: stateTip(name + word, failed.message), step: failed.step, stuck, checking: !checked, ...count }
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
