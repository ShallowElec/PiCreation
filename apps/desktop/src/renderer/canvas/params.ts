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

/** Opens the card of picture `id`, the one selected, as a click on its line and `P` do: the keys go to its prompt. */
export function openCard(store: Store, id: string): void {
  const recipe = readImage(store.state.doc.nodes[id])?.recipe
  if (!recipe) return
  if (recipe.creation?.studio) store.set({ studio: { id } })
  // A workflow that takes no words has none to ask for.
  else if (modelInputs(store.state.backend, recipe.model, recipe.output).prompt) store.set({ writePrompt: id })
  else store.set({ openCard: id })
}
