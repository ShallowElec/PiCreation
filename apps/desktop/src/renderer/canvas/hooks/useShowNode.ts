import { readImage, shownResult, type ImageParams } from '@picreation/kernel/shared/image'
import { stillOf } from '@picreation/kernel/shared/media'
import { cardOfShot } from '@picreation/kernel/shared/shots'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from 'react'
import { named } from '../../actions'
import { useStore, type Store } from '../../store'
import type { Rect } from '../camera'
import type { Frame } from '../EditLayer'
import type { Navigation } from '../navigation'
import { NOTHING } from './useScene'

/**
 * The canvas's selection. Other pages take the canvas's place, so it starts as what was selected when the canvas was
 * left, of which `useScene` leaves out what is gone since. A shot chosen on such a page wins: the card it shows is
 * selected, as 分镜's 定位 finds it, unless one of its cards still is, and a shot with no card leaves nothing selected. So
 * does a node such a page asks for, which is selected once the camera is there: a card selected before would turn the
 * camera back to itself on the way. What was selected as it was added stays so by the id the kernel gives it (`named`).
 */
export function useSelection(store: Store) {
  const [held, setSelection] = useState<ReadonlySet<string>>(() => {
    const { showNode, focusShot, selected, doc } = store.state
    if (showNode) return NOTHING
    const ofShot = (id: string) => readImage(doc.nodes[id])?.shotId === focusShot
    if (!focusShot || [...selected].some(ofShot)) return selected
    const card = cardOfShot(doc, focusShot)
    return card === undefined ? NOTHING : new Set([card])
  })
  const added = useStore(store, (s) => s.added)
  const selection = useMemo(() => named(held, added), [held, added])
  useEffect(() => setSelection((now) => (now === held ? selection : now)), [held, selection])
  return [selection, setSelection] as const
}

/**
 * Keeps what is selected for what opens away from the canvas and for the canvas's next opening, and the one shot it is
 * of, which is the one selected on the other pages. The shot chosen on such a page stays until something is selected
 * here, since it may have no card yet.
 */
export function useKeepSelection(
  store: Store,
  selected: ReadonlySet<string>,
  byId: ReadonlyMap<string, { p: Pick<ImageParams, 'shotId'> }>,
  draftShot?: string,
): void {
  const asked = useRef(store.state.focusShot)
  const shots = new Set([...selected].map((id) => byId.get(id)?.p.shotId))
  const shot = shots.size === 1 ? [...shots][0] : undefined
  useLayoutEffect(() => {
    if (selected.size > 0) asked.current = null
    // The video draft takes the selection from its source, not the person away from that shot.
    else if (draftShot) asked.current = draftShot
    const focusShot = shot ?? asked.current
    // A clip chosen in 剪辑 stays so with a card of its own shot, and while nothing is selected here.
    const same = focusShot === store.state.focusShot && (shot !== undefined || selected.size === 0)
    store.set({ selected, focusShot, focusClip: same ? store.state.focusClip : undefined })
  }, [store, selected, shot, draftShot])
}

/** Keeps for the other parts of the window which picture's page is open, on which state, and what of it `byId` has drawn. */
export function useKeepEdited(
  store: Store,
  node: string | null,
  step: string | null,
  byId: ReadonlyMap<string, { p: ImageParams; frame: Frame | undefined }>,
): void {
  const drawn = node === null ? undefined : byId.get(node)
  // As the card draws it (ImageNode.tsx), which a tool that waits for the steps before it leaves as it was.
  const shows = drawn && (drawn.frame ?? shownResult(drawn.p))
  const asset = shows && stillOf(shows)
  useLayoutEffect(() => {
    store.set({ edited: node === null ? null : { node, step, ...(asset && { asset }) } })
  }, [store, node, step, asset])
}

/**
 * A row of the queue or a search hit asks for its picture or text: whatever covers the canvas goes (`uncover`), as the
 * queue is in the header, over that too, the camera flies there, a stop Back returns from, and once it is, the node is
 * selected and flashes, so the selection does not move the camera on again from wherever the flight had got to.
 */
export function useShowNode(o: {
  store: Store
  rootRef: RefObject<HTMLElement | null>
  navigation: Navigation
  byId: ReadonlyMap<string, { rect: Rect }>
  cardById: ReadonlyMap<string, { rect: Rect }>
  setSelection: (ids: Set<string>) => void
  uncover: () => void
  /** Whether the inspector is unfolded, so a picture selected on its own has it open. */
  inspectorShown: boolean
}): void {
  const { store, rootRef, navigation, byId, cardById, setSelection, uncover, inspectorShown } = o
  const asked = useStore(store, (s) => s.showNode)
  useEffect(() => {
    if (!asked) return
    store.set({ showNode: null })
    const rect = byId.get(asked)?.rect ?? cardById.get(asked)?.rect
    // A picture selected on arrival has the inspector open beside it then, unless it is folded; a text or another card
    // has nothing to inspect, so it is shown in the whole window, even when a picture selected before has it open now.
    const inspector = inspectorShown && byId.has(asked)
    const arrived = () => setSelection(new Set([asked]))
    if (!rect) return
    uncover()
    // The conversation stays open over the canvas, and may be where it was asked from.
    const talk = document.querySelector('.ask-panel')?.getBoundingClientRect()
    const at = rootRef.current?.getBoundingClientRect()
    const off = talk?.height && at ? { x: talk.left - at.left, y: talk.top - at.top, w: talk.width, h: talk.height } : undefined
    navigation.goTo(rect, { pad: 200, maxZoom: 1.5, pulse: asked, arrived, inspector, off })
  }, [asked, store, rootRef, byId, cardById, navigation, setSelection, uncover, inspectorShown])
}
