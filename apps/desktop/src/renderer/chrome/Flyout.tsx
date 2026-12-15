import { motion } from '@picreation/starry'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'

/** The room a `pinned` flyout keeps from what it stays above, and from the window's top, in px. */
const PINNED_ROOM = 12

/**
 * A panel that unfolds above the ✦ row and folds away on Escape or a click outside the element it is placed in: the
 * corner for the row's panels, the search's field for what it finds. One `pinned` opens where any does and keeps its
 * top there while its content changes, so what is at its top stays put: it grows at its foot down to `pinned`, the ✦
 * row it must not cover, and only then upwards.
 */
export function Flyout({
  close,
  children,
  size,
  pinned,
}: {
  close: () => void
  children: ReactNode
  size?: 'wide' | 'log'
  /** What the panel keeps above, when its top stays put. */
  pinned?: Element | null
}) {
  const ref = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = ref.current
    // Where its stylesheet laid it out, anchored at its foot, before it unfolds; an element not laid out has no offset
    // parent, and stays as it is.
    const parent = el?.offsetParent
    if (!pinned || !el || !parent) return
    const top = el.offsetTop
    const place = () => {
      const floor = pinned.getBoundingClientRect().top - PINNED_ROOM
      // Its stylesheet's cap still holds, when it has one: `none` reads as no number.
      el.style.maxHeight = ''
      const cap = parseFloat(getComputedStyle(el).maxHeight) || Infinity
      el.style.maxHeight = `${Math.max(0, Math.min(cap, floor - PINNED_ROOM))}px`
      el.style.top = `${Math.min(top, floor - parent.getBoundingClientRect().top - el.offsetHeight)}px`
    }
    el.style.bottom = 'auto'
    place()
    // A change to its content or to the window resizes it, and it is placed again before it is painted.
    const sized = new ResizeObserver(place)
    sized.observe(el)
    addEventListener('resize', place)
    return () => {
      sized.disconnect()
      removeEventListener('resize', place)
    }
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
