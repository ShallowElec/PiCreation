/**
 * Keeps the open conversation off what 小派 edits while the page follows it: what is edited is scrolled beside or under it,
 * and where there is no room the conversation folds into its button, until 小派 asks something or is done, or the person takes over.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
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

/** The edit this page shows now as it follows its turn. An object or a key that each new one changes, and no news of its progress. */
function followed(store: Store, s: State) {
  const turn = pageTurn(s)
  if (!turn || s.home || s.place.place !== 'canvas' || !isPlaced(s.workspace) || asksInTalk(s)) return
  if (s.agentVisit?.turn === turn.turn) return s.agentVisit
  if (s.agentManual === turn.turn) return
  if (s.agentEdit?.workspace === s.workspace) return s.agentEdit
  const step = followStep(turn, deskFor(store, turn))
  return step && `${step.index} ${step.rev}`
}

/**
 * Folds the conversation at most once in a turn, and not in one where the person opened or used it. `quiet` is set as it
 * comes back by itself, which takes no focus. Answers what keeps it open for the rest of the turn.
 */
export function useKeepClear(
  store: Store,
  panel: RefObject<HTMLElement | null>,
  close: (byKey: boolean) => void,
  quiet: RefObject<boolean>,
): () => void {
  const open = useStore(store, (s) => s.agentLine)
  const aside = useStore(store, (s) => s.agentAside)
  const turn = useStore(store, (s) => pageTurn(s)?.turn)
  // Another page or a press on this one takes the turn over too.
  const over = useStore(store, (s) => asksInTalk(s) || pageTurn(s)?.turn !== s.agentAside || s.agentManual === s.agentAside)
  const shown = useStore(store, (s) => followed(store, s))
  const workspace = useStore(store, (s) => s.workspace)
  /** The turn in which it folds no more. */
  const settled = useRef<string>(undefined)
  const keep = useCallback(() => {
    settled.current = pageTurn(store.state)?.turn
  }, [store])

  useEffect(() => {
    if (aside === null) return
    if (open) store.set({ agentAside: null })
    else if (over) {
      quiet.current = true
      store.set({ agentLine: true, agentAside: null, unread: false, peek: null })
    }
  }, [store, open, aside, over, quiet])

  useLayoutEffect(() => {
    const talk = panel.current
    if (!open || !shown || !turn || !talk || !isPlaced(workspace)) return
    const places = PLACES[workspace]
    const check = () => {
      const { agentDraft, agentDrafts } = store.state
      if (settled.current === turn || agentDraft.trim() || agentDrafts.length) return
      const at = talk.getBoundingClientRect()
      const clear = places.every(([place, scroller]) => {
        const el = document.querySelector(place)
        return !el || bring(el, at, scroller && document.querySelector(scroller))
      })
      if (clear) return
      settled.current = turn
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
  return keep
}
