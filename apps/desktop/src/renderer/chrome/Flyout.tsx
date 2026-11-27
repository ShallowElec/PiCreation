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
    const key = (e: KeyboardEvent) => e.key === 'Escape' && close()
    window.addEventListener('pointerdown', outside, true)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', outside, true)
      window.removeEventListener('keydown', key)
    }
  }, [close])
  return (
    <div ref={ref} className={`flyout${size ? ` ${size}` : ''}`}>
      {children}
    </div>
  )
}
