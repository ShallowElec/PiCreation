import { useEffect, useState } from 'react'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Navigation } from '../navigation'
import { NOTHING } from './useScene'

/**
 * The canvas's selection. Other pages take the canvas's place, so it starts as what was selected when the canvas was
 * left, of which `useScene` leaves out what is gone since; as nothing when such a page asks for a node, which is selected
 * once the camera is there: a card selected before would turn the camera back to itself on the way.
 */
export const useSelection = (store: Store) => useState<ReadonlySet<string>>(() => (store.state.showNode ? NOTHING : store.state.selected))

/**
 * A row of the queue or a search hit asks for its picture or text: the camera flies there, a stop Back returns from,
 * and once it is, the node is selected and flashes, so the selection does not move the camera on again from wherever
 * the flight had got to.
 */
export function useShowNode(o: {
  store: Store
  navigation: Navigation
  byId: ReadonlyMap<string, { rect: Rect }>
  cardById: ReadonlyMap<string, { rect: Rect }>
  setSelection: (ids: Set<string>) => void
  /** Whether the inspector is unfolded, so a picture selected on its own has it open. */
  inspectorShown: boolean
}): void {
  const { store, navigation, byId, cardById, setSelection, inspectorShown } = o
  const asked = useStore(store, (s) => s.showNode)
  useEffect(() => {
    if (!asked) return
    store.set({ showNode: null })
    const rect = byId.get(asked)?.rect ?? cardById.get(asked)?.rect
    // A picture selected on arrival has the inspector open beside it then, unless it is folded; a text or another card
    // has nothing to inspect, so it is shown in the whole window, even when a picture selected before has it open now.
    const inspector = inspectorShown && byId.has(asked)
    const arrived = () => setSelection(new Set([asked]))
    if (rect) navigation.goTo(rect, { pad: 200, maxZoom: 1.5, pulse: asked, arrived, inspector })
  }, [asked, store, byId, cardById, navigation, setSelection, inspectorShown])
}
