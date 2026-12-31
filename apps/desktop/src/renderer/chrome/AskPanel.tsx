/**
 * 小派's line under its button in the header, on every page the same: over the page, which it never moves. Its draft
 * outlives it (`agentDraft`). While it is closed, what the running turn does, what the last one came to and what can be
 * taken up again show in its place, but not over the places, whose bar names the agents at work.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react'
import { APP } from '@picreation/kernel/shared/nodeTypes'
import { PromptLine } from '../agent/PromptLine'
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
  // It stays open from one page to the next. The project page has a field of its own, and a place comes with its own tools
  // where it would open.
  const was = useRef(away)
  useEffect(() => {
    if (home || !mayEdit || was.current !== away) close()
    was.current = away
  }, [home, mayEdit, away, close])
  useEffect(() => {
    if (!asked) return
    store.set({ openAgent: false, agentLine: true })
    // Already open, the field takes the keys again; opening, it takes them once it is there.
    if (!store.state.agentDrafts.length) field.current?.focus()
  }, [asked, store])
  useAskKey(store, !home && !away && !onCanvas && mayEdit)
  const right = useUnderButton(!home && mayEdit)
  if (home || !mayEdit) return null
  return (
    <div className="ask-panel" style={{ '--under': `${right}px` } as CSSProperties} hidden={exporting || (away && !open)}>
      <PromptLine store={store} open={open} close={close} field={field} covered={away || exporting} />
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
