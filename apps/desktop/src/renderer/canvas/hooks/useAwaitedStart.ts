import { fitChange, initialSampling, readImage, runnableModels, runRecipe } from '@picreation/kernel/shared/image'
import { shotRecipe } from '@picreation/kernel/shared/shotRecipe'
import { useEffect } from 'react'
import * as act from '../../actions'
import { cardPrompt, reviewStart } from '../../actions/translation'
import { useStore, type Store } from '../../store'
import { toast } from '../../toast'
import { stopOf } from '../CardControls'

/**
 * The start a new picture waited on, carried to the picture a press away made of it (`awaitingStart`), has `run` run
 * that picture once something can run: once, as the person asked. Its model, given while nothing could run, becomes the
 * one a new picture starts on, as the new picture's would have (DraftCard), a step undo takes back; one a ref names
 * stays, for its card to say what it lacks. A picture gone meanwhile or one that has run is left as it is, and so is one
 * someone else changed while it waited, which a toast says: nobody pays for what they have not seen. The start itself
 * keeps what the picture is run with as the person knows it, as the canvas and the pages in its place use this in turn.
 */
export function useAwaitedStart(store: Store, run: (id: string) => void): void {
  const waiting = useStore(store, (s) => s.awaitingStart?.picture || null)
  // Not as a lost connection comes back, before it is: the start would be spent on a run that is refused.
  const ready = useStore(store, (s) => s.online && !s.awaitingStart?.cancellation && runnableModels(s.backend).length > 0)
  const translating = useStore(store, (s) => waiting && s.translating.has(cardPrompt(waiting)))
  useEffect(() => {
    if (!waiting) return
    const knows = (runsWith: act.RunsWith) => {
      const { awaitingStart } = store.state
      // Its picture may not have reached the page's copy yet.
      if (runsWith.recipe && awaitingStart?.picture === waiting) store.set({ awaitingStart: { ...awaitingStart, runsWith } })
    }
    return act.watchChanges(store, (doc) => act.runsWith(doc, waiting), { since: store.state.awaitingStart?.runsWith, knows }).stop
  }, [store, waiting])
  useEffect(() => {
    const asked = store.state.awaitingStart
    if (!waiting || !ready || translating || asked?.picture !== waiting || asked.cancellation) return
    const { current } = store.operation()
    const { isChanged, stop } = act.watchChanges(store, (doc) => act.runsWith(doc, waiting), { since: asked.runsWith })
    store.set({ awaitingStart: null })
    void (async () => {
      // A picture made a moment ago may not have reached the page's copy yet.
      await store.caughtUp()
      stop()
      if (!current()) return
      const p = readImage(store.state.doc.nodes[waiting])
      if (!p?.recipe || p.results.length > 0 || store.state.runs.has(waiting)) return
      if (isChanged()) return void toast('参数刚有变化，未生成')
      const { backend, doc } = store.state
      const available = runnableModels(backend).some((m) => m.id === p.recipe?.model)
      if (!available && asked.keepModel) return void toast('所选模型不可用，未生成，请换个模型')
      if (!available && !p.recipe.refs.some((r) => r.kind === 'model')) {
        const { model, tier } = act.newRecipe(store)
        const now = p.recipe
        const { model: old } = now
        const next = fitChange(p.recipe, { model, tier }, backend)
        // Settings other than those it was given are somebody's, held to what the new model takes; the rest are that
        // model's to give. What an old model that is gone gave cannot be told from what somebody set, so none is kept.
        const given = initialSampling(p.recipe, backend)
        const known = old === '' || backend.models.some((m) => m.id === old)
        const keys = known
          ? (['steps', 'cfg', 'sampler', 'scheduler', 'negative', 'width', 'height'] as const).filter((k) => now[k] !== given[k])
          : []
        const set = Object.fromEntries(keys.map((key) => [key, next[key]]))
        const fitted = initialSampling(next, backend, set)
        // As its draft would: its own old length is not that of its shot.
        const { [waiting]: _own, ...nodes } = doc.nodes
        const recipe = act.startedAgain(p.recipe, fitted, (r) => shotRecipe({ ...doc, nodes }, p.shotId, r, backend))
        act.setRecipes(store, [{ id: waiting, recipe }])
      }
      const now = readImage(store.state.doc.nodes[waiting])?.recipe
      if (now && !reviewStart(store, runRecipe(store.state.doc, waiting, now))) run(waiting)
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
