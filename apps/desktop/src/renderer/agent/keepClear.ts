/**
 * Keeps the open conversation off what 小派 edits while the page follows it: what is edited is scrolled beside or under it,
 * and where there is no room the conversation folds into its button, until 小派 asks something or is done.
 */
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useStore, type State, type Store } from '../store'
import { asksInTalk } from './conversation'
import { deskFor, followStep, pageTurn } from './follow'

const GAP = 12
/** How much of a long timeline item has to show beside the conversation, the track's head included. */
const ENOUGH = 200

/** What is looked at on a page that is followed, and what scrolls it. */
const PLACES = {
  edit: [
    // The cut it suggests is looked at and decided there.
    ['.film-agent-changes', null],
    ['.film-monitor-wrap .film-monitor', null],
    ['.film-item.selected', '.film-timeline-scroll'],
  ],
  board: [['.story-shot.selected', '.board-main']],
} as const

const meet = (a: DOMRect, b: DOMRect) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/** Whether `el` shows clear of `panel`, scrolled there if it can be. */
function bring(el: Element, panel: DOMRect, scroller: Element | null): boolean {
  const at = el.getBoundingClientRect()
  if (!meet(at, panel)) return true
  if (!scroller) return false
  const view = scroller.getBoundingClientRect()
  const { scrollLeft, scrollTop } = scroller
  scroller.scrollLeft += at.right - panel.left + GAP
  const beside = el.getBoundingClientRect()
  if (!meet(beside, panel) && beside.right > view.left + ENOUGH) return true
  scroller.scrollLeft = scrollLeft
  scroller.scrollTop += at.top - panel.bottom - GAP
  const under = el.getBoundingClientRect()
  if (!meet(under, panel) && under.bottom <= view.bottom) return true
  scroller.scrollTop = scrollTop
  return false
}

const isPlaced = (workspace: State['workspace']): workspace is keyof typeof PLACES => workspace in PLACES

/** The edit this page shows now as it follows its turn; a new one for each. */
function followed(store: Store, s: State) {
  const turn = pageTurn(s)
  if (!turn || s.home || s.place.place !== 'canvas' || !isPlaced(s.workspace) || asksInTalk(s)) return
  if (s.agentVisit?.turn === turn.turn) return s.agentVisit
  if (s.agentManual === turn.turn) return
  return s.agentEdit?.workspace === s.workspace ? s.agentEdit : followStep(turn, deskFor(store, turn))
}

/**
 * Whether the conversation stands at the window's edge, away from its button, as that is enough to keep clear. `quiet` is
 * set as it comes back by itself, which takes no focus.
 */
export function useKeepClear(
  store: Store,
  panel: RefObject<HTMLElement | null>,
  close: (byKey: boolean) => void,
  quiet: RefObject<boolean>,
): boolean {
  const open = useStore(store, (s) => s.agentLine)
  const aside = useStore(store, (s) => s.agentAside)
  const turn = useStore(store, (s) => pageTurn(s)?.turn)
  const asks = useStore(store, asksInTalk)
  const shown = useStore(store, (s) => followed(store, s))
  const workspace = useStore(store, (s) => s.workspace)
  const [edge, setEdge] = useState(false)
  if (edge && !open) setEdge(false)
  /** The turn in which the person opened it again, over what is edited. */
  const kept = useRef<string>(undefined)

  useEffect(() => {
    if (aside === null) return
    if (open) {
      kept.current = aside
      store.set({ agentAside: null })
    } else if (asks || turn !== aside) {
      quiet.current = true
      store.set({ agentLine: true, agentAside: null, unread: false, peek: null })
    }
  }, [store, open, aside, asks, turn, quiet])

  useLayoutEffect(() => {
    const talk = panel.current
    if (!open || !shown || !turn || !talk || !isPlaced(workspace)) return
    const places = PLACES[workspace]
    const check = () => {
      // The person writes, or wants it here.
      if (kept.current === turn || store.state.agentDraft.trim()) return
      const at = talk.getBoundingClientRect()
      const atEdge = new DOMRect(innerWidth - 14 - at.width, at.top, at.width, at.height)
      const clears = (rect: DOMRect) =>
        places.every(([place, scroller]) => {
          const el = document.querySelector(place)
          return !el || bring(el, rect, scroller && document.querySelector(scroller))
        })
      if (clears(at)) return
      if (clears(atEdge)) return setEdge(true)
      store.set({ agentAside: turn })
      close(talk.contains(document.activeElement))
    }
    // The page seeks and scrolls to the edit first.
    const frame = requestAnimationFrame(check)
    const size = new ResizeObserver(check)
    size.observe(talk)
    return () => {
      cancelAnimationFrame(frame)
      size.disconnect()
    }
  }, [store, panel, close, open, shown, turn, workspace])
  return edge
}
