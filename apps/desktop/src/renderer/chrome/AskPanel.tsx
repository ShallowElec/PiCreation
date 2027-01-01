/**
 * The conversation with 小派 under its button in the header, on every page and in every place the same: over the page,
 * which it never moves. Its draft outlives it (`agentDraft`). While it is closed, its button says what 小派 does or waits
 * for, a line there how it came out, for a moment, and what can be taken up again shows in its place.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { Face } from '../agent/pia'
import { useKeepClear } from '../agent/keepClear'
import { PromptLine } from '../agent/PromptLine'
import { ClaimAsks } from '../agent/Talk'
import { openTalk, useTalk } from '../agent/conversation'
import { matchKey } from '../keymap'
import { isTyping } from '../keys'
import { held } from '../modal'
import { useKeymap, useWhenContext } from '../registry'
import { holds, useStore, type Store } from '../store'
import './askPanel.css'

export function AskPanel({ store }: { store: Store }) {
  const open = useStore(store, (s) => s.agentLine)
  const asked = useStore(store, (s) => s.openAgent)
  const home = useStore(store, (s) => s.home)
  const away = useStore(store, (s) => s.place.place !== 'canvas')
  const onCanvas = useStore(store, (s) => s.workspace === 'canvas')
  const mayEdit = useStore(store, (s) => holds(s, 'edit'))
  const exporting = useStore(store, (s) => !!s.exportDialog)
  const field = useRef<HTMLTextAreaElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const quiet = useRef(false)
  const close = useCallback(
    (byKey = false) => {
      store.set({ agentLine: false })
      // The keys go on from its button, but on the canvas, which hears its own with nothing focused: Space would press the
      // button there instead of moving the canvas.
      const { workspace, place } = store.state
      if (byKey && (workspace !== 'canvas' || place.place !== 'canvas'))
        document.querySelector<HTMLElement>('.ask-agent')?.focus({ preventScroll: true })
    },
    [store],
  )
  // It stays open from one page or place to the next. The project page has a field of its own.
  useEffect(() => {
    if (!home && mayEdit) return
    close()
    store.set({ agentAside: null })
  }, [store, home, mayEdit, close])
  useTalk(store)
  const keep = useKeepClear(store, panel, close, quiet)
  useEffect(() => {
    if (!asked) return
    quiet.current = false
    keep()
    store.set({ openAgent: false, agentLine: true, unread: false, peek: null })
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    if (!store.state.agentDrafts.length) field.current?.focus()
  }, [asked, store, keep])
  useAskKey(store, !home && (away || !onCanvas) && mayEdit)
  const right = useUnderButton(!home && mayEdit)
  if (home || !mayEdit) return null
  return (
    <div
      ref={panel}
      className="ask-panel"
      style={{ '--under': `${right}px` } as CSSProperties}
      hidden={exporting}
      onFocusCapture={keep}
      onPointerDownCapture={keep}
      onKeyDownCapture={keep}
    >
      {!exporting && <ClaimAsks />}
      {!open && <Peeked store={store} />}
      <PromptLine store={store} open={open} close={close} field={field} quiet={quiet} covered={away || exporting} />
    </div>
  )
}

/** How long the line stays that says how a task came out. */
const PEEK_MS = 8000

/** What 小派 last said while the conversation was closed. It takes no focus, and goes by itself. */
function Peeked({ store }: { store: Store }) {
  const peek = useStore(store, (s) => s.peek)
  useEffect(() => {
    if (!peek) return
    const timer = setTimeout(() => store.set({ peek: null }), PEEK_MS)
    return () => clearTimeout(timer)
  }, [store, peek])
  return (
    <div role="status" className="talk-peek">
      {peek && (
        <button type="button" onClick={() => openTalk(store)}>
          <Face mood={peek.mood} />
          <span>{peek.text}</span>
        </button>
      )}
    </div>
  )
}

/** The key that opens it, on the pages whose keys the canvas does not read. */
function useAskKey(store: Store, on: boolean): void {
  const keymap = useKeymap(store)
  const context = useWhenContext(store)
  useEffect(() => {
    if (!on) return
    const down = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.keyCode === 229 || held() || isTyping(event.target)) return
      const binding = matchKey(event, context, keymap)
      if (binding?.plugin !== APP || binding.command !== 'agent') return
      event.preventDefault()
      store.set({ openAgent: true })
    }
    window.addEventListener('keydown', down)
    return () => window.removeEventListener('keydown', down)
  }, [store, on, keymap, context])
}

/** How far from the window's right edge its button ends, which moves as what stands beside that comes and goes. */
function useUnderButton(on: boolean): number {
  const [right, setRight] = useState(0)
  useLayoutEffect(() => {
    const bar = on ? document.querySelector('.header-right') : null
    if (!bar) return
    const measure = () => {
      const button = bar.querySelector('.ask-agent')?.getBoundingClientRect()
      if (button) setRight(Math.round(innerWidth - button.right))
    }
    measure()
    const size = new ResizeObserver(measure)
    size.observe(bar)
    const content = new MutationObserver(measure)
    content.observe(bar, { childList: true, subtree: true, characterData: true, attributeFilter: ['data-tight'] })
    return () => {
      size.disconnect()
      content.disconnect()
    }
  }, [on])
  return right
}
