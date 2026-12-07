/**
 * One view of a place and, while the next takes its place, the one it leaves, moving as the camera would: a view after
 * the one shown comes up from below and one before it from above, while a view deeper in, such as a plugin's own page
 * under 插件's list, comes in from the right and goes back out that way. Without motion the next view simply shows.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { duration } from '../motion'

/** How long, in ms, the slide from one view to another takes: a camera move down, up or across the place. */
const PAGE_MS = 360

/** Where a view lies in its place: how deep it is, and, among the views as deep, its order. */
interface Spot {
  depth: number
  order: number
}

export function Slide({
  view,
  spot,
  onLanded,
  children,
}: {
  /** The view to show, by a name that stays the same while it is the same view. */
  view: string
  /** Where a view lies; none for one that is gone, which gives way without moving. */
  spot(view: string): Spot | undefined
  /** The view that came in has settled, as a search's result waits for before it moves on to the setting found. */
  onLanded?(): void
  children(view: string): ReactNode
}) {
  const ms = duration('place', PAGE_MS)
  const [shown, setShown] = useState(view)
  const [leaving, setLeaving] = useState<{ view: string; across: boolean; toward: 1 | -1 } | null>(null)
  if (view !== shown) {
    const from = spot(shown)
    const to = spot(view)
    setShown(view)
    if (!from || !to || !ms) setLeaving(null)
    else {
      const across = from.depth !== to.depth
      setLeaving({ view: shown, across, toward: (across ? to.depth > from.depth : to.order > from.order) ? 1 : -1 })
    }
  }
  // The view leaving goes out from where it shows, though the place scrolls to the next view's top as the slide begins
  // (Stage.tsx, whose effects run after this one): once they have, the view is moved back as far as the scroll took it.
  // It keeps its room in the place meanwhile (shell.css), so no shorter view cuts the scroll back before it is measured.
  const out = useRef<HTMLDivElement>(null)
  // Said once the view that left is gone and the place lays out as it stays: said while it still showed, a scroll to a
  // setting was aimed at the layout of the slide, which the commit that removes it throws away (Stage.tsx's `reveal`).
  const [landed, setLanded] = useState(false)
  useEffect(() => {
    if (!landed) return
    setLanded(false)
    onLanded?.()
  }, [landed, onLanded])
  useLayoutEffect(() => {
    const page = out.current
    if (!page) return
    page.style.top = ''
    const shows = page.getBoundingClientRect().top
    queueMicrotask(() => (page.style.top = `${shows - page.getBoundingClientRect().top}px`))
  }, [leaving])
  const slide = leaving ? (leaving.across ? ' sliding across' : ' sliding') : ''
  return (
    <div
      className={`place-pages${slide}`}
      style={leaving ? ({ '--slide-ms': `${ms}ms`, '--toward': leaving.toward } as CSSProperties) : undefined}
    >
      {/* By key, so the view that leaves is the one that was shown, not drawn again from its start. */}
      {leaving && (
        <div
          key={leaving.view}
          ref={out}
          className="place-page leaving"
          inert
          onAnimationEnd={(e) => {
            if (e.target !== e.currentTarget) return
            setLeaving(null)
            setLanded(true)
          }}
        >
          {children(leaving.view)}
        </div>
      )}
      <div key={view} className="place-page">
        {children(view)}
      </div>
    </div>
  )
}
