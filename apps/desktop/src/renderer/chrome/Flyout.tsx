import { motion } from '@picreation/starry'
import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useDismiss } from '../modal'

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
  useDismiss((target) => !!ref.current?.parentNode?.contains(target), close)
  return (
    <div ref={ref} className={`flyout${size ? ` ${size}` : ''}`}>
      {children}
    </div>
  )
}
