/**
 * The canvas and the places beside it, on one stage. Going to a place slides the whole stage left by the window's
 * width, carrying the canvas off and the place in from the right as one motion; coming back slides it home. Nothing
 * is laid over the canvas, and it stays mounted, so its camera, selection and drafts are as they were. While a place
 * shows, only it takes the pointer and the keys; Escape goes back.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Finder } from '../chrome/settings/Finder'
import { PluginsPlace } from '../chrome/settings/Plugins'
import { groupsOf, useSections, type SectionDef } from '../chrome/settings/sections'
import { modifiedCount } from '../chrome/settings/settingsIndex'
import { holdModal, ownsKeys } from '../modal'
import { duration } from '../motion'
import { useStore, type Store } from '../store'
import { Tabs } from '../ui/inputs'
import { CANVAS, PLACE_NAMES, sectionsAt, TABBED, type Away, type Where } from './places'

/** How long, in ms, the slide to or from a place takes: a camera move across one window's width. */
const SLIDE_MS = 480
/** How long, in ms, the slide from one section to another takes: a camera move down or up the place by its height. */
const PAGE_MS = 360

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
  const sections = useSections(store)
  const { list, current } = sectionsAt(where, sections)
  const root = useRef<HTMLElement>(null)
  const [modified, setModified] = useState(false)
  // Another section slides in from below when it comes after the one shown in the list, from above when before, and
  // the one shown slides out the other way, as the camera would move down or up the place; a search's result jumps.
  const [shownId, setShownId] = useState(current?.id)
  const [leaving, setLeaving] = useState<{ section: SectionDef; down: boolean } | null>(null)
  const ms = duration('place', PAGE_MS)
  if (current && current.id !== shownId) {
    const from = list.find((s) => s.id === shownId)
    setShownId(current.id)
    setLeaving(from && ms && !where.setting ? { section: from, down: list.indexOf(current) > list.indexOf(from) } : null)
  }
  // The keys go to the place as it arrives, so the arrows and Page Down scroll it; a new section starts at its top, or
  // at the setting a search chose. Block bodies: Chrome's scrollTo answers a promise, which React would take for the
  // effect's cleanup.
  useEffect(() => {
    root.current?.focus({ preventScroll: true })
  }, [])
  useLayoutEffect(() => {
    const found = where.setting && root.current?.querySelector(`[data-setting="${CSS.escape(where.setting)}"]`)
    if (found) found.scrollIntoView({ block: 'center' })
    else root.current?.scrollTo({ top: 0 })
  }, [current?.id, where.plugin, where.setting, modified])
  useEffect(() => {
    const last = store.state.lastSection
    if (current && last[place] !== current.id) store.set({ lastSection: { ...last, [place]: current.id } })
  }, [store, place, current])
  // As one string, which stays the same while the sections with a change do, so the page draws again only then.
  const changed = useStore(store, (s) =>
    modified
      ? list
          .filter((section) => modifiedCount(s, [section]))
          .map((section) => section.id)
          .join(' ')
      : '',
  )
  const groups = groupsOf(list).filter((g) => list.some((s) => s.group === g))
  const name = PLACE_NAMES[place]
  const nav = groups.map((g) => (
    <div key={g} className="place-nav-group" role="group" aria-label={g}>
      {/* One group needs no title: the place's name already says what it is about. */}
      {groups.length > 1 && <h3>{g}</h3>}
      {list
        .filter((s) => s.group === g)
        .map((s) => (
          <button
            key={s.id}
            aria-current={!modified && s.id === current?.id}
            onClick={() => {
              setModified(false)
              store.set({ place: { place, section: s.id } })
            }}
          >
            {s.name}
          </button>
        ))}
    </div>
  ))
  const shown = modified ? list.filter((s) => changed.split(' ').includes(s.id)) : []
  const tabbed = TABBED.has(place) && list.length > 1
  // Joined into one string, which compares equal while no count changes, so a store update renders nothing anew.
  const counts = useStore(store, (s) => list.map((section) => section.count?.(s) ?? '').join(' ')).split(' ')
  // A section a place holds alone, or one under a tab, is named by the place's heading or the tab already.
  const titled = list.length > 1 && !tabbed
  return (
    <section ref={root} className={`place${leaving ? ' sliding' : ''}`} data-place={place} aria-label={name} tabIndex={-1} inert={inert}>
      <div className={tabbed ? 'place-column tabbed' : 'place-column'}>
        <header className="place-head">
          <h1>{name}</h1>
          {tabbed && (
            <Tabs
              label={name}
              tabs={list.map((s, i) => {
                const count = Number(counts[i])
                return { value: s.id, label: s.name, ...(count > 0 ? { count, countTone: s.countTone } : {}) }
              })}
              value={current?.id ?? ''}
              onChange={(section) => store.set({ place: { place, section } })}
            />
          )}
          <button className="place-back" aria-label="回到画布" onClick={() => store.set({ place: CANVAS })}>
            <kbd>Esc</kbd> 回画布
          </button>
        </header>
        {/* 插件 lays out its own sections: two tabs over its lists, and a page for each plugin. */}
        {place === 'plugins' ? (
          <div className="place-main single">
            <PluginsPlace store={store} where={where} sections={list} />
          </div>
        ) : (
          <div className={`place-main${list.length > 1 && !tabbed ? '' : ' single'}`}>
            {list.length > 1 && !tabbed && (
              <nav className="place-nav">
                {place === 'settings' ? (
                  <Finder store={store} sections={sections} own={list} modified={modified} onModified={setModified}>
                    {nav}
                  </Finder>
                ) : (
                  nav
                )}
              </nav>
            )}
            {modified ? (
              <div className="only-modified">
                {shown.length ? (
                  shown.map((s) => <Page key={s.id} store={store} section={s} titled tab={false} />)
                ) : (
                  <p className="settings-text">所有设置都是默认值。</p>
                )}
              </div>
            ) : (
              current && (
                <div
                  className={leaving ? 'place-pages sliding' : 'place-pages'}
                  style={leaving ? ({ '--slide-ms': `${ms}ms`, '--toward': leaving.down ? 1 : -1 } as CSSProperties) : undefined}
                >
                  {/* By key, so the section that leaves is the one that was shown, not drawn again from its start. */}
                  {(leaving ? [leaving.section, current] : [current]).map((s) =>
                    s === current ? (
                      <div key={s.id} className="place-page">
                        <Page store={store} section={s} titled={titled} tab={tabbed} />
                      </div>
                    ) : (
                      <div
                        key={s.id}
                        className="place-page leaving"
                        inert
                        onAnimationEnd={(e) => e.target === e.currentTarget && setLeaving(null)}
                      >
                        <Page store={store} section={s} titled={titled} tab={tabbed} />
                      </div>
                    ),
                  )}
                </div>
              )
            )}
          </div>
        )}
      </div>
    </section>
  )
}

/** A section's page; one a place holds alone, or one under a tab, has no title of its own, as the place's heading or the tab names it already. */
function Page({ store, section, titled, tab }: { store: Store; section: SectionDef; titled: boolean; tab: boolean }) {
  const { name, intro, Component } = section
  return (
    <div className="settings-page" role={tab ? 'tabpanel' : undefined} aria-label={tab ? name : undefined}>
      <header className="settings-head">
        {titled && <h2>{name}</h2>}
        <p>{intro}</p>
      </header>
      {Component && <Component store={store} />}
    </div>
  )
}
