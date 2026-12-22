/** How an element that shows something while the pointer is on it learns that the pointer has left. */
import { useCallback, useRef } from 'react'

/**
 * What to put on an element for `left` to be called once the pointer leaves it. React tells of a leave by the `pointerout`
 * before it. A browser sends none from what is gone from under the pointer, such as a button that goes once pressed, so
 * the element would show as hovered until the pointer came back. Its own `pointerleave` still comes, and counts where no
 * `pointerout` led out of the element. Where one did, React decides: a menu opened from the element lies outside it on
 * the page (popover.tsx), but a pointer in that menu has not left it.
 */
export function usePointerLeave(left: () => void) {
  const latest = useRef(left)
  latest.current = left
  const ref = useCallback((el: HTMLElement | null) => {
    if (!el) return
    let told = false
    const out = (e: PointerEvent) => {
      told = !el.contains(e.relatedTarget as Node | null)
    }
    const leave = () => {
      if (!told) latest.current()
      told = false
    }
    el.addEventListener('pointerout', out)
    el.addEventListener('pointerleave', leave)
    return () => {
      el.removeEventListener('pointerout', out)
      el.removeEventListener('pointerleave', leave)
    }
  }, [])
  return { ref, onPointerLeave: left }
}
