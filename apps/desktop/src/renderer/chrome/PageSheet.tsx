/** A sheet at the page's right over whatever shows, as what a task came to or what an agent asks: a side panel, which Escape closes wherever the focus is. */
import { useEffect, useRef, type ComponentProps } from 'react'
import { createPortal } from 'react-dom'
import { holdsWords } from '../keys'
import { escapes, held, ownsKeys } from '../modal'
import { SidePanel } from './SidePanel'
import './pageSheet.css'

export function PageSheet({
  close,
  ...panel
}: Omit<ComponentProps<typeof SidePanel>, 'close' | 'fold' | 'icon' | 'menu'> & { close(): void }) {
  const latest = useRef(close)
  useEffect(() => {
    latest.current = close
  })
  // The focus stays where the person was as it opens, so Escape is heard from anywhere but a field with words in it. The
  // document has it before the window, on which the canvas lets go of what is selected by it.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      // A place is under the sheet; a menu or a modal is above it.
      if (!escapes(e) || (held() && !ownsKeys('place')) || holdsWords(e.target)) return
      e.stopPropagation()
      latest.current()
    }
    document.addEventListener('keydown', key)
    return () => document.removeEventListener('keydown', key)
  }, [])
  return createPortal(
    <div className="page-sheet">
      <SidePanel {...panel} close={close} />
    </div>,
    document.body,
  )
}
