/**
 * Keeps the open conversation off what 小派 edits while the page follows it: what is edited is scrolled beside or under it,
 * and where there is no room the conversation folds into its button, until 小派 asks something there or the person opens it.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, type RefObject } from 'react'
import { useStore, type State, type Store } from '../store'
import { asksInTalk, tellEnded } from './conversation'
import { deskFor, followStep, pageTurn } from './follow'

const GAP = 12
/** How much of a long timeline item has to show beside the conversation, the track's head included. */
const ENOUGH = 200

/** What is looked at on a page that is followed, and what scrolls it. */
const PLACES = {
  script: [['.script-editor', null]],
  edit: [
    // The cut it suggests is looked at and decided there.
    ['.film-agent-changes', null],
    ['.film-monitor-wrap .film-monitor', null],
    ['.side-panel:has(.film-inspector)', null],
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

/** The turn this page follows. Its last edit can be drawn after it is over. */
const turnOf = (s: State) => pageTurn(s)?.turn ?? (s.agentEdit ? s.followPrompt?.turn : undefined)

/** The edit this page shows now as it follows its turn. An object or a key that each new one changes, and no news of its progress. */
function followed(store: Store, s: State) {
  const turn = turnOf(s)
  if (!turn || s.agentManual === turn || s.home || s.place.place !== 'canvas' || !isPlaced(s.workspace) || asksInTalk(s)) return
  if (s.agentVisit?.turn === turn) return s.agentVisit
  if (s.agentEdit?.workspace === s.workspace) return s.agentEdit
  const running = pageTurn(s)
  const step = followStep(running, deskFor(store, running))
  return step && `${step.index} ${step.rev}`
}

/**
 * Folds the conversation at most once in a turn, and not in one where the person opened or used it, unless they press
 * 跟随小派 in it then: that asks to see the edit. `quiet` is set as it comes back by itself, which takes no focus. Answers
 * what keeps it open for the rest of the turn.
 */
export function useKeepClear(
  store: Store,
  panel: RefObject<HTMLElement | null>,
  close: (byKey: boolean) => void,
  quiet: RefObject<boolean>,
): () => void {
  const open = useStore(store, (s) => s.agentLine)
  const aside = useStore(store, (s) => s.agentAside)
  const turn = useStore(store, turnOf)
  const over = useStore(store, (s) => pageTurn(s)?.turn !== s.agentAside)
  const asks = useStore(store, asksInTalk)
  const manual = useStore(store, (s) => s.agentManual !== null && s.agentManual === turnOf(s))
  const shown = useStore(store, (s) => followed(store, s))
  const workspace = useStore(store, (s) => s.workspace)
  /** The turn in which it folds no more. */
  const settled = useRef<string>(undefined)
  /** The edit it was last held against. */
  const held = useRef<State['agentEdit']>(undefined)
  const keep = useCallback(() => {
    settled.current = turnOf(store.state)
  }, [store])

  useEffect(() => {
    if (aside === null) return
    if (!open && asks) {
      quiet.current = true
      store.set({ agentLine: true, agentAside: null, unread: false, peek: null })
    } else if (open || over) store.set({ agentAside: null })
  }, [store, open, aside, over, asks, quiet])

  // Before the edit is looked for below, which shows from that press on.
  const wasManual = useRef(false)
  useLayoutEffect(() => {
    if (wasManual.current && !manual) settled.current = undefined
    wasManual.current = manual
  }, [manual])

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
      const last = pageTurn(store.state) ? undefined : store.state.talk?.turns.find((t) => t.turn === turn)
      if (last) tellEnded(store, last)
    }
    // Once the turn is over the person reads its answer, which only an edit not seen yet folds away.
    const runs = () => pageTurn(store.state) !== undefined
    // The page seeks and scrolls to the edit first.
    const frame = requestAnimationFrame(() => {
      const { agentEdit } = store.state
      const fresh = held.current !== agentEdit
      held.current = agentEdit
      if (runs() || fresh) check()
    })
    const size = new ResizeObserver(() => runs() && check())
    size.observe(talk)
    return () => {
      cancelAnimationFrame(frame)
      size.disconnect()
    }
  }, [store, panel, close, open, shown, turn, workspace])
  return keep
}
