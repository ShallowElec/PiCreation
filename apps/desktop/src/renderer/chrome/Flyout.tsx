import { motion } from '@picreation/starry'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'

/** The room a `pinned` flyout keeps below it, in px, as it grows down to the window's bottom edge. */
const PINNED_ROOM = 12

/**
 * A panel that unfolds above the ✦ row and folds away on Escape or a click outside the element it is placed in: the
 * corner for the row's panels, the search's field for what it finds. One `pinned` opens where any does and keeps its
 * top there, growing and shrinking at its foot, so what is at its top stays put while its content changes.
 */
export function Flyout({
  close,
  children,
  size,
  pinned = false,
}: {
  close: () => void
  children: ReactNode
  size?: 'wide' | 'log'
  pinned?: boolean
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    // Where its stylesheet laid it out, anchored at its foot, before it unfolds; an element not laid out has no offset
    // parent, and stays as it is.
    const parent = el?.offsetParent
    if (!pinned || !el || !parent) return
    const top = el.offsetTop
    const room = innerHeight - (parent.getBoundingClientRect().top + top) - PINNED_ROOM
    el.style.top = `${top}px`
    el.style.bottom = 'auto'
    // Its stylesheet's cap still holds, when it has one: `none` reads as no number.
    el.style.maxHeight = `${Math.min(parseFloat(getComputedStyle(el).maxHeight) || room, room)}px`
  }, [pinned])
  useLayoutEffect(() => {
    const spec = motion.flyout
    ref.current?.animate(
      [
        { ...spec.closed, opacity: 0 },
        { opacity: 1, transform: 'none', clipPath: 'inset(0 0 0 0 round 12px)' },
      ],
      spec.enter,
    )
  }, [])
  useEffect(() => {
    const outside = (e: PointerEvent) => {
      const corner = ref.current?.parentElement
      if (corner && !corner.contains(e.target as Node)) close()
    }
    // Escape closes only the panel, one step out at a time. Heard on the document, which it reaches before the window
    // the canvas hears its keys on, and after a field inside that uses Escape itself and stops it.
    const key = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      close()
    }
    window.addEventListener('pointerdown', outside, true)
    document.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('keydown', key)
    }
  }, [close])
  return (
    <div ref={ref} className={`flyout${size ? ` ${size}` : ''}`}>
      {children}
    </div>
  )
}
