import type { CheckResult } from '@picreation/plugin-api'
import { fitRecipe, inputEdges, readImage } from '@picreation/kernel/shared/image'
import { useEffect, useState } from 'react'
import type * as act from '../../actions'
import { api } from '../../bridge'
import { modelName } from '../../labels'
import { useStore, type Store } from '../../store'

/** What a backend says about running a picture's recipe with one model: `model` is how that model is named. */
export interface ModelCheck {
  pick: act.ModelPick
  model: string
  result: CheckResult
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
  const recipe = readImage(doc.nodes[id])?.recipe
  const key = recipe
    ? JSON.stringify([recipe, others, inputEdges(doc, id).map((e) => [e.role, e.edge.from.node]), backend.id, backend.ready])
    : ''
  const [result, setResult] = useState<ModelCheck[] | null>(null)
  useEffect(() => {
    if (!key || !recipe) return
    let live = true
    const timer = setTimeout(() => {
      const picks = [{ model: recipe.model, tier: recipe.tier }, ...others]
      void Promise.allSettled(picks.map((pick, i) => api.check(id, i ? fitRecipe({ ...recipe, ...pick }, backend) : undefined))).then(
        (settled) => {
          // A check that cannot be made says why, as its model's refusal, beside the others; the picture's own check
          // alone says nothing, and the run itself reports what goes wrong.
          const checks = settled.flatMap((s, i) => {
            const pick = picks[i] ?? { model: '', tier: '' }
            const model = modelName(backend, pick.model, pick.tier)
            if (s.status === 'fulfilled') return [{ pick, model, result: s.value }]
            const reason = s.reason instanceof Error ? s.reason.message : String(s.reason)
            return picks.length > 1 ? [{ pick, model, result: { ok: false, reason } }] : []
          })
          if (live) setResult(checks.length ? checks : null)
        },
      )
    }, CHECK_AFTER_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `key` holds what the checks depend on
  }, [key, id])
  return result
}
