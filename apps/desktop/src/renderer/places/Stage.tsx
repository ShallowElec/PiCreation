/**
 * The canvas and the places beside it, on one stage. Going to a place slides the whole stage left by the window's
 * width, carrying the canvas off and the place in from the right as one motion; coming back slides it home. Nothing
 * is laid over the canvas, and it stays mounted, so its camera, selection and drafts are as they were. While a place
 * shows, only it takes the pointer and the keys; Escape goes back.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { groupsOf, useSections, type SectionDef } from '../chrome/settings/sections'
import { holdModal, ownsKeys } from '../modal'
import { duration } from '../motion'
import { useStore, type Store } from '../store'
import { CANVAS, PLACE_NAMES, sectionsAt, type Away, type Where } from './places'

/** How long, in ms, the slide to or from a place takes: a camera move across one window's width. */
const SLIDE_MS = 480

export function Stage({ store, children }: { store: Store; children: ReactNode }) {
  const where = useStore(store, (s) => s.place)
  const away = where.place !== 'canvas'
  const ms = duration('place', SLIDE_MS)
  // The place drawn beside the canvas: the one asked for, and while the stage slides home, the one it leaves.
  const [shown, setShown] = useState<Where | null>(null)
  if (away && shown !== where) setShown(where)
  if (!away && shown && !ms) setShown(null)

  useEffect(() => {
    if (!away) return
    const release = holdModal('place')
    // Last, as the event bubbles out: an open menu or a field in the place that takes Escape for itself has it first,
    // and so do the file browser opened from a place and a question, which hold the keys over it.
    const key = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && ownsKeys('place')) store.set({ place: CANVAS })
    }
    window.addEventListener('keydown', key)
    return () => {
      release()
      window.removeEventListener('keydown', key)
    }
  }, [away, store])

  return (
    <div
      className={`stage${away ? ' away' : ''}`}
      style={{ transitionDuration: `${ms}ms` }}
      onTransitionEnd={(e) => {
        if (e.target === e.currentTarget && !away) setShown(null)
      }}
    >
      <div inert={away}>{children}</div>
      {shown && shown.place !== 'canvas' && <PlacePage store={store} where={shown} place={shown.place} inert={!away} />}
    </div>
  )
}

function PlacePage({ store, where, place, inert }: { store: Store; where: Where; place: Away; inert: boolean }) {
  const { list, current } = sectionsAt(where, useSections(store))
  const root = useRef<HTMLElement>(null)
  // The keys go to the place as it arrives, so the arrows and Page Down scroll it; a new section starts at its top.
  // Block bodies: Chrome's scrollTo answers a promise, which React would take for the effect's cleanup.
  useEffect(() => {
    root.current?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    root.current?.scrollTo({ top: 0 })
  }, [current?.id])
  const groups = groupsOf(list).filter((g) => list.some((s) => s.group === g))
  const name = PLACE_NAMES[place]
  return (
    <section ref={root} className="place" data-place={place} aria-label={name} tabIndex={-1} inert={inert}>
      <div className="place-column">
        <header className="place-head">
          <h1>{name}</h1>
          <button className="place-back" aria-label="回到画布" onClick={() => store.set({ place: CANVAS })}>
            <kbd>Esc</kbd> 回画布
          </button>
        </header>
        <div className={`place-main${list.length > 1 ? '' : ' single'}`}>
          {list.length > 1 && (
            <nav className="place-nav">
              {groups.map((g) => (
                <div key={g} className="place-nav-group" role="group" aria-label={g}>
                  {/* One group needs no title: the place's name already says what it is about. */}
                  {groups.length > 1 && <h3>{g}</h3>}
                  {list
                    .filter((s) => s.group === g)
                    .map((s) => (
                      <button key={s.id} aria-current={s.id === current?.id} onClick={() => store.set({ place: { place, section: s.id } })}>
                        {s.name}
                      </button>
                    ))}
                </div>
              ))}
            </nav>
          )}
          {current && <Page store={store} section={current} />}
        </div>
      </div>
    </section>
  )
}

function Page({ store, section }: { store: Store; section: SectionDef }) {
  const { name, intro, Component } = section
  return (
    <div className="settings-page">
      <header className="settings-head">
        <h2>{name}</h2>
        <p>{intro}</p>
      </header>
      <Component store={store} />
    </div>
  )
}
