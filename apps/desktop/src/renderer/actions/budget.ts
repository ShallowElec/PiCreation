/** Starting runs, weighed against the project's budget first. */
import { defaultRecipe, pastBudget, projectCost, readImage, type Recipe } from '@picreation/kernel/shared/image'
import { api } from '../bridge'
import { money } from '../labels'
import type { Store } from '../store'
import { failed } from './commands'

/**
 * Starts the given pictures; imported ones are skipped, since there is nothing to make. When what they would cost takes
 * the project past the budget, the user is asked first and may go ahead.
 */
export async function run(store: Store, ids: string[]): Promise<void> {
  const runnable = ids.flatMap((id) => {
    const recipe = readImage(store.state.doc.nodes[id])?.recipe
    return recipe ? [{ id, recipe }] : []
  })
  if (runnable.length) await runAsked(store, runnable)
}

export async function runAsked(store: Store, jobs: { id: string; recipe: Recipe }[]): Promise<void> {
  if (await withinBudget(store, jobs)) await api.run(jobs.map((j) => j.id)).catch(failed)
}

/**
 * Runs picture `id`'s edit steps that are out of date, in order; it shows in the runs like making a picture. When what
 * they would cost takes the project past the budget, the user is asked first and may go ahead.
 */
export async function runSteps(store: Store, id: string): Promise<void> {
  if (await withinBudget(store, [], id)) await api.runSteps(id).catch(failed)
}

/**
 * A picture to run, as the budget weighs it. One not added yet has an id of its own making and is checked `on` the
 * picture whose inputs it will take, with its own recipe.
 */
export interface Job {
  id: string
  recipe: Recipe
  on?: string
}

/**
 * Whether runs may start as far as the budget goes: what they, the edit steps of picture `steps`, and the runs already
 * queued or running would cost, on top of what the project has spent. Only models with a price are checked, since a
 * backend's check can take seconds (an engine still loading) and a free run cannot take the spend anywhere. Past the
 * budget, `ask` puts the question to the user, through the browser's own dialog unless the caller gives another way.
 */
export async function withinBudget(
  store: Store,
  jobs: Job[],
  steps?: string,
  ask: (message: string) => Promise<boolean> = async (m) => confirm(m),
): Promise<boolean> {
  const { budget } = store.state.preferences
  if (!budget) return true
  const { doc, runs, backend, settings } = store.state
  const priced = (recipe: Recipe | null | undefined) => !!backend.models.find((m) => m.id === recipe?.model)?.prices?.length
  // A picture already queued or running is not queued again, so it counts once, as under way.
  const going = [...runs.values()].filter((r) => r.state !== 'failed').map((r) => r.node)
  const fresh = jobs.filter((j) => !going.includes(j.id) && priced(j.recipe))
  // An imported picture's steps draw with the recipe a new picture would get.
  const edited = steps === undefined ? undefined : readImage(doc.nodes[steps])
  const editing = steps !== undefined && !going.includes(steps) && !!edited && priced(edited.recipe ?? defaultRecipe(settings, backend))
  if (!fresh.length && !editing) return true
  const under = going.flatMap((id): Job[] => {
    const recipe = readImage(doc.nodes[id])?.recipe
    return recipe && priced(recipe) ? [{ id, recipe }] : []
  })
  const estimate = await Promise.all(
    [...fresh, ...under].map(async ({ id, recipe, on }) => {
      // A check that cannot be made adds nothing; the run itself reports what goes wrong.
      const cost = await api.check(on ?? id, on ? recipe : undefined).then(
        (c) => c.cost,
        () => undefined,
      )
      // A run of several makes each with a request of its own.
      return cost ? [{ ...cost, amount: cost.amount * recipe.count }] : []
    }),
  )
  const stepsCost = editing ? await api.stepsCost(steps).catch(() => []) : []
  const total = pastBudget(budget, projectCost(store.state.doc), [...estimate.flat(), ...stepsCost])
  const verb = editing && !fresh.length ? '运行' : '生成'
  return !total || ask(`${verb}后，本项目的花费预计达到 ${money(total)}，超出预算 ${money(budget)}。仍要${verb}吗？`)
}
