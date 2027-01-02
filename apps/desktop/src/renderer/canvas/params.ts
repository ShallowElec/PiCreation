import { modelInputs, promptSource, readImage } from '@picreation/kernel/shared/image'
import { replacesOwn } from '@picreation/kernel/shared/text'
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
 * Opens the selected picture's card on a click on its line or `P`, focusing its own prompt if it has one. `P` also
 * works on a card drawn too small for its controls.
 */
export function openCard(store: Store, id: string, full = true): void {
  const { doc, backend, foldedSections } = store.state
  const p = readImage(doc.nodes[id])
  const recipe = p?.recipe
  if (!recipe) return
  if (recipe.creation?.studio) return store.set({ studio: { id } })
  if (modelInputs(backend, recipe.model, recipe.output).prompt) {
    const source = promptSource(doc, id)
    if (!source || !replacesOwn(source.text.text, source.mode)) {
      // On smaller cards the inspector must mount the field before it can take the keys.
      return store.set({
        writePrompt: id,
        ...(!full && foldedSections.includes('提示词') && { foldedSections: foldedSections.filter((n) => n !== '提示词') }),
      })
    }
  }
  // Without its own field nothing would consume a focus request. An unstarted card already shows its settings.
  if (!full) showParams(store, true)
  else if (p.results.length || begun(store.state, id)) store.set({ openCard: id })
}
