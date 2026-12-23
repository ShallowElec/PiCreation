import { fitChange, readImage, runnableModels } from '@picreation/kernel/shared/image'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { useEffect } from 'react'
import * as act from '../../actions'
import { useStore, type Store } from '../../store'
import { stopOf } from '../CardControls'

/**
 * The start a new picture waited on, carried to the picture a press away made of it (`awaitingStart`), has `run` run
 * that picture once something can run: once, as the person asked. Its model, given while nothing could run, becomes the
 * one a new picture starts on, as the new picture's would have (DraftCard), a step undo takes back; one a ref names
 * stays, for its card to say what it lacks. A picture gone meanwhile or one that has run is left as it is.
 */
export function useAwaitedStart(store: Store, run: (id: string) => void): void {
  const waiting = useStore(store, (s) => s.awaitingStart?.picture || null)
  // Not as a lost connection comes back, before it is: the start would be spent on a run that is refused.
  const ready = useStore(store, (s) => s.online && runnableModels(s.backend).length > 0)
  useEffect(() => {
    if (!waiting || !ready) return
    store.set({ awaitingStart: null })
    void (async () => {
      // A picture made a moment ago may not have reached the page's copy yet.
      await store.caughtUp()
      const p = readImage(store.state.doc.nodes[waiting])
      if (!p?.recipe || p.results.length > 0 || store.state.runs.has(waiting)) return
      const { backend, doc } = store.state
      if (!p.recipe.refs.some((r) => r.kind === 'model') && !runnableModels(backend).some((m) => m.id === p.recipe?.model)) {
        const { model, tier } = act.newRecipe(store)
        const fitted = fitChange(p.recipe, { model, tier }, backend)
        // As its draft would: its own old length is not that of its shot.
        const { [waiting]: _own, ...nodes } = doc.nodes
        const recipe = act.startedAgain(p.recipe, fitted, (r) => shotRecipe({ ...doc, nodes }, p.shotId, r, backend))
        act.setRecipes(store, [{ id: waiting, recipe }])
      }
      run(waiting)
    })()
  })
}

/**
 * Runs the picture that waits on a start while another page stands in for the canvas. What still keeps it from running
 * is not opened over that page: the picture's own run button says it on the canvas.
 */
export function AwaitedPicture({ store }: { store: Store }) {
  useAwaitedStart(store, (id) => {
    if (!stopOf(store, id)) void act.run(store, [id])
  })
  return null
}
