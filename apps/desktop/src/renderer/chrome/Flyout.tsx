import { motion } from '@picreation/starry'
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react'

/**
 * A panel that unfolds above the ✦ row and folds away on Escape or a click outside the element it is placed in: the
 * corner for the row's panels, the search's field for what it finds.
 */
export function Flyout({ close, children, size }: { close: () => void; children: ReactNode; size?: 'wide' | 'log' }) {
  const ref = useRef<HTMLDivElement>(null)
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
