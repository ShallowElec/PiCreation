/** How an element that shows something while the pointer is on it learns that the pointer has come or left. */
import { useRef, type PointerEvent as ReactPointerEvent } from 'react'

/**
 * What to put on an element for `tell` to be called with whether the pointer is on it, as that changes. React's
 * `onPointerEnter` and `onPointerLeave` go by the `pointerout` of what the pointer was on, and a browser sends none for
 * what is gone from the page: a button that goes once pressed, a menu that closes as its item is picked, a dot that is
 * zoomed in to a card. So this goes by what the pointer comes onto. React tells the element of each `pointerover` on it,
 * or in a menu opened from it, before the document hears the same event: one it was not told of is elsewhere.
 */
export function useHover(tell: (on: boolean) => void) {
  const latest = useRef(tell)
  latest.current = tell
  // The last `pointerover` the element was told of, while the pointer is on it.
  const told = useRef<Event | null>(null)
  const onPointerOver = (e: ReactPointerEvent) => {
    const on = told.current !== null
    told.current = e.nativeEvent
    if (on) return
    latest.current(true)
    const elsewhere = (next: Event) => {
      if (next === told.current) return
      told.current = null
      document.removeEventListener('pointerover', elsewhere)
      document.documentElement.removeEventListener('pointerleave', elsewhere)
      latest.current(false)
    }
    document.addEventListener('pointerover', elsewhere)
    // A pointer that leaves the window comes onto nothing.
    document.documentElement.addEventListener('pointerleave', elsewhere)
  }
  return { onPointerOver }
}
