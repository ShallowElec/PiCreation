import { useEffect } from 'react'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Navigation } from '../navigation'

/**
 * Takes the camera along with the agent the person follows (`State.following`), to each card it goes on to, by the
 * flight every other way there takes. Nothing is selected or focused by it, and the first press, key or turn of the
 * wheel anywhere lets go.
 */
export function useFollow({
  store,
  navigation,
  rectOf,
  covered,
}: {
  store: Store
  navigation: Navigation
  rectOf(id: string): Rect | null
  /** Something else than the plain canvas shows, whose camera is its own. */
  covered: boolean
}): void {
  const following = useStore(store, (s) => s.following)
  const at = useStore(store, (s) => {
    const step = s.agents.find((a) => a.id === s.following)?.step
    return step?.at === 'canvas' ? step.target?.id : undefined
  })
  const over = useStore(store, (s) => s.following !== null && !s.agents.some((a) => a.id === s.following && !a.stopped))
  // A card just made is drawn a moment after the agent is said to be at it.
  const drawn = at !== undefined && rectOf(at) !== null
  useEffect(() => {
    if (following === null) return
    const release = () => store.set({ following: null })
    if (over) {
      // The live list can drop the turn before its receipt arrives. Keep following our own request through that gap.
      if (store.state.following === following && store.state.agentPrompts[0]?.turn === following)
        return store.set({ following: null, followPrompt: { turn: following } })
      return release()
    }
    const kinds = ['pointerdown', 'wheel', 'keydown'] as const
    for (const kind of kinds) window.addEventListener(kind, release, { capture: true, passive: true })
    return () => {
      for (const kind of kinds) window.removeEventListener(kind, release, { capture: true })
    }
  }, [following, over, store])
  useEffect(() => {
    if (following === null || at === undefined || covered || !drawn) return
    const rect = rectOf(at)
    if (rect) navigation.goTo(rect, { pad: 200, maxZoom: 1.5 })
    // eslint-disable-next-line react-hooks/exhaustive-deps -- where the card is as the agent comes to it; that it moves later moves no camera
  }, [following, at, drawn, covered, navigation])
}
