import { modelInputs, readImage } from '@picreation/kernel/shared/image'
import type { State, Store } from '../store'

/** Whether 更多参数 shows: the person opened it, or what asked for a setting of picture `id` did (`inspectorLent`). */
export const paramsOpen = (s: State, id: string | null = s.inspectorLent): boolean =>
  !s.inspectorFolded || (id !== null && s.inspectorLent === id)

/** Opens or closes 更多参数 as the person asks, which this device keeps. */
export const showParams = (store: Store, open: boolean): void => store.set({ inspectorFolded: !open, inspectorLent: null })

/**
 * Whether the card of picture `id` shows its prompt and settings though it has a picture: the person opened it, or
 * something asks for its words, its model or where it runs, which are set there.
 */
export const cardOpen = (s: State, id: string): boolean => [s.openCard, s.writePrompt, s.choosingModel, s.choosingPlace].includes(id)

/** Whether a run of picture `id` is listed, or asked for. One with neither and no result yet is written in its picture's place. */
export const begun = (s: State, id: string): boolean => s.runs.has(id) || s.starting.has(id) || s.awaitingStart?.picture === id

/**
 * Opens the card of picture `id`, the one selected, as a click on its line and `P` do: the keys go to its prompt. Drawn
 * in `full` or not, as `P` may be pressed of one too small for its controls.
 */
export function openCard(store: Store, id: string, full = true): void {
  const p = readImage(store.state.doc.nodes[id])
  const recipe = p?.recipe
  if (!recipe) return
  if (recipe.creation?.studio) store.set({ studio: { id } })
  else if (modelInputs(store.state.backend, recipe.model, recipe.output).prompt) store.set({ writePrompt: id })
  // A workflow that takes no words has none to ask for; its settings show on its card already while that has no picture.
  else if (!full) showParams(store, true)
  else if (p.results.length || begun(store.state, id)) store.set({ openCard: id })
}
